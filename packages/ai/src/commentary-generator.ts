import {
	type AIProviderId,
	type APIFlavorId,
	fail,
	isDeepSeekFlash,
	type Logger,
	ok,
	type Result,
	type ServiceContext,
	type ThinkingLevel,
} from "@bilibili-notify/internal";
import { packageText } from "@bilibili-notify/internal/texts";
import type OpenAI from "openai";
import {
	buildCommentMemoryGuidance,
	COMMENT_MEMORY_TOOL_NAMES,
	COMMENT_MEMORY_TOOLS,
	type CreatorMemoryOpExecutor,
	executeCommentMemoryTool,
} from "./creator-memory-tools";
import { cancelledOf, fatalOf, ModelRefusal, sanitizeErr } from "./error-utils";
import { withOutputLanguage } from "./persona-presets";
import {
	buildCreatorContextAddition,
	buildGeneratorSystemPrompt,
	clipTitle,
	stripTitleDecoration,
	TITLE_PROMPT,
} from "./prompt-builder";
import type { PromptNouns } from "./prompt-nouns";
import {
	type CallToolOptions,
	CommentWrapUpError,
	ProfileFailoverError,
	ProtocolRunner,
	type ToolCallOutput,
} from "./protocol-runner";
import { buildProviderParams } from "./providers";
import { buildResponsesReasoning, responsesOutputText } from "./responses-api";
import { COMMENT_SEARCH_NOTE, TITLE_EXCHANGE_LABELS } from "./tool-texts";
import { type AiTool, type CreatorReader, executeTool, renderToolDefinitions } from "./tools";
import {
	type AiUsageRecord,
	type AiUsageScene,
	formatUsageLine,
	readTokenUsage,
	type TokenUsage,
	withAiUsage,
} from "./usage";
import {
	READ_URL_TOOL,
	WEB_SEARCH_TOOL,
	type WebSearchExecutor,
	type WebSearchSourceRef,
} from "./web-search";

/** 起标题的硬超时。它只是个装饰,不值得让主人为它等到聊天那档 120s。 */
const TITLE_TIMEOUT_MS = 20_000;

/**
 * 结构化生成({@link CommentaryGenerator.generateRaw})的硬超时 —— **刻意远大于
 * 聊天那档 120s**。
 *
 * 走了流式之后它只管到**响应头**,
 * 是兜「网关连响应头都不给」的那一种死法;真正看着生成的是分片看门狗。放这么宽是
 * 因为这条路的调用本来就长:真机上(2026-08-19)硅基流动 + Kimi 写一份 skin.json
 * 没能在 120s 内吐完,而当时它还是非流式 —— 整份生成完才回响应头,那道闸于是压满
 * 全程,主人等了 12 分钟只等来一句 Request timed out.。
 */
const STRUCTURED_TIMEOUT_MS = 300_000;

/**
 * 按 {@link AiToolResult.restrictTools} 的语义收窄工具表:**交集,只减不加**。
 *
 * `allowed` 不给就原样返回;写了个不在表上的名字 = 当没写 —— 这一行是「用户可写
 * 的数据永远不能扩大能力面」这条铁律的落点,别改成并集。
 *
 * 住在这个文件而不是 `tools.ts`:那张表在本包里被四份测试整体 mock 掉,往它上面
 * 加导出等于给下一个写 `vi.mock("../tools")` 的人埋一颗「No export is defined」。
 */
function narrowTools(
	tools: OpenAI.ChatCompletionFunctionTool[],
	allowed?: readonly string[],
): OpenAI.ChatCompletionFunctionTool[] {
	if (!allowed) return tools;
	const keep = new Set(allowed);
	return tools.filter((t) => keep.has(t.function.name));
}

export type ConversationRole = "user" | "assistant";
/** 一条多轮对话消息。{@link CommentaryGenerator.chatStateless} 的入参元素。 */
export interface ConversationMessage {
	role: ConversationRole;
	content: string;
}

export type AiScene = "post" | "liveSummary";

/** 平台中立的人格配置。 */
export interface CommentaryPersonaSettings {
	/** AI 名字 */
	name?: string;
	/** 称呼用户的方式 */
	addressUser?: string;
	/** AI 的自称 */
	addressSelf?: string;
	/** 性格特点，逗号分隔 */
	traits?: string;
	/** 口头禅 */
	catchphrase?: string;
	/** 基础人格描述 */
	customBase?: string;
	/** 追加到人格提示词末尾的额外提示词（高级） */
	extraPrompt?: string;
}

export interface AiConnectionSettings {
	apiKey: string;
	baseURL: string;
	model: string;
	// 没有 temperature:请求里一律不发、走服务商默认 —— Claude Opus 4.7 起的模型与
	// OpenAI 推理模型收到它直接 400。想调的主人写进 `extraParams`。

	/**
	 * 服务商。决定「开思考」翻译成哪家的方言 —— 四家四种写法,没有通用解
	 * (见 `./providers`)。`custom` 是兜底,不发任何方言参数,只认 {@link extraParams}。
	 */
	provider: AIProviderId;

	/**
	 * 走哪套 wire 协议。缺省 `chat`(chat completions,现状);`responses` 走
	 * `/responses` —— 思考在那边是标准字段(`reasoning.effort`),不再吃上面
	 * provider 的 chat 方言,custom 档案的思考开关也因此在这条路上可用。
	 */
	apiFlavor?: APIFlavorId;

	/** 开启模型的深度思考。具体发什么字段由 {@link provider} 决定。 */
	enableThinking: boolean;

	/**
	 * 思考深度,统一三档。等级枚举派(OpenRouter / DeepSeek)与 token 预算派
	 * (火山 / 硅基)各自映射,主人换 provider 时这个设置不作废。
	 */
	thinkingLevel: ThinkingLevel;

	/**
	 * 主人手写的一段 JSON,原样摊进**请求体顶层**。方言适配的兜底口:适配之外的
	 * 服务商、以及联网搜索这种分裂到没法统一的能力都走这里。写错不会拖垮请求,
	 * 只是这一次不带它(并记一条日志)。
	 */
	extraParams?: string;

	/** 向支持视觉的模型直接发送图片。 */
	enableVision: boolean;
	/** Prefer DeepSeek hosted tools when the caller requests web access. */
	nativeWeb?: boolean;
	/** Request the provider’s high-level input/output review. */
	safetyCheck?: boolean;
}

/**
 * CommentaryGenerator 的运行时配置。
 * 不包含 logLevel(由宿主在外部配置 logger)。
 */
export interface CommentaryGeneratorSettings extends AiConnectionSettings {
	persona: CommentaryPersonaSettings;
	dynamicPrompt: string;
	liveSummaryPrompt: string;
	/** 多轮对话最多发送的历史轮数，每轮包含一问一答。 */
	maxHistory: number;
	lightConnection?: AiConnectionSettings;
	fallbackConnection?: AiConnectionSettings;
	lightForCommentary?: boolean;
}

/**
 * 单次 comment() 调用的运行时覆盖。作品与直播装配层在单条订阅的推送过程中构造
 * 一份只包含「与全局不同」的字段的 override，传给 comment() 后仅对该次调用生效。
 *
 * 未指定的字段都从 CommentaryGenerator.config 取，model 也走同一规则。
 * persona 是「整体替换」而非字段级合并 —— adapter 在产生 override 之前已经做完
 * preset / inherit / partial 折叠（见 `@bilibili-notify/internal#resolve`)。
 */
export interface CreatorCommentFields {
	/** 创作者的显示名称，用于区分创作者与当前 AI 人设的同名词。 */
	creatorName?: string;
	/** 用户在单创作者设置里手写的补充提示词，叠加在当前人格之上，不由女仆自动改写。 */
	prompt?: string;
	/** 关于该创作者的长期记忆列表。 */
	memories?: ReadonlyArray<{
		id?: string;
		content: string;
		source: "chat" | "comment" | "manual";
		updatedAt?: string;
	}>;
	/** 近期已生成的作品点评记录，用于连续性与避免重复用梗。 */
	recentComments?: ReadonlyArray<{
		postSummary: string;
		comment: string;
		url?: string;
		createdAt: string;
	}>;
}

export interface CommentaryCallOverride {
	persona?: CommentaryPersonaSettings;
	dynamicPrompt?: string;
	liveSummaryPrompt?: string;
	model?: string;
	/** 单个创作者的手写提示词、长期记忆与近期点评上下文（仅作品点评场景注入）。 */
	creatorContext?: CreatorCommentFields;
	/** 作品点评期间边点评边维护长期记忆的执行器（仅 post 场景挂载）。 */
	onCreatorMemoryOp?: CreatorMemoryOpExecutor;
	/**
	 * 这一次调用的思考开关 / 深度,压过全局配置。dashboard 聊天用它 —— 聊天页的
	 * 思考设置与自动生成(点评 / 总结)分了家,不传则照旧用全局的。方言翻译仍按
	 * 全局 provider 走:override 决定「想不想 / 想多深」,不决定「怎么说」。
	 */
	enableThinking?: boolean;
	thinkingLevel?: ThinkingLevel;
	/**
	 * 这一次调用允不允许联网搜索(挂 `web_search` 工具)。自动生成路径(点评 / 总结 /
	 * 锐评)按 `ai.search.scenes.*` 的场景开关传;开了但执行器不在
	 * (没填 key / 没接 source)时静默不挂,不报错 —— 推送链路不因搜索没配置而断。
	 */
	webSearch?: boolean;
	/**
	 * 这一次调用的硬超时(毫秒),压过协议执行器的默认死线。给「慢是常态」的调用用
	 * (结构化生成一份 skin.json 要几分钟),不是性能旋钮 —— 别顺手调大聊天那档,
	 * 那边一慢就该早点让主人知道。
	 */
	timeoutMs?: number;
	/**
	 * 调用方的取消信号。掐了就断开到模型的请求,并抛带 `cancelled` 记号的错 ——
	 * 不回落、不降级、不按限流重来:用户点了「停」之后再发一个请求,烧的是他自己的 key。
	 */
	signal?: AbortSignal;
}

/**
 * 一次工具调用的两拍。dashboard 的聊天靠它把「她正在查什么」讲出来。
 *
 * 工具轮**不产生给人看的正文**,所以那几秒在界面上跟「模型卡住了」长得一模一样。
 * 分 start / end 两拍而不是查完一次性报:查订阅要走一趟来源,慢起来好几秒,
 * 那正是最需要反馈的一刻。
 */
export type ToolTraceEvent =
	| {
			phase: "start";
			/** 本次调用内唯一,end 靠它认回自己的 start。 */
			id: string;
			name: string;
			/** 已按 `onToolCall` 那份规则归一成字符串,与真正交给工具的完全一致。 */
			args: Record<string, string>;
			/**
			 * 给人看的名字,取自工具自己的标签。认不出的工具(模型编的名字)不带 ——
			 * 界面回落显示工具原名。存下来的字不跟着以后改名或换语言变,所以随痕迹落盘。
			 */
			label?: string;
			/** 小条上补的那一格入参,翻好、空白规整过的**完整**文字;没有就不带,截短是界面的事。 */
			argText?: string;
	  }
	| {
			/**
			 * 慢工具的活口 —— start 与 end 之间可以来任意多拍(也可以一拍都没有)。
			 * **不落盘**:它是「此刻」的东西,存进历史只会变成一条过期的数字。
			 */
			phase: "progress";
			id: string;
			/** 这个工具到此刻已经产出多少字符。 */
			chars: number;
	  }
	| {
			phase: "end";
			id: string;
			ok: boolean;
			/**
			 * 失败时的那句话(`ok` 为假才有)—— 与喂回给模型的工具输出是同一句,让界面也能
			 * 把「为什么没查到」亮给主人,而不是只画一个叉。
			 */
			message?: string;
			/**
			 * `web_search` 专属:这次搜到的来源(标题 + 链接)。给界面画「来源列表」
			 * 用的结构化出口 —— 回灌给模型的那份是排好版的字符串,界面没法再拆。
			 */
			sources?: WebSearchSourceRef[];
	  };

export interface CommentaryProvider {
	comment(
		content: string,
		scene?: AiScene,
		imageUrls?: string[],
		override?: CommentaryCallOverride,
		sourceKeys?: readonly string[],
	): Promise<string>;
}

export interface CommentaryGeneratorOptions {
	serviceCtx: ServiceContext;
	config: CommentaryGeneratorSettings;
	onUsage?: (record: AiUsageRecord) => void;
	/** 按这次涉及的来源键现取提示词叫法;不给键表示聊天 / 试一句的全局范围。 */
	nouns: (sourceKeys?: readonly string[]) => PromptNouns;
	/** 给人看的工具小条叫法,与提示词分开取当前语言;空键列表落中性词。 */
	toolNouns?: (sourceKeys: readonly string[]) => Pick<PromptNouns, "creatorNoun" | "postNoun">;
}

/**
 * 进度回调的步长(字符)。
 *
 * 每来一片就报一次的话,这一个数字会一路放大成「每个 token 一帧 SSE + 一次聊天
 * 页全量重渲」,而一趟皮肤生成有几千片。界面上那个数字过千之后本来就只显示到
 * 0.1k(见 messages.tsx 的 formatChars),也就是每 100 字才动一格 —— 按同一个
 * 粒度报,主人看到的东西不变,帧数少一到两个数量级。
 */
const PROGRESS_STEP_CHARS = 100;

/**
 * 无状态多轮的可选项 —— {@link CommentaryGenerator.chatStateless}、
 * {@link CommentaryGenerator.chatStatelessStream} 与内部实现**共用这一份**。
 *
 * 三处各摆一个内联字面量的时候,加一个开关要改三处签名 + 三份文档;而漏掉
 * 内部实现那份不会报错(多余属性只在字面量直接赋值时检查),症状是「传得进去、
 * 里层不认」。
 */
export interface ChatStatelessOptions {
	documentId?: string;
	imageUrls?: string[];
	/**
	 * 正文分片回调。只喂**给人看的正文** —— 工具轮不产生正文,那几轮自然静默
	 * (想知道那段时间她在查什么,听 {@link ChatStatelessOptions.onToolEvent})。
	 */
	onDelta?: (text: string) => void;
	/** 工具轮的旁听席,见 {@link ToolTraceEvent}。不传就什么都不报。 */
	onToolEvent?: (ev: ToolTraceEvent) => void;
	/**
	 * 思考流(DeepSeek 式「先想后说」的那段草稿)。分片实时回调,**不混进**
	 * onDelta —— 正文是要落盘、要当上下文回传给模型的,思考不是。
	 * 模型没开思考 / 网关不吐这个字段时自然一声不响。
	 */
	onReasoning?: (text: string) => void;
	/** 这一次的思考开关 / 深度,压过生成器的全局设置。见 {@link CommentaryCallOverride}。 */
	thinking?: { enableThinking: boolean; thinkingLevel: ThinkingLevel };
	/** 这一次允不允许联网搜索。聊天页那颗胶囊是会话级的,按消息传进来。 */
	webSearch?: boolean;
	/**
	 * 调用方注入的额外工具(见 {@link AiTool})。**只有流式那条路**开这个口:
	 * 它的收件人是 dashboard 的聊天,坐在 cookie session 后面,只有主人本人
	 * 能说话;推送那两条路(试推送的 chat、点评的 comment)的回复是发到群里的,
	 * 点评的上下文更是外部可控的动态正文,写能力挂上去等于把口子开给任何人。
	 */
	extraTools?: readonly AiTool[];
	/**
	 * 顶掉女仆人格,直接用这段当 system。**专职模式**用(一个窗口只干一件事,
	 * 比如皮肤工坊):人格不进上下文,模型就不会一边扮女仆一边干活。
	 * 注意它顶掉的是整段 —— 连「可以用 Markdown」这类约定也得自己写上。
	 */
	systemPrompt?: string;
	/**
	 * **追加**在 system 末尾的一段(女仆技能的正文走这条路)。
	 *
	 * 与 {@link systemPrompt} 的区别是「追加」而非「顶掉」:人格照旧在场
	 * (ADR-0001 决策 14)。顶掉的话主人打一条斜杠命令,女仆就突然不是女仆了 ——
	 * 而他要的只是「按这套步骤做事」。
	 */
	systemSuffix?: string;
	/**
	 * 开局就把工具表收窄到这些名字(**交集,只减不加**,同
	 * {@link AiToolResult.restrictTools})。
	 *
	 * 给斜杠命令那条路用:主人已经点名了要哪条技能,再让模型自己调一次
	 * 「读取技能」是白烧一轮。
	 */
	restrictTools?: readonly string[];
	/**
	 * 这次的工具轮数上限;不给 = {@link MAX_TOOL_ROUNDS}。
	 *
	 * 卡片皮肤工坊从零做一整套至少要 8 把工具调用(元信息一把、七种卡各一把),
	 * 默认的闸正好卡死它(ADR-0015 决策 23 的 🔗)。其余路照旧用默认值。
	 */
	maxToolRounds?: number;
	/**
	 * 挂不挂核心与提供方的只读工具。默认挂;专职模式关掉之后,工具表只剩
	 * {@link AiTool} 注入的那些 —— 少一个口子,就少一条把它带跑的路。
	 */
	builtinTools?: boolean;
	/**
	 * 带不带女仆人格。缺省带 —— 会话开局主人选「无人格」那一档才传 false。
	 * 关掉的只有性格,职责与工具铁律照旧(见 persona-presets 的 withPersona)。
	 *
	 * 与 `systemPrompt` 互不相干:后者整段顶掉时人格本来就不在场。
	 */
	persona?: boolean;
}

/**
 * 平台中立的 AI 点评 / 多轮对话核心。
 * 不依赖任何宿主框架;宿主负责配置 logger 与可选的订阅查询能力。
 */
export class CommentaryGenerator implements CommentaryProvider {
	private readonly logger: Logger;
	private config: CommentaryGeneratorSettings;
	private readonly nouns: CommentaryGeneratorOptions["nouns"];
	private readonly runner: ProtocolRunner;
	private readonly onUsage: CommentaryGeneratorOptions["onUsage"];

	private creatorReader: CreatorReader | null = null;
	/** 联网搜索执行器的热读口,同 {@link creatorReader} 的纪律。 */
	private webSearchAccessor: (() => WebSearchExecutor | null) | null = null;
	/** 提供方只读工具的热读口;没接过时就是空表。 */
	private providedToolsAccessor: (() => readonly AiTool[]) | null = null;

	constructor(opts: CommentaryGeneratorOptions) {
		this.config = opts.config;
		this.logger = opts.serviceCtx.logger;
		this.nouns = opts.nouns;
		this.onUsage = opts.onUsage;
		this.runner = new ProtocolRunner(this.logger, opts.toolNouns);
	}

	private callAPI(
		scene: AiUsageScene,
		...args: Parameters<ProtocolRunner["run"]>
	): Promise<string> {
		return withAiUsage(scene, this.onUsage, () => this.runner.run(...args));
	}

	/**
	 * 注入订阅**查询**能力(adapter 在启动后调用)。不调用时 `list_subscriptions`
	 * 之类的工具会一口咬定「当前没有订阅」—— 那种答案比不会答更糟,因为它听起来
	 * 像个事实,所以每个 adapter 都必须接。
	 *
	 * 只有查询,没有写入:工具表是只读的(见 tools.ts 的 `executeTool` 文档)。
	 */
	setCreatorReader(reader: CreatorReader): void {
		this.creatorReader = reader;
	}

	/**
	 * 注入联网搜索能力(adapter 在启动后调用)。**每次工具调用现取**,不是接线
	 * 那一刻的快照 —— 搜索后端 / key 是运行期随时改的配置,快照会让「刚填的 key
	 * 不生效,重启才行」。
	 *
	 * 返回 null = 此刻没配置(没填 key)。这一侧的表现是**静默不挂工具**,
	 * 而不是报错:推送链路不因搜索没配置而断。
	 */
	setWebSearchSource(get: () => WebSearchExecutor | null): void {
		this.webSearchAccessor = get;
	}

	/**
	 * 接上宿主登记的只读工具。**每次顶层请求现取**,不在接线时拍快照 —— 提供方
	 * 随运行上下文登记与撤销,快照会让刚登记的工具等到重启才出现。
	 */
	setProvidedTools(get: () => readonly AiTool[]): void {
		this.providedToolsAccessor = get;
	}

	private providedTools(): readonly AiTool[] {
		return this.providedToolsAccessor?.() ?? [];
	}

	/** Resolve the two user permissions against the model and backend used for this request. */
	private searchTools(
		want: boolean | undefined,
		connection: AiConnectionSettings = this.config,
		model = connection.model,
	): Pick<CallToolOptions, "tools" | "webSearch"> {
		if (!want) return { tools: [] };
		const webSearch = this.webSearchAccessor?.();
		if (connection.nativeWeb && isDeepSeekFlash(connection.provider, model)) {
			return { tools: [WEB_SEARCH_TOOL, READ_URL_TOOL], webSearch: webSearch ?? undefined };
		}
		if (!webSearch) return { tools: [] };
		return {
			webSearch,
			tools: webSearch.readUrl ? [WEB_SEARCH_TOOL, READ_URL_TOOL] : [WEB_SEARCH_TOOL],
		};
	}

	/** 替换运行时配置(宿主在 dashboard 编辑后调用)。 */
	updateConfig(config: CommentaryGeneratorSettings): void {
		this.config = config;
		this.runner.clearClients();
		const { name, traits } = config.persona;
		this.logger.info(packageText("ai.log.configUpdated"), {
			name: name === undefined ? undefined : sanitizeErr(name, config),
			model: config.model,
			traits: traits === undefined ? undefined : sanitizeErr(traits, config),
		});
		// 不传参 = 无场景、未挂工具那一版;聊天那条路发出去的会多一段工具铁律。
		this.logger.debug(packageText("ai.log.systemPrompt"), {
			stage: "updated",
			prompt: sanitizeErr(this.getSystemPrompt(), config),
		});
	}

	/**
	 * 启动钩子:打印人格信息。生成器自己不持有任何需要收拾的资源(没有定时器、
	 * 没有会话),所以没有配对的 `stop()` —— 宿主扔掉引用即可。
	 */
	start(): void {
		this.logger.info(packageText("ai.log.started"), { model: this.config.model });
		this.logger.debug(packageText("ai.log.systemPrompt"), {
			stage: "started",
			prompt: sanitizeErr(this.getSystemPrompt(), this.config),
		});
	}

	/**
	 * 获取指定场景的 system prompt。
	 * 始终以人格配置为基础，场景补充说明叠加在其后。
	 * 不传参 = 无场景、未挂工具、只用纯文本、带人格的那一版。
	 */
	getSystemPrompt(
		opts: {
			scene?: AiScene;
			/** per-call 覆盖 persona/prompt,未指定字段回退到 this.config。 */
			override?: CommentaryCallOverride;
			/** 这次涉及的来源;不给表示全局范围。 */
			sourceKeys?: readonly string[];
			/**
			 * 调用方会渲染 Markdown 吗?只有 dashboard 的聊天会,所以只有那一条路传它。
			 * 缺省(推送、点评、总结、试推送)一律保持「只用纯文本」那条叮嘱。
			 */
			allowMarkdown?: boolean;
			/**
			 * 这条路真的给模型挂了工具吗?只有 `chat()` / `chatStateless()` 会。
			 * 缺省(点评、总结、推送)一律告诉模型「你没有工具」—— 否则它会照着工具
			 * 铁律去演一遍「我先查查订阅列表」,而手上根本没有那个工具。
			 */
			withTools?: boolean;
			/**
			 * 这次带人格吗?缺省带。只有 dashboard 的聊天会传 false —— 主人开局
			 * 选了「无人格」那一档(见 persona-presets 的 buildSystemPrompt 的同名参数)。
			 */
			withPersona?: boolean;
		} = {},
	): string {
		return withOutputLanguage(
			buildGeneratorSystemPrompt(this.config, opts.override, this.nouns(opts.sourceKeys), opts),
		);
	}

	/**
	 * 单次 AI 调用，不保存历史。
	 * 供 dynamic/live 插件调用。`override` 可携带 per-UP 的 persona/prompt/model。
	 */
	async comment(
		content: string,
		scene?: AiScene,
		imageUrls?: string[],
		override?: CommentaryCallOverride,
		sourceKeys?: readonly string[],
	): Promise<string> {
		const config = this.config;
		const connection =
			scene && config.lightForCommentary && override?.model === undefined
				? (config.lightConnection ?? config)
				: config;
		/**
		 * 自动生成路径的联网搜索:开着且执行器在,才**首次**给这条路挂工具 —— 且工具表
		 * **只有 web_search**,核心与提供方的只读工具不顺带塞进来(那会静默改变
		 * 点评的行为面)。
		 *
		 * system prompt 仍是 NO_TOOL_LAW(「就眼前素材直接作答」),与工具铁律
		 * 无关 —— 那条铁律讲的是订阅查询。这里补一行**只讲搜索**的授权,后到的
		 * 指令压过前面的「直接作答」,不动人格层。
		 */
		const search = this.searchTools(override?.webSearch, connection, override?.model);
		const searchNote = search.tools.length ? COMMENT_SEARCH_NOTE : "";
		const memoryExecutor = scene === "post" ? override?.onCreatorMemoryOp : undefined;
		const canManageMemory = Boolean(memoryExecutor);
		const creatorContext = override?.creatorContext;
		const contextNote =
			scene === "post" || scene === "liveSummary"
				? buildCreatorContextAddition(creatorContext, {
						canManageMemory,
						includeRecent: scene === "post",
					})
				: "";
		const memoryGuidance = canManageMemory ? `\n${buildCommentMemoryGuidance()}` : "";
		const nouns = this.nouns(sourceKeys);
		const baseSystemPrompt = buildGeneratorSystemPrompt(config, override, nouns, { scene });
		const systemPrompt = baseSystemPrompt + searchNote + memoryGuidance;
		this.logger.debug(packageText("ai.log.commentStarted"), {
			scene: scene ?? "default",
			contentLength: content.length,
			images: imageUrls?.length ?? 0,
			override: Boolean(override),
			webSearch: search.tools.length > 0,
			memoryTools: canManageMemory,
		});
		const label = () =>
			scene === "post"
				? packageText("ai.log.usage.label.post")
				: scene === "liveSummary"
					? packageText("ai.log.usage.label.liveSummary")
					: packageText("ai.log.usage.label.other");

		const memoryBudget = { ops: 0 };
		const persona = override?.persona ?? config.persona;
		const personaTerms = [persona.name, persona.addressSelf, persona.addressUser].filter(
			(term) => term !== undefined,
		);
		const toolOptions: CallToolOptions | undefined = canManageMemory
			? {
					tools: [...COMMENT_MEMORY_TOOLS, ...search.tools],
					...(search.webSearch ? { webSearch: search.webSearch } : {}),
					onToolCall: async (name, args) => {
						if (memoryExecutor && COMMENT_MEMORY_TOOL_NAMES.has(name)) {
							return executeCommentMemoryTool(name, args, memoryExecutor, memoryBudget, {
								personaTerms,
								creatorName: creatorContext?.creatorName,
							});
						}
						return fail("unsupported", `Unknown tool: ${name}`);
					},
				}
			: search.tools.length
				? search
				: undefined;

		let result: string;
		try {
			result = await this.callAPI(
				scene ?? "other",
				config,
				label,
				systemPrompt,
				[{ role: "user", content }],
				{
					toolOptions,
					connection,
					imageUrls,
					override,
					isComment: true,
					dynamicSystemSuffix: contextNote,
				},
			);
		} catch (err) {
			if (
				!canManageMemory ||
				err instanceof CommentWrapUpError ||
				err instanceof ProfileFailoverError ||
				fatalOf(err)
			)
				throw err;
			this.logger.warn("Comment memory tools rejected by provider; retrying without memory tools", {
				error: sanitizeErr(err, config),
			});
			result = await this.callAPI(
				scene ?? "other",
				config,
				label,
				baseSystemPrompt + searchNote,
				[{ role: "user", content }],
				{
					toolOptions: search.tools.length ? search : undefined,
					connection,
					imageUrls,
					override,
					isComment: true,
					dynamicSystemSuffix: buildCreatorContextAddition(creatorContext),
				},
			);
		}
		this.logger.debug(packageText("ai.log.responseReceived"), {
			stage: "comment",
			length: result.length,
		});
		return result;
	}

	/**
	 * 单发对话:一条消息进、一条回复出,不读也不留任何历史。自动挂上工具(核心与
	 * 提供方的只读查询;开了搜索再加
	 * web_search)。
	 *
	 * 只给 AI 页的「试推送」用 —— 回复直接推到 QQ / Telegram 这类不渲染 Markdown 的
	 * 地方,所以带工具铁律、保持「只用纯文本」。多轮对话只有 {@link chatStateless}
	 * 一条路。
	 */
	async chat(
		content: string,
		imageUrls?: string[],
		opts?: {
			/** 这一次允不允许联网搜索。静态策略也走按次口径。 */
			webSearch?: boolean;
		},
	): Promise<string> {
		const nouns = this.nouns();
		// withTools:这条路会挂工具定义,所以系统提示词也带上工具约定。
		const systemPrompt = buildGeneratorSystemPrompt(this.config, undefined, nouns, {
			withTools: true,
		});
		this.logger.debug(packageText("ai.log.chatStarted"), { length: content.length });

		// 搜索是**加装**:开了且执行器在,才在既有工具表上多出 web_search(与
		// chatStatelessImpl 同一口径)。
		const search = this.searchTools(opts?.webSearch);
		const provided = new Map(this.providedTools().map((t) => [t.definition.function.name, t]));
		const toolOptions: CallToolOptions = {
			tools: [
				...renderToolDefinitions(nouns),
				...search.tools,
				...[...provided.values()].map((t) => t.definition),
			],
			onToolCall: async (name, args, onProgress) => {
				const tool = provided.get(name);
				if (!tool) return executeTool(name, args, this.creatorReader);
				const out = await this.runAiTool(tool, args, onProgress, toolOptions);
				// 试推送只取文字:这条路发到纯文本聊天,不补带图消息。
				return out.ok ? ok({ text: out.text }) : out;
			},
			labelOf: (name) => provided.get(name),
			webSearch: search.webSearch,
		};
		const result = await this.callAPI(
			"testPush",
			this.config,
			() => packageText("ai.log.usage.label.testPush"),
			systemPrompt,
			[{ role: "user", content }],
			{ toolOptions, imageUrls },
		);

		this.logger.debug(packageText("ai.log.responseReceived"), {
			stage: "test-push",
			length: result.length,
		});
		return result;
	}

	/**
	 * 多轮对话:整段历史由调用方交出来,生成器用完即弃。
	 *
	 * 多轮对话**只有这一条路**。生成器自己不存任何历史 —— 历史住在调用方那里
	 * (dashboard 的会话落在磁盘上的 ConversationStore,重开浏览器记录还在),每一轮
	 * 整段交进来。{@link chat} 是单发,只给「试推送」用。
	 *
	 * 超长就按 maxHistory 截掉最旧的,不做摘要压缩 —— 截断就是截断,不为省上下文
	 * 再额外调一次模型。
	 */
	async chatStateless(
		messages: readonly ConversationMessage[],
		opts?: Pick<ChatStatelessOptions, "imageUrls" | "thinking" | "webSearch">,
	): Promise<string> {
		return this.chatStatelessImpl(messages, opts);
	}

	/**
	 * 与 {@link chatStateless} 同源,但正文**边生成边回调**。
	 *
	 * dashboard 的聊天用它:一次回答动辄十几秒,一次性甩出来的话,那十几秒里
	 * 页面上只有三个跳动的点,读起来像卡住了。
	 *
	 * 注意 `onDelta` 只喂**给人看的正文**。工具轮(查订阅、查直播状态)不产生
	 * 正文,那几轮自然静默 —— 想知道那段时间她在查什么,听 `onToolEvent`。
	 */
	async chatStatelessStream(
		messages: readonly ConversationMessage[],
		opts: ChatStatelessOptions & { onDelta: (text: string) => void },
	): Promise<string> {
		return this.chatStatelessImpl(messages, opts);
	}

	private async chatStatelessImpl(
		messages: readonly ConversationMessage[],
		opts?: ChatStatelessOptions,
	): Promise<string> {
		if (messages.length === 0) throw new Error(packageText("ai.commentary-generator.7"));

		const trimmed = messages.slice(-this.config.maxHistory * 2);
		// 这一路的收件人是 dashboard 的聊天界面,它渲染 Markdown。**只有这里**这么传 ——
		// 推送、点评、总结都落在缺省那一侧,继续拿到「只用纯文本」。
		// 专职模式(opts.systemPrompt)则整段顶掉人格,连 Markdown 那句约定也由它自带。
		const nouns = this.nouns();
		const baseSystem =
			opts?.systemPrompt ??
			buildGeneratorSystemPrompt(this.config, undefined, nouns, {
				allowMarkdown: true,
				withTools: true,
				withPersona: opts?.persona ?? true,
			});
		// 技能正文**追加**在人格之后,不顶掉它(见 systemSuffix 的文档)。
		const systemPrompt = opts?.systemSuffix ? `${baseSystem}\n\n${opts.systemSuffix}` : baseSystem;
		this.logger.debug(packageText("ai.log.historyPrepared"), {
			original: messages.length,
			sent: trimmed.length,
		});

		// 搜索是**加装**:开了且执行器在,才在既有工具表上多出 web_search。
		const search = this.searchTools(opts?.webSearch);
		// 注入工具同样是加装。按名字建索引,调用时**先查注入的**:同名时以调用方
		// 给的为准 —— 注入是显式意图,不该被内置表或提供方悄悄压过去。
		const extra = new Map((opts?.extraTools ?? []).map((t) => [t.definition.function.name, t]));
		const provided = new Map(
			(opts?.builtinTools === false ? [] : this.providedTools())
				.filter((t) => !extra.has(t.definition.function.name))
				.map((t) => [t.definition.function.name, t]),
		);
		/**
		 * 工具表**随这次请求现造**,而且是可变的 —— 注入的工具能在执行完之后把它
		 * 收窄(见 {@link AiToolResult.restrictTools});取轮时每轮现读,所以下一轮
		 * 即刻生效、零额外往返。工具调用之后本来就要再发一次请求把结果喂回去,那一次
		 * 顺路带上窄化的工具表。
		 *
		 * 收窄只活这一次调用:下一条用户消息重新走到这里,拿回完整的那份。
		 */
		const toolOptions: CallToolOptions = {
			documentId: opts?.documentId,
			tools: narrowTools(
				[
					...(opts?.builtinTools === false ? [] : renderToolDefinitions(nouns)),
					...search.tools,
					...[...provided.values()].map((t) => t.definition),
					...[...extra.values()].map((t) => t.definition),
				],
				opts?.restrictTools,
			),
			onToolCall: async (name, args, onProgress) => {
				const tool = extra.get(name) ?? provided.get(name);
				if (!tool) return executeTool(name, args, this.creatorReader);
				return this.runAiTool(tool, args, onProgress, toolOptions);
			},
			labelOf: (name) => extra.get(name) ?? provided.get(name),
			onToolEvent: opts?.onToolEvent,
			...(opts?.maxToolRounds ? { maxRounds: opts.maxToolRounds } : {}),
			webSearch: search.webSearch,
		};
		const result = await this.callAPI(
			"chat",
			this.config,
			() => packageText("ai.log.usage.label.chat"),
			systemPrompt,
			trimmed,
			{
				toolOptions,
				imageUrls: opts?.imageUrls,
				override: opts?.thinking,
				onDelta: opts?.onDelta,
				onReasoning: opts?.onReasoning,
			},
		);

		this.logger.debug(packageText("ai.log.responseReceived"), {
			stage: "chat",
			length: result.length,
		});
		return result;
	}

	/**
	 * 调用方工具与提供方工具共用的收尾:失败原样交给工具环,成功后的收窄与交图
	 * 也走同一条路,免得两条来源对同一份 `AiToolResult` 解释成两种行为。
	 */
	private async runAiTool(
		tool: AiTool,
		args: Record<string, string>,
		onProgress: ((chars: number) => void) | undefined,
		toolOptions: CallToolOptions,
	): Promise<Result<ToolCallOutput>> {
		const out = await tool.execute(args, onProgress);
		// 失败原样交给工具环:它记失败,并把 `message` 喂回给模型。
		if (!out.ok) return out;
		if (out.restrictTools) {
			toolOptions.tools = narrowTools(toolOptions.tools, out.restrictTools);
			this.logger.debug(packageText("ai.log.toolsNarrowed"), { count: toolOptions.tools.length });
		}
		return out.images?.length ? ok({ text: out.text, images: out.images }) : ok({ text: out.text });
	}

	/**
	 * 结构化生成:保留调用方的 system prompt,只追加全局输出语言 —— 不叠人格、不叠场景、不挂工具、
	 * 不落会话历史。「要一份 JSON,不要女仆口癖」的场景用它(皮肤 AI 编辑等);
	 * 网关、方言和思考参数与其他调用共用协议执行器。
	 */
	async generateRaw(
		system: string,
		user: string,
		/**
		 * 已经吐出来多少字符,每 {@link PROGRESS_STEP_CHARS} 字报一次。给「这一趟要
		 * 几分钟」的调用一条进度出口 —— 皮肤生成期间界面上原本什么都没有,跟卡死
		 * 长得一模一样。
		 */
		onProgress?: (chars: number) => void,
		stream?: {
			/** 正文分片原样转出 —— 要把字流到界面上的调用方用。 */
			onText?: (text: string) => void;
			/** 见 {@link CommentaryCallOverride.signal}。 */
			signal?: AbortSignal;
		},
	): Promise<string> {
		let chars = 0;
		let reported = 0;
		// 无条件走流式(传了 onDelta 就是流式):非流式时网关要整份生成完才回响应头,
		// SDK 那道闸于是压满全程 —— 一份 skin.json 写三分钟就必然被误杀。
		const result = await this.callAPI(
			"other",
			this.config,
			() => packageText("ai.log.usage.label.structured"),
			system,
			[{ role: "user", content: user }],
			{
				override: { timeoutMs: STRUCTURED_TIMEOUT_MS, signal: stream?.signal },
				onDelta: (text) => {
					stream?.onText?.(text);
					chars += text.length;
					if (chars - reported < PROGRESS_STEP_CHARS) return;
					reported = chars;
					onProgress?.(chars);
				},
			},
		);
		// 收尾补一次准数:留在最后一格里的零头也要算上,而且短回复(没跨过一格)
		// 不至于一次进度都没报过。
		if (chars > reported) onProgress?.(chars);
		return result;
	}

	async summarizeTitle(exchange: readonly ConversationMessage[]): Promise<string> {
		if (exchange.length === 0) throw new Error(packageText("ai.commentary-generator.8"));
		const config = this.config;
		if (config.lightConnection) {
			try {
				return await this.generateTitle(exchange, config.lightConnection, config);
			} catch (error) {
				if (error instanceof ModelRefusal || cancelledOf(error)) throw error;
			}
		}
		// Existing primary profiles use the chat endpoint for titles.
		return this.generateTitle(exchange, { ...config, apiFlavor: "chat" }, config);
	}

	private async generateTitle(
		exchange: readonly ConversationMessage[],
		connection: AiConnectionSettings,
		config: CommentaryGeneratorSettings,
	): Promise<string> {
		const { apiKey, baseURL, model, provider, safetyCheck, thinkingLevel, apiFlavor } = connection;
		if (!apiKey) throw new Error(packageText("ai.commentary-generator.9"));
		if (!baseURL) throw new Error(packageText("ai.commentary-generator.10"));

		const questionAnswer = exchange
			.map((m) => `${TITLE_EXCHANGE_LABELS[m.role]}:${m.content}`)
			.join("\n");
		const messages = [
			{ role: "system", content: withOutputLanguage(TITLE_PROMPT) },
			{ role: "user", content: questionAnswer },
		] satisfies OpenAI.ChatCompletionMessageParam[];
		const safety =
			isDeepSeekFlash(provider, model) && safetyCheck ? { safety_check: { level: "high" } } : {};
		const thinking = { provider, enableThinking: false, thinkingLevel };
		let title = "";
		let usage: TokenUsage | undefined;
		try {
			const client = await this.runner.getClient(apiKey, baseURL, TITLE_TIMEOUT_MS);
			let content: string;
			if (apiFlavor === "responses") {
				const res = await client.responses.create({
					model,
					input: messages,
					max_output_tokens: 256,
					...safety,
					...buildResponsesReasoning(thinking),
				});
				usage = readTokenUsage(res.usage);
				if (res.incomplete_details?.reason === "content_filter") throw new ModelRefusal();
				content = responsesOutputText(res.output ?? []);
			} else {
				const res = await client.chat.completions.create({
					model,
					max_tokens: 256,
					...safety,
					...buildProviderParams(thinking),
					messages,
				});
				usage = readTokenUsage(res.usage);
				if (res.choices?.[0]?.finish_reason === "content_filter") throw new ModelRefusal();
				content = res.choices?.[0]?.message?.content ?? "";
			}
			title = clipTitle(stripTitleDecoration(content));
		} catch (e) {
			throw fatalOf(e) ?? new Error(sanitizeErr(e, config));
		} finally {
			const round = usage;
			if (round) {
				withAiUsage("title", this.onUsage, () =>
					this.logger.info(
						formatUsageLine(packageText("ai.log.usage.label.title"), model, [round], {
							unfinished: !title,
						}),
					),
				);
			}
		}

		// 空标题比「你好」更糟 —— 侧栏那一行会变成一片空白,看着像会话坏了。
		if (!title) throw new Error(packageText("ai.commentary-generator.11"));
		return title;
	}
}
