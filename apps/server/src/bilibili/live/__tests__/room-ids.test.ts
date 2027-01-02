import {
	fail,
	type Logger,
	ok,
	type Result,
	type SourceSubscriptionView,
} from "@bilibili-notify/internal";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { memoryKeyValueStores } from "../../../__tests__/support/memory-key-value-store.js";
import { deferred } from "../../../__tests__/support/track-context.js";
import type { UserInfoResponse } from "../../api/index.js";
import { createRoomIds } from "../room-ids.js";

const ROOM_ID = 5050;

function harness(subscribed = ["42"]) {
	const state = memoryKeyValueStores("state");
	const fetchUserInfo = vi.fn(
		async (
			_externalId: string,
			_griskId?: string,
			_signal?: AbortSignal,
		): Promise<Result<{ data: UserInfoResponse["data"] }>> =>
			ok({ data: { live_room: { roomid: ROOM_ID } } }),
	);
	let subscriptions: string[] = subscribed;
	const ids = createRoomIds({
		api: { fetchUserInfo },
		state: state.store,
		subscriptions: () =>
			subscriptions.map((externalId): SourceSubscriptionView => ({
				externalId,
				features: new Set(),
				monitorsLive: true,
			})),
		setTimeout: (fn: () => void, ms: number) => {
			const timer = globalThis.setTimeout(fn, ms);
			return { dispose: () => globalThis.clearTimeout(timer) };
		},
		now: Date.now,
		logger: {
			debug: vi.fn(),
			info: vi.fn(),
			warn: vi.fn(),
			error: vi.fn(),
		} as unknown as Logger,
	});
	return {
		ids,
		state: state.store,
		fetchUserInfo,
		setSubscriptions(next: string[]) {
			subscriptions = next;
		},
	};
}

afterEach(() => {
	vi.useRealTimers();
});

describe("RoomIds", () => {
	it("番剧出行使用固定房号，不查询用户资料", async () => {
		const h = harness();
		expect(await h.ids.resolve("11783021")).toEqual(ok({ roomId: "931774" }));
		expect(h.fetchUserInfo).not.toHaveBeenCalled();
	});

	it("state 里的正整数房号直接复用,不出网", async () => {
		const h = harness();
		await h.state.set("room:42", "5050");

		await expect(h.ids.resolve("42")).resolves.toEqual(ok({ roomId: "5050" }));

		expect(h.fetchUserInfo).not.toHaveBeenCalled();
	});

	it("空间资料补齐房号后解析不再出网，已有房号不覆盖", async () => {
		const h = harness();
		const signal = new AbortController().signal;
		await h.ids.remember("42", 5050, signal);
		await h.ids.remember("42", 6060, signal);
		expect(await h.ids.resolve("42")).toEqual(ok({ roomId: "5050" }));
		expect(h.fetchUserInfo).not.toHaveBeenCalled();
	});

	it("无效房号、名单外账号和已取消的刷新都不写入", async () => {
		const h = harness();
		const controller = new AbortController();
		await h.ids.remember("42", 0, controller.signal);
		await h.ids.remember("43", 5050, controller.signal);
		controller.abort();
		await h.ids.remember("42", 5050, controller.signal);
		expect(h.ids.get("42")).toBeUndefined();
		expect(h.ids.get("43")).toBeUndefined();
	});

	it("解出的房号写进这个人的 room 键,下次直接用", async () => {
		const h = harness();

		await expect(h.ids.resolve("42")).resolves.toEqual(ok({ roomId: "5050" }));
		await expect(h.ids.resolve("42")).resolves.toEqual(ok({ roomId: "5050" }));

		expect(h.state.get("room:42")).toBe("5050");
		expect(h.fetchUserInfo).toHaveBeenCalledTimes(1);
	});

	it("同一个人并发解析两次只出一发", async () => {
		const h = harness();
		let release: (result: Result<{ data: UserInfoResponse["data"] }>) => void = () => {};
		h.fetchUserInfo.mockImplementation(
			() =>
				new Promise((resolve) => {
					release = resolve;
				}),
		);

		const first = h.ids.resolve("42");
		const second = h.ids.resolve("42");
		await vi.waitFor(() => expect(h.fetchUserInfo).toHaveBeenCalledTimes(1));
		release(ok({ data: { live_room: { roomid: ROOM_ID } } }));

		await expect(Promise.all([first, second])).resolves.toEqual([
			ok({ roomId: "5050" }),
			ok({ roomId: "5050" }),
		]);
		expect(h.fetchUserInfo).toHaveBeenCalledTimes(1);
	});

	it.each([true, false])(
		"资料查询中止时只在没有共用者时取消房号请求（共用=%s）",
		async (shared) => {
			vi.useFakeTimers();
			const h = harness();
			const reply = deferred<Result<{ data: UserInfoResponse["data"] }>>();
			h.fetchUserInfo.mockReturnValueOnce(reply.promise);
			const profile = new AbortController();
			const first = h.ids.resolve("42", profile.signal);
			const second = shared ? h.ids.resolve("42") : undefined;
			await vi.advanceTimersByTimeAsync(0);
			profile.abort();
			await vi.advanceTimersByTimeAsync(0);
			expect(h.fetchUserInfo.mock.calls[0]?.[2]?.aborted).toBe(!shared);
			expect(await first).toMatchObject({ ok: false, code: "indeterminate" });
			reply.resolve(ok({ data: { live_room: { roomid: ROOM_ID } } }));
			await vi.advanceTimersByTimeAsync(0);
			if (shared) expect(await second).toEqual(ok({ roomId: "5050" }));
			expect(h.state.get("room:42")).toBe(shared ? "5050" : undefined);
			expect(h.fetchUserInfo).toHaveBeenCalledTimes(1);
		},
	);

	it("两个人的请求之间隔 300ms", async () => {
		vi.useFakeTimers();
		const h = harness(["42", "43"]);

		const first = h.ids.resolve("42");
		const second = h.ids.resolve("43");
		await vi.advanceTimersByTimeAsync(0);
		expect(h.fetchUserInfo).toHaveBeenCalledTimes(1);

		await vi.advanceTimersByTimeAsync(299);
		expect(h.fetchUserInfo).toHaveBeenCalledTimes(1);

		await vi.advanceTimersByTimeAsync(1);
		await expect(Promise.all([first, second])).resolves.toEqual([
			ok({ roomId: "5050" }),
			ok({ roomId: "5050" }),
		]);
		expect(h.fetchUserInfo.mock.calls.map(([externalId]) => externalId)).toEqual(["42", "43"]);
	});

	it("不在名单里的人解出来也不写 state", async () => {
		const h = harness([]);

		await expect(h.ids.resolve("42")).resolves.toEqual(ok({ roomId: "5050" }));

		expect(h.state.get("room:42")).toBeUndefined();
	});

	it("名单少了人,删掉他的 room 键", async () => {
		const h = harness();
		await h.state.set("room:42", "5050");
		h.setSubscriptions([]);

		h.ids.syncSubscriptions();

		await vi.waitFor(() => expect(h.state.get("room:42")).toBeUndefined());
	});

	it.each([0, -1, undefined])("roomid 是 %s 时回 not_found,不写 state", async (roomid) => {
		const h = harness();
		h.fetchUserInfo.mockResolvedValue(ok({ data: { live_room: { roomid } } }));

		await expect(h.ids.resolve("42")).resolves.toMatchObject({
			ok: false,
			code: "not_found",
		});

		expect(h.state.get("room:42")).toBeUndefined();
	});

	it("请求层的失败原样交回", async () => {
		const h = harness();
		const failure = fail("rate_limited", "risk control");
		h.fetchUserInfo.mockResolvedValue(failure);

		await expect(h.ids.resolve("42")).resolves.toEqual(failure);

		expect(h.state.get("room:42")).toBeUndefined();
	});

	it("请求抛错收成 unavailable", async () => {
		const h = harness();
		h.fetchUserInfo.mockRejectedValue(new Error("network down"));

		await expect(h.ids.resolve("42")).resolves.toMatchObject({
			ok: false,
			code: "unavailable",
			message: "network down",
		});

		expect(h.state.get("room:42")).toBeUndefined();
	});
});
