import type {
	Disposable,
	Identity,
	LiveDetails,
	LiveInteractionReport,
	LiveSession,
	LiveSessionChange,
	LiveSessionEndReason,
	LiveSessionInteractions,
	LiveSignal,
	LiveStatusResult,
	Logger,
	MessageBus,
	ServiceContext,
	Subscription,
} from "@bilibili-notify/internal";
import { subscriptionIdentityOf } from "@bilibili-notify/internal";
import { logText } from "../i18n/index.js";
import type { SourceStatusReader } from "../subscriptions/source-status.js";
import type { LiveWorkSettings } from "./live-settings.js";
import { liveEndGraceMinutes } from "./live-settings.js";
import type { LiveTable } from "./live-table.js";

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
 * - **下播**只由信号触发(决策 53)。断流接续开着(按 UP 折好的 `liveEndGrace` / `liveEndGraceMinutes`)就先
 *   压着,等满了这一场才结束,结束时刻是**信号带的下播时刻**(等的那几分钟不算);没开立刻结束。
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
const HOUR = 60 * MINUTE;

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

/**
 * 核心问来源「这个人此刻在不在播」的口(宿主的外壳在 `subscriptions/call-source.ts`:超时、抛错收成 `ok: false`,
 * 同一来源串行)。
 */
export interface LiveStatusReader {
	/** 这个来源实现了 `fetchLiveStatus` 吗(现取):没实现就不挂计时器。 */
	has(sourceKey: string): boolean;
	/** `signal` 中止(来源停用了、引擎关停了)后,在途的那次要尽快回 `ok: false`。 */
	fetch(identity: Identity, signal: AbortSignal): Promise<LiveStatusResult>;
}

export interface CreateLiveSessionEngineOptions {
	bus: MessageBus;
	logger: Logger;
	/** 在播表 —— 引擎是唯一写它的;这一场最后一份状态也从这里取。 */
	table: Pick<LiveTable, "get" | "replace" | "merge" | "remove">;
	/** 此刻的这条订阅(现取)。 */
	subscription(id: string): Subscription | undefined;
	/** 来源此刻在不在跑(现取)。 */
	sourceStatus: Pick<SourceStatusReader, "running">;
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
	/** 问来源在不在播;不给 = 没有拉取式(只靠 `apply` 喂的信号)。 */
	liveStatus?: LiveStatusReader;
	/** 全部订阅(现取;重算「此刻在监听」的集合用)。 */
	subscriptions?(): readonly Subscription[];
	/** 这条订阅要不要监听直播(internal 的 `needsLiveMonitor` 那一份判定;重算「此刻在监听」的集合用)。 */
	wantsLive?(sub: Subscription): boolean;
	/** 断流等待的定时器 —— 宿主的 ServiceContext(关机时一起清)。 */
	timers: Pick<ServiceContext, "setTimeout">;
	/** 只有测试会换。 */
	now?: () => number;
}

interface SessionInteractionsState {
	viewerChatCount: number;
	viewerChatSenders: Set<string>;
	giftCount: number;
	superchatCount: number;
	superchatTotals: Map<string, number>;
	membershipCounts: Map<string, Map<string, number>>;
}

/** 场次在这里的样子:比对外多一个断流等待的定时器、来源此刻对这一场报的开播时刻。 */
interface SessionState {
	subscriptionId: string;
	sourceKey: string;
	startedAt?: number;
	/**
	 * 来源此刻对这一场报的开播时刻(毫秒)。`begin` 时等于 `startedAt`;断流接续时改成接续那份报的,
	 * 没带就空着(= 下一份带了的直接学,不比)。只用来判「来源报了这一场没见过的开播时刻没有」——
	 * 场次自己的 `startedAt` 始终是第一次的(决策 58),这一格不进 {@link projectSession}。
	 */
	sourceStartedAt?: number;
	detectedAt: number;
	followersAtStart?: number;
	peakTotalViewers?: number;
	interactions?: SessionInteractionsState;
	lastDetails?: LiveDetails;
	pendingEnd?: {
		origin: "signal" | "poll";
		endedAt: number;
		startedAt?: number;
		details?: LiveDetails;
		handle: Disposable;
	};
	/** 下一次按这一场自己的时钟问来源的计时器。 */
	pollHandle?: Disposable;
}

/** 内部的场次变化:场次实例仍是带计时器的状态,时刻仍是毫秒。 */
type SessionChange =
	| (Omit<Extract<LiveSessionChange, { kind: "start" }>, "session"> & {
			session: SessionState;
	  })
	| (Omit<Extract<LiveSessionChange, { kind: "tick" }>, "session"> & {
			session: SessionState;
	  })
	| (Omit<Extract<LiveSessionChange, { kind: "resume" }>, "session"> & {
			session: SessionState;
	  })
	| (Omit<Extract<LiveSessionChange, { kind: "status" }>, "session"> & {
			session: SessionState | undefined;
	  })
	| (Omit<Extract<LiveSessionChange, { kind: "ending" }>, "session"> & {
			session: SessionState;
	  })
	| (Omit<
			Extract<LiveSessionChange, { kind: "end" }>,
			"session" | "endedAt" | "reportedStartedAt"
	  > & {
			session: SessionState;
			endedAt: number;
			reportedStartedAt?: number;
	  })
	| (Omit<
			Extract<LiveSessionChange, { kind: "unmatched-end" }>,
			"endedAt" | "reportedStartedAt"
	  > & {
			endedAt: number;
			reportedStartedAt?: number;
	  });

/** 内部计数没收到的那一种不出现;整场一条都没记过时整格不出现。 */
function projectInteractions(
	interactions: SessionInteractionsState | undefined,
): LiveSessionInteractions | undefined {
	if (interactions === undefined) return undefined;
	const projected: LiveSessionInteractions = {
		...(interactions.viewerChatCount === 0
			? {}
			: {
					viewerChatCount: interactions.viewerChatCount,
					viewerChatSenderCount: interactions.viewerChatSenders.size,
				}),
		...(interactions.giftCount > 0 && { giftCount: interactions.giftCount }),
		...(interactions.superchatCount === 0
			? {}
			: {
					superchatCount: interactions.superchatCount,
					...(interactions.superchatTotals.size === 0
						? {}
						: { superchatTotals: Object.fromEntries(interactions.superchatTotals) }),
				}),
		...(interactions.membershipCounts.size === 0
			? {}
			: {
					membershipCounts: Object.fromEntries(
						[...interactions.membershipCounts].map(([program, tiers]) => [
							program,
							Object.fromEntries(tiers),
						]),
					),
				}),
	};
	return Object.keys(projected).length === 0 ? undefined : projected;
}

/** 只把外层可拿的纯数据交出去;计时器与总线的内部起算时刻留在 {@link SessionState} 里。 */
function projectSession(session: SessionState): LiveSession {
	const pendingEnd = session.pendingEnd;
	const interactions = projectInteractions(session.interactions);
	return {
		subscriptionId: session.subscriptionId,
		sourceKey: session.sourceKey,
		...(session.startedAt === undefined ? {} : { startedAt: iso(session.startedAt) }),
		detectedAt: iso(session.detectedAt),
		...(session.followersAtStart === undefined
			? {}
			: { followersAtStart: session.followersAtStart }),
		...(session.peakTotalViewers === undefined
			? {}
			: { peakTotalViewers: session.peakTotalViewers }),
		...(interactions === undefined ? {} : { interactions }),
		...(session.lastDetails === undefined ? {} : { lastDetails: session.lastDetails }),
		...(pendingEnd === undefined
			? {}
			: {
					pendingEnd: {
						endedAt: iso(pendingEnd.endedAt),
						...(pendingEnd.startedAt === undefined ? {} : { startedAt: iso(pendingEnd.startedAt) }),
						...(pendingEnd.details === undefined ? {} : { details: pendingEnd.details }),
					},
				}),
	};
}

function projectChange(change: SessionChange): LiveSessionChange {
	switch (change.kind) {
		case "start":
		case "tick":
		case "resume":
		case "ending":
			return { ...change, session: projectSession(change.session) };
		case "status":
			return {
				...change,
				session: change.session === undefined ? undefined : projectSession(change.session),
			};
		case "end":
			return {
				kind: change.kind,
				subscriptionId: change.subscriptionId,
				session: projectSession(change.session),
				reason: change.reason,
				endedAt: iso(change.endedAt),
				...(change.details === undefined ? {} : { details: change.details }),
				...(change.reportedStartedAt === undefined
					? {}
					: { reportedStartedAt: iso(change.reportedStartedAt) }),
			};
		case "unmatched-end":
			return {
				kind: change.kind,
				subscriptionId: change.subscriptionId,
				endedAt: iso(change.endedAt),
				...(change.details === undefined ? {} : { details: change.details }),
				...(change.reportedStartedAt === undefined
					? {}
					: { reportedStartedAt: iso(change.reportedStartedAt) }),
			};
	}
}

/** 同场重建在播行时只沿用已知的观看限制。显式的 false 是解锁，新场不继承。 */
function withKnownAccess(session: SessionState, details: LiveDetails): LiveDetails {
	const known = session.lastDetails?.isRestricted;
	return details.isRestricted === undefined && known !== undefined
		? { ...details, isRestricted: known }
		: details;
}

/** 这一份信号带的累计观看记到这一场上:只留最大的。 */
function notePeakTotalViewers(session: SessionState, details: LiveDetails | undefined): void {
	const total = details?.totalViewers;
	if (total === undefined) return;
	if (session.peakTotalViewers === undefined || total > session.peakTotalViewers) {
		session.peakTotalViewers = total;
	}
}

/**
 * 这一份信号报的开播时刻是这一场**没见过的**(来源报了另一个就说明两场之间漏收了下播)时,
 * 交回前后两个毫秒时刻。这一场没记着来源报的时刻(没有开播时刻、或接续时没带)时不算变了。
 */
function changedStartTimes(
	session: SessionState,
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
	const sessions = new Map<string, SessionState>();
	// A source may confirm the same end after the host has already closed it by polling.
	const polledEnds = new Map<string, { sourceKey: string; startedAt?: number; endedAt: number }>();
	const listeners = new Set<(change: LiveSessionChange) => void>();
	let disposed = false;

	function announce(change: SessionChange, viewersDetails?: LiveDetails): void {
		const projected = projectChange(change);
		for (const listener of [...listeners]) listener(projected);
		opts.bus.emit("live-session-changed", projected);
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
		session.pollHandle?.dispose();
		session.pollHandle = undefined;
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
			session,
			reason,
			endedAt: at,
			details: reported?.details,
			reportedStartedAt: reported?.startedAt,
		});
	}

	function begin(
		id: string,
		details: LiveDetails,
		sourceKey: string,
		startedAt: number | undefined,
	): SessionState {
		const detectedAt = now();
		const session: SessionState = {
			subscriptionId: id,
			sourceKey,
			startedAt,
			sourceStartedAt: startedAt,
			detectedAt,
			followersAtStart: opts.fans(id),
			lastDetails: opts.table.get(id)?.details,
		};
		// 新的一场从头取:只算认出它的这一份。
		notePeakTotalViewers(session, details);
		sessions.set(id, session);
		armPoll(session);
		return session;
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
		const session = begin(id, details, sourceKey, startedAt);
		announce(
			{
				kind: "start",
				subscriptionId: id,
				session,
				trigger,
				details,
			},
			details,
		);
	}

	// ---- 拉取式:按每一场自己的时钟问来源(`fetchLiveStatus`) ----

	const isCurrent = (session: SessionState): boolean =>
		!disposed && sessions.get(session.subscriptionId) === session;

	/**
	 * 下一次该问来源的时刻:`开播时刻 + k × 间隔`(没有开播时刻用认出这一场的那一刻),取第一个**严格在此刻
	 * 之后**的 k。间隔:周期「正在直播」开着用设置里的 `streamingIntervalHours`,关着用默认 1 小时
	 * (关着只核不推,漏收的下播照样兜得住)。
	 */
	function nextPollAt(session: SessionState, sub: Subscription): number {
		const settings = opts.settings(sub);
		const interval = (settings.liveStreaming ? settings.streamingIntervalHours : 1) * HOUR;
		const base = session.startedAt ?? session.detectedAt;
		const k = Math.max(1, Math.floor((now() - base) / interval) + 1);
		return base + k * interval;
	}

	/**
	 * 给这一场挂(或重挂)下一次核对的计时器。来源没实现 `fetchLiveStatus`、这一场正在断流等待里(到期那一次
	 * 另有核对)、订阅不在了,就不挂。设置变了、认出了真开播时刻都重挂一次。`dueAt` 缺省 = 按此刻现算的下一格;
	 * 给了就挂到这一格(计时器早到、补等剩下的那一下用,不能现算 —— 补等前那一瞬墙钟可能刚跨过这一格,现算就整格跳过了)。
	 */
	function armPoll(session: SessionState, dueAt?: number): void {
		session.pollHandle?.dispose();
		session.pollHandle = undefined;
		const reader = opts.liveStatus;
		if (!reader?.has(session.sourceKey) || session.pendingEnd || !isCurrent(session)) return;
		const sub = opts.subscription(session.subscriptionId);
		if (!sub) return;
		const at = dueAt ?? nextPollAt(session, sub);
		session.pollHandle = opts.timers.setTimeout(() => void pollTick(session, at), at - now());
	}

	/**
	 * 每个来源一个「撤销」控制器:来源停用 / 引擎关停时中止它名下在途的 `fetchLiveStatus`,下次要问再新建。
	 * (ADR-0021 决策 27:来源停用时用 signal 取消在途调用。)
	 */
	const aborters = new Map<string, AbortController>();
	function signalOf(sourceKey: string): AbortSignal {
		let controller = aborters.get(sourceKey);
		if (!controller || controller.signal.aborted) {
			controller = new AbortController();
			aborters.set(sourceKey, controller);
		}
		return controller.signal;
	}
	function abortSource(sourceKey: string): void {
		aborters.get(sourceKey)?.abort(new Error(`live status calls of ${sourceKey} cancelled`));
		aborters.delete(sourceKey);
	}

	/**
	 * 到点了:问来源一次。出了错(比如听场次变化的监听者抛了)记 error,**照样重挂下一轮** —— 否则这一场从此
	 * 没人核,而且是静默的。
	 *
	 * 计时器按事件循环自己的单调钟(毫秒取整)走,对墙钟(`now`)能早到一两毫秒。按墙钟还没到 `dueAt` 就不算这一轮,
	 * 重挂补等剩下的:否则来源答得比这还快时,问完重挂的那一刻仍在同一格里 —— 同一格问两次,
	 * 核到下播时结束时刻也落在格前,时长少算成「差一秒」。
	 */
	async function pollTick(session: SessionState, dueAt: number): Promise<void> {
		session.pollHandle = undefined;
		if (now() < dueAt) {
			armPoll(session, dueAt);
			return;
		}
		try {
			await pollOnce(session);
		} catch (err) {
			log.error(
				logText("log.live.sessionError"),
				{
					event: "live.session_error",
					subscriptionId: session.subscriptionId,
					phase: "periodic-check",
				},
				err,
			);
		} finally {
			armPoll(session);
		}
	}

	/**
	 * 问来源一次。在播且开播时刻没变 → 记到这一场发 `tick`;开播时刻变了 → 上一场 `superseded`、再开一场;
	 * 已下播 → 当漏收的下播;没取到(含被中止)→ 跳过这一轮。
	 */
	async function pollOnce(session: SessionState): Promise<void> {
		const reader = opts.liveStatus;
		const id = session.subscriptionId;
		if (!reader || !isCurrent(session) || session.pendingEnd) return;
		const sub = trackable(id);
		if (!sub) return;
		const result = await reader.fetch(subscriptionIdentityOf(sub), signalOf(session.sourceKey));
		// 等回答的这段时间里这一场可能换了、结束了、进了断流等待:回答作废。
		if (!isCurrent(session) || session.pendingEnd) return;
		const current = trackable(id);
		if (!current) return;
		if (!result.ok) {
			// 核心不替来源报问题(它自己报);计时器留着,下一轮再问。
			log.warn(logText("log.live.statusUnavailable"), {
				event: "live.status_unavailable",
				subscriptionId: id,
				code: result.code,
				message: result.message,
			});
		} else if (result.kind === "live") {
			const startedAt = millisOf(result.startedAt);
			const changedStart = changedStartTimes(session, startedAt);
			if (changedStart !== undefined) {
				log.debug(logText("log.live.startChanged"), {
					event: "live.start_changed",
					subscriptionId: id,
					origin: "poll",
					previous: iso(changedStart.previous),
					reported: iso(changedStart.reported),
				});
				startNewSession(id, session.sourceKey, result.details, startedAt, "poll");
				return;
			}
			// 在播表与场次说同一个开播时刻:接续过的那一场,来源此刻报的是重开那次,场次认的是第一次的。
			opts.table.merge(
				id,
				session.sourceKey,
				session.startedAt ?? startedAt,
				withKnownAccess(session, result.details),
			);
			session.lastDetails = opts.table.get(id)?.details ?? session.lastDetails;
			session.startedAt ??= startedAt;
			session.sourceStartedAt ??= startedAt;
			notePeakTotalViewers(session, result.details);
			announce({ kind: "tick", subscriptionId: id, session }, result.details);
		} else {
			log.info(logText("log.live.offlineDetected"), {
				event: "live.offline_detected",
				subscriptionId: id,
			});
			closeSession(id, current, now(), undefined, undefined, "poll");
		}
	}

	/** 手里没场次的订阅问来源一次;在播就认出一场(`trigger: "poll"`)。 */
	const probing = new Set<string>();
	/** 此刻「在监听」的订阅:启用着、来源在跑、可拉取、要监听直播。只有新进来的才问一次。 */
	const monitored = new Set<string>();

	/**
	 * 重算「此刻在监听」的集合(`sourceKey` 缺省 = 全部来源):订阅变了、全局设置变了、来源登记完这三个时刻叫。
	 * 只对**这一次新进集合**、手里又没有场次的订阅问一次;出了集合的删掉(再进来才再问)。
	 * 为什么不是每次变动都问:订阅的任何一次保存、全局设置的任何一次保存都会走到这里,每次都问一遍的话
	 * 主人改一下设置就是名单上每个人一次房间信息请求,容易撞风控。
	 */
	function refreshMonitored(sourceKey?: string): void {
		const reader = opts.liveStatus;
		if (!reader || !opts.subscriptions) return;
		const inScope = (key: string): boolean => sourceKey === undefined || key === sourceKey;
		const nowIn = new Map<string, Subscription>();
		for (const sub of opts.subscriptions()) {
			const key = subscriptionIdentityOf(sub).sourceKey;
			if (!inScope(key) || !sub.enabled || !reader.has(key)) continue;
			if (!opts.sourceStatus.running(key) || !opts.wantsLive?.(sub)) continue;
			nowIn.set(sub.id, sub);
		}
		for (const id of [...monitored]) {
			const sub = opts.subscription(id);
			const stillInScope = sub === undefined || inScope(subscriptionIdentityOf(sub).sourceKey);
			if (stillInScope && !nowIn.has(id)) monitored.delete(id);
		}
		for (const [id, sub] of nowIn) {
			if (monitored.has(id)) continue;
			monitored.add(id);
			probeQuietly(sub);
		}
	}

	async function probe(sub: Subscription): Promise<void> {
		const reader = opts.liveStatus;
		const identity = subscriptionIdentityOf(sub);
		if (!reader?.has(identity.sourceKey) || probing.has(sub.id)) return;
		if (sessions.has(sub.id) || !trackable(sub.id) || !opts.wantsLive?.(sub)) return;
		probing.add(sub.id);
		try {
			const result = await reader.fetch(identity, signalOf(identity.sourceKey));
			// 等回答的时候信号可能已经开了一场,或订阅停用了。
			if (!result.ok || result.kind !== "live" || sessions.has(sub.id) || !trackable(sub.id))
				return;
			const startedAt = millisOf(result.startedAt);
			log.debug(logText("log.live.sessionRecognized"), {
				event: "live.session_recognized",
				subscriptionId: sub.id,
				origin: "poll",
			});
			startNewSession(sub.id, identity.sourceKey, result.details, startedAt, "poll");
		} finally {
			probing.delete(sub.id);
		}
	}

	function probeQuietly(sub: Subscription): void {
		probe(sub).catch((err) => {
			log.error(
				logText("log.live.sessionError"),
				{ event: "live.session_error", subscriptionId: sub.id, phase: "startup-check" },
				err,
			);
		});
	}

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
			// 断流接续(决策 58):同一场。取消等待,开播时刻与粉丝基线沿用第一次的(第一次没记着时补上这份的)。
			current.startedAt ??= startedAt;
			// 来源此刻对这一场报的就是这一份的开播时刻;没带就空着,下一份带了的直接学。
			current.sourceStartedAt = startedAt;
			const details = withKnownAccess(current, signal.details);
			opts.table.replace(id, sourceKey, current.startedAt, details);
			current.pendingEnd.handle.dispose();
			current.pendingEnd = undefined;
			current.lastDetails = opts.table.get(id)?.details ?? current.lastDetails;
			notePeakTotalViewers(current, signal.details);
			log.debug(logText("log.live.sessionResumed"), {
				event: "live.session_resumed",
				subscriptionId: id,
			});
			announce({ kind: "resume", subscriptionId: id, session: current, details }, details);
			armPoll(current);
			return;
		}
		startNewSession(id, sourceKey, signal.details, startedAt, "start-signal");
	}

	function onStatus(signal: StatusSignal): void {
		const id = signal.subscriptionId;
		const sub = trackable(id);
		if (!sub) return;
		const current = sessions.get(id);
		const sourceKey = signal.identity.sourceKey;
		const startedAt = millisOf(signal.startedAt);
		const changedStart = current === undefined ? undefined : changedStartTimes(current, startedAt);
		// 报了不在播:出表;BN 不拿它猜下播(决策 53),这一场等下播信号来收。
		if (!signal.isLive) {
			// 手里有这一场,报的人数就是它的(不在播的那份也是 —— 这一场还没等到下播信号)。
			if (current) notePeakTotalViewers(current, signal.details);
			opts.table.remove(id);
			announce({ kind: "status", subscriptionId: id, isLive: false, session: current });
			return;
		}
		if (current && !current.pendingEnd && changedStart !== undefined) {
			log.debug(logText("log.live.startChanged"), {
				event: "live.start_changed",
				subscriptionId: id,
				origin: "status-signal",
				previous: iso(changedStart.previous),
				reported: iso(changedStart.reported),
			});
			startNewSession(id, sourceKey, signal.details, startedAt, "status-signal");
			return;
		}
		// 在播表与场次说同一个开播时刻:手里有这一场时用它的(接续过的仍是第一次的)。
		opts.table.merge(
			id,
			sourceKey,
			current?.startedAt ?? startedAt,
			current ? withKnownAccess(current, signal.details) : signal.details,
		);
		if (current) {
			notePeakTotalViewers(current, signal.details);
			current.lastDetails = opts.table.get(id)?.details ?? current.lastDetails;
			// 之前没有开播时刻、这一份带了:计时从真开播时刻重新起算。
			const learnedStartedAt = current.startedAt === undefined && startedAt !== undefined;
			current.startedAt ??= startedAt;
			current.sourceStartedAt ??= startedAt;
			announce(
				{ kind: "status", subscriptionId: id, isLive: true, session: current },
				signal.details,
			);
			if (learnedStartedAt) armPoll(current);
			return;
		}
		// 没见过这一场的开播信号:BN 起来之前就开播了,或者来源停过又跑起来了。
		log.debug(logText("log.live.sessionRecognized"), {
			event: "live.session_recognized",
			subscriptionId: id,
			origin: "status-signal",
		});
		startNewSession(id, sourceKey, signal.details, startedAt, "status-signal");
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
				endedAt,
				details,
				reportedStartedAt,
			});
			return;
		}
		notePeakTotalViewers(session, details);
		if (session.pendingEnd) {
			if (reason === "signal") session.pendingEnd.origin = "signal";
			log.debug(logText("log.live.endAlreadyPending"), {
				event: "live.end_already_pending",
				subscriptionId: id,
			});
			return;
		}
		session.lastDetails = lastRow?.details ?? session.lastDetails;
		const settings = opts.settings(sub);
		if (!settings.liveEndGrace) {
			end(id, reason, endedAt, { startedAt: reportedStartedAt, details });
			return;
		}
		// 断流接续(决策 58):先压着,期满这一场才结束;期间再开播就当同一场。
		const minutes = liveEndGraceMinutes(settings.liveEndGraceMinutes);
		session.pollHandle?.dispose();
		session.pollHandle = undefined;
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
		announce({ kind: "ending", subscriptionId: id, session });
	}

	/**
	 * 断流等待满了:来源实现了 `fetchLiveStatus` 就再核一次,还在播就接续成同一场(保 B 站今天的行为);
	 * 核到下播、没取到、来源没实现,这一场结束。
	 */
	async function graceExpired(session: SessionState): Promise<void> {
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
			armPoll(session);
		}
	}

	async function resolveGrace(session: SessionState): Promise<void> {
		const id = session.subscriptionId;
		const pending = session.pendingEnd;
		if (!isCurrent(session) || !pending) return;
		const sub = opts.subscription(id);
		if (sub && opts.liveStatus?.has(session.sourceKey)) {
			let result: LiveStatusResult | undefined;
			try {
				result = await opts.liveStatus.fetch(
					subscriptionIdentityOf(sub),
					signalOf(session.sourceKey),
				);
			} catch (err) {
				log.error(
					logText("log.live.sessionError"),
					{ event: "live.session_error", subscriptionId: id, phase: "grace-check" },
					err,
				);
			}
			// 等回答的时候开播信号到了(已经接续)、或这一场被收掉了:不用管。
			if (!isCurrent(session) || session.pendingEnd !== pending) return;
			if (result?.ok && result.kind === "live") {
				session.pendingEnd = undefined;
				const startedAt = millisOf(result.startedAt);
				// 接续报的开播时刻记成这一场此刻见到的;场次自己的开播时刻仍是第一次的(决策 58)。
				session.startedAt ??= startedAt;
				session.sourceStartedAt = startedAt;
				opts.table.merge(
					id,
					session.sourceKey,
					session.startedAt,
					withKnownAccess(session, result.details),
				);
				session.lastDetails = opts.table.get(id)?.details ?? session.lastDetails;
				notePeakTotalViewers(session, result.details);
				log.info(logText("log.live.graceResumed"), {
					event: "live.grace_resumed",
					subscriptionId: id,
				});
				announce(
					{ kind: "resume", subscriptionId: id, session, details: result.details },
					result.details,
				);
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

	const watches: Disposable[] = [
		// 来源停了(决策 61):它名下的全部当场结束,等着的下播不再等。重新跑起来后靠直播状态接上。
		opts.bus.on("extension-stopped", ({ extensionId }) => {
			// 先撤销它名下在途的核对(回答回来也不改场次),再收场次。
			abortSource(extensionId);
			for (const [id, closed] of polledEnds)
				if (closed.sourceKey === extensionId) polledEnds.delete(id);
			for (const id of [...monitored]) {
				const sub = opts.subscription(id);
				if (!sub || subscriptionIdentityOf(sub).sourceKey === extensionId) monitored.delete(id);
			}
			for (const [id, session] of [...sessions]) {
				if (session.sourceKey !== extensionId) continue;
				log.debug(logText("log.live.sessionStopping"), {
					event: "live.session_stopping",
					subscriptionId: id,
					origin: "source-stopped",
				});
				end(id, "stopped");
			}
		}),
		opts.bus.on("subscription-changed", ({ ops }) => {
			for (const op of ops) {
				if (op.kind === "remove" || !op.sub.enabled) polledEnds.delete(op.sub.id);
				if (op.kind === "remove") {
					log.debug(logText("log.live.sessionStopping"), {
						event: "live.session_stopping",
						subscriptionId: op.sub.id,
						origin: "subscription-removed",
					});
					end(op.sub.id, "stopped");
				} else if (op.kind === "update" && !op.sub.enabled) {
					log.debug(logText("log.live.sessionStopping"), {
						event: "live.session_stopping",
						subscriptionId: op.sub.id,
						origin: "subscription-disabled",
					});
					end(op.sub.id, "stopped");
				}
				// 这一场的设置可能变了(间隔):计时重挂。
				const session = sessions.get(op.sub.id);
				if (session && op.kind === "update") armPoll(session);
			}
			// 谁新进了「在监听」:只问新进来的(订阅新加、停用后重新启用);改了别的字段的不问。
			refreshMonitored();
		}),
		// 全局设置改了(周期「正在直播」的开关与间隔、直播开关……):每一场的计时对着现折的设置重挂,
		// 「在监听」的集合重算(直播开关从关到开的那些订阅各问一次)。
		opts.bus.on("config-changed", ({ scope }) => {
			if (scope !== "globals") return;
			for (const session of sessions.values()) armPoll(session);
			refreshMonitored();
		}),
	];

	return {
		get: (subscriptionId) => {
			const session = sessions.get(subscriptionId);
			return session === undefined ? undefined : projectSession(session);
		},
		async tickNow(subscriptionId) {
			const session = sessions.get(subscriptionId);
			if (!session || session.pendingEnd || !isCurrent(session)) return false;
			await pollOnce(session);
			return isCurrent(session);
		},
		apply(signal) {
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
			const session = sessions.get(subscriptionId);
			if (!session || report.kind === "viewerEnter") return;
			session.interactions ??= {
				viewerChatCount: 0,
				viewerChatSenders: new Set(),
				giftCount: 0,
				superchatCount: 0,
				superchatTotals: new Map(),
				membershipCounts: new Map(),
			};
			const interactions = session.interactions;
			switch (report.kind) {
				case "viewerChat":
					interactions.viewerChatCount += 1;
					interactions.viewerChatSenders.add(report.viewer.id);
					return;
				case "gift":
					if (Number.isSafeInteger(report.count) && report.count > 0) {
						const count = interactions.giftCount + report.count;
						if (Number.isSafeInteger(count)) interactions.giftCount = count;
					}
					return;
				case "superchat":
					interactions.superchatCount += 1;
					if (Number.isFinite(report.amount)) {
						interactions.superchatTotals.set(
							report.currency,
							(interactions.superchatTotals.get(report.currency) ?? 0) + report.amount,
						);
					}
					return;
				case "membership": {
					const count = report.gift?.count;
					const added =
						typeof count === "number" && Number.isInteger(count) && count > 0 ? count : 1;
					let tiers = interactions.membershipCounts.get(report.program);
					if (tiers === undefined) {
						tiers = new Map();
						interactions.membershipCounts.set(report.program, tiers);
					}
					tiers.set(report.tier.key, (tiers.get(report.tier.key) ?? 0) + added);
					return;
				}
			}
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
			refreshMonitored(sourceKey);
		},
		dispose() {
			if (disposed) return;
			disposed = true;
			// 关停:撤销全部在途的核对(回答回来也不改场次)。
			for (const sourceKey of [...aborters.keys()]) abortSource(sourceKey);
			monitored.clear();
			polledEnds.clear();
			for (const watch of watches) watch.dispose();
			for (const id of [...sessions.keys()]) {
				log.debug(logText("log.live.sessionStopping"), {
					event: "live.session_stopping",
					subscriptionId: id,
					origin: "shutdown",
				});
				end(id, "stopped");
			}
			listeners.clear();
		},
	};
}
