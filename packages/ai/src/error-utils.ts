import { packageText } from "@bilibili-notify/internal/texts";
import type { CommentaryGeneratorSettings } from "./commentary-generator";

type AiSecrets = Pick<
	CommentaryGeneratorSettings,
	"apiKey" | "lightConnection" | "fallbackConnection"
>;

/**
 * 认 `Retry-After` 时最多肯等多久(秒)。超过它就**不重来了**,老老实实报错 ——
 * 截成 20 秒照样重来是最糟的一种:网关说要冷却五分钟,二十秒后再敲必然又是一个
 * 429(有的服务商还会因为早退重试延长封禁),白烧一次往返。要么按它说的等,
 * 要么就别等 —— 没有中间态。
 */
const MAX_RETRY_AFTER_S = 20;

export class ModelRefusal extends Error {
	constructor() {
		super(packageText("ai.modelSafety.refused"));
	}
}

/** 被调用方取消时抛的错。带记号是为了让外圈的 catch 认得出它、别再换个姿势重来。 */
export function cancelledError(): Error {
	return Object.assign(new Error(packageText("ai.commentary-generator.1")), { cancelled: true });
}

/**
 * 账户层面的拒绝 —— 说人话地描述它,拿不准就返回 null。
 *
 * 这几种错误的共同点是**换个参数重来一样会被拒**:拒绝发生在账单和鉴权那一层,
 * 跟请求体里有没有 `stream`、开没开 thinking 毫无关系。所以它们既不该触发回落
 * 非流式,也不该触发 thinking 降级 —— 那只是把同一个错误再撞一次。
 *
 * 更要紧的是**别把原因说错**:硅基流动余额用完时回的是干巴巴一句
 * `402 status code (no body)`,若还套上「流式不可用」的措辞,主人只会以为是
 * 流式坏了,去翻代码而不是去充值。
 */
function rejectionOf(e: unknown): Error | null {
	const status = (e as { status?: unknown } | null)?.status;
	const msg =
		status === 401
			? packageText("ai.commentary-generator.12")
			: status === 402
				? packageText("ai.commentary-generator.13")
				: status === 403
					? packageText("ai.commentary-generator.14")
					: status === 429
						? packageText("ai.commentary-generator.15")
						: null;
	// 带上 status 再抛:外层那条 thinking 降级路径也要靠它认出「重来也没用」。
	// **headers 也要带**:流式那条路的 429 就是在这里被重新造成一个新错误的,
	// 原来那个 SDK 错误上的 Retry-After 一并丢掉的话,retryAfterMs 就永远读不到
	// ——于是那道「按网关点名的时间回来」只在非流式路上活着,而它本来是为
	// dashboard 聊天与皮肤生成(全走流式)写的。
	return msg
		? Object.assign(new Error(msg), { status, headers: (e as { headers?: unknown })?.headers })
		: null;
}

/**
 * 超时 —— 与账户拒绝同一类:**换个参数重来一样会超时**。
 *
 * 现场(2026-08-19 07:45:20 → 07:57:22):皮肤生成那趟非流式调用超时,先被当成
 * 「网关不支持流式」回落一次,再被当成「方言参数不受支持」摘掉 enable_thinking
 * 整轮重来 —— 两条降级路都是「换个姿势把同样长的活再干一遍」,而慢的是生成本身,
 * 姿势换不出速度。一道 120s 的闸就这么等成了 12 分 02 秒。
 *
 * 认得出它的只有 constructor.name 与那句 message:SDK 的
 * `APIConnectionTimeoutError` 不设 `name`,`status` 也是 undefined,
 * {@link rejectionOf} 那套按 status 分诊的判据一条都用不上。
 */
function timeoutOf(e: unknown): Error | null {
	if (!(e instanceof Error)) return null;
	const timedOut =
		(e as { timedOut?: unknown }).timedOut === true ||
		e.constructor?.name === "APIConnectionTimeoutError" ||
		e.name === "TimeoutError" ||
		/timed out|timeout/i.test(e.message);
	if (!timedOut) return null;
	// 打上记号再抛,和 rejectionOf 带 status 是同一个道理:这个错误会被**外面那圈
	// catch 再问一次**「重来有没有用」,而翻译过的中文里既没有 timeout 也没有
	// status,认不出来就又掉进方言降级那条路 —— 判过死刑的错误再撞一次,正是这
	// 整件事要修的毛病。
	return Object.assign(new Error(packageText("ai.commentary-generator.16")), { timedOut: true });
}

/**
 * 「重来也没用」的错误 —— 降级重试前一律先问它。账单/鉴权那一层的拒绝与超时
 * 都归这儿:前者换参数照样被拒,后者换姿势照样慢。
 */
export function fatalOf(e: unknown): Error | null {
	if (isModelRefusal(e)) return new ModelRefusal();
	return cancelledOf(e) ?? rejectionOf(e) ?? timeoutOf(e);
}

function isModelRefusal(e: unknown): boolean {
	return (
		e instanceof ModelRefusal || (e instanceof Error && /content exists risk/i.test(e.message))
	);
}

/** 调用方取消的请求，保留已有取消标记或转换 SDK 中止错误。 */
export function cancelledOf(e: unknown): Error | null {
	if (!(e instanceof Error)) return null;
	if ((e as { cancelled?: unknown }).cancelled === true) return e;
	return e.name === "AbortError" || e.constructor.name === "APIUserAbortError"
		? cancelledError()
		: null;
}

export function isRetryableUpstreamError(e: unknown): boolean {
	if (cancelledOf(e) || isModelRefusal(e)) return false;
	const status = (e as { status?: unknown } | null)?.status;
	if (typeof status === "number") return status === 429 || (status >= 500 && status < 600);
	if (timeoutOf(e)) return true;
	return (
		e instanceof Error &&
		(e.constructor.name === "APIConnectionError" ||
			/network (?:error|request failed)|fetch failed|socket hang up/i.test(e.message))
	);
}

/**
 * 网关**自己说了**什么时候可以回来 → 等它说的那么久,重来一次;没说 → null。
 *
 * 这是 `maxRetries: 0` 唯一真正弄丢的东西。限流(429)在
 * {@link rejectionOf} 里一直被归为「重来也没用」,理由是**立刻**重来只会加剧
 * ——那条理由完全成立,所以这里不去推翻它:只有网关自己回了 `Retry-After`
 * 才重来,而且严格按它给的时间等。那不是「立刻重来」,是「按它说的点回来」。
 *
 * 超时不在此列(它连响应头都没有,自然也没有这个头):重来一趟同样慢。
 * HTTP-date 形式的 Retry-After 不认(AI 网关不用它),Number() 得 NaN 即放弃。
 */
export function retryAfterMs(e: unknown): number | null {
	if ((e as { status?: unknown } | null)?.status !== 429) return null;
	const h = (e as { headers?: unknown } | null)?.headers;
	let raw: unknown = null;
	if (h && typeof (h as { get?: unknown }).get === "function") {
		raw = (h as { get(name: string): unknown }).get("retry-after");
	} else if (h && typeof h === "object") {
		const rec = h as Record<string, unknown>;
		raw = rec["retry-after"] ?? rec["Retry-After"];
	}
	if (typeof raw !== "string" && typeof raw !== "number") return null;
	const seconds = Number(raw);
	if (!Number.isFinite(seconds) || seconds < 0) return null;
	if (seconds > MAX_RETRY_AFTER_S) return null;
	return seconds * 1000;
}

/** 仅用于日志；实际请求继续使用完整配置地址。 */
export function logEndpoint(value: string, secrets: AiSecrets): string {
	try {
		const url = new URL(value);
		url.username = "";
		url.password = "";
		url.search = "";
		url.hash = "";
		return sanitizeErr(url.toString(), secrets);
	} catch {
		return sanitizeErr(value.split(/[?#]/, 1)[0] ?? "", secrets);
	}
}

/** 只保留错误诊断字段，并继续执行本包的密钥/Bearer遮盖；不携带SDK的headers或请求体。 */
export function logError(error: unknown, secrets: AiSecrets, seen = new Set<Error>()): unknown {
	if (!(error instanceof Error)) return sanitizeErr(error, secrets);
	if (seen.has(error)) return "[Circular]";
	seen.add(error);
	const clean = new Error(sanitizeErr(error, secrets));
	clean.name = sanitizeErr(error.name, secrets);
	if (error.stack) clean.stack = sanitizeErr(error.stack, secrets);
	if (error.cause !== undefined) clean.cause = logError(error.cause, secrets, seen);
	for (const key of ["code", "status"] as const) {
		const value = (error as unknown as Record<string, unknown>)[key];
		if (typeof value === "string" || typeof value === "number")
			Object.assign(clean, {
				[key]: typeof value === "string" ? sanitizeErr(value, secrets) : value,
			});
	}
	return clean;
}

export function sanitizeErr(e: unknown, secrets: string | AiSecrets): string {
	const keys =
		typeof secrets === "string"
			? [secrets]
			: [secrets.apiKey, secrets.lightConnection?.apiKey, secrets.fallbackConnection?.apiKey];
	let msg = (e instanceof Error ? e.message : String(e)).replace(
		/Bearer\s+[A-Za-z0-9._~+/=-]+/gi,
		"Bearer ***",
	);
	// Replace longer keys first when one is a prefix of another.
	for (const key of keys.filter(Boolean).sort((a, b) => (b?.length ?? 0) - (a?.length ?? 0))) {
		if (key) msg = msg.split(key).join("***");
	}
	return msg;
}
