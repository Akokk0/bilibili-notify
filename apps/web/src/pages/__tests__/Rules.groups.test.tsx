// @vitest-environment jsdom

import type { SubscriptionGroup } from "@bilibili-notify/contract";
import { DEFAULT_ROAST_SCHEDULE } from "@bilibili-notify/internal/ai";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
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

const BILI: Subscription = {
	...makeEmptySubscription({ sourceKey: "bilibili", externalId: "111" }),
	cachedProfile: { name: "UP甲", followers: 10, refreshedAt: "t" },
	subscriptionGroupId: "group-1",
};

const DOUYIN: Subscription = {
	...makeEmptySubscription({ sourceKey: "douyin", externalId: "sec-2" }),
	cachedProfile: { name: "抖音乙", followers: 5, refreshedAt: "t" },
	subscriptionGroupId: "group-1",
};

function makeGroup(overrides: SubscriptionGroup["overrides"] = {}): SubscriptionGroup {
	return {
		id: "group-1",
		name: "楚河",
		avatarSubscriptionId: BILI.id,
		tagIds: [],
		enabled: true,
		overrides,
		roastSchedule: structuredClone(DEFAULT_ROAST_SCHEDULE),
	};
}

function makeGlobals(): GlobalSettings {
	return {
		timezone: "Asia/Shanghai",
		logging: {},
		master: {},
		defaults: makeDefaults(),
		ai: makeAi(),
	} as unknown as GlobalSettings;
}

function setupApi(group: SubscriptionGroup, alsoLive = false, subs = [BILI, DOUYIN]) {
	vi.mocked(api.get).mockImplementation(async (url: string) => {
		if (url === "/api/subscriptions") return subs;
		if (url === "/api/subscriptions/groups") return [group];
		if (url === "/api/sources") {
			return {
				sources: [
					makeSource(),
					makeSource({
						key: "douyin",
						descriptor: {
							label: "抖音",
							supportedFeatures: alsoLive ? ["post", "liveStart"] : ["post"],
							supportedExtras: ["atAllPost"],
						},
					}),
				],
			};
		}
		return { core: makeGlobals() };
	});
	vi.mocked(api.patch).mockResolvedValue(group);
}

function renderRules(initialEntry = "/rules") {
	return renderWithQueryClient(
		<MemoryRouter initialEntries={[initialEntry]}>
			<Rules />
		</MemoryRouter>,
		createTestQueryClient(),
	);
}

function pickSection(container: HTMLElement, label: string) {
	const rail = container.querySelector('[data-section-nav="rail"]');
	const btn = within(rail as HTMLElement).getByRole("button", { name: new RegExp(label) });
	fireEvent.click(btn);
}

beforeEach(() => {
	i18n.set({ locale: "zh-CN", voice: "plain" });
	resetDraftStore();
	Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
	cleanup();
	resetDraftStore();
	vi.clearAllMocks();
});

it("支持 /rules?group=<id> 深链直达聚合规则，按来源差异标注适用范围并排除特别关注", async () => {
	setupApi(makeGroup(), true);
	const { container } = renderRules("/rules?group=group-1");
	await screen.findByText("作品过滤覆盖");
	expect(
		screen.getByText("仅作用于聚合「楚河」，未开启的项跟随全局，成员自己的设置优先。"),
	).toBeTruthy();
	expect(screen.queryByRole("button", { name: /特别关注弹幕/ })).toBeNull();
	pickSection(container, "直播消息");
	const applies = await screen.findByText(/适用于.*UP甲.*抖音乙/);
	expect(applies.textContent).toContain("UP甲 (开播 / 直播中 / 下播)");
	expect(applies.textContent).toContain("抖音乙 (开播)");
});

it("聚合有成员能识别受限直播时可统一设置，并注明只适用哪些成员", async () => {
	setupApi(makeGroup(), true);
	const { container } = renderRules("/rules?group=group-1");
	await screen.findByText("作品过滤覆盖");
	pickSection(container, "直播阈值");
	fireEvent.click(screen.getByLabelText("覆盖:直播阈值覆盖"));
	const field = container.querySelector('[data-code="liveStart.isRestrictedLiveFilterEnabled"]');
	expect(field).not.toBeNull();
	const applies = screen.getByText(/适用于.*UP甲.*抖音乙/);
	expect(applies.textContent).toMatch(/UP甲 \([^)]*不推送受限直播/);
	expect(applies.textContent).toContain("抖音乙 (开播)");
	fireEvent.click(within(field as HTMLElement).getByRole("button"));
	await act(async () => {
		await useDraftStore.getState().current?.onSave();
	});
	expect(api.patch).toHaveBeenCalledExactlyOnceWith("/api/subscriptions/groups/group-1", {
		overrides: expect.objectContaining({
			liveStart: { catchUpOnBoot: false, isRestrictedLiveFilterEnabled: true },
		}),
	});
});

it("聚合没有成员能识别受限直播时，旧值不显示为覆盖，保存补报仍保留旧值", async () => {
	const group = makeGroup({ liveStart: { isRestrictedLiveFilterEnabled: true } });
	setupApi({ ...group, avatarSubscriptionId: DOUYIN.id }, true, [DOUYIN]);
	const { container } = renderRules("/rules?group=group-1");
	await screen.findByText("作品过滤覆盖");
	pickSection(container, "直播设置");
	expect(screen.getByText("继承")).toBeTruthy();
	fireEvent.click(screen.getByLabelText("覆盖:直播设置覆盖"));
	expect(screen.queryByText("不推送受限直播")).toBeNull();
	await act(async () => {
		await useDraftStore.getState().current?.onSave();
	});
	expect(api.patch).toHaveBeenCalledExactlyOnceWith("/api/subscriptions/groups/group-1", {
		overrides: { liveStart: { catchUpOnBoot: false, isRestrictedLiveFilterEnabled: true } },
	});
});

it("从添加订阅菜单添加聚合，灵动岛保存完整 overrides 且保留非规则字段", async () => {
	setupApi(
		makeGroup({
			features: { post: false, extras: { atAllPost: true } },
			cardSkin: "aurora",
		}),
	);
	renderRules("/rules");
	await screen.findByRole("button", { name: "添加订阅" });
	fireEvent.click(screen.getByRole("button", { name: "添加订阅" }));
	fireEvent.click(screen.getByRole("button", { name: /楚河/ }));
	await screen.findByText("作品过滤覆盖");
	fireEvent.click(screen.getByRole("button", { name: /覆盖.*作品过滤/ }));
	const current = useDraftStore.getState().current;
	expect(current?.pageKey).toBe("rules-group");
	await act(async () => {
		await current?.onSave();
	});
	expect(api.patch).toHaveBeenCalledExactlyOnceWith("/api/subscriptions/groups/group-1", {
		overrides: expect.objectContaining({
			features: { post: false, extras: { atAllPost: true } },
			cardSkin: "aurora",
			filters: expect.objectContaining({ blockReposts: false }),
		}),
	});
});

it("移除已定制聚合页签需确认，确认后仅清除规则切片并保留非规则字段", async () => {
	setupApi(
		makeGroup({
			features: { post: false },
			filters: { blockReposts: false },
		}),
	);
	renderRules("/rules");
	const removeBtn = await screen.findByLabelText("移除 楚河 的个性化配置");
	fireEvent.click(removeBtn);
	const dialog = within(screen.getByRole("dialog"));
	fireEvent.click(dialog.getByRole("button", { name: "取消" }));
	expect(api.patch).not.toHaveBeenCalled();

	fireEvent.click(removeBtn);
	fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "移除" }));
	await waitFor(() =>
		expect(api.patch).toHaveBeenCalledExactlyOnceWith("/api/subscriptions/groups/group-1", {
			overrides: { features: { post: false } },
		}),
	);
});

it("查看聚合成员规则时可一键跳转到所属聚合规则页签", async () => {
	setupApi(makeGroup({ filters: { blockReposts: false } }), false, [
		{ ...BILI, overrides: { filters: { blockReposts: true } } },
		DOUYIN,
	]);
	renderRules("/rules");
	fireEvent.click(await screen.findByText("UP甲", { selector: "span" }));
	fireEvent.click(await screen.findByRole("button", { name: "编辑聚合规则" }));
	expect(
		await screen.findByText("仅作用于聚合「楚河」，未开启的项跟随全局，成员自己的设置优先。"),
	).toBeTruthy();
});
