import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AiUsageResponse } from "@bilibili-notify/contract";
import { Hono } from "hono";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { type AiUsageStore, createAiUsageStore } from "../../ai/usage-store.js";
import { createAiRoute } from "../ai.js";
import type { RouteDeps } from "../types.js";

let dataRoot: string;
let usageStore: AiUsageStore;
let app: Hono;

beforeEach(async () => {
	dataRoot = await mkdtemp(join(tmpdir(), "bn-ai-usage-route-"));
	const now = new Date("2026-06-30T01:00:00Z");
	usageStore = createAiUsageStore({
		dataRoot,
		now: () => now,
		logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
	});
	await usageStore.record({
		scene: "testPush",
		model: "test-model",
		rounds: 1,
		inputTokens: 80,
		cachedTokens: 20,
		outputTokens: 12,
		reasoningTokens: 3,
		unfinished: false,
		ts: now.getTime(),
	});
	const deps = { runtime: { pipeline: { usageStore } } } as unknown as RouteDeps;
	app = new Hono().route("/api/ai", createAiRoute(deps));
});

afterEach(async () => {
	await usageStore.close();
	await rm(dataRoot, { recursive: true, force: true });
});

it.each([
	["", 7],
	["?days=0", 1],
	["?days=123", 90],
	["?days=oops", 7],
])("GET /api/ai/usage%s returns %i days", async (query, days) => {
	const response = await app.request(`/api/ai/usage${query}`);
	expect(response.status).toBe(200);
	const data = (await response.json()) as AiUsageResponse;
	expect(data).toMatchObject({
		days,
		summary: { calls: 1, inputTokens: 80, outputTokens: 12, cacheHitRate: 0.25 },
		scenes: [{ scene: "testPush", reasoningTokens: 3 }],
	});
	expect(data.daily).toHaveLength(days);
	expect(data.daily.at(-1)).toMatchObject({ date: "2026-06-30", calls: 1 });
});

it("DELETE /api/ai/usage clears the history returned by GET", async () => {
	const response = await app.request("/api/ai/usage", { method: "DELETE" });
	expect(response.status).toBe(200);
	expect(await response.json()).toEqual({ ok: true });

	const get = await app.request("/api/ai/usage");
	expect(await get.json()).toMatchObject({ summary: { calls: 0 }, scenes: [] });
});
