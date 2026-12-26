// @vitest-environment jsdom
import type { StatsOverviewResponse, SubscriptionGroup } from "@bilibili-notify/contract";
import { DEFAULT_ROAST_SCHEDULE } from "@bilibili-notify/internal/ai";
import { cleanup, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { renderWithQueryClient } from "../../__tests__/test-query";
import { i18n } from "../../i18n";
import { makeEmptySubscription, type Subscription } from "../../types/domain";
import { makeSource } from "../rules/__tests__/fixtures";
import Stats from "../Stats";

vi.mock("../../services/api", () => ({
	api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() },
	ApiError: class extends Error {},
}));

import { api } from "../../services/api";

beforeEach(() => {
	i18n.set({ locale: "zh-CN", voice: "plain" });
	vi.stubGlobal(
		"ResizeObserver",
		class {
			observe() {}
			disconnect() {}
			unobserve() {}
		},
	);
});

afterEach(() => {
	cleanup();
	vi.clearAllMocks();
	vi.unstubAllGlobals();
});

describe("统计页 · 聚合订阅", () => {
	it("对比表与选择器将聚合视为 1 行，聚焦后展示成员贡献拆解", async () => {
		const m1: Subscription = {
			...makeEmptySubscription({ sourceKey: "bilibili", externalId: "111" }),
			id: "m1",
			subscriptionGroupId: "g1",
			cachedProfile: { name: "B站号", followers: 1000, refreshedAt: "t" },
		};
		const m2: Subscription = {
			...makeEmptySubscription({ sourceKey: "douyin", externalId: "d222" }),
			id: "m2",
			subscriptionGroupId: "g1",
			cachedProfile: { name: "抖音号", displayId: "dy_222", followers: 2000, refreshedAt: "t" },
		};
		const group: SubscriptionGroup = {
			id: "g1",
			name: "楚河",
			avatarSubscriptionId: "m1",
			enabled: true,
			tagIds: [],
			overrides: {},
			roastSchedule: structuredClone(DEFAULT_ROAST_SCHEDULE),
		};
		const overview: StatsOverviewResponse = {
			days: 30,
			rows: [
				{
					subscriptionId: "g1",
					subscriptionGroupId: "g1",
					identity: { sourceKey: "bilibili", externalId: "111" },
					followers: 3000,
					net1d: 10,
					net7d: 50,
					netWindow: 120,
					series: Array(30).fill(0),
					cumulative: Array(30).fill(3000),
					activity: Array(30).fill(0),
					recording: {
						posts: Array(30).fill(true),
						live: Array(30).fill(true),
						followers: Array(30).fill(true),
					},
					videoPosts: 3,
					posts: 5,
					liveSessions: 2,
					liveHours: 4,
					liveTimedSessions: 2,
					maxViewers: 500,
					avgViewers: 300,
					lastActivityAt: new Date().toISOString(),
					live: false,
					members: [
						{
							subscriptionId: "m1",
							identity: { sourceKey: "bilibili", externalId: "111" },
							followers: 1000,
							net1d: 4,
							net7d: 20,
							netWindow: 40,
							series: Array(30).fill(0),
							cumulative: Array(30).fill(1000),
							activity: Array(30).fill(0),
							recording: {
								posts: Array(30).fill(true),
								live: Array(30).fill(true),
								followers: Array(30).fill(true),
							},
							videoPosts: 1,
							posts: 2,
							liveSessions: 1,
							liveHours: 2,
							liveTimedSessions: 1,
							maxViewers: 300,
							avgViewers: 300,
							lastActivityAt: new Date().toISOString(),
							live: false,
						},
						{
							subscriptionId: "m2",
							identity: { sourceKey: "douyin", externalId: "d222" },
							followers: 2000,
							net1d: 6,
							net7d: 30,
							netWindow: 80,
							series: Array(30).fill(0),
							cumulative: Array(30).fill(2000),
							activity: Array(30).fill(0),
							recording: {
								posts: Array(30).fill(true),
								live: Array(30).fill(true),
								followers: Array(30).fill(true),
							},
							videoPosts: 2,
							posts: 3,
							liveSessions: 1,
							liveHours: 2,
							liveTimedSessions: 1,
							maxViewers: 500,
							avgViewers: 500,
							lastActivityAt: new Date().toISOString(),
							live: false,
						},
					],
				},
			],
		};
		(api.get as ReturnType<typeof vi.fn>).mockImplementation((path: string) => {
			if (path.startsWith("/api/stats/overview")) return Promise.resolve(overview);
			if (path === "/api/subscriptions") return Promise.resolve([m1, m2]);
			if (path === "/api/subscriptions/groups") return Promise.resolve([group]);
			if (path === "/api/targets") return Promise.resolve([]);
			if (path === "/api/ext") return Promise.resolve({ extensions: [] });
			if (path === "/api/sources") {
				return Promise.resolve({
					sources: [
						makeSource(),
						{
							status: "running",
							key: "douyin",
							descriptor: {
								label: "抖音",
								shortLabel: "抖",
								color: "#161823",
								supportedFeatures: ["post", "liveStart", "liveStreaming", "liveEnd"],
							},
						},
					],
				});
			}
			return Promise.resolve({
				core: {
					stats: { enabled: true },
					defaults: { stats: { videoViews: false } },
					ai: { enabled: false, roastSchedule: structuredClone(DEFAULT_ROAST_SCHEDULE) },
				},
			});
		});

		renderWithQueryClient(
			<MemoryRouter>
				<Stats />
			</MemoryRouter>,
		);

		const nameEls = await screen.findAllByText("楚河");
		expect(nameEls.length).toBeGreaterThanOrEqual(1);
		expect(screen.queryByText("B站号")).toBeNull();
		expect(screen.queryByText("抖音号")).toBeNull();

		const firstName = nameEls[0];
		if (!firstName) throw new Error("expected group name element");
		await userEvent.click(firstName);
		await waitFor(() => expect(screen.getByText("各账号贡献拆解")).toBeTruthy());
		expect(screen.getByText("B站号")).toBeTruthy();
		expect(screen.getByText("抖音号")).toBeTruthy();
		expect(screen.getByText("dy_222")).toBeTruthy();
	});
});
