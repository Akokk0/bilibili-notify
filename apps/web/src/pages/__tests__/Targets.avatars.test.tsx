// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { snapshotFor } from "../../__tests__/platform-snapshot";
import { PlatformMetaRoot } from "../../components/platform-meta";
import { i18n } from "../../i18n";
import {
	builtinAdapters,
	builtinCandidatesResponse,
} from "../../types/__tests__/connection-fixtures";
import Targets from "../Targets";

vi.mock("../../services/api", () => ({
	api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() },
	ApiError: class extends Error {},
}));

import { api } from "../../services/api";

const CONNECTION_ID = "11111111-1111-4111-8111-111111111111";
const GROUP_ID = "22222222-2222-4222-8222-222222222222";
const PRIVATE_ID = "33333333-3333-4333-8333-333333333333";
const DISABLED_ID = "44444444-4444-4444-8444-444444444444";
const AVATAR_REF = `${"a".repeat(64)}.png`;

const qqConnection = {
	id: CONNECTION_ID,
	name: "恶魔兔",
	adapterKey: "qq-official",
	platform: "qq-official",
	platformSnapshot: snapshotFor("qq-official"),
	enabled: true,
	settings: { appId: "app", appSecret: { masked: "***" }, botType: "public", sandbox: false },
};
const webhookConnection = {
	id: CONNECTION_ID,
	name: "飞书机器人",
	adapterKey: "webhook",
	platform: "feishu",
	platformSnapshot: snapshotFor("feishu"),
	enabled: true,
	settings: { url: "https://open.feishu.cn/open-apis/bot/v2/hook/123" },
};

const group = {
	id: GROUP_ID,
	name: "群甲",
	connectionId: CONNECTION_ID,
	kind: "session",
	scope: "group",
	address: "GROUP1",
	enabled: true,
};
const personal = { ...group, id: PRIVATE_ID, name: "狗修金", scope: "private", address: "USER1" };
const disabled = { ...group, id: DISABLED_ID, name: "停用群", scope: "group", enabled: false };
const endpointTarget = {
	id: GROUP_ID,
	name: "飞书群",
	connectionId: CONNECTION_ID,
	kind: "endpoint",
	managedBy: "connection",
	enabled: true,
};

beforeEach(() => {
	i18n.set({ locale: "zh-CN", voice: "plain" });
});

afterEach(() => {
	cleanup();
	vi.clearAllMocks();
});

function renderPage() {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	render(
		<QueryClientProvider client={client}>
			<PlatformMetaRoot>
				<Targets />
			</PlatformMetaRoot>
		</QueryClientProvider>,
	);
}

it("有图库头像时显示 /api/images/<ref>，无头像或停用时不显示头像只写文字且停用不发起请求", async () => {
	vi.mocked(api.get).mockImplementation(async (url) => {
		if (url === "/api/adapters")
			return {
				adapters: builtinAdapters.map((entry) => ({
					...entry,
					has: { ...entry.has, fetchDestinationAvatar: entry.key === "qq-official" },
				})),
			};
		const candidates = builtinCandidatesResponse(url);
		if (candidates) return candidates;
		if (url === "/api/connections") return [qqConnection];
		if (url === "/api/targets") return [group, personal, disabled];
		if (url === "/api/connections/capabilities") return {};
		if (url === `/api/targets/${PRIVATE_ID}/avatar`) return { avatar: AVATAR_REF };
		if (url === `/api/targets/${GROUP_ID}/avatar`) return {};
		return [];
	});

	renderPage();

	const privateCard = await screen.findByRole("article", { name: "狗修金" });
	const groupCard = screen.getByRole("article", { name: "群甲" });
	const disabledCard = screen.getByRole("article", { name: "停用群" });

	await waitFor(() => {
		const img = privateCard.querySelector(`[data-bn="avatar"] img`);
		expect(img?.getAttribute("src")).toBe(`/api/images/${AVATAR_REF}`);
	});

	expect(within(groupCard).getByText("群甲")).toBeTruthy();
	expect(groupCard.querySelector(`[data-bn="avatar"]`)).toBeNull();
	expect(groupCard.querySelector(`img[src^="/api/images/"]`)).toBeNull();

	expect(within(disabledCard).getByText("停用群")).toBeTruthy();
	expect(disabledCard.querySelector(`[data-bn="avatar"]`)).toBeNull();
	expect(vi.mocked(api.get).mock.calls.map(([path]) => path)).not.toContain(
		`/api/targets/${DISABLED_ID}/avatar`,
	);
});

it("不支持抓取目标头像的适配器不请求 /avatar，不显示头像只写文字", async () => {
	vi.mocked(api.get).mockImplementation(async (url) => {
		if (url === "/api/adapters")
			return {
				adapters: builtinAdapters.map((entry) => ({
					...entry,
					has: { ...entry.has, fetchDestinationAvatar: false },
				})),
			};
		const candidates = builtinCandidatesResponse(url);
		if (candidates) return candidates;
		if (url === "/api/connections") return [webhookConnection];
		if (url === "/api/targets") return [endpointTarget];
		if (url === "/api/connections/capabilities") return {};
		return [];
	});

	renderPage();

	const endpointCard = await screen.findByRole("article", { name: "飞书群" });
	expect(within(endpointCard).getByText("飞书群")).toBeTruthy();
	expect(endpointCard.querySelector(`[data-bn="avatar"]`)).toBeNull();
	expect(vi.mocked(api.get).mock.calls.some(([path]) => path.endsWith("/avatar"))).toBe(false);
});
