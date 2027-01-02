import {
	type Disposable,
	fail,
	type KeyValueStore,
	type Logger,
	ok,
	type Result,
} from "@bilibili-notify/internal";
import { errorMessageOf } from "../../util/error-message.js";
import type { Api } from "../api/index.js";
import { waitForResponse } from "../api/wait-for-response.js";
import { logText } from "../i18n.js";

/**
 * 两次解析请求之间至少隔 300ms。冷启动时直播监听会对名单里的每位 UP 一起要房号;
 * 不隔开就会一起打 wbi 接口。
 */
const REQUEST_INTERVAL_MS = 300;

export interface RoomIds {
	/** 同步读这个人的房号缓存;只认正整数串。 */
	get(externalId: string): string | undefined;
	/** 复用空间资料里的房号。只给仍在订阅且缓存为空的账号补写。 */
	remember(externalId: string, roomId: number, signal: AbortSignal): Promise<void>;
	/** 读缓存或请求用户信息解析房号;同一个人的在途请求合并成一发。 */
	resolve(externalId: string, signal?: AbortSignal): Promise<Result<{ roomId: string }>>;
	/** 名单变了:删掉不在名单里的人留下的 `room:<uid>`。 */
	syncSubscriptions(): void;
}

function positiveIntegerString(value: unknown): string | undefined {
	return typeof value === "string" && /^[1-9]\d*$/.test(value) ? value : undefined;
}

export function createRoomIds(opts: {
	signal?: AbortSignal;
	api: Pick<Api, "fetchUserInfo">;
	state: Pick<KeyValueStore, "get" | "set" | "delete">;
	subscriptions: () => readonly { externalId: string }[];
	setTimeout: (fn: () => void, ms: number) => Disposable;
	now?: () => number;
	logger: Logger;
}): RoomIds {
	const now = opts.now ?? Date.now;
	const subscribedIds = () => new Set(opts.subscriptions().map((view) => view.externalId));
	let knownExternalIds = subscribedIds();
	let lastNetworkAt: number | undefined;
	let networkTail = Promise.resolve();
	let stateTail = Promise.resolve();
	const inFlight = new Map<
		string,
		{
			readers: number;
			controller: AbortController;
			result: Promise<Result<{ roomId: string }>>;
		}
	>();

	/** 状态写的读改删排成一条队,免得解析写缓存和名单删除交错后把刚删的键写回来。 */
	function stateTask<T>(task: () => Promise<T>): Promise<T> {
		const made = stateTail.then(task, task);
		stateTail = made.then(
			() => undefined,
			() => undefined,
		);
		return made;
	}

	function wait(ms: number, signal: AbortSignal): Promise<void> {
		return new Promise((resolve) => {
			let timer: Disposable | undefined;
			let settled = false;
			const finish = (): void => {
				if (settled) return;
				settled = true;
				timer?.dispose();
				signal.removeEventListener("abort", finish);
				resolve();
			};
			signal.addEventListener("abort", finish, { once: true });
			timer = opts.setTimeout(finish, ms);
			if (settled) timer.dispose();
		});
	}

	/** 所有出网共享一条队;后一发从上一次出网开始计时,隔够 300ms 才发。 */
	function runNetwork<T>(signal: AbortSignal, task: () => Promise<T>): Promise<T> {
		const made = networkTail.then(async () => {
			signal.throwIfAborted();
			if (lastNetworkAt !== undefined) {
				const waitMs = Math.max(0, REQUEST_INTERVAL_MS - (now() - lastNetworkAt));
				if (waitMs > 0) await wait(waitMs, signal);
			}
			signal.throwIfAborted();
			lastNetworkAt = now();
			return await task();
		});
		networkTail = made.then(
			() => undefined,
			() => undefined,
		);
		return made;
	}

	function get(externalId: string): string | undefined {
		// 番剧出行账号没有自己的直播间。固定房号只用于直播解析，资料仍查本人。
		if (externalId === "11783021") return "931774";
		return positiveIntegerString(opts.state.get(`room:${externalId}`));
	}

	async function remember(externalId: string, roomId: number, signal: AbortSignal): Promise<void> {
		if (!Number.isSafeInteger(roomId) || roomId <= 0 || get(externalId)) return;
		const written = await stateTask(() => {
			if (
				signal.aborted ||
				opts.signal?.aborted ||
				get(externalId) ||
				!subscribedIds().has(externalId)
			)
				return Promise.resolve(ok());
			return opts.state.set(`room:${externalId}`, String(roomId));
		});
		if (!written.ok) {
			opts.logger.warn(logText("log.bilibili.live.roomIdWriteFailed"), {
				externalId,
				code: written.code,
				message: written.message,
			});
		}
	}

	async function request(
		externalId: string,
		signal: AbortSignal,
	): Promise<Result<{ roomId: string }>> {
		let result: Awaited<ReturnType<Api["fetchUserInfo"]>>;
		try {
			result = await runNetwork(signal, () =>
				opts.api.fetchUserInfo(externalId, undefined, signal),
			);
		} catch (error) {
			return fail("unavailable", errorMessageOf(error));
		}
		if (!result.ok) return result;

		const roomId = result.data?.live_room?.roomid;
		if (typeof roomId !== "number" || !Number.isSafeInteger(roomId) || roomId <= 0) {
			return fail("not_found", "live room is not available");
		}
		await remember(externalId, roomId, signal);
		return ok({ roomId: String(roomId) });
	}

	return {
		get,
		remember,
		async resolve(externalId, caller) {
			const signal =
				caller && opts.signal ? AbortSignal.any([caller, opts.signal]) : (caller ?? opts.signal);
			const cancelled = () => fail("indeterminate", "room id request was cancelled");
			if (signal?.aborted) return cancelled();
			const cached = get(externalId);
			if (cached) return ok({ roomId: cached });
			let running = inFlight.get(externalId);
			if (!running) {
				const controller = new AbortController();
				running = { controller, readers: 0, result: request(externalId, controller.signal) };
				inFlight.set(externalId, running);
			}
			// 资料刷新的短时限不能取消直播监听仍在等的同一发请求。
			running.readers++;
			try {
				return signal
					? ((await waitForResponse(running.result, signal)) ?? cancelled())
					: await running.result;
			} finally {
				if (--running.readers === 0) {
					inFlight.delete(externalId);
					if (signal?.aborted) running.controller.abort();
				}
			}
		},
		syncSubscriptions() {
			const current = subscribedIds();
			for (const externalId of knownExternalIds) {
				if (current.has(externalId)) continue;
				void stateTask(() => opts.state.delete(`room:${externalId}`)).then((removed) => {
					if (removed.ok) return;
					opts.logger.warn(logText("log.bilibili.live.roomIdDeleteFailed"), {
						externalId,
						code: removed.code,
						message: removed.message,
					});
				});
			}
			knownExternalIds = current;
		},
	};
}
