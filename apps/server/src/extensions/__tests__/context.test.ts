/**
 * 交给拓展的那面 ctx —— **第一版刻意很窄**(ADR-0012 决策 13:窄面加宽容易,反过来不行)。
 *
 * 这个文件钉的是它承重的那一条:**一切副作用都经由 ctx 注册,所以卸载才能干净**
 * (决策 11)。只要留一条旁路,卸载就不干净,而**不干净的卸载比要求重启更难 debug** ——
 * 定时器还在跑、端点还挂着,而面板上写着「已停用」。
 */

import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { LoginPanelEvent } from "@bilibili-notify/contract";
import { Hono } from "hono";
import type { Page } from "puppeteer-core";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { noExtensionI18n } from "../../__tests__/support/extension-locales.js";
import { integrationIo } from "../../__tests__/support/integration-io.js";
import { memoryStores } from "../../__tests__/support/memory-key-value-store.js";
import { png } from "../../__tests__/support/report-images.js";
import { silentLogger } from "../../__tests__/support/silent-logger.js";
import { i18n } from "../../i18n/index.js";
import { createImageFetcher } from "../../images/image-fetcher.js";
import { imageRefOf } from "../../images/image-store.js";
import { createValueRedactor } from "../../logs/value-redactor.js";
import { createExtensionContext } from "../context.js";
import { createLoginPanel } from "../login-panel.js";
import { createExtensionMounts, EXTENSION_MOUNT_PREFIX } from "../mount.js";
import { coreStubs, fakeHost, loginRequest, makeRuntime } from "./context-fixture.js";

beforeEach(() => i18n.set({ locale: "zh-CN", voice: "maid" }));

// Only the login protocol and geometry are simulated. No browser or network access.
describe("短信操作模拟", () => {
	async function startSms({
		scale = 1,
		countdown = false,
		stallAfterClick = false,
		covered = false,
		helpLink = false,
	} = {}) {
		const controller = new AbortController();
		const clicks: number[][] = [];
		let scanned = false;
		let stalled = false;
		let navigated: ((frame: unknown) => void) | undefined;
		let reloadOnHit = false;
		let challengeOnly = false;
		let submitAvailable = false;
		function element(tagName: string, x: number, y: number, width: number, height: number) {
			const node = {
				tagName,
				type: "tel",
				select() {},
				textContent: tagName === "P" ? "请点击发送验证码以验证身份" : "发送验证码",
				offsetWidth: width,
				offsetHeight: height,
				clientLeft: 0,
				clientTop: 0,
				contains: (target: unknown) => target === node,
				checkVisibility: () => true,
				closest: (css: string) =>
					(tagName === "BUTTON" || (tagName === "P" && helpLink)) && css.includes("button")
						? node
						: null,
				getBoundingClientRect: () =>
					tagName === "IFRAME"
						? { x, y, width: width * scale, height: height * scale }
						: { x, y, width, height },
				ownerDocument: {
					elementFromPoint: (px: number) => {
						if (tagName === "IFRAME" && px > 340 && reloadOnHit) {
							reloadOnHit = false;
							navigated?.(child);
						}
						return tagName === "IFRAME" && covered && px > 340 ? null : node;
					},
					defaultView: {
						getComputedStyle: () => ({ cursor: "auto", paddingLeft: "0", paddingTop: "0" }),
					},
				},
			};
			return {
				evaluate: (fn: (el: unknown, arg: unknown) => unknown, arg: unknown) => fn(node, arg),
				type: async () => {},
				dispose: async () => {},
				contentFrame: async () => child,
				get frame() {
					return child;
				},
				clickablePoint: async () => ({ x: 100 + x + width / 2, y: 50 + y + height / 2 }),
			};
		}
		const iframe = element("IFRAME", 100, 50, 400, 300);
		const child = {
			url: () => "https://verify.example.com/",
			page: () => page,
			frameElement: async () => iframe,
			$$: async (s: string) => {
				if (stallAfterClick && clicks.length && !controller.signal.aborted) {
					stalled = true;
					await new Promise<void>((resolve) =>
						controller.signal.addEventListener("abort", () => resolve(), { once: true }),
					);
				}
				if (s === ".ok" && submitAvailable) return [element("BUTTON", 220, 210, 100, 40)];
				if (s === "input" && !challengeOnly) return [element("INPUT", 30, 120, 180, 40)];
				if (s === "::-p-text(发送验证码)") {
					const hint = element("P", 10, 20, 300, 40);
					return countdown && clicks.length ? [hint] : [hint, element("BUTTON", 220, 120, 100, 40)];
				}
				return [];
			},
		};
		const page = {
			on(name: string, fn: (frame: unknown) => void) {
				if (name === "framenavigated") navigated = fn;
			},
			off() {},
			setBypassServiceWorker() {},
			setRequestInterception() {},
			evaluateOnNewDocument: vi.fn(async () => {}),
			emulateFocusedPage() {},
			goto() {},
			isClosed: () => false,
			url: () => loginRequest.url,
			mainFrame: () => page,
			mouse: { click: (x: number, y: number) => clicks.push([x, y]) },
			createCDPSession: async () => ({
				send: async () => ({ data: "AAAA" }),
				detach: async () => {},
			}),
			$$: async (s: string) => {
				if (!scanned && s === ".code") return [element("CANVAS", 0, 0, 120, 120)];
				if (scanned && s === "#check") return [iframe];
				return [];
			},
		};
		const close = vi.fn(async () => {});
		const h = makeRuntime("sample", undefined, undefined, async () => ({
			newPage: async () => page as unknown as Page,
			close,
		}));
		const events: LoginPanelEvent[] = [];
		const panel = createLoginPanel("https://login.example.com", controller.signal, (event) => {
			events.push(event);
			if (event.type === "qr") scanned = true;
		});
		const dispose = async () => {
			controller.abort();
			await h.runtime.dispose();
		};
		try {
			const started = await h.ctx.beginBrowserLogin(
				{
					...loginRequest,
					verificationSelector: "#check",
					verificationOrigins: ["https://verify.example.com"],
					sms: { input: "input", send: "::-p-text(发送验证码)", submit: ".ok" },
				},
				h.ctx.signal,
				panel.request,
			);
			if (!started.ok) throw Error(started.code);
			const sms = await vi.waitUntil(() => events.find((e) => e.type === "sms"));
			if (sms?.type !== "sms") throw Error("Missing SMS form");
			return {
				clicks,
				closed: close,
				stalled: () => stalled,
				completion: started.completion,
				events,
				dispose,
				cover(value: boolean) {
					covered = value;
				},
				navigate: () => navigated?.(child),
				reloadOnNextHit() {
					reloadOnHit = true;
				},
				challenge(value: boolean) {
					challengeOnly = value;
				},
				showSubmit() {
					submitAvailable = true;
				},
				verify: () => panel.input({ type: "code", view: sms.view, code: "142536" }),
				view: sms.view,
				send: () => panel.input({ type: "send", view: sms.view }),
			};
		} catch (e) {
			await dispose();
			throw e;
		}
	}
	it.each([
		["发送验证码的说明文字和按钮同时匹配时，只点真正的按钮", 1, [370, 190]],
		["验证子页面缩放后，发码仍命中按钮中心", 0.5, [235, 120]],
	] as const)("%s", async (_name, scale, point) => {
		const session = await startSms({ scale });
		try {
			session.send();
			await vi.waitFor(() => expect(session.clicks).toEqual([point]));
		} finally {
			await session.dispose();
		}
	});
	it("说明链接也能点击时，优先点文字完全匹配的发码按钮", async () => {
		const session = await startSms({ helpLink: true });
		try {
			session.send();
			await vi.waitFor(() => expect(session.clicks).toEqual([[370, 190]]));
		} finally {
			await session.dispose();
		}
	});
	it("验证框中心可见但发码按钮被外层遮住时，面板不提供发码", async () => {
		const session = await startSms({ covered: true });
		try {
			expect(session.events.at(-1)).toMatchObject({ type: "sms", canSend: false });
			expect(session.clicks).toHaveLength(0);
		} finally {
			await session.dispose();
		}
	});
	it("官网开始倒计时后，只剩说明文字时不会误判按钮仍然可用", async () => {
		const session = await startSms({ countdown: true });
		try {
			session.send();
			await vi.waitFor(() =>
				expect(session.events.at(-1)).toMatchObject({ type: "sms", canSend: false }),
			);
			expect(session.events.at(-1)).not.toHaveProperty("sendState", "waiting");
			expect(session.clicks).toHaveLength(1);
		} finally {
			await session.dispose();
		}
	});
	it("验证码提交按钮暂不可用会提示，恢复后手动提交不回传验证码", async () => {
		const session = await startSms();
		try {
			session.verify();
			await vi.waitFor(() =>
				expect(session.events.at(-1)).toMatchObject({ type: "sms", submitMissed: true }),
			);
			expect(session.clicks).toEqual([]);
			session.showSubmit();
			session.verify();
			await vi.waitFor(() => expect(session.clicks).toEqual([[370, 280]]));
			await vi.waitFor(() =>
				expect(session.events.at(-1)).not.toHaveProperty("submitMissed", true),
			);
			expect(JSON.stringify(session.events)).not.toContain("142536");
		} finally {
			await session.dispose();
		}
	});
	it("定位发码按钮期间验证页重载，旧点击不能落在新页面上", async () => {
		const session = await startSms();
		try {
			session.reloadOnNextHit();
			session.send();
			await vi.waitFor(() =>
				expect(session.events.at(-1)).toMatchObject({
					type: "sms",
					view: session.view + 1,
					canSend: true,
				}),
			);
			expect(session.clicks).toEqual([]);
		} finally {
			await session.dispose();
		}
	});
	it("发码按钮临时被遮挡，立即说明未点击，恢复后由用户重试，不消耗冷却", async () => {
		const session = await startSms();
		try {
			session.cover(true);
			session.send();
			await vi.waitFor(() =>
				expect(session.events.at(-1)).toMatchObject({
					type: "sms",
					canSend: false,
					sendState: "not-clicked",
				}),
			);
			session.cover(false);
			await vi.waitFor(() =>
				expect(session.events.at(-1)).toMatchObject({
					type: "sms",
					canSend: true,
					sendState: "not-clicked",
				}),
			);
			expect(session.clicks).toEqual([]);
			session.send();
			await vi.waitFor(() => expect(session.clicks).toEqual([[370, 190]]));
		} finally {
			await session.dispose();
		}
	});
	it("安全验证接管短信页，返回后旧操作失效，冷却仍生效", async () => {
		const session = await startSms();
		try {
			session.send();
			await vi.waitFor(() => expect(session.clicks).toHaveLength(1));
			session.challenge(true);
			await vi.waitUntil(() => session.events.at(-1)?.type === "frame");
			session.challenge(false);
			await vi.waitUntil(() => session.events.at(-1)?.type === "sms");
			const sms = session.events.at(-1);
			expect(sms).toMatchObject({ type: "sms", canSend: false });
			expect(sms).not.toHaveProperty("view", session.view);
			expect(sms).not.toHaveProperty("sendState", "waiting");
			session.send();
			expect(session.clicks).toHaveLength(1);
		} finally {
			await session.dispose();
		}
	});
	it("官网读取挂起也要按短信阶段的时限关闭会话，过期操作失效", async () => {
		vi.useFakeTimers();
		let session: Awaited<ReturnType<typeof startSms>> | undefined;
		try {
			session = await startSms({ stallAfterClick: true });
			session.send();
			await vi.waitUntil(session.stalled);
			await vi.advanceTimersByTimeAsync(180_001);
			expect(session.closed).toHaveBeenCalledOnce();
			expect(await session.completion).toMatchObject({ ok: false, code: "timeout" });
			session.send();
			await vi.advanceTimersByTimeAsync(50);
			expect(session.clicks).toHaveLength(1);
		} finally {
			vi.useRealTimers();
			await session?.dispose();
		}
	});
	it("发码后直接重载相同短信表单，新表单仍报告未确认并沿用冷却", async () => {
		const session = await startSms();
		const now = Date.now();
		const clock = vi.spyOn(Date, "now").mockReturnValue(now);
		try {
			session.send();
			await vi.waitFor(() => expect(session.clicks).toHaveLength(1));
			session.navigate();
			clock.mockReturnValue(now + 6000);
			await vi.waitUntil(() => session.events.at(-1)?.type === "sms");
			expect(session.events.at(-1)).toMatchObject({
				type: "sms",
				view: session.view + 1,
				canSend: false,
				sendState: "unconfirmed",
			});
			expect(session.clicks).toHaveLength(1);
		} finally {
			clock.mockRestore();
			await session.dispose();
		}
	});
	it("发码后验证页重载并阻塞，宿主在等待页持续反馈本次操作", async () => {
		const session = await startSms({ stallAfterClick: true });
		vi.useFakeTimers();
		try {
			session.send();
			await vi.advanceTimersByTimeAsync(0);
			expect(session.clicks).toHaveLength(1);
			session.navigate();
			expect(session.events.at(-1)).toMatchObject({ type: "waiting", sendState: "waiting" });
			await vi.advanceTimersByTimeAsync(5500);
			expect(session.events.at(-1)).toMatchObject({ type: "waiting", sendState: "unconfirmed" });
			expect(session.clicks).toHaveLength(1);
		} finally {
			vi.useRealTimers();
			await session.dispose();
		}
	});
	it("发码后官网读取阻塞，宿主按时报告未确认且不重新点击", async () => {
		const session = await startSms({ stallAfterClick: true });
		vi.useFakeTimers();
		try {
			session.send();
			await vi.advanceTimersByTimeAsync(5500);
			expect(session.clicks).toHaveLength(1);
			expect(session.events.at(-1)).toMatchObject({
				type: "sms",
				canSend: false,
				sendState: "unconfirmed",
			});
			await session.dispose();
			const end = session.events.length;
			await vi.advanceTimersByTimeAsync(30000);
			expect(session.events).toHaveLength(end);
		} finally {
			vi.useRealTimers();
			await session.dispose();
		}
	});
	it("官网按钮保持可用时提示发码未确认，冷却期间不重复点击，到期也不自动重发", async () => {
		const session = await startSms();
		const now = Date.now();
		const clock = vi.spyOn(Date, "now").mockReturnValue(now);
		try {
			session.send();
			session.send();
			await vi.waitFor(() =>
				expect(session.events.at(-1)).toMatchObject({
					type: "sms",
					canSend: false,
					sendState: "waiting",
				}),
			);
			clock.mockReturnValue(now + 6000);
			await vi.waitFor(() =>
				expect(session.events.at(-1)).toMatchObject({
					type: "sms",
					canSend: false,
					sendState: "unconfirmed",
				}),
			);
			clock.mockReturnValue(now + 31000);
			await vi.waitFor(() =>
				expect(session.events.at(-1)).toMatchObject({ type: "sms", canSend: true }),
			);
			expect(session.events.at(-1)).not.toHaveProperty("sendState", "unconfirmed");
			expect(session.clicks).toHaveLength(1);
		} finally {
			clock.mockRestore();
			await session.dispose();
		}
	});
	it("面板模式复用主帧已有的 CDP 会话截屏，不新建第二条会话也不 detach 主会话", async () => {
		const controller = new AbortController();
		const primarySend = vi.fn(async () => ({ data: "QRPRIM" }));
		const primaryDetach = vi.fn(async () => {});
		const createSession = vi.fn(async () => ({
			send: async () => ({ data: "FALLBACK" }),
			detach: async () => {},
		}));
		const qrEl = {
			evaluate: () => ({ x: 10, y: 10, width: 120, height: 120 }),
			contentFrame: async () => null,
			dispose: async () => {},
		};
		const page = {
			client: { send: primarySend, detach: primaryDetach },
			on() {},
			off() {},
			setBypassServiceWorker() {},
			setRequestInterception() {},
			evaluateOnNewDocument: vi.fn(async () => {}),
			emulateFocusedPage() {},
			goto() {},
			isClosed: () => false,
			url: () => loginRequest.url,
			mainFrame: () => page,
			mouse: { click: vi.fn() },
			createCDPSession: createSession,
			$$: async (s: string) => (s === ".code" ? [qrEl] : []),
		};
		const h = makeRuntime("sample", undefined, undefined, async () => ({
			newPage: async () => page as unknown as Page,
			close: vi.fn(async () => {}),
		}));
		const events: LoginPanelEvent[] = [];
		const panel = createLoginPanel("https://login.example.com", controller.signal, (event) => {
			events.push(event);
		});
		try {
			const started = await h.ctx.beginBrowserLogin(loginRequest, h.ctx.signal, panel.request);
			if (!started.ok) throw Error(started.code);
			expect(started.qr.dataUrl).toBe("data:image/png;base64,QRPRIM");
			expect(primarySend).toHaveBeenCalledWith(
				"Page.captureScreenshot",
				expect.objectContaining({ format: "png" }),
				{ timeout: 3000 },
			);
			expect(createSession).not.toHaveBeenCalled();
		} finally {
			controller.abort();
			await h.runtime.dispose();
		}
		expect(primaryDetach).not.toHaveBeenCalled();
	});

	it("官网扫码导航前也会注入外部协议防护", async () => {
		const controller = new AbortController();
		const order: string[] = [];
		const qrEl = {
			evaluate: () => ({ x: 10, y: 10, width: 120, height: 120 }),
			contentFrame: async () => null,
			dispose: async () => {},
		};
		const page = {
			on() {},
			off() {},
			setBypassServiceWorker() {},
			setRequestInterception() {},
			evaluateOnNewDocument: vi.fn(async () => {
				order.push("evaluateOnNewDocument");
			}),
			emulateFocusedPage() {},
			goto() {
				order.push("goto");
			},
			isClosed: () => false,
			url: () => loginRequest.url,
			mainFrame: () => page,
			mouse: { click: vi.fn() },
			createCDPSession: async () => ({
				send: async () => ({ data: "QRDATA" }),
				detach: async () => {},
			}),
			$$: async (s: string) => (s === ".code" ? [qrEl] : []),
		};
		const h = makeRuntime("sample", undefined, undefined, async () => ({
			newPage: async () => page as unknown as Page,
			close: vi.fn(async () => {}),
		}));
		const panel = createLoginPanel("https://login.example.com", controller.signal, () => {});
		try {
			const started = await h.ctx.beginBrowserLogin(loginRequest, h.ctx.signal, panel.request);
			if (!started.ok) throw Error(started.code);
			const injectedAt = order.indexOf("evaluateOnNewDocument");
			const navigatedAt = order.indexOf("goto");
			expect(injectedAt).toBeGreaterThanOrEqual(0);
			expect(navigatedAt).toBeGreaterThan(injectedAt);
		} finally {
			controller.abort();
			await h.runtime.dispose();
		}
	});
});

describe("拓展 ctx", () => {
	it("浏览器扫码只供订阅来源申请，推送拓展不能启动浏览器", async () => {
		const { ctx, runtime } = makeRuntime();
		try {
			expect(await ctx.beginBrowserLogin(loginRequest, ctx.signal)).toMatchObject({
				ok: false,
				code: "unsupported",
			});
		} finally {
			await runtime.dispose();
		}
	});
	it("拓展抓图使用宿主允许的地址范围", async () => {
		const server = createServer((_req, res) => res.end(Buffer.from(png(10, 10, 1))));
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const port = (server.address() as AddressInfo).port;
		const { runtime, ctx, io } = makeRuntime("bridge", undefined, (options) =>
			createImageFetcher({ ...options, allowedCidrs: () => ["127.0.0.1/32"] }),
		);
		try {
			expect((await ctx.fetchImage(`http://127.0.0.1:${port}/avatar`)).ok).toBe(true);
			expect(io.stored).toHaveLength(1);
		} finally {
			await runtime.dispose();
			await io.http.dispose();
			server.closeAllConnections();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		}
	});
	it("隔离扫码会话的 cookie，按域与路径读取；恢复后，凭据仍脱敏且 host-only 不扩大", async () => {
		const before = createValueRedactor(),
			after = createValueRedactor();
		const { ctx, runtime } = makeRuntime("bridge", before);
		const login = ctx.createCookieSession();
		const uri = "https://login.example.com/account";
		login.ingest(uri, "sid=FAKE-LOGIN-SECRET; Path=/account; Secure");
		login.ingest(uri, "shared=FAKE-DOMAIN-SECRET; Domain=example.com; Path=/");
		login.ingest(uri, "gone=FAKE-EXPIRED; Max-Age=0");
		expect(before.scrub("FAKE-LOGIN-SECRET FAKE-DOMAIN-SECRET")).toBe("*** ***");
		expect(ctx.createCookieSession().header(uri)).toBe("");
		const snapshot = login.snapshot();
		await runtime.dispose();
		const restarted = makeRuntime("bridge", after);
		const restored = restarted.ctx.createCookieSession(snapshot);
		expect(restored.header(uri)).toBe("sid=FAKE-LOGIN-SECRET; shared=FAKE-DOMAIN-SECRET");
		expect(restored.header("https://sub.login.example.com/account")).toBe(
			"shared=FAKE-DOMAIN-SECRET",
		);
		expect(restored.header("http://login.example.com/account")).toBe("shared=FAKE-DOMAIN-SECRET");
		expect(restored.header("https://login.example.com/other")).toBe("shared=FAKE-DOMAIN-SECRET");
		expect(after.scrub("FAKE-LOGIN-SECRET FAKE-DOMAIN-SECRET")).toBe("*** ***");
		expect(() => restarted.ctx.createCookieSession("not valid JSON")).toThrow();
		expect(() => restarted.ctx.createCookieSession('{"cookies":[{"key":"bad"}]}')).toThrow();
		const forged = {
			key: "sid",
			value: "private-token",
			expires: "Infinity",
			domain: "com",
			path: "/",
			secure: true,
			httpOnly: true,
		};
		expect(() =>
			restarted.ctx.createCookieSession(JSON.stringify({ cookies: [forged] })),
		).toThrow();
		// The browser import is tolerant. Restoring an extension snapshot stays all-or-nothing.
		const valid = { ...forged, domain: "example.com" };
		expect(() =>
			restarted.ctx.createCookieSession(
				JSON.stringify({ cookies: [valid, { ...valid, key: "visit:counter" }] }),
			),
		).toThrow("Invalid cookie snapshot");
		await restarted.runtime.dispose();
	});

	// 验红:`context.ts` 的 `ExtensionContext` 字面量里剪掉 `http` / `fetchImage` / `storeImage` 任一格,这条红(类型检查也过不去)。
	it("ctx.http / fetchImage / storeImage 是这个拓展自己集成的那三个:存的图进它的在途写口,抓图拦内网", async () => {
		const { ctx, io } = makeRuntime();
		const bytes = png(8, 8, 2);

		const stored = await ctx.storeImage(bytes);
		const fetched = await ctx.fetchImage("http://127.0.0.1:8080/x.png");

		expect(stored).toEqual({ ok: true, ref: imageRefOf(bytes) });
		expect(io.stored).toEqual([bytes]);
		expect(fetched.ok).toBe(false);
		if (!fetched.ok) expect(fetched.code).toBe("invalid");
		expect(typeof ctx.http.fetch).toBe("function");
		expect(typeof ctx.http.websocket).toBe("function");
	});

	// 验红:`context.ts` 里 `logger: opts.loggerOf(id)` 改回给宿主日志器的每行正文拼 `[ext:<id>]`,这条红。
	it("日志器是按拓展 id 向宿主要的那一个 —— 行的标签靠它,正文里不再拼 [ext:<id>]", () => {
		const { host, ctx } = makeRuntime();
		ctx.logger.info("连上了");
		expect(host.asked).toEqual(["bridge"]);
		expect(host.lines).toEqual(["info bridge: 连上了"]);
	});

	it("宿主版本号交给拓展 —— 它自己也可能要按版本分叉", () => {
		expect(makeRuntime().ctx.hostApiVersion).toBeGreaterThanOrEqual(1);
	});

	it("卸载之后定时器不再跑 —— 哪怕拓展自己一个都没 dispose", async () => {
		const { host, ctx, runtime } = makeRuntime();
		let ticks = 0;
		ctx.setInterval(() => ticks++, 1000);
		ctx.setTimeout(() => ticks++, 1000);
		host.tick();
		expect(ticks).toBe(2);

		await runtime.dispose();
		expect(host.pending()).toBe(0);
		host.tick();
		expect(ticks).toBe(2);
	});

	/**
	 * 定时回调是拓展的代码:它抛了在宿主那面就是 uncaughtException(进程直接没了),不能指望拓展自己
	 * 接住。闸只包拓展交的回调,不碰「一次性跑完就摘」的簿记。
	 */
	it("定时回调抛了:不往外抛,记一行带原话与口名的 error", () => {
		const { host, ctx } = makeRuntime();
		ctx.setTimeout(() => {
			throw new Error("timeout-boom");
		}, 1000);
		ctx.setInterval(() => {
			throw new Error("interval-boom");
		}, 1000);

		expect(() => host.tick()).not.toThrow();

		const errors = host.lines.filter((l) => l.startsWith("error "));
		expect(errors.some((l) => l.includes("setTimeout") && l.includes("timeout-boom"))).toBe(true);
		expect(errors.some((l) => l.includes("setInterval") && l.includes("interval-boom"))).toBe(true);
	});

	/**
	 * `() => void` 放得进 async 函数,交回的就是一个被拒的 Promise —— 不接住的话和同步抛是同一类:
	 * 宿主那面没人 await,`index.ts` 的 `unhandledRejection` 处理器会让整台退出。
	 */
	it("定时回调交回被拒的 Promise:不留给 unhandledRejection,记一行带原话的 error", async () => {
		const { host, ctx } = makeRuntime();
		const unhandled: unknown[] = [];
		const onUnhandled = (err: unknown) => unhandled.push(err);
		process.on("unhandledRejection", onUnhandled);
		try {
			ctx.setTimeout(async () => {
				throw new Error("async-boom");
			}, 1000);
			host.tick();
			// 让那一发拒绝落地 —— 没接住的话这一拍就会变成 unhandledRejection。
			await new Promise((resolve) => setTimeout(resolve, 0));

			expect(unhandled).toEqual([]);
			expect(
				host.lines.some(
					(l) => l.startsWith("error ") && l.includes("setTimeout") && l.includes("async-boom"),
				),
			).toBe(true);
		} finally {
			process.off("unhandledRejection", onUnhandled);
		}
	});

	it("一次性定时器触发之后自己从登记里放掉 —— 卸载时不再去摘它,手动 dispose 也不出错", async () => {
		const host = fakeHost();
		const fires: Array<() => void> = [];
		const disposed: number[] = [];
		let seq = 0;
		// 宿主那面的 setTimeout:把回调留给测试手动触发,并记下谁的 dispose 被叫过。
		host.ctx.setTimeout = (fn) => {
			const n = seq++;
			fires.push(fn);
			return { dispose: () => void disposed.push(n) };
		};
		const mounts = createExtensionMounts({ logger: silentLogger });
		const runtime = createExtensionContext({
			...integrationIo(),
			...noExtensionI18n(),
			id: "bridge",
			host: host.ctx,
			loggerOf: host.loggerOf,
			mounts,
			...coreStubs(),
		});
		let ran = 0;
		const fired = runtime.ctx.setTimeout(() => ran++, 1000);
		const pendingOne = runtime.ctx.setTimeout(() => ran++, 1000);
		const cancelled = runtime.ctx.setTimeout(() => ran++, 1000);

		cancelled.dispose();
		expect(disposed).toEqual([2]);
		fires[0]?.();
		expect(ran).toBe(1);
		// 触发之后再 dispose:不出错,也不再去叫宿主那只已经跑完的定时器。
		expect(() => fired.dispose()).not.toThrow();
		expect(disposed).toEqual([2]);

		// 卸载只收还没触发的那一只(#1);跑完的 #0 早已放掉。
		await runtime.dispose();
		expect(disposed).toEqual([2, 1]);
		pendingOne.dispose();
	});

	it("卸载之后它那条路由就没了", async () => {
		const { ctx, app, runtime } = makeRuntime();
		const prefix = ctx.mount(async () => new Response("ok"));
		expect(prefix).toBe("/ext/bridge");
		expect((await app.request("/ext/bridge/x")).status).toBe(200);

		await runtime.dispose();
		expect((await app.request("/ext/bridge/x")).status).toBe(404);
	});

	it("卸载会跑拓展自己的收摊钩子,后注册的先跑", async () => {
		const { ctx, runtime } = makeRuntime();
		const order: string[] = [];
		ctx.onDispose(() => {
			order.push("一");
		});
		ctx.onDispose(() => {
			order.push("二");
		});
		await runtime.dispose();
		expect(order).toEqual(["二", "一"]);
	});

	it("某个收摊钩子抛了,剩下的照样收 —— 收一半是最难查的那种", async () => {
		const { host, ctx, runtime } = makeRuntime();
		ctx.setInterval(() => {}, 1000);
		ctx.onDispose(() => {
			throw new Error("boom");
		});
		let ran = false;
		ctx.onDispose(() => {
			ran = true;
		});
		await runtime.dispose();
		expect(ran).toBe(true);
		expect(host.pending()).toBe(0);
		expect(host.lines.some((l) => l.startsWith("error") && l.includes("bridge"))).toBe(true);
	});

	it("卸载是幂等的 —— 停用按两次不该炸", async () => {
		const { runtime } = makeRuntime();
		await runtime.dispose();
		await expect(runtime.dispose()).resolves.toBeUndefined();
	});

	it("卸载之后再注册东西 → 不生效,而且留一行 —— 别让幽灵定时器活过卸载", async () => {
		const { host, ctx, runtime } = makeRuntime();
		await runtime.dispose();
		let ticked = false;
		ctx.setInterval(() => {
			ticked = true;
		}, 1000);
		host.tick();
		expect(ticked).toBe(false);
		expect(host.pending()).toBe(0);
		expect(host.lines.some((l) => l.startsWith("warn"))).toBe(true);
	});

	it("一个拓展收摊不碰另一个", async () => {
		const host = fakeHost();
		const mounts = createExtensionMounts({ logger: silentLogger });
		const app = new Hono();
		app.route(EXTENSION_MOUNT_PREFIX, mounts.route);
		const a = createExtensionContext({
			...integrationIo(),
			...noExtensionI18n(),
			id: "a",
			host: host.ctx,
			loggerOf: host.loggerOf,
			mounts,
			...coreStubs(),
		});
		const b = createExtensionContext({
			...integrationIo(),
			...noExtensionI18n(),
			id: "b",
			host: host.ctx,
			loggerOf: host.loggerOf,
			mounts,
			...coreStubs(),
		});
		a.ctx.mount(async () => new Response("a"));
		b.ctx.mount(async () => new Response("b"));
		let bTicks = 0;
		b.ctx.setInterval(() => bTicks++, 1000);

		await a.dispose();
		expect((await app.request("/ext/a")).status).toBe(404);
		expect(await (await app.request("/ext/b")).text()).toBe("b");
		host.tick();
		expect(bTicks).toBe(1);
	});
});

/** 问题上报与 `signal`:拓展的上下文继承集成的上下文,报的人是拓展 id,停用时清,被拒的只记 warn。 */
describe("拓展 ctx · reportProblem / resolveProblem / signal", () => {
	it.each([
		["en", "Extension bridge was disabled."],
		["ja", "拡張機能bridgeは無効化されました。"],
		["zh-TW", "擴充功能 bridge 已停用。"],
	] as const)(
		"%s reads the current language when stopping an existing extension context",
		async (locale, message) => {
			const { runtime, ctx } = makeRuntime();
			let atCleanup: unknown;
			ctx.onDispose(() => {
				atCleanup = ctx.signal.reason;
			});
			i18n.set({ locale, voice: "plain" });
			expect(ctx.signal.aborted).toBe(false);
			await runtime.dispose();
			expect(ctx.signal.aborted).toBe(true);
			expect(ctx.signal.reason).toBeInstanceOf(DOMException);
			expect(ctx.signal.reason).toMatchObject({ name: "AbortError", message });
			expect(atCleanup).toBe(ctx.signal.reason);
			await runtime.dispose();
			expect(ctx.signal.reason).toBe(atCleanup);
		},
	);

	it("activate 拿到的 reportProblem 进问题表,报的人是拓展 id;停用后清掉", async () => {
		const { ctx, runtime, problems } = makeRuntime("fake-source");
		ctx.reportProblem({ code: "upstream_down", message: "对面连不上" });
		expect(problems.list()).toEqual([
			{
				reporter: "fake-source",
				code: "upstream_down",
				message: "对面连不上",
				since: expect.any(String),
			},
		]);
		ctx.resolveProblem({ code: "upstream_down" });
		expect(problems.list()).toEqual([]);

		ctx.reportProblem({ code: "upstream_down", message: "又连不上了" });
		await runtime.dispose();
		expect(problems.list()).toEqual([]);
	});

	it("ctx.signal 在停用时中止,原因是 AbortError", async () => {
		const { ctx, runtime } = makeRuntime();
		expect(ctx.signal.aborted).toBe(false);
		await runtime.dispose();
		expect(ctx.signal.aborted).toBe(true);
		expect((ctx.signal.reason as DOMException).name).toBe("AbortError");
	});

	it("ctx.redact 经存储把手登记在这个拓展名下,连续登记不互相冲掉;停用后撤掉", async () => {
		const host = fakeHost();
		const mounts = createExtensionMounts({ logger: silentLogger });
		const redactor = createValueRedactor();
		const runtime = createExtensionContext({
			...integrationIo(),
			...noExtensionI18n(),
			id: "bridge",
			host: host.ctx,
			loggerOf: host.loggerOf,
			mounts,
			...coreStubs(),
			stores: {
				...memoryStores(),
				// 与真把手同形状:归属是把手的集成,同一种整批换。
				redact: (kind, values) => redactor.replace("bridge", kind, values),
			},
		});
		runtime.ctx.redact("FAKE-EXT-TOKEN-0001");
		runtime.ctx.redact("FAKE-EXT-TOKEN-0002");
		expect(redactor.scrub("FAKE-EXT-TOKEN-0001 FAKE-EXT-TOKEN-0002")).toBe("*** ***");
		await runtime.dispose();
		expect(redactor.scrub("FAKE-EXT-TOKEN-0001 FAKE-EXT-TOKEN-0002")).toBe(
			"FAKE-EXT-TOKEN-0001 FAKE-EXT-TOKEN-0002",
		);
	});

	it("报坏 code:不进问题表,问题上报与上报出入各记一行 warn(不是 error)", () => {
		const { host, ctx, problems } = makeRuntime();
		ctx.reportProblem({ code: "Bad Code", message: "x" });
		expect(problems.list()).toEqual([]);
		expect(host.lines.filter((l) => l.startsWith("warn bridge:"))).toHaveLength(2);
		expect(host.lines.filter((l) => l.startsWith("error "))).toEqual([]);
	});
});

/**
 * `publishView` 要的是同步交回的视图。第三方交回的东西形状再刁,`status()` 也不许把异常抛给面板
 * (ADR-0019 决策 40:坏的按块降级、`GET /:id/status` 照样 200)。
 */
describe("拓展 ctx · publishView 交回的东西", () => {
	it("交回 then 是会抛的 getter 的对象:status() 不抛,回的是一份降级视图", () => {
		const { ctx, runtime } = makeRuntime();
		ctx.publishView(
			() =>
				({
					// oxlint-disable-next-line unicorn/no-thenable -- 验的就是读 then 时抛错不会把 status() 带走
					get then() {
						throw new Error("boom");
					},
				}) as never,
		);
		let view: unknown;
		expect(() => {
			view = runtime.status();
		}).not.toThrow();
		expect(view).toMatchObject({ page: [{ fault: { where: "整份视图" } }] });
	});
});
