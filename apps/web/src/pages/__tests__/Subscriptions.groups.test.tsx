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

it("创建聚合只保留一步且无顶部页签，默认头像不用聚字，可搜索已有账号并使用此名称/头像", async () => {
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
	expect(dialog.queryByRole("button", { name: "推送目标" })).toBeNull();
	expect(dialog.queryByRole("button", { name: "高级规则" })).toBeNull();
	expect(dialog.queryByText("聚")).toBeNull();
	expect(dialog.getByRole("button", { name: "创建聚合" })).toBeTruthy();
	fireEvent.change(dialog.getByPlaceholderText("搜索已有订阅"), {
		target: { value: "Sec-Abc" },
	});
	expect(dialog.queryByText("UP甲")).toBeNull();
	expect(dialog.getByRole<HTMLInputElement>("checkbox", { name: /抖音乙/ }).checked).toBe(false);
	fireEvent.click(dialog.getByText("抖音乙"));
	expect(dialog.getByText("当前头像")).toBeTruthy();
	fireEvent.click(dialog.getByRole("button", { name: "使用此名称" }));
	expect((dialog.getByLabelText("聚合名称") as HTMLInputElement).value).toBe("抖音乙");
	expect(dialog.getByRole("button", { name: "当前名称" })).toBeTruthy();
	expect(dialog.getByRole<HTMLInputElement>("checkbox", { name: /抖音乙/ }).checked).toBe(true);
});

it("创建聚合时添加新账号后走草稿两步：取消不落盘，完成才原子提交 newMembers 与 deliveries", async () => {
	vi.mocked(api.get).mockImplementation(async (path) => {
		if (path === "/api/subscriptions") return [BILI];
		if (path === "/api/sources") return { sources: [makeSource()] };
		if (path === "/api/sources/bilibili/creators?q=999") {
			return {
				candidates: [{ externalId: "999", name: "新人UP", followers: 100 }],
			};
		}
		if (path === "/api/targets") {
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
		}
		if (path === "/api/connections") return [{ id: "conn", platform: "onebot", name: "测试连接" }];
		if (path === "/api/problems") return { problems: [] };
		return [];
	});
	vi.mocked(api.post).mockImplementation(async (_path, body) => body);
	renderPage();
	await screen.findByText("UP甲");

	// 分支 A：进第二步后取消并丢弃 → 一次 api.post 都不发，不残留普通订阅
	fireEvent.click(screen.getByText("创建聚合"));
	let dialog = within(screen.getByRole("dialog"));
	fireEvent.change(dialog.getByLabelText("聚合名称"), { target: { value: "组合" } });
	fireEvent.click(dialog.getByRole("button", { name: "从来源添加账号" }));
	let lookup = within(screen.getAllByRole("dialog").at(-1) as HTMLElement);
	fireEvent.change(lookup.getByPlaceholderText(/搜索/), { target: { value: "999" } });
	fireEvent.click(lookup.getByRole("button", { name: "搜索" }));
	fireEvent.click(await lookup.findByText("新人UP"));
	fireEvent.click(dialog.getByRole("button", { name: "下一步：配置目标" }));
	expect(api.post).not.toHaveBeenCalled();
	expect(dialog.queryByRole("button", { name: "解散聚合" })).toBeNull();
	expect(dialog.getByRole("button", { name: "上一步" })).toBeTruthy();
	await dialog.findByText("尚未为该聚合添加推送目标。");
	fireEvent.click(dialog.getByRole("button", { name: "取消" }));
	fireEvent.click(
		within(screen.getAllByRole("dialog").at(-1) as HTMLElement).getByRole("button", {
			name: "丢弃",
		}),
	);
	await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
	expect(api.post).not.toHaveBeenCalled();

	// 分支 B：重新添加后配置目标与订阅项，点「创建聚合」一次性原子提交
	fireEvent.click(screen.getByText("创建聚合"));
	dialog = within(screen.getByRole("dialog"));
	fireEvent.change(dialog.getByLabelText("聚合名称"), { target: { value: "组合" } });
	fireEvent.click(dialog.getByRole("button", { name: "从来源添加账号" }));
	lookup = within(screen.getAllByRole("dialog").at(-1) as HTMLElement);
	fireEvent.change(lookup.getByPlaceholderText(/搜索/), { target: { value: "999" } });
	fireEvent.click(lookup.getByRole("button", { name: "搜索" }));
	fireEvent.click(await lookup.findByText("新人UP"));
	fireEvent.click(dialog.getByRole("button", { name: "下一步：配置目标" }));
	expect(api.post).not.toHaveBeenCalled();
	fireEvent.click(dialog.getByRole("button", { name: /添加推送目标/ }));
	fireEvent.click(dialog.getByRole("button", { name: /测试群/ }));
	fireEvent.click(dialog.getByRole("button", { name: "编辑订阅项" }));
	fireEvent.click(dialog.getByLabelText("开播 · 新人UP"));
	fireEvent.click(dialog.getByRole("button", { name: "创建聚合" }));
	await waitFor(() => expect(api.post).toHaveBeenCalledOnce());
	expect(api.post).toHaveBeenCalledWith(
		"/api/subscriptions/groups",
		expect.objectContaining({
			name: "组合",
			newMembers: [
				expect.objectContaining({
					identity: { sourceKey: "bilibili", externalId: "999" },
				}),
			],
			deliveries: [
				expect.objectContaining({
					after: expect.objectContaining({
						routing: expect.objectContaining({ post: ["target"] }),
						features: { liveStart: false },
					}),
				}),
			],
		}),
	);
});

it("在来源搜索子弹窗按 Esc 只关闭子弹窗，不关闭外层创建聚合弹窗", async () => {
	vi.mocked(api.get).mockImplementation(async (path) => {
		if (path === "/api/subscriptions") return [BILI];
		if (path === "/api/sources") return { sources: [makeSource()] };
		if (path === "/api/problems") return { problems: [] };
		return [];
	});
	renderPage();
	await screen.findByText("UP甲");
	fireEvent.click(screen.getByText("创建聚合"));
	fireEvent.change(screen.getByLabelText("聚合名称"), { target: { value: "保留名称" } });
	fireEvent.click(screen.getByRole("button", { name: "从来源添加账号" }));
	expect(screen.getAllByRole("dialog")).toHaveLength(2);
	fireEvent.keyDown(window, { key: "Escape" });
	await waitFor(() => expect(screen.getAllByRole("dialog")).toHaveLength(1));
	expect((screen.getByLabelText("聚合名称") as HTMLInputElement).value).toBe("保留名称");
});

it("管理聚合有未保存修改时关闭弹丢弃确认，取消继续编辑", async () => {
	await renderGroup();
	fireEvent.click(screen.getByText("楚河"));
	fireEvent.change(screen.getByLabelText("聚合名称"), { target: { value: "改过名" } });
	fireEvent.click(screen.getByRole("button", { name: "取消" }));
	const confirm = within(screen.getAllByRole("dialog").at(-1) as HTMLElement);
	expect(confirm.getByText("丢弃未保存的修改?")).toBeTruthy();
	fireEvent.click(confirm.getByRole("button", { name: "继续编辑" }));
	expect((screen.getByLabelText("聚合名称") as HTMLInputElement).value).toBe("改过名");
	fireEvent.click(screen.getByRole("button", { name: "取消" }));
	fireEvent.click(
		within(screen.getAllByRole("dialog").at(-1) as HTMLElement).getByRole("button", {
			name: "丢弃",
		}),
	);
	await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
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
	await act(async () => {
		finish();
		await result;
	});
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
	const dialog = within(screen.getByRole("dialog"));
	fireEvent.change(dialog.getByLabelText("聚合名称"), { target: { value: "楚河" } });
	fireEvent.click(dialog.getByRole("button", { name: "创建聚合" }));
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
	fireEvent.click(screen.getByText("楚河"));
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
	const member = {
		...structuredClone(EXT),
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
	};
	for (const list of Object.values(member.routing)) list.push("target");
	await renderGroup(true, member);
	fireEvent.change(screen.getByPlaceholderText("搜索订阅的名字或 id…"), {
		target: { value: "SHOW-206" },
	});
	expect(screen.getByText("UP甲")).toBeTruthy();
	expect(screen.getByText("正在轮询")).toBeTruthy();
	fireEvent.click(screen.getByText("楚河"));
	const d = within(screen.getByRole("dialog"));
	expect(d.getByRole("checkbox", { name: /抖音乙.*show-206/ })).toBeTruthy();
	fireEvent.click(d.getByText("推送目标"));
	expect(d.getAllByText(/抖音.*show-206/)).toHaveLength(2);
});

it("聚合卡移除管理按钮、由整卡点击管理，展开成员/成员弹窗/推送历史互不误触", async () => {
	await renderGroup();
	expect(screen.queryByRole("button", { name: "管理聚合" })).toBeNull();
	const expandBtn = screen.getByRole("button", { name: "展开成员" });
	fireEvent.click(expandBtn);
	expect(screen.queryByRole("dialog")).toBeNull();
	expect(screen.getByRole("button", { name: "收起成员" })).toBeTruthy();
	fireEvent.click(screen.getByText("UP甲"));
	await screen.findByText("订阅项 · 默认推送内容");
	expect(screen.queryByText("管理聚合")).toBeNull();
	fireEvent.click(screen.getByRole("button", { name: "取消" }));
	await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
	fireEvent.click(screen.getByRole("link", { name: "推送历史" }));
	expect(screen.queryByRole("dialog")).toBeNull();
	fireEvent.click(screen.getByText("楚河"));
	expect(within(screen.getByRole("dialog")).getByText("管理聚合")).toBeTruthy();
});

it("聚合卡标题旁按平台去重显示 logo，启用计数在头像行右侧，管理弹窗无高级规则入口", async () => {
	const BILI2 = named(makeEmptySubscription({ sourceKey: "bilibili", externalId: "222" }), "UP乙");
	const group = {
		name: "楚河",
		id: "group-1",
		tagIds: [],
		avatarSubscriptionId: BILI.id,
		overrides: {},
		enabled: false,
	};
	vi.mocked(api.get).mockImplementation(async (path) => {
		if (path === "/api/subscriptions")
			return [BILI, BILI2, EXT].map((s) => ({ ...s, subscriptionGroupId: group.id }));
		if (path === "/api/subscriptions/groups") return [group];
		if (path === "/api/sources")
			return {
				sources: [
					makeSource(),
					makeSource({
						key: "douyin",
						descriptor: { label: "抖音", supportedFeatures: ["post"], supportedExtras: [] },
					}),
				],
			};
		if (path === "/api/problems") return { problems: [] };
		return [];
	});
	renderPage();
	const title = await screen.findByText("楚河");
	const titleRow = title.parentElement as HTMLElement;
	// 启用计数回到头像行右侧，不在标题容器内
	expect(within(titleRow).queryByText("0 / 3 个账号启用")).toBeNull();
	expect(screen.getByText("0 / 3 个账号启用")).toBeTruthy();
	// 2 个 B 站 + 1 个抖音 → 标题旁各只显示 1 个平台 logo
	expect(within(titleRow).getAllByRole("img", { name: "B 站" })).toHaveLength(1);
	expect(within(titleRow).getAllByRole("img", { name: "抖音" })).toHaveLength(1);
	expect(screen.getByRole("link", { name: "推送历史" }).getAttribute("href")).toBe(
		"/history?subscriptionGroupId=group-1",
	);
	fireEvent.click(title);
	expect(within(screen.getByRole("dialog")).queryByText("前往高级规则")).toBeNull();
});

it("聚合成员只改了暂停前的选择，也会分别保存两组子项", async () => {
	await renderGroup(true);
	fireEvent.click(screen.getByText("楚河"));
	const d = within(screen.getByRole("dialog"));
	fireEvent.click(d.getByText("推送目标"));
	fireEvent.click(d.getAllByRole("button", { name: "编辑订阅项" })[0] as HTMLElement);
	const toggle = (label: string) =>
		fireEvent.click(d.getByRole("button", { name: `${label} · UP甲` }));
	toggle("资料变更提醒");
	toggle("个人资料");
	toggle("个人资料 · 昵称");
	toggle("个人资料 · 签名");
	toggle("个人资料 · 粉丝团名称");
	toggle("个人资料");
	toggle("直播间资料");
	toggle("直播间资料 · 分区");
	toggle("直播间资料");
	fireEvent.click(d.getByText("保存更改"));
	const original = { routing: BILI.routing, extraTargets: BILI.extraTargets };
	await waitFor(() =>
		expect(api.patch).toHaveBeenCalledWith("/api/subscriptions/groups/group-1", {
			deliveries: [
				{
					id: BILI.id,
					before: original,
					after: {
						...original,
						pausedChanges: { defaults: ["profileAvatar", "liveTitle", "liveCover"] },
					},
				},
			],
		}),
	);
});

it("聚合成员逐项关完提醒仍绑定目标，重新管理时可显式移除", async () => {
	const member = named(makeEmptySubscription({ sourceKey: "bilibili", externalId: "222" }), "UP乙");
	member.independentTargets = ["target"];
	member.routing.liveArea = ["target"];
	const openTargets = async (account: Subscription) => {
		await renderGroup(true, account);
		fireEvent.click(screen.getByText("楚河"));
		const dialog = within(screen.getByRole("dialog"));
		fireEvent.click(dialog.getByText("推送目标"));
		return dialog;
	};
	const dialog = await openTargets(member);
	fireEvent.click(dialog.getByLabelText("资料变更提醒 · UP乙"));
	fireEvent.click(dialog.getByLabelText("直播间资料 · 分区 · UP乙"));
	fireEvent.click(dialog.getByText("保存更改"));
	const empty = { routing: { ...member.routing, liveArea: [] }, extraTargets: member.extraTargets };
	const bound = {
		...empty,
		independentTargets: ["target"],
		pausedChanges: { targets: { target: [] } },
	};
	await waitFor(() =>
		expect(api.patch).toHaveBeenCalledWith("/api/subscriptions/groups/group-1", {
			deliveries: [
				{
					id: member.id,
					before: { ...empty, independentTargets: ["target"], routing: member.routing },
					after: bound,
				},
			],
		}),
	);
	cleanup();
	const reopened = await openTargets({ ...member, ...bound });
	expect(reopened.getByText("1 / 2 个成员")).toBeTruthy();
	fireEvent.click(reopened.getByLabelText("移除 UP乙 的目标"));
	fireEvent.click(reopened.getByText("保存更改"));
	await waitFor(() =>
		expect(api.patch).toHaveBeenCalledWith("/api/subscriptions/groups/group-1", {
			deliveries: [{ id: member.id, before: bound, after: { ...empty, independentTargets: [] } }],
		}),
	);
});

it("已接收全部内容但单独开启 @全体的成员，重新管理时仍显示自定义并可恢复跟随", async () => {
	const member = structuredClone(EXT);
	for (const list of Object.values(member.routing)) list.push("target");
	member.extraTargets.atAllPost.target = true;
	await renderGroup(true, member);
	fireEvent.click(screen.getByText("楚河"));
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

it("按目标卡片添加和移除成员，部分覆盖时可一键添加到其余成员，切换页签保留选择", async () => {
	await renderGroup(true);
	fireEvent.click(screen.getByText("楚河"));
	const d = within(screen.getByRole("dialog"));
	fireEvent.click(d.getByText("推送目标"));
	expect(d.getByText("订阅项 · 默认推送内容")).toBeTruthy();
	expect(d.getByText("尚未为该聚合添加推送目标。")).toBeTruthy();
	fireEvent.click(d.getByRole("button", { name: /添加推送目标/ }));
	fireEvent.click(d.getByRole("button", { name: /测试群/ }));
	expect(d.getByText("2 / 2 个成员")).toBeTruthy();
	const targetCard = d.getByText("2 / 2 个成员").closest("section") as HTMLElement;
	expect(within(targetCard).getByText("开播")).toBeTruthy();
	fireEvent.click(d.getByLabelText("移除 UP甲 的目标"));
	expect(d.getByText("1 / 2 个成员")).toBeTruthy();
	expect(d.getByRole("button", { name: "添加到其余成员" })).toBeTruthy();
	fireEvent.click(d.getByLabelText("自定义 抖音乙 的推送内容"));
	expect(within(targetCard).queryByText("开播")).toBeNull();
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

it("在推送目标页可展开并编辑成员默认订阅项，实时同步跟随态目标胶囊并随聚合保存", async () => {
	const member = structuredClone(EXT);
	member.overrides.liveStart = { isRestrictedLiveFilterEnabled: true };
	for (const list of Object.values(member.routing)) list.push("target");
	await renderGroup(true, member, [], true);
	fireEvent.click(screen.getByText("楚河"));
	const d = within(screen.getByRole("dialog"));
	fireEvent.click(d.getByText("推送目标"));
	const targetSection = d.getByText("1 / 2 个成员").closest("section") as HTMLElement;
	expect(within(targetSection).getByText("跟随订阅项 · 2 项已开启")).toBeTruthy();
	expect(within(targetSection).getByText("开播")).toBeTruthy();
	const editBtns = d.getAllByRole("button", { name: "编辑订阅项" });
	expect(editBtns[1]?.getAttribute("data-bn")).toContain("btn");
	fireEvent.click(editBtns[0] as HTMLElement);
	fireEvent.click(editBtns[1] as HTMLElement);
	expect(d.getByLabelText("不推送受限直播 · UP甲")).toBeTruthy();
	expect(d.queryByLabelText("不推送受限直播 · 抖音乙")).toBeNull();
	fireEvent.click(d.getByLabelText("开播 · 抖音乙"));
	expect(within(targetSection).getByText("跟随订阅项 · 1 项已开启")).toBeTruthy();
	expect(within(targetSection).queryByText("开播")).toBeNull();
	fireEvent.click(d.getByLabelText("@全体 · 作品 · 抖音乙"));
	fireEvent.click(d.getByText("保存更改"));
	await waitFor(() =>
		expect(api.patch).toHaveBeenCalledWith("/api/subscriptions/groups/group-1", {
			deliveries: [
				{
					id: EXT.id,
					before: {
						routing: member.routing,
						extraTargets: member.extraTargets,
						isRestrictedLiveFilterEnabled: true,
					},
					after: {
						routing: member.routing,
						extraTargets: member.extraTargets,
						isRestrictedLiveFilterEnabled: true,
						features: { liveStart: false, extras: { atAllPost: true } },
					},
				},
			],
		}),
	);
});

it("移出头像成员时重选头像，保存失败可重试，未编辑的字段不回写", async () => {
	await renderGroup();
	vi.mocked(api.patch).mockRejectedValueOnce(new Error("归属已改变"));
	fireEvent.click(screen.getByText("楚河"));
	const dialog = within(screen.getByRole("dialog"));
	fireEvent.click(dialog.getByRole("checkbox", { name: /UP甲/ }));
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
	fireEvent.click(screen.getByText("楚河"));
	const dialog = within(screen.getByRole("dialog"));
	fireEvent.click(dialog.getByRole("checkbox", { name: /UP甲/ }));
	fireEvent.click(dialog.getByRole("checkbox", { name: /抖音乙/ }));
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

it("聚合弹窗手机端阻止滚动穿透并取消候选账号列表的双层嵌套滚动", async () => {
	await renderGroup();
	fireEvent.click(screen.getByText("楚河"));
	const dialog = screen.getByRole("dialog");
	const bodyClasses = dialog.querySelector('[data-bn~="modal-body"]')?.className.split(/\s+/) ?? [];
	expect(bodyClasses).toContain("overscroll-y-contain");

	const candidateRow = within(dialog)
		.getByRole("checkbox", { name: /UP甲/ })
		.closest('[data-bn~="option"]');
	const candidateList = candidateRow?.parentElement;
	const listClasses = candidateList?.className.split(/\s+/) ?? [];
	expect(listClasses).toContain("sm:max-h-64");
	expect(listClasses).toContain("sm:overflow-y-auto");
	expect(listClasses).not.toContain("max-h-64");
	expect(listClasses).not.toContain("overflow-y-auto");
});
