import { readFile } from "node:fs/promises";
import type { AiUsageRecord, AiUsageScene } from "@bilibili-notify/ai";
import type { AiUsageResponse, AiUsageSummaryView } from "@bilibili-notify/contract";
import { createSerialQueue, type Logger } from "@bilibili-notify/internal";
import { atomicWriteJson } from "@bilibili-notify/storage";
import { z } from "zod";
import { logText } from "../i18n/index.js";
import { dataPath } from "../runtime/roots.js";

const MAX_DAYS = 90;
const DAY_MS = 86_400_000;
const scene = z.enum({
	post: "post",
	liveSummary: "liveSummary",
	chat: "chat",
	testPush: "testPush",
	title: "title",
	other: "other",
} satisfies { [S in AiUsageScene]: S });
const count = z.number().nonnegative();
const aggregate = z.object({
	calls: count,
	rounds: count,
	unfinishedCalls: count,
	inputTokens: count,
	cachedTokens: count,
	outputTokens: count,
	reasoningTokens: count,
	cacheMeasuredInput: count,
	cacheMeasuredHits: count,
});
const usageFile = z.object({
	version: z.literal(1),
	daily: z.record(z.iso.date(), z.partialRecord(scene, aggregate)),
});
type UsageFile = z.infer<typeof usageFile>;
type Aggregate = z.infer<typeof aggregate>;

export interface AiUsageStore {
	record(entry: AiUsageRecord): Promise<void>;
	query(days: number): Promise<AiUsageResponse>;
	clear(): Promise<void>;
	close(): Promise<void>;
}

const emptyFile = (): UsageFile => ({ version: 1, daily: {} });

function emptyAggregate(): Aggregate {
	return {
		calls: 0,
		rounds: 0,
		unfinishedCalls: 0,
		inputTokens: 0,
		cachedTokens: 0,
		outputTokens: 0,
		reasoningTokens: 0,
		cacheMeasuredInput: 0,
		cacheMeasuredHits: 0,
	};
}

function add(target: Aggregate, source: Aggregate): void {
	for (const key of Object.keys(target) as (keyof Aggregate)[]) target[key] += source[key];
}

function summaryOf({
	cacheMeasuredInput,
	cacheMeasuredHits,
	...totals
}: Aggregate): AiUsageSummaryView {
	return {
		...totals,
		cacheHitRate: cacheMeasuredInput > 0 ? cacheMeasuredHits / cacheMeasuredInput : null,
	};
}

function aggregateOf(entry: AiUsageRecord): Aggregate {
	const { inputTokens, cachedTokens, cacheMeasuredInput, cacheMeasuredHits } = entry;
	const hasRoundMeasurements = cacheMeasuredInput !== undefined && cacheMeasuredHits !== undefined;
	const cacheMeasured =
		inputTokens !== undefined && cachedTokens !== undefined && cachedTokens <= inputTokens;
	return {
		calls: 1,
		rounds: entry.rounds,
		unfinishedCalls: Number(entry.unfinished),
		inputTokens: inputTokens ?? 0,
		cachedTokens: cachedTokens ?? 0,
		outputTokens: entry.outputTokens ?? 0,
		reasoningTokens: entry.reasoningTokens ?? 0,
		cacheMeasuredInput: hasRoundMeasurements ? cacheMeasuredInput : cacheMeasured ? inputTokens : 0,
		cacheMeasuredHits: hasRoundMeasurements ? cacheMeasuredHits : cacheMeasured ? cachedTokens : 0,
	};
}

const utcDate = (ts: number) => new Date(ts).toISOString().slice(0, 10);

export function createAiUsageStore({
	dataRoot,
	logger,
	now = () => new Date(),
}: {
	dataRoot: string;
	logger: Logger;
	now?: () => Date;
}): AiUsageStore {
	const path = dataPath(dataRoot, "ai", "usage.json");
	const queue = createSerialQueue();
	let current: UsageFile | undefined;

	async function load(): Promise<UsageFile> {
		if (current) return current;
		let raw: string;
		try {
			raw = await readFile(path, "utf8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			current = emptyFile();
			return current;
		}
		try {
			current = usageFile.parse(JSON.parse(raw));
		} catch (error) {
			logger.warn(logText("log.stats.readFailed"), { event: "ai.usage_corrupt", path }, error);
			current = emptyFile();
		}
		return current;
	}

	async function save(next: UsageFile): Promise<void> {
		await atomicWriteJson(path, next);
		current = next;
	}

	return {
		async record(entry) {
			if (queue.closed) return;
			try {
				await queue.run(path, async () => {
					const today = now().getTime();
					const first = utcDate(today - (MAX_DAYS - 1) * DAY_MS);
					const last = utcDate(today);
					const date = utcDate(entry.ts);
					const stored = await load();
					const daily = Object.fromEntries(
						Object.entries(stored.daily).filter(([day]) => day >= first && day <= last),
					);
					if (date >= first && date <= last) {
						const scenes = { ...daily[date] };
						const totals = { ...(scenes[entry.scene] ?? emptyAggregate()) };
						add(totals, aggregateOf(entry));
						scenes[entry.scene] = totals;
						daily[date] = scenes;
					}
					await save({ version: 1, daily });
				});
			} catch (error) {
				logger.warn(
					logText("log.stats.appendFailed"),
					{ event: "ai.usage_write_failed", path },
					error,
				);
			}
		},
		query(requestedDays) {
			return queue.run(path, async () => {
				const days = Number.isNaN(requestedDays)
					? 7
					: Math.max(1, Math.min(MAX_DAYS, Math.trunc(requestedDays)));
				const stored = await load();
				const today = now().getTime();
				const byScene = new Map<AiUsageScene, Aggregate>();
				const total = emptyAggregate();
				const daily = Array.from({ length: days }, (_, index) => {
					const date = utcDate(today - (days - 1 - index) * DAY_MS);
					const day = emptyAggregate();
					for (const name of scene.options) {
						const row = stored.daily[date]?.[name];
						if (!row) continue;
						add(day, row);
						const sceneTotal = byScene.get(name) ?? emptyAggregate();
						add(sceneTotal, row);
						byScene.set(name, sceneTotal);
					}
					add(total, day);
					return { date, ...summaryOf(day) };
				});
				const scenes = scene.options.flatMap((name) => {
					const row = byScene.get(name);
					return row ? [{ scene: name, ...summaryOf(row) }] : [];
				});
				return { days, summary: summaryOf(total), scenes, daily };
			});
		},
		clear: () => queue.run(path, () => save(emptyFile())),
		close: () => queue.close(),
	};
}
