import type {
	Disposable,
	LiveSession,
	LiveSessionChange,
	MessageBus,
	Subscription,
} from "@bilibili-notify/internal";
import { isPausedGroupMember, subscriptionIdentityOf } from "@bilibili-notify/internal";
import { logText } from "../i18n/index.js";
import { createLiveCardDelivery, type LiveCardDeliveryOptions } from "./live-card-delivery.js";
import type { LiveSessionEngine } from "./live-sessions.js";
import type { LiveSettings } from "./live-settings.js";
import { LivePushKind } from "./live-types.js";

export interface BindLivePushOptions extends LiveCardDeliveryOptions {
	bus: MessageBus;
	initialSubscriptions: Iterable<Subscription>;
	sessions: Pick<LiveSessionEngine, "onChange">;
}

/** 对象身份标记这一场，重复状态和断流接续只更新快照。 */
interface LiveRun {
	session: LiveSession;
	// 只在收到 ending 时登记。关闭全部推送后，即使状态更新重新挂上本场，也不补发。
	waitingForEnd?: boolean;
}

/** 三把直播开关里有一把开着:这一场才值得推送这头挂着(全关着就放下)。 */
function anyLiveSwitchOn(settings: LiveSettings): boolean {
	return settings.liveStart || settings.liveStreaming || settings.liveEnd;
}

/**
 * 直播推送时机（ADR-0019 决策 53、56–58、61、67）。场次交给引擎，制卡和发送交给 live-card-delivery。
 * 开播和重启补报共用 liveStart，只有开播可以 @全体。周期提醒只认 tick 和 liveStreaming。
 * liveEnd 单独决定下播卡，断流等待、接续、换场和停用都不触发下播推送。
 */
export function bindLivePush(opts: BindLivePushOptions): Disposable {
	const log = opts.logger;
	const delivery = createLiveCardDelivery(opts);
	const runs = new Map<string, LiveRun>();
	/**
	 * BN 开始看之后见过状态的订阅(在播、不在播、开播事件都算)→ 它的来源键。重启补报只给「收到的第一份
	 * 就是在播」(决策 57);拓展停了,它名下的一并作废。
	 */
	const seen = new Map<string, string>();
	// 恢复聚合或成员后的第一份状态只用于接续，不能算作重启补报。真正的开播事件仍照常推。
	const paused = new Set<string>();
	for (const sub of opts.initialSubscriptions) {
		if (isPausedGroupMember(sub)) paused.add(sub.id);
	}

	/** 推送这头放下这一场。这一场本身在场次那边,不归这里收。 */
	function dropRun(id: string, why: string): void {
		if (!runs.delete(id)) return;
		log.debug(logText("log.live.pushRunDropped"), {
			event: "live.push_run_dropped",
			subscriptionId: id,
			reason: why,
		});
	}

	/** 订阅或全局设置变化时也用同一个判断，关掉全部直播推送就不再跟随这场。 */
	function pushSettings(id: string) {
		const sub = delivery.pushable(id);
		if (!sub) {
			dropRun(id, "not-pushable");
			return undefined;
		}
		const settings = opts.settings(sub);
		if (!anyLiveSwitchOn(settings)) {
			dropRun(id, "all-features-off");
			return undefined;
		}
		return { sub, settings };
	}

	function attach(session: LiveSession): LiveRun {
		const id = session.subscriptionId;
		const run = runs.get(id) ?? { session };
		run.session = session;
		runs.set(id, run);
		return run;
	}

	function stream(
		run: LiveRun,
		kind: typeof LivePushKind.LiveStreaming | typeof LivePushKind.CatchUp,
	): void {
		const id = run.session.subscriptionId;
		delivery.streaming(id, kind, () => (runs.get(id) === run ? run.session : undefined));
	}

	function finishEnd(change: Extract<LiveSessionChange, { kind: "end" | "unmatched-end" }>): void {
		const id = change.subscriptionId;
		const sub = delivery.pushable(id);
		if (!sub) return;
		const settings = opts.settings(sub);
		if (!settings.liveEnd) {
			log.debug(logText("log.live.endPushDisabled"), {
				event: "live.end_push_disabled",
				subscriptionId: id,
			});
			return;
		}
		delivery.end(sub, settings, change);
	}

	function onChange(change: LiveSessionChange): void {
		const id = change.subscriptionId;
		if (change.kind === "end") {
			// 开播卡可能仍在渲染。移除这一场之前，先交给它最后确认的权限。
			const run = runs.get(id);
			if (run) run.session = change.session;
			dropRun(id, "session-ended");
			// 换场、停用和关机只清理状态，不补下播卡。
			if (
				change.reason === "signal" ||
				(change.reason === "grace-expired" && run?.waitingForEnd) ||
				change.reason === "poll"
			)
				finishEnd(change);
			return;
		}
		if (change.kind === "unmatched-end") {
			finishEnd(change);
			return;
		}

		const ready = pushSettings(id);
		if (!ready) return;
		const { sub, settings } = ready;
		if (change.kind === "ending") {
			attach(change.session).waitingForEnd = true;
			return;
		}
		if (change.kind === "tick") {
			const run = attach(change.session);
			if (settings.liveStreaming) stream(run, LivePushKind.LiveStreaming);
			return;
		}

		// 首份状态不在播也算见过，以后报在播时就不会先补报、紧跟着再发一张开播卡。
		const first = !paused.delete(id) && !seen.has(id);
		seen.set(id, subscriptionIdentityOf(sub).sourceKey);
		if (change.kind === "start" && change.trigger === "start-signal") {
			dropRun(id, "new-session");
			const run = attach(change.session);
			if (settings.liveStart) delivery.start(() => run.session, change.details);
			return;
		}
		if (change.kind === "resume") {
			attach(change.session).waitingForEnd = false;
			log.info(logText("log.live.pushResumed"), { event: "live.push_resumed", subscriptionId: id });
			return;
		}

		// 首次核对认出的一场与来源首次报在播共用补报规则。
		if (change.kind === "status" && !change.isLive) return;
		if (!change.session) return;
		const attached = runs.has(id);
		const run = attach(change.session);
		if (attached) return;
		if (first && settings.catchUpOnBoot && settings.liveStart) {
			log.info(logText("log.live.catchUp"), { event: "live.catch_up", subscriptionId: id });
			stream(run, LivePushKind.CatchUp);
		} else {
			log.debug(logText("log.live.pushAttached"), {
				event: "live.push_attached",
				subscriptionId: id,
			});
		}
	}

	const watches: Disposable[] = [
		opts.sessions.onChange(onChange),
		// 拓展停了(决策 61):「见过」一并作废 —— 重新跑起来后靠直播状态接上,收到的第一份就是在播的照开机那样
		// 补报(它停着的时候开的播)。它名下的场次由场次那边收掉,推送这头跟着放下。
		opts.bus.on("extension-stopped", ({ extensionId }) => {
			delivery.stopSource(extensionId);
			for (const [id, owner] of [...seen]) {
				if (owner === extensionId) seen.delete(id);
			}
		}),
		opts.bus.on("subscription-changed", ({ ops }) => {
			for (const op of ops) {
				if (isPausedGroupMember(op.sub)) paused.add(op.sub.id);
				if (op.kind === "remove") {
					dropRun(op.sub.id, "subscription-removed");
					delivery.cancel(op.sub.id);
					seen.delete(op.sub.id);
					paused.delete(op.sub.id);
				} else if (op.kind === "update") {
					if (!op.sub.enabled) {
						dropRun(op.sub.id, "subscription-disabled");
						delivery.cancel(op.sub.id);
					} else if (runs.has(op.sub.id)) pushSettings(op.sub.id);
				}
			}
		}),
		// 全局设置改了(推送频率、特性开关……):每一场对着现折的设置理一遍。
		opts.bus.on("config-changed", ({ scope }) => {
			if (scope !== "globals") return;
			for (const id of [...runs.keys()]) pushSettings(id);
		}),
	];

	return {
		dispose() {
			delivery.dispose();
			for (const watch of watches) watch.dispose();
			for (const id of [...runs.keys()]) dropRun(id, "shutdown");
		},
	};
}
