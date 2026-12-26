/**
 * 定时锐评调度器。
 *
 * 与手动推送最大的差别是**没人在场**:到点了生成不出来、群把机器人踢了、审批没人
 * 理,全都得自己有个交代。所以这里测的重点不是「顺利时发没发」,而是每条不顺的路
 * 上主人到底知不知情。
 *
 * cron 走 FakeCronJob 捕获 onTick(同 profile-refresh / dynamic-poller 的套路),不真排程。
 */

import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GlobalSettings } from "@bilibili-notify/internal";
import { fail, makeDefaultGlobalSettings } from "@bilibili-notify/internal";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { storageWriteGate } from "../../__tests__/support/storage-write-gate.js";
import {
	makeTrackingContext,
	stillPending,
	type TrackingContext,
} from "../../__tests__/support/track-context.js";
import { i18n } from "../../i18n/index.js";

/** 测试替身的统一收口 —— 只填被测路径真正读到的字段,其余不为测试再造一遍类型。 */
// oxlint-disable-next-line typescript/no-explicit-any -- 见上
type Any = any;

const cronMock = vi.hoisted(() => {
	const instances: Array<{
		cronTime: string;
		onTick: () => void;
		stopped: boolean;
		timezone?: string;
	}> = [];
	class FakeCronJob {
		isActive = false;
		stopped = false;
		constructor(
			public cronTime: string,
			public onTick: () => void,
			_onComplete?: unknown,
			_start?: boolean,
			public timezone?: string,
		) {
			// 与真实 CronJob 一致:表达式解析不了就同步抛。调度器不 catch 的话
			// 整个独立端会在启动期崩掉(profile-refresh 注释里记着这个坑)。
			if (cronTime === "不是 cron") throw new Error("Unknown cron expression");
			instances.push(this);
		}
		start() {
			this.isActive = true;
		}
		stop() {
			this.isActive = false;
			this.stopped = true;
		}
	}
	return { instances, FakeCronJob };
});

vi.mock("cron", () => ({ CronJob: cronMock.FakeCronJob }));

// 落盘函数前的闸默认敞开;只有「登记进 track」那条用例才 hold(见 support/storage-write-gate.ts)。
vi.mock("@bilibili-notify/storage", async (importOriginal) => {
	const { gateStorageWrites } = await import("../../__tests__/support/storage-write-gate.js");
	return gateStorageWrites(await importOriginal<typeof import("@bilibili-notify/storage")>());
});

/**
 * 生成失败的两个样本 —— 与 roast-generate.ts 里那两种失败同码同话(生成失败自带码与给人看的话,
 * 调度器只取 `message` 私聊,不再翻 `kind`)。
 */
const TOO_FEW_UPS = fail("not_configured", "至少要订阅 2 位 UP 主才评得出鸽王");
const NO_DATA = fail("not_found", "该 UP 主暂无统计数据");

const generateBoardRoast = vi.hoisted(() => vi.fn());
const generateSoloRoast = vi.hoisted(() => vi.fn());
const deliverRoast = vi.hoisted(() => vi.fn());
const buildRoastPayload = vi.hoisted(() => vi.fn());

vi.mock("../../stats/roast-generate.js", async (orig) => ({
	...(await orig<Record<string, unknown>>()),
	generateBoardRoast,
	generateSoloRoast,
}));
vi.mock("../../stats/roast-deliver.js", async (orig) => ({
	...(await orig<Record<string, unknown>>()),
	deliverRoast,
	buildRoastPayload,
}));

const { createRoastScheduler } = await import("../roast-scheduler.js");
const { createRoastDraftStore, ROAST_DRAFTS_FILE } = await import("../roast-draft-store.js");

const BOARD_RESULT = {
	pushText: "本周榜单",
	pigeon: { subscriptionId: "s1", reason: "鸽" },
	diligent: { subscriptionId: "s2", reason: "勤" },
	roast: [],
	scores: [],
};

const logger = {
	debug: vi.fn(),
	info: vi.fn(),
	warn: vi.fn(),
	error: vi.fn(),
} as Any;

let dataDir: string;
let ctx: TrackingContext;

/** 真实临时目录 —— 草稿库本来就要落盘,假目录只会测出 ENOENT。 */
function memDrafts() {
	return createRoastDraftStore({ dataRoot: dataDir, logger });
}

let globals: GlobalSettings;
let tellMaster: ReturnType<typeof vi.fn>;
let tellMasterPayload: ReturnType<typeof vi.fn>;
/** 目标表。跑之前会看目标是不是停用了,所以夹具里的目标得带 enabled 与 connectionId。 */
let targetsTable: Array<{ id: string; enabled: boolean; connectionId: string }>;
const ADAPTER = "a1";

function makeScheduler(
	over: {
		subs?: Array<Record<string, unknown>>;
		groups?: Array<Record<string, unknown>>;
		groupSignal?: () => AbortSignal | undefined;
		/** 订阅 id → 资料缓存(名字)。 */
		profiles?: Record<string, { name: string }>;
	} = {},
) {
	const drafts = memDrafts();
	tellMaster = vi.fn(async () => {});
	tellMasterPayload = vi.fn(async () => {});
	const deps = {
		runtime: {
			pipeline: {
				extensionPlatformLabel: (id: string) => (id === "douyin" ? "抖音" : undefined),
				imageRenderer: null,
				push: { groupSignal: over.groupSignal ?? (() => undefined) },
			},
			serviceCtx: { logger, setTimeout: () => ({ dispose() {} }), track: ctx.track },
			subscriptionStateStore: { get: (id: string) => ({ cachedProfile: over.profiles?.[id] }) },
			sourceRegistry: {
				get: (id: string) =>
					id === "bilibili" ? { descriptor: { label: "B 站", externalIdNoun: "UID" } } : undefined,
			},
		},
		store: {
			getGlobals: () => globals,
			getSubscriptions: () => over.subs ?? [],
			getSubscriptionGroups: () => over.groups ?? [],
			getTargets: () => targetsTable,
			getConnections: () => [{ id: ADAPTER, enabled: true }],
		},
	} as Any;
	const sched = createRoastScheduler({
		deps,
		drafts,
		logger,
		fetchOverview: async () => ({ days: 7, rows: [] }),
		tellMaster: tellMaster as Any,
		tellMasterPayload: tellMasterPayload as Any,
	});
	return { sched, drafts };
}

beforeEach(() => {
	dataDir = mkdtempSync(join(tmpdir(), "roast-sched-"));
	ctx = makeTrackingContext();
	storageWriteGate.reset();
	cronMock.instances.length = 0;
	globals = makeDefaultGlobalSettings();
	targetsTable = [
		{ id: "t1", enabled: true, connectionId: ADAPTER },
		{ id: "t2", enabled: true, connectionId: ADAPTER },
	];
	generateBoardRoast.mockReset().mockResolvedValue({ ok: true, result: BOARD_RESULT });
	generateSoloRoast.mockReset().mockResolvedValue({ ok: true, result: BOARD_RESULT });
	deliverRoast.mockReset().mockResolvedValue({
		mode: "text",
		sent: ["t1"],
		skipped: [],
		failed: [],
		text: "x",
	});
	buildRoastPayload.mockReset().mockResolvedValue({
		mode: "text",
		text: "本周榜单正文",
		payload: { kind: "text", text: "本周榜单正文" },
	});
});

afterEach(() => {
	i18n.set({ locale: "zh-CN", voice: "maid" });
	storageWriteGate.reset();
	rmSync(dataDir, { recursive: true, force: true });
});

describe("调度器私聊在执行时取当前语言，不改原始结果与目标快照", () => {
	it.each([
		{
			locale: "en" as const,
			noTargets: "Weekly report was not sent: no push targets are configured.",
			paused: "Weekly report was not sent: all configured push targets are disabled.",
			failed: "Weekly report was not sent: 原始失败 {label}",
			guide: (id: string) =>
				`Weekly report is ready and awaiting approval.\nReply “y ${id}” to send or “n ${id}” to discard.\nIt expires after 48 hours without a reply.`,
			delivered:
				"This review: delivery finished. Successful targets: 1; failed targets: 1.\nt2: 发送原话 {sent}",
			solo: "Review of 作者 {name} was not sent: no push targets are configured.",
			missing: "This subscription is no longer in the subscription list.",
			stopped: "The scheduler has stopped.",
		},
		{
			locale: "ja" as const,
			noTargets: "週報は送信されませんでした：送信先が設定されていません。",
			paused: "週報は送信されませんでした：設定された送信先がすべて無効です。",
			failed: "週報は送信されませんでした：原始失败 {label}",
			guide: (id: string) =>
				`週報を生成しました。承認を待っています。\n送信するには「y ${id}」、破棄するには「n ${id}」と返信してください。\n48時間返信がなければ期限切れになります。`,
			delivered: "このレビューの送信処理が完了しました：成功1件、失敗1件。\nt2：发送原话 {sent}",
			solo: "作者 {name}のレビューは送信されませんでした：送信先が設定されていません。",
			missing: "この購読は購読リストにありません。",
			stopped: "スケジューラーは停止しています。",
		},
		{
			locale: "zh-TW" as const,
			noTargets: "榜單週報未發送：尚未設定推播目標。",
			paused: "榜單週報未發送：設定的推播目標皆已停用。",
			failed: "榜單週報未發送：原始失败 {label}",
			guide: (id: string) =>
				`榜單週報已產生，等待核准。\n回覆「y ${id}」發送，「n ${id}」捨棄。\n48 小時未回覆將自動作廢。`,
			delivered: "這份銳評發送完畢：1 個目標成功，1 個失敗。\nt2：发送原话 {sent}",
			solo: "作者 {name} 的銳評未發送：尚未設定推播目標。",
			missing: "這筆訂閱已不在訂閱清單中。",
			stopped: "排程器已停止。",
		},
	])("$locale：生成与发送各失败阶段如实通知，不额外发送", async (words) => {
		globals.roastSchedule = {
			...globals.roastSchedule,
			targets: [],
			approval: false,
			notifyOnError: true,
		};
		const sub = {
			id: "e1",
			identity: { sourceKey: "other", externalId: "raw" },
			overrides: {},
			roastSchedule: { ...globals.roastSchedule, targets: [] },
		};
		const { sched, drafts } = makeScheduler({
			subs: [sub],
			profiles: { e1: { name: "作者 {name}" } },
		});
		i18n.set({ locale: words.locale, voice: "plain" });
		expect(await sched.runBoardOnce()).toEqual({ kind: "no-targets" });
		expect(tellMaster).toHaveBeenLastCalledWith(words.noTargets);
		globals.roastSchedule.targets = ["t1"];
		targetsTable = targetsTable.map((target) => ({ ...target, enabled: false }));
		expect(await sched.runBoardOnce()).toEqual({ kind: "no-targets" });
		expect(tellMaster).toHaveBeenLastCalledWith(words.paused);
		expect(generateBoardRoast).not.toHaveBeenCalled();
		targetsTable = targetsTable.map((target) => ({ ...target, enabled: true }));
		generateBoardRoast.mockResolvedValueOnce(fail("unavailable", "原始失败 {label}"));
		expect(await sched.runBoardOnce()).toEqual({
			kind: "gen-failed",
			code: "unavailable",
			message: "原始失败 {label}",
		});
		expect(tellMaster).toHaveBeenLastCalledWith(words.failed);
		expect(deliverRoast).not.toHaveBeenCalled();
		globals.roastSchedule.approval = true;
		const pending = await sched.runBoardOnce();
		const draft = drafts.list()[0];
		if (!draft) throw new Error("待审草稿未写入");
		expect(pending).toEqual({ kind: "pending-approval", draftId: draft?.id });
		expect(draft).toMatchObject({ targets: ["t1"], result: BOARD_RESULT });
		expect(tellMasterPayload).toHaveBeenLastCalledWith({
			kind: "text",
			text: `本周榜单正文\n\n${words.guide(draft.id)}`,
		});
		expect(deliverRoast).not.toHaveBeenCalled();
		deliverRoast.mockResolvedValueOnce({
			mode: "text",
			sent: ["t1"],
			skipped: [],
			failed: [{ targetId: "t2", failure: fail("unavailable", "发送原话 {sent}") }],
			text: "模型原文",
		});
		await sched.deliverApproved({
			kind: "solo",
			subscriptionId: "gone",
			days: 7,
			targets: ["t1", "t2"],
			result: BOARD_RESULT,
		});
		expect(tellMaster).toHaveBeenLastCalledWith(words.delivered);
		expect(deliverRoast).toHaveBeenCalledTimes(1);
		expect(deliverRoast.mock.calls[0]?.[1]).toMatchObject({
			targetIds: ["t1", "t2"],
			result: BOARD_RESULT,
		});
		await sched.runSoloOnce("e1");
		expect(tellMaster).toHaveBeenLastCalledWith(words.solo);
		expect(await sched.runSoloOnce("missing")).toEqual({
			kind: "gen-failed",
			code: "not_found",
			message: words.missing,
		});
		sched.stop();
		expect(await sched.runBoardOnce()).toEqual({
			kind: "gen-failed",
			code: "unavailable",
			message: words.stopped,
		});
	});
});

describe("调度器 — 排程", () => {
	it("关着的时候一条 job 都不建", () => {
		const { sched } = makeScheduler();
		sched.start();
		expect(cronMock.instances).toHaveLength(0);
	});

	it("开了就按配置的 cron 建一条", () => {
		globals.roastSchedule = { ...globals.roastSchedule, enabled: true, cron: "0 9 * * 1" };
		const { sched } = makeScheduler();
		sched.start();
		expect(cronMock.instances.map((i) => i.cronTime)).toEqual(["0 9 * * 1"]);
	});

	it("cron 写错了 → 记 error 但不抛,进程不能因为一个配置错误而挂", () => {
		globals.roastSchedule = { ...globals.roastSchedule, enabled: true, cron: "不是 cron" };
		const { sched } = makeScheduler();
		expect(() => sched.start()).not.toThrow();
		expect(logger.error).toHaveBeenCalled();
	});

	it("每位开了单人锐评的 UP 各一条 job", () => {
		const subs = [
			{
				id: "s1",
				identity: { sourceKey: "bilibili", externalId: "1" },
				roastSchedule: { enabled: true, cron: "0 9 * * 2", days: 7, targets: [] },
			},
			{
				id: "s2",
				identity: { sourceKey: "bilibili", externalId: "2" },
				roastSchedule: { enabled: false, cron: "0 9 * * 3", days: 7, targets: [] },
			},
		];
		const { sched } = makeScheduler({ subs });
		sched.start();
		expect(cronMock.instances.map((i) => i.cronTime)).toEqual(["0 9 * * 2"]);
	});
});

describe("调度器 — 到点之后", () => {
	function armed(over: Record<string, unknown> = {}) {
		globals.roastSchedule = {
			...globals.roastSchedule,
			enabled: true,
			targets: ["t1", "t2"],
			...over,
		};
		return makeScheduler();
	}

	// 验红:退回 `new Date().getTimezoneOffset()`,纽约那条红(开发机在 UTC+8,CI 在 UTC)。
	it("统计窗口的日界按设置里的全局时区切:一月纽约 300,默认值下 -480", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(new Date("2026-01-15T12:00:00.000Z"));
		try {
			await armed().sched.runBoardOnce();
			expect(generateBoardRoast.mock.calls[0]?.[1]).toMatchObject({ days: 7, tz: -480 });

			globals.timezone = "America/New_York";
			await makeScheduler().sched.runBoardOnce();
			expect(generateBoardRoast.mock.calls[1]?.[1]).toMatchObject({ days: 7, tz: 300 });
		} finally {
			vi.useRealTimers();
		}
	});

	it("生成成功、审批关 → 直接发到配置的所有目标", async () => {
		const { sched } = armed();
		await sched.runBoardOnce();
		expect(deliverRoast).toHaveBeenCalledTimes(1);
		expect(deliverRoast.mock.calls[0]?.[1].targetIds).toEqual(["t1", "t2"]);
	});

	it("生成失败 + notifyOnError 开 → 私聊说清原因,不是干等着", async () => {
		generateBoardRoast.mockResolvedValue(TOO_FEW_UPS);
		const { sched } = armed({ notifyOnError: true });
		await sched.runBoardOnce();
		expect(deliverRoast).not.toHaveBeenCalled();
		expect(tellMaster).toHaveBeenCalledTimes(1);
		expect(String(tellMaster.mock.calls[0]?.[0])).toContain("2 位");
	});

	it("生成失败 + notifyOnError 关 → 只记日志,不打扰", async () => {
		generateBoardRoast.mockResolvedValue(TOO_FEW_UPS);
		const { sched } = armed({ notifyOnError: false });
		await sched.runBoardOnce();
		expect(tellMaster).not.toHaveBeenCalled();
	});

	it("一个目标都没配 → 跳过并说明,不白生成一份扔掉", async () => {
		const { sched } = armed({ targets: [] });
		await sched.runBoardOnce();
		expect(logger.warn).toHaveBeenCalledWith("锐评未配置推送目标，跳过生成", {
			kind: "board",
			subscriptionId: undefined,
		});
		expect(generateBoardRoast).not.toHaveBeenCalled();
		expect(deliverRoast).not.toHaveBeenCalled();
		expect(tellMaster).toHaveBeenCalledTimes(1);
	});

	it("审批开 → 存草稿,群里先不发", async () => {
		const { sched, drafts } = armed({ approval: true });
		await sched.runBoardOnce();
		expect(deliverRoast).not.toHaveBeenCalled();
		expect(drafts.list()).toHaveLength(1);
	});

	it("审批开 → 私聊里必须带上**正文**,否则「过目」根本没东西可看", async () => {
		const { sched } = armed({ approval: true });
		await sched.runBoardOnce();
		// 曾经这条私聊只有「已经生成好了」+ 编号 + 超时说明,一个字的内容都没有。
		// 主人对着它只能盲批 —— 审批这功能整个就是假的。
		const sent = tellMasterPayload.mock.calls[0]?.[0];
		expect(JSON.stringify(sent)).toContain("本周榜单正文");
	});

	it("审批开 → 同一条私聊里也要说清楚怎么批", async () => {
		const { sched, drafts } = armed({ approval: true });
		await sched.runBoardOnce();
		const sent = JSON.stringify(tellMasterPayload.mock.calls[0]?.[0]);
		expect(sent).toContain(drafts.list()[0]?.id);
		expect(sent).toContain("y ");
	});

	it("审批开 + 出图 → 私聊发的就是**将来真发出去的那张卡**,不是文字复述", async () => {
		const buf = Buffer.from("fake-png");
		buildRoastPayload.mockResolvedValue({
			mode: "image",
			text: "本周榜单正文",
			payload: {
				kind: "image",
				image: { buffer: buf, mime: "image/jpeg" },
				caption: "本周榜单正文",
			},
		});
		const { sched } = armed({ approval: true });
		await sched.runBoardOnce();
		const sent = tellMasterPayload.mock.calls[0]?.[0];
		expect(sent.kind).toBe("image");
		expect(sent.image.buffer).toBe(buf);
		// 说明文字挂在 caption 上 —— 图发不出去时那段字是唯一还读得到的东西。
		expect(String(sent.caption)).toContain("本周榜单正文");
	});

	it("审批开 → 草稿记下的是**这一刻**的目标快照", async () => {
		const { sched, drafts } = armed({ approval: true });
		await sched.runBoardOnce();
		expect(drafts.list()[0]?.targets).toEqual(["t1", "t2"]);
	});

	it("部分目标发失败 → 汇总告诉主人哪些没成", async () => {
		deliverRoast.mockResolvedValue({
			mode: "image",
			sent: ["t1"],
			skipped: [],
			failed: [{ targetId: "t2", failure: fail("unavailable", "机器人不在群里") }],
			text: "x",
		});
		const { sched } = armed({ notifyOnError: true });
		await sched.runBoardOnce();
		const msg = String(tellMaster.mock.calls[0]?.[0]);
		expect(msg).toContain("机器人不在群里");
	});

	it("全都发成功 → 不打扰主人(「发成功了」不是需要私聊的事)", async () => {
		const { sched } = armed();
		await sched.runBoardOnce();
		expect(tellMaster).not.toHaveBeenCalled();
	});

	it("一轮里抛出的异常不能逃出 cron 回调 —— 独立端会因 unhandledRejection 关进程", async () => {
		// cron 的回调是同步签名。裸 `void run()` 把 rejected promise 扔进空气,
		// 而 server 的 unhandledRejection 处理器是**直接关掉整个进程**的:草稿
		// 落盘失败这种小事会变成服务停摆。
		globals.roastSchedule = {
			...globals.roastSchedule,
			enabled: true,
			cron: "0 9 * * 1",
			targets: ["t1"],
		};
		generateBoardRoast.mockRejectedValue(new Error("磁盘满了"));
		const { sched } = makeScheduler();
		sched.start();

		const tick = cronMock.instances[0]?.onTick;
		expect(tick).toBeTruthy();
		expect(() => tick?.()).not.toThrow();
		// 微任务跑完,rejection 应该已经被 catch 住并落成一条 error 日志。
		await new Promise((r) => setTimeout(r, 0));
		expect(logger.error).toHaveBeenCalled();
	});

	// 关停(切片 ③):到点这一轮要生成、落草稿、发群。cron 回调是同步签名,不登记的话关停对它一无所知 ——
	// 草稿库在 flush 段关门时它可能还没把草稿交进去,那份待审草稿就丢了。
	it("到点这一轮登记进 track:草稿落盘之后它才落定", async () => {
		globals.roastSchedule = {
			...globals.roastSchedule,
			enabled: true,
			cron: "0 9 * * 1",
			targets: ["t1"],
			approval: true,
		};
		const { sched, drafts } = makeScheduler();
		sched.start();
		storageWriteGate.hold();

		cronMock.instances[0]?.onTick();

		expect(ctx.tracked).toHaveLength(1);
		await storageWriteGate.arrived(); // 草稿的写停在了半路
		expect(await stillPending(ctx.settled())).toBe(true);
		expect(existsSync(join(dataDir, ...ROAST_DRAFTS_FILE))).toBe(false);

		storageWriteGate.release();
		await ctx.settled();
		expect(existsSync(join(dataDir, ...ROAST_DRAFTS_FILE))).toBe(true);
		expect(drafts.list()).toHaveLength(1);
	});

	it("到点这一轮抛错:登记进去的那件事不拒,只记一条 error", async () => {
		globals.roastSchedule = {
			...globals.roastSchedule,
			enabled: true,
			cron: "0 9 * * 1",
			targets: ["t1"],
		};
		generateBoardRoast.mockRejectedValue(new Error("磁盘满了"));
		const { sched } = makeScheduler();
		sched.start();

		cronMock.instances[0]?.onTick();

		expect(ctx.tracked).toHaveLength(1);
		await expect(ctx.tracked[0]).resolves.toBeUndefined();
		expect(logger.error).toHaveBeenCalledWith(
			"锐评轮次因异常终止",
			expect.objectContaining({ error: expect.objectContaining({ message: "磁盘满了" }) }),
		);
	});

	it("私聊自己抛错 → 不影响这一轮的结论(通知是锦上添花)", async () => {
		// 借一条一定会私聊的路(生成失败 + notifyOnError)来触发。
		generateBoardRoast.mockResolvedValue(TOO_FEW_UPS);
		const { sched } = armed({ notifyOnError: true });
		tellMaster.mockRejectedValue(new Error("master unreachable"));
		await expect(sched.runBoardOnce()).resolves.not.toThrow();
	});
});

/**
 * 一轮跑完到底发生了什么 —— 面板上的「试一次」按钮要靠这个返回值说话。
 *
 * cron 那条路不看返回值(它只需要日志与私聊),但按钮点下去必须能回答「成了没、
 * 发给了谁、还是在等我批」。落进日志的结论对着浏览器的人是看不见的。
 */
describe("调度器 — 一轮的结论", () => {
	function armed(over: Record<string, unknown> = {}) {
		globals.roastSchedule = {
			...globals.roastSchedule,
			enabled: true,
			targets: ["t1", "t2"],
			...over,
		};
		return makeScheduler();
	}

	it("直发成功 → sent,带上投递形态与成功条数", async () => {
		deliverRoast.mockResolvedValue({
			mode: "image",
			sent: ["t1", "t2"],
			skipped: [],
			failed: [],
			text: "x",
		});
		const { sched } = armed();
		expect(await sched.runBoardOnce()).toEqual({
			kind: "sent",
			mode: "image",
			sent: 2,
			skipped: [],
			failed: [],
		});
	});

	// 「停用」= 暂停,勾着也不发(与链接解析白名单同一条判定)。
	it("部分目标停用 → 还是 sent,把跳过的目标原样带出来,不算失败", async () => {
		deliverRoast.mockResolvedValue({
			mode: "text",
			sent: ["t1"],
			skipped: ["t2"],
			failed: [],
			text: "x",
		});
		const { sched } = armed();
		expect(await sched.runBoardOnce()).toEqual({
			kind: "sent",
			mode: "text",
			sent: 1,
			skipped: ["t2"],
			failed: [],
		});
		// 跳过不是失败:开着「没发出去时通知我」也不该因为一个停用目标收到通知。
		expect(tellMaster).not.toHaveBeenCalled();
	});

	it("勾的目标全部停用 → no-targets,连模型都不调", async () => {
		targetsTable = targetsTable.map((t) => ({ ...t, enabled: false }));
		const { sched } = armed({ notifyOnError: true });
		expect(await sched.runBoardOnce()).toEqual({ kind: "no-targets" });
		expect(generateBoardRoast).not.toHaveBeenCalled();
		expect(deliverRoast).not.toHaveBeenCalled();
		// 通知里得说清是「都停用了」,不是「没配」—— 主人明明配过。
		expect(String(tellMaster.mock.calls[0]?.[0])).toContain("停用");
	});

	it("部分失败 → 还是 sent,但把失败的目标原样带出来", async () => {
		deliverRoast.mockResolvedValue({
			mode: "text",
			sent: ["t1"],
			skipped: [],
			failed: [{ targetId: "t2", failure: fail("unavailable", "机器人不在群里") }],
			text: "x",
		});
		const { sched } = armed();
		const out = await sched.runBoardOnce();
		expect(out).toMatchObject({ kind: "sent", sent: 1 });
		expect(out.kind === "sent" && out.failed).toEqual([
			{ targetId: "t2", message: "机器人不在群里" },
		]);
	});

	it("一个目标都没配 → no-targets", async () => {
		const { sched } = armed({ targets: [] });
		expect(await sched.runBoardOnce()).toEqual({ kind: "no-targets" });
	});

	it("生成失败 → gen-failed,带上给人看的原因", async () => {
		generateBoardRoast.mockResolvedValue(TOO_FEW_UPS);
		const { sched } = armed();
		const out = await sched.runBoardOnce();
		expect(out.kind).toBe("gen-failed");
		expect(out.kind === "gen-failed" && out.message).toContain("2 位");
		// 码从生成那一步原样带过来,不在调度器里另挑。
		expect(out.kind === "gen-failed" && out.code).toBe("not_configured");
	});

	it("审批开 → pending-approval,带上主人要回的那个编号", async () => {
		const { sched, drafts } = armed({ approval: true });
		const out = await sched.runBoardOnce();
		expect(out).toEqual({ kind: "pending-approval", draftId: drafts.list()[0]?.id });
	});
});

/**
 * 拓展订阅的单人定时锐评(ADR-0020 决策 14 / 18):排程两支都排,到点按**订阅 id** 跑、按订阅 id 发;
 * 日志与私聊里那条叫什么走名字链(资料里的名字 → 身份标签),不写成「UID undefined」。
 */
describe("调度器 — 拓展订阅的单人锐评", () => {
	const EXT = {
		id: "e1",
		identity: { sourceKey: "douyin", externalId: "sec-1" },
		overrides: {},
		roastSchedule: {
			enabled: true,
			cron: "0 9 * * 4",
			days: 14,
			targets: ["t1"],
			approval: false,
			notifyOnError: true,
		},
	};

	it("聚合暂停后立即恢复，生成中的聚合定时锐评仍作废，不带到下个启用周期", async () => {
		const group = {
			id: "group",
			name: "楚河",
			avatarSubscriptionId: "e1",
			enabled: true,
			tagIds: [],
			overrides: {},
			roastSchedule: { ...EXT.roastSchedule },
		};
		const member = { ...EXT, enabled: true, subscriptionGroupId: "group" };
		let cycle = new AbortController();
		const { sched } = makeScheduler({
			subs: [member],
			groups: [group],
			groupSignal: () => cycle.signal,
		});
		sched.start();
		const old = sched.runSoloOnce("group");
		group.enabled = false;
		cycle.abort();
		sched.reconcile();
		group.enabled = true;
		cycle = new AbortController();
		sched.reconcile();
		expect(await old).toMatchObject({ kind: "gen-failed" });
		expect(deliverRoast).not.toHaveBeenCalled();
		await sched.runSoloOnce("group");
		expect(deliverRoast).toHaveBeenCalledOnce();
	});

	it("暂停整组使审批中的聚合草稿作废，恢复后只能审批新一轮", async () => {
		const group = {
			id: "g",
			name: "楚河",
			avatarSubscriptionId: "e1",
			enabled: true,
			tagIds: [],
			overrides: {},
			roastSchedule: { ...EXT.roastSchedule, approval: true },
		};
		const member = { ...EXT, enabled: true, subscriptionGroupId: "g" };
		const { sched, drafts } = makeScheduler({ subs: [member], groups: [group] });
		sched.start();
		await sched.runSoloOnce("g");
		const id = drafts.list()[0]?.id;
		expect(id).toBeTruthy();
		group.enabled = false;
		sched.reconcile();
		group.enabled = true;
		sched.reconcile();
		await ctx.settled();
		expect(drafts.list()).toEqual([]);
		await sched.runSoloOnce("g");
		expect(drafts.list()).toHaveLength(1);
		expect(drafts.list()[0]?.id).not.toBe(id);
	});

	it("聚合暂停撤掉聚合定时任务，旧回调、审批和生成中的内容都不能送出", async () => {
		const group = {
			id: "group",
			name: "楚河",
			avatarSubscriptionId: "e1",
			enabled: true,
			tagIds: [],
			overrides: {},
			roastSchedule: { ...EXT.roastSchedule, approval: true },
		};
		const member = { ...EXT, enabled: true, subscriptionGroupId: "group" };
		const { sched, drafts } = makeScheduler({ subs: [member], groups: [group] });
		sched.start();
		await sched.runSoloOnce("group");
		const draft = drafts.list()[0];
		if (!draft) throw new Error("没落草稿");
		group.roastSchedule.approval = false;
		const generating = sched.runSoloOnce("group");
		group.enabled = false;
		sched.reconcile();
		expect(cronMock.instances[0]?.stopped).toBe(true);
		await generating;
		await sched.deliverApproved(draft);
		await sched.runSoloOnce("group");
		expect(generateSoloRoast).toHaveBeenCalledTimes(2);
		expect(deliverRoast).not.toHaveBeenCalled();
	});

	it("成员入组期间暂停自己的单人定时锐评并撤销旧待审草稿，离组后自动恢复排程", async () => {
		const member: Record<string, unknown> = { ...EXT, enabled: true };
		const { sched, drafts } = makeScheduler({ subs: [member] });
		sched.start();
		expect(cronMock.instances).toHaveLength(1);
		const draft = await drafts.add({
			kind: "solo",
			subscriptionId: "e1",
			days: 7,
			targets: ["t1"],
			result: { verdict: "旧", score: 50, highlights: [], pushText: "" },
		});
		member.subscriptionGroupId = "grp-join";
		sched.reconcile();
		await ctx.settled();
		expect(cronMock.instances[0]?.stopped).toBe(true);
		expect(drafts.list()).toEqual([]);
		await sched.deliverApproved(draft);
		expect((await sched.runSoloOnce("e1")).kind).toBe("gen-failed");
		expect(deliverRoast).not.toHaveBeenCalled();

		member.subscriptionGroupId = undefined;
		sched.reconcile();
		expect(cronMock.instances).toHaveLength(2);
		expect(cronMock.instances[1]?.stopped).toBe(false);
	});

	it("启用的聚合按自己的 roastSchedule 排程，失败通知与审批投递使用聚合名", async () => {
		generateSoloRoast.mockResolvedValueOnce(NO_DATA);
		const group = {
			id: "grp-solo",
			name: "楚河聚合",
			avatarSubscriptionId: "e1",
			enabled: true,
			tagIds: [],
			overrides: {},
			roastSchedule: { ...EXT.roastSchedule, approval: true },
		};
		const { sched, drafts } = makeScheduler({ groups: [group] });
		sched.start();
		expect(cronMock.instances.map((i) => i.cronTime)).toEqual(["0 9 * * 4"]);
		await sched.runSoloOnce("grp-solo");
		expect(generateSoloRoast.mock.calls[0]?.[1]).toMatchObject({
			subscriptionId: "grp-solo",
			days: 14,
		});
		expect(String(tellMaster.mock.calls[0]?.[0])).toContain("楚河聚合 的锐评");

		generateSoloRoast.mockResolvedValueOnce({
			ok: true,
			result: {
				subscriptionId: "grp-solo",
				verdict: "勤",
				score: 90,
				highlights: [],
				pushText: "p",
			},
		});
		const pending = await sched.runSoloOnce("grp-solo");
		expect(pending.kind).toBe("pending-approval");
		const draft = drafts.list()[0];
		if (!draft) throw new Error("没落草稿");
		await sched.deliverApproved(draft);
		expect(deliverRoast).toHaveBeenCalledOnce();
		expect(deliverRoast.mock.calls[0]?.[1]).toMatchObject({
			kind: "solo",
			scheduledSubscriptionId: "grp-solo",
			days: 14,
			targetIds: ["t1"],
		});
	});

	it("开了就排一条 job;到点按订阅 id 生成、按这条订阅自己的配置发", async () => {
		const { sched } = makeScheduler({ subs: [EXT] });
		sched.start();
		expect(cronMock.instances.map((i) => i.cronTime)).toEqual(["0 9 * * 4"]);
		cronMock.instances[0]?.onTick();
		await vi.waitFor(() => expect(deliverRoast).toHaveBeenCalledTimes(1));
		expect(generateSoloRoast.mock.calls[0]?.[1]).toMatchObject({ subscriptionId: "e1", days: 14 });
		expect(deliverRoast.mock.calls[0]?.[1]).toMatchObject({
			kind: "solo",
			days: 14,
			targetIds: ["t1"],
		});
	});

	it("日志与私聊里写它的名字:资料里的名字优先,没有退身份标签", async () => {
		generateSoloRoast.mockResolvedValue(NO_DATA);
		const withProfile = makeScheduler({ subs: [EXT], profiles: { e1: { name: "抖音乙" } } });
		await withProfile.sched.runSoloOnce("e1");
		expect(String(tellMaster.mock.calls[0]?.[0])).toContain("抖音乙 的锐评");

		const noProfile = makeScheduler({ subs: [EXT] });
		await noProfile.sched.runSoloOnce("e1");
		expect(String(tellMaster.mock.calls[0]?.[0])).toContain("抖音 · sec-1 的锐评");
		expect(String(tellMaster.mock.calls[0]?.[0])).not.toContain("UID");
	});

	it("B 站订阅的名字:资料里的名字优先,没有就写 UID(别名已退役,ADR-0021 决策 16)", async () => {
		generateSoloRoast.mockResolvedValue(NO_DATA);
		const bili = () => ({
			id: "b1",
			identity: { sourceKey: "bilibili", externalId: "42" },
			overrides: {},
			roastSchedule: { ...EXT.roastSchedule },
		});
		const bare = makeScheduler({ subs: [bili()] });
		await bare.sched.runSoloOnce("b1");
		expect(String(tellMaster.mock.calls[0]?.[0])).toContain("UID 42 的锐评");

		const withProfile = makeScheduler({ subs: [bili()], profiles: { b1: { name: "资料乙" } } });
		await withProfile.sched.runSoloOnce("b1");
		expect(String(tellMaster.mock.calls[0]?.[0])).toContain("资料乙 的锐评");
	});

	it("审批开着 → 草稿记的是订阅 id;批下来之后按这条订阅的出错通知开关发,失败明细写它的名字", async () => {
		const sub = { ...EXT, roastSchedule: { ...EXT.roastSchedule, approval: true } };
		const { sched, drafts } = makeScheduler({ subs: [sub], profiles: { e1: { name: "抖音乙" } } });
		const out = await sched.runSoloOnce("e1");
		expect(out.kind).toBe("pending-approval");
		const draft = drafts.list()[0];
		expect(draft).toMatchObject({ kind: "solo", subscriptionId: "e1", targets: ["t1"] });
		if (!draft) throw new Error("没落草稿");

		deliverRoast.mockResolvedValue({
			mode: "text",
			sent: [],
			skipped: [],
			failed: [{ targetId: "t1", failure: fail("unavailable", "机器人不在群里") }],
			text: "x",
		});
		await sched.deliverApproved(draft);
		expect(String(tellMaster.mock.calls.at(-1)?.[0])).toContain("抖音乙 的锐评");
	});

	it("订阅 id 对不上(期间删了)→ gen-failed,不拿别人的配置跑", async () => {
		const { sched } = makeScheduler({ subs: [EXT] });
		const out = await sched.runSoloOnce("gone");
		expect(out.kind).toBe("gen-failed");
		expect(generateSoloRoast).not.toHaveBeenCalled();
	});

	it("同一个 uid 订了两条 B 站订阅:各跑各的那条排程(按订阅 id,不按 uid 找第一条)", async () => {
		const twin = (id: string, cron: string, days: number) => ({
			id,
			identity: { sourceKey: "bilibili", externalId: "42" },
			overrides: {},
			roastSchedule: { enabled: true, cron, days, targets: ["t1"], approval: false },
		});
		const { sched } = makeScheduler({
			subs: [twin("b1", "0 9 * * 1", 7), twin("b2", "0 9 * * 2", 30)],
		});
		await sched.runSoloOnce("b2");
		expect(generateSoloRoast.mock.calls[0]?.[1]).toMatchObject({ subscriptionId: "b2", days: 30 });
	});
});

it("replaces board and solo wall-clock jobs on timezone changes only", () => {
	globals.timezone = "UTC";
	globals.roastSchedule = { ...globals.roastSchedule, enabled: true, cron: "0 9 * * *" };
	const { sched } = makeScheduler({
		subs: [
			{
				id: "solo",
				identity: { sourceKey: "acme", externalId: "alice" },
				roastSchedule: { enabled: true, cron: "0 8 * * *", days: 7, targets: [] },
			},
		],
	});
	sched.start();
	expect(cronMock.instances.map((job) => job.timezone)).toEqual(["UTC", "UTC"]);
	sched.reconcile();
	expect(cronMock.instances).toHaveLength(2);
	globals.timezone = "Asia/Kathmandu";
	sched.reconcile();
	expect(cronMock.instances.map((job) => job.stopped)).toEqual([true, true, false, false]);
	expect(cronMock.instances.slice(2).map((job) => job.timezone)).toEqual([
		"Asia/Kathmandu",
		"Asia/Kathmandu",
	]);
	expect(generateBoardRoast).not.toHaveBeenCalled();
	expect(generateSoloRoast).not.toHaveBeenCalled();
	sched.stop();
	expect(cronMock.instances.every((job) => job.stopped)).toBe(true);
});
