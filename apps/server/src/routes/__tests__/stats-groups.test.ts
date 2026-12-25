import {
	DEFAULT_ROAST_SCHEDULE,
	makeDefaultGlobalSettings,
	makeEmptySubscription,
	type SubscriptionGroup,
} from "@bilibili-notify/internal";
import { describe, expect, it, vi } from "vite-plus/test";
import { createCreatorStatsReader } from "../../ai/creator-stats.js";
import { createStatsOverview } from "../stats.js";
import type { RouteDeps } from "../types.js";

describe("stats overview — 聚合订阅合并", () => {
	function makeDeps(initial: {
		groups: SubscriptionGroup[];
		liveIds?: string[];
		fansBySub?: Record<string, number>;
		samplesBySub?: Record<string, { sampledAt: string; followers: number }[]>;
		postsBySub?: Record<string, { id: string; hasVideo: boolean; publishedAt: string }[]>;
		sessionsBySub?: Record<
			string,
			{ startedAt: string; endedAt?: string; current?: boolean; peakTotalViewers?: number }[]
		>;
		recordingBySub?: Record<
			string,
			{ kind: "posts" | "live" | "followers"; startedAt: string; endedAt: string }[]
		>;
	}) {
		const globals = makeDefaultGlobalSettings();
		const m1 = {
			...makeEmptySubscription({
				id: "m1",
				identity: { sourceKey: "bilibili", externalId: "111" },
			}),
			subscriptionGroupId: "g1",
		};
		const m2 = {
			...makeEmptySubscription({ id: "m2", identity: { sourceKey: "douyin", externalId: "d222" } }),
			subscriptionGroupId: "g1",
		};
		const solo = makeEmptySubscription({
			id: "solo",
			identity: { sourceKey: "bilibili", externalId: "333" },
		});
		const state = {
			groups: initial.groups,
			subs: [m1, solo, m2],
			liveIds: new Set(initial.liveIds ?? []),
		};
		const listPosts = vi.fn(async (key: string) => initial.postsBySub?.[key] ?? []);
		const deps = {
			store: {
				getSubscriptions: () => state.subs,
				getSubscriptionGroups: () => state.groups,
				getGlobals: () => ({ ...globals, stats: { enabled: true } }),
			},
			runtime: {
				sourceRegistry: { get: () => undefined },
				videoViewsStore: { listSamplesSince: async () => [] },
				videoViewsRefresh: null,
				pipeline: {
					liveSession: (id: string) => (state.liveIds.has(id) ? { subscriptionId: id } : undefined),
				},
				fansStore: {
					listSamplesSince: async (key: string) => initial.samplesBySub?.[key] ?? [],
					findNearestBefore: async () => undefined,
				},
				statsStore: {
					listPosts,
					listLiveSessions: async (key: string) => initial.sessionsBySub?.[key] ?? [],
					listRecording: async (key: string) => initial.recordingBySub?.[key] ?? [],
					listRecentPosts: async () => [],
				},
				subscriptionStateStore: {
					get: (id: string) => {
						const followers = initial.fansBySub?.[id];
						return followers === undefined
							? undefined
							: { cachedProfile: { name: id, followers, refreshedAt: new Date().toISOString() } };
					},
				},
				serviceCtx: { logger: { debug() {}, info() {}, warn() {}, error() {} } },
			},
		} as unknown as Pick<RouteDeps, "runtime" | "store">;
		return { deps, state, listPosts };
	}

	it("将同一聚合的成员合并为 1 行并保留 members、逐成员判定在播时长", async () => {
		const now = new Date();
		const hourAgo = new Date(now.getTime() - 3_600_000).toISOString();
		const twoHoursAgo = new Date(now.getTime() - 7_200_000).toISOString();
		const group: SubscriptionGroup = {
			id: "g1",
			name: "楚河",
			avatarSubscriptionId: "m2",
			enabled: true,
			tagIds: [],
			overrides: {},
			roastSchedule: structuredClone(DEFAULT_ROAST_SCHEDULE),
		};
		const { deps, state, listPosts } = makeDeps({
			groups: [group],
			liveIds: ["m1"],
			fansBySub: { m1: 1000, m2: 2000, solo: 500 },
			samplesBySub: {
				m1: [{ sampledAt: now.toISOString(), followers: 1000 }],
				m2: [],
			},
			sessionsBySub: {
				// m1 is truly live -> ~1h counted; m2 has a dangling current session -> NOT counted because m2 is offline
				m1: [{ startedAt: hourAgo, current: true, peakTotalViewers: 300 }],
				m2: [{ startedAt: twoHoursAgo, current: true, peakTotalViewers: 100 }],
			},
			recordingBySub: {
				m1: [{ kind: "live", startedAt: twoHoursAgo, endedAt: now.toISOString() }],
				m2: [{ kind: "live", startedAt: twoHoursAgo, endedAt: now.toISOString() }],
			},
		});
		const overview = createStatsOverview(deps);
		const res = await overview(7, 0, "day");
		expect(res.rows.map((r) => r.subscriptionId)).toEqual(["g1", "solo"]);
		const gRow = res.rows[0];
		if (!gRow) throw new Error("expected grouped stats row");
		expect(gRow.subscriptionGroupId).toBe("g1");
		expect(gRow.identity).toEqual({ sourceKey: "douyin", externalId: "d222" });
		expect(gRow.followers).toBe(3000);
		expect(gRow.live).toBe(true);
		expect(gRow.liveSessions).toBe(2);
		expect(gRow.liveTimedSessions).toBe(1);
		expect(gRow.liveHours).toBeGreaterThan(0.9);
		expect(gRow.liveHours).toBeLessThan(1.2);
		expect(gRow.avgViewers).toBe(200);
		expect(gRow.members?.map((m) => m.subscriptionId)).toEqual(["m1", "m2"]);
		expect(res.followersTrend?.rows.map((r) => r.subscriptionId)).toEqual(["g1", "solo"]);

		// CreatorStatsReader finds unified group row by both group id and member id
		const reader = createCreatorStatsReader({
			store: { listRecentPosts: async () => [] },
			isEnabled: () => true,
			timezone: () => "UTC",
			overview,
		});
		expect((await reader.statsRow("g1", 7))?.followers).toBe(3000);
		expect((await reader.statsRow("m1", 7))?.followers).toBe(3000);

		// Cache busts when group metadata/avatar changes
		const callsBefore = listPosts.mock.calls.length;
		state.groups = [{ ...group, avatarSubscriptionId: "m1" }];
		const res2 = await overview(7, 0, "day");
		expect(listPosts.mock.calls.length).toBeGreaterThan(callsBefore);
		expect(res2.rows[0]?.identity).toEqual({ sourceKey: "bilibili", externalId: "111" });
	});
});
