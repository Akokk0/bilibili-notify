// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { i18n } from "../../i18n";
import { useDraftStore } from "../../store/draft";
import { makeEmptySubscription, type Subscription } from "../../types/domain";
import type { GlobalSettings } from "../../types/globals";
import Cards from "../Cards";
import { makeDefaults, makeSource } from "../rules/__tests__/fixtures";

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

function resetStore(): void {
	useDraftStore.setState({
		current: null,
		uiState: "idle",
		errorMessage: null,
		panelLocked: false,
	});
}

function renderCards() {
	const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	return render(
		<MemoryRouter>
			<QueryClientProvider client={qc}>
				<Cards />
			</QueryClientProvider>
		</MemoryRouter>,
	);
}

function pickKindTab(desc: string): void {
	const btn = screen.getByText(desc).closest("button");
	if (!btn) throw new Error(`找不到类型 tab「${desc}」`);
	fireEvent.click(btn);
}

function toggleOf(title: string): HTMLButtonElement {
	const box = screen.getByText(title).closest(".bn-glass");
	const btn = box?.querySelector("button");
	if (!btn) throw new Error(`找不到「${title}」的开关`);
	return btn as HTMLButtonElement;
}

function setupApi(subs: Subscription[], postMaxLines?: number) {
	vi.mocked(api.get).mockImplementation((url: string) => {
		if (url === "/api/library/images") return Promise.resolve({ ok: true, ids: [] });
		if (url.includes("/api/subscriptions")) return Promise.resolve(subs);
		if (url.includes("/api/targets")) return Promise.resolve([]);
		if (url === "/api/sources") return Promise.resolve({ sources: [makeSource()] });
		if (url.includes("/api/cards/skins")) {
			return Promise.resolve({
				skins: [{ id: "default", name: "默认皮肤", builtin: true, updatedAt: 0 }],
				active: "default",
			});
		}
		const defaults = makeDefaults();
		return Promise.resolve({
			core: {
				logging: {},
				master: {},
				defaults: {
					...defaults,
					cards: {
						...defaults.cards,
						...(postMaxLines !== undefined ? { postMaxLines } : {}),
					},
				},
			} as unknown as GlobalSettings,
		});
	});
}

beforeEach(() => {
	i18n.set({ locale: "zh-CN", voice: "plain" });
	resetStore();
	Element.prototype.scrollIntoView = vi.fn();
	vi.mocked(api.post).mockResolvedValue({ ok: true, dataUrl: "data:image/png;base64,xx" });
	vi.mocked(api.patch).mockResolvedValue({});
});

afterEach(() => {
	cleanup();
	resetStore();
	vi.clearAllMocks();
});

describe("Cards 作品正文行数限制 (postMaxLines)", () => {
	it("全局作用域：支持切换 默认 / 不限制(0) / 自定义(N)，并透传至预览与保存（切回默认发 null）", async () => {
		setupApi([]);
		renderCards();
		await waitFor(() => expect(useDraftStore.getState().current?.pageKey).toBe("cards"));
		pickKindTab("作品 / 视频投稿");

		expect(await screen.findByText("正文行数限制")).toBeTruthy();
		expect(document.querySelector('[data-code="postMaxLines"]')).toBeTruthy();

		// 切到 不限制
		fireEvent.click(screen.getByRole("button", { name: "不限制" }));
		expect(document.querySelector('[data-code="postMaxLines"]')).toBeTruthy();
		await waitFor(() =>
			expect(vi.mocked(api.post).mock.calls).toContainEqual([
				"/api/cards/preview",
				expect.objectContaining({
					kind: "post",
					style: { liveCoverImageIds: [], postMaxLines: 0 },
				}),
				expect.anything(),
			]),
		);

		// 切到 自定义 并修改为 20
		fireEvent.click(screen.getByRole("button", { name: "自定义" }));
		expect(document.querySelector('[data-code="postMaxLines"]')).toBeTruthy();
		const input = screen.getByRole("spinbutton", { name: "最大行数" });
		fireEvent.change(input, { target: { value: "20" } });
		await waitFor(() =>
			expect(vi.mocked(api.post).mock.calls).toContainEqual([
				"/api/cards/preview",
				expect.objectContaining({
					kind: "post",
					style: { liveCoverImageIds: [], postMaxLines: 20 },
				}),
				expect.anything(),
			]),
		);

		await act(async () => {
			await useDraftStore.getState().current?.onSave();
		});
		expect(api.patch).toHaveBeenCalledWith(
			"/api/settings",
			expect.objectContaining({
				core: expect.objectContaining({
					defaults: expect.objectContaining({
						cards: expect.objectContaining({ postMaxLines: 20 }),
					}),
				}),
			}),
		);

		// 已存值为 0 时切回 默认 → 发显式 null
		cleanup();
		vi.clearAllMocks();
		setupApi([], 0);
		renderCards();
		await waitFor(() => expect(useDraftStore.getState().current?.pageKey).toBe("cards"));
		pickKindTab("作品 / 视频投稿");
		fireEvent.click(await screen.findByRole("button", { name: "默认（9 行 / 长文 5 段）" }));
		await act(async () => {
			await useDraftStore.getState().current?.onSave();
		});
		expect(api.patch).toHaveBeenCalledWith(
			"/api/settings",
			expect.objectContaining({
				core: expect.objectContaining({
					defaults: expect.objectContaining({
						cards: expect.objectContaining({ postMaxLines: null }),
					}),
				}),
			}),
		);
	});

	it("逐订阅作用域：显示全局继承状态、支持开启覆盖(0)及关掉覆盖时正确清理或保留 liveCoverImageIds", async () => {
		const subWithSkinOnly: Subscription = {
			...makeEmptySubscription({ sourceKey: "bilibili", externalId: "123456" }),
			overrides: { cardSkin: "default" },
		};
		setupApi([subWithSkinOnly], 12);
		renderCards();
		await waitFor(() => expect(useDraftStore.getState().current?.pageKey).toBe("cards"));
		fireEvent.click(await screen.findByText("UID 123456"));
		await waitFor(() => expect(useDraftStore.getState().current?.pageKey).toBe("cards-perup"));
		pickKindTab("作品 / 视频投稿");

		expect(await screen.findByText("跟随全局（最多 12 行）", { exact: false })).toBeTruthy();
		expect(document.querySelector('[data-code="postMaxLines"]')).toBeTruthy();
		fireEvent.click(toggleOf("正文行数限制"));
		fireEvent.click(screen.getByRole("button", { name: "不限制" }));
		expect(document.querySelector('[data-code="postMaxLines"]')).toBeTruthy();
		await act(async () => {
			await useDraftStore.getState().current?.onSave();
		});
		expect(api.patch).toHaveBeenLastCalledWith(expect.any(String), {
			overrides: { cards: { postMaxLines: 0 }, cardSkin: "default", cardSkinKnobs: null },
		});

		// 同时存在直播封面覆盖和正文行数覆盖时，关掉正文行数覆盖只把 postMaxLines 置 null，不抹掉直播封面
		cleanup();
		vi.clearAllMocks();
		const subWithBoth: Subscription = {
			...makeEmptySubscription({ sourceKey: "bilibili", externalId: "123456" }),
			overrides: { cards: { liveCoverImageIds: ["cover-1"], postMaxLines: 0 } },
		};
		setupApi([subWithBoth]);
		renderCards();
		await waitFor(() => expect(useDraftStore.getState().current?.pageKey).toBe("cards"));
		fireEvent.click(await screen.findByText("UID 123456"));
		await waitFor(() => expect(useDraftStore.getState().current?.pageKey).toBe("cards-perup"));
		pickKindTab("作品 / 视频投稿");
		fireEvent.click(await waitFor(() => toggleOf("正文行数限制")));
		expect(document.querySelector('[data-code="postMaxLines"]')).toBeTruthy();
		await act(async () => {
			await useDraftStore.getState().current?.onSave();
		});
		expect(api.patch).toHaveBeenLastCalledWith(expect.any(String), {
			overrides: {
				cards: { liveCoverImageIds: ["cover-1"], postMaxLines: null },
				cardSkin: null,
				cardSkinKnobs: null,
			},
		});
	});
});
