// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { i18n } from "../../../i18n";
import { useDraftStore } from "../../../store/draft";
import { makeEmptySubscription, type Subscription } from "../../../types/domain";
import { subscriptionPlatformOf } from "../../subscriptions/subscription-source";
import { SubscriptionRulesEditor } from "../SubscriptionRulesEditor";
import { isSectionCustomized } from "../section-scope";
import { FilterSection } from "../sections";
import { makeAi, makeDefaults, makeSource } from "./fixtures";

vi.mock("../../../services/api", () => ({
	api: { patch: vi.fn() },
	ApiError: class extends Error {},
}));

function resetStore(): void {
	useDraftStore.setState({
		current: null,
		uiState: "idle",
		errorMessage: null,
		panelLocked: false,
	});
}

function makeSub(overrides: Subscription["overrides"] = {}): Subscription {
	return { ...makeEmptySubscription({ sourceKey: "bilibili", externalId: "123456" }), overrides };
}

beforeEach(() => {
	i18n.set({ locale: "zh-CN", voice: "plain" });
	resetStore();
	Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
	cleanup();
	resetStore();
});

describe("Semantic filter UI in Rules", () => {
	it("FilterSection defaults semantic filter OFF, toggles ON with TypeSafe privacy notice, and warns when jevConfigured=false", () => {
		const onPatch = vi.fn();
		const defaults = makeDefaults();

		const { rerender } = render(
			<FilterSection value={defaults.filters} onPatch={onPatch} jevConfigured={false} />,
		);

		expect(screen.queryByText(/发送给 TypeSafe Jev/)).toBeNull();
		const semanticToggle = screen.getByLabelText("语义过滤");
		expect(semanticToggle.getAttribute("aria-pressed")).toBe("false");

		fireEvent.click(semanticToggle);
		expect(onPatch).toHaveBeenCalledWith({ defaults: { filters: { semanticEnabled: true } } });

		rerender(
			<FilterSection
				value={{ ...defaults.filters, semanticEnabled: true, semanticRules: ["推广商品"] }}
				onPatch={onPatch}
				jevConfigured={false}
			/>,
		);

		expect(screen.getByText(/发送给 TypeSafe Jev/)).toBeTruthy();
		expect(screen.getByText(/不上传图片或视频/)).toBeTruthy();
		expect(screen.getByText(/尚未配置 Jev API 密钥/)).toBeTruthy();

		rerender(
			<FilterSection
				value={{ ...defaults.filters, semanticEnabled: true, semanticRules: ["推广商品"] }}
				onPatch={onPatch}
				jevConfigured={true}
			/>,
		);
		expect(screen.queryByText(/尚未配置 Jev API 密钥/)).toBeNull();
	});

	it("isSectionCustomized lights up filter when only semantic fields are overridden", () => {
		expect(
			isSectionCustomized(makeSub({ filters: { semanticEnabled: true } }), "filter", [], []),
		).toBe(true);
		expect(
			isSectionCustomized(makeSub({ filters: { semanticEnabled: true } }), "live", [], []),
		).toBe(false);
		expect(
			isSectionCustomized(makeSub({ filters: { semanticRules: ["仅广告"] } }), "filter", [], []),
		).toBe(true);
	});

	it("SubscriptionRulesEditor supports per-UP semantic filter override and diff tracking", async () => {
		const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const sub = makeSub();
		render(
			<QueryClientProvider client={qc}>
				<SubscriptionRulesEditor
					platform={subscriptionPlatformOf(sub.identity, [makeSource()])}
					sub={sub}
					defaults={makeDefaults()}
					factory={{} as never}
					presets={makeAi().presets}
					section="filter"
					jevConfigured={false}
				/>
			</QueryClientProvider>,
		);

		fireEvent.click(screen.getByLabelText("覆盖:作品过滤覆盖"));
		const semanticToggle = await screen.findByLabelText("语义过滤");
		fireEvent.click(semanticToggle);

		await screen.findByText(/发送给 TypeSafe Jev/);
		await waitFor(() => {
			const codes = useDraftStore.getState().current?.diff.map((d) => d.code) ?? [];
			expect(codes).toContain("semanticEnabled");
			expect(codes).toContain("semanticRules");
		});
	});
});
