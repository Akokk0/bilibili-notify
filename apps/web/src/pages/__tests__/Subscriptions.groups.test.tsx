// @vitest-environment jsdom

import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { createTestQueryClient, renderWithQueryClient } from "../../__tests__/test-query";
import { i18n } from "../../i18n";
import { makeEmptySubscription, type Subscription } from "../../types/domain";
import { makeSource, makeAi, makeDefaults } from "../rules/__tests__/fixtures";
import Subscriptions from "../Subscriptions";

vi.mock("../../services/api", () => ({
	api: { get: vi.fn(), put: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() },
	ApiError: class ApiError extends Error {},
}));

import { api } from "../../services/api";

const named = (sub: Subscription, name: string): Subscription => ({
	...sub,
	cachedProfile: { name, followers: 0, refreshedAt: "t" },
});

const BILI = named(makeEmptySubscription({ sourceKey: "bilibili", externalId: "111" }), "UP甲");
const EXT = named(makeEmptySubscription({ sourceKey: "douyin", externalId: "Sec-Abc" }), "抖音乙");

beforeEach(() => i18n.set({ locale: "zh-CN", voice: "plain" }));
afterEach(() => {
	cleanup();
	vi.resetAllMocks();
});
function renderPage() {
	renderWithQueryClient(
		<MemoryRouter initialEntries={["/subs"]}>
			<Subscriptions />
		</MemoryRouter>,
		createTestQueryClient(),
	);
}
async function renderGroup(
	withTarget = false,
	second = EXT,
	groupTags: { id: string; name: string }[] = [],
	alsoLive = false,
) {
	const group = {
		name: "楚河",
		id: "group-1",
		tagIds: groupTags.map((t) => t.id),
		avatarSubscriptionId: BILI.id,
		overrides: {},
		enabled: false,
	};
	vi.mocked(api.get).mockImplementation(async (path) => {
		if (path === "/api/subscriptions")
			return [BILI, second].map((s) => ({ ...s, subscriptionGroupId: group.id }));
		if (path === "/api/subscriptions/groups") return [group];
		if (path === "/api/subscriptions/tags") return groupTags;
		if (path === "/api/settings")
			return { core: { defaults: makeDefaults(), ai: makeAi(), timezone: "Asia/Shanghai" } };
		if (path === "/api/connections" && withTarget)
			return [{ id: "conn", platform: "onebot", name: "测试连接" }];
		if (path === "/api/targets" && withTarget)
			return [
				{
					id: "target",
					name: "测试群",
					kind: "session",
					scope: "group",
					address: "123",
					connectionId: "conn",
					enabled: true,
				},
			];
		if (path === "/api/sources" && withTarget)
			return {
				sources: [
					makeSource(),
					makeSource({
						key: "douyin",
						descriptor: {
							label: "抖音",
							supportedFeatures: alsoLive ? ["post", "liveStart"] : ["post"],
							supportedExtras: ["atAllPost"],
						},
					}),
				],
			};
		if (path === "/api/sources") return { sources: [makeSource()] };
		if (path === "/api/problems") return { problems: [] };
		return [];
	});
	renderPage();
	await screen.findByText("楚河");
}

it("列表直接创建聚合时可搜索已有账号，默认不选中成员", async () => {
	vi.mocked(api.get).mockImplementation(async (path) => {
		if (path === "/api/subscriptions") return [BILI, EXT];
		if (path === "/api/sources") return { sources: [makeSource()] };
		if (path === "/api/problems") return { problems: [] };
		return [];
	});
	renderPage();
	await screen.findByText("UP甲");
	fireEvent.click(screen.getByText("创建聚合"));
	const dialog = within(screen.getByRole("dialog"));
	fireEvent.change(dialog.getByPlaceholderText("搜索已有订阅"), {
		target: { value: "Sec-Abc" },
	});
	expect(dialog.queryByText("UP甲")).toBeNull();
	expect(dialog.getByRole<HTMLInputElement>("checkbox", { name: /抖音乙/ }).checked).toBe(false);
	fireEvent.click(dialog.getByText("抖音乙"));
	expect(dialog.getByText("当前头像")).toBeTruthy();
});

it("聚合资料未返回时不把成员展示为可独立操作的卡片", async () => {
	let finish: () => void;
	const result = new Promise<never[]>((resolve) => {
		finish = () => resolve([]);
	});
	vi.mocked(api.get).mockImplementation(async (path) => {
		if (path === "/api/subscriptions") return [{ ...BILI, subscriptionGroupId: "group-1" }, EXT];
		if (path === "/api/subscriptions/groups") return result;
		if (path === "/api/sources") return { sources: [makeSource()] };
		if (path === "/api/problems") return { problems: [] };
		return [];
	});
	renderPage();
	await screen.findByText("抖音乙");
	expect(screen.queryByText("UP甲")).toBeNull();
	await act(() => finish());
	await screen.findByText("暂时无法读取聚合信息。请刷新后重试。");
	expect(screen.queryByText("UP甲")).toBeNull();
});

it("多选创建一个聚合，按成员搜索保留整组，暂停只改总开关", async () => {
	let group: Record<string, unknown> | undefined;
	const entries = [BILI, EXT];
	vi.mocked(api.get).mockImplementation(async (path) => {
		if (path === "/api/subscriptions")
			return entries.map((s) => (group ? { ...s, subscriptionGroupId: group.id } : s));
		if (path === "/api/subscriptions/groups") return group ? [group] : [];
		if (path === "/api/sources") return { sources: [makeSource()] };
		if (path === "/api/problems") return { problems: [] };
		return [];
	});
	vi.mocked(api.post).mockImplementation(async (_path, body) => {
		const { memberIds, ...data } = body as Record<string, unknown>;
		expect(memberIds).toEqual(entries.map((s) => s.id));
		group = data;
		return data;
	});
	vi.mocked(api.patch).mockImplementation(async (_path, body) => {
		group = { ...group, ...(body as object) };
		return group;
	});
	renderPage();
	await screen.findByText("UP甲");
	fireEvent.click(screen.getByText("全选当前结果"));
	fireEvent.click(screen.getByText("创建聚合"));
	fireEvent.change(screen.getByPlaceholderText("聚合名称"), { target: { value: "楚河" } });
	fireEvent.click(screen.getByText("保存更改"));
	await screen.findByText("楚河");
	expect(api.post).toHaveBeenCalledWith(
		"/api/subscriptions/groups",
		expect.objectContaining({ name: "楚河", enabled: true, avatarSubscriptionId: BILI.id }),
	);
	expect(screen.queryByText("UP甲")).toBeNull();
	fireEvent.change(screen.getByPlaceholderText("搜索订阅的名字或 id…"), {
		target: { value: "Sec-Abc" },
	});
	expect(screen.getByText("楚河")).toBeTruthy();
	expect(screen.getByText("抖音乙")).toBeTruthy();
	expect(screen.getByText("UP甲")).toBeTruthy();
	fireEvent.click(screen.getByLabelText("楚河 总开关"));
	await screen.findByText("聚合已暂停，成员开关已保留。");
	expect(api.patch).toHaveBeenCalledExactlyOnceWith("/api/subscriptions/groups/" + group?.id, {
		enabled: false,
	});
});

it("标签管理按整张卡计数，聚合独用的标签会列入删除影响", async () => {
	await renderGroup(false, EXT, [{ id: "a", name: "赛事" }]);
	fireEvent.click(screen.getByRole("button", { name: "管理标签" }));
	const dialog = within(screen.getByRole("dialog"));
	expect(dialog.getByText("1 项订阅")).toBeTruthy();
	fireEvent.click(dialog.getByRole("button", { name: "删除 赛事" }));
	expect(dialog.getByText(/1 项订阅正在使用/)).toBeTruthy();
});
it("聚合没有标签时能新建第一枚，选中后只随聚合保存归属", async () => {
	await renderGroup();
	vi.mocked(api.put).mockImplementation(async (_path, data) => data);
	fireEvent.click(screen.getByRole("button", { name: "管理聚合" }));
	fireEvent.click(screen.getByRole("button", { name: "编辑标签" }));
	fireEvent.change(screen.getByPlaceholderText("新建标签名"), { target: { value: "直播" } });
	const picker = within(
		screen.getByPlaceholderText("新建标签名").closest("[role=dialog]") as HTMLElement,
	);
	fireEvent.click(picker.getByRole("button", { name: "添加" }));
	await picker.findByRole("checkbox", { name: "直播" });
	fireEvent.click(picker.getByRole("button", { name: "确定" }));
	expect(api.patch).not.toHaveBeenCalled();
	fireEvent.click(screen.getByRole("button", { name: "保存更改" }));
	const added = vi.mocked(api.put).mock.calls[0]?.[1] as Array<{ id: string }>;
	await waitFor(() =>
		expect(api.patch).toHaveBeenCalledWith("/api/subscriptions/groups/group-1", {
			tagIds: [added[0]?.id],
		}),
	);
});
it("用公开账号搜索时保留整个聚合及警示，成员和目标页都显示该账号", async () => {
	await renderGroup(true, {
		...EXT,
		cachedProfile: { name: "抖音乙", refreshedAt: "t", displayId: "show-206", followers: 0 },
		problems: [
			{
				reporter: "douyin",
				code: "live",
				message: "正在轮询",
				warning: true,
				since: "2026-12-21T00:00:00Z",
			},
		],
	});
	fireEvent.change(screen.getByPlaceholderText("搜索订阅的名字或 id…"), {
		target: { value: "SHOW-206" },
	});
	expect(screen.getByText("UP甲")).toBeTruthy();
	expect(screen.getByText("正在轮询")).toBeTruthy();
	fireEvent.click(screen.getByText("管理聚合"));
	const d = within(screen.getByRole("dialog"));
	expect(d.getByRole("checkbox", { name: /抖音乙.*show-206/ })).toBeTruthy();
	fireEvent.click(d.getByText("推送目标"));
	expect(d.getAllByText(/抖音.*show-206/)).toHaveLength(2);
});
it("聚合卡提供当前聚合的推送历史入口", async () => {
	await renderGroup();
	expect(screen.getByRole("link", { name: "推送历史" }).getAttribute("href")).toBe(
		"/history?subscriptionGroupId=group-1",
	);
});
it("已接收全部内容但单独开启 @全体的成员，重新管理时仍显示自定义并可恢复跟随", async () => {
	const member = structuredClone(EXT);
	for (const list of Object.values(member.routing)) list.push("target");
	member.extraTargets.atAllPost.target = true;
	await renderGroup(true, member);
	fireEvent.click(screen.getByText("管理聚合"));
	const d = within(screen.getByRole("dialog"));
	fireEvent.click(d.getByText("推送目标"));
	expect(d.getByLabelText(/@全体 · 测试群/)).toBeTruthy();
	fireEvent.click(d.getByLabelText("自定义 抖音乙 的推送内容"));
	fireEvent.click(d.getByText("保存更改"));
	await waitFor(() =>
		expect(api.patch).toHaveBeenCalledWith("/api/subscriptions/groups/group-1", {
			deliveries: [
				{
					id: member.id,
					before: { routing: member.routing, extraTargets: member.extraTargets },
					after: { routing: member.routing, extraTargets: EXT.extraTargets },
				},
			],
		}),
	);
});

it("按目标分别选择成员和内容，取消成员不影响另一位，切换页签保留选择", async () => {
	await renderGroup(true);
	fireEvent.click(screen.getByText("管理聚合"));
	const d = within(screen.getByRole("dialog"));
	fireEvent.click(d.getByText("推送目标"));
	fireEvent.click(d.getByText("添加到全部成员"));
	fireEvent.click(d.getByLabelText("移除 UP甲 的目标"));
	fireEvent.click(d.getByLabelText("自定义 抖音乙 的推送内容"));
	expect(d.queryByText("开播")).toBeNull();
	fireEvent.click(d.getByLabelText(/@全体 · 测试群/));
	fireEvent.click(d.getByText("成员"));
	fireEvent.click(d.getByText("保存更改"));
	await waitFor(() =>
		expect(api.patch).toHaveBeenCalledWith("/api/subscriptions/groups/group-1", {
			deliveries: [
				{
					id: EXT.id,
					before: { routing: EXT.routing, extraTargets: EXT.extraTargets },
					after: expect.objectContaining({
						routing: expect.objectContaining({ post: ["target"] }),
						extraTargets: expect.objectContaining({ atAllPost: { target: true } }),
					}),
				},
			],
		}),
	);
});

it("直播能力不同的成员在同一规则页分别标明可用事件", async () => {
	await renderGroup(true, EXT, [], true);
	fireEvent.click(screen.getByText("管理聚合"));
	const d = within(screen.getByRole("dialog"));
	fireEvent.click(d.getByText("高级规则"));
	await d.findByText("作品过滤覆盖");
	fireEvent.click(d.getByRole("combobox"));
	fireEvent.click(screen.getByText("直播消息"));
	const applies = d.getByText(/适用于.*UP甲.*抖音乙/);
	expect(applies.textContent).toContain("UP甲 (开播 / 直播中 / 下播)");
	expect(applies.textContent).toContain("抖音乙 (开播)");
});

it("聚合高级规则标出适用成员，跨页签编辑只保存聚合覆盖", async () => {
	await renderGroup(true);
	fireEvent.click(screen.getByText("管理聚合"));
	const d = within(screen.getByRole("dialog"));
	fireEvent.click(d.getByText("高级规则"));
	await d.findByText("作品过滤覆盖");
	expect(d.getByText(/适用于.*UP甲.*抖音乙/)).toBeTruthy();
	fireEvent.click(d.getByRole("button", { name: /覆盖.*作品过滤/ }));
	fireEvent.click(d.getByRole("combobox"));
	expect(screen.queryByRole("option", { name: "特别关注弹幕" })).toBeNull();
	fireEvent.click(screen.getByText("直播消息"));
	expect(d.getByText(/适用于.*UP甲/).textContent).not.toContain("抖音乙");
	fireEvent.click(d.getByText("成员"));
	fireEvent.click(d.getByText("保存更改"));
	await waitFor(() =>
		expect(api.patch).toHaveBeenCalledExactlyOnceWith("/api/subscriptions/groups/group-1", {
			overrides: { filters: expect.objectContaining({ blockReposts: false }) },
		}),
	);
});

it("移出头像成员时重选头像，保存失败可重试，未编辑的字段不回写", async () => {
	await renderGroup();
	vi.mocked(api.patch).mockRejectedValueOnce(new Error("归属已改变"));
	fireEvent.click(screen.getByText("管理聚合"));
	const dialog = within(screen.getByRole("dialog"));
	fireEvent.click(dialog.getByText("UP甲"));
	fireEvent.click(dialog.getByText("保存更改"));
	await dialog.findByText("归属已改变");
	expect(api.patch).toHaveBeenCalledWith("/api/subscriptions/groups/group-1", {
		memberIds: [EXT.id],
		avatarSubscriptionId: EXT.id,
	});
	expect(dialog.getByRole<HTMLInputElement>("checkbox", { name: /UP甲/ }).checked).toBe(false);
	fireEvent.click(dialog.getByText("保存更改"));
	await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});

it("移出最后一名成员需确认解散，取消不写盘，解散只删除聚合", async () => {
	await renderGroup();
	fireEvent.click(screen.getByText("管理聚合"));
	const dialog = within(screen.getByRole("dialog"));
	fireEvent.click(dialog.getByText("UP甲"));
	fireEvent.click(dialog.getByText("抖音乙"));
	fireEvent.click(dialog.getByText("解散聚合"));
	expect(api.delete).not.toHaveBeenCalled();
	const confirm = () => {
		const last = screen.getAllByRole("dialog").at(-1);
		if (!last) throw new Error("缺少确认对话框");
		return within(last);
	};
	fireEvent.click(confirm().getByText("取消"));
	expect(api.delete).not.toHaveBeenCalled();
	fireEvent.click(dialog.getByText("解散聚合"));
	fireEvent.click(confirm().getByRole("button", { name: "解散聚合" }));
	await waitFor(() =>
		expect(api.delete).toHaveBeenCalledExactlyOnceWith("/api/subscriptions/groups/group-1"),
	);
});

it("批量退订整组时明确列出聚合名称，确认信息随成员请求提交", async () => {
	await renderGroup();
	fireEvent.click(screen.getByText("全选当前结果"));
	fireEvent.click(screen.getByText("批量删除"));
	expect(screen.getByText(/聚合也会删除。楚河/)).toBeTruthy();
	expect(api.delete).not.toHaveBeenCalled();
	fireEvent.click(screen.getByText("确认删除"));
	await waitFor(() => expect(api.delete).toHaveBeenCalledTimes(2));
	for (const s of [BILI, EXT])
		expect(api.delete).toHaveBeenCalledWith(
			"/api/subscriptions/" + s.id + "?confirmSubscriptionGroupId=group-1",
		);
});
