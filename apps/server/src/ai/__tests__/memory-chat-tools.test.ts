import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	AI_TOOL_CREATOR_MEMORY_DELETE,
	AI_TOOL_CREATOR_MEMORY_GET,
	AI_TOOL_CREATOR_MEMORY_SAVE,
	AI_TOOL_CREATOR_MEMORY_UPDATE,
} from "@bilibili-notify/contract";
import {
	makeDefaultGlobalSettings,
	makeEmptySubscription,
	type Subscription,
} from "@bilibili-notify/internal";
import { describe, expect, it, vi } from "vite-plus/test";
import { createCreatorMemoryStore } from "../creator-memory-store.js";
import { CREATOR_MEMORY_TOOL_TEXTS } from "../memory-chat-tool-texts.js";
import { createCreatorMemoryTools } from "../memory-chat-tools.js";

function makeSub(
	id: string,
	sourceKey: string,
	externalId: string,
	memoryEnabled?: boolean,
): Subscription {
	const sub = makeEmptySubscription({
		id,
		identity: { sourceKey, externalId },
	});
	if (memoryEnabled !== undefined) {
		sub.overrides = { ai: { memoryEnabled } };
	}
	return sub;
}

async function setupTools(opts: { globalEnabled?: boolean; subs?: Subscription[] } = {}) {
	const dir = await mkdtemp(join(tmpdir(), "bn-mem-tools-"));
	const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
	const memoryStore = createCreatorMemoryStore({ dataRoot: dir, logger });
	const globals = makeDefaultGlobalSettings();
	globals.ai.memory = { enabled: opts.globalEnabled ?? true };
	const subs = opts.subs ?? [
		makeSub("s1", "bilibili", "1001"),
		makeSub("s2", "youtube", "UC-1001"),
		makeSub("s3", "bilibili", "2002", false),
	];
	const tools = createCreatorMemoryTools({
		memoryStore,
		listSubscriptions: () => subs,
		getAiSettings: () => globals.ai,
		describeCreator: (identity) => ({
			platformLabel: identity.sourceKey === "youtube" ? "YouTube" : "哔哩哔哩",
			identityLabel: identity.externalId,
		}),
	});
	const byName = new Map(tools.map((t) => [t.definition.function.name, t]));
	const toolOf = (name: string) => {
		const tool = byName.get(name);
		if (!tool) throw new Error(`missing tool: ${name}`);
		return tool;
	};
	return { tools, byName, toolOf, memoryStore, globals, subs };
}

describe("createCreatorMemoryTools", () => {
	it("registers the 4 contract tool names with localized labels", async () => {
		const { byName } = await setupTools();
		expect([...byName.keys()]).toEqual([
			AI_TOOL_CREATOR_MEMORY_GET,
			AI_TOOL_CREATOR_MEMORY_SAVE,
			AI_TOOL_CREATOR_MEMORY_UPDATE,
			AI_TOOL_CREATOR_MEMORY_DELETE,
		]);
		for (const tool of byName.values()) {
			expect(tool.label.trim().length).toBeGreaterThan(0);
		}
	});

	it("isolates same-name creators via sourceKey:externalId and rejects invalid or unsubscribed targets", async () => {
		const { toolOf } = await setupTools();
		const save = toolOf(AI_TOOL_CREATOR_MEMORY_SAVE);
		const get = toolOf(AI_TOOL_CREATOR_MEMORY_GET);

		const r1 = await save.execute({
			creator: "bilibili:1001",
			content: "周五晚固定做杂谈回",
			trigger: "user_explicit",
		});
		const r2 = await save.execute({
			creator: "youtube:UC-1001",
			content: "周日唱英文歌回",
			trigger: "user_explicit",
		});
		expect(r1.ok).toBe(true);
		expect(r2.ok).toBe(true);

		const g1 = await get.execute({ creator: "bilibili:1001" });
		const g2 = await get.execute({ creator: "youtube:UC-1001" });
		expect(g1.ok && g1.text).toContain("周五晚固定做杂谈回");
		expect(g1.ok && g1.text).not.toContain("周日唱英文歌回");
		expect(g2.ok && g2.text).toContain("周日唱英文歌回");

		const badFormat = await get.execute({ creator: "阿绫" });
		expect(badFormat.ok).toBe(false);

		const unknown = await get.execute({ creator: "bilibili:99999" });
		expect(unknown.ok).toBe(false);
	});

	it("refuses read and write when effective per-creator memory is disabled", async () => {
		const { toolOf } = await setupTools({ globalEnabled: true });
		const get = toolOf(AI_TOOL_CREATOR_MEMORY_GET);
		const save = toolOf(AI_TOOL_CREATOR_MEMORY_SAVE);

		const readDisabled = await get.execute({ creator: "bilibili:2002" });
		const writeDisabled = await save.execute({
			creator: "bilibili:2002",
			content: "应该被拒绝",
			trigger: "auto",
		});
		expect(readDisabled.ok).toBe(false);
		expect(writeDisabled.ok).toBe(false);

		// Global OFF + per-UP force ON still works
		const forced = await setupTools({
			globalEnabled: false,
			subs: [makeSub("s1", "bilibili", "1001", true)],
		});
		const okSave = await forced.toolOf(AI_TOOL_CREATOR_MEMORY_SAVE).execute({
			creator: "bilibili:1001",
			content: "只给这一位开了记忆",
			trigger: "auto",
		});
		expect(okSave.ok).toBe(true);
	});

	it("handles update lockedByUser and delete suppression tombstones across auto vs user_explicit", async () => {
		const { toolOf, memoryStore } = await setupTools();
		const save = toolOf(AI_TOOL_CREATOR_MEMORY_SAVE);
		const update = toolOf(AI_TOOL_CREATOR_MEMORY_UPDATE);
		const del = toolOf(AI_TOOL_CREATOR_MEMORY_DELETE);

		const created = await save.execute({
			creator: "bilibili:1001",
			content: "喜欢吃草莓大福",
			trigger: "user_explicit",
		});
		expect(created.ok).toBe(true);
		const snap = await memoryStore.get({ sourceKey: "bilibili", externalId: "1001" });
		const itemId = snap.memories[0]?.id;
		expect(itemId).toBeDefined();
		if (!itemId) throw new Error("expected stored item id");

		// User edits in panel -> lockedByUser: true
		await memoryStore.updateMemory({ sourceKey: "bilibili", externalId: "1001" }, itemId, {
			content: "最喜欢抹茶大福",
			byUser: true,
		});

		const blockedUpdate = await update.execute({
			creator: "bilibili:1001",
			id: itemId,
			content: "模型想覆盖回去",
		});
		expect(blockedUpdate.ok).toBe(false);

		const explicitUpdate = await update.execute({
			creator: "bilibili:1001",
			id: itemId,
			content: "最近改喝乌龙茶了",
			trigger: "user_explicit",
		});
		expect(explicitUpdate.ok).toBe(true);

		const suppressedOld = await save.execute({
			creator: "bilibili:1001",
			content: "最喜欢抹茶大福",
			trigger: "auto",
		});
		expect(suppressedOld.ok).toBe(false);

		const deleted = await del.execute({ creator: "bilibili:1001", id: itemId });
		expect(deleted.ok).toBe(true);

		const autoBlocked = await save.execute({
			creator: "bilibili:1001",
			content: "最近改喝乌龙茶了",
			trigger: "auto",
		});
		expect(autoBlocked.ok).toBe(false);

		const explicitReAdd = await save.execute({
			creator: "bilibili:1001",
			content: "最喜欢抹茶大福",
			trigger: "user_explicit",
		});
		expect(explicitReAdd.ok).toBe(true);
	});

	it("keeps neutral core prompt descriptions free of hardcoded platform ids", () => {
		expect(CREATOR_MEMORY_TOOL_TEXTS.getCreatorParam.toLowerCase()).not.toContain("bilibili");
	});
});
