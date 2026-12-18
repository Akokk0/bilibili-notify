import type {
	Disposable,
	LiveDetails,
	LiveInteractionReport,
	LiveSession,
	LiveSessionChange,
	LiveSessionEndReason,
	LiveSignal,
	MessageBus,
	Subscription,
} from "@bilibili-notify/internal";
import { subscriptionIdentityOf } from "@bilibili-notify/internal";
import { logText } from "../i18n/index.js";
import type { SourceStatusReader } from "../subscriptions/source-status.js";
import { createLivePolling, type LivePollingOptions } from "./live-polling.js";
import { LiveSessionState } from "./live-session-state.js";
import type { LiveWorkSettings } from "./live-settings.js";
import { liveEndGraceMinutes } from "./live-settings.js";
import type { LiveTable } from "./live-table.js";

export type { LiveStatusReader } from "./live-polling.js";

/**
 * **订阅的直播场次**(ADR-0020 决策 6;ADR-0019 决策 53 / 57 / 58 / 61):每条订阅此刻是哪一场、这一场
 * 从哪开始、到哪结束(含断流等待)。直播推送(`live-push.ts`)吃这一份 —— 场次只算一遍,
 * 推送与别的消费方看到的是同一场。
 *
 * 输入是中立的 {@link LiveSignal}(每条订阅一份),经 {@link LiveSessionEngine.apply} 直调进来;引擎**先写在播表、
 * 再改场次**,所以场次读到的「最新那一份」就是这一份信号刚写进去的。
 *
 * - **开播**:开播信号开一场(开播时刻取信号的);正处在断流等待里 → 取消等待,**同一场接着播**,开播时刻
 *   与粉丝基线沿用第一次的(决策 58)。上一场没报下播就又开播了 → 上一场在这儿收掉。
 * - **直播状态**:在播、手里又没有这一场 → 认出一场(BN 起来之前、或来源停着的时候就开播了;开播时刻取状态
 *   带的,没带就空着,之后的状态带了再补上)。有这一场 → 把在播表里最新那一份记到这一场上;来源报了另一个
 *   开播时刻(两场之间漏收了下播)→ 上一场按 `superseded` 收掉,再按这一份状态认出新的一场。断流等待里
 *   仍然接续同一场(决策 58)。接续过的那一场,接续时报的开播时刻也算这一场的(不再按它分场);在播表里的
 *   开播时刻一律是这一场第一次的,与场次、推送卡、统计说同一个。不在播 → 这一场不动:BN 不拿状态的翻转猜
 *   下播(决策 53)。
 * - **下播**由下播信号或主动核对确认。断流接续开着(按 UP 折好的 `liveEndGrace` / `liveEndGraceMinutes`)就先
 *   压着,等满了这一场才结束,结束时刻是**首次确认下播的时刻**(等的那几分钟不算);没开立刻结束。
 * - **作废**(决策 61):来源停了、订阅停用 / 删了、关机 → 这一场当场结束,等着的下播不再等。
 *
 * 每一种变化都同步发上总线(`live-session-changed`),载荷与进程内监听者拿到的是同一份纯数据投影。
 * 统计据此记场次;推送要的比统计多(断流等待开始了、又来一份状态、手里没有这一场的下播……),
 * 经 {@link LiveSessionEngine.onChange} 直接听。
 *
 * 只记「订阅在、启用着、来源在跑」的(与推送同一个判据,{@link liveSubscriptionPushable}),**与推送开关无关**
 * (ADR-0020 决策 4):统计记的是「UP 做了什么」,推送关着这一场照样开、照样结束 —— 推送关掉只是不推。
 *
 * 只在内存:BN 重启之后靠来源开机第一轮报的直播状态接上(决策 57 / 8)。
 */

type StartSignal = Extract<LiveSignal, { kind: "start" }>;
type StatusSignal = Extract<LiveSignal, { kind: "status" }>;
type EndSignal = Extract<LiveSignal, { kind: "end" }>;

const MINUTE = 60_000;

/**
 * 这条订阅现在还该推吗:订阅还在、启用着、它的来源还在跑。场次与推送共用,**不认来源是哪一种**
 * (各来源都只看读口怎么说)。
 *
 * 信号分发那一刻 ctx 已经按开关筛过(决策 62),推送这头是出卡、点评几个 await 之后发送之前的**再核一次**
 * —— 期间主人可能停用了这条订阅、停用了来源(决策 61:来源停了,等着的推送不补)、或者删了它。
 */
export function liveSubscriptionPushable(
	sub: Subscription | undefined,
	sources: Pick<SourceStatusReader, "running">,
): sub is Subscription {
	return sub?.enabled === true && sources.running(subscriptionIdentityOf(sub).sourceKey);
}

/** 毫秒 → 总线上的 ISO。 */
const iso = (ms: number): string => new Date(ms).toISOString();

/** 信号里的 ISO 时刻 → 毫秒;缺了、或不是有效时刻就是 `undefined`。 */
function millisOf(time: string | undefined): number | undefined {
	if (time === undefined) return undefined;
	const ms = Date.parse(time);
	return Number.isNaN(ms) ? undefined : ms;
}

export interface LiveSessionEngine extends Disposable {
	/** 这条订阅此刻那一场;没在播(或 BN 手里没有)就是 `undefined`。 */
	get(subscriptionId: string): LiveSession | undefined;
	/** 把下一次核对提前到现在(开发场景用);没有这一场回 `false`。 */
	tickNow(subscriptionId: string): Promise<boolean>;
	/** 喂一份信号:先写在播表、再改场次、最后按顺序同步通知监听者。 */
	apply(signal: LiveSignal): void;
	/** 给手里的这一场记一笔互动;没有这一场就什么都不做。 */
	noteInteraction(subscriptionId: string, report: LiveInteractionReport): void;
	/** 听场次的变化。场次先改好,再按顺序同步通知。 */
	onChange(listener: (change: LiveSessionChange) => void): Disposable;
	/**
	 * 来源登记完了(重启之后宿主叫它):重算这个来源名下「此刻在监听」的订阅 —— 启用着、来源在跑、要监听直播;
	 * 其中**刚进入监听**、手里又没有场次的各问一次,在播就认出一场(`trigger: "poll"`)。订阅变了、全局设置变了
	 * 引擎自己也这样重算:只问新进来的,没变的不再问。来源没实现 `fetchLiveStatus` 什么都不做。
	 */
	pollUnseen(sourceKey: string): void;
}

export interface CreateLiveSessionEngineOptions extends LivePollingOptions {
	bus: MessageBus;
	/** 在播表 —— 引擎是唯一写它的;这一场最后一份状态也从这里取。 */
	table: Pick<LiveTable, "get" | "replace" | "merge" | "remove">;
	/** 订阅资料里的粉丝数(资料缓存,现取)。 */
	fans(id: string): number | undefined;
	/**
	 * 这条订阅折好的直播设置(现折,见 `liveSettingsOf`)—— 看断流接续那两格,和周期核对的间隔
	 * (周期「正在直播」开着用 `streamingIntervalHours`,关着用默认 1 小时)。
	 */
	settings(
		sub: Subscription,
	): Pick<
		LiveWorkSettings,
		"liveEndGrace" | "liveEndGraceMinutes" | "liveStreaming" | "streamingIntervalHours"
	>;
}

/** 统一两种结束事件的时间与可选字段，未上报的值不出现在总线上。 */
function endFields(endedAt: number, startedAt?: number, details?: LiveDetails) {
	return {
		endedAt: iso(endedAt),
		...(startedAt === undefined ? {} : { reportedStartedAt: iso(startedAt) }),
		...(details === undefined ? {} : { details }),
	};
}

/**
 * 这一份信号报的开播时刻是这一场**没见过的**(来源报了另一个就说明两场之间漏收了下播)时,
 * 交回前后两个毫秒时刻。这一场没记着来源报的时刻(没有开播时刻、或接续时没带)时不算变了。
 */
function changedStartTimes(
	session: LiveSessionState,
	reportedStartedAt: number | undefined,
): { previous: number; reported: number } | undefined {
	if (
		session.sourceStartedAt === undefined ||
		reportedStartedAt === undefined ||
		session.sourceStartedAt === reportedStartedAt
	) {
		return undefined;
	}
	return { previous: session.sourceStartedAt, reported: reportedStartedAt };
}

export function createLiveSessionEngine(opts: CreateLiveSessionEngineOptions): LiveSessionEngine {
	const log = opts.logger;
	const now = opts.now ?? Date.now;
	const sessions = new Map<string, LiveSessionState>();
	// A source may confirm the same end after the host has already closed it by polling.
	const polledEnds = new Map<string, { sourceKey: string; startedAt?: number; endedAt: number }>();
	const listeners = new Set<(change: LiveSessionChange) => void>();
	let disposed = false;
	const polling = createLivePolling(opts, {
		session: (id) => (disposed ? undefined : sessions.get(id)),
		trackable,
		live: (id, sourceKey, result) =>
			observeLive(id, sourceKey, result.details, millisOf(result.startedAt), "poll"),
		offline: (id, sub) => closeSession(id, sub, now(), undefined, undefined, "poll"),
	});

	function announce(change: LiveSessionChange, viewersDetails?: LiveDetails): void {
		for (const listener of [...listeners]) listener(change);
		opts.bus.emit("live-session-changed", change);
		if (viewersDetails === undefined) return;
		const { currentViewers, totalViewers } = viewersDetails;
		if (currentViewers === undefined && totalViewers === undefined) return;
		opts.bus.emit("live-viewers-changed", {
			subscriptionId: change.subscriptionId,
			...(currentViewers === undefined ? {} : { currentViewers }),
			...(totalViewers === undefined ? {} : { totalViewers }),
		});
	}

	/** 这条订阅现在记不记:还在、启用着、来源在跑。关机之后一律不记。 */
	function trackable(id: string): Subscription | undefined {
		if (disposed) return undefined;
		const sub = opts.subscription(id);
		return liveSubscriptionPushable(sub, opts.sourceStatus) ? sub : undefined;
	}

	/** 这一场结束。等着的下播不再等。 */
	function end(
		id: string,
		reason: LiveSessionEndReason,
		at: number = now(),
		reported?: { startedAt?: number; details?: LiveDetails },
	): void {
		const session = sessions.get(id);
		if (!session) return;
		const waiting = session.pendingEnd;
		waiting?.handle.dispose();
		session.pendingEnd = undefined;
		polling.pause(session);
		sessions.delete(id);
		if (reason === "poll" || (reason === "grace-expired" && waiting?.origin === "poll")) {
			polledEnds.set(id, {
				sourceKey: session.sourceKey,
				startedAt: session.sourceStartedAt ?? session.startedAt,
				endedAt: at,
			});
		} else polledEnds.delete(id);
		opts.table.remove(id);
		log.debug(logText("log.live.sessionEnded"), {
			event: "live.session_ended",
			subscriptionId: id,
			reason,
			cancelledPendingEnd: Boolean(waiting && reason !== "grace-expired"),
		});
		announce({
			kind: "end",
			subscriptionId: id,
			session: session.snapshot(),
			reason,
			...endFields(at, reported?.startedAt, reported?.details),
		});
	}

	/** 收掉上一场(如果有),整行换新,再按这一份信号宣布新的一场。 */
	function startNewSession(
		id: string,
		sourceKey: string,
		details: LiveDetails,
		startedAt: number | undefined,
		trigger: "start-signal" | "status-signal" | "poll",
	): void {
		end(id, "superseded");
		opts.table.replace(id, sourceKey, startedAt, details);
		const session = new LiveSessionState(
			id,
			sourceKey,
			startedAt,
			now(),
			opts.fans(id),
			opts.table.get(id)?.details,
		);
		// 新的一场从头取:只算认出它的这一份。
		session.noteViewers(details);
		sessions.set(id, session);
		polling.arm(session);
		announce(
			{
				kind: "start",
				subscriptionId: id,
				session: session.snapshot(),
				trigger,
				details,
			},
			details,
		);
	}

	const isCurrent = (session: LiveSessionState): boolean =>
		!disposed && sessions.get(session.subscriptionId) === session;

	function onStart(signal: StartSignal): void {
		const id = signal.subscriptionId;
		const sub = trackable(id);
		if (!sub) {
			log.debug(logText("log.live.signalSkipped"), {
				event: "live.signal_skipped",
				subscriptionId: id,
				signal: "start",
			});
			return;
		}
		const sourceKey = signal.identity.sourceKey;
		const startedAt = millisOf(signal.startedAt);
		const current = sessions.get(id);
		if (current?.pendingEnd) {
			resume(current, signal.details, startedAt, "signal");
			return;
		}
		startNewSession(id, sourceKey, signal.details, startedAt, "start-signal");
	}

	function onStatus(signal: StatusSignal): void {
		const id = signal.subscriptionId;
		if (!trackable(id)) return;
		if (signal.isLive) {
			observeLive(
				id,
				signal.identity.sourceKey,
				signal.details,
				millisOf(signal.startedAt),
				"status-signal",
			);
			return;
		}
		// 来源报不在播只出表。下播由明确的下播信号或主动核对确认。
		const current = sessions.get(id);
		current?.noteViewers(signal.details);
		opts.table.remove(id);
		announce({ kind: "status", subscriptionId: id, isLive: false, session: current?.snapshot() });
	}

	/** 实时状态和主动核对用同一条分场规则。仅周期核对触发 tick。 */
	function observeLive(
		id: string,
		sourceKey: string,
		details: LiveDetails,
		startedAt: number | undefined,
		origin: "status-signal" | "poll",
	): void {
		const session = sessions.get(id);
		if (!session) {
			log.debug(logText("log.live.sessionRecognized"), {
				event: "live.session_recognized",
				subscriptionId: id,
				origin,
			});
			startNewSession(id, sourceKey, details, startedAt, origin);
			return;
		}
		const changed = !session.pendingEnd && changedStartTimes(session, startedAt);
		if (changed) {
			log.debug(logText("log.live.startChanged"), {
				event: "live.start_changed",
				subscriptionId: id,
				origin,
				previous: iso(changed.previous),
				reported: iso(changed.reported),
			});
			startNewSession(id, sourceKey, details, startedAt, origin);
			return;
		}
		const learnedStart = session.startedAt === undefined && startedAt !== undefined;
		recordLive(session, details, startedAt, "update");
		if (origin === "poll") {
			announce({ kind: "tick", subscriptionId: id, session: session.snapshot() }, details);
		} else {
			announce(
				{ kind: "status", subscriptionId: id, isLive: true, session: session.snapshot() },
				details,
			);
			if (learnedStart) polling.arm(session);
		}
	}

	/** 接续保留本场的起点和粉丝基线，来源报的重开时刻只用于日后分场。 */
	function resume(
		session: LiveSessionState,
		report: LiveDetails,
		startedAt: number | undefined,
		origin: "signal" | "poll",
	): void {
		const id = session.subscriptionId;
		session.pendingEnd?.handle.dispose();
		session.pendingEnd = undefined;
		const details = recordLive(
			session,
			report,
			startedAt,
			origin === "signal" ? "restart" : "confirmed",
		);
		if (origin === "signal") {
			log.debug(logText("log.live.sessionResumed"), {
				event: "live.session_resumed",
				subscriptionId: id,
			});
		} else {
			log.info(logText("log.live.graceResumed"), {
				event: "live.grace_resumed",
				subscriptionId: id,
			});
		}
		announce({ kind: "resume", subscriptionId: id, session: session.snapshot(), details }, details);
		if (origin === "signal") polling.arm(session);
	}

	/** 重开信号重建整行，状态核对只补已上报的字段。在播表与场次始终使用首次开播时刻。 */
	function recordLive(
		session: LiveSessionState,
		report: LiveDetails,
		startedAt: number | undefined,
		mode: "update" | "restart" | "confirmed",
	): LiveDetails {
		const { subscriptionId: id, sourceKey } = session;
		if (report.isRestricted !== undefined) session.accessRevision++;
		const details = session.withKnownAccess(report);
		const start = session.startedAt ?? startedAt;
		if (mode === "restart") opts.table.replace(id, sourceKey, start, details);
		else opts.table.merge(id, sourceKey, start, details);
		session.startedAt = start;
		session.sourceStartedAt =
			mode === "update" ? (session.sourceStartedAt ?? startedAt) : startedAt;
		session.lastDetails = opts.table.get(id)?.details ?? session.lastDetails;
		session.noteViewers(report);
		return mode === "restart" ? details : report;
	}

	function onEnd(signal: EndSignal): void {
		const id = signal.subscriptionId;
		const sub = trackable(id);
		if (!sub) {
			log.debug(logText("log.live.signalSkipped"), {
				event: "live.signal_skipped",
				subscriptionId: id,
				signal: "end",
			});
			return;
		}
		const startedAt = millisOf(signal.startedAt);
		const endedAt = millisOf(signal.endedAt) ?? now();
		const polled = polledEnds.get(id);
		if (polled) {
			polledEnds.delete(id);
			const current = sessions.get(id);
			if (
				startedAt !== undefined &&
				startedAt === polled.startedAt &&
				startedAt !== current?.sourceStartedAt
			)
				return;
			// 没有可比的开播时刻时，只认在这场结束前就已发生的下播。更晚的孤立下播照常推。
			if (
				(startedAt === undefined || polled.startedAt === undefined) &&
				endedAt <= polled.endedAt &&
				(polled.startedAt === undefined || endedAt >= polled.startedAt) &&
				(!current || endedAt < current.detectedAt)
			)
				return;
		}
		closeSession(id, sub, endedAt, startedAt, signal.details, "signal");
	}

	/**
	 * 一场收到了下播:来源报的(`signal`),或核对发现已经下播(`poll`,漏收的下播,`endedAt` 是发现的那一刻)。
	 * 走同一条路:出表、断流接续开着先等,没开立刻结束。
	 */
	function closeSession(
		id: string,
		sub: Subscription,
		endedAt: number,
		reportedStartedAt: number | undefined,
		details: LiveDetails | undefined,
		reason: "signal" | "poll",
	): void {
		const session = sessions.get(id);
		// 下播:先拿最后一份。断流等待期间面板仍算在播,真结束或没开等待时再出表。
		const lastRow = opts.table.get(id);
		if (!session) {
			opts.table.remove(id);
			announce({
				kind: "unmatched-end",
				subscriptionId: id,
				...endFields(endedAt, reportedStartedAt, details),
			});
			return;
		}
		session.noteViewers(details);
		if (session.pendingEnd) {
			if (reason === "signal") session.pendingEnd.origin = "signal";
			log.debug(logText("log.live.endAlreadyPending"), {
				event: "live.end_already_pending",
				subscriptionId: id,
			});
			return;
		}
		const settings = opts.settings(sub);
		// 下播信号也能首次确认观看限制。等待期间的互动和未发出的卡都要看到它。
		const isRestricted = details?.isRestricted;
		session.lastDetails = lastRow?.details ?? session.lastDetails;
		if (isRestricted !== undefined && isRestricted !== session.lastDetails?.isRestricted) {
			session.lastDetails = { ...session.lastDetails, isRestricted };
			if (settings.liveEndGrace && lastRow)
				opts.table.merge(id, session.sourceKey, lastRow.startedAt, { isRestricted });
		}
		if (!settings.liveEndGrace) {
			end(id, reason, endedAt, { startedAt: reportedStartedAt, details });
			return;
		}
		// 断流接续(决策 58):先压着,期满这一场才结束;期间再开播就当同一场。
		const minutes = liveEndGraceMinutes(settings.liveEndGraceMinutes);
		polling.pause(session);
		session.pendingEnd = {
			origin: reason,
			endedAt,
			startedAt: reportedStartedAt,
			details,
			handle: opts.timers.setTimeout(() => void graceExpired(session), minutes * MINUTE),
		};
		log.info(logText("log.live.graceWaiting"), {
			event: "live.grace_waiting",
			subscriptionId: id,
			waitMinutes: minutes,
		});
		announce({ kind: "ending", subscriptionId: id, session: session.snapshot() });
	}

	/**
	 * 断流等待到期时主动核对，还在播就接续同一场。
	 * 核到下播、没取到、来源没实现,这一场结束。
	 */
	async function graceExpired(session: LiveSessionState): Promise<void> {
		try {
			await resolveGrace(session);
		} catch (err) {
			// 出错(比如听场次变化的监听者抛了)只记,别变成没人接的 rejection;这一场还在的话照样重挂核对。
			log.error(
				logText("log.live.sessionError"),
				{
					event: "live.session_error",
					subscriptionId: session.subscriptionId,
					phase: "grace-expiry",
				},
				err,
			);
		} finally {
			polling.arm(session);
		}
	}

	async function resolveGrace(session: LiveSessionState): Promise<void> {
		const id = session.subscriptionId;
		const pending = session.pendingEnd;
		if (!isCurrent(session) || !pending) return;
		const accessRevision = session.accessRevision;
		const check = polling.checkGrace(session);
		if (check) {
			const result = await check;
			// 等回答的时候开播信号到了(已经接续)、或这一场被收掉了:不用管。
			if (!isCurrent(session) || session.pendingEnd !== pending) return;
			// 等待期间收到过更新的在播权限，按最新状态接续，不再采纳旧查询。
			if (session.accessRevision !== accessRevision) {
				resume(session, session.lastDetails ?? {}, session.sourceStartedAt, "poll");
				return;
			}
			if (result?.ok && result.kind === "live") {
				resume(session, result.details, millisOf(result.startedAt), "poll");
				return;
			}
		}
		log.info(logText("log.live.graceFinished"), {
			event: "live.grace_finished",
			subscriptionId: id,
		});
		end(id, "grace-expired", pending.endedAt, {
			startedAt: pending.startedAt,
			details: pending.details,
		});
	}

	function stop(
		id: string,
		origin: "source-stopped" | "subscription-removed" | "subscription-disabled" | "shutdown",
	): void {
		log.debug(logText("log.live.sessionStopping"), {
			event: "live.session_stopping",
			subscriptionId: id,
			origin,
		});
		end(id, "stopped");
	}

	const watches: Disposable[] = [
		// 来源停了(决策 61):它名下的全部当场结束,等着的下播不再等。重新跑起来后靠直播状态接上。
		opts.bus.on("extension-stopped", ({ extensionId }) => {
			// 先撤销它名下在途的核对(回答回来也不改场次),再收场次。
			polling.stopSource(extensionId);
			for (const [id, closed] of polledEnds)
				if (closed.sourceKey === extensionId) polledEnds.delete(id);
			for (const [id, session] of [...sessions]) {
				if (session.sourceKey === extensionId) stop(id, "source-stopped");
			}
		}),
		opts.bus.on("subscription-changed", ({ ops }) => {
			for (const op of ops) {
				if (op.kind === "remove" || !op.sub.enabled) {
					polledEnds.delete(op.sub.id);
					if (op.kind === "remove") stop(op.sub.id, "subscription-removed");
					else if (op.kind === "update") stop(op.sub.id, "subscription-disabled");
					continue;
				}
				// 这一场的设置可能变了(间隔):计时重挂。
				const session = sessions.get(op.sub.id);
				if (session && op.kind === "update") polling.arm(session);
			}
			// 谁新进了「在监听」:只问新进来的(订阅新加、停用后重新启用);改了别的字段的不问。
			polling.refresh();
		}),
		// 全局设置改了(周期「正在直播」的开关与间隔、直播开关……):每一场的计时对着现折的设置重挂,
		// 「在监听」的集合重算(直播开关从关到开的那些订阅各问一次)。
		opts.bus.on("config-changed", ({ scope }) => {
			if (scope !== "globals") return;
			for (const session of sessions.values()) polling.arm(session);
			polling.refresh();
		}),
	];

	return {
		get: (subscriptionId) => sessions.get(subscriptionId)?.snapshot(),
		async tickNow(subscriptionId) {
			const session = sessions.get(subscriptionId);
			if (!session || session.pendingEnd || !isCurrent(session)) return false;
			await polling.checkNow(session);
			return isCurrent(session);
		},
		apply(signal) {
			polling.noteSignal(signal.subscriptionId);
			switch (signal.kind) {
				case "start":
					onStart(signal);
					return;
				case "status":
					onStatus(signal);
					return;
				case "end":
					onEnd(signal);
					return;
			}
		},
		noteInteraction(subscriptionId, report) {
			sessions.get(subscriptionId)?.noteInteraction(report);
		},
		onChange(listener) {
			listeners.add(listener);
			return {
				dispose() {
					listeners.delete(listener);
				},
			};
		},
		pollUnseen(sourceKey) {
			polling.refresh(sourceKey);
		},
		dispose() {
			if (disposed) return;
			disposed = true;
			polling.dispose();
			polledEnds.clear();
			for (const watch of watches) watch.dispose();
			for (const id of [...sessions.keys()]) stop(id, "shutdown");
			listeners.clear();
		},
	};
}
