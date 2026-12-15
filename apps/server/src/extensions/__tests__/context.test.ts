import { logMessage } from "../../__tests__/support/log-message.js";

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
import type { ExtensionManifest, Logger, ServiceContext } from "@bilibili-notify/internal";
import { Hono } from "hono";
import puppeteer, { type Page } from "puppeteer-core";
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
import { createProblemTable } from "../../problems/problem-table.js";
import { createPlatformAdapterRegistry } from "../../push/registry.js";
import { loginBrowserLauncher, resolveChromePath } from "../../runtime/puppeteer.js";
import { type CreateExtensionContextOptions, createExtensionContext } from "../context.js";
import { createLoginPanel } from "../login-panel.js";
import { createExtensionMounts, EXTENSION_MOUNT_PREFIX } from "../mount.js";
import { createExtensionUpgrades } from "../upgrade.js";

beforeEach(() => i18n.set({ locale: "zh-CN", voice: "maid" }));

/** 一个手动跑的假宿主 ctx:定时器不真的走时钟,由测试自己 `tick()`。 */
function fakeHost() {
	const lines: string[] = [];
	const timers = new Set<() => void>();

	const logger: Logger = {
		info: (m, ...args) => lines.push(`info ${logMessage(m, args)}`),
		warn: (m, ...args) => lines.push(`warn ${logMessage(m, args)}`),
		error: (m, ...args) => lines.push(`error ${logMessage(m, args)}`),
		debug: (m, ...args) => lines.push(`debug ${logMessage(m, args)}`),
	};
	const ctx: ServiceContext = {
		logger,
		setInterval(fn) {
			timers.add(fn);
			return { dispose: () => timers.delete(fn) };
		},
		// 同真宿主:一次性的,触发时自己从表里走。
		setTimeout(fn) {
			const run = () => {
				timers.delete(run);
				fn();
			};
			timers.add(run);
			return { dispose: () => timers.delete(run) };
		},
		onDispose() {},
		signal: new AbortController().signal,
		track: () => {},
	};
	/** 按 id 要日志器:每次要都记下是谁要的;行带上要它时的 id,好看出是哪一个日志器写的。 */
	const asked: string[] = [];
	const loggerOf = (id: string): Logger => {
		asked.push(id);
		return {
			info: (m, ...args) => lines.push(`info ${id}: ${logMessage(m, args)}`),
			warn: (m, ...args) => lines.push(`warn ${id}: ${logMessage(m, args)}`),
			error: (m, ...args) => lines.push(`error ${id}: ${logMessage(m, args)}`),
			debug: (m, ...args) => lines.push(`debug ${id}: ${logMessage(m, args)}`),
		};
	};
	return {
		ctx,
		lines,
		asked,
		loggerOf,
		tick: () => {
			for (const fn of [...timers]) fn();
		},
		pending: () => timers.size,
	};
}

/** 这个文件钉的是**生命周期**,与核心打交道那几格由 `context-grants.test.ts` 管。 */
function coreStubs() {
	return {
		stores: { ...memoryStores(), redact() {} },
		manifest: {
			id: "bridge",
			name: "机器人框架桥接",
			description: "测试用",
			version: "1.0.0",
			apiVersion: 1,
			contributes: { push: { label: "测试", shortLabel: "测", color: "#000000" } },
		} as const satisfies ExtensionManifest,
		adapters: createPlatformAdapterRegistry(),
		connections: () => [],
		onConnectionsChanged: () => ({ dispose() {} }),
		settings: () => undefined,
		onSettingsChanged: () => ({ dispose() {} }),
		inbound: {},
		upgrades: createExtensionUpgrades(),
		problems: createProblemTable({ logger: silentLogger }),
	};
}

function makeRuntime(
	id = "bridge",
	redactor = createValueRedactor(),
	imageFactory?: CreateExtensionContextOptions["createImageFetcher"],
	launchLoginBrowser?: CreateExtensionContextOptions["launchLoginBrowser"],
) {
	const host = fakeHost();
	const mounts = createExtensionMounts({ logger: silentLogger });
	const app = new Hono();
	app.route(EXTENSION_MOUNT_PREFIX, mounts.route);
	const stubs = coreStubs();
	const io = integrationIo();
	const runtime = createExtensionContext({
		createImageFetcher: imageFactory,
		...io,
		...noExtensionI18n(),
		id,
		host: host.ctx,
		loggerOf: host.loggerOf,
		mounts,
		...stubs,
		launchLoginBrowser,
		manifest: launchLoginBrowser
			? {
					...stubs.manifest,
					id,
					contributes: {
						subscription: {
							label: "Sample",
							shortLabel: "Sample",
							color: "#123456",
							supportedFeatures: ["post"],
						},
					},
				}
			: stubs.manifest,
		stores: { ...stubs.stores, redact: (kind, values) => redactor.replace(id, kind, values) },
	});
	return { host, mounts, app, runtime, io, ctx: runtime.ctx, problems: stubs.problems };
}

const loginRequest = {
	url: "https://login.example.com/",
	qrSelector: ".code",
	successSelector: ".signed-in",
	resourceDomains: ["example.com"],
};

const chromium = resolveChromePath(undefined);
const fixtureCode =
	"data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
function launchFixtureBrowser() {
	return puppeteer.launch({
		executablePath: chromium ?? undefined,
		headless: true,
		pipe: true,
		args: [
			"--host-resolver-rules=MAP * ~NOTFOUND",
			...(process.getuid?.() === 0 ? ["--no-sandbox"] : []),
		],
	});
}
function loginFixture(
	html = `<img class="code" width="128" height="128" src="${fixtureCode}">`,
	launch?: CreateExtensionContextOptions["launchLoginBrowser"],
	withVerification: boolean | string = false,
) {
	let page: Page;
	const start = async () => {
		const browser = await (launch ?? launchFixtureBrowser)();
		return {
			async newPage() {
				page = await browser.newPage();
				page.on("request", (request) => {
					if (
						withVerification &&
						["https://verify.example.com/security", "https://verify.example.org/security"].includes(
							request.url(),
						)
					) {
						if (request.interceptResolutionState().action === "abort") return;
						void request.respond(
							{
								status: 200,
								contentType: "text/html",
								body:
									typeof withVerification === "string"
										? withVerification
										: "<button style='width:100%;height:100%' onclick=\"parent.postMessage('done','https://login.example.com')\">Continue</button>",
							},
							0,
						);
						return;
					}
					if (!request.url().startsWith("https://login.example.com/")) return;
					void request.respond({ status: 200, contentType: "text/html", body: html }, 10);
				});
				return page;
			},
			close: () => browser.close(),
		};
	};
	const runtime = makeRuntime("sample", undefined, undefined, start);
	return { ...runtime, page: () => page };
}

describe.skipIf(!chromium)("拓展 ctx · 官网扫码会话导入", () => {
	let h: ReturnType<typeof loginFixture>;

	// CI 首次启动 Chromium 单独计时，登录仍受用例超时和二维码有效期约束。
	beforeEach(async () => {
		const browser = await launchFixtureBrowser();
		h = loginFixture(undefined, async () => browser);
		return async () => {
			if (browser.connected) await browser.close();
		};
	}, 30000);

	it("官网扫码时某个访客 Cookie 名称不兼容，仍能用有效的会话完成登录", async () => {
		const panel = createLoginPanel("https://login.example.com", h.ctx.signal, () => {});
		try {
			const started = await h.ctx.beginBrowserLogin(
				{ ...loginRequest, sessionCookieNames: ["sid"], qrLifetimeMs: 4000 },
				h.ctx.signal,
				panel.request,
			);
			if (!started.ok) throw Error(started.code);
			const page = h.page();
			// Chromium accepts some names that do not fit BN's HTTP cookie format.
			expect(
				await page.evaluate(
					`document.cookie="visit:counter=fixture-ignored; Secure; Path=/"; document.cookie.includes('visit:counter=')`,
				),
			).toBe(true);
			await page.browserContext().setCookie({
				name: "sid",
				value: "fixture-confirmed",
				httpOnly: true,
				secure: true,
				domain: ".example.com",
				path: "/",
			});
			const result = await started.completion;
			if (!result.ok) throw Error(result.code);
			expect(
				h.ctx.createCookieSession(result.cookieSnapshot).header("https://login.example.com/"),
			).toBe("sid=fixture-confirmed");
			expect(result.cookieSnapshot).not.toContain("fixture-ignored");
			expect(h.host.lines.join(" ")).not.toMatch(/fixture-ignored|fixture-confirmed|visit:counter/);
		} finally {
			await h.runtime.dispose();
		}
	}, 12000);
});

// Only the login protocol and geometry are simulated. No browser or network access.
describe("短信操作模拟", () => {
	async function startSms({ scale = 1, countdown = false, covered = false } = {}) {
		const controller = new AbortController();
		const clicks: number[][] = [];
		let scanned = false;
		function element(tagName: string, x: number, y: number, width: number, height: number) {
			const node = {
				tagName,
				textContent: tagName === "P" ? "请点击发送验证码以验证身份" : "发送验证码",
				offsetWidth: width,
				offsetHeight: height,
				clientLeft: 0,
				clientTop: 0,
				contains: (target: unknown) => target === node,
				checkVisibility: () => true,
				closest: (css: string) => (tagName === "BUTTON" && css.includes("button") ? node : null),
				getBoundingClientRect: () =>
					tagName === "IFRAME"
						? { x, y, width: width * scale, height: height * scale }
						: { x, y, width, height },
				ownerDocument: {
					elementFromPoint: (px: number) =>
						tagName === "IFRAME" && covered && px > 340 ? null : node,
					defaultView: {
						getComputedStyle: () => ({ cursor: "auto", paddingLeft: "0", paddingTop: "0" }),
					},
				},
			};
			return {
				evaluate: (fn: (el: unknown, arg: unknown) => unknown, arg: unknown) => fn(node, arg),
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
				if (s === "input") return [element("INPUT", 30, 120, 180, 40)];
				if (s === "::-p-text(发送验证码)") {
					const hint = element("P", 10, 20, 300, 40);
					return countdown && clicks.length ? [hint] : [hint, element("BUTTON", 220, 120, 100, 40)];
				}
				return [];
			},
		};
		const page = {
			on() {},
			off() {},
			setBypassServiceWorker() {},
			setRequestInterception() {},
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
		const h = makeRuntime("sample", undefined, undefined, async () => ({
			newPage: async () => page as unknown as Page,
			close: async () => {},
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
			return { clicks, events, dispose, send: () => panel.input({ type: "send", view: sms.view }) };
		} catch (e) {
			await dispose();
			throw e;
		}
	}
	it("发送验证码的说明文字和按钮同时匹配时，只点真正的按钮", async () => {
		const session = await startSms();
		try {
			session.send();
			await vi.waitFor(() => expect(session.clicks).toHaveLength(1));
			expect(session.clicks).toEqual([[370, 190]]);
		} finally {
			await session.dispose();
		}
	});
	it("验证子页面缩放后，发码仍命中按钮中心", async () => {
		const session = await startSms({ scale: 0.5 });
		try {
			session.send();
			await vi.waitFor(() => expect(session.clicks).toHaveLength(1));
			expect(session.clicks).toEqual([[235, 120]]);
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
});

describe("拓展 ctx", () => {
	it.skipIf(!chromium).each([
		["缺失", "welcome"],
		["比会话先显示", "signed-in"],
	])(
		"官网账号标记%s时，只有登录站点的指定会话能触发核验",
		async (_stage, className) => {
			const h = loginFixture(`<img class="code" width=120 height=120 src="${fixtureCode}">`);
			const controller = new AbortController();
			const phases: string[] = [];
			const panel = createLoginPanel("https://login.example.com", controller.signal, (e) =>
				phases.push(e.type),
			);
			try {
				const flow = await h.ctx.beginBrowserLogin(
					{ ...loginRequest, sessionCookieNames: ["site_sid", "site_sid_v2"], qrLifetimeMs: 3500 },
					h.ctx.signal,
					panel.request,
				);
				if (!flow.ok) throw Error(flow.message);
				await h
					.page()
					.evaluate(
						`document.cookie='visitor=guest; Secure';document.body.innerHTML='<div class="${className}">Welcome</div>';setTimeout(()=>document.cookie='site_sid_v2=confirmed; Secure; Path=/',600)`,
					);
				expect(await flow.completion).toMatchObject({
					ok: true,
					cookieSnapshot: expect.stringContaining("confirmed"),
				});
				expect(phases).toEqual(["qr", "waiting"]);
			} finally {
				controller.abort();
				await h.runtime.dispose();
			}
		},
		10000,
	);

	it.skipIf(!chromium)(
		"官网徽标覆盖二维码中心时仍只发送可见的二维码",
		async () => {
			const h = loginFixture(`<div style="position:relative; width:178px;height:178px">
 <img class="code" src="${fixtureCode}" width=178 height=178>
 <span style="position:absolute;left:69px;top:69px;width:40px;height:40px;background:white">Logo</span></div>`);
			const ctrl = new AbortController();
			const timeout = setTimeout(() => ctrl.abort(), 4500);
			const phases: string[] = [];
			const panel = createLoginPanel("https://login.example.com", ctrl.signal, (event) =>
				phases.push(event.type),
			);
			try {
				const flow = await h.ctx.beginBrowserLogin(loginRequest, h.ctx.signal, panel.request);
				expect(flow.ok).toBe(true);
				expect(phases).toEqual(["qr"]);
			} finally {
				clearTimeout(timeout);
				ctrl.abort();
				await h.runtime.dispose();
			}
		},
		10000,
	);

	it.skipIf(!chromium)(
		"官网扫码入口先显示再挂载事件时，可以进入扫码并在出码后停止点击",
		async () => {
			const h = loginFixture(`<button id="open">Login</button>
<img hidden class="code" width=120 height=120 src="${fixtureCode}">
<script>
setTimeout(() => {
  document.querySelector('#open').onclick = () => { document.querySelector('img').hidden = false };
}, 9500);
</script>`);
			const ctrl = new AbortController();
			const timeout = setTimeout(() => ctrl.abort(), 18000);
			const panel = createLoginPanel("https://login.example.com", ctrl.signal, () => {});
			try {
				const started = await h.ctx.beginBrowserLogin(
					{ ...loginRequest, openSelector: "#open" },
					h.ctx.signal,
					panel.request,
				);
				expect(started.ok).toBe(true);
			} finally {
				clearTimeout(timeout);
				ctrl.abort();
				await h.runtime.dispose();
			}
		},
		21000,
	);
	it.skipIf(!chromium)(
		"官网验证窗口在二维码和短信登录混排时保持扫码，先跳过隐藏或尚未加载的二维码",
		async () => {
			const h = loginFixture(`<meta charset="UTF-8"><button hidden class="show">Login</button>
<button onclick="document.querySelector('section').hidden=false;setTimeout(()=>document.querySelector('img.live').src='${fixtureCode}',400)">登录</button>
<section hidden>
 <img hidden class="code" width="90" height="90" src="${fixtureCode}">
 <img class="code live" width="120" height="120">
 <input placeholder="验证码">
 <button>获取验证码</button>
 <button>确认</button>
</section>`);
			const controller = new AbortController();
			const events: string[] = [];
			const panel = createLoginPanel("https://login.example.com", controller.signal, (event) =>
				events.push(event.type),
			);
			try {
				const started = await h.ctx.beginBrowserLogin(
					{
						...loginRequest,
						openSelector: ".show,::-p-aria(登录)",
						sms: {
							input: 'input[placeholder*="验证码"]',
							send: "::-p-text(获取验证码),::-p-text(重新发送)",
							submit: "::-p-aria(确认),::-p-aria(提交)",
						},
						qrLifetimeMs: 5000,
					},
					h.ctx.signal,
					panel.request,
				);
				if (!started.ok) throw Error(started.message);
				expect(
					await h.page().evaluate("document.querySelector('img.live').naturalWidth"),
				).toBeGreaterThan(0);
				await new Promise((r) => setTimeout(r, 500));
				expect(events).toEqual(["qr"]);
				await h
					.page()
					.evaluate(
						"document.cookie='sid=account; Secure';document.body.innerHTML='<div class=signed-in>Done</div>'",
					);
				expect((await started.completion).ok).toBe(true);
			} finally {
				controller.abort();
				await h.runtime.dispose();
			}
		},
		15000,
	);

	it.skipIf(!chromium)(
		"官网验证窗口出码前后允许人工拖动，旧画面的操作不会传入下一步",
		async () => {
			const h = loginFixture(`<img class="code" width="120" height="120" src="${fixtureCode}">`);
			const ctrl = new AbortController();
			let dragged = false;
			const panel = createLoginPanel("https://login.example.com", ctrl.signal, (event) => {
				if (event.type !== "frame" || dragged) return;
				dragged = true;
				panel.input({ type: "pointer", phase: "down", view: event.view + 1, x: 0.1, y: 0.1 });
				const pointer = (phase: "down" | "move" | "up" | "cancel", x: number) =>
					panel.input({ type: "pointer", phase, view: event.view, x, y: 0.5 });
				// A burst can arrive faster than Chromium processes the individual events.
				pointer("down", 0.1);
				for (let i = 1; i <= 120; i++) pointer("move", 0.1 + i / 600);
				pointer("cancel", 0.3);
				pointer("down", 0.1);
				for (let i = 1; i <= 120; i++) pointer("move", 0.1 + i / 160);
				pointer("up", 0.85);
			});
			try {
				const started = await h.ctx.beginBrowserLogin(
					{ ...loginRequest, verificationSelector: "#drag", qrLifetimeMs: 4000 },
					h.ctx.signal,
					panel.request,
				);
				if (!started.ok) throw Error(started.message);
				await h
					.page()
					.evaluate(
						`document.body.innerHTML='<div id="drag" style="background:#eff;height:120px;width:200px"></div>';const d=document.querySelector('#drag');let start=0;d.onmousedown=e=>start=e.clientX;d.onmouseup=e=>{if(e.clientX-start>100){document.cookie="sid=drag; Secure";d.className="signed-in";d.id="done"}}`,
					);
				expect((await started.completion).ok).toBe(true);
			} finally {
				ctrl.abort();
				await h.runtime.dispose();
			}
		},
		8000,
	);

	it.skipIf(!chromium)(
		"官网验证窗口只允许指定验证子域，完成后立即断开操作权限，取消登录不会产生会话",
		async () => {
			const h = loginFixture(
				`<iframe id="challenge" src="https://verify.example.com/security"></iframe><script>window.addEventListener('message',e=>{if(e.origin==='https://verify.example.com'&&e.data==='done')document.body.innerHTML='<img class="code" width="128" height="128" src="${fixtureCode}">'})</script>`,
				undefined,
				true,
			);
			const cancel = new AbortController();
			const panel = createLoginPanel("https://login.example.com", cancel.signal, (event) => {
				if (event.type !== "frame") return;
				for (const phase of ["down", "up"] as const)
					panel.input({ type: "pointer", phase, view: event.view, x: 0.5, y: 0.5 });
			});
			try {
				const result = await h.ctx.beginBrowserLogin(
					{
						...loginRequest,
						verificationSelector: "#challenge",
						verificationOrigins: ["https://verify.example.com"],
					},
					h.ctx.signal,
					panel.request,
				);
				if (!result.ok) throw Error(result.message);
				cancel.abort();
				expect(await result.completion).toMatchObject({ ok: false, code: "indeterminate" });
				expect(h.page().isClosed()).toBe(true);
			} finally {
				cancel.abort();
				await h.runtime.dispose();
			}
		},
		10000,
	);

	it.skipIf(!chromium)(
		"官网扫码可先填写绑定手机号，用户请求发码后才进入短信验证，号码和验证码不回传",
		async () => {
			const h = loginFixture(`<img class="code" width=128 height=128 src="${fixtureCode}">
<div hidden class="check">
 <input type=tel id=phone oninput="document.querySelector('#send').disabled=this.value.length!==11">
 <button disabled id=send onclick="if(document.querySelector('#phone').value==='13000000000'){
 this.parentElement.innerHTML='<input id=otp><button id=confirm>Confirm</button>';
 document.querySelector('#confirm').onclick=()=>{
  if(document.querySelector('#otp').value==='023451'){
   document.cookie='sid=verified; Secure'; document.body.innerHTML='<div class=signed-in>OK</div>';
  }
 };
 }">Send</button>
</div>`);
			const events: { type: string }[] = [];
			const panel = createLoginPanel(
				"https://login.example.com",
				AbortSignal.any([h.ctx.signal, AbortSignal.timeout(8000)]),
				(event) => {
					events.push(event);
					if (event.type !== "sms") return;
					if (event.phoneRequired && event.canSend)
						panel.input({ type: "send", view: event.view, phone: "13000000000" });
					else if (event.canVerify !== false)
						panel.input({ type: "code", view: event.view, code: "023451" });
				},
			);
			try {
				const flow = await h.ctx.beginBrowserLogin(
					{
						...loginRequest,
						qrLifetimeMs: 3000,
						verificationSelector: ".check",
						sms: { phone: "#phone", input: "#otp", send: "#send", submit: "#confirm" },
					},
					h.ctx.signal,
					panel.request,
				);
				if (!flow.ok) throw Error(flow.code);
				await h.page().evaluate("document.querySelector('.check').hidden=false");
				expect(await flow.completion).toMatchObject({ ok: true });
				expect(events).toContainEqual(
					expect.objectContaining({ type: "sms", phoneRequired: true, canVerify: false }),
				);
				expect(JSON.stringify([events, h.host.lines])).not.toMatch(/13000000000|023451/);
			} finally {
				await h.runtime.dispose();
			}
		},
		14000,
	);

	it.skipIf(!chromium)(
		"扫码后的同页验证弹窗只操作弹窗里的短信控件，不碰背景登录表单",
		async () => {
			const h = loginFixture(`<img class="code" width=128 height=128 src="${fixtureCode}">
<input type=tel><button class=send onclick="window.wrong=true">Send</button><button class=confirm onclick="window.wrong=true">OK</button>
<section hidden id="check" style="padding:12px;width:340px"><div class="modal">
<input type=tel><button class=send onclick="this.disabled=true">Send</button>
<button class=confirm onclick="if (!window.wrong && !document.querySelector('input').value && this.previousElementSibling.disabled && this.parentElement.querySelector('input').value==='012345') {
 document.cookie='sid=accepted; Secure';document.body.innerHTML='<p class=signed-in>OK</p>';
}">OK</button></div></section>`);
			const events: { type: string }[] = [];
			const panel = createLoginPanel(
				"https://login.example.com",
				AbortSignal.any([h.ctx.signal, AbortSignal.timeout(6500)]),
				(event) => {
					events.push(event);
					if (event.type === "sms") {
						if (event.canSend) panel.input({ type: "send", view: event.view });
						else panel.input({ type: "code", view: event.view, code: "012345" });
					}
				},
			);
			try {
				const started = await h.ctx.beginBrowserLogin(
					{
						...loginRequest,
						qrLifetimeMs: 2500,
						verificationSelector: "#check,.modal",
						sms: { input: "input", send: ".send", submit: ".confirm" },
					},
					h.ctx.signal,
					panel.request,
				);
				if (!started.ok) throw Error(started.code);
				await h.page().evaluate("document.querySelector('section').hidden=false");
				expect(await started.completion).toMatchObject({
					ok: true,
					cookieSnapshot: expect.stringContaining("sid"),
				});
				expect(events.map((e) => e.type)).toEqual(["qr", "sms", "sms", "waiting"]);
				expect(JSON.stringify(events)).not.toContain("012345");
			} finally {
				await h.runtime.dispose();
			}
		},
		12000,
	);

	it.skipIf(!chromium)(
		"官网扫码后从指定验证页选择短信，短信框出现在同一子页面时切换到短信输入",
		async () => {
			const h = loginFixture(
				`<img class="code" width=128 height=128 src="${fixtureCode}">
<script>addEventListener('message',({origin,data})=>{
 if(origin==='https://verify.example.com' && data==='verified'){
  document.cookie='sid=confirmed; Secure';document.body.innerHTML='<div class="signed-in">Done</div>';
 }
})</script>`,
				undefined,
				`<body style="margin:0"><button style="width:100%;height:100%" onclick="this.hidden=true;document.querySelector('section').hidden=false">SMS verification</button>
<section hidden><input autocomplete="one-time-code" type="tel">
<button id="send" onclick="this.disabled=true">Send</button>
<button id="confirm" onclick="if(document.querySelector('#send').disabled && document.querySelector('input').value==='123456')parent.postMessage('verified','https://login.example.com')">OK</button></section></body>`,
			);
			const ctrl = new AbortController();
			const phases: string[] = [];
			const panel = createLoginPanel("https://login.example.com", ctrl.signal, (event) => {
				if (event.type === "frame" && !phases.includes("frame")) {
					for (const phase of ["down", "up"] as const)
						panel.input({ type: "pointer", phase, view: event.view, x: 0.5, y: 0.5 });
				}
				if (event.type === "sms" && !phases.includes("sms")) {
					panel.input({ type: "send", view: event.view });
					panel.input({ type: "code", view: event.view, code: "123456" });
				}
				phases.push(event.type);
			});
			try {
				const flow = await h.ctx.beginBrowserLogin(
					{
						...loginRequest,
						qrLifetimeMs: 4000,
						verificationSelector: "#challenge",
						verificationOrigins: ["https://verify.example.com"],
						sms: {
							input: 'input[autocomplete="one-time-code"]',
							send: "#send",
							submit: "#confirm",
						},
					},
					h.ctx.signal,
					panel.request,
				);
				if (!flow.ok) throw Error(flow.code);
				await h
					.page()
					.evaluate(
						`document.body.innerHTML='<iframe id="challenge" src="https://verify.example.com/security"></iframe>'`,
					);
				const result = await flow.completion;
				expect(phases).toContain("sms");
				expect(result).toMatchObject({ ok: true });
			} finally {
				ctrl.abort();
				await h.runtime.dispose();
			}
		},
		14000,
	);

	it.skipIf(!chromium)(
		"选择短信后官网同源换页，旧页面的读取中断时仍可在新页面完成验证",
		async () => {
			const h = loginFixture(`<img class="code" width=128 height=128 src="${fixtureCode}">
<button hidden id="verify" style="height:80px;width:200px" onclick="setTimeout(()=>location.replace('/sms'),100)">SMS verification</button>
<script>
if(location.pathname==='/sms'){
 document.body.innerHTML='<input type="tel"><button id="confirm">OK</button>';
 document.querySelector('button').onclick=()=>{if(document.querySelector('input').value==='123456'){
  document.cookie='sid=verified; Secure'; document.body.innerHTML='<div class="signed-in">Done</div>';
 }};
}
</script>`);
			const ctrl = new AbortController();
			const phases: string[] = [];
			const panel = createLoginPanel(
				"https://login.example.com",
				AbortSignal.any([ctrl.signal, AbortSignal.timeout(6500)]),
				(event) => {
					if (event.type === "frame" && !phases.includes("frame"))
						for (const phase of ["down", "up"] as const)
							panel.input({ type: "pointer", phase, view: event.view, x: 0.5, y: 0.5 });
					phases.push(event.type);
					if (event.type === "sms") panel.input({ type: "code", view: event.view, code: "123456" });
				},
			);
			try {
				const flow = await h.ctx.beginBrowserLogin(
					{
						...loginRequest,
						qrLifetimeMs: 4800,
						verificationSelector: "#verify",
						sms: { input: 'input[type="tel"]', send: "#send", submit: "#confirm" },
					},
					h.ctx.signal,
					panel.request,
				);
				if (!flow.ok) throw Error(flow.code);
				await h
					.page()
					.evaluate(
						`document.querySelector('img').hidden=true;document.querySelector('button').hidden=false;`,
					);
				const result = await flow.completion;
				expect(phases).toContain("sms");
				expect(result).toMatchObject({ ok: true });
			} finally {
				ctrl.abort();
				await h.runtime.dispose();
			}
		},
		12000,
	);

	it.skipIf(!chromium)(
		"后台页面仍停在验证码输入框时，只用出码后新写入的登录标记启动账号核验",
		async () => {
			const h = loginFixture(`<img class="code" width=128 height=128 src="${fixtureCode}">
<script>document.cookie="sid=before; Secure";</script>`);
			const ctrl = new AbortController();
			const panel = createLoginPanel(
				"https://login.example.com",
				AbortSignal.any([ctrl.signal, AbortSignal.timeout(5000)]),
				(event) => {
					if (event.type === "sms") panel.input({ type: "code", view: event.view, code: "123456" });
				},
			);
			try {
				const flow = await h.ctx.beginBrowserLogin(
					{
						...loginRequest,
						sessionCookieNames: ["sid"],
						sms: { input: "input", send: "#send", submit: "button" },
					},
					h.ctx.signal,
					panel.request,
				);
				if (!flow.ok) throw Error(flow.code);
				await h.page().evaluate(`document.body.innerHTML='<input type=tel><button>OK</button>';
					document.querySelector('button').onclick=()=>{
						if(document.querySelector('input').value==='123456')document.cookie='sid=after; Secure';
					}`);
				expect(await flow.completion).toMatchObject({
					ok: true,
					cookieSnapshot: expect.stringContaining("after"),
				});
			} finally {
				ctrl.abort();
				await h.runtime.dispose();
			}
		},
		10000,
	);

	it.skipIf(!chromium)(
		"获取验证码后官网重载同样的输入框，旧画面不能继续发码或提交验证码",
		async () => {
			const h = loginFixture(`<img class="code" width=128 height=128 src="${fixtureCode}">
<section hidden><input type="tel"><button id="send" onclick="location.replace('/sms')">Send</button><button id="submit">OK</button></section>
<script>
if(location.pathname==='/sms'){
 document.querySelector('img').hidden=true;
 document.querySelector('section').hidden=false;
 document.querySelector('#submit').onclick=()=>{
  document.cookie='sid='+(document.querySelector('input').value==='123456'?'confirmed':'wrong')+'; Secure';
  document.body.innerHTML='<div class="signed-in">Done</div>';
 };
}
</script>`);
			const ctrl = new AbortController();
			let first = 0;
			const panel = createLoginPanel(
				"https://login.example.com",
				AbortSignal.any([ctrl.signal, AbortSignal.timeout(6000)]),
				(event) => {
					if (event.type !== "sms") return;
					if (!first && event.canSend) {
						first = event.view;
						panel.input({ type: "send", view: first });
					} else if (first && event.view !== first) {
						panel.input({ type: "code", view: first, code: "111111" });
						panel.input({ type: "code", view: event.view, code: "123456" });
					}
				},
			);
			try {
				const flow = await h.ctx.beginBrowserLogin(
					{ ...loginRequest, sms: { input: "input", send: "#send", submit: "#submit" } },
					h.ctx.signal,
					panel.request,
				);
				if (!flow.ok) throw Error(flow.code);
				await h
					.page()
					.evaluate(
						`document.querySelector('img').hidden=true;document.querySelector('section').hidden=false;`,
					);
				expect(await flow.completion).toMatchObject({
					ok: true,
					cookieSnapshot: expect.stringContaining("confirmed"),
				});
			} finally {
				ctrl.abort();
				await h.runtime.dispose();
			}
		},
		12000,
	);

	it.skipIf(!chromium)(
		"官网验证窗口扫码后只在同一网页提交短信，验证码不进入画面消息",
		async () => {
			const h =
				loginFixture(`<button id="open" onclick="this.hidden=true;document.querySelector('.code').hidden=false">Login</button>
<img class="code" hidden width=120 height=120 src="${fixtureCode}">
<section hidden id="verification"><input autocomplete="one-time-code" placeholder="SMS"><button id="send" onclick="this.disabled=true">Send</button><button id="confirm" onclick="if(document.querySelector('#send').disabled&&document.querySelector('input').value==='123456'){document.cookie='sid=verified; Secure';document.body.innerHTML='<div class=signed-in>Done</div>'}">OK</button></section>`);
			const events: unknown[] = [];
			const controller = new AbortController();
			const panel = createLoginPanel("https://login.example.com", controller.signal, (event) => {
				events.push(event);
				if (event.type === "sms") {
					panel.input({ type: "send", view: event.view });
					panel.input({ type: "code", view: event.view, code: "123456" });
				}
			});
			try {
				const flow = await h.ctx.beginBrowserLogin(
					{
						...loginRequest,
						openSelector: "#open",
						sms: { input: "#verification input", send: "#send", submit: "#confirm" },
						qrLifetimeMs: 4000,
					},
					h.ctx.signal,
					panel.request,
				);
				if (!flow.ok) throw Error(flow.message);
				await h
					.page()
					.evaluate(
						"document.querySelector('.code').hidden=true;document.querySelector('section').hidden=false",
					);
				expect(await flow.completion).toMatchObject({ ok: true });
				expect(events).toContainEqual(expect.objectContaining({ type: "sms" }));
				expect(JSON.stringify(events)).not.toContain("123456");
			} finally {
				controller.abort();
				await h.runtime.dispose();
			}
		},
		18000,
	);

	it.skipIf(!chromium)(
		"官网验证窗口先出现，用户在验证区域操作后才出码，成功后核对站点会话",
		async () => {
			const h = loginFixture(
				`<button class="puzzle" style="width:240px;height:120px" onclick="this.hidden=true;document.querySelector('.code').hidden=false">Continue</button><img hidden class="code" width="128" height="128" src="${fixtureCode}">`,
			);
			const frames: string[] = [];
			const panel = createLoginPanel("https://login.example.com", h.ctx.signal, (event) => {
				frames.push(event.type);
				if (event.type === "frame" && frames.length === 1) {
					panel.input({ type: "pointer", phase: "down", view: event.view, x: 0.5, y: 0.5 });
					panel.input({ type: "pointer", phase: "up", view: event.view, x: 0.5, y: 0.5 });
				}
			});
			try {
				const started = await h.ctx.beginBrowserLogin(
					{ ...loginRequest, verificationSelector: ".puzzle" },
					h.ctx.signal,
					panel.request,
				);
				if (!started.ok) throw Error(started.message);
				expect(frames).toContain("frame");
				expect(frames).toContain("qr");
				await h
					.page()
					.evaluate(
						"document.cookie = 'sid=account; Secure';document.body.innerHTML='<div class=signed-in>Done</div>'",
					);
				expect(await started.completion).toMatchObject({
					ok: true,
					cookieSnapshot: expect.stringContaining("account"),
				});
				expect(h.page().isClosed()).toBe(true);
			} finally {
				await h.runtime.dispose();
			}
		},
		20000,
	);

	it.skipIf(!chromium || !["darwin", "win32"].includes(process.platform))(
		"临时窗口最小化时，面板发码后能继续绘制跨站验证页并回到短信输入",
		async () => {
			const h = loginFixture(
				`<meta charset="utf-8"><img class="code" width=128 height=128 src="${fixtureCode}">
<section hidden><input type="tel" placeholder="请输入验证码"><button id="send">获取验证码</button><button id="submit">确认</button></section>
<script>
const section=document.querySelector("section");
document.querySelector("#send").onclick=function(){
 this.disabled=true;
 setTimeout(()=>requestAnimationFrame(()=>requestAnimationFrame(()=>{
  section.hidden=true;
  document.body.insertAdjacentHTML('beforeend','<iframe id="verify" src="https://verify.example.org/security"></iframe>');
 })),550);
};
addEventListener("message",e=>{
 if(e.origin==="https://verify.example.org" && e.data==="verified"){
  document.querySelector("#verify").remove();section.hidden=false;
  document.querySelector("#submit").onclick=()=>{
   if(document.querySelector("input").value==="123456"){
    document.cookie="sid=checked; Secure"; document.body.innerHTML='<div class="signed-in">Done</div>';
   }
  };
 }
});</script>`,
				loginBrowserLauncher(undefined),
				`<body style="margin:0"><button style="height:100%;width:100%" onclick="start()">Verify</button>
<script>function start(){
 const paint=()=>{if(!document.hidden && document.hasFocus())parent.postMessage('verified','https://login.example.com');else requestAnimationFrame(paint)};
 setTimeout(()=>requestAnimationFrame(paint),300);
}</script></body>`,
			);
			const ctrl = new AbortController();
			const phases: string[] = [];
			const panel = createLoginPanel(
				"https://login.example.com",
				AbortSignal.any([ctrl.signal, AbortSignal.timeout(10000)]),
				(event) => {
					if (event.type === "sms" && event.canSend && !phases.includes("sms"))
						panel.input({ type: "send", view: event.view });
					if (event.type === "frame" && !phases.includes("frame"))
						for (const phase of ["down", "up"] as const)
							panel.input({ type: "pointer", phase, view: event.view, x: 0.5, y: 0.5 });
					if (event.type === "sms" && phases.includes("frame"))
						panel.input({ type: "code", view: event.view, code: "123456" });
					phases.push(event.type);
				},
			);
			try {
				const flow = await h.ctx.beginBrowserLogin(
					{
						...loginRequest,
						resourceDomains: ["example.com", "example.org"],
						verificationOrigins: ["https://verify.example.org"],
						verificationSelector: "#verify",
						sms: {
							input:
								'input[placeholder*="验证码"]:not([disabled]),input[autocomplete="one-time-code"]',
							send: "::-p-text(获取验证码),::-p-text(重新发送),::-p-text(发送验证码)",
							submit: "::-p-aria(确认),::-p-aria(提交),::-p-aria(下一步),::-p-aria(验证)",
							error: "::-p-text(验证码错误),::-p-text(验证码不正确),::-p-text(验证码已过期)",
						},
					},
					h.ctx.signal,
					panel.request,
				);
				if (!flow.ok) throw Error(flow.code);
				await h
					.page()
					.evaluate(
						`document.querySelector('img').hidden=true;document.querySelector('section').hidden=false;`,
					);
				const result = await flow.completion;
				expect(phases).toContain("frame");
				expect(result, phases.slice(0, 10).join(",")).toMatchObject({ ok: true });
			} finally {
				ctrl.abort();
				await h.runtime.dispose();
			}
		},
		16000,
	);

	it.skipIf(!chromium || !["darwin", "win32"].includes(process.platform))(
		"最小化时官网跨站组件在出码前就能按实际可见尺寸初始化",
		async () => {
			const h = loginFixture(
				`<!doctype html><body>
<img hidden class="code" width="128" height="128" src="${fixtureCode}">
<script>
addEventListener("message", e => {
 if (e.origin === "https://verify.example.org" && e.data === "ready")
  document.querySelector("img").hidden = false;
});
</script>
<iframe style="display:block;border:0" width="400" height="200" src="https://verify.example.org/security"></iframe>`,
				loginBrowserLauncher(undefined),
				`<!doctype html><body><script>
function ready() {
 if (innerWidth === 400 && innerHeight === 200)
  parent.postMessage("ready", "https://login.example.com");
 else requestAnimationFrame(ready);
}
requestAnimationFrame(ready);
</script>`,
			);
			const ctrl = new AbortController();
			const panel = createLoginPanel(
				"https://login.example.com",
				AbortSignal.any([ctrl.signal, AbortSignal.timeout(6500)]),
				() => {},
			);
			try {
				const start = await h.ctx.beginBrowserLogin(
					{
						...loginRequest,
						resourceDomains: ["example.com", "example.org"],
						verificationOrigins: ["https://verify.example.org"],
					},
					h.ctx.signal,
					panel.request,
				);
				expect(start.ok).toBe(true);
			} finally {
				ctrl.abort();
				await h.runtime.dispose();
			}
		},
		12000,
	);

	it.skipIf(!chromium || !["darwin", "win32"].includes(process.platform))(
		"桌面扫码窗口保持最小化，只有页面处于活动状态才查询扫码结果的官网也能完成登录",
		async () => {
			const h = loginFixture(
				`<img class="code" width="128" height="128" src="${fixtureCode}">
				<script>
					const timer = setInterval(() => {
						if (document.hidden || !document.hasFocus() || !window.phoneConfirmed) return;
						clearInterval(timer);
						document.cookie = "sid=signed-in; Path=/; Secure";
						document.body.innerHTML = '<b class="signed-in">Done</b>';
					}, 200);
				</script>`,
				loginBrowserLauncher(undefined),
			);
			try {
				const start = await h.ctx.beginBrowserLogin(
					{ ...loginRequest, qrLifetimeMs: 3500 },
					h.ctx.signal,
				);
				if (!start.ok) throw Error(start.message);
				expect(start.qr.dataUrl).toBe(fixtureCode);
				const page = h.page();
				expect(await page.browser().pages()).toHaveLength(1);
				const session = await page.createCDPSession();
				const { bounds } = await session.send("Browser.getWindowForTarget");
				expect(bounds.windowState).toBe("minimized");
				await page.evaluate("window.phoneConfirmed = true");
				expect(await start.completion).toMatchObject({ ok: true });
				expect(page.isClosed()).toBe(true);
			} finally {
				await h.runtime.dispose();
			}
		},
		15000,
	);

	it.skipIf(!chromium)(
		"浏览器扫码等待网页填入二维码，取消后可以立即重新申请",
		async () => {
			const h = loginFixture(
				`<img class="code" width="128" height="128"><script>setTimeout(()=>document.querySelector(".code").src="${fixtureCode}",350)</script>`,
			);
			try {
				const cancel = new AbortController();
				const first = await h.ctx.beginBrowserLogin(loginRequest, cancel.signal);
				if (!first.ok) throw Error(first.message);
				expect(first.qr.dataUrl).toBe(fixtureCode);
				const firstPage = h.page();
				cancel.abort();
				const second = await h.ctx.beginBrowserLogin(loginRequest, h.ctx.signal);
				expect(second.ok).toBe(true);
				expect(firstPage.isClosed()).toBe(true);
				expect(await first.completion).toMatchObject({ ok: false, code: "indeterminate" });
				expect(h.host.lines.join(" ")).not.toContain("extension.browser_login_failed");
			} finally {
				await h.runtime.dispose();
			}
		},
		15000,
	);

	it.skipIf(!chromium)(
		"浏览器扫码按二维码有效期回收独立浏览器，过期后可重新扫码",
		async () => {
			const h = loginFixture();
			try {
				const first = await h.ctx.beginBrowserLogin(
					{ ...loginRequest, qrLifetimeMs: 500 },
					h.ctx.signal,
				);
				if (!first.ok) throw Error(first.message);
				expect(await h.ctx.beginBrowserLogin(loginRequest, h.ctx.signal)).toMatchObject({
					ok: false,
					code: "conflict",
				});
				expect(Date.parse(first.qr.expiresAt) - Date.now()).toBeLessThanOrEqual(500);
				expect(await first.completion).toMatchObject({ ok: false, code: "timeout" });
				expect(h.page().isClosed()).toBe(true);
				const second = await h.ctx.beginBrowserLogin(loginRequest, h.ctx.signal);
				if (!second.ok) throw Error(second.message);
				await h.runtime.dispose();
				expect(await second.completion).toMatchObject({ ok: false, code: "indeterminate" });
				expect(h.page().isClosed()).toBe(true);
			} finally {
				await h.runtime.dispose();
			}
		},
		15000,
	);

	it.skipIf(!chromium)(
		"浏览器扫码遇到同站限制页只返回数字错误码，不能把验证或票据交给面板",
		async () => {
			const h = loginFixture(
				'<script>if(location.pathname==="/")location.replace("/blocked?error_code=300012&ticket=hidden")</script>',
			);
			try {
				const result = await h.ctx.beginBrowserLogin(
					{ ...loginRequest, errorPaths: ["/blocked"], errorCodeParam: "error_code" },
					h.ctx.signal,
				);
				expect(result).toMatchObject({ ok: false, code: "rate_limited", upstreamCode: 300012 });
				expect(JSON.stringify(result)).not.toContain("hidden");
				expect(h.host.lines.join(" ")).not.toMatch(/ticket=hidden|error_code=/);
				expect(h.page().isClosed()).toBe(true);
			} finally {
				await h.runtime.dispose();
			}
		},
		16000,
	);

	it.skipIf(!chromium)(
		"浏览器扫码拒绝非官网地址和跨站跳转，不把新页面内容当作二维码",
		async () => {
			const h = loginFixture(
				'<script>location.replace("https://other.example.com/login")</script>',
			);
			try {
				for (const url of [
					"http://login.example.com/",
					"https://127.0.0.1/",
					"https://user:pass@login.example.com/",
					"https://login.example.com:444/",
					"https://login.example.com.evil.org/",
				]) {
					expect(
						await h.ctx.beginBrowserLogin({ ...loginRequest, url }, h.ctx.signal),
					).toMatchObject({ ok: false, code: "invalid" });
				}
				expect(await h.ctx.beginBrowserLogin(loginRequest, h.ctx.signal)).toMatchObject({
					ok: false,
					code: "invalid",
				});
				expect(h.page().isClosed()).toBe(true);
			} finally {
				await h.runtime.dispose();
			}
		},
		12000,
	);

	it.skipIf(!chromium)(
		"官网扫码没有可用会话时只记录失败阶段和类型，不记录凭据或网页内容",
		async () => {
			const h = loginFixture();
			const panel = createLoginPanel("https://login.example.com", h.ctx.signal, () => {});
			try {
				const start = await h.ctx.beginBrowserLogin(
					{
						...loginRequest,
						url: "https://login.example.com/?ticket=secret-ticket",
						qrLifetimeMs: 3500,
					},
					h.ctx.signal,
					panel.request,
				);
				if (!start.ok) throw Error(start.code);
				await h.page().evaluate(`document.cookie="visit:counter=private-record; Secure; Path=/";
					document.body.innerHTML="<div class=signed-in>Personal login</div>"`);
				expect(await start.completion).toMatchObject({ ok: false, code: "unavailable" });
				const reports = h.host.lines.filter((line) =>
					line.includes("extension.browser_login_failed"),
				);
				expect(reports).toHaveLength(1);
				expect(reports[0]).toContain('"stage":"session"');
				expect(reports[0]).toContain('"code":"unavailable"');
				expect(reports.join(" ")).not.toMatch(
					/visit:counter|private-record|secret-ticket|Personal login|login\.example|data:image/,
				);
				expect(h.page().isClosed()).toBe(true);
			} finally {
				await h.runtime.dispose();
			}
		},
		11000,
	);

	it.skipIf(!chromium)(
		"浏览器扫码只给面板二维码，登录标记出现后只带回该站点的独立会话",
		async () => {
			const h = loginFixture();
			try {
				const start = await h.ctx.beginBrowserLogin(loginRequest, h.ctx.signal);
				expect(start).toMatchObject({
					ok: true,
					qr: { dataUrl: fixtureCode, expiresAt: expect.any(String) },
				});
				if (!start.ok) throw Error(start.message);
				const page = h.page();
				await page.browserContext().setCookie(
					{
						name: "sid",
						value: "private-value",
						domain: ".example.com",
						httpOnly: true,
						secure: true,
						path: "/",
					},
					{
						name: "private",
						value: "other-secret",
						domain: "unrelated.example.org",
						secure: true,
						path: "/",
					},
				);
				await page.evaluate('document.body.innerHTML = "<b class=signed-in>Done</b>"');
				const result = await start.completion;
				if (!result.ok) throw Error(result.message);
				const restored = h.ctx.createCookieSession(result.cookieSnapshot);
				expect(restored.header("https://api.example.com/")).toBe("sid=private-value");
				expect(restored.header("https://unrelated.example.org/")).toBe("");
				expect(page.isClosed()).toBe(true);
			} finally {
				await h.runtime.dispose();
			}
		},
		15000,
	);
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
					// biome-ignore lint/suspicious/noThenProperty: 验的就是读 then 时抛错不会把 status() 带走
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
