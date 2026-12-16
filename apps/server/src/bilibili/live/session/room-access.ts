import type { ServiceContext } from "@bilibili-notify/internal";
import { logText } from "../../i18n.js";
import type { RoomContextOptions } from "./room-context.js";

// 仅查询观看限制。不能让这次附加请求耗尽宿主的在播查询预算。
const ROOM_ACCESS_TIMEOUT_MS = 1_500;

/** 调用方停止等待时及时返回，即使底层还没响应中止信号。 */
async function waitForAccess<T>(result: Promise<T>, signal: AbortSignal): Promise<T | undefined> {
	let cancel!: () => void;
	const cancelled = new Promise<undefined>((resolve) => {
		cancel = () => resolve(undefined);
	});
	if (signal.aborted) cancel();
	else signal.addEventListener("abort", cancel, { once: true });
	try {
		return await Promise.race([result, cancelled]);
	} finally {
		signal.removeEventListener("abort", cancel);
	}
}

/** 每次开启过滤得到一个新的查询函数。旧函数随订阅关闭失效，不能借用下一次的权限。 */
export type RoomAccessCheck = (
	roomId: string,
	startedAt: string | undefined,
	signal: AbortSignal,
	deadline?: number,
) => Promise<boolean | undefined>;

export class RoomAccessChecks {
	private readonly enabled = new Map<
		string,
		{ controller: AbortController; check: RoomAccessCheck }
	>();
	private readonly pending = new Map<
		string,
		{
			controller: AbortController;
			result: Promise<boolean | undefined>;
			readers: number;
		}
	>();

	constructor(
		private readonly liveContext: ServiceContext,
		private readonly api: Pick<RoomContextOptions["api"], "fetchLiveRoomInit">,
	) {}

	sync(requested: ReadonlySet<string>): void {
		for (const [id, entry] of this.enabled) {
			if (requested.has(id)) continue;
			entry.controller.abort();
			this.enabled.delete(id);
		}
		for (const id of requested) {
			if (this.enabled.has(id)) continue;
			const controller = new AbortController();
			const check: RoomAccessCheck = async (roomId, startedAt, signal, deadline) => {
				if (deadline !== undefined && Date.now() + ROOM_ACCESS_TIMEOUT_MS >= deadline) return;
				return this.lookup(roomId, startedAt, AbortSignal.any([signal, controller.signal]));
			};
			this.enabled.set(id, { controller, check });
		}
	}

	forCreator(externalId: string): RoomAccessCheck | undefined {
		return this.enabled.get(externalId)?.check;
	}

	clear(): void {
		this.sync(new Set());
		for (const check of this.pending.values()) check.controller.abort();
		this.pending.clear();
	}

	/**
	 * 直播间是不是受限房(需要密码/口令才能观看)。`room_init` 才有 `encrypted` 字段,`get_info` 没有;
	 * 查询失败时返回 `undefined`(不阻止其它判断,详情里也不带受限标记)。
	 */
	private async lookup(
		roomId: string,
		startedAt: string | undefined,
		parent: AbortSignal,
	): Promise<boolean | undefined> {
		if (this.liveContext.signal.aborted || parent.aborted) return undefined;

		// 只合并同一场的并发请求。结果不缓存，下一次轮询要能识别中途上锁或解锁。
		const key = `${roomId}:${startedAt ?? ""}`;
		let check = this.pending.get(key);
		if (!check) {
			const controller = new AbortController();
			check = { controller, readers: 0, result: this.fetchAccess(roomId, controller) };
			this.pending.set(key, check);
		}
		check.readers++;
		try {
			return await waitForAccess(check.result, parent);
		} finally {
			if (--check.readers === 0) {
				if (this.pending.get(key) === check) this.pending.delete(key);
				if (parent.aborted) check.controller.abort();
			}
		}
	}

	private async fetchAccess(
		roomId: string,
		controller: AbortController,
	): Promise<boolean | undefined> {
		const signal = AbortSignal.any([this.liveContext.signal, controller.signal]);
		const timer = this.liveContext.setTimeout(() => {
			this.liveContext.logger.debug(logText("log.bilibili.live.roomAccessUnavailable"), {
				roomId,
				code: "timeout",
			});
			controller.abort();
		}, ROOM_ACCESS_TIMEOUT_MS);
		try {
			const response = await waitForAccess(this.api.fetchLiveRoomInit(roomId, signal), signal);
			if (!response) return undefined;
			if (response.ok && typeof response.data?.encrypted === "boolean")
				return response.data.encrypted;
			this.liveContext.logger.debug(logText("log.bilibili.live.roomAccessUnavailable"), {
				roomId,
				code: response.ok ? "unavailable" : response.code,
				upstreamCode: response.ok ? undefined : response.upstreamCode,
			});
		} catch (error) {
			if (!signal.aborted)
				this.liveContext.logger.debug(logText("log.bilibili.live.roomAccessUnavailable"), {
					roomId,
					error,
				});
		} finally {
			timer.dispose();
		}
		return undefined;
	}
}
