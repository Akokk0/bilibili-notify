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
		});
		const r2 = await save.execute({
			creator: "youtube:UC-1001",
			content: "周日唱英文歌回",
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
		});
		expect(okSave.ok).toBe(true);
	});

	it("omits trigger from schemas and allows updating manual memories or re-saving deleted ones", async () => {
		const { toolOf, memoryStore } = await setupTools();
		const save = toolOf(AI_TOOL_CREATOR_MEMORY_SAVE);
		const update = toolOf(AI_TOOL_CREATOR_MEMORY_UPDATE);
		const del = toolOf(AI_TOOL_CREATOR_MEMORY_DELETE);

		const saveProps = (
			save.definition.function.parameters as { properties: Record<string, unknown> }
		).properties;
		const updateProps = (
			update.definition.function.parameters as { properties: Record<string, unknown> }
		).properties;
		expect("trigger" in saveProps).toBe(false);
		expect("trigger" in updateProps).toBe(false);

		const manualAdded = await memoryStore.addMemory(
			{ sourceKey: "bilibili", externalId: "1001" },
			{ content: "喜欢吃草莓大福", source: "manual" },
		);
		expect(manualAdded.ok).toBe(true);
		if (!manualAdded.ok) return;

		const updated = await update.execute({
			creator: "bilibili:1001",
			id: manualAdded.item.id,
			content: "最近改喝乌龙茶了",
		});
		expect(updated.ok).toBe(true);

		const deleted = await del.execute({ creator: "bilibili:1001", id: manualAdded.item.id });
		expect(deleted.ok).toBe(true);

		const reAdded = await save.execute({
			creator: "bilibili:1001",
			content: "最近改喝乌龙茶了",
		});
		expect(reAdded.ok).toBe(true);
	});

	it("keeps neutral core prompt descriptions free of hardcoded platform ids", () => {
		expect(CREATOR_MEMORY_TOOL_TEXTS.getCreatorParam.toLowerCase()).not.toContain("bilibili");
	});

	it("shares memory across __group:<id> and grouped member creators, rejecting paused groups", async () => {
		const dir = await mkdtemp(join(tmpdir(), "bn-mem-group-tools-"));
		const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
		const memoryStore = createCreatorMemoryStore({ dataRoot: dir, logger });
		const globals = makeDefaultGlobalSettings();
		globals.ai.memory = { enabled: false };
		const m1 = { ...makeSub("s1", "bilibili", "1001", true), subscriptionGroupId: "grp-1" };
		const m2 = { ...makeSub("s2", "douyin", "2002", true), subscriptionGroupId: "grp-1" };
		const group = {
			id: "grp-1",
			name: "楚河",
			avatarSubscriptionId: "s1",
			tagIds: [],
			enabled: true,
			overrides: { ai: { memoryEnabled: true } },
			roastSchedule: {
				enabled: false,
				cron: "0 9 * * 1",
				days: 7,
				targets: [],
				approval: false,
				notifyOnError: true,
			},
		};
		const tools = createCreatorMemoryTools({
			memoryStore,
			listSubscriptions: () => [m1, m2],
			listGroups: () => [group],
			getAiSettings: () => globals.ai,
			describeGroup: () => ({ platformLabel: "B 站 / 抖音", identityLabel: "2 个账号" }),
		});
		const byName = new Map(tools.map((t) => [t.definition.function.name, t]));
		const save = byName.get(AI_TOOL_CREATOR_MEMORY_SAVE);
		const get = byName.get(AI_TOOL_CREATOR_MEMORY_GET);
		if (!save || !get) throw new Error("missing memory tools");

		expect((await save.execute({ creator: "bilibili:1001", content: "从成员写入" })).ok).toBe(true);
		const groupGet = await get.execute({ creator: "__group:grp-1" });
		expect(groupGet.ok).toBe(true);
		if (groupGet.ok) {
			expect(groupGet.text).toContain("楚河 · B 站 / 抖音 · 2 个账号");
			expect(groupGet.text).toContain("从成员写入");
		}
		expect((await get.execute({ creator: "douyin:2002" })).ok).toBe(true);

		group.enabled = false;
		expect((await get.execute({ creator: "__group:grp-1" })).ok).toBe(false);
		await memoryStore.close();
	});
});
