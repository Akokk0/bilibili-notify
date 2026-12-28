/**
 * 两条资料路共用的缓存写口(`createProfileCacheWriter`):
 * - 给了哪格换哪格,没给的沿用,粉丝团名不能被合并冲掉;
 * - 没给头像时先续期旧引用,图不在了才缺这一格;
 * - 只有名字 / 头像 / 粉丝变了才叫面板,简介不算;
 * - 变了的订阅 id 在窗口尾沿合并、一次发出。
 */

import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	DEFAULT_FEATURE_FLAGS,
	makeEmptySubscription,
	type Logger,
	type LiveRoomProfile,
	type Subscription,
} from "@bilibili-notify/internal";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { createChangeBaselines } from "../change-baselines.js";
import { createNodeMessageBus } from "../message-bus.js";
import { createProfileCacheWriter, type ProfileCacheWriter } from "../profile-cache.js";
import { updateRoomProfile } from "../room-profile.js";
import {
	createSubscriptionStateStore,
	type SubscriptionStateStore,
} from "../subscription-state-store.js";

const A = "b0000000-0000-4000-8000-000000000001";
const OLD_AVATAR = `${"a".repeat(64)}.png`;

function makeLogger(): Logger {
	return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as Logger;
}

let dataDir: string;
let bus: ReturnType<typeof createNodeMessageBus>;
let subscriptionState: SubscriptionStateStore;
let keep: ReturnType<typeof vi.fn<(ref: string) => Promise<boolean>>>;
let writer: ProfileCacheWriter;
let subscription: Subscription;
let announced: string[][];
const changes = vi.fn();
/** 已经被删掉的订阅;写口提交前现查它。默认谁都在,删订阅的测试把 id 加进来。 */
let gone: Set<string>;

beforeEach(async () => {
	dataDir = await mkdtemp(join(tmpdir(), "bn-profile-cache-"));
	bus = createNodeMessageBus();
	subscriptionState = createSubscriptionStateStore({ dataRoot: dataDir, logger: makeLogger() });
	keep = vi.fn(async () => true);
	gone = new Set();
	changes.mockClear();
	subscription = makeEmptySubscription({
		id: A,
		identity: { sourceKey: "example", externalId: "1" },
	});
	subscription.overrides.features = {
		profileName: true,
		profileAvatar: true,
		profileBio: true,
		fanClubName: true,
	};
	writer = createProfileCacheWriter({
		pushChange: changes,
		bus,
		subscriptionState,
		images: { keep },
		subscription: (id) => (gone.has(id) ? undefined : { ...subscription, id }),
		listSubscriptions: () => (gone.has(A) ? [] : [subscription]),
		logger: makeLogger(),
		coalesceMs: 30,
	});
	announced = [];
	bus.on("subscription-profiles-changed", ({ subscriptionIds }) => {
		announced.push([...subscriptionIds]);
	});
});

afterEach(async () => {
	writer.dispose();
	await subscriptionState.close();
	vi.useRealTimers();
	await rm(dataDir, { recursive: true, force: true });
});

async function restartWriter(defaultFeatures?: () => typeof DEFAULT_FEATURE_FLAGS) {
	await writer.close();
	await subscriptionState.close();
	subscriptionState = createSubscriptionStateStore({ dataRoot: dataDir, logger: makeLogger() });
	await subscriptionState.load();
	writer = createProfileCacheWriter({
		pushChange: changes,
		bus,
		subscriptionState,
		images: { keep },
		subscription: () => subscription,
		listSubscriptions: () => [subscription],
		defaultFeatures,
		logger: makeLogger(),
	});
}

describe("profile-cache", () => {
	it("重启后首次刷新前关掉再开启全局改名提醒，不补推停用期间的变化", async () => {
		await writer.prepareWrite(A)({ name: "甲" });
		subscription.overrides.features = {};
		let profileName = true;
		await restartWriter(() => ({ ...DEFAULT_FEATURE_FLAGS, profileName }));
		for (profileName of [false, true]) bus.emit("config-changed", { scope: "globals" });
		await writer.prepareWrite(A)({ name: "乙" });
		await writer.prepareWrite(A)({ name: "丙" });
		expect(changes.mock.calls.map(([ev]) => [ev.before, ev.after])).toEqual([["乙", "丙"]]);
	});

	it("头像换图时下载失败也通知一次，保留旧头像，补图不重复通知", async () => {
		await writer.prepareWrite(A)({ avatar: OLD_AVATAR, avatarRevision: "v1" });
		await writer.prepareWrite(A)({ avatarRevision: "v2" });
		expect(subscriptionState.get(A)?.cachedProfile?.avatar).toBe(OLD_AVATAR);
		expect(changes.mock.calls.map(([ev]) => [ev.feature, ev.image.ref])).toEqual([
			["profileAvatar", undefined],
		]);
		await writer.prepareWrite(A)({ avatarRevision: "v2" });
		const avatar = "b".repeat(64) + ".png";
		await writer.prepareWrite(A)({ avatarRevision: "v2", avatar });
		await writer.prepareWrite(A)({ avatarRevision: "v3", avatar });
		expect(subscriptionState.get(A)?.cachedProfile?.avatar).toBe(avatar);
		expect(changes).toHaveBeenCalledOnce();
	});

	it.each([OLD_AVATAR, "c".repeat(64) + ".png"])(
		"取图失败后再次换头像，不能用旧缓存去重或对比 %s",
		async (avatar) => {
			await writer.prepareWrite(A)({ avatar: OLD_AVATAR, avatarRevision: "v1" });
			await writer.prepareWrite(A)({ avatarRevision: "v2" });
			await restartWriter();
			await writer.prepareWrite(A)({ avatar, avatarRevision: avatar === OLD_AVATAR ? "v1" : "v3" });
			expect(changes.mock.calls.map(([ev]) => [ev.image.ref, ev.previousImage])).toEqual([
				[undefined, undefined],
				[avatar, undefined],
			]);
		},
	);

	it("缓存的粉丝团名可供展示，但查询恢复后仍与上次确认的名字比较", async () => {
		await writer.prepareWrite(A)({ fanClubName: "旧牌" });
		await writer.prepareWrite(A)({ fanClubName: "新牌", fanClubNameFromCache: true });
		expect(subscriptionState.get(A)?.cachedProfile?.fanClubName).toBe("新牌");
		expect(changes).not.toHaveBeenCalled();
		await restartWriter();
		await writer.prepareWrite(A)({ fanClubName: "新牌" });
		await writer.prepareWrite(A)({ fanClubName: "新牌" });
		expect(changes.mock.calls.map(([event]) => [event.before, event.after])).toEqual([
			["旧牌", "新牌"],
		]);
	});

	it("成员暂停恢复后各项资料独立建立基线，缺项和沿用的头像不算首次取值", async () => {
		await writer.prepareWrite(A)({
			name: "甲",
			avatar: OLD_AVATAR,
			bio: "旧签名",
			fanClubName: "旧牌",
		});
		for (const enabled of [false, true]) {
			subscription.enabled = enabled;
			bus.emit("subscription-changed", { ops: [{ kind: "update", sub: subscription }] });
		}
		const avatar = "b".repeat(64) + ".png";
		await writer.prepareWrite(A)({ followers: 10 });
		await writer.prepareWrite(A)({ name: "乙", bio: "" });
		await writer.prepareWrite(A)({ name: "丙", avatar, fanClubName: "新牌" });
		await writer.prepareWrite(A)({ avatar: OLD_AVATAR, bio: "新签名", fanClubName: "终牌" });
		expect(changes.mock.calls.map(([v]) => [v.feature, v.before, v.image?.ref ?? v.after])).toEqual(
			[
				["profileName", "乙", "丙"],
				["profileAvatar", undefined, OLD_AVATAR],
				["profileBio", "", "新签名"],
				["fanClubName", "新牌", "终牌"],
			],
		);
	});

	it("改名提醒重开后立刻重启，忽略此前排队的资料，签名继续与上次比较", async () => {
		await writer.prepareWrite(A)({ name: "甲", bio: "原签名" });
		const pending = writer.prepareWrite(A)({ name: "排队中" });
		for (const profileName of [false, true]) {
			subscription.overrides.features = { profileName, profileBio: true };
			bus.emit("subscription-changed", { ops: [{ kind: "update", sub: subscription }] });
		}
		await pending;
		await restartWriter();
		await writer.prepareWrite(A)({ name: "乙", bio: "新签名" });
		await writer.prepareWrite(A)({ name: "丙" });
		expect(changes.mock.calls.map(([event]) => [event.before, event.after])).toEqual([
			["原签名", "新签名"],
			["乙", "丙"],
		]);
	});

	it("重新开启后先收到新上报，迟到的旧请求不能覆盖已确认的昵称", async () => {
		const late = writer.prepareWrite(A);
		for (const profileName of [false, true]) {
			subscription.overrides.features = { profileName };
			bus.emit("subscription-changed", { ops: [{ kind: "update", sub: subscription }] });
		}
		await writer.prepareWrite(A)({ name: "新昵称" });
		await late({ name: "旧昵称", followers: 17 });
		await writer.prepareWrite(A)({ name: "新昵称" });
		expect(changes).not.toHaveBeenCalled();
		expect(subscriptionState.get(A)?.cachedProfile?.followers).toBe(17);
	});

	it("签名清空后缺项不覆盖空值，重启再填也能提醒", async () => {
		await writer.prepareWrite(A)({ name: "甲" });
		await writer.prepareWrite(A)({ bio: "旧签名" });
		expect(changes).not.toHaveBeenCalled();
		await writer.prepareWrite(A)({ bio: "" });
		await writer.prepareWrite(A)({ followers: 2 });
		await restartWriter();
		await writer.prepareWrite(A)({ bio: "新签名" });
		await writer.prepareWrite(A)({ bio: "新签名" });
		expect(changes.mock.calls.map(([event]) => [event.before, event.after])).toEqual([
			["旧签名", ""],
			["", "新签名"],
		]);
		expect(subscriptionState.get(A)?.bioCleared).toBeUndefined();
	});

	it("只报告已知字段的变化，跳过首次资料、补齐、重复值和丢失的图库引用", async () => {
		await writer.prepareWrite(A)({ name: "甲", avatar: OLD_AVATAR, bio: "签名" });
		await writer.prepareWrite(A)({ fanClubName: "旧牌", followers: 10 });
		expect(changes).not.toHaveBeenCalled();
		const avatar = "b".repeat(64) + ".png";
		const update = { name: "乙", avatar, bio: "", fanClubName: "新牌" };
		await writer.prepareWrite(A)(update);
		await writer.prepareWrite(A)(update);
		keep.mockResolvedValue(false);
		await writer.prepareWrite(A)({ followers: 11 });
		expect(changes.mock.calls[1]?.[0].previousImage).toBe(OLD_AVATAR);
		expect(changes.mock.calls.map(([v]) => [v.feature, v.before, v.image?.ref ?? v.after])).toEqual(
			[
				["profileName", "甲", "乙"],
				["profileAvatar", undefined, avatar],
				["profileBio", "签名", ""],
				["fanClubName", "旧牌", "新牌"],
			],
		);
	});
	it("展示账号独立保存和更新，省略保留、空串清除且变化会通知界面", async () => {
		expect(await writer.prepareWrite(A)({ name: "名字", displayId: "public_42" })).toBe(true);
		expect(subscriptionState.get(A)?.cachedProfile?.displayId).toBe("public_42");
		expect(await writer.prepareWrite(A)({ displayId: "public_43" })).toBe(true);
		expect(subscriptionState.get(A)?.cachedProfile?.displayId).toBe("public_43");
		expect(await writer.prepareWrite(A)({ bio: "更新简介" })).toBe(false);
		expect(subscriptionState.get(A)?.cachedProfile?.displayId).toBe("public_43");
		expect(await writer.prepareWrite(A)({ displayId: "" })).toBe(true);
		expect(subscriptionState.get(A)?.cachedProfile?.displayId).toBeUndefined();
		expect(await writer.prepareWrite(A)({ displayId: "public_44" })).toBe(true);
		await subscriptionState.close();
		const reopened = createSubscriptionStateStore({ dataRoot: dataDir, logger: makeLogger() });
		await reopened.load();
		expect(reopened.get(A)?.cachedProfile?.displayId).toBe("public_44");
		await reopened.close();
	});
	it("给了哪格换哪格;没给的名字、头像、简介、粉丝和粉丝团名都沿用", async () => {
		await subscriptionState.patch(A, {
			cachedProfile: {
				name: "旧名字",
				avatar: OLD_AVATAR,
				bio: "旧简介",
				followers: 1,
				fanClubName: "旧粉丝团",
				refreshedAt: "old",
			},
		});

		expect(await writer.prepareWrite(A)({ name: "新名字" })).toBe(true);
		expect(subscriptionState.get(A)?.cachedProfile).toMatchObject({
			name: "新名字",
			avatar: OLD_AVATAR,
			bio: "旧简介",
			followers: 1,
			fanClubName: "旧粉丝团",
		});

		expect(
			await writer.prepareWrite(A)({ bio: "新简介", followers: 2, fanClubName: "新粉丝团" }),
		).toBe(true);
		expect(subscriptionState.get(A)?.cachedProfile).toMatchObject({
			name: "新名字",
			avatar: OLD_AVATAR,
			bio: "新简介",
			followers: 2,
			fanClubName: "新粉丝团",
		});
		expect(subscriptionState.get(A)?.cachedProfile?.refreshedAt).not.toBe("old");
	});

	it("头像没给时续期后沿用;图不在了就缺这一格", async () => {
		await subscriptionState.patch(A, {
			cachedProfile: { name: "甲", avatar: OLD_AVATAR, refreshedAt: "old" },
		});
		await writer.prepareWrite(A)({ name: "新甲" });
		expect(keep).toHaveBeenCalledWith(OLD_AVATAR);
		expect(subscriptionState.get(A)?.cachedProfile?.avatar).toBe(OLD_AVATAR);

		const B = "b0000000-0000-4000-8000-000000000002";
		await subscriptionState.patch(B, {
			cachedProfile: { name: "乙", avatar: OLD_AVATAR, refreshedAt: "old" },
		});
		keep.mockResolvedValueOnce(false);
		await writer.prepareWrite(B)({ name: "新乙" });
		expect(subscriptionState.get(B)?.cachedProfile).not.toHaveProperty("avatar");
	});

	it("名字、头像、粉丝变了回 true;只改简介回 false", async () => {
		await subscriptionState.patch(A, {
			cachedProfile: { name: "甲", followers: 1, refreshedAt: "old" },
		});

		expect(await writer.prepareWrite(A)({ followers: 2 })).toBe(true);
		expect(await writer.prepareWrite(A)({ avatar: OLD_AVATAR })).toBe(true);
		expect(await writer.prepareWrite(A)({ bio: "新简介" })).toBe(false);
	});

	it("没有旧资料又没给名字、简介、粉丝时,只写空名字与刷新时间,不写假的 0", async () => {
		expect(await writer.prepareWrite(A)({})).toBe(true);
		const profile = subscriptionState.get(A)?.cachedProfile;
		expect(profile).toMatchObject({ name: "" });
		expect(profile?.refreshedAt).toBeTypeOf("string");
		expect(profile).not.toHaveProperty("bio");
		expect(profile).not.toHaveProperty("followers");
		expect(profile).not.toHaveProperty("avatar");
		expect(profile).not.toHaveProperty("fanClubName");
	});

	it("空简介不是一格数据,bio 为空串时结果里没有 bio", async () => {
		await writer.prepareWrite(A)({ name: "甲", bio: "旧简介" });
		await writer.prepareWrite(A)({ bio: "" });
		expect(subscriptionState.get(A)?.cachedProfile).not.toHaveProperty("bio");
	});

	it("同一个 writer 的两次 write 交错:后一条不拿前一条的旧资料整份盖回去", async () => {
		const NEW_AVATAR = `${"c".repeat(64)}.png`;
		await subscriptionState.patch(A, {
			cachedProfile: { name: "旧名字", avatar: OLD_AVATAR, refreshedAt: "old" },
		});

		// 先发的那条没带头像 → 卡在「续期旧头像」;后发的那条带着新头像与粉丝团名。
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		keep.mockImplementation(async () => {
			await gate;
			return true;
		});

		const first = writer.prepareWrite(A)({ name: "拉的" });
		const second = writer.prepareWrite(A)({ name: "报的", avatar: NEW_AVATAR, fanClubName: "团" });
		release();
		await Promise.all([first, second]);

		expect(subscriptionState.get(A)?.cachedProfile).toMatchObject({
			name: "报的",
			avatar: NEW_AVATAR,
			fanClubName: "团",
		});
	});

	it("写到一半订阅被删并 prune:放闸后不留孤儿资料", async () => {
		await subscriptionState.patch(A, {
			cachedProfile: { name: "甲", avatar: OLD_AVATAR, refreshedAt: "old" },
		});

		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		keep.mockImplementation(async () => {
			await gate;
			return true;
		});

		const pending = writer.prepareWrite(A)({ name: "拉的" });
		await vi.waitFor(() => expect(keep).toHaveBeenCalledWith(OLD_AVATAR));
		gone.add(A);
		await subscriptionState.prune([]);
		release();
		await pending;

		expect(subscriptionState.get(A)).toBeUndefined();
	});

	it("窗口里两次 announce 合成一次,同一订阅只出现一次", () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

		writer.announce([A]);
		writer.announce([A]);
		vi.advanceTimersByTime(29);
		expect(announced).toEqual([]);
		vi.advanceTimersByTime(1);
		expect(announced).toEqual([[A]]);
		vi.advanceTimersByTime(100);
		expect(announced).toEqual([[A]]);
	});

	it("announce([]) 不发事件", () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

		writer.announce([]);
		vi.advanceTimersByTime(100);
		expect(announced).toEqual([]);
	});
});

describe("profile-cache 新建时种资料(seed)", () => {
	it("这条订阅还没有资料 → 种下,回 true;build 跑一次", async () => {
		const build = vi.fn(async () => ({ name: "候选", avatar: OLD_AVATAR, followers: 42 }));

		expect(await writer.seed(A, build)).toBe(true);
		expect(build).toHaveBeenCalledTimes(1);
		const profile = subscriptionState.get(A)?.cachedProfile;
		expect(profile).toMatchObject({ name: "候选", avatar: OLD_AVATAR, followers: 42 });
		expect(profile?.refreshedAt).toBeTypeOf("string");
	});

	it("已经有资料(拓展先报了)→ 不动,回 false;build 不跑,头像不存", async () => {
		await subscriptionState.patch(A, { cachedProfile: { name: "先报的", refreshedAt: "old" } });
		const build = vi.fn(async () => ({ name: "候选" }));

		expect(await writer.seed(A, build)).toBe(false);
		expect(build).not.toHaveBeenCalled();
		expect(subscriptionState.get(A)?.cachedProfile).toEqual({
			name: "先报的",
			refreshedAt: "old",
		});
	});

	it("排在同一订阅先排进来的写后面:先报的那次写完,种资料看见了就不动", async () => {
		const reported = writer.prepareWrite(A)({ name: "先报的" });
		const build = vi.fn(async () => ({ name: "候选" }));
		const seeded = writer.seed(A, build);

		expect(await reported).toBe(true);
		expect(await seeded).toBe(false);
		expect(build).not.toHaveBeenCalled();
		expect(subscriptionState.get(A)?.cachedProfile?.name).toBe("先报的");
	});

	it("订阅已经删了 → 不种,build 不跑", async () => {
		gone.add(A);
		const build = vi.fn(async () => ({ name: "候选" }));

		expect(await writer.seed(A, build)).toBe(false);
		expect(build).not.toHaveBeenCalled();
		expect(subscriptionState.get(A)).toBeUndefined();
	});
});

function roomWriter(store: SubscriptionStateStore) {
	const baselines = createChangeBaselines({
		field: "roomBaselines",
		store,
		bus,
		logger: makeLogger(),
		defaults: () => ({
			...DEFAULT_FEATURE_FLAGS,
			liveTitle: true,
			liveArea: true,
			liveCover: true,
		}),
		subscription: () => subscription,
		listSubscriptions: () => [subscription],
	});
	const controller = new AbortController();
	return {
		report: (details: LiveRoomProfile) =>
			updateRoomProfile(store, changes, A, details, controller.signal, baselines.capture(A), keep),
		dispose() {
			controller.abort();
			baselines.dispose();
		},
	};
}

// 将运行态目录临时换成普通文件，让真实的原子写入失败，再恢复原有数据。
async function failWrite(write: () => Promise<unknown>) {
	const dir = join(dataDir, "runtime");
	const saved = join(dataDir, "saved");
	await rename(dir, saved);
	try {
		await writeFile(dir, "x");
		await expect(write()).rejects.toThrow();
	} finally {
		await rm(dir);
		await rename(saved, dir);
	}
}

it("房间资料落盘失败后重试，仍从上次成功保存的标题推送一次", async () => {
	const room = roomWriter(subscriptionState);
	await room.report({ title: "甲" });
	await failWrite(() => room.report({ title: "乙" }));
	expect(changes).not.toHaveBeenCalled();
	await room.report({ title: "乙" });
	await room.report({ title: "乙" });
	expect(changes.mock.calls.map(([e]) => [e.before, e.after])).toEqual([["甲", "乙"]]);
	room.dispose();
});

function setNameReminder(profileName: boolean) {
	subscription.overrides.features = { ...subscription.overrides.features, profileName };
	bus.emit("subscription-changed", { ops: [{ kind: "update", sub: subscription }] });
}

it.each(["恢复刷新", "没有上报"])(
	"关闭改名提醒时清除失败，期间%s，重开并重启不补推",
	async (scenario) => {
		await writer.prepareWrite(A)({ name: "甲" });
		vi.spyOn(subscriptionState, "patch").mockRejectedValueOnce(new Error("disk full"));
		setNameReminder(false);
		if (scenario === "恢复刷新") {
			await writer.prepareWrite(A)({ name: "乙" });
			expect(subscriptionState.get(A)?.profileBaselines).not.toContain("profileName");
		}
		setNameReminder(true);
		await restartWriter();
		await writer.prepareWrite(A)({ name: "丙" });
		await writer.prepareWrite(A)({ name: "丁" });
		expect(changes.mock.calls.map(([e]) => [e.before, e.after])).toEqual([["丙", "丁"]]);
	},
);

it("改名提醒重新启用后首次落盘失败，下一次成功写入只建立基线", async () => {
	await writer.prepareWrite(A)({ name: "甲" });
	for (const enabled of [false, true]) {
		subscription.enabled = enabled;
		bus.emit("subscription-changed", { ops: [{ kind: "update", sub: subscription }] });
	}
	await writer.prepareWrite(A)({ followers: 1 });
	await failWrite(() => writer.prepareWrite(A)({ name: "乙" }));
	await writer.prepareWrite(A)({ name: "丙" });
	expect(changes).not.toHaveBeenCalled();
	await restartWriter();
	await writer.prepareWrite(A)({ name: "丁" });
	expect(changes.mock.calls.map(([e]) => [e.before, e.after])).toEqual([["丙", "丁"]]);
});

it("首笔签名写入期间关闭改名提醒，快照和关闭操作落盘后重启仍比较签名", async () => {
	await writer.prepareWrite(A)({ name: "甲" });
	const patch = subscriptionState.patch.bind(subscriptionState);
	// 磁盘只够本次快照和一次开关更新，不能依赖第三次补写来恢复签名。
	vi.spyOn(subscriptionState, "patch")
		.mockImplementationOnce((id, partial) => {
			const writing = patch(id, partial);
			setNameReminder(false);
			return writing;
		})
		.mockImplementationOnce(patch)
		.mockRejectedValue(new Error("disk full"));
	await writer.prepareWrite(A)({ name: "甲", bio: "原签名" });
	setNameReminder(true);
	await restartWriter();
	await writer.prepareWrite(A)({ name: "乙", bio: "新签名" });
	expect(changes.mock.calls.map(([e]) => [e.before, e.after])).toEqual([["原签名", "新签名"]]);
});

it("首笔写入途中重新开启改名提醒，重启后只比较持续开启的签名", async () => {
	const patch = subscriptionState.patch.bind(subscriptionState);
	vi.spyOn(subscriptionState, "patch").mockImplementationOnce((id, partial) => {
		const writing = patch(id, partial);
		setNameReminder(false);
		setNameReminder(true);
		return writing;
	});
	await writer.prepareWrite(A)({ name: "甲", bio: "旧签名" });
	await restartWriter();
	await writer.prepareWrite(A)({ name: "乙", bio: "新签名" });
	expect(changes.mock.calls.map(([e]) => e.feature)).toEqual(["profileBio"]);
});

it("删除孤立订阅的写入失败时保留资料和图库引用", async () => {
	await writer.prepareWrite(A)({ name: "甲", avatar: OLD_AVATAR });
	await failWrite(() => subscriptionState.prune([]));
	expect(subscriptionState.get(A)?.cachedProfile?.name).toBe("甲");
	expect(await subscriptionState.listImageRefs()).toEqual([OLD_AVATAR]);
	await subscriptionState.prune([]);
	expect(subscriptionState.get(A)).toBeUndefined();
});

it("房间资料独立落盘，重启后仅提醒实际变化，局部更新、重复上报不误报", async () => {
	const first = roomWriter(subscriptionState);
	await first.report({ title: "旧标题", category: "聊天", coverRevision: "v1" });
	first.dispose();
	const restored = createSubscriptionStateStore({ dataRoot: dataDir, logger: makeLogger() });
	await restored.load();
	expect(restored.get(A)?.roomBaselines).toEqual(["liveTitle", "liveArea", "liveCover"]);
	expect(restored.get(A)?.cachedLiveRoom).toEqual({
		title: "旧标题",
		category: "聊天",
		coverRevision: "v1",
	});
	const next = roomWriter(restored);
	await next.report({ coverRevision: "v1" });
	expect(changes).not.toHaveBeenCalled();
	await next.report({ title: "新标题" });
	const details = { title: "新标题", category: "音乐", coverRevision: "v2" };
	await next.report(details);
	await next.report(details);
	expect(changes.mock.calls.map(([v]) => [v.feature, v.before, v.after])).toEqual([
		["liveTitle", "旧标题", "新标题"],
		["liveArea", "聊天", "音乐"],
		["liveCover", undefined, undefined],
	]);
	next.dispose();
	await restored.close();
});

it("来源只给图库引用也能比较固定封面，补报相同图片不重复提醒", async () => {
	const room = roomWriter(subscriptionState);
	const second = "b".repeat(64) + ".png";
	for (const ref of [OLD_AVATAR, second, second]) {
		await room.report({ cover: { ref } });
	}
	expect(
		changes.mock.calls.map(([event]) => [event.feature, event.previousImage, event.image.ref]),
	).toEqual([["liveCover", OLD_AVATAR, second]]);
	expect(await subscriptionState.listImageRefs()).toEqual([second]);
	room.dispose();
});

it("固定封面只存当前引用，同图换版本不提醒，获取失败后补图不重推", async () => {
	const room = roomWriter(subscriptionState);
	const second = "b".repeat(64) + ".png";
	const report = (coverRevision: string, ref?: string) =>
		room.report({ coverRevision, ...(ref && { cover: { ref } }) });
	await report("a", OLD_AVATAR);
	await report("a", OLD_AVATAR);
	expect(await subscriptionState.listImageRefs()).toEqual([OLD_AVATAR]);
	await report("b", OLD_AVATAR);
	expect(changes).not.toHaveBeenCalled();
	await report("c", second);
	expect(keep).toHaveBeenCalledWith(OLD_AVATAR);
	expect(changes.mock.calls[0]?.[0]).toMatchObject({
		previousImage: OLD_AVATAR,
		image: { ref: second },
	});
	expect(await subscriptionState.listImageRefs()).toEqual([second]);
	await report("d");
	expect(await subscriptionState.listImageRefs()).toEqual([]);
	await report("d", OLD_AVATAR);
	expect(await subscriptionState.listImageRefs()).toEqual([OLD_AVATAR]);
	expect(changes).toHaveBeenCalledTimes(2);
	keep.mockImplementationOnce(async () => {
		room.dispose();
		return true;
	});
	await report("e", second);
	expect(await subscriptionState.listImageRefs()).toEqual([OLD_AVATAR]);
});
