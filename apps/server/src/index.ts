declare const __BN_DEVELOPMENT_RUNTIME__: boolean;

import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { GenerationSourceKind } from "@bilibili-notify/contract";
import {
	type InboundHandlers,
	chatIdentityOf,
	type Disposable,
	type Logger,
	subscriptionIdentityOf,
} from "@bilibili-notify/internal";
import { type SweepReport, sweepTempFiles } from "@bilibili-notify/storage";
import { createBackupService } from "./backup/service.js";
import {
	BUILTIN_INTEGRATION_KEYS,
	BUILTIN_INTEGRATION_SETTINGS,
	composeBuiltinIntegrations,
} from "./compose.js";
import { loadBootstrapConfig, resolveConfigPath } from "./config/loader.js";
import { type ChromeSource, persistChromeSource } from "./config/persist.js";
import { payloadDirOf } from "./config/web-dist.js";
import { createDevtools } from "./devtools/index.js";
import { extensionsRootIn } from "./extensions/discover.js";
import { entryIdentity, type LoadedExtensions } from "./extensions/loader.js";
import { createMarketplace } from "./extensions/marketplace.js";
import { logText, t } from "./i18n/index.js";
import { consoleErrorRedacted } from "./logs/console-fallback.js";
import { createLogSink } from "./logs/sink.js";
import {
	MASTER_TARGET_SKIPPED_PATH,
	MIGRATION_REVISION,
	migrateZeroGeneration,
	type ZeroMigrationResult,
	zeroGenerationExists,
} from "./migration/zero-generation.js";
import { APP_VERSION, STARTED_AT } from "./routes/health.js";
import { startBackgroundServices } from "./runtime/background-services.js";
import { createAppRuntime } from "./runtime/bootstrap.js";
import { isEntrypoint } from "./runtime/entrypoint.js";
import {
	listGenerationUsage,
	removeGeneration,
	sweepGenerationLeftovers,
} from "./runtime/generation-usage.js";
import {
	copyKeyMaterial,
	createGeneration,
	FORMAT_VERSION,
	type GenerationSelection,
	markGenerationActive,
	selectGeneration,
	takePendingGeneration,
	writePendingGeneration,
} from "./runtime/generations.js";
import { startHttpHost } from "./runtime/http-host.js";
import { startInboundServices } from "./runtime/inbound.js";
import { loadRuntimeSettings } from "./runtime/load-settings.js";
import {
	createPuppeteerAdapter,
	loginBrowserLauncher,
	type PuppeteerAdapter,
} from "./runtime/puppeteer.js";
import { resolveRestartAbility, runningInContainer } from "./runtime/restart-ability.js";
import { hostPath } from "./runtime/roots.js";
import { startBuiltinPipeline, startExtensions } from "./runtime/start-integrations.js";
import { createStorageUsage } from "./runtime/storage-usage.js";
import { pruneOrphanSubscriptionState } from "./runtime/subscription-state-store.js";
import { bindSubscriptionStore } from "./runtime/subscription-store.js";
import { createSystemNoticeStore } from "./runtime/system-notices.js";
import { upgradeSubscriptionFile, upgradeGeneration } from "./runtime/upgrade-generation.js";
import { sourceSubscriptionViews } from "./subscriptions/source-subscriptions.js";
import { readReleaseNotes } from "./update/release-notes.js";
import { readFailedVersions } from "./update/select-version-for-boot.js";
import { createUpdateService } from "./update/service.js";
import {
	EXTENSION_MARKETPLACE_URL,
	RELEASES_PAGE_URL,
	TRUSTED_UPDATE_KEYS,
	UPDATE_MANIFEST_URLS,
} from "./update/trusted-keys.js";
import { versionsRootIn } from "./update/versions-root.js";
import { createLogChannel } from "./ws/log-channel.js";

/**
 * 关停总预算。桌面壳与 Docker 默认都等 10 秒再硬杀,留 2 秒余量(compose 样例写了 `stop_grace_period`)。
 * 预算按比例分,测试传的小预算也照这个比例:HTTP 排空最多占 30%,`flush` 之前的等待至少给它留 25%。
 */
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 8_000;
const HTTP_DRAIN_SHARE = 0.3;
const FLUSH_RESERVE_SHARE = 0.25;

export interface ServerHandle {
	readonly host: string;
	readonly port: number;
	readonly url: string;
	close(reason?: string): Promise<void>;
}

export interface StartServerOptions {
	argv?: readonly string[];
	env?: NodeJS.ProcessEnv;
	installProcessHandlers?: boolean;
	shutdownTimeoutMs?: number;
	/**
	 * 当前这份载荷的入口 URL,dashboard 静态资源按它就近解析
	 * (见 `config/web-dist.ts`)。只有测试需要传 —— 真实运行永远是本模块自己。
	 */
	bundleUrl?: string;
	/** 测试用:统计看登记表记「在记」的间隔(毫秒)。生产不传,缺省 1 分钟。 */
	statsRecordingCheckMs?: number;
}

/** 主人要求的新代没开成:原因记进原来那一代的提示清单,交回记下的原因。 */
async function recordGenerationFailure(
	dir: string,
	source: GenerationSourceKind,
	error: unknown,
): Promise<string> {
	const message = error instanceof Error ? error.message : String(error);
	await createSystemNoticeStore({ dir, runningVersion: APP_VERSION }).append({
		kind: "generation-failed",
		source,
		message,
	});
	return message;
}

/**
 * 开空的一代(新装、全新开始)。全新开始把主密钥从原来那一代带过去(不登出);没开成就接着用原来那一代、原因记进它的
 * 提示清单,不让整个开机失败。新装没有原来那一代,照旧抛。
 */
async function openEmptyGeneration(
	selection: Extract<GenerationSelection, { kind: "create" }>,
): Promise<{ generation: GenerationSelection; failure?: string }> {
	const { current } = selection;
	try {
		await createGeneration(selection, {
			formatVersion: FORMAT_VERSION,
			migrationRevision: MIGRATION_REVISION,
			createdBy: APP_VERSION,
			fill: async (partialDir) => {
				if (current) await copyKeyMaterial(current.dir, partialDir);
			},
		});
		return { generation: { kind: "use", seq: selection.seq, dir: selection.dir } };
	} catch (error) {
		if (!current) throw error;
		await markGenerationActive(current.dir);
		const failure = await recordGenerationFailure(current.dir, "empty", error);
		return { generation: { kind: "use", seq: current.seq, dir: current.dir }, failure };
	}
}

export async function startServer(options: StartServerOptions = {}): Promise<ServerHandle> {
	const env = options.env ?? process.env;
	const shutdownTimeoutMs = options.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS;
	const bootstrap = loadBootstrapConfig({ argv: options.argv, env });
	// 这时运行时还没建,宿主根就直接取配置键(建好之后一律读 `runtime.hostRoot`)。
	const hostRoot = bootstrap.dataDir;
	// 主人要求开的新代(全新开始 / 从旧代重新迁移,⑧):面板写下的一次性标记,取一次就删。
	const pending = await takePendingGeneration(hostRoot);
	// 选这次开机用哪一代(ADR-0022 决策 1–3),只读盘。宿主根上 0.x 的文件是第 0 代,一个字节都不动。
	const selection = await selectGeneration({
		hostRoot,
		formatVersion: FORMAT_VERSION,
		migrationRevision: MIGRATION_REVISION,
		zeroGenerationExists: await zeroGenerationExists(hostRoot),
		pending,
	});
	// 开机清扫:收掉上个进程被杀留下的临时文件与暂存目录。**必须赶在任何写入之前** —— 它认不出哪些
	// 临时文件是这个进程正在写的(Docker 里每次开机 pid 常常一样,靠不住),而存储与日志落盘都从
	// 下面的 createAppRuntime 起,所以放在它前面;logger 此刻还没有,结果先留着,等它起来再记一行。
	// 读不动 / 清不掉的地方清扫自己跳过、记进报告;万一它整个抛了也不挡开机:留下的只是些垃圾。
	// 整棵扫宿主根的 versions/ 和要用的那一代:第 0 代与别的旧代都是备份,内部不碰;要开的新代这时还不存在。
	// 另外只扫 generations/ 与宿主根「这一层」里删代删到一半的残骸(见 sweepGenerationLeftovers)。
	const bootSweep = await sweepBootRoots(
		[hostPath(hostRoot, "versions"), ...(selection.kind === "use" ? [selection.dir] : [])],
		hostRoot,
	).then(
		(report) => ({ report }) as const,
		(error: unknown) => ({ error }) as const,
	);
	// 用到已有的一代就记一笔最后使用时间(只给系统页显示)。排在清扫之后:原子写会先落临时文件。
	if (selection.kind === "use") await markGenerationActive(selection.dir);
	// 要求从第 0 代迁、第 0 代却已经不在了:选代当没要求,接着用原来那一代,告诉主人为什么。
	const declined =
		pending && selection.kind === "use"
			? await recordGenerationFailure(selection.dir, pending.kind, t("generations.zeroGone"))
			: undefined;
	// 空的一代(新装、全新开始)当场开:什么都不用搬,不必等到 listen 之后。
	const opened =
		selection.kind === "create" && !selection.upgradeFrom && selection.source.kind === "empty"
			? await openEmptyGeneration(selection)
			: { generation: selection };
	const generation: GenerationSelection = opened.generation;
	// 主人要求的新代没开成的原因(已经记进原来那一代的提示清单);logger 这会儿还没建,下面再记日志。
	const generationFailure = declined ?? opened.failure;
	let processHandlerCleanup: (() => void) | undefined;
	let shutdownPromise: Promise<void> | null = null;

	const runtime = createAppRuntime(
		bootstrap,
		{ dataRoot: generation.dir },
		{
			integrationSettings: BUILTIN_INTEGRATION_SETTINGS,
			statsRecordingCheckMs: options.statsRecordingCheckMs,
		},
	);
	const log = runtime.serviceCtx.logger;
	// 日志从运行时建好那一刻起就进归档与 WS 的环形缓冲:开机那一段(以后的迁移)出了事也查得到。
	// 环形缓冲先建好,WS 起来时交给它。
	const logChannel = createLogChannel();
	runtime.serviceCtx.setLogHook(createLogSink({ ring: logChannel, store: runtime.logStore }));

	const close = async (reason = "shutdown"): Promise<void> => {
		if (shutdownPromise) return shutdownPromise;
		shutdownPromise = (async () => {
			log.info(logText("log.host.stopping"), { event: "host.stopping", reason });
			// 各部件装配时就把自己的收尾登记进了 serviceCtx 的那一段(DisposePhase),这里只给预算。
			// 一个钩子抛错只记一条、不连累后面的 —— 统计补帧、日志落盘以前会被前面一处抛错整个跳过。
			// 日志 hook 一直挂着,关停期的日志照样进归档;归档自己在最后一段落盘。
			await runtime.dispose({
				timeoutMs: shutdownTimeoutMs,
				flushReserveMs: shutdownTimeoutMs * FLUSH_RESERVE_SHARE,
			});
			// 处理器挂到收完才摘:关停期间再来的信号与未捕获错误由它们接住、只记一笔,不按默认动作杀进程。
			processHandlerCleanup?.();
			processHandlerCleanup = undefined;
		})();
		return shutdownPromise;
	};

	// 当前跑的这份载荷的版本 —— 启动时算过一次的那个常量,别再向上找一遍 package.json。
	const payloadVersion = APP_VERSION;
	// 构建产物的入口恒为 `.mjs`;只有 tsx 直跑源码时才是 `.ts`。devtools 那道门与
	// 「能不能重启」是同一个事实,算一次两处用。
	const sourceRun = import.meta.url.endsWith(".ts");
	const developmentBuild =
		typeof __BN_DEVELOPMENT_RUNTIME__ !== "undefined" && __BN_DEVELOPMENT_RUNTIME__;
	// 按下重启还回不回得来 —— 判的是外面有没有人拉,与「是不是开发版」不是一回事。每次现问:
	// 拉不起来时那句话按此刻的语言取(容器标记只看一次)。
	const inContainer = runningInContainer();
	const restartAbility = () =>
		resolveRestartAbility({ parentPid: env.BN_PARENT_PID, sourceRun, inContainer });

	/**
	 * 优雅停机 + 退 0,等外面那位把它拉起来 —— 应用更新与「重启一下」共用这一段。
	 *
	 * **退出码必须是 0**:非 0 会被编排系统当成崩溃,退避重启甚至进 CrashLoopBackOff;
	 * 桌面外壳那边同样只认 0(见 sidecar_exit_disposition),非 0 会摊出一张崩溃页。
	 */
	const stopAndExit = async (reason: string): Promise<void> => {
		try {
			await close(reason);
		} catch (err) {
			// close() 自己不抛(钩子各自兜错),这里只是兜底。真抛了也得退 0:这时进程反正
			// 要没了,非 0 只会让编排系统当成崩溃去退避重启。
			log.error(logText("log.host.closeFailed"), { event: "host.close_failed", reason }, err);
		} finally {
			process.exit(0);
		}
	};

	try {
		log.info(logText("log.host.starting"), {
			event: "host.starting",
			host: bootstrap.server.host,
			port: bootstrap.server.port,
			dataDir: bootstrap.dataDir,
			logLevel: bootstrap.logLevel,
		});
		log.info(
			generation.kind === "use"
				? logText("log.host.generationSelected")
				: logText("log.host.generationMigration"),
			{
				event: generation.kind === "use" ? "host.generation_selected" : "host.generation_migration",
				generation: generation.seq,
				dir: generation.dir,
			},
		);
		if (generationFailure) {
			log.error(logText("log.host.generationFallback"), {
				event: "host.generation_fallback",
				generation: generation.seq,
				detail: generationFailure,
			});
		}
		if ("error" in bootSweep) {
			log.warn(logText("log.host.sweepFailed"), { event: "host.sweep_failed" }, bootSweep.error);
		} else {
			logBootSweep(bootSweep.report, runtime.hostRoot, log);
		}

		const bundleUrl = options.bundleUrl ?? import.meta.url;
		const http = await startHttpHost(runtime, {
			bootstrap,
			env,
			generation,
			bundleUrl,
			logChannel,
			drainTimeoutMs: shutdownTimeoutMs * HTTP_DRAIN_SHARE,
		});

		// 升级之后「本次更新」要念的说明:载荷旁的 release-notes.json(装配时从 CHANGELOG 抽的)。缺了或还是空表
		// (CHANGELOG 里还没有 1.x 段)都不是错:弹窗只剩标题。
		const releaseNotes = await readReleaseNotes({
			payloadDir: payloadDirOf(bundleUrl),
			runningVersion: APP_VERSION,
			logger: log,
		});

		// 要开新代的话在这里迁(ADR-0022 决策 2):listen 之后、读数据之前。迁移期间别的接口回 503,
		// 话里带进度;迁移抛错就和别的开机失败一样关掉 HTTP 再抛,boot.mjs 退回预装的那一版。
		if (generation.kind === "create") {
			let report: ZeroMigrationResult | undefined;
			try {
				await createGeneration(generation, {
					formatVersion: FORMAT_VERSION,
					migrationRevision: MIGRATION_REVISION,
					createdBy: APP_VERSION,
					fill: async (partialDir) => {
						if (generation.upgradeFrom) {
							await upgradeGeneration(
								generation.upgradeFrom.dir,
								partialDir,
								generation.upgradeFrom.fromFormatVersion,
							);
							return;
						}
						report = await migrateZeroGeneration({
							zeroRoot: hostRoot,
							targetDir: partialDir,
							passphrase: bootstrap.cookieEncryptionKey,
							onProgress: http.reportMigration,
						});
						await upgradeSubscriptionFile(partialDir);
					},
				});
			} catch (error) {
				// 首次迁移(与开发期重迁)没有可退回的那一代,和别的开机失败一样抛出去。
				const { current } = generation;
				if (!current) throw error;
				// 主人要求的那一代没开成(⑧):原因记进原来那一代;正常退出,被拉起来时标记已经用掉、接着用原来那一代。
				// 抛出去的话 boot.mjs 会退回预装的那一版 —— 应用内升上来的桌面用户会被送回 0.x。没人拉的话只能抛。
				const message = await recordGenerationFailure(current.dir, generation.source.kind, error);
				log.error(
					logText("log.host.migrationFailed"),
					{
						event: "host.migration_failed",
						generation: generation.seq,
						previousGeneration: current.seq,
						detail: message,
					},
					error,
				);
				if (!restartAbility().can) throw error;
				await stopAndExit("requested generation failed");
				throw error;
			}
			http.finishMigration();
			log.info(logText("log.host.migrationCompleted"), {
				event: "host.migration_completed",
				generation: generation.seq,
				transferredCount: report?.transfers.length ?? 0,
			});
			if (report && report.skipped.length > 0) {
				log.info(logText("log.host.migrationSkipped"), {
					event: "host.migration_skipped",
					skipped: report.skipped,
				});
			}
			if (report)
				await createSystemNoticeStore({
					dir: generation.dir,
					runningVersion: APP_VERSION,
					releaseNotes,
				}).append({
					kind: "migrated",
					cardSkinsDropped: report.skipped.some((s) => s.path === "card-skins") ?? false,
					masterTargetCleared:
						report.skipped.some((s) => s.path === MASTER_TARGET_SKIPPED_PATH) ?? false,
				});
		}

		// 开机之后要告诉主人的事(⑧)记在用着的那一代里。启动器判死过比我新的版本,各记一条「X 起不来」;
		// 正在跑的版本比这一代跑过的最高版本新,记一条「更新了」(开发版不记)。
		const noticeStore = createSystemNoticeStore({
			dir: generation.dir,
			runningVersion: APP_VERSION,
			releaseNotes,
		});
		await noticeStore.recordRollbacks(readFailedVersions(versionsRootIn(runtime.hostRoot)));
		await noticeStore.recordUpdate();

		let loadedExtensions: LoadedExtensions | undefined;
		const { localeReader, connectionSecrets, settingsRedaction, settingsOf, timezoneReader } =
			await loadRuntimeSettings(runtime, () => loadedExtensions);

		let puppeteer: PuppeteerAdapter | null = null;
		// Lazy puppeteer-core launch — only constructed when chromePath or a remote
		// chromeEndpoint is set. Browser spawns/connects on first use (cards/preview
		// OR engine card render), not at boot. Built before createPipelineRuntime so live +
		// dynamic can share the same ImageRenderer instance as /api/cards/preview.
		const chromeIdleTimeoutMs =
			bootstrap.chromeIdleSeconds === undefined ? undefined : bootstrap.chromeIdleSeconds * 1000;
		// 启动实际生效的来源(endpoint 赢过 path),供 GET /api/cards/renderer 展示与同源幂等判断。
		const chromeSource: ChromeSource | undefined = bootstrap.chromeEndpoint
			? { chromeEndpoint: bootstrap.chromeEndpoint }
			: bootstrap.chromePath
				? { chromePath: bootstrap.chromePath }
				: undefined;
		// 浏览器排在最后一段:HTTP 排空期间在途的出图请求还要用它。热启用会换掉 `puppeteer`,所以现取。
		runtime.serviceCtx.onDispose(() => puppeteer?.dispose());
		if (chromeSource) {
			puppeteer = createPuppeteerAdapter({
				chromePath: bootstrap.chromePath,
				chromeEndpoint: bootstrap.chromeEndpoint,
				idleTimeoutMs: chromeIdleTimeoutMs,
				logger: log,
			});
		} else {
			log.warn(logText("log.host.browserDisabled"), { event: "host.browser_disabled" });
		}

		const subBinding = bindSubscriptionStore({
			bus: runtime.bus,
			configStore: runtime.configStore,
		});
		runtime.serviceCtx.onDispose(() => subBinding.dispose(), "stop");
		const subStore = subBinding.store;
		// Boot-time orphan sweep: drop sub-runtime entries whose subscription no
		// longer exists (deleted while the server was down). Profile refresh's
		// subscription-changed listener handles deletions made while running.
		await pruneOrphanSubscriptionState(runtime.subscriptionStateStore, runtime.configStore);
		// 内置适配器比命令处理器更早启动，等推送链路就绪再接收消息。
		let inbound: Required<InboundHandlers> | undefined;
		// **唯一那个装载根**(`<dataRoot>/extensions/`)。市场、装载器、面板上传装包、开发版
		// devtools 认的是同一个目录 —— 算四遍等于给「拓展装在哪」留了四个改错的机会。
		const extensionsRoot = extensionsRootIn(runtime.dataRoot);
		// 拓展市场(ADR-0013):官方源与自主升级共用同一对信任公钥与同一份加速前缀;没有公钥的
		// 构建(fork 出去自己构建的)就没有官方源,第三方源照用。
		const marketplace = createMarketplace({
			reservedIntegrationKeys: BUILTIN_INTEGRATION_KEYS,
			root: extensionsRoot,
			official:
				TRUSTED_UPDATE_KEYS.length > 0
					? { url: EXTENSION_MARKETPLACE_URL, trustedKeys: TRUSTED_UPDATE_KEYS }
					: undefined,
			sources: () => runtime.configStore.getGlobals().marketplace.sources,
			mirrors: () => runtime.configStore.getGlobals().update.mirrors,
			prerelease: () => runtime.configStore.getGlobals().update.channel === "prerelease",
			installed: () =>
				loadedExtensions
					?.list()
					.map((entry) => ({ id: entry.id, version: entryIdentity(entry)?.version })) ?? [],
			// 装载器比市场晚一步建起来;还没有它的那一瞬(开机途中)没人会按「装」,直接写就是。
			changeDisk: (write) => (loadedExtensions ? loadedExtensions.changeDisk(write) : write()),
			logger: log,
		});
		const updateService = createUpdateService({
			currentVersion: payloadVersion,
			canBootBelowRevokedBase: env.BN_BOOT_REVOKED_BASE === "1",
			developmentBuild,
			// boot.mjs 在加载这份载荷之前摆进来的(见 src/boot.ts)。直接跑
			// index.mjs 时(dev / 老镜像)拿不到 —— 那就当自己就是地板,
			// 「没得退」,而不是瞎猜一个版本号。
			preinstalledVersion:
				normalizeOptionalEnv(env.BN_PREINSTALLED_VERSION?.trim()) ??
				normalizeOptionalEnv(env.BN_IMAGE_VERSION?.trim()) ??
				payloadVersion,
			// 和 boot.mjs 那侧(update/versions-root.ts)算的是同一个目录 —— 这段路径
			// 只写一处,写岔了两边都不报错,症状是「升完了重启还是旧版本」。
			versionsRoot: versionsRootIn(runtime.hostRoot),
			nodeMajor: Number.parseInt(process.versions.node.split(".")[0] ?? "0", 10),
			trustedKeys: TRUSTED_UPDATE_KEYS,
			manifestUrls: UPDATE_MANIFEST_URLS,
			releasesPageUrl: RELEASES_PAGE_URL,
			// 每次现读:用户在面板上改完渠道 / 加速前缀,下一次检查就该按新的来。
			readSettings: () => runtime.configStore.getGlobals().update,
			serviceCtx: runtime.serviceCtx,
		});
		// 出口住在一张**活的注册表**里:内置这几个在 `createPipelineRuntime` 之前登记(登记即 `start`,见下),
		// 拓展注册进来的后到、拨开关还会走(ADR-0012 决策 29)。消费方在分发那一刻问它要,不存快照。
		// 表在 `createAppRuntime` 里就建好了(配置仓保存连接时要按在场适配器的规则验 settings),这里只登记。
		const adapterRegistry = runtime.adapterRegistry;
		// 「连接配置动过了」的订阅:内置适配器与拓展装载器共用这一个。⛔ bus 不给它们:宿主替它们订,
		// 只把「动过了」这件事转过去。
		const onConnectionsChanged = (fn: () => void): Disposable =>
			runtime.bus.on("config-changed", ({ scope }) => {
				if (scope !== "connections") return;
				// 总线是普通的事件发射器:一个回调同步抛了,排在它后面的监听(推送链路刷新链接策略那个)会被跳过。
				try {
					fn();
				} catch (err) {
					log.error(logText("log.host.connectionCallbackFailed"), { error: err });
				}
			});

		// 主人是「谁」—— 平台 + 地址(+ 是哪个 bot 看到的)三坐标,不是一个裸字符串。
		// onebot 的 user_id 与官机的 C2C openid 是两个命名空间,撞上就等于认错人;
		// 从前那句「绝不能跨平台比对」只写在注释里,真正兜着它的是「一条连接只驮一个
		// 平台」这个前提。取不到(没配 / 配的是群目标 / 地址还没填)就返回 undefined,
		// 于是谁都不认。
		//
		// 审批与指令分发共用同一个来源:各写一份迟早有一边判得不一样。
		const masterIdentity = () => {
			const id = runtime.configStore.getGlobals().master.targetId;
			if (!id) return undefined;
			return chatIdentityOf(
				runtime.configStore.getTargets().find((x) => x.id === id),
				runtime.configStore.getConnections(),
			);
		};

		// devtools:门是载荷版本号(开发版才给,alpha 也不给)。给的话往下传的都是装饰过的:
		// 更新路由拿到的能被注入假状态,adapter 拿到的包着截流闸,api 套着 Proxy —— 真服务 /
		// 真 adapter / 真 api 一行不动。
		// B 站那一套(上下文、登录系统、来源)由 `compose.ts` 在 `registerSources` 里造,登录由来源自己起、停;
		// B 站 `Api` 的两层开发壳也在那一头建(B 站 devtools 的入口),入口不碰 `bilibili/` 下的任何东西。
		// B 站那组场景的认领在 `compose.ts`。

		const builtins = composeBuiltinIntegrations({
			createImageFetcher: runtime.createImageFetcher,
			timezoneReader,
			locale: localeReader,
			setTimeout: (fn, ms) => runtime.serviceCtx.setTimeout(fn, ms),
			accountImages: runtime.accountImages,
			// 三个内置适配器在 `compose.ts` 里造(核心只有它能 import `platforms/`)。入站出口是上面留好的
			// 可后填引用,现转。
			serviceCtx: runtime.serviceCtx,
			inbound: {
				private: (msg, meta) => inbound?.private(msg, meta),
				group: (msg, meta) => inbound?.group(msg, meta),
			},
			adapterRegistry,
			integrationStore: runtime.integrationStore,
			transitImages: runtime.transitImages,
			problems: runtime.problems,
			settingsOf,
			connections: () => runtime.configStore.getConnections(),
			connection: (connectionId) => runtime.configStore.getConnection(connectionId),
			onConnectionsChanged,
		});
		const devtools = createDevtools({
			reservedIntegrationKeys: BUILTIN_INTEGRATION_KEYS,
			timezone: () => runtime.configStore.getGlobals().timezone,
			// 过了 devtools 那道门才调:门没开,B 站的工厂一次都不会被调用(也就不会挂上直播连接的观察钩子)。
			// 构建时 `createBiliDevtools` 另有恒空的桩。
			provide: (devtoolsProviders) => builtins.provideDevtools(devtoolsProviders),
			// `creator` 参数照来源的名单核:与来源 `ctx.subscriptions()` 同一个算法、同一份订阅表,现读。
			creators: (sourceKey) =>
				sourceSubscriptionViews(
					subStore.list(),
					sourceKey,
					runtime.configStore.getGlobals().defaults,
				).map((view) => view.externalId),
			payloadVersion,
			sourceRun,
			developmentBuild,
			updateService,
			// 「拓展有更新」装饰的是它:列表与装都从包好的那份过,市场本体一行不动。
			marketplace,
			adapters: adapterRegistry,
			// 开发版装拓展那条路(见 devtools/scenarios/extensions.ts)。仓里那个目录只在
			// 源码运行时够得着；成品开发宿主从启动目录浏览。
			extensions: {
				repoDir: sourceRun
					? resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "extensions")
					: resolve(process.cwd(), "extensions"),
				installRoot: extensionsRoot,
				loaded: () => loadedExtensions,
			},
			// 「假装一条桥连上来」要连回自己身上。走 127.0.0.1 而不是 bootstrap 里那个 host:
			// 那格常是 `0.0.0.0`(监听通配),拿它当目的地连不上。
			address: () => (http.port ? `127.0.0.1:${http.port}` : undefined),
			historyStore: runtime.historyStore,
			// 下面几样都是推送链路建好之后才有的,现取 —— devtools 建得比推送链路早。
			inbound: () => inbound,
			commands: () => ({
				prefix: runtime.configStore.getGlobals().commands.prefix,
				master: masterIdentity(),
			}),
			connectionConfigs: () => runtime.configStore.getConnections(),
			targets: () => runtime.configStore.getTargets(),
			bus: runtime.bus,
			puppeteer: () => puppeteer,
			mute: () => runtime.pipeline?.muteState,
			profileRefresh: () => runtime.profileRefresh ?? undefined,
			subscriptions: () =>
				subStore.list().map((sub) => ({
					id: sub.id,
					enabled: sub.enabled,
					name:
						runtime.subscriptionStateStore.get(sub.id)?.cachedProfile?.name ??
						subscriptionIdentityOf(sub).externalId,
				})),
			session: () => {
				const pipeline = runtime.pipeline;
				return pipeline ? { tickNow: pipeline.tickLiveSessionNow } : undefined;
			},
		});
		runtime.serviceCtx.onDispose(() => devtools?.dispose(), "stop");
		if (devtools)
			log.info(logText("log.host.devtoolsEnabled"), {
				event: "host.devtools_enabled",
				path: "/api/dev",
			});

		const { pipeline, statsOverview, cardSkins, reportDiscrepancies } = await startBuiltinPipeline(
			runtime,
			{
				builtins,
				extensions: () => loadedExtensions,
				subscriptionStore: subStore,
				puppeteer,
				quietHoursNow: devtools?.quietHoursNow,
				interceptSend: devtools?.interceptSend,
				injectedCapabilities: devtools?.injectedCapabilities,
			},
		);

		const { resourceMonitor, videoViewsRefresh } = startBackgroundServices(runtime, {
			pipeline,
			subStore,
			browser: () => puppeteer,
			parentPid: env.BN_PARENT_PID,
			memoryUsage: devtools?.memoryUsage,
		});
		const messages = await startInboundServices(runtime, {
			pipeline,
			statsOverview,
			masterIdentity,
			renderQueueDepth: () => puppeteer?.renderQueueDepth() ?? 0,
		});
		inbound = messages.inbound;

		// 运行时 chromePath 写回目标:仅 B 模型(显式 BN_CONFIG)有单一可写文件;
		// legacy/disabled 返回 null → 热启用仍生效但不持久化(改配置走 env / 手编辑)。
		const configPath = resolveConfigPath({ env });
		const backupService = createBackupService({
			configStore: runtime.configStore,
			integrationSecrets: runtime.integrationStore,
			connectionSecrets,
		});

		// 拓展要在命令和推送就绪后装载。先接通清单的读取，再按声明收窄日志脱敏范围。
		const extensionHost = await startExtensions(runtime, {
			pipeline,
			reportDiscrepancies,
			marketplace: devtools?.marketplace ?? marketplace,
			restartAbility,
			root: extensionsRoot,
			hostVersion: payloadVersion,
			launchLoginBrowser: loginBrowserLauncher(bootstrap.chromePath),
			developmentEntry: devtools?.developmentEntry,
			attachDevtools: devtools?.attachExtension,
			timezoneReader,
			locale: localeReader,
			onConnectionsChanged,
			inbound,
		});
		loadedExtensions = extensionHost.extensions;
		settingsRedaction.sync();

		// 旧版本数据的列表 / 删除与存储占用里「旧版本数据」那一行共用这份参数。
		const generationUsage = {
			hostRoot: runtime.hostRoot,
			currentSeq: generation.seq,
			formatVersion: FORMAT_VERSION,
			now: () => Date.now(),
		};
		http.publish(
			{
				backupService,
				connectionSecrets,
				cardSkins,
				puppeteer,
				persistChromeSource: configPath
					? (source: ChromeSource) => persistChromeSource(configPath, source)
					: undefined,
				// 热启用成功后把新 puppeteer 接回全局引用,使进程退出时 dispose 能关掉它。
				onPuppeteerEnabled: (next) => {
					puppeteer = next;
				},
				chromeIdleTimeoutMs,
				chromeSource,
				extensions: extensionHost.routes,
				commands: messages.commands,
				statsOverview,
				runRoastNow: messages.runRoastNow,
				devtools: devtools?.route,
				update: {
					service: devtools?.updateService ?? updateService,
					// 与 /api/health 报的是同一个值:面板靠「startedAt 变了」认新进程。
					startedAt: STARTED_AT,
					// 应用 = 优雅停机 + 退 0,由进程管理器把新版本拉起来。**退出码必须是 0**:
					// 非 0 会被编排系统当成崩溃,退避重启甚至进 CrashLoopBackOff。
					restartAbility,
					applyUpdate: () => stopAndExit("update apply"),
				},
				// 「重启一下」走的是同一条路 —— 差别只在**为什么**关,不在怎么关。
				system: {
					ability: restartAbility,
					startedAt: STARTED_AT,
					version: payloadVersion,
					restart: () => stopAndExit("restart requested"),
					notices: noticeStore,
					requestGeneration: (source) => writePendingGeneration(runtime.hostRoot, { kind: source }),
					zeroGenerationExists: () => zeroGenerationExists(runtime.hostRoot),
					// 旧版本数据的列表与删除(㉙c):能不能删由 generation-usage 判,删的活登记进 track(关停等它)。
					generations: {
						list: () => listGenerationUsage(generationUsage),
						remove: (seq: number) =>
							removeGeneration(
								{ ...generationUsage, track: (task) => runtime.serviceCtx.track(task) },
								seq,
							),
					},
					// 存储占用(㉙d):用量表、四类整类清空、手动清一次图库。每类删什么、经哪条写队在 storage-usage;
					// 清理与清扫登记进 track(关停等它)。粉丝轮询开机之后才有,所以现取。
					storage: createStorageUsage({
						dataRoot: runtime.dataRoot,
						hostRoot: runtime.hostRoot,
						imageStore: runtime.imageStore,
						listGenerations: () => listGenerationUsage(generationUsage),
						statsRecorder: runtime.statsRecorder,
						profileRefresh: () => runtime.profileRefresh,
						clearVideoViews: () => videoViewsRefresh.clear(),
						invalidateStatsOverview: () => statsOverview.invalidate(),
						historyStore: runtime.historyStore,
						conversationStore: runtime.conversationStore,
						logger: log,
						now: () => new Date(),
						track: (task) => runtime.serviceCtx.track(task),
					}),
				},
			},
			extensionHost.upgrades,
			resourceMonitor,
		);

		const handle: ServerHandle = {
			host: bootstrap.server.host,
			port: http.port,
			url: `http://${bootstrap.server.host}:${http.port}`,
			close,
		};
		if (options.installProcessHandlers)
			processHandlerCleanup = installProcessHandlers(handle, log, shutdownTimeoutMs);
		return handle;
	} catch (err) {
		await close("startup failure").catch((shutdownErr) => {
			log.error(
				logText("log.host.startupCleanupFailed"),
				{ event: "host.startup_cleanup_failed" },
				shutdownErr,
			);
		});
		throw err;
	}
}

/**
 * 冻住的旧名。0.x 镜像与安装包里的 boot.mjs 不随应用内更新替换,它只认这个名字
 * (ADR-0005 决策 4):删了它,老镜像上的用户更新完就起不来。新的 boot.mjs 先调
 * `startServer`。旧名等下次换 Node 大版本那一版再删 —— 清单抬了 `requires.nodeMajor`,
 * 旧镜像会报「需要新镜像」、不会装上它。
 */
export const startStandaloneServer = startServer;

/**
 * 开机清扫的结果写成日志:清掉 / 挪回的一行 info,跳过的一行 warn;哪样都没有就不写(常态,不占日志)。
 */
/** 开机清扫几个根,报告合成一份。 */
async function sweepBootRoots(roots: readonly string[], hostRoot: string): Promise<SweepReport> {
	const merged: SweepReport = { removed: [], restored: [], skipped: [] };
	const reports: SweepReport[] = [];
	for (const root of roots) reports.push(await sweepTempFiles(root));
	reports.push(await sweepGenerationLeftovers(hostRoot));
	for (const report of reports) {
		merged.removed.push(...report.removed);
		merged.restored.push(...report.restored);
		merged.skipped.push(...report.skipped);
	}
	return merged;
}

function logBootSweep(
	report: SweepReport,
	hostRoot: string,
	log: Pick<Logger, "info" | "warn">,
): void {
	const paths = (items: readonly string[]) =>
		items.slice(0, 5).map((path) => relative(hostRoot, path) || ".");
	if (report.removed.length > 0 || report.restored.length > 0) {
		log.info(logText("log.host.sweepCompleted"), {
			event: "host.sweep_completed",
			removedCount: report.removed.length,
			removedPaths: paths(report.removed),
			restoredCount: report.restored.length,
			restoredPaths: paths(report.restored),
		});
	}
	if (report.skipped.length > 0) {
		log.warn(logText("log.host.sweepSkipped"), {
			event: "host.sweep_skipped",
			skippedCount: report.skipped.length,
			skippedPaths: paths(report.skipped.map((entry) => entry.path)),
			detail: report.skipped[0]?.message,
		});
	}
}

function normalizeOptionalEnv(value: string | undefined): string | undefined {
	return value && value.length > 0 ? value : undefined;
}

function installProcessHandlers(
	handle: ServerHandle,
	log: Logger,
	shutdownTimeoutMs: number,
): () => void {
	const logError = log.error.bind(log);
	let exiting = false;
	const closeThenExit = (reason: string, code: number): void => {
		// 再来的信号(连按两次 Ctrl-C、外壳补一发 SIGTERM)与关停期的未捕获错误只记一笔:
		// 关停有总预算兜着,到点一定退;这时硬杀只会把正在落盘的写道截断。记 info 不记 warn:
		// `vp run dev:apps` 下按一次 Ctrl-C 服务端就收到两发(实测相隔几毫秒),这是常态。
		if (exiting) {
			log.info(logText("log.host.alreadyStopping"), {
				event: "host.already_stopping",
				reason,
				timeoutMs: shutdownTimeoutMs,
			});
			return;
		}
		exiting = true;
		handle.close(reason).then(
			() => process.exit(code),
			(err) => {
				logError(logText("log.host.shutdownFailed"), { event: "host.shutdown_failed" }, err);
				process.exit(1);
			},
		);
	};
	const onSigint = () => closeThenExit("SIGINT", 0);
	const onSigterm = () => closeThenExit("SIGTERM", 0);
	const onUncaughtException = (err: unknown) => {
		logError(logText("log.host.uncaughtException"), { event: "host.uncaught_exception" }, err);
		closeThenExit("uncaughtException", 1);
	};
	const onUnhandledRejection = (err: unknown) => {
		logError(logText("log.host.unhandledRejection"), { event: "host.unhandled_rejection" }, err);
		closeThenExit("unhandledRejection", 1);
	};
	process.on("SIGINT", onSigint);
	process.on("SIGTERM", onSigterm);
	process.on("uncaughtException", onUncaughtException);
	process.on("unhandledRejection", onUnhandledRejection);
	return () => {
		process.off("SIGINT", onSigint);
		process.off("SIGTERM", onSigterm);
		process.off("uncaughtException", onUncaughtException);
		process.off("unhandledRejection", onUnhandledRejection);
	};
}

if (isEntrypoint(import.meta.url)) {
	startServer({ installProcessHandlers: true }).catch((err) => {
		consoleErrorRedacted(logText("log.host.fatalStartup"), { event: "host.startup_failed" }, err);
		process.exit(1);
	});
}
