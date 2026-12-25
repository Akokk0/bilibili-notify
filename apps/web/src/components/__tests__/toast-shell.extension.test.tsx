// @vitest-environment jsdom
/**
 * 推送小卡上「这是谁」那行小字(ADR-0019 决策 73):B 站行照旧「UID xxx」;拓展行的来源键是拓展 id,
 * 写「平台名 · 外部 id」—— 平台名照来源表(取自已装拓展的清单),拓展卸载了取不到就写拓展 id。
 *
 * 单开一个文件:`toast-shell.test.tsx` 里有假定时器,这里要等拓展清单回来(`findBy*`)。
 */

import type { ExtensionEntryView, SourceEntry, SubscriptionGroup } from "@bilibili-notify/contract";
import { DEFAULT_ROAST_SCHEDULE } from "@bilibili-notify/internal/ai";
import { act, cleanup, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { createTestQueryClient, renderWithQueryClient } from "../../__tests__/test-query";
import { makeSource } from "../../pages/rules/__tests__/fixtures";
import { GROUPS_QUERY_KEY } from "../../pages/subscriptions/subscription-groups";
import { SUBSCRIPTIONS_QUERY } from "../../services/list-queries";
import { type PushEventView, useToastStore } from "../../store/notifications";
import { makeEmptySubscription, type Subscription } from "../../types/domain";
import { ToastShell } from "../toast-shell";

/** 装着的抖音订阅源。 */
const DOUYIN = {
	id: "douyin",
	name: "抖音订阅",
	dir: "/data/extensions/douyin",
	enabled: true,
	state: "running",
	apiVersion: 1,
	provides: ["subscription"],
} as ExtensionEntryView;

/** 来源表里抖音那一行:平台名与徽章照它(取自清单)。 */
const DOUYIN_SOURCE: SourceEntry = {
	status: "running",
	key: "douyin",
	descriptor: {
		label: "抖音",
		shortLabel: "抖",
		color: "#161823",
		supportedFeatures: ["post", "liveStart", "liveStreaming", "liveEnd"],
	},
};

const installed = vi.hoisted(() => ({ extensions: [] as unknown[], sources: [] as unknown[] }));
const apiGet = vi.hoisted(() =>
	vi.fn(async (path: string) => {
		if (path === "/api/ext") return { extensions: installed.extensions };
		if (path === "/api/sources") return { sources: installed.sources };
		return null;
	}),
);
vi.mock("../../services/api", () => ({ api: { get: apiGet } }));

function pushView(over: Partial<PushEventView> = {}): PushEventView {
	return {
		id: "h1",
		pushId: "p1",
		createdAt: "2026-09-24T10:00:00.000Z",
		feature: "post",
		status: "delivered",
		identity: { sourceKey: "bilibili", externalId: "u1" },
		subscriptionId: "s1",
		targetId: "t1",
		messages: [{ text: "一条推送", kind: "text", role: "main", ok: true }],
		...over,
	};
}

function extView(over: Partial<PushEventView> = {}): PushEventView {
	return pushView({ identity: { sourceKey: "douyin", externalId: "sec-1" }, ...over });
}

function renderShell(subs?: Subscription[], groups?: SubscriptionGroup[]) {
	const qc = createTestQueryClient();
	if (subs) qc.setQueryData(SUBSCRIPTIONS_QUERY.queryKey, subs);
	if (groups) qc.setQueryData(GROUPS_QUERY_KEY, groups);
	return renderWithQueryClient(
		<MemoryRouter initialEntries={["/"]}>
			<ToastShell />
		</MemoryRouter>,
		qc,
	);
}

beforeEach(() => {
	useToastStore.getState().clear();
	installed.extensions = [DOUYIN];
	installed.sources = [makeSource(), DOUYIN_SOURCE];
});
afterEach(() => {
	cleanup();
	vi.clearAllMocks();
});

describe("推送小卡 · 这是谁", () => {
	it("B 站行:「UID xxx」(来源描述符的叫法)", async () => {
		renderShell();
		act(() => useToastStore.getState().push(pushView()));
		expect(await screen.findByText("UID u1")).toBeTruthy();
	});

	it("拓展行:「平台名 · 外部 id」,不印 UID", async () => {
		renderShell();
		act(() => useToastStore.getState().push(extView()));
		expect(await screen.findByText("抖音 · sec-1")).toBeTruthy();
		expect(screen.queryByText(/UID/)).toBeNull();
	});

	it("拓展卸载了(清单里没有它)→ 平台名写拓展 id", async () => {
		installed.extensions = [];
		installed.sources = [];
		renderShell();
		act(() => useToastStore.getState().push(extView()));
		await vi.waitFor(() => expect(apiGet).toHaveBeenCalledWith("/api/sources"));
		expect(await screen.findByText("douyin · sec-1")).toBeTruthy();
	});

	it("已缓存订阅的 displayId 且来源声明 displayIdNoun 时优先显示「抖音号 xxx」，不触发 /api/subscriptions 请求", async () => {
		installed.sources = [
			makeSource(),
			{
				...DOUYIN_SOURCE,
				descriptor: {
					...DOUYIN_SOURCE.descriptor,
					externalIdNoun: "作者 ID",
					displayIdNoun: "抖音号",
				},
			},
		];
		const cachedSub: Subscription = {
			...makeEmptySubscription({ sourceKey: "douyin", externalId: "sec-1" }),
			id: "s1",
			cachedProfile: { name: "陈泽", followers: 0, refreshedAt: "t", displayId: "chenze_42" },
		};
		renderShell([cachedSub]);
		act(() => useToastStore.getState().push(extView({ subscriptionId: "s1" })));
		expect(await screen.findByText("抖音号 chenze_42")).toBeTruthy();
		expect(apiGet).not.toHaveBeenCalledWith("/api/subscriptions");
	});

	it("聚合行没有缓存时使用 groupSnapshot.name，不触发 /api/subscriptions/groups 请求", async () => {
		renderShell();
		act(() =>
			useToastStore.getState().push(
				extView({
					groupSnapshot: {
						subscriptionGroupId: "g1",
						name: "快照聚合名",
					},
				}),
			),
		);
		expect(await screen.findByText("快照聚合名")).toBeTruthy();
		expect(apiGet).not.toHaveBeenCalledWith("/api/subscriptions/groups");
	});

	it("缓存里已有聚合且成员仍在该聚合内时优先显示当前聚合名", async () => {
		const cachedSub: Subscription = {
			...makeEmptySubscription({ sourceKey: "douyin", externalId: "sec-1" }),
			id: "s1",
			subscriptionGroupId: "g1",
			cachedProfile: { name: "陈泽", followers: 0, refreshedAt: "t" },
		};
		const cachedGroup: SubscriptionGroup = {
			id: "g1",
			name: "改名后聚合",
			avatarSubscriptionId: "s1",
			enabled: true,
			tagIds: [],
			overrides: {},
			roastSchedule: structuredClone(DEFAULT_ROAST_SCHEDULE),
		};
		renderShell([cachedSub], [cachedGroup]);
		act(() =>
			useToastStore.getState().push(
				extView({
					subscriptionId: "s1",
					groupSnapshot: {
						subscriptionGroupId: "g1",
						name: "旧聚合名",
					},
				}),
			),
		);
		expect(await screen.findByText("改名后聚合")).toBeTruthy();
		expect(screen.queryByText("旧聚合名")).toBeNull();
	});
});
