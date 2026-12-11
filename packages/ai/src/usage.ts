import { AsyncLocalStorage } from "node:async_hooks";
import { packageText } from "@bilibili-notify/internal/texts";

export type AiUsageScene = "post" | "liveSummary" | "chat" | "testPush" | "title" | "other";

export interface AiUsageRecord {
	scene: AiUsageScene;
	model: string;
	rounds: number;
	inputTokens: number | undefined;
	cachedTokens: number | undefined;
	outputTokens: number | undefined;
	reasoningTokens: number | undefined;
	/** Paired counts from rounds that reported both input and valid cache hits. */
	cacheMeasuredInput?: number;
	cacheMeasuredHits?: number;
	unfinished: boolean;
	/** Unix time in milliseconds. */
	ts: number;
}

const usageScope = new AsyncLocalStorage<{
	scene: AiUsageScene;
	onUsage: (record: AiUsageRecord) => void;
}>();

export function withAiUsage<T>(
	scene: AiUsageScene,
	onUsage: ((record: AiUsageRecord) => void) | undefined,
	run: () => T,
): T {
	// An unobserved generator may itself run inside an observed call's tool.
	return onUsage ? usageScope.run({ scene, onUsage }, run) : usageScope.exit(run);
}

/**
 * 一轮请求的用量,四格。**缺的格子是 undefined,不是 0** —— 0 是「真的一个
 * 都没有」,把「没报」写成 0 会让日志凭空多出一笔「零缓存命中」,比不写更误导。
 */
export interface TokenUsage {
	input: number | undefined;
	/** 缓存命中。它**包含在** {@link input} 里,两者不能相加。 */
	cached: number | undefined;
	output: number | undefined;
	/** 思考。它**包含在** {@link output} 里。 */
	reasoning: number | undefined;
}

/** 只认非负有限数 —— 网关塞来的字符串、null、负数一律当没报。 */
function count(v: unknown): number | undefined {
	return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;
}

/** 安全地往下取一层;不是对象就 undefined。厂商扩展字段不在 SDK 类型里,只能这么读。 */
function field(obj: unknown, key: string): unknown {
	return obj !== null && typeof obj === "object"
		? (obj as Record<string, unknown>)[key]
		: undefined;
}

/**
 * 把一份 usage 读成四格。两套协议的字段名互不相交,一个函数兼收:
 *
 * - chat completions:`prompt_tokens` / `completion_tokens`;缓存命中优先
 *   `prompt_tokens_details.cached_tokens`,其次顶层 `prompt_cache_hit_tokens`
 *   (DeepSeek / 硅基流动的厂商扩展),两者都有而不同时取较大者 —— 有的家
 *   标准字段恒报 0、真数只写在扩展里;思考在 `completion_tokens_details.reasoning_tokens`。
 * - Responses API:`input_tokens` / `output_tokens` / `input_tokens_details.cached_tokens`
 *   / `output_tokens_details.reasoning_tokens`。
 */
export function readTokenUsage(raw: unknown): TokenUsage {
	const stdCached = count(field(field(raw, "prompt_tokens_details"), "cached_tokens"));
	const vendorCached = count(field(raw, "prompt_cache_hit_tokens"));
	const chatCached =
		stdCached !== undefined && vendorCached !== undefined
			? Math.max(stdCached, vendorCached)
			: (stdCached ?? vendorCached);
	return {
		input: count(field(raw, "prompt_tokens")) ?? count(field(raw, "input_tokens")),
		cached: chatCached ?? count(field(field(raw, "input_tokens_details"), "cached_tokens")),
		output: count(field(raw, "completion_tokens")) ?? count(field(raw, "output_tokens")),
		reasoning:
			count(field(field(raw, "completion_tokens_details"), "reasoning_tokens")) ??
			count(field(field(raw, "output_tokens_details"), "reasoning_tokens")),
	};
}

/**
 * 把各轮加总。**任何一轮缺某一格,总数那格就是 undefined** —— 半截的和比
 * 「不知道」更误导:它看起来像个准数,其实少算了那一轮。
 */
function sumRounds(rounds: readonly TokenUsage[]): TokenUsage {
	const total = (key: keyof TokenUsage): number | undefined => {
		if (rounds.length === 0) return undefined;
		let sum = 0;
		for (const r of rounds) {
			const v = r[key];
			if (v === undefined) return undefined;
			sum += v;
		}
		return sum;
	};
	return {
		input: total("input"),
		cached: total("cached"),
		output: total("output"),
		reasoning: total("reasoning"),
	};
}

function sumReportedRounds(rounds: readonly TokenUsage[]) {
	let inputTokens: number | undefined;
	let cachedTokens: number | undefined;
	let outputTokens: number | undefined;
	let reasoningTokens: number | undefined;
	let cacheMeasuredInput = 0;
	let cacheMeasuredHits = 0;
	const add = (total: number | undefined, value: number | undefined) =>
		value === undefined ? total : (total ?? 0) + value;
	for (const { input, cached, output, reasoning } of rounds) {
		inputTokens = add(inputTokens, input);
		cachedTokens = add(cachedTokens, cached);
		outputTokens = add(outputTokens, output);
		reasoningTokens = add(reasoningTokens, reasoning);
		if (input !== undefined && cached !== undefined && cached <= input) {
			cacheMeasuredInput += input;
			cacheMeasuredHits += cached;
		}
	}
	return {
		inputTokens,
		cachedTokens,
		outputTokens,
		reasoningTokens,
		cacheMeasuredInput,
		cacheMeasuredHits,
	};
}

/**
 * 一次**逻辑调用**的用量日志行 —— 工具环跑了几轮就加总几轮,只出这一行。
 *
 * `unfinished`:调用中途失败 / 被取消,但之前已有几轮成功返回(那几轮的 token
 * 已经花出去了,照记,只是标一句别让人当成一次完整的回答)。
 *
 * `unit`:`rounds` 每一项算作什么。缺省「轮」(工具环);看图一批几张图并发各发
 * 一次,那不是先后的轮次,写「张」。
 */
export function formatUsageLine(
	label: string,
	model: string,
	rounds: readonly TokenUsage[],
	opts: { unfinished?: boolean; unit?: "round" | "image" } = {},
): string {
	const t = sumRounds(rounds);
	// The protocol runner formats this line in its finally block. The scope keeps
	// the scene and listener local to the call, including concurrent tool loops.
	const observer = usageScope.getStore();
	if (observer && rounds.length > 0 && opts.unit !== "image") {
		try {
			usageScope.exit(() =>
				observer.onUsage({
					scene: observer.scene,
					model,
					rounds: rounds.length,
					...sumReportedRounds(rounds),
					unfinished: opts.unfinished ?? false,
					ts: Date.now(),
				}),
			);
		} catch {
			// Usage reporting is independent of the model response.
		}
	}
	const n = (v: number | undefined) =>
		v === undefined ? packageText("ai.log.usage.unknown") : String(v);
	return packageText("ai.log.usage.line", {
		label,
		model,
		count: rounds.length,
		unit:
			opts.unit === "image"
				? packageText("ai.log.usage.images")
				: packageText("ai.log.usage.rounds"),
		input: n(t.input),
		cached: n(t.cached),
		output: n(t.output),
		reasoning: n(t.reasoning),
		unfinished: opts.unfinished ? packageText("ai.log.usage.unfinished") : "",
	});
}
