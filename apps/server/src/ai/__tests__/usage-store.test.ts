import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AiUsageRecord } from "@bilibili-notify/ai";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { createAiUsageStore } from "../usage-store.js";

const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
let dataRoot: string;
let today: Date;

beforeEach(async () => {
	dataRoot = await mkdtemp(join(tmpdir(), "bn-ai-usage-"));
	today = new Date("2026-06-30T01:00:00Z");
	logger.warn.mockClear();
});

afterEach(async () => {
	await rm(dataRoot, { recursive: true, force: true });
});

function openStore() {
	return createAiUsageStore({ dataRoot, logger, now: () => today });
}

function entry(over: Partial<AiUsageRecord> = {}): AiUsageRecord {
	return {
		scene: "post",
		model: "test-model",
		rounds: 2,
		inputTokens: 100,
		cachedTokens: 50,
		outputTokens: 20,
		reasoningTokens: 8,
		unfinished: false,
		ts: today.getTime(),
		...over,
	};
}

it("aggregates by UTC date and scene and drains concurrent records on close", async () => {
	const store = openStore();
	const writes = [
		store.record(entry({ ts: Date.parse("2026-06-29T23:59:59Z") })),
		store.record(entry({ inputTokens: 200, cachedTokens: 150, unfinished: true })),
		store.record(entry({ scene: "chat", cachedTokens: undefined, reasoningTokens: undefined })),
	];
	await store.close();
	await Promise.all(writes);

	const reopened = openStore();
	const result = await reopened.query(2);
	await reopened.close();

	expect(result.summary).toEqual({
		calls: 3,
		rounds: 6,
		inputTokens: 400,
		cachedTokens: 200,
		outputTokens: 60,
		reasoningTokens: 16,
		unfinishedCalls: 1,
		cacheHitRate: 2 / 3,
	});
	expect(result.scenes).toMatchObject([
		{ scene: "post", calls: 2, inputTokens: 300, cacheHitRate: 2 / 3 },
		{ scene: "chat", calls: 1, inputTokens: 100, cacheHitRate: null },
	]);
	expect(result.daily).toMatchObject([
		{ date: "2026-06-29", calls: 1 },
		{ date: "2026-06-30", calls: 2 },
	]);
});

it("prunes dates older than the 90-day UTC window on write", async () => {
	let store = openStore();
	await store.record(entry({ ts: Date.parse("2026-04-02T00:00:00Z") }));
	expect((await store.query(90)).summary.calls).toBe(1);

	today = new Date("2026-07-01T00:00:00Z");
	await store.record(entry());
	expect((await store.query(90)).summary.calls).toBe(1);
	await store.close();

	// Reopen with the old clock so the removed date would be visible if still on disk.
	today = new Date("2026-06-30T23:59:59Z");
	store = openStore();
	expect((await store.query(90)).summary.calls).toBe(0);
	await store.close();
});

it("persists reported tokens and uses only the measured rounds for cache hit rates", async () => {
	const store = openStore();
	await store.record(
		entry({
			rounds: 4,
			inputTokens: 270,
			cachedTokens: 115,
			outputTokens: 31,
			reasoningTokens: undefined,
			cacheMeasuredInput: 100,
			cacheMeasuredHits: 80,
		}),
	);
	await store.record(
		entry({
			scene: "chat",
			inputTokens: 50,
			cachedTokens: 25,
			cacheMeasuredInput: 0,
			cacheMeasuredHits: 0,
		}),
	);
	await store.close();

	const reopened = openStore();
	const result = await reopened.query(7);
	await reopened.close();

	expect(result.summary).toMatchObject({
		rounds: 6,
		inputTokens: 320,
		cachedTokens: 140,
		outputTokens: 51,
		reasoningTokens: 8,
		cacheHitRate: 0.8,
	});
	expect(result.scenes).toEqual(
		expect.arrayContaining([
			expect.objectContaining({ scene: "post", cacheHitRate: 0.8 }),
			expect.objectContaining({ scene: "chat", cacheHitRate: null }),
		]),
	);
});

it.each(["{broken", '{"version":1,"daily":[]}'])("recovers from corrupt data: %s", async (raw) => {
	await mkdir(join(dataRoot, "ai"));
	await writeFile(join(dataRoot, "ai", "usage.json"), raw);
	const store = openStore();
	expect((await store.query(7)).summary.calls).toBe(0);
	expect(logger.warn).toHaveBeenCalledOnce();
	await store.record(entry({ scene: "title" }));
	await store.close();

	const reopened = openStore();
	expect((await reopened.query(7)).scenes).toMatchObject([{ scene: "title", calls: 1 }]);
	await reopened.close();
});

it("orders clear between pending and subsequent records and persists the result", async () => {
	const store = openStore();
	await Promise.all([
		store.record(entry()),
		store.clear(),
		store.record(entry({ scene: "title" })),
	]);
	await store.close();

	const reopened = openStore();
	expect((await reopened.query(7)).scenes).toMatchObject([{ scene: "title", calls: 1 }]);
	await reopened.clear();
	await reopened.close();

	const cleared = openStore();
	expect((await cleared.query(90)).summary.calls).toBe(0);
	await cleared.close();
});
