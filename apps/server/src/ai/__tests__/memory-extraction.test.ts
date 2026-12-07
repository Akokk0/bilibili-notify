import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
	CommentaryProvider,
	CreatorMemoryExtractInput,
	CreatorMemoryOperation,
} from "@bilibili-notify/ai";
import { AI_MEMORY_MAX_ITEMS } from "@bilibili-notify/internal";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { createCreatorMemoryStore } from "../creator-memory-store.js";
import { createCreatorMemoryExtractor } from "../memory-extraction.js";

const silentLogger = {
	debug: vi.fn(),
	info: vi.fn(),
	warn: vi.fn(),
	error: vi.fn(),
};

describe("createCreatorMemoryExtractor", () => {
	let dataRoot: string;

	beforeEach(async () => {
		dataRoot = await mkdtemp(join(tmpdir(), "bn-memory-extract-"));
		silentLogger.debug.mockReset();
		silentLogger.info.mockReset();
		silentLogger.warn.mockReset();
		silentLogger.error.mockReset();
	});

	afterEach(async () => {
		await rm(dataRoot, { recursive: true, force: true });
	});

	it("skips extraction while recentComments has at most 2 entries", async () => {
		const id = { sourceKey: "bilibili", externalId: "1000" };
		const store = createCreatorMemoryStore({ dataRoot, logger: silentLogger });
		await store.recordComment(id, {
			postId: "p1",
			postSummary: "第一期",
			comment: "点评1",
			url: "https://example.com/1",
		});
		await store.recordComment(id, {
			postId: "p2",
			postSummary: "第二期",
			comment: "点评2",
			url: "https://example.com/2",
		});

		const extractSpy = vi.fn(async () => []);
		const extractor = createCreatorMemoryExtractor({
			ai: () => ({ comment: async () => "", extractCreatorMemory: extractSpy }),
			memoryStore: store,
			logger: silentLogger,
		});

		extractor.schedule(id, { creatorName: "UP主" });
		await extractor.drain();
		await extractor.close();
		expect(extractSpy).not.toHaveBeenCalled();
		await store.close();
	});

	it("distills only rolled-off entries (>2) in chronological order, allows updating manual/re-adding deleted items, marks extracted, and skips on next schedule", async () => {
		const id = { sourceKey: "bilibili", externalId: "1001" };
		const store = createCreatorMemoryStore({ dataRoot, logger: silentLogger });
		const manual = await store.addMemory(id, {
			content: "手工填写的旧称呼",
			source: "manual",
		});
		const unlocked = await store.addMemory(id, {
			content: "旧的周更计划",
			source: "chat",
		});
		const toDelete = await store.addMemory(id, {
			content: "已过时的旧栏目",
			source: "comment",
		});
		const deletedByUser = await store.addMemory(id, {
			content: "后来又重新火起来的梗",
			source: "manual",
		});
		if (deletedByUser.ok) await store.deleteMemory(id, deletedByUser.item.id);

		for (const [n, summary] of [
			[1, "第1期"],
			[2, "第2期"],
			[3, "第3期"],
			[4, "第4期"],
			[5, "第5期"],
		] as const) {
			await store.recordComment(id, {
				postId: `p${n}`,
				postSummary: summary,
				comment: `点评${n}`,
				url: `https://example.com/p${n}`,
			});
		}

		const calls: CreatorMemoryExtractInput[] = [];
		const ai: CommentaryProvider = {
			comment: async () => "",
			extractCreatorMemory: async (input) => {
				calls.push(input);
				const ops: CreatorMemoryOperation[] = [];
				if (manual.ok)
					ops.push({ action: "update", id: manual.item.id, content: "与时俱进的新称呼" });
				if (unlocked.ok)
					ops.push({ action: "update", id: unlocked.item.id, content: "每周五晚更新" });
				if (toDelete.ok) ops.push({ action: "delete", id: toDelete.item.id });
				ops.push({ action: "add", content: "后来又重新火起来的梗" });
				ops.push({ action: "add", content: "固定做周末电台节目" });
				return ops;
			},
		};

		const extractor = createCreatorMemoryExtractor({
			ai: () => ai,
			memoryStore: store,
			logger: silentLogger,
		});

		extractor.schedule(id, { creatorName: "UP主", model: "deepseek-chat" });
		await extractor.drain();

		expect(calls).toHaveLength(1);
		expect(calls[0]?.rolledOffComments.map((c) => c.postSummary)).toEqual([
			"第1期",
			"第2期",
			"第3期",
		]);
		expect(calls[0]?.activeWindowComments?.map((c) => c.postSummary)).toEqual(["第5期", "第4期"]);
		expect(calls[0]?.model).toBe("deepseek-chat");

		const state = await store.get(id);
		expect(state.memories.map((m) => ({ content: m.content, source: m.source }))).toEqual([
			{ content: "固定做周末电台节目", source: "comment" },
			{ content: "后来又重新火起来的梗", source: "comment" },
			{ content: "每周五晚更新", source: "chat" },
			{ content: "与时俱进的新称呼", source: "manual" },
		]);
		expect(state.recentComments.filter((c) => c.memoryExtracted).map((c) => c.postId)).toEqual([
			"p3",
			"p2",
			"p1",
		]);

		// Re-scheduling without new rolled-off entries performs 0 calls
		extractor.schedule(id, { creatorName: "UP主" });
		await extractor.drain();
		expect(calls).toHaveLength(1);

		await extractor.close();
		await store.close();
	});

	it("serializes extractions for the same creator so second sees first's memories", async () => {
		const id = { sourceKey: "bilibili", externalId: "1002" };
		const store = createCreatorMemoryStore({ dataRoot, logger: silentLogger });
		for (const i of [1, 2, 3]) {
			await store.recordComment(id, {
				postId: `p${i}`,
				postSummary: `s${i}`,
				comment: `c${i}`,
				url: `https://example.com/${i}`,
			});
		}

		const seenByCall: number[] = [];
		let resolveFirst!: (ops: CreatorMemoryOperation[]) => void;
		let count = 0;
		const ai: CommentaryProvider = {
			comment: async () => "",
			extractCreatorMemory: async (input) => {
				count += 1;
				seenByCall.push(input.existingMemories.length);
				if (count === 1) {
					return new Promise((r) => {
						resolveFirst = r;
					});
				}
				return [{ action: "add", content: "第二条记忆" }];
			},
		};

		const extractor = createCreatorMemoryExtractor({
			ai: () => ai,
			memoryStore: store,
			logger: silentLogger,
		});

		extractor.schedule(id, { creatorName: "UP" });
		await vi.waitFor(() => expect(seenByCall).toHaveLength(1));

		await store.recordComment(id, {
			postId: "p4",
			postSummary: "s4",
			comment: "c4",
			url: "https://example.com/4",
		});
		extractor.schedule(id, { creatorName: "UP" });

		resolveFirst([{ action: "add", content: "第一条记忆" }]);
		await extractor.drain();
		await extractor.close();

		expect(seenByCall).toEqual([0, 1]);
		expect((await store.get(id)).memories).toHaveLength(2);
		await store.close();
	});

	it("executes delete and update before add so freeing a slot at 50/50 lets add succeed in the same batch", async () => {
		const id = { sourceKey: "bilibili", externalId: "cap-50" };
		const store = createCreatorMemoryStore({ dataRoot, logger: silentLogger });
		let oldestId = "";
		for (let i = 1; i <= AI_MEMORY_MAX_ITEMS; i += 1) {
			const res = await store.addMemory(id, {
				content: `既有记忆 ${i}`,
				source: "comment",
			});
			if (i === 1 && res.ok) oldestId = res.item.id;
		}
		for (const i of [1, 2, 3]) {
			await store.recordComment(id, {
				postId: `p${i}`,
				postSummary: `s${i}`,
				comment: `c${i}`,
				url: `https://example.com/${i}`,
			});
		}

		const ai: CommentaryProvider = {
			comment: async () => "",
			extractCreatorMemory: async () => [
				{ action: "add", content: "全新重要长期记忆" },
				{ action: "delete", id: oldestId },
			],
		};

		const extractor = createCreatorMemoryExtractor({
			ai: () => ai,
			memoryStore: store,
			logger: silentLogger,
		});
		extractor.schedule(id, { creatorName: "UP" });
		await extractor.drain();
		await extractor.close();

		const state = await store.get(id);
		expect(state.memories).toHaveLength(AI_MEMORY_MAX_ITEMS);
		expect(state.memories.some((m) => m.id === oldestId)).toBe(false);
		expect(state.memories.some((m) => m.content === "全新重要长期记忆")).toBe(true);
		await store.close();
	});

	it("does not mark rolled-off comments extracted on failure so next schedule retries, and aborts on close", async () => {
		const id = { sourceKey: "bilibili", externalId: "1003" };
		const store = createCreatorMemoryStore({ dataRoot, logger: silentLogger });
		for (const i of [1, 2, 3]) {
			await store.recordComment(id, {
				postId: `p${i}`,
				postSummary: `s${i}`,
				comment: `c${i}`,
				url: `https://example.com/${i}`,
			});
		}

		let aborted = false;
		let callIndex = 0;
		let secondStarted = false;

		const ai: CommentaryProvider = {
			comment: async () => "",
			extractCreatorMemory: async (input) => {
				callIndex += 1;
				if (callIndex === 1) {
					throw new Error("boom");
				}
				secondStarted = true;
				return new Promise((_resolve, reject) => {
					input.signal?.addEventListener("abort", () => {
						aborted = true;
						reject(new Error("aborted"));
					});
				});
			},
		};

		const extractor = createCreatorMemoryExtractor({
			ai: () => ai,
			memoryStore: store,
			logger: silentLogger,
		});

		extractor.schedule(id, { creatorName: "UP" });
		await vi.waitFor(() => expect(silentLogger.warn).toHaveBeenCalled());
		await extractor.drain();

		expect((await store.get(id)).recentComments.some((c) => c.memoryExtracted)).toBe(false);

		extractor.schedule(id, { creatorName: "UP" });
		await vi.waitFor(() => expect(secondStarted).toBe(true));
		await extractor.close();
		expect(aborted).toBe(true);
		await store.close();
	});
});
