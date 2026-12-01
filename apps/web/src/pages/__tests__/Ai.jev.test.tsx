// @vitest-environment jsdom

import type { JevModelsResponse, JevTestResponse } from "@bilibili-notify/contract";
import { makeDefaultGlobalSettings } from "@bilibili-notify/internal";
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

function makeViewGlobals(
	over: { jev?: { apiKey?: unknown; baseUrl?: string; model?: string } } = {},
) {
	const g = makeDefaultGlobalSettings();
	g.ai.enabled = false;
	const view = JSON.parse(JSON.stringify(g));
	view.ai.jev = {
		baseUrl: over.jev?.baseUrl ?? "",
		apiKey: over.jev?.apiKey ?? "",
		model: over.jev?.model ?? "jev-latest",
	};
	return view;
}

function mount(g = makeViewGlobals()) {
	vi.mocked(api.get).mockImplementation(async (path: string) =>
		path === "/api/targets" ? [] : { core: JSON.parse(JSON.stringify(g)) },
	);
	vi.mocked(api.patch).mockImplementation(async () => ({ core: JSON.parse(JSON.stringify(g)) }));
	const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	return render(
		<QueryClientProvider client={qc}>
			<Ai />
		</QueryClientProvider>,
	);
}

beforeEach(() => {
	i18n.set({ locale: "zh-CN", voice: "plain" });
	vi.clearAllMocks();
	useDraftStore.setState({ current: null });
});
afterEach(cleanup);

describe("Ai page — Jev tab", () => {
	it("is accessible even when ai.enabled=false and clearly states it does not enable filtering or affect commentary", async () => {
		mount(makeViewGlobals({ jev: { apiKey: { masked: "••••••••" }, model: "jev-latest" } }));

		const jevTab = await screen.findByRole("tab", { name: /^Jev/ });
		fireEvent.click(jevTab);

		await screen.findByText(/不会自动开启过滤/);
		expect(screen.getByText(/不影响AI 点评|不影响作品点评|不影响点评/)).toBeTruthy();
	});

	it("omits masked apiKey when fetching models and fills model when clicking a model chip", async () => {
		const modelsResp: JevModelsResponse = {
			ok: true,
			models: [
				{ name: "jev-latest", description: "Latest stable", releaseDate: "2026-01-01" },
				{ name: "jev-fast", description: "Faster model", releaseDate: "2026-02-01" },
			],
		};
		vi.mocked(api.post).mockResolvedValueOnce(modelsResp);

		mount(
			makeViewGlobals({
				jev: {
					apiKey: { masked: "••••••••" },
					baseUrl: "https://jev.custom.example",
					model: "jev-latest",
				},
			}),
		);

		fireEvent.click(await screen.findByRole("tab", { name: /^Jev/ }));
		fireEvent.click(await screen.findByRole("button", { name: "获取模型" }));

		await waitFor(() => {
			expect(api.post).toHaveBeenCalledWith("/api/ai/jev/models", {
				baseUrl: "https://jev.custom.example",
			});
		});

		const fastChip = await screen.findByRole("button", { name: /jev-fast/ });
		fireEvent.click(fastChip);

		const modelInput = document.querySelector<HTMLInputElement>('[data-code="ai.jev.model"] input');
		expect(modelInput?.value).toBe("jev-fast");
	});

	it("evaluates a test sample using draft plaintext apiKey and saves ai.jev via PATCH without changing ai.enabled", async () => {
		const testResp: JevTestResponse = {
			ok: true,
			model: "jev-latest",
			blocked: true,
			threshold: 0.85,
			results: [{ rule: "这条作品的主要目的是推广商品", score: 0.93, matched: true }],
			usage: { inputTokens: 30, outputTokens: 6 },
		};
		vi.mocked(api.post).mockResolvedValueOnce(testResp);

		mount(makeViewGlobals());
		fireEvent.click(await screen.findByRole("tab", { name: /^Jev/ }));

		const keyInput = document.querySelector<HTMLInputElement>('[data-code="ai.jev.apiKey"] input');
		expect(keyInput).toBeTruthy();
		fireEvent.change(keyInput as HTMLInputElement, { target: { value: "sk-jev-draft" } });

		const sampleArea = document.querySelector<HTMLTextAreaElement>(
			'[data-testid="jev-test-panel"] textarea',
		);
		expect(sampleArea).toBeTruthy();
		fireEvent.change(sampleArea as HTMLTextAreaElement, {
			target: { value: "限时特惠！点击下方链接立即下单" },
		});

		fireEvent.click(screen.getByRole("button", { name: /添加|add/i }));
		const ruleInputs = document.querySelectorAll<HTMLInputElement>(
			'[data-testid="jev-test-panel"] input',
		);
		const ruleInput = ruleInputs[ruleInputs.length - 1];
		expect(ruleInput).toBeTruthy();
		fireEvent.change(ruleInput as HTMLInputElement, {
			target: { value: "这条作品的主要目的是推广商品" },
		});

		fireEvent.click(screen.getByRole("button", { name: "开始试判" }));

		await waitFor(() => {
			expect(api.post).toHaveBeenCalledWith("/api/ai/jev/test", {
				text: "限时特惠！点击下方链接立即下单",
				rules: ["这条作品的主要目的是推广商品"],
				apiKey: "sk-jev-draft",
				model: "jev-latest",
				baseUrl: "",
			});
		});

		await screen.findByText(/0\.93/);
		expect(screen.getByText(/命中拦截/)).toBeTruthy();

		await act(async () => {
			await useDraftStore.getState().current?.onSave();
		});
		expect(api.patch).toHaveBeenCalledWith("/api/settings", {
			core: {
				ai: expect.objectContaining({
					enabled: false,
					providers: {},
					jev: { apiKey: "sk-jev-draft", baseUrl: "", model: "jev-latest" },
				}),
			},
		});
	});
});
