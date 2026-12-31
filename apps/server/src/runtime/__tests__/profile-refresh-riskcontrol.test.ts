/** 资料定时刷新使用独立 Cron。按来源错峰，风控与退避交给来源处理。 */

import { fail, type GlobalSettings, ok } from "@bilibili-notify/internal";
import { afterEach, assert, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { fakeProfileImages } from "../../__tests__/support/profile-images.js";
import { deferred } from "../../__tests__/support/track-context.js";

const cronMock = vi.hoisted(() => {
	const instances: Array<{ cronTime: string; onTick: () => void }> = [];
	class FakeCronJob {
		nextDates() {
			return [1000, 601_000].map((ms) => ({ toMillis: () => Date.now() + ms }));
		}
		nextDate() {
			return { toMillis: () => Date.now() + 600_000 };
		}
		isActive = false;
		constructor(
			public cronTime: string,
			public onTick: () => void,
		) {
			instances.push(this);
		}
		start(): void {
			this.isActive = true;
		}
		stop(): void {
			this.isActive = false;
		}
	}
	return { instances, FakeCronJob };
});
vi.mock("cron", () => ({ CronJob: cronMock.FakeCronJob }));

const { startMigratedProfileRefresh } = await import("./profile-refresh-support.js");
const { createNodeMessageBus } = await import("../message-bus.js");

const GLOBALS = {
	profileRefreshCron: "*/10 * * * *",
} as unknown as GlobalSettings;

const PROFILE = {
	name: "UP",
	bio: "s",
	followers: 100,
	refreshedAt: "x",
};
const CARD = { name: "UP", face: "", sign: "s", fans: 100 };

function baseDeps(over: {
	subscriptions: Array<{
		id: string;
		identity: { sourceKey: string; externalId: string };
		enabled: boolean;
	}>;
	fetchUserCard?: ReturnType<typeof vi.fn>;
	rtGet?: ReturnType<typeof vi.fn>;
	startup?: boolean;
}) {
	const bus = createNodeMessageBus();
	return {
		bus,
		images: fakeProfileImages(),
		isStatsEnabled: () => true,
		logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never,
		configStore: { getGlobals: () => GLOBALS, patchSubscription: vi.fn() } as never,
		subscriptionStore: { list: () => over.subscriptions } as never,
		subscriptionStateStore: {
			get: over.rtGet ?? vi.fn(() => ({ cachedProfile: { ...PROFILE } })),
			getAll: () => ({}),
			patch: vi.fn(async () => {}),
			prune: vi.fn(async () => {}),
			load: vi.fn(async () => {}),
		} as never,
		fansStore: {
			append: vi.fn(async () => {}),
			findNearestBefore: vi.fn(async () => undefined),
			findEarliest: vi.fn(async () => undefined),
			drop: vi.fn(async () => {}),
		},
		api: {
			fetchUserCard:
				over.fetchUserCard ?? vi.fn(async () => ok({ data: { card: { ...CARD, fans: 1 } } })),
		} as never,
		serviceCtx: {
			setTimeout: (fn: () => void, ms: number) => {
				if (!over.startup && ms === 3000) return { dispose() {} };
				const timer = setTimeout(fn, ms);
				return { dispose: () => clearTimeout(timer) };
			},
			setInterval: vi.fn(() => undefined),
			track: vi.fn(),
			signal: new AbortController().signal,
		} as never,
	};
}

let handle: { dispose(): void } | undefined;

beforeEach(() => {
	cronMock.instances.length = 0;
	vi.restoreAllMocks();
});
afterEach(() => {
	handle?.dispose();
	handle = undefined;
	vi.useRealTimers();
});

describe("profileRefreshCron 解耦", () => {
	it("cron 用 profileRefreshCron(动态轮询那条在 B 站自己的设置里,粉丝轮询不碰)", () => {
		handle = startMigratedProfileRefresh(
			baseDeps({
				subscriptions: [
					{ id: "s1", identity: { sourceKey: "bilibili", externalId: "1" }, enabled: true },
				],
			}),
		);
		expect(cronMock.instances).toHaveLength(1);
		expect(cronMock.instances[0]?.cronTime).toBe("*/10 * * * *");
	});
});

describe("资料错峰刷新", () => {
	it("单条刷新占用来源队列时，跨轮仍会执行已到点的下一条", async () => {
		vi.useFakeTimers();
		const slow = deferred();
		const subscriptions = makeSubscriptions(2);
		const fetchUserCard = vi.fn(async (uid: string) => {
			if (uid === "3") await slow.promise;
			return ok({ data: { card: CARD } });
		});
		const refresh = startMigratedProfileRefresh(
			baseDeps({ subscriptions, fetchUserCard, startup: true }),
		);
		handle = refresh;
		await vi.advanceTimersByTimeAsync(4000);
		cronMock.instances[0]?.onTick();
		await vi.advanceTimersByTimeAsync(598_000);
		subscriptions.push(...makeSubscriptions(3).slice(2));
		const singleRefresh = refresh.refreshSubscription("s3");
		await vi.advanceTimersByTimeAsync(2_000);
		cronMock.instances[0]?.onTick();
		slow.resolve();
		await singleRefresh;
		await vi.advanceTimersByTimeAsync(1);
		expect(fetchUserCard.mock.calls.flat()).toEqual(["1", "2", "3", "1"]);
		await vi.advanceTimersByTimeAsync(599_000);
		expect(fetchUserCard.mock.calls.flat()).toEqual(["1", "2", "3", "1", "2"]);
	});

	it("定时刷新只发一份完整快照，随后成功的订阅单独补行，失败不重发", async () => {
		vi.useFakeTimers();
		const deps = baseDeps({
			subscriptions: makeSubscriptions(3),
			fetchUserCard: vi.fn(async (uid: string) =>
				uid === "2" ? fail("unavailable", "offline") : ok({ data: { card: CARD } }),
			),
		});
		const snapshots: number[] = [];
		const changes: string[] = [];
		deps.bus.on("followers-refreshed", ({ entries }) => snapshots.push(entries.length));
		deps.bus.on("followers-entry-updated", ({ entry }) => changes.push(entry.subscriptionId));
		handle = startMigratedProfileRefresh(deps);
		await vi.advanceTimersByTimeAsync(0);
		cronMock.instances[0]?.onTick();
		await vi.advanceTimersByTimeAsync(599_999);
		expect(snapshots).toHaveLength(1);
		expect(changes).toEqual(["s1", "s3"]);
	});

	it.each(["停用", "删除", "修改 Cron", "重置统计", "停止服务"])(
		"%s 后丢弃慢请求后面的待执行任务",
		async (action) => {
			vi.useFakeTimers();
			const slow = deferred();
			const subscriptions = makeSubscriptions(60);
			const fetchUserCard = vi.fn(async (uid: string) => {
				if (uid === "1") await slow.promise;
				return ok({ data: { card: CARD } });
			});
			const deps = baseDeps({ subscriptions, fetchUserCard });
			const globals = { ...GLOBALS };
			const refresh = startMigratedProfileRefresh({
				...deps,
				configStore: {
					getGlobals: () => globals,
					getSubscriptionIds: () => subscriptions.map((subscription) => subscription.id),
				},
			});
			handle = refresh;
			cronMock.instances[0]?.onTick();
			await vi.advanceTimersByTimeAsync(11_000);
			if (action === "修改 Cron") {
				globals.profileRefreshCron = "*/5 * * * *";
				deps.bus.emit("config-changed", { scope: "globals" });
			} else if (action === "重置统计") {
				await refresh.reset();
			} else if (action === "停止服务") {
				refresh.dispose();
			} else {
				const second = subscriptions[1];
				assert.isDefined(second);
				if (action === "删除") subscriptions.splice(1, 1);
				else second.enabled = false;
				deps.bus.emit("subscription-changed", {
					ops: [{ kind: action === "删除" ? "remove" : "update", sub: second as never }],
				});
			}
			slow.resolve();
			await vi.advanceTimersByTimeAsync(15_000);
			expect(fetchUserCard.mock.calls.flat()).not.toContain("2");
			if (action === "停用" || action === "删除") expect(fetchUserCard).toHaveBeenCalledWith("3");
			else expect(fetchUserCard).toHaveBeenCalledTimes(1);
			if (action === "重置统计") expect(deps.fansStore.append).not.toHaveBeenCalled();
		},
	);

	it("启动按无缓存、旧缓存、新缓存错峰，跨到整点也不重新挤在一起", async () => {
		vi.useFakeTimers();
		const fetchUserCard = vi.fn(async (_uid: string) => ok({ data: { card: CARD } }));
		const rtGet = vi.fn((id: string) =>
			id === "s2"
				? undefined
				: {
						cachedProfile: { ...PROFILE, refreshedAt: id === "s3" ? "2026-01-01" : "2026-02-01" },
					},
		);
		handle = startMigratedProfileRefresh(
			baseDeps({ subscriptions: makeSubscriptions(3), fetchUserCard, rtGet, startup: true }),
		);
		await vi.advanceTimersByTimeAsync(2_999);
		expect(fetchUserCard).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		expect(fetchUserCard.mock.calls).toEqual([["2"]]);
		await vi.advanceTimersByTimeAsync(1000);
		cronMock.instances[0]?.onTick();
		await vi.advanceTimersByTimeAsync(198_999);
		expect(fetchUserCard).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(1);
		expect(fetchUserCard).toHaveBeenLastCalledWith("3");
		await vi.advanceTimersByTimeAsync(200_000);
		expect(fetchUserCard.mock.calls).toEqual([["2"], ["3"], ["1"]]);
		// 第一次整点在启动后 1 秒，此后每 10 分钟触发一次。
		await vi.advanceTimersByTimeAsync(201_000);
		cronMock.instances[0]?.onTick();
		await vi.advanceTimersByTimeAsync(399_000);
		expect(fetchUserCard.mock.calls.slice(3)).toEqual([["2"], ["3"], ["1"]]);
	});

	it("请求慢过间隔时从实际发起时刻顺延，不连续补发", async () => {
		vi.useFakeTimers();
		const first = deferred();
		const fetchUserCard = vi.fn(async (uid: string) => {
			if (uid === "1") await first.promise;
			return ok({ data: { card: CARD } });
		});
		handle = startMigratedProfileRefresh(
			baseDeps({ subscriptions: makeSubscriptions(60), fetchUserCard }),
		);
		cronMock.instances[0]?.onTick();
		await vi.advanceTimersByTimeAsync(12_000);
		first.resolve();
		await vi.advanceTimersByTimeAsync(0);
		expect(fetchUserCard).toHaveBeenCalledTimes(2);
		await vi.advanceTimersByTimeAsync(9_999);
		expect(fetchUserCard).toHaveBeenCalledTimes(2);
		await vi.advanceTimersByTimeAsync(1);
		expect(fetchUserCard).toHaveBeenLastCalledWith("3");
	});

	it("延迟的请求还没返回时，手动跑整轮应跳过", async () => {
		vi.useFakeTimers();
		const slow = deferred();
		const fetchUserCard = vi.fn(async (uid: string) => {
			if (uid === "2") await slow.promise;
			return ok({ data: { card: CARD } });
		});
		const refresh = startMigratedProfileRefresh(
			baseDeps({ subscriptions: makeSubscriptions(2), fetchUserCard }),
		);
		handle = refresh;
		cronMock.instances[0]?.onTick();
		await vi.advanceTimersByTimeAsync(300_000);
		expect(fetchUserCard).toHaveBeenCalledTimes(2);
		const manual = refresh.pollNow();
		slow.resolve();
		expect(await manual).toBe(false);
		expect(fetchUserCard).toHaveBeenCalledTimes(2);
	});

	it("一个订阅命中 -352 只跳过它,同来源下一条照刷;下一拍仍然照常问", async () => {
		vi.useFakeTimers();
		const fetchUserCard = vi.fn(async (uid: string) =>
			uid === "1"
				? fail("rate_limited", "blocked", { upstreamCode: -352 })
				: ok({ data: { card: { ...CARD, name: "UP2", fans: 5 } } }),
		);
		handle = startMigratedProfileRefresh(
			baseDeps({ subscriptions: makeSubscriptions(2), fetchUserCard }),
		);

		cronMock.instances[0]?.onTick();
		await vi.advanceTimersByTimeAsync(299_999);
		expect(fetchUserCard).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(1);
		expect(fetchUserCard.mock.calls.map(([uid]) => uid)).toEqual(["1", "2"]);

		// 第 5 分钟刚拉完第二条，下一拍是第 10 分钟。
		await vi.advanceTimersByTimeAsync(300_000);
		cronMock.instances[0]?.onTick();
		await vi.advanceTimersByTimeAsync(300_000);
		expect(fetchUserCard).toHaveBeenCalledTimes(4);
	});

	it.each(["单条", "整轮"])("%s刷新接管待执行订阅，不在原定时间再拉", async (mode) => {
		vi.useFakeTimers();
		const fetchUserCard = vi.fn(async (_uid: string) => ok({ data: { card: CARD } }));
		const refresh = startMigratedProfileRefresh(
			baseDeps({ subscriptions: makeSubscriptions(2), fetchUserCard }),
		);
		handle = refresh;
		cronMock.instances[0]?.onTick();
		await vi.advanceTimersByTimeAsync(1);
		if (mode === "整轮") expect(await refresh.pollNow()).toBe(true);
		else await refresh.refreshSubscription("s2");
		const expected = mode === "整轮" ? ["1", "1", "2"] : ["1", "2"];
		expect(fetchUserCard.mock.calls.flat()).toEqual(expected);
		await vi.advanceTimersByTimeAsync(300_000);
		expect(fetchUserCard.mock.calls.flat()).toEqual(expected);
	});
});

function makeSubscriptions(count: number) {
	return Array.from({ length: count }, (_, i) => ({
		id: "s" + (i + 1),
		identity: { sourceKey: "bilibili", externalId: String(i + 1) },
		enabled: true,
	}));
}
