// @vitest-environment jsdom
/**
 * 首页「粉丝数变化」面板也列拓展订阅(ADR-0020 决策 8)。
 *
 * 条目按订阅 id 记(`FollowersRefreshEntry.subscriptionId`),每条带 `identity`(来源键 + 外部 id)。面板按
 * 订阅 id 对订阅:名字走订阅卡那条链(资料里的名字 → 别名 → 外部 id),拓展行标一枚平台徽章(同「正在直播」),
 * 头像是那条订阅的。起点 / 24h / 7d 三格两支同一个画法。
 */

import type { ExtensionEntryView, SourceEntry, SubscriptionGroup } from "@bilibili-notify/contract";
import { DEFAULT_ROAST_SCHEDULE } from "@bilibili-notify/internal/ai";
import { act, cleanup, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { createTestQueryClient, renderWithQueryClient } from "../../__tests__/test-query";
import type { FollowersRefreshEntry } from "../../services/overview";
import { makeEmptySubscription, type Subscription } from "../../types/domain";
import { makeSource } from "../rules/__tests__/fixtures";

vi.mock("../../services/api", () => ({
	api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() },
	ApiError: class extends Error {},
}));

import { i18n } from "../../i18n";
import { api } from "../../services/api";
import { FansPanel } from "../Overview";

// This scenario uses Chinese UI; it must not depend on untranslated fallbacks.
beforeEach(() => {
	i18n.set({ locale: "zh-CN", voice: "plain" });
});

afterEach(() => {
	cleanup();
	vi.clearAllMocks();
});

const DOUYIN: ExtensionEntryView = {
	id: "douyin",
	name: "抖音订阅",
	dir: "/data/extensions/douyin",
	enabled: true,
	state: "running",
	apiVersion: 1,
	provides: ["subscription"],
};

/** 来源表里抖音那一行:平台徽章的名字与颜色照它。 */
const DOUYIN_SOURCE: SourceEntry = {
	status: "running",
	key: "douyin",
	descriptor: {
		label: "抖音",
		shortLabel: "抖",
		color: "#161823",
		icon: "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciLz4=",
		supportedFeatures: ["post", "liveStart", "liveStreaming", "liveEnd"],
	},
};

function biliSub(id: string, uid: string, name: string): Subscription {
	return {
		...makeEmptySubscription({ sourceKey: "bilibili", externalId: uid }),
		id,
		cachedProfile: { name, refreshedAt: "2026-09-24T00:00:00Z" },
	};
}

function extSub(id: string, externalId: string, over: Partial<Subscription> = {}) {
	return { ...makeEmptySubscription({ sourceKey: "douyin", externalId: externalId }), id, ...over };
}

const BILI_ENTRY: FollowersRefreshEntry = {
	subscriptionId: "s-bili",
	identity: { sourceKey: "bilibili", externalId: "12345" },
	current: 1000,
	refreshedAt: "2026-09-24T00:00:00Z",
	deltaSubscribed: 10,
	delta24h: 1,
	delta7d: 5,
};
const EXT_ENTRY: FollowersRefreshEntry = {
	subscriptionId: "s-dy",
	identity: { sourceKey: "douyin", externalId: "sec-1" },
	current: 22_222,
	refreshedAt: "2026-09-24T00:00:00Z",
	deltaSubscribed: 3_333,
	delta24h: -44,
	delta7d: null,
};

/** 来源表照装着的拓展列:装了抖音订阅源,表里就有它那一行。 */
function sourcesOf(extensions: ExtensionEntryView[] | undefined): SourceEntry[] | undefined {
	return [
		makeSource(),
		...(extensions?.flatMap((one) => (one.id === DOUYIN.id ? [DOUYIN_SOURCE] : [])) ?? []),
	];
}

function renderPanel(
	entries: FollowersRefreshEntry[],
	subs: Subscription[],
	extensions?: ExtensionEntryView[],
	groups?: ReadonlyMap<string, SubscriptionGroup>,
) {
	(api.get as ReturnType<typeof vi.fn>).mockImplementation((path: string) => {
		if (path === "/api/stats/followers") return Promise.resolve({ entries });
		return Promise.reject(new Error(`没料到的请求 ${path}`));
	});
	const qc = createTestQueryClient();
	const view = renderWithQueryClient(
		<FansPanel
			subs={subs}
			groups={groups}
			sources={sourcesOf(extensions)}
			extensions={extensions}
		/>,
		qc,
	);
	return { ...view, qc };
}

it.each([
	["ja", "ご主人様、最初のプロフィール更新が終わったら、ここにデータを表示しますね。"],
	["zh-TW", "主人，第一輪資料更新完成後，女僕就會把資料填在這裡喔。"],
] as const)(
	"%s maid follower empty state stays empty without requesting a refresh",
	async (locale, hint) => {
		renderPanel([], []);
		await screen.findByText("第一轮资料刷新完成后会填充");
		act(() => i18n.set({ locale, voice: "maid" }));
		expect(screen.getByText(hint)).toBeTruthy();
		expect(api.post).not.toHaveBeenCalled();
		expect(api.patch).not.toHaveBeenCalled();
		expect(api.delete).not.toHaveBeenCalled();
	},
);

describe("粉丝数变化 · 拓展订阅", () => {
	it("两支都列:拓展行名字照订阅资料、平台徽章照清单、头像是那条订阅的;三格照画", async () => {
		const { container } = renderPanel(
			[BILI_ENTRY, EXT_ENTRY],
			[
				biliSub("s-bili", "12345", "B 站甲"),
				extSub("s-dy", "sec-1", {
					cachedProfile: {
						name: "抖音乙",
						avatar: `${"d".repeat(64)}.png`,
						refreshedAt: "2026-09-24T00:00:00Z",
					},
				}),
			],
			[DOUYIN],
		);
		await waitFor(() => expect(screen.getByText("抖音乙")).toBeTruthy());
		expect(screen.getByText("B 站甲")).toBeTruthy();
		const platformIcon = screen.getByRole("img", { name: "抖音" });
		const name = screen.getByText("抖音乙");
		expect(platformIcon.compareDocumentPosition(name) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(
			0,
		);
		expect(platformIcon.querySelector("img")?.getAttribute("src")).toBe(
			DOUYIN_SOURCE.descriptor.icon,
		);
		expect(screen.queryByText("抖")).toBeNull();
		expect(screen.getByText("● 2 位订阅")).toBeTruthy();
		expect(screen.getByText("2.2万 粉丝")).toBeTruthy();
		expect(screen.getByText("+3333")).toBeTruthy();
		expect(screen.getByText("-44")).toBeTruthy();
		expect(container.querySelector(`img[src="/api/images/${"d".repeat(64)}.png"]`)).not.toBeNull();
		expect(screen.queryByText(/UID/)).toBeNull();
	});

	it("名字链:资料名 → 外部 id(别名已退役,ADR-0021 决策 16);不写「UID undefined」", async () => {
		renderPanel(
			[
				EXT_ENTRY,
				{
					...EXT_ENTRY,
					subscriptionId: "s-dy2",
					identity: { sourceKey: "douyin", externalId: "sec-2" },
				},
			],
			[
				extSub("s-dy", "sec-1", {
					cachedProfile: {
						name: "资料里的名",
						refreshedAt: "2026-09-24T00:00:00Z",
					},
				}),
				extSub("s-dy2", "sec-2"),
			],
			[DOUYIN],
		);
		await waitFor(() => expect(screen.getByText("资料里的名")).toBeTruthy());
		expect(screen.getByText("抖音 · sec-2")).toBeTruthy();
		expect(screen.queryByText(/UID/)).toBeNull();
	});

	// 验红:兜底改回只写外部 id,拓展行少了平台名,这条红。
	it("订阅列表还没回来:拓展行写「平台名 · 外部 id」(平台名照清单,清单也没回来写拓展 id),B 站行写 UID", async () => {
		const first = renderPanel([BILI_ENTRY, EXT_ENTRY], [], [DOUYIN]);
		await waitFor(() => expect(screen.getByText("抖音 · sec-1")).toBeTruthy());
		expect(screen.getByText("UID 12345")).toBeTruthy();
		first.unmount();
		cleanup();
		renderPanel([BILI_ENTRY, EXT_ENTRY], []);
		await waitFor(() => expect(screen.getByText("douyin · sec-1")).toBeTruthy());
		expect(screen.getByText("UID 12345")).toBeTruthy();
	});

	it("外部 id 恰好等于某个 B 站 uid:两行各对各的订阅,不串人", async () => {
		renderPanel(
			[BILI_ENTRY, { ...EXT_ENTRY, identity: { sourceKey: "douyin", externalId: "12345" } }],
			[
				biliSub("s-bili", "12345", "B 站甲"),
				extSub("s-dy", "12345", {
					cachedProfile: {
						name: "抖音同号",
						refreshedAt: "2026-09-24T00:00:00Z",
					},
				}),
			],
			[DOUYIN],
		);
		await waitFor(() => expect(screen.getByText("抖音同号")).toBeTruthy());
		expect(screen.getAllByText("B 站甲")).toHaveLength(1);
	});
});

it("follower labels redraw without changing the profile and use singular and plural counts", async () => {
	const entry = { ...BILI_ENTRY, current: 1 };
	const { qc } = renderPanel([entry], [biliSub("s-bili", "12345", "原名")]);
	const profile = await screen.findByText("原名");
	for (const [locale, title, badge, total] of [
		["en", "Follower changes", "● 1 subscription", "1 follower"],
		["ja", "フォロワー数の変化", "● 購読 1件", "1人のフォロワー"],
		["zh-TW", "粉絲數變化", "● 1 筆訂閱", "1 位粉絲"],
	] as const) {
		await act(async () => {
			i18n.set({ locale, voice: "plain" });
		});
		expect(screen.getByText(title)).toBeTruthy();
		expect(screen.getByText(badge)).toBeTruthy();
		expect(screen.getByText(total)).toBeTruthy();
		expect(screen.getByText("原名")).toBe(profile);
	}
	await act(async () => {
		i18n.set({ locale: "en", voice: "plain" });
	});
	vi.mocked(api.get).mockResolvedValue({ entries: [{ ...entry, current: 2 }] });
	await act(async () => {
		await qc.invalidateQueries({ queryKey: ["stats", "followers"] });
	});
	expect(await screen.findByText("2 followers")).toBeTruthy();
});

it("粉丝面板将同一聚合的成员合并为 1 行并累加粉丝与涨跌", async () => {
	const s1: Subscription = {
		...biliSub("s-bili", "12345", "B 站甲"),
		subscriptionGroupId: "g1",
	};
	const s2: Subscription = {
		...extSub("s-dy", "sec-1", {
			cachedProfile: { name: "抖音乙", refreshedAt: "2026-09-24T00:00:00Z" },
		}),
		subscriptionGroupId: "g1",
	};
	const group: SubscriptionGroup = {
		id: "g1",
		name: "楚河",
		avatarSubscriptionId: "s-bili",
		enabled: true,
		tagIds: [],
		overrides: {},
		roastSchedule: structuredClone(DEFAULT_ROAST_SCHEDULE),
	};
	renderPanel([BILI_ENTRY, EXT_ENTRY], [s1, s2], [DOUYIN], new Map([[group.id, group]]));
	await waitFor(() => expect(screen.getByText("楚河")).toBeTruthy());
	expect(screen.getByText("● 1 位订阅")).toBeTruthy();
	expect(screen.getByText("2.3万 粉丝")).toBeTruthy();
	expect(screen.queryByText("B 站甲")).toBeNull();
	expect(screen.queryByText("抖音乙")).toBeNull();
});
