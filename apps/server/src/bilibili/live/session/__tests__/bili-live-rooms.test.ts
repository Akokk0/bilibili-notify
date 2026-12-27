import {
	fail,
	ok,
	type SourceAuth,
	type SourceContext,
	type LiveSignalReport,
	type BuiltinSourceSubscriptionView,
} from "@bilibili-notify/internal";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { memoryKeyValueStores } from "../../../../__tests__/support/memory-key-value-store.js";
import { deferred } from "../../../../__tests__/support/track-context.js";
import { RiskControlError } from "../../../api/risk-control.js";
import payloads from "../../protocol/__tests__/fixtures/payloads.json" with { type: "json" };
import { encodePacket, WsOp } from "../../protocol/codec.js";
import { createRoomIds } from "../../room-ids.js";
import { BiliLiveRooms } from "../bili-live-rooms.js";
import { makeRecordingLayers } from "./support/live-problems.js";

const EXTERNAL_ID = "10001";
const ROOM_ID = "5001";
const COVER_REF = `${"c".repeat(64)}.webp`;
const COVER_URL = "https://i0.hdslb.com/bfs/live/cover.jpg";
const ROOM_PROFILE: BuiltinSourceSubscriptionView = {
	externalId: EXTERNAL_ID,
	features: new Set(["liveCover", "liveTitle", "liveArea"]),
	monitorsLive: false,
};
const STARTED_AT = "2026-03-01T03:58:30.000Z";

type Socket = {
	closed: boolean;
	fire(event: string, ...args: unknown[]): void;
};

function heartbeatReply(): Uint8Array {
	const packet = new Uint8Array(20);
	const view = new DataView(packet.buffer);
	view.setUint32(0, 20);
	view.setUint16(4, 16);
	view.setUint16(6, 1);
	view.setUint32(8, WsOp.HeartbeatReply);
	view.setUint32(12, 1);
	view.setUint32(16, 1);
	return packet;
}

async function settle(): Promise<void> {
	await vi.advanceTimersByTimeAsync(0);
	await vi.advanceTimersByTimeAsync(0);
}

function harness({ filterRestricted = false } = {}) {
	let online = false;
	let liveTime = "2026-03-01 11:58:30";
	let roomInfoGate: Promise<void> | undefined;
	let roomInfoMode: "ok" | "throws" | "empty" = "ok";
	let coverUrl = COVER_URL;
	let encrypted = false;
	let preflight = {
		ok: true as const,
		data: { token: "token", host_list: [{ host: "danmaku.test", wss_port: 443 }] },
	};
	const sockets: Socket[] = [];
	const reports: Array<{ externalId: string; report: LiveSignalReport }> = [];
	const interactions: Array<{ externalId: string; report: unknown }> = [];
	const problems = makeRecordingLayers();
	const state = memoryKeyValueStores("state", { [`room:${EXTERNAL_ID}`]: ROOM_ID }).store;
	const profileStates = new Map<string, { fanClubName: string }>();
	const fetched: string[] = [];
	let authState: ReturnType<SourceAuth["state"]> = {
		status: "logged-in",
		loggedInAt: "2026-10-25T00:00:00.000Z",
	};
	const authListeners = new Set<() => void>();
	const subscriptionsChanged = new Set<() => void>();
	const setAuth = (state: ReturnType<SourceAuth["state"]>) => {
		authState = state;
		for (const fn of [...authListeners]) fn();
	};

	const api = {
		fetchLiveRoomInfoStreamKey: async () => preflight,
		fetchCachedMyself: async () => ({ code: 0, data: { mid: 1 } }),
		fetchCachedBuvid3: async () => "buvid",
		openDanmakuSocket: () => {
			const handlers = new Map<string, Array<(...args: unknown[]) => void>>();
			const socket: Socket = {
				closed: false,
				fire(event, ...args) {
					for (const fn of handlers.get(event) ?? []) fn(...args);
				},
			};
			sockets.push(socket);
			queueMicrotask(() => {
				socket.fire("open");
				socket.fire("message", encodePacket(WsOp.AuthReply, { code: 0 }));
			});
			return {
				binaryType: "",
				on(event: string, fn: (...args: unknown[]) => void) {
					handlers.set(event, [...(handlers.get(event) ?? []), fn]);
				},
				send(data: Uint8Array) {
					const op = new DataView(data.buffer, data.byteOffset).getUint32(8);
					if (op === WsOp.Heartbeat && !socket.closed) socket.fire("message", heartbeatReply());
				},
				close() {
					socket.closed = true;
				},
			};
		},
		fetchLiveRoomInit: async (_roomId: string, _signal?: AbortSignal) =>
			ok({ data: { encrypted } }),
		fetchLiveRoomInfo: async () => {
			await roomInfoGate;
			if (roomInfoMode === "throws") throw new Error("房间信息失败");
			if (roomInfoMode === "empty") return { code: 0, data: {} };
			return {
				code: 0,
				data: {
					uid: Number(EXTERNAL_ID),
					room_id: Number(ROOM_ID),
					live_status: online ? 1 : 0,
					live_time: online ? liveTime : "0000-00-00 00:00:00",
					title: "今晚直播",
					user_cover: coverUrl,
					keyframe: "",
					area_name: "聊天",
					description: "<p>房间简介</p>",
					online: 321,
				},
			};
		},
		fetchUpDetails: async () => ({
			code: 0,
			data: {
				info: { uid: Number(EXTERNAL_ID), uname: "测试主播", face: "" },
				follower_num: 1000,
				room_id: Number(ROOM_ID),
				medal_name: "测试牌",
			},
		}),
		fetchUserInfo: vi.fn(async () =>
			ok({
				data: { live_room: { roomid: Number(ROOM_ID) } },
			}),
		),
	};

	const subscription: BuiltinSourceSubscriptionView = {
		externalId: EXTERNAL_ID,
		features: new Set(["liveStart", "liveEnd", "liveStreaming"]),
		monitorsLive: true,
		needsLiveAccessCheck: filterRestricted,
	};
	let subscriptions = [subscription];
	const ctx = {
		logger: { info() {}, warn() {}, error() {}, debug() {} },
		fetchImage: async (url: string) => {
			fetched.push(url);
			return { ok: true, ref: COVER_REF };
		},
		reportLive: (externalId: string, report: LiveSignalReport) => {
			reports.push({ externalId, report });
		},
		reportLiveInteraction: (externalId: string, report: unknown) => {
			interactions.push({ externalId, report });
		},
		onSubscriptionsChanged: (fn: () => void) => {
			subscriptionsChanged.add(fn);
			return { dispose: () => void subscriptionsChanged.delete(fn) };
		},
		subscriptions: () => subscriptions,
	} as unknown as SourceContext;

	const liveContext = {
		logger: ctx.logger,
		signal: new AbortController().signal,
		setInterval: () => ({ dispose() {} }),
		setTimeout: (fn: () => void, ms: number) => {
			const handle = globalThis.setTimeout(fn, ms);
			return { dispose: () => globalThis.clearTimeout(handle) };
		},
		onDispose() {},
		track() {},
	};
	const roomIds = createRoomIds({
		api: api as never,
		state,
		subscriptions: () => subscriptions,
		setTimeout: liveContext.setTimeout,
		logger: liveContext.logger,
	});

	const rooms = new BiliLiveRooms({
		api: api as never,
		auth: {
			state: () => authState,
			onChange(fn) {
				authListeners.add(fn);
				return { dispose: () => void authListeners.delete(fn) };
			},
		},
		liveContext,
		roomIds,
		rememberFanClubName: (externalId, name) =>
			void profileStates.set(`profile:${externalId}`, { fanClubName: name }),
		problems: problems.layers,
	});

	return {
		api,
		ctx,
		rooms,
		problems,
		reports,
		interactions,
		profileStates,
		fetched,
		sockets,
		roomIds,
		setSubscriptions(value: BuiltinSourceSubscriptionView[]) {
			subscriptions = value;
		},
		setAuth,
		loseLogin() {
			setAuth({ status: "expired", message: "账号登录已失效" });
		},
		restoreLogin() {
			setAuth({ status: "logged-in", loggedInAt: "2026-10-25T00:01:00.000Z" });
		},
		setOnline(value: boolean, time = liveTime) {
			online = value;
			liveTime = time;
		},
		async setRoomId(value: string | undefined, externalId = EXTERNAL_ID) {
			if (value === undefined) await state.delete(`room:${externalId}`);
			else await state.set(`room:${externalId}`, value);
		},
		async setFilter(enabled: boolean) {
			await this.changeSubscriptions([{ ...subscription, needsLiveAccessCheck: enabled }]);
		},
		async changeSubscriptions(value: BuiltinSourceSubscriptionView[]) {
			subscriptions = value;
			for (const fn of [...subscriptionsChanged]) fn();
			await settle();
		},
		setRoomInfoMode(value: typeof roomInfoMode) {
			roomInfoMode = value;
		},
		setCover(url: string) {
			coverUrl = url;
		},
		setEncrypted(value: boolean) {
			encrypted = value;
		},
		setPreflight(value: typeof preflight) {
			preflight = value;
		},
		holdRoomInfo() {
			let release = () => {};
			roomInfoGate = new Promise<void>((resolve) => {
				release = resolve;
			});
			return () => {
				roomInfoGate = undefined;
				release();
			};
		},
		async start() {
			rooms.start(ctx, subscriptions);
			await settle();
		},
		async frame(command: object) {
			sockets.at(-1)?.fire("message", encodePacket(WsOp.Message, command));
			await settle();
		},
	};
}

const LIVE = { cmd: "LIVE" };
const END = { cmd: "PREPARING" };
const DANMAKU = {
	cmd: "DANMU_MSG",
	info: [[0, 1, 25], "来了", [777, "观众甲", 0], []],
};
const SUPERCHAT = {
	cmd: "SUPER_CHAT_MESSAGE",
	data: {
		uid: 777,
		user_info: { uname: "观众甲", face: "https://i0.hdslb.com/bfs/face/viewer.jpg" },
		message: "晚上好",
		price: 30,
		time: 60,
	},
};
const MEMBERSHIP = {
	cmd: "GUARD_BUY",
	data: {
		uid: 888,
		username: "观众乙",
		guard_level: 3,
		num: 1,
		price: 198000,
		gift_name: "舰长",
	},
};
const ENTER = payloads.interactV2;

beforeEach(() => {
	vi.useFakeTimers({ now: new Date("2026-03-01T04:00:00.000Z") });
});

afterEach(() => {
	vi.useRealTimers();
});

describe("BiliLiveRooms", () => {
	it.each(["房号解析", "房间资料", "HTTP 412"])(
		"%s 的风控交给资料刷新退避，不报房间变更",
		async (stage) => {
			const h = harness();
			h.setSubscriptions([]);
			await h.start();
			if (stage === "房号解析") {
				await h.setRoomId(undefined);
				h.api.fetchUserInfo.mockResolvedValueOnce(
					fail("rate_limited", "风控", { upstreamCode: -352 }) as never,
				);
			} else {
				h.api.fetchLiveRoomInfo = async () => {
					if (stage === "HTTP 412") throw new RiskControlError("HTTP 412");
					return { code: -412, message: "风控", data: {} };
				};
			}

			const result = await h.rooms.refreshRoomProfile(EXTERNAL_ID, new AbortController().signal);
			expect(result).toEqual(
				stage === "HTTP 412"
					? fail("rate_limited", "HTTP 412")
					: fail("rate_limited", "风控", { upstreamCode: stage === "房号解析" ? -352 : -412 }),
			);
			expect(h.reports).toEqual([]);
			h.rooms.stop();
		},
	);

	it("仅订阅房间资料时离线也能刷新，复用房号且不开连接。同一身份的固定封面只抓一次，只报版本与引用", async () => {
		const h = harness();
		h.setSubscriptions([ROOM_PROFILE]);
		h.setOnline(false);
		await h.start();
		await h.setRoomId(ROOM_ID);
		const signal = new AbortController().signal;
		await h.rooms.refreshRoomProfile(EXTERNAL_ID, signal);
		await h.rooms.refreshRoomProfile(EXTERNAL_ID, signal);
		expect(h.api.fetchUserInfo).not.toHaveBeenCalled();
		expect(h.sockets).toHaveLength(0);
		expect(h.fetched).toEqual(["https://i0.hdslb.com/bfs/live/cover.jpg@1280w_80q_1s.webp"]);
		const expected = {
			externalId: EXTERNAL_ID,
			report: {
				kind: "room",
				details: {
					title: "今晚直播",
					category: "聊天",
					cover: { ref: COVER_REF },
					coverRevision: expect.stringMatching(/^[0-9a-f]{64}$/),
				},
			},
		};
		expect(h.reports).toEqual([expected, expected]);
		h.rooms.stop();
	});
	it("在途房间资料不能覆盖实时标题，未变更的分区和封面仍然接收", async () => {
		const h = harness();
		h.setSubscriptions([{ ...ROOM_PROFILE, monitorsLive: true }]);
		await h.start();
		const release = h.holdRoomInfo();
		const request = h.rooms.refreshRoomProfile(EXTERNAL_ID, new AbortController().signal);
		await settle();
		await h.frame({ cmd: "ROOM_CHANGE", data: { title: "新标题" } });
		release();
		await request;
		expect(h.reports.slice(-2)).toEqual([
			{ externalId: EXTERNAL_ID, report: { kind: "room", details: { title: "新标题" } } },
			{
				externalId: EXTERNAL_ID,
				report: {
					kind: "room",
					details: {
						category: "聊天",
						cover: { ref: COVER_REF },
						coverRevision: expect.any(String),
					},
				},
			},
		]);
		h.rooms.stop();
	});
	it("关掉固定封面后只刷新其它房间资料，重新启用和来源重启时不沿用已可能被清扫的引用", async () => {
		const h = harness();
		const refresh = () => h.rooms.refreshRoomProfile(EXTERNAL_ID, new AbortController().signal);
		h.setSubscriptions([ROOM_PROFILE]);
		await h.start();
		await refresh();
		await h.changeSubscriptions([{ ...ROOM_PROFILE, features: new Set(["liveTitle"]) }]);
		await refresh();
		expect(h.fetched).toHaveLength(1);
		expect(h.reports.at(-1)?.report).toEqual({
			kind: "room",
			details: { title: "今晚直播", category: "聊天" },
		});
		await h.changeSubscriptions([ROOM_PROFILE]);
		await refresh();
		expect(h.fetched).toHaveLength(2);
		h.rooms.stop();
		await h.start();
		await refresh();
		expect(h.fetched).toHaveLength(3);
		h.rooms.stop();
	});
	it("同一身份的并发刷新共用固定封面，换图床或签名不重抓，换图才抓", async () => {
		const h = harness();
		h.setSubscriptions([ROOM_PROFILE]);
		await h.start();
		const refresh = () => h.rooms.refreshRoomProfile(EXTERNAL_ID, new AbortController().signal);
		const pending = deferred<{ ok: true; ref: string }>();
		const fetchImage = vi.spyOn(h.ctx, "fetchImage").mockReturnValueOnce(pending.promise);
		const first = refresh();
		await settle();
		h.setCover("https://i2.hdslb.com/bfs/live/cover.jpg?token=secret");
		const second = refresh();
		await settle();
		pending.resolve(ok({ ref: COVER_REF }));
		await Promise.all([first, second]);
		await refresh();
		expect(fetchImage).toHaveBeenCalledTimes(1);
		expect(h.reports[0]).toEqual(h.reports[1]);
		expect(h.reports[1]).toEqual(h.reports[2]);
		h.setCover("https://i2.hdslb.com/bfs/live/new.jpg");
		await refresh();
		expect(fetchImage).toHaveBeenCalledTimes(2);
		expect(h.reports).toHaveLength(4);
		expect(h.reports[3]).not.toEqual(h.reports[2]);
		h.rooms.stop();
	});
	it("变更提醒的直播封面经来源上下文抓取，缩放失败后取原图", async () => {
		const h = harness();
		h.setSubscriptions([ROOM_PROFILE]);
		await h.start();
		const fetchImage = vi
			.spyOn(h.ctx, "fetchImage")
			.mockResolvedValueOnce(fail("not_found", "missing"));
		const signal = new AbortController().signal;
		await h.rooms.refreshRoomProfile(EXTERNAL_ID, signal);
		expect(fetchImage.mock.calls.map(([path]) => path)).toEqual([
			expect.stringContaining("cover.jpg@1280w"),
			COVER_URL,
		]);
		for (const [, options] of fetchImage.mock.calls)
			expect(options).toMatchObject({
				headers: { Referer: "https://www.bilibili.com/" },
				signal: expect.any(AbortSignal),
			});
		expect(h.reports.at(-1)?.report).toMatchObject({ details: { cover: { ref: COVER_REF } } });
		h.rooms.stop();
	});
	it.each([0, 1])("取消共用封面的刷新请求（索引 %i），其余刷新仍收到图片", async (index) => {
		const h = harness();
		h.setSubscriptions([ROOM_PROFILE]);
		await h.start();
		const pending = deferred<{ ok: true; ref: string }>();
		const fetchImage = vi.spyOn(h.ctx, "fetchImage").mockReturnValueOnce(pending.promise);
		const readers = [new AbortController(), new AbortController()];
		const requests = readers.map((reader) =>
			h.rooms.refreshRoomProfile(EXTERNAL_ID, reader.signal),
		);
		await settle();
		readers[index]?.abort();
		await settle();
		expect(fetchImage.mock.calls[0]?.[1]?.signal?.aborted).toBe(false);
		pending.resolve(ok({ ref: COVER_REF }));
		await Promise.all(requests);
		expect(h.reports).toHaveLength(1);
		expect(h.reports[0]?.report).toMatchObject({ details: { cover: { ref: COVER_REF } } });
		await h.rooms.refreshRoomProfile(EXTERNAL_ID, new AbortController().signal);
		expect(fetchImage).toHaveBeenCalledTimes(1);
		h.rooms.stop();
	});
	it("固定封面抓取失败仍交版本，下一次补同版的图，不带过期引用或远端地址", async () => {
		const h = harness();
		h.setSubscriptions([ROOM_PROFILE]);
		await h.start();
		const refresh = () => h.rooms.refreshRoomProfile(EXTERNAL_ID, new AbortController().signal);
		await refresh();
		const fetchImage = vi
			.spyOn(h.ctx, "fetchImage")
			.mockResolvedValueOnce(fail("unavailable", "offline"));
		h.setCover("https://i1.hdslb.com/bfs/live/new.jpg?token=secret");
		await refresh();
		h.setCover("https://i2.hdslb.com/bfs/live/new.jpg");
		await refresh();
		await refresh();
		expect(fetchImage).toHaveBeenCalledTimes(2);
		const failed = h.reports[1]?.report;
		expect(failed).toEqual({
			kind: "room",
			details: {
				title: "今晚直播",
				category: "聊天",
				coverRevision: expect.stringMatching(/^[0-9a-f]{64}$/),
			},
		});
		if (failed?.kind !== "room") throw new Error("缺少房间资料");
		expect(h.reports[2]?.report).toEqual({
			kind: "room",
			details: { ...failed.details, cover: { ref: COVER_REF } },
		});
		expect(h.reports[3]).toEqual(h.reports[2]);
		h.rooms.stop();
	});
	it("图床超过房间查询时限时先报已有资料和版本，迟到的图片不沿用", async () => {
		const h = harness();
		h.setSubscriptions([ROOM_PROFILE]);
		await h.start();
		const pending = deferred<{ ok: true; ref: string }>();
		const fetchImage = vi.spyOn(h.ctx, "fetchImage").mockReturnValueOnce(pending.promise);
		const lookup = new AbortController();
		const host = new AbortController();
		const request = h.rooms.refreshRoomProfile(EXTERNAL_ID, lookup.signal, host.signal);
		await settle();
		lookup.abort();
		await settle();
		expect(fetchImage.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
		expect(h.reports[0]?.report).toEqual({
			kind: "room",
			details: { title: "今晚直播", category: "聊天", coverRevision: expect.any(String) },
		});
		pending.resolve(ok({ ref: COVER_REF }));
		await request;
		await h.rooms.refreshRoomProfile(EXTERNAL_ID, host.signal);
		expect(fetchImage).toHaveBeenCalledTimes(2);
		expect(h.reports).toHaveLength(2);
		expect(h.reports[1]?.report).toMatchObject({ details: { cover: { ref: COVER_REF } } });
		h.rooms.stop();
	});
	it("开播帧只报一次 start，带 ISO 开播时刻与图库封面，并写粉丝牌名", async () => {
		const h = harness();
		await h.start();
		h.setOnline(true);
		await h.frame(LIVE);

		expect(h.reports).toEqual([
			{
				externalId: EXTERNAL_ID,
				report: {
					kind: "start",
					startedAt: STARTED_AT,
					details: {
						title: "今晚直播",
						cover: {
							url: "https://i0.hdslb.com/bfs/live/cover.jpg",
							ref: COVER_REF,
						},
						category: "聊天",
						url: "https://live.bilibili.com/5001",
						currentViewers: 321,
						description: "房间简介",
					},
				},
			},
		]);
		expect(h.profileStates.get(`profile:${EXTERNAL_ID}`)).toEqual({ fanClubName: "测试牌" });
		h.rooms.stop();
	});

	it("过滤关闭时开播资料还没回来，弹幕和付费互动已经上报且不会重放", async () => {
		const h = harness();
		await h.start();
		h.setOnline(true);
		const release = h.holdRoomInfo();
		await h.frame(LIVE);
		await h.frame(DANMAKU);
		await h.frame(SUPERCHAT);
		expect(h.reports).toEqual([]);
		expect(h.interactions.map((entry) => entry.report)).toMatchObject([
			{ kind: "viewerChat", text: "来了" },
			{ kind: "superchat" },
		]);
		release();
		await settle();
		expect(h.reports.at(-1)?.report).toMatchObject({ kind: "start" });
		expect(h.interactions).toHaveLength(2);
		h.rooms.stop();
	});

	it.each(["先查房态", "先连弹幕"])(
		"启动时%s，收到下播后两路旧查询都不能重开直播",
		async (order) => {
			const h = harness();
			h.setOnline(true);
			const release = h.holdRoomInfo();
			const boot = h.start();
			if (order === "先连弹幕") await boot;
			const identity = { sourceKey: "bilibili", externalId: EXTERNAL_ID };
			const signal = new AbortController().signal;
			const status = h.rooms.fetchLiveStatus(identity, signal);
			await boot;
			await settle();
			await h.frame(END);
			release();
			await expect(status).resolves.toMatchObject({ ok: false, code: "indeterminate" });
			await settle();
			expect(h.reports).toEqual([]);
			expect(h.problems.present()).toEqual([]);
			await expect(h.rooms.fetchLiveStatus(identity, signal)).resolves.toMatchObject({
				ok: true,
				kind: "live",
			});
			h.rooms.stop();
		},
	);

	it("核对仍在取封面时收到下播，不返回旧在播状态或发送孤立下播", async () => {
		const h = harness();
		await h.start();
		h.setOnline(true);
		const cover = deferred();
		vi.spyOn(h.ctx, "fetchImage").mockImplementationOnce(async () => {
			await cover.promise;
			return { ok: true, ref: COVER_REF };
		});
		const status = h.rooms.fetchLiveStatus(
			{ sourceKey: "bilibili", externalId: EXTERNAL_ID },
			new AbortController().signal,
		);
		await settle();
		await h.frame(END);
		cover.resolve(undefined);
		await expect(status).resolves.toMatchObject({ ok: false, code: "indeterminate" });
		expect(h.reports).toEqual([]);
		h.rooms.stop();
	});

	it("开播准备期间收到下播帧：开播与下播都不报", async () => {
		const h = harness();
		await h.start();
		h.setOnline(true);
		const release = h.holdRoomInfo();
		h.sockets.at(-1)?.fire("message", encodePacket(WsOp.Message, LIVE));
		await settle();
		await h.frame(END);
		release();
		await settle();

		expect(h.reports).toEqual([]);
		h.rooms.stop();
	});

	it("断连期间不报下播；重连后核到已下播才报 end", async () => {
		const h = harness();
		await h.start();
		h.setOnline(true);
		await h.frame(LIVE);
		expect(h.reports).toHaveLength(1);

		h.setOnline(false);
		h.sockets.at(-1)?.fire("error", new Error("断线"));
		await vi.advanceTimersByTimeAsync(1_000);
		await settle();

		expect(h.reports.map((entry) => (entry.report as { kind: string }).kind)).toEqual([
			"start",
			"end",
		]);
		h.rooms.stop();
	});

	it("观看人数帧按两秒节流成 status，只在已知在播时报", async () => {
		const h = harness();
		await h.start();
		await h.frame({ cmd: "WATCHED_CHANGE", data: { num: 10 } });
		expect(h.reports).toEqual([]);

		h.setOnline(true);
		await h.frame(LIVE);
		h.reports.length = 0;
		await h.frame({ cmd: "WATCHED_CHANGE", data: { num: 20 } });
		await vi.advanceTimersByTimeAsync(1_000);
		await h.frame({ cmd: "WATCHED_CHANGE", data: { num: 21 } });
		await vi.advanceTimersByTimeAsync(1_000);
		await h.frame({ cmd: "WATCHED_CHANGE", data: { num: 22 } });

		expect(h.reports).toEqual([
			{
				externalId: EXTERNAL_ID,
				report: {
					kind: "status",
					isLive: true,
					details: { totalViewers: 20 },
				},
			},
			{
				externalId: EXTERNAL_ID,
				report: {
					kind: "status",
					isLive: true,
					details: { totalViewers: 22 },
				},
			},
		]);
		h.rooms.stop();
	});

	it("本场的累计观看用于开播、周期卡和预览，下一场等待自己的第一帧", async () => {
		const h = harness();
		const identity = { sourceKey: "bilibili", externalId: EXTERNAL_ID };
		const signal = new AbortController().signal;
		await h.start();
		h.setOnline(true);
		const release = h.holdRoomInfo();
		h.sockets.at(-1)?.fire("message", encodePacket(WsOp.Message, LIVE));
		await h.frame({ cmd: "WATCHED_CHANGE", data: { num: 0 } });
		release();
		await settle();
		expect(h.reports.at(-1)?.report).toMatchObject({ kind: "start", details: { totalViewers: 0 } });

		await h.frame({ cmd: "WATCHED_CHANGE", data: { num: 174 } });
		await h.frame({ cmd: "WATCHED_CHANGE", data: { num: 176 } });
		for (const result of [
			await h.rooms.fetchLiveStatus(identity, signal),
			await h.rooms.fetchPreview(identity, signal),
		])
			expect(result).toMatchObject({ ok: true, kind: "live", details: { totalViewers: 176 } });

		await h.frame(END);
		expect(h.reports.at(-1)?.report).toMatchObject({ kind: "end", details: { totalViewers: 176 } });
		await h.frame({ cmd: "WATCHED_CHANGE", data: { num: 180 } });
		await vi.advanceTimersByTimeAsync(60_000);
		await h.frame(LIVE);
		const next = h.reports.at(-1)?.report as { kind: string; details: object };
		expect(next.kind).toBe("start");
		expect(next.details).not.toHaveProperty("totalViewers");
		h.rooms.stop();
	});

	it("房间没有给开播时刻时，仍能显示当前监听收到的累计观看", async () => {
		const h = harness();
		h.setOnline(true, "");
		await h.start();
		await h.frame({ cmd: "WATCHED_CHANGE", data: { num: 32 } });
		const result = await h.rooms.fetchPreview(
			{ sourceKey: "bilibili", externalId: EXTERNAL_ID },
			new AbortController().signal,
		);
		expect(result).toMatchObject({ ok: true, kind: "live", details: { totalViewers: 32 } });
		h.rooms.stop();
	});

	it("漏收下播帧后，预览和房间核对遇到新的开播时刻就不沿用旧场的累计", async () => {
		const h = harness();
		h.setOnline(true);
		await h.start();
		await h.frame({ cmd: "WATCHED_CHANGE", data: { num: 99 } });
		h.setOnline(true, "2026-03-02 14:00:00");
		const identity = { sourceKey: "bilibili", externalId: EXTERNAL_ID };
		const signal = new AbortController().signal;
		for (const result of [
			await h.rooms.fetchPreview(identity, signal),
			await h.rooms.fetchLiveStatus(identity, signal),
		]) {
			expect(result).toMatchObject({ ok: true, kind: "live" });
			if (result.ok && result.kind === "live")
				expect(result.details).not.toHaveProperty("totalViewers");
		}
		await h.frame({ cmd: "WATCHED_CHANGE", data: { num: 0 } });
		expect(await h.rooms.fetchPreview(identity, signal)).toMatchObject({
			ok: true,
			kind: "live",
			details: { totalViewers: 0 },
		});
		h.rooms.stop();
	});

	it("四类帧都翻成中立互动上报，SC 头像地址留给来源懒取", async () => {
		const h = harness();
		await h.start();
		await h.frame(DANMAKU);
		await h.frame(ENTER);
		await h.frame(SUPERCHAT);
		await h.frame(MEMBERSHIP);

		expect(h.interactions.map((entry) => (entry.report as { kind: string }).kind)).toEqual([
			"viewerChat",
			"viewerEnter",
			"superchat",
			"membership",
		]);
		expect(h.interactions[0]?.report).toMatchObject({
			kind: "viewerChat",
			viewer: { id: "777", name: "观众甲" },
			text: "来了",
		});
		expect(h.interactions[2]?.report).toMatchObject({
			kind: "superchat",
			viewer: { id: "777", name: "观众甲" },
			text: "晚上好",
			amount: 30,
		});
		expect(h.interactions[3]?.report).toMatchObject({
			kind: "membership",
			viewer: { id: "888", name: "观众乙" },
			program: "guard",
			tier: { key: "captain", name: "舰长", rank: 1 },
		});
		h.rooms.stop();
	});

	it("fetchLiveStatus：在播 / 不在播 / 失败，失败只记问题且不停监听，下一次成功清掉", async () => {
		const h = harness();
		await h.start();
		const signal = new AbortController().signal;
		h.setOnline(true);

		await expect(
			h.rooms.fetchLiveStatus({ sourceKey: "bilibili", externalId: EXTERNAL_ID }, signal),
		).resolves.toMatchObject({ ok: true, kind: "live", startedAt: STARTED_AT });
		h.setOnline(false);
		await expect(
			h.rooms.fetchLiveStatus({ sourceKey: "bilibili", externalId: EXTERNAL_ID }, signal),
		).resolves.toMatchObject({ ok: true, kind: "offline" });

		const normalRoomInfo = h.api.fetchLiveRoomInfo;
		h.api.fetchLiveRoomInfo = async () => {
			throw new Error("接口短暂失败");
		};
		await expect(
			h.rooms.fetchLiveStatus({ sourceKey: "bilibili", externalId: EXTERNAL_ID }, signal),
		).resolves.toMatchObject({ ok: false });
		expect(h.problems.present()).toEqual([`${EXTERNAL_ID}:live_status_unavailable`]);
		expect(h.sockets[0]?.closed).toBe(false);

		h.setOnline(true);
		h.api.fetchLiveRoomInfo = normalRoomInfo;
		await expect(
			h.rooms.fetchLiveStatus({ sourceKey: "bilibili", externalId: EXTERNAL_ID }, signal),
		).resolves.toMatchObject({ ok: true, kind: "live" });
		expect(h.problems.present()).toEqual([]);
		h.rooms.stop();
	});

	it("取封面期间打开过滤，开播前按新设置核对权限", async () => {
		const h = harness();
		await h.start();
		h.setOnline(true);
		h.setEncrypted(true);
		let release!: () => void;
		const cover = new Promise<void>((resolve) => {
			release = resolve;
		});
		vi.spyOn(h.ctx, "fetchImage").mockImplementationOnce(async () => {
			await cover;
			return { ok: true, ref: COVER_REF };
		});
		await h.frame(LIVE);
		await h.setFilter(true);
		await h.frame(DANMAKU);
		expect(h.interactions).toEqual([]);
		release();
		await settle();
		expect(h.reports.at(-1)?.report).toMatchObject({
			kind: "start",
			details: { isRestricted: true },
		});
		expect(h.interactions).toHaveLength(1);
		h.rooms.stop();
	});

	it("首次核对中关闭过滤立即放行互动，保留在播结果", async () => {
		const h = harness({ filterRestricted: true });
		h.setOnline(true);
		const release = h.holdRoomInfo();
		const init = vi.spyOn(h.api, "fetchLiveRoomInit");
		await h.start();
		await h.frame(DANMAKU);
		expect(h.interactions).toEqual([]);
		await h.setFilter(false);
		await h.frame(DANMAKU);
		expect(h.interactions).toHaveLength(2);
		release();
		await settle();
		expect(h.reports.at(-1)?.report).toMatchObject({ kind: "status", isLive: true });
		expect(h.interactions).toHaveLength(2);
		expect(init).not.toHaveBeenCalled();
		h.rooms.stop();
	});

	it("关闭过滤同时取消开播和轮询共用的权限查询，保留正常房态", async () => {
		const h = harness({ filterRestricted: true });
		await h.start();
		h.setOnline(true);
		const init = vi
			.spyOn(h.api, "fetchLiveRoomInit")
			.mockImplementation(() => new Promise(() => {}));
		await h.frame(LIVE);
		const status = h.rooms.fetchLiveStatus(
			{ sourceKey: "bilibili", externalId: EXTERNAL_ID },
			new AbortController().signal,
		);
		await settle();
		await h.setFilter(false);
		expect(init).toHaveBeenCalledTimes(1);
		expect(init.mock.calls[0]?.[1]?.aborted).toBe(true);
		expect(await Promise.race([status, "pending"])).toMatchObject({ ok: true });
		expect(h.reports.at(-1)?.report).toMatchObject({ kind: "start" });
		h.rooms.stop();
	});

	it("移除订阅会中止无人等待的开播查询，不在旧房间发布结果", async () => {
		const h = harness({ filterRestricted: true });
		await h.start();
		h.setOnline(true);
		const init = vi
			.spyOn(h.api, "fetchLiveRoomInit")
			.mockImplementation(() => new Promise(() => {}));
		await h.frame(LIVE);
		await h.changeSubscriptions([]);
		expect(init.mock.calls[0]?.[1]?.aborted).toBe(true);
		expect(h.reports).toEqual([]);
		h.rooms.stop();
	});

	it("开播与轮询在同一场复用在途查询，取消轮询不影响开播判定", async () => {
		const h = harness({ filterRestricted: true });
		await h.start();
		h.setOnline(true);
		let finish!: () => void;
		const gate = new Promise<void>((resolve) => {
			finish = resolve;
		});
		const init = vi.spyOn(h.api, "fetchLiveRoomInit").mockImplementation(async () => {
			await gate;
			return ok({ data: { encrypted: true } });
		});
		await h.frame(LIVE);
		const cancel = new AbortController();
		const status = h.rooms.fetchLiveStatus(
			{ sourceKey: "bilibili", externalId: EXTERNAL_ID },
			cancel.signal,
		);
		await settle();
		cancel.abort();
		await expect(status).resolves.toMatchObject({ ok: false });
		expect(init).toHaveBeenCalledTimes(1);
		expect(init.mock.calls[0]?.[1]?.aborted).toBe(false);
		finish();
		await settle();
		expect(h.reports.at(-1)?.report).toMatchObject({
			kind: "start",
			details: { isRestricted: true },
		});
		h.rooms.stop();
	});

	it("房间资料已经占用大部分查询预算时，不再等待额外的权限请求", async () => {
		const h = harness({ filterRestricted: true });
		await h.start();
		h.setOnline(true);
		const release = h.holdRoomInfo();
		const init = vi
			.spyOn(h.api, "fetchLiveRoomInit")
			.mockImplementation(() => new Promise(() => {}));
		const status = h.rooms.fetchLiveStatus(
			{ sourceKey: "bilibili", externalId: EXTERNAL_ID },
			new AbortController().signal,
		);
		await vi.advanceTimersByTimeAsync(14_500);
		release();
		await settle();
		expect(await Promise.race([status, "还在等"])).toMatchObject({ ok: true, kind: "live" });
		expect(init).not.toHaveBeenCalled();
		h.rooms.stop();
	});

	it("room_init 卡住时中止附加查询，在宿主超时前返回已知在播信息", async () => {
		const h = harness({ filterRestricted: true });
		await h.start();
		h.setOnline(true);
		const init = vi
			.spyOn(h.api, "fetchLiveRoomInit")
			.mockImplementation(() => new Promise(() => {}));
		const status = h.rooms.fetchLiveStatus(
			{ sourceKey: "bilibili", externalId: EXTERNAL_ID },
			new AbortController().signal,
		);
		await vi.advanceTimersByTimeAsync(2_000);
		const result = await Promise.race([status, "还在等"]);
		expect(result).toMatchObject({ ok: true, kind: "live", details: { title: "今晚直播" } });
		expect(result).not.toHaveProperty("details.isRestricted");
		expect(init.mock.calls[0]?.[1]?.aborted).toBe(true);
		h.rooms.stop();
	});

	it("房间设了密码(encrypted)：开播报告与拉取式详情都带 isRestricted", async () => {
		const h = harness({ filterRestricted: true });
		await h.start();
		const signal = new AbortController().signal;
		h.setOnline(true);
		h.setEncrypted(true);

		await h.frame(LIVE);
		expect(h.reports.at(-1)).toMatchObject({
			externalId: EXTERNAL_ID,
			report: { kind: "start", details: { isRestricted: true } },
		});
		await expect(
			h.rooms.fetchLiveStatus({ sourceKey: "bilibili", externalId: EXTERNAL_ID }, signal),
		).resolves.toMatchObject({ ok: true, kind: "live", details: { isRestricted: true } });

		h.setEncrypted(false);
		await expect(
			h.rooms.fetchLiveStatus({ sourceKey: "bilibili", externalId: EXTERNAL_ID }, signal),
		).resolves.toMatchObject({ ok: true, kind: "live", details: { isRestricted: false } });
		h.rooms.stop();
	});

	it("fetchPreview：不在播也给详情（封面退到直播间封面、没有开播时刻），失败不报问题、不上报", async () => {
		const h = harness({ filterRestricted: true });
		await h.start();
		const signal = new AbortController().signal;
		h.setOnline(false);
		const reportsBefore = h.reports.length;
		const fetchInit = vi.spyOn(h.api, "fetchLiveRoomInit");

		const preview = await h.rooms.fetchPreview(
			{ sourceKey: "bilibili", externalId: EXTERNAL_ID },
			signal,
		);
		expect(preview).toMatchObject({
			ok: true,
			kind: "live",
			details: { title: "今晚直播", category: "聊天", cover: { ref: COVER_REF } },
		});
		expect(preview).not.toHaveProperty("startedAt");
		expect(fetchInit).not.toHaveBeenCalled();
		// 关键帧是空串(没开播时 B 站就这样):封面拿直播间封面去抓。
		expect(h.fetched.some((url) => url.startsWith("https://i0.hdslb.com/bfs/live/cover.jpg"))).toBe(
			true,
		);

		h.api.fetchLiveRoomInfo = async () => {
			throw new Error("接口短暂失败");
		};
		await expect(
			h.rooms.fetchPreview({ sourceKey: "bilibili", externalId: EXTERNAL_ID }, signal),
		).resolves.toEqual({ ok: false, code: "unavailable", message: "接口短暂失败" });
		expect(h.problems.present()).toEqual([]);
		expect(h.reports).toHaveLength(reportsBefore);
		h.rooms.stop();
	});

	it("fetchPreview：没开通直播间回 not_found，话是给人看的", async () => {
		const h = harness();
		await h.start();
		await h.setRoomId(undefined);
		h.api.fetchUserInfo = (async () => ok({ data: { live_room: { roomid: 0 } } })) as never;
		await expect(
			h.rooms.fetchPreview(
				{ sourceKey: "bilibili", externalId: EXTERNAL_ID },
				new AbortController().signal,
			),
		).resolves.toEqual({ ok: false, code: "not_found", message: "这位创作者还没开通直播间" });
		h.rooms.stop();
	});

	it("开监听时取不到房间信息：报停止监听并关掉连接", async () => {
		const h = harness();
		h.setRoomInfoMode("throws");
		await h.start();

		expect(h.problems.present()).toEqual([`${EXTERNAL_ID}:live_monitor_stopped`]);
		expect(h.sockets).toHaveLength(1);
		expect(h.sockets[0]?.closed).toBe(true);
		h.rooms.stop();
	});

	it("预检明确拒房间：报房间受限；风控只报风控层", async () => {
		const restricted = harness();
		restricted.setPreflight({
			ok: false,
			code: "unsupported",
			message: "encrypted",
		} as never);
		await restricted.start();
		expect(restricted.problems.present()).toEqual([`${EXTERNAL_ID}:live_room_restricted`]);
		restricted.rooms.stop();

		const risk = harness();
		risk.setPreflight({ ok: false, code: "rate_limited", message: "risk" } as never);
		await risk.start();
		expect(risk.problems.present()).toEqual(["risk_controlled"]);
		risk.rooms.stop();
	});

	it("房号缓存没有时按订阅身份解析一次，并把结果交回上下文缓存", async () => {
		const h = harness();
		await h.setRoomId(undefined);
		await h.start();
		expect(h.api.fetchUserInfo).toHaveBeenCalledWith(
			EXTERNAL_ID,
			undefined,
			expect.any(AbortSignal),
		);
		expect(h.roomIds.get(EXTERNAL_ID)).toBe(ROOM_ID);
		h.rooms.stop();
	});

	it("房号解析不出来时原样回失败，不报这一路的状态问题", async () => {
		const h = harness();
		await h.start();
		await h.setRoomId(undefined);
		h.api.fetchUserInfo = (async () => fail("not_found", "查无此人")) as never;
		await expect(
			h.rooms.fetchLiveStatus(
				{ sourceKey: "bilibili", externalId: EXTERNAL_ID },
				new AbortController().signal,
			),
		).resolves.toMatchObject({ ok: false });
		expect(h.problems.present()).toEqual([]);
		expect(h.sockets[0]?.closed).toBe(false);
		h.rooms.stop();
	});

	it("登录失效 → 全部监听拆掉", async () => {
		const h = harness();
		await h.setRoomId("5002", "u2");
		h.setSubscriptions([
			{
				externalId: EXTERNAL_ID,
				features: new Set(["liveStart"]),
				monitorsLive: true,
			},
			{ externalId: "u2", features: new Set(["liveStart"]), monitorsLive: true },
		]);
		await h.start();
		expect(h.sockets).toHaveLength(2);
		expect(h.sockets.every((socket) => !socket.closed)).toBe(true);

		h.loseLogin();
		await settle();
		expect(h.sockets.every((socket) => socket.closed)).toBe(true);
		h.rooms.stop();
	});

	it("登录恢复 → 按名单重开", async () => {
		const h = harness();
		await h.setRoomId("5002", "u2");
		h.setSubscriptions([
			{
				externalId: EXTERNAL_ID,
				features: new Set(["liveStart"]),
				monitorsLive: true,
			},
			{ externalId: "u2", features: new Set(["liveStart"]), monitorsLive: true },
		]);
		await h.start();
		h.loseLogin();
		await settle();
		h.restoreLogin();
		await settle();
		expect(h.sockets).toHaveLength(4);
		expect(h.sockets.slice(2).every((socket) => !socket.closed)).toBe(true);
		h.rooms.stop();
	});

	it("登录失效拆掉上一场会话后重新扫码：新会话不在播,UP 再开播照发开播推送", async () => {
		const h = harness();
		await h.start();
		h.setOnline(true);
		await h.frame(LIVE);
		expect(h.reports.map((entry) => (entry.report as { kind: string }).kind)).toEqual(["start"]);

		// 在播时登录失效:这一场跟着会话一起结束,但房间里事实上已经下播了。
		h.loseLogin();
		await settle();
		h.setOnline(false);
		h.restoreLogin();
		await settle();

		// 新会话核到不在播;UP 再开播不能因为上一场留下的「已报在播」被吞掉。
		h.setOnline(true);
		await h.frame(LIVE);

		expect(h.reports.map((entry) => (entry.report as { kind: string }).kind)).toEqual([
			"start",
			"start",
		]);
		h.rooms.stop();
	});

	it("登出期间核到在播不写进下一个会话：重新登录后开播照发开播推送", async () => {
		const h = harness();
		await h.start();
		h.loseLogin();
		await settle();

		// 登出期间没有活着的会话,这一下核到在播只是那一次轮询的答案。
		h.setOnline(true);
		await expect(
			h.rooms.fetchLiveStatus(
				{ sourceKey: "bilibili", externalId: EXTERNAL_ID },
				new AbortController().signal,
			),
		).resolves.toMatchObject({ ok: true, kind: "live" });

		h.setOnline(false);
		h.restoreLogin();
		await settle();
		h.setOnline(true);
		await h.frame(LIVE);

		expect(h.reports.map((entry) => (entry.report as { kind: string }).kind)).toEqual(["start"]);
		h.rooms.stop();
	});

	it("换了会话的房间还没确认在播时,观看人数帧不报 status", async () => {
		const h = harness();
		await h.start();
		h.setOnline(true);
		await h.frame(LIVE);
		h.reports.length = 0;

		h.loseLogin();
		await settle();
		h.setOnline(false);
		h.restoreLogin();
		await settle();

		await h.frame({ cmd: "WATCHED_CHANGE", data: { num: 10 } });
		expect(h.reports).toEqual([]);

		h.setOnline(true);
		await h.frame(LIVE);
		expect(h.reports.map((entry) => (entry.report as { kind: string }).kind)).toEqual(["start"]);
		h.rooms.stop();
	});

	it("开机确认中连不上：登录恢复后按名单重开监听", async () => {
		const h = harness();
		h.setAuth({ status: "confirming" });
		h.api.fetchCachedMyself = (async () => {
			throw new Error("连不上网");
		}) as never;
		await h.start();
		expect(h.sockets).toHaveLength(0);

		h.api.fetchCachedMyself = async () => ({ code: 0, data: { mid: 1 } });
		h.setAuth({ status: "logged-in", loggedInAt: "2026-10-25T00:01:00.000Z" });
		await settle();

		expect(h.sockets).toHaveLength(1);
		expect(h.sockets[0]?.closed).toBe(false);
		h.rooms.stop();
	});

	it("掉线期间改订阅不起会话：恢复登录后按新名单重开", async () => {
		const h = harness();
		await h.setRoomId("5002", "u2");
		await h.start();
		expect(h.sockets).toHaveLength(1);

		h.loseLogin();
		await settle();
		expect(h.sockets[0]?.closed).toBe(true);

		await h.changeSubscriptions([
			{ externalId: EXTERNAL_ID, features: new Set(["liveStart"]), monitorsLive: true },
			{ externalId: "u2", features: new Set(["liveStart"]), monitorsLive: true },
		]);
		expect(h.sockets).toHaveLength(1);

		h.restoreLogin();
		await settle();
		expect(h.sockets).toHaveLength(3);
		expect(h.sockets.slice(1).every((socket) => !socket.closed)).toBe(true);
		h.rooms.stop();
	});
});
