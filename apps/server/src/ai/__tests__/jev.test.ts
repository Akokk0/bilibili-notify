import {
	JEV_DEFAULT_BASE_URL,
	JEV_DEFAULT_MODEL,
	JEV_HIGH_CONFIDENCE_THRESHOLD,
	JEV_MAX_RULES,
	resolveJevService,
} from "@bilibili-notify/internal";
import { describe, expect, it, vi } from "vite-plus/test";
import { evaluateJevRules, JEV_MAX_TEXT_LEN, listJevModels } from "../jev.js";

describe("Jev TypeSafe client", () => {
	describe("evaluateJevRules", () => {
		it("returns not_configured without calling fetch when apiKey is missing", async () => {
			const request = vi.fn<typeof fetch>();
			const result = await evaluateJevRules(
				resolveJevService({ apiKey: "   " }),
				{ text: "这是一条推广内容", rules: ["推广商品"] },
				{ fetch: request },
			);
			expect(result.ok).toBe(false);
			if (!result.ok) expect(result.code).toBe("not_configured");
			expect(request).not.toHaveBeenCalled();
		});

		it("skips network and returns unblocked when text or rules are empty", async () => {
			const request = vi.fn<typeof fetch>();
			const svc = resolveJevService({ apiKey: "jev-key" });

			const emptyText = await evaluateJevRules(
				svc,
				{ text: "   \n  ", rules: ["推广商品"] },
				{ fetch: request },
			);
			expect(emptyText).toEqual({
				ok: true,
				model: JEV_DEFAULT_MODEL,
				blocked: false,
				threshold: JEV_HIGH_CONFIDENCE_THRESHOLD,
				results: [],
			});

			const emptyRules = await evaluateJevRules(
				svc,
				{ text: "普通日常分享", rules: ["", "   "] },
				{ fetch: request },
			);
			expect(emptyRules).toEqual({
				ok: true,
				model: JEV_DEFAULT_MODEL,
				blocked: false,
				threshold: JEV_HIGH_CONFIDENCE_THRESHOLD,
				results: [],
			});
			expect(request).not.toHaveBeenCalled();
		});

		it("returns invalid without calling fetch for non-http baseUrl", async () => {
			const request = vi.fn<typeof fetch>();
			const result = await evaluateJevRules(
				{ baseUrl: "ftp://bad.example.com", apiKey: "jev-key", model: JEV_DEFAULT_MODEL },
				{ text: "hello", rules: ["rule"] },
				{ fetch: request },
			);
			expect(result.ok).toBe(false);
			if (!result.ok) expect(result.code).toBe("invalid");
			expect(request).not.toHaveBeenCalled();
		});

		it("sends text-only multi-rule noul request and blocks when any score >= threshold (0.85)", async () => {
			const request = vi.fn<typeof fetch>(async () => {
				return new Response(
					JSON.stringify({
						model: "jev-latest",
						answers: {
							r0: { type: "noul", noul: 0.2 },
							r1: { type: "noul", noul: 0.85 },
						},
						usage: { input_tokens: 42, output_tokens: 8 },
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			});

			const result = await evaluateJevRules(
				resolveJevService({ apiKey: "jev-key" }),
				{
					text: "【限时优惠】点击下方链接购买年度课程",
					rules: ["包含抽奖转发活动", "主要目的是推广商品、课程或付费服务", "   "],
				},
				{ fetch: request },
			);

			expect(request).toHaveBeenCalledTimes(1);
			const firstCall = request.mock.calls[0];
			expect(firstCall).toBeDefined();
			const [url, init] = firstCall as [unknown, RequestInit | undefined];
			expect(url).toBe(`${JEV_DEFAULT_BASE_URL}/v1/systemone`);
			expect(init?.method).toBe("POST");
			expect(init?.redirect).toBe("error");
			const headers = init?.headers as Record<string, string>;
			expect(headers.Authorization).toBe("Bearer jev-key");
			expect(headers["Content-Type"]).toBe("application/json");
			expect(headers["TypeSafe-Danger-Zone-Images"]).toBeUndefined();

			const payload = JSON.parse(String(init?.body)) as Record<string, unknown>;
			expect("assets" in payload).toBe(false);
			expect(payload).toEqual({
				model: "jev-latest",
				state: "【限时优惠】点击下方链接购买年度课程",
				questions: {
					r0: { type: "noul", instructions: "包含抽奖转发活动" },
					r1: { type: "noul", instructions: "主要目的是推广商品、课程或付费服务" },
				},
			});

			expect(result).toEqual({
				ok: true,
				model: "jev-latest",
				blocked: true,
				threshold: 0.85,
				results: [
					{ rule: "包含抽奖转发活动", score: 0.2, matched: false },
					{ rule: "主要目的是推广商品、课程或付费服务", score: 0.85, matched: true },
				],
				usage: { inputTokens: 42, outputTokens: 8 },
			});
		});

		it("does not block when highest confidence is just below 0.85", async () => {
			const request = vi.fn<typeof fetch>(async () => {
				return new Response(
					JSON.stringify({
						model: "jev-latest",
						answers: { r0: { type: "noul", noul: 0.849 } },
					}),
					{ status: 200 },
				);
			});

			const result = await evaluateJevRules(
				resolveJevService({ apiKey: "jev-key" }),
				{ text: "也许提了一嘴周边", rules: ["推广商品"] },
				{ fetch: request },
			);

			expect(result.ok).toBe(true);
			if (result.ok) {
				expect(result.blocked).toBe(false);
				expect(result.results).toEqual([{ rule: "推广商品", score: 0.849, matched: false }]);
			}
		});

		it("caps text length to 10,000 chars and rules count to JEV_MAX_RULES", async () => {
			const request = vi.fn<typeof fetch>(async (_url, init) => {
				const body = JSON.parse(String(init?.body)) as {
					questions: Record<string, unknown>;
				};
				const answers = Object.fromEntries(
					Object.keys(body.questions).map((k) => [k, { type: "noul", noul: 0.1 }]),
				);
				return new Response(JSON.stringify({ model: "jev-latest", answers }), { status: 200 });
			});

			const longText = "a".repeat(JEV_MAX_TEXT_LEN + 500);
			const manyRules = Array.from({ length: JEV_MAX_RULES + 5 }, (_, i) => `rule-${i}`);
			const result = await evaluateJevRules(
				resolveJevService({ apiKey: "jev-key" }),
				{ text: longText, rules: manyRules },
				{ fetch: request },
			);

			expect(result.ok).toBe(true);
			const body = JSON.parse(String(request.mock.calls[0]?.[1]?.body)) as {
				state: string;
				questions: Record<string, unknown>;
			};
			expect(body.state.length).toBe(JEV_MAX_TEXT_LEN);
			expect(Object.keys(body.questions)).toHaveLength(JEV_MAX_RULES);
		});

		it("returns Result failure on HTTP error, invalid JSON, missing answers, or abort/timeout", async () => {
			const svc = resolveJevService({ apiKey: "jev-key" });

			const httpErr = await evaluateJevRules(
				svc,
				{ text: "hi", rules: ["r"] },
				{ fetch: vi.fn(async () => new Response("Unauthorized", { status: 401 })) },
			);
			expect(httpErr.ok).toBe(false);
			if (!httpErr.ok) expect(httpErr.upstreamCode).toBe(401);

			const badJson = await evaluateJevRules(
				svc,
				{ text: "hi", rules: ["r"] },
				{ fetch: vi.fn(async () => new Response("{bad", { status: 200 })) },
			);
			expect(badJson.ok).toBe(false);

			const missingAnswer = await evaluateJevRules(
				svc,
				{ text: "hi", rules: ["r"] },
				{
					fetch: vi.fn(
						async () =>
							new Response(JSON.stringify({ model: "jev-latest", answers: {} }), { status: 200 }),
					),
				},
			);
			expect(missingAnswer.ok).toBe(false);

			const aborted = await evaluateJevRules(
				svc,
				{ text: "hi", rules: ["r"] },
				{
					fetch: vi.fn(async () => {
						throw new DOMException("Timed out", "TimeoutError");
					}),
				},
			);
			expect(aborted.ok).toBe(false);
			if (!aborted.ok) expect(aborted.code).toBe("timeout");
		});
	});

	describe("listJevModels", () => {
		it("returns not_configured when apiKey is missing", async () => {
			const request = vi.fn<typeof fetch>();
			const res = await listJevModels(resolveJevService({ apiKey: "" }), { fetch: request });
			expect(res.ok).toBe(false);
			if (!res.ok) expect(res.code).toBe("not_configured");
			expect(request).not.toHaveBeenCalled();
		});

		it("fetches and maps GET /v1/models", async () => {
			const request = vi.fn<typeof fetch>(async () => {
				return new Response(
					JSON.stringify({
						models: [
							{
								name: "jev-latest",
								description: "Latest Jev model",
								release_date: "2026-01-01",
							},
						],
					}),
					{ status: 200 },
				);
			});

			const res = await listJevModels(
				resolveJevService({ baseUrl: "https://custom.typesafe.ai/", apiKey: "k" }),
				{ fetch: request },
			);
			expect(request).toHaveBeenCalledWith(
				"https://custom.typesafe.ai/v1/models",
				expect.objectContaining({
					method: "GET",
					redirect: "error",
					headers: expect.objectContaining({ Authorization: "Bearer k" }),
				}),
			);
			expect(res).toEqual({
				ok: true,
				models: [
					{ name: "jev-latest", description: "Latest Jev model", releaseDate: "2026-01-01" },
				],
			});
		});

		it("returns failure on HTTP error or invalid model list payload", async () => {
			const svc = resolveJevService({ apiKey: "k" });
			const errRes = await listJevModels(svc, {
				fetch: vi.fn(async () => new Response("fail", { status: 502 })),
			});
			expect(errRes.ok).toBe(false);

			const malformed = await listJevModels(svc, {
				fetch: vi.fn(async () => new Response(JSON.stringify({ nope: true }), { status: 200 })),
			});
			expect(malformed.ok).toBe(false);
		});
	});
});
