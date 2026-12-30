/**
 * **一条订阅的作品设置怎么折**(`postSettingsOf`)与**核心读它的口子**(`makePostSettingsReader`)。
 *
 * 核心装配(`posts/deliver-post.ts`)只吃折好的定值 `PostSettings`:订阅覆盖与全局已经折成一层,每条作品现折一次 ——
 * 全局或订阅设置改了立即对下一条生效,不再经引擎快照与热更门。AI 覆盖折法住 `runtime/ai-config.ts`(`liveSettingsOf` 也在用,
 * 搬进核心会把直播的东西一起拖走),这里钉它。
 *
 * 验红:`postSettingsOf` 里每一格改成别的来源(比如 `template` 取 `defaults` 而不看覆盖、`imageGroup` 不看覆盖、`filter` 总给
 * 覆盖本身不折全局)各自红;`makePostSettingsReader` 里四个「回 undefined」的条件逐个删掉,对应的用例红。
 */

import {
	DEFAULT_CONTENT_FILTERS,
	type GlobalSettings,
	makeDefaultGlobalSettings,
	makeEmptySubscription,
	type Subscription,
} from "@bilibili-notify/internal";
import { describe, expect, it, vi } from "vite-plus/test";
import { makeExtensionSubscription } from "../../__tests__/support/extension-subscription.js";
import { makePostSettingsReader, postSettingsOf } from "../post-settings.js";

const biliSub = (overrides: Subscription["overrides"] = {}): Subscription => ({
	...makeEmptySubscription({
		id: "11111111-1111-4111-8111-111111111111",
		identity: { sourceKey: "bilibili", externalId: "12345" },
	}),
	enabled: true,
	overrides,
});

describe("postSettingsOf — 订阅覆盖与全局折成一层", () => {
	it("没有任何覆盖 → 每一格都取全局;B 站与拓展订阅一样", () => {
		const g = makeDefaultGlobalSettings();
		g.defaults.filters.blockVideos = true;
		g.defaults.templates.post = "全局动态 {name}";
		g.defaults.templates.postVideo = "全局视频 {name}";
		g.defaults.imageGroup = { enabled: true, mergeForward: true };
		g.defaults.cards.enabled = false;
		g.ai.enabled = false;
		g.ai.search.scenes.post = true;
		for (const sub of [biliSub(), makeExtensionSubscription()]) {
			const s = postSettingsOf(sub, g, true);
			expect(s.filter).toEqual({ ...DEFAULT_CONTENT_FILTERS, ...g.defaults.filters });
			expect(s.filter.blockVideos).toBe(true);
			expect(s.template).toBe("全局动态 {name}");
			expect(s.videoTemplate).toBe("全局视频 {name}");
			expect(s.imageGroup).toEqual({ enabled: true, mergeForward: true });
			expect(s.cardEnabled).toBe(false);
			expect(s.aiEnabled).toBe(false);
			expect(s.aiWebSearch).toBe(true);
			expect(s.cardSkin).toBe(g.defaults.cardSkin);
			expect(s.messageLayout).toEqual(g.defaults.messageLayout.post);
			expect(s.aiOverride).toBeUndefined();
			expect(s.cardSkinKnobs).toBeUndefined();
		}
	});

	it("设置里没存作品文案 → 取出厂那句(简体字典原文);存了的照存", () => {
		const g = makeDefaultGlobalSettings();
		expect(g.defaults.templates.post).toBeUndefined();
		const s = postSettingsOf(biliSub(), g, false);
		expect(s.template).toBe("{name}发布了一条{postNoun}");
		expect(s.videoTemplate).toBe("{name}发布了新视频");
		g.defaults.templates.post = "我改的 {name}";
		const after = postSettingsOf(biliSub(), g, false);
		expect(after.template).toBe("我改的 {name}");
		expect(after.videoTemplate).toBe("{name}发布了新视频");
	});

	it("订阅的覆盖盖过全局:模板、图集、皮肤;过滤是折好的整份(覆盖的键盖全局,没覆盖的键沿用全局)", () => {
		const g = makeDefaultGlobalSettings();
		g.defaults.templates.post = "全局动态 {name}";
		g.defaults.templates.postVideo = "全局视频 {name}";
		g.defaults.imageGroup = { enabled: false, mergeForward: false };
		g.defaults.filters.blockKeywords = ["全局禁词"];
		g.defaults.filters.blockVideos = true;
		const sub = biliSub({
			templates: { post: "这位 {name}", postVideo: "这位视频 {name}" },
			imageGroup: { enabled: true, mergeForward: true },
			cardSkin: "skin-x",
			filters: { blockVideos: false, blockImages: true },
		});
		const s = postSettingsOf(sub, g, true);
		expect(s.template).toBe("这位 {name}");
		expect(s.videoTemplate).toBe("这位视频 {name}");
		expect(s.imageGroup).toEqual({ enabled: true, mergeForward: true });
		expect(s.cardSkin).toBe("skin-x");
		expect(s.filter).toEqual({
			...DEFAULT_CONTENT_FILTERS,
			...g.defaults.filters,
			blockKeywords: ["全局禁词"],
			blockVideos: false,
			blockImages: true,
		});
	});

	it("只覆盖图集的一个键(开关):另一个键(合并转发)沿用全局", () => {
		const g = makeDefaultGlobalSettings();
		g.defaults.imageGroup = { enabled: false, mergeForward: true };
		const s = postSettingsOf(biliSub({ imageGroup: { enabled: true } }), g, true);
		expect(s.imageGroup).toEqual({ enabled: true, mergeForward: true });
	});

	it("每次现折:全局改了,下一次折出来就是新的(不是攥着旧的)", () => {
		const g = makeDefaultGlobalSettings();
		const sub = biliSub();
		const before = postSettingsOf(sub, g, true);
		g.defaults.templates.post = "改过的 {name}";
		g.defaults.cards.enabled = !g.defaults.cards.enabled;
		const after = postSettingsOf(sub, g, true);
		expect(after.template).toBe("改过的 {name}");
		expect(after.template).not.toBe(before.template);
		expect(after.cardEnabled).toBe(!before.cardEnabled);
	});

	it("aiOverride 只在这位 UP 真有 AI 覆盖时才有(留 undefined 才跟着全局人格热更,折进来就冻住了)", () => {
		const g = makeDefaultGlobalSettings();
		expect(postSettingsOf(biliSub(), g, true).aiOverride).toBeUndefined();
		expect(
			postSettingsOf(biliSub({ ai: { preset: "tsundere" } }), g, true).aiOverride,
		).toBeDefined();
	});

	it("订阅的旋钮覆盖原样给、不折全局(渲染器出图时与全局那份逐枚合并)", () => {
		const g = makeDefaultGlobalSettings();
		g.defaults.cardSkinKnobs = { default: { "gradient-end": "#222222" } };
		const knobs = { default: { "gradient-start": "#aaaaaa" } };
		expect(postSettingsOf(biliSub({ cardSkinKnobs: knobs }), g, true).cardSkinKnobs).toEqual(knobs);
		expect(postSettingsOf(biliSub(), g, true).cardSkinKnobs).toBeUndefined();
	});

	it("订阅设了直播封面 → 作品设置不读它:没有任何卡片样式覆盖这一格", () => {
		const s = postSettingsOf(
			biliSub({ cards: { liveCoverImageIds: ["up-cover.png"] } }),
			makeDefaultGlobalSettings(),
			true,
		);
		expect(s).not.toHaveProperty("customCardStyle");
		expect(JSON.stringify(s)).not.toContain("up-cover.png");
	});

	it("postMaxLines 按全局 defaults.cards 与逐订阅 overrides.cards 折叠（含 0 覆盖）", () => {
		const g = makeDefaultGlobalSettings();
		expect(postSettingsOf(biliSub(), g, true).postMaxLines).toBeUndefined();

		g.defaults.cards.postMaxLines = 20;
		expect(postSettingsOf(biliSub(), g, true).postMaxLines).toBe(20);
		expect(postSettingsOf(biliSub({ cards: { postMaxLines: 0 } }), g, true).postMaxLines).toBe(0);
	});

	it("过滤的键名就是配置里的键:四个类型开关与关键词 / 正则 / 白名单原样可读", () => {
		const sub = makeExtensionSubscription({
			overrides: {
				filters: {
					blockReposts: true,
					blockArticles: true,
					blockImages: true,
					blockVideos: true,
					blockKeywords: ["a"],
					blockRegex: ["b"],
					allowKeywords: ["c"],
					allowRegex: ["d"],
				},
			},
		});
		const { filter } = postSettingsOf(sub, makeDefaultGlobalSettings(), true);
		expect(filter).toMatchObject({
			blockReposts: true,
			blockArticles: true,
			blockImages: true,
			blockVideos: true,
			blockKeywords: ["a"],
			blockRegex: ["b"],
			allowKeywords: ["c"],
			allowRegex: ["d"],
		});
		for (const old of ["enable", "forward", "article", "draw", "av", "whitelistEnable"]) {
			expect(filter).not.toHaveProperty(old);
		}
	});
});

describe("makePostSettingsReader — 不该推就回 undefined", () => {
	/** 一条订阅 + 一份全局 + 来源在不在跑,做成可以被测试随时改的读口。 */
	function setup(
		initial: {
			sub?: Subscription;
			g?: GlobalSettings;
			running?: boolean;
			targetIds?: string[];
		} = {},
	) {
		const state = {
			sub: "sub" in initial ? initial.sub : biliSub(),
			g: initial.g ?? makeDefaultGlobalSettings(),
			running: initial.running ?? true,
			targetIds: initial.targetIds ?? [],
		};
		const subscription = vi.fn((id: string) => (id === state.sub?.id ? state.sub : undefined));
		const sourceRunning = vi.fn((_sub: Subscription) => state.running);
		const targetIds = vi.fn(() => state.targetIds);
		const globals = vi.fn(() => state.g);
		const { settings: read, isActive } = makePostSettingsReader({
			subscription,
			globals,
			defaultPostEnabled: () => state.g.defaults.features.post,
			sourceRunning,
			postTemplates: () => undefined,
			targetIds,
		});
		return { state, read, subscription, sourceRunning, targetIds, isActive, globals };
	}
	const ID = biliSub().id;

	it("只有私聊单独开了作品时仍能入队和生成推送", () => {
		const item = biliSub({ features: { post: false } });
		item.independentTargets = ["owner"];
		item.routing.post = ["owner", "group"];
		const t = setup({ sub: item });
		expect(t.isActive(ID)).toBe(true);
		expect(t.read(ID)).toBeDefined();
		item.routing.post = ["group"];
		expect(t.isActive(ID)).toBe(false);
	});
	it("入队与异步回问跟随全局开关、订阅覆盖和来源状态，无需枚举 AI 目标", () => {
		const t = setup();
		expect(t.isActive(ID)).toBe(true);
		t.state.g.defaults.features.post = false;
		expect(t.isActive(ID)).toBe(false);
		t.state.sub = biliSub({ features: { post: true } });
		expect(t.isActive(ID)).toBe(true);
		t.state.running = false;
		expect(t.isActive(ID)).toBe(false);
		expect(t.targetIds).not.toHaveBeenCalled();
		expect(t.globals).not.toHaveBeenCalled();
	});

	it("订阅在、启用着、作品开关开着、来源在跑 → 折好的设置(与 postSettingsOf 同一份)", () => {
		const t = setup();
		expect(t.read(ID)).toEqual(postSettingsOf(t.state.sub as Subscription, t.state.g, true));
		expect(t.subscription).toHaveBeenCalledWith(ID);
		expect(t.sourceRunning).toHaveBeenCalledWith(t.state.sub);
	});

	it("订阅不在(刚删)→ undefined;对照:在就有", () => {
		expect(setup({ sub: undefined }).read(ID)).toBeUndefined();
		expect(setup().read(ID)).toBeDefined();
		expect(setup().read("别的订阅")).toBeUndefined();
	});

	it("订阅停用 → undefined;对照:启用着就有", () => {
		const disabled = { ...biliSub(), enabled: false };
		expect(setup({ sub: disabled }).read(ID)).toBeUndefined();
		expect(setup({ sub: { ...disabled, enabled: true } }).read(ID)).toBeDefined();
	});

	it("作品开关关着 → undefined:全局关着且没单独开,或这位 UP 单独关掉;这位 UP 单独开压过全局关", () => {
		const globalOff = makeDefaultGlobalSettings();
		globalOff.defaults.features.post = false;
		expect(setup({ g: globalOff }).read(ID)).toBeUndefined();
		// 对照:全局关着、这位 UP 单独开 → 有。
		expect(
			setup({ g: globalOff, sub: biliSub({ features: { post: true } }) }).read(ID),
		).toBeDefined();
		// 全局开着、这位 UP 单独关 → 没有。
		expect(setup({ sub: biliSub({ features: { post: false } }) }).read(ID)).toBeUndefined();
	});

	it("来源没在跑 → undefined(拓展停了,等着的作品不补);对照:在跑就有;订阅给到那个判断函数", () => {
		const stopped = setup({ running: false });
		expect(stopped.read(ID)).toBeUndefined();
		expect(stopped.sourceRunning).toHaveBeenCalledWith(stopped.state.sub);
		expect(setup({ running: true }).read(ID)).toBeDefined();
	});

	it("每次现读:订阅与全局之后变了,下一次读到的就是新的;停用之后下一次就没有了", () => {
		const t = setup();
		const first = t.read(ID);
		// 换一份新对象(配置仓每次写入后给的是新快照),不是就地改旧的 —— 攥着旧对象的读口就读不到。
		const next = structuredClone(t.state.g);
		next.defaults.templates.post = "改过的 {name}";
		t.state.g = next;
		expect(t.read(ID)?.template).toBe("改过的 {name}");
		expect(first?.template).not.toBe("改过的 {name}");
		t.state.sub = { ...(t.state.sub as Subscription), enabled: false };
		expect(t.read(ID)).toBeUndefined();
	});
});

describe("makePostSettingsReader — 要不要生成点评(aiEnabled 的折法,ADR-0032)", () => {
	const ID = biliSub().id;
	const T1 = "22222222-2222-4222-8222-222222222222";
	const GONE = "33333333-3333-4333-8333-333333333333";

	function aiOf(opts: {
		enabled: boolean;
		byTarget?: Record<string, boolean>;
		master?: boolean;
		targetIds?: string[];
	}): boolean | undefined {
		const g = makeDefaultGlobalSettings();
		g.ai.enabled = opts.master ?? true;
		g.ai.writing.post = { isOnByDefault: opts.enabled, byTarget: opts.byTarget ?? {} };
		const sub = biliSub();
		const { settings: read } = makePostSettingsReader({
			subscription: () => sub,
			globals: () => g,
			defaultPostEnabled: () => g.defaults.features.post,
			sourceRunning: () => true,
			postTemplates: () => undefined,
			targetIds: () => opts.targetIds ?? [T1],
		});
		return read(ID)?.aiEnabled;
	}

	it("默认开 → 要生成", () => {
		expect(aiOf({ enabled: true })).toBe(true);
	});

	it("默认关、没有例外 → 不生成", () => {
		expect(aiOf({ enabled: false })).toBe(false);
	});

	it("默认关、一个现存目标的例外开 → 要生成", () => {
		expect(aiOf({ enabled: false, byTarget: { [T1]: true } })).toBe(true);
	});

	it("默认关、只有悬空目标(已删)的例外开 → 不生成", () => {
		expect(aiOf({ enabled: false, byTarget: { [GONE]: true } })).toBe(false);
	});

	it("AI 总开关关着 → 恒不生成,不管写的是什么", () => {
		expect(aiOf({ enabled: true, master: false })).toBe(false);
		expect(aiOf({ enabled: false, byTarget: { [T1]: true }, master: false })).toBe(false);
	});

	it("目标表是现读的:例外指着的目标后来删了,下一次就不生成", () => {
		const g = makeDefaultGlobalSettings();
		g.ai.enabled = true;
		g.ai.writing.post = { isOnByDefault: false, byTarget: { [T1]: true } };
		let ids = [T1];
		const { settings: read } = makePostSettingsReader({
			subscription: () => biliSub(),
			globals: () => g,
			defaultPostEnabled: () => g.defaults.features.post,
			sourceRunning: () => true,
			postTemplates: () => undefined,
			targetIds: () => ids,
		});
		expect(read(ID)?.aiEnabled).toBe(true);
		ids = [];
		expect(read(ID)?.aiEnabled).toBe(false);
	});
});

it("普通作品和视频分别取来源模板，订阅和全局覆盖优先，缺项用宿主默认", () => {
	const globals = makeDefaultGlobalSettings();
	const sub = makeExtensionSubscription();
	const templates: { post?: string; postVideo?: string } = {
		post: "source {name}",
		postVideo: "source video {name}",
	};
	const { settings: read } = makePostSettingsReader({
		subscription: () => sub,
		globals: () => globals,
		defaultPostEnabled: () => globals.defaults.features.post,
		sourceRunning: () => true,
		postTemplates: () => templates,
		targetIds: () => [],
	});
	expect(read(sub.id)).toMatchObject({
		template: "source {name}",
		videoTemplate: "source video {name}",
	});
	delete templates.postVideo;
	expect(read(sub.id)?.videoTemplate).toBe("{name}发布了新视频");
	globals.defaults.templates.post = "global";
	globals.defaults.templates.postVideo = "global video";
	sub.overrides.templates = { post: "subscription" };
	expect(read(sub.id)).toMatchObject({ template: "subscription", videoTemplate: "global video" });
});

describe("单订阅 AI 提示词与记忆开关折叠", () => {
	it("只写手写提示词不选人格时，不冻结全局人格并带着 creatorContext.prompt", () => {
		const g = makeDefaultGlobalSettings();
		const sub = biliSub();
		sub.overrides.ai = { prompt: "这是固定系列《夜航》" };
		const { settings: read } = makePostSettingsReader({
			subscription: () => sub,
			globals: () => g,
			defaultPostEnabled: () => g.defaults.features.post,
			sourceRunning: () => true,
			postTemplates: () => undefined,
			targetIds: () => [],
		});
		const s = read(sub.id);
		expect(s?.aiOverride?.persona).toBeUndefined();
		expect(s?.aiOverride?.creatorContext?.prompt).toBe("这是固定系列《夜航》");
	});

	it("aiMemoryEnabled 继承全局并支持 per-UP 强制开/关", () => {
		const g = makeDefaultGlobalSettings();
		g.ai.memory.enabled = false;
		const sub = biliSub();
		const { settings: read } = makePostSettingsReader({
			subscription: () => sub,
			globals: () => g,
			defaultPostEnabled: () => g.defaults.features.post,
			sourceRunning: () => true,
			postTemplates: () => undefined,
			targetIds: () => [],
		});
		expect(read(sub.id)?.aiMemoryEnabled).toBe(false);

		sub.overrides.ai = { memoryEnabled: true };
		expect(read(sub.id)?.aiMemoryEnabled).toBe(true);

		g.ai.memory.enabled = true;
		sub.overrides.ai = { memoryEnabled: false };
		expect(read(sub.id)?.aiMemoryEnabled).toBe(false);
	});
});
