// @vitest-environment jsdom

import { builtinPresetsFor, templateDefaultsFor } from "@bilibili-notify/internal/texts/builtin";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { i18n } from "../../../i18n/index";
import { useDraftStore } from "../../../store/draft";
import { type AiOverrides, makeEmptySubscription, type Subscription } from "../../../types/domain";
import { SubscriptionRulesEditor } from "../SubscriptionRulesEditor";
import { makeDefaults } from "./fixtures";

vi.mock("../../../services/api", () => ({
	api: { patch: vi.fn(), get: vi.fn(), post: vi.fn(), delete: vi.fn() },
	ApiError: class extends Error {},
}));

import { api } from "../../../services/api";

const BUILTINS = builtinPresetsFor("zh-CN");

function makeSub(ai: AiOverrides | undefined): Subscription {
	const base = makeEmptySubscription({ sourceKey: "bilibili", externalId: "42" });
	return ai === undefined ? base : { ...base, overrides: { ...base.overrides, ai } };
}

function mount(ai: AiOverrides | undefined, globalMemoryEnabled = false) {
	const sub = makeSub(ai);
	vi.mocked(api.patch).mockResolvedValueOnce({ subscription: sub });
	const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const view = render(
		<QueryClientProvider client={qc}>
			<SubscriptionRulesEditor
				sub={sub}
				defaults={makeDefaults()}
				factory={templateDefaultsFor("zh-CN")}
				presets={BUILTINS}
				section="ai"
				globalMemoryEnabled={globalMemoryEnabled}
			/>
		</QueryClientProvider>,
	);
	return { qc, sub, ...view };
}

beforeEach(() => {
	i18n.set({ locale: "zh-CN", voice: "plain" });
	vi.clearAllMocks();
	useDraftStore.setState({ current: null });
});
afterEach(cleanup);

describe("SubscriptionRulesEditor — creator prompt and memory switch", () => {
	it("saves handwritten prompt without forcing a persona override", async () => {
		const { sub } = mount(undefined, false);
		const area = await screen.findByPlaceholderText(/写一段/);
		fireEvent.change(area, { target: { value: "重点关注她的编曲与互动" } });

		await waitFor(() => {
			expect(
				useDraftStore
					.getState()
					.current?.diff.some((d) => d.code === "ai" || d.code === "ai.prompt"),
			).toBe(true);
		});
		await useDraftStore.getState().current?.onSave();
		expect(api.patch).toHaveBeenCalledWith(`/api/subscriptions/${sub.id}`, {
			overrides: { ai: { prompt: "重点关注她的编曲与互动" } },
		});
	});

	it("preserves prompt and memoryEnabled when persona override is toggled off", async () => {
		const { container, sub } = mount({
			preset: "tsundere",
			prompt: "记住称呼",
			memoryEnabled: true,
		});
		const personaToggle = container.querySelector('[data-bn="switch switch-on"]') as HTMLElement;
		expect(personaToggle).toBeTruthy();
		fireEvent.click(personaToggle);

		await waitFor(() => {
			expect(useDraftStore.getState().current?.diff.some((d) => d.code === "ai.preset")).toBe(true);
		});
		await useDraftStore.getState().current?.onSave();
		expect(api.patch).toHaveBeenCalledWith(`/api/subscriptions/${sub.id}`, {
			overrides: { ai: { preset: null, prompt: "记住称呼", memoryEnabled: true } },
		});
	});

	it("switches memory override between inherit, force on, and force off, clearing ai when back to inherit alone", async () => {
		const { sub } = mount({ memoryEnabled: true }, true);
		expect(screen.getByRole("button", { name: "跟随全局（当前开启）" })).toBeTruthy();

		fireEvent.click(screen.getByRole("button", { name: "单独关闭" }));
		await waitFor(() => {
			expect(
				useDraftStore.getState().current?.diff.some((d) => d.code === "ai.memoryEnabled"),
			).toBe(true);
		});
		await useDraftStore.getState().current?.onSave();
		expect(api.patch).toHaveBeenCalledWith(`/api/subscriptions/${sub.id}`, {
			overrides: { ai: { memoryEnabled: false } },
		});

		fireEvent.click(screen.getByRole("button", { name: "跟随全局（当前开启）" }));
		await useDraftStore.getState().current?.onSave();
		expect(api.patch).toHaveBeenLastCalledWith(`/api/subscriptions/${sub.id}`, {
			overrides: { ai: null },
		});
	});
});
