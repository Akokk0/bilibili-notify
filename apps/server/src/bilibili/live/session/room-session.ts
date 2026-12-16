import type { LiveDetails, LiveInteractionReport } from "@bilibili-notify/internal";
import { logText, t as serverText } from "../../i18n.js";
import { IMAGE_REQUEST_HEADERS, scaledImageUrl } from "../../images.js";
import { liveDetailsFromRoomInfo, liveTimeToIso } from "../live-card-input.js";
import { membershipEventFromLiveEvent } from "../membership-event.js";
import type { LiveEvent } from "../protocol/events.js";
import { superchatEventFromLiveEvent } from "../superchat-event.js";
import type { RoomAccessCheck } from "./room-access.js";
import { RoomConnection, type RoomEvent } from "./room-connection.js";
import type { RoomContext } from "./room-context.js";

const LIVE_EVENT_COOLDOWN = 10 * 1000;
const VIEWERS_EMIT_THROTTLE_MS = 2_000;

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
	private readonly connection: RoomConnection;

	constructor(
		private readonly ctx: RoomContext,
		private readonly room: { externalId: string; roomId: string },
		private checkAccess?: RoomAccessCheck,
	) {
		this.connection = new RoomConnection(ctx, room, {
			onConnected: () => this.onConnected(),
			onEvent: (event) => this.onEvent(event),
			onExhausted: () => this.reportLiveEnd(),
			onCancel: () => {
				this.pendingRoom = undefined;
			},
		});
	}

	bootstrap(): Promise<void> {
		return this.connection.bootstrap();
	}

	cancel(): void {
		this.connection.cancel();
	}

	private async onConnected(): Promise<boolean> {
		// 首次连接和在播重连才核对房态。已知离线的房间不增加请求。
		if (this.bootstrapInFlight || (this.bootstrapped && !this.reportedLive)) return true;
		return this.bootstrapState(this.bootstrapped);
	}

	/** 设置变化只影响权限查询，不重建弹幕连接或重复上报开播。 */
	updateAccessCheck(check: RoomAccessCheck | undefined): void {
		if (this.checkAccess === check) return;
		this.checkAccess = check;
		if (!check) {
			// 取消权限查询不能取消同一时间正在进行的房态核对。
			if (this.pendingRoom?.phase === "access") this.flushInteractions();
			else this.drainInteractions();
			return;
		}
		if (this.pendingRoom) {
			this.pendingRoom.reports ??= [];
			return;
		}
		if (!this.reportedLive || !this.connection.alive) return;
		const pending: PendingRoom = { phase: "access", reports: [] };
		this.pendingRoom = pending;
		const startedAt = this.startedAt;
		void check(this.room.roomId, startedAt, this.connection.signal).then((isRestricted) => {
			if (
				!this.connection.alive ||
				check !== this.checkAccess ||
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

	/** 轮询只回写发起时的会话，不能拿迟到的离线快照盖掉后来的开播。 */
	captureStatusRecorder(): (live: boolean, startedAt?: string) => void {
		const revision = this.statusRevision;
		return (live, startedAt) => {
			if (this.connection.alive && !this.startingUp && this.statusRevision === revision)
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

	private async details(
		roomInfo: Record<string, unknown>,
		status: "start" | "streaming" = "start",
	): Promise<LiveDetails> {
		const access = this.checkAccess;
		const startedAt = liveTimeToIso(roomInfo);
		const [coverRef, restriction] = await Promise.all([
			this.fetchCover(roomInfo, status),
			access?.(this.room.roomId, startedAt, this.connection.signal),
			this.rememberFanClub(),
		]);
		// 拉封面或主播资料时可能切换过滤设置，不能沿用上一次的权限。
		const isRestricted =
			this.checkAccess === access
				? restriction
				: await this.checkAccess?.(this.room.roomId, startedAt, this.connection.signal);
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
		if (!this.connection.alive) return;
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
		if (!wasLive || !this.connection.alive) return;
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

	private async bootstrapState(reportEnd = false): Promise<boolean> {
		this.bootstrapInFlight = true;
		if (this.pendingRoom?.phase === "access") this.pendingRoom.phase = "recheck";
		this.pendingRoom ??= {
			phase: reportEnd ? "recheck" : "initial",
			reports: this.checkAccess ? [] : undefined,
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
		this.connection.roomInfoReceived();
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

	private onEvent(event: RoomEvent): void | Promise<void> {
		switch (event.kind) {
			case "danmu":
				this.reportInteraction({
					kind: "viewerChat",
					viewer: { id: String(event.user.uid), name: event.user.name },
					text: event.content,
				});
				return;
			case "superchat":
			case "guard-buy":
				return this.onPaidInteraction(event);
			case "watched":
				if (!this.reportedLive && !this.startingUp && !this.bootstrapInFlight) return;
				this.watchedNumber = event.num;
				// 轮询可能已标记在播。首份完整详情会带上人数，避免裸人数先建场并触发补报。
				if (!this.startingUp && !this.bootstrapInFlight) this.reportViewers(event.num);
				return;
			case "live-start":
				return this.onLiveStart();
			case "live-end":
				return this.onLiveEnd();
			case "user-action":
				this.reportInteraction({
					kind: "viewerEnter",
					viewer: { id: String(event.user.uid), name: event.user.name },
				});
		}
	}

	private reportInteraction(report: LiveInteractionReport): void {
		if (!this.connection.alive) return;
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
			if (!this.connection.alive) return;
			this.ctx.source.reportLiveInteraction(this.room.externalId, report);
		}
	}

	private async onPaidInteraction(
		event: Extract<LiveEvent, { kind: "superchat" | "guard-buy" }>,
	): Promise<void> {
		if (!this.upName) {
			const endSeq = this.liveEndSeq;
			await this.rememberFanClub();
			if (endSeq !== this.liveEndSeq || !this.connection.alive) return;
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
		if (!this.connection.alive || !this.reportedLive) return;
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
		this.pendingRoom ??= { phase: "start", reports: this.checkAccess ? [] : undefined };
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
		if (!info || !details || !this.connection.alive) {
			if (!info && this.connection.alive) this.connection.stopForRoomInfo();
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
}
