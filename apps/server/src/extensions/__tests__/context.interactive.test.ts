import type { LoginPanelEvent } from "@bilibili-notify/contract";
import { fail, ok, type Result } from "@bilibili-notify/internal";
import type { InteractiveLoginOptions } from "@bilibili-notify/internal/extension";
import type { Page } from "puppeteer-core";
import { expect, it, vi } from "vite-plus/test";
import { deferred } from "../../__tests__/support/track-context.js";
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
function fixture(revision = 12, onSend?: (event: LoginPanelEvent) => boolean | void) {
	const controller = new AbortController();
	const events: LoginPanelEvent[] = [];
	const panel = createLoginPanel("https://login.example.com", controller.signal, (e) => {
		if (onSend?.(e) === false) return false;
		events.push(e);
		return true;
	});
	const close = vi.fn(async () => {});
	const popup = vi.fn(async () => {});
	let openWindow: ((p: { close: typeof popup }) => void) | undefined;
	let onRequest:
		| ((req: {
				url(): string;
				isNavigationRequest(): boolean;
				resourceType(): string;
				frame(): unknown;
				continue: () => Promise<void>;
				abort: () => Promise<void>;
		  }) => void)
		| undefined;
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
	const capture = vi.fn(async (_method?: unknown, _params?: unknown, _options?: unknown) => ({
		data: "AAAA",
	}));
	const mouse = { move: vi.fn(), down: vi.fn(), up: vi.fn(async () => {}), click: vi.fn() };
	let navigate: ((frame: unknown) => void) | undefined;
	let region: { x: number; y: number; width: number; height: number } | undefined;
	const focused = vi.fn(async () => false);
	const child = { evaluate: focused, url: () => site.verificationOrigins[0], detached: false };
	const order: string[] = [];
	const newDocumentScripts: Array<() => void> = [];
	const page = {
		_loaderId: undefined as string | undefined,
		mouse,
		keyboard: { press: vi.fn() },
		evaluate: vi.fn(async () => false),
		evaluateOnNewDocument: vi.fn(async (fn: () => void) => {
			order.push("evaluateOnNewDocument");
			newDocumentScripts.push(fn);
		}),
		frames: () => [page, child],
		on(name: string, fn: (frame: unknown) => void) {
			if (name === "popup") openWindow = fn;
			if (name === "framenavigated") navigate = fn;
			if (name === "request") onRequest = fn as typeof onRequest;
		},
		off() {},
		setBypassServiceWorker() {},
		setRequestInterception() {},
		emulateFocusedPage() {},
		goto() {
			order.push("goto");
		},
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
		logs: h.host.lines,
		panel,
		close,
		controller,
		popup,
		openPopup: () => openWindow?.({ close: popup }),
		emitRequest: (
			url: string,
			opts?: { navigation?: boolean; resourceType?: string; mainFrame?: boolean },
		) => {
			const req = {
				url: () => url,
				isNavigationRequest: () => opts?.navigation ?? false,
				resourceType: () => opts?.resourceType ?? "script",
				frame: () => (opts?.mainFrame === false ? child : page),
				continue: vi.fn(async () => {}),
				abort: vi.fn(async () => {}),
			};
			onRequest?.(req);
			return req;
		},
		cookie,
		capture,
		page,
		order,
		newDocumentScripts,
		child,
		focused,
		setRegion: (value: typeof region) => {
			region = value;
		},
		reload: () => navigate?.(child),
		setLoaderId: (id: string | undefined) => {
			page._loaderId = id;
		},
		navigateMain: (nextLoaderId?: string) => {
			if (nextLoaderId !== undefined) page._loaderId = nextLoaderId;
			navigate?.(page);
		},
		start: (options: InteractiveLoginOptions = site, request = panel.request) =>
			h.ctx.beginInteractiveLogin(options, h.ctx.signal, request),
		dispose: async () => {
			controller.abort();
			await h.runtime.dispose();
		},
	};
}

it("手动核验只由发起者触发，访客可继续同一窗口，重复和过时的检查不生效", async () => {
	const s = fixture(13);
	const first = deferred<Result>();
	const checkSession = vi
		.fn<NonNullable<InteractiveLoginOptions["checkSession"]>>()
		.mockReturnValueOnce(first.promise)
		.mockResolvedValue(ok());
	try {
		const started = await s.start({ ...site, checkSession });
		if (!started.ok) throw Error(started.code);
		s.cookie.value = "renewed-visitor";
		s.capture.mockResolvedValue({ data: "BBBB" });
		await vi.waitFor(() =>
			expect(s.events.at(-1)).toMatchObject({
				type: "frame",
				image: "data:image/jpeg;base64,BBBB",
				check: { view: 1, status: "ready" },
			}),
		);
		expect(checkSession).not.toHaveBeenCalled();
		s.panel.input({ type: "check", view: 1 });
		s.panel.input({ type: "check", view: 1 });
		await vi.waitFor(() => expect(checkSession).toHaveBeenCalledOnce());
		expect(s.events.at(-1)).toMatchObject({ type: "waiting", check: { status: "checking" } });
		expect(checkSession.mock.calls[0]?.[0]).toContain("renewed-visitor");
		first.resolve(fail("unauthorized", "private error"));
		await vi.waitFor(() =>
			expect(s.events.at(-1)).toMatchObject({
				type: "frame",
				check: { view: 2, status: "incomplete" },
			}),
		);
		expect(s.close).not.toHaveBeenCalled();
		s.cookie.value = "signed-in";
		s.panel.input({ type: "check", view: 1 });
		s.panel.input({ type: "check", view: 2 });
		expect(await started.completion).toMatchObject({
			ok: true,
			cookieSnapshot: expect.stringContaining("signed-in"),
		});
		expect(checkSession).toHaveBeenCalledTimes(2);
		expect(s.close).toHaveBeenCalledOnce();
		expect(JSON.stringify(s.events)).not.toMatch(/signed-in|visitor|private error/);
	} finally {
		first.resolve(ok());
		await s.dispose();
	}
});

it("还没取得登录标记时不请求账号，手动重试中断开则取消核验并丢弃迟到的结果", async () => {
	const s = fixture(13);
	const checked = deferred<Result>();
	const checkSession = vi.fn<NonNullable<InteractiveLoginOptions["checkSession"]>>(
		() => checked.promise,
	);
	try {
		s.cookie.value = "";
		const started = await s.start({ ...site, checkSession });
		if (!started.ok) throw Error(started.code);
		s.panel.input({ type: "check", view: 1 });
		await vi.waitFor(() =>
			expect(s.events.at(-1)).toMatchObject({
				type: "frame",
				check: { view: 2, status: "incomplete" },
			}),
		);
		expect(checkSession).not.toHaveBeenCalled();
		s.cookie.value = "session";
		s.panel.input({ type: "check", view: 2 });
		await vi.waitFor(() => expect(checkSession).toHaveBeenCalledOnce());
		s.controller.abort();
		expect(checkSession.mock.calls[0]?.[1].aborted).toBe(true);
		checked.resolve(ok());
		expect((await started.completion).ok).toBe(false);
		expect(s.close).toHaveBeenCalledOnce();
	} finally {
		checked.resolve(ok());
		await s.dispose();
	}
});

it("画面尚未恢复时也能收到检查结果，并能在原窗口再次检查，不保存后来轮换的会话", async () => {
	const s = fixture(13);
	const stalled = deferred<unknown[]>();
	const checkSession = vi
		.fn<NonNullable<InteractiveLoginOptions["checkSession"]>>()
		.mockResolvedValueOnce(fail("unavailable", "private response"))
		.mockImplementationOnce(async () => {
			s.cookie.value = "late";
			return ok();
		});
	try {
		const started = await s.start({ ...site, checkSession });
		if (!started.ok) throw Error(started.code);
		vi.spyOn(s.page, "$$").mockReturnValue(stalled.promise);
		s.panel.input({ type: "check", view: 1 });
		await vi.waitFor(() =>
			expect(s.events.at(-1)).toMatchObject({
				type: "waiting",
				check: { view: 2, status: "retry" },
			}),
		);
		s.cookie.value = "accepted";
		s.panel.input({ type: "check", view: 2 });
		expect(await started.completion).toMatchObject({
			ok: true,
			cookieSnapshot: expect.stringContaining("accepted"),
		});
	} finally {
		stalled.resolve([]);
		await s.dispose();
	}
});

it("单次账号检查卡住时允许在原窗口重试，不再代点登录或采纳迟到的结果", async () => {
	const s = fixture(13);
	const late = deferred<Result>();
	const deadline = new AbortController();
	const checkSession = vi
		.fn<NonNullable<InteractiveLoginOptions["checkSession"]>>()
		.mockReturnValueOnce(late.promise)
		.mockResolvedValue(ok());
	const query = vi.spyOn(s.page, "$$");
	const timeout = vi.spyOn(AbortSignal, "timeout");
	try {
		const started = await s.start({ ...site, openSelector: "#open", checkSession });
		if (!started.ok) throw Error(started.code);
		expect(query).toHaveBeenCalledWith("#open");
		query.mockClear();
		timeout.mockReturnValueOnce(deadline.signal);
		s.panel.input({ type: "check", view: 1 });
		await vi.waitFor(() => expect(checkSession).toHaveBeenCalledOnce());
		deadline.abort();
		await vi.waitFor(() =>
			expect(s.events.at(-1)).toMatchObject({
				type: "frame",
				check: { view: 2, status: "retry" },
			}),
		);
		expect(checkSession.mock.calls[0]?.[1].aborted).toBe(true);
		expect(query).not.toHaveBeenCalledWith("#open");
		late.resolve(ok());
		s.cookie.value = "second";
		s.panel.input({ type: "check", view: 2 });
		expect(await started.completion).toMatchObject({
			ok: true,
			cookieSnapshot: expect.stringContaining("second"),
		});
	} finally {
		timeout.mockRestore();
		late.resolve(ok());
		await s.dispose();
	}
});

it("声明修订 12 的拓展不能申请手动核验", async () => {
	const s = fixture(12);
	try {
		expect(await s.start({ ...site, checkSession: async () => ok() })).toMatchObject({
			ok: false,
			code: "unsupported",
		});
		expect(s.events).toEqual([]);
	} finally {
		await s.dispose();
	}
});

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

it("扫码后验证子页还在加载时撤掉旧图，子页就绪后只接受新画面的点击", async () => {
	const s = fixture();
	try {
		const started = await s.start();
		if (!started.ok) throw Error(started.code);
		s.child.url = () => "about:blank";
		s.setRegion({ x: 100, y: 50, width: 400, height: 300 });
		await vi.waitFor(() => expect(s.events.at(-1)).toEqual({ type: "waiting" }));
		expect(s.capture).toHaveBeenCalledOnce();
		s.child.url = () => site.verificationOrigins[0];
		s.capture.mockResolvedValue({ data: "BBBB" });
		await vi.waitFor(() =>
			expect(s.events.at(-1)).toMatchObject({
				type: "frame",
				view: 2,
				image: "data:image/jpeg;base64,BBBB",
			}),
		);
		for (const view of [1, 2])
			for (const phase of ["down", "up"] as const)
				s.panel.input({ type: "pointer", view, phase, x: 0.5, y: 0.25 });
		await vi.waitFor(() => expect(s.page.mouse.up).toHaveBeenCalledOnce());
		expect(s.page.mouse.down).toHaveBeenCalledOnce();
		expect(s.page.mouse.move).toHaveBeenCalledWith(300, 125);
	} finally {
		await s.dispose();
	}
});

it("验证层有亚像素抖动时仍能出图、完成点击，真正移位后旧点击失效", async () => {
	const s = fixture();
	const box = { x: 100, y: 50, width: 400, height: 300 };
	try {
		const started = await s.start();
		if (!started.ok) throw Error(started.code);
		s.setRegion(box);
		s.capture.mockImplementation(async () => {
			s.setRegion({ ...box, x: box.x + 0.125 });
			return { data: "BBBB" };
		});
		await vi.waitFor(() => expect(s.events.at(-1)).toMatchObject({ type: "frame", view: 2 }));
		const click = () => {
			for (const phase of ["down", "up"] as const)
				s.panel.input({ type: "pointer", view: 2, phase, x: 0.5, y: 0.25 });
		};
		s.setRegion(box);
		s.page.mouse.down.mockImplementation(() => s.setRegion({ ...box, y: 50.25 }));
		click();
		await vi.waitFor(() => expect(s.page.mouse.up).toHaveBeenCalledOnce());
		s.capture.mockResolvedValue({ data: "CCCC" });
		s.setRegion({ ...box, x: 200 });
		click();
		await vi.waitFor(() => expect(s.events.at(-1)).toMatchObject({ type: "frame", view: 3 }));
		expect(s.page.mouse.down).toHaveBeenCalledOnce();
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

it("验证页切换时，上一页还在等待的操作不会堵住新页面的点击", async () => {
	const s = fixture();
	const stalled = deferred<boolean>();
	s.setRegion({ x: 100, y: 50, width: 400, height: 300 });
	try {
		const started = await s.start();
		if (!started.ok) throw Error(started.code);
		s.focused.mockReturnValueOnce(stalled.promise);
		s.panel.input({ type: "key", view: 1, key: "1" });
		await vi.waitFor(() => expect(s.focused).toHaveBeenCalledOnce());
		s.reload();
		await vi.waitFor(() => expect(s.events.at(-1)).toMatchObject({ type: "frame", view: 2 }));
		for (const phase of ["down", "up"] as const)
			s.panel.input({ type: "pointer", view: 2, phase, x: 0.5, y: 0.25 });
		await vi.waitFor(() => expect(s.page.mouse.up).toHaveBeenCalledOnce());
		stalled.resolve(true);
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(s.page.keyboard.press).not.toHaveBeenCalled();
	} finally {
		stalled.resolve(false);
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

it("旧文档的控件查询没有返回时，仍能显示重载后的验证页", async () => {
	const s = fixture();
	const stalled = deferred<unknown[]>();
	s.setRegion({ x: 100, y: 50, width: 400, height: 300 });
	try {
		const started = await s.start();
		if (!started.ok) throw Error(started.code);
		const query = vi.spyOn(s.page, "$$").mockReturnValueOnce(stalled.promise);
		await vi.waitFor(() => expect(query).toHaveBeenCalled());
		s.capture.mockResolvedValue({ data: "BBBB" });
		s.reload();
		await vi.waitFor(() =>
			expect(s.events.at(-1)).toMatchObject({
				type: "frame",
				view: 2,
				image: "data:image/jpeg;base64,BBBB",
			}),
		);
		stalled.resolve([]);
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(s.events.map((e) => e.type)).toEqual(["frame", "waiting", "frame"]);
	} finally {
		stalled.resolve([]);
		await s.dispose();
	}
});

it("区域平滑切换到新弹窗或位移时直接发送新帧，不插入 waiting 闪屏，同时使旧画面点击失效", async () => {
	const s = fixture();
	try {
		const started = await s.start();
		if (!started.ok) throw Error(started.code);
		expect(s.events).toEqual([
			{ type: "frame", image: "data:image/jpeg;base64,AAAA", interactive: true, view: 1 },
		]);
		s.capture.mockResolvedValue({ data: "BBBB" });
		s.setRegion({ x: 100, y: 50, width: 400, height: 300 });
		await vi.waitFor(() =>
			expect(s.events.at(-1)).toMatchObject({
				type: "frame",
				view: 2,
				image: "data:image/jpeg;base64,BBBB",
			}),
		);
		expect(s.events.map((e) => e.type)).toEqual(["frame", "frame"]);
		s.panel.input({ type: "pointer", view: 1, phase: "down", x: 0.5, y: 0.25 });
		await vi.waitFor(() =>
			expect(
				s.logs.some(
					(line) =>
						line.includes("extension.browser_login_input_ignored") &&
						line.includes("view_mismatch"),
				),
			).toBe(true),
		);
		expect(s.page.mouse.down).not.toHaveBeenCalled();
		s.panel.input({ type: "pointer", view: 2, phase: "down", x: 0.5, y: 0.25 });
		s.panel.input({ type: "pointer", view: 2, phase: "up", x: 0.5, y: 0.25 });
		await vi.waitFor(() => expect(s.page.mouse.up).toHaveBeenCalledOnce());
		expect(s.page.mouse.down).toHaveBeenCalledOnce();
	} finally {
		await s.dispose();
	}
});

it("主框架同文档 SPA 路由变更（_loaderId 不变）不中断画面，真换页（_loaderId 变化）仍立即清屏", async () => {
	const s = fixture();
	s.setLoaderId("loader-1");
	try {
		const started = await s.start();
		if (!started.ok) throw Error(started.code);
		expect(s.events).toEqual([
			{ type: "frame", image: "data:image/jpeg;base64,AAAA", interactive: true, view: 1 },
		]);
		s.navigateMain();
		await new Promise((resolve) => setTimeout(resolve, 150));
		expect(s.events.map((e) => e.type)).toEqual(["frame"]);
		s.panel.input({ type: "pointer", view: 1, phase: "down", x: 0.5, y: 0.25 });
		s.panel.input({ type: "pointer", view: 1, phase: "up", x: 0.5, y: 0.25 });
		await vi.waitFor(() => expect(s.page.mouse.down).toHaveBeenCalledOnce());
		s.capture.mockResolvedValue({ data: "BBBB" });
		s.navigateMain("loader-2");
		await vi.waitFor(() => expect(s.events.some((e) => e.type === "waiting")).toBe(true));
		await vi.waitFor(() =>
			expect(s.events.at(-1)).toMatchObject({
				type: "frame",
				view: 2,
				image: "data:image/jpeg;base64,BBBB",
			}),
		);
	} finally {
		await s.dispose();
	}
});

it("启动时主帧 _loaderId 尚未就绪但首帧渲染后已填充时，后续同文档 SPA 路由变更不触发 waiting", async () => {
	const s = fixture();
	s.setLoaderId(undefined);
	s.capture.mockImplementationOnce(async () => {
		s.setLoaderId("loader-late");
		return { data: "AAAA" };
	});
	try {
		const started = await s.start();
		if (!started.ok) throw Error(started.code);
		await vi.waitFor(() =>
			expect(s.events).toEqual([
				{ type: "frame", image: "data:image/jpeg;base64,AAAA", interactive: true, view: 1 },
			]),
		);
		s.navigateMain();
		await new Promise((resolve) => setTimeout(resolve, 150));
		expect(s.events.map((e) => e.type)).toEqual(["frame"]);
		s.panel.input({ type: "pointer", view: 1, phase: "down", x: 0.5, y: 0.25 });
		s.panel.input({ type: "pointer", view: 1, phase: "up", x: 0.5, y: 0.25 });
		await vi.waitFor(() => expect(s.page.mouse.down).toHaveBeenCalledOnce());
	} finally {
		await s.dispose();
	}
});

it("官网在同一文档内切换验证时读图卡住，撤掉失效二维码并重新取图", async () => {
	const s = fixture();
	const stalled = deferred<unknown[]>();
	const clock = vi.spyOn(Date, "now");
	try {
		const started = await s.start();
		if (!started.ok) throw Error(started.code);
		const query = vi.spyOn(s.page, "$$").mockReturnValueOnce(stalled.promise);
		await vi.waitFor(() => expect(query).toHaveBeenCalled());
		s.capture.mockResolvedValue({ data: "BBBB" });
		clock.mockReturnValue(Date.now() + 6000);
		await vi.waitFor(() => expect(s.events.at(-1)).toMatchObject({ type: "frame", view: 2 }));
		expect(s.events.map((e) => e.type)).toEqual(["frame", "waiting", "frame"]);
	} finally {
		clock.mockRestore();
		stalled.resolve([]);
		await s.dispose();
	}
});

it("验证子页一直无法安全显示时结束等待，不转发未授权画面和点击", async () => {
	const s = fixture();
	const clock = vi.spyOn(Date, "now");
	try {
		const started = await s.start();
		if (!started.ok) throw Error(started.code);
		s.child.url = () => "http://other.example.com/";
		s.setRegion({ x: 100, y: 50, width: 400, height: 300 });
		await vi.waitFor(() => expect(s.events.at(-1)).toEqual({ type: "waiting" }));
		s.panel.input({ type: "pointer", view: 1, phase: "down", x: 0.4, y: 0.5 });
		clock.mockReturnValue(Date.now() + 30_000);
		await vi.waitFor(() => expect(s.close).toHaveBeenCalledOnce());
		expect(await started.completion).toMatchObject({ ok: false, code: "unavailable" });
		expect(s.capture).toHaveBeenCalledOnce();
		expect(s.page.mouse.down).not.toHaveBeenCalled();
	} finally {
		clock.mockRestore();
		await s.dispose();
	}
});

it("手机确认时官网的控件查询尚未返回，仍能停止投屏并交回新会话", async () => {
	const s = fixture();
	const stalled = deferred<unknown[]>();
	try {
		const started = await s.start();
		if (!started.ok) throw Error(started.code);
		const query = vi.spyOn(s.page, "$$").mockReturnValue(stalled.promise);
		await vi.waitFor(() => expect(query).toHaveBeenCalled());
		s.cookie.value = "confirmed";
		await vi.waitFor(() => expect(s.close).toHaveBeenCalledOnce());
		expect(await started.completion).toMatchObject({
			ok: true,
			cookieSnapshot: expect.stringContaining("confirmed"),
		});
		stalled.resolve([]);
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(s.events.map((e) => e.type)).toEqual(["frame", "waiting"]);
		expect(s.capture).toHaveBeenCalledOnce();
	} finally {
		stalled.resolve([]);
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

it("抬起时验证层短暂位移不会让 step.held 永久卡死，位置恢复后下次点击仍能生效", async () => {
	const s = fixture();
	const box = { x: 100, y: 50, width: 400, height: 300 };
	const paused = deferred<{ data: string }>();
	s.setRegion(box);
	try {
		const started = await s.start();
		if (!started.ok) throw Error(started.code);
		// 暂停后续轮询截屏，确保不会因为 invalidate() 重置 view: 1 而掩盖 step.held 卡死。
		s.capture.mockReturnValue(paused.promise);
		const down = deferred<void>();
		s.page.mouse.down.mockImplementationOnce(async () => {
			s.setRegion({ ...box, x: 120 });
			down.resolve();
		});
		s.panel.input({ type: "pointer", view: 1, phase: "down", x: 0.5, y: 0.25 });
		s.panel.input({ type: "pointer", view: 1, phase: "up", x: 0.5, y: 0.25 });
		await down.promise;
		await vi.waitFor(() => expect(s.page.mouse.up).toHaveBeenCalledOnce());
		s.setRegion(box);
		s.panel.input({ type: "pointer", view: 1, phase: "down", x: 0.5, y: 0.25 });
		s.panel.input({ type: "pointer", view: 1, phase: "up", x: 0.5, y: 0.25 });
		await vi.waitFor(() => expect(s.page.mouse.up).toHaveBeenCalledTimes(2));
		expect(s.page.mouse.down).toHaveBeenCalledTimes(2);
		expect(s.events.filter((e) => e.type === "frame")).toHaveLength(1);
	} finally {
		paused.resolve({ data: "AAAA" });
		await s.dispose();
	}
});

it("背压丢帧时不会误记为已发送，下轮轮询会立即重试投递该帧", async () => {
	let dropped = false;
	const s = fixture(12, (event) => {
		if (!dropped && event.type === "frame" && event.image === "data:image/jpeg;base64,BBBB") {
			dropped = true;
			return false;
		}
		return true;
	});
	try {
		const started = await s.start();
		if (!started.ok) throw Error(started.code);
		s.capture.mockResolvedValue({ data: "BBBB" });
		await vi.waitFor(
			() => expect(s.events.at(-1)).toMatchObject({ image: "data:image/jpeg;base64,BBBB" }),
			{ timeout: 1200 },
		);
		expect(dropped).toBe(true);
	} finally {
		await s.dispose();
	}
});

it("放行公网 HTTPS/WSS 子资源与子框导航，拦截非安全请求并按 origin 去重记录警告且不泄露路径与查询参数", async () => {
	const s = fixture();
	try {
		const started = await s.start();
		if (!started.ok) throw Error(started.code);
		const allowed = [
			s.emitRequest("https://auth.zijieapi.com/ucenter_web/second_verification.js", {
				resourceType: "script",
				navigation: false,
			}),
			s.emitRequest("https://other-cdn.example.net/chunk.js", {
				resourceType: "script",
				navigation: false,
			}),
			s.emitRequest("https://auth.example.net/verify", {
				resourceType: "document",
				navigation: true,
				mainFrame: false,
			}),
			s.emitRequest("wss://frontier.example.net/ws", {
				resourceType: "websocket",
				navigation: false,
			}),
		];
		for (const req of allowed) {
			expect(req.continue).toHaveBeenCalledOnce();
			expect(req.abort).not.toHaveBeenCalled();
		}
		expect(
			s.logs.filter((line) => line.includes("extension.browser_login_request_blocked")),
		).toHaveLength(0);

		const r1 = s.emitRequest("http://blocked.example.net/secret/path?token=xyz", {
			resourceType: "script",
			navigation: false,
		});
		const r2 = s.emitRequest("http://blocked.example.net/secret/path?token=xyz", {
			resourceType: "script",
			navigation: false,
		});
		const rLoopback = s.emitRequest("https://127.0.0.1/admin?tk=1", {
			resourceType: "fetch",
			navigation: false,
		});
		const rIp = s.emitRequest("https://8.133.123.137/probe", {
			resourceType: "fetch",
			navigation: false,
		});
		const rLocal = s.emitRequest("https://box.local/api", {
			resourceType: "xhr",
			navigation: false,
		});
		const rPort = s.emitRequest("https://example.com:8443/api", {
			resourceType: "xhr",
			navigation: false,
		});
		const rExtProbe = s.emitRequest("chrome-extension://abcdef/probe.js", {
			resourceType: "script",
			navigation: false,
		});
		for (const req of [r1, r2, rLoopback, rIp, rLocal, rPort, rExtProbe]) {
			expect(req.abort).toHaveBeenCalledOnce();
			expect(req.continue).not.toHaveBeenCalled();
		}
		const matched = s.logs.filter((line) =>
			line.includes("extension.browser_login_request_blocked"),
		);
		expect(matched).toHaveLength(5);
		expect(matched[0]).toContain("http://blocked.example.net");
		expect(matched[0]).toContain("script");
		expect(matched.join("\n")).not.toMatch(/\/secret\/path|token|xyz|tk=1|chrome-extension/);
	} finally {
		await s.dispose();
	}
});

it("未授权验证子框架只按 origin 去重记录警告且不泄露路径与查询参数", async () => {
	const s = fixture();
	try {
		const started = await s.start();
		if (!started.ok) throw Error(started.code);
		s.child.url = () => "http://other.example.com/private?tk=99";
		s.setRegion({ x: 100, y: 50, width: 400, height: 300 });
		await vi.waitFor(() =>
			expect(s.logs.some((line) => line.includes("extension.browser_login_frame_blocked"))).toBe(
				true,
			),
		);
		await vi.waitFor(() => expect(s.capture.mock.calls.length).toBeGreaterThanOrEqual(1));
		await new Promise((resolve) => setTimeout(resolve, 400));
		const matched = s.logs.filter((line) => line.includes("extension.browser_login_frame_blocked"));
		expect(matched).toHaveLength(1);
		expect(matched[0]).toContain("http://other.example.com");
		expect(matched[0]).not.toMatch(/\/private|tk=99|99/);
	} finally {
		await s.dispose();
	}
});

it("交互模式允许未列出的公网 HTTPS 验证子框架渲染、接收点击和数字按键", async () => {
	const s = fixture();
	try {
		const started = await s.start();
		if (!started.ok) throw Error(started.code);
		s.child.url = () => "https://auth.example.net/ucenter_web/verify";
		s.focused.mockResolvedValue(true);
		s.setRegion({ x: 100, y: 50, width: 400, height: 300 });
		s.capture.mockResolvedValue({ data: "BBBB" });
		await vi.waitFor(() =>
			expect(s.events.at(-1)).toMatchObject({
				type: "frame",
				view: 2,
				image: "data:image/jpeg;base64,BBBB",
			}),
		);
		s.panel.input({ type: "pointer", view: 2, phase: "down", x: 0.5, y: 0.25 });
		s.panel.input({ type: "pointer", view: 2, phase: "up", x: 0.5, y: 0.25 });
		s.panel.input({ type: "key", view: 2, key: "6" });
		await vi.waitFor(() => expect(s.page.mouse.up).toHaveBeenCalledOnce());
		await vi.waitFor(() => expect(s.page.keyboard.press).toHaveBeenCalledWith("6"));
		expect(
			s.logs.filter((line) => line.includes("extension.browser_login_frame_blocked")),
		).toHaveLength(0);
	} finally {
		await s.dispose();
	}
});

it("忽略过时输入和输入处理器抛错时只记录脱敏原因和错误名", async () => {
	const s = fixture();
	s.setRegion({ x: 100, y: 50, width: 400, height: 300 });
	try {
		const started = await s.start();
		if (!started.ok) throw Error(started.code);
		s.panel.input({ type: "pointer", view: 99, phase: "down", x: 0.5, y: 0.25 });
		await vi.waitFor(() =>
			expect(
				s.logs.some(
					(line) =>
						line.includes("extension.browser_login_input_ignored") &&
						line.includes("view_mismatch"),
				),
			).toBe(true),
		);
		s.page.mouse.down.mockRejectedValueOnce(new Error("boom-secret-detail"));
		s.panel.input({ type: "pointer", view: 1, phase: "down", x: 0.5, y: 0.25 });
		await vi.waitFor(() =>
			expect(
				s.logs.some(
					(line) =>
						line.includes("extension.browser_login_input_ignored") &&
						line.includes("handler_error"),
				),
			).toBe(true),
		);
		const errorLine = s.logs.find((line) => line.includes("handler_error"));
		expect(errorLine).toContain("Error");
		expect(errorLine).not.toContain("boom-secret-detail");
	} finally {
		await s.dispose();
	}
});

it("手动核验失败只记录错误码和 cookie 名称，不泄露 cookie 值和错误原文", async () => {
	const s = fixture(13);
	const checkSession = vi
		.fn<NonNullable<InteractiveLoginOptions["checkSession"]>>()
		.mockResolvedValue(fail("unauthorized", "private error"));
	try {
		s.cookie.value = "secret-visitor-val";
		const started = await s.start({ ...site, checkSession });
		if (!started.ok) throw Error(started.code);
		s.panel.input({ type: "check", view: 1 });
		await vi.waitFor(() =>
			expect(s.logs.some((line) => line.includes("extension.browser_login_check_failed"))).toBe(
				true,
			),
		);
		const matched = s.logs.find((line) => line.includes("extension.browser_login_check_failed"));
		expect(matched).toContain("unauthorized");
		expect(matched).toContain("sid");
		expect(matched).not.toMatch(/secret-visitor-val|private error/);
	} finally {
		await s.dispose();
	}
});

it("截屏使用 3000ms 超时，TimeoutError 按节流记录警告", async () => {
	const s = fixture();
	try {
		const started = await s.start();
		if (!started.ok) throw Error(started.code);
		expect(s.capture.mock.calls[0]?.[2]).toEqual({ timeout: 3000 });
		const timeoutErr = new Error("timed out");
		timeoutErr.name = "TimeoutError";
		s.capture.mockRejectedValue(timeoutErr);
		await vi.waitFor(() =>
			expect(s.logs.some((line) => line.includes("extension.browser_login_capture_timeout"))).toBe(
				true,
			),
		);
		await new Promise((resolve) => setTimeout(resolve, 450));
		const matched = s.logs.filter((line) =>
			line.includes("extension.browser_login_capture_timeout"),
		);
		expect(matched).toHaveLength(1);
	} finally {
		await s.dispose();
	}
});

it("修订 12/13/14 均不限制资源域名和验证来源数量，但仍拒绝非公网 HTTPS 登录页或验证来源", async () => {
	const domains16 = ["example.com", ...Array.from({ length: 15 }, (_, i) => `cdn${i}.example.net`)];
	const domains25 = ["example.com", ...Array.from({ length: 24 }, (_, i) => `cdn${i}.example.net`)];
	const origins11 = Array.from({ length: 11 }, (_, i) => `https://v${i}.example.net`);

	for (const [revision, resourceDomains, verificationOrigins] of [
		[12, [], []],
		[13, domains16, origins11],
		[14, domains25, origins11],
	] as const) {
		const s = fixture(revision);
		try {
			const started = await s.start({
				...site,
				resourceDomains,
				verificationOrigins,
			});
			expect(started.ok).toBe(true);
			s.controller.abort();
			if (started.ok) await started.completion;
		} finally {
			await s.dispose();
		}
	}

	for (const badUrl of [
		"http://login.example.com/",
		"https://127.0.0.1/",
		"https://login.local/",
	]) {
		const s = fixture(14);
		try {
			const badPanel = createLoginPanel(new URL(badUrl).origin, s.controller.signal, () => {});
			expect(await s.start({ ...site, url: badUrl }, badPanel.request)).toMatchObject({
				ok: false,
				code: "invalid",
			});
		} finally {
			await s.dispose();
		}
	}
	for (const badOrigin of ["http://verify.example.com", "https://127.0.0.1"]) {
		const s = fixture(14);
		try {
			expect(await s.start({ ...site, verificationOrigins: [badOrigin] })).toMatchObject({
				ok: false,
				code: "invalid",
			});
		} finally {
			await s.dispose();
		}
	}
});

it("放行非导航的 data: 非文档子资源与任意公网 HTTPS 的 blob: 子资源，仍拦截危险类型并记录协议", async () => {
	const s = fixture();
	try {
		const started = await s.start();
		if (!started.ok) throw Error(started.code);
		const allowed = [
			s.emitRequest("data:application/wasm;base64,AA==", { resourceType: "fetch" }),
			s.emitRequest("blob:https://login.example.com/worker-1", { resourceType: "script" }),
			s.emitRequest("blob:https://auth.example.net/chunk-1", { resourceType: "fetch" }),
		];
		for (const req of allowed) {
			expect(req.continue).toHaveBeenCalledOnce();
			expect(req.abort).not.toHaveBeenCalled();
		}
		expect(
			s.logs.filter((line) => line.includes("extension.browser_login_request_blocked")),
		).toHaveLength(0);

		const blocked = [
			s.emitRequest("data:text/html,<h1>x</h1>", { resourceType: "document" }),
			s.emitRequest("data:text/html,<h1>x</h1>", { resourceType: "script", navigation: true }),
			s.emitRequest("blob:http://127.0.0.1/secret-id", { resourceType: "fetch" }),
			s.emitRequest("blob:https://127.0.0.1/secret-id", { resourceType: "fetch" }),
			s.emitRequest("blob:null/secret-blob", { resourceType: "image" }),
		];
		for (const req of blocked) {
			expect(req.abort).toHaveBeenCalledOnce();
			expect(req.continue).not.toHaveBeenCalled();
		}
		const logs = s.logs.filter((line) => line.includes("extension.browser_login_request_blocked"));
		expect(logs.some((line) => line.includes('"protocol":"blob:"'))).toBe(true);
		expect(logs.join("\n")).not.toMatch(/secret-id|secret-blob|<h1>x<\/h1>/);
	} finally {
		await s.dispose();
	}
});

it("拦截日志按关键请求与噪点分级去重，24 条噪点不会吞掉后续关键请求日志", async () => {
	const s = fixture();
	try {
		const started = await s.start();
		if (!started.ok) throw Error(started.code);
		for (let i = 0; i < 24; i++) {
			const type = i % 3 === 0 ? "image" : i % 3 === 1 ? "ping" : "other";
			s.emitRequest(`http://noise${i}.example.net/p`, { resourceType: type });
		}
		const critical = s.emitRequest("http://critical.example.net/auth/check?tk=1", {
			resourceType: "xhr",
		});
		expect(critical.abort).toHaveBeenCalledOnce();
		const criticalLog = s.logs.find(
			(line) =>
				line.includes("extension.browser_login_request_blocked") &&
				line.includes("http://critical.example.net"),
		);
		expect(criticalLog).toBeDefined();
		expect(criticalLog).not.toMatch(/\/auth\/check|tk=1/);
	} finally {
		await s.dispose();
	}
});

it("画面暂停期间的非移动输入记录 no_handler，未聚焦输入框的按键记录 no_focus_target", async () => {
	const s = fixture(13);
	const checkGate = deferred<Result>();
	const checkSession = vi
		.fn<NonNullable<InteractiveLoginOptions["checkSession"]>>()
		.mockReturnValue(checkGate.promise);
	s.setRegion({ x: 100, y: 50, width: 400, height: 300 });
	try {
		const started = await s.start({ ...site, checkSession });
		if (!started.ok) throw Error(started.code);
		s.panel.input({ type: "key", view: 1, key: "5" });
		await vi.waitFor(() =>
			expect(
				s.logs.some(
					(line) =>
						line.includes("extension.browser_login_input_ignored") &&
						line.includes("no_focus_target"),
				),
			).toBe(true),
		);
		s.panel.input({ type: "check", view: 1 });
		s.panel.input({ type: "pointer", view: 1, phase: "move", x: 0.2, y: 0.2 });
		s.panel.input({ type: "pointer", view: 1, phase: "down", x: 0.5, y: 0.5 });
		await vi.waitFor(() =>
			expect(
				s.logs.some(
					(line) =>
						line.includes("extension.browser_login_input_ignored") && line.includes("no_handler"),
				),
			).toBe(true),
		);
		expect(s.logs.filter((line) => line.includes("no_handler"))).toHaveLength(1);
	} finally {
		checkGate.resolve(fail("unauthorized", "done"));
		await s.dispose();
	}
});

it("手动核验失败时记录脱敏的结构化诊断信息（regionKind / frameOrigins / pointerDownCount / lastHit）", async () => {
	const s = fixture(13);
	const checkSession = vi
		.fn<NonNullable<InteractiveLoginOptions["checkSession"]>>()
		.mockResolvedValue(fail("unauthorized", "private error"));
	s.child.url = () => "https://verify.example.com/private?tk=abc";
	s.setRegion({ x: 100, y: 50, width: 400, height: 300 });
	s.page.evaluate.mockResolvedValue({
		tag: "IFRAME",
		fullViewport: true,
		rect: { x: 100.4, y: 50.2, width: 400.6, height: 300.1 },
		cursor: "pointer",
		viewport: { width: 1280, height: 900, scrollX: 0, scrollY: 0 },
		outer: { width: 1280, height: 960 },
		dpr: 1,
		hasFocus: true,
		activeTag: "BODY",
		domInput: {
			downCount: 2,
			clickCount: 1,
			lastDown: { x: 300.2, y: 125.4, tag: "DIV", trusted: true },
			lastClick: { x: 300.2, y: 125.4, tag: "DIV", trusted: true },
		},
		iframeSrc: "https://challenge.example.net/secret/frame?token=xyz",
	} as never);
	try {
		s.cookie.value = "secret-cookie-val";
		const started = await s.start({ ...site, checkSession });
		if (!started.ok) throw Error(started.code);
		s.openPopup();
		s.panel.input({ type: "pointer", view: 1, phase: "down", x: 0.5, y: 0.25 });
		s.panel.input({ type: "pointer", view: 1, phase: "up", x: 0.5, y: 0.25 });
		await vi.waitFor(() => expect(s.page.mouse.up).toHaveBeenCalledOnce());
		s.panel.input({ type: "pointer", view: 1, phase: "down", x: 0.5, y: 0.25 });
		s.panel.input({ type: "pointer", view: 1, phase: "cancel", x: 0.5, y: 0.25 });
		await vi.waitFor(() => expect(s.page.mouse.up).toHaveBeenCalledTimes(2));
		s.panel.input({ type: "check", view: 1 });
		await vi.waitFor(() =>
			expect(s.logs.some((line) => line.includes("extension.browser_login_check_failed"))).toBe(
				true,
			),
		);
		const matched = s.logs.find((line) => line.includes("extension.browser_login_check_failed"));
		expect(matched).toContain('"regionKind":"challenge"');
		expect(matched).toContain('"pointerDownCount":2');
		expect(matched).toContain('"pointerUpCount":1');
		expect(matched).toContain('"pointerCancelCount":1');
		expect(matched).toContain('"popupClosedCount":1');
		expect(matched).toContain('"https://login.example.com"');
		expect(matched).toContain('"https://verify.example.com"');
		expect(matched).toContain('"tag":"IFRAME"');
		expect(matched).toContain('"fullViewport":true');
		expect(matched).toContain('"point":{"x":300,"y":125}');
		expect(matched).toContain('"rect":{"x":100,"y":50,"width":401,"height":300}');
		expect(matched).toContain('"cursor":"pointer"');
		expect(matched).toContain('"viewport":{"width":1280,"height":900,"scrollX":0,"scrollY":0}');
		expect(matched).toContain('"outer":{"width":1280,"height":960}');
		expect(matched).toContain('"dpr":1');
		expect(matched).toContain('"hasFocus":true');
		expect(matched).toContain('"activeTag":"BODY"');
		expect(matched).toContain(
			'"domInput":{"downCount":2,"clickCount":1,"lastDown":{"x":300,"y":125,"tag":"DIV","trusted":true},"lastClick":{"x":300,"y":125,"tag":"DIV","trusted":true}}',
		);
		expect(matched).toContain('"iframeOrigin":"https://challenge.example.net"');
		expect(matched).not.toMatch(
			/secret-cookie-val|private error|\/private|tk=abc|\/secret\/frame|token=xyz/,
		);
	} finally {
		await s.dispose();
	}
});

it("复用主帧已有的 CDP 会话截屏，不新建第二条会话也不 detach 主会话", async () => {
	const s = fixture();
	const primarySend = vi.fn(async () => ({ data: "PRIM" }));
	const primaryDetach = vi.fn(async () => {});
	const createSession = vi.fn(async () => ({ send: s.capture, detach: async () => {} }));
	(s.page as unknown as { client?: unknown }).client = {
		send: primarySend,
		detach: primaryDetach,
	};
	(s.page as unknown as { createCDPSession: typeof createSession }).createCDPSession =
		createSession;
	try {
		const started = await s.start();
		if (!started.ok) throw Error(started.code);
		await vi.waitFor(() =>
			expect(s.events).toContainEqual({
				type: "frame",
				image: "data:image/jpeg;base64,PRIM",
				interactive: true,
				view: 1,
			}),
		);
		expect(primarySend).toHaveBeenCalledWith(
			"Page.captureScreenshot",
			expect.objectContaining({ format: "jpeg" }),
			{ timeout: 3000 },
		);
		expect(createSession).not.toHaveBeenCalled();
	} finally {
		await s.dispose();
	}
	expect(primaryDetach).not.toHaveBeenCalled();
});

it("节点查询遇到瞬态 Could not find node with given id 时跳过该节点，不闪 waiting 也不自增 view", async () => {
	const s = fixture();
	const box = { x: 100, y: 50, width: 400, height: 300 };
	let throwStale = false;
	let sawStale = false;
	vi.spyOn(s.page, "$$").mockImplementation(async (selector: string) => {
		if (selector !== site.verificationSelector) return [];
		if (throwStale) {
			throwStale = false;
			sawStale = true;
			return [
				{
					evaluate: async () => {
						throw new Error("Could not find node with given id");
					},
					contentFrame: async () => s.child,
					dispose: async () => {},
				},
			];
		}
		return [
			{
				evaluate: () => box,
				contentFrame: async () => s.child,
				dispose: async () => {},
			},
		];
	});
	try {
		const started = await s.start();
		if (!started.ok) throw Error(started.code);
		expect(s.events).toEqual([
			{ type: "frame", image: "data:image/jpeg;base64,AAAA", interactive: true, view: 1 },
		]);
		s.capture.mockResolvedValue({ data: "BBBB" });
		throwStale = true;
		await vi.waitFor(() => expect(sawStale).toBe(true));
		await vi.waitFor(() =>
			expect(s.events.at(-1)).toMatchObject({
				type: "frame",
				view: 1,
				image: "data:image/jpeg;base64,BBBB",
			}),
		);
		expect(s.events.map((e) => e.type)).not.toContain("waiting");
		s.panel.input({ type: "pointer", view: 1, phase: "down", x: 0.5, y: 0.25 });
		s.panel.input({ type: "pointer", view: 1, phase: "up", x: 0.5, y: 0.25 });
		await vi.waitFor(() => expect(s.page.mouse.up).toHaveBeenCalledOnce());
		expect(s.page.mouse.down).toHaveBeenCalledOnce();
	} finally {
		await s.dispose();
	}
});

it("持续背压丢帧但截屏仍健康时，不触发 waiting 也不自增 view，恢复后继续在原 view 投递", async () => {
	let dropping = false;
	let fakeNow = Date.now();
	const clock = vi.spyOn(Date, "now").mockImplementation(() => fakeNow);
	const s = fixture(12, (event) => {
		if (dropping && event.type === "frame") return false;
		return true;
	});
	try {
		const started = await s.start();
		if (!started.ok) throw Error(started.code);
		const startSentAt = fakeNow;
		dropping = true;
		s.capture.mockImplementation(async () => {
			fakeNow += 1000;
			return { data: "BBBB" };
		});
		await vi.waitFor(() => expect(fakeNow - startSentAt).toBeGreaterThanOrEqual(6000), {
			timeout: 5000,
		});
		await new Promise((resolve) => setTimeout(resolve, 450));
		expect(s.events.map((e) => e.type)).toEqual(["frame"]);
		dropping = false;
		await vi.waitFor(() =>
			expect(s.events.at(-1)).toMatchObject({
				type: "frame",
				view: 1,
				image: "data:image/jpeg;base64,BBBB",
			}),
		);
		expect(s.events.map((e) => e.type)).toEqual(["frame", "frame"]);
	} finally {
		clock.mockRestore();
		await s.dispose();
	}
});

it("拖动期间 pointer move 不重复执行 locate()，down 和 up 仍校验区域未变", async () => {
	const s = fixture();
	const box = { x: 100, y: 50, width: 400, height: 300 };
	const paused = deferred<{ data: string }>();
	s.setRegion(box);
	const query = vi.spyOn(s.page, "$$");
	try {
		const started = await s.start();
		if (!started.ok) throw Error(started.code);
		s.capture.mockReturnValue(paused.promise);
		await vi.waitFor(() => expect(s.capture.mock.calls.length).toBeGreaterThanOrEqual(2));
		query.mockClear();
		s.panel.input({ type: "pointer", view: 1, phase: "down", x: 0.25, y: 0.25 });
		s.panel.input({ type: "pointer", view: 1, phase: "move", x: 0.4, y: 0.25 });
		s.panel.input({ type: "pointer", view: 1, phase: "move", x: 0.6, y: 0.25 });
		s.panel.input({ type: "pointer", view: 1, phase: "up", x: 0.6, y: 0.25 });
		await vi.waitFor(() => expect(s.page.mouse.up).toHaveBeenCalledOnce());
		expect(query.mock.calls.filter(([sel]) => sel === site.verificationSelector)).toHaveLength(2);
	} finally {
		paused.resolve({ data: "AAAA" });
		await s.dispose();
	}
});

it("登录页导航前注入外部协议防护，拦截自定义协议 iframe 与链接点击且不影响正常网页链接", async () => {
	const s = fixture();
	try {
		const started = await s.start();
		if (!started.ok) throw Error(started.code);
		const injectedAt = s.order.indexOf("evaluateOnNewDocument");
		const navigatedAt = s.order.indexOf("goto");
		expect(injectedAt).toBeGreaterThanOrEqual(0);
		expect(navigatedAt).toBeGreaterThan(injectedAt);
		expect(s.newDocumentScripts.length).toBeGreaterThanOrEqual(1);
		const script = s.newDocumentScripts[0];
		if (!script) throw new Error("Missing new-document script");

		// 1) https 文档：head 延迟挂载时通过 MutationObserver 只注入一次 CSP meta
		const prepend = vi.fn();
		const createdMeta = { httpEquiv: "", content: "" };
		const doc: {
			head: { prepend: typeof prepend } | null;
			createElement: (tag: string) => typeof createdMeta;
		} = {
			head: null,
			createElement: vi.fn(() => createdMeta),
		};
		let onMutate: (() => void) | undefined;
		const observe = vi.fn();
		const disconnect = vi.fn();
		class FakeMutationObserver {
			constructor(cb: () => void) {
				onMutate = cb;
			}
			observe = observe;
			disconnect = disconnect;
		}
		let clickHandler:
			| ((ev: {
					target: {
						closest: (sel: string) => { getAttribute: (name: string) => string | null } | null;
					} | null;
					preventDefault: () => void;
			  }) => void)
			| undefined;
		const addEventListener = vi.fn(
			(type: string, handler: typeof clickHandler, capture?: boolean) => {
				if (type === "click" && capture === true) clickHandler = handler;
			},
		);
		vi.stubGlobal("location", { protocol: "https:", href: "https://login.example.com/" });
		vi.stubGlobal("document", doc);
		vi.stubGlobal("MutationObserver", FakeMutationObserver);
		vi.stubGlobal("addEventListener", addEventListener);

		script();
		expect(observe).toHaveBeenCalledWith(doc, { childList: true, subtree: true });
		expect(prepend).not.toHaveBeenCalled();

		doc.head = { prepend };
		onMutate?.();
		onMutate?.();
		expect(prepend).toHaveBeenCalledOnce();
		expect(createdMeta).toEqual({
			httpEquiv: "Content-Security-Policy",
			content: "frame-src https: data: blob:",
		});
		expect(disconnect).toHaveBeenCalled();

		// 自定义外部协议链接被 preventDefault，普通网页链接不受影响
		expect(clickHandler).toBeDefined();
		const clickHref = (href: string) => {
			const preventDefault = vi.fn();
			clickHandler?.({
				target: {
					closest: (sel: string) => (sel === "a[href]" ? { getAttribute: () => href } : null),
				},
				preventDefault,
			});
			return preventDefault;
		};
		expect(clickHref("bitbrowser://cc/")).toHaveBeenCalledOnce();
		expect(clickHref("douyin://open")).toHaveBeenCalledOnce();
		expect(clickHref("https://login.example.com/help")).not.toHaveBeenCalled();
		expect(clickHref("/relative")).not.toHaveBeenCalled();
		expect(clickHref("javascript:void(0)")).not.toHaveBeenCalled();

		// 2) 非 https 文档（如 about:blank）：不操作 head，不挂载监听器
		const blankPrepend = vi.fn();
		const blankObserve = vi.fn();
		const blankAddEventListener = vi.fn();
		vi.stubGlobal("location", { protocol: "about:", href: "about:blank" });
		vi.stubGlobal("document", {
			head: { prepend: blankPrepend },
			createElement: vi.fn(() => ({ httpEquiv: "", content: "" })),
		});
		vi.stubGlobal(
			"MutationObserver",
			class {
				observe = blankObserve;
				disconnect = vi.fn();
			},
		);
		vi.stubGlobal("addEventListener", blankAddEventListener);

		script();
		expect(blankPrepend).not.toHaveBeenCalled();
		expect(blankObserve).not.toHaveBeenCalled();
		expect(blankAddEventListener).not.toHaveBeenCalled();
	} finally {
		vi.unstubAllGlobals();
		await s.dispose();
	}
});
