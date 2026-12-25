import type { LiveDetails } from "@bilibili-notify/internal";
import { logText } from "../../i18n.js";
import { liveDetailsFromRoomInfo, liveTimeToIso } from "../live-card-input.js";
import type { RoomAccessCheck } from "./room-access.js";
import { RoomConnection, type RoomEvent } from "./room-connection.js";
import type { RoomContext, RoomIdentity } from "./room-context.js";
import { fetchRoomCover } from "./room-helpers.js";
import { RoomInteractions } from "./room-interactions.js";

const LIVE_EVENT_COOLDOWN = 10 * 1000;
const VIEWERS_EMIT_THROTTLE_MS = 2_000;

type RoomState = { isLive: false; startedAt?: never } | { isLive: true; startedAt?: string };
type RoomCheck = "initial" | "start" | "recheck";

interface PendingCheck {
	// 首次核对确认在播后，LIVE 接手时要保留本场互动。此前的互动属于场外。
	phase: RoomCheck | "confirmed" | "access";
}

/** 房态按会话隔离。已确认的状态与正在核对的状态分开，重连时仍能按原场次收尾。 */
export class RoomSession {
	private readonly connection: RoomConnection;
	private readonly interactions: RoomInteractions;
	private state: RoomState = { isLive: false };
	private lastEndMarker?: symbol;
	private pending?: PendingCheck;
	private initialized = false;
	private watchedNumber?: number;
	private lastViewersReportAt = 0;
	private lastLiveStart = 0;
	/** 请求发出之后收到的实时字段不能被旧快照覆盖。 */
	private roomVersion = { title: 0, category: 0 };
	get roomRevision() {
		return this.roomVersion;
	}
	private lastEndAt = 0;

	constructor(
		private readonly ctx: RoomContext,
		private readonly room: RoomIdentity,
		private checkAccess?: RoomAccessCheck,
	) {
		this.connection = new RoomConnection(ctx, room, {
			onConnected: () => this.onConnected(),
			onEvent: (event) => this.onEvent(event),
			onExhausted: () => this.reportLiveEnd(),
			onCancel: () => {
				this.pending = undefined;
				this.interactions.end();
			},
		});
		this.interactions = new RoomInteractions(ctx, room, this.connection);
	}

	bootstrap(): Promise<void> {
		return this.connection.bootstrap();
	}

	cancel(): void {
		this.connection.cancel();
	}

	/** 设置变化只影响权限查询，不重建弹幕连接或重复上报开播。 */
	updateAccessCheck(check: RoomAccessCheck | undefined): void {
		if (this.checkAccess === check) return;
		this.checkAccess = check;
		if (!check) {
			// 关闭过滤立即放行互动，房态核对仍需完成。
			if (this.pending?.phase === "access") this.pending = undefined;
			this.interactions.flush();
			return;
		}
		if (this.pending) {
			this.interactions.hold();
			return;
		}
		if (this.state.isLive && this.connection.alive)
			void this.refreshAccess(check, this.state.startedAt);
	}

	private async refreshAccess(
		check: RoomAccessCheck,
		startedAt: string | undefined,
	): Promise<void> {
		const pending = this.beginCheck("access");
		const isRestricted = await check(this.room.roomId, startedAt, this.connection.signal);
		if (!this.isCurrent(pending)) return;
		if (this.state.isLive && this.state.startedAt === startedAt && isRestricted !== undefined) {
			this.ctx.source.reportLive(this.room.externalId, {
				kind: "status",
				isLive: true,
				...(startedAt && { startedAt }),
				details: { isRestricted },
			});
		}
		this.completeCheck(pending);
	}

	/** 尚未建场时不发下播通知，但并行的 HTTP 核对也必须知道收到了下播。 */
	get endMarker(): symbol | undefined {
		return this.lastEndMarker;
	}

	/** 每次确认房态都更换快照。轮询不能覆盖后来确认的房态，也不能抢先结束正在准备的开播。 */
	captureStatusRecorder(): (live: boolean, startedAt?: string) => void {
		const snapshot = this.state;
		return (live, startedAt) => {
			if (this.connection.alive && this.pending?.phase !== "start" && this.state === snapshot)
				this.noteLiveStatus(live, startedAt);
		};
	}

	private noteLiveStatus(live: boolean, startedAt?: string): void {
		if (!live || this.isDifferentStream(startedAt)) {
			this.watchedNumber = undefined;
			this.lastViewersReportAt = 0;
		}
		this.state = live
			? { isLive: true, startedAt: startedAt ?? this.state.startedAt }
			: { isLive: false };
	}

	private isDifferentStream(startedAt: string | undefined): boolean {
		return !!(this.state.startedAt && startedAt && this.state.startedAt !== startedAt);
	}

	watchedAt(startedAt: string | undefined): number | undefined {
		if (!this.state.isLive || this.isDifferentStream(startedAt)) return;
		return this.watchedNumber;
	}

	private onEvent(event: RoomEvent): void | Promise<void> {
		if (!this.connection.alive) return;
		switch (event.kind) {
			case "room-change": {
				const title = event.title.trim();
				const category = event.areaName?.trim();
				if (!title && !category) return;
				this.roomVersion = {
					title: this.roomVersion.title + Number(!!title),
					category: this.roomVersion.category + Number(!!category),
				};
				const details = { ...(title && { title }), ...(category && { category }) };
				this.ctx.source.reportLive(this.room.externalId, { kind: "room", details });
				if (this.state.isLive && (!this.pending || this.pending.phase === "access")) {
					this.ctx.source.reportLive(this.room.externalId, {
						kind: "status",
						isLive: true,
						details,
					});
				}
				return;
			}
			case "watched":
				return this.onViewers(event.num);
			case "live-start":
				return this.onLiveStart();
			case "live-end":
				return this.onLiveEnd();
			default:
				return this.interactions.onEvent(event);
		}
	}

	private onViewers(viewers: number): void {
		// 核对房态时先记人数，等完整详情一起上报，避免裸人数建场并触发补报。
		if (this.pending && this.pending.phase !== "access") {
			this.watchedNumber = viewers;
			return;
		}
		if (!this.state.isLive) return;
		this.watchedNumber = viewers;
		const now = Date.now();
		if (now - this.lastViewersReportAt < VIEWERS_EMIT_THROTTLE_MS) return;
		this.lastViewersReportAt = now;
		this.ctx.source.reportLive(this.room.externalId, {
			kind: "status",
			isLive: true,
			details: { totalViewers: viewers },
		});
	}

	private async onConnected(): Promise<boolean> {
		if (!this.connection.alive || (this.pending && this.pending.phase !== "access")) return true;
		// 预检失败后的第一次成功连接也要初始化。已知离线的房间重连不再多拉一次。
		if (!this.initialized) return this.refreshRoom("initial");
		if (!this.state.isLive) return true;
		return this.refreshRoom("recheck");
	}

	private async onLiveStart(): Promise<void> {
		const now = Date.now();
		if (now - this.lastLiveStart < LIVE_EVENT_COOLDOWN) {
			this.ctx.logger.debug(logText("log.bilibili.live.startCooldown"), {
				roomId: this.room.roomId,
			});
			return;
		}
		if (this.pending?.phase === "start" || this.state.isLive) {
			this.ctx.logger.debug(logText("log.bilibili.live.duplicateStart"), {
				roomId: this.room.roomId,
			});
			return;
		}
		this.lastLiveStart = now;
		if (this.pending?.phase === "initial") this.interactions.flush();
		this.watchedNumber = undefined;
		if (!(await this.refreshRoom("start")) && this.connection.alive)
			this.connection.stopForRoomInfo();
	}

	private beginCheck(phase: PendingCheck["phase"]): PendingCheck {
		const pending = { phase };
		this.pending = pending;
		if (this.checkAccess) this.interactions.hold();
		return pending;
	}

	/** 新的 LIVE 接手、下播或会话撤销后，旧请求不能上报，也不能清掉新一轮的暂存。 */
	private isCurrent(pending: PendingCheck): boolean {
		return this.pending === pending && this.connection.alive;
	}

	private completeCheck(pending: PendingCheck): void {
		if (this.pending !== pending) return;
		this.pending = undefined;
		this.interactions.flush();
	}

	/** 只有当前请求拿不到房间信息才返回 false，首连和重连各自决定停止或退避。 */
	private async refreshRoom(kind: RoomCheck): Promise<boolean> {
		const pending = this.beginCheck(kind);
		try {
			const info = await this.ctx.fetchRoomInfo(this.room.roomId);
			if (!this.isCurrent(pending)) return true;
			if (!info || (kind !== "start" && !info.uid)) return false;
			this.initialized = true;
			// LIVE 帧直接确认开播。首次连接与重连才依赖接口判断房态。
			if (kind !== "start") this.connection.roomInfoReceived();
			if (kind !== "start" && Number(info.live_status) !== 1) {
				// 只有重连核对可以结束原场次，首次查询不能用离线快照结束并发开播。
				if (kind === "recheck" && this.state.isLive) this.reportLiveEnd();
				else if (!this.state.isLive) this.noteLiveStatus(false);
				this.completeCheck(pending);
				return true;
			}
			if (kind === "initial") pending.phase = "confirmed";

			const startedAt = liveTimeToIso(info);
			const details = await this.details(info, kind === "start" ? "start" : "streaming", startedAt);
			if (!this.isCurrent(pending)) return true;
			this.noteLiveStatus(true, startedAt);
			if (this.watchedNumber !== undefined) details.totalViewers = this.watchedNumber;
			this.ctx.source.reportLive(this.room.externalId, {
				...(kind === "start" ? { kind } : { kind: "status", isLive: true }),
				...(startedAt === undefined ? {} : { startedAt }),
				details,
			});
			this.completeCheck(pending);
			return true;
		} finally {
			// 重连核对失败时仍属于原场，暂存互动要交回去。未能建场则丢弃。
			if (this.pending === pending) {
				if (kind === "recheck") this.completeCheck(pending);
				else this.interruptCheck();
			}
		}
	}

	private async details(
		roomInfo: Record<string, unknown>,
		status: "start" | "streaming",
		startedAt: string | undefined,
	): Promise<LiveDetails> {
		const access = this.checkAccess;
		const [coverRef, restriction] = await Promise.all([
			fetchRoomCover(this.ctx.source, roomInfo, status),
			access?.(this.room.roomId, startedAt, this.connection.signal),
			this.interactions.refreshProfile(),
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

	private onLiveEnd(): void {
		const now = Date.now();
		// 冷却只去重下播通知，仍须让未完成的房态查询失效。
		if (now - this.lastEndAt < LIVE_EVENT_COOLDOWN) {
			this.lastEndMarker = Symbol();
			this.interruptCheck();
			this.ctx.logger.debug(logText("log.bilibili.live.endCooldown"), { roomId: this.room.roomId });
			return;
		}
		const phase = this.pending?.phase;
		const fields = { roomId: this.room.roomId };
		if (phase === "recheck")
			this.ctx.logger.info(logText("log.bilibili.live.endedDuringReconnect"), fields);
		else if (phase === "initial" || phase === "confirmed")
			this.ctx.logger.info(logText("log.bilibili.live.endedDuringStart"), fields);
		else if (phase === "start")
			this.ctx.logger.info(logText("log.bilibili.live.endedDuringPrepare"), fields);
		this.lastEndAt = now;
		this.reportLiveEnd(now);
	}

	private interruptCheck(): void {
		// 已在播的场次仍有已知权限，下播前先交回互动。未建场的暂存不能带到下一场。
		if (this.pending?.phase === "recheck" || this.pending?.phase === "access")
			this.interactions.flush();
		this.pending = undefined;
		this.interactions.end();
	}

	private reportLiveEnd(now = Date.now()): void {
		this.lastEndMarker = Symbol();
		this.interruptCheck();
		const wasLive = this.state.isLive;
		const totalViewers = this.watchedNumber;
		this.noteLiveStatus(false);
		if (!wasLive || !this.connection.alive) return;
		this.ctx.source.reportLive(this.room.externalId, {
			kind: "end",
			endedAt: new Date(now).toISOString(),
			...(totalViewers === undefined ? {} : { details: { totalViewers } }),
		});
	}
}
