// @vitest-environment jsdom

/**
 * 高级规则页 tab 关闭确认。点 per-UP tab 的 x 关闭一个「已有覆盖项」的 UP 属于
 * 销毁性操作(清空本页覆盖项和特别关注),回归前会直接 PATCH 清空、静默回到
 * 全局;现在必须先弹 ConfirmDialog,取消则不动 backend,确认才真正清空。
 */

import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { resetDraftStore } from "../../__tests__/draft-store";
import { renderWithQueryClient } from "../../__tests__/test-query";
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

const CUSTOMIZED: Subscription = {
	...makeEmptySubscription({ sourceKey: "bilibili", externalId: "123456" }),
	overrides: {
		imageGroup: { enabled: true, mergeForward: false },
		features: { post: false, extras: { atAllLiveStart: true } },
		stats: { videoViews: false },
		cards: { liveCoverImageIds: ["cover"] },
		cardSkin: "aurora",
		cardSkinKnobs: { aurora: { neon: "#123456" } },
	},
	specialViewers: [{ id: "7", features: ["viewerEnter"], note: "老观众" }],
};

const GLOBALS = {
	logging: {},
	master: {},
	defaults: makeDefaults(),
	ai: makeAi(),
} as unknown as GlobalSettings;

function renderRules() {
	return renderWithQueryClient(
		<MemoryRouter initialEntries={["/rules"]}>
			<Rules />
		</MemoryRouter>,
	);
}

beforeEach(() => {
	i18n.set({ locale: "zh-CN", voice: "plain" });
	resetDraftStore();
	Element.prototype.scrollIntoView = vi.fn();
	vi.mocked(api.get).mockImplementation((url: string) =>
		Promise.resolve(
			url === "/api/sources"
				? { sources: [makeSource()] }
				: url.includes("/api/subscriptions")
					? [CUSTOMIZED]
					: { core: GLOBALS },
		),
	);
	vi.mocked(api.patch).mockResolvedValue(CUSTOMIZED);
});

afterEach(() => {
	cleanup();
	resetDraftStore();
	vi.clearAllMocks();
});

it("保存一个图集开关只提交变化的字段，特别关注和其他订阅设置保持原样", async () => {
	const { container } = renderRules();
	fireEvent.click(await screen.findByText("UID 123456"));
	fireEvent.click(
		screen.getByText("作品图集", { selector: '[data-section-nav="rail"] .truncate' }),
	);
	fireEvent.click(container.querySelector('[data-code="imageGroup.enabled"] button') as Element);
	await waitFor(() =>
		expect(useDraftStore.getState().current?.diff.map((d) => d.code)).toEqual([
			"imageGroup.enabled",
		]),
	);
	await useDraftStore.getState().current?.onSave();
	expect(api.patch).toHaveBeenCalledWith(`/api/subscriptions/${CUSTOMIZED.id}`, {
		overrides: { imageGroup: { enabled: false } },
	});
});

async function openViewerRules(section: string) {
	const { container } = renderRules();
	fireEvent.click(await screen.findByText("UID 123456"));
	fireEvent.click(screen.getByText(section, { selector: '[data-section-nav="rail"] .truncate' }));
	return container;
}

it("特别关注进入直播间能新增与已有用户 ID 前缀相同的用户并保存", async () => {
	const user = userEvent.setup();
	const container = await openViewerRules("特别关注进入直播间");
	expect(screen.getByText("特别关注名单")).toBeTruthy();
	expect(screen.getByText("每行填写一个纯数字 UID，例如 12345678。")).toBeTruthy();
	fireEvent.click(screen.getByRole("button", { name: /添加一行.*UID/ }));
	const rows = container.querySelectorAll<HTMLInputElement>('[data-code="specialViewers"] input');
	expect(rows).toHaveLength(2);
	await user.type(rows[1], "78");
	await useDraftStore.getState().current?.onSave();
	expect(api.patch).toHaveBeenCalledWith(`/api/subscriptions/${CUSTOMIZED.id}`, {
		specialViewers: [
			{ id: "7", features: ["viewerEnter"], note: "老观众" },
			{ id: "78", features: ["viewerEnter"] },
		],
	});
});

it("特别关注弹幕添加直播间提醒名单中的用户，保存时合并提醒并忽略重复 ID 和空行", async () => {
	const container = await openViewerRules("特别关注弹幕");
	fireEvent.click(container.querySelector('[data-bn~="switch"]') as HTMLButtonElement);
	const list = within(container.querySelector('[data-code="specialViewers"]') as HTMLElement);
	expect(list.getByText("每行填写一个纯数字 UID，例如 12345678。")).toBeTruthy();
	const add = list.getByRole("button", { name: /添加一行/ });
	for (const id of ["7", "7", "   "]) {
		fireEvent.click(add);
		fireEvent.change(list.getByDisplayValue(""), { target: { value: id } });
	}
	await useDraftStore.getState().current?.onSave();
	expect(api.patch).toHaveBeenCalledWith(`/api/subscriptions/${CUSTOMIZED.id}`, {
		overrides: { templates: { viewerChat: "" } },
		specialViewers: [{ id: "7", features: ["viewerEnter", "viewerChat"], note: "老观众" }],
	});
});

it("清空唯一的用户 ID 后可以继续输入，丢弃草稿会恢复原名单", async () => {
	const user = userEvent.setup();
	await openViewerRules("特别关注进入直播间");
	const input = screen.getByDisplayValue("7");
	await user.clear(input);
	expect(document.activeElement).toBe(input);
	await user.keyboard("86");
	expect(screen.getByDisplayValue("86")).toBeTruthy();
	act(() => useDraftStore.getState().current?.onDiscard());
	expect(screen.getByDisplayValue("7")).toBeTruthy();
	expect(api.patch).not.toHaveBeenCalled();
});

it("删除再重填原 ID 不应把已有备注改没", async () => {
	await openViewerRules("特别关注进入直播间");
	const input = screen.getByDisplayValue("7");
	fireEvent.change(input, { target: { value: "" } });
	fireEvent.change(input, { target: { value: "7" } });
	await useDraftStore.getState().current?.onSave();
	expect(api.patch).not.toHaveBeenCalled();
});

it("特别关注进入直播间的模板和关闭后的继承提示使用同一称呼", async () => {
	const container = await openViewerRules("特别关注进入直播间");
	expect(screen.getByText("进入直播间模板")).toBeTruthy();
	fireEvent.click(container.querySelector('[data-bn~="switch-on"]') as HTMLButtonElement);
	expect(screen.getByText(/特别关注进入直播间规则/)).toBeTruthy();
});

describe("高级规则 tab 关闭确认", () => {
	it("点已定制 UP 的 x → 弹确认 dialog,且不立即 PATCH 清空", async () => {
		renderRules();
		const closeBtn = await screen.findByTitle(/移除 .* 的个性化配置/);
		fireEvent.click(closeBtn);

		expect(await screen.findByText("移除该订阅的个性化配置?")).toBeTruthy();
		expect(api.patch).not.toHaveBeenCalled();
	});

	it("只配了特别关注、没有任何覆盖项的 UP 也算已定制:有 tab 可关", async () => {
		const onlySpecial: Subscription = {
			...makeEmptySubscription({ sourceKey: "bilibili", externalId: "654321" }),
			specialViewers: [{ id: "7", features: ["viewerEnter"] }],
		};
		vi.mocked(api.get).mockImplementation((url: string) =>
			Promise.resolve(
				url === "/api/sources"
					? { sources: [makeSource()] }
					: url.includes("/api/subscriptions")
						? [onlySpecial]
						: { core: GLOBALS },
			),
		);
		renderRules();
		expect(await screen.findByTitle(/移除 .* 的个性化配置/)).toBeTruthy();
	});

	it("B 站订阅的确认文案说「高级规则覆盖项与特别关注」", async () => {
		renderRules();
		fireEvent.click(await screen.findByTitle(/移除 .* 的个性化配置/));
		await screen.findByText("移除该订阅的个性化配置?");
		expect(
			screen.getByText(/的高级规则覆盖项与特别关注,该订阅之后跟随全局规则。此操作不可撤销。/),
		).toBeTruthy();
	});

	it("确认 dialog 点『取消』→ 关闭弹窗,不动 backend", async () => {
		renderRules();
		fireEvent.click(await screen.findByTitle(/移除 .* 的个性化配置/));
		fireEvent.click(await screen.findByText("移除该订阅的个性化配置?"));
		fireEvent.click(screen.getByRole("button", { name: "取消" }));

		await waitFor(() => expect(screen.queryByText("移除该订阅的个性化配置?")).toBeNull());
		expect(api.patch).not.toHaveBeenCalled();
	});

	it("确认移除只清空高级规则和特别关注，保留推送开关、统计与卡片配置", async () => {
		renderRules();
		fireEvent.click(await screen.findByTitle(/移除 .* 的个性化配置/));
		await screen.findByText("移除该订阅的个性化配置?");
		fireEvent.click(screen.getByRole("button", { name: "移除" }));

		// overrides 须以清除哨兵下发(现存 slice 显式 null),否则空对象 merge 不删任何键。
		await waitFor(() =>
			expect(api.patch).toHaveBeenCalledWith(`/api/subscriptions/${CUSTOMIZED.id}`, {
				overrides: { imageGroup: null },
				specialViewers: [],
			}),
		);
	});
});

it("rule removal confirmation translates in place and preserves the original subscription name", async () => {
	const get = vi.mocked(api.get).getMockImplementation();
	vi.mocked(api.get).mockImplementation(async (url) =>
		url.includes("/api/subscriptions")
			? [{ ...CUSTOMIZED, cachedProfile: { name: "主人原昵称", followers: 0, refreshedAt: "t" } }]
			: get?.(url),
	);
	renderRules();
	fireEvent.click(await screen.findByTitle(/移除 主人原昵称 的个性化配置/));
	const dialog = screen.getByRole("dialog");
	for (const [locale, title, warning] of [
		["en", "Remove this subscription’s custom settings?", "This cannot be undone."],
		["ja", "この購読の個別設定を削除しますか？", "この操作は取り消せません。"],
		["zh-TW", "移除此訂閱的個別設定？", "此操作無法復原。"],
	] as const) {
		act(() => i18n.set({ locale, voice: "plain" }));
		expect(screen.getByRole("dialog")).toBe(dialog);
		expect(screen.getByText(title)).toBeTruthy();
		expect(
			screen.getByRole("button", {
				name: locale === "en" ? "Remove" : locale === "ja" ? "削除" : "移除",
			}),
		).toBeTruthy();
		expect(dialog.textContent).toContain("主人原昵称");
		expect(dialog.textContent).toContain(warning);
		expect(api.patch).not.toHaveBeenCalled();
	}
	fireEvent.click(screen.getByRole("button", { name: "取消" }));
	expect(api.patch).not.toHaveBeenCalled();
});

it("rule navigation translates in global and subscription scopes without replacing the active editor", async () => {
	const get = vi.mocked(api.get).getMockImplementation();
	vi.mocked(api.get).mockImplementation(async (url) =>
		url.includes("/api/subscriptions")
			? [{ ...CUSTOMIZED, cachedProfile: { name: "规则作者", followers: 0, refreshedAt: "t" } }]
			: get?.(url),
	);
	renderRules();
	fireEvent.click(await screen.findByRole("button", { name: "作品图集" }));
	const editor = document.querySelector('[data-code="imageGroup.enabled"]');
	for (const [locale, gallery, live, membership] of [
		["en", "Post image galleries", "Live thresholds", "Membership notifications"],
		["ja", "作品の画像一覧", "配信の通知条件", "会員通知"],
		["zh-TW", "作品圖集", "直播門檻", "會員提示"],
	] as const) {
		act(() => i18n.set({ locale, voice: "plain" }));
		expect(screen.getByRole("button", { name: gallery }).getAttribute("aria-current")).toBe("true");
		expect(screen.getByRole("button", { name: live })).toBeTruthy();
		expect(screen.getByRole("button", { name: membership })).toBeTruthy();
		expect(document.querySelector('[data-code="imageGroup.enabled"]')).toBe(editor);
		expect(api.patch).not.toHaveBeenCalled();
	}
	fireEvent.click(screen.getByText("规则作者", { selector: "span" }));
	for (const [locale, personality, viewers] of [
		["en", "AI personality", "Special viewer messages"],
		["ja", "AI の性格", "注目する視聴者のコメント"],
		["zh-TW", "AI 性格", "特別關注彈幕"],
	] as const) {
		act(() => i18n.set({ locale, voice: "plain" }));
		expect(screen.getByRole("button", { name: personality })).toBeTruthy();
		expect(screen.getByRole("button", { name: viewers })).toBeTruthy();
		expect(screen.getByText("规则作者", { selector: "span" })).toBeTruthy();
		expect(api.patch).not.toHaveBeenCalled();
	}
});
