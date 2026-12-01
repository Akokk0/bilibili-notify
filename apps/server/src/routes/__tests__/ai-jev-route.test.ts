import {
	fail,
	JEV_DEFAULT_BASE_URL,
	JEV_DEFAULT_MODEL,
	JEV_HIGH_CONFIDENCE_THRESHOLD,
	makeDefaultGlobalSettings,
	ok,
} from "@bilibili-notify/internal";
import { describe, expect, it, vi } from "vite-plus/test";
import { createAiRoute } from "../ai.js";
import type { RouteDeps } from "../types.js";

function makeDeps(savedJev: { apiKey?: string; baseUrl?: string; model?: string } = {}) {
	const globals = makeDefaultGlobalSettings();
	globals.ai.enabled = false;
	globals.ai.jev = {
		baseUrl: savedJev.baseUrl ?? "",
		apiKey: savedJev.apiKey ?? "",
		model: savedJev.model ?? JEV_DEFAULT_MODEL,
	};
	return {
		deps: {
			runtime: {
				serviceCtx: {
					logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
					forSubsystem: () => ({
						logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
					}),
				},
			},
			store: {
				getTargets: () => [],
				getGlobals: () => globals,
			},
		} as unknown as RouteDeps,
	};
}

describe("AI Jev routes (/api/ai/jev/*)", () => {
	it("POST /jev/models rejects masked cell and falls back to saved apiKey when omitted", async () => {
		const listModels = vi.fn(async () =>
			ok({
				models: [{ name: "jev-latest", description: "Latest", releaseDate: "2026-01-01" }],
			}),
		);
		const evaluate = vi.fn();
		const { deps } = makeDeps({ apiKey: "sk-saved-jev", baseUrl: "https://saved.example.com/" });
		const app = createAiRoute(deps, { jevClient: { evaluate, listModels } });

		const maskedRes = await app.request("/jev/models", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ apiKey: { masked: "••••••••" } }),
		});
		expect(maskedRes.status).toBe(400);

		const savedRes = await app.request("/jev/models", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({}),
		});
		expect(savedRes.status).toBe(200);
		expect(listModels).toHaveBeenCalledWith(
			{ baseUrl: "https://saved.example.com", apiKey: "sk-saved-jev", model: JEV_DEFAULT_MODEL },
			expect.objectContaining({ signal: expect.any(AbortSignal) }),
		);
		expect(await savedRes.json()).toEqual({
			ok: true,
			models: [{ name: "jev-latest", description: "Latest", releaseDate: "2026-01-01" }],
		});
	});

	it("POST /jev/models uses draft apiKey/baseUrl over saved values even when ai.enabled=false", async () => {
		const listModels = vi.fn(async () => ok({ models: [] }));
		const { deps } = makeDeps({ apiKey: "sk-saved-jev" });
		const app = createAiRoute(deps, { jevClient: { evaluate: vi.fn(), listModels } });

		const res = await app.request("/jev/models", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ apiKey: "sk-draft", baseUrl: "" }),
		});
		expect(res.status).toBe(200);
		expect(listModels).toHaveBeenCalledWith(
			{ baseUrl: JEV_DEFAULT_BASE_URL, apiKey: "sk-draft", model: JEV_DEFAULT_MODEL },
			expect.anything(),
		);
	});

	it("POST /jev/models maps failure responses via respondFailure", async () => {
		const listModels = vi.fn(async () => fail("unauthorized", "Jev 服务返回 HTTP 401。"));
		const { deps } = makeDeps({ apiKey: "sk-bad" });
		const app = createAiRoute(deps, { jevClient: { evaluate: vi.fn(), listModels } });

		const res = await app.request("/jev/models", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({}),
		});
		expect(res.status).toBe(403);
		expect(await res.json()).toMatchObject({ code: "unauthorized" });
	});

	it("POST /jev/test validates input, rejects masked cell, falls back to saved credentials, and returns scores", async () => {
		const evaluate = vi.fn(async () =>
			ok({
				model: "jev-v2",
				blocked: true,
				threshold: JEV_HIGH_CONFIDENCE_THRESHOLD,
				results: [{ rule: "推广商品", score: 0.91, matched: true }],
				usage: { inputTokens: 12, outputTokens: 4 },
			}),
		);
		const { deps } = makeDeps({ apiKey: "sk-saved", model: "jev-v2" });
		const app = createAiRoute(deps, { jevClient: { evaluate, listModels: vi.fn() } });

		const maskedRes = await app.request("/jev/test", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				text: "测试文本",
				rules: ["推广商品"],
				apiKey: { masked: "••••••••" },
			}),
		});
		expect(maskedRes.status).toBe(400);

		const invalidRes = await app.request("/jev/test", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ text: "   ", rules: ["  "] }),
		});
		expect(invalidRes.status).toBe(400);

		const res = await app.request("/jev/test", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				text: "限量商品火热预售中",
				rules: ["推广商品"],
			}),
		});
		expect(res.status).toBe(200);
		expect(evaluate).toHaveBeenCalledWith(
			{ baseUrl: JEV_DEFAULT_BASE_URL, apiKey: "sk-saved", model: "jev-v2" },
			{ text: "限量商品火热预售中", rules: ["推广商品"] },
			expect.objectContaining({ signal: expect.any(AbortSignal) }),
		);
		expect(await res.json()).toEqual({
			ok: true,
			model: "jev-v2",
			blocked: true,
			threshold: JEV_HIGH_CONFIDENCE_THRESHOLD,
			results: [{ rule: "推广商品", score: 0.91, matched: true }],
			usage: { inputTokens: 12, outputTokens: 4 },
		});
	});
});
