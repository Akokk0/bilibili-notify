import type {
	Disposable,
	Identity,
	LiveStatusResult,
	Logger,
	ServiceContext,
	Subscription,
} from "@bilibili-notify/internal";
import { subscriptionIdentityOf } from "@bilibili-notify/internal";
import { logText } from "../i18n/index.js";
import type { SourceStatusReader } from "../subscriptions/source-status.js";
import type { LiveSessionState } from "./live-session-state.js";
import type { LiveWorkSettings } from "./live-settings.js";

const HOUR = 3_600_000;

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

export interface LivePollingOptions {
	logger: Logger;
	/** 此刻的这条订阅(现取)。 */
	subscription(id: string): Subscription | undefined;
	/** 来源此刻在不在跑(现取)。 */
	sourceStatus: Pick<SourceStatusReader, "running">;
	settings(sub: Subscription): Pick<LiveWorkSettings, "liveStreaming" | "streamingIntervalHours">;
	/** 问来源在不在播;不给 = 没有拉取式(只靠 `apply` 喂的信号)。 */
	liveStatus?: LiveStatusReader;
	/** 全部订阅(现取;重算「此刻在监听」的集合用)。 */
	subscriptions?(): readonly Subscription[];
	/** 这条订阅要不要监听直播(internal 的 `needsLiveMonitor` 那一份判定;重算「此刻在监听」的集合用)。 */
	wantsLive?(sub: Subscription): boolean;
	/** 场次使用的定时器 —— 宿主的 ServiceContext(关机时一起清)。 */
	timers: Pick<ServiceContext, "setTimeout">;
	/** 只有测试会换。 */
	now?: () => number;
}

interface PollHandlers {
	session(id: string): LiveSessionState | undefined;
	trackable(id: string): Subscription | undefined;
	live(id: string, sourceKey: string, result: Extract<LiveStatusResult, { kind: "live" }>): void;
	offline(id: string, sub: Subscription): void;
}

/** 只调度核对、撤销请求并丢弃过期结果。场次的创建、接续、结束和在播表都由引擎决定。 */
export function createLivePolling(opts: LivePollingOptions, handlers: PollHandlers) {
	const log = opts.logger;
	const now = opts.now ?? Date.now;
	const isCurrent = (session: LiveSessionState) =>
		handlers.session(session.subscriptionId) === session;

	/**
	 * 下一次该问来源的时刻:`开播时刻 + k × 间隔`(没有开播时刻用认出这一场的那一刻),取第一个**严格在此刻
	 * 之后**的 k。间隔:周期「正在直播」开着用设置里的 `streamingIntervalHours`,关着用默认 1 小时
	 * (关着只核不推,漏收的下播照样兜得住)。
	 */
	function nextPollAt(session: LiveSessionState, sub: Subscription): number {
		const settings = opts.settings(sub);
		const interval = (settings.liveStreaming ? settings.streamingIntervalHours : 1) * HOUR;
		const base = session.startedAt ?? session.detectedAt;
		const k = Math.max(1, Math.floor((now() - base) / interval) + 1);
		return base + k * interval;
	}

	// 一场可以断流后接续多次。重排计时器仍属同一段，进入断流等待时才让整段的核对失效。
	interface PollCycle {
		timer?: Disposable;
	}
	const cycles = new WeakMap<LiveSessionState, PollCycle>();
	function pausePoll(session: LiveSessionState): void {
		cycles.get(session)?.timer?.dispose();
		cycles.delete(session);
	}

	/**
	 * 给这一场挂(或重挂)下一次核对的计时器。来源没实现 `fetchLiveStatus`、这一场正在断流等待里(到期那一次
	 * 另有核对)、订阅不在了,就不挂。设置变了、认出了真开播时刻都重挂一次。`dueAt` 缺省 = 按此刻现算的下一格;
	 * 给了就挂到这一格(计时器早到、补等剩下的那一下用,不能现算 —— 补等前那一瞬墙钟可能刚跨过这一格,现算就整格跳过了)。
	 */
	function armPoll(session: LiveSessionState, dueAt?: number): void {
		const cycle = cycles.get(session) ?? {};
		cycle.timer?.dispose();
		cycle.timer = undefined;
		const reader = opts.liveStatus;
		if (!reader?.has(session.sourceKey) || session.pendingEnd || !isCurrent(session)) return;
		const sub = opts.subscription(session.subscriptionId);
		if (!sub) return;
		cycles.set(session, cycle);
		const at = dueAt ?? nextPollAt(session, sub);
		cycle.timer = opts.timers.setTimeout(() => void pollTick(session, at, cycle), at - now());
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
	async function pollTick(
		session: LiveSessionState,
		dueAt: number,
		cycle: PollCycle,
	): Promise<void> {
		if (cycles.get(session) !== cycle) return;
		cycle.timer = undefined;
		if (now() < dueAt) {
			armPoll(session, dueAt);
			return;
		}
		try {
			await pollOnce(session, cycle);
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
			if (cycles.get(session) === cycle) armPoll(session);
		}
	}

	/**
	 * 问来源一次。在播且开播时刻没变 → 记到这一场发 `tick`;开播时刻变了 → 上一场 `superseded`、再开一场;
	 * 已下播 → 当漏收的下播;没取到(含被中止)→ 跳过这一轮。
	 */
	async function pollOnce(session: LiveSessionState, cycle = cycles.get(session)): Promise<void> {
		const reader = opts.liveStatus;
		const id = session.subscriptionId;
		if (!reader || !isCurrent(session) || session.pendingEnd) return;
		const sub = handlers.trackable(id);
		if (!sub) return;
		const accessRevision = session.accessRevision;
		const result = await reader.fetch(subscriptionIdentityOf(sub), signalOf(session.sourceKey));
		// 等回答的这段时间里这一场可能换了、结束了、进了断流等待:回答作废。
		if (!isCurrent(session) || cycles.get(session) !== cycle || session.pendingEnd) return;
		// 重连可能在旧查询下载封面时重新确认权限。人数帧不影响周期核对。
		if (session.accessRevision !== accessRevision) return;
		const current = handlers.trackable(id);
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
			handlers.live(id, session.sourceKey, result);
		} else {
			log.info(logText("log.live.offlineDetected"), {
				event: "live.offline_detected",
				subscriptionId: id,
			});
			handlers.offline(id, current);
		}
	}

	// 每次进入监听都拿独立的凭据。即便同一订阅立即重新启用，旧请求也不能替它写入。
	interface Monitor {
		sourceKey: string;
		sawSignal: boolean;
	}
	const monitored = new Map<string, Monitor>();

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
		for (const [id, monitor] of monitored) {
			if (inScope(monitor.sourceKey) && !nowIn.has(id)) monitored.delete(id);
		}
		for (const [id, sub] of nowIn) {
			const identity = subscriptionIdentityOf(sub);
			if (monitored.get(id)?.sourceKey === identity.sourceKey) continue;
			const monitor = { sourceKey: identity.sourceKey, sawSignal: false };
			monitored.set(id, monitor);
			if (handlers.session(id) || !handlers.trackable(id)) continue;
			probe(id, identity, monitor, reader).catch((err) => {
				log.error(
					logText("log.live.sessionError"),
					{ event: "live.session_error", subscriptionId: id, phase: "startup-check" },
					err,
				);
			});
		}
	}

	async function probe(
		id: string,
		identity: Identity,
		monitor: Monitor,
		reader: LiveStatusReader,
	): Promise<void> {
		const result = await reader.fetch(identity, signalOf(identity.sourceKey));
		if (!result.ok || result.kind !== "live") return;
		if (monitored.get(id) !== monitor || monitor.sawSignal || !handlers.trackable(id)) return;
		handlers.live(id, identity.sourceKey, result);
	}

	async function fetchGrace(
		reader: LiveStatusReader,
		sub: Subscription,
		session: LiveSessionState,
	) {
		try {
			return await reader.fetch(subscriptionIdentityOf(sub), signalOf(session.sourceKey));
		} catch (err) {
			log.error(
				logText("log.live.sessionError"),
				{
					event: "live.session_error",
					subscriptionId: session.subscriptionId,
					phase: "grace-check",
				},
				err,
			);
			return undefined;
		}
	}

	return {
		arm: armPoll,
		pause: pausePoll,
		refresh: refreshMonitored,
		checkNow: (session: LiveSessionState) => pollOnce(session),
		checkGrace(session: LiveSessionState) {
			const sub = opts.subscription(session.subscriptionId);
			if (sub && opts.liveStatus?.has(session.sourceKey))
				return fetchGrace(opts.liveStatus, sub, session);
			return undefined;
		},
		noteSignal(id: string) {
			// 在途的启动核对早于这份信号。即使当场结束，也不再采纳它。
			const monitor = monitored.get(id);
			if (monitor) monitor.sawSignal = true;
		},
		stopSource(sourceKey: string) {
			abortSource(sourceKey);
			for (const [id, monitor] of monitored) {
				if (monitor.sourceKey === sourceKey) monitored.delete(id);
			}
		},
		dispose() {
			for (const sourceKey of [...aborters.keys()]) abortSource(sourceKey);
			monitored.clear();
		},
	};
}
