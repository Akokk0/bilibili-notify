import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { deferred } from "../../../../__tests__/support/track-context.js";
import { LiveRoomPreflightBlockedError } from "../room-helpers.js";
import { makeSessionHarness } from "./support/room-session.js";

const LIVE_ROOM = {
	uid: 1,
	room_id: 1,
	live_status: 1,
	live_time: "2026-01-01 10:00:00",
	title: "标题",
	user_cover: "",
	keyframe: "",
	area_name: "分区",
};
const OFFLINE_ROOM = {
	...LIVE_ROOM,
	live_status: 0,
	live_time: "0000-00-00 00:00:00",
};

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(1_000_000);
});

afterEach(() => {
	vi.useRealTimers();
	vi.clearAllMocks();
});

describe("bootstrap() 期间到达的下播事件", () => {
	it("装好 WS 到翻状态之间收到 END → 不翻成在播", async () => {
		const h = makeSessionHarness();
		h.setRoomInfo(async () => {
			await h.dispatch({ kind: "live-end" });
			return LIVE_ROOM;
		});

		await h.bootstrap();

		expect(h.reports).toEqual([]);
		await h.dispatch({ kind: "watched", num: 42 });
		expect(h.session.watchedAt(undefined)).toBeUndefined();
	});

	it("预检被拦后重连补跑初始房态,期间收到 END → 不翻成在播", async () => {
		const h = makeSessionHarness();
		h.startLiveRoomListener.mockRejectedValueOnce(
			new LiveRoomPreflightBlockedError("B 站返回 code=-352"),
		);
		await h.bootstrap();
		expect(h.timeoutDelays).toEqual([60_000]);

		let release = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		// 长尾到点后连上,补跑初始房态时正卡在拉房间信息这一下。
		h.setRoomInfo(async () => {
			await gate;
			return LIVE_ROOM;
		});
		await h.runTimeouts();
		await h.dispatch({ kind: "live-end" });
		release();
		for (let i = 0; i < 10; i++) await h.settle();

		expect(h.reports).toEqual([]);
		await h.dispatch({ kind: "watched", num: 42 });
		expect(h.session.watchedAt(undefined)).toBeUndefined();
	});

	it("期间真开播不能被去重吞掉 —— 否则换来一个反向的永久卡死", async () => {
		let release = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let call = 0;
		const h = makeSessionHarness({
			roomInfo: async () => {
				call++;
				if (call === 1) {
					await gate;
					return OFFLINE_ROOM;
				}
				return LIVE_ROOM;
			},
		});

		const bootstrap = h.session.bootstrap();
		await h.settle();
		await h.dispatch({ kind: "live-start" });
		release();
		await bootstrap;

		expect(h.reports).toEqual([
			{
				externalId: "u1",
				report: expect.objectContaining({ kind: "start" }),
			},
		]);
		await h.dispatch({ kind: "watched", num: 42 });
		expect(h.session.watchedAt(undefined)).toBe(42);
	});

	it("没有 END 时照常翻成在播 —— 守卫不能把正常路径也一并挡掉", async () => {
		const h = makeSessionHarness({ roomInfo: async () => LIVE_ROOM });
		await h.bootstrap();
		expect(h.reports).toEqual([
			{
				externalId: "u1",
				report: expect.objectContaining({ kind: "status", isLive: true }),
			},
		]);
		await h.dispatch({ kind: "watched", num: 42 });
		expect(h.session.watchedAt(undefined)).toBe(42);
	});
});

describe("onLiveStart 准备期间到达的下播事件", () => {
	it("刷新房间信息期间收到 END → 不翻成在播", async () => {
		const h = makeSessionHarness();
		await h.bootstrap();
		h.setRoomInfo(async () => {
			await h.dispatch({ kind: "live-end" });
			return LIVE_ROOM;
		});

		await h.dispatch({ kind: "live-start" });

		expect(h.reports).toEqual([]);
		await h.dispatch({ kind: "watched", num: 42 });
		expect(h.session.watchedAt(undefined)).toBeUndefined();
	});

	it("落在 END 冷却期里的那条也算数 —— 冷却是给重复帧用的,不是给新一场用的", async () => {
		const h = makeSessionHarness();
		await h.bootstrap();
		await h.dispatch({ kind: "live-end" });
		h.setRoomInfo(async () => {
			await h.dispatch({ kind: "live-end" });
			return LIVE_ROOM;
		});

		await h.dispatch({ kind: "live-start" });

		expect(h.reports).toEqual([]);
		await h.dispatch({ kind: "watched", num: 42 });
		expect(h.session.watchedAt(undefined)).toBeUndefined();
	});

	it("没有 END 时照常开播并推卡", async () => {
		const h = makeSessionHarness();
		await h.bootstrap();
		h.setRoomInfo(async () => LIVE_ROOM);

		await h.dispatch({ kind: "live-start" });

		expect(h.reports).toEqual([
			{
				externalId: "u1",
				report: expect.objectContaining({ kind: "start" }),
			},
		]);
		await h.dispatch({ kind: "watched", num: 42 });
		expect(h.session.watchedAt(undefined)).toBe(42);
	});
});

describe("轮询与实时帧的先后顺序", () => {
	it("首次核对确认在播后 LIVE 接手，旧封面返回不能提前放行互动或重复建场", async () => {
		const cover = deferred<{ ok: true; ref: string }>();
		const access = deferred<boolean>();
		const h = makeSessionHarness({
			isRestricted: false,
			roomInfo: async () => ({ ...LIVE_ROOM, keyframe: "https://example.com/frame.jpg" }),
			fetchImage: () => cover.promise,
		});
		const initial = h.bootstrap();
		await h.settle();
		expect(h.fetchRoomRestricted).toHaveBeenCalledTimes(1);
		await h.dispatch({ kind: "danmu", content: "来了", user: { uid: 7, name: "观众" } });
		h.setRoomInfo(async () => LIVE_ROOM);
		h.fetchRoomRestricted.mockImplementationOnce(() => access.promise);
		const start = h.dispatch({ kind: "live-start" });
		cover.resolve({ ok: true, ref: "old.webp" });
		await initial;
		expect(h.reports).toEqual([]);
		expect(h.interactions).toEqual([]);
		access.resolve(true);
		await start;
		expect(h.reports).toMatchObject([
			{ report: { kind: "start", details: { isRestricted: true } } },
		]);
		expect(h.interactions).toMatchObject([{ report: { kind: "viewerChat", text: "来了" } }]);
	});

	it("在播时开启过滤，权限返回前下播，暂存弹幕只上报一次，迟到的权限不再更新房态", async () => {
		const h = makeSessionHarness({ liveStatus: 1 });
		await h.bootstrap();
		const result = deferred<boolean>();
		h.session.updateAccessCheck(() => result.promise);
		await h.dispatch({ kind: "danmu", content: "再见", user: { uid: 7, name: "观众" } });
		expect(h.interactions).toEqual([]);
		await h.dispatch({ kind: "live-end" });
		expect(h.interactions).toMatchObject([{ report: { kind: "viewerChat", text: "再见" } }]);
		result.resolve(true);
		await h.settle();
		expect(h.interactions).toHaveLength(1);
		expect(h.reports.map(({ report }) => report)).toMatchObject([
			{ kind: "status" },
			{ kind: "end" },
		]);
	});

	it("旧轮询晚于开播返回离线，保留这一场的观看人数并正常收尾", async () => {
		const h = makeSessionHarness();
		await h.bootstrap();
		const record = h.session.captureStatusRecorder();
		h.setRoomInfo(async () => LIVE_ROOM);
		await h.dispatch({ kind: "live-start" });
		await h.dispatch({ kind: "watched", num: 42 });
		record(false);
		await h.dispatch({ kind: "live-end" });
		expect(h.reports.at(-1)?.report).toMatchObject({ kind: "end", details: { totalViewers: 42 } });
	});

	it("下播后旧轮询返回在播，后续人数帧不能重开一场", async () => {
		const h = makeSessionHarness({ liveStatus: 1 });
		await h.bootstrap();
		const record = h.session.captureStatusRecorder();
		await h.dispatch({ kind: "live-end" });
		record(true);
		await h.dispatch({ kind: "watched", num: 42 });
		expect(h.reports.map(({ report }) => report)).toMatchObject([
			{ kind: "status" },
			{ kind: "end" },
		]);
	});
});

describe("开播 / 下播的重复与失败守卫", () => {
	it("冷却期内(lastLiveStart 刚刷新)→ 忽略,不拉房间信息", async () => {
		const h = makeSessionHarness();
		await h.bootstrap();
		h.setRoomInfo(async () => LIVE_ROOM);
		await h.dispatch({ kind: "live-start" });
		const fetches = h.fetchRoomInfo.mock.calls.length;
		h.setReportedLive(false);
		await h.dispatch({ kind: "live-start" });
		expect(h.fetchRoomInfo).toHaveBeenCalledTimes(fetches);
	});

	it("已是开播状态(liveStatus=true)→ 忽略重复开播", async () => {
		const h = makeSessionHarness();
		await h.bootstrap();
		h.setReportedLive(true);
		await h.dispatch({ kind: "live-start" });
		expect(h.fetchRoomInfo).toHaveBeenCalledTimes(1);
	});

	it("拉直播间信息失败(useLiveRoomInfo=false)→ stopMonitoring,不推卡", async () => {
		const h = makeSessionHarness();
		await h.bootstrap();
		h.setRoomInfo(async () => undefined);
		await h.dispatch({ kind: "live-start" });
		expect(h.problems.reportFailure).toHaveBeenCalledWith(
			expect.objectContaining({ code: "live_monitor_stopped" }),
		);
		expect(h.closeListener).toHaveBeenCalledWith("r1");
	});

	it("冷却期内 → 忽略,不调 handleLiveEnd", async () => {
		const h = makeSessionHarness();
		await h.bootstrap();
		await h.dispatch({ kind: "live-end" });
		h.setReportedLive(true);
		await h.dispatch({ kind: "live-end" });
		expect(h.reports).toEqual([]);
	});
});
