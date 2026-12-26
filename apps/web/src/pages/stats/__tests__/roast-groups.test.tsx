// @vitest-environment jsdom

import type { SubscriptionGroup } from "@bilibili-notify/contract";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { resetDraftStore } from "../../../__tests__/draft-store";
import { createTestQueryClient, renderWithQueryClient } from "../../../__tests__/test-query";
import { i18n } from "../../../i18n";
import { useDraftStore } from "../../../store/draft";
import { makeEmptySubscription } from "../../../types/domain";
import { RoastCard } from "../RoastCard";
import { SoloRoastScheduleBox } from "../SoloRoastScheduleBox";

vi.mock("../../../services/api", () => ({
	api: { get: vi.fn(), post: vi.fn(), patch: vi.fn() },
	ApiError: class extends Error {},
}));

import { api } from "../../../services/api";

beforeEach(() => {
	i18n.set({ locale: "zh-CN", voice: "plain" });
	resetDraftStore();
});

afterEach(() => {
	cleanup();
	resetDraftStore();
	vi.clearAllMocks();
});

it("SoloRoastScheduleBox 读取并保存聚合的 roastSchedule", async () => {
	const member = {
		...makeEmptySubscription({ sourceKey: "bilibili", externalId: "1" }),
		subscriptionGroupId: "grp-1",
	};
	const group: SubscriptionGroup = {
		id: "grp-1",
		name: "楚河",
		avatarSubscriptionId: member.id,
		tagIds: [],
		enabled: true,
		overrides: {},
		roastSchedule: {
			enabled: false,
			cron: "0 9 * * 1",
			days: 7,
			targets: [],
			approval: false,
			notifyOnError: true,
		},
	};
	vi.mocked(api.get).mockImplementation(async (url: string) => {
		if (url === "/api/subscriptions") return [member];
		if (url === "/api/subscriptions/groups") return [group];
		if (url === "/api/targets") return [];
		if (url === "/api/connections") return [];
		return { core: { master: {} } };
	});
	vi.mocked(api.patch).mockResolvedValue({
		...group,
		roastSchedule: { ...group.roastSchedule, enabled: true },
	});

	renderWithQueryClient(
		<SoloRoastScheduleBox subscriptionId="grp-1" name="楚河" />,
		createTestQueryClient(),
	);

	const toggle = await screen.findByLabelText(/楚河/);
	fireEvent.click(toggle);
	await waitFor(() => expect(useDraftStore.getState().current).toBeTruthy());
	await act(async () => {
		await useDraftStore.getState().current?.onSave();
	});

	expect(api.patch).toHaveBeenCalledExactlyOnceWith("/api/subscriptions/groups/grp-1", {
		roastSchedule: expect.objectContaining({
			enabled: true,
			cron: "0 9 * * 1",
			days: 7,
		}),
	});
});

it("RoastCard 对多平台聚合使用中性创作者称呼", () => {
	const meta = new Map([
		[
			"grp-1",
			{
				sourceKey: "bilibili",
				nouns: { creatorNoun: "UP 主", postNoun: "动态", label: "B 站" },
				sourceNouns: [
					{
						sourceKey: "bilibili",
						nouns: { creatorNoun: "UP 主", postNoun: "动态", label: "B 站" },
					},
					{ sourceKey: "douyin", nouns: { creatorNoun: "主播", postNoun: "作品", label: "抖音" } },
				],
				name: "楚河",
				color: "#fb7299",
			},
		],
	]);

	renderWithQueryClient(<RoastCard days={7} meta={meta} />, createTestQueryClient());
	expect(screen.getAllByText(/勤奋创作者/).length).toBeGreaterThanOrEqual(1);
	expect(screen.getByText(/这批创作者/)).toBeTruthy();
	expect(screen.queryByText(/UP 主/)).toBeNull();
});
