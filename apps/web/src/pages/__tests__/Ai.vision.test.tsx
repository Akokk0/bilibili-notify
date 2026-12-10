// @vitest-environment jsdom

import { type AiProviderProfile, makeDefaultGlobalSettings } from "@bilibili-notify/internal";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { i18n } from "../../i18n/index";
import { useDraftStore } from "../../store/draft";
import Ai from "../Ai";

vi.mock("../../services/api", () => ({
	api: { get: vi.fn(), patch: vi.fn(), post: vi.fn() },
	ApiError: class extends Error {},
}));

import { api } from "../../services/api";

function globals(profile: Partial<AiProviderProfile>) {
	const g = makeDefaultGlobalSettings();
	g.ai.enabled = true;
	g.ai.activeProfile = "deepseek";
	g.ai.providers = {
		deepseek: {
			provider: "deepseek",
			label: "",
			apiKey: "sk-main",
			baseUrl: "https://api.deepseek.com",
			model: "deepseek-chat",
			apiFlavor: "chat",
			enableThinking: false,
			thinkingLevel: "medium",
			extraParams: "",
			enableVision: false,
			...profile,
		},
	};
	return JSON.parse(JSON.stringify(g));
}

async function mount(profile: Partial<AiProviderProfile>) {
	const g = globals(profile);
	vi.mocked(api.get).mockImplementation(async (path: string) =>
		path === "/api/targets" ? [] : { core: JSON.parse(JSON.stringify(g)) },
	);
	vi.mocked(api.patch).mockImplementation(async () => ({ core: JSON.parse(JSON.stringify(g)) }));
	const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	render(
		<QueryClientProvider client={qc}>
			<Ai />
		</QueryClientProvider>,
	);
	fireEvent.click(await screen.findByRole("tab", { name: /模型配置/ }));
}

beforeEach(() => {
	i18n.set({ locale: "zh-CN", voice: "maid" });
	useDraftStore.setState({
		current: null,
		uiState: "idle",
		errorMessage: null,
		panelLocked: false,
	});
});

afterEach(() => {
	cleanup();
	vi.clearAllMocks();
});

describe("AI 页 · 图片理解", () => {
	it("支持图片的网关可打开开关，保存到当前实例", async () => {
		await mount({ provider: "custom", baseUrl: "https://gateway.example/v1", model: "gpt-4o" });

		expect(await screen.findByText("图片理解")).toBeTruthy();
		expect(screen.getByText("ai.providers.<实例>.{enableVision}")).toBeTruthy();
		expect(document.querySelector('[data-code^="ai.providers.deepseek.vision."]')).toBeNull();
		const toggle = screen.getByRole("button", { name: "主模型支持看图" });
		expect(toggle.getAttribute("aria-pressed")).toBe("false");
		fireEvent.click(toggle);
		expect(toggle.getAttribute("aria-pressed")).toBe("true");

		await act(async () => {
			useDraftStore.getState().current?.onSave();
		});
		await waitFor(() => expect(api.patch).toHaveBeenCalled());
		expect(vi.mocked(api.patch).mock.lastCall?.[1]).toMatchObject({
			core: { ai: { providers: { deepseek: { enableVision: true } } } },
		});
	});

	it("文本模型显示能力说明", async () => {
		await mount({ model: "deepseek-pro" });
		expect(await screen.findByText("deepseek-pro 不支持图片输入。")).toBeTruthy();
		expect(screen.queryByRole("button", { name: "主模型支持看图" })).toBeNull();
	});

	it("官方 Flash 自动支持图片，隐藏图片理解设置", async () => {
		await mount({ model: "deepseek-flash" });
		const flash = await screen.findByRole("button", { name: "deepseek-flash" });
		expect(flash.getAttribute("aria-pressed")).toBe("true");
		expect(screen.queryByText("图片理解")).toBeNull();
	});
});
