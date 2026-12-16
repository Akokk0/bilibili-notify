import type { Logger, Result, ServiceContext, SourceContext } from "@bilibili-notify/internal";
import type {
	LiveRoomDanmakuResponse,
	LiveRoomInitResponse,
	LiveRoomResponse,
	MyselfResponse,
	UserInfoResponse,
} from "../../api/index.js";
import { logText } from "../../i18n.js";
import type { ProblemLayers } from "../../problem-layers.js";
import { connectLiveRoom, type DanmakuHost } from "../protocol/client.js";
import type { LiveEvent } from "../protocol/events.js";
import type { RoomIds } from "../room-ids.js";
import {
	describeLiveRoomDanmakuAccessDenied,
	LiveRoomAccessDeniedError,
	LiveRoomPreflightBlockedError,
	reasonOfFailure,
} from "./room-helpers.js";

// 仅查询观看限制。不能让这次附加请求耗尽宿主的在播查询预算。
export const ROOM_ACCESS_TIMEOUT_MS = 1_500;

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

type LiveRoomDanmaku = LiveRoomDanmakuResponse["data"];

export type LiveProblems = Pick<
	ProblemLayers,
	"reportRisk" | "resolveRisk" | "reportFailure" | "resolveFailure"
>;

export const MONITOR_STOPPED_CODE = "live_monitor_stopped";
export const ROOM_RESTRICTED_CODE = "live_room_restricted";
export const LIVE_ROOM_NOT_FOUND_CODE = "live_room_not_found";

export const liveRiskPath = (externalId: string): string => `live:${externalId}`;

export interface RoomContextOptions {
	api: {
		fetchLiveRoomInfo(roomId: string): Promise<LiveRoomResponse>;
		fetchLiveRoomInit(
			roomId: string,
			signal?: AbortSignal,
		): Promise<Result<{ data: LiveRoomInitResponse["data"] }>>;
		fetchLiveRoomInfoStreamKey(roomId: string): Promise<Result<{ data: LiveRoomDanmaku }>>;
		fetchUserInfo(externalId: string): Promise<Result<{ data: UserInfoResponse["data"] }>>;
		fetchUpDetails(externalId: string): Promise<unknown>;
		fetchCachedMyself(): Promise<MyselfResponse>;
		fetchCachedBuvid3(): Promise<string>;
		openDanmakuSocket(url: string): unknown;
	};
	liveContext: ServiceContext;
	source: SourceContext;
	problems: LiveProblems;
	roomIds: RoomIds;
	rememberFanClubName(externalId: string, name: string): void;
	rememberSuperchatAvatar(viewerId: string, url: string): void;
}

export class RoomContext {
	readonly api: RoomContextOptions["api"];
	readonly logger: Logger;
	readonly source: SourceContext;
	readonly problems: LiveProblems;
	readonly liveContext: ServiceContext;
	readonly roomIds: RoomIds;
	readonly rememberFanClubName: RoomContextOptions["rememberFanClubName"];
	readonly rememberSuperchatAvatar: RoomContextOptions["rememberSuperchatAvatar"];
	readonly listenerRecord: Record<string, { close(): void; closed: boolean }> = {};

	private disposed = false;
	private readonly accessChecks = new Map<
		string,
		{
			controller: AbortController;
			result: Promise<boolean | undefined>;
			readers: number;
		}
	>();
	private readonly instanceId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
	private readonly hostRotation = new Map<string, number>();

	constructor(opts: RoomContextOptions) {
		this.api = opts.api;
		this.liveContext = opts.liveContext;
		this.logger = opts.liveContext.logger;
		this.source = opts.source;
		this.problems = opts.problems;
		this.roomIds = opts.roomIds;
		this.rememberFanClubName = opts.rememberFanClubName;
		this.rememberSuperchatAvatar = opts.rememberSuperchatAvatar;
	}

	isDisposed(): boolean {
		return this.disposed;
	}

	dispose(): void {
		this.disposed = true;
		for (const check of this.accessChecks.values()) check.controller.abort();
		this.accessChecks.clear();
		this.clearListeners();
	}

	async startLiveRoomListener(
		roomId: string,
		onEvent: (event: LiveEvent) => void | Promise<void>,
		shouldAbort?: () => boolean,
	): Promise<boolean> {
		const aborted = () => this.isDisposed() || shouldAbort?.() === true;
		if (aborted()) return false;
		const roomIdNumber = Number.parseInt(roomId, 10);
		if (!Number.isFinite(roomIdNumber) || roomIdNumber <= 0) {
			this.logger.error(logText("log.bilibili.live.invalidRoomId"), { roomId });
			return false;
		}
		if (this.listenerRecord[roomId]) {
			this.logger.warn(logText("log.bilibili.live.duplicateListener"), { roomId });
			return true;
		}

		let preflight: Result<{ data: LiveRoomDanmaku }>;
		try {
			preflight = await this.api.fetchLiveRoomInfoStreamKey(roomId);
		} catch (error) {
			this.logger.warn(logText("log.bilibili.live.preflightThrew"), { roomId, error });
			return false;
		}
		if (!preflight.ok) {
			switch (preflight.code) {
				case "rate_limited":
					throw new LiveRoomPreflightBlockedError(reasonOfFailure(preflight));
				case "unauthorized":
				case "unavailable":
					this.logger.warn(logText("log.bilibili.live.preflightRejected"), {
						roomId,
						code: preflight.code,
						upstreamCode: preflight.upstreamCode,
						message: preflight.message,
					});
					return false;
				default:
					throw new LiveRoomAccessDeniedError(reasonOfFailure(preflight));
			}
		}
		const info = preflight.data;
		const denied = describeLiveRoomDanmakuAccessDenied(info);
		if (denied) throw new LiveRoomAccessDeniedError(denied);
		const token = typeof info?.token === "string" ? info.token.trim() : "";
		const hostList: DanmakuHost[] = [];
		for (const entry of Array.isArray(info?.host_list) ? info.host_list : []) {
			const host = entry as { host?: unknown; wss_port?: unknown };
			if (typeof host.host === "string" && host.host && typeof host.wss_port === "number") {
				hostList.push({ host: host.host, wssPort: host.wss_port });
			}
		}
		if (!token || hostList.length === 0) {
			this.logger.warn(logText("log.bilibili.live.connectionInfoIncomplete"), { roomId });
			return false;
		}

		let self: MyselfResponse;
		try {
			self = await this.api.fetchCachedMyself();
		} catch (error) {
			this.logger.warn(logText("log.bilibili.live.selfInfoThrew"), { roomId, error });
			return false;
		}
		if (self.code !== 0 || !self.data) {
			this.logger.warn(logText("log.bilibili.live.selfInfoRejected"), {
				roomId,
				upstreamCode: self.code,
			});
			return false;
		}
		const buvid = await this.api.fetchCachedBuvid3();
		if (aborted()) return false;

		const attempt = this.hostRotation.get(roomId) ?? 0;
		this.hostRotation.set(roomId, attempt + 1);
		const offset = attempt % hostList.length;
		const rotated = [...hostList.slice(offset), ...hostList.slice(0, offset)];
		const listener = connectLiveRoom({
			roomId: roomIdNumber,
			uid: self.data.mid,
			token,
			buvid,
			hostList: rotated,
			createSocket: (url) => this.api.openDanmakuSocket(url) as never,
			onEvent,
		});
		if (aborted()) {
			listener.close();
			return false;
		}
		this.listenerRecord[roomId] = listener;
		this.logger.info(logText("log.bilibili.live.listenerCreated"), { roomId });
		this.logSideEffectState(`listener:created room=${roomId}`);
		return true;
	}

	async fetchRoomInfo(roomId: string): Promise<LiveRoomResponse["data"] | undefined> {
		try {
			const response = await this.api.fetchLiveRoomInfo(roomId);
			return response.data;
		} catch (error) {
			this.logger.error(logText("log.bilibili.live.roomInfoThrew"), { roomId, error });
			return undefined;
		}
	}

	/**
	 * 直播间是不是受限房(需要密码/口令才能观看)。`room_init` 才有 `encrypted` 字段,`get_info` 没有;
	 * 查询失败时返回 `undefined`(不阻止其它判断,详情里也不带受限标记)。
	 */
	async fetchRoomRestricted(
		roomId: string,
		startedAt: string | undefined,
		parent: AbortSignal,
	): Promise<boolean | undefined> {
		if (this.disposed || this.liveContext.signal.aborted || parent.aborted) return undefined;

		// 只合并同一场的并发请求。结果不缓存，下一次轮询要能识别中途上锁或解锁。
		const key = `${roomId}:${startedAt ?? ""}`;
		let check = this.accessChecks.get(key);
		if (!check) {
			const controller = new AbortController();
			check = { controller, readers: 0, result: this.fetchAccess(roomId, controller) };
			this.accessChecks.set(key, check);
		}
		check.readers++;
		try {
			return await waitForAccess(check.result, parent);
		} finally {
			if (--check.readers === 0) {
				this.accessChecks.delete(key);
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
			this.logger.debug(logText("log.bilibili.live.roomAccessUnavailable"), {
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
			this.logger.debug(logText("log.bilibili.live.roomAccessUnavailable"), {
				roomId,
				code: response.ok ? "unavailable" : response.code,
				upstreamCode: response.ok ? undefined : response.upstreamCode,
			});
		} catch (error) {
			if (!signal.aborted)
				this.logger.debug(logText("log.bilibili.live.roomAccessUnavailable"), { roomId, error });
		} finally {
			timer.dispose();
		}
		return undefined;
	}

	async fetchUpProfile(externalId: string): Promise<{ name?: string; fanClubName?: string }> {
		try {
			const response = (await this.api.fetchUpDetails(externalId)) as {
				data?: { medal_name?: unknown; info?: { uname?: unknown } };
			};
			const fanClubName =
				typeof response.data?.medal_name === "string" ? response.data.medal_name : undefined;
			if (fanClubName) this.rememberFanClubName(externalId, fanClubName);
			return {
				...(typeof response.data?.info?.uname === "string"
					? { name: response.data.info.uname }
					: {}),
				...(fanClubName === undefined ? {} : { fanClubName }),
			};
		} catch (error) {
			this.logger.warn(logText("log.bilibili.live.fanClubThrew"), {
				roomId: this.roomIds.get(externalId) ?? "",
				error,
			});
			return {};
		}
	}

	closeListener(roomId: string): void {
		const listener = this.listenerRecord[roomId];
		if (!listener) {
			this.logger.debug(logText("log.bilibili.live.listenerMissing"), { roomId });
			return;
		}
		if (listener.closed) {
			this.logger.debug(logText("log.bilibili.live.listenerEnded"), { roomId });
			delete this.listenerRecord[roomId];
			return;
		}
		listener.close();
		delete this.listenerRecord[roomId];
		this.logger.info(logText("log.bilibili.live.listenerClosed"), { roomId });
		this.logSideEffectState(`listener:closed room=${roomId}`);
	}

	clearListeners(): void {
		this.logSideEffectState("listeners:before-clear");
		for (const roomId of Object.keys(this.listenerRecord)) this.closeListener(roomId);
		this.logSideEffectState("listeners:after-clear");
	}

	private logSideEffectState(stage: string): void {
		this.logger.debug(logText("log.bilibili.live.listenerState"), {
			instanceId: this.instanceId,
			stage,
			listeners: Object.keys(this.listenerRecord).length,
			disposed: this.disposed,
		});
	}
}
