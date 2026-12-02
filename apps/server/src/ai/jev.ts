import type { JevModelView, JevRuleEvaluation } from "@bilibili-notify/contract";
import {
	fail,
	JEV_HIGH_CONFIDENCE_THRESHOLD,
	JEV_MAX_RULES,
	ok,
	type ResolvedJevService,
	type Result,
} from "@bilibili-notify/internal";
import { t } from "../i18n/index.js";

/** 单次发往 Jev 的纯文本上限（字符数），防止超长正文或专栏塞爆请求体。 */
export const JEV_MAX_TEXT_LEN = 10_000;

const JEV_DEFAULT_TIMEOUT_MS = 10_000;

export interface JevClientOptions {
	signal?: AbortSignal;
	fetch?: typeof fetch;
	timeoutMs?: number;
}

export interface JevEvaluationResult {
	model: string;
	blocked: boolean;
	threshold: number;
	results: JevRuleEvaluation[];
	usage?: { inputTokens: number; outputTokens: number };
}

function validateCredentials(service: ResolvedJevService): Result<{ baseUrl: string }> {
	if (!service.apiKey.trim()) {
		return fail("not_configured", t("jev.notConfigured"));
	}
	try {
		const url = new URL(service.baseUrl);
		if (url.protocol !== "http:" && url.protocol !== "https:") {
			return fail("invalid", t("jev.invalidUrl"));
		}
		return ok({ baseUrl: url.toString().replace(/\/+$/, "") });
	} catch {
		return fail("invalid", t("jev.invalidUrl"));
	}
}

function failureCodeForStatus(status: number): "unauthorized" | "rate_limited" | "unavailable" {
	if (status === 401 || status === 403) return "unauthorized";
	if (status === 429) return "rate_limited";
	return "unavailable";
}

async function requestJevJson(
	url: string,
	apiKey: string,
	init: Omit<RequestInit, "headers" | "redirect" | "signal"> & {
		headers?: Record<string, string>;
	},
	opts: JevClientOptions = {},
): Promise<Result<{ data: unknown }>> {
	const timeoutSignal = AbortSignal.timeout(opts.timeoutMs ?? JEV_DEFAULT_TIMEOUT_MS);
	const signal = opts.signal ? AbortSignal.any([opts.signal, timeoutSignal]) : timeoutSignal;
	const requestInit: RequestInit = {
		...init,
		headers: {
			Authorization: `Bearer ${apiKey}`,
			...init.headers,
		},
		redirect: "error",
		signal,
	};
	try {
		const response = opts.fetch
			? await opts.fetch(url, requestInit)
			: await fetch(url, requestInit);
		if (!response.ok) {
			await response.body?.cancel();
			return fail(
				failureCodeForStatus(response.status),
				t("jev.http", { status: response.status }),
				{ upstreamCode: response.status },
			);
		}
		const data = (await response.json().catch(() => null)) as unknown;
		if (!data || typeof data !== "object") {
			return fail("unavailable", t("jev.badResponse"));
		}
		return ok({ data });
	} catch (err) {
		const timedOut = timeoutSignal.aborted || (err instanceof Error && err.name === "TimeoutError");
		return fail(
			timedOut ? "timeout" : "unavailable",
			timedOut ? t("jev.timeout") : t("jev.network"),
		);
	}
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function parseUsage(raw: unknown): { inputTokens: number; outputTokens: number } | undefined {
	if (!isPlainRecord(raw)) return undefined;
	const { input_tokens, output_tokens } = raw;
	if (typeof input_tokens !== "number" || typeof output_tokens !== "number") return undefined;
	if (!Number.isFinite(input_tokens) || !Number.isFinite(output_tokens)) return undefined;
	return { inputTokens: input_tokens, outputTokens: output_tokens };
}

/**
 * 调用 TypeSafe Jev `/v1/systemone` 对多条自然语言条件做一次并发 `noul` 语义判断（仅纯文本）。
 * 任一条件置信度 ≥ {@link JEV_HIGH_CONFIDENCE_THRESHOLD} 即判拦截。
 */
export async function evaluateJevRules(
	service: ResolvedJevService,
	input: { text: string; rules: readonly string[] },
	opts?: JevClientOptions,
): Promise<Result<JevEvaluationResult>> {
	const creds = validateCredentials(service);
	if (!creds.ok) return creds;

	const activeRules = input.rules
		.map((rule) => rule.trim())
		.filter(Boolean)
		.slice(0, JEV_MAX_RULES);

	if (!input.text.trim() || activeRules.length === 0) {
		return ok({
			model: service.model,
			blocked: false,
			threshold: JEV_HIGH_CONFIDENCE_THRESHOLD,
			results: [],
		});
	}

	const state =
		input.text.length > JEV_MAX_TEXT_LEN ? input.text.slice(0, JEV_MAX_TEXT_LEN) : input.text;

	const questions = Object.fromEntries(
		activeRules.map((instructions, idx) => [`r${idx}`, { type: "noul" as const, instructions }]),
	);

	const res = await requestJevJson(
		`${creds.baseUrl}/v1/systemone`,
		service.apiKey,
		{
			method: "POST",
			headers: { "Content-Type": "application/json" },
			// v1 明确只传纯文本 `state`，不附带任何图片/视频或 `assets`。
			body: JSON.stringify({
				model: service.model,
				state,
				questions,
			}),
		},
		opts,
	);
	if (!res.ok) return res;

	const payload = res.data as Record<string, unknown>;
	if (!isPlainRecord(payload.answers)) {
		return fail("unavailable", t("jev.badResponse"));
	}

	const results: JevRuleEvaluation[] = [];
	for (const [i, rule] of activeRules.entries()) {
		const answer = payload.answers[`r${i}`];
		if (!isPlainRecord(answer) || answer.type !== "noul") {
			return fail("unavailable", t("jev.badResponse"));
		}
		const score = answer.noul;
		if (typeof score !== "number" || !Number.isFinite(score) || score < 0 || score > 1) {
			return fail("unavailable", t("jev.badResponse"));
		}
		results.push({
			rule,
			score,
			matched: score >= JEV_HIGH_CONFIDENCE_THRESHOLD,
		});
	}

	const model =
		typeof payload.model === "string" && payload.model.trim() ? payload.model : service.model;
	const usage = parseUsage(payload.usage);

	return ok({
		model,
		blocked: results.some((r) => r.matched),
		threshold: JEV_HIGH_CONFIDENCE_THRESHOLD,
		results,
		...(usage ? { usage } : {}),
	});
}

/**
 * 调用 TypeSafe Jev `GET /v1/models` 获取可用模型列表。
 */
export async function listJevModels(
	service: ResolvedJevService,
	opts?: JevClientOptions,
): Promise<Result<{ models: JevModelView[] }>> {
	const creds = validateCredentials(service);
	if (!creds.ok) return creds;

	const res = await requestJevJson(
		`${creds.baseUrl}/v1/models`,
		service.apiKey,
		{ method: "GET" },
		opts,
	);
	if (!res.ok) return res;

	const payload = res.data as Record<string, unknown>;
	if (!Array.isArray(payload.models)) {
		return fail("unavailable", t("jev.badResponse"));
	}

	const models: JevModelView[] = [];
	for (const item of payload.models) {
		if (!isPlainRecord(item) || typeof item.name !== "string" || !item.name.trim()) {
			return fail("unavailable", t("jev.badResponse"));
		}
		models.push({
			name: item.name,
			description: typeof item.description === "string" ? item.description : "",
			releaseDate: typeof item.release_date === "string" ? item.release_date : "",
		});
	}

	return ok({ models });
}
