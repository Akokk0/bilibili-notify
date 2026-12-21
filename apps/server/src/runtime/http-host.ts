import { once } from "node:events";
import { constants } from "node:fs";
import { access } from "node:fs/promises";
import type { Server as HttpServer } from "node:http";
import { join } from "node:path";
import { type Logger, ok } from "@bilibili-notify/internal";
import { createKeyProvider } from "@bilibili-notify/storage";
import { serve } from "@hono/node-server";
import {
	type AppShellOptions,
	type CreateAppOptions,
	createApp,
	createStartupApp,
} from "../app.js";
import { shouldRefuseBareAuth } from "../auth/bare-auth-policy.js";
import { createSessionCodec } from "../auth/session.js";
import { createWsTicketStore } from "../auth/ws-ticket.js";
import { resolveCredentialsTarget } from "../config/loader.js";
import { persistDashboardCredentials } from "../config/persist.js";
import type { BootstrapConfig } from "../config/schema.js";
import { type ResolveWebDistDirOptions, resolveWebDistDir } from "../config/web-dist.js";
import type { ExtensionUpgrades } from "../extensions/upgrade.js";
import { logText, t } from "../i18n/index.js";
import { type MigrationProgress, readZeroGenerationKey } from "../migration/zero-generation.js";
import type { LogChannel } from "../ws/log-channel.js";
import { createWsServer } from "../ws/server.js";
import { type AppRuntime } from "./bootstrap.js";
import { type GenerationSelection } from "./generations.js";
import { type ResourceMonitor } from "./resource-monitor.js";
import { dataPath } from "./roots.js";

interface HttpHostOptions {
	bootstrap: BootstrapConfig;
	env: NodeJS.ProcessEnv;
	generation: GenerationSelection;
	bundleUrl: string;
	logChannel: LogChannel;
	drainTimeoutMs: number;
}

async function dashboardShell(
	runtime: AppRuntime,
	{ bootstrap, env, generation, bundleUrl }: HttpHostOptions,
) {
	const log = runtime.serviceCtx.logger;
	// Dashboard 鉴权策略:监听 loopback 时允许 bare(本地 dev / 反代后端);否则
	// fail-closed 拒绝启动,避免裸暴露公网。绕过开关是 BN_ALLOW_NO_AUTH=1 — 留给
	// 明确知道自己在做什么的运维(例如已经在 nginx 层做了 IP 白名单 / mTLS)。
	// 决策本身在 auth/bare-auth-policy.ts 做纯函数测试。
	const basicAuthCredentials = bootstrap.auth?.basicAuth;
	const host = bootstrap.server.host;
	const allowNoAuth = env.BN_ALLOW_NO_AUTH === "1";
	const desktopToken = env.BN_DESKTOP_TOKEN || undefined;
	const allowedOrigins = mergeAllowedOrigins(
		bootstrap.auth?.allowedOrigins,
		env.BN_DESKTOP_ALLOWED_ORIGIN || undefined,
	);
	if (!basicAuthCredentials) {
		if (shouldRefuseBareAuth({ host, hasBasicAuth: false, allowNoAuth })) {
			const message = logText("log.host.authRequired");
			log.error(message, { event: "host.auth_required", host });
			throw new Error(message);
		}
		log.warn(logText("log.host.authDisabled"), {
			event: "host.auth_disabled",
			host,
			allowNoAuth,
		});
	}
	if (allowedOrigins.length === 0 && !desktopToken) {
		log.warn(logText("log.host.originCheckDisabled"), { event: "host.origin_check_disabled" });
	}

	const webDist = await resolveEffectiveWebDistDir({
		configured: bootstrap.webDistDir,
		envValue: env.BN_WEB_DIST || undefined,
		preinstalledPath: env.BN_PREINSTALLED_PATH ?? env.BN_IMAGE_PATH,
		bundleUrl: bundleUrl,
	});
	const effectiveWebDistDir = webDist.dir;
	// 两条告警都只对 B 模型(容器)说 —— 桌面壳是拿 `--web-dist` 指着自己安装目录
	// 里那份资源起 sidecar 的,那是设计,不是配错,不该每次启动都被念一遍。
	const isBootstrapFileModel = Boolean(env.BN_CONFIG);
	if (webDist.source === "explicit" && isBootstrapFileModel) {
		// 钉死一个绝对路径 = 前端不再跟着载荷走。在线升级之后这里仍指着旧那份,
		// 症状是「升完了界面没变 / 某个新功能点了没反应」,而且服务端一声不吭。
		log.warn(logText("log.host.webPinned"), { event: "host.web_pinned", dir: webDist.dir });
	} else if (webDist.source === "disabled" && isBootstrapFileModel) {
		log.warn(logText("log.host.webMissing"), {
			event: "host.web_missing",
			payloadDir: webDist.payloadDir,
		});
	}
	if (effectiveWebDistDir) {
		log.info(logText("log.host.webServing"), {
			event: "host.web_serving",
			dir: effectiveWebDistDir,
		});
	}
	// WS ticket store:仅当 basicAuth 启用时才需要。前端 WebSocket 无法附带
	// Authorization 头,改用 `POST /api/ws/ticket` 换短时 token,再用 `?ticket=`
	// 完成 WS upgrade,避免把真实凭证拼进 URL 落进反代日志。
	const wsTicketStore = basicAuthCredentials ? createWsTicketStore() : null;
	runtime.serviceCtx.onDispose(() => wsTicketStore?.dispose(), "stop");

	// 会话签名的密钥。这一代已经在,就是它自己那把。要从第 0 代迁的话这一代还没搭:只读地取第 0 代那把
	// (迁移逐字节搬过去,是同一把),第 0 代一个字节都不许动;第 0 代里没有(手删过)就在 `.partial` 里
	// 造一把,迁移不会盖掉它。还没改名的正式路径碰不得:那里一有东西,迁完改名就撞上。
	const { keyProvider } = runtime;
	const sessionKeyMaterial = async (): Promise<Buffer> => {
		if (generation.kind === "use") return keyProvider.getKey();
		// 格式升级时要用正在复制的那一代的密钥，宿主根可能还有另一份 0.x 的密钥。
		const sourceKey = await readZeroGenerationKey(
			generation.upgradeFrom?.dir ?? runtime.hostRoot,
			bootstrap.cookieEncryptionKey,
		);
		if (sourceKey.kind === "ok") return sourceKey.key;
		return createKeyProvider({
			passphrase: bootstrap.cookieEncryptionKey,
			keyPath: dataPath(generation.partialDir, "secrets", "master.key"),
			saltPath: dataPath(generation.partialDir, "secrets", "kdf.salt"),
			logger: log,
		}).getKey();
	};

	// Dashboard session codec. Signing key = HKDF over the runtime's stable key
	// material (the same key infra the integration stores use — passphrase-derived from
	// BN_COOKIE_KEY when set, else the persisted random master.key), so cookies
	// survive a restart without a new required config knob. Built only when auth
	// is configured; the credential fingerprint is folded into the HKDF salt so
	// rotating the dashboard password invalidates every old cookie.
	const sessionCodec = basicAuthCredentials
		? createSessionCodec({
				keyMaterial: await sessionKeyMaterial(),
				creds: basicAuthCredentials,
			})
		: undefined;

	// 面板改账号密码(第 4 期):写到哪每次现问(话按此刻的语言取),写回配置文件后由会话路由换签名器。
	const changeCredentials = sessionCodec
		? async (creds: { username: string; password: string }) => {
				const target = resolveCredentialsTarget({ env });
				if (!target.ok) return target;
				await persistDashboardCredentials(target.path, creds);
				log.info(logText("log.host.credentialsSaved"), {
					event: "host.credentials_saved",
					path: target.path,
				});
				return ok();
			}
		: undefined;
	return {
		staticDir: effectiveWebDistDir,
		desktopToken,
		basicAuthCredentials,
		sessionCodec,
		changeCredentials,
		allowedOrigins,
		wsTicketStore,
	};
}

/** ADR-0022：先让健康检查、登录和迁移进度可用，数据就绪后再开放业务接口和两种 WS。 */
export async function startHttpHost(runtime: AppRuntime, options: HttpHostOptions) {
	const { bootstrap, generation, drainTimeoutMs, logChannel } = options;
	const log = runtime.serviceCtx.logger;
	const { wsTicketStore, ...shell } = await dashboardShell(runtime, options);
	let migrating = generation.kind === "create";
	let progress: MigrationProgress | undefined;
	let currentApp = createStartupApp(runtime, {
		...shell,
		message: () => {
			if (!migrating) return t("startup.starting");
			if (!progress) return t("startup.migrating");
			const { done, total, label } = progress;
			return t("startup.migratingStep", { done, total, label });
		},
		details: () => ({
			phase: migrating ? "migrating" : "starting",
			progress: progress
				? {
						step: Math.min(progress.done + 1, progress.total),
						total: progress.total,
						label: progress.label,
					}
				: null,
		}),
	});

	// Hono 默认使用 node:http，未配置 HTTP/2 或 HTTPS。
	const server = serve({
		fetch: (request, env) => currentApp.fetch(request, env),
		hostname: bootstrap.server.host,
		port: bootstrap.server.port,
	}) as HttpServer;
	// once 同时监听 error。端口冲突时让 startServer 拒绝，走同一条开机失败清理路径。
	await once(server, "listening");
	// 迁移或后续装配失败也必须释放端口，启动器要在同一进程里回退。
	let wsServer: ReturnType<typeof createWsServer> | undefined;
	runtime.serviceCtx.onDispose(() => drainHttp(server, wsServer, drainTimeoutMs, log), "drain");
	const info = server.address();
	if (!info || typeof info === "string") throw new Error("Missing TCP listening address");
	const { address, port } = info;
	log.info(logText("log.host.listening"), {
		event: "host.listening",
		url: `http://${address}:${port}`,
		address,
		port,
	});

	return {
		port,
		reportMigration(step: MigrationProgress) {
			progress = step;
		},
		finishMigration() {
			migrating = false;
			progress = undefined;
		},
		publish(
			app: Omit<CreateAppOptions, keyof AppShellOptions | "wsTicketStore">,
			upgrades: ExtensionUpgrades,
			resources: ResourceMonitor,
		) {
			currentApp = createApp(runtime, { ...app, ...shell, wsTicketStore });
			upgrades.attach(server);
			wsServer = createWsServer({
				loginSource: (key) => runtime.sourceRegistry.get(key)?.auth,
				httpServer: server,
				bus: runtime.bus,
				serviceCtx: runtime.serviceCtx,
				resources,
				authRequired: !!shell.basicAuthCredentials,
				wsTicketStore,
				allowedOrigins: shell.allowedOrigins,
				desktopToken: shell.desktopToken,
				logChannel,
			});
		},
	};
}

/**
 * {@link resolveWebDistDir} 之上再加一道存在性探测。
 *
 * 分两种来源区别对待:**用户点名的目录照单全收**(空着也是他的决定,我们不替他改主意);
 * **跟着载荷算出来的那个只是推断**,里面没有 `index.html` 就说明这份载荷根本没带前端 ——
 * 与其挂一个空壳目录让所有请求撞进 404,不如干脆不挂,日志里说清楚。
 */
async function resolveEffectiveWebDistDir(input: ResolveWebDistDirOptions): Promise<
	| { dir: string; source: "explicit" | "payload" }
	// 只有这一档要说出「我们本来打算挂哪个目录」——而走到这里时它就是上面算出来的那个:
	// 用户点名的目录已经在上一行 return 了。
	| { dir?: undefined; source: "disabled"; payloadDir: string }
> {
	const { dir, source } = resolveWebDistDir(input);
	if (source === "explicit" || (await hasReadableIndexHtml(dir))) return { dir, source };
	return { source: "disabled", payloadDir: dir };
}

async function hasReadableIndexHtml(dir: string): Promise<boolean> {
	try {
		await access(join(dir, "index.html"), constants.R_OK);
		return true;
	} catch {
		return false;
	}
}

/**
 * HTTP 排空:不再接新连接,空闲的 keep-alive 当场关,在途请求等它答完;WS 客户端先发关闭帧。
 * 到 `capMs` 还没关完的一律强断 —— 不回关闭帧的 WS 对端、挂着半截请求的连接,不断的话会把整个
 * 关停预算吃光。拓展自己挂的 upgrade 连接由拓展收摊时关,不归这里等。
 */
async function drainHttp(
	http: HttpServer,
	wsServer: ReturnType<typeof createWsServer> | undefined,
	capMs: number,
	log: Logger,
): Promise<void> {
	wsServer?.dispose();
	const closed = new Promise<boolean>((resolve) => http.close(() => resolve(true)));
	http.closeIdleConnections();
	let timer: NodeJS.Timeout | undefined;
	const timedOut = new Promise<boolean>((resolve) => {
		timer = setTimeout(() => resolve(false), capMs);
		timer.unref?.();
	});
	const inTime = await Promise.race([closed, timedOut]);
	clearTimeout(timer);
	if (inTime) return;
	const droppedWs = wsServer?.terminate() ?? 0;
	http.closeAllConnections();
	log.warn(logText("log.host.httpDrainTimeout"), {
		event: "host.http_drain_timeout",
		timeoutMs: Math.round(capMs),
		droppedWs,
	});
}

function mergeAllowedOrigins(
	configured: readonly string[] | undefined,
	desktopOrigin: string | undefined,
): string[] {
	const origins = [...(configured ?? [])];
	if (desktopOrigin && !origins.includes(desktopOrigin)) origins.push(desktopOrigin);
	return origins;
}
