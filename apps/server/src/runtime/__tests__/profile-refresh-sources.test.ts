import { type CreatorProfileReport, fail, ok, type Subscription } from "@bilibili-notify/internal";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { deferred } from "../../__tests__/support/track-context.js";
import { startProfileRefreshHarness } from "./profile-refresh-support.js";

const sub = (id: string, sourceKey: string, externalId: string, enabled = true): Subscription =>
	({ id, identity: { sourceKey, externalId }, enabled }) as Subscription;
const report = (name: string, followers = 100): CreatorProfileReport => ({ name, followers });

let close: (() => void) | undefined;
afterEach(() => {
	close?.();
	close = undefined;
	vi.useRealTimers();
});

describe("资料刷新按在册来源拉取", () => {
	it("改 Cron 时撤销已经排进共享队列、尚未交给来源的资料请求", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-01-01T12:00:00Z"));
		const options = {
			runTimers: true,
			cron: "*/10 * * * *",
			subscriptions: [sub("a", "alpha", "a")],
			sources: { alpha: async () => ok(report("alpha")) },
		};
		const p = await startProfileRefreshHarness(options);
		close = () => {
			p.handle.dispose();
			p.cache.dispose();
		};
		const busy = deferred();
		const task = p.gates.run("alpha", () => busy.promise);
		await vi.advanceTimersByTimeAsync(4000);
		options.cron = "*/5 * * * *";
		p.bus.emit("config-changed", { scope: "globals" });
		busy.resolve();
		await task;
		await vi.advanceTimersByTimeAsync(Date.parse("2026-01-01T12:04:59.999Z") - Date.now());
		expect(p.sourceCalls).toHaveLength(0);
		await vi.advanceTimersByTimeAsync(1);
		expect(p.sourceCalls.map((identity) => identity.externalId)).toEqual(["a"]);
	});

	it("来源被其他操作占用时，错峰间隔从实际发出请求开始计算", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-01-01T12:00:00Z"));
		const p = await startProfileRefreshHarness({
			runTimers: true,
			subscriptions: Array.from({ length: 60 }, (_, i) => sub(String(i), "alpha", String(i))),
			sources: { alpha: async () => ok(report("alpha")) },
		});
		close = () => {
			p.handle.dispose();
			p.cache.dispose();
		};
		const busy = deferred();
		const task = p.gates.run("alpha", () => busy.promise);
		await vi.advanceTimersByTimeAsync(14_000);
		expect(p.sourceCalls).toHaveLength(0);
		busy.resolve();
		await task;
		await vi.advanceTimersByTimeAsync(9_999);
		expect(p.sourceCalls.map((identity) => identity.externalId)).toEqual(["0"]);
		await vi.advanceTimersByTimeAsync(1);
		expect(p.sourceCalls.map((identity) => identity.externalId)).toEqual(["0", "1"]);
	});

	it("长周期切回短周期时，按新的间隔重新安排下一条", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-01-01T12:08:57Z"));
		const calls: string[] = [];
		const p = await startProfileRefreshHarness({
			runTimers: true,
			cron: "0,10 * * * *",
			subscriptions: [sub("a", "alpha", "a"), sub("b", "alpha", "b")],
			sources: {
				alpha: async ({ externalId }) => {
					calls.push(`${new Date().toISOString().slice(11, 16)} ${externalId}`);
					return ok(report(externalId));
				},
			},
		});
		close = () => {
			p.handle.dispose();
			p.cache.dispose();
		};
		await vi.advanceTimersByTimeAsync(60 * 60_000 + 3_000);
		expect(calls).toEqual(["12:09 a", "12:34 b", "12:59 a", "13:04 b", "13:09 a"]);
	});

	it("末条请求跨过整点，下一轮仍按相同次序刷到它", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-01-01T12:01:56Z"));
		const ids = ["a", "b", "c", "d", "e"];
		const p = await startProfileRefreshHarness({
			runTimers: true,
			subscriptions: ids.map((id) => sub(id, "alpha", id)),
			sources: {
				alpha: async (identity) => {
					await new Promise((resolve) => setTimeout(resolve, 2000));
					return ok(report(identity.externalId));
				},
			},
		});
		close = () => {
			p.handle.dispose();
			p.cache.dispose();
		};
		// 12:09:59 发出的 e 在 12:10:01 才完成。到 12:19:59 应再次轮到它。
		await vi.advanceTimersByTimeAsync(18 * 60_000 + 3_000);
		expect(p.sourceCalls.map((identity) => identity.externalId)).toEqual([...ids, ...ids]);
	});

	it("启动时恢复粉丝快照失败，资料首刷和后续定时刷新仍会运行", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-01-01T12:00:00Z"));
		const p = await startProfileRefreshHarness({
			runTimers: true,
			subscriptions: [sub("a", "alpha", "a")],
			sources: { alpha: async () => ok(report("a")) },
			findEarliest: vi.fn(async () => undefined).mockRejectedValueOnce(new Error("EIO")),
		});
		close = () => {
			p.handle.dispose();
			p.cache.dispose();
		};
		await vi.advanceTimersByTimeAsync(605_000);
		expect(p.sourceCalls.map((identity) => identity.externalId)).toEqual(["a", "a"]);
	});

	it("启动跨过 Cron 时，慢来源不拖住其他来源的面板或下一轮", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-01-01T12:09:56Z"));
		const slow = deferred();
		const p = await startProfileRefreshHarness({
			runTimers: true,
			subscriptions: [sub("a", "alpha", "a"), sub("b", "beta", "b")],
			sources: {
				alpha: async () => {
					await slow.promise;
					return ok(report("alpha"));
				},
				beta: async () => ok(report("beta", 200)),
			},
			findNearestBefore: async () => ({ sampledAt: new Date(0).toISOString(), followers: 100 }),
		});
		close = () => {
			p.handle.dispose();
			p.cache.dispose();
		};
		const changes: string[] = [];
		p.bus.on("followers-entry-updated", ({ entry }) => changes.push(entry.subscriptionId));
		await vi.advanceTimersByTimeAsync(5_000);
		expect(changes).toEqual(["b"]);
		expect(p.handle.getLastEntries().find((e) => e.subscriptionId === "b")?.current).toBe(200);
		slow.resolve();
		await vi.advanceTimersByTimeAsync(Date.parse("2026-01-01T12:19:58.999Z") - Date.now());
		expect(changes).toEqual(["b", "a"]);
		await vi.advanceTimersByTimeAsync(1);
		// 两个来源都应在首条出发 10 分钟后再刷，跨整点的 a 也不能漏掉。
		expect(changes.slice(2).sort()).toEqual(["a", "b"]);
	});

	it("只调在册来源的启用订阅;同一来源串行,不同来源并行", async () => {
		let releaseFirst = (): void => {};
		const firstGate = new Promise<void>((resolve) => {
			releaseFirst = resolve;
		});
		let firstStarted = false;
		const a = vi.fn(async (identity) => {
			if (identity.externalId === "a1") {
				firstStarted = true;
				await firstGate;
			}
			return ok(report(identity.externalId));
		});
		const b = vi.fn(async (identity) => ok(report(identity.externalId)));
		const p = await startProfileRefreshHarness({
			subscriptions: [
				sub("a1", "alpha", "a1"),
				sub("a2", "alpha", "a2"),
				sub("disabled", "alpha", "off", false),
				sub("outside", "outside", "x"),
			],
			sources: { alpha: a, beta: b },
		});
		close = () => {
			p.handle.dispose();
			p.cache.dispose();
		};

		const polling = p.handle.pollNow();
		await vi.waitFor(() => expect(firstStarted).toBe(true));
		await vi.waitFor(() =>
			expect(a).toHaveBeenCalledWith(
				{ sourceKey: "alpha", externalId: "a1" },
				expect.any(AbortSignal),
			),
		);
		expect(p.sourceCalls).toEqual([{ sourceKey: "alpha", externalId: "a1" }]);
		releaseFirst();
		await polling;

		expect(p.sourceCalls).toEqual([
			{ sourceKey: "alpha", externalId: "a1" },
			{ sourceKey: "alpha", externalId: "a2" },
		]);
		expect(b).not.toHaveBeenCalled();
	});

	it("两个在册来源各跑一条,不因为前一个来源没落定而等它", async () => {
		let releaseAlpha = (): void => {};
		const alphaGate = new Promise<void>((resolve) => {
			releaseAlpha = resolve;
		});
		const alpha = vi.fn(async () => {
			await alphaGate;
			return ok(report("alpha"));
		});
		const beta = vi.fn(async () => ok(report("beta")));
		const p = await startProfileRefreshHarness({
			subscriptions: [sub("a", "alpha", "a"), sub("b", "beta", "b")],
			sources: { alpha, beta },
		});
		close = () => {
			p.handle.dispose();
			p.cache.dispose();
		};

		const polling = p.handle.pollNow();
		await vi.waitFor(() => expect(beta).toHaveBeenCalledTimes(1));
		expect(alpha).toHaveBeenCalledTimes(1);
		releaseAlpha();
		await polling;
	});
});

describe("资料刷新记录粉丝活跃", () => {
	it("成功带粉丝数且启用时记 followers", async () => {
		const p = await startProfileRefreshHarness({
			subscriptions: [sub("sub-1", "alpha", "creator-1")],
			sources: { alpha: async () => ok(report("甲", 120)) },
		});
		close = () => {
			p.handle.dispose();
			p.cache.dispose();
		};

		await p.handle.pollNow();

		expect(p.recordActive.mock.calls).toEqual([["sub-1", "followers"]]);
	});

	it("停用、没带粉丝数与失败时都不记 followers", async () => {
		const p = await startProfileRefreshHarness({
			subscriptions: [
				sub("disabled", "alpha", "off", false),
				sub("without-followers", "alpha", "no-count"),
				sub("failed", "alpha", "failed"),
			],
			sources: {
				alpha: async (identity) =>
					identity.externalId === "failed"
						? fail("unavailable", "upstream unavailable")
						: ok({ name: identity.externalId }),
			},
		});
		close = () => {
			p.handle.dispose();
			p.cache.dispose();
		};

		await p.handle.pollNow();

		expect(p.recordActive).not.toHaveBeenCalled();
	});
});
