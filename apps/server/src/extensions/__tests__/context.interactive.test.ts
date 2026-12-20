import type { LoginPanelEvent } from "@bilibili-notify/contract";
import type { Page } from "puppeteer-core";
import { expect, it, vi } from "vite-plus/test";
import { createLoginPanel } from "../login-panel.js";
import { makeRuntime } from "./context-fixture.js";

const site = {
	url: "https://login.example.com/",
	resourceDomains: ["example.com"],
	sessionCookieNames: ["sid"],
	verificationSelector: "#verification",
	verificationOrigins: ["https://verify.example.com"],
	dialogSelector: "#login",
};

// 模拟独立浏览器的边界。没有二维码选择器，也不向官网发请求。
function fixture(revision = 12) {
	const controller = new AbortController();
	const events: LoginPanelEvent[] = [];
	const panel = createLoginPanel("https://login.example.com", controller.signal, (e) =>
		events.push(e),
	);
	const close = vi.fn(async () => {});
	const popup = vi.fn(async () => {});
	let openWindow: ((p: { close: typeof popup }) => void) | undefined;
	const cookie = {
		name: "sid",
		value: "visitor",
		domain: ".example.com",
		path: "/",
		secure: true,
		httpOnly: true,
		session: true,
		expires: -1,
	};
	const capture = vi.fn(async () => ({ data: "AAAA" }));
	const mouse = { move: vi.fn(), down: vi.fn(), up: vi.fn(async () => {}), click: vi.fn() };
	let navigate: ((frame: unknown) => void) | undefined;
	let region: { x: number; y: number; width: number; height: number } | undefined;
	const focused = vi.fn(async () => false);
	const child = { evaluate: focused, url: () => site.verificationOrigins[0], detached: false };
	const page = {
		mouse,
		keyboard: { press: vi.fn() },
		evaluate: vi.fn(async () => false),
		frames: () => [page, child],
		on(name: string, fn: (frame: unknown) => void) {
			if (name === "popup") openWindow = fn;
			if (name === "framenavigated") navigate = fn;
		},
		off() {},
		setBypassServiceWorker() {},
		setRequestInterception() {},
		emulateFocusedPage() {},
		goto() {},
		isClosed: () => false,
		url: () => site.url,
		mainFrame: () => page,
		viewport: () => ({ width: 1000, height: 700 }),
		browserContext: () => ({ cookies: async () => [{ ...cookie }] }),
		createCDPSession: async () => ({ send: capture, detach: async () => {} }),
		$$: async (selector: string): Promise<unknown[]> =>
			selector === site.verificationSelector && region
				? [
						{
							evaluate: () => region,
							contentFrame: async () => child,
							dispose: async () => {},
						},
					]
				: [],
	};
	const h = makeRuntime(
		"sample",
		undefined,
		undefined,
		async () => ({
			newPage: async () => page as unknown as Page,
			close,
		}),
		revision,
	);
	return {
		events,
		panel,
		close,
		controller,
		popup,
		openPopup: () => openWindow?.({ close: popup }),
		cookie,
		capture,
		page,
		child,
		focused,
		setRegion: (value: typeof region) => {
			region = value;
		},
		reload: () => navigate?.(child),
		start: (options = site) => h.ctx.beginInteractiveLogin(options, h.ctx.signal, panel.request),
		dispose: async () => {
			controller.abort();
			await h.runtime.dispose();
		},
	};
}

it("没有出码标记也能显示官网，登录标记变化后停止投屏并只交回会话", async () => {
	const s = fixture();
	try {
		const started = await s.start();
		if (!started.ok) throw Error(started.code);
		expect(Object.keys(started).sort()).toEqual(["completion", "ok"]);
		expect(s.events).toEqual([
			{ type: "frame", image: "data:image/jpeg;base64,AAAA", interactive: true, view: 1 },
		]);
		s.cookie.value = "account";
		const result = await started.completion;
		if (!result.ok) throw Error(result.code);
		expect(result.cookieSnapshot).toContain("account");
		expect(s.close).toHaveBeenCalledOnce();
		// HTTP 还在核验账号时，先从发起面板清掉最后一张验证画面。
		expect(s.events.slice(1)).toEqual([{ type: "waiting" }]);
	} finally {
		await s.dispose();
	}
});

it("用户在验证子页自行点按和拖动，重载后旧画面和代发短信指令均失效", async () => {
	const s = fixture();
	s.setRegion({ x: 100, y: 50, width: 400, height: 300 });
	try {
		const started = await s.start();
		if (!started.ok) throw Error(started.code);
		const pointer = (view: number, phase: "down" | "move" | "up") =>
			s.panel.input({ type: "pointer", view, phase, x: 0.5, y: 0.25 });
		s.panel.input({ type: "send", view: 1 });
		pointer(1, "down");
		pointer(1, "move");
		await vi.waitFor(() => expect(s.page.mouse.move).toHaveBeenCalledWith(300, 125));
		s.reload();
		await vi.waitFor(() => expect(s.events.at(-1)).toMatchObject({ type: "frame", view: 2 }));
		pointer(1, "down");
		pointer(1, "up");
		pointer(2, "down");
		pointer(2, "up");
		await vi.waitFor(() => expect(s.page.mouse.up).toHaveBeenCalledTimes(2));
		expect(s.page.mouse.down).toHaveBeenCalledTimes(2);
		expect(s.page.mouse.click).not.toHaveBeenCalled();
		s.controller.abort();
		expect((await started.completion).ok).toBe(false);
		expect(s.close).toHaveBeenCalledOnce();
	} finally {
		await s.dispose();
	}
});

it("只向当前官网验证页已聚焦的输入框转发单个数字和退格，切换画面后丢弃旧按键", async () => {
	const s = fixture();
	s.setRegion({ x: 100, y: 50, width: 400, height: 300 });
	try {
		const started = await s.start();
		if (!started.ok) throw Error(started.code);
		const press = s.page.keyboard.press;
		s.panel.input({ type: "key", view: 1, key: "7" });
		await vi.waitFor(() => expect(s.focused).toHaveBeenCalled());
		s.focused.mockResolvedValue(true);
		s.panel.input({ type: "key", view: 1, key: "0" });
		s.panel.input({ type: "key", view: 1, key: "Backspace" });
		await vi.waitFor(() => expect(press.mock.calls).toEqual([["0"], ["Backspace"]]));
		s.reload();
		await vi.waitFor(() => expect(s.events.at(-1)).toMatchObject({ type: "frame", view: 2 }));
		s.panel.input({ type: "key", view: 1, key: "8" });
		s.panel.input({ type: "key", view: 2, key: "2" });
		await vi.waitFor(() => expect(press).toHaveBeenLastCalledWith("2"));
		expect(press).toHaveBeenCalledTimes(3);
	} finally {
		await s.dispose();
	}
});

it("旧修订和非发起站点不能投屏，未展示的画面不可重用请求", async () => {
	const old = fixture(11),
		current = fixture();
	try {
		expect(await old.start()).toMatchObject({ ok: false, code: "unsupported" });
		expect(await current.start({ ...site, url: "https://other.example.com/" })).toMatchObject({
			ok: false,
			code: "invalid",
		});
		expect(await current.start()).toMatchObject({ ok: false, code: "invalid" });
		expect(current.capture).not.toHaveBeenCalled();
	} finally {
		await old.dispose();
		await current.dispose();
	}
});

it("投屏只保留原登录窗口，点击站外链接打开的新窗口立即关闭", async () => {
	const s = fixture();
	try {
		const started = await s.start();
		if (!started.ok) throw Error(started.code);
		s.openPopup();
		expect(s.popup).toHaveBeenCalledOnce();
		expect(s.close).not.toHaveBeenCalled();
	} finally {
		await s.dispose();
	}
});

it("截取画面时就已登录，不把登录后的首帧发给面板", async () => {
	const s = fixture();
	try {
		const started = await s.start();
		if (!started.ok) throw Error(started.code);
		s.capture.mockImplementationOnce(async () => {
			s.cookie.value = "account";
			return { data: "PRIVATE" };
		});
		expect((await started.completion).ok).toBe(true);
		expect(JSON.stringify(s.events)).not.toContain("PRIVATE");
	} finally {
		await s.dispose();
	}
});

it("官网画面静止时不重复传图，画面变化后恢复发送", async () => {
	const s = fixture();
	try {
		const started = await s.start();
		if (!started.ok) throw Error(started.code);
		await vi.waitFor(() => expect(s.capture.mock.calls.length).toBeGreaterThanOrEqual(2));
		s.capture.mockResolvedValue({ data: "BBBB" });
		await vi.waitFor(() =>
			expect(s.events.at(-1)).toMatchObject({ image: "data:image/jpeg;base64,BBBB" }),
		);
		expect(s.events).toHaveLength(2);
	} finally {
		await s.dispose();
	}
});
