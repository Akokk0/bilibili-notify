/* oxlint-disable typescript/no-explicit-any -- HTTP wire payload assertions */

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
	type AiTool,
	makeDefaultGlobalSettings,
	makeEmptySubscription,
	ok,
	type Subscription,
} from "@bilibili-notify/internal";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { createConversationStore } from "../../ai/conversation-store.js";
import { createCreatorMemoryStore } from "../../ai/creator-memory-store.js";
import { createAiToolProviderRegistry } from "../../ai/tool-provider-registry.js";
import { createMaidSkillReader } from "../../maid-skills/reader.js";
import { MaidSkillStore } from "../../maid-skills/store.js";
import { SkinStore } from "../../skins/store.js";
import { createAiRoute } from "../ai.js";
import type { RouteDeps } from "../types.js";

const H = vi.hoisted(() => ({
	lastOpts: null as any,
}));

const chatStatelessStream = vi.fn(async (_messages: unknown, opts: any) => {
	H.lastOpts = opts;
	opts.onDelta("好的主人~");
	return "好的主人~";
});

vi.mock("@bilibili-notify/ai", async (importOriginal) => ({
	...(await importOriginal<typeof import("@bilibili-notify/ai")>()),
	CommentaryGenerator: class {
		chat = vi.fn();
		chatStateless = vi.fn();
		chatStatelessStream = chatStatelessStream;
		generateRaw = vi.fn();
	},
}));

const toolNames = (): string[] =>
	((H.lastOpts?.extraTools ?? []) as Array<{ definition: { function: { name: string } } }>).map(
		(t) => t.definition.function.name,
	);

interface SubWithProfile {
	sub: Subscription;
	name: string;
	displayId?: string;
}

function makeSub(
	id: string,
	sourceKey: string,
	externalId: string,
	name: string,
	aiOverride?: Subscription["overrides"]["ai"],
	displayId?: string,
): SubWithProfile {
	const sub = makeEmptySubscription({ id, identity: { sourceKey, externalId } });
	if (aiOverride) sub.overrides = { ai: aiOverride };
	return { sub, name, displayId };
}

async function setupRoute(opts: { globalMemoryEnabled?: boolean; subs?: SubWithProfile[] } = {}) {
	const dataDir = await mkdtemp(join(tmpdir(), "bn-memroute-"));
	const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
	const globals = makeDefaultGlobalSettings();
	globals.ai = {
		...globals.ai,
		enabled: true,
		activeProfile: "p",
		providers: {
			p: {
				provider: "custom",
				label: "test",
				apiKey: "sk-test",
				baseUrl: "https://api.test/v1",
				model: "gpt-test",
				apiFlavor: "chat",
				enableThinking: false,
				thinkingLevel: "medium",
				extraParams: "",
				enableVision: false,
			},
		},
		memory: { enabled: opts.globalMemoryEnabled ?? true },
	};
	const items = opts.subs ?? [
		makeSub("s1", "bilibili", "1001", "阿绫", { prompt: "平时叫她阿绫" }),
		makeSub("s2", "youtube", "UC-1001", "阿绫", { memoryEnabled: false }),
	];
	const subs = items.map((i) => i.sub);
	const profiles = new Map(
		items.map((i) => [
			i.sub.id,
			{
				cachedProfile: {
					name: i.name,
					...(i.displayId !== undefined ? { displayId: i.displayId } : {}),
					avatar: i.sub.identity.sourceKey === "bilibili" ? "sha256-avatar1" : undefined,
				},
			},
		]),
	);
	const memoryStore = createCreatorMemoryStore({ dataRoot: dataDir, logger });
	const deps = {
		store: {
			getGlobals: () => globals,
			getSubscriptions: () => subs,
			getTargets: () => [],
		},
		runtime: {
			dataRoot: dataDir,
			serviceCtx: { logger },
			conversationStore: createConversationStore({ dataRoot: dataDir, logger }),
			creatorMemoryStore: memoryStore,
			subscriptionStateStore: {
				get: (id: string) => profiles.get(id),
			},
			sourceRegistry: {
				get: (sourceKey: string) =>
					sourceKey === "youtube"
						? { descriptor: { label: "YouTube", externalIdNoun: "频道" } }
						: sourceKey === "bilibili"
							? { descriptor: { label: "哔哩哔哩", externalIdNoun: "UID" } }
							: sourceKey === "douyin"
								? {
										descriptor: {
											label: "抖音",
											externalIdNoun: "作者 ID",
											displayIdNoun: "抖音号",
										},
									}
								: undefined,
			},
			pipeline: { commentary: { chatStatelessStream } },
		},
	} as unknown as RouteDeps;
	const skinStore = new SkinStore({ skinsDir: join(dataDir, "skins") });
	await skinStore.init();
	const skillStore = new MaidSkillStore({ dir: join(dataDir, "maid-skills") });
	await skillStore.ensureReady();
	const aiToolProviders = createAiToolProviderRegistry();
	const dummyTool: AiTool = {
		definition: {
			type: "function",
			function: {
				name: "list_subscriptions",
				description: "list",
				parameters: { type: "object", properties: {} },
			},
		},
		label: "列出订阅",
		execute: async () => ok({ text: "ok" }),
	};
	aiToolProviders.register("bilibili", { readOnly: [dummyTool] });
	const skillReader = createMaidSkillReader({
		store: skillStore,
		providers: aiToolProviders,
		logger,
		nouns: () => ({ creatorNoun: "创作者", postNoun: "作品", sources: "各平台" }),
	});
	const app = createAiRoute(deps, { skinStore, skillReader });
	return { app, memoryStore, skillStore, globals };
}

async function say(
	app: ReturnType<typeof createAiRoute>,
	body: Record<string, unknown> = {},
	init: Record<string, unknown> = {},
) {
	const conv = (await (
		await app.request("/conversations", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(init),
		})
	).json()) as any;
	const res = await app.request(`/conversations/${conv.conversation.id}/chat`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ message: "记住阿绫每周五播", ...body }),
	});
	return { status: res.status, text: await res.text() };
}

beforeEach(() => {
	H.lastOpts = null;
	chatStatelessStream.mockClear();
});

describe("/api/ai/memories REST API", () => {
	it("lists subscribed and orphan creators with platform disambiguation, and performs full CRUD", async () => {
		const { app, memoryStore } = await setupRoute();
		await memoryStore.addMemory(
			{ sourceKey: "weibo", externalId: "wb-999" },
			{ content: "旧平台孤儿记忆", source: "chat" },
		);

		const listRes = await app.request("/memories");
		expect(listRes.status).toBe(200);
		const listBody = (await listRes.json()) as any;
		expect(listBody.creators).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					identity: { sourceKey: "bilibili", externalId: "1001" },
					displayName: "阿绫",
					avatar: "sha256-avatar1",
					platformLabel: "哔哩哔哩",
					identityLabel: "UID 1001",
					memoryEnabled: true,
					prompt: "平时叫她阿绫",
				}),
				expect.objectContaining({
					identity: { sourceKey: "youtube", externalId: "UC-1001" },
					displayName: "阿绫",
					platformLabel: "YouTube",
					memoryEnabled: false,
					memoryOverride: false,
				}),
				expect.objectContaining({
					identity: { sourceKey: "weibo", externalId: "wb-999" },
					memoryCount: 1,
				}),
			]),
		);
		const orphan = listBody.creators.find((c: any) => c.identity.sourceKey === "weibo");
		expect(orphan.subscriptionId).toBeUndefined();

		const addRes = await app.request("/memories/bilibili/1001/items", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ content: "手工新增一条" }),
		});
		expect(addRes.status).toBe(200);
		const added = (await addRes.json()) as any;
		expect(added.ok).toBe(true);
		expect(added.item.source).toBe("manual");

		const patchRes = await app.request(`/memories/bilibili/1001/items/${added.item.id}`, {
			method: "PATCH",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ content: "修改后的条目" }),
		});
		expect(patchRes.status).toBe(200);

		await memoryStore.recordComment(
			{ sourceKey: "bilibili", externalId: "1001" },
			{ postId: "p1", postSummary: "第一期", comment: "棒！", url: "https://example.com/p1" },
		);
		await memoryStore.recordComment(
			{ sourceKey: "bilibili", externalId: "1001" },
			{ postId: "p2", postSummary: "第二期", comment: "赞！", url: "https://example.com/p2" },
		);

		const detailRes = await app.request("/memories/bilibili/1001");
		const detailBody = (await detailRes.json()) as any;
		expect(detailBody.creator.memories[0].content).toBe("修改后的条目");
		expect(detailBody.creator.recentComments).toHaveLength(2);

		const delCommentRes = await app.request("/memories/bilibili/1001/comments/p1", {
			method: "DELETE",
		});
		expect(delCommentRes.status).toBe(200);
		const afterOneComment = (await (await app.request("/memories/bilibili/1001")).json()) as any;
		expect(afterOneComment.creator.recentComments.map((c: any) => c.postId)).toEqual(["p2"]);

		const clearCommentsRes = await app.request("/memories/bilibili/1001/comments", {
			method: "DELETE",
		});
		expect(clearCommentsRes.status).toBe(200);

		const delItemRes = await app.request(`/memories/bilibili/1001/items/${added.item.id}`, {
			method: "DELETE",
		});
		expect(delItemRes.status).toBe(200);
		const afterAll = (await (await app.request("/memories/bilibili/1001")).json()) as any;
		expect(afterAll.creator.memories).toEqual([]);
		expect(afterAll.creator.recentComments).toEqual([]);
	});

	it("prefers cachedProfile.displayId and displayIdNoun for identityLabel while keeping identity.externalId", async () => {
		const { app } = await setupRoute({
			subs: [
				makeSub("s-dy-1", "douyin", "MS4wLjABAAAA-long-sec-uid", "陈泽", undefined, "chenze_42"),
				makeSub("s-dy-2", "douyin", "MS4wLjABAAAA-no-handle", "无抖音号博主"),
			],
		});

		const listBody = (await (await app.request("/memories")).json()) as any;
		expect(listBody.creators).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					identity: { sourceKey: "douyin", externalId: "MS4wLjABAAAA-long-sec-uid" },
					displayName: "陈泽",
					platformLabel: "抖音",
					identityLabel: "抖音号 chenze_42",
				}),
				expect.objectContaining({
					identity: { sourceKey: "douyin", externalId: "MS4wLjABAAAA-no-handle" },
					displayName: "无抖音号博主",
					platformLabel: "抖音",
					identityLabel: "作者 ID MS4wLjABAAAA-no-handle",
				}),
			]),
		);

		const detailBody = (await (
			await app.request("/memories/douyin/MS4wLjABAAAA-long-sec-uid")
		).json()) as any;
		expect(detailBody.creator).toEqual(
			expect.objectContaining({
				identity: { sourceKey: "douyin", externalId: "MS4wLjABAAAA-long-sec-uid" },
				identityLabel: "抖音号 chenze_42",
			}),
		);
	});
});

describe("POST /conversations/:id/chat memory tool wiring", () => {
	it("attaches memory tools in normal chat when at least one creator has memory enabled", async () => {
		const { app } = await setupRoute({ globalMemoryEnabled: true });
		await say(app);
		expect(toolNames()).toEqual(
			expect.arrayContaining([
				"load_skill",
				AI_TOOL_CREATOR_MEMORY_GET,
				AI_TOOL_CREATOR_MEMORY_SAVE,
				AI_TOOL_CREATOR_MEMORY_UPDATE,
				AI_TOOL_CREATOR_MEMORY_DELETE,
			]),
		);
		expect(H.lastOpts.systemSuffix).toContain("sourceKey:externalId");
	});

	it("omits memory tools when all creators have memory disabled, and omits them in skin mode", async () => {
		const allOff = await setupRoute({
			globalMemoryEnabled: false,
			subs: [makeSub("s1", "bilibili", "1001", "阿绫")],
		});
		await say(allOff.app);
		expect(toolNames()).not.toContain(AI_TOOL_CREATOR_MEMORY_GET);
		expect(H.lastOpts.systemSuffix).toBeUndefined();

		const skinChat = await setupRoute({ globalMemoryEnabled: true });
		await say(skinChat.app, { message: "做个皮肤" }, { mode: "skin" });
		expect(toolNames()).toEqual(["create_skin"]);
	});

	it("preserves pickedSkill systemSuffix and restrictTools alongside memory config", async () => {
		const { app, skillStore } = await setupRoute({ globalMemoryEnabled: true });
		await skillStore.create({
			name: "focus-subs",
			description: "只列订阅",
			disableModelInvocation: false,
			allowedTools: ["list_subscriptions"],
			body: "仅调用 list_subscriptions。",
		});
		await say(app, { skill: "focus-subs" });
		expect(H.lastOpts.systemSuffix).toContain("仅调用 list_subscriptions。");
		expect(H.lastOpts.restrictTools).toEqual(["list_subscriptions"]);
	});

	it("passes cachedProfile.displayId when describing creator in chat get_creator_memory tool", async () => {
		const { app } = await setupRoute({
			globalMemoryEnabled: true,
			subs: [
				makeSub("s-dy-1", "douyin", "MS4wLjABAAAA-long-sec-uid", "陈泽", undefined, "chenze_42"),
			],
		});
		await say(app, { message: "看看陈泽的记忆" });
		const tools = (H.lastOpts?.extraTools ?? []) as AiTool[];
		const getTool = tools.find((t) => t.definition.function.name === AI_TOOL_CREATOR_MEMORY_GET);
		expect(getTool).toBeDefined();
		if (!getTool) throw new Error("missing get_creator_memory");
		const res = await getTool.execute({ creator: "douyin:MS4wLjABAAAA-long-sec-uid" });
		expect(res.ok).toBe(true);
		if (res.ok) {
			expect(res.text).toContain("抖音号 chenze_42");
		}
	});

	it("wires memory tools using effective group overrides even when global memory is disabled", async () => {
		const dataDir = await mkdtemp(join(tmpdir(), "bn-memroute-grp-"));
		const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
		const globals = makeDefaultGlobalSettings();
		globals.ai = {
			...globals.ai,
			enabled: true,
			activeProfile: "p",
			providers: {
				p: {
					provider: "custom",
					label: "test",
					apiKey: "sk-test",
					baseUrl: "https://api.test/v1",
					model: "gpt-test",
					apiFlavor: "chat",
					enableThinking: false,
					thinkingLevel: "medium",
					extraParams: "",
					enableVision: false,
				},
			},
			memory: { enabled: false },
		};
		const m1 = {
			...makeEmptySubscription({
				id: "s1",
				identity: { sourceKey: "bilibili", externalId: "1001" },
			}),
			subscriptionGroupId: "grp-1",
		};
		const group = {
			id: "grp-1",
			name: "楚河",
			avatarSubscriptionId: "s1",
			tagIds: [],
			enabled: true,
			overrides: { ai: { memoryEnabled: true, prompt: "叫他楚大" } },
		};
		const memoryStore = createCreatorMemoryStore({ dataRoot: dataDir, logger });
		const deps = {
			store: {
				getGlobals: () => globals,
				getSubscriptions: (mode?: "effective") =>
					mode === "effective"
						? [{ ...m1, enabled: m1.enabled && group.enabled, overrides: { ...group.overrides } }]
						: [m1],
				getSubscriptionGroups: () => [group],
				getTargets: () => [],
			},
			runtime: {
				dataRoot: dataDir,
				serviceCtx: { logger },
				conversationStore: createConversationStore({ dataRoot: dataDir, logger }),
				creatorMemoryStore: memoryStore,
				subscriptionStateStore: { get: () => ({ cachedProfile: { name: "B站楚河" } }) },
				sourceRegistry: {
					get: () => ({ descriptor: { label: "B 站", externalIdNoun: "UID" } }),
				},
				pipeline: { commentary: { chatStatelessStream } },
			},
		} as unknown as RouteDeps;
		const skinStore = new SkinStore({ skinsDir: join(dataDir, "skins") });
		await skinStore.init();
		const skillStore = new MaidSkillStore({ dir: join(dataDir, "maid-skills") });
		await skillStore.ensureReady();
		const app = createAiRoute(deps, {
			skinStore,
			skillReader: createMaidSkillReader({
				store: skillStore,
				providers: createAiToolProviderRegistry(),
				logger,
				nouns: () => ({ creatorNoun: "UP", postNoun: "动态", sources: "B 站" }),
			}),
		});

		const list = (await (await app.request("/memories")).json()) as any;
		expect(list.creators).toHaveLength(1);
		expect(list.creators[0]).toMatchObject({
			identity: { sourceKey: "__group", externalId: "grp-1" },
			subscriptionGroupId: "grp-1",
			displayName: "楚河",
			memoryEnabled: true,
		});

		const addRes = await app.request("/memories/__group/grp-1/items", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ content: "共享条目" }),
		});
		expect(addRes.status).toBe(200);
		const memberDetail = (await (await app.request("/memories/bilibili/1001")).json()) as any;
		expect(memberDetail.creator.memories.map((m: any) => m.content)).toEqual(["共享条目"]);

		await say(app, { message: "记住楚河" });
		expect(toolNames()).toContain(AI_TOOL_CREATOR_MEMORY_GET);

		group.enabled = false;
		H.lastOpts = null;
		await say(app, { message: "再问一次" });
		expect(toolNames()).not.toContain(AI_TOOL_CREATOR_MEMORY_GET);
		await memoryStore.close();
	});
});
