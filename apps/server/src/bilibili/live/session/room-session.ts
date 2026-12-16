import type { Disposable, LiveDetails, LiveInteractionReport } from "@bilibili-notify/internal";
import { riskBackoffStepMs } from "../../api/index.js";
import { logText, t as serverText } from "../../i18n.js";
import { IMAGE_REQUEST_HEADERS, scaledImageUrl } from "../../images.js";
import { PROBLEM_TEXTS } from "../../problem-texts.js";
import { liveDetailsFromRoomInfo, liveTimeToIso } from "../live-card-input.js";
import { membershipEventFromLiveEvent } from "../membership-event.js";
import type { LiveEvent } from "../protocol/events.js";
import { superchatEventFromLiveEvent } from "../superchat-event.js";
import {
	liveRiskPath,
	MONITOR_STOPPED_CODE,
	ROOM_RESTRICTED_CODE,
	type RoomContext,
} from "./room-context.js";
import { LiveRoomAccessDeniedError, LiveRoomPreflightBlockedError } from "./room-helpers.js";

const LIVE_EVENT_COOLDOWN = 10 * 1000;
export const LIVE_WS_STALE_MS = 180_000;

const VIEWERS_EMIT_THROTTLE_MS = 2_000;
const RECONNECT_BACKOFF_MS = [1_000, 2_000, 4_000, 8_000, 16_000] as const;
const LIVE_WS_WATCHDOG_INTERVAL_MS = 60_000;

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
	| "watched"
	| "liked"
	| "guard"
	| "live-start"
	| "live-end"
	| "interact"
	| "raw"
	| "other"
	| "close";

interface PendingRoom {
	phase: "initial" | "start" | "recheck" | "access";
	reports?: LiveInteractionReport[];
}

export class RoomSession {
	private upName = "";
	private watchedNumber: number | undefined;
	private startedAt?: string;
	private lastLiveStart = 0;
	private lastLiveEnd = 0;
	private lastViewersReportAt = 0;
	private bootstrapped = false;
	private bootstrapInFlight = false;
	private startingUp = false;
	// 房态核对用对象身份区分并发的 LIVE。只有需要核对权限时才暂存互动。
	private pendingRoom?: PendingRoom;
	/**
	 * 本会话是否已经报过在播。标记属于这一个会话:会话没了(登录失效拆掉、订阅移除、放弃监听)
	 * 它也就没了,不会像挂在 `RoomContext` 上那样带进下一个会话。
	 */
	private reportedLive = false;
	private statusRevision = 0;
	/**
	 * 单调递增的下播序号:每次收到 `LIVE_END` 就 +1。每条「await 完了要宣布在播」的路在第一个 await
	 * 之前记下它,最后一个 await 之后再比一次 —— 变了说明这期间来过下播,别再把状态翻回在播。
	 * 这样以后再加一条要宣布在播的路,不需要记得配对任何开关。
	 */
	private liveEndSeq = 0;
	private readonly lifetime = new AbortController();
	private reconnecting = false;
	private reconnectAttempts = 0;
	private reconnectTimer?: Disposable;
	private reconnectWake?: () => void;
	private watchdogTimer?: Disposable;
	private lastActivityAt = 0;
	private lastActivityReason: ActivityReason = "connected";
	private readonly degradedRawCounts = new Map<string, number>();

	constructor(
		private readonly ctx: RoomContext,
		private readonly room: { externalId: string; roomId: string },
		private accessSignal?: AbortSignal,
	) {}

	private get alive(): boolean {
		return !this.lifetime.signal.aborted && !this.ctx.isDisposed();
	}

	/** 设置变化只影响权限查询，不重建弹幕连接或重复上报开播。 */
	updateAccessCheck(signal: AbortSignal | undefined): void {
		this.accessSignal = signal;
		if (!signal) {
			// 取消权限查询不能取消同一时间正在进行的房态核对。
			if (this.pendingRoom?.phase === "access") this.flushInteractions();
			else this.drainInteractions();
			return;
		}
		if (this.pendingRoom) {
			this.pendingRoom.reports ??= [];
			return;
		}
		if (!this.reportedLive || !this.alive) return;
		const pending: PendingRoom = { phase: "access", reports: [] };
		this.pendingRoom = pending;
		const startedAt = this.startedAt;
		void this.checkAccess(startedAt, signal).then((isRestricted) => {
			if (
				!this.alive ||
				signal.aborted ||
				pending !== this.pendingRoom ||
				pending.phase !== "access"
			)
				return;
			if (this.reportedLive && this.startedAt === startedAt && isRestricted !== undefined) {
				this.ctx.source.reportLive(this.room.externalId, {
					kind: "status",
					isLive: true,
					...(startedAt && { startedAt }),
					details: { isRestricted },
				});
			}
			this.flushInteractions();
		});
	}

	private checkAccess(startedAt: string | undefined, signal: AbortSignal) {
		return this.ctx.fetchRoomRestricted(
			this.room.roomId,
			startedAt,
			AbortSignal.any([this.lifetime.signal, signal]),
		);
	}

	/** 轮询只回写发起时的会话，不能拿迟到的离线快照盖掉后来的开播。 */
	captureStatusRecorder(): (live: boolean, startedAt?: string) => void {
		const revision = this.statusRevision;
		return (live, startedAt) => {
			if (this.alive && !this.startingUp && this.statusRevision === revision)
				this.noteLiveStatus(live, startedAt);
		};
	}

	noteLiveStatus(live: boolean, startedAt?: string): void {
		this.statusRevision++;
		if (!live || (this.startedAt && startedAt && this.startedAt !== startedAt)) {
			this.watchedNumber = undefined;
			this.lastViewersReportAt = 0;
		}
		this.startedAt = live ? (startedAt ?? this.startedAt) : undefined;
		this.reportedLive = live;
	}

	/** HTTP 核对与预览读取当前监听的计数。有开播时刻可比时，同时核对场次。 */
	watchedAt(startedAt: string | undefined): number | undefined {
		if (!this.reportedLive || (this.startedAt && startedAt && this.startedAt !== startedAt)) return;
		return this.watchedNumber;
	}

	cancel(): void {
		this.lifetime.abort();
		this.pendingRoom = undefined;
		this.reconnecting = false;
		this.watchdogTimer?.dispose();
		this.watchdogTimer = undefined;
		this.reconnectTimer?.dispose();
		this.reconnectTimer = undefined;
		this.reconnectWake?.();
		this.reconnectWake = undefined;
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

	private async details(
		roomInfo: Record<string, unknown>,
		status: "start" | "streaming" = "start",
	): Promise<LiveDetails> {
		const access = this.accessSignal;
		const startedAt = liveTimeToIso(roomInfo);
		const [coverRef, restriction] = await Promise.all([
			this.fetchCover(roomInfo, status),
			access && this.checkAccess(startedAt, access),
			this.rememberFanClub(),
		]);
		// 拉封面或主播资料时可能切换过滤设置，不能沿用上一次的权限。
		const isRestricted =
			this.accessSignal === access
				? restriction
				: this.accessSignal && (await this.checkAccess(startedAt, this.accessSignal));
		return liveDetailsFromRoomInfo(roomInfo, {
			...(coverRef === undefined ? {} : { coverRef }),
			...(isRestricted === undefined ? {} : { isRestricted }),
			status,
		});
	}

	private async fetchCover(
		roomInfo: Record<string, unknown>,
		status: "start" | "streaming",
	): Promise<string | undefined> {
		const roomCover = typeof roomInfo.user_cover === "string" ? roomInfo.user_cover : "";
		const keyframe = typeof roomInfo.keyframe === "string" ? roomInfo.keyframe : "";
		const coverUrl = status === "streaming" ? keyframe || roomCover : roomCover || keyframe;
		if (!coverUrl) return undefined;
		const fetched = await this.ctx.source.fetchImage(scaledImageUrl(coverUrl), {
			headers: IMAGE_REQUEST_HEADERS,
		});
		return fetched.ok ? fetched.ref : undefined;
	}

	private reportLiveRoom(
		kind: "start" | "status",
		info: Record<string, unknown>,
		details: LiveDetails,
	): void {
		if (!this.alive) return;
		const startedAt = liveTimeToIso(info);
		this.noteLiveStatus(true, startedAt);
		if (this.watchedNumber !== undefined) details.totalViewers = this.watchedNumber;
		this.ctx.source.reportLive(this.room.externalId, {
			...(kind === "start" ? { kind } : { kind, isLive: true }),
			...(startedAt === undefined ? {} : { startedAt }),
			details,
		});
		this.flushInteractions();
	}

	private reportLiveEnd(now = Date.now()): void {
		this.finishPendingInteractions();
		const wasLive = this.reportedLive;
		const totalViewers = this.watchedNumber;
		this.noteLiveStatus(false);
		if (!wasLive || !this.alive) return;
		this.ctx.source.reportLive(this.room.externalId, {
			kind: "end",
			endedAt: new Date(now).toISOString(),
			...(totalViewers === undefined ? {} : { details: { totalViewers } }),
		});
	}

	private async fetchState(): Promise<Record<string, unknown> | undefined> {
		return this.ctx.fetchRoomInfo(this.room.roomId);
	}

	private async rememberFanClub(): Promise<void> {
		const up = await this.ctx.fetchUpProfile(this.room.externalId);
		if (up.name && !this.upName) this.upName = up.name;
	}

	async bootstrap(): Promise<void> {
		let listening = false;
		try {
			listening = await this.ctx.startLiveRoomListener(
				this.room.roomId,
				this.buildEventHandler(),
				() => this.lifetime.signal.aborted,
			);
		} catch (error) {
			if (error instanceof LiveRoomAccessDeniedError) {
				this.resolveRisk(false);
				this.reportRestricted(error.message);
				this.logMonitoringStopped("restricted", error);
				this.ctx.closeListener(this.room.roomId);
				this.cancel();
				return;
			}
			if (error instanceof LiveRoomPreflightBlockedError) {
				this.reportRisk();
				this.ctx.logger.warn(logText("log.bilibili.live.initialPreflightBlocked"), {
					roomId: this.room.roomId,
					error,
				});
				void this.reconnect("preflight");
				return;
			}
			this.resolveRisk(false);
			throw error;
		}
		this.resolveRisk(listening);
		if (!listening) {
			this.reportStopped(PROBLEM_TEXTS.liveStopReasons.danmakuConnect);
			this.logMonitoringStopped("connect-failed");
			this.ctx.closeListener(this.room.roomId);
			this.cancel();
			return;
		}
		this.resolveStopped(ROOM_RESTRICTED_CODE);
		this.startWatchdog();

		const ready = await this.bootstrapState();
		if (!ready) {
			this.reportStopped(PROBLEM_TEXTS.liveStopReasons.roomInfo);
			this.logMonitoringStopped("room-info");
			this.ctx.closeListener(this.room.roomId);
			this.cancel();
		}
	}

	private async bootstrapState(reportEnd = false): Promise<boolean> {
		this.bootstrapInFlight = true;
		if (this.pendingRoom?.phase === "access") this.pendingRoom.phase = "recheck";
		this.pendingRoom ??= {
			phase: reportEnd ? "recheck" : "initial",
			reports: this.accessSignal ? [] : undefined,
		};
		let ready = false;
		try {
			ready = await this.refreshLiveStatus(reportEnd);
			return ready;
		} finally {
			this.bootstrapInFlight = false;
			// 未开播的直播间也能发弹幕。并发收到 LIVE 时由开播流程接手。
			if (!this.startingUp) {
				if (ready) this.flushInteractions();
				else this.finishPendingInteractions();
			}
		}
	}

	/**
	 * 拿房间信息核一次在播状态。启动与重连后补跑共用这一条路:
	 * 在播 → 这期间没来过下播才报 `status`;不在播时,只有 `reportEnd`(重连后核对「刚才还在播的那一场」)
	 * 才收口成 `end`。启动那一次不收口:这一刻的标记可能是并发的开播事件刚设的,或者是上一场留下的,
	 * 都不能拿它宣布下播。
	 * 回 `false` 只有一种情况:拿不到房间信息。
	 */
	private async refreshLiveStatus(reportEnd: boolean): Promise<boolean> {
		const endSeq = this.liveEndSeq;
		const pending = this.pendingRoom;
		const info = await this.fetchState();
		// LIVE 已接手这个房间，之前发出的查询不能替新场次发布状态或停止监听。
		if (pending !== this.pendingRoom && this.liveEndSeq === endSeq) {
			this.bootstrapped = true;
			return true;
		}
		if (!info?.uid) return false;
		this.bootstrapped = true;
		this.resolveStopped(MONITOR_STOPPED_CODE);
		if (Number(info.live_status) !== 1) {
			if (!this.reportedLive) {
				if (!this.startingUp) this.noteLiveStatus(false);
				return true;
			}
			if (!reportEnd) return true;
			this.reportLiveEnd();
			return true;
		}

		// 已确认在播后，重复 LIVE 前的互动也属于这一场，继续等权限。
		if (pending?.phase === "initial") pending.phase = "start";
		const details = await this.details(info, "streaming");
		if (this.liveEndSeq !== endSeq) {
			if (reportEnd) {
				this.ctx.logger.info(logText("log.bilibili.live.endedDuringReconnect"), {
					roomId: this.room.roomId,
				});
			} else {
				this.ctx.logger.info(logText("log.bilibili.live.endedDuringStart"), {
					roomId: this.room.roomId,
				});
			}
			return true;
		}
		this.reportLiveRoom("status", info, details);
		return true;
	}

	private buildEventHandler(): (event: LiveEvent) => void | Promise<void> {
		return (event) => {
			switch (event.kind) {
				case "open":
					this.markActivity("open");
					return;
				case "auth-ok":
					this.markActivity("auth-ok");
					return;
				case "auth-failed":
					this.ctx.logger.warn(logText("log.bilibili.live.authFailed"), {
						roomId: this.room.roomId,
						upstreamCode: event.code,
					});
					void this.reconnect("error", { upstreamCode: event.code });
					return;
				case "heartbeat":
					this.markActivity("heartbeat");
					return;
				case "closed":
					this.markActivity("close");
					if (this.alive) void this.reconnect("close");
					return;
				case "error":
					return this.reconnect("error", { error: event.error });
				case "danmu":
					this.markActivity("danmu");
					this.reportInteraction({
						kind: "viewerChat",
						viewer: { id: String(event.user.uid), name: event.user.name },
						text: event.content,
					});
					return;
				case "superchat":
					this.markActivity("superchat");
					return this.onPaidInteraction(event);
				case "guard-buy":
					this.markActivity("guard");
					return this.onPaidInteraction(event);
				case "watched":
					this.markActivity("watched");
					if (!this.reportedLive && !this.startingUp && !this.bootstrapInFlight) return;
					this.watchedNumber = event.num;
					// 轮询可能已标记在播。首份完整详情会带上人数，避免裸人数先建场并触发补报。
					if (!this.startingUp && !this.bootstrapInFlight) this.reportViewers(event.num);
					return;
				case "liked":
					this.markActivity("liked");
					return;
				case "live-start":
					this.markActivity("live-start");
					return this.onLiveStart();
				case "live-end":
					this.markActivity("live-end");
					return this.onLiveEnd();
				case "user-action":
					if (event.action === "enter") {
						this.markActivity("interact");
						this.reportInteraction({
							kind: "viewerEnter",
							viewer: { id: String(event.user.uid), name: event.user.name },
						});
					}
					return;
				case "raw":
					this.markActivity("raw");
					if (event.degraded) this.noteDegradedRaw(event.cmd);
					return;
				default:
					this.markActivity("other");
			}
		};
	}

	private reportInteraction(report: LiveInteractionReport): void {
		if (!this.alive) return;
		if (this.pendingRoom?.reports) {
			// 只暂存到本次房态核对结束。按条数截断会让密集弹幕挤掉后来的付费提醒和统计。
			this.pendingRoom.reports.push(report);
			return;
		}
		this.ctx.source.reportLiveInteraction(this.room.externalId, report);
	}

	/** 核对中的旧场还有已知权限，下播前先入统计。未建场的暂存不能带到下一场。 */
	private finishPendingInteractions(): void {
		if (this.pendingRoom?.phase === "recheck" || this.pendingRoom?.phase === "access")
			this.flushInteractions();
		else this.pendingRoom = undefined;
	}

	private flushInteractions(): void {
		this.drainInteractions();
		this.pendingRoom = undefined;
	}

	private drainInteractions(): void {
		const pending = this.pendingRoom;
		if (!pending?.reports) return;
		const reports = pending.reports;
		pending.reports = undefined;
		for (const report of reports) {
			if (!this.alive) return;
			this.ctx.source.reportLiveInteraction(this.room.externalId, report);
		}
	}

	private async onPaidInteraction(
		event: Extract<LiveEvent, { kind: "superchat" | "guard-buy" }>,
	): Promise<void> {
		if (!this.upName) {
			const endSeq = this.liveEndSeq;
			await this.rememberFanClub();
			if (endSeq !== this.liveEndSeq || !this.alive) return;
		}
		if (event.kind === "superchat") this.onSuperchat(event);
		else this.onMembership(event);
	}

	private onSuperchat(event: Extract<LiveEvent, { kind: "superchat" }>): void {
		if (event.user.avatarUrl) {
			this.ctx.rememberSuperchatAvatar(String(event.user.uid), event.user.avatarUrl);
		}
		const translated = superchatEventFromLiveEvent(event, "");
		const { subscriptionId: _subscriptionId, ...report } = translated;
		const name = this.upName;
		this.reportInteraction({
			kind: "superchat",
			...report,
			fallbackText: serverText("bilibili.live.session.room-session.text.2", {
				value0: name,
				value1: report.viewer.name,
				value2: report.text,
				value3: report.amount,
			}),
		});
	}

	private onMembership(event: Extract<LiveEvent, { kind: "guard-buy" }>): void {
		const translated = membershipEventFromLiveEvent(event, "");
		if (!translated) {
			this.ctx.logger.warn(logText("log.bilibili.live.unknownMembership"), {
				roomId: this.room.roomId,
				guardLevel: event.guardLevel,
			});
			return;
		}
		const { subscriptionId: _subscriptionId, ...report } = translated;
		this.reportInteraction({
			kind: "membership",
			...report,
			fallbackText: serverText("bilibili.live.session.room-session.text.3", {
				value0: this.upName,
				value1: report.viewer.name,
				value2: report.tier.name,
			}),
		});
	}

	private reportViewers(viewers: number): void {
		if (!this.alive || !this.reportedLive) return;
		const now = Date.now();
		if (now - this.lastViewersReportAt < VIEWERS_EMIT_THROTTLE_MS) return;
		this.lastViewersReportAt = now;
		this.ctx.source.reportLive(this.room.externalId, {
			kind: "status",
			isLive: true,
			details: { totalViewers: viewers },
		});
	}

	private async onLiveStart(): Promise<void> {
		const now = Date.now();
		if (now - this.lastLiveStart < LIVE_EVENT_COOLDOWN) {
			this.ctx.logger.debug(logText("log.bilibili.live.startCooldown"), {
				roomId: this.room.roomId,
			});
			return;
		}
		if (this.startingUp || this.reportedLive) {
			this.ctx.logger.debug(logText("log.bilibili.live.duplicateStart"), {
				roomId: this.room.roomId,
			});
			return;
		}
		this.lastLiveStart = now;
		this.startingUp = true;
		// 首次核对尚未确认在播时，LIVE 之前的弹幕按场外互动处理。
		if (this.pendingRoom?.phase === "initial") this.flushInteractions();
		this.pendingRoom ??= { phase: "start", reports: this.accessSignal ? [] : undefined };
		this.watchedNumber = undefined;
		const endSeq = this.liveEndSeq;
		let info: Record<string, unknown> | undefined;
		let details: LiveDetails | undefined;
		try {
			info = await this.fetchState();
			if (info) details = await this.details(info);
		} finally {
			this.startingUp = false;
			if (!details) this.finishPendingInteractions();
		}
		if (!info || !details || !this.alive) {
			if (!info && this.alive) {
				this.reportStopped(PROBLEM_TEXTS.liveStopReasons.roomInfo);
				this.logMonitoringStopped("room-info");
				this.ctx.closeListener(this.room.roomId);
				this.cancel();
			}
			return;
		}
		if (this.liveEndSeq !== endSeq) {
			this.ctx.logger.info(logText("log.bilibili.live.endedDuringPrepare"), {
				roomId: this.room.roomId,
			});
			return;
		}
		this.reportLiveRoom("start", info, details);
	}

	private async onLiveEnd(): Promise<void> {
		const now = Date.now();
		// 先记序号,再看冷却:落在冷却期里的那条也算数(冷却是给重复帧用的,不是给新一场用的)。
		this.liveEndSeq++;
		if (now - this.lastLiveEnd < LIVE_EVENT_COOLDOWN) {
			this.finishPendingInteractions();
			this.ctx.logger.debug(logText("log.bilibili.live.endCooldown"), { roomId: this.room.roomId });
			return;
		}
		this.lastLiveEnd = now;
		this.reportLiveEnd(now);
	}

	private markActivity(reason: ActivityReason): void {
		this.lastActivityAt = Date.now();
		this.lastActivityReason = reason;
	}

	private startWatchdog(): void {
		if (this.watchdogTimer || this.lifetime.signal.aborted || this.ctx.isDisposed()) return;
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
			this.reconnectWake = resolve;
			this.reconnectTimer = this.ctx.liveContext.setTimeout(() => {
				this.reconnectTimer = undefined;
				this.reconnectWake = undefined;
				resolve();
			}, ms);
		});
	}

	private async reconnect(reason: ReconnectReason, detail?: ReconnectDetails): Promise<void> {
		if (!this.alive || this.reconnecting) return;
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
		let preflightBlocked = reason === "preflight";
		let preflightAttempts = 0;
		while (true) {
			if (!this.alive) return;
			this.ctx.closeListener(this.room.roomId);
			let delay: number | undefined;
			if (preflightBlocked) {
				delay = riskBackoffStepMs(preflightAttempts++);
				this.reconnectAttempts = 0;
				this.ctx.logger.warn(logText("log.bilibili.live.preflightRetry"), {
					roomId: this.room.roomId,
					reason,
					...detail,
					delayMs: delay,
					attempt: preflightAttempts,
				});
			} else {
				if (this.reconnectAttempts >= RECONNECT_BACKOFF_MS.length) break;
				delay = RECONNECT_BACKOFF_MS[this.reconnectAttempts];
				this.reconnectAttempts++;
				this.ctx.logger.warn(logText("log.bilibili.live.reconnectScheduled"), {
					roomId: this.room.roomId,
					reason,
					...detail,
					delayMs: delay,
					attempt: this.reconnectAttempts,
					maxAttempts: RECONNECT_BACKOFF_MS.length,
				});
			}
			if (delay === undefined) break;
			await this.sleep(delay);
			if (!this.alive) return;

			let connected = false;
			preflightBlocked = false;
			try {
				connected = await this.ctx.startLiveRoomListener(
					this.room.roomId,
					this.buildEventHandler(),
					() => this.lifetime.signal.aborted,
				);
			} catch (error) {
				if (error instanceof LiveRoomAccessDeniedError) {
					this.reportRestricted(error.message);
					this.logMonitoringStopped("restricted", error);
					this.ctx.closeListener(this.room.roomId);
					this.cancel();
					return;
				}
				if (error instanceof LiveRoomPreflightBlockedError) {
					this.reportRisk();
					preflightBlocked = true;
					continue;
				}
				this.ctx.logger.warn(logText("log.bilibili.live.reconnectStartThrew"), {
					roomId: this.room.roomId,
					error,
				});
			}
			this.resolveRisk(connected);
			if (!connected) {
				this.ctx.logger.warn(logText("log.bilibili.live.reconnectFailed"), {
					roomId: this.room.roomId,
				});
				continue;
			}
			this.ctx.logger.info(logText("log.bilibili.live.reconnected"), { roomId: this.room.roomId });
			this.markActivity("connected");
			this.startWatchdog();
			this.reconnectAttempts = 0;

			// 还没补跑过初始房态、或者已经在播(重连后要核对还在不在播)才多拉一次房间信息;
			// 没报过在播就不拉,保持 3b-63 压请求量的出发点。
			if (!this.bootstrapped || this.reportedLive) {
				if (this.bootstrapInFlight) return;
				const ready = await this.bootstrapState(this.bootstrapped);
				if (ready) return;
				this.ctx.logger.warn(logText("log.bilibili.live.reconnectedStateFailed"), {
					roomId: this.room.roomId,
				});
				preflightBlocked = true;
				continue;
			}
			return;
		}
		this.ctx.logger.error(logText("log.bilibili.live.reconnectExhausted"), {
			roomId: this.room.roomId,
			reason,
			...detail,
			maxAttempts: RECONNECT_BACKOFF_MS.length,
		});
		this.logMonitoringStopped("retries-exhausted");
		try {
			this.reportLiveEnd();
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
