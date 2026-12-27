import { displayNameOf } from "@bilibili-notify/contract";
import {
	createSerialQueue,
	type Disposable,
	type Identity,
	type Logger,
	LIVE_CHANGE_KEYS,
	resolve,
} from "@bilibili-notify/internal";
import { logText } from "../i18n/index.js";
import type { LiveRuntime } from "../live/live-runtime.js";
import type { PostQueue } from "../posts/post-queue.js";
import { registerBuiltinSource } from "../subscriptions/builtin-sources.js";
import {
	createSourceGates,
	fetchSourceProfile,
	fetchSourceVideoViews,
} from "../subscriptions/call-source.js";
import { subscriptionIdentityLabelOf } from "../subscriptions/platform-label.js";
import { searchSourceCreators } from "../subscriptions/search-source-creators.js";
import { createSourceStatusReader } from "../subscriptions/source-status.js";
import { createChangeBaselines } from "./change-baselines.js";
import type { PipelineRuntime, PipelineRuntimeOptions } from "./pipeline.js";
import { updateRoomProfile } from "./room-profile.js";

/** 所有读取共享一组串行闸，直播核对也必须使用返回的同一组闸。 */
export function createSourceAccess(
	opts: Pick<
		PipelineRuntimeOptions,
		| "serviceCtx"
		| "sources"
		| "extensionPlatformLabel"
		| "extensionPostNoun"
		| "subscriptionStore"
		| "subscriptionStateStore"
	>,
) {
	/** 宿主调来源的串行闸:搜人与查直播状态共用,同一个来源一次只有一个调用在途。 */
	const sourceGates = createSourceGates();
	const call = { sources: opts.sources, logger: opts.serviceCtx.logger, gates: sourceGates };
	const fetchVideoViews = (identity: Identity, signal?: AbortSignal) =>
		fetchSourceVideoViews(call, identity, signal);
	const fetchProfile = (identity: Identity, signal?: AbortSignal) =>
		fetchSourceProfile(call, identity, signal);
	const searchCreators = (sourceKey: string, query: string) =>
		searchSourceCreators(call, sourceKey, query);
	/**
	 * 这个来源实现了 `fetchLiveStatus`(核心据此给它的每一场挂周期核对)。模块状态里「这个来源实现了直播吗」也问它:
	 * 声明了周期直播的拓展现在必须实现拉取式(登记订阅源时核,不合就加载失败),所以两问口径一致。
	 */
	const hasLiveStatus = (sourceKey: string): boolean =>
		opts.sources.get(sourceKey)?.fetchLiveStatus !== undefined;
	const sourceStatus = createSourceStatusReader({
		sources: opts.sources,
	});

	const labelDeps = {
		sources: opts.sources,
		extensionPlatformLabel: opts.extensionPlatformLabel,
		extensionPostNoun: opts.extensionPostNoun,
	};

	const fallbackCreatorName = (identity: Identity) =>
		displayNameOf(
			{
				profileName: opts.subscriptionStore
					.listByIdentity(identity)
					.map((sub) => opts.subscriptionStateStore.get(sub.id)?.cachedProfile?.name)
					.find((name) => name !== undefined && name.trim() !== ""),
			},
			subscriptionIdentityLabelOf(identity, labelDeps),
		);
	return {
		sourceGates,
		fetchVideoViews,
		fetchProfile,
		searchCreators,
		hasLiveStatus,
		sourceStatus,
		labelDeps,
		fallbackCreatorName,
	};
}

/** 登记时接入作品和直播，撤销时立即停止接收旧来源的作品，关停时等在途的 stop 全部落定。 */
export function createSourceRegistrations(
	opts: Pick<
		PipelineRuntimeOptions,
		| "serviceCtx"
		| "sources"
		| "linkResolvers"
		| "aiToolProviders"
		| "subscriptionStore"
		| "configStore"
		| "bus"
		| "keepProfileImage"
		| "profileReports"
		| "subscriptionStateStore"
		| "problems"
	>,
	postQueue: PostQueue,
	live: LiveRuntime | undefined,
	liveLogger: Logger,
	pushChange: PipelineRuntime["pushFieldChange"],
) {
	const log = opts.serviceCtx.logger;
	const roomWrites = createSerialQueue();
	const baselines = createChangeBaselines({
		field: "roomBaselines",
		store: opts.subscriptionStateStore,
		bus: opts.bus,
		logger: log,
		defaults: () => opts.configStore.getGlobals().defaults.features,
		subscription: (id) => opts.subscriptionStore.findById(id),
		listSubscriptions: () => opts.subscriptionStore.list(),
	});
	const defaults = opts.configStore.getGlobals().defaults.features;
	for (const sub of opts.subscriptionStore.list()) baselines.refresh(sub, defaults);
	let disposed = false;
	// 登记过的内置来源的撤销把手(`registerSource`);关停时先于作品入口收。
	const sourceRegistrations: Disposable[] = [];
	// 每个把手撤登记之后的收尾(等来源 `stop()` 落定、收上下文)。拓展收摊时自己先撤、把手同步返回而收尾还在路上,
	// 这时它已不在 `sourceRegistrations` 里,关停靠这一份才等得到它。永不拒。
	const sourceClosings = new Set<Promise<void>>();

	const registerSource: PipelineRuntime["registerSource"] = async (entry) => {
		// stop() 尚未落定时旧上下文仍可能交作品，来源键却已能被重新登记。
		let revoked = false;
		const registration = await registerBuiltinSource({
			...entry,
			// 来源的登录状态变了 → 总线上一条 `subscription-auth-changed`(宿主订阅、宿主发,来源拿不到总线)。
			onAuthChanged: (state) =>
				opts.bus.emit("subscription-auth-changed", { sourceKey: entry.sourceKey, state }),
			registry: opts.sources,
			linkResolvers: opts.linkResolvers,
			aiToolProviders: opts.aiToolProviders,
			subscriptions: opts.subscriptionStore,
			defaults: () => opts.configStore.getGlobals().defaults,
			bus: opts.bus,
			enqueue: (event) => {
				if (!revoked) postQueue.enqueue(event);
			},
			// 没接拓展订阅的直播(没有场次引擎)时来源报直播是接线漏了:丢弃并记 error,不静默吞。
			liveSignals: (signal) => {
				if (revoked || disposed) return;
				if (signal.kind === "room") {
					const { subscriptionId: id, identity, details } = signal;
					const sub = opts.subscriptionStore.findById(id);
					if (!sub?.enabled) return;
					const { features } = resolve(sub, opts.configStore.getGlobals().defaults);
					if (!LIVE_CHANGE_KEYS.some((key) => features[key])) return;
					const active = opts.subscriptionStore.activeSignal(id);
					if (!active || active.aborted) return;
					const record = baselines.capture(id);
					opts.serviceCtx.track(
						roomWrites
							.run(id, () =>
								updateRoomProfile(
									opts.subscriptionStateStore,
									pushChange,
									id,
									features.liveCover
										? details
										: { title: details.title, category: details.category },
									active,
									record,
									(ref) =>
										opts.keepProfileImage(ref).catch((error: unknown) => {
											log.warn(logText("log.profile.writeFailed"), { identity, error });
											return false;
										}),
								),
							)
							.catch((error: unknown) => {
								log.warn(logText("log.profile.writeFailed"), { identity, error });
							}),
					);
					return;
				}
				if (!live) {
					liveLogger.error(logText("log.pipeline.liveSignalDropped"), {
						event: "pipeline.live_signal_dropped",
						identity: signal.identity,
						kind: signal.kind,
					});
					return;
				}
				live.applySignal(signal);
			},
			liveInteractions: (subscriptionId, report) => {
				if (!live) {
					liveLogger.error(logText("log.pipeline.liveInteractionDropped"), {
						event: "pipeline.live_interaction_dropped",
						subscriptionId,
						kind: report.kind,
					});
					return;
				}
				live.applyInteraction(subscriptionId, report);
			},
			profiles: (subscriptionIds, report) => opts.profileReports.report(subscriptionIds, report),
			problems: opts.problems,
		});
		// 登记途中 `dispose()` 已跑完:关停那一遍没收到这个把手,来源却已起来 —— 当场收掉,别留孤儿。
		if (disposed) {
			revoked = true;
			await registration.dispose();
			throw new Error("registerSource: the pipeline is disposed; the registration is dropped");
		}
		// 撤登记幂等:拓展收摊时自己撤,推送链路关停再兜底收一遍,第二遍什么都不做。
		const revocable: Disposable = {
			dispose() {
				if (revoked) return;
				revoked = true;
				postQueue.stopSource(entry.sourceKey);
				const at = sourceRegistrations.indexOf(revocable);
				if (at !== -1) sourceRegistrations.splice(at, 1);
				// 收尾记进 `sourceClosings`,关停时等它;把手同步返回、不等(拓展那头发了就不管)。
				const closing = registration.dispose().catch((e: unknown) => {
					log.warn(
						logText("log.pipeline.sourceDisposeFailed"),
						{ event: "pipeline.source_dispose_failed", sourceKey: entry.sourceKey },
						e,
					);
				});
				sourceClosings.add(closing);
				void closing.then(() => sourceClosings.delete(closing));
			},
		};
		sourceRegistrations.push(revocable);
		// 重启之后来源登记完:它名下要监听、手里没场次的订阅问一次,在播就认出一场(来源没实现拉取式则什么都不做)。
		live?.pollUnseen(entry.sourceKey);
		return revocable;
	};
	async function close() {
		disposed = true;
		// 来源先停(后登记的先停),再关作品入口:停下之后不许再上报。各来源的 `stop()` 在这个同步段里全部叫到,
		// 然后等全部在途的收尾落定(撤销后丢弃旧来源的迟到作品),才往下关作品入口。
		for (const registration of sourceRegistrations.splice(0).reverse()) {
			try {
				registration.dispose();
			} catch (e) {
				log.warn(
					logText("log.pipeline.sourceDisposeFailed"),
					{ event: "pipeline.source_dispose_failed" },
					e,
				);
			}
		}
		await Promise.all(sourceClosings);
		await roomWrites.close();
		baselines.dispose();
	}
	return { registerSource, close };
}
