import type { SubscriptionStore } from "@bilibili-notify/subscription";
import { startHistoryRetention } from "../history/retention.js";
import { logText } from "../i18n/index.js";
import { startLogRetention } from "../logs/retention.js";
import { startStatsCompaction } from "../stats/compaction.js";
import type { AppRuntime } from "./bootstrap.js";
import { resolveExpectedParent, startParentWatch } from "./parent-watch.js";
import type { PipelineRuntime } from "./pipeline.js";
import { browserSubtreeRss } from "./process-tree.js";
import { startProfileRefresh } from "./profile-refresh.js";
import type { PuppeteerAdapter } from "./puppeteer.js";
import { type ResourceReaders, startResourceMonitor } from "./resource-monitor.js";
import { startVideoViewsRefresh } from "./video-views-refresh.js";

interface BackgroundServicesOptions {
	pipeline: PipelineRuntime;
	subStore: SubscriptionStore;
	browser: () => PuppeteerAdapter | null;
	parentPid?: string;
	memoryUsage?: ResourceReaders["memoryUsage"];
}

/** 在内置来源就绪后启动采样、保留策略与资料刷新，所有定时任务由同一个服务上下文收尾。 */
export function startBackgroundServices(
	runtime: AppRuntime,
	{ pipeline, subStore, browser, parentPid, memoryUsage }: BackgroundServicesOptions,
) {
	const log = runtime.serviceCtx.logger;
	// 资源采样:概览页「系统资源」卡的数据源,也是内存自检那行日志的出处。
	// 挂在 pipeline 之后,好把弹幕收集器的规模一起报出来 —— 那是直播一侧唯一
	// 一处随「弹幕量 × 在播时长」无界增长的结构,堆涨时第一个该看它。
	const resourceMonitor = startResourceMonitor({
		serviceCtx: runtime.serviceCtx,
		// 开发版才有:堆读数可被 devtools 换掉,占比 / warn / 曲线全照真的算一遍。
		readers: memoryUsage ? { memoryUsage } : undefined,
		// 浏览器那一行:`puppeteer` 是可换的(系统页改 chrome 来源会热换一个新适配器),
		// 所以每次现问那个变量,别把当下这一个捕进闭包。
		browser: {
			info: () => browser()?.browserProcess() ?? { state: "none", pid: null },
			subtreeRss: (pid) => browserSubtreeRss(pid),
		},
		// 每 tick 现问,系统页拨一下开关立刻生效,不用重启也不用另接 config-changed。
		memoryLogEnabled: () => runtime.configStore.getGlobals().logging.memoryLog.enabled,
		probes: [
			() => {
				const { subscriptions, words, senders } = pipeline.viewerChatStats();
				return { viewerSubscriptions: subscriptions, viewerWords: words, viewerSenders: senders };
			},
		],
	});

	// 孤儿自检:只有桌面版 launcher 会传 BN_PARENT_PID,Docker / 直接跑都不受影响。
	// launcher 被强杀时不会带走我们,不自己盯着就会变成占着数据目录的孤儿。
	const expectedParent = resolveExpectedParent(parentPid);
	if (expectedParent !== null) {
		startParentWatch({
			expectedParent,
			onOrphaned: () => {
				log.warn(logText("log.host.launcherGone"), {
					event: "host.launcher_gone",
					parentPid: expectedParent,
				});
				// 走 SIGTERM 而不是直接 exit —— 复用已装好的优雅关停路径,
				// 别在这里另起一条收尾逻辑。
				process.kill(process.pid, "SIGTERM");
			},
			schedule: (fn, ms) => {
				runtime.serviceCtx.setInterval(fn, ms);
			},
		});
	}

	// Daily retention pass for history jsonl files.
	startHistoryRetention({
		serviceCtx: runtime.serviceCtx,
		store: runtime.configStore,
		dataRoot: runtime.dataRoot,
		images: runtime.imageStore,
		logger: log,
	});

	// 统计的压缩(粉丝样本与「在记」的账):开机一次、之后每 6 小时一次(ADR-0027 决策 15)。数据那一代已就位才到这里,
	// 与上面的历史保留是各自的活。
	startStatsCompaction({
		serviceCtx: runtime.serviceCtx,
		store: runtime.fansStore,
		recorder: runtime.statsRecorder,
		logger: log,
	});

	// Daily retention pass for the log archive (globals.logging.retentionDays).
	startLogRetention({
		serviceCtx: runtime.serviceCtx,
		store: runtime.configStore,
		hostRoot: runtime.hostRoot,
		logger: log,
	});

	const videoViewsRefresh = startSourceRefresh(runtime, pipeline, subStore);
	return { resourceMonitor, videoViewsRefresh };
}

function startSourceRefresh(
	runtime: AppRuntime,
	pipeline: PipelineRuntime,
	subStore: SubscriptionStore,
) {
	const log = runtime.serviceCtx.logger;
	// 启动资料刷新 — cron 跟 globals.profileRefreshCron;按在册来源拉资料,
	// 写资料缓存与粉丝时序,再发 `followers-refreshed`。资料缓存写口是 runtime 上那一个,
	// 与来源报资料共用(全进程只有一个 writer)。
	const profileRefresh = startProfileRefresh({
		bus: runtime.bus,
		logger: log,
		configStore: runtime.configStore,
		subscriptionStore: subStore,
		subscriptionStateStore: runtime.subscriptionStateStore,
		fansStore: runtime.fansStore,
		recorder: runtime.statsRecorder,
		profileCache: runtime.profileCache,
		problems: runtime.problems,
		sources: runtime.sourceRegistry,
		fetchProfile: pipeline.fetchProfile,
		serviceCtx: runtime.serviceCtx,
		isStatsEnabled: runtime.isStatsEnabled,
	});
	runtime.attachProfileRefresh(profileRefresh);
	runtime.serviceCtx.onDispose(() => profileRefresh.dispose(), "stop");

	const videoViewsRefresh = startVideoViewsRefresh({
		bus: runtime.bus,
		serviceCtx: runtime.serviceCtx,
		store: runtime.videoViewsStore,
		sources: runtime.sourceRegistry,
		getGlobals: () => runtime.configStore.getGlobals(),
		subscriptions: () => subStore.list(),
		fetchVideoViews: pipeline.fetchVideoViews,
	});
	runtime.attachVideoViewsRefresh(videoViewsRefresh);
	runtime.serviceCtx.onDispose(() => videoViewsRefresh.dispose(), "stop");

	return videoViewsRefresh;
}
