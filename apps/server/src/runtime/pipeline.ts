import { readFileSync } from "node:fs";
import type { CommentaryGenerator } from "@bilibili-notify/ai";
/**
 * Server-side push-pipeline wiring: target dispatch, push routing, post delivery,
 * live runtime, connection probing and their lifecycle, from source registration
 * through history.
 *
 * AI assembly lives in `ai/commentary.ts`, live assembly in `live/live-runtime.ts`,
 * post settings in `posts/post-settings.ts`, and adapter mapping in
 * `push/bound-push.ts`. Sources register after construction and report through
 * their source contexts. Shutdown is registered with `serviceCtx.onDispose`, and
 * `dispose()` drains in-flight work.
 */
import { displayNameOf, type ModuleState } from "@bilibili-notify/contract";
import { ImageRenderer, type PuppeteerLike } from "@bilibili-notify/image";
import type {
	AddressCandidate,
	CardKind,
	CardSkinManifest,
	ConnectionCapabilities,
	CreatorCandidate,
	CreatorProfileReport,
	DeliveryResult,
	Disposable,
	GlobalSettings,
	Identity,
	ImageRef,
	LinkPreviewPolicy,
	LinkPreviewSettings,
	LiveSession,
	NotificationPayload,
	ProbeResult,
	PushTarget,
	PushTargetScope,
	Result,
	SessionRef,
	TargetReachability,
} from "@bilibili-notify/internal";
import {
	isReachabilityEvidence,
	needsLiveMonitor,
	ok,
	resolve,
	resolveAIProfile,
	resolveJevService,
	resolveSpeechService,
	subscriptionIdentityOf,
} from "@bilibili-notify/internal";
import { textSettingsOf } from "@bilibili-notify/internal/i18n";
import { PushRouter } from "@bilibili-notify/push";
import { atomicWriteJsonSync } from "@bilibili-notify/storage";
import type { SubscriptionStore } from "@bilibili-notify/subscription";
import { type CommentaryDeps, createCommentary, reloadCommentary } from "../ai/commentary.js";
import type { CreatorMemoryStore } from "../ai/creator-memory-store.js";
import type { CreatorStatsReader } from "../ai/creator-stats.js";
import { evaluateJevRules } from "../ai/jev.js";
import { CREATOR_MEMORY_TOOL_TEXTS } from "../ai/memory-chat-tool-texts.js";
import { speechPayload } from "../ai/speech.js";
import type { AiToolProviderRegistry } from "../ai/tool-provider-registry.js";
import type { AiUsageStore } from "../ai/usage-store.js";
import type { ConfigStore } from "../config/store.js";
import type { HistoryStore } from "../history/store.js";
import { logText } from "../i18n/index.js";
import type { ImageFetcher } from "../images/image-fetcher.js";
import { resolveLinkPreviewPolicies } from "../link-preview/link-scope.js";
import type { LinkResolverRegistry } from "../link-preview/registry.js";
import { createLiveRuntime } from "../live/live-runtime.js";
import type { LiveTable } from "../live/live-table.js";
import { createCardFailureTracker } from "../posts/post-card.js";
import { createPostQueue } from "../posts/post-queue.js";
import { makePostSettingsReader } from "../posts/post-settings.js";
import { createProblemNotifier } from "../problems/problem-notifier.js";
import type { ProblemTable } from "../problems/problem-table.js";
import { boundLivePush, boundPostPush } from "../push/bound-push.js";
import { createConnectionProbeEngine } from "../push/connection-probe-engine.js";
import type { PlatformAdapterRegistry } from "../push/registry.js";
import {
	createTargetDispatcher,
	type HostTargetDispatcher,
	type SendInterceptHandler,
} from "../push/target-dispatcher.js";
import { createTargetTester } from "../push/target-tester.js";
import {
	type RegisterBuiltinSourceOptions,
	registerBuiltinSource,
} from "../subscriptions/builtin-sources.js";
import {
	createSourceGates,
	fetchSourceProfile,
	fetchSourceVideoViews,
} from "../subscriptions/call-source.js";
import { subscriptionIdentityLabelOf } from "../subscriptions/platform-label.js";
import type { SourceRegistry } from "../subscriptions/registry.js";
import { searchSourceCreators } from "../subscriptions/search-source-creators.js";
import { createSourceStatusReader } from "../subscriptions/source-status.js";
import {
	CARD_BG_CURSORS_FILE,
	makeExistingCardBgPicker,
	readCardBgDataUrl,
} from "./card-assets.js";
import { type CardBgRotator, createCardBgRotator } from "./card-bg-rotation.js";
import { MasterNotifier } from "./master-notifier.js";
import { createMuteState, type MuteState } from "./mute-state.js";
import {
	historyRecordFromFilteredPost,
	historyRecordFromSend,
	type PushHistoryReader,
} from "./push-history.js";
import type { ProfileReportHandler } from "./reported-profiles.js";
import { dataPath } from "./roots.js";
import type { NodeServiceContext } from "./service-context.js";
import type { SubscriptionStateStore } from "./subscription-state-store.js";

export interface PipelineRuntime extends Disposable {
	/**
	 * 关停(幂等,再调交回同一个 promise):逆序撤全部来源登记,等全部在途的收尾(含拓展已经撤了、`stop()` 还没落定的)
	 * 落定 —— 最多各等 `DISPOSE_TIMEOUT_MS` —— 再关作品入口与其余。
	 */
	dispose(): Promise<void>;
	/**
	 * 登记一个来源(建它的来源上下文、登记即 start):内置来源与拓展的订阅源走同一个口。交回撤登记的把手
	 * (先撤登记、触发来源的 `stop`,再收上下文;**幂等**);推送链路关停时自己先停掉没撤的,再关作品入口。
	 * `rejectedProblemLevel`:拓展的来源给 `warn`(被拒的问题上报是拓展自己的 bug),内置的缺省 `error`。
	 */
	registerSource(
		entry: Pick<
			RegisterBuiltinSourceOptions,
			| "sourceKey"
			| "source"
			| "integration"
			| "logger"
			| "retainFailure"
			| "rejectedProblemLevel"
			| "onRejectedProblem"
			| "label"
		>,
	): Promise<Disposable>;
	/**
	 * 事件里没带作者名时补的名字:这个人名下订阅的资料缓存里的名字,没有就是身份标签
	 * (`displayNameOf` 那条链的后两段)。拓展的上报按它补缺的作者名(`extensions/extension-source.ts`)。
	 */
	fallbackCreatorName(identity: Identity): string;
	readonly push: PushRouter;
	/**
	 * 全局静音。`push` 已经接了闸(订阅推送在 `PushRouter.push` 交进来时被挡),
	 * 这里暴露出来是给指令与面板改状态用的。
	 */
	readonly muteState: MuteState;
	/** 经同一来源串行闸取资料:资料刷新与女仆回落共用这一口。 */
	fetchProfile(identity: Identity, signal?: AbortSignal): Promise<Result<CreatorProfileReport>>;
	fetchVideoViews(identity: Identity, signal?: AbortSignal): Promise<Result<{ views: number }>>;
	/**
	 * 在某个来源里搜人(宿主外壳 `searchSourceCreators`):与 `fetchProfile`、查直播状态共用同一道来源串行闸,
	 * 同一个来源一次只有一个调用在途。女仆的搜人工具与面板的搜人口都走这一个,别各自再绑一份。
	 */
	searchCreators(
		sourceKey: string,
		query: string,
	): Promise<Result<{ candidates: CreatorCandidate[] }>>;
	readonly commentary: CommentaryGenerator | null;
	readonly usageStore?: AiUsageStore;
	/** 只给测试世界挂假点评用。 */
	setCommentary(commentary: CommentaryGenerator | null): void;
	/** 只给测试世界挂假出图器用。 */
	setImageRenderer(renderer: ImageRenderer | null): void;
	/**
	 * 推送用的卡片渲染器,`null` = 没有 puppeteer(未装 / 未配 Chrome)。
	 *
	 * **是 getter,别解构** —— `/api/cards/renderer` 与热重载会整个换掉它,
	 * 拿到一次就长期攥着会渲染到一个已 dispose 的浏览器上。
	 *
	 * 与 `cards.ts` 那个预览渲染器刻意分开:预览每次请求都按页面草稿 updateConfig,
	 * 而这一个跟着**已保存**的 `cardStyle` 热同步 —— 周报卡要的正是后者。
	 */
	readonly imageRenderer: ImageRenderer | null;
	/** 核心回顾收集器此刻的规模(资源监控用)。 */
	viewerChatStats(): { subscriptions: number; words: number; senders: number };
	/**
	 * 这条订阅此刻那一场(ADR-0020 决策 6,场次模块 `live-sessions.ts` 手里的):没在播就是 `undefined`。
	 * 统计页拿它判这一行「此刻在播」,断流等待里也还算在播。
	 */
	liveSession(subscriptionId: string): LiveSession | undefined;
	/** 开发场景:把这条订阅的直播核对提前到现在。 */
	tickLiveSessionNow(subscriptionId: string): Promise<boolean>;
	/**
	 * 拓展订阅的平台名(清单里订阅源的叫法 → 拓展名),每次现取 —— 与女仆查订阅那份视图同一口
	 * ({@link PipelineRuntimeOptions.extensionPlatformLabel})。锐评的「平台」一列用它(ADR-0020 决策 12)。
	 * 取不到(没接 / 没装 / 开机途中)是 `undefined`,调用方退拓展 id。
	 */
	extensionPlatformLabel(extensionId: string): string | undefined;
	/** 拓展清单里平台对作品的叫法;取不到与 {@link extensionPlatformLabel} 同样回 `undefined`。 */
	extensionPostNoun(extensionId: string): string | undefined;
	/** 链接解析的开关与冷却 —— 随 config-changed 刷新的快照;群里每句话都会问它。 */
	linkPreview(): LinkPreviewSettings;
	/**
	 * 链接解析里某个群的答案:解不解析、回什么(键与表见 `link-preview/link-scope.ts`)。表随 globals /
	 * targets / connections 三种 config-changed 重算 —— 例外引用的是目标,目标或连接停用、
	 * 删掉都会改变答案,只盯 globals 的话面板上开着、实际却还在按旧目标表解析。
	 */
	linkPolicyFor(key: string): LinkPreviewPolicy;
	/**
	 * 链接卡的呈现 = 全局那套皮肤与正文行数限制(链接卡没有 UP 可言)。每张卡调一次,别攥着。
	 */
	linkCardPresentation(): { cardSkin: string; postMaxLines?: number };
	/**
	 * 主人点「测试」(`/api/connections/:id/probe`):顺路把还没探出来的平台能力再探一次(与定时
	 * 健康探测同一条路),结果每次都写进连接的 `probeState`;通了当场清「连不上」,不通不算进失败次数。
	 */
	probeConnection(connectionId: string): Promise<ProbeResult>;
	/** 这条连接所在平台的能力快照(能不能签小程序卡);没有能力概念的平台是 undefined。 */
	connectionCapabilities(connectionId: string): ConnectionCapabilities | undefined;
	fetchTargetStatus: HostTargetDispatcher["fetchTargetStatus"];
	fetchTargetAvatar: HostTargetDispatcher["fetchTargetAvatar"];
	targetTests: ReturnType<typeof createTargetTester>;
	/** 主动探一次平台能力(还没探出来时)。与上一条同源,都走 dispatcher 的连接寻址。 */
	probeConnectionCapabilities(connectionId: string): Promise<ConnectionCapabilities | undefined>;
	/** 列这条连接上可挑的地址(只查 `scope` 那一种),转给派发器的 `listAddressCandidates`。 */
	listAddressCandidates(
		connectionId: string,
		scope: PushTargetScope,
		signal: AbortSignal,
	): Promise<Result<{ candidates: readonly AddressCandidate[] }>>;
	/** 不经目标表往某条连接上的一个会话发(链接回复),转给派发器的 `sendToAddress`。 */
	sendToAddress(
		connectionId: string,
		session: SessionRef,
		payload: NotificationPayload,
	): Promise<DeliveryResult>;
	/** 各功能模块开没开,`/api/health/details` 的 `modules` 那一格。 */
	getModuleState(): ModuleState;
	/**
	 * Runtime hot-enable of card image rendering. When the server booted without
	 * a chromePath the pipeline run text-only; once the operator detects/sets a
	 * Chrome binary in the dashboard, this constructs + starts a shared
	 * ImageRenderer and wires it into the live + post paths WITHOUT a
	 * restart. Idempotent: returns false if rendering was already enabled.
	 */
	enableImageRendering(puppeteer: PuppeteerLike): boolean;
	/**
	 * Hot-swap the browser behind card rendering (dashboard changed chromePath /
	 * chromeEndpoint). Rebuilds the ImageRenderer on the new adapter and rewires
	 * both paths; also usable as a first enable. Disposing the previous
	 * adapter is the caller's job — the pipeline never owns the adapter lifecycle.
	 */
	swapImageRendering(puppeteer: PuppeteerLike): void;
}
export interface PipelineRuntimeOptions {
	/**
	 * NodeServiceContext (not the platform-neutral ServiceContext) — pipeline.ts
	 * uses `forSubsystem(name, levelKey)` to give each subsystem its own pino instance
	 * whose level follows the `levelKey` slot of the log-level table
	 * (`bindLogLevels` pushes it). The server runtime constructs the parent
	 * context once at boot.
	 */
	serviceCtx: NodeServiceContext;
	/** 数据根(`AppRuntime.dataRoot`):背景图资产与轮换游标住在它底下。 */
	dataRoot: string;
	/**
	 * 自带字体的读取口(`AppRuntime.loadFontFace`)。刻意由外面传进来而不是自建:
	 * 缓存里留的就是那条几十兆的 `@font-face`,建两个就在堆里存两遍。
	 */
	loadFontFace: (id: string) => Promise<string>;
	configStore: ConfigStore;
	historyStore: HistoryStore;
	creatorMemoryStore?: CreatorMemoryStore;
	usageStore?: AiUsageStore;
	subscriptionStore: SubscriptionStore;
	/**
	 * Display-cache source for uname/uavatar (history snapshot + source sub
	 * views). cachedProfile was externalized out of `Subscription`, so the
	 * config subs from subscriptionStore no longer carry it — read it here.
	 */
	subscriptionStateStore: SubscriptionStateStore;
	/** 订阅来源登记表(`AppRuntime.sourceRegistry`);来源由 `registerSource` 登进去。 */
	sources: SourceRegistry;
	/** 链接解析器登记表(`AppRuntime.linkResolvers`);来源经上下文登进去。 */
	linkResolvers: LinkResolverRegistry;
	/** AI 工具提供方登记表(`AppRuntime.aiToolProviders`);来源经上下文登进去。 */
	aiToolProviders: AiToolProviderRegistry;
	/** 来源报资料的收口(`AppRuntime.profileReports`):递给来源上下文的 `profiles` 选项。 */
	profileReports: Pick<ProfileReportHandler, "report">;
	/** 问题表(`AppRuntime.problems`):递给来源上下文当写口,问题通知器听它,订阅删了关于它的问题也在这清。 */
	problems: ProblemTable;
	bus: import("@bilibili-notify/internal").MessageBus;
	adapters: PlatformAdapterRegistry;
	/** 开发版的推送截流,原样递给派发器(出口咽喉那一处);生产不传。 */
	interceptSend?: SendInterceptHandler;
	/** 开发版的能力注入读口,原样递给派发器(盖在宿主的能力记忆之上);生产不传。 */
	injectedCapabilities?: (connectionId: string) => ConnectionCapabilities | undefined;
	/**
	 * Optional puppeteer adapter. When provided the pipeline spin up a shared
	 * {@link ImageRenderer} so live / dynamic cards render to JPEG instead of
	 * falling back to plain text. When null (no BN_CHROME_PATH), pushes go out
	 * as the pipeline' text-only fallback path.
	 */
	puppeteer?: PuppeteerLike | null;
	/**
	 * 推送免扰按哪一刻判。缺省真时钟;devtools 用它做「当作现在是 xx:xx」的单点覆盖,
	 * 原样交给 `PushRouter.quietHoursNow`。
	 */
	quietHoursNow?: () => Date;
	/**
	 * 拓展订阅的平台名,女仆查订阅那份视图用(ADR-0019 决策 64)。每次现取 —— 拓展装载器比推送链路
	 * 晚建起来,装卸也随时发生。取不到(没接 / 没装 / 开机途中)交 `undefined`,视图退拓展 id。
	 */
	extensionPlatformLabel?: (extensionId: string) => string | undefined;
	/** 拓展清单里平台对作品的叫法;与 {@link extensionPlatformLabel} 同源、同样现取。 */
	extensionPostNoun?: (extensionId: string) => string | undefined;
	/**
	 * 女仆读作品与统计的口(`ai/creator-stats.ts`,接线层造):统计仓、数据统计总开关、统计总览读口。
	 * 不给 = 女仆的作品 / 统计工具答「当前不可用」。
	 */
	creatorStats?: CreatorStatsReader;
	/**
	 * 出图器的「图库引用 → 可画的地址」解析口(`imageRefDataUrl(runtime.imageStore)`):作品卡里的配图、封面、
	 * 头像、正文小图标都是图库引用,出图前经它转成 data URL。不给 = 引用一律画占位(只测不画图的推送链路时)。
	 */
	resolveImageRef?: (ref: ImageRef) => Promise<string | undefined>;
	/**
	 * 图库引用 → 字节与类型(`runtime.imageStore.read`):AI 点评看只有图库引用的图(拓展作品)时,核心要量字节数
	 * (超 3 MiB 的跳过)再编成 data URL,所以不复用上面那个回拼好的串的 `resolveImageRef`。必给 —— 漏给是编译不过,不是悄悄不给 AI 看图。
	 */
	readImage: (ref: ImageRef) => Promise<{ bytes: Uint8Array; mime: string } | undefined>;
	/** 在播表(`runtime.liveTable`,ADR-0019 决策 57 / 64):场次引擎写它,女仆查直播状态也从它答。 */
	liveTable?: Pick<LiveTable, "get" | "list" | "replace" | "merge" | "remove">;
	/**
	 * 核心抓图的口(接线层给宿主自己的抓图口 `AppRuntime.imageFetcher`,不借任何集成的客户端):今天只有会员
	 * 上舰消息的自定义图经它抓进图库。必给 —— 漏给是编译不过,不是悄悄不出图。
	 */
	imageFetcher: Pick<ImageFetcher, "fetchImage">;
	/**
	 * 卡片皮肤(ADR-0014)的三口。由接线层从 `CardSkinStore` 接过来 —— pipeline 不认识
	 * 皮肤库,店也不认识推送链路,中间就这三个函数。缺省(没接)= 只有内置默认皮肤。
	 */
	cardSkins?: {
		/** 皮肤 id → 清单;取不到 → 渲染器回落默认皮肤。 */
		get: (id: string) => CardSkinManifest | undefined;
		/** 包内资产名 → data URL。 */
		asset: (skinId: string, name: string) => Promise<string | undefined>;
		/** 出图回落了。宿主负责去重与「怎么让主人看见」。 */
		onFallback: (info: { skinId: string; kind: CardKind; reason: string }) => void;
	};
}

export function createPipelineRuntime(opts: PipelineRuntimeOptions): PipelineRuntime {
	const log = opts.serviceCtx.logger;
	// 各子上下文只交「标签」与「跟哪一格」,等级表由 `bindLogLevels`(入口,配置读完之后)整张推、热更也在那边。
	// 一行日志是谁的代码打的就跟谁那一格:作品队列、拓展作品的接入、替拓展跑的直播场次与推送是核心的代码,跟 `core`;
	const initialGlobals = opts.configStore.getGlobals();
	const postsCtx = opts.serviceCtx.forSubsystem("posts", "core");
	const coreLiveCtx = opts.serviceCtx.forSubsystem("live", "core");
	/** 宿主调来源的串行闸:搜人与查直播状态共用,同一个来源一次只有一个调用在途。 */
	const sourceGates = createSourceGates();
	const fetchVideoViews = (identity: Identity, signal?: AbortSignal) =>
		fetchSourceVideoViews(
			{ sources: opts.sources, logger: log, gates: sourceGates },
			identity,
			signal,
		);
	const fetchProfile = (identity: Identity, signal?: AbortSignal) =>
		fetchSourceProfile(
			{ sources: opts.sources, logger: log, gates: sourceGates },
			identity,
			signal,
		);
	const searchCreators = (sourceKey: string, query: string) =>
		searchSourceCreators(
			{ sources: opts.sources, logger: log, gates: sourceGates },
			sourceKey,
			query,
		);
	/**
	 * 这个来源实现了 `fetchLiveStatus`(核心据此给它的每一场挂周期核对)。模块状态里「这个来源实现了直播吗」也问它:
	 * 声明了周期直播的拓展现在必须实现拉取式(登记订阅源时核,不合就加载失败),所以两问口径一致。
	 */
	const hasLiveStatus = (sourceKey: string): boolean =>
		opts.sources.get(sourceKey)?.fetchLiveStatus !== undefined;
	const aiCtx = opts.serviceCtx.forSubsystem("ai", "ai");
	const imageCtx = opts.serviceCtx.forSubsystem("image", "image");
	const globals = (): GlobalSettings => opts.configStore.getGlobals();
	/** 现存推送目标的 id(含停用的),每次现取:作品与直播总结的 AI 生成门共用,悬空的例外 id 不算数。 */
	const targetIds = (): string[] => opts.configStore.getTargets().map((t) => t.id);
	const sourceStatus = createSourceStatusReader({
		sources: opts.sources,
	});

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
			return {
				subscription,
				profile: opts.subscriptionStateStore.get(subscription.id)?.cachedProfile,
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

	const labelDeps = {
		sources: opts.sources,
		extensionPlatformLabel: opts.extensionPlatformLabel,
		extensionPostNoun: opts.extensionPostNoun,
	};

	const aiDeps: CommentaryDeps = {
		serviceCtx: aiCtx,
		globals,
		logger: log,
		subscriptionStore: opts.subscriptionStore,
		subscriptionStateStore: opts.subscriptionStateStore,
		sources: opts.sources,
		extensionPlatformLabel: opts.extensionPlatformLabel,
		extensionPostNoun: opts.extensionPostNoun,
		searchCreators,
		fetchProfile,
		liveTable: opts.liveTable,
		sourceStatus,
		...(opts.creatorStats ? { creatorStats: opts.creatorStats } : {}),
		aiToolProviders: opts.aiToolProviders,
		usageStore: opts.usageStore,
	};
	let commentary: CommentaryGenerator | null = createCommentary(aiDeps);

	// ---------- ImageRenderer (optional) ----------
	// Constructed when puppeteer is wired — at boot if chromePath was set, or at
	// runtime via enableImageRendering() when the operator auto-detects Chrome in
	// the dashboard (no restart). `cardStyle.enabled` is enforced inside
	// DynamicPoller via the `imageEnabled` config field; when false
	// the pipeline bypass the renderer and emit text-only payloads, so we keep the
	// instance alive rather than hot-swapping on the user toggling the switch.
	let imageRenderer: ImageRenderer | null = null;
	// 字体读取口由 runtime 建好传进来,**全进程只有那一个** —— 从前这儿自建一个、
	// 预览路由再自建一个,同一份几十兆的 `@font-face` 就在 512MB 的堆里存了两遍。
	// 热切换浏览器会重建渲染器,读取口跨重建复用,免得又从盘上搓一遍。
	const loadFontFace = opts.loadFontFace;

	const buildImageRenderer = (pup: PuppeteerLike): ImageRenderer => {
		return new ImageRenderer({
			serviceCtx: imageCtx,
			puppeteer: pup,
			config: {
				// 字体与背景图 2026-09-14 退役成皮肤旋钮:值住 `cardSkinKnobs`,由渲染器自己
				// 读盘解析(见 `skin/knob-assets.ts`)。这里不再喂那两样。
				cardSkinKnobs: globals().defaults.cardSkinKnobs,
			},
			resolveAsset: (id) => readCardBgDataUrl(opts.dataRoot, id),
			resolveFontFace: loadFontFace,
			// 卡上的时间按全局时区排;出卡那一刻现取,主人改了设置,后续的卡立刻跟上。
			timezone: () => globals().timezone,
			// 作品卡里的图库引用(配图 / 封面 / 头像 / 小图标)出图前经它转成可画的地址。
			resolveImageRef: opts.resolveImageRef,
			// 皮肤库那三口(接线层给);没给就是「只有内置默认皮肤」。
			resolveCardSkin: opts.cardSkins?.get,
			resolveCardSkinAsset: opts.cardSkins?.asset,
			onCardSkinFallback: opts.cardSkins?.onFallback,
		});
	};
	if (opts.puppeteer) {
		imageRenderer = buildImageRenderer(opts.puppeteer);
	}

	// ---------- 背景图轮换游标(每次推送轮换 + fs 持久化)----------
	// 游标按 `uid:kind` 独立,落盘 `<dataRoot>/runtime/card-bg-cursors.json`,重启续接不归零。
	// pick 在推送点(room-session / DynamicPoller)同步推进;脏标记驱动定时 flush,避免每
	// 推送写盘。注入给动态轮询与直播监听。
	const cursorFile = dataPath(opts.dataRoot, ...CARD_BG_CURSORS_FILE);
	const loadCursors = (): Record<string, number> => {
		try {
			const parsed: unknown = JSON.parse(readFileSync(cursorFile, "utf8"));
			return parsed && typeof parsed === "object" ? (parsed as Record<string, number>) : {};
		} catch {
			return {}; // 首次运行 / 文件缺失 / 损坏 → 从零开始
		}
	};
	const cardBgRotator: CardBgRotator = createCardBgRotator(loadCursors());
	const flushCursors = (): void => {
		if (!cardBgRotator.isDirty()) return;
		try {
			atomicWriteJsonSync(cursorFile, cardBgRotator.snapshot());
			cardBgRotator.clearDirty();
		} catch (e) {
			log.warn(
				logText("log.pipeline.cursorWriteFailed"),
				{ event: "pipeline.background_cursors_write_failed", path: cursorFile },
				e,
			);
		}
	};
	const cursorFlushTimer = setInterval(flushCursors, 30_000);
	cursorFlushTimer.unref?.();
	// 轮换前过滤盘上已不存在的资产(配置里的悬空引用):死条目不占游标位、不会渲染成
	// 原封面;全悬空返回 undefined → 推送点静态兜底。今天只剩直播封面在轮 —— 卡片背景图
	// 那条链 2026-09-20 删掉(背景图归皮肤的 `image` 旋钮)。
	const pickExistingCardBg = makeExistingCardBgPicker(opts.dataRoot, cardBgRotator.pick);

	// ---------- 作品来源 ----------
	// 来源只管生产(B 站的是动态轮询:拉 feed、判新、翻译、抓图),作品经来源上下文交给核心入口 `postQueue`;
	// 过滤、出卡、点评、推送、图集都在核心里。来源由 `registerSource` 登记并启动(调它的是 `compose.ts`)。
	// 出图连续失败「只提醒一次」的计数(ADR-0019 决策 66):B 站动态与拓展作品用的是同一个渲染器,
	// **全进程一份**,两条路各记各的话同一次故障会各提醒一遍。
	const cardFailures = createCardFailureTracker();

	// 卡上的主播头像:订阅 id → 订阅资料里的头像引用。**每次出卡现读**,所以资料之后补上 / 换掉的头像不用重启就跟上。
	const profileAvatarOf = (subscriptionId: string): ImageRef | undefined =>
		opts.subscriptionStateStore.get(subscriptionId)?.cachedProfile?.avatar;

	const creatorMemoryStore = opts.creatorMemoryStore;
	// 与热更新共用已应用的全局快照。getGlobals() 深拷贝整份配置，读图、读记忆等回问不必重复拷贝。
	let appliedGlobals = initialGlobals;
	const postQueue = createPostQueue({
		logger: postsCtx.logger,
		bus: opts.bus,
		serviceCtx: opts.serviceCtx,
		deps: {
			logger: postsCtx.logger,
			...makePostSettingsReader({
				subscription: (id) => opts.subscriptionStore.findById(id),
				globals,
				defaultPostEnabled: () => appliedGlobals.defaults.features.post,
				// 「来源还在跑吗」:登记表里有它。拓展停止时撤销登记,还在队列里的作品不再补推。
				sourceRunning: (sub) => sourceStatus.running(subscriptionIdentityOf(sub).sourceKey),
				postTemplates: (sub) => opts.sources.get(sub.identity.sourceKey)?.descriptor.postTemplates,
				targetIds,
			}),
			// 渲染器与 AI 会被热换:**必须是读外层 let 的闭包**,按值传就是「开机时没有浏览器,之后一直没有卡片」而门禁全绿。
			image: () => imageRenderer ?? undefined,
			ai: () => commentary ?? undefined,
			cardFailures,
			avatar: profileAvatarOf,
			readImage: opts.readImage,
			push: (subscriptionId, anchors) => boundPostPush(push, subscriptionId)(anchors),
			recordFiltered: recordFilteredPost,
			// 语义过滤独立于 ai.enabled：每次按最新全局 ai.jev 现取配置并调 Jev 接口。
			semanticFilter: async (text, rules) => {
				const res = await evaluateJevRules(resolveJevService(globals().ai.jev), { text, rules });
				if (!res.ok) return res;
				const matched = res.results.find((r) => r.matched);
				return ok({
					blocked: res.blocked,
					...(matched ? { matchedRule: matched.rule, score: matched.score } : {}),
				});
			},
			// 出图失败的提醒只剩这一路推送链路错误(`MasterNotifier` 私聊一条 + 面板红条)。
			// 单列一个来源:主人私聊的 60 秒节流按来源算,与别的推送链路错误共用一个的话,
			// 一边刚报过,另一边这次出图失败的告警就被吞了。B 站与拓展两条路共用这一个。
			emitPipelineError: (message) =>
				opts.bus.emit("pipeline-error", { source: "post-delivery", message }),
			...(creatorMemoryStore
				? {
						readCreatorMemory: (identity) => creatorMemoryStore.get(identity),
						recordPostComment: (identity, entry) =>
							creatorMemoryStore.recordComment(identity, entry),
						applyCreatorMemoryOp: async (identity, op) => {
							if (op.action === "add") {
								const res = await creatorMemoryStore.addMemory(identity, {
									content: op.content,
									source: "comment",
								});
								if (!res.ok) return res;
								return ok({
									message: res.deduplicated
										? CREATOR_MEMORY_TOOL_TEXTS.savedDeduplicated(res.item.id, res.item.content)
										: CREATOR_MEMORY_TOOL_TEXTS.savedNew(res.item.id, res.item.content),
								});
							}
							if (op.action === "update") {
								const res = await creatorMemoryStore.updateMemory(identity, op.id, {
									content: op.content,
								});
								if (!res.ok) return res;
								return ok({
									message: CREATOR_MEMORY_TOOL_TEXTS.updated(res.item.id, res.item.content),
								});
							}
							const res = await creatorMemoryStore.deleteMemory(identity, op.id);
							if (!res.ok) return res;
							return ok({ message: CREATOR_MEMORY_TOOL_TEXTS.deleted(op.id) });
						},
					}
				: {}),
		},
	});

	// 登记过的内置来源的撤销把手(`registerSource`);关停时先于作品入口收。
	const sourceRegistrations: Disposable[] = [];
	// 每个把手撤登记之后的收尾(等来源 `stop()` 落定、收上下文)。拓展收摊时自己先撤、把手同步返回而收尾还在路上,
	// 这时它已不在 `sourceRegistrations` 里,关停靠这一份才等得到它。永不拒。
	const sourceClosings = new Set<Promise<void>>();

	// ---------- Bus wiring ----------
	const handles: Disposable[] = [postQueue];

	// 订阅来源的直播(ADR-0019 决策 57 / 58 / 61 / 67):场次(开播 / 下播、断流接续)由 `liveSessions` 算一份,
	// 推送吃它(ADR-0020 决策 6);开播 / 下播卡由事件触发,周期「正在直播」、重启补推由推送那头的小计时器管;
	// 推什么、怎么推与 B 站同一份(直播装配、文案渲染、按 UP 折好的设置、特性键映射)。最新状态从在播表取,
	// 出卡的渲染器现取(热换、关了出图时不出卡)。
	const liveTable = opts.liveTable;
	const live = liveTable
		? createLiveRuntime({
				bus: opts.bus,
				serviceCtx: coreLiveCtx,
				table: liveTable,
				subscriptionStore: opts.subscriptionStore,
				subscriptionStateStore: opts.subscriptionStateStore,
				sources: opts.sources,
				sourceGates,
				hasLiveStatus,
				sourceStatus,
				labelDeps,
				globals,
				targetIds,
				commentary,
				imageRenderer: () => imageRenderer,
				pickExistingCardBg,
				imageFetcher: opts.imageFetcher,
				readImage: opts.readImage,
				sendFor: (id) => boundLivePush(push, id),
				...(creatorMemoryStore
					? { readCreatorMemory: (identity) => creatorMemoryStore.get(identity) }
					: {}),
			})
		: undefined;
	if (live) handles.push(live);

	// 订阅删了:关于它的问题跟着清(宿主在清,不补「已恢复」)。表是总线的消费者,不是转发器 ——
	// `problems-changed` 不会再翻回 `subscription-changed`。
	handles.push(
		opts.bus.on("subscription-changed", ({ ops }) => {
			for (const op of ops) {
				if (op.kind === "remove") opts.problems.clearSubscription(op.sub.id);
			}
		}),
	);
	// ---------- Connection probe ----------
	// 后台连通探测与结果回写住 `push/connection-probe-engine.ts`;这里只接线。
	// 写回登记进 track:关停等这笔写交进 config 写道。
	const connectionProbe = createConnectionProbeEngine({
		getConnections: () => opts.configStore.getConnections(),
		getConnection: (id) => opts.configStore.getConnection(id),
		dispatcher,
		recordProbeState: (id, state) => opts.configStore.recordConnectionProbeState(id, state),
		problems: opts.problems,
		masterConnectionId: () => masterTarget()?.connectionId,
		adapterOf: (adapterKey) => opts.adapters.list().find((a) => a.adapterKey === adapterKey),
		serviceCtx: opts.serviceCtx,
		logger: log,
	});

	// 链接卡(群里贴链接自动出的那张)的呈现与开关。呈现就是全局那套皮肤。做成随
	// config-changed 刷新的快照 ——
	// 群里每句带链接的话都要读开关,而 `globals()` 是整份深拷贝,不该按条付这个钱。
	const linkCardViewOf = (g: GlobalSettings) => ({
		settings: g.linkPreview,
		// 链接卡没有 UP 可言,吃的就是全局那套皮肤(与推送动态卡在没有 per-UP 覆盖时同源)。
		cardSkin: g.defaults.cardSkin,
		postMaxLines: g.defaults.cards.postMaxLines,
	});
	let linkCard = linkCardViewOf(initialGlobals);
	// 逐群答案从默认行 + 例外 + 目标表 + 连接表算出来,三者任一变了都重算(见接口上的说明)。
	const linkPoliciesOf = () =>
		resolveLinkPreviewPolicies({
			settings: linkCard.settings,
			targets: opts.configStore.getTargets(),
			connections: opts.configStore.getConnections(),
		});
	let linkPolicies = linkPoliciesOf();

	handles.push(
		opts.bus.on("config-changed", ({ scope }) => {
			if (scope === "connections" || scope === "targets") targetTests.prune();
			if (scope === "connections") {
				linkPolicies = linkPoliciesOf();
				// 有状态 adapter(OneBot ws / ws-reverse)自己订了这一档、自己对账(登记即 `start(ctx)`,
				// 见 `push/builtin-adapters.ts`),推送链路不替它们对账。
				//
				// 刻意不在这里触发连接探测:probe 经 recordConnectionProbeState 写回
				// probeState 会再 emit config-changed:connections → 死循环。adapter
				// 连通状态由 connectionProbe 的定时轮询刷新(或用户点"测试"立即刷)。
				// 只做设置合不合法的记账(不探测、不写盘,同一句不重复报),新填的设置不用等下一轮。
				connectionProbe.checkSettings();
				return;
			}
			if (scope === "globals" || scope === "targets") {
				// targets 也可能影响 master 解析(被引用的 target 删了 / 改了元数据)。
				// 单独一行先 push,避免后续 globals-only 路径未执行时漏掉。
				push.setMaster(masterTarget() ?? null);
				if (scope === "targets") {
					linkPolicies = linkPoliciesOf();
					return;
				}
			}
			if (scope === "globals") {
				const g = globals();
				const prev = appliedGlobals;
				appliedGlobals = g;
				if (prev.defaults.features.post !== g.defaults.features.post)
					postQueue.refreshSubscriptions();
				linkCard = linkCardViewOf(g);
				linkPolicies = linkPoliciesOf();
				// 只热更本次真正改了的 section,避免编辑一个模块扇出到其它模块。
				//
				// `eq` 用 JSON.stringify 比较,**键序敏感** —— 它依赖「globals 永远是 zod
				// parse 的规范形态」这一不变式。该不变式由 ConfigStore 保证:写路径的
				// `parsed.data` 天然规范,而 `hydrateSecrets()` 往内存里注水 apiKey 后会
				// 重新 parse 一次把键序归位(它曾经不这么做,导致重启后第一次改**任何**字段
				// 都把 ai 误判成变了 → 白白热重载 AI)。往 globals 里塞键的新代码
				// 必须维持这个不变式,否则这里会静默产生假阳性。
				const eq = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
				// 内置人格的内容跟着语言走:只换语言(ai 没动)常驻生成器也要换成新语言的人格。
				const aiChanged =
					!eq(prev.ai, g.ai) || textSettingsOf(prev).locale !== textSettingsOf(g).locale;
				const cardStyleChanged = !eq(prev.defaults.cards, g.defaults.cards);
				// 旋钮拧一格与换皮肤同一档:出图立刻变个样。只喂渲染器的 config(旋钮不
				// 参与 per-sub 快照 —— 它按皮肤 id 存,全局一份)。
				const skinKnobsChanged = !eq(prev.defaults.cardSkinKnobs, g.defaults.cardSkinKnobs);

				// 日志等级(`logging.level` / `logging.levels`)不在这里推:由入口的 `bindLogLevels` 整张推。
				// 粉丝轮询的 cron 是顶层的 `profileRefreshCron`,同样不在这里。
				// B 站那两格(cron / 健康检查间隔)在 B 站自己的设置里:cron 由 B 站来源自己听,健康检查间隔由登录系统(`bilibili/auth/`)自己听。
				// ImageRenderer 热更(仅在已构造时有意义)。配色 / 字体 / 数据区显示项都已经
				// 退役成皮肤旋钮,这里只剩旋钮那一份要送下去。
				if ((cardStyleChanged || skinKnobsChanged) && imageRenderer) {
					imageRenderer.updateConfig({
						cardSkinKnobs: g.defaults.cardSkinKnobs,
					});
				}
				if (aiChanged) {
					commentary = reloadCommentary(commentary, aiDeps);
					live?.setCommentary(commentary);
				}
				// 作品来源的名单(全局作品开关一翻要重算)不在这里:来源上下文自己听 `config-changed` 的 globals 一档
				// (`subscriptions/source-context.ts`),名单每次现算,来源自己对比。
				// 作品设置(模板 / 版式 / 皮肤 / 图集 / 过滤……)核心每条作品现折,改了立即生效,也不经这里。
			}
		}),
	);

	// ---------- Disposal ----------
	// 关停钩子(下方 onDispose(dispose))与测试都会调到 dispose:幂等守卫,避免对各运行时部件
	// .stop()/.dispose() 二次调用与重复 warn 噪音,再调交回同一个 promise。
	let disposed = false;
	let disposing: Promise<void> | undefined;
	const dispose = async (): Promise<void> => {
		if (disposing) return disposing;
		disposing = closeAll();
		return disposing;
	};
	const closeAll = async (): Promise<void> => {
		disposed = true;
		connectionProbe.dispose();
		clearInterval(cursorFlushTimer);
		flushCursors(); // 关停前把未落盘的游标推进写一次,重启续接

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
		for (const h of handles.splice(0)) {
			try {
				h.dispose();
			} catch {
				// best-effort
			}
		}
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
	};
	opts.serviceCtx.onDispose(dispose, "stop");
	return {
		targetTests,
		registerSource: async (entry) => {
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
				defaults: () => globals().defaults,
				bus: opts.bus,
				enqueue: (event) => {
					if (!revoked) postQueue.enqueue(event);
				},
				// 没接拓展订阅的直播(没有场次引擎)时来源报直播是接线漏了:丢弃并记 error,不静默吞。
				liveSignals: (signal) => {
					if (!live) {
						coreLiveCtx.logger.error(logText("log.pipeline.liveSignalDropped"), {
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
						coreLiveCtx.logger.error(logText("log.pipeline.liveInteractionDropped"), {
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
		},
		fallbackCreatorName: (identity) =>
			displayNameOf(
				{
					profileName: opts.subscriptionStore
						.listByIdentity(identity)
						.map((sub) => opts.subscriptionStateStore.get(sub.id)?.cachedProfile?.name)
						.find((name) => name !== undefined && name.trim() !== ""),
				},
				subscriptionIdentityLabelOf(identity, labelDeps),
			),
		push,
		muteState,
		fetchProfile,
		fetchVideoViews,
		searchCreators,
		usageStore: opts.usageStore,
		// getter,理由同下面的 `imageRenderer` —— 这也是个会被热重载重新赋值的 let。
		// 写成普通属性的话它就是**启动那一刻的值拷贝**:没配 AI 起的服务永远是 null,
		// 主人在设置页补上 apiKey 后热重载确实把实例建起来了,可读这个字段的聊天路由还是拿到 null,
		// 于是「保存成功却照样报『还没填齐』,重启才好」。反向亦然:撤掉密钥后它会
		// 攥着已 stop 的旧实例继续答话。
		get commentary() {
			return commentary;
		},
		setCommentary(next) {
			commentary = next;
			live?.setCommentary(next);
		},
		setImageRenderer(next) {
			imageRenderer = next;
		},
		// getter:`imageRenderer` 是个会被热切换重新赋值的 let,取值必须每次现读。
		get imageRenderer() {
			return imageRenderer;
		},
		viewerChatStats: () => live?.viewerChatStats() ?? { subscriptions: 0, words: 0, senders: 0 },
		liveSession: (subscriptionId: string) => live?.session(subscriptionId),
		tickLiveSessionNow: (subscriptionId: string) =>
			live?.tickNow(subscriptionId) ?? Promise.resolve(false),
		extensionPlatformLabel: (extensionId: string) => opts.extensionPlatformLabel?.(extensionId),
		extensionPostNoun: (extensionId: string) => opts.extensionPostNoun?.(extensionId),
		probeConnection: (connectionId: string) =>
			connectionProbe.probe(connectionId, { manual: true }),
		connectionCapabilities: (connectionId: string) =>
			dispatcher.connectionCapabilities(connectionId),
		fetchTargetStatus: dispatcher.fetchTargetStatus,
		fetchTargetAvatar: dispatcher.fetchTargetAvatar,
		probeConnectionCapabilities: (connectionId: string) =>
			dispatcher.probeConnectionCapabilities(connectionId),
		listAddressCandidates: (connectionId, scope, signal) =>
			dispatcher.listAddressCandidates(connectionId, scope, signal),
		sendToAddress: (connectionId, session, payload) =>
			dispatcher.sendToAddress(connectionId, session, payload),
		linkPreview: () => linkCard.settings,
		linkPolicyFor: (key: string) => linkPolicies.policyFor(key),
		linkCardPresentation: () => ({
			cardSkin: linkCard.cardSkin,
			...(linkCard.postMaxLines === undefined ? {} : { postMaxLines: linkCard.postMaxLines }),
		}),
		getModuleState: (): ModuleState => {
			const g = globals();
			// "live ready" = 至少一条启用的订阅会开直播间监听,且它的来源实现了直播:问的是 internal 里那份唯一判定
			// (只看折好的开关与特别关注名单,不看有没有推送目标;特别关注要「开关 ∧ 名单上有人带它」;ADR-0027 决策 1)。
			const liveReady = opts.subscriptionStore.list().some(
				(sub) =>
					sub.enabled &&
					needsLiveMonitor({
						features: resolve(sub, g.defaults).features,
						specialViewers: sub.specialViewers,
					}) &&
					hasLiveStatus(subscriptionIdentityOf(sub).sourceKey),
			);
			return {
				dynamic: true,
				live: liveReady,
				image: imageRenderer !== null && g.defaults.cards.enabled,
				ai: commentary !== null && g.ai.enabled,
			};
		},
		enableImageRendering: (pup: PuppeteerLike): boolean => {
			if (imageRenderer) return false; // 幂等:已启用,不重复构造浏览器
			imageRenderer = buildImageRenderer(pup);
			return true;
		},
		// 热切换浏览器来源(dashboard 改 chromePath / chromeEndpoint):无条件重建
		// renderer 并重新注入动态轮询与直播监听。旧 adapter 的 dispose 由调用方(cards 路由)
		// 负责 —— 推送链路各层不持有 adapter,只消费 renderer。
		swapImageRendering: (pup: PuppeteerLike): void => {
			imageRenderer = buildImageRenderer(pup);
		},
		dispose,
	};
}
