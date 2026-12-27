import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AI_MEMORY_MAX_ITEMS, AI_RECENT_COMMENTS_MAX } from "@bilibili-notify/internal";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { dataPath } from "../../runtime/roots.js";
import { createCreatorMemoryStore, groupMemoryIdentity } from "../creator-memory-store.js";

vi.mock("node:fs/promises", async (importOriginal) => {
	const fs = await importOriginal<typeof import("node:fs/promises")>();
	return { ...fs, readdir: vi.fn(fs.readdir), readFile: vi.fn(fs.readFile) };
});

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

	it("lists identities in filename order with at most 16 concurrent reads", async () => {
		const dir = dataPath(dataRoot, "ai", "memory");
		await mkdir(dir, { recursive: true });
		const entries = Array.from({ length: 18 }, (_, index) => ({
			filename: `${String(index).padStart(2, "0")}.json`,
			identity: { sourceKey: "fake", externalId: String(99 - index) },
		}));
		for (const { filename, identity } of entries) {
			await writeFile(
				join(dir, filename),
				JSON.stringify({
					version: 1,
					identity,
					memories: [{ id: "m1", content: "fact", source: "manual", createdAt: "", updatedAt: "" }],
				}),
			);
		}
		vi.mocked<(dir: string) => Promise<string[]>>(readdir).mockResolvedValueOnce(
			entries.map(({ filename }) => filename).reverse(),
		);
		const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
		let pending = 0;
		let peak = 0;
		const reads = vi.mocked(readFile).mockImplementation(async (path, options) => {
			pending += 1;
			peak = Math.max(peak, pending);
			try {
				return await fs.readFile(path, options);
			} finally {
				pending -= 1;
			}
		});
		const store = createCreatorMemoryStore({ dataRoot, logger: silentLogger });
		try {
			expect(await store.listIdentities()).toEqual(entries.map(({ identity }) => identity));
			expect(peak).toBe(16);
		} finally {
			reads.mockRestore();
			await store.close();
		}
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

	it("caps get() recentComments at AI_RECENT_COMMENTS_MAX even when older files hold more entries", async () => {
		const id = { sourceKey: "bilibili", externalId: "legacy-max" };
		const store1 = createCreatorMemoryStore({ dataRoot, logger: silentLogger });
		for (let i = 1; i <= AI_RECENT_COMMENTS_MAX; i += 1) {
			await store1.recordComment(id, {
				postId: `p${i}`,
				postSummary: `第 ${i} 期`,
				comment: `点评 ${i}`,
				url: `https://example.com/p${i}`,
			});
		}
		await store1.close();

		const dir = dataPath(dataRoot, "ai", "memory");
		const { readdirSync, readFileSync } = await import("node:fs");
		const file = join(dir, readdirSync(dir)[0] ?? "");
		const raw = JSON.parse(readFileSync(file, "utf8")) as {
			recentComments: Array<Record<string, unknown>>;
		};
		raw.recentComments.push({
			postId: "p-extra-1",
			postSummary: "超出的旧动态",
			comment: "超出的旧点评",
			url: "https://example.com/extra1",
			createdAt: "2026-11-01T10:00:00.000Z",
			memoryExtracted: true,
		});
		await writeFile(file, JSON.stringify(raw), "utf8");

		const store2 = createCreatorMemoryStore({ dataRoot, logger: silentLogger });
		const loaded = await store2.get(id);
		expect(loaded.recentComments).toHaveLength(AI_RECENT_COMMENTS_MAX);
		expect(loaded.recentComments.some((c) => c.postId === "p-extra-1")).toBe(false);
		await store2.close();
	});

	it("stores group memory under groups/<id>.json without polluting listIdentities", async () => {
		const store = createCreatorMemoryStore({ dataRoot, logger: silentLogger });
		const groupId = "group-123";
		const groupKey = groupMemoryIdentity(groupId);
		await store.addMemory(groupKey, { content: "共享记忆", source: "manual" });
		const files = await readdir(dataPath(dataRoot, "ai", "memory", "groups"));
		expect(files).toEqual([`${groupId}.json`]);
		expect(await store.listIdentities()).toEqual([]);
		expect(silentLogger.warn).not.toHaveBeenCalled();
		await store.close();
	});

	it("merges member memories and recentComments into group deduplicating newest within caps", async () => {
		let tick = 0;
		const now = () => new Date(Date.UTC(2026, 11, 20, 0, 0, tick++));
		const store = createCreatorMemoryStore({ dataRoot, logger: silentLogger, now });
		const m1 = { sourceKey: "bilibili", externalId: "1" };
		const m2 = { sourceKey: "douyin", externalId: "2" };
		await store.addMemory(m1, { content: "共同特征", source: "comment" });
		await store.recordComment(m1, {
			postId: "shared-post",
			postSummary: "旧摘要",
			comment: "旧点评",
			url: "https://example.com/old",
		});
		await store.addMemory(m2, { content: "  共同特征 ", source: "manual" });
		await store.recordComment(m2, {
			postId: "shared-post",
			postSummary: "新摘要",
			comment: "新点评",
			url: "https://example.com/new",
		});
		for (let i = 0; i < AI_MEMORY_MAX_ITEMS; i++) {
			await store.addMemory(m1, { content: `记忆A-${i}`, source: "chat" });
		}
		for (let i = 0; i < AI_RECENT_COMMENTS_MAX; i++) {
			await store.recordComment(m2, {
				postId: `p2-${i}`,
				postSummary: `s-${i}`,
				comment: `c-${i}`,
				url: `https://example.com/${i}`,
			});
		}

		await store.mergeIntoGroup("grp-merge", [m1, m2]);
		const merged = await store.get(groupMemoryIdentity("grp-merge"));
		expect(merged.memories).toHaveLength(AI_MEMORY_MAX_ITEMS);
		expect(merged.recentComments).toHaveLength(AI_RECENT_COMMENTS_MAX);
		expect(merged.recentComments.some((c) => c.postId === `p2-${AI_RECENT_COMMENTS_MAX - 1}`)).toBe(
			true,
		);
		expect(merged.memories.filter((m) => m.content.trim() === "共同特征")).toHaveLength(1);
		await store.close();
	});

	it("keeps edits and deletions across restart and dissolution, including duplicate member entries", async () => {
		const store = createCreatorMemoryStore({ dataRoot, logger: silentLogger });
		const a = { sourceKey: "bilibili", externalId: "1" };
		const b = { sourceKey: "douyin", externalId: "2" };
		const key = groupMemoryIdentity("grp-edit");
		for (const member of [a, b]) {
			await store.addMemory(member, { content: "旧昵称", source: "manual" });
			await store.addMemory(member, { content: "已撤回", source: "chat" });
			await store.recordComment(member, {
				postId: "p1",
				postSummary: "作品",
				comment: "旧点评",
				url: "",
			});
		}
		await store.mergeIntoGroup(key.externalId, [a, b]);
		for (const item of (await store.get(key)).memories) {
			if (item.content === "旧昵称") await store.updateMemory(key, item.id, { content: "新昵称" });
			else await store.deleteMemory(key, item.id);
		}
		await store.clearComments(key);
		await store.close();

		const reopened = createCreatorMemoryStore({ dataRoot, logger: silentLogger });
		await reopened.mergeIntoGroup(key.externalId, [a, b]);
		expect((await reopened.get(key)).memories.map((m) => m.content)).toEqual(["新昵称"]);
		await reopened.copyGroupToMembers(key.externalId, [a, b], { removeGroupFile: true });
		for (const member of [a, b]) {
			const record = await reopened.get(member);
			expect(record.memories.map((m) => m.content)).toEqual(["新昵称"]);
			expect(record.recentComments).toEqual([]);
		}
		await reopened.close();
	});

	it("does not restore the last deleted memory on detachment", async () => {
		const store = createCreatorMemoryStore({ dataRoot, logger: silentLogger });
		const member = { sourceKey: "bilibili", externalId: "1" };
		const key = groupMemoryIdentity("grp-clear");
		const added = await store.addMemory(member, { content: "删除我", source: "manual" });
		if (!added.ok) throw new Error("expected a saved memory");
		await store.mergeIntoGroup(key.externalId, [member]);
		await store.deleteMemory(key, added.item.id);
		await store.copyGroupToMembers(key.externalId, [member]);
		expect((await store.get(member)).memories).toEqual([]);
		await store.close();
	});

	it("keeps overflow private until detachment even when space opens in the group", async () => {
		let tick = 0;
		const now = () => new Date(Date.UTC(2026, 11, 20, 0, 0, tick++));
		const store = createCreatorMemoryStore({ dataRoot, logger: silentLogger, now });
		const member = { sourceKey: "bilibili", externalId: "1" };
		const key = groupMemoryIdentity("grp-cap");
		await store.recordComment(member, {
			postId: "extra",
			postSummary: "",
			comment: "个人点评",
			url: "",
		});
		for (let i = 0; i < AI_RECENT_COMMENTS_MAX; i++) {
			await store.recordComment(key, {
				postId: String(i),
				postSummary: "",
				comment: "共享点评",
				url: "",
			});
		}
		await store.mergeIntoGroup(key.externalId, [member]);
		await store.clearComments(key);
		await store.mergeIntoGroup(key.externalId, [member]);
		expect((await store.get(key)).recentComments).toEqual([]);
		await store.copyGroupToMembers(key.externalId, [member]);
		expect((await store.get(member)).recentComments.map((c) => c.postId)).toEqual(["extra"]);
		await store.mergeIntoGroup(key.externalId, [member]);
		expect((await store.get(key)).recentComments.map((c) => c.postId)).toEqual(["extra"]);
		await store.close();
	});

	it("does not overwrite an unreadable group or consume members during recovery", async () => {
		const store = createCreatorMemoryStore({ dataRoot, logger: silentLogger });
		const member = { sourceKey: "bilibili", externalId: "1" };
		const key = groupMemoryIdentity("grp-recover");
		await store.addMemory(member, { content: "个人记忆", source: "manual" });
		await store.addMemory(key, { content: "原有记忆", source: "manual" });
		vi.mocked(readFile).mockRejectedValueOnce(
			Object.assign(new Error("read failed"), { code: "EIO" }),
		);
		await expect(store.mergeIntoGroup(key.externalId, [member])).rejects.toThrow();
		expect((await store.get(key)).memories.map((m) => m.content)).toEqual(["原有记忆"]);
		expect((await store.get(member)).memories.map((m) => m.content)).toEqual(["个人记忆"]);
		await store.close();
	});

	it("copies group memories back to members and optionally removes group file", async () => {
		const store = createCreatorMemoryStore({ dataRoot, logger: silentLogger });
		const groupKey = groupMemoryIdentity("grp-copy");
		const m1 = { sourceKey: "bilibili", externalId: "1" };
		const m2 = { sourceKey: "douyin", externalId: "2" };
		await store.addMemory(groupKey, { content: "组内共享记忆", source: "manual" });

		await store.copyGroupToMembers("grp-copy", [m1]);
		expect((await store.get(m1)).memories.map((m) => m.content)).toEqual(["组内共享记忆"]);
		expect((await store.get(groupKey)).memories.map((m) => m.content)).toEqual(["组内共享记忆"]);

		await store.copyGroupToMembers("grp-copy", [m2], { removeGroupFile: true });
		expect((await store.get(m2)).memories.map((m) => m.content)).toEqual(["组内共享记忆"]);
		expect((await store.get(groupKey)).memories).toEqual([]);
		await store.close();
	});
});
