import { setTimeout as delay } from "node:timers/promises";
import {
	canSendModelImages,
	isDeepSeekFlash,
	type Logger,
	ok,
	providerMeta,
	type Result,
} from "@bilibili-notify/internal";
import { packageText } from "@bilibili-notify/internal/texts";
import type OpenAI from "openai";
import type {
	AiConnectionSettings,
	CommentaryCallOverride,
	CommentaryGeneratorOptions,
	CommentaryGeneratorSettings,
	ConversationMessage,
	ToolTraceEvent,
} from "./commentary-generator";
import { parseCreator } from "./creator";
import {
	cancelledError,
	cancelledOf,
	fatalOf,
	isRetryableUpstreamError,
	logEndpoint,
	logError,
	ModelRefusal,
	retryAfterMs,
	sanitizeErr,
} from "./error-utils";
import { mergeExtraParams, parseExtraParams } from "./extra-params";
import { withOutputLanguage } from "./persona-presets";
import { buildProviderParams } from "./providers";
import {
	buildResponsesReasoning,
	type ResponsesFunctionCall,
	type ResponsesInputItem,
	responsesFunctionCalls,
	responsesOutputParts,
	responsesOutputText,
	responsesReasoningText,
	toResponsesInput,
	toResponsesTools,
} from "./responses-api";
import { TOOL_ROUND_TEXTS } from "./tool-texts";
import { type AiToolLabelFields, coreToolLabelOf, describeToolCall } from "./tools";
import { formatUsageLine, readTokenUsage, type TokenUsage } from "./usage";
import {
	formatWebSearchResults,
	READ_URL_TOOL,
	sourceRefsOf,
	WEB_SEARCH_MAX_CALLS,
	WEB_SEARCH_TOOL,
	WEB_SEARCH_TOOL_NAME,
	type WebSearchExecutor,
	type WebSearchSourceRef,
} from "./web-search";

const MAX_TOOL_ROUNDS = 8;
const COMMENT_MAX_TOOL_ROUNDS = 4;
const PER_REQUEST_TIMEOUT_MS = 120_000;

/** chat 与 responses 共用的工具选项。 */
export interface CallToolOptions {
	documentId?: string;
	tools: OpenAI.ChatCompletionFunctionTool[];
	/**
	 * 名字不是 `web_search` 的工具调用走这里执行。可缺席:只挂了 web_search
	 * 的调用方(自动点评的 comment 路)没有别的工具可执行,走到这个口只可能是模型
	 * 编了个不存在的工具名 —— execToolCall 统一回「未知工具」的失败资料,
	 * 不必每个调用方自造 throw 桩。
	 */
	onToolCall?: (
		name: string,
		args: Record<string, string>,
		/** 慢工具报进度的口子 —— 转发者不必接,接了就会变成 progress 事件。 */
		onProgress?: (chars: number) => void,
	) => Promise<Result<ToolCallOutput>>;
	onToolEvent?: (ev: ToolTraceEvent) => void;
	/** 本次工具轮数上限，默认取对应场景的预算。 */
	maxRounds?: number;
	/**
	 * 联网搜索执行器。给了它,循环里名为 `web_search` 的调用就由生成器
	 * **亲自执行**而不走 `onToolCall` —— 字符串通道带不动结构化的来源列表,
	 * 而界面要拿它画「来源」。
	 */
	webSearch?: WebSearchExecutor;
	/**
	 * 调用方注入或提供方登记的只读工具的标签(名字 → `label` 等两格)。工具环发
	 * start 事件时据此带上痕迹自带的 `label` / `argText`;查不到再查核心工具的
	 * 标签表,都没有就不带。
	 */
	labelOf?: (name: string) => AiToolLabelFields | undefined;
}

/**
 * 一次工具调用的产出:回给模型的文字,外加要在这一轮之后**补给模型看**的图。
 * 图走哪条路见 {@link AiToolResult.images}。
 */
export interface ToolCallOutput {
	text: string;
	images?: readonly string[];
}

/**
 * 流式的**唯一**死线:两片之间最多静默多久。
 *
 * SDK 的 `timeout` 靠 `setTimeout(abort)` + fetch resolve 时 `clearTimeout` 实现
 * (`openai/core.js:386`),而 fetch 在**响应头**到达时就 resolve —— 流一开那道闸
 * 当场失效,后面整段生成没有任何死线,模型 hang 住就是永远转圈。
 *
 * 换个问法就对了:**慢不算错,卡住才算错**。一份 skin.json 要写三分钟很正常,
 * 但一分钟不吐一个字一定是死了。SDK 那道闸于是退化成「连响应头都不给」的兜底。
 */
const STREAM_IDLE_TIMEOUT_MS = 60_000;

/**
 * **第一片**的宽限,刻意宽得多。
 *
 * 片与片之间静默一分钟一定是死了;第一片之前静默一分钟却很正常 —— 网关在排队,
 * 或者推理模型正闷头想(不流思考的家在这段时间里一个字节都不发)。拿片间那一档
 * 去卡首片,等于把慢网关和长思考一律误杀,比这套东西要修的毛病还糟。
 */
const STREAM_FIRST_CHUNK_TIMEOUT_MS = 180_000;
/**
 * 出字记账:包一层回调,累计本次调用总共吐给调用方多少字。**思考也计入** ——
 * 它同样已经印在主人屏幕上了。`emitted` 决定出错时还能不能悄悄重来:一旦吐过字,
 * 静默重试会让同一段思考再播一遍、或者半句正文凭空接上另一段。chat 与 responses
 * 两条风味同用这一本账,规则只许改这一处。
 */
function makeAccountedEmitters(
	onDelta?: (text: string) => void,
	onReasoning?: (text: string) => void,
): {
	readonly emitted: number;
	emit: ((text: string) => void) | undefined;
	emitReasoning: ((text: string) => void) | undefined;
} {
	let emitted = 0;
	return {
		get emitted() {
			return emitted;
		},
		emit: onDelta
			? (text) => {
					emitted += text.length;
					onDelta(text);
				}
			: undefined,
		emitReasoning: onReasoning
			? (text) => {
					emitted += text.length;
					onReasoning(text);
				}
			: undefined,
	};
}

/** chat 风味取回的一轮:回复本身,外加这一轮的 token 用量(拿不到的格子是 undefined)。 */
interface ChatRound {
	message: OpenAI.ChatCompletionMessage;
	usage: TokenUsage;
}

/** responses 风味取回的一轮:整轮 output items,外加这一轮的 token 用量。 */
interface ResponsesRound {
	items: unknown[];
	usage: TokenUsage;
}

/** Both protocols attach citations to a reviewed answer. Reuse the dashboard's source list. */
function reportWebCitations(
	emit: CallToolOptions["onToolEvent"],
	round: number,
	annotations: readonly unknown[] | undefined,
) {
	if (!emit || !annotations) return;
	const sources = new Map<string, WebSearchSourceRef>();
	for (const annotation of annotations) {
		const entry = annotation as {
			type?: unknown;
			url_citation?: unknown;
			url?: unknown;
			title?: unknown;
		};
		if (entry?.type !== "url_citation") continue;
		const citation = (entry.url_citation ?? entry) as { url?: unknown; title?: unknown };
		if (typeof citation.url !== "string" || !URL.canParse(citation.url)) continue;
		const url = new URL(citation.url);
		if ((url.protocol !== "https:" && url.protocol !== "http:") || sources.has(url.href)) continue;
		sources.set(url.href, {
			url: citation.url,
			title: typeof citation.title === "string" && citation.title ? citation.title : url.hostname,
		});
	}
	if (!sources.size) return;
	const id = `web-citations-${round}`;
	emit({
		phase: "start",
		id,
		name: WEB_SEARCH_TOOL_NAME,
		args: {},
		label: packageText("ai.tools.webSearch"),
	});
	emit({ phase: "end", id, ...ok(), sources: [...sources.values()] });
}

type Emit = (text: string) => void;
type ToolCall = ResponsesFunctionCall | { callId: string; unsupportedType: string };
type WireTools = { local: OpenAI.ChatCompletionFunctionTool[]; hosted: { type: string }[] };

interface Round {
	text: string;
	reasoning: string;
	usage: TokenUsage;
	annotations?: readonly unknown[];
	calls: ToolCall[];
	appendHistory: () => void;
}

interface CompletedToolRound {
	text: string;
	results: { call: ResponsesFunctionCall; content: string }[];
	images: string[];
}

interface ProtocolAdapter {
	params: (tools?: WireTools) => Record<string, unknown>;
	create: (
		params: Record<string, unknown>,
		signal?: AbortSignal,
		withoutThinking?: boolean,
	) => Promise<Round>;
	stream: (
		params: Record<string, unknown>,
		emit: Emit,
		reason: Emit | undefined,
		signal?: AbortSignal,
	) => Promise<Round>;
	appendToolOutput: (id: string, content: string) => void;
	appendImages: (images: string[]) => void;
	replayToolRound: (round: CompletedToolRound) => void;
}

type ChatParams = OpenAI.ChatCompletionCreateParamsNonStreaming & Record<string, unknown>;

function chatAdapter(
	client: OpenAI,
	model: string,
	messages: OpenAI.ChatCompletionMessageParam[],
	streamUsageOptIn: boolean,
): ProtocolAdapter {
	const normalize = ({ message, usage }: ChatRound): Round => ({
		text: message.content ?? "",
		reasoning: reasoningOf(message),
		usage,
		annotations: message.annotations,
		calls: (message.tool_calls ?? []).map((call) =>
			call.type === "function"
				? { callId: call.id, name: call.function.name, argsJson: call.function.arguments }
				: // Every call needs an output, including unsupported custom tools.
					{ callId: call.id, unsupportedType: call.type },
		),
		appendHistory: () => {
			messages.push(message);
		},
	});
	return {
		params: (tools) => ({
			model,
			messages,
			...(tools ? { tools: [...tools.local, ...tools.hosted], tool_choice: "auto" } : {}),
		}),
		create: async (params, signal, withoutThinking) => {
			const response = await client.chat.completions.create(params as ChatParams, { signal });
			const choice = response.choices?.[0];
			if (choice?.finish_reason === "content_filter") throw new ModelRefusal();
			if (!choice) {
				throw new Error(
					withoutThinking
						? packageText("ai.commentary-generator.22")
						: packageText("ai.commentary-generator.21"),
				);
			}
			return normalize({ message: choice.message, usage: readTokenUsage(response.usage) });
		},
		stream: (params, emit, reason, external) =>
			withStreamWatchdog(async (signal, beat) => {
				const stream = await client.chat.completions.create(
					{
						// Apply the opt-in before params so explicit stream options retain priority.
						...(streamUsageOptIn ? { stream_options: { include_usage: true } } : {}),
						...params,
						stream: true,
					} as OpenAI.ChatCompletionCreateParamsStreaming,
					{ signal },
				);
				return normalize(await consumeChatStream(stream, beat, emit, reason));
			}, external),
		appendToolOutput: (id, content) => {
			messages.push({ role: "tool", tool_call_id: id, content });
		},
		replayToolRound: ({ text, results }) => {
			messages.push({
				role: "assistant",
				content: text || null,
				tool_calls: results.map(({ call }) => ({
					id: call.callId,
					type: "function",
					function: { name: call.name, arguments: call.argsJson },
				})),
			});
			for (const { call, content } of results) {
				messages.push({ role: "tool", tool_call_id: call.callId, content });
			}
		},
		appendImages: (images) => {
			messages.push({
				role: "user",
				content: [
					{ type: "text", text: TOOL_ROUND_TEXTS.imageNote },
					...images.map((url) => ({ type: "image_url" as const, image_url: { url } })),
				],
			});
		},
	};
}

function responsesAdapter(
	client: OpenAI,
	model: string,
	messages: OpenAI.ChatCompletionMessageParam[],
): ProtocolAdapter {
	const input = toResponsesInput(messages);
	const normalize = ({ items, usage }: ResponsesRound): Round => ({
		text: responsesOutputText(items),
		reasoning: responsesReasoningText(items),
		usage,
		annotations: responsesOutputParts(items).flatMap((part) => part.annotations ?? []),
		calls: responsesFunctionCalls(items),
		// DeepSeek expects the full output, including reasoning items, in the next request.
		appendHistory: () => {
			input.push(...(items as ResponsesInputItem[]));
		},
	});
	return {
		params: (tools) => ({
			model,
			input,
			...(tools
				? { tools: [...toResponsesTools(tools.local), ...tools.hosted], tool_choice: "auto" }
				: {}),
		}),
		create: async (params, signal) => {
			const response = await client.responses.create(
				params as unknown as OpenAI.Responses.ResponseCreateParamsNonStreaming,
				{ signal },
			);
			if (response.incomplete_details?.reason === "content_filter") throw new ModelRefusal();
			if (!Array.isArray(response.output))
				throw new Error(packageText("ai.commentary-generator.24"));
			return normalize({ items: response.output, usage: readTokenUsage(response.usage) });
		},
		stream: (params, emit, reason, external) =>
			withStreamWatchdog(async (signal, beat) => {
				const stream = (await client.responses.create(
					{ ...params, stream: true } as unknown as OpenAI.Responses.ResponseCreateParamsStreaming,
					{ signal },
				)) as unknown as AsyncIterable<Record<string, unknown>>;
				return normalize(await consumeResponsesStream(stream, beat, emit, reason));
			}, external),
		appendToolOutput: (id, content) => {
			input.push({ type: "function_call_output", call_id: id, output: content });
		},
		replayToolRound: ({ text, results }) => {
			if (text) input.push({ role: "assistant", content: text });
			for (const { call, content } of results) {
				input.push(
					{
						type: "function_call",
						call_id: call.callId,
						name: call.name,
						arguments: call.argsJson,
					},
					{ type: "function_call_output", call_id: call.callId, output: content },
				);
			}
		},
		appendImages: (images) => {
			input.push({
				role: "user",
				content: [
					{ type: "input_text", text: TOOL_ROUND_TEXTS.imageNote },
					...images.map((url) => ({ type: "input_image", image_url: url, detail: "auto" })),
				],
			});
		},
	};
}

function buildMessages(
	systemPrompt: string,
	messages: ConversationMessage[],
	imageUrls?: string[],
	toolOptions?: CallToolOptions,
): OpenAI.ChatCompletionMessageParam[] {
	const apiMessages: OpenAI.ChatCompletionMessageParam[] = [
		{ role: "system", content: systemPrompt },
	];
	for (let i = 0; i < messages.length; i++) {
		const msg = messages[i];
		const isLastUser = i === messages.length - 1 && msg.role === "user";
		if (isLastUser && (imageUrls?.length || toolOptions?.documentId)) {
			apiMessages.push({
				role: "user",
				content: [
					{ type: "text", text: msg.content },
					...(toolOptions?.documentId
						? [
								{
									type: "file",
									file_id: toolOptions.documentId,
								} as unknown as OpenAI.ChatCompletionContentPart,
							]
						: []),
					...(imageUrls ?? []).map((url) => ({
						type: "image_url" as const,
						image_url: { url },
					})),
				],
			});
		} else {
			apiMessages.push(msg);
		}
	}

	return apiMessages;
}

interface RunOptions {
	connection?: AiConnectionSettings;
	dynamicSystemSuffix?: string;
	toolOptions?: CallToolOptions;
	imageUrls?: string[];
	override?: CommentaryCallOverride;
	onDelta?: Emit;
	onReasoning?: Emit;
	isComment?: boolean;
}

interface RunState {
	acct: ReturnType<typeof makeAccountedEmitters>;
	history: CompletedToolRound[];
	budget: { searchCalls: number };
}

interface RoundRequest {
	systemPrompt: string;
	messages: ConversationMessage[];
	options: RunOptions;
}

function isSameConnection(a: AiConnectionSettings, b: AiConnectionSettings): boolean {
	return (
		a.apiKey === b.apiKey &&
		a.baseURL.replace(/\/+$/, "") === b.baseURL.replace(/\/+$/, "") &&
		a.model === b.model &&
		(a.apiFlavor ?? "chat") === (b.apiFlavor ?? "chat")
	);
}

function canSendConnectionImages(connection: AiConnectionSettings, model = connection.model) {
	return canSendModelImages({
		provider: connection.provider,
		baseUrl: connection.baseURL,
		model,
		enableVision: connection.enableVision,
	});
}

/** A commentary wrap-up failure should reach the push fallback, even with memory tools enabled. */
export class CommentWrapUpError extends Error {}
export class ProfileFailoverError extends Error {}

export class ProtocolRunner {
	private readonly clients = new Map<string, Promise<OpenAI>>();
	private readonly warned = new Set<string>();

	constructor(
		private readonly logger: Logger,
		private readonly toolNouns: CommentaryGeneratorOptions["toolNouns"],
	) {}

	clearClients(): void {
		this.clients.clear();
	}

	getClient(apiKey: string, baseURL: string, timeout: number): Promise<OpenAI> {
		const key = JSON.stringify([apiKey, baseURL, timeout]);
		const cached = this.clients.get(key);
		if (cached) return cached;
		// Cache the promise so concurrent calls share the same lazy construction.
		const client = import("openai").then(
			({ default: OpenAI }) => new OpenAI({ apiKey, baseURL, timeout, maxRetries: 0 }),
		);
		this.clients.set(key, client);
		void client.catch(() => {
			if (this.clients.get(key) === client) this.clients.delete(key);
		});
		return client;
	}

	async run(
		config: CommentaryGeneratorSettings,
		label: () => string,
		systemPrompt: string,
		messages: ConversationMessage[],
		options: RunOptions,
	): Promise<string> {
		const connection = options.connection ?? config;
		const model = options.override?.model ?? connection.model;
		const fallback = config.fallbackConnection;
		const state: RunState = {
			acct: makeAccountedEmitters(options.onDelta, options.onReasoning),
			history: [],
			budget: { searchCalls: 0 },
		};
		const canSwitch = () => {
			if (!fallback || isSameConnection({ ...connection, model }, fallback)) return false;
			// A file_id belongs to the endpoint and account that uploaded it.
			if (
				options.toolOptions?.documentId &&
				(fallback.baseURL !== connection.baseURL || fallback.apiKey !== connection.apiKey)
			) {
				return false;
			}
			const hasImages = options.imageUrls?.length || state.history.some((r) => r.images.length > 0);
			return !hasImages || canSendConnectionImages(fallback);
		};
		const request = { systemPrompt, messages, options };
		const attempt = async (
			profile: AiConnectionSettings,
			model: string,
			stopOnUpstreamError: () => boolean,
		) => {
			const rounds: TokenUsage[] = [];
			let finished = false;
			try {
				const result = await this.runRounds(
					config,
					profile,
					model,
					request,
					rounds,
					state,
					stopOnUpstreamError,
				);
				finished = true;
				return result;
			} finally {
				if (rounds.length) {
					this.logger.info(formatUsageLine(label(), model, rounds, { unfinished: !finished }));
				}
			}
		};
		try {
			return await attempt(connection, model, canSwitch);
		} catch (error) {
			if (!fallback || !canSwitch() || state.acct.emitted > 0 || !isRetryableUpstreamError(error))
				throw error;
			if (options.override?.signal?.aborted) throw cancelledError();
			this.logger.warn(packageText("ai.log.profileFailover"), {
				error: logError(error, config),
			});
			try {
				return await attempt(fallback, fallback.model, () => true);
			} catch (fallbackError) {
				throw (
					fatalOf(fallbackError) ?? new ProfileFailoverError(sanitizeErr(fallbackError, config))
				);
			}
		}
	}

	private async runRounds(
		config: CommentaryGeneratorSettings,
		connection: AiConnectionSettings,
		model: string,
		{ systemPrompt, messages, options }: RoundRequest,
		rounds: TokenUsage[],
		{ acct, history, budget }: RunState,
		stopOnUpstreamError: () => boolean,
	): Promise<string> {
		const { apiKey, baseURL, provider } = connection;
		const { toolOptions, imageUrls, override, isComment } = options;
		if (!apiKey) throw new Error(packageText("ai.commentary-generator.18"));
		if (!baseURL) throw new Error(packageText("ai.commentary-generator.19"));
		const signal = override?.signal;
		if (signal?.aborted) throw cancelledError();
		const apiFlavor = connection.apiFlavor ?? "chat";
		const vision = canSendConnectionImages(connection, model);
		const imagesForRequest = vision ? imageUrls : undefined;

		this.logger.debug(packageText("ai.log.apiRequest"), {
			apiFlavor,
			baseURL: logEndpoint(baseURL, config),
			model,
			messages: messages.length,
			tools: Boolean(toolOptions),
			images: imagesForRequest?.length ?? 0,
		});
		const client = await this.getClient(
			apiKey,
			baseURL,
			override?.timeoutMs ?? PER_REQUEST_TIMEOUT_MS,
		);
		const apiMessages = buildMessages(
			withOutputLanguage(systemPrompt) + (options.dynamicSystemSuffix ?? ""),
			messages,
			imagesForRequest,
			toolOptions,
		);
		const adapter =
			apiFlavor === "responses"
				? responsesAdapter(client, model, apiMessages)
				: chatAdapter(client, model, apiMessages, providerMeta(provider).streamUsageNeedsOptIn);
		// Replay completed tool results on the new protocol without executing the tools again.
		for (const round of history) {
			if (round.results.length) adapter.replayToolRound(round);
			if (vision && round.images.length) adapter.appendImages(round.images);
		}
		const thinking = {
			provider,
			enableThinking: override?.enableThinking ?? connection.enableThinking,
			thinkingLevel: override?.thinkingLevel ?? connection.thinkingLevel,
		};
		const thinkingParams =
			apiFlavor === "responses" ? buildResponsesReasoning(thinking) : buildProviderParams(thinking);
		const hasThinkingParams = Object.keys(thinkingParams).length > 0;
		const flash = isDeepSeekFlash(provider, model);
		const safety = flash && connection.safetyCheck;
		const extra = {
			...this.extraParams(connection, config),
			...(safety ? { safety_check: { level: "high" } } : {}),
		};
		const wireTools = (): WireTools => {
			const tools = toolOptions?.tools ?? [];
			if (!flash || !connection.nativeWeb) {
				return {
					local: tools.filter((tool) =>
						tool === WEB_SEARCH_TOOL
							? Boolean(toolOptions?.webSearch)
							: tool !== READ_URL_TOOL || Boolean(toolOptions?.webSearch?.readUrl),
					),
					hosted: [],
				};
			}
			const hosted = tools.filter((t) => t === WEB_SEARCH_TOOL || t === READ_URL_TOOL);
			return {
				local: tools.filter((t) => !hosted.includes(t)),
				hosted: hosted.map((t) => ({ type: `deepseek_${t.function.name}` })),
			};
		};
		// Reviewed rounds must settle before anything reaches the caller.
		const reviewBeforeDisplay =
			wireTools().hosted.length > 0 || safety || (flash && !!extra.safety_check);
		const { emit, emitReasoning } = acct;
		const switchOn = (error: unknown) =>
			acct.emitted === 0 && isRetryableUpstreamError(error) && stopOnUpstreamError();

		const create = async (params: Record<string, unknown>, withoutThinking: boolean) => {
			if (signal?.aborted) throw cancelledError();
			const result = await adapter
				.create(params, signal, withoutThinking)
				.catch((error: unknown) => {
					if (signal?.aborted) throw cancelledError();
					throw error;
				});
			if (result.reasoning) emitReasoning?.(result.reasoning);
			if (result.text) emit?.(result.text);
			return result;
		};

		const fetchRound = async (base: Record<string, unknown>): Promise<Round> => {
			const params = { ...base, ...mergeExtraParams(thinkingParams, extra) };
			if (emit && !reviewBeforeDisplay) {
				if (signal?.aborted) throw cancelledError();
				try {
					return await adapter.stream(params, emit, emitReasoning, signal);
				} catch (e) {
					const cancelled = cancelledOf(e);
					if (cancelled) throw cancelled;
					if (acct.emitted > 0) throw fatalOf(e) ?? new Error(sanitizeErr(e, config));
					if (switchOn(e)) throw e;
					const fatal = fatalOf(e);
					if (fatal) throw fatal;
					this.logger.warn(packageText("ai.log.streamFallback"), {
						apiFlavor,
						error: logError(e, config),
					});
				}
			}
			return create(params, false);
		};

		const getRound = async (index: number, withTools: boolean): Promise<Round> => {
			// Tools can narrow after every executed call.
			const tools = withTools ? wireTools() : undefined;
			const base = adapter.params(
				tools && (tools.local.length || tools.hosted.length) ? tools : undefined,
			);
			let round: Round;
			try {
				const fetch = () => fetchRound(base);
				round = await this.fetchRoundRetrying(fetch, acct, switchOn, signal);
			} catch (e) {
				if (switchOn(e)) throw e;
				const fatal = fatalOf(e);
				if (fatal) throw fatal;
				if (!hasThinkingParams || acct.emitted > 0) throw new Error(sanitizeErr(e, config));
				this.logger.warn(packageText("ai.log.reasoningRetry"), {
					apiFlavor,
					error: logError(e, config),
				});
				try {
					round = await create({ ...base, ...extra }, true);
				} catch (error) {
					if (switchOn(error)) throw error;
					throw fatalOf(error) ?? new Error(sanitizeErr(error, config));
				}
			}
			rounds.push(round.usage);
			if (tools?.hosted.length) {
				reportWebCitations(toolOptions?.onToolEvent, index, round.annotations);
			}
			return round;
		};

		const maxRounds =
			toolOptions?.maxRounds ?? (isComment ? COMMENT_MAX_TOOL_ROUNDS : MAX_TOOL_ROUNDS);
		const roundLimitText = () =>
			apiFlavor === "responses"
				? packageText("ai.commentary-generator.25")
				: packageText("ai.commentary-generator.23");
		let index = history.length;
		for (; index < maxRounds; index++) {
			const { text, calls, appendHistory } = await getRound(index, true);
			if (!calls.length) return text;
			if (!toolOptions) {
				if (isComment)
					throw new CommentWrapUpError("Commentary provider returned an unrequested tool call");
				return roundLimitText();
			}
			appendHistory();
			this.logger.debug(packageText("ai.log.toolRound"), {
				apiFlavor,
				round: index + 1,
				count: calls.length,
			});

			// Every tool call needs an output before the next user image message.
			const completed: CompletedToolRound = { text, results: [], images: [] };
			for (const [i, call] of calls.entries()) {
				if ("unsupportedType" in call) {
					this.logger.warn(packageText("ai.log.unsupportedTool"), { type: call.unsupportedType });
					adapter.appendToolOutput(call.callId, TOOL_ROUND_TEXTS.unsupported);
					continue;
				}
				const result = await this.execToolCall(
					config,
					`${index}-${i}`,
					call.name,
					call.argsJson,
					toolOptions,
					budget,
				);
				const content =
					result.images?.length && !vision
						? `${result.content}\n\n${TOOL_ROUND_TEXTS.imageOmittedNote}`
						: result.content;
				adapter.appendToolOutput(call.callId, content);
				// A compatible fallback gets the original tool output and images.
				completed.results.push({ call, content: result.content });
				if (result.images) completed.images.push(...result.images);
			}
			if (vision && completed.images.length) adapter.appendImages(completed.images);
			history.push(completed);
		}

		if (index === 0) return roundLimitText();
		let wrapUp: Round;
		try {
			wrapUp = await getRound(index, false);
		} catch (e) {
			if (!isComment || switchOn(e) || fatalOf(e)) throw e;
			throw new CommentWrapUpError("Commentary wrap-up failed", { cause: e });
		}
		if (wrapUp.text.trim()) return wrapUp.text;
		if (isComment) throw new CommentWrapUpError("Commentary wrap-up returned no text");
		return roundLimitText();
	}

	private async fetchRoundRetrying(
		fetchRound: () => Promise<Round>,
		acct: { readonly emitted: number },
		switchOn: (error: unknown) => boolean,
		signal?: AbortSignal,
	): Promise<Round> {
		try {
			return await fetchRound();
		} catch (e) {
			const wait = retryAfterMs(e);
			if (wait === null || acct.emitted > 0 || switchOn(e)) throw e;
			this.logger.warn(packageText("ai.log.retryAfter"), { delayMs: wait });
			await delay(wait, undefined, { signal }).catch((error: unknown) => {
				if (signal?.aborted) throw cancelledError();
				throw error;
			});
			return fetchRound();
		}
	}

	private extraParams(
		connection: AiConnectionSettings,
		config: CommentaryGeneratorSettings,
	): Record<string, unknown> {
		const extra = parseExtraParams(connection.extraParams, "diagnostic");
		if (!extra.ok) {
			this.warnOnce(
				"extra-params",
				packageText("ai.log.extraParamsInvalid"),
				{
					code: extra.code,
					message: sanitizeErr(extra.message, config),
				},
				config,
			);
			return {};
		}
		if (extra.dropped?.length) {
			this.warnOnce(
				`extra-params-dropped:${extra.dropped.join(",")}`,
				packageText("ai.log.extraParamsDropped"),
				{ fields: extra.dropped },
				config,
			);
		}
		return extra.value;
	}

	private warnOnce(
		key: string,
		message: string,
		details: Record<string, unknown>,
		config: CommentaryGeneratorSettings,
	): void {
		if (this.warned.has(key)) return;
		this.warned.add(key);
		this.logger.warn(sanitizeErr(message, config), details);
	}

	/**
	 * 执行一次工具调用:解析参数 → start 事件 → 执行 → end 事件,返回给模型的
	 * 结果文本。协议适配器负责回填各自格式的工具结果。
	 */
	private async execToolCall(
		config: CommentaryGeneratorSettings,
		traceId: string,
		name: string,
		rawArgs: string,
		// 直接吃 CallToolOptions —— 这里曾内联手抄同一形状,onToolCall 改
		// optional 时就漏改了它(第三份拷贝的经典死法)。
		toolOptions: CallToolOptions,
		/** 本次调用的搜索预算，由各轮共享。 */
		budget: { searchCalls: number },
	): Promise<{ content: string; images?: readonly string[] }> {
		// 参数先解析出来给 start 用。解析失败不在这儿抛 —— 下面那段要靠
		// `parseErr` 保持原有语义:参数坏了就**不执行**工具,只把错误当结果回去。
		let args: Record<string, string> = {};
		let parseErr: Error | null = null;
		try {
			// LLM 常把数字参数输出成裸数字。裸 as Record<string,string> 是谎言 →
			// 下游拿字符串比较时会失配。逐值强制 String 归一。
			// 对象 / 数组例外,原样回成 JSON:卡片工坊写一张卡的 `blocks` 是对象数组,
			// `String(v)` 会把它压成一串 `[object Object]`,工具连原文都拿不回来。
			const parsed = JSON.parse(rawArgs) as Record<string, unknown>;
			args = Object.fromEntries(
				Object.entries(parsed).map(([k, v]) => [
					k,
					typeof v === "string"
						? v
						: typeof v === "object" && v !== null
							? JSON.stringify(v)
							: String(v),
				]),
			);
		} catch (e) {
			parseErr = e as Error;
		}

		// 执行**之前**报一声。查订阅要走一趟来源,慢起来好几秒,而那正是最
		// 需要反馈的一刻;等查完再说等于什么都没说。
		const creator = parseCreator(args.creator?.trim() ?? "");
		const { label, argText } = describeToolCall(
			toolOptions.labelOf?.(name) ??
				coreToolLabelOf(name, this.toolNouns?.(creator ? [creator.sourceKey] : [])),
			args,
		);
		toolOptions.onToolEvent?.({
			phase: "start",
			id: traceId,
			name,
			args,
			...(label !== undefined ? { label } : {}),
			...(argText !== undefined ? { argText } : {}),
		});

		let result: string;
		let images: readonly string[] | undefined;
		let ok: boolean;
		/** `web_search` 专属:搜到的来源,end 事件带给界面画「来源列表」。 */
		let sources: WebSearchSourceRef[] | undefined;
		if (parseErr) {
			result = TOOL_ROUND_TEXTS.failed(parseErr.message);
			ok = false;
		} else if (
			toolOptions.webSearch &&
			((name === WEB_SEARCH_TOOL_NAME && toolOptions.tools.includes(WEB_SEARCH_TOOL)) ||
				(name === READ_URL_TOOL.function.name &&
					toolOptions.webSearch.readUrl &&
					toolOptions.tools.includes(READ_URL_TOOL)))
		) {
			// 联网搜索由生成器亲自执行(不走 onToolCall 的字符串通道):
			// 界面要的来源列表是结构化的,字符串通道带不动。
			if (budget.searchCalls >= WEB_SEARCH_MAX_CALLS) {
				result = TOOL_ROUND_TEXTS.searchLimit;
				ok = false;
			} else if (!(name === WEB_SEARCH_TOOL_NAME ? args.query : args.url)?.trim()) {
				result = TOOL_ROUND_TEXTS.emptySearch;
				ok = false;
			} else {
				budget.searchCalls++;
				try {
					this.logger.debug(packageText("ai.log.webSearch"), {
						query: sanitizeErr(args.query ?? args.url, config),
					});
					const found =
						name === READ_URL_TOOL.function.name && toolOptions.webSearch.readUrl
							? await toolOptions.webSearch.readUrl(args.url)
							: await toolOptions.webSearch.search(args.query);
					result = formatWebSearchResults(found);
					sources = sourceRefsOf(found);
					ok = true;
				} catch (e) {
					// 失败当资料回给模型,让它照常作答 —— 推送链路不因搜索败了而断。
					result = TOOL_ROUND_TEXTS.searchFailed((e as Error).message);
					ok = false;
				}
			}
		} else if (toolOptions.onToolCall) {
			try {
				this.logger.debug(packageText("ai.log.toolExecuting"), {
					name,
					arguments: sanitizeErr(JSON.stringify(args), config),
				});
				const out = await toolOptions.onToolCall(name, args, (chars) =>
					toolOptions.onToolEvent?.({ phase: "progress", id: traceId, chars }),
				);
				if (out.ok) {
					result = out.text;
					images = out.images?.length ? out.images : undefined;
					ok = true;
				} else {
					// 工具按结果形状报了失败:话照旧喂回给模型,痕迹里记成失败。
					result = out.message;
					ok = false;
				}
			} catch (e) {
				// 预期内的失败都按结果形状返回了,走到这里的只剩 bug:话照旧喂回给模型,
				// 同时记一条错误日志(失败规矩第 2 条:边界接住抛出来的错要记)。
				this.logger.error(packageText("ai.log.toolThrew"), { name, error: logError(e, config) });
				result = TOOL_ROUND_TEXTS.failed((e as Error).message);
				ok = false;
			}
		} else {
			// 没有执行器还叫到了这里 = 模型编了个不存在的工具名。当失败资料回给
			// 模型让它照常作答 —— 与其它工具失败同一条路,不炸生成链。
			result = TOOL_ROUND_TEXTS.unknownTool(name);
			ok = false;
		}
		toolOptions.onToolEvent?.({
			phase: "end",
			id: traceId,
			ok,
			// 失败的话与喂回给模型的是同一句(`result`),界面据此亮出原因。
			...(ok ? {} : { message: result }),
			...(sources ? { sources } : {}),
		});
		this.logger.debug(packageText("ai.log.toolFinished"), { name, length: result.length });
		return images ? { content: result, images } : { content: result };
	}
}

/**
 * delta / message 上的思考方言字段。
 *
 * 两派:DeepSeek / 硅基 / 火山 / 百炼吐 `reasoning_content`,OpenRouter 吐
 * `reasoning`。**只认字符串** —— 有网关会把这些字段塞成对象(OpenRouter 的
 * `reasoning_details` 一族),盲拼会得到一串 [object Object]。
 */
function reasoningOf(carrier: unknown): string {
	const c = carrier as { reasoning_content?: unknown; reasoning?: unknown } | null | undefined;
	if (typeof c?.reasoning_content === "string") return c.reasoning_content;
	if (typeof c?.reasoning === "string") return c.reasoning;
	return "";
}

/**
 * 流式地取回**一轮**响应,把 content 分片喂给 onDelta、思考分片喂给
 * onReasoning,并把 tool_call 分片按 index 拼回完整的调用。
 *
 * 两件事在流式下与非流式截然不同,都得自己收拾:
 * ① 正文是一小段一小段来的 —— 累加即可;
 * ② tool_call 的**函数名和参数同样是分片的**,而且靠 `index` 归位而不是 `id`
 *    (id 只在第一片里出现)。不按 index 累加就会拿到半个函数名,工具永远
 *    调不起来 —— 而且不报错,只是安静地什么都没查到。
 */
async function withStreamWatchdog<T>(
	run: (signal: AbortSignal, beat: () => void) => Promise<T>,
	external?: AbortSignal,
): Promise<T> {
	const controller = new AbortController();
	// 调用方的取消与看门狗掐的是**同一根线**,但抛出去的是两种错:见 catch。
	const onExternal = () => controller.abort();
	external?.addEventListener("abort", onExternal, { once: true });
	if (external?.aborted) controller.abort();
	let timer: ReturnType<typeof setTimeout> | undefined;
	let started = false;
	// 每来一片就重新计时。**任何**一片都算数(空 delta、思考、工具分片)——
	// 证明的是「还活着」,不是「说了人话」。第一片之前用宽的那一档,之后收紧。
	const beat = () => {
		if (timer) clearTimeout(timer);
		const ms = started ? STREAM_IDLE_TIMEOUT_MS : STREAM_FIRST_CHUNK_TIMEOUT_MS;
		started = true;
		timer = setTimeout(() => controller.abort(), ms);
	};
	beat();
	try {
		return await run(controller.signal, beat);
	} catch (e) {
		if (external?.aborted) throw cancelledError();
		// 是我们掐的,就说是我们掐的:SDK 抛出来的是一句 "Request was aborted.",
		// 照抄给主人等于什么都没说。打上记号是为了别再被当成「换个姿势重来」
		// 的理由 —— 卡住和超时同类。
		if (controller.signal.aborted) {
			throw Object.assign(new Error(packageText("ai.commentary-generator.17")), {
				timedOut: true,
			});
		}
		throw e;
	} finally {
		// 正常收尾也要撤 —— 否则一次聊天漏一个定时器在外面。
		if (timer) clearTimeout(timer);
		external?.removeEventListener("abort", onExternal);
	}
}

async function consumeChatStream(
	stream: Awaited<ReturnType<OpenAI["chat"]["completions"]["create"]>>,
	beat: () => void,
	onDelta: (text: string) => void,
	onReasoning?: (text: string) => void,
): Promise<ChatRound> {
	let content = "";
	// 思考**无条件**累积,不看有没有人听:DeepSeek v4 要求思考 + 工具调用时把
	// `reasoning_content` 原样回传到后续请求,缺了直接 400 —— 回传是 API 契约,
	// 不是显示需求。回调才看 onReasoning。
	let reasoning = "";
	const slots: Array<{ id: string; name: string; args: string }> = [];
	/**
	 * token 用量:**每一块**都看,非空就覆盖、留最后一次。落点三家三样 ——
	 * OpenAI / 百炼 / 方舟单独一块、在 finish_reason 之后、`choices` 是空数组;
	 * DeepSeek 挂在最后一个内容块上;OpenRouter 那块带一个空 delta 的 choice。
	 * 所以必须在下面「没 delta 就跳过」**之前**读,也不能见了 finish_reason
	 * 就收工(这个循环本来就读到流尽,不看 finish_reason)。流中途断了可能
	 * 根本没有这一块 —— 那就是「不知道」。
	 */
	let usage: unknown;
	for await (const chunk of stream as AsyncIterable<OpenAI.ChatCompletionChunk>) {
		beat();
		if (chunk.usage) usage = chunk.usage;
		const choice = chunk.choices?.[0];
		if (choice?.finish_reason === "content_filter") throw new ModelRefusal();
		const delta = choice?.delta;
		if (!delta) continue;
		// 首块通常只带 role、没有 content。回调一个空串会让页面白闪一下。
		if (delta.content) {
			content += delta.content;
			onDelta(delta.content);
		}
		const think = reasoningOf(delta);
		if (think) {
			reasoning += think;
			onReasoning?.(think);
		}
		for (const tc of delta.tool_calls ?? []) {
			let slot = slots[tc.index];
			if (!slot) {
				slot = { id: "", name: "", args: "" };
				slots[tc.index] = slot;
			}
			if (tc.id) slot.id = tc.id;
			if (tc.function?.name) slot.name += tc.function.name;
			if (tc.function?.arguments) slot.args += tc.function.arguments;
		}
	}
	const toolCalls = slots.filter(Boolean).map((s) => ({
		id: s.id,
		type: "function" as const,
		function: { name: s.name, arguments: s.args },
	}));
	const message = {
		role: "assistant",
		content: content || null,
		// 回传统一用 `reasoning_content`(要求回传的只有 DeepSeek 这一系;别家
		// 对陌生字段的约定是忽略不报错)。非流式路径不用管 —— 那边推回去的是
		// SDK 原始 message,字段本来就在。
		...(reasoning ? { reasoning_content: reasoning } : {}),
		...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
	} as OpenAI.ChatCompletionMessage;
	return { message, usage: readTokenUsage(usage) };
}

async function consumeResponsesStream(
	stream: AsyncIterable<Record<string, unknown>>,
	beat: () => void,
	onDelta: (text: string) => void,
	onReasoning?: (text: string) => void,
): Promise<ResponsesRound> {
	let items: unknown[] | null = null;
	/**
	 * token 用量在终态事件的 `response.usage` 里:`response.completed`、
	 * `response.incomplete`(可能是 null),以及 OpenRouter 示例里写的
	 * `response.done`。非空就覆盖、留最后一次。`response.done` 只取用量 ——
	 * 终态产物仍只认前两个,那是另一件事。
	 */
	let usage: unknown;
	for await (const ev of stream) {
		beat();
		const type = ev.type;
		if (
			type === "response.completed" ||
			type === "response.incomplete" ||
			type === "response.done"
		) {
			const u = (ev.response as { usage?: unknown } | undefined)?.usage;
			if (u) usage = u;
		}
		if (type === "response.output_text.delta") {
			if (typeof ev.delta === "string" && ev.delta) onDelta(ev.delta);
		} else if (
			// 思考正文(DeepSeek 全文直给)与思考摘要(OpenAI 官方只给 summary)
			// 都喂同一个回调 —— 对界面而言它们是同一样东西:先想后说的那段草稿。
			type === "response.reasoning_text.delta" ||
			type === "response.reasoning_summary_text.delta"
		) {
			if (typeof ev.delta === "string" && ev.delta) onReasoning?.(ev.delta);
		} else if (type === "response.completed" || type === "response.incomplete") {
			// incomplete(如 max_output_tokens 截断)也取已有产物,与 chat 风味
			// 对 finish_reason=length 照样返回正文的行为一致。
			const response = ev.response as
				| { output?: unknown[]; incomplete_details?: { reason?: string } }
				| undefined;
			if (response?.incomplete_details?.reason === "content_filter") throw new ModelRefusal();
			items = response?.output ?? [];
		} else if (type === "response.failed") {
			const msg = (ev.response as { error?: { message?: unknown } } | undefined)?.error?.message;
			throw new Error(typeof msg === "string" ? msg : packageText("ai.commentary-generator.26"));
		} else if (type === "error") {
			throw new Error(
				typeof ev.message === "string" ? ev.message : packageText("ai.commentary-generator.27"),
			);
		}
	}
	if (!items) {
		throw new Error(packageText("ai.commentary-generator.28"));
	}
	return { items, usage: readTokenUsage(usage) };
}
