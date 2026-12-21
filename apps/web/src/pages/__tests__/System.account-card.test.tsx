// @vitest-environment jsdom

/**
 * 系统页账号卡 —— 聚合列表按来源显示登录六态，操作经 `useSourceAuth`。
 *
 * 钉住的约定：
 * ① 六种取值各自的标签、正文与按钮可点性；
 * ② `confirming` 一个取值两种情况：扫码弹窗开着时（本地见过 `awaiting-scan`）话在弹窗里，没开着
 *    （开机没确认、刷新过页面）话在卡片上。**面板分这两种靠本地布尔值，不靠比对 `message` 的文字**——
 *    所以两种情况下用同一句话，弹窗在不在是唯一的区别；
 * ③ 「刷新 Cookie」与「最近 Cookie 刷新」没了；
 * ④ 账号头像从图库取（`/api/images/<引用>`），没有则保留通用账号占位。
 */

import type { SourceAuthResponse } from "@bilibili-notify/contract";
import { type QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { createTestQueryClient } from "../../__tests__/test-query";
import { applySourceAuthChanged } from "../../hooks/use-source-auth";
import { i18n } from "../../i18n";
import { api } from "../../services/api";
import System from "../System";

// This scenario uses Chinese UI; it must not depend on untranslated fallbacks.
beforeEach(() => {
	i18n.set({ locale: "zh-CN", voice: "plain" });
});

vi.mock("../../hooks/useDirtyDraft", () => ({ useDirtyDraft: () => {} }));

const { FakeApiError, H } = vi.hoisted(() => ({
	FakeApiError: class extends Error {},
	H: {
		auth: { state: { status: "logged-out" } } as Record<string, unknown>,
		posted: [] as string[],
		deleted: [] as string[],
		postResult: { state: { status: "logged-out" } } as Record<string, unknown>,
	},
}));

vi.mock("../../services/api", () => ({
	ApiError: FakeApiError,
	api: {
		get: vi.fn(async (url: string) => {
			if (url === "/api/accounts")
				return { accounts: [{ sourceKey: "library", ...(await H.auth) }] };
			if (url === "/api/sources")
				return {
					sources: [
						{
							key: "library",
							status: "running",
							has: { auth: true },
							descriptor: { label: "书库", shortLabel: "书", color: "#888", icon: "globe" },
						},
					],
				};
			if (url === "/api/settings") {
				return {
					core: {
						logging: { level: "info", levels: {}, retentionDays: 7, memoryLog: { enabled: false } },
						history: { retentionDays: 30 },
						stats: { enabled: true },
						master: { targetId: undefined },
					},
					bilibili: { dynamicCron: "0 * * * *", healthCheckMinutes: 30 },
				};
			}
			if (url === "/api/connections/capabilities") return {};
			return [];
		}),
		post: vi.fn(async (url: string) => {
			H.posted.push(url);
			H.auth = H.postResult;
			return H.postResult;
		}),
		delete: vi.fn(async (url: string) => {
			H.deleted.push(url);
			H.auth = { state: { status: "logged-out" } };
			return H.auth;
		}),
		patch: vi.fn(async () => ({})),
	},
}));

const NOW = "2026-10-11T00:00:00.000Z";
const QR = "data:image/png;base64,AAAA";

let qc: QueryClient;

function renderSystem() {
	qc = createTestQueryClient();
	return render(
		<MemoryRouter initialEntries={["/system"]}>
			<QueryClientProvider client={qc}>
				<System />
			</QueryClientProvider>
		</MemoryRouter>,
	);
}

/** WS 帧到了的效果：状态当场写进缓存。 */
function pushState(state: SourceAuthResponse["state"]): void {
	act(() => {
		H.auth = { ...H.auth, state };
		applySourceAuthChanged(qc, { sourceKey: "library", state });
	});
}

const modal = () => document.querySelector('[data-bn="modal"]');
const startButton = () => screen.getByRole("button", { name: /扫码登录书库|继续扫码书库|处理中/ });

beforeEach(() => {
	H.auth = { state: { status: "logged-out" } };
	H.posted = [];
	H.deleted = [];
	H.postResult = { state: { status: "logged-out" } };
});

afterEach(() => {
	cleanup();
});

describe("扫码方式", () => {
	const browserLogin = { origin: "https://login.example.com", preferred: false };
	afterEach(() => {
		vi.unstubAllGlobals();
	});
	it("只在明确选择普通扫码后用账号接口，失败后仍可改用官网", async () => {
		H.auth = { state: { status: "logged-out" }, browserLogin };
		H.postResult = { state: { status: "error", message: "拒绝 2156" }, browserLogin };
		renderSystem();
		await screen.findByText("尚未登录书库账号，点击扫码登录开始。");
		fireEvent.click(startButton());
		expect(screen.getByRole("button", { name: "普通扫码" }).getAttribute("aria-pressed")).toBe(
			"true",
		);
		expect(H.posted).toEqual([]);
		fireEvent.click(screen.getByRole("button", { name: "开始扫码" }));
		await screen.findByText("拒绝 2156");
		expect(H.posted).toEqual(["/api/sources/library/auth"]);
		fireEvent.click(startButton());
		expect(screen.getByRole("button", { name: "官网扫码" }).getAttribute("aria-pressed")).toBe(
			"true",
		);
	});
	function website() {
		let channel!: FakeSocket;
		class FakeSocket extends EventTarget {
			static OPEN = 1;
			readyState = 1;
			bufferedAmount = 0;
			close = vi.fn();
			send = vi.fn();
			constructor(public url: string) {
				super();
				// oxlint-disable-next-line typescript/no-this-alias -- 测试通过当前实例模拟通道消息。
				channel = this;
				setTimeout(() => this.dispatchEvent(new Event("open")), 0);
			}
			push(data: unknown) {
				act(() => {
					this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(data) }));
				});
			}
		}
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => ({ ok: true, json: async () => ({ ticket: "example" }) })),
		);
		vi.stubGlobal("WebSocket", FakeSocket);
		H.auth = { state: { status: "logged-out" }, browserLogin };
		renderSystem();
		return () => channel;
	}
	it("官网画面不提供缩放，点击后可直接输入数字和退格，也可展开数字键盘", async () => {
		const socket = website();
		await screen.findByText("尚未登录书库账号，点击扫码登录开始。");
		fireEvent.click(startButton());
		fireEvent.click(screen.getByRole("button", { name: "官网扫码" }));
		fireEvent.click(screen.getByRole("button", { name: "开始扫码" }));
		await waitFor(() => expect(socket().send).toHaveBeenCalled());
		const ws = socket();
		const frame = {
			type: "frame",
			image: "data:image/jpeg;base64,AAAA",
			view: 3,
			interactive: true,
		};
		ws.push(frame);
		const image = screen.getByAltText("官网登录画面");
		vi.spyOn(image, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 200, 100));
		for (const type of ["pointerdown", "pointerup"]) {
			const e = new MouseEvent(type, { bubbles: true, clientX: 80, clientY: 60 });
			Object.assign(e, { pointerId: 1, pointerType: "touch" });
			fireEvent(image, e);
		}
		ws.push({ ...frame, image: "data:image/jpeg;base64,BBBB" });
		expect(document.activeElement).toBe(screen.getByRole("button", { name: "官网登录画面" }));
		fireEvent.keyDown(image, { key: "0" });
		fireEvent.keyDown(image, { key: "Backspace" });
		fireEvent.keyDown(image, { key: "v", ctrlKey: true });
		fireEvent.keyDown(image, { key: "Enter" });
		fireEvent.keyDown(document, { key: "9" });
		expect(screen.queryByRole("button", { name: /放大画面|适应窗口/ })).toBeNull();
		// 手势取消时通知官网释放指针。
		for (const type of ["pointerdown", "pointercancel"]) {
			const e = new MouseEvent(type, { bubbles: true, clientX: 80, clientY: 60 });
			Object.assign(e, { pointerId: 2, pointerType: "touch" });
			fireEvent(image, e);
		}
		fireEvent.click(screen.getByRole("button", { name: "数字键盘" }));
		fireEvent.click(screen.getByRole("button", { name: "2" }));
		fireEvent.click(screen.getByRole("button", { name: "退格" }));
		expect(ws.send.mock.calls.slice(1).map(([raw]) => JSON.parse(raw))).toEqual([
			{ type: "pointer", view: 3, phase: "down", x: 0.4, y: 0.6 },
			{ type: "pointer", view: 3, phase: "up", x: 0.4, y: 0.6 },
			{ type: "key", view: 3, key: "0" },
			{ type: "key", view: 3, key: "Backspace" },
			{ type: "pointer", view: 3, phase: "down", x: 0.4, y: 0.6 },
			{ type: "pointer", view: 3, phase: "cancel", x: 0.4, y: 0.6 },
			{ type: "key", view: 3, key: "2" },
			{ type: "key", view: 3, key: "Backspace" },
		]);
		expect(screen.queryByRole("button", { name: "发送验证码" })).toBeNull();
		expect(screen.queryByLabelText("短信验证码")).toBeNull();
		ws.push({ type: "complete" });
		await waitFor(() => expect(ws.close).toHaveBeenCalled());
		expect(modal()).toBeNull();
	});
	it("官网手动检查不会重复发送，未登录时保留窗口，切页期间也能再次核验", async () => {
		const socket = website();
		await screen.findByText("尚未登录书库账号，点击扫码登录开始。");
		fireEvent.click(startButton());
		fireEvent.click(screen.getByRole("button", { name: "官网扫码" }));
		fireEvent.click(screen.getByRole("button", { name: "开始扫码" }));
		await waitFor(() => expect(socket().send).toHaveBeenCalled());
		const ws = socket();
		const image = {
			type: "frame",
			image: "data:image/jpeg;base64,AAAA",
			interactive: true,
			view: 1,
		};
		const check = () => screen.getByRole("button", { name: "我已登录，检查账号" });
		ws.push(image);
		expect(screen.queryByText("我已登录，检查账号")).toBeNull();
		ws.push({ ...image, check: { view: 1, status: "ready" } });
		expect(ws.send).toHaveBeenCalledTimes(1);
		fireEvent.click(check());
		expect(screen.queryByAltText("官网登录画面")).toBeNull();
		ws.push({ ...image, check: { view: 1, status: "ready" } });
		expect(screen.getByText("正在检查账号…")).toBeTruthy();
		expect(ws.send).toHaveBeenCalledTimes(2);
		ws.push({ type: "waiting", check: { view: 1, status: "checking" } });
		ws.push({ ...image, view: 2, check: { view: 2, status: "incomplete" } });
		expect(screen.getByText(/尚未确认登录/)).toBeTruthy();
		expect(screen.getByAltText("官网登录画面")).toBeTruthy();
		expect(ws.close).not.toHaveBeenCalled();
		ws.push({ type: "waiting", check: { view: 2, status: "incomplete" } });
		fireEvent.click(check());
		expect(ws.send.mock.calls.slice(1).map(([raw]) => JSON.parse(raw))).toEqual([
			{ type: "check", view: 1 },
			{ type: "check", view: 2 },
		]);
		ws.push({ type: "complete" });
		await waitFor(() => expect(modal()).toBeNull());
		expect(H.posted).toEqual([]);
	});
	it.each(["mouse", "touch"])("官网验证用 %s 在画面内操作，收起后断开", async (pointerType) => {
		const socket = website();
		await screen.findByText("尚未登录书库账号，点击扫码登录开始。");
		fireEvent.click(startButton());
		fireEvent.click(screen.getByRole("button", { name: "官网扫码" }));
		expect(screen.getByText(browserLogin.origin)).toBeTruthy();
		fireEvent.click(screen.getByRole("button", { name: "开始扫码" }));
		await waitFor(() =>
			expect(socket().send).toHaveBeenCalledWith(
				JSON.stringify({ type: "start", sourceKey: "library" }),
			),
		);
		expect(socket().url).toContain("/ws/login?ticket=example");
		const ws = socket();
		ws.push({ type: "qr", image: QR, expiresAt: new Date(Date.now() + 60000).toISOString() });
		expect(screen.getByAltText("书库登录二维码")).toBeTruthy();
		pushState({ status: "confirming" });
		ws.push({ type: "frame", image: "data:image/jpeg;base64,AAAA", view: 7 });
		const frame = screen.getByAltText("官网安全验证");
		vi.spyOn(frame, "getBoundingClientRect").mockReturnValue(new DOMRect(10, 20, 200, 100));
		for (const type of ["pointerdown", "pointermove", "pointerup"]) {
			const event = new MouseEvent(type, {
				bubbles: true,
				clientX: 110,
				clientY: type === "pointerdown" ? 45 : 70,
			});
			Object.assign(event, { pointerId: 7, pointerType, isPrimary: true });
			fireEvent(frame, event);
		}
		const controls = ws.send.mock.calls.slice(1).map(([raw]) => JSON.parse(raw));
		expect(controls).toEqual(
			["down", "move", "up"].map((phase) => ({
				type: "pointer",
				view: 7,
				phase,
				x: 0.5,
				y: phase === "down" ? 0.25 : 0.5,
			})),
		);
		ws.push({ type: "sms", view: 8, canSend: true });
		const send = () => screen.getByRole("button", { name: "发送验证码" }) as HTMLButtonElement;
		fireEvent.click(send());
		expect(ws.send).toHaveBeenCalledWith(JSON.stringify({ type: "send", view: 8 }));
		ws.push({ type: "sms", view: 8, canSend: false, sendState: "waiting" });
		expect(send().disabled).toBe(true);
		expect(screen.getByText("正在等待官网响应…")).toBeTruthy();
		fireEvent.change(screen.getByLabelText("短信验证码"), { target: { value: "456789" } });
		ws.push({ type: "sms", view: 8, canSend: false, sendState: "unconfirmed" });
		expect(screen.getByText("官网尚未确认发码。若未收到短信，请稍后重试。")).toBeTruthy();
		expect(send().disabled).toBe(true);
		ws.push({ type: "sms", view: 8, canSend: true });
		expect(send().disabled).toBe(false);
		expect(screen.queryByText(/官网尚未确认/)).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: "验证" }));
		expect(ws.send).toHaveBeenCalledWith(JSON.stringify({ type: "code", view: 8, code: "456789" }));
		expect(
			JSON.stringify(
				qc
					.getQueryCache()
					.getAll()
					.map((q) => q.state.data),
			),
		).not.toContain("456789");
		expect(H.posted).toEqual([]);
		fireEvent.keyDown(document, { key: "Escape" });
		await waitFor(() => expect(ws.close).toHaveBeenCalled());
		expect(modal()).toBeNull();
	});
	it("官网要求补填绑定手机号时才显示输入框，只由发起者手动发码，切到验证码后清除号码", async () => {
		const socket = website();
		await screen.findByText("尚未登录书库账号，点击扫码登录开始。");
		fireEvent.click(startButton());
		fireEvent.click(screen.getByRole("button", { name: "官网扫码" }));
		fireEvent.click(screen.getByRole("button", { name: "开始扫码" }));
		await waitFor(() => expect(socket().send).toHaveBeenCalled());
		const ws = socket();
		ws.push({ type: "sms", view: 2, canSend: true, phoneRequired: true, canVerify: false });
		expect(screen.queryByLabelText("短信验证码")).toBeNull();
		const phone = screen.getByLabelText("绑定手机号");
		const send = screen.getByRole("button", { name: "发送验证码" }) as HTMLButtonElement;
		fireEvent.change(phone, { target: { value: "abc123" } });
		expect(send.disabled).toBe(true);
		fireEvent.change(phone, { target: { value: "13000000000" } });
		expect(ws.send).toHaveBeenCalledTimes(1);
		fireEvent.click(send);
		expect(ws.send).toHaveBeenCalledWith(
			JSON.stringify({ type: "send", view: 2, phone: "13000000000" }),
		);
		expect(screen.queryByDisplayValue("13000000000")).toBeNull();
		ws.push({ type: "sms", view: 3, canSend: false, canVerify: true });
		expect(screen.queryByLabelText("绑定手机号")).toBeNull();
		fireEvent.change(screen.getByLabelText("短信验证码"), { target: { value: "012345" } });
		fireEvent.click(screen.getByRole("button", { name: "验证" }));
		expect(ws.send).toHaveBeenCalledWith(JSON.stringify({ type: "code", view: 3, code: "012345" }));
		ws.push({ type: "sms", view: 3, canSend: false, submitMissed: true });
		expect(screen.queryByText(/未能点击官网的验证按钮/)).toBeTruthy();
		expect(screen.queryByDisplayValue("012345")).toBeNull();
		ws.push({ type: "sms", view: 3, canSend: false, error: true });
		expect(screen.queryByText(/未能点击官网的验证按钮/)).toBeNull();
		expect(screen.getByText(/验证未通过/)).toBeTruthy();
		expect(
			JSON.stringify(
				qc
					.getQueryCache()
					.getAll()
					.map((q) => q.state.data),
			),
		).not.toMatch(/13000000000|012345/);
		expect(H.posted).toEqual([]);
		fireEvent.keyDown(document, { key: "Escape" });
		await waitFor(() => expect(ws.close).toHaveBeenCalled());
	});
	it("账号状态先于官网连接确认登录时，之后退出不会自动重开扫码选择", async () => {
		const socket = website();
		await screen.findByText("尚未登录书库账号，点击扫码登录开始。");
		fireEvent.click(startButton());
		fireEvent.click(screen.getByRole("button", { name: "官网扫码" }));
		fireEvent.click(screen.getByRole("button", { name: "开始扫码" }));
		await waitFor(() => expect(socket().send).toHaveBeenCalled());
		pushState({ status: "logged-in", loggedInAt: NOW });
		await waitFor(() => expect(socket().close).toHaveBeenCalled());
		expect(modal()).toBeNull();
		pushState({ status: "logged-out" });
		await screen.findByText("尚未登录书库账号，点击扫码登录开始。");
		expect(modal()).toBeNull();
		fireEvent.click(startButton());
		expect(screen.getByRole("button", { name: "官网扫码" })).toBeTruthy();
	});
	it("官网按钮没点到时保持明确提示，仅在恢复后允许手动重试", async () => {
		const socket = website();
		await screen.findByText("尚未登录书库账号，点击扫码登录开始。");
		fireEvent.click(startButton());
		fireEvent.click(screen.getByRole("button", { name: "官网扫码" }));
		fireEvent.click(screen.getByRole("button", { name: "开始扫码" }));
		await waitFor(() => expect(socket().send).toHaveBeenCalled());
		const ws = socket();
		const send = () => screen.getByRole("button", { name: "发送验证码" }) as HTMLButtonElement;
		ws.push({ type: "sms", view: 2, canSend: true });
		vi.useFakeTimers();
		try {
			fireEvent.click(send());
			const missed = { type: "sms", view: 2, canSend: false, sendState: "not-clicked" };
			ws.push(missed);
			await act(async () => vi.advanceTimersByTimeAsync(10000));
			expect(screen.queryByText(/未能点击官网的发码按钮/)).toBeTruthy();
			expect(send().disabled).toBe(true);
			ws.push({ ...missed, canSend: true });
			expect(send().disabled).toBe(false);
			expect(ws.send).toHaveBeenCalledTimes(2);
			fireEvent.click(send());
			expect(screen.queryByText(/未能点击官网的发码按钮/)).toBeNull();
			expect(ws.send).toHaveBeenCalledTimes(3);
			ws.push({ type: "waiting", sendState: "unconfirmed" });
			expect(screen.queryByText(/官网尚未确认发码/)).toBeTruthy();
			ws.push({ type: "frame", view: 3, image: "data:image/jpeg;base64,AAAA" });
			expect(screen.getByAltText("官网安全验证")).toBeTruthy();
			expect(screen.queryByText(/官网尚未确认发码/)).toBeNull();
		} finally {
			vi.useRealTimers();
		}
	});
	const sending = { type: "sms", view: 2, canSend: false, sendState: "waiting" };
	const waiting = { type: "waiting" };
	it.each([
		["短信页", [sending]],
		["切页", [sending, waiting]],
		["未确认后切页", [sending, { ...sending, sendState: "unconfirmed" }, waiting]],
		["没有回包", []],
	] as const)("发码后%s，限时提示未确认，后续验证页仍可接管", async (_, events) => {
		const socket = website();
		await screen.findByText("尚未登录书库账号，点击扫码登录开始。");
		fireEvent.click(startButton());
		fireEvent.click(screen.getByRole("button", { name: "官网扫码" }));
		fireEvent.click(screen.getByRole("button", { name: "开始扫码" }));
		await waitFor(() => expect(socket().send).toHaveBeenCalled());
		const ws = socket();
		ws.push({ type: "sms", view: 2, canSend: true });
		vi.useFakeTimers();
		try {
			fireEvent.click(screen.getByRole("button", { name: "发送验证码" }));
			for (const event of events) ws.push(event);
			await act(async () => vi.advanceTimersByTimeAsync(10000));
			expect(screen.getByText(/官网尚未确认发码/)).toBeTruthy();
			expect(ws.send).toHaveBeenCalledTimes(2);
			expect(ws.close).not.toHaveBeenCalled();
			ws.push({ type: "frame", view: 3, image: "data:image/jpeg;base64,AAAA" });
			expect(screen.getByAltText("官网安全验证")).toBeTruthy();
			expect(screen.queryByText(/官网尚未确认发码/)).toBeNull();
		} finally {
			vi.useRealTimers();
		}
	});
	it("验证连接超时会关闭并提示重新扫码", async () => {
		const socket = website();
		await screen.findByText("尚未登录书库账号，点击扫码登录开始。");
		fireEvent.click(startButton());
		fireEvent.click(screen.getByRole("button", { name: "官网扫码" }));
		vi.useFakeTimers();
		try {
			fireEvent.click(screen.getByRole("button", { name: "开始扫码" }));
			await act(async () => vi.advanceTimersByTimeAsync(21000));
			expect(socket().close).toHaveBeenCalled();
			expect(screen.getByText("官网验证连接已断开，请重新扫码。")).toBeTruthy();
		} finally {
			vi.useRealTimers();
		}
	});
	it("官网验证断线时提示重新扫码，不自动发起下一次", async () => {
		const socket = website();
		await screen.findByText("尚未登录书库账号，点击扫码登录开始。");
		fireEvent.click(startButton());
		fireEvent.click(screen.getByRole("button", { name: "官网扫码" }));
		fireEvent.click(screen.getByRole("button", { name: "开始扫码" }));
		await waitFor(() => expect(socket().send).toHaveBeenCalled());
		act(() => {
			socket().dispatchEvent(new Event("close"));
		});
		expect(await screen.findByText("官网验证连接已断开，请重新扫码。")).toBeTruthy();
		expect(H.posted).toEqual([]);
	});
});

describe("系统页账号卡 · 六种登录状态", () => {
	it.each([
		[
			"ja",
			"ご主人様、书库のアカウントにはまだログインしていません。QRログインから始められますよ。",
			"书库にはログインしていません。QRコードをスキャンしてログインしてください。",
		],
		[
			"zh-TW",
			"主人，還沒登入书库帳號，點擊掃碼登入就能開始囉。",
			"尚未登入书库帳號，點擊掃碼登入即可開始。",
		],
	] as const)("%s：账号提示随口吻切换，来源原名保留且不自动登录", async (locale, maid, plain) => {
		renderSystem();
		await screen.findByText("尚未登录书库账号，点击扫码登录开始。");
		for (const [voice, expected] of [
			["maid", maid],
			["plain", plain],
		] as const) {
			await act(async () => i18n.set({ locale, voice }));
			expect(screen.getByText(expected)).toBeTruthy();
			expect(H.posted).toEqual([]);
			expect(H.deleted).toEqual([]);
		}
	});

	it.each([
		["en", "Raw sign-in snapshot"],
		["ja", "ログイン状態の元データ"],
		["zh-TW", "原始登入快照"],
	] as const)(
		"%s translates snapshot heading while retaining the exact source response",
		async (locale, title) => {
			H.auth = {
				state: { status: "error", message: "Original auth diagnostic 原文" },
				account: { name: "Original account 原文" },
			};
			renderSystem();
			await screen.findByText("Original auth diagnostic 原文");
			const disclosure = screen.getByText("原始登录快照").closest("details");
			const raw = disclosure?.querySelector("pre")?.textContent;
			expect(JSON.parse(raw ?? "")).toEqual({ accounts: [{ sourceKey: "library", ...H.auth }] });
			await act(async () => i18n.set({ locale, voice: "plain" }));
			expect(screen.getByText(title).closest("details")).toBe(disclosure);
			expect(disclosure?.querySelector("pre")?.textContent).toBe(raw);
			expect(H.posted).toEqual([]);
			expect(H.deleted).toEqual([]);
		},
	);

	it("状态还没取到：等待账号列表，不能对未知来源发起操作", async () => {
		H.auth = new Promise(() => {}) as never;
		renderSystem();
		expect(await screen.findByText("正在读取账号…")).toBeTruthy();
		expect(screen.queryByRole("button", { name: /扫码登录|退出.*登录/ })).toBeNull();
		expect(modal()).toBeNull();
	});

	it("logged-out：未登录标签与提示，发起可点", async () => {
		renderSystem();
		expect(await screen.findByText("尚未登录书库账号，点击扫码登录开始。")).toBeTruthy();
		expect(screen.getByText("未登录")).toBeTruthy();
		expect((startButton() as HTMLButtonElement).disabled).toBe(false);
		expect(modal()).toBeNull();
	});

	it("awaiting-scan：弹窗显示二维码与扫码提示，按钮变「继续扫码」", async () => {
		H.auth = {
			state: { status: "awaiting-scan", qr: { dataUrl: QR, expiresAt: NOW } },
		};
		renderSystem();
		const img = (await screen.findByAltText("书库登录二维码")) as HTMLImageElement;
		expect(img.getAttribute("src")).toBe(QR);
		expect(screen.getByText("使用书库客户端扫码登录")).toBeTruthy();
		expect(screen.getByRole("button", { name: "继续扫码书库" })).toBeTruthy();
	});

	it("awaiting-scan 关掉弹窗后：按钮「继续扫码」重开同一张码，不重新发起", async () => {
		H.auth = {
			state: { status: "awaiting-scan", qr: { dataUrl: QR, expiresAt: NOW } },
		};
		renderSystem();
		await screen.findByAltText("书库登录二维码");
		fireEvent.keyDown(document, { key: "Escape" });
		await waitFor(() => expect(modal()).toBeNull());
		fireEvent.click(screen.getByRole("button", { name: "继续扫码书库" }));
		expect(await screen.findByAltText("书库登录二维码")).toBeTruthy();
		expect(H.posted).toEqual([]);
	});

	it("关闭扫码弹窗后切换分区再回来，仍由继续扫码重开原码", async () => {
		H.auth = {
			state: { status: "awaiting-scan", qr: { dataUrl: QR, expiresAt: NOW } },
		};
		renderSystem();
		await screen.findByAltText("书库登录二维码");
		fireEvent.keyDown(document, { key: "Escape" });
		await waitFor(() => expect(modal()).toBeNull());
		fireEvent.click(screen.getAllByRole("button", { name: "运行" })[0]);
		fireEvent.click(screen.getAllByRole("button", { name: "账号" })[0]);
		expect(modal()).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: "继续扫码书库" }));
		expect((await screen.findByAltText("书库登录二维码")).getAttribute("src")).toBe(QR);
		expect(H.posted).toEqual([]);
	});

	it("confirming · 弹窗开着（见过 awaiting-scan）：话在弹窗里，不画二维码，卡片正文不重复", async () => {
		H.auth = {
			state: { status: "awaiting-scan", qr: { dataUrl: QR, expiresAt: NOW } },
		};
		renderSystem();
		await screen.findByAltText("书库登录二维码");
		pushState({ status: "confirming", message: "已扫码，请在手机上确认" });
		await waitFor(() => expect(screen.queryByAltText("书库登录二维码")).toBeNull());
		expect(modal()?.textContent).toContain("已扫码，请在手机上确认");
		// 话只在弹窗里写一遍（卡片正文不重复）。
		expect(screen.getAllByText("已扫码，请在手机上确认")).toHaveLength(1);
	});

	it("二次验证：刷新后可继续当前挑战；换码清空输入并只提交新会话", async () => {
		const challenge = (attemptId: string) => ({
			status: "confirming" as const,
			verification: { kind: "sms" as const, attemptId },
		});
		H.auth = { state: challenge("original") };
		renderSystem();
		const code = await screen.findByLabelText("短信验证码");
		fireEvent.change(code, { target: { value: "123456" } });
		pushState(challenge("replaced"));
		await waitFor(() =>
			expect((screen.getByLabelText("短信验证码") as HTMLInputElement).value).toBe(""),
		);
		fireEvent.change(screen.getByLabelText("短信验证码"), { target: { value: "654321" } });
		H.postResult = {
			state: { status: "logged-in", loggedInAt: NOW },
			account: { name: "书库账号" },
		};
		fireEvent.click(screen.getByRole("button", { name: "验证" }));
		await waitFor(() =>
			expect(api.post).toHaveBeenCalledWith("/api/sources/library/auth/verification", {
				attemptId: "replaced",
				code: "654321",
			}),
		);
		expect(await screen.findByText("书库账号")).toBeTruthy();
		expect(screen.queryByLabelText("短信验证码")).toBeNull();
	});
	it("confirming · 弹窗没开（开机没确认、没见过 awaiting-scan）：话在卡片上，没有弹窗，发起可点", async () => {
		// 与上一条同一句话——区别只有本地见没见过 awaiting-scan，面板不靠比对文字分。
		H.auth = { state: { status: "confirming", message: "已扫码，请在手机上确认" } };
		renderSystem();
		expect(await screen.findByText("已扫码，请在手机上确认")).toBeTruthy();
		expect(modal()).toBeNull();
		expect((startButton() as HTMLButtonElement).disabled).toBe(false);
		expect(startButton().textContent).toBe("扫码登录");
	});

	it("confirming 没带 message：卡片上写「正在确认」", async () => {
		H.auth = { state: { status: "confirming" } };
		renderSystem();
		// 标签与正文各一处。
		expect((await screen.findAllByText("正在确认")).length).toBe(2);
		expect(modal()).toBeNull();
	});

	it("confirming 之后回到 logged-out 再来 confirming：弹窗不会凭空复活", async () => {
		H.auth = {
			state: { status: "awaiting-scan", qr: { dataUrl: QR, expiresAt: NOW } },
		};
		renderSystem();
		await screen.findByAltText("书库登录二维码");
		pushState({ status: "logged-out" });
		await waitFor(() => expect(modal()).toBeNull());
		pushState({
			status: "confirming",
			message: "正在向 B 站确认登录状态，暂时连不上的话会自动重试",
		});
		expect(
			await screen.findByText("正在向 B 站确认登录状态，暂时连不上的话会自动重试"),
		).toBeTruthy();
		expect(modal()).toBeNull();
	});

	it("logged-in：账号名与图库头像，发起禁用、退出可点，没有刷新 Cookie", async () => {
		H.auth = {
			state: { status: "logged-in", loggedInAt: NOW },
			account: { name: "晨风UP主", avatar: "avatar0123456789abcdef.webp" },
		};
		renderSystem();
		expect(await screen.findByText("晨风UP主")).toBeTruthy();
		const img = document.querySelector('[data-bn="avatar"] img, img[src^="/api/images/"]');
		expect(img?.getAttribute("src")).toBe("/api/images/avatar0123456789abcdef.webp");
		expect((startButton() as HTMLButtonElement).disabled).toBe(true);
		expect(
			(screen.getByRole("button", { name: "退出书库登录" }) as HTMLButtonElement).disabled,
		).toBe(false);
		expect(screen.queryByText(/刷新 Cookie/)).toBeNull();
		expect(screen.queryByText(/最近 Cookie 刷新/)).toBeNull();
	});

	it("logged-in 但账号还没取到：名字回落「已登录账号」，头像是首字母", async () => {
		H.auth = { state: { status: "logged-in", loggedInAt: NOW } };
		renderSystem();
		expect(await screen.findByText("已登录账号")).toBeTruthy();
		expect(document.querySelector('img[src^="/api/images/"]')).toBeNull();
	});

	it("expired：红框显示服务端给的那句话，发起可点", async () => {
		H.auth = { state: { status: "expired", message: "账号登录已失效，请重新扫码登录" } };
		renderSystem();
		expect(await screen.findByText("账号登录已失效，请重新扫码登录")).toBeTruthy();
		expect(screen.getByText("登录已失效")).toBeTruthy();
		expect((startButton() as HTMLButtonElement).disabled).toBe(false);
	});

	it("error：红框显示服务端给的那句话（二维码超时就是它），发起可点", async () => {
		H.auth = { state: { status: "error", message: "二维码已超时（3分钟），请重新登录" } };
		renderSystem();
		expect(await screen.findByText("二维码已超时（3分钟），请重新登录")).toBeTruthy();
		expect(screen.getByText("登录失败")).toBeTruthy();
		expect((startButton() as HTMLButtonElement).disabled).toBe(false);
	});

	it("点「发起扫码登录」：POST 来源登录口，回包写进缓存，弹窗随即打开", async () => {
		H.postResult = {
			state: { status: "awaiting-scan", qr: { dataUrl: QR, expiresAt: NOW } },
		};
		renderSystem();
		await screen.findByText("尚未登录书库账号，点击扫码登录开始。");
		fireEvent.click(startButton());
		expect(await screen.findByAltText("书库登录二维码")).toBeTruthy();
		expect(H.posted).toEqual(["/api/sources/library/auth"]);
	});

	it("点「退出登录」：DELETE 来源登录口", async () => {
		H.auth = {
			state: { status: "logged-in", loggedInAt: NOW },
			account: { name: "晨风UP主" },
		};
		renderSystem();
		await screen.findByText("晨风UP主");
		fireEvent.click(screen.getByRole("button", { name: "退出书库登录" }));
		await waitFor(() => expect(H.deleted).toEqual(["/api/sources/library/auth"]));
		expect(await screen.findByText("尚未登录书库账号，点击扫码登录开始。")).toBeTruthy();
	});
});

it("账号列表读取失败时显示未知，重试恢复也不会重新弹出已收起的码", async () => {
	H.auth = { state: { status: "awaiting-scan", qr: { dataUrl: QR, expiresAt: NOW } } };
	renderSystem();
	await screen.findByAltText("书库登录二维码");
	fireEvent.keyDown(document, { key: "Escape" });
	const { api } = await import("../../services/api");
	vi.mocked(api.get).mockRejectedValueOnce(new Error("temporary offline"));
	await act(async () => {
		await qc.invalidateQueries({ queryKey: ["accounts"] });
	});
	expect(await screen.findByText("账号列表未能读取，当前状态未知。")).toBeTruthy();
	expect(screen.queryByRole("button", { name: "继续扫码书库" })).toBeNull();
	fireEvent.click(screen.getByRole("button", { name: "重试" }));
	await screen.findByRole("button", { name: "继续扫码书库" });
	expect(modal()).toBeNull();
	fireEvent.click(screen.getByRole("button", { name: "继续扫码书库" }));
	expect(await screen.findByAltText("书库登录二维码")).toBeTruthy();
});
