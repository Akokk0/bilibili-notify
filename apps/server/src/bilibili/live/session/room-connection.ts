import type { Disposable } from "@bilibili-notify/internal";
import { riskBackoffStepMs } from "../../api/index.js";
import { logText } from "../../i18n.js";
import { PROBLEM_TEXTS } from "../../problem-texts.js";
import type { LiveEvent } from "../protocol/events.js";
import {
	liveRiskPath,
	MONITOR_STOPPED_CODE,
	ROOM_RESTRICTED_CODE,
	type RoomContext,
	type RoomIdentity,
} from "./room-context.js";
import { LiveRoomAccessDeniedError, LiveRoomPreflightBlockedError } from "./room-helpers.js";

export const LIVE_WS_STALE_MS = 180_000;
const RECONNECT_BACKOFF_MS = [1_000, 2_000, 4_000, 8_000, 16_000] as const;
const LIVE_WS_WATCHDOG_INTERVAL_MS = 60_000;

type NextAttempt = "done" | "retry" | "backoff";
type ReconnectReason = "error" | "close" | "watchdog" | "preflight";
type ReconnectDetails = {
	error?: unknown;
	upstreamCode?: number;
	staleMs?: number;
	lastActivityReason?: ActivityReason;
};
type ActivityReason =
	| "connected"
	| "open"
	| "auth-ok"
	| "heartbeat"
	| "danmu"
	| "superchat"
	| "room-change"
	| "watched"
	| "liked"
	| "guard"
	| "live-start"
	| "live-end"
	| "interact"
	| "raw"
	| "other"
	| "close";

export type RoomEvent = Extract<
	LiveEvent,
	{
		kind:
			| "danmu"
			| "superchat"
			| "guard-buy"
			| "user-action"
			| "room-change"
			| "watched"
			| "live-start"
			| "live-end";
	}
>;

interface RoomConnectionHandlers {
	onConnected(): Promise<boolean>;
	onEvent(event: RoomEvent): void | Promise<void>;
	onExhausted(): void;
	onCancel(): void;
}

/** 单个房间的监听、保活与恢复。房态由会话核对，连接只关心能否继续监听。 */
export class RoomConnection {
	private readonly lifetime = new AbortController();
	private reconnecting = false;
	private retryRequested = false;
	private watchdogTimer?: Disposable;
	private lastActivityAt = 0;
	private lastActivityReason: ActivityReason = "connected";
	private readonly degradedRawCounts = new Map<string, number>();

	constructor(
		private readonly ctx: RoomContext,
		private readonly room: RoomIdentity,
		private readonly handlers: RoomConnectionHandlers,
	) {}

	get signal(): AbortSignal {
		return this.lifetime.signal;
	}

	get alive(): boolean {
		return !this.lifetime.signal.aborted && !this.ctx.isDisposed();
	}

	cancel(): void {
		this.lifetime.abort();
		this.handlers.onCancel();
		this.reconnecting = false;
		this.watchdogTimer?.dispose();
		this.watchdogTimer = undefined;
		this.retireRisk();
	}

	private reportStopped(reason: () => string): void {
		if (!this.alive) return;
		const text = PROBLEM_TEXTS.liveMonitorStopped;
		this.ctx.problems.reportFailure({
			externalId: this.room.externalId,
			code: MONITOR_STOPPED_CODE,
			message: () => text.text(this.room.roomId, reason()),
			notify: text.notify,
			lasting: true,
			recoveryMessage: () => text.recovery(this.room.roomId),
		});
	}

	private reportRestricted(reason: string): void {
		if (!this.alive) return;
		const text = PROBLEM_TEXTS.liveRoomRestricted;
		this.ctx.problems.reportFailure({
			externalId: this.room.externalId,
			code: ROOM_RESTRICTED_CODE,
			message: () => text.text(this.room.roomId, reason),
			notify: text.notify,
			lasting: true,
			recoveryMessage: () => text.recovery(this.room.roomId),
		});
	}

	private resolveStopped(code: typeof MONITOR_STOPPED_CODE | typeof ROOM_RESTRICTED_CODE): void {
		if (!this.alive) return;
		this.ctx.problems.resolveFailure({ externalId: this.room.externalId, code });
	}

	private reportRisk(): void {
		if (!this.alive) return;
		this.ctx.problems.reportRisk(liveRiskPath(this.room.externalId), {
			notify: PROBLEM_TEXTS.riskControlled.notify.live,
		});
	}

	private resolveRisk(relieved: boolean): void {
		if (!this.alive) return;
		this.ctx.problems.resolveRisk(
			liveRiskPath(this.room.externalId),
			relieved ? undefined : { notify: false },
		);
	}

	private retireRisk(): void {
		this.ctx.problems.resolveRisk(liveRiskPath(this.room.externalId), { notify: false });
	}

	roomInfoReceived(): void {
		this.resolveStopped(MONITOR_STOPPED_CODE);
	}

	stopForRoomInfo(): void {
		this.reportStopped(PROBLEM_TEXTS.liveStopReasons.roomInfo);
		this.stop("room-info");
	}

	private stop(reason: "restricted" | "connect-failed" | "room-info", error?: unknown): void {
		this.logMonitoringStopped(reason, error);
		this.ctx.closeListener(this.room.roomId);
		this.cancel();
	}

	async bootstrap(): Promise<void> {
		if ((await this.connect("initial")) === "backoff") void this.reconnect("preflight");
	}

	/** 首连和重连共用预检与取消规则。重连失败按秒重试，风控按分钟退避，明确拒绝则停止。 */
	private async connect(mode: "initial" | "reconnect"): Promise<NextAttempt> {
		let connected = false;
		try {
			connected = await this.ctx.startLiveRoomListener(
				this.room.roomId,
				(event) => this.onEvent(event),
				() => this.signal.aborted,
			);
		} catch (error) {
			if (!this.alive) return "done";
			if (error instanceof LiveRoomAccessDeniedError) {
				if (mode === "initial") this.resolveRisk(false);
				this.reportRestricted(error.message);
				this.stop("restricted", error);
				return "done";
			}
			if (error instanceof LiveRoomPreflightBlockedError) {
				this.reportRisk();
				if (mode === "initial") {
					this.ctx.logger.warn(logText("log.bilibili.live.initialPreflightBlocked"), {
						roomId: this.room.roomId,
						error,
					});
				}
				return "backoff";
			}
			if (mode === "initial") {
				this.resolveRisk(false);
				throw error;
			}
			this.ctx.logger.warn(logText("log.bilibili.live.reconnectStartThrew"), {
				roomId: this.room.roomId,
				error,
			});
		}
		// 等待预检时订阅可能已被替换，不能关闭新会话的监听。
		if (!this.alive) return "done";
		this.resolveRisk(connected);
		if (!connected) {
			if (mode === "initial") {
				this.reportStopped(PROBLEM_TEXTS.liveStopReasons.danmakuConnect);
				this.stop("connect-failed");
				return "done";
			}
			this.ctx.logger.warn(logText("log.bilibili.live.reconnectFailed"), {
				roomId: this.room.roomId,
			});
			return "retry";
		}
		if (mode === "initial") this.resolveStopped(ROOM_RESTRICTED_CODE);
		else {
			this.ctx.logger.info(logText("log.bilibili.live.reconnected"), { roomId: this.room.roomId });
			this.markActivity("connected");
		}
		this.startWatchdog();
		if ((await this.handlers.onConnected()) || !this.alive) return "done";
		if (mode === "initial") {
			this.stopForRoomInfo();
			return "done";
		}
		this.ctx.logger.warn(logText("log.bilibili.live.reconnectedStateFailed"), {
			roomId: this.room.roomId,
		});
		return "backoff";
	}

	private onEvent(event: LiveEvent): void | Promise<void> {
		switch (event.kind) {
			case "open":
			case "auth-ok":
			case "heartbeat":
			case "liked":
				this.markActivity(event.kind);
				return;
			case "auth-failed":
				this.ctx.logger.warn(logText("log.bilibili.live.authFailed"), {
					roomId: this.room.roomId,
					upstreamCode: event.code,
				});
				void this.reconnect("error", { upstreamCode: event.code });
				return;
			case "closed":
				this.markActivity("close");
				if (this.alive) void this.reconnect("close");
				return;
			case "error":
				return this.reconnect("error", { error: event.error });
			case "danmu":
			case "superchat":
			case "room-change":
			case "watched":
			case "live-start":
			case "live-end":
				this.markActivity(event.kind);
				return this.handlers.onEvent(event);
			case "guard-buy":
				this.markActivity("guard");
				return this.handlers.onEvent(event);
			case "user-action":
				if (event.action !== "enter") return;
				this.markActivity("interact");
				return this.handlers.onEvent(event);
			case "raw":
				this.markActivity("raw");
				if (event.degraded) this.noteDegradedRaw(event.cmd);
				return;
			default:
				this.markActivity("other");
		}
	}

	private markActivity(reason: ActivityReason): void {
		this.lastActivityAt = Date.now();
		this.lastActivityReason = reason;
	}

	private startWatchdog(): void {
		if (this.watchdogTimer || !this.alive) return;
		this.watchdogTimer = this.ctx.liveContext.setInterval(() => {
			if (!this.alive || this.reconnecting) return;
			const staleMs = Date.now() - this.lastActivityAt;
			if (staleMs >= LIVE_WS_STALE_MS) {
				void this.reconnect("watchdog", { staleMs, lastActivityReason: this.lastActivityReason });
			}
		}, LIVE_WS_WATCHDOG_INTERVAL_MS);
	}

	private sleep(ms: number): Promise<void> {
		return new Promise((resolve) => {
			const cancel = () => {
				timer.dispose();
				resolve();
			};
			const timer = this.ctx.liveContext.setTimeout(() => {
				this.signal.removeEventListener("abort", cancel);
				resolve();
			}, ms);
			if (this.signal.aborted) cancel();
			else this.signal.addEventListener("abort", cancel, { once: true });
		});
	}

	private async reconnect(reason: ReconnectReason, detail?: ReconnectDetails): Promise<void> {
		if (!this.alive) return;
		if (this.reconnecting) {
			// 新连接核对房态时也可能断开。由当前循环接手，错误与关闭只算一次。
			this.retryRequested = true;
			return;
		}
		this.reconnecting = true;
		try {
			await this.reconnectLoop(reason, detail);
		} catch (error) {
			this.ctx.logger.error(logText("log.bilibili.live.reconnectThrew"), {
				roomId: this.room.roomId,
				error,
			});
		} finally {
			this.reconnecting = false;
		}
	}

	private async reconnectLoop(reason: ReconnectReason, detail?: ReconnectDetails): Promise<void> {
		let next: NextAttempt = reason === "preflight" ? "backoff" : "retry";
		let reconnectAttempts = 0;
		let preflightAttempts = 0;
		while (true) {
			if (!this.alive) return;
			this.ctx.closeListener(this.room.roomId);
			let delay: number | undefined;
			if (next === "backoff") {
				delay = riskBackoffStepMs(preflightAttempts++);
				reconnectAttempts = 0;
				this.ctx.logger.warn(logText("log.bilibili.live.preflightRetry"), {
					roomId: this.room.roomId,
					reason,
					...detail,
					delayMs: delay,
					attempt: preflightAttempts,
				});
			} else {
				delay = RECONNECT_BACKOFF_MS[reconnectAttempts];
				if (delay === undefined) break;
				reconnectAttempts++;
				this.ctx.logger.warn(logText("log.bilibili.live.reconnectScheduled"), {
					roomId: this.room.roomId,
					reason,
					...detail,
					delayMs: delay,
					attempt: reconnectAttempts,
					maxAttempts: RECONNECT_BACKOFF_MS.length,
				});
			}
			await this.sleep(delay);
			if (!this.alive) return;

			// 退避期间的重复通知属于上一条连接。
			this.retryRequested = false;
			next = await this.connect("reconnect");
			if (next === "done" && this.retryRequested) next = "retry";
			if (next === "done") return;
		}
		this.giveUp(reason, detail);
	}

	private giveUp(reason: ReconnectReason, detail?: ReconnectDetails): void {
		this.ctx.logger.error(logText("log.bilibili.live.reconnectExhausted"), {
			roomId: this.room.roomId,
			reason,
			...detail,
			maxAttempts: RECONNECT_BACKOFF_MS.length,
		});
		this.logMonitoringStopped("retries-exhausted");
		try {
			this.handlers.onExhausted();
			this.reportStopped(PROBLEM_TEXTS.liveStopReasons.gaveUp);
		} catch (error) {
			this.ctx.logger.warn(logText("log.bilibili.live.stoppedReportFailed"), {
				roomId: this.room.roomId,
				error,
			});
		} finally {
			this.ctx.closeListener(this.room.roomId);
			this.cancel();
		}
	}

	private logMonitoringStopped(
		reason: "restricted" | "connect-failed" | "room-info" | "retries-exhausted",
		error?: unknown,
	): void {
		this.ctx.logger.error(logText("log.bilibili.live.monitorStopped"), {
			roomId: this.room.roomId,
			reason,
			error,
		});
	}

	private noteDegradedRaw(cmd: string): void {
		const count = (this.degradedRawCounts.get(cmd) ?? 0) + 1;
		this.degradedRawCounts.set(cmd, count);
		if (count === 1 || count % 100 === 0) {
			this.ctx.logger.warn(logText("log.bilibili.live.protocolDegraded"), {
				roomId: this.room.roomId,
				cmd,
				count,
			});
		}
	}
}
