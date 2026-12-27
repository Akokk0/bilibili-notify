// @vitest-environment jsdom

import type { CardSkinKnob, SubscriptionGroup } from "@bilibili-notify/contract";
import { DEFAULT_ROAST_SCHEDULE } from "@bilibili-notify/internal/ai";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { chooseSelect } from "../../__tests__/select-controls";
import { createTestQueryClient } from "../../__tests__/test-query";
import { useDraftStore } from "../../store/draft";
import { makeEmptySubscription, type Subscription } from "../../types/domain";
import type { GlobalSettings } from "../../types/globals";
import Cards from "../Cards";
import { makeDefaults, makeSource } from "../rules/__tests__/fixtures";
import { previewBodies, setupCards } from "./cards-fixture";

vi.mock("../../services/api", () => ({
	api: {
		blob: vi.fn().mockRejectedValue(new Error("thumbnail unavailable in fixture")),
		get: vi.fn(),
		post: vi.fn(),
		patch: vi.fn(),
		upload: vi.fn(),
	},
	ApiError: class extends Error {},
}));

import { api } from "../../services/api";

setupCards();

const KNOBS: CardSkinKnob[] = [
	{
		key: "glass-opacity",
		label: "玻璃白纱",
		type: "number",
		default: 0.82,
		min: 0,
		max: 1,
		step: 0.01,
	},
	{ key: "accent", label: "强调色", type: "color", default: "#fb7299" },
];

const DOUYIN_MEMBER: Subscription = {
	...makeEmptySubscription({ sourceKey: "douyin", externalId: "sec-2" }),
	cachedProfile: { name: "抖音楚河", followers: 5, refreshedAt: "t" },
	subscriptionGroupId: "group-1",
};

const BILI_MEMBER: Subscription = {
	...makeEmptySubscription({ sourceKey: "bilibili", externalId: "111" }),
	cachedProfile: { name: "B站楚河", followers: 10, refreshedAt: "t" },
	subscriptionGroupId: "group-1",
};

function makeGroup(overrides: SubscriptionGroup["overrides"] = {}): SubscriptionGroup {
	return {
		id: "group-1",
		name: "楚河聚合",
		avatarSubscriptionId: DOUYIN_MEMBER.id,
		tagIds: [],
		enabled: true,
		overrides,
		roastSchedule: structuredClone(DEFAULT_ROAST_SCHEDULE),
	};
}

const GLOBALS = {
	logging: {},
	master: {},
	defaults: {
		...makeDefaults(),
		cardSkin: "default",
		cardSkinKnobs: { default: { "glass-opacity": 0.7 } },
	},
} as unknown as GlobalSettings;

const SKINS = {
	skins: [
		{ id: "default", name: "默认皮肤", builtin: true, updatedAt: 0, knobs: KNOBS },
		{ id: "aurora", name: "极光", builtin: false, updatedAt: 1, knobs: KNOBS },
	],
	active: "default",
};

function setupApi(group: SubscriptionGroup, subs = [DOUYIN_MEMBER, BILI_MEMBER]) {
	vi.mocked(api.get).mockImplementation(async (url: string) => {
		if (url === "/api/library/images") return { ok: true, ids: [] };
		if (url === "/api/library/fonts") return { fonts: [] };
		if (url === "/api/subscriptions") return subs;
		if (url === "/api/subscriptions/groups") return [group];
		if (url.includes("/api/targets")) return [];
		if (url === "/api/sources") {
			return {
				sources: [
					makeSource(),
					makeSource({
						key: "douyin",
						descriptor: {
							label: "抖音",
							supportedFeatures: ["post", "liveStart"],
							membershipPrograms: [],
						},
					}),
				],
			};
		}
		if (url.includes("/api/cards/skins")) return SKINS;
		return { core: GLOBALS };
	});
	vi.mocked(api.post).mockResolvedValue({ ok: true, dataUrl: "data:image/png;base64,xx" });
	vi.mocked(api.patch).mockResolvedValue(group);
}

function renderCardsAt(initialEntry = "/cards") {
	const qc = createTestQueryClient();
	const view = render(
		<MemoryRouter initialEntries={[initialEntry]}>
			<QueryClientProvider client={qc}>
				<Cards />
			</QueryClientProvider>
		</MemoryRouter>,
	);
	return { ...view, qc };
}

beforeEach(() => {
	vi.clearAllMocks();
});

describe("Cards 聚合订阅与三层继承", () => {
	it("支持 /cards?group=<id> 深链直达聚合卡片覆盖，保存保留非卡片字段且不下发 null", async () => {
		setupApi(
			makeGroup({
				features: { post: false },
				filters: { blockReposts: true },
				cards: { liveCoverImageIds: ["grp-cover"], postMaxLines: 6 },
			}),
		);
		const { container } = renderCardsAt("/cards?group=group-1");
		await screen.findByText("仅作用于聚合「楚河聚合」，未开启的项跟随全局，成员自己的设置优先。");

		const picker = container.querySelector(
			'[data-code="cardSkin"] [role="combobox"]',
		) as HTMLButtonElement;
		chooseSelect(picker, "极光");

		const slider = (await screen.findByRole("slider", { name: "玻璃白纱" })) as HTMLInputElement;
		fireEvent.change(slider, { target: { value: "0.45" } });

		await waitFor(() => expect(useDraftStore.getState().current?.pageKey).toBe("cards-group"));
		await act(async () => {
			await useDraftStore.getState().current?.onSave();
		});

		expect(api.patch).toHaveBeenCalledExactlyOnceWith("/api/subscriptions/groups/group-1", {
			overrides: {
				features: { post: false },
				filters: { blockReposts: true },
				cards: { liveCoverImageIds: ["grp-cover"], postMaxLines: 6 },
				cardSkin: "aurora",
				cardSkinKnobs: { aurora: { "glass-opacity": 0.45 } },
			},
		});
		const sentOverrides = vi.mocked(api.patch).mock.calls[0]?.[1] as {
			overrides: Record<string, unknown>;
		};
		expect(Object.values(sentOverrides.overrides)).not.toContain(null);
	});

	it("移除已定制聚合页签需确认，确认后仅清除卡片三片并保留非卡片切片", async () => {
		setupApi(
			makeGroup({
				features: { post: false },
				cardSkin: "aurora",
				cards: { liveCoverImageIds: ["grp-cover"] },
				cardSkinKnobs: { aurora: { "glass-opacity": 0.5 } },
			}),
		);
		renderCardsAt("/cards");
		const removeBtn = await screen.findByLabelText("移除 楚河聚合 的个性化配置");
		fireEvent.click(removeBtn);
		const dialog = within(screen.getByRole("dialog"));
		fireEvent.click(dialog.getByRole("button", { name: /移除|确认/ }));
		await waitFor(() =>
			expect(api.patch).toHaveBeenCalledExactlyOnceWith("/api/subscriptions/groups/group-1", {
				overrides: { features: { post: false } },
			}),
		);
	});

	it("成员继承聚合的皮肤、旋钮、封面和行数，成员覆盖优先于聚合，预览带上折叠后的旋钮", async () => {
		const memberWithOverride: Subscription = {
			...BILI_MEMBER,
			overrides: {
				cardSkinKnobs: { aurora: { accent: "#00ff00" } },
			},
		};
		setupApi(
			makeGroup({
				cardSkin: "aurora",
				cards: { liveCoverImageIds: ["grp-cover"], postMaxLines: 5 },
				cardSkinKnobs: { aurora: { "glass-opacity": 0.4, accent: "#ff0000" } },
			}),
			[DOUYIN_MEMBER, memberWithOverride],
		);
		renderCardsAt("/cards");
		const tab = await screen.findByText("B站楚河");
		fireEvent.click(tab);

		expect(await screen.findByText("跟随聚合（极光）")).toBeTruthy();
		expect(screen.getByText(/优先继承聚合「楚河聚合」，再继承全局/)).toBeTruthy();

		await waitFor(
			() => {
				const liveBody = previewBodies("live").find(
					(b) => b.content?.subscriptionId === memberWithOverride.id,
				) as
					| {
							cardSkin?: string;
							style?: { liveCoverImageIds?: string[]; postMaxLines?: number };
							cardSkinKnobs?: Record<string, Record<string, unknown>>;
					  }
					| undefined;
				expect(liveBody).toBeDefined();
				expect(liveBody?.cardSkin).toBe("aurora");
				expect(liveBody?.style?.liveCoverImageIds).toEqual(["grp-cover"]);
				expect(liveBody?.style?.postMaxLines).toBe(5);
				expect(liveBody?.cardSkinKnobs).toEqual({
					aurora: { "glass-opacity": 0.4, accent: "#00ff00" },
				});
			},
			{ timeout: 2000 },
		);
	});

	it("多平台聚合预览：直播用头像成员(抖音)，醒目留言和变更卡用支持成员(B站)", async () => {
		setupApi(makeGroup());
		renderCardsAt("/cards?group=group-1");
		await screen.findByText("仅作用于聚合「楚河聚合」，未开启的项跟随全局，成员自己的设置优先。");
		await waitFor(
			() => {
				const live = previewBodies("live").find(
					(b) => b.content?.subscriptionId === DOUYIN_MEMBER.id,
				);
				const sc = previewBodies("superchat").find(
					(b) => b.content?.subscriptionId === BILI_MEMBER.id,
				);
				expect(live).toBeDefined();
				expect(sc).toBeDefined();
				expect(previewBodies("change").map((b) => b.content?.subscriptionId)).toContain(
					BILI_MEMBER.id,
				);
			},
			{ timeout: 2500 },
		);
	});
});
