import {
	type PushTarget,
	type TargetReachability,
	isReachabilityEvidence,
	resolveAIProfile,
	resolveSpeechService,
} from "@bilibili-notify/internal";
import { PushRouter } from "@bilibili-notify/push";
import { speechPayload } from "../ai/speech.js";
import { logText } from "../i18n/index.js";
import { createProblemNotifier } from "../problems/problem-notifier.js";
import { createTargetDispatcher } from "../push/target-dispatcher.js";
import { createTargetTester } from "../push/target-tester.js";
import { MasterNotifier } from "./master-notifier.js";
import { createMuteState } from "./mute-state.js";
import type { PipelineRuntimeOptions } from "./pipeline.js";
import {
	historyRecordFromFilteredPost,
	historyRecordFromSend,
	type PushHistoryReader,
} from "./push-history.js";

/** 分发器负责目标可达性，路由器负责写推送历史。通知器复用路由器的主人目标。 */
export function createPipelineDelivery(
	opts: Pick<
		PipelineRuntimeOptions,
		| "serviceCtx"
		| "configStore"
		| "adapters"
		| "interceptSend"
		| "injectedCapabilities"
		| "subscriptionStore"
		| "subscriptionStateStore"
		| "historyStore"
		| "quietHoursNow"
		| "bus"
		| "problems"
	>,
) {
	const log = opts.serviceCtx.logger;
	const globals = () => opts.configStore.getGlobals();
	// ---------- Dispatcher + push ----------
	// onDelivery 只负责 target.reachability 同步 —— dispatcher 拿不到订阅 + feature,
	// 没法填 history 的订阅 / uid 字段。history 写入挂到 PushRouter.onSend
	// (见下方),那里能拿到完整的发起上下文。
	const dispatcher = createTargetDispatcher({
		store: opts.configStore,
		adapters: opts.adapters,
		logger: log,
		interceptSend: opts.interceptSend,
		injectedCapabilities: opts.injectedCapabilities,
		onDelivery: (target, _payload, result) => {
			// 没真出网的投递(devtools 截流)不是可达性证据 —— 写回去会把一个发不出去的目标
			// 标成绿的,而且落盘、活得比截流本身还久。
			if (!isReachabilityEvidence(result)) return;
			const prev = target.reachability;
			// 只在通断翻转时写(没记过的也算一次)。
			if (!prev || (prev.status === "reachable") !== result.ok) {
				// 失败的原话填进 `message`,码不落盘。
				const next: TargetReachability = result.ok
					? {
							status: "reachable",
							changedAt: new Date().toISOString(),
							latencyMs: result.latencyMs,
						}
					: {
							status: "unreachable",
							changedAt: new Date().toISOString(),
							message: result.message,
						};
				// 发出去不等,但登记进 track:关停得等这笔写交进 config 写道,写道才能关门。
				opts.serviceCtx.track(
					opts.configStore
						.recordTargetReachability(target.id, next)
						.catch((e) =>
							log.warn(
								logText("log.pipeline.reachabilityWriteFailed"),
								{ event: "pipeline.target_reachability_write_failed", targetId: target.id },
								e,
							),
						),
				);
			}
		},
	});
	const targetTests = createTargetTester({ store: opts.configStore, dispatcher });
	const testAdapterChanges = opts.adapters.onChange(() => targetTests.prune());
	opts.serviceCtx.onDispose(() => testAdapterChanges.dispose(), "stop");
	opts.serviceCtx.onDispose(() => targetTests.dispose(), "stop");

	const masterTarget = (): PushTarget | undefined => {
		const id = globals().master.targetId;
		if (!id) return undefined;
		return opts.configStore.getTargets().find((t) => t.id === id);
	};

	// 全局静音。到期时刻存在 globals 里 —— 重启不解除,网页上也看得见。
	const muteState = createMuteState({
		read: () => globals().mutedUntil,
		write: async (until) => {
			await opts.configStore.patchGlobals({ mutedUntil: until });
		},
	});

	// 历史行要的「替谁、当时叫什么」:推送落行与被过滤的作品留痕共用这一份查法。
	const historyReader: PushHistoryReader = {
		subscriptionOf: (subscriptionId) => {
			const subscription = opts.subscriptionStore.findById(subscriptionId);
			if (!subscription) return undefined;
			const group = subscription.subscriptionGroupId
				? opts.configStore
						.getSubscriptionGroups()
						.find((item) => item.id === subscription.subscriptionGroupId)
				: undefined;
			const groupAvatar = group
				? opts.subscriptionStateStore.get(group.avatarSubscriptionId)?.cachedProfile?.avatar
				: undefined;
			return {
				subscription,
				profile: opts.subscriptionStateStore.get(subscription.id)?.cachedProfile,
				...(group
					? {
							group: {
								subscriptionGroupId: group.id,
								name: group.name,
								...(groupAvatar ? { avatar: groupAvatar } : {}),
							},
						}
					: {}),
			};
		},
	};
	/** 往历史仓记一行。发出去不等,但登记进 track:关停得等这行历史(含图片落盘)交进历史写道,写道才能关门。 */
	const recordHistory = (input: Parameters<typeof opts.historyStore.record>[0]): void => {
		opts.serviceCtx.track(
			opts.historyStore.record(input).catch((e) =>
				log.warn(
					logText("log.pipeline.historyRecordFailed"),
					{
						event: "pipeline.history_record_failed",
						pushId: input.pushId,
						subscriptionId: input.subscriptionId,
						targetId: input.targetId,
						feature: input.feature,
					},
					e,
				),
			),
		);
	};
	/**
	 * 一条被过滤挡下的作品 → 推送历史里的一行(ADR-0021 决策 34 的 🔗)。B 站动态与拓展作品两条路
	 * (都经核心入口 `PostQueue` 的装配)的 `deps.recordFiltered` 都接到这儿;留痕不是推送,不经推送层、不走事件总线。
	 */
	const recordFilteredPost = (
		filtered: Parameters<typeof historyRecordFromFilteredPost>[0],
	): void => {
		const input = historyRecordFromFilteredPost(filtered, historyReader);
		if (input) recordHistory(input);
	};

	const push = new PushRouter({
		speech: () => {
			const ai = globals().ai;
			const settings = ai.speech;
			const service = resolveSpeechService(settings, resolveAIProfile(ai));
			return {
				mode: (id) => settings.byTarget[id] ?? settings.mode,
				support: (id) => dispatcher.audioSupport(id),
				synthesize: (text) => speechPayload(service, text),
			};
		},
		timezone: () => globals().timezone,
		dispatcher,
		store: opts.subscriptionStore,
		master: masterTarget() ?? null,
		logger: log,
		serviceCtx: opts.serviceCtx,
		defaults: () => globals().defaults,
		muted: () => muteState.isMuted(),
		// 锚点带 AI 版时逐目标挑哪一份,现取:面板里改了例外,下一次推送就按新的。
		aiWriting: () => globals().ai.writing,
		quietHoursNow: opts.quietHoursNow,
		onSend: (info) => {
			// 一次推送 × 一个目标 = 历史一行;无目标那次也记(面板上才看得见)。
			const input = historyRecordFromSend(info, historyReader);
			if (input) recordHistory(input);
		},
	});
	push.start();

	// ---------- Master notifier ----------
	// 推送链路错误(`pipeline-error`)→ 主人私聊,共用一张 per-source 60s 节流表。登录失效不在这里:
	// 那是「主人该知道的事」,由下面的问题通知器说(带「已恢复」)。
	// Web dashboard 上同样会通过 AlertShell 看到 pipeline-error;两路通道互不影响。
	const masterNotifier = new MasterNotifier({
		bus: opts.bus,
		push,
		logger: log,
		serviceCtx: opts.serviceCtx,
	});
	masterNotifier.install();

	// ---------- 问题通知器 ----------
	// 问题表里 `notify` 为真的问题 → 主人私聊(只有真送到才算说过,没送到限次再送;清掉时补「已恢复」)。
	// 与上面的 MasterNotifier 各有各的节流表:推送链路错误按 source,问题按 报的人 + code。
	const problemNotifier = createProblemNotifier({
		table: opts.problems,
		notify: (text) => push.notifyMaster(text),
		serviceCtx: opts.serviceCtx,
		logger: log,
	});

	function dispose() {
		try {
			push.stop();
		} catch (e) {
			log.warn(logText("log.pipeline.pushStopFailed"), { event: "pipeline.push_stop_failed" }, e);
		}
		try {
			masterNotifier.dispose();
		} catch (e) {
			log.warn(
				logText("log.pipeline.masterNotifierStopFailed"),
				{ event: "pipeline.master_notifier_dispose_failed" },
				e,
			);
		}
		try {
			problemNotifier.dispose();
		} catch (e) {
			log.warn(
				logText("log.pipeline.problemNotifierStopFailed"),
				{ event: "pipeline.problem_notifier_dispose_failed" },
				e,
			);
		}
	}
	return { dispatcher, push, masterTarget, targetTests, recordFilteredPost, muteState, dispose };
}
