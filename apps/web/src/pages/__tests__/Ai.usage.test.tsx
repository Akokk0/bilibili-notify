// @vitest-environment jsdom

import type { AiUsageResponse, AiUsageSummaryView } from "@bilibili-notify/contract";
import { makeDefaultGlobalSettings } from "@bilibili-notify/internal";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { i18n } from "../../i18n";
import { api } from "../../services/api";
import Ai from "../Ai";

const zero: AiUsageSummaryView = {
	calls: 0,
	rounds: 0,
	unfinishedCalls: 0,
	inputTokens: 0,
	cachedTokens: 0,
	outputTokens: 0,
	reasoningTokens: 0,
	cacheHitRate: null,
};

const total = {
	...zero,
	calls: 2,
	rounds: 2,
	inputTokens: 1000,
	cachedTokens: 500,
	outputTokens: 234,
	reasoningTokens: 51,
	cacheHitRate: 0.5,
};

afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
	i18n.set({ locale: "zh-CN", voice: "maid" });
});

it("renders usage in its own tab, switches date ranges, and refreshes after clear", async () => {
	i18n.set({ locale: "en", voice: "plain" });
	let cleared = false;
	const get = vi.spyOn(api, "get").mockImplementation(async (path) => {
		if (path.startsWith("/api/ai/usage?")) {
			const days = path.endsWith("=30") ? 30 : 7;
			return {
				days,
				summary: cleared ? zero : total,
				scenes: cleared ? [] : [{ ...total, scene: days === 7 ? "post" : "liveSummary" }],
				daily: [{ ...(cleared ? zero : total), date: "2026-06-30" }],
			} satisfies AiUsageResponse;
		}
		if (path === "/api/settings") return { core: makeDefaultGlobalSettings() };
		return [];
	});
	const remove = vi.spyOn(api, "delete").mockImplementation(async () => {
		cleared = true;
		return { ok: true };
	});
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	render(
		<QueryClientProvider client={client}>
			<Ai />
		</QueryClientProvider>,
	);

	expect(await screen.findByText(i18n.t("aiPage.test.subtitle"))).toBeTruthy();
	expect(screen.queryByRole("region", { name: "AI token usage" })).toBeNull();

	fireEvent.click(screen.getByRole("tab", { name: /Token usage/ }));

	const usage = await screen.findByRole("region", { name: "AI token usage" });
	const panel = within(usage);
	expect(await panel.findByText("Post commentary")).toBeTruthy();
	expect(panel.getAllByText("1,234")).toHaveLength(3);
	expect(panel.getAllByText("50%")).toHaveLength(2);
	expect(panel.getByText("51")).toBeTruthy();
	const days = panel.getByRole("button", { name: "Last 30 days" });
	fireEvent.click(days);
	expect(await panel.findByText("Live summary")).toBeTruthy();
	expect(days.getAttribute("aria-pressed")).toBe("true");
	expect(get).toHaveBeenCalledWith("/api/ai/usage?days=30");

	fireEvent.click(panel.getByRole("button", { name: "Clear usage" }));
	const dialog = screen.getByRole("dialog");
	expect(within(dialog).getByText("Clear usage")).toBeTruthy();
	fireEvent.click(within(dialog).getByRole("button", { name: "Clear history" }));
	expect(await panel.findByText("No AI usage recorded in this period.")).toBeTruthy();
	expect(remove).toHaveBeenCalledExactlyOnceWith("/api/ai/usage");
});
