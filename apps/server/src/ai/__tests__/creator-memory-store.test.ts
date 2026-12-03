import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AI_RECENT_COMMENTS_MAX } from "@bilibili-notify/internal";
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
			allowSuppressed: false,
		});
		expect(added.ok).toBe(true);
		await store1.addMemory(b, {
			content: "抖音端主做切片直播回放",
			source: "manual",
			allowSuppressed: true,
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

	it("deduplicates normalized memory content and suppresses deleted/corrected content against automatic re-add", async () => {
		const id = { sourceKey: "bilibili", externalId: "42" };
		const store = createCreatorMemoryStore({ dataRoot, logger: silentLogger });

		const first = await store.addMemory(id, {
			content: "固定系列叫做《夜航》",
			source: "chat",
			allowSuppressed: false,
		});
		expect(first.ok).toBe(true);
		if (!first.ok) return;

		// Duplicate normalized content returns existing item without duplicating
		const dup = await store.addMemory(id, {
			content: "  固定系列叫做《夜航》 ",
			source: "chat",
			allowSuppressed: false,
		});
		expect(dup.ok).toBe(true);
		expect((await store.get(id)).memories).toHaveLength(1);

		// User correction updates content and puts old text into suppression tombstone
		const updated = await store.updateMemory(id, first.item.id, {
			content: "固定系列叫做《夜行》",
			byUser: true,
		});
		expect(updated.ok).toBe(true);
		if (updated.ok) {
			expect(updated.item.content).toBe("固定系列叫做《夜行》");
			expect(updated.item.lockedByUser).toBe(true);
		}

		// Automatic save trying to re-add old corrected text "固定系列叫做《夜航》" is suppressed
		const suppressedReadd = await store.addMemory(id, {
			content: "固定系列叫做《夜航》",
			source: "chat",
			allowSuppressed: false,
		});
		expect(suppressedReadd.ok).toBe(false);
		if (!suppressedReadd.ok) expect(suppressedReadd.code).toBe("conflict");

		// Explicit user / manual add overrides tombstone
		const manualOverride = await store.addMemory(id, {
			content: "固定系列叫做《夜航》",
			source: "manual",
			allowSuppressed: true,
		});
		expect(manualOverride.ok).toBe(true);

		// Delete also suppresses against auto re-add
		if (manualOverride.ok) {
			const del = await store.deleteMemory(id, manualOverride.item.id);
			expect(del.ok).toBe(true);
		}
		const afterDel = await store.addMemory(id, {
			content: "固定系列叫做《夜航》",
			source: "chat",
			allowSuppressed: false,
		});
		expect(afterDel.ok).toBe(false);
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
		await store1.addMemory(id, { content: "x", source: "manual", allowSuppressed: true });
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
});
