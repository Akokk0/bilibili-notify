import type { RestartAbility } from "@bilibili-notify/contract";
import { isExtensionEnabled, subscriptionIdentityOf } from "@bilibili-notify/internal";
import { createCreatorStatsReader } from "../ai/creator-stats.js";
import { createAiUsageStore } from "../ai/usage-store.js";
import { type CreateAppOptions, createCardSkinStore } from "../app.js";
import { readCardSkinAssetDataUrl } from "../card-skins/asset-url.js";
import { createCardSkinFallbackLog } from "../card-skins/fallbacks.js";
import { type BuiltinIntegrations, BUILTIN_INTEGRATION_KEYS } from "../compose.js";
import { manifestSourceDescriptor } from "../extensions/extension-source.js";
import {
	type LoadExtensionsOptions,
	EXTENSION_MAX_LOAD_FAILURES,
	entryIdentity,
	type LoadedExtensions,
	loadExtensions,
} from "../extensions/loader.js";
import type { Marketplace } from "../extensions/marketplace.js";
import { createExtensionMounts } from "../extensions/mount.js";
import {
	type ReportDiscrepancyTable,
	createReportDiscrepancyTable,
} from "../extensions/report-discrepancies.js";
import { createExtensionUpgrades } from "../extensions/upgrade.js";
import { logText } from "../i18n/index.js";
import { imageRefDataUrl } from "../images/image-data-url.js";
import { createStatsOverview } from "../routes/stats.js";
import type { AppRuntime } from "./bootstrap.js";
import {
	type PipelineRuntime,
	type PipelineRuntimeOptions,
	createPipelineRuntime,
} from "./pipeline.js";

interface BuiltinPipelineOptions extends Pick<
	PipelineRuntimeOptions,
	"subscriptionStore" | "puppeteer" | "quietHoursNow" | "interceptSend" | "injectedCapabilities"
> {
	builtins: BuiltinIntegrations;
	extensions: () => LoadedExtensions | undefined;
}

/** 适配器先于推送链路登记，内置来源随后启动。stop 阶段按相反顺序关闭。 */
export async function startBuiltinPipeline(
	runtime: AppRuntime,
	{ builtins, extensions, ...inputs }: BuiltinPipelineOptions,
) {
	const log = runtime.serviceCtx.logger;
	// 预览和推送共用同一份索引。ensureReady 还会记住首次加载，避免首个预览请求清空并重建索引。
	const skins = createCardSkinStore(runtime.dataRoot);
	await skins.ensureReady();
	for (const w of skins.warnings()) log.warn(logText("log.skin.indexWarning"), { diagnostic: w });
	const cardSkinFallbacks = createCardSkinFallbackLog({ logger: log });

	// 拓展详情页的「上报出入」(ADR-0019 决策 60):ctx 那个出口与拓展直播的计时器(周期推送跳过的那一轮,
	// 决策 61)写进来,拓展列表那一口读出去。只在内存。记了新的 → bus → WS `state` 频道 → 面板让拓展表
	// 失效(按拓展合并过)。建在推送链路之前:推送链路里的计时器也往里记。
	const reportDiscrepancies = createReportDiscrepancyTable({
		onChanged: (id) =>
			runtime.bus.emit("extension-report-discrepancies-changed", { extensionId: id }),
	});
	runtime.serviceCtx.onDispose(() => reportDiscrepancies.dispose(), "stop");

	// 内置适配器登记即启动 —— 就在 `createPipelineRuntime` 之前,登记时就启动，不等推送链路创建。
	// 关停钩子也登记在推送链路之前:同一段里后登记的先跑,推送链路先收、适配器后停。
	const builtinAdapters = await builtins.registerAdapters();
	runtime.serviceCtx.onDispose(() => builtinAdapters.dispose(), "stop");

	const usageStore = createAiUsageStore({ dataRoot: runtime.dataRoot, logger: log });
	runtime.serviceCtx.onDispose(() => usageStore.close(), "flush");
	// 面板、定时锐评和女仆查统计共用这份缓存，先建好再交给推送链路。
	const statsOverview = createStatsOverview({ runtime, store: runtime.configStore });
	const entryOf = (id: string) =>
		extensions()
			?.list()
			.find((one) => one.id === id);
	const pipeline = createPipelineRuntime({
		serviceCtx: runtime.serviceCtx,
		dataRoot: runtime.dataRoot,
		// 全进程唯一那个字体读取口 —— 预览路由经 RouteDeps.runtime 取的是同一个。
		loadFontFace: runtime.loadFontFace,
		...inputs,
		// 女仆读作品与统计的口:统计仓、总开关(缓存读口)、统计总览读口(同面板、锐评的那一个)。
		creatorStats: createCreatorStatsReader({
			store: runtime.statsStore,
			isEnabled: runtime.isStatsEnabled,
			timezone: () => runtime.configStore.getGlobals().timezone,
			overview: (days, tzOffsetMin) => statsOverview(days, tzOffsetMin),
		}),
		// 女仆查订阅时拓展订阅的平台名(ADR-0019 决策 64):清单里订阅源的叫法 → 拓展名。装载器比
		// 推送链路晚一步建起来,所以现取;取不到就交 undefined,视图退拓展 id(同面板,决策 10)。
		extensionPlatformLabel: (id) => {
			const entry = entryOf(id);
			if (!entry) return undefined;
			const descriptor = entry.manifest && manifestSourceDescriptor(entry.manifest);
			return descriptor?.label ?? entryIdentity(entry)?.name;
		},
		extensionPostNoun: (id) => {
			const entry = entryOf(id);
			return entry?.manifest && manifestSourceDescriptor(entry.manifest)?.postNoun;
		},
		// 来源经 `ctx.reportProfile` 报的资料的收口(递给来源上下文的 `profiles`)。
		profileReports: runtime.profileReports,
		// 核心抓会员自定义图走宿主自己的抓图口(BN 自己的请求客户端,不借 B 站集成的)。
		imageFetcher: runtime.imageFetcher,
		keepProfileImage: (ref) => runtime.profileImages.keep(ref),
		resolveImageRef: imageRefDataUrl(runtime.imageStore),
		// AI 点评看只有图库引用的图(拓展作品)时核心要量字节数,读口回字节与类型。
		readImage: (ref) => runtime.imageStore.read(ref),
		// 拓展直播的最新状态与女仆查直播状态(ADR-0019 决策 57 / 64)都从在播表取。
		liveTable: runtime.liveTable,
		configStore: runtime.configStore,
		historyStore: runtime.historyStore,
		creatorMemoryStore: runtime.creatorMemoryStore,
		usageStore,

		subscriptionStateStore: runtime.subscriptionStateStore,
		bus: runtime.bus,
		adapters: runtime.adapterRegistry,
		cardSkins: {
			get: (id) => skins.get(id) ?? undefined,
			asset: (skinId, name) => readCardSkinAssetDataUrl(skins, skinId, name),
			onFallback: (info) => cardSkinFallbacks.record(info),
		},
		sources: runtime.sourceRegistry,
		linkResolvers: runtime.linkResolvers,
		aiToolProviders: runtime.aiToolProviders,
		problems: runtime.problems,
	});
	// 内置来源(B 站)由 `compose.ts` 造并登记,登记即 start;关停时推送链路自己先停它再关作品入口。
	await builtins.registerSources(pipeline);
	runtime.attachPipeline(pipeline);

	return {
		pipeline,
		statsOverview,
		reportDiscrepancies,
		cardSkins: {
			store: skins,
			fallbacks: () => cardSkinFallbacks.list(),
			clearFallbacks: () => cardSkinFallbacks.clear(),
		},
	};
}

interface StartExtensionsOptions extends Pick<
	LoadExtensionsOptions,
	| "root"
	| "hostVersion"
	| "launchLoginBrowser"
	| "developmentEntry"
	| "attachDevtools"
	| "timezoneReader"
	| "locale"
	| "onConnectionsChanged"
	| "inbound"
> {
	pipeline: PipelineRuntime;
	reportDiscrepancies: ReportDiscrepancyTable;
	marketplace: Marketplace;
	restartAbility: () => RestartAbility;
}

/** 装载器、面板安装入口和 WS 共用同一批拓展，热装卸不更换装载器。 */
export async function startExtensions(
	runtime: AppRuntime,
	{ pipeline, reportDiscrepancies, marketplace, restartAbility, ...inputs }: StartExtensionsOptions,
) {
	const log = runtime.serviceCtx.logger;
	const extensionMounts = createExtensionMounts({ logger: log });
	const extensionUpgrades = createExtensionUpgrades();
	const extensions = await loadExtensions({
		...inputs,
		createImageFetcher: runtime.createImageFetcher,
		reservedIntegrationKeys: BUILTIN_INTEGRATION_KEYS,
		host: runtime.serviceCtx,
		// 每个拓展的日志:标签是它的 id、等级跟设置里 `logging.levels.<id>` 那一格(没写跟总等级)。
		loggerOf: (id) => runtime.serviceCtx.forSubsystem(id, id).logger,
		// 每个拓展装载前按 id 开自己的 state / secrets 存储,收摊后关。
		integrationStore: runtime.integrationStore,
		// 拓展经 `ctx.fetchImage` / `ctx.storeImage` 存的图记在图库「集成在途」那一家名下。
		transitImages: runtime.transitImages,
		// 拓展报的问题记在它的 id 名下(收摊时清)。
		problems: runtime.problems,
		mounts: extensionMounts,
		// 现读配置:开关是主人在面板上按的,不是开机那一刻的快照。
		isEnabled: (id) => isExtensionEnabled(runtime.configStore.getGlobals(), id),
		maxFailures: EXTENSION_MAX_LOAD_FAILURES,
		adapters: runtime.adapterRegistry,
		connections: () => runtime.configStore.getConnections(),
		connection: (connectionId) => runtime.configStore.getConnection(connectionId),
		// 拓展的订阅源(第 3 版)登进来源登记表:登记即 `start`,异步;作者名缺了按资料名 → 身份标签补。
		registerSource: (entry) => pipeline.registerSource(entry),
		fallbackCreatorName: (identity) => pipeline.fallbackCreatorName(identity),
		images: runtime.imageStore,
		// 「上报出入」的关联栏:按来源身份取全部订阅 id,停用的也算。
		subscriptionIdsOf: (identity) =>
			runtime.configStore
				.getSubscriptions()
				.filter((sub) => {
					const found = subscriptionIdentityOf(sub);
					return found.sourceKey === identity.sourceKey && found.externalId === identity.externalId;
				})
				.map((sub) => sub.id),
		// 丢格与整条拒(决策 60)。ctx 已经记过日志;叫面板重取的那一声由记录自己发。
		onReportDiscrepancy: (discrepancy) => reportDiscrepancies.record(discrepancy),
		// 拓展自己那份设置住它自己的文件(`config/settings/extensions/<id>.json`);是不是自己这一份动了由 ctx
		// 比内容判 —— 改动那一档(`integration-settings`)是各集成共用的。
		settings: (id) => runtime.configStore.getExtensionSettings(id),
		// 设置文件不是合法 JSON 的拓展只停它自己;原因在仓里,重存才清。
		settingsIssue: (id) => runtime.configStore.extensionSettingsIssue(id),
		onSettingsChanged: (fn) =>
			runtime.bus.on("config-changed", ({ scope }) => {
				if (scope === "integration-settings") fn();
			}),
		// 拓展喊「面板数据变了」→ bus → WS `state` 频道 → 面板按 id 失效缓存(不用切页)。
		onStatusChanged: (id) => runtime.bus.emit("extension-status-changed", { extensionId: id }),
		// 拓展不在跑了(停用 / 卸载 / 换代码 / 加载失败 / 关机)→ bus;替它记着的在播状态据此作废
		// (ADR-0019 决策 61),在播表从那里接。
		onStopped: (id) => runtime.bus.emit("extension-stopped", { extensionId: id }),
		upgrades: extensionUpgrades,
	});
	// 先登记装载器的清理，再处理清单和开关。stop 段倒序执行，会先撤掉监听。
	runtime.serviceCtx.onDispose(() => extensions.dispose(), "stop");
	// 起来的那些装载器自己记过了(版本、代码指纹、软链落点,热装与换代码同一句);这里只把
	// 开机时没起来的说出来。
	for (const entry of extensions.list()) {
		if (entry.state !== "running" && entry.state !== "disabled")
			log.warn(logText("log.host.extensionNotLoaded"), {
				extensionId: entry.id,
				state: entry.state,
				detail: entry.detail,
			});
	}

	// 拨开关即热装卸(决策 10)。`sync()` 自己吞异常、自己排队,这里只负责把「全局配置
	// 动过了」转过去 —— 它认的是开关**变没变**,别的全局设置存一百次也不会惊动拓展。
	const changes = runtime.bus.on("config-changed", ({ scope }) => {
		// 装卸拓展落盘、起停它的定时器:登记进 track,关停等这一趟装卸做完。
		if (scope === "globals") {
			runtime.serviceCtx.track(
				extensions.sync().catch((err) => {
					log.warn(logText("log.host.extensionsSyncFailed"), { error: err });
				}),
			);
		}
	});

	runtime.serviceCtx.onDispose(() => changes.dispose(), "stop");
	const routes: NonNullable<CreateAppOptions["extensions"]> = {
		mounts: extensionMounts,
		loaded: () => extensions.list(),
		status: (id) => extensions.status(id),
		runAction: (id, name) => extensions.runAction(id, name),
		settingsSchemas: (id) => extensions.settingsSchemas(id),
		reportDiscrepancies,
		swap: (id) => extensions.swap(id),
		settle: () => extensions.sync(),
		install: {
			root: inputs.root,
			integrationStore: runtime.integrationStore,
			changeDisk: (write) => extensions.changeDisk(write),
			restartAbility,
		},
		marketplace,
	};
	return { extensions, routes, upgrades: extensionUpgrades };
}
