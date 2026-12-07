import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AI_MEMORY_MAX_ITEMS, AI_RECENT_COMMENTS_MAX } from "@bilibili-notify/internal";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { dataPath } from "../../runtime/roots.js";
import { createCreatorMemoryStore } from "../creator-memory-store.js";

const silentLogger = {
	info: vi.fn(),
	warn: vi.fn(),
	error: vi.fn(),
	debug: vi.fn(),
};

describe("CreatorMemoryStore", () => {
	let dataRoot: string;

	beforeEach(async () => {
		dataRoot = await mkdtemp(join(tmpdir(), "bn-creator-memory-"));
		vi.clearAllMocks();
	});

	afterEach(async () => {
		await rm(dataRoot, { recursive: true, force: true });
	});

	it("isolates creators strictly by (sourceKey, externalId) and persists across restarts", async () => {
		const a = { sourceKey: "bilibili", externalId: "1001" };
		const b = { sourceKey: "douyin", externalId: "1001" };
		const c = { sourceKey: "bilibili", externalId: "1002" };

		const store1 = createCreatorMemoryStore({ dataRoot, logger: silentLogger });
		const added = await store1.addMemory(a, {
			content: "《夜航》是固定周更系列",
			source: "chat",
		});
		expect(added.ok).toBe(true);
		await store1.addMemory(b, {
			content: "抖音端主做切片直播回放",
			source: "manual",
		});
		await store1.close();

		const store2 = createCreatorMemoryStore({ dataRoot, logger: silentLogger });
		const recA = await store2.get(a);
		const recB = await store2.get(b);
		const recC = await store2.get(c);

		expect(recA.memories.map((m) => m.content)).toEqual(["《夜航》是固定周更系列"]);
		expect(recB.memories.map((m) => m.content)).toEqual(["抖音端主做切片直播回放"]);
		expect(recC.memories).toEqual([]);
		expect(await store2.listIdentities()).toHaveLength(2);
		await store2.close();
	});

	it("deduplicates normalized memory content, allows updating/re-adding manual or deleted memories, and enforces AI_MEMORY_MAX_ITEMS", async () => {
		const id = { sourceKey: "bilibili", externalId: "42" };
		const store = createCreatorMemoryStore({ dataRoot, logger: silentLogger });

		const first = await store.addMemory(id, {
			content: "固定系列叫做《夜航》",
			source: "manual",
		});
		expect(first.ok).toBe(true);
		if (!first.ok) return;

		// Duplicate normalized content returns existing item without duplicating
		const dup = await store.addMemory(id, {
			content: "  固定系列叫做《夜航》 ",
			source: "chat",
		});
		expect(dup.ok).toBe(true);
		if (dup.ok) expect(dup.deduplicated).toBe(true);
		expect((await store.get(id)).memories).toHaveLength(1);

		// Manual memory can be updated freely without lock protection
		const updated = await store.updateMemory(id, first.item.id, {
			content: "固定系列叫做《夜行》",
		});
		expect(updated.ok).toBe(true);
		if (updated.ok) {
			expect(updated.item.content).toBe("固定系列叫做《夜行》");
		}

		// Old content is not suppressed and can be added again later if relevant
		const readdOld = await store.addMemory(id, {
			content: "固定系列叫做《夜航》",
			source: "comment",
		});
		expect(readdOld.ok).toBe(true);

		// Deleting a memory does not block re-adding the same content later
		if (readdOld.ok) {
			const del = await store.deleteMemory(id, readdOld.item.id);
			expect(del.ok).toBe(true);
		}
		const afterDel = await store.addMemory(id, {
			content: "固定系列叫做《夜航》",
			source: "comment",
		});
		expect(afterDel.ok).toBe(true);

		// Enforces AI_MEMORY_MAX_ITEMS and frees a slot on delete
		for (let i = 3; i <= AI_MEMORY_MAX_ITEMS; i += 1) {
			const res = await store.addMemory(id, {
				content: `长期记忆条目 ${i}`,
				source: "comment",
			});
			expect(res.ok).toBe(true);
		}
		const overflow = await store.addMemory(id, {
			content: "第 51 条记忆",
			source: "comment",
		});
		expect(overflow.ok).toBe(false);
		if (!overflow.ok) expect(overflow.code).toBe("conflict");

		const current = (await store.get(id)).memories;
		expect(current).toHaveLength(AI_MEMORY_MAX_ITEMS);
		const firstId = current[0]?.id;
		if (!firstId) throw new Error("expected first memory id");
		await store.deleteMemory(id, firstId);
		const afterFree = await store.addMemory(id, {
			content: "第 51 条记忆",
			source: "comment",
		});
		expect(afterFree.ok).toBe(true);

		await store.close();
	});

	it("records recent comments deduped by postId and capped at AI_RECENT_COMMENTS_MAX", async () => {
		const id = { sourceKey: "bilibili", externalId: "99" };
		const store = createCreatorMemoryStore({ dataRoot, logger: silentLogger });

		await store.recordComment(id, {
			postId: "p1",
			postSummary: "第一期预告",
			comment: "期待第一期上线！",
			url: "https://example.com/p1",
		});
		// Repeated postId (repush / multi-target) overwrites/dedups rather than duplicating
		await store.recordComment(id, {
			postId: "p1",
			postSummary: "第一期预告（更新）",
			comment: "期待第一期上线！",
			url: "https://example.com/p1",
		});
		expect((await store.get(id)).recentComments).toHaveLength(1);

		for (let i = 2; i <= AI_RECENT_COMMENTS_MAX + 3; i += 1) {
			await store.recordComment(id, {
				postId: `p${i}`,
				postSummary: `第 ${i} 期`,
				comment: `点评 ${i}`,
				url: `https://example.com/p${i}`,
			});
		}

		const rec = await store.get(id);
		expect(rec.recentComments).toHaveLength(AI_RECENT_COMMENTS_MAX);
		expect(rec.recentComments[0]?.postId).toBe(`p${AI_RECENT_COMMENTS_MAX + 3}`);

		const delOne = await store.deleteComment(id, `p${AI_RECENT_COMMENTS_MAX + 3}`);
		expect(delOne.ok).toBe(true);
		expect((await store.get(id)).recentComments).toHaveLength(AI_RECENT_COMMENTS_MAX - 1);

		await store.clearComments(id);
		expect((await store.get(id)).recentComments).toEqual([]);
		await store.close();
	});

	it("degrades safely when disk file is corrupted", async () => {
		const id = { sourceKey: "bilibili", externalId: "broken" };
		const store1 = createCreatorMemoryStore({ dataRoot, logger: silentLogger });
		await store1.addMemory(id, { content: "x", source: "manual" });
		await store1.close();

		const dir = dataPath(dataRoot, "ai", "memory");
		const { readdirSync } = await import("node:fs");
		const file = readdirSync(dir)[0];
		expect(file).toBeDefined();
		if (!file) throw new Error("expected persisted memory file");
		await writeFile(join(dir, file), "{broken json", "utf8");

		const store2 = createCreatorMemoryStore({ dataRoot, logger: silentLogger });
		const rec = await store2.get(id);
		expect(rec.memories).toEqual([]);
		expect(silentLogger.warn).toHaveBeenCalled();
		await store2.close();
	});

	it("persists memoryExtracted on matching recentComments and clears it if postId is re-recorded", async () => {
		const id = { sourceKey: "bilibili", externalId: "mark-test" };
		const store1 = createCreatorMemoryStore({ dataRoot, logger: silentLogger });
		await store1.recordComment(id, {
			postId: "p1",
			postSummary: "第一期",
			comment: "点评1",
			url: "https://example.com/p1",
		});
		await store1.recordComment(id, {
			postId: "p2",
			postSummary: "第二期",
			comment: "点评2",
			url: "https://example.com/p2",
		});

		await store1.markCommentsExtracted(id, ["p1"]);
		await store1.close();

		const store2 = createCreatorMemoryStore({ dataRoot, logger: silentLogger });
		const loaded = await store2.get(id);
		expect(loaded.recentComments.find((c) => c.postId === "p1")?.memoryExtracted).toBe(true);
		expect(loaded.recentComments.find((c) => c.postId === "p2")?.memoryExtracted).toBeUndefined();

		await store2.recordComment(id, {
			postId: "p1",
			postSummary: "第一期（重推）",
			comment: "点评1新版",
			url: "https://example.com/p1",
		});
		const afterRerecord = await store2.get(id);
		expect(
			afterRerecord.recentComments.find((c) => c.postId === "p1")?.memoryExtracted,
		).toBeUndefined();
		await store2.close();
	});
});
