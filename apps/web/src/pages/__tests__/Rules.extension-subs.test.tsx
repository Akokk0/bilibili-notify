// @vitest-environment jsdom

/**
 * 高级规则页 × 拓展订阅(ADR-0019 决策 64 / 72,ADR-0021 决策 43)。
 *
 * - 拓展订阅也能加 tab、能单独定制。
 * - 导航、表单和覆盖标记跟随来源声明，恢复继承时保留不可见的同组字段。
 * - 经由实际保存入口检查 overrides 和特别关注名单的增量。
 */

import type { ExtensionEntryView, SourceEntry } from "@bilibili-notify/contract";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { resetDraftStore } from "../../__tests__/draft-store";
import { createTestQueryClient, renderWithQueryClient } from "../../__tests__/test-query";
import { i18n } from "../../i18n";
import { useDraftStore } from "../../store/draft";
import { makeEmptySubscription, type Subscription } from "../../types/domain";
import type { GlobalSettings } from "../../types/globals";
import Rules from "../Rules";
import { makeAi, makeDefaults, makeSource } from "../rules/__tests__/fixtures";

vi.mock("../../services/api", () => ({
	api: { get: vi.fn(), patch: vi.fn() },
	ApiError: class extends Error {},
}));

import { api } from "../../services/api";

/** 描述符声明的特性。 */
type Declared = SourceEntry["descriptor"]["supportedFeatures"];

const DOUYIN: ExtensionEntryView = {
	id: "douyin",
	name: "抖音订阅",
	dir: "/data/extensions/douyin",
	enabled: true,
	state: "running",
	apiVersion: 1,
	provides: ["subscription"],
};

/** 来源表里抖音那一行(取自清单)。 */
function source(supportedFeatures: Declared): SourceEntry {
	return {
		status: "running",
		key: "douyin",
		descriptor: {
			label: "抖音",
			shortLabel: "抖音",
			color: "#161823",
			postNoun: "作品",
			...capabilities,
			postTemplates: { postVideo: "{name}发布了新的抖音视频" },
			supportedFeatures,
		},
	};
}

function extSub(over: Partial<Subscription> = {}): Subscription {
	return {
		...makeEmptySubscription({ sourceKey: "douyin", externalId: "sec-2" }),
		cachedProfile: { name: "抖音乙", followers: 3, refreshedAt: "t" },
		...over,
	};
}

const BILI: Subscription = makeEmptySubscription({ sourceKey: "bilibili", externalId: "111" });

function globals(): GlobalSettings {
	const defaults = makeDefaults();
	delete defaults.templates.postVideo;
	defaults.schedule.quietHours = [{ start: 23, end: 7 }];
	return {
		timezone: "Asia/Shanghai",
		logging: {},
		master: {},
		defaults,
		ai: makeAi(),
	} as unknown as GlobalSettings;
}

let subs: Subscription[];
let features: Declared;
let capabilities: Pick<
	SourceEntry["descriptor"],
	"supportedExtras" | "membershipPrograms" | "supportsLiveAccessCheck"
>;

beforeEach(() => {
	resetDraftStore();
	Element.prototype.scrollIntoView = vi.fn();
	subs = [BILI, extSub()];
	features = ["post"];
	capabilities = {};
	vi.mocked(api.get).mockImplementation((url: string) => {
		// `/api/subscriptions/tags` 也以 `/api/subscriptions` 开头:订阅列表那条必须精确匹配,别让标签表串味进来。
		if (url === "/api/subscriptions/groups")
			return Promise.resolve([
				{ id: "g", name: "楚河", overrides: { schedule: { quietHours: [{ start: 21, end: 6 }] } } },
			]);
		if (url === "/api/subscriptions/tags") return Promise.resolve([]);
		if (url === "/api/subscriptions") return Promise.resolve(subs);
		if (url === "/api/ext") return Promise.resolve({ extensions: [DOUYIN] });
		if (url === "/api/sources")
			return Promise.resolve({ sources: [makeSource(), source(features)] });
		return Promise.resolve({ core: globals() });
	});
	vi.mocked(api.patch).mockResolvedValue({});
});

afterEach(() => {
	cleanup();
	resetDraftStore();
	vi.clearAllMocks();
});

function renderRules() {
	return renderWithQueryClient(
		<MemoryRouter initialEntries={["/rules"]}>
			<Rules />
		</MemoryRouter>,
	);
}

/** 竖栏里列出的那几节(窄视口那条横条是同一批,只数一份)。 */
function railLabels(container: HTMLElement): string[] {
	const rail = container.querySelector('[data-section-nav="rail"]');
	return Array.from(rail?.querySelectorAll('[data-bn~="nav-item"] .truncate') ?? []).map(
		(el) => el.textContent ?? "",
	);
}

function pickSection(container: HTMLElement, label: string): void {
	const rail = container.querySelector('[data-section-nav="rail"]');
	const item = Array.from(rail?.querySelectorAll('[data-bn~="nav-item"]') ?? []).find(
		(el) => el.querySelector(".truncate")?.textContent === label,
	);
	if (!item) throw new Error(`竖栏里没有「${label}」`);
	fireEvent.click(item);
}

/** 从「添加 UP」下拉里把拓展订阅加成一个 tab。等平台名出来,说明拓展列表已经回来了。 */
async function addExtensionTab(): Promise<void> {
	fireEvent.click(await screen.findByTitle("从订阅列表添加个性化配置"));
	await screen.findByText("抖音 · sec-2");
	fireEvent.click(screen.getByText("抖音乙"));
	await screen.findByText("抖音乙 · 覆盖项");
}

function diffCodes(): string[] {
	return useDraftStore.getState().current?.diff.map((d) => d.code) ?? [];
}

async function saveIsland(): Promise<void> {
	const onSave = useDraftStore.getState().current?.onSave as (() => Promise<void>) | undefined;
	await onSave?.();
}

describe("高级规则 × 拓展订阅:能加 tab", () => {
	it("「添加 UP」里列出拓展订阅,标着「平台名 · 外部 id」;加进来之后右边写明仅作用于它", async () => {
		renderRules();
		await addExtensionTab();
		expect(screen.getByText("抖音 · sec-2", { selector: "b" })).toBeTruthy();
	});
});

describe("高级规则 × 拓展订阅:露哪几节", () => {
	it("只报作品:作品相关规则、消息版式、推送时段与 AI 人格", async () => {
		const { container } = renderRules();
		await addExtensionTab();
		await waitFor(() =>
			expect(railLabels(container)).toEqual([
				"作品过滤",
				"作品图集",
				"作品消息",
				"消息版式",
				"推送时段",
				"AI 人格",
			]),
		);
	});

	it("报作品也报直播:多出直播设置和直播消息;直播阈值、直播总结、会员提示、特别关注照样不露", async () => {
		features = ["post", "liveStart", "liveStreaming", "liveEnd"];
		const { container } = renderRules();
		await addExtensionTab();
		await waitFor(() =>
			expect(railLabels(container)).toEqual([
				"作品过滤",
				"作品图集",
				"作品消息",
				"消息版式",
				"推送时段",
				"直播设置",
				"直播消息",
				"AI 人格",
			]),
		);
	});

	it("只报直播:作品过滤与作品消息不露", async () => {
		features = ["liveStart", "liveStreaming", "liveEnd"];
		const { container } = renderRules();
		await addExtensionTab();
		await waitFor(() =>
			expect(railLabels(container)).toEqual([
				"消息版式",
				"推送时段",
				"直播设置",
				"直播消息",
				"AI 人格",
			]),
		);
	});

	it("B 站订阅照旧全露", async () => {
		subs = [{ ...BILI, overrides: { imageGroup: { enabled: true, mergeForward: false } } }];
		const { container } = renderRules();
		fireEvent.click(await screen.findByText("UID 111"));
		await waitFor(() => expect(railLabels(container)).toContain("直播阈值"));
		expect(railLabels(container)).toEqual([
			"作品过滤",
			"作品图集",
			"作品消息",
			"消息版式",
			"推送时段",
			"直播阈值",
			"直播总结",
			"直播消息",
			"会员提示",
			"特别关注弹幕",
			"特别关注进入直播间",
			"AI 人格",
		]);
	});
});

describe("高级规则 × 拓展订阅:编辑器里的格", () => {
	it("作品过滤:四个类型开关也在;开覆盖带齐关键词 / 正则 / 白名单与四个开关", async () => {
		const { container } = renderRules();
		await addExtensionTab();
		pickSection(container, "作品过滤");
		fireEvent.click(await screen.findByLabelText("覆盖:作品过滤覆盖"));

		await waitFor(() => expect(diffCodes()).toContain("blockKeywords"));
		expect(screen.getByText("屏蔽关键词")).toBeTruthy();
		for (const label of ["屏蔽转发作品", "屏蔽文章作品", "屏蔽图文作品", "屏蔽视频作品"]) {
			expect(screen.getByText(label)).toBeTruthy();
		}
		for (const code of [
			"blockKeywords",
			"blockRegex",
			"allowKeywords",
			"allowRegex",
			"blockReposts",
			"blockArticles",
			"blockImages",
			"blockVideos",
		]) {
			expect(diffCodes()).toContain(code);
		}
	});

	it("推送时段(只报作品):只有免扰,没有 SC / 上舰阈值,也没有直播的推送频率", async () => {
		const { container } = renderRules();
		await addExtensionTab();
		pickSection(container, "推送时段");
		fireEvent.click(await screen.findByLabelText("覆盖:推送时段覆盖"));

		expect(await screen.findByText("免扰时段")).toBeTruthy();
		for (const label of ["SC 最低金额", "上舰最低等级", "状态推送间隔", "断流接续"]) {
			expect(screen.queryByText(label)).toBeNull();
		}
	});

	it("聚合成员从聚合时段开始编辑，恢复继承只清除本地草稿", async () => {
		subs = [extSub({ subscriptionGroupId: "g" })];
		const { container } = renderRules();
		await addExtensionTab();
		pickSection(container, "推送时段");
		expect(await screen.findByText(/楚河.*21:00–06:00/)).toBeTruthy();
		expect(screen.queryByText(/跟随全局免扰/)).toBeNull();
		const toggle = screen.getByLabelText("覆盖:推送时段覆盖");
		fireEvent.click(toggle);
		await waitFor(() => expect(diffCodes().length).toBeGreaterThan(0));
		fireEvent.click(toggle);
		await waitFor(() => expect(diffCodes()).toEqual([]));
		expect(screen.getByText(/楚河.*21:00–06:00/)).toBeTruthy();
		fireEvent.click(toggle);
		await act(saveIsland);
		expect(api.patch).toHaveBeenCalledWith("/api/subscriptions/" + subs[0]?.id, {
			overrides: { schedule: { quietHours: [{ start: 21, end: 6 }] } },
		});
	});

	it("推送时段和直播设置独立覆盖，继承时显示当前时区和跨夜时段", async () => {
		features = ["post", "liveStart", "liveStreaming", "liveEnd"];
		const { container } = renderRules();
		await addExtensionTab();
		await waitFor(() => expect(railLabels(container)).toContain("直播消息"));
		pickSection(container, "推送时段");
		expect(screen.getByText(/23:00–07:00/)).toBeTruthy();
		expect(screen.getByText(/Asia\/Shanghai/)).toBeTruthy();
		fireEvent.click(await screen.findByLabelText("覆盖:推送时段覆盖"));
		expect(await screen.findByText("免扰时段")).toBeTruthy();
		expect(screen.queryByText("状态推送间隔")).toBeNull();
		pickSection(container, "直播设置");
		fireEvent.click(screen.getByLabelText("覆盖:直播设置覆盖"));
		expect(screen.queryByText("免扰时段")).toBeNull();
		expect(screen.getByText("状态推送间隔")).toBeTruthy();
		expect(screen.getByText("断流接续")).toBeTruthy();
		expect(screen.queryByText("SC 最低金额")).toBeNull();
		expect(screen.queryByText("上舰最低等级")).toBeNull();
	});

	it("消息版式(只报作品):只有作品那一套", async () => {
		const { container } = renderRules();
		await addExtensionTab();
		pickSection(container, "消息版式");
		fireEvent.click(await screen.findByLabelText("覆盖:消息版式覆盖"));

		expect(await screen.findByText("作品消息版式")).toBeTruthy();
		expect(screen.queryByText("直播消息版式")).toBeNull();
	});
});

it("只报开播时，旧下播模板不点亮分类，开启只编辑并保存开播文案", async () => {
	features = ["liveStart"];
	const ext = extSub({ overrides: { templates: { liveEnd: "保留下播模板" } } });
	subs = [ext];
	const { container } = renderRules();
	fireEvent.click(await screen.findByText("抖音乙"));
	await screen.findByText("抖音乙 · 覆盖项");
	pickSection(container, "直播消息");
	expect(container.querySelector('[data-section-nav="rail"] [data-rail-dot]')).toBeNull();
	fireEvent.click(screen.getByLabelText("覆盖:直播消息覆盖"));
	expect(container.querySelector('[data-code="templates.liveStreaming"]')).toBeNull();
	expect(container.querySelector('[data-code="templates.liveEnd"]')).toBeNull();
	expect(screen.queryByText("{follower_change}")).toBeNull();
	expect(container.textContent).not.toContain("下播");
	expect(container.textContent).not.toContain("直播中");
	fireEvent.change(screen.getByRole("textbox"), { target: { value: "开播啦" } });
	await saveIsland();
	expect(api.patch).toHaveBeenCalledWith(`/api/subscriptions/${ext.id}`, {
		overrides: { templates: { liveStart: "开播啦" } },
	});
});

it.each([
	["liveSummary", "liveSummary", "wordcloudStopWords"],
	["wordcloud", "wordcloudStopWords", "liveSummary"],
] as const)("只支持 %s 时，开启覆盖只显示和固定对应字段", async (extra, field, hidden) => {
	features = ["liveStart", "liveEnd"];
	capabilities = { supportedExtras: [extra] };
	const { container } = renderRules();
	await addExtensionTab();
	pickSection(container, "直播总结");
	fireEvent.click(screen.getByLabelText("覆盖:直播总结覆盖"));
	expect(container.querySelector(`[data-code="templates.${field}"] textarea`)).toBeTruthy();
	expect(container.querySelector(`[data-code="templates.${hidden}"]`)).toBeNull();
	expect(screen.queryByText("自定义直播总结正文 · 仅此订阅")).toBeNull();
	await saveIsland();
	expect(api.patch).toHaveBeenCalledWith(expect.any(String), {
		overrides: { templates: { [field]: "" } },
	});
});

it("只报下播时，恢复直播继承不清掉单独保存的免扰、历史开播与周期设置", async () => {
	features = ["liveEnd"];
	capabilities = { supportsLiveAccessCheck: true };
	const ext = extSub({
		overrides: {
			templates: { liveStart: "老开播", liveStreaming: "老周期", liveEnd: "下播模板" },
			liveStart: { catchUpOnBoot: true, isRestrictedLiveFilterEnabled: true },
			liveStreaming: { streamingIntervalHours: 4 },
			schedule: { quietHours: [] },
		},
	});
	subs = [ext];
	const { container } = renderRules();
	fireEvent.click(await screen.findByText("抖音乙"));
	await screen.findByText("抖音乙 · 覆盖项");
	pickSection(container, "直播消息");
	expect(screen.getByDisplayValue("下播模板")).toBeTruthy();
	fireEvent.click(screen.getByLabelText("覆盖:直播消息覆盖"));
	pickSection(container, "直播设置");
	fireEvent.click(screen.getByLabelText("覆盖:直播设置覆盖"));
	expect(container.querySelectorAll('[data-section-nav="rail"] [data-rail-dot]')).toHaveLength(1);
	await saveIsland();
	expect(api.patch).toHaveBeenCalledWith(`/api/subscriptions/${ext.id}`, {
		overrides: {
			templates: { liveEnd: null },
			liveStart: { isRestrictedLiveFilterEnabled: null },
		},
	});
});

it("只报开播时，直播设置保留隐藏的断流接续与周期，不固定免扰或下播选项", async () => {
	features = ["liveStart"];
	const ext = extSub({
		overrides: {
			schedule: { liveEndGrace: true, liveEndGraceMinutes: 8 },
			liveStreaming: { streamingIntervalHours: 5 },
		},
	});
	subs = [ext];
	const { container } = renderRules();
	fireEvent.click(await screen.findByText("抖音乙"));
	await screen.findByText("抖音乙 · 覆盖项");
	pickSection(container, "直播设置");
	expect(container.querySelector('[data-section-nav="rail"] [data-rail-dot]')).toBeNull();
	fireEvent.click(screen.getByLabelText("覆盖:直播设置覆盖"));
	expect(screen.queryByText("断流接续")).toBeNull();
	await saveIsland();
	expect(api.patch).toHaveBeenCalledWith(`/api/subscriptions/${ext.id}`, {
		overrides: {
			liveStart: { catchUpOnBoot: false },
		},
	});
});

it("只有分档会员的来源只设置会员门槛，隐藏的 SC 金额不计数也不改写", async () => {
	features = ["membership"];
	capabilities = {
		membershipPrograms: [
			{ id: "readers", name: "Readers", tiers: [{ key: "silver", name: "Silver", rank: 4 }] },
		],
	};
	const ext = extSub({ overrides: { superchat: { minAmount: 99 } } });
	subs = [ext];
	const { container } = renderRules();
	fireEvent.click(await screen.findByText("抖音乙"));
	await screen.findByText("抖音乙 · 覆盖项");
	expect(railLabels(container)).not.toContain("消息版式");
	pickSection(container, "直播阈值");
	expect(container.querySelector('[data-section-nav="rail"] [data-rail-dot]')).toBeNull();
	fireEvent.click(screen.getByLabelText("覆盖:直播阈值覆盖"));
	expect(container.textContent).not.toContain("SC");
	expect(screen.getByText("Readers")).toBeTruthy();
	await saveIsland();
	expect(api.patch).toHaveBeenCalledWith(`/api/subscriptions/${ext.id}`, {
		overrides: {
			membership: { minRank: { readers: 4 } },
		},
	});
});

it("同时支持词云和总结时，关闭总结正文后只保存词云", async () => {
	features = ["liveStart", "liveEnd", "viewerChat"];
	capabilities = { supportedExtras: ["wordcloud", "liveSummary"] };
	const { container } = renderRules();
	await addExtensionTab();
	pickSection(container, "直播总结");
	fireEvent.click(screen.getByLabelText("覆盖:直播总结覆盖"));
	const summary = screen.getByLabelText("自定义直播总结正文 · 仅此订阅");
	expect(summary.getAttribute("aria-pressed")).toBe("false");
	fireEvent.change(screen.getByRole("textbox"), { target: { value: "早安,晚安" } });
	fireEvent.click(summary);
	expect(container.querySelector('[data-code="templates.liveSummary"] textarea')).toBeTruthy();
	fireEvent.click(summary);
	await saveIsland();
	expect(api.patch).toHaveBeenCalledWith(expect.any(String), {
		overrides: { templates: { wordcloudStopWords: "早安,晚安" } },
	});
});

it("只支持特别关注弹幕时，关闭弹幕仍保留同一观众的进房名单与文案", async () => {
	features = ["liveStart", "liveEnd", "viewerChat"];
	const ext = extSub({
		overrides: { templates: { viewerChat: "发言", viewerEnter: "进房" } },
		specialViewers: [{ id: "7", features: ["viewerChat", "viewerEnter"] }],
	});
	subs = [ext];
	const { container } = renderRules();
	fireEvent.click(await screen.findByText("抖音乙"));
	await screen.findByText("抖音乙 · 覆盖项");
	expect(railLabels(container)).not.toContain("特别关注进入直播间");
	pickSection(container, "特别关注弹幕");
	expect(screen.getByText("每行填写一个用户 ID。")).toBeTruthy();
	expect(screen.getByDisplayValue("发言")).toBeTruthy();
	fireEvent.click(container.querySelector('[data-bn~="switch-on"]') as HTMLButtonElement);
	await saveIsland();
	expect(api.patch).toHaveBeenCalledWith(`/api/subscriptions/${ext.id}`, {
		overrides: { templates: { viewerChat: null } },
		specialViewers: [{ id: "7", features: ["viewerEnter"] }],
	});
});

it("按订阅编辑白名单正则时只提交变更的正则", async () => {
	const ext = extSub({
		overrides: { filters: { allowRegex: ["^旧规则"], allowKeywords: ["保留关键词"] } },
	});
	subs = [ext];
	const { container } = renderRules();
	fireEvent.click(await screen.findByText("抖音乙"));
	await screen.findByText("抖音乙 · 覆盖项");
	pickSection(container, "作品过滤");
	expect(screen.getByText("白名单正则")).toBeTruthy();
	fireEvent.change(screen.getByDisplayValue("^旧规则"), { target: { value: "^新规则" } });
	await saveIsland();
	expect(api.patch).toHaveBeenCalledWith(`/api/subscriptions/${ext.id}`, {
		overrides: { filters: { allowRegex: ["^新规则"] } },
	});
});

it("修改直播阈值不再把全局免扰时段固定到订阅里", async () => {
	features = ["superchat"];
	const { container } = renderRules();
	await addExtensionTab();
	pickSection(container, "直播阈值");
	fireEvent.click(screen.getByLabelText("覆盖:直播阈值覆盖"));
	await saveIsland();
	expect(api.patch).toHaveBeenCalledWith(expect.any(String), {
		overrides: { superchat: { minAmount: 0 } },
	});
});

it("全局推送时段显示时区和免扰编辑器，不包含断流设置", async () => {
	const { container } = renderRules();
	await waitFor(() => expect(railLabels(container)).toContain("推送时段"));
	pickSection(container, "推送时段");
	expect(screen.getByText("Asia/Shanghai")).toBeTruthy();
	expect(container.querySelector('[data-code="schedule.quietHours"]')).toBeTruthy();
	expect(container.querySelector('[data-code="schedule.liveEndGrace"]')).toBeNull();
});

it("关闭订阅免扰只移除 quietHours，保留断流接续并显示全局时段", async () => {
	features = ["liveEnd"];
	const ext = extSub({
		overrides: { schedule: { quietHours: [], liveEndGrace: true, liveEndGraceMinutes: 4 } },
	});
	subs = [ext];
	const { container } = renderRules();
	fireEvent.click(await screen.findByText("抖音乙"));
	await screen.findByText("抖音乙 · 覆盖项");
	pickSection(container, "推送时段");
	fireEvent.click(screen.getByLabelText("覆盖:推送时段覆盖"));
	expect(screen.getByText(/23:00–07:00/)).toBeTruthy();
	await saveIsland();
	expect(api.patch).toHaveBeenCalledWith(`/api/subscriptions/${ext.id}`, {
		overrides: { schedule: { quietHours: null } },
	});
});

it("标签按可见分类统计覆盖，关闭、切换、丢弃与侧栏标记同步", async () => {
	features = ["post", "liveStart"];
	const ext = extSub({
		overrides: { templates: { post: "作品文案", liveStart: "开播文案", liveSummary: "隐藏分类" } },
	});
	subs = [ext];
	const { container } = renderRules();
	const tab = () => screen.getByText("抖音乙", { selector: "span" });
	const count = () => tab().closest("button")?.querySelector('[data-bn~="badge"]')?.textContent;
	const dots = () => container.querySelectorAll('[data-section-nav="rail"] [data-rail-dot]').length;
	fireEvent.click(await screen.findByText("抖音乙"));
	await waitFor(() => expect(dots()).toBe(2));
	expect(count()).toBe("2");
	pickSection(container, "作品消息");
	fireEvent.click(screen.getByLabelText("覆盖:作品消息覆盖"));
	expect(count()).toBe("1");
	expect(dots()).toBe(1);
	fireEvent.click(screen.getByText("全局 / 全部订阅"));
	expect(count()).toBe("1");
	fireEvent.click(tab());
	act(() => useDraftStore.getState().current?.onDiscard());
	expect(dots()).toBe(2);
	expect(count()).toBe("2");
	expect(api.patch).not.toHaveBeenCalled();
});

describe("高级规则草稿隔离", () => {
	function openDrafts() {
		const client = createTestQueryClient();
		subs = [
			{ ...BILI, id: "first", overrides: { templates: { post: "甲原文" } } },
			extSub({ id: "second", overrides: { templates: { post: "乙原文", postVideo: "乙视频" } } }),
		];
		const { container } = renderWithQueryClient(
			<MemoryRouter initialEntries={["/rules"]}>
				<Rules />
			</MemoryRouter>,
			client,
		);
		return { client, container };
	}

	it("开启订阅覆盖继承已保存的全局值，不会顺带保存全局草稿", async () => {
		const { container } = renderRules();
		await screen.findByRole("button", { name: "作品消息版式" });
		pickSection(container, "作品消息版式");
		const post = () =>
			container.querySelector('[data-code="templates.post"] textarea') as HTMLTextAreaElement;
		fireEvent.change(post(), { target: { value: "未保存的全局文案" } });
		await addExtensionTab();
		fireEvent.click(await screen.findByLabelText("覆盖:作品消息覆盖"));
		expect(post().value).toBe("");
		await saveIsland();
		expect(api.patch).toHaveBeenCalledWith(expect.any(String), {
			overrides: { templates: { post: "", postVideo: "{name}发布了新的抖音视频" } },
		});
		fireEvent.click(screen.getByText("全局 / 全部订阅"));
		expect(post().value).toBe("未保存的全局文案");
	});

	it("在两条订阅和全局间切换，保存或丢弃只作用于当前草稿", async () => {
		const { container } = openDrafts();
		fireEvent.click(await screen.findByText("UID 111"));
		pickSection(container, "作品消息");
		fireEvent.change(screen.getByDisplayValue("甲原文"), { target: { value: "甲草稿" } });
		fireEvent.click(screen.getByText("抖音乙", { selector: "span" }));
		fireEvent.change(screen.getByDisplayValue("乙原文"), { target: { value: "乙草稿" } });
		fireEvent.click(screen.getByText("全局 / 全部订阅"));
		expect(useDraftStore.getState().current?.pageKey).toBe("rules");
		fireEvent.click(screen.getByText("UID 111", { selector: "span" }));
		expect(screen.getByDisplayValue("甲草稿")).toBeTruthy();
		expect(diffCodes()).toEqual(["templates.post"]);
		act(() => useDraftStore.getState().current?.onDiscard());
		expect(screen.getByDisplayValue("甲原文")).toBeTruthy();
		fireEvent.click(screen.getByText("抖音乙", { selector: "span" }));
		expect(screen.getByDisplayValue("乙草稿")).toBeTruthy();
		await saveIsland();
		expect(api.patch).toHaveBeenCalledTimes(1);
		expect(api.patch).toHaveBeenCalledWith("/api/subscriptions/second", {
			overrides: { templates: { post: "乙草稿" } },
		});
	});

	it("订阅快照刷新只接收未改动的字段，丢弃回到最新值", async () => {
		const { client, container } = openDrafts();
		fireEvent.click(await screen.findByText("抖音乙"));
		pickSection(container, "作品消息");
		fireEvent.change(screen.getByDisplayValue("乙原文"), { target: { value: "乙草稿" } });
		act(() => {
			client.setQueryData(
				["subscriptions"],
				[
					subs[0],
					{ ...subs[1], overrides: { templates: { post: "乙新原文", postVideo: "乙新视频" } } },
				],
			);
		});
		await screen.findByDisplayValue("乙新视频");
		expect(screen.getByDisplayValue("乙草稿")).toBeTruthy();
		act(() => useDraftStore.getState().current?.onDiscard());
		expect(screen.getByDisplayValue("乙新原文")).toBeTruthy();
		expect(api.patch).not.toHaveBeenCalled();
	});

	it("新建订阅规则有未保存改动时，关闭需确认，确认后仅丢弃本地草稿", async () => {
		const { container } = renderRules();
		await addExtensionTab();
		pickSection(container, "推送时段");
		fireEvent.click(await screen.findByLabelText("覆盖:推送时段覆盖"));
		fireEvent.click(screen.getByTitle("移除 抖音乙 的个性化配置"));
		fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "继续编辑" }));
		expect(useDraftStore.getState().current?.pageKey).toBe("rules-perup");
		fireEvent.click(screen.getByTitle("移除 抖音乙 的个性化配置"));
		fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "丢弃" }));
		expect(screen.queryByTitle("移除 抖音乙 的个性化配置")).toBeNull();
		await addExtensionTab();
		expect(diffCodes()).toEqual([]);
		expect(api.patch).not.toHaveBeenCalled();
	});

	it("本地和后台同时新增模板时只保存本地改过的文案", async () => {
		const client = createTestQueryClient();
		const { container } = renderWithQueryClient(
			<MemoryRouter initialEntries={["/rules"]}>
				<Rules />
			</MemoryRouter>,
			client,
		);
		await addExtensionTab();
		pickSection(container, "作品消息");
		fireEvent.click(await screen.findByLabelText("覆盖:作品消息覆盖"));
		const input = container.querySelector(
			'[data-code="templates.post"] textarea',
		) as HTMLTextAreaElement;
		fireEvent.change(input, { target: { value: "本地文案" } });
		act(() => {
			client.setQueryData(
				["subscriptions"],
				[BILI, { ...subs[1], overrides: { templates: { liveStart: "后台开播文案" } } }],
			);
		});
		await waitFor(() => expect(diffCodes()).toContain("templates.post"));
		await saveIsland();
		expect(api.patch).toHaveBeenCalledWith(expect.any(String), {
			overrides: { templates: { post: "本地文案", postVideo: "{name}发布了新的抖音视频" } },
		});
	});

	it("移除失败时仍留在原订阅，保留未保存的修改", async () => {
		const { container } = openDrafts();
		fireEvent.click(await screen.findByText("抖音乙"));
		pickSection(container, "作品消息");
		fireEvent.change(screen.getByDisplayValue("乙原文"), { target: { value: "乙草稿" } });
		vi.mocked(api.patch).mockRejectedValueOnce(new Error("移除失败"));
		fireEvent.click(screen.getByTitle("移除 抖音乙 的个性化配置"));
		fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "移除" }));
		await screen.findByText("移除失败");
		expect(screen.getByDisplayValue("乙草稿")).toBeTruthy();
	});
});

describe("高级规则 × 拓展订阅:存与清", () => {
	it("开一节再保存:patch 只带 overrides,不带特别关注", async () => {
		const ext = extSub();
		subs = [BILI, ext];
		const { container } = renderRules();
		await addExtensionTab();
		pickSection(container, "推送时段");
		fireEvent.click(await screen.findByLabelText("覆盖:推送时段覆盖"));
		await waitFor(() => expect(diffCodes().length).toBeGreaterThan(0));

		await saveIsland();
		expect(api.patch).toHaveBeenCalledWith(`/api/subscriptions/${ext.id}`, {
			overrides: { schedule: { quietHours: [{ start: 23, end: 7 }] } },
		});
	});

	it("关掉已存的一节再保存:那一格发 null(清得掉)", async () => {
		const ext = extSub({ overrides: { templates: { post: "新作品!" } } });
		subs = [BILI, ext];
		const { container } = renderRules();
		// 已有覆盖的拓展订阅本来就在 tab 条上。
		fireEvent.click(await screen.findByText("抖音乙"));
		await screen.findByText("抖音乙 · 覆盖项");
		pickSection(container, "作品消息");
		expect(await screen.findByDisplayValue("新作品!")).toBeTruthy();
		expect(screen.getByDisplayValue("{name}发布了新的抖音视频")).toBeTruthy();
		fireEvent.click(await screen.findByLabelText("覆盖:作品消息覆盖"));
		await waitFor(() => expect(diffCodes().length).toBeGreaterThan(0));

		await saveIsland();
		expect(api.patch).toHaveBeenCalledWith(`/api/subscriptions/${ext.id}`, {
			overrides: { templates: null },
		});
	});

	it("移除的确认文案不提特别关注(拓展订阅没有这一项)", async () => {
		subs = [BILI, extSub({ overrides: { templates: { post: "新作品!" } } })];
		renderRules();
		fireEvent.click(await screen.findByTitle("移除 抖音乙 的个性化配置"));
		await screen.findByText("移除该订阅的个性化配置?");
		expect(
			screen.getByText(/的高级规则覆盖项,该订阅之后跟随全局规则。此操作不可撤销。/),
		).toBeTruthy();
		expect(screen.queryByText(/特别关注/)).toBeNull();
	});

	it("移除整条的个性化配置:每一格发 null,不带特别关注", async () => {
		const ext = extSub({ overrides: { templates: { post: "新作品!" } } });
		subs = [BILI, ext];
		renderRules();
		fireEvent.click(await screen.findByTitle("移除 抖音乙 的个性化配置"));
		await screen.findByText("移除该订阅的个性化配置?");
		fireEvent.click(screen.getByRole("button", { name: "移除" }));

		await waitFor(() =>
			expect(api.patch).toHaveBeenCalledWith(`/api/subscriptions/${ext.id}`, {
				overrides: { templates: null },
			}),
		);
	});
});

// This scenario explicitly tests the Chinese UI.
beforeEach(() => {
	i18n.set({ locale: "zh-CN", voice: "plain" });
});
