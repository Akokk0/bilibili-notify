// @vitest-environment jsdom

import type {
	CreatorMemoryDetailResponse,
	CreatorMemoryItemResponse,
	CreatorMemoryListResponse,
} from "@bilibili-notify/contract";
import { makeDefaultGlobalSettings } from "@bilibili-notify/internal";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { i18n } from "../../i18n/index";
import { useDraftStore } from "../../store/draft";
import Ai from "../Ai";

vi.mock("../../services/api", () => ({
	api: {
		get: vi.fn(),
		patch: vi.fn(),
		post: vi.fn(),
		delete: vi.fn(),
	},
	ApiError: class extends Error {},
}));

import { api } from "../../services/api";

function makeViewGlobals(memoryEnabled = false) {
	const g = makeDefaultGlobalSettings();
	g.ai.enabled = true;
	g.ai.memory = { enabled: memoryEnabled };
	return JSON.parse(JSON.stringify(g));
}

const CREATOR_1 = {
	identity: { sourceKey: "bilibili", externalId: "1001" },
	subscriptionId: "s1",
	displayName: "阿绫",
	avatar: "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4.jpg",
	platformLabel: "平台甲",
	identityLabel: "标识 1001",
	memoryEnabled: true,
	prompt: "喜欢聊配乐细节",
	memoryCount: 1,
	recentCommentCount: 1,
	updatedAt: "2026-12-01T10:00:00.000Z",
};

const CREATOR_2 = {
	identity: { sourceKey: "youtube", externalId: "UC-1001" },
	subscriptionId: "s2",
	displayName: "阿绫",
	platformLabel: "平台乙",
	identityLabel: "频道 UC-1001",
	memoryEnabled: false,
	memoryOverride: false,
	memoryCount: 0,
	recentCommentCount: 0,
};

const CREATORS_LIST: CreatorMemoryListResponse = {
	creators: [CREATOR_1, CREATOR_2],
};

const DETAIL_S1: CreatorMemoryDetailResponse = {
	creator: {
		...CREATOR_1,
		memories: [
			{
				id: "m1",
				content: "每周五更新杂谈系列",
				source: "chat",
				createdAt: "2026-11-30T10:00:00.000Z",
				updatedAt: "2026-11-30T10:00:00.000Z",
			},
		],
		recentComments: [
			{
				postId: "p1",
				postSummary: "第一期夜航",
				comment: "开场节奏很稳！",
				url: "https://example.com/p1",
				createdAt: "2026-12-01T08:00:00.000Z",
			},
		],
	},
};

function mount(g = makeViewGlobals(false)) {
	vi.mocked(api.get).mockImplementation(async (path: string) => {
		if (path === "/api/targets") return [];
		if (path === "/api/ai/memories") return structuredClone(CREATORS_LIST);
		if (path === "/api/ai/memories/bilibili/1001") return structuredClone(DETAIL_S1);
		if (path === "/api/ai/memories/youtube/UC-1001") {
			return {
				creator: {
					...CREATOR_2,
					memories: [],
					recentComments: [],
				},
			} satisfies CreatorMemoryDetailResponse;
		}
		return { core: JSON.parse(JSON.stringify(g)) };
	});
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

describe("Ai page — 记忆开关与管理页", () => {
	it("shows global memory toggle in 全局配置 tab (default off) and marks dirty draft when toggled", async () => {
		mount(makeViewGlobals(false));

		const toggle = await screen.findByRole("button", { name: "开启创作者长期记忆" });
		expect(toggle.getAttribute("aria-pressed")).toBe("false");
		expect(document.body.textContent).not.toContain("ChatGPT");

		fireEvent.click(toggle);
		await waitFor(() => {
			expect(
				useDraftStore.getState().current?.diff.some((d) => d.code === "ai.memory.enabled"),
			).toBe(true);
		});

		fireEvent.click(await screen.findByRole("tab", { name: /记忆/ }));
		expect(screen.queryByRole("button", { name: "开启创作者长期记忆" })).toBeNull();
	});

	it("记忆 tab only manages per-creator memories & comments and disambiguates same-name creators", async () => {
		mount(makeViewGlobals(true));
		fireEvent.click(await screen.findByRole("tab", { name: /记忆/ }));

		expect(screen.queryByRole("button", { name: "开启创作者长期记忆" })).toBeNull();
		expect((await screen.findAllByText(/标识 1001/)).length).toBeGreaterThanOrEqual(1);
		expect(screen.getAllByText(/频道 UC-1001/).length).toBeGreaterThanOrEqual(1);
		const avatarImg = await screen.findByRole("img", { name: "阿绫" });
		expect(avatarImg.getAttribute("src")).toBe("/api/images/a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4.jpg");
		expect(await screen.findByText("每周五更新杂谈系列")).toBeTruthy();
		expect(screen.getByText(/第一期夜航/)).toBeTruthy();

		const addRes: CreatorMemoryItemResponse = {
			ok: true,
			item: {
				id: "m2",
				content: "新手工记忆",
				source: "manual",
				createdAt: "2026-12-01T11:00:00.000Z",
				updatedAt: "2026-12-01T11:00:00.000Z",
			},
		};
		vi.mocked(api.post).mockResolvedValueOnce(addRes);

		const input = screen.getByPlaceholderText(/补充一条|添加一条/);
		fireEvent.change(input, { target: { value: "新手工记忆" } });
		fireEvent.click(screen.getByRole("button", { name: /添加记忆/ }));

		await waitFor(() => {
			expect(api.post).toHaveBeenCalledWith("/api/ai/memories/bilibili/1001/items", {
				content: "新手工记忆",
			});
		});

		vi.mocked(api.delete).mockResolvedValueOnce({ ok: true });
		fireEvent.click(screen.getByRole("button", { name: /清空近期点评/ }));
		await waitFor(() => {
			expect(api.delete).toHaveBeenCalledWith("/api/ai/memories/bilibili/1001/comments");
		});
	});
});
