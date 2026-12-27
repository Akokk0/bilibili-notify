/**
 * 单元测试 — history 路由的 limit/since 输入校验(P2-J)。
 *
 * 报告 #P2:`limit=Number("abc")` → NaN 经 Math.min/max 透传成 limit=NaN
 * 静默喂给 query();`since` 非 ISO 直接透传致静默 no-op / 错误过滤。修复后
 * 非法 limit / since 显式 400,而非静默坏行为。
 *
 * 末尾还有 `POST /:id/repush`(ADR-0017):这一层只管**接住请求、把结果翻成状态码**,
 * 判断全在 `RepushRunner` 里(它自己有一整份测试)。三个码各有各的意思:
 * **202** 收下了、女仆去补(不是 200 —— 消息还没发出去,`sendToTarget` 光退避就可能
 * 走 190s);**404** `not_found` 没这一行;**409** `conflict` 有这一行但现在不能补(全送到了 /
 * 路由改了 / 目标停用 / 正在补 / 原件没了),理由原样放进 `message` 交给面板显示。
 * 失败一律是平铺的 `{ code, message }`,不再有 `{ ok: false, err }`。
 */

import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Failure, fail, makeEmptySubscription } from "@bilibili-notify/internal";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { makeHistoryImages } from "../../__tests__/support/history-images.js";
import { createHistoryStore } from "../../history/store.js";
import { i18n } from "../../i18n/index.js";
import { createNodeMessageBus } from "../../runtime/message-bus.js";
import { createHistoryRoute } from "../history.js";
import type { RouteDeps } from "../types.js";

let query: ReturnType<typeof vi.fn>;
let aggregateDaily: ReturnType<typeof vi.fn>;
let startRepush: ReturnType<typeof vi.fn>;
let canRepush: ReturnType<typeof vi.fn>;
/** `canRepush` 回什么:`null` = 能补,失败 = 不能补(码与给人看的那句)。 */
let canRepushResult: Failure | null = null;

/** 这条用例的数据根:路由从它底下读水位线 `history/retention.json`。 */
let dataRoot: string;
beforeEach(() => i18n.set({ locale: "zh-CN", voice: "maid" }));

function makeApp(repushResult: unknown = { ok: true, count: 2 }) {
	dataRoot = mkdtempSync(join(tmpdir(), "bn-history-route-"));
	query = vi.fn(async () => []);
	aggregateDaily = vi.fn(async () => []);
	startRepush = vi.fn(async () => repushResult);
	canRepush = vi.fn(async () => canRepushResult);
	const deps = {
		runtime: {
			dataRoot,
			historyStore: { query, aggregateDaily },
			repushRunner: { start: startRepush, canRepush, isRunning: () => false },
		},
	} as unknown as RouteDeps;
	return createHistoryRoute(deps);
}

it("按聚合先筛当前成员再取最近记录，含旧订阅快照，不串同 ID 的另一来源", async () => {
	const dataRoot = mkdtempSync(join(tmpdir(), "bn-group-history-"));
	const historyStore = createHistoryStore({
		dataRoot,
		images: makeHistoryImages(dataRoot).historyImages,
		bus: createNodeMessageBus(),
		logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
	});
	const subscriptionGroupId = randomUUID();
	const member = {
		...makeEmptySubscription({
			id: randomUUID(),
			identity: { sourceKey: "alpha", externalId: "same" },
		}),
		subscriptionGroupId,
		enabled: false,
	};
	const another = makeEmptySubscription({
		id: randomUUID(),
		identity: { sourceKey: "beta", externalId: "same" },
	});
	const app = createHistoryRoute({
		store: { getSubscriptions: () => [member, another] },
		runtime: { dataRoot, historyStore },
	} as unknown as RouteDeps);
	const record = (subscriptionId: string, identity: typeof member.identity) =>
		historyStore.record({
			subscriptionId,
			identity,
			pushId: randomUUID(),
			feature: "post",
			targetId: null,
			messages: [{ role: "main", payload: { kind: "text", text: "旧内容" } }],
			nameSnapshot: "旧名字",
		});
	const old = await record(randomUUID(), member.identity);
	const current = await record(member.id, member.identity);
	await record(another.id, another.identity);
	await record(randomUUID(), another.identity);
	const res = await app.request("/?limit=2&subscriptionGroupId=" + subscriptionGroupId);
	expect(res.status).toBe(200);
	expect(await res.json()).toMatchObject({
		entries: [{ id: current.id }, { id: old.id, nameSnapshot: "旧名字" }],
	});
	expect((await app.request("/?subscriptionGroupId=" + randomUUID())).status).toBe(404);
	expect((await app.request("/?subscriptionGroupId=")).status).toBe(400);
});

it("按聚合查询包含已删除成员携带 groupSnapshot 的记录、排除已移出成员、并透出 groupSnapshot", async () => {
	const dataRoot = mkdtempSync(join(tmpdir(), "bn-group-history-snapshot-"));
	const historyStore = createHistoryStore({
		dataRoot,
		images: makeHistoryImages(dataRoot).historyImages,
		bus: createNodeMessageBus(),
		logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
	});
	const subscriptionGroupId = randomUUID();
	const currentMember = {
		...makeEmptySubscription({
			id: randomUUID(),
			identity: { sourceKey: "bilibili", externalId: "100" },
		}),
		subscriptionGroupId,
	};
	const detachedMember = makeEmptySubscription({
		id: randomUUID(),
		identity: { sourceKey: "bilibili", externalId: "200" },
	});
	const app = createHistoryRoute({
		store: { getSubscriptions: () => [currentMember, detachedMember] },
		runtime: { dataRoot, historyStore },
	} as unknown as RouteDeps);
	const record = (
		subscriptionId: string,
		identity: typeof currentMember.identity,
		groupSnapshot?: { subscriptionGroupId: string; name: string },
	) =>
		historyStore.record({
			subscriptionId,
			identity,
			pushId: randomUUID(),
			feature: "post",
			targetId: null,
			messages: [{ role: "main", payload: { kind: "text", text: "正文" } }],
			...(groupSnapshot ? { groupSnapshot } : {}),
		});
	const preJoin = await record(currentMember.id, currentMember.identity);
	const detached = await record(detachedMember.id, detachedMember.identity, {
		subscriptionGroupId,
		name: "楚河",
	});
	const deletedMember = await record(
		randomUUID(),
		{ sourceKey: "bilibili", externalId: "300" },
		{ subscriptionGroupId, name: "楚河" },
	);
	const res = await app.request("/?limit=10&subscriptionGroupId=" + subscriptionGroupId);
	expect(res.status).toBe(200);
	const body = (await res.json()) as {
		entries: { id: string; groupSnapshot?: { subscriptionGroupId: string; name: string } }[];
	};
	expect(body.entries.map((e) => e.id)).toEqual([deletedMember.id, preJoin.id]);
	expect(body.entries[0]?.groupSnapshot).toEqual({ subscriptionGroupId, name: "楚河" });
	expect(body.entries.some((e) => e.id === detached.id)).toBe(false);
});

const ROW = "11111111-1111-4111-8111-111111111111";
const TS = "2026-09-20T08:00:00.000Z";

function repush(app: ReturnType<typeof makeApp>, body: unknown) {
	return app.request(`/${ROW}/repush`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});
}

describe("history route — limit/since 校验 (P2-J)", () => {
	it.each([
		[
			"en",
			[
				"limit must be a number: raw",
				"since must be an ISO timestamp: raw",
				"kind has been renamed to feature. Use a feature key (post / liveStart / liveEnd …): kind=raw",
				"feature must be a feature key (post / liveStart / liveEnd …): feature=raw",
				"days must be a number: raw",
				"tzOffset must be a number of minutes: raw",
				"A repush request requires createdAt (the row’s ISO timestamp) and mode (all or missing).",
			],
		],
		[
			"ja",
			[
				"limitは数値で指定してください：raw",
				"sinceはISOタイムスタンプで指定してください：raw",
				"kindはfeatureに変更されました。機能キー（post / liveStart / liveEnd …）を指定してください：kind=raw",
				"featureは機能キー（post / liveStart / liveEnd …）で指定してください：feature=raw",
				"daysは数値で指定してください：raw",
				"tzOffsetは分単位の数値で指定してください：raw",
				"再送リクエストにはcreatedAt（行のISOタイムスタンプ）とmode（allまたはmissing）が必要です。",
			],
		],
		[
			"zh-TW",
			[
				"limit 必須是數字：raw",
				"since 必須是 ISO 時間戳記：raw",
				"kind 已更名為 feature，請使用功能鍵（post / liveStart / liveEnd …）：kind=raw",
				"feature 必須是功能鍵（post / liveStart / liveEnd …）：feature=raw",
				"days 必須是數字：raw",
				"tzOffset 必須是以分鐘為單位的數字：raw",
				"重推請求必須提供 createdAt（此列的 ISO 時間戳記）和 mode（all 或 missing）。",
			],
		],
	] as const)(
		"%s localizes request rejection without invoking query, aggregation or repush",
		async (locale, messages) => {
			const app = makeApp();
			i18n.set({ locale, voice: "plain" });
			const urls = [
				"/?limit=raw",
				"/?since=raw",
				"/?kind=raw",
				"/?feature=raw",
				"/daily?days=raw",
				"/daily?tzOffset=raw",
			];
			for (const [i, url] of urls.entries()) {
				const res = await app.request(url);
				expect(res.status).toBe(400);
				expect(await res.json()).toEqual({ code: "invalid", message: messages[i] });
			}
			for (const body of [{}, { createdAt: "raw", mode: "all" }, { createdAt: TS, mode: "bad" }]) {
				const res = await repush(app, body);
				expect(res.status).toBe(400);
				expect(await res.json()).toEqual({ code: "invalid", message: messages[6] });
			}
			expect(query).not.toHaveBeenCalled();
			expect(aggregateDaily).not.toHaveBeenCalled();
			expect(startRepush).not.toHaveBeenCalled();
			const accepted = await repush(app, { createdAt: TS, mode: "missing" });
			expect(accepted.status).toBe(202);
			expect(startRepush).toHaveBeenCalledExactlyOnceWith(ROW, TS, "missing");
		},
	);
	beforeEach(() => {
		vi.restoreAllMocks();
	});

	it("limit 非数字 → 400,不调用 query", async () => {
		const res = await makeApp().request("/?limit=abc");
		expect(res.status).toBe(400);
		expect(await res.json()).toEqual({ code: "invalid", message: "limit 要是数字：abc" });
		expect(query).not.toHaveBeenCalled();
	});

	it("since 非 ISO → 400,不调用 query", async () => {
		const res = await makeApp().request("/?since=notadate");
		expect(res.status).toBe(400);
		expect(await res.json()).toMatchObject({
			code: "invalid",
			message: expect.stringContaining("since"),
		});
		expect(query).not.toHaveBeenCalled();
	});

	it("合法 limit → 200,query 收到 clamp 后的 limit", async () => {
		const res = await makeApp().request("/?limit=50");
		expect(res.status).toBe(200);
		expect(query).toHaveBeenCalledTimes(1);
		expect(query.mock.calls[0]?.[0]).toMatchObject({ limit: 50 });
	});

	it("limit 越界 → clamp 到 [1,500](500 上限)", async () => {
		await makeApp().request("/?limit=9999");
		expect(query.mock.calls[0]?.[0]).toMatchObject({ limit: 500 });
	});

	it("合法 ISO since → 200 透传", async () => {
		const since = "2026-01-01T00:00:00.000Z";
		const res = await makeApp().request(`/?since=${encodeURIComponent(since)}`);
		expect(res.status).toBe(200);
		expect(query.mock.calls[0]?.[0]).toMatchObject({ since });
	});

	it("无任何 query 参数 → 200,默认 limit=100", async () => {
		const res = await makeApp().request("/");
		expect(res.status).toBe(200);
		expect(query.mock.calls[0]?.[0]).toMatchObject({ limit: 100 });
	});
});

describe("history route — feature 过滤与 view 投影", () => {
	beforeEach(() => {
		vi.restoreAllMocks();
	});

	it("feature 是特性键 → 透传给 query", async () => {
		await makeApp().request("/?feature=liveEnd");
		expect(query.mock.calls[0]?.[0]).toMatchObject({ feature: "liveEnd" });
	});

	// ⑱b:`?uid=` 没有调用方,删了。以后要按人查再加 `?identity=`(data-model 的改名表)。
	it("uid 查询参数不再读:被忽略,不进 query,也不报错", async () => {
		const res = await makeApp().request("/?uid=u1&feature=liveEnd");
		expect(res.status).toBe(200);
		expect(query.mock.calls[0]?.[0]).toMatchObject({ feature: "liveEnd" });
		expect(query.mock.calls[0]?.[0]).not.toHaveProperty("uid");
	});

	// 和 limit / since 一个做法:写错了筛选,当成没传会悄悄回全部行,对方以为筛过了。
	it("feature 不是特性键 → 400,不调用 query", async () => {
		const res = await makeApp().request("/?feature=live-summary");
		expect(res.status).toBe(400);
		expect(await res.json()).toMatchObject({
			code: "invalid",
			message: expect.stringContaining("feature=live-summary"),
		});
		expect(query).not.toHaveBeenCalled();
	});

	it("老参数 kind 不再认:回 400,说清楚改叫 feature,不静默当成没筛(书签里的旧链接才看得出来)", async () => {
		const app = makeApp();
		const res = await app.request("/?kind=live-end");
		expect(res.status).toBe(400);
		expect(await res.json()).toEqual({
			code: "invalid",
			message: "kind 已经改叫 feature,值是特性键(post / liveStart / liveEnd …)：kind=live-end",
		});
		expect(query).not.toHaveBeenCalled();
	});

	it("entries 投影成 wire view:消息逐条、无目标行 targetId 为 null", async () => {
		const app = makeApp();
		query.mockResolvedValueOnce([
			{
				id: "h1",
				pushId: "p1",
				createdAt: "2026-05-16T00:00:00.000Z",
				feature: "post",
				identity: { sourceKey: "bilibili", externalId: "u1" },
				subscriptionId: "sub1",
				targetId: null,
				status: "no-targets",
				messages: [{ payload: { kind: "text", text: "卡片" }, role: "main" }],
				nameSnapshot: "UP",
			},
		]);
		const res = await app.request("/");
		expect(await res.json()).toEqual({
			entries: [
				{
					id: "h1",
					pushId: "p1",
					createdAt: "2026-05-16T00:00:00.000Z",
					feature: "post",
					status: "no-targets",
					identity: { sourceKey: "bilibili", externalId: "u1" },
					subscriptionId: "sub1",
					targetId: null,
					messages: [{ text: "卡片", kind: "text", role: "main" }],
					nameSnapshot: "UP",
				},
			],
		});
	});
});

describe("history /daily — 按日聚合(本周推送趋势数据源)", () => {
	beforeEach(() => {
		vi.restoreAllMocks();
	});

	it("透传 clamp 后的 days/tzOffset,响应 { days }", async () => {
		const app = makeApp();
		const res = await app.request("/daily?days=7&tzOffset=-480");
		expect(res.status).toBe(200);
		expect(aggregateDaily).toHaveBeenCalledTimes(1);
		expect(aggregateDaily.mock.calls[0]?.[0]).toMatchObject({ days: 7, tzOffsetMin: -480 });
		expect(await res.json()).toEqual({ days: [] });
	});

	it("无参数 → 默认 days=7, tzOffsetMin=0", async () => {
		await makeApp().request("/daily");
		expect(aggregateDaily.mock.calls[0]?.[0]).toMatchObject({ days: 7, tzOffsetMin: 0 });
	});

	it("days/tzOffset 越界 → clamp 到 [1,90] / [-840,840]", async () => {
		const app = makeApp();
		await app.request("/daily?days=9999&tzOffset=99999");
		expect(aggregateDaily.mock.calls[0]?.[0]).toMatchObject({ days: 90, tzOffsetMin: 840 });
		await app.request("/daily?days=0&tzOffset=-99999");
		expect(aggregateDaily.mock.calls[1]?.[0]).toMatchObject({ days: 1, tzOffsetMin: -840 });
	});

	it("days / tzOffset 非数字 → 400,不调用 aggregateDaily", async () => {
		const app = makeApp();
		const badDays = await app.request("/daily?days=abc");
		expect(badDays.status).toBe(400);
		expect(await badDays.json()).toMatchObject({
			code: "invalid",
			message: expect.stringContaining("days"),
		});
		const badTz = await app.request("/daily?tzOffset=abc");
		expect(badTz.status).toBe(400);
		expect(await badTz.json()).toMatchObject({
			code: "invalid",
			message: expect.stringContaining("tzOffset"),
		});
		expect(aggregateDaily).not.toHaveBeenCalled();
	});
});

/**
 * 历史行里的图在图库(ADR-0022 决策 9),面板读 `GET /api/images/<引用>`。从前的 `/img/:name`(读 `history/img/`)
 * 退役了:这里不再有这个路径。整套接线里老路径回 404 由 `routes-by-resource-mount.test.ts` 钉着。
 */
describe("history route — 没有配图读口了", () => {
	beforeEach(() => {
		vi.restoreAllMocks();
	});

	it("GET /img/:name 不再存在 → 404", async () => {
		const res = await makeApp().request(`/img/${"a".repeat(64)}.png`);
		expect(res.status).toBe(404);
	});
});

describe("history route — POST /:id/repush", () => {
	beforeEach(() => {
		vi.restoreAllMocks();
	});

	/**
	 * 🔴 **202,不是 200。** 回来的时候消息一条都还没发出去 —— `sendToTarget` 光退避
	 * 就可能走满 190s,一行补几条就是几倍。面板据此说「女仆去补了」而不是「补好了」,
	 * 真正的结果随后经 `history-updated` 一条条回来。
	 */
	it("收下了 → 202,带这一趟要补几条", async () => {
		const res = await repush(makeApp(), { createdAt: TS, mode: "missing" });
		expect(res.status).toBe(202);
		expect(await res.json()).toEqual({ ok: true, count: 2 });
		expect(startRepush).toHaveBeenCalledWith(ROW, TS, "missing");
	});

	it("mode: all 照样透传", async () => {
		await repush(makeApp(), { createdAt: TS, mode: "all" });
		expect(startRepush).toHaveBeenCalledWith(ROW, TS, "all");
	});

	it("没这一行 → 404 not_found,话原样带回去", async () => {
		const res = await repush(makeApp(fail("not_found", "找不到这一行推送记录了")), {
			createdAt: TS,
			mode: "missing",
		});
		expect(res.status).toBe(404);
		expect(await res.json()).toEqual({ code: "not_found", message: "找不到这一行推送记录了" });
	});

	/** 拒绝的理由**原样**交给面板 —— 自编一句「重推失败」等于让主人对着黑盒猜。 */
	it("有这一行但不能补 → 409 conflict,理由原样带回去", async () => {
		const res = await repush(
			makeApp(fail("conflict", "这个目标（或者它所在的连接）停用了，先启用再补")),
			{ createdAt: TS, mode: "missing" },
		);
		expect(res.status).toBe(409);
		expect(await res.json()).toEqual({
			code: "conflict",
			message: "这个目标（或者它所在的连接）停用了，先启用再补",
		});
	});

	it.each([
		["mode 不认识", { createdAt: TS, mode: "everything" }],
		["createdAt 不是时间", { createdAt: "notadate", mode: "missing" }],
		["少了 createdAt", { mode: "missing" }],
		["空 body", null],
	])("%s → 400,一条都不发", async (_name, body) => {
		const app = makeApp();
		const res = await repush(app, body);
		expect(res.status).toBe(400);
		expect(await res.json()).toMatchObject({ code: "invalid" });
		expect(startRepush).not.toHaveBeenCalled();
	});
});

/**
 * **按钮该不该灰,列表里就告诉面板**(ADR-0017 决策 9)。
 *
 * 只为有得补的行问 —— **行里还有没送到的或被挡下的消息**(决策 6,10-08 改写;看的是消息,
 * 不是行的状态),每问一次是一次 `stat`。全都送到了的行与无目标的行不问也不带:它们本来就没有按钮。
 *
 * 「有没有得补、补几条」是投影(`toHistoryView`)自己给的,WS 推来的新行也带 —— 那是不查盘的
 * 一半,一律「能补」(一条刚刚失败的推送,它的原件必然还在)。这里钉的是列表多做的那一步:
 * 问真的预检,不能补就换成带原因的那一支。
 */
describe("history route — 列表带上「能不能补」", () => {
	beforeEach(() => {
		vi.restoreAllMocks();
		canRepushResult = null;
	});

	const m = (role: "main" | "extra", over: Record<string, unknown> = {}) => ({
		payload: { kind: "text", text: "x" },
		role,
		...over,
	});
	const OK = { result: { ok: true, latencyMs: 5 } };
	const FAIL = { result: { ok: false, code: "unknown", message: "boom" } };
	const SILENCED = { isSilenced: true };
	/** 每种状态的行长什么样(消息与状态对得上)。 */
	const MESSAGES: Record<string, unknown[]> = {
		failed: [m("main", FAIL), m("extra")],
		partial: [m("main", OK), m("extra", FAIL)],
		delivered: [m("main", OK), m("extra", OK)],
		"no-targets": [m("main"), m("extra")],
		silenced: [m("main", SILENCED), m("extra", SILENCED)],
	};

	function rows(...statuses: string[]) {
		return statuses.map((status, i) => ({
			id: `id${i}`,
			pushId: "p",
			createdAt: TS,
			feature: "post",
			identity: { sourceKey: "bilibili", externalId: "u1" },
			subscriptionId: "s",
			targetId: status === "no-targets" ? null : "t",
			status,
			messages: MESSAGES[status] ?? [],
		}));
	}

	it("失败 / 部分失败 / 被挡下的行带 repush(能补时是 null),别的行不带也不问", async () => {
		const app = makeApp();
		query.mockImplementation(async () =>
			rows("failed", "partial", "delivered", "no-targets", "silenced"),
		);
		const body = (await (await app.request("/")).json()) as {
			entries: Array<{ status: string; repush?: unknown }>;
		};
		expect(body.entries.map((e) => "repush" in e)).toEqual([true, true, false, false, true]);
		expect(body.entries[0]?.repush).toEqual({ can: true, total: 2, missing: 2 });
		expect(body.entries[1]?.repush).toEqual({ can: true, total: 2, missing: 1 });
		expect(canRepush).toHaveBeenCalledTimes(3);
	});

	/**
	 * 🔴 问不问看的是**消息**,不是行的状态。补发一行被挡下的行,本体补完、附加项还没轮到时,
	 * 行按状态已是 `delivered` —— 这时不问,按钮就没了,剩下那条再也补不出来。
	 */
	it("🔴 状态是 delivered、可还有被挡下的消息没发 → 照问照带;每一号都送到了的不问,不管状态写的什么", async () => {
		const app = makeApp();
		const half = [m("main", SILENCED), m("extra", SILENCED), m("main", { ...OK, repushOf: 0 })];
		query.mockImplementation(async () => [
			{ ...rows("delivered")[0], id: "half", messages: half },
			{
				...rows("failed")[0],
				id: "stale",
				messages: [m("main", FAIL), m("main", { ...OK, repushOf: 0 })],
			},
		]);
		const body = (await (await app.request("/")).json()) as {
			entries: Array<{ id: string; repush?: unknown }>;
		};
		expect(body.entries[0]).toMatchObject({
			id: "half",
			repush: { can: true, total: 2, missing: 1 },
		});
		expect("repush" in (body.entries[1] ?? {})).toBe(false);
		expect(canRepush).toHaveBeenCalledTimes(1);
	});

	// 被挡下的行整行没发过:本来几条就差几条,面板据此只给一颗「补发」。
	it("被挡下的行:total 与 missing 都是行里的条数,状态与 isSilenced 原样过线", async () => {
		const app = makeApp();
		query.mockImplementation(async () => [
			{
				...rows("silenced")[0],
				messages: [
					{ payload: { kind: "text", text: "下播卡" }, role: "main", isSilenced: true },
					{ payload: { kind: "text", text: "词云" }, role: "extra", isSilenced: true },
				],
			},
		]);
		const body = (await (await app.request("/")).json()) as {
			entries: Array<{ status: string; repush?: unknown; messages: unknown[] }>;
		};
		expect(body.entries[0]).toMatchObject({
			status: "silenced",
			repush: { can: true, total: 2, missing: 2 },
			messages: [
				{ text: "下播卡", role: "main", isSilenced: true },
				{ text: "词云", role: "extra", isSilenced: true },
			],
		});
	});

	// 被过滤的行只是留痕:目标那一格也空着,那条消息也没有结果 —— 不问、不带 repush,原因原样过线。
	it("被过滤的行:不问也不带 repush,状态与 filteredBy 原样过线", async () => {
		const app = makeApp();
		query.mockImplementation(async () => [
			{
				...rows("no-targets")[0],
				status: "filtered",
				filteredBy: "allowlist-unmatched",
				messages: [m("main")],
			},
		]);
		const body = (await (await app.request("/")).json()) as {
			entries: Array<Record<string, unknown>>;
		};
		expect(body.entries[0]).toMatchObject({
			status: "filtered",
			filteredBy: "allowlist-unmatched",
			targetId: null,
		});
		expect(body.entries[0]).not.toHaveProperty("repush");
		expect(canRepush).not.toHaveBeenCalled();
	});

	it("不能补时带回那句原因", async () => {
		const app = makeApp();
		canRepushResult = fail("conflict", "这个目标（或者它所在的连接）停用了，先启用再补");
		query.mockImplementation(async () => rows("failed"));
		const body = (await (await app.request("/")).json()) as {
			entries: Array<{ repush?: unknown }>;
		};
		expect(body.entries[0]?.repush).toEqual({
			can: false,
			code: "conflict",
			message: "这个目标（或者它所在的连接）停用了，先启用再补",
		});
	});
});

/**
 * **哪些行过了保留期,列表里就告诉面板**(ADR-0022 决策 9 下 10-04 的 🔗)。图与重推原件清到哪一天,历史仓记着
 * 一条水位线;行的日子在它及以前就带 `isPastRetention`,面板在原来画图的位置写「图已清理」。别的行不带这一格。
 */
describe("history route — 列表带上「过没过保留期」", () => {
	function rowAt(id: string, createdAt: string) {
		return {
			id,
			pushId: "p",
			createdAt,
			feature: "post",
			identity: { sourceKey: "bilibili", externalId: "u1" },
			subscriptionId: "s",
			targetId: "t",
			status: "delivered",
			messages: [],
		};
	}

	async function list(app: ReturnType<typeof makeApp>) {
		query.mockImplementation(async () => [
			rowAt("past", "2026-09-20T23:59:59.000Z"),
			rowAt("kept", "2026-09-21T00:00:00.000Z"),
		]);
		const body = (await (await app.request("/")).json()) as {
			entries: Array<Record<string, unknown>>;
		};
		return body.entries;
	}

	it("行的日子在水位线及以前 → 带 isPastRetention;之后的行不带这一格", async () => {
		const app = makeApp();
		mkdirSync(join(dataRoot, "history"), { recursive: true });
		writeFileSync(
			join(dataRoot, "history", "retention.json"),
			JSON.stringify({ clearedThrough: "2026-09-20" }),
		);
		const [past, kept] = await list(app);
		expect(past).toMatchObject({ id: "past", isPastRetention: true });
		expect(kept).toMatchObject({ id: "kept" });
		expect(kept).not.toHaveProperty("isPastRetention");
	});

	it("还没清过(没有水位线文件)→ 哪一行都不带", async () => {
		const [past, kept] = await list(makeApp());
		expect(past).not.toHaveProperty("isPastRetention");
		expect(kept).not.toHaveProperty("isPastRetention");
	});
});
