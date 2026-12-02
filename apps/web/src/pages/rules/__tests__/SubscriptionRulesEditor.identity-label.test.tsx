import { templateDefaultsFor } from "@bilibili-notify/internal/texts/builtin";
// @vitest-environment jsdom
/**
 * per-UP 编辑器头部「是谁」那一行,读订阅的身份(来源 + 来源那头的 id):
 * B 站写「UID xxx」;拓展订阅写「平台名 · 外部 id」,平台名没传就写来源键(拓展 id)。
 */

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { i18n } from "../../../i18n";
import { useDraftStore } from "../../../store/draft";
import { makeEmptySubscription, type Subscription } from "../../../types/domain";
import type { SubscriptionPlatform } from "../../subscriptions/subscription-source";
import { subscriptionPlatformOf } from "../../subscriptions/subscription-source";
import { SubscriptionRulesEditor } from "../SubscriptionRulesEditor";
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

beforeEach(() => {
	i18n.set({ locale: "zh-CN", voice: "plain" });
	resetStore();
	Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
	cleanup();
	resetStore();
});

function renderEditor(sub: Subscription, platform?: SubscriptionPlatform) {
	const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	return render(
		<QueryClientProvider client={qc}>
			<SubscriptionRulesEditor
				sub={sub}
				platform={platform}
				defaults={makeDefaults()}
				factory={templateDefaultsFor("zh-CN")}
				presets={makeAi().presets}
				section="filter"
			/>
		</QueryClientProvider>,
	);
}

const PROFILE = { name: "某位", followers: 1, refreshedAt: "t" };

describe("SubscriptionRulesEditor 头部的「是谁」", () => {
	it("B 站订阅:UID xxx", () => {
		renderEditor(
			{
				...makeEmptySubscription({ sourceKey: "bilibili", externalId: "123456" }),
				cachedProfile: PROFILE,
			},
			subscriptionPlatformOf({ sourceKey: "bilibili" }, [makeSource()]),
		);
		expect(screen.getByText(/^UID 123456 · 关闭一个分组/)).toBeTruthy();
	});

	it("拓展订阅:平台名 · 外部 id;没传平台就写拓展 id", () => {
		const sub: Subscription = {
			...makeEmptySubscription({ sourceKey: "douyin", externalId: "sec-2" }),
			cachedProfile: PROFILE,
		};
		const platform: SubscriptionPlatform = {
			label: "抖音",
			features: ["post"],
			absent: false,
			supportedExtras: [],
			status: "running",
			showBadge: true,
		};
		const { unmount } = renderEditor(sub, platform);
		expect(screen.getByText(/^抖音 · sec-2 · 关闭一个分组/)).toBeTruthy();
		unmount();
		renderEditor(sub);
		expect(screen.getByText(/^douyin · sec-2 · 关闭一个分组/)).toBeTruthy();
	});

	it("拓展订阅有 displayId 与 displayIdNoun 时显示「抖音号 xxx」，无 displayId 时回落「作者 ID sec-2」", () => {
		const platform: SubscriptionPlatform = {
			label: "抖音",
			externalIdNoun: "作者 ID",
			displayIdNoun: "抖音号",
			features: ["post"],
			absent: false,
			supportedExtras: [],
			status: "running",
			showBadge: true,
		};
		const withDisplayId: Subscription = {
			...makeEmptySubscription({ sourceKey: "douyin", externalId: "sec-2" }),
			cachedProfile: { ...PROFILE, displayId: "chenze_42" },
		};
		const { unmount } = renderEditor(withDisplayId, platform);
		expect(screen.getByText(/^抖音号 chenze_42 · 关闭一个分组/)).toBeTruthy();
		unmount();

		const withoutDisplayId: Subscription = {
			...makeEmptySubscription({ sourceKey: "douyin", externalId: "sec-2" }),
			cachedProfile: PROFILE,
		};
		renderEditor(withoutDisplayId, platform);
		expect(screen.getByText(/^作者 ID sec-2 · 关闭一个分组/)).toBeTruthy();
	});
});
