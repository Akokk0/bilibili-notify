// @vitest-environment jsdom

import type {
	HealthDetailsResponse,
	HealthResponse,
	SystemNotice,
} from "@bilibili-notify/contract";
import { makeDefaultGlobalSettings } from "@bilibili-notify/internal";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createMemoryRouter, RouterProvider } from "react-router-dom";
import { afterEach, expect, it, vi } from "vite-plus/test";
import App from "../App";
import { browser, useRestartStore } from "../components/update/restart";
import { i18n } from "../i18n";
import {
	readLocalePreference,
	readVoicePreference,
	writeLocalePreference,
	writeVoicePreference,
} from "../i18n/preference";
import { setWsEnabled } from "../services/wsSingleton";
import { useAlertStore } from "../store/alerts";
import { useSessionStore } from "../store/session";
import { makeEmptySubscription } from "../types/domain";
import { createTestQueryClient, renderWithQueryClient } from "./test-query";

const qc = createTestQueryClient();
const pageLoadWait = { timeout: 5_000 };
afterEach(() => {
	cleanup();
	useRestartStore.getState().dismiss();
	vi.restoreAllMocks();
	useAlertStore.getState().clear();
	setWsEnabled(false);
	qc.clear();
	qc.setQueryDefaults(["health"], { staleTime: 0 });
	qc.setQueryDefaults(["subscription-tags"], { staleTime: 0 });
	useSessionStore.setState({ hydrated: false, authRequired: false, authed: false, expired: false });
	vi.unstubAllGlobals();
});
const runningDetails: HealthDetailsResponse = {
	phase: "running",
	core: { items: [], problemCount: 0 },
	integrations: [],
	identityDuplicates: [],
	problemCount: 0,
	moduleVersions: {
		storage: "test",
		subscription: "test",
		push: "test",
		image: "test",
		ai: "test",
	},
	modules: { dynamic: false, live: false, image: false, ai: false },
	configScopes: {
		globals: { exists: false, lastUpdatedAt: null },
		subscriptions: { exists: false, lastUpdatedAt: null, count: 0 },
		targets: { exists: false, lastUpdatedAt: null, count: 0 },
	},
};
type TestSocket = EventTarget & { readyState: number; sent: string[] };

function mountApp(
	options: {
		details?: () => HealthDetailsResponse | Promise<HealthDetailsResponse>;
		path?: string;
		text?: Parameters<typeof i18n.set>[0];
		health?: () => HealthResponse | Promise<HealthResponse>;
		notices?: () => SystemNotice[] | Promise<SystemNotice[]>;
		request?: (path: string, init?: RequestInit) => Promise<Response | undefined>;
		session?: { authRequired: boolean; authed: boolean };
		socketCreated?: (socket: TestSocket) => void;
	} = {},
) {
	const core = { ...makeDefaultGlobalSettings(), locale: "zh-CN", voice: "plain" };
	i18n.set(options.text ?? { locale: "zh-CN", voice: "plain" });
	vi.stubGlobal(
		"WebSocket",
		class extends EventTarget {
			static OPEN = 1;
			static CLOSED = 3;
			readyState = 0;
			sent: string[] = [];
			constructor() {
				super();
				options.socketCreated?.(this);
			}
			send(message: string) {
				this.sent.push(message);
			}
			close() {
				this.readyState = 3;
			}
		},
	);
	vi.stubGlobal("matchMedia", () => ({
		matches: false,
		addEventListener() {},
		removeEventListener() {},
	}));
	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
			const path = String(input);
			const overridden = await options.request?.(path, init);
			if (overridden) return overridden;
			let data: unknown = {};
			if (path === "/api/system/notices") data = { notices: await (options.notices?.() ?? []) };
			else if (path === "/api/session")
				data = options.session ?? { authRequired: false, authed: false };
			else if (path === "/api/health/details") data = await (options.details?.() ?? runningDetails);
			else if (path === "/api/settings") data = { core };
			else if (path === "/api/health")
				data = await (options.health?.() ?? {
					status: "ok",
					version: "test",
					startedAt: "2026-11-01T00:00:00Z",
					uptime: 0,
				});
			else if (path === "/api/system/update")
				data = { currentVersion: "0.0.0-dev", pinnedVersion: null, state: { phase: "disabled" } };
			else if (path === "/api/subscriptions/tags") data = [];
			else if (path === "/api/adapters") data = { adapters: [] };
			else if (path === "/api/dashboard/skins/active")
				data = { active: { light: null, dark: null } };
			else if (path === "/api/accounts") data = { accounts: [] };
			else if (path === "/api/sources") data = { sources: [] };
			else if (path === "/api/problems")
				data = {
					problems: [
						{
							reporter: "core",
							code: "test_problem",
							message: "持续问题",
							since: "2026-11-02T00:00:00Z",
						},
					],
				};
			else if (path === "/api/ext") data = { extensions: [] };
			else if (
				path === "/api/subscriptions" ||
				path === "/api/targets" ||
				path === "/api/connections"
			)
				data = [];
			else if (path === "/api/dev/active") data = { active: [] };
			else if (path === "/api/dev") data = { scenarios: [], active: [] };
			else if (path === "/api/ws/ticket") data = { ticket: null };
			return new Response(JSON.stringify(data), {
				headers: { "content-type": "application/json" },
			});
		}),
	);
	const router = createMemoryRouter([{ path: "*", element: <App /> }], {
		initialEntries: [options.path ?? "/rules"],
	});
	renderWithQueryClient(<RouterProvider router={router} />, qc);
	return router;
}

it("系统页经管理资源往返保留外观草稿，返回后仍可放弃", async () => {
	const core = {
		...makeDefaultGlobalSettings(),
		locale: "zh-CN",
		voice: "plain",
		timezone: "Asia/Shanghai",
	};
	const writes: string[] = [];
	const router = mountApp({
		path: "/system",
		request: async (path, init) => {
			if (init?.method && init.method !== "GET") writes.push(path);
			if (path === "/api/settings") return Response.json({ core });
			if (path === "/api/dashboard/skins")
				return Response.json({ list: [], active: { light: null, dark: null } });
		},
	});
	await screen.findByText("主人账号", {}, pageLoadWait);
	fireEvent.click(screen.getAllByRole("button", { name: "外观" })[0]);
	fireEvent.change(await screen.findByRole("textbox", { name: "时区" }), {
		target: { value: "Europe/Paris" },
	});
	fireEvent.click(screen.getByRole("button", { name: "管理资源" }));
	await waitFor(() =>
		expect(router.state.location.pathname + router.state.location.search).toBe(
			"/library?category=dashboard-skins",
		),
	);
	expect(screen.queryByRole("textbox", { name: "时区" })).toBeNull();
	await act(() => router.navigate(-1));
	fireEvent.click((await screen.findAllByRole("button", { name: "外观" }))[0]);
	expect(await screen.findByRole("textbox", { name: "时区" })).toHaveProperty(
		"value",
		"Europe/Paris",
	);
	expect(writes.filter((path) => path === "/api/settings")).toEqual([]);
	fireEvent.click(await screen.findByLabelText("1 项未保存"));
	fireEvent.click(await screen.findByRole("button", { name: "丢弃全部更改" }));
	expect(screen.getByRole("textbox", { name: "时区" })).toHaveProperty("value", "Asia/Shanghai");
});

it("管理期间重取新设置只更新未编辑字段，保存或普通切页后不复活旧草稿", async () => {
	const core = {
		...makeDefaultGlobalSettings(),
		locale: "zh-CN",
		voice: "plain",
		timezone: "Asia/Shanghai",
		onboarding: { skipped: true },
	};
	const patches: unknown[] = [];
	const router = mountApp({
		path: "/system",
		request: async (path, init) => {
			if (path === "/api/settings") {
				if (init?.method === "PATCH") {
					const patch = JSON.parse(String(init.body));
					patches.push(patch);
					Object.assign(core, patch.core);
				}
				return Response.json({ core });
			}
			if (path === "/api/dashboard/skins")
				return Response.json({ list: [], active: { light: null, dark: null } });
			if (path === "/api/library/fonts") return Response.json({ ok: true, fonts: [] });
		},
	});
	await screen.findByText("主人账号", {}, pageLoadWait);
	fireEvent.click(screen.getAllByRole("button", { name: "外观" })[0]);
	fireEvent.change(await screen.findByRole("textbox", { name: "时区" }), {
		target: { value: "Europe/Paris" },
	});
	fireEvent.click(screen.getByRole("button", { name: "管理资源" }));
	await waitFor(() => expect(router.state.location.pathname).toBe("/library"));
	core.logging.level = "debug";
	await act(() => qc.invalidateQueries({ queryKey: ["settings"] }));
	await act(() => router.navigate(-1));
	expect(await screen.findByRole("textbox", { name: "时区" })).toHaveProperty(
		"value",
		"Europe/Paris",
	);
	fireEvent.click(await screen.findByRole("button", { name: "保存" }));
	await waitFor(() => expect(patches).toEqual([{ core: { timezone: "Europe/Paris" } }]));
	expect(core.logging.level).toBe("debug");
	fireEvent.change(screen.getByRole("textbox", { name: "时区" }), { target: { value: "UTC" } });
	// 再走一趟并切换资源分类；普通切到另一业务页后不应恢复这一趟的旧草稿。
	fireEvent.click(screen.getByRole("button", { name: "管理资源" }));
	const [fonts] = await screen.findAllByRole("button", { name: /^字体/ }, pageLoadWait);
	expect(router.state.location.pathname).toBe("/library");
	fireEvent.click(fonts);
	await act(() => router.navigate(-1));
	await act(() => router.navigate(-1));
	expect(await screen.findByRole("textbox", { name: "时区" })).toHaveProperty("value", "UTC");
	await act(() => router.navigate("/ai"));
	await act(() => router.navigate("/system"));
	fireEvent.click((await screen.findAllByRole("button", { name: "外观" }))[0]);
	expect(await screen.findByRole("textbox", { name: "时区" })).toHaveProperty(
		"value",
		"Europe/Paris",
	);
});

it("卡片页管理皮肤往返保留开关和旋钮草稿，保存只提交原来的修改", async () => {
	const core = { ...makeDefaultGlobalSettings(), locale: "zh-CN", voice: "plain" };
	core.defaults.cards.enabled = true;
	const patches: unknown[] = [];
	const router = mountApp({
		path: "/cards",
		request: async (path, init) => {
			if (path === "/api/settings") {
				if (init?.method === "PATCH") patches.push(JSON.parse(String(init.body)));
				return Response.json({ core });
			}
			if (path === "/api/cards/skins")
				return Response.json({
					skins: [
						{
							id: "default",
							name: "默认",
							builtin: true,
							updatedAt: 0,
							knobs: [
								{
									key: "glass-opacity",
									label: "玻璃白纱",
									type: "number",
									default: 0.82,
									min: 0,
									max: 1,
									step: 0.01,
								},
							],
						},
					],
					active: "default",
					fallbacks: [],
				});
			if (path === "/api/cards/preview")
				return Response.json({ ok: true, dataUrl: "data:image/png;base64,xx" });
		},
	});
	fireEvent.change(await screen.findByRole("slider", { name: "玻璃白纱" }), {
		target: { value: "0.4" },
	});
	fireEvent.click(screen.getByRole("button", { name: "停用" }));
	fireEvent.click(screen.getByRole("button", { name: "管理资源" }));
	await waitFor(() => expect(router.state.location.search).toBe("?category=card-skins"));
	expect(patches).toEqual([]);
	await act(() => router.navigate(-1));
	expect(await screen.findByRole("slider", { name: "玻璃白纱" })).toHaveProperty("value", "0.4");
	expect(screen.getByRole("button", { name: "停用" }).getAttribute("aria-pressed")).toBe("true");
	fireEvent.click(await screen.findByRole("button", { name: "保存" }));
	await waitFor(() =>
		expect(patches).toEqual([
			{
				core: {
					defaults: {
						cards: { enabled: false, liveCoverImageIds: [] },
						cardSkinKnobs: { default: { "glass-opacity": 0.4 } },
					},
				},
			},
		]),
	);
});

it("订阅卡片经图片管理返回仍在原作用域和类型，覆盖草稿不会被全局或服务端种子替换", async () => {
	const core = {
		...makeDefaultGlobalSettings(),
		locale: "zh-CN",
		voice: "plain",
		onboarding: { skipped: true },
	};
	const sub = {
		...makeEmptySubscription({ sourceKey: "test-source", externalId: "creator" }),
		cachedProfile: { name: "测试订阅" },
		overrides: { cardSkin: "default" },
	};
	const patches: unknown[] = [];
	const router = mountApp({
		path: "/cards",
		request: async (path, init) => {
			if (path === "/api/settings") return Response.json({ core });
			if (path === "/api/subscriptions") return Response.json([sub]);
			if (path === `/api/subscriptions/${sub.id}` && init?.method === "PATCH") {
				patches.push(JSON.parse(String(init.body)));
				return Response.json(sub);
			}
			if (path === "/api/library/images") return Response.json({ ok: true, ids: [] });
			if (path === "/api/cards/skins")
				return Response.json({
					skins: [
						{
							id: "default",
							name: "默认",
							builtin: true,
							updatedAt: 0,
							knobs: [
								{
									key: "glass-opacity",
									label: "玻璃白纱",
									type: "number",
									default: 0.82,
									min: 0,
									max: 1,
									step: 0.01,
								},
							],
						},
					],
					active: "default",
					fallbacks: [],
				});
			if (path === "/api/cards/preview")
				return Response.json({ ok: true, dataUrl: "data:image/png;base64,xx" });
		},
	});
	fireEvent.click(await screen.findByText("测试订阅"));
	fireEvent.change(await screen.findByRole("slider", { name: "玻璃白纱" }), {
		target: { value: "0.3" },
	});
	fireEvent.click(screen.getAllByRole("button", { name: "直播开播" })[0]);
	fireEvent.click(
		screen.getByText("直播封面").closest(".bn-glass")?.querySelector("button") as HTMLButtonElement,
	);
	fireEvent.click(screen.getByRole("button", { name: "选择图片" }));
	fireEvent.click(
		within(await screen.findByRole("dialog")).getByRole("button", { name: "管理资源" }),
	);
	await waitFor(() => expect(router.state.location.search).toBe("?category=images"));
	expect(screen.queryByRole("dialog")).toBeNull();
	expect(patches).toEqual([]);
	await act(() => router.navigate(-1));
	expect(await screen.findByRole("button", { name: "选择图片" })).toBeTruthy();
	fireEvent.click(screen.getAllByRole("button", { name: "全局" })[0]);
	expect(await screen.findByRole("slider", { name: "玻璃白纱" })).toHaveProperty("value", "0.3");
	fireEvent.click(await screen.findByRole("button", { name: "保存" }));
	await waitFor(() =>
		expect(patches).toEqual([
			{
				overrides: {
					cards: { liveCoverImageIds: [] },
					cardSkin: "default",
					cardSkinKnobs: { default: { "glass-opacity": 0.3 } },
				},
			},
		]),
	);
});
it("the authenticated App propagates voice changes to a mounted library form", async () => {
	mountApp();
	const buttons = await screen.findAllByRole("button", { name: /添加一行/ });
	const control = buttons[0];
	expect(control.textContent).not.toContain("主人");
	act(() => i18n.set({ voice: "maid" }));
	expect(control.isConnected).toBe(true);
	expect(control.textContent).toContain("主人");
});

it("WS globals 更新与 hydrate 四语重取时整页重画，默认模板跟随语言而未保存的模板保持原文", async () => {
	let core = { ...makeDefaultGlobalSettings(), locale: "zh-CN", voice: "plain" };
	let socket: TestSocket | undefined;
	mountApp({
		socketCreated: (created) => {
			socket = created;
		},
		request: async (path) => (path === "/api/settings" ? jsonResponse({ core }) : undefined),
	});
	fireEvent.click((await screen.findAllByText("直播消息版式"))[0]);
	const input = (key: string) =>
		document.querySelector(`[data-code="templates.${key}"] textarea`) as HTMLTextAreaElement;
	await waitFor(() => expect(input("liveStart")?.value).toBe("{name} 开播啦"));
	let edited = input("liveStart");
	fireEvent.change(edited, { target: { value: "Original unsaved template 原文: {name}" } });
	await waitFor(() => expect(socket).toBeDefined());
	act(() => {
		if (!socket) throw new Error("Test socket missing");
		socket.readyState = 1;
		socket.dispatchEvent(new Event("open"));
	});
	expect(socket?.sent.some((frame) => JSON.parse(frame).channels?.includes("state"))).toBe(true);
	for (const [locale, voice, event, endTab, startTab, endTemplate] of [
		[
			"en",
			"plain",
			"config-changed",
			"Stream ended",
			"Live starts",
			"{name} ended the stream[[. Duration: {time}]]",
		],
		[
			"ja",
			"maid",
			"config-changed",
			"配信終了",
			"配信開始",
			"{name}が配信を終了しました[[。配信時間：{time}]]",
		],
		["zh-TW", "plain", "hydrate", "下播", "開播", "{name} 下播了[[，本次直播了 {time}]]"],
		["zh-CN", "maid", "config-changed", "下播", "开播", "{name} 下播啦[[，本次直播了 {time}]]"],
	] as const) {
		const previousReads = vi
			.mocked(fetch)
			.mock.calls.filter(([path]) => String(path) === "/api/settings").length;
		core = { ...core, locale, voice };
		act(() =>
			socket?.dispatchEvent(
				new MessageEvent("message", {
					data: JSON.stringify({
						type: "state",
						event,
						data: event === "hydrate" ? {} : { scope: "globals" },
					}),
				}),
			),
		);
		await waitFor(() => expect(document.documentElement.lang).toBe(locale));
		expect(input("liveStart")).toBe(edited);
		expect(edited.value).toBe("Original unsaved template 原文: {name}");
		expect(
			vi.mocked(fetch).mock.calls.filter(([path]) => String(path) === "/api/settings").length,
		).toBeGreaterThan(previousReads);
		expect(localStorage.getItem("bn.locale")).toBe(locale);
		expect(localStorage.getItem("bn.voice")).toBe(voice);
		fireEvent.click(screen.getByRole("button", { name: endTab }));
		await waitFor(() => expect(input("liveEnd").value).toBe(endTemplate));
		fireEvent.click(screen.getByRole("button", { name: startTab }));
		edited = input("liveStart");
		expect(edited.value).toBe("Original unsaved template 原文: {name}");
	}
	expect(
		vi
			.mocked(fetch)
			.mock.calls.filter(
				([path, init]) => String(path) === "/api/settings" && init?.method === "PATCH",
			),
	).toHaveLength(0);
});

it("推送链路错误分类、关闭及清空不删除持续问题，未知来源保留原source", async () => {
	mountApp();
	await screen.findByRole("button", { name: "待处理问题 1" });
	act(() => {
		useAlertStore.getState().push({ source: "image", message: "出图失败" });
		useAlertStore.getState().push({ source: "future-source", message: "外来失败" });
	});
	expect(await screen.findByText("推送链路错误 (2)")).toBeTruthy();
	expect(screen.getByText("渲染")).toBeTruthy();
	expect(screen.getByText("future-source")).toBeTruthy();
	await userEvent.click(screen.getByRole("button", { name: "清空错误记录" }));
	await waitFor(() => expect(screen.queryByText("出图失败")).toBeNull());
	await userEvent.click(screen.getByRole("button", { name: "待处理问题 1" }));
	expect(await screen.findByText("持续问题")).toBeTruthy();
});

it("keeps business pages and side effects unmounted while a reachable backend is migrating", async () => {
	mountApp({
		details: () => ({ phase: "migrating", progress: { step: 4, total: 12, label: "推送历史" } }),
	});
	expect(await screen.findByRole("heading", { name: "正在搬家" })).toBeTruthy();
	expect(screen.getByRole("progressbar").getAttribute("aria-valuetext")).toBe("步骤 4 / 12");
	expect(screen.queryByRole("link", { name: "系统" })).toBeNull();
	expect(screen.queryByRole("button", { name: /添加一行/ })).toBeNull();
	const paths = vi.mocked(fetch).mock.calls.map(([input]) => String(input));
	expect(
		paths.filter((path) => !["/api/session", "/api/health", "/api/health/details"].includes(path)),
	).toEqual([]);
});

it("waits through null progress and starting, then clears old business data before restoring the entered route", async () => {
	let details: HealthDetailsResponse = { phase: "migrating", progress: null };
	qc.setQueryDefaults(["subscription-tags"], { staleTime: Infinity });
	qc.setQueryData(
		["subscription-tags"],
		[{ id: "11111111-1111-4111-8111-111111111111", name: "旧代标签" }],
	);
	mountApp({ details: () => details, path: "/subs" });
	expect(await screen.findByText(/等待首个迁移进度/)).toBeTruthy();
	expect(screen.queryByRole("progressbar")).toBeNull();
	details = { phase: "starting", progress: null };
	await act(async () => {
		await qc.invalidateQueries({ queryKey: ["health", "details"] });
	});
	expect(await screen.findByRole("heading", { name: "正在启动服务" })).toBeTruthy();
	details = runningDetails;
	await act(async () => {
		await qc.invalidateQueries({ queryKey: ["health", "details"] });
	});
	await screen.findByRole("button", { name: "管理标签" });
	await waitFor(() => expect(screen.queryByText("旧代标签")).toBeNull());
	expect(screen.queryByRole("button", { name: /添加一行/ })).toBeNull();
});

it("does not release from a cached running response while the current startup probe is still pending", async () => {
	let finish!: (value: HealthDetailsResponse) => void;
	const pending = new Promise<HealthDetailsResponse>((resolve) => {
		finish = resolve;
	});
	qc.setQueryData(["health", "details"], runningDetails);
	mountApp({ details: () => pending });
	expect(await screen.findByRole("heading", { name: "正在确认启动状态" })).toBeTruthy();
	await waitFor(() =>
		expect(
			vi.mocked(fetch).mock.calls.some(([path]) => String(path) === "/api/health/details"),
		).toBe(true),
	);
	expect(screen.queryByRole("link", { name: "系统" })).toBeNull();
	await act(async () =>
		finish({ phase: "migrating", progress: { step: 1, total: 12, label: "设置" } }),
	);
	expect(await screen.findByRole("heading", { name: "正在搬家" })).toBeTruthy();
});

it("preserves the last migration step across a failed probe, retries without opening business, and then resumes", async () => {
	let failed = false;
	let details: HealthDetailsResponse = {
		phase: "migrating",
		progress: { step: 4, total: 12, label: "推送历史" },
	};
	mountApp({ details: () => (failed ? Promise.reject(new Error("offline")) : details) });
	await screen.findByRole("heading", { name: "正在搬家" });
	failed = true;
	await act(async () => {
		await qc.invalidateQueries({ queryKey: ["health", "details"] });
	});
	expect(await screen.findByRole("heading", { name: "正在等待重新连接" })).toBeTruthy();
	expect(screen.getByRole("progressbar").getAttribute("aria-valuetext")).toBe("步骤 4 / 12");
	expect(screen.queryByRole("link", { name: "系统" })).toBeNull();
	failed = false;
	details = runningDetails;
	await userEvent.click(screen.getByRole("button", { name: "重试" }));
	expect((await screen.findAllByRole("button", { name: /添加一行/ })).length).toBeGreaterThan(0);
});

it("requires a fresh process probe even when a recent cached health response says running", async () => {
	const old: HealthResponse = {
		status: "ok",
		version: "old",
		startedAt: "2026-11-01T00:00:00Z",
		uptime: 5,
	};
	qc.setQueryDefaults(["health"], { staleTime: Infinity });
	qc.setQueryData(["health"], old);
	qc.setQueryData(["health", "details"], runningDetails);
	let finish!: (health: HealthResponse) => void;
	const pending = new Promise<HealthResponse>((resolve) => {
		finish = resolve;
	});
	mountApp({ health: () => pending });
	await waitFor(() =>
		expect(vi.mocked(fetch).mock.calls.some(([path]) => String(path) === "/api/health")).toBe(true),
	);
	expect(screen.queryByRole("link", { name: "系统" })).toBeNull();
	await act(async () => finish({ ...old, startedAt: "2026-11-04T00:00:00Z" }));
	expect((await screen.findAllByRole("button", { name: /添加一行/ })).length).toBeGreaterThan(0);
});

it("requires login before probing protected startup details", async () => {
	mountApp({ session: { authRequired: true, authed: false } });
	await screen.findByRole("button", { name: /登录/ });
	expect(vi.mocked(fetch).mock.calls.map(([path]) => String(path))).toEqual(["/api/session"]);
});

it("shows an unknown startup state on a failed first probe instead of opening a business page", async () => {
	mountApp({ details: () => Promise.reject(new Error("offline")) });
	expect(await screen.findByRole("heading", { name: "暂时无法确认启动状态" })).toBeTruthy();
	expect(screen.queryByText(/最后一次进度/)).toBeNull();
	expect(screen.queryByRole("progressbar")).toBeNull();
	expect(screen.queryByRole("link", { name: "系统" })).toBeNull();
});

it("re-enters the startup gate on a new process and keeps the original page after it becomes ready", async () => {
	let startedAt = "2026-11-01T00:00:00Z";
	let details: HealthDetailsResponse = runningDetails;
	mountApp({
		details: () => details,
		health: () => ({ status: "ok", version: "test", startedAt, uptime: 0 }),
	});
	await screen.findAllByRole("button", { name: /添加一行/ });
	startedAt = "2026-11-04T00:00:00Z";
	details = { phase: "migrating", progress: { step: 2, total: 12, label: "订阅" } };
	await act(async () => {
		await qc.invalidateQueries({ queryKey: ["health"] });
	});
	expect(await screen.findByRole("heading", { name: "正在搬家" })).toBeTruthy();
	expect(screen.queryByRole("button", { name: /添加一行/ })).toBeNull();
	details = runningDetails;
	await act(async () => {
		await qc.invalidateQueries({ queryKey: ["health", "details"] });
	});
	expect((await screen.findAllByRole("button", { name: /添加一行/ })).length).toBeGreaterThan(0);
});

const updateNotice: SystemNotice = {
	id: "notice-1",
	kind: "updated",
	createdAt: "2026-11-04T00:00:00Z",
	version: "1.0.1",
	releases: [],
};
const jsonResponse = (data: unknown, status = 200) =>
	new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
it("offers an explicit 了解 action; snoozing and reopening never mark a system notice read", async () => {
	let left = [updateNotice];
	mountApp({
		notices: () => left,
		request: async (path, init) => {
			if (path === "/api/system/notices/notice-1/acknowledge" && init?.method === "POST") {
				left = [];
				return jsonResponse({ notices: left });
			}
		},
	});
	expect(await screen.findByText("本次更新 · 1.0.1")).toBeTruthy();
	expect(screen.queryByRole("button", { name: "已了解" })).toBeNull();
	await userEvent.click(screen.getByRole("button", { name: "稍后提醒" }));
	expect(screen.queryByText("本次更新 · 1.0.1")).toBeNull();
	expect(
		vi
			.mocked(fetch)
			.mock.calls.filter(
				([path, init]) => init?.method === "POST" && String(path).endsWith("/acknowledge"),
			),
	).toEqual([]);
	await userEvent.click(screen.getByRole("button", { name: "查看" }));
	await userEvent.click(screen.getByRole("button", { name: "了解" }));
	await waitFor(() => expect(screen.queryByText("本次更新 · 1.0.1")).toBeNull());
	expect(
		vi
			.mocked(fetch)
			.mock.calls.some(
				([path, init]) =>
					String(path) === "/api/system/notices/notice-1/acknowledge" && init?.method === "POST",
			),
	).toBe(true);
});

it("lets the system notice finish before offering onboarding, then returns control to onboarding", async () => {
	mountApp({ notices: () => [updateNotice] });
	await screen.findByText("本次更新 · 1.0.1");
	await screen.findAllByRole("button", { name: /添加一行/ });
	expect(screen.queryByText("需要新手指引吗?")).toBeNull();
	await userEvent.click(screen.getByRole("button", { name: "稍后提醒" }));
	expect(await screen.findByText("需要新手指引吗?")).toBeTruthy();
});

it("renders release notes safely and handles failed-generation and rollback notices in server order", async () => {
	let left: SystemNotice[] = [
		{
			...updateNotice,
			releases: [
				{
					version: "1.0.1",
					date: "2026-11-04",
					summary: "**标签管理**\n\n<script>bad()</script>",
					caution: "请更新拓展",
					releaseUrl: "javascript:alert(1)",
				},
			],
		},
		{
			id: "notice-2",
			kind: "generation-failed",
			createdAt: "2026-11-04T00:00:01Z",
			source: "zero",
			message: "磁盘空间不足（原文）",
		},
		{ id: "notice-3", kind: "rolled-back", createdAt: "2026-11-04T00:00:02Z", version: "1.0.2" },
	];
	mountApp({
		notices: () => left,
		request: async (path, init) => {
			if (path.endsWith("/acknowledge") && init?.method === "POST") {
				left = left.slice(1);
				return jsonResponse({ notices: left });
			}
		},
	});
	expect(await screen.findByText("标签管理", { selector: "strong" })).toBeTruthy();
	expect(screen.getByText("请更新拓展")).toBeTruthy();
	expect(document.querySelector("script")).toBeNull();
	expect(screen.getByRole("button", { name: "完整更新说明" })).toBeTruthy();
	await userEvent.click(screen.getByRole("button", { name: "了解" }));
	expect(await screen.findByText("未能创建新数据")).toBeTruthy();
	expect(screen.getByText("磁盘空间不足（原文）")).toBeTruthy();
	expect(screen.getByText(/从旧代重新迁移未能完成/)).toBeTruthy();
	await userEvent.click(screen.getByRole("button", { name: "了解" }));
	expect(await screen.findByText("已自动退回可用版本")).toBeTruthy();
	expect(screen.getByText(/1.0.2.*test/)).toBeTruthy();
});

it("keeps unread state unknown after a failed read and can retry the same notice list", async () => {
	let failing = true;
	mountApp({
		notices: () => [updateNotice],
		request: async (path) =>
			path === "/api/system/notices" && failing
				? jsonResponse({ code: "unavailable", message: "读提示失败原文" }, 503)
				: undefined,
	});
	expect(await screen.findByText("读提示失败原文")).toBeTruthy();
	expect(screen.queryByText("本次更新 · 1.0.1")).toBeNull();
	failing = false;
	await userEvent.click(screen.getByRole("button", { name: "重试" }));
	expect(await screen.findByText("本次更新 · 1.0.1")).toBeTruthy();
});

const migratedNotice: SystemNotice = {
	id: "migrated-1",
	kind: "migrated",
	createdAt: "2026-11-04T00:00:00Z",
	version: "1.0.0",
	cardSkinsDropped: true,
	masterTargetCleared: true,
	releases: [],
};
it.each([
	["更新完成", updateNotice, "本次更新 · 1.0.1", null],
	["迁移完成", migratedNotice, "数据已迁移完成", "1.0.0 更新概览"],
] as const)(
	"%s的完整更新说明在面板内打开，保留未读且不打开外部页面",
	async (_kind, notice, title, overview) => {
		const open = vi.spyOn(window, "open").mockImplementation(() => null);
		const router = mountApp({
			notices: () => [
				{
					...notice,
					releases: [
						{
							version: notice.version,
							summary: "这一版的更新概述",
							releaseUrl: "https://github.com/Akokk0/bilibili-notify/releases/tag/v1.0.1",
						},
					],
				},
			],
		});
		await screen.findByText(title);
		if (overview) await userEvent.click(screen.getByText(overview));
		await userEvent.click(screen.getByRole("button", { name: "完整更新说明" }));
		await waitFor(() => expect(router.state.location.pathname).toBe("/about/changelog"));
		expect(await screen.findByRole("heading", { name: "Changelog · 独立端" })).toBeTruthy();
		expect(screen.queryByText(title)).toBeNull();
		expect(screen.getByText("开机提示 · 1 条未读")).toBeTruthy();
		expect(open).not.toHaveBeenCalled();
		expect(
			vi
				.mocked(fetch)
				.mock.calls.filter(
					([path, init]) => init?.method === "POST" && String(path).endsWith("/acknowledge"),
				),
		).toEqual([]);
	},
);
it("shows only the migration follow-ups reported by the current generation", async () => {
	let left: SystemNotice[] = [
		migratedNotice,
		{ ...migratedNotice, id: "migrated-2", cardSkinsDropped: false, masterTargetCleared: false },
	];
	mountApp({
		notices: () => left,
		request: async (path, init) => {
			if (path.endsWith("/acknowledge") && init?.method === "POST") {
				left = left.slice(1);
				return jsonResponse({ notices: left });
			}
		},
	});
	expect(await screen.findByText("卡片皮肤需要重新制作")).toBeTruthy();
	expect(screen.getByText("重新选择主人目标")).toBeTruthy();
	expect(screen.getByRole("button", { name: "全新开始…" })).toBeTruthy();
	await userEvent.click(screen.getByRole("button", { name: "沿用已迁数据" }));
	await waitFor(() => expect(screen.queryByText("卡片皮肤需要重新制作")).toBeNull());
	expect(screen.queryByText("重新选择主人目标")).toBeNull();
	expect(screen.getByRole("button", { name: "全新开始…" })).toBeTruthy();
});

it("rechecks a notice missing at acknowledgement time instead of leaving a stale unread dialog", async () => {
	let left = [updateNotice];
	mountApp({
		notices: () => left,
		request: async (path, init) => {
			if (path.endsWith("/acknowledge") && init?.method === "POST") {
				left = [];
				return jsonResponse({ code: "not_found", message: "提示不存在" }, 404);
			}
		},
	});
	await screen.findByText("本次更新 · 1.0.1");
	await userEvent.click(screen.getByRole("button", { name: "了解" }));
	await waitFor(() => expect(screen.queryByText("本次更新 · 1.0.1")).toBeNull());
});

it("confirms the empty-generation consequences and refuses when the host cannot restart", async () => {
	mountApp({
		notices: () => [migratedNotice],
		request: async (path) =>
			path === "/api/ext"
				? jsonResponse({
						extensions: [],
						restart: { can: false, code: "source_run", message: "只能手动重启（原文）" },
					})
				: undefined,
	});
	await screen.findByText("数据已迁移完成");
	await userEvent.click(screen.getByRole("button", { name: "全新开始…" }));
	expect(await screen.findByText("确认全新开始？")).toBeTruthy();
	expect(await screen.findByText("只能手动重启（原文）")).toBeTruthy();
	expect(screen.getByText(/面板账号和密码保留/)).toBeTruthy();
	expect(
		(screen.getByRole("button", { name: "确认全新开始并重启" }) as HTMLButtonElement).disabled,
	).toBe(true);
	await userEvent.click(screen.getByRole("button", { name: "返回" }));
	expect(await screen.findByText("数据已迁移完成")).toBeTruthy();
	expect(
		vi
			.mocked(fetch)
			.mock.calls.filter(
				([path, init]) => String(path) === "/api/system/generations" && init?.method === "POST",
			),
	).toEqual([]);
});

it("submits an empty generation only after confirmation, retains failures, then waits for a new process", async () => {
	let attempts = 0;
	let accepted = false;
	const reload = vi.spyOn(browser, "reload").mockImplementation(() => {});
	mountApp({
		notices: () => [migratedNotice],
		health: () => ({
			status: "ok",
			version: "test",
			startedAt: accepted ? "2026-11-04T00:00:00Z" : "2026-11-01T00:00:00Z",
			uptime: 0,
		}),
		request: async (path, init) => {
			if (path === "/api/ext")
				return jsonResponse({ extensions: [], restart: { can: true, how: "desktop" } });
			if (path === "/api/system/generations" && init?.method === "POST") {
				expect(JSON.parse(String(init.body))).toEqual({ source: "empty" });
				attempts++;
				if (attempts === 1)
					return jsonResponse({ code: "unavailable", message: "暂时无法开新代" }, 503);
				accepted = true;
				return jsonResponse({
					restarting: true,
					startedAt: "2026-11-01T00:00:00Z",
					version: "test",
				});
			}
		},
	});
	await screen.findByText("数据已迁移完成");
	expect(attempts).toBe(0);
	await userEvent.click(screen.getByRole("button", { name: "全新开始…" }));
	await waitFor(() =>
		expect(
			(screen.getByRole("button", { name: "确认全新开始并重启" }) as HTMLButtonElement).disabled,
		).toBe(false),
	);
	await userEvent.click(screen.getByRole("button", { name: "确认全新开始并重启" }));
	expect(await screen.findByText("暂时无法开新代")).toBeTruthy();
	expect(reload).not.toHaveBeenCalled();
	await userEvent.click(screen.getByRole("button", { name: "确认全新开始并重启" }));
	expect(await screen.findByRole("heading", { name: "正在等待服务重启" })).toBeTruthy();
	expect(screen.queryByRole("link", { name: "系统" })).toBeNull();
	await waitFor(() => expect(reload).toHaveBeenCalledOnce());
	expect(attempts).toBe(2);
});

it("keeps third-party extension updates behind confirmation without marking the migration notice read", async () => {
	let installed = false;
	let installs = 0;
	const entry = {
		source: "alice",
		official: false,
		id: "alice.bridge",
		name: "示例消息桥",
		description: "demo",
		version: "2.0.0",
		apiVersion: 3,
		prerelease: false,
		size: 100,
		state: "updatable",
	};
	mountApp({
		notices: () => [migratedNotice],
		request: async (path, init) => {
			if (path === "/api/ext")
				return jsonResponse({
					extensions: [
						{
							id: entry.id,
							name: entry.name,
							dir: "/tmp/demo",
							state: installed ? "disabled" : "incompatible",
							enabled: false,
							detail: "旧契约不兼容",
						},
					],
					restart: { can: false, code: "source_run", message: "手动重启" },
				});
			if (path === "/api/ext/marketplace")
				return jsonResponse({
					available: true,
					fetchedAt: "2026-11-04T00:00:00Z",
					sources: [{ id: "alice", name: "Alice 的拓展源", official: false, ok: true }],
					extensions: [{ ...entry, state: installed ? "installed" : "updatable" }],
				});
			if (path === "/api/ext/marketplace/install" && init?.method === "POST") {
				expect(JSON.parse(String(init.body))).toEqual({ source: "alice", id: entry.id });
				installed = true;
				installs++;
				return jsonResponse({
					id: entry.id,
					name: entry.name,
					version: entry.version,
					staged: false,
					enabled: false,
					restart: { can: false, code: "source_run", message: "手动重启" },
				});
			}
		},
	});
	await screen.findByText("示例消息桥");
	await userEvent.click(await screen.findByRole("button", { name: "更新" }));
	expect(installs).toBe(0);
	expect(screen.getAllByRole("dialog")).toHaveLength(1);
	expect(screen.getByText(/Alice 的拓展源/)).toBeTruthy();
	await userEvent.click(screen.getByRole("button", { name: "返回" }));
	expect(installs).toBe(0);
	await userEvent.click(screen.getByRole("button", { name: "更新" }));
	await userEvent.click(screen.getByRole("button", { name: "照样更新" }));
	await waitFor(() => expect(installs).toBe(1));
	expect(screen.getByText("数据已迁移完成")).toBeTruthy();
	expect(
		vi.mocked(fetch).mock.calls.filter(([path]) => String(path).endsWith("/acknowledge")),
	).toEqual([]);
});

it("extension notice reads translate while retries preserve raw diagnostics and unavailable entries", async () => {
	let finishRead!: (response: Response) => void;
	const pending = new Promise<Response>((resolve) => {
		finishRead = resolve;
	});
	let reads = 0;
	let marketReads = 0;
	let marketRecovered = false;
	mountApp({
		notices: () => [migratedNotice],
		request: async (path) => {
			if (path === "/api/ext") {
				reads++;
				if (reads === 1) return pending;
				return jsonResponse({
					extensions: [
						{
							id: "alice.bridge",
							name: "消息桥 / 原名",
							dir: "/tmp/bridge",
							state: "incompatible",
							enabled: false,
							detail: "需要契约 v3（原文）",
						},
						{
							id: "alice.feed",
							name: "源 · Original",
							dir: "/tmp/feed",
							state: "incompatible",
							enabled: false,
						},
					],
				});
			}
			if (path === "/api/ext/marketplace") {
				marketReads++;
				return !marketRecovered
					? jsonResponse({ code: "unavailable", message: "索引签名不匹配（原文）" }, 503)
					: jsonResponse({
							available: true,
							fetchedAt: "2026-11-04T00:00:00Z",
							sources: [],
							extensions: [],
						});
			}
		},
	});
	await screen.findByText("正在读取拓展…");
	for (const [locale, label] of [
		["en", "Reading extensions"],
		["ja", "拡張機能を読み込んでいます"],
		["zh-TW", "正在讀取拓展"],
	] as const) {
		act(() => i18n.set({ locale }));
		expect(screen.getByText(`${label}…`)).toBeTruthy();
		expect(reads).toBe(1);
	}
	await act(async () =>
		finishRead(jsonResponse({ code: "unavailable", message: "清单只读（原文）" }, 503)),
	);
	for (const [locale, label] of [
		["en", "Could not read the extension list."],
		["ja", "拡張機能の一覧を読み込めませんでした。"],
		["zh-TW", "無法讀取拓展清單。"],
	] as const) {
		act(() => i18n.set({ locale }));
		expect(screen.getByText(label)).toBeTruthy();
		expect(screen.getByText("清单只读（原文）")).toBeTruthy();
	}
	await userEvent.click(screen.getByRole("button", { name: "重試" }));
	await screen.findByText("索引签名不匹配（原文）");
	for (const [locale, heading, hint, manage] of [
		[
			"en",
			"2 older extensions are unavailable",
			"Could not check for updates. Retry or open extension management.",
			"Manage 消息桥 / 原名",
		],
		[
			"ja",
			"旧バージョンの拡張機能2件が利用できません",
			"更新を確認できません。再試行するか、拡張機能の管理を開いてください。",
			"消息桥 / 原名の管理を開く",
		],
		[
			"zh-TW",
			"2 個舊版拓展暫時無法使用",
			"暫時無法查詢可用更新，請重試或前往拓展管理。",
			"前往消息桥 / 原名拓展管理",
		],
	] as const) {
		const before = marketReads;
		act(() => i18n.set({ locale }));
		await waitFor(() => expect(marketReads).toBe(before + 1));
		expect(screen.getByRole("heading", { name: heading })).toBeTruthy();
		expect(await screen.findByText(hint)).toBeTruthy();
		expect(screen.getByRole("button", { name: manage })).toBeTruthy();
		expect(screen.getByText("需要契约 v3（原文）")).toBeTruthy();
		expect(screen.getByText("索引签名不匹配（原文）")).toBeTruthy();
		expect(reads).toBe(2);
	}
	const beforeRetry = marketReads;
	marketRecovered = true;
	await userEvent.click(screen.getByRole("button", { name: "重試" }));
	await waitFor(() => expect(screen.queryByText("索引签名不匹配（原文）")).toBeNull());
	expect(screen.getByText("消息桥 / 原名")).toBeTruthy();
	expect(screen.getByText("源 · Original")).toBeTruthy();
	expect(screen.queryByRole("button", { name: "更新" })).toBeNull();
	expect(marketReads).toBe(beforeRetry + 1);
	expect(
		vi
			.mocked(fetch)
			.mock.calls.filter(([, init]) => init?.method === "POST")
			.map(([path]) => String(path))
			.filter((path) => path !== "/api/ws/ticket"),
	).toEqual([]);
});

it("translated extension update confirmation retains its source and never installs on language changes or back", async () => {
	let installs = 0;
	const entry = {
		source: "alice",
		official: false,
		id: "alice.bridge",
		name: "消息桥 · Original",
		description: "raw description",
		version: "2.0.0-beta.1",
		apiVersion: 3,
		prerelease: true,
		size: 100,
		state: "updatable",
	};
	mountApp({
		notices: () => [migratedNotice],
		request: async (path, init) => {
			if (path === "/api/ext")
				return jsonResponse({
					extensions: [
						{
							id: entry.id,
							name: entry.name,
							dir: "/tmp/demo",
							state: "incompatible",
							enabled: false,
							detail: "契约太旧（原文）",
						},
					],
				});
			if (path === "/api/ext/marketplace")
				return jsonResponse({
					available: true,
					fetchedAt: "2026-11-04T00:00:00Z",
					sources: [{ id: "alice", name: "Alice 的源 / Original", official: false, ok: true }],
					extensions: [entry],
				});
			if (path === "/api/ext/marketplace/install" && init?.method === "POST") {
				installs++;
				expect(JSON.parse(String(init.body))).toEqual({ source: "alice", id: entry.id });
				return jsonResponse(
					{
						code: "unavailable",
						message: "包校验失败（原文）",
						issues: [{ path: ["sha256"], message: "摘要不符（原文）" }],
					},
					503,
				);
			}
		},
	});
	await screen.findByRole("button", { name: "更新" });
	for (const [locale, heading, update, title, warning, back, confirm] of [
		[
			"en",
			"1 older extension is unavailable",
			"Update",
			"Update third-party extension “消息桥 · Original” to v2.0.0-beta.1?",
			"This extension comes from “Alice 的源 / Original”, not BN. BN only verifies that the installed package matches its source; it does not review what the extension does. Installed extensions run code inside the BN process.",
			"Back",
			"Update anyway",
		],
		[
			"ja",
			"旧バージョンの拡張機能1件が利用できません",
			"更新",
			"サードパーティの拡張機能「消息桥 · Original」をv2.0.0-beta.1に更新しますか？",
			"この拡張機能の配布元は「Alice 的源 / Original」で、BNではありません。BNが保証するのは、インストールするパッケージが配布元のものと一致することだけです。動作内容は審査していません。インストールすると、BNのプロセス内でコードを実行します。",
			"戻る",
			"更新を続行",
		],
		[
			"zh-TW",
			"1 個舊版拓展暫時無法使用",
			"更新",
			"將第三方拓展「消息桥 · Original」更新至 v2.0.0-beta.1？",
			"此拓展來自「Alice 的源 / Original」，並非 BN 發行。BN 只確保安裝的套件與來源提供的套件相符，不審查其行為；安裝後會在 BN 程序內執行程式碼。",
			"返回",
			"仍要更新",
		],
	] as const) {
		act(() => i18n.set({ locale }));
		expect(screen.getByRole("heading", { name: heading })).toBeTruthy();
		await userEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: update }));
		expect(screen.getAllByRole("dialog")).toHaveLength(1);
		expect(screen.getByText(title)).toBeTruthy();
		expect(screen.getByText(warning)).toBeTruthy();
		expect(screen.getByRole("button", { name: confirm })).toBeTruthy();
		expect(installs).toBe(0);
		await userEvent.click(screen.getByRole("button", { name: back }));
		expect(screen.getByText("契约太旧（原文）")).toBeTruthy();
		expect(installs).toBe(0);
	}
	await userEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "更新" }));
	await userEvent.click(screen.getByRole("button", { name: "仍要更新" }));
	await screen.findByText("sha256：摘要不符（原文）");
	for (const [locale, lead] of [
		["en", "Extension update failed:"],
		["ja", "拡張機能を更新できませんでした："],
		["zh-TW", "拓展更新失敗："],
	] as const) {
		act(() => i18n.set({ locale }));
		expect(screen.getByText(lead)).toBeTruthy();
		expect(screen.getByText("sha256：摘要不符（原文）")).toBeTruthy();
		expect(installs).toBe(1);
	}
	expect(
		vi.mocked(fetch).mock.calls.filter(([path]) => String(path).endsWith("/acknowledge")),
	).toEqual([]);
});

it("locks acknowledgement, retains server issues on failure, and retries without closing the unread notice", async () => {
	let resolve!: (response: Response) => void;
	let calls = 0;
	const pending = new Promise<Response>((r) => {
		resolve = r;
	});
	mountApp({
		notices: () => [updateNotice],
		request: async (path, init) => {
			if (path.endsWith("/acknowledge") && init?.method === "POST") {
				calls++;
				return calls === 1 ? pending : jsonResponse({ notices: [] });
			}
		},
	});
	await screen.findByText("本次更新 · 1.0.1");
	await userEvent.click(screen.getByRole("button", { name: "了解" }));
	expect((screen.getByRole("button", { name: "稍后提醒" }) as HTMLButtonElement).disabled).toBe(
		true,
	);
	await userEvent.keyboard("{Escape}");
	await userEvent.click(screen.getByRole("button", { name: "关闭弹窗" }));
	expect(screen.getByText("本次更新 · 1.0.1")).toBeTruthy();
	expect(calls).toBe(1);
	await act(async () =>
		resolve(
			jsonResponse(
				{
					code: "unavailable",
					message: "不可写",
					issues: [{ path: ["notices"], message: "磁盘只读" }],
				},
				503,
			),
		),
	);
	expect(await screen.findByText("不可写：notices：磁盘只读")).toBeTruthy();
	await userEvent.click(screen.getByRole("button", { name: "了解" }));
	await waitFor(() => expect(screen.queryByText("本次更新 · 1.0.1")).toBeNull());
	expect(calls).toBe(2);
});

it("keeps keyboard focus inside the notice and returns it to the unread entry after snoozing", async () => {
	mountApp({ notices: () => [updateNotice] });
	await screen.findByText("本次更新 · 1.0.1");
	await waitFor(() =>
		expect(document.activeElement).toBe(screen.getByRole("button", { name: "稍后提醒" })),
	);
	await userEvent.keyboard("{Shift>}{Tab}{/Shift}");
	expect(document.activeElement).toBe(screen.getByRole("button", { name: "了解" }));
	await userEvent.keyboard("{Tab}");
	expect(document.activeElement).toBe(screen.getByRole("button", { name: "稍后提醒" }));
	await userEvent.keyboard("{Escape}");
	expect(document.activeElement).toBe(screen.getByRole("button", { name: "查看" }));
});

it("ignores an old acknowledgement reply after the backend has switched generations", async () => {
	let left: SystemNotice[] = [updateNotice];
	let startedAt = "2026-11-01T00:00:00Z";
	let details: HealthDetailsResponse = runningDetails;
	let resolve!: (response: Response) => void;
	const pending = new Promise<Response>((r) => {
		resolve = r;
	});
	mountApp({
		notices: () => left,
		details: () => details,
		health: () => ({ status: "ok", version: "test", startedAt, uptime: 0 }),
		request: async (path, init) =>
			path.endsWith("/acknowledge") && init?.method === "POST" ? pending : undefined,
	});
	await screen.findByText("本次更新 · 1.0.1");
	await userEvent.click(screen.getByRole("button", { name: "了解" }));
	startedAt = "2026-11-04T00:00:00Z";
	details = { phase: "migrating", progress: null };
	await act(async () => {
		await qc.invalidateQueries({ queryKey: ["health"] });
	});
	await screen.findByRole("heading", { name: "正在搬家" });
	left = [];
	details = runningDetails;
	await act(async () => {
		await qc.invalidateQueries({ queryKey: ["health", "details"] });
	});
	await screen.findAllByRole("button", { name: /添加一行/ });
	await act(async () => resolve(jsonResponse({ notices: [updateNotice] })));
	expect(screen.queryByText("本次更新 · 1.0.1")).toBeNull();
});

it("explains the required container restart policy before confirming a fresh start", async () => {
	mountApp({
		notices: () => [migratedNotice],
		request: async (path) =>
			path === "/api/ext"
				? jsonResponse({ extensions: [], restart: { can: true, how: "container" } })
				: undefined,
	});
	await screen.findByText("数据已迁移完成");
	await userEvent.click(screen.getByRole("button", { name: "全新开始…" }));
	expect(await screen.findByText(/容器.*自动重启策略/)).toBeTruthy();
});

it("顶栏按当前账号、来源图标、昵称、头像排列，系统页只在平台名旁显示图标", async () => {
	const icon = "data:image/png;base64,AA==";
	mountApp({
		path: "/system",
		request: async (path) => {
			if (path === "/api/accounts")
				return Response.json({
					accounts: [
						{
							sourceKey: "library",
							state: { status: "logged-in", loggedInAt: "2026-11-05T00:00:00Z" },
							account: { name: "北窗", avatar: "face.webp" },
						},
						{ sourceKey: "radio", state: { status: "logged-out" } },
					],
				});
			if (path === "/api/sources")
				return Response.json({
					sources: [
						{
							key: "library",
							status: "running",
							has: { auth: true },
							descriptor: { label: "书库", icon },
						},
						{
							key: "radio",
							status: "running",
							has: { auth: true },
							descriptor: { label: "电台", icon },
						},
					],
				});
		},
	});
	const badge = `img[src="${icon}"]`;
	const row = (await screen.findByText("顶栏显示")).closest("#source-account-library");
	expect(row?.querySelectorAll(badge)).toHaveLength(1);
	expect(row?.querySelector(badge)?.parentElement?.textContent).toBe("书库");
	expect(row?.querySelector('[data-bn="avatar"] img')?.getAttribute("src")).toBe(
		"/api/images/face.webp",
	);
	const trigger = screen.getByRole("button", { name: "来源账号：北窗" });
	const label = within(trigger).getByText("当前账号");
	const name = within(trigger).getByText("北窗");
	const logo = trigger.querySelector(badge);
	const portrait = trigger.querySelector('[data-bn="avatar"] img');
	expect(trigger.querySelectorAll(badge)).toHaveLength(1);
	expect(label.nextElementSibling).toBe(logo);
	expect(logo?.nextElementSibling).toBe(name);
	expect(name.nextElementSibling?.contains(portrait)).toBe(true);
	expect(portrait?.getAttribute("src")).toBe("/api/images/face.webp");
	await userEvent.click(trigger);
	const menuItem = await screen.findByRole("menuitem", { name: "查看书库账号" });
	const logos = menuItem.querySelectorAll<HTMLImageElement>(badge);
	expect(logos).toHaveLength(1);
	const avatar = menuItem.querySelector<HTMLElement>('[data-bn="avatar"]');
	expect(logos[0].width).toBeLessThan(Number.parseFloat(avatar?.style.width ?? "0") / 2);
	// 只裁带徽标的头像。徽标留在裁切区域外，间隙直接透出菜单底色。
	const cropped = avatar?.closest<HTMLElement>('[style*="clip-path"]');
	expect(cropped?.style.clipPath).toMatch(/^path\(.*[AaQqCc]/);
	expect(cropped?.contains(logos[0])).toBe(false);
	expect(logos[0].parentElement?.className).not.toMatch(/\b(?:bg-|shadow-|p-px)/);
	expect(portrait?.closest('[style*="clip-path"]')).toBeNull();
	expect(row?.querySelector('[data-bn="avatar"]')?.closest('[style*="clip-path"]')).toBeNull();

	const guest = screen.getByRole("menuitem", { name: "查看电台账号" });
	const placeholder = guest.querySelector('[style*="clip-path"] svg');
	expect(guest.querySelectorAll(badge)).toHaveLength(1);
	// 占位人像的右肩也要避开缺口，28px 头像内留出 12px 给人像。
	expect(Number(placeholder?.getAttribute("width"))).toBeLessThanOrEqual(12);
	expect(placeholder).not.toBeNull();
});

it("系统账号按来源扫码，默认可排序且不需要进入调整模式", async () => {
	const stamp = "2026-11-05T00:00:00Z";
	const rows: import("@bilibili-notify/contract").AccountView[] = [
		{ sourceKey: "library", state: { status: "logged-out" } },
		{ sourceKey: "later", state: { status: "logged-out" } },
	];
	mountApp({
		path: "/system",
		request: async (path, init) => {
			if (path === "/api/accounts") return Response.json({ accounts: rows });
			if (path === "/api/sources")
				return Response.json({
					sources: rows.map((a) => ({
						key: a.sourceKey,
						status: "running",
						has: { auth: true },
						descriptor: {
							label: a.sourceKey === "library" ? "书库" : "另一个来源",
							shortLabel: "源",
							color: "#888",
							icon: "globe",
						},
					})),
				});
			if (path === "/api/sources/library/auth" && init?.method === "POST") {
				rows[0] = {
					sourceKey: "library",
					state: {
						status: "awaiting-scan",
						qr: { dataUrl: "data:image/png;base64,AA==", expiresAt: stamp },
					},
				};
				return Response.json({ state: rows[0].state });
			}
		},
	});
	await screen.findByText("来源账号");
	expect(screen.queryByRole("button", { name: "调整顺序" })).toBeNull();
	expect(screen.getByRole("button", { name: "拖动排序 书库" })).toBeTruthy();
	await userEvent.click(screen.getByRole("button", { name: "扫码登录书库" }));
	expect((await screen.findByText("书库 · 扫码登录")).closest("[role=dialog]")).not.toBeNull();
	expect(screen.getByAltText("书库登录二维码")).toBeTruthy();
	expect(
		vi
			.mocked(fetch)
			.mock.calls.some(
				([path, init]) => path === "/api/sources/library/auth" && init?.method === "POST",
			),
	).toBe(true);
});

it("排序沿系统草稿保存，失败保稿，保留暂不在册键和重复键", async () => {
	const core = {
		...makeDefaultGlobalSettings(),
		locale: "zh-CN",
		voice: "plain",
		onboarding: { skipped: true },
		accounts: { order: ["dormant", "library", "library", "radio"] },
	};
	const rows = [
		{ sourceKey: "library", state: { status: "logged-out" } },
		{ sourceKey: "radio", state: { status: "logged-out" } },
	];
	const attempts: unknown[] = [];
	let fail = true;
	const nativeRect = HTMLElement.prototype.getBoundingClientRect;
	vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
		this: HTMLElement,
	) {
		if (this.id.startsWith("source-account-")) {
			const index = [...(this.parentElement?.children ?? [])].indexOf(this);
			return new DOMRect(0, index * 90, 800, 90);
		}
		return nativeRect.call(this);
	});
	mountApp({
		path: "/system",
		request: async (path, init) => {
			if (path === "/api/settings" && init?.method === "PATCH") {
				const patch = JSON.parse(String(init.body));
				attempts.push(patch);
				if (fail)
					return Response.json({ code: "unavailable", message: "保存顺序失败" }, { status: 503 });
				core.accounts = patch.core.accounts;
				return Response.json({ core });
			}
			if (path === "/api/settings") return Response.json({ core });
			if (path === "/api/accounts") {
				const keys = [...new Set(core.accounts.order)];
				return Response.json({
					accounts: keys.flatMap((key) => rows.filter((row) => row.sourceKey === key)),
				});
			}
			if (path === "/api/sources")
				return Response.json({
					sources: rows.map((row) => ({
						key: row.sourceKey,
						status: "running",
						has: { auth: true },
						descriptor: {
							label: row.sourceKey === "library" ? "书库" : "电台",
							shortLabel: "源",
							icon: "globe",
						},
					})),
				});
		},
	});
	const handle = await screen.findByRole("button", { name: "拖动排序 书库" });
	handle.focus();
	await userEvent.keyboard("[Space]");
	await userEvent.keyboard("[ArrowDown]");
	await userEvent.keyboard("[Space]");
	expect(await screen.findByText("保存后，电台将成为顶栏显示账号。")).toBeTruthy();
	expect(screen.getByRole("button", { name: "来源账号：书库 · 未登录" })).toBeTruthy();
	await userEvent.click(await screen.findByRole("button", { name: "保存" }));
	expect(await screen.findByText("保存顺序失败")).toBeTruthy();
	expect(attempts[0]).toEqual({
		core: { accounts: { order: ["dormant", "radio", "library", "library"] } },
	});
	expect(screen.getByRole("button", { name: "来源账号：书库 · 未登录" })).toBeTruthy();
	fail = false;
	await userEvent.click(screen.getByRole("button", { name: "关闭" }));
	await userEvent.click(await screen.findByRole("button", { name: "保存" }));
	expect(await screen.findByRole("button", { name: "来源账号：电台 · 未登录" })).toBeTruthy();
});

it("多个来源等待扫码时只打开一个弹窗，可分别继续原码", async () => {
	const rows = ["library", "radio"].map((sourceKey) => ({
		sourceKey,
		state: {
			status: "awaiting-scan",
			qr: { dataUrl: `data:image/png;base64,${sourceKey}`, expiresAt: "2026-11-05T10:00:00Z" },
		},
	}));
	mountApp({
		path: "/system",
		request: async (path) => {
			if (path === "/api/accounts") return Response.json({ accounts: rows });
			if (path === "/api/sources")
				return Response.json({
					sources: rows.map((a) => ({
						key: a.sourceKey,
						status: "running",
						has: { auth: true },
						descriptor: {
							label: a.sourceKey === "library" ? "书库" : "电台",
							shortLabel: "源",
							color: "#888",
							icon: "globe",
						},
					})),
				});
		},
	});
	await screen.findByAltText("书库登录二维码");
	expect(screen.queryByAltText("电台登录二维码")).toBeNull();
	await userEvent.keyboard("{Escape}");
	await userEvent.click(screen.getByRole("button", { name: "继续扫码电台" }));
	expect(await screen.findByAltText("电台登录二维码")).toBeTruthy();
	expect(screen.queryByAltText("书库登录二维码")).toBeNull();
	expect(
		vi
			.mocked(fetch)
			.mock.calls.filter(
				([path, init]) => String(path).startsWith("/api/sources/") && init?.method === "POST",
			),
	).toEqual([]);
});

it("素材库可独立打开，按图片与字体展示已有元数据", async () => {
	const core = {
		...makeDefaultGlobalSettings(),
		locale: "zh-CN",
		voice: "plain",
		onboarding: { skipped: true },
	};
	mountApp({
		path: "/library",
		request: async (path) => {
			if (path === "/api/settings") return Response.json({ core });
			if (path === "/api/library/images") return Response.json({ ok: true, ids: [] });
			if (path === "/api/library/fonts")
				return Response.json({
					ok: true,
					fonts: [{ id: `${"a".repeat(32)}.woff2`, name: "示例字体.woff2", size: 2097152 }],
				});
		},
	});
	expect(await screen.findByText("反复使用的资源，统一整理与分享。")).toBeTruthy();
	expect(screen.getByRole("link", { name: "资源库" }).getAttribute("href")).toBe("/library");
	expect(await screen.findByText("还没有图片")).toBeTruthy();
	await userEvent.click(screen.getAllByRole("button", { name: /^字体/ })[0] as HTMLElement);
	expect(await screen.findByText("示例字体.woff2")).toBeTruthy();
	expect(screen.getByText("2.0 MB · 字体文件")).toBeTruthy();
});

it("素材库图片预览使用鉴权读取的对象地址，并在关闭大图后保留清单", async () => {
	const id = `${"1".repeat(32)}.png`;
	const revoke = vi.fn();
	vi.stubGlobal(
		"URL",
		class extends URL {
			static createObjectURL() {
				return "blob:library-image";
			}
			static revokeObjectURL = revoke;
		},
	);
	const core = {
		...makeDefaultGlobalSettings(),
		locale: "zh-CN",
		voice: "plain",
		onboarding: { skipped: true },
	};
	mountApp({
		path: "/library",
		request: async (path) => {
			if (path === "/api/settings") return Response.json({ core });
			if (path === "/api/library/images") return Response.json({ ok: true, ids: [id] });
			if (path === `/api/library/images/${id}`)
				return new Response(new Blob(["image"], { type: "image/png" }));
		},
	});
	await userEvent.click(await screen.findByRole("button", { name: "预览图片 1" }));
	expect((await screen.findByAltText("素材预览")).getAttribute("src")).toBe("blob:library-image");
	const request = vi
		.mocked(fetch)
		.mock.calls.find(([path]) => path === `/api/library/images/${id}`);
	expect(request?.[1]?.credentials).toBe("include");
	await userEvent.keyboard("{Escape}");
	expect(screen.queryByAltText("素材预览")).toBeNull();
	expect(screen.getByRole("button", { name: "预览图片 1" })).toBeTruthy();
});

it("删除字体先确认，被引用时保留原话与文件，解除引用后可重新删除", async () => {
	const id = `${"a".repeat(32)}.woff2`;
	let fonts = [{ id, name: "使用中的字体.woff2", size: 1024 }];
	let referenced = true;
	let deletes = 0;
	const reason = "该字体被全局默认使用，请先换掉再删除";
	const core = {
		...makeDefaultGlobalSettings(),
		locale: "zh-CN",
		voice: "plain",
		onboarding: { skipped: true },
	};
	mountApp({
		path: "/library",
		request: async (path, init) => {
			if (path === "/api/settings") return Response.json({ core });
			if (path === "/api/library/images") return Response.json({ ok: true, ids: [] });
			if (path === "/api/library/fonts") return Response.json({ ok: true, fonts });
			if (path === `/api/library/fonts/${id}` && init?.method === "DELETE") {
				deletes++;
				if (referenced)
					return Response.json({ code: "conflict", message: reason }, { status: 409 });
				fonts = [];
				return Response.json({ ok: true });
			}
		},
	});
	await screen.findByText("还没有图片");
	await userEvent.click(screen.getAllByRole("button", { name: /^字体/ })[0] as HTMLElement);
	await userEvent.click(await screen.findByRole("button", { name: "删除字体 使用中的字体.woff2" }));
	expect(deletes).toBe(0);
	await userEvent.click(screen.getByRole("button", { name: "取消" }));
	expect(deletes).toBe(0);
	await userEvent.click(screen.getByRole("button", { name: "删除字体 使用中的字体.woff2" }));
	await userEvent.click(screen.getByRole("button", { name: "删除" }));
	expect(await screen.findByText(reason)).toBeTruthy();
	expect(deletes).toBe(1);
	expect(screen.queryByRole("button", { name: "重试删除" })).toBeNull();
	await userEvent.click(screen.getByRole("button", { name: "关闭" }));
	referenced = false;
	await userEvent.click(screen.getByRole("button", { name: "删除字体 使用中的字体.woff2" }));
	await userEvent.click(screen.getByRole("button", { name: "删除" }));
	expect(await screen.findByText("还没有字体")).toBeTruthy();
	expect(deletes).toBe(2);
});

it("确认导入图片失败保留清单，取消后再传同一文件可确认入库，不提交设置", async () => {
	vi.stubGlobal(
		"URL",
		class extends URL {
			static createObjectURL = () => "blob:import-preview";
			static revokeObjectURL = vi.fn();
		},
	);
	const id = `${"2".repeat(32)}.png`;
	let ids: string[] = [];
	let failed = true;
	const core = {
		...makeDefaultGlobalSettings(),
		locale: "zh-CN",
		voice: "plain",
		onboarding: { skipped: true },
	};
	mountApp({
		path: "/library",
		request: async (path, init) => {
			if (path === "/api/settings") return Response.json({ core });
			if (path === "/api/library/images/import-preview")
				return Response.json({ ok: true, name: "sample.png", warnings: [], conflict: false });
			if (path === "/api/library/images" && init?.method === "POST") {
				if (failed)
					return Response.json(
						{ code: "unavailable", message: "上传未完成，请重试" },
						{ status: 503 },
					);
				ids = [id];
				return Response.json({ ok: true, id });
			}
			if (path === "/api/library/images") return Response.json({ ok: true, ids });
		},
	});
	await screen.findByText("还没有图片");
	const input = document.querySelector<HTMLInputElement>('input[type="file"]');
	expect(input).not.toBeNull();
	if (!input) throw new Error("missing upload input");
	const file = new File(["png"], "sample.png", { type: "image/png" });
	const { fireEvent } = await import("@testing-library/react");
	fireEvent.change(input, { target: { files: [file] } });
	await userEvent.click(await screen.findByRole("button", { name: "确认导入" }));
	expect(await screen.findByText("上传未完成，请重试")).toBeTruthy();
	expect(screen.getByText("还没有图片")).toBeTruthy();
	await userEvent.click(screen.getByRole("button", { name: "取消" }));
	failed = false;
	fireEvent.change(input, { target: { files: [file] } });
	await userEvent.click(await screen.findByRole("button", { name: "确认导入" }));
	expect(await screen.findByRole("button", { name: "预览图片 1" })).toBeTruthy();
	expect(screen.queryByText("上传未完成，请重试")).toBeNull();
	expect(
		vi
			.mocked(fetch)
			.mock.calls.some(([path, init]) => path === "/api/settings" && init?.method === "PATCH"),
	).toBe(false);
});

it("图片删除失败可重试，等待响应时不重复发起，成功后刷新清单", async () => {
	const id = `${"3".repeat(32)}.png`;
	let ids = [id],
		deletes = 0;
	let release: (response: Response) => void = () => {};
	const core = {
		...makeDefaultGlobalSettings(),
		locale: "zh-CN",
		voice: "plain",
		onboarding: { skipped: true },
	};
	mountApp({
		path: "/library",
		request: async (path, init) => {
			if (path === "/api/settings") return Response.json({ core });
			if (path === "/api/library/images") return Response.json({ ok: true, ids });
			if (path === `/api/library/images/${id}` && init?.method === "DELETE") {
				deletes++;
				if (deletes === 1)
					return Response.json(
						{ code: "unavailable", message: "删除失败，原文件还在" },
						{ status: 503 },
					);
				return new Promise<Response>((resolve) => {
					release = (response) => {
						ids = [];
						resolve(response);
					};
				});
			}
		},
	});
	await userEvent.click(await screen.findByRole("button", { name: "删除图片 1" }));
	await userEvent.click(screen.getByRole("button", { name: "删除" }));
	expect(await screen.findByText("删除失败，原文件还在")).toBeTruthy();
	await userEvent.click(screen.getByRole("button", { name: "重试删除" }));
	expect(
		((await screen.findByRole("button", { name: "正在删除…" })) as HTMLButtonElement).disabled,
	).toBe(true);
	await userEvent.click(screen.getByRole("button", { name: "正在删除…" }));
	expect(deletes).toBe(2);
	await act(async () => release(Response.json({ ok: true })));
	expect(await screen.findByText("还没有图片")).toBeTruthy();
});

it("素材读取失败不展示旧缓存为空库，重试成功后恢复清单", async () => {
	const id = `${"4".repeat(32)}.png`;
	let failed = false;
	const core = {
		...makeDefaultGlobalSettings(),
		locale: "zh-CN",
		voice: "plain",
		onboarding: { skipped: true },
	};
	mountApp({
		path: "/library",
		request: async (path) => {
			if (path === "/api/settings") return Response.json({ core });
			if (path === "/api/library/images")
				return failed
					? Response.json({ code: "unavailable", message: "暂时无法列举素材" }, { status: 503 })
					: Response.json({ ok: true, ids: [id] });
		},
	});
	await screen.findByRole("button", { name: "预览图片 1" });
	failed = true;
	await act(async () => {
		await qc.invalidateQueries({ queryKey: ["library", "images"] });
	});
	expect(await screen.findByText("素材列表暂时无法读取，请重试。")).toBeTruthy();
	expect(screen.queryByRole("button", { name: "预览图片 1" })).toBeNull();
	expect(screen.queryByText("还没有图片")).toBeNull();
	failed = false;
	await userEvent.click(screen.getByRole("button", { name: "重试" }));
	expect(await screen.findByRole("button", { name: "预览图片 1" })).toBeTruthy();
});

it("迁移提示首次与重新打开时先聚焦正文，Tab后才聚焦操作，关闭返回查看入口", async () => {
	mountApp({ notices: () => [migratedNotice] });
	await screen.findByText("数据已迁移完成");
	const cards = screen.getByRole("button", { name: "前往卡片设置" });
	const dialog = screen.getByRole("dialog");
	await waitFor(() => {
		expect(dialog.contains(document.activeElement)).toBe(true);
		expect(document.activeElement?.matches("button, a[href], summary")).toBe(false);
	});
	await userEvent.keyboard("{Tab}");
	expect(document.activeElement).toBe(cards);
	await userEvent.keyboard("{Shift>}{Tab}{/Shift}");
	expect(document.activeElement).toBe(screen.getByRole("button", { name: "沿用已迁数据" }));
	await userEvent.keyboard("{Tab}");
	expect(document.activeElement).toBe(cards);
	await userEvent.click(screen.getByRole("button", { name: "稍后提醒" }));
	expect(document.activeElement).toBe(screen.getByRole("button", { name: "查看" }));
	await userEvent.click(screen.getByRole("button", { name: "查看" }));
	expect(screen.getByRole("dialog").contains(document.activeElement)).toBe(true);
	expect(document.activeElement?.matches("button, a[href], summary")).toBe(false);
	await userEvent.keyboard("{Escape}");
	expect(document.activeElement).toBe(screen.getByRole("button", { name: "查看" }));
	expect(
		vi
			.mocked(fetch)
			.mock.calls.some(
				([path, init]) => String(path).endsWith("/acknowledge") && init?.method === "POST",
			),
	).toBe(false);
});

it("the document language follows the current locale before login without replacing the login draft or reading protected settings", async () => {
	document.documentElement.lang = "zh-CN";
	mountApp({ session: { authRequired: true, authed: false } });
	await screen.findByRole("button", { name: /登录/ });
	const password = screen.getByPlaceholderText("密码");
	await userEvent.setup().type(password, "test-only-draft");
	for (const locale of ["en", "ja", "zh-TW", "zh-CN"] as const) {
		act(() => i18n.set({ locale, voice: "plain" }));
		expect(document.documentElement.lang).toBe(locale);
		expect(password.isConnected).toBe(true);
		expect((password as HTMLInputElement).value).toBe("test-only-draft");
	}
	expect(vi.mocked(fetch).mock.calls.map(([path]) => String(path))).toEqual(["/api/session"]);
});

it.each([
	["zh-CN", "en", "Username", "Password", "Sign in"],
	["en", "ja", "ユーザー名", "パスワード", "ログイン"],
	["ja", "zh-TW", "使用者名稱", "密碼", "登入"],
	["zh-TW", "zh-CN", "用户名", "密码", "登录"],
] as const)(
	"login adopts server %s after using the remembered %s preference, without changing server settings",
	async (locale, remembered, username, password, login) => {
		const storedLocale = localStorage.getItem("bn.locale");
		const storedVoice = localStorage.getItem("bn.voice");
		try {
			writeLocalePreference(remembered);
			writeVoicePreference("plain");
			mountApp({
				session: { authRequired: true, authed: false },
				text: { locale: readLocalePreference(), voice: readVoicePreference() },
				request: async (path) => {
					if (path === "/api/session/login") return jsonResponse({ ok: true });
					if (path === "/api/settings")
						return jsonResponse({
							core: { ...makeDefaultGlobalSettings(), locale, voice: "plain" },
						});
					return undefined;
				},
			});
			await screen.findByRole("button", { name: login });
			expect(document.documentElement.lang).toBe(remembered);
			expect(vi.mocked(fetch).mock.calls.map(([path]) => String(path))).toEqual(["/api/session"]);
			fireEvent.change(screen.getByPlaceholderText(username), {
				target: { value: "qa-only-owner" },
			});
			fireEvent.change(screen.getByPlaceholderText(password), {
				target: { value: "qa-only-password" },
			});
			await userEvent.click(screen.getByRole("button", { name: login }));
			await waitFor(() => expect(document.documentElement.lang).toBe(locale));
			expect(localStorage.getItem("bn.locale")).toBe(locale);
			expect(localStorage.getItem("bn.voice")).toBe("plain");
			expect(screen.queryByPlaceholderText(password)).toBeNull();
			const requests = vi.mocked(fetch).mock.calls;
			expect(requests.filter(([path]) => String(path) === "/api/session/login")).toHaveLength(1);
			expect(
				requests.some(
					([path, init]) => String(path) === "/api/settings" && init?.method === "PATCH",
				),
			).toBe(false);
		} finally {
			for (const [key, value] of [
				["bn.locale", storedLocale],
				["bn.voice", storedVoice],
			] as const)
				if (value === null) localStorage.removeItem(key);
				else localStorage.setItem(key, value);
		}
	},
);

it("startup translations retain the last migration progress and keep business pages closed until readiness", async () => {
	let failed = false;
	let details: HealthDetailsResponse = {
		phase: "migrating",
		progress: { step: 4, total: 12, label: "原始阶段" },
	};
	mountApp({ details: () => (failed ? Promise.reject(new Error("offline")) : details) });
	await screen.findByRole("heading", { name: "正在搬家" });
	for (const [locale, heading, step] of [
		["en", "Migrating data", "Step 4 / 12"],
		["ja", "データを移行中", "ステップ 4 / 12"],
		["zh-TW", "正在搬移資料", "步驟 4 / 12"],
	] as const) {
		act(() => i18n.set({ locale }));
		expect(screen.getByRole("heading", { name: heading })).toBeTruthy();
		expect(screen.getByRole("progressbar").getAttribute("aria-valuetext")).toBe(step);
		expect(screen.getByText("原始阶段")).toBeTruthy();
		expect(vi.mocked(fetch).mock.calls.some(([path]) => String(path) === "/api/settings")).toBe(
			false,
		);
	}
	failed = true;
	await act(async () => {
		await qc.invalidateQueries({ queryKey: ["health", "details"] });
	});
	for (const [locale, heading, last, step] of [
		["en", "Waiting to reconnect", "Last progress · 原始阶段", "Step 4 / 12"],
		["ja", "再接続を待機中", "最後の進捗 · 原始阶段", "ステップ 4 / 12"],
		["zh-TW", "正在等待重新連線", "最後進度 · 原始阶段", "步驟 4 / 12"],
	] as const) {
		act(() => i18n.set({ locale }));
		expect(screen.getByRole("heading", { name: heading })).toBeTruthy();
		expect(screen.getByText(last)).toBeTruthy();
		expect(screen.getByRole("progressbar").getAttribute("aria-valuetext")).toBe(step);
		expect(vi.mocked(fetch).mock.calls.some(([path]) => String(path) === "/api/settings")).toBe(
			false,
		);
	}
	failed = false;
	details = { phase: "starting", progress: null };
	await userEvent.click(screen.getByRole("button", { name: "重試" }));
	expect(await screen.findByRole("heading", { name: "正在啟動服務" })).toBeTruthy();
	expect(vi.mocked(fetch).mock.calls.some(([path]) => String(path) === "/api/settings")).toBe(
		false,
	);
	details = runningDetails;
	await act(async () => {
		await qc.invalidateQueries({ queryKey: ["health", "details"] });
	});
	expect((await screen.findAllByRole("button", { name: /添加一行/ })).length).toBeGreaterThan(0);
	expect(
		vi.mocked(fetch).mock.calls.some(([path]) => String(path) === "/api/system/generations"),
	).toBe(false);
});

it.each([
	[
		"ja",
		"ご主人様、新しいデータ形式を準備しています。元のデータは大切に残し、完了したらダッシュボードへご案内しますね。",
	],
	["zh-TW", "主人，女僕正在整理新版資料，舊資料會好好保留；完成後會自動帶您進入面板喔。"],
] as const)(
	"%s maid startup hints retain migration progress and keep business pages closed",
	async (locale, hint) => {
		mountApp({
			details: () => ({
				phase: "migrating",
				progress: { step: 2, total: 24, label: "Original 进度 {step}" },
			}),
		});
		const progress = await screen.findByRole("progressbar");
		act(() => i18n.set({ locale, voice: "maid" }));
		expect(screen.getByText(hint)).toBeTruthy();
		expect(screen.getByText("Original 进度 {step}")).toBeTruthy();
		expect(screen.getByRole("progressbar")).toBe(progress);
		expect(progress).toHaveProperty("value", 2);
		expect(progress).toHaveProperty("max", 24);
		expect(
			vi
				.mocked(fetch)
				.mock.calls.some(([path]) =>
					["/api/settings", "/api/subscriptions"].includes(String(path)),
				),
		).toBe(false);
	},
);

it.each([
	[
		"ja",
		"ご主人様、旧データの移行ができましたよ。元のデータも大切に残してあります。このまま使うか、最初から始めるか選んでくださいね。",
	],
	["zh-TW", "主人，舊資料已經搬好了，原本的那份也好好保留著；可以接著使用，也可以全新開始喔。"],
] as const)(
	"%s maid migration notice redraws without acknowledging or starting fresh",
	async (locale, hint) => {
		mountApp({ notices: () => [migratedNotice] });
		await screen.findByText("数据已迁移完成");
		await screen.findAllByRole("button", { name: /添加一行/ });
		const dialog = screen.getByRole("dialog");
		act(() => i18n.set({ locale, voice: "maid" }));
		expect(screen.getByText(hint)).toBeTruthy();
		expect(screen.getByRole("dialog")).toBe(dialog);
		expect(
			vi
				.mocked(fetch)
				.mock.calls.filter(
					([path, init]) => init?.method === "POST" && String(path).startsWith("/api/system/"),
				),
		).toEqual([]);
	},
);

it("startup checking and first-probe failure translate without opening protected business pages", async () => {
	let rejectDetails!: (error: Error) => void;
	const pending = new Promise<HealthDetailsResponse>((_resolve, reject) => {
		rejectDetails = reject;
	});
	mountApp({ details: () => pending });
	await screen.findByRole("heading", { name: "正在确认启动状态" });
	for (const [locale, heading, hint] of [
		[
			"en",
			"Checking startup status",
			"Checking whether the service is ready. Business pages remain closed.",
		],
		["ja", "起動状況を確認中", "サービスの準備状況を確認しています。業務画面はまだ開きません。"],
		["zh-TW", "正在確認啟動狀態", "正在確認服務是否就緒，暫不開啟業務頁面。"],
	] as const) {
		act(() => i18n.set({ locale }));
		expect(screen.getByRole("heading", { name: heading })).toBeTruthy();
		expect(screen.getByText(hint)).toBeTruthy();
		expect(vi.mocked(fetch).mock.calls.some(([path]) => String(path) === "/api/settings")).toBe(
			false,
		);
	}
	await act(async () => rejectDetails(new Error("offline")));
	await screen.findByRole("heading", { name: "暫時無法確認啟動狀態" });
	for (const [locale, heading, unknown, retry] of [
		[
			"en",
			"Startup status unavailable",
			"Could not read startup status. Business pages remain closed.",
			"Retry",
		],
		[
			"ja",
			"起動状況を確認できません",
			"起動状況を取得できないため、業務画面はまだ開きません。",
			"再試行",
		],
		["zh-TW", "暫時無法確認啟動狀態", "無法讀取啟動狀態，尚未開啟業務頁面。", "重試"],
	] as const) {
		act(() => i18n.set({ locale }));
		expect(screen.getByRole("heading", { name: heading })).toBeTruthy();
		expect(screen.getByText(unknown)).toBeTruthy();
		expect(screen.getByRole("button", { name: retry })).toBeTruthy();
		expect(screen.queryByRole("progressbar")).toBeNull();
		expect(vi.mocked(fetch).mock.calls.some(([path]) => String(path) === "/api/settings")).toBe(
			false,
		);
	}
});

it.each([1, 2])(
	"%s translated migration notices preserve follow-ups and snoozing does not acknowledge them",
	async (count) => {
		const migrated = { ...migratedNotice, id: "migrated/raw" };
		let left: SystemNotice[] = count === 1 ? [migrated] : [migrated, updateNotice];
		mountApp({
			notices: () => left,
			request: async (path, init) => {
				if (path === "/api/system/notices/migrated%2Fraw/acknowledge" && init?.method === "POST") {
					left = left.slice(1);
					return jsonResponse({ notices: left });
				}
			},
		});
		await screen.findByText("数据已迁移完成");
		await screen.findAllByRole("button", { name: /添加一行/ });
		for (const [locale, title, skins, master, cards, owner] of [
			[
				"en",
				"Data migration complete",
				"Recreate card skins",
				"Select the owner target again",
				"Open card settings",
				"Select owner target",
			],
			[
				"ja",
				"データの移行が完了しました",
				"カードスキンの作り直しが必要です",
				"管理者の通知先を選び直してください",
				"カード設定へ",
				"管理者の通知先を選択",
			],
			[
				"zh-TW",
				"資料搬移完成",
				"卡片外觀需要重新製作",
				"請重新選擇主人目標",
				"前往卡片設定",
				"選擇主人目標",
			],
		] as const) {
			act(() => i18n.set({ locale }));
			expect(screen.getByText(title)).toBeTruthy();
			expect(screen.getByText(skins)).toBeTruthy();
			expect(screen.getByText(master)).toBeTruthy();
			expect(screen.getByRole("button", { name: cards })).toBeTruthy();
			expect(screen.getByRole("button", { name: owner })).toBeTruthy();
			expect(
				vi
					.mocked(fetch)
					.mock.calls.some(
						([, init]) => init?.method === "POST" && String(init?.body).includes("empty"),
					),
			).toBe(false);
		}
		await userEvent.click(screen.getByRole("button", { name: "稍後提醒" }));
		for (const [locale, label, view] of [
			["en", count === 1 ? "Startup notice · 1 unread" : "Startup notices · 2 unread", "View"],
			["ja", `起動時のお知らせ · 未読${count}件`, "表示"],
			["zh-TW", `啟動提示 · ${count} 則未讀`, "查看"],
		] as const) {
			act(() => i18n.set({ locale }));
			expect(screen.getByText(label)).toBeTruthy();
			expect(screen.getByRole("button", { name: view })).toBeTruthy();
			expect(
				vi
					.mocked(fetch)
					.mock.calls.filter(
						([path, init]) => init?.method === "POST" && String(path).endsWith("/acknowledge"),
					),
			).toHaveLength(0);
		}
		await userEvent.click(screen.getByRole("button", { name: "查看" }));
		expect(await screen.findByText("資料搬移完成")).toBeTruthy();
		await userEvent.click(screen.getByRole("button", { name: "沿用已搬移資料" }));
		await waitFor(() => expect(screen.queryByText("資料搬移完成")).toBeNull());
		expect(
			vi
				.mocked(fetch)
				.mock.calls.filter(
					([path, init]) => init?.method === "POST" && String(path).endsWith("/acknowledge"),
				)
				.map(([path]) => String(path)),
		).toEqual(["/api/system/notices/migrated%2Fraw/acknowledge"]);
	},
);

it.each([
	[
		"updated",
		"Updated · 1.0.1",
		"今回の更新 · 1.0.1",
		"本次更新 · 1.0.1",
		"The service was updated to 1.0.1. Release notes for the versions included in this update are below.",
		"サービスを1.0.1に更新しました。今回の更新に含まれる各バージョンの変更内容を以下に表示します。",
		"服務已更新至 1.0.1。下方列出本次更新所涵蓋版本的說明。",
	],
	[
		"zero",
		"Could not create new data",
		"新しいデータを作成できませんでした",
		"無法建立新資料",
		"Migration from the old data could not finish. The service is still using its previous data.",
		"旧データからの再移行が完了しなかったため、引き続き元のデータを使用しています。",
		"無法完成從舊資料重新搬移，服務仍使用原本的資料。",
	],
	[
		"empty",
		"Could not create new data",
		"新しいデータを作成できませんでした",
		"無法建立新資料",
		"Starting fresh failed. The service is still using its previous data.",
		"新規作成が完了しなかったため、引き続き元のデータを使用しています。",
		"無法完成全新開始，服務仍使用原本的資料。",
	],
	[
		"rollback",
		"Automatically rolled back to a working version",
		"起動できるバージョンへ自動で戻しました",
		"已自動退回可用版本",
		"Version 1.0.2 did not start. The service automatically rolled back to the running version, test.",
		"バージョン1.0.2を起動できなかったため、現在稼働中のtestへ自動で戻しました。",
		"版本 1.0.2 無法啟動，已自動退回目前執行中的 test。",
	],
] as const)(
	"%s notice translates its explanation and preserves original release notes or diagnostics",
	async (kind, enTitle, jaTitle, twTitle, enHint, jaHint, twHint) => {
		const notice: SystemNotice =
			kind === "updated"
				? {
						...updateNotice,
						releases: [
							{
								version: "1.0.1",
								date: "2026-11-04",
								summary: "**历史说明原文**",
								caution: "注意事项原文",
								releaseUrl: "https://example.test/releases/1.0.1",
							},
						],
					}
				: kind === "rollback"
					? {
							id: "receipt/raw",
							kind: "rolled-back",
							createdAt: "2026-11-04T00:00:00Z",
							version: "1.0.2",
						}
					: {
							id: "receipt/raw",
							kind: "generation-failed",
							createdAt: "2026-11-04T00:00:00Z",
							source: kind,
							message: "磁盘空间不足（原文）",
						};
		mountApp({ notices: () => [notice] });
		await screen.findByText(
			kind === "updated"
				? "本次更新 · 1.0.1"
				: kind === "rollback"
					? "已自动退回可用版本"
					: "未能创建新数据",
		);
		await screen.findAllByRole("button", { name: /添加一行/ });
		if (kind === "updated") await screen.findByText("历史说明原文", { selector: "strong" });
		for (const [locale, title, hint, ack] of [
			["en", enTitle, enHint, "Got it"],
			["ja", jaTitle, jaHint, "了解"],
			["zh-TW", twTitle, twHint, "了解"],
		] as const) {
			act(() => i18n.set({ locale }));
			expect(screen.getByText(title)).toBeTruthy();
			expect(screen.getByText(hint)).toBeTruthy();
			expect(screen.getByRole("button", { name: ack })).toBeTruthy();
			if (kind === "updated") {
				expect(screen.getByText("历史说明原文", { selector: "strong" })).toBeTruthy();
				expect(screen.getByText("注意事项原文")).toBeTruthy();
			} else if (kind !== "rollback") expect(screen.getByText("磁盘空间不足（原文）")).toBeTruthy();
			expect(
				vi
					.mocked(fetch)
					.mock.calls.filter(
						([path, init]) => init?.method === "POST" && String(path).endsWith("/acknowledge"),
					),
			).toHaveLength(0);
			expect(
				vi.mocked(fetch).mock.calls.some(([path]) => String(path) === "/api/system/generations"),
			).toBe(false);
		}
	},
);

it("notice read failures translate and retry without marking unknown notices read", async () => {
	let failing = true;
	mountApp({
		notices: () => [updateNotice],
		request: async (path) =>
			path === "/api/system/notices" && failing
				? jsonResponse({ code: "unavailable", message: "读提示失败原文" }, 503)
				: undefined,
	});
	await screen.findByText("读提示失败原文");
	await screen.findAllByRole("button", { name: /添加一行/ });
	for (const [locale, message, retry] of [
		["en", "Could not read startup notices. No notices were marked as read.", "Retry"],
		["ja", "起動時のお知らせを取得できませんでした。既読にはしていません。", "再試行"],
		["zh-TW", "無法讀取啟動提示，未將任何提示標記為已讀。", "重試"],
	] as const) {
		act(() => i18n.set({ locale }));
		expect(screen.getByText(message)).toBeTruthy();
		expect(screen.getByText("读提示失败原文")).toBeTruthy();
		expect(screen.getByRole("button", { name: retry })).toBeTruthy();
		expect(screen.queryByText(/^Startup notices? ·|^起動時のお知らせ ·|^啟動提示 ·/)).toBeNull();
		expect(
			vi.mocked(fetch).mock.calls.filter(([path]) => String(path) === "/api/system/notices"),
		).toHaveLength(1);
	}
	failing = false;
	await userEvent.click(screen.getByRole("button", { name: "重試" }));
	expect(await screen.findByText("本次更新 · 1.0.1")).toBeTruthy();
	expect(
		vi.mocked(fetch).mock.calls.filter(([path]) => String(path) === "/api/system/notices"),
	).toHaveLength(2);
	expect(
		vi
			.mocked(fetch)
			.mock.calls.filter(
				([path, init]) => init?.method === "POST" && String(path).endsWith("/acknowledge"),
			),
	).toHaveLength(0);
});

it.each(["container", "denied", "unknown"] as const)(
	"%s fresh-start explanations translate and returning never creates data",
	async (kind) => {
		mountApp({
			notices: () => [migratedNotice],
			request: async (path) =>
				path === "/api/ext"
					? jsonResponse({
							extensions: [],
							...(kind === "unknown"
								? {}
								: {
										restart:
											kind === "container"
												? { can: true, how: "container" }
												: { can: false, code: "source_run", message: "只能手动重启（原文）" },
									}),
						})
					: undefined,
		});
		await screen.findByText("数据已迁移完成");
		await userEvent.click(screen.getByRole("button", { name: "全新开始…" }));
		if (kind === "container") await screen.findByText(/容器.*自动重启策略/);
		else if (kind === "denied") await screen.findByText("只能手动重启（原文）");
		else await screen.findByText("暂时无法确认重启能力，请重试。");
		for (const [locale, title, consequences, login, create, back, unknown, container] of [
			[
				"en",
				"Start fresh?",
				"The service will restart with new, empty data. Current data will remain where it is.",
				"The dashboard account and password are retained. Old data is not deleted.",
				"Start fresh and restart",
				"Back",
				"Restart capability is unknown. Try again.",
				"For container deployments, configure an automatic restart policy first so the service starts again after exiting.",
			],
			[
				"ja",
				"最初から始めますか？",
				"サービスを再起動し、新しい空のデータを使用します。現在のデータはそのまま保持します。",
				"ダッシュボードのアカウントとパスワードは保持します。旧データは削除しません。",
				"最初から始めて再起動",
				"戻る",
				"再起動できるか確認できません。再試行してください。",
				"コンテナーでは、サービス終了後に再起動できるよう、自動再起動の設定を先に行ってください。",
			],
			[
				"zh-TW",
				"確認全新開始？",
				"服務將重新啟動並使用全新的空白資料，目前資料會保留在原處。",
				"面板帳號與密碼會保留，舊資料不會刪除。",
				"確認全新開始並重新啟動",
				"返回",
				"暫時無法確認重新啟動能力，請重試。",
				"容器部署請先設定自動重新啟動策略，服務結束後才會再次啟動。",
			],
		] as const) {
			act(() => i18n.set({ locale }));
			expect(screen.getByText(title)).toBeTruthy();
			expect(screen.getByText(consequences)).toBeTruthy();
			expect(screen.getByText(login)).toBeTruthy();
			expect(screen.getByRole("button", { name: back })).toBeTruthy();
			expect((screen.getByRole("button", { name: create }) as HTMLButtonElement).disabled).toBe(
				kind !== "container",
			);
			if (kind === "container") expect(screen.getByText(container)).toBeTruthy();
			else if (kind === "denied") expect(screen.getByText("只能手动重启（原文）")).toBeTruthy();
			else expect(screen.getByText(unknown)).toBeTruthy();
			expect(
				vi.mocked(fetch).mock.calls.some(([path]) => String(path) === "/api/system/generations"),
			).toBe(false);
		}
		await userEvent.click(screen.getByRole("button", { name: "返回" }));
		expect(await screen.findByText("資料搬移完成")).toBeTruthy();
		expect(
			vi.mocked(fetch).mock.calls.some(([path]) => String(path) === "/api/system/generations"),
		).toBe(false);
		expect(
			vi
				.mocked(fetch)
				.mock.calls.filter(
					([path, init]) => init?.method === "POST" && String(path).endsWith("/acknowledge"),
				),
		).toHaveLength(0);
	},
);

it.each(["timed-out", "fell-back"] as const)(
	"%s generation wait translates and its recovery action never resubmits the generation",
	async (outcome) => {
		let stage: "old" | "ready" | "fallback" = "old";
		const reload = vi.spyOn(browser, "reload").mockImplementation(() => {});
		mountApp({
			notices: () => [migratedNotice],
			health: () => ({
				status: "ok",
				version: stage === "fallback" ? "0.9.9" : "test",
				startedAt: stage === "old" ? "2026-11-01T00:00:00Z" : "2026-11-04T00:00:00Z",
				uptime: 0,
			}),
			request: async (path, init) => {
				if (path === "/api/ext")
					return jsonResponse({ extensions: [], restart: { can: true, how: "desktop" } });
				if (path === "/api/system/generations" && init?.method === "POST") {
					if (outcome === "fell-back") stage = "fallback";
					return jsonResponse({
						restarting: true,
						startedAt: "2026-11-01T00:00:00Z",
						version: "test",
					});
				}
			},
		});
		await screen.findByText("数据已迁移完成");
		await userEvent.click(screen.getByRole("button", { name: "全新开始…" }));
		await waitFor(() =>
			expect(
				(screen.getByRole("button", { name: "确认全新开始并重启" }) as HTMLButtonElement).disabled,
			).toBe(false),
		);
		vi.useFakeTimers();
		try {
			await act(async () => {
				fireEvent.click(screen.getByRole("button", { name: "确认全新开始并重启" }));
			});
			if (outcome === "timed-out")
				await act(async () => {
					await vi.advanceTimersByTimeAsync(91000);
				});
			for (const [locale, timedOut, fellBack, waitLabel, reloadLabel] of [
				[
					"en",
					"The new service process has not appeared yet. Check that another program will restart the service automatically.",
					"The service fell back to 0.9.9. Reload this version to see the result.",
					"Keep waiting",
					"Reload current version",
				],
				[
					"ja",
					"新しいサービスプロセスを確認できません。外部プログラムが自動で再起動する設定になっているか確認してください。",
					"サービスは0.9.9に戻りました。このバージョンを再読み込みして結果を確認してください。",
					"待機を続ける",
					"現在のバージョンを再読み込み",
				],
				[
					"zh-TW",
					"尚未等到新的服務程序，請確認是否有外部程式會自動重新啟動服務。",
					"服務已退回 0.9.9，請重新載入目前版本查看結果。",
					"繼續等待",
					"重新載入目前版本",
				],
			] as const) {
				act(() => i18n.set({ locale }));
				expect(screen.getByText(outcome === "timed-out" ? timedOut : fellBack)).toBeTruthy();
				expect(
					screen.getByRole("button", { name: outcome === "timed-out" ? waitLabel : reloadLabel }),
				).toBeTruthy();
				expect(screen.queryByRole("banner")).toBeNull();
				expect(reload).not.toHaveBeenCalled();
				expect(
					vi
						.mocked(fetch)
						.mock.calls.filter(
							([path, init]) =>
								String(path) === "/api/system/generations" && init?.method === "POST",
						),
				).toHaveLength(1);
			}
			if (outcome === "timed-out") {
				stage = "ready";
				await act(async () => {
					fireEvent.click(screen.getByRole("button", { name: "繼續等待" }));
				});
			} else fireEvent.click(screen.getByRole("button", { name: "重新載入目前版本" }));
			expect(reload).toHaveBeenCalledOnce();
			expect(
				vi
					.mocked(fetch)
					.mock.calls.filter(
						([path, init]) => String(path) === "/api/system/generations" && init?.method === "POST",
					),
			).toHaveLength(1);
		} finally {
			cleanup();
			useRestartStore.getState().dismiss();
			vi.clearAllTimers();
			vi.useRealTimers();
		}
	},
);
