// @vitest-environment jsdom

import { screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { createTestQueryClient, renderWithQueryClient } from "../../../__tests__/test-query";
import { i18n } from "../../../i18n";
import { MemorySettings } from "../MemorySettings";

const mocks = vi.hoisted(() => ({
	listCreatorMemories: vi.fn(),
	getCreatorMemory: vi.fn(),
}));

vi.mock("../../../services/creatorMemory", () => ({
	CREATOR_MEMORIES_KEY: ["ai", "memories"],
	listCreatorMemories: mocks.listCreatorMemories,
	getCreatorMemory: mocks.getCreatorMemory,
	addCreatorMemoryItem: vi.fn(),
	updateCreatorMemoryItem: vi.fn(),
	deleteCreatorMemoryItem: vi.fn(),
	deleteCreatorRecentComment: vi.fn(),
	clearCreatorRecentComments: vi.fn(),
}));

describe("MemorySettings", () => {
	beforeEach(() => {
		i18n.set({ locale: "zh-CN", voice: "plain" });
		mocks.listCreatorMemories.mockReset();
		mocks.getCreatorMemory.mockReset();
	});

	it("renders distinct origin pills for comment, chat, and manual memories", async () => {
		const identity = { sourceKey: "bilibili", externalId: "12345" };
		mocks.listCreatorMemories.mockResolvedValue({
			creators: [
				{
					identity,
					name: "阿绫",
					platformLabel: "B站",
					identityLabel: "UID 12345",
					subscribed: true,
					memoryEnabled: true,
					memoryCount: 3,
					recentCommentCount: 0,
				},
			],
		});
		mocks.getCreatorMemory.mockResolvedValue({
			creator: {
				identity,
				name: "阿绫",
				platformLabel: "B站",
				identityLabel: "UID 12345",
				subscribed: true,
				memoryEnabled: true,
				memories: [
					{
						id: "m1",
						content: "点评自动提炼的记忆",
						source: "comment",
						createdAt: "2026-12-04T10:00:00.000Z",
						updatedAt: "2026-12-04T10:00:00.000Z",
					},
					{
						id: "m2",
						content: "对话记录里的记忆",
						source: "chat",
						createdAt: "2026-12-04T10:00:00.000Z",
						updatedAt: "2026-12-04T10:00:00.000Z",
					},
					{
						id: "m3",
						content: "手工添加的记忆",
						source: "manual",
						createdAt: "2026-12-04T10:00:00.000Z",
						updatedAt: "2026-12-04T10:00:00.000Z",
					},
				],
				recentComments: [],
			},
		});

		const qc = createTestQueryClient();
		renderWithQueryClient(
			<MemoryRouter>
				<MemorySettings />
			</MemoryRouter>,
			qc,
		);

		expect(await screen.findByText("点评自动提炼的记忆")).toBeTruthy();
		expect(screen.getByText("点评记忆")).toBeTruthy();
		expect(screen.getByText("对话记录")).toBeTruthy();
		expect(screen.getByText("手工编辑")).toBeTruthy();
		qc.clear();
	});

	it("renders at most 5 recent comments with active newest 2 and faded archived 3", async () => {
		const identity = { sourceKey: "bilibili", externalId: "12345" };
		const recentComments = Array.from({ length: 6 }, (_, i) => ({
			postId: `p${i + 1}`,
			postSummary: `动态摘要 ${i + 1}`,
			comment: `点评正文 ${i + 1}`,
			url: `https://example.com/p${i + 1}`,
			createdAt: `2026-12-0${9 - i}T10:00:00.000Z`,
		}));
		mocks.listCreatorMemories.mockResolvedValue({
			creators: [
				{
					identity,
					displayName: "Asaki大人",
					platformLabel: "B 站",
					identityLabel: "UID 12345",
					subscriptionId: "sub-1",
					memoryEnabled: true,
					memoryCount: 0,
					recentCommentCount: 6,
				},
			],
		});
		mocks.getCreatorMemory.mockResolvedValue({
			creator: {
				identity,
				displayName: "Asaki大人",
				platformLabel: "B 站",
				identityLabel: "UID 12345",
				subscriptionId: "sub-1",
				memoryEnabled: true,
				memories: [],
				recentComments,
			},
		});

		const qc = createTestQueryClient();
		const { container } = renderWithQueryClient(
			<MemoryRouter>
				<MemorySettings />
			</MemoryRouter>,
			qc,
		);

		expect(await screen.findByText("点评正文 1")).toBeTruthy();
		expect(screen.getByText("点评正文 5")).toBeTruthy();
		expect(screen.queryByText("点评正文 6")).toBeNull();
		expect(screen.getByText("仅前 2 条参与下次点评")).toBeTruthy();

		const activeCards = container.querySelectorAll('[data-recent-window="active"]');
		const archivedCards = container.querySelectorAll('[data-recent-window="archived"]');
		expect(activeCards).toHaveLength(2);
		expect(archivedCards).toHaveLength(3);
		expect(screen.getAllByText("不参与下次点评")).toHaveLength(3);
		qc.clear();
	});

	it("renders a subscription group memory entry without the orphan badge", async () => {
		const identity = { sourceKey: "__group", externalId: "grp-1" };
		mocks.listCreatorMemories.mockResolvedValue({
			creators: [
				{
					identity,
					subscriptionGroupId: "grp-1",
					displayName: "楚河聚合",
					platformLabel: "B 站 / 抖音",
					identityLabel: "2 个账号",
					memoryEnabled: true,
					memoryCount: 1,
					recentCommentCount: 0,
				},
			],
		});
		mocks.getCreatorMemory.mockResolvedValue({
			creator: {
				identity,
				subscriptionGroupId: "grp-1",
				displayName: "楚河聚合",
				platformLabel: "B 站 / 抖音",
				identityLabel: "2 个账号",
				memoryEnabled: true,
				memories: [
					{
						id: "gm1",
						content: "聚合共享记忆",
						source: "manual",
						createdAt: "2026-12-04T10:00:00.000Z",
						updatedAt: "2026-12-04T10:00:00.000Z",
					},
				],
				recentComments: [],
			},
		});

		const qc = createTestQueryClient();
		renderWithQueryClient(
			<MemoryRouter>
				<MemorySettings />
			</MemoryRouter>,
			qc,
		);

		expect(await screen.findByText("聚合共享记忆")).toBeTruthy();
		expect(screen.queryByText("已取消订阅")).toBeNull();
		qc.clear();
	});
});
