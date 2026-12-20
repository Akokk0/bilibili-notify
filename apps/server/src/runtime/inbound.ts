import {
	type InboundHandlers,
	type ChatIdentity,
	type NotificationPayload,
	ok,
} from "@bilibili-notify/internal";
import { logText, t } from "../i18n/index.js";
import { createLinkPreviewer } from "../link-preview/link-previewer.js";
import { createLinkReplySender } from "../link-preview/link-reply.js";
import { type StatsOverview, roastOverviewFetcher } from "../routes/stats.js";
import { listLoginSources } from "../subscriptions/registry.js";
import type { AppRuntime } from "./bootstrap.js";
import {
	builtinCommandAliases,
	displayedBuiltinCommandAliases,
} from "./builtin-command-aliases.js";
import {
	type CommandDef,
	command,
	createCommandDispatcher,
	effectiveAliases,
} from "./command-dispatcher.js";
import { renderHelp } from "./command-help.js";
import { createLoginCommand } from "./login-command.js";
import { createMuteCommand } from "./mute-command.js";
import type { PipelineRuntime } from "./pipeline.js";
import { createReportCommand } from "./report-command.js";
import { createRoastCommandHandler } from "./roast-command.js";
import { createRoastDraftStore, DRAFT_TTL_MS } from "./roast-draft-store.js";
import { type RoastScheduler, createRoastScheduler } from "./roast-scheduler.js";
import { createStatusCommand, readLogins, readSourceHealth } from "./status-command.js";

interface InboundOptions {
	pipeline: PipelineRuntime;
	statsOverview: StatsOverview;
	masterIdentity: () => ChatIdentity | undefined;
	renderQueueDepth: () => number;
}

/** 主人私聊、群链接和定时锐评共用同一套发送入口与配置。 */
export async function startInboundServices(
	runtime: AppRuntime,
	{ pipeline, statsOverview, masterIdentity, renderQueueDepth }: InboundOptions,
) {
	const log = runtime.serviceCtx.logger;
	const roastDrafts = createRoastDraftStore({ dataRoot: runtime.dataRoot, logger: log });
	await roastDrafts.load();
	runtime.serviceCtx.onDispose(() => roastDrafts.close(), "flush");

	/** 服务端主动私聊主人(定时锐评、过期提醒)。发不出去由调用方各自兜住(不让它拖垮流程)。 */
	const tellMasterPayload = async (payload: string | NotificationPayload): Promise<void> => {
		const r = await pipeline.push.notifyMaster(payload);
		if (!r.ok)
			log.warn(logText("log.host.masterNotifyFailed"), { code: r.code, message: r.message });
	};
	// 审批预览要发的是渲染好的那一份(出图就发图),所以另有 payload 版;文字版只是它的字符串入参。
	const tellMaster = (text: string): Promise<void> => tellMasterPayload(text);

	const roastScheduler = createRoastScheduler({
		deps: { runtime, store: runtime.configStore },
		drafts: roastDrafts,
		logger: log,
		// 与手动锐评**同一个取数函数**(同一份缓存),直接调用。
		fetchOverview: roastOverviewFetcher(statsOverview, { runtime }),
		tellMaster,
		tellMasterPayload,
	});

	// 主人在他那条私聊通道上的身份 —— 只有这个 id 敲的指令算数。
	//
	const roastCommands = createRoastCommandHandler({
		drafts: roastDrafts,
		logger: log,
		masterIdentity,
		deliver: (draft) => roastScheduler.deliverApproved(draft),
	});

	const commands = builtinCommands(runtime, pipeline, roastScheduler, renderQueueDepth);
	const commandDispatcher = createCommandDispatcher({
		logger: log,
		masterIdentity,
		// 指令的回话回到发指令的那个私聊(来的那条连接 + 发信人),不是主人目标那条。
		sendToAddress: (connectionId, session, payload) =>
			pipeline.sendToAddress(connectionId, session, payload),
		config: () => runtime.configStore.getGlobals().commands,
		commands,
		// 审批的 y/n 作为第二道门 —— 有待审草稿时才认,没有时它只是个普通字母。
		confirmation: roastCommands.confirmation,
	});

	// 群里贴视频链接 → 回一张卡。回到来源群不走推送目标表:用收到这条消息的那条连接
	// 经派发器的 `sendToAddress` 直接发(群不必配成推送目标,主人定的:机器人在的所有群都算)。
	const linkPreviewer = createLinkPreviewer({
		logger: log,
		// 开关与呈现都从推送链路拿:随 config-changed 刷新的快照,呈现规则与推送的动态卡同源。
		settings: () => pipeline.linkPreview(),
		policyFor: (key) => pipeline.linkPolicyFor(key),
		// 认哪些链接、怎么查都归各集成登记的解析器(B 站的在它的来源里);封面也由解析器抓进图库。
		linkResolvers: runtime.linkResolvers,
		signal: runtime.serviceCtx.signal,
		renderer: () => pipeline.imageRenderer,
		presentation: () => pipeline.linkCardPresentation(),
		// 能力走 dispatcher 那条连接寻址(健康探测与 /api/connections/capabilities 用的是同一份),
		// 别在接线层再手写一条 —— 两条路会各自漂。
		capabilities: ({ connectionId }) => pipeline.connectionCapabilities(connectionId),
		probeCapabilities: ({ connectionId }) => pipeline.probeConnectionCapabilities(connectionId),
		send: createLinkReplySender(pipeline),
	});

	// adapter 们交出来的是同一个形状:私聊进指令分发,群进链接解析。「从哪儿来」全在
	// `meta` 里 —— 平台曾经由接线层另传一个参数补上,那是把同一件事说了两遍,而且那个
	// 参数是闭集,桥后面挂着的平台塞不进去。
	//
	// 处理一条入站消息是发出去不等的后台活(回指令、出卡片、落草稿都在里面),登记进 track:关停等它
	// 收尾,各写道才关门。两个入口自己吞了大部分失败,这里再接一道 —— 以前这两条连 catch 都没有。
	const inbound: Required<InboundHandlers> = {
		private(msg, meta) {
			if (pipeline.targetTests.receive("private", msg, meta)) return;
			runtime.serviceCtx.track(
				commandDispatcher.handleMessage(msg, meta).catch((err) => {
					log.warn(logText("log.host.privateHandlerFailed"), { error: err });
				}),
			);
		},
		group(msg, meta) {
			if (pipeline.targetTests.receive("group", msg, meta)) return;
			runtime.serviceCtx.track(
				linkPreviewer
					.handleMessage({
						...msg,
						connectionId: meta.connectionId,
					})
					.catch((err) => {
						log.warn(logText("log.host.groupHandlerFailed"), { error: err });
					}),
			);
		},
	};

	runtime.serviceCtx.onDispose(() => roastScheduler.stop(), "stop");
	roastScheduler.start();
	const changes = runtime.bus.on("config-changed", ({ scope }) => {
		// 全局那条(roastSchedule)与 per-UP 那些(subscriptions)各自都可能增删改。
		if (scope === "globals" || scope === "subscriptions") roastScheduler.reconcile();
		// 别名进了触发词表,得重建;前缀与总开关是现读的,不用管。
		// reconcile 自己吞异常 —— 这里是总线回调,抛出去会被 unhandledRejection
		// 处理器变成一次进程退出。
		if (scope === "globals") commandDispatcher.reconcile();
	});
	runtime.serviceCtx.onDispose(() => changes.dispose(), "stop");

	// 过期草稿:每小时清一轮,清掉的**告诉主人一声**。悄悄消失的话他只会以为
	// 这期又没发 —— 那正是这个功能要消除的沉默。
	runtime.serviceCtx.setInterval(
		() => {
			// 清扫写草稿库,登记进 track:关停等它写完,草稿库才关门。
			runtime.serviceCtx.track(
				roastDrafts
					.sweep()
					.then(async (dead) => {
						for (const d of dead) {
							await tellMaster(
								t("roast.draftExpired", { id: d.id, hours: DRAFT_TTL_MS / (60 * 60 * 1000) }),
							);
						}
					})
					.catch((err) => {
						log.warn(logText("log.host.draftSweepFailed"), { error: err });
					}),
			);
		},
		60 * 60 * 1000,
	);

	return {
		inbound,
		commands,
		// 面板的「试一次」与定时任务共用调度器。
		runRoastNow: (subscriptionId?: string) =>
			subscriptionId ? roastScheduler.runSoloOnce(subscriptionId) : roastScheduler.runBoardOnce(),
	};
}

function builtinCommands(
	runtime: AppRuntime,
	pipeline: PipelineRuntime,
	roastScheduler: RoastScheduler,
	renderQueueDepth: () => number,
) {
	const log = runtime.serviceCtx.logger;
	// 自引用:帮助要列出「包括它自己在内」的全部指令,所以先建表再往里塞。
	//
	// **所有 push 必须排在下面 createCommandDispatcher 之前** —— 它在构造时就把
	// 指令表编译好(解析签名、排触发词)。之后再 push 的指令会出现在帮助里,
	// 却永远不响应,而帮助里看得见恰恰让人不往这上面想。
	const commands: CommandDef[] = [];
	commands.push(
		command({
			name: "help",
			aliases: builtinCommandAliases("help"),
			get displayAliases() {
				return displayedBuiltinCommandAliases("help");
			},
			get parameterLabels() {
				return {
					get name() {
						return t("service.index.text.1");
					},
				};
			},
			signature: "[name:string]",
			get description() {
				return t("service.index.text.2");
			},
			example: "mute",
			// values.name 由签名推出来,是 string | undefined —— 不用断言、不用 typeof。
			// 报错里显示的是「指令名」那个显示名,不是 name。
			run: async (values, { reply }) => {
				// 前缀与别名都**现读**:主人改完前缀,帮助恰恰是他第一个会看的东西,
				// 而列出一批已经被他改掉的别名等于教他敲没反应的词。
				const cfg = runtime.configStore.getGlobals().commands;
				const entries = commands.map((c) => ({
					...c,
					aliases: effectiveAliases(c, cfg.aliases),
					displayAliases: cfg.aliases[c.name] ?? c.displayAliases ?? c.aliases,
				}));
				await reply(renderHelp(entries, cfg.prefix, values.name));
				// 查不到的指令名也是正常的回答(`renderHelp` 指路),不算办不成。
				return ok();
			},
		}),
	);
	// 静音的闸装在 push 里(见 pipeline.ts),这里只是改状态的入口。
	commands.push(
		createMuteCommand({
			muteState: pipeline.muteState,
			timezone: () => runtime.configStore.getGlobals().timezone,
		}),
	);
	commands.push(
		createStatusCommand({
			probe: () => ({
				// 带登录口的来源各一行,现读登记表;状态交中立的 `AuthState`,一行人话由 `status` 指令按状态拼(`renderStatus`)。
				logins: readLogins(listLoginSources(runtime.sourceRegistry.list()), log),
				sources: readSourceHealth(runtime.sourceRegistry.list(), log),
				// 没装 Chrome 就没有渲染队列。
				renderQueue: renderQueueDepth(),
				connections: runtime.configStore
					.getConnections()
					.filter((a) => a.enabled)
					// **没探测过 / 探不了 ≠ 断了**。webhook 这类平台压根不支持探测,probeState 是
					// 没有或 `unsupported`;当成断线的话主人会永远看见一条假报警。
					.map((a) => ({ name: a.name, ok: a.probeState?.status !== "unreachable" })),
				mutedUntil: pipeline.muteState.mutedUntil(),
			}),
		}),
	);
	commands.push(
		createReportCommand({
			logger: log,
			// 审批开着时,草稿连同「回复 y <id>」由调度器自己私聊出去,指令层不再补一句。
			run: (days) => roastScheduler.runBoardOnce(days),
		}),
	);
	commands.push(
		createLoginCommand({
			logger: log,
			// 带登录口的来源现读登记表(来源可以来去),不再直读 B 站登录系统。
			sources: () => listLoginSources(runtime.sourceRegistry.list()),
		}),
	);

	return commands;
}
