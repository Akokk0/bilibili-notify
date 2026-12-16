import type { Disposable, BuiltinSourceSubscriptionView } from "@bilibili-notify/internal";
import { riskBackoffStepMs } from "../../api/index.js";
import { logText } from "../../i18n.js";
import { PROBLEM_TEXTS } from "../../problem-texts.js";
import { LIVE_ROOM_NOT_FOUND_CODE, liveRiskPath, type RoomContext } from "./room-context.js";
import { RoomSession } from "./room-session.js";

interface ActiveRoom {
	externalId: string;
	roomId: string;
	session: RoomSession;
}

interface RoomIdRetry {
	attempts: number;
	riskReported: boolean;
	timer?: Disposable;
}

export class RoomSessionCoordinator {
	private readonly active = new Map<string, ActiveRoom>();
	private readonly retries = new Map<string, RoomIdRetry>();
	private readonly starting = new Set<string>();
	private readonly notFoundRooms = new Set<string>();
	private wanted = new Set<string>();
	private readonly accessChecks = new Map<string, AbortController>();
	private syncTail = Promise.resolve();
	private disposed = false;

	constructor(private readonly ctx: RoomContext) {}

	sync(subscriptions: readonly BuiltinSourceSubscriptionView[]): Promise<void> {
		if (this.disposed) return Promise.resolve();
		const wanted = new Set<string>();
		const checks = new Set<string>();
		for (const sub of subscriptions) {
			if (!sub.monitorsLive) continue;
			wanted.add(sub.externalId);
			if (sub.needsLiveAccessCheck) checks.add(sub.externalId);
		}
		for (const [id, controller] of this.accessChecks) {
			if (checks.has(id)) continue;
			controller.abort();
			this.accessChecks.delete(id);
			if (wanted.has(id)) this.active.get(id)?.session.updateAccessCheck(undefined);
		}
		for (const id of checks) {
			if (this.accessChecks.has(id)) continue;
			const controller = new AbortController();
			this.accessChecks.set(id, controller);
			this.active.get(id)?.session.updateAccessCheck(controller.signal);
		}
		const made = this.syncTail.then(
			() => this.applySubscriptions(wanted),
			() => this.applySubscriptions(wanted),
		);
		this.syncTail = made.then(
			() => undefined,
			() => undefined,
		);
		return made;
	}

	/** 开播、重连和 HTTP 核对共用一份需求；停用时一起取消权限查询。 */
	accessSignalFor(externalId: string): AbortSignal | undefined {
		return this.accessChecks.get(externalId)?.signal;
	}

	private async applySubscriptions(wanted: Set<string>): Promise<void> {
		if (this.disposed) return;
		this.wanted = wanted;
		this.ctx.logger.debug(logText("log.bilibili.live.roster"), {
			count: wanted.size,
			externalIds: [...wanted],
		});
		for (const externalId of new Set([
			...this.active.keys(),
			...this.retries.keys(),
			...this.notFoundRooms,
		])) {
			if (!wanted.has(externalId)) this.stop(externalId);
		}
		await Promise.all(
			[...wanted]
				.filter((externalId) => !this.active.has(externalId))
				.map((externalId) => this.start(externalId)),
		);
	}

	private async start(externalId: string): Promise<void> {
		if (
			this.disposed ||
			!this.wanted.has(externalId) ||
			this.active.has(externalId) ||
			this.starting.has(externalId) ||
			this.retries.has(externalId)
		) {
			return;
		}
		this.starting.add(externalId);
		try {
			await this.resolveAndStart(externalId);
		} finally {
			this.starting.delete(externalId);
		}
	}

	private async resolveAndStart(externalId: string, retry?: RoomIdRetry): Promise<void> {
		const result = await this.ctx.roomIds.resolve(externalId);
		if (this.disposed || !this.wanted.has(externalId) || this.active.has(externalId)) return;
		if (!result.ok) {
			this.handleResolutionFailure(externalId, result);
			if (
				result.code === "rate_limited" ||
				result.code === "unavailable" ||
				result.code === "unknown" ||
				result.code === "timeout"
			) {
				this.scheduleRetry(externalId, result.code === "rate_limited", retry);
			} else if (retry) {
				this.retries.delete(externalId);
				if (retry.riskReported) {
					this.ctx.problems.resolveRisk(liveRiskPath(externalId), { notify: false });
				}
			}
			return;
		}
		if (this.notFoundRooms.delete(externalId)) {
			this.ctx.problems.resolveFailure({
				externalId,
				code: LIVE_ROOM_NOT_FOUND_CODE,
			});
		}
		if (retry) {
			this.retries.delete(externalId);
			if (retry.riskReported) this.ctx.problems.resolveRisk(liveRiskPath(externalId));
		}
		const roomId = result.roomId;
		const session = new RoomSession(
			this.ctx,
			{ externalId, roomId },
			this.accessSignalFor(externalId),
		);
		this.active.set(externalId, { externalId, roomId, session });
		session
			.bootstrap()
			.catch((error) =>
				this.ctx.logger.error(logText("log.bilibili.live.startFailed"), { externalId, error }),
			);
	}

	private handleResolutionFailure(
		externalId: string,
		failure: { code: string; message: string },
	): void {
		if (failure.code === "not_found") {
			this.notFoundRooms.add(externalId);
			this.ctx.problems.reportFailure({
				externalId,
				code: LIVE_ROOM_NOT_FOUND_CODE,
				message: () => PROBLEM_TEXTS.liveRoomNotFound.text(),
				notify: PROBLEM_TEXTS.liveRoomNotFound.notify,
				lasting: true,
			});
			this.ctx.logger.warn(logText("log.bilibili.live.roomNotFound"), { externalId });
			return;
		}
		this.ctx.logger.warn(logText("log.bilibili.live.roomIdRejected"), {
			externalId,
			code: failure.code,
			message: failure.message,
		});
	}

	private scheduleRetry(externalId: string, riskControl: boolean, existing?: RoomIdRetry): void {
		if (this.disposed || !this.wanted.has(externalId) || this.active.has(externalId)) return;
		const retry = existing ?? { attempts: 0, riskReported: false };
		if (!existing) this.retries.set(externalId, retry);
		if (riskControl && !retry.riskReported) {
			retry.riskReported = true;
			this.ctx.problems.reportRisk(liveRiskPath(externalId), {
				notify: PROBLEM_TEXTS.riskControlled.notify.live,
			});
		}
		const delay = riskBackoffStepMs(retry.attempts++);
		retry.timer?.dispose();
		retry.timer = this.ctx.liveContext.setTimeout(() => {
			retry.timer = undefined;
			if (this.retries.get(externalId) !== retry) return;
			if (
				this.disposed ||
				!this.wanted.has(externalId) ||
				this.active.has(externalId) ||
				this.starting.has(externalId)
			) {
				return;
			}
			this.starting.add(externalId);
			void this.resolveAndStart(externalId, retry).finally(() => {
				this.starting.delete(externalId);
			});
		}, delay);
	}

	/** 正在监听该主播的会话，供房间核对与卡片预览读取本场观测。 */
	sessionFor(externalId: string): RoomSession | undefined {
		return this.active.get(externalId)?.session;
	}

	stop(externalId: string): void {
		this.wanted.delete(externalId);
		if (this.notFoundRooms.delete(externalId)) {
			this.ctx.problems.resolveFailure(
				{ externalId, code: LIVE_ROOM_NOT_FOUND_CODE },
				{ notify: false },
			);
		}
		const retry = this.retries.get(externalId);
		if (retry) {
			retry.timer?.dispose();
			this.retries.delete(externalId);
			if (retry.riskReported) {
				this.ctx.problems.resolveRisk(liveRiskPath(externalId), { notify: false });
			}
		}
		const active = this.active.get(externalId);
		if (!active) return;
		active.session.cancel();
		this.ctx.closeListener(active.roomId);
		this.ctx.problems.resolveFailure(
			{ externalId, code: "live_monitor_stopped" },
			{ notify: false },
		);
		this.ctx.problems.resolveFailure(
			{ externalId, code: "live_room_restricted" },
			{ notify: false },
		);
		this.active.delete(externalId);
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.teardown();
	}

	teardown(): void {
		for (const controller of this.accessChecks.values()) controller.abort();
		this.accessChecks.clear();
		for (const externalId of new Set([
			...this.active.keys(),
			...this.retries.keys(),
			...this.notFoundRooms,
		])) {
			this.stop(externalId);
		}
	}
}
