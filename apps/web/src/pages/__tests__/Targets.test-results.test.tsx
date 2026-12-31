import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
/**
 * 「测试连通 / 测试推送」的结果怎么显示(ADR-0026)。
 *
 * 这两个接口都是「试一次、回报结果」:照旧回 200,体是 `Result<{ latencyMs }>` ——
 * 通了带 `latencyMs`;没通带 `code` + `message`,面板读 `message` 显示(不再读 `err`)。
 * 「这个平台没有探测协议」(如 webhook)是失败那一支的 `unsupported`:既不是通、也不是不通,
 * 面板清掉进行中的状态、只提示一句,不打红叉。
 *
 * 只钉线上的形状。盘上存的 `probeState.message`(连接卡上「上次测试失败 — …」那一句)不在这里。
 */
import { snapshotFor } from "../../__tests__/platform-snapshot";
// @vitest-environment jsdom
import { renderWithQueryClient } from "../../__tests__/test-query";
import {
	builtinAdapters,
	builtinCandidatesResponse,
} from "../../types/__tests__/connection-fixtures";
import type { Connection, PushTarget } from "../../types/domain";
import Targets from "../Targets";

vi.mock("../../services/api", () => ({
	api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() },
	ApiError: class extends Error {},
}));

import { i18n } from "../../i18n";
import { api } from "../../services/api";

beforeEach(() => i18n.set({ locale: "zh-CN", voice: "plain" }));

const ONEBOT_ID = "11111111-1111-4111-8111-111111111111";
const WEBHOOK_ID = "33333333-3333-4333-8333-333333333333";

const ONEBOT_CONNECTION = {
	id: ONEBOT_ID,
	name: "家里那台 OneBot",
	enabled: true,
	adapterKey: "onebot",
	platform: "onebot",
	platformSnapshot: snapshotFor("onebot"),
	settings: { transport: "http", baseUrl: "http://127.0.0.1:5700", accessToken: "" },
} as unknown as Connection;

const WEBHOOK_CONNECTION = {
	id: WEBHOOK_ID,
	name: "飞书群机器人",
	enabled: true,
	adapterKey: "webhook",
	platform: "feishu",
	platformSnapshot: snapshotFor("feishu"),
	settings: { url: "https://open.feishu.cn/hook/abcdef", provider: "feishu", headers: {} },
} as unknown as Connection;

const MANAGED_TARGET = {
	id: "44444444-4444-4444-8444-444444444444",
	name: "飞书群机器人 · 投递",
	connectionId: WEBHOOK_ID,
	kind: "endpoint",
	enabled: true,
	managedBy: "connection",
	session: {},
} as unknown as PushTarget;

function renderPage(connections: Connection[], targets: PushTarget[]) {
	vi.mocked(api.get).mockImplementation(async (url: string) => {
		if (url === "/api/adapters") return { adapters: builtinAdapters };
		const candidates = builtinCandidatesResponse(url);
		if (candidates) return candidates;
		if (url === "/api/connections") return connections;
		if (url === "/api/targets") return targets;
		return [];
	});
	return renderWithQueryClient(<Targets />);
}

afterEach(() => {
	cleanup();
	vi.useRealTimers();
	vi.clearAllMocks();
});

it("目标测试可选择语音并保留平台回应，不再把所有能力发送成文本", async () => {
	const target = {
		id: MANAGED_TARGET.id,
		name: "测试群",
		connectionId: ONEBOT_ID,
		kind: "session",
		scope: "group",
		address: "123",
		enabled: true,
	} as PushTarget;
	renderPage([ONEBOT_CONNECTION], [target]);
	const card = await screen.findByRole("article", { name: "测试群" });
	fireEvent.click(within(card).getByRole("button", { name: "测试" }));
	const dialog = await screen.findByRole("dialog");
	fireEvent.click(within(dialog).getByRole("button", { name: /语音/ }));
	expect(within(dialog).getByText("1 秒提示音 · SILK")).toBeTruthy();
	vi.mocked(api.post).mockResolvedValueOnce({ ok: true, latencyMs: 9 });
	fireEvent.click(within(dialog).getByRole("button", { name: "发送测试" }));
	expect(await within(dialog).findByText("平台已接收 · 9ms")).toBeTruthy();
	expect(api.post).toHaveBeenCalledWith(`/api/targets/${target.id}/test`, { capability: "audio" });
	expect(screen.getByRole("dialog")).toBe(dialog);
});

it("艾特全体必须先确认通知与额度，结果不明时提示先检查会话", async () => {
	const target = {
		id: MANAGED_TARGET.id,
		name: "测试群",
		connectionId: ONEBOT_ID,
		kind: "session",
		scope: "group",
		address: "123",
		enabled: true,
	} as PushTarget;
	renderPage([ONEBOT_CONNECTION], [target]);
	fireEvent.click(
		within(await screen.findByRole("article", { name: "测试群" })).getByRole("button", {
			name: "测试",
		}),
	);
	const dialog = await screen.findByRole("dialog");
	fireEvent.click(within(dialog).getByRole("button", { name: /艾特全体/ }));
	const send = within(dialog).getByRole("button", { name: "发送测试" });
	expect(send.hasAttribute("disabled")).toBe(true);
	fireEvent.click(within(dialog).getByRole("checkbox", { name: /消耗平台当日额度/ }));
	expect(send.hasAttribute("disabled")).toBe(false);
	vi.mocked(api.post).mockResolvedValueOnce({
		ok: false,
		code: "indeterminate",
		message: "平台等待审核",
	});
	fireEvent.click(send);
	expect(await within(dialog).findByText(/发送结果待确认，请先检查会话/)).toBeTruthy();
	expect(api.post).toHaveBeenCalledOnce();
	expect(api.post).toHaveBeenCalledWith(`/api/targets/${target.id}/test`, {
		capability: "atAll",
		confirmAtAll: true,
	});
});

it("发送提示后等待当前会话回传，关闭弹窗撤销测试会话", async () => {
	vi.mocked(api.delete).mockResolvedValueOnce(undefined);
	const target = {
		id: MANAGED_TARGET.id,
		name: "测试群",
		connectionId: ONEBOT_ID,
		kind: "session",
		scope: "group",
		address: "123",
		enabled: true,
	} as PushTarget;
	const reception = {
		id: "55555555-5555-4555-8555-555555555555",
		state: "pending",
		reply: "BN-abcd1234",
		expiresAt: "2026-11-17T00:00:00.000Z",
	};
	renderPage([ONEBOT_CONNECTION], [target]);
	const get = vi.mocked(api.get).getMockImplementation();
	vi.mocked(api.get).mockImplementation(async (url) =>
		url === `/api/targets/${target.id}/test/${reception.id}`
			? { ...reception, state: "received" }
			: get?.(url),
	);
	fireEvent.click(
		within(await screen.findByRole("article", { name: "测试群" })).getByRole("button", {
			name: "测试",
		}),
	);
	const dialog = await screen.findByRole("dialog");
	fireEvent.click(within(dialog).getByRole("button", { name: /接收消息/ }));
	vi.mocked(api.post).mockResolvedValueOnce({ ok: true, latencyMs: 9, reception });
	fireEvent.click(within(dialog).getByRole("button", { name: "开始接收测试" }));
	expect(await within(dialog).findByText("提示已发送，等待您回复")).toBeTruthy();
	expect(within(dialog).queryByText("已收到当前会话的回传")).toBeNull();
	expect(
		await within(dialog).findByText("已收到当前会话的回传", {}, { timeout: 2000 }),
	).toBeTruthy();
	fireEvent.click(within(dialog).getByRole("button", { name: "关闭" }));
	expect(api.delete).toHaveBeenCalledWith(`/api/targets/${target.id}/test/${reception.id}`);
});

it("关闭时仍在发送的接收测试，稍后返回也会被取消", async () => {
	const target = {
		id: MANAGED_TARGET.id,
		name: "测试群",
		connectionId: ONEBOT_ID,
		kind: "session",
		scope: "group",
		address: "123",
		enabled: true,
	} as PushTarget;
	renderPage([ONEBOT_CONNECTION], [target]);
	fireEvent.click(
		within(await screen.findByRole("article", { name: "测试群" })).getByRole("button", {
			name: "测试",
		}),
	);
	const dialog = await screen.findByRole("dialog");
	fireEvent.click(within(dialog).getByRole("button", { name: /接收消息/ }));
	let finish!: (value: unknown) => void;
	vi.mocked(api.post).mockImplementationOnce(
		() =>
			new Promise((resolve) => {
				finish = resolve;
			}),
	);
	vi.mocked(api.delete).mockResolvedValueOnce(undefined);
	fireEvent.click(within(dialog).getByRole("button", { name: "开始接收测试" }));
	await within(dialog).findByText("发送中…", { selector: "div" });
	fireEvent.click(within(dialog).getByRole("button", { name: "关闭" }));
	await act(async () =>
		finish({
			ok: true,
			latencyMs: 9,
			reception: {
				id: "late-session",
				state: "pending",
				reply: "BN-test",
				expiresAt: "2026-11-17T00:00:00.000Z",
			},
		}),
	);
	expect(api.delete).toHaveBeenCalledWith(`/api/targets/${target.id}/test/late-session`);
	expect(screen.queryByRole("dialog")).toBeNull();
});

it.each([
	["测试", ONEBOT_CONNECTION, [], "连通 · 12ms"],
	["发送测试", WEBHOOK_CONNECTION, [MANAGED_TARGET], "已送达 · 12ms"],
] as const)(
	"离开推送目标页时取消「%s」的结果倒计时",
	async (label, connection, targets, result) => {
		const { unmount } = renderPage([connection], [...targets]);
		const button = await screen.findByRole("button", { name: label });
		vi.mocked(api.post).mockResolvedValueOnce({ ok: true, latencyMs: 12 });
		vi.useFakeTimers();
		await act(async () => {
			fireEvent.click(button);
			await vi.advanceTimersByTimeAsync(0);
		});
		expect(screen.getByText(result)).toBeTruthy();
		unmount();
		expect(vi.getTimerCount()).toBe(0);
	},
);

it("重试连接时保留进行中状态，离开页面后才返回的结果不再启动倒计时", async () => {
	const { unmount } = renderPage([ONEBOT_CONNECTION], []);
	const button = await screen.findByRole("button", { name: "测试" });
	let finish!: (value: unknown) => void;
	const retry = new Promise((resolve) => {
		finish = resolve;
	});
	vi.mocked(api.post).mockResolvedValueOnce({ ok: true, latencyMs: 12 }).mockReturnValueOnce(retry);
	vi.useFakeTimers();
	await act(async () => fireEvent.click(button));
	expect(screen.getByRole("button", { name: "已连通" })).toBeTruthy();
	fireEvent.click(button);
	await act(async () => vi.advanceTimersByTimeAsync(2000));
	expect(screen.getByRole("button", { name: "测试中…" }).hasAttribute("disabled")).toBe(true);
	unmount();
	await act(async () => {
		finish({ ok: true, latencyMs: 24 });
		await vi.advanceTimersByTimeAsync(0);
	});
	expect(vi.getTimerCount()).toBe(0);
});

it("切换连接后各自保留两秒结果，托管目标与所属连接同时恢复", async () => {
	renderPage([ONEBOT_CONNECTION, WEBHOOK_CONNECTION], [MANAGED_TARGET]);
	const probe = await screen.findByRole("button", { name: "测试" });
	const rail = within(screen.getByRole("complementary"));
	vi.mocked(api.post)
		.mockResolvedValueOnce({ ok: true, latencyMs: 12 })
		.mockResolvedValueOnce({ ok: true, latencyMs: 34 });
	vi.useFakeTimers();
	await act(async () => fireEvent.click(probe));
	await act(async () => vi.advanceTimersByTimeAsync(1000));
	fireEvent.click(rail.getByRole("button", { name: /飞书群机器人/ }));
	await act(async () => fireEvent.click(screen.getByRole("button", { name: "发送测试" })));
	fireEvent.click(rail.getByRole("button", { name: /家里那台 OneBot/ }));
	expect(screen.getByRole("button", { name: "已连通" })).toBeTruthy();
	await act(async () => vi.advanceTimersByTimeAsync(1000));
	expect(screen.getByRole("button", { name: "测试" })).toBeTruthy();
	fireEvent.click(rail.getByRole("button", { name: /飞书群机器人/ }));
	expect(screen.getAllByRole("button", { name: "已送达" })).toHaveLength(2);
	await act(async () => vi.advanceTimersByTimeAsync(1000));
	expect(screen.queryByRole("button", { name: "已送达" })).toBeNull();
	expect(screen.getByRole("button", { name: "发送测试" })).toBeTruthy();
});

describe("测试连通(连接自己的探测)", () => {
	async function clickTest(): Promise<void> {
		fireEvent.click(await screen.findByRole("button", { name: "测试" }));
	}

	it("通了 → 「连通 · 耗时」", async () => {
		renderPage([ONEBOT_CONNECTION], []);
		vi.mocked(api.post).mockResolvedValueOnce({ ok: true, latencyMs: 12 });
		await clickTest();
		expect(await screen.findByText("连通 · 12ms")).toBeTruthy();
		expect(api.post).toHaveBeenCalledWith(`/api/connections/${ONEBOT_ID}/probe`, {});
	});

	it("没通 → 「失败:」加服务端的 message(读 message、不再读 err)", async () => {
		renderPage([ONEBOT_CONNECTION], []);
		vi.mocked(api.post).mockResolvedValueOnce({
			ok: false,
			code: "unavailable",
			message: "拒绝连接",
		});
		await clickTest();
		expect(await screen.findByText("失败:拒绝连接")).toBeTruthy();
	});

	it("这个平台没有探测协议(unsupported)→ 只提示一句,进行中的状态清掉、不打红叉", async () => {
		renderPage([ONEBOT_CONNECTION], []);
		vi.mocked(api.post).mockResolvedValueOnce({
			ok: false,
			code: "unsupported",
			message: "该平台不支持连接探测",
		});
		await clickTest();
		expect(await screen.findByText("该平台不支持连接探测")).toBeTruthy();
		// 按钮回到「测试」,不是「失败」/「测试中…」。
		expect(screen.getByRole("button", { name: "测试" })).toBeTruthy();
		expect(screen.queryByRole("button", { name: "失败" })).toBeNull();
	});
});

describe("测试推送(webhook 连接的「发送测试」)", () => {
	it("送达 → 「已送达 · 耗时」", async () => {
		renderPage([WEBHOOK_CONNECTION], [MANAGED_TARGET]);
		vi.mocked(api.post).mockResolvedValueOnce({ ok: true, latencyMs: 34 });
		fireEvent.click(await screen.findByRole("button", { name: "发送测试" }));
		expect(await screen.findByText("已送达 · 34ms")).toBeTruthy();
		// 目标 id 在路径里,体里只剩 kind(ADR-0036)。
		expect(api.post).toHaveBeenCalledWith(`/api/targets/${MANAGED_TARGET.id}/test`, {
			kind: "text",
		});
	});

	it("没送达 → 「失败:」加服务端的 message", async () => {
		renderPage([WEBHOOK_CONNECTION], [MANAGED_TARGET]);
		vi.mocked(api.post).mockResolvedValueOnce({
			ok: false,
			code: "unavailable",
			message: "群不存在",
		});
		fireEvent.click(await screen.findByRole("button", { name: "发送测试" }));
		await waitFor(() => expect(screen.getByText("失败:群不存在")).toBeTruthy());
	});
});

it.each([
	[
		{ ok: true, latencyMs: 12 },
		"Connected · 12ms",
		"接続できました · 12ms",
		"已連通 · 12ms",
		"Connected",
		"接続済み",
		"已連通",
	],
	[
		{ ok: false, code: "unavailable", message: "原始诊断" },
		"Failed: 原始诊断",
		"失敗: 原始诊断",
		"失敗：原始诊断",
		"Failed",
		"失敗",
		"失敗",
	],
] as const)(
	"connection test feedback follows the current language without probing again (%s)",
	async (response, en, ja, tw, enButton, jaButton, twButton) => {
		i18n.set({ locale: "en", voice: "plain" });
		renderPage([ONEBOT_CONNECTION], []);
		vi.mocked(api.post).mockResolvedValueOnce(response);
		fireEvent.click(await screen.findByRole("button", { name: "Test" }));
		await screen.findByText(en);
		for (const [locale, text, button] of [
			["ja", ja, jaButton],
			["zh-TW", tw, twButton],
			["en", en, enButton],
		] as const) {
			act(() => i18n.set({ locale }));
			expect(screen.getByText(text)).toBeTruthy();
			expect(screen.getByRole("button", { name: button })).toBeTruthy();
			expect(screen.getByRole("region", { name: "家里那台 OneBot" })).toBeTruthy();
		}
		expect(api.post).toHaveBeenCalledOnce();
		expect(api.post).toHaveBeenCalledWith(`/api/connections/${ONEBOT_ID}/probe`, {});
		expect(api.put).not.toHaveBeenCalled();
		expect(api.delete).not.toHaveBeenCalled();
	},
);

it("endpoint delivery feedback translates while retaining the managed target and sending only once", async () => {
	i18n.set({ locale: "en", voice: "plain" });
	renderPage([WEBHOOK_CONNECTION], [MANAGED_TARGET]);
	vi.mocked(api.post).mockResolvedValueOnce({ ok: true, latencyMs: 34 });
	fireEvent.click(await screen.findByRole("button", { name: "Send test" }));
	await screen.findByText("Delivered · 34ms");
	for (const [locale, text, button] of [
		["ja", "配信できました · 34ms", "配信済み"],
		["zh-TW", "已送達 · 34ms", "已送達"],
		["en", "Delivered · 34ms", "Delivered"],
	] as const) {
		act(() => i18n.set({ locale }));
		expect(screen.getByText(text)).toBeTruthy();
		expect(screen.getAllByRole("button", { name: button }).length).toBeGreaterThan(0);
		expect(screen.getByRole("region", { name: "飞书群机器人" })).toBeTruthy();
	}
	expect(api.post).toHaveBeenCalledOnce();
	expect(api.post).toHaveBeenCalledWith(`/api/targets/${MANAGED_TARGET.id}/test`, { kind: "text" });
});

it("connection lists and stored target status translate without changing the selected connection or raw addresses", async () => {
	i18n.set({ locale: "en", voice: "plain" });
	const second = {
		...ONEBOT_CONNECTION,
		id: WEBHOOK_ID,
		name: "原连接乙",
		probeState: { status: "unreachable", message: "原连接诊断" },
	} as Connection;
	const target = (
		id: string,
		connectionId: string,
		name: string,
		address: string,
		reachability: unknown,
	) =>
		({
			id,
			connectionId,
			name,
			address,
			kind: "session",
			scope: "group",
			enabled: true,
			reachability,
		}) as PushTarget;
	renderPage(
		[ONEBOT_CONNECTION, second],
		[
			target("t1", ONEBOT_ID, "原目标甲", "raw-group-one", { status: "reachable", latencyMs: 3 }),
			target("t2", WEBHOOK_ID, "原目标乙", "raw-group-two", {
				status: "unreachable",
				message: "原目标诊断",
			}),
			target("t3", WEBHOOK_ID, "原目标丙", "raw-group-three", {
				status: "reachable",
				latencyMs: 17,
			}),
		],
	);
	await screen.findByText("Push connections");
	expect(await screen.findByText(/ · 1 target$/)).toBeTruthy();
	expect(await screen.findByText(/ · 2 targets$/)).toBeTruthy();
	const connectionButton = screen.getAllByRole("button", { name: /原连接乙/ })[0];
	if (!connectionButton) throw new Error("The second connection is missing");
	fireEvent.click(connectionButton);
	const selected = screen.getByRole("region", { name: "原连接乙" });
	for (const [locale, title, lastProbe, lastFailure, lastSuccess, group] of [
		[
			"ja",
			"プッシュ接続",
			"前回の接続テスト失敗 — 原连接诊断",
			"前回の配信失敗 — 原目标诊断",
			"前回の配信成功 · 17ms",
			"グループ",
		],
		[
			"zh-TW",
			"推播連線",
			"上次測試失敗 — 原连接诊断",
			"上次推播失敗 — 原目标诊断",
			"上次推播成功 · 17ms",
			"群組",
		],
		[
			"en",
			"Push connections",
			"Last test failed — 原连接诊断",
			"Last push failed — 原目标诊断",
			"Last push succeeded · 17ms",
			"Group",
		],
	] as const) {
		act(() => i18n.set({ locale }));
		expect(screen.getByText(title)).toBeTruthy();
		expect(screen.getByRole("region", { name: "原连接乙" })).toBe(selected);
		expect(screen.getByText(lastProbe)).toBeTruthy();
		expect(screen.getByText(lastFailure)).toBeTruthy();
		expect(screen.getByText(lastSuccess)).toBeTruthy();
		expect(screen.getAllByText(group).length).toBeGreaterThan(0);
		expect(screen.getByText(/raw-group-two/)).toBeTruthy();
		expect(screen.getByText("原目标乙")).toBeTruthy();
	}
	expect(api.post).not.toHaveBeenCalled();
	expect(api.put).not.toHaveBeenCalled();
	expect(api.delete).not.toHaveBeenCalled();
});

it("a managed endpoint without its target translates its guidance and does not send a test to an absent target", async () => {
	i18n.set({ locale: "en", voice: "plain" });
	renderPage([WEBHOOK_CONNECTION], []);
	fireEvent.click(await screen.findByRole("button", { name: "Send test" }));
	for (const [locale, empty, warning] of [
		[
			"en",
			"Saving the connection creates its default delivery target automatically.",
			"Save the connection first; the system will create a default delivery target automatically.",
		],
		[
			"ja",
			"接続を保存すると、標準の送信先が自動作成されます。",
			"先に接続を保存してください。標準の送信先が自動作成されます。",
		],
		[
			"zh-TW",
			"儲存連線後，系統會自動建立預設投遞目標。",
			"請先儲存連線，系統會自動建立預設投遞目標。",
		],
	] as const) {
		act(() => i18n.set({ locale }));
		expect(await screen.findByText(warning)).toBeTruthy();
		expect(screen.getByText(empty)).toBeTruthy();
		expect(screen.getByRole("region", { name: "飞书群机器人" })).toBeTruthy();
	}
	expect(api.post).not.toHaveBeenCalled();
	expect(api.delete).not.toHaveBeenCalled();
});

it("empty connection guidance follows the language without creating resources", async () => {
	i18n.set({ locale: "en", voice: "plain" });
	renderPage([], []);
	for (const [locale, title, hint, button] of [
		[
			"en",
			"No connections",
			"Create a connection, then configure push targets for it.",
			"+ New connection",
		],
		[
			"ja",
			"接続がありません",
			"先に接続を作成してから、送信先を設定してください。",
			"+ 接続を追加",
		],
		["zh-TW", "尚無連線", "請先新增連線，再設定它的推播目標。", "+ 新增連線"],
	] as const) {
		act(() => i18n.set({ locale }));
		expect(await screen.findByText(title)).toBeTruthy();
		expect(screen.getByText(hint)).toBeTruthy();
		expect(screen.getByRole("button", { name: button })).toBeTruthy();
	}
	expect(api.post).not.toHaveBeenCalled();
	expect(api.put).not.toHaveBeenCalled();
});

it.each(["connection", "target", "managed"] as const)(
	"translated %s removal confirmation preserves its subject and cancellation sends no request",
	async (kind) => {
		i18n.set({ locale: "en", voice: "plain" });
		const target = {
			id: MANAGED_TARGET.id,
			name: "原目标甲",
			connectionId: ONEBOT_ID,
			kind: "session",
			scope: "group",
			address: "10001",
			enabled: true,
		} as PushTarget;
		const managed = kind === "managed";
		renderPage(
			managed ? [WEBHOOK_CONNECTION] : [ONEBOT_CONNECTION],
			managed ? [MANAGED_TARGET] : [target],
		);
		const subject =
			kind === "target" ? "原目标甲" : managed ? WEBHOOK_CONNECTION.name : ONEBOT_CONNECTION.name;
		const header = await screen.findByRole("region", {
			name: managed ? WEBHOOK_CONNECTION.name : ONEBOT_CONNECTION.name,
		});
		const headerDelete = within(header).getByRole("button", { name: "Delete" });
		const button =
			kind === "target"
				? screen.getAllByRole("button", { name: "Delete" }).find((b) => b !== headerDelete)
				: headerDelete;
		if (!button) throw new Error("Removal button missing");
		fireEvent.click(button);
		const dialog = await screen.findByRole("dialog");

		const hints = {
			en: {
				managed:
					"This connection’s managed targets will also be deleted, and subscription references will be cleared.",
				connection:
					"Deletion fails while push targets reference this connection. Delete those targets first.",
				target:
					"References in subscription routes will become empty, so pushes will skip this target.",
			},
			ja: {
				managed: "この接続が管理する送信先も削除され、購読側の参照も解除されます。",
				connection:
					"送信先から参照されている接続は削除できません。先に該当する送信先を削除してください。",
				target: "購読ルートの参照先が空になり、この送信先への配信はスキップされます。",
			},
			"zh-TW": {
				managed: "此連線的系統管理目標也會一併刪除，並清除訂閱中的引用。",
				connection: "此連線仍被推播目標使用時無法刪除，請先刪除那些目標。",
				target: "訂閱路由中對此目標的引用將變成空引用，推播會略過它。",
			},
		};

		for (const [locale, connectionTitle, targetTitle, confirm, cancel] of [
			["en", "Delete connection", "Delete push target", "Confirm removal", "Cancel"],
			["ja", "接続を削除", "送信先を削除", "削除を確認", "キャンセル"],
			["zh-TW", "刪除連線", "刪除推播目標", "確認移除", "取消"],
		] as const) {
			act(() => i18n.set({ locale }));
			expect(
				within(dialog).getByText(kind === "target" ? targetTitle : connectionTitle),
			).toBeTruthy();
			expect(within(dialog).getByText(subject)).toBeTruthy();
			expect(dialog.textContent).toContain(hints[locale][kind]);
			expect(within(dialog).getByRole("button", { name: confirm })).toBeTruthy();
			expect(within(dialog).getByRole("button", { name: cancel })).toBeTruthy();
			expect(api.delete).not.toHaveBeenCalled();
		}
		fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		expect(api.delete).not.toHaveBeenCalled();
	},
);

it("translated test confirmation keeps raw recipients and sends only after explicit confirmation", async () => {
	i18n.set({ locale: "en", voice: "plain" });
	const target = {
		id: MANAGED_TARGET.id,
		name: "原目标甲",
		connectionId: ONEBOT_ID,
		kind: "session",
		scope: "group",
		address: "10001",
		enabled: true,
	} as PushTarget;
	renderPage([ONEBOT_CONNECTION], [target]);
	vi.mocked(api.post).mockResolvedValueOnce({ ok: true, latencyMs: 7 });
	fireEvent.click(await screen.findByTitle("Send a real test message to this target"));
	const dialog = await screen.findByRole("dialog");
	for (const [locale, title, sample, send] of [
		["en", "Test delivery", "[bilibili-notify] Test push delivered ✓", "Send test"],
		["ja", "配信テスト", "[bilibili-notify] テスト通知が届きました ✓", "テスト送信"],
		["zh-TW", "測試推送", "[bilibili-notify] 測試推播已送達 ✓", "傳送測試"],
	] as const) {
		act(() => i18n.set({ locale }));
		expect(within(dialog).getByText(title)).toBeTruthy();
		expect(within(dialog).getByText(sample)).toBeTruthy();
		expect(within(dialog).getByText("原目标甲")).toBeTruthy();
		expect(within(dialog).getByText("家里那台 OneBot")).toBeTruthy();
		expect(within(dialog).getByRole("button", { name: send })).toBeTruthy();
		expect(api.post).not.toHaveBeenCalled();
	}
	fireEvent.click(within(dialog).getByRole("button", { name: "傳送測試" }));
	await screen.findByText("平台已接收 · 7ms");
	expect(api.post).toHaveBeenCalledOnce();
	expect(api.post).toHaveBeenCalledWith(`/api/targets/${target.id}/test`, { capability: "text" });
});

it("a connection without session types translates the refusal and never creates a target", async () => {
	i18n.set({ locale: "en", voice: "plain" });
	const connection = {
		...ONEBOT_CONNECTION,
		platformSnapshot: { ...ONEBOT_CONNECTION.platformSnapshot, scopes: [] },
	};
	renderPage([connection], []);
	fireEvent.click(await screen.findByRole("button", { name: /New push target/i }));
	for (const [locale, message] of [
		[
			"en",
			"This connection declares no available session types, so a target cannot be created yet.",
		],
		["ja", "この接続には利用可能なセッション種別が宣言されていないため、送信先を作成できません。"],
		["zh-TW", "此連線未宣告可用的會話類型，目前無法新增目標。"],
	] as const) {
		act(() => i18n.set({ locale }));
		expect(await screen.findByText(message)).toBeTruthy();
		expect(screen.queryByRole("dialog")).toBeNull();
		expect(api.post).not.toHaveBeenCalled();
	}
});
