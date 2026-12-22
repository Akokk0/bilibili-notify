import puppeteer, { type Page } from "puppeteer-core";
import { beforeEach, describe, expect, it } from "vite-plus/test";
import { i18n } from "../../i18n/index.js";
import { loginBrowserLauncher, resolveChromePath } from "../../runtime/puppeteer.js";
import type { CreateExtensionContextOptions } from "../context.js";
import { createLoginPanel } from "../login-panel.js";
import { loginRequest, makeRuntime } from "./context-fixture.js";

beforeEach(() => i18n.set({ locale: "zh-CN", voice: "maid" }));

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

describe.skipIf(!chromium)("拓展 ctx · 官网扫码", () => {
	it.each([
		["缺失", "welcome"],
		["比会话先显示", "signed-in"],
	])(
		"官网账号标记%s时，只有登录站点的指定会话能触发核验",
		async (_stage, className) => {
			const h = loginFixture(`<img class="code" width=120 height=120 src="${fixtureCode}">`);
			const controller = new AbortController();
			const phases: string[] = [];
			const panel = createLoginPanel("https://login.example.com", controller.signal, (e) => {
				phases.push(e.type);
			});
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

	it("官网徽标覆盖二维码中心时仍只发送可见的二维码", async () => {
		const h = loginFixture(`<div style="position:relative; width:178px;height:178px">
 <img class="code" src="${fixtureCode}" width=178 height=178>
 <span style="position:absolute;left:69px;top:69px;width:40px;height:40px;background:white">Logo</span></div>`);
		const ctrl = new AbortController();
		const timeout = setTimeout(() => ctrl.abort(), 4500);
		const phases: string[] = [];
		const panel = createLoginPanel("https://login.example.com", ctrl.signal, (event) => {
			phases.push(event.type);
		});
		try {
			const flow = await h.ctx.beginBrowserLogin(loginRequest, h.ctx.signal, panel.request);
			expect(flow.ok).toBe(true);
			expect(phases).toEqual(["qr"]);
		} finally {
			clearTimeout(timeout);
			ctrl.abort();
			await h.runtime.dispose();
		}
	}, 10000);

	it("官网扫码入口先显示再挂载事件时，可以进入扫码并在出码后停止点击", async () => {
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
	}, 21000);
	it("官网验证窗口在二维码和短信登录混排时保持扫码，先跳过隐藏或尚未加载的二维码", async () => {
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
		const panel = createLoginPanel("https://login.example.com", controller.signal, (event) => {
			events.push(event.type);
		});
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
	}, 15000);

	it("官网验证窗口出码前后允许人工拖动，旧画面的操作不会传入下一步", async () => {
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
	}, 8000);

	it("官网验证窗口只允许指定验证子域，完成后立即断开操作权限，取消登录不会产生会话", async () => {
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
	}, 10000);

	it("官网扫码可先填写绑定手机号，用户请求发码后才进入短信验证，号码和验证码不回传", async () => {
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
	}, 14000);

	it("扫码后的同页验证弹窗只操作弹窗里的短信控件，不碰背景登录表单", async () => {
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
	}, 12000);

	it("官网扫码后从指定验证页选择短信，短信框出现在同一子页面时切换到短信输入", async () => {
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
	}, 14000);

	it("选择短信后官网同源换页，旧页面的读取中断时仍可在新页面完成验证", async () => {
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
	}, 12000);

	it("后台页面仍停在验证码输入框时，只用出码后新写入的登录标记启动账号核验", async () => {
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
	}, 10000);

	it("获取验证码后官网重载同样的输入框，旧画面不能继续发码或提交验证码", async () => {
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
	}, 12000);

	it("官网验证窗口扫码后只在同一网页提交短信，验证码不进入画面消息", async () => {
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
	}, 18000);

	it("官网验证窗口先出现，用户在验证区域操作后才出码，成功后核对站点会话", async () => {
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
	}, 20000);

	it.skipIf(!["darwin", "win32"].includes(process.platform))(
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

	it.skipIf(!["darwin", "win32"].includes(process.platform))(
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

	it.skipIf(!["darwin", "win32"].includes(process.platform))(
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

	it("浏览器扫码等待网页填入二维码，取消后可以立即重新申请", async () => {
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
	}, 15000);

	it("浏览器扫码按二维码有效期回收独立浏览器，过期后可重新扫码", async () => {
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
	}, 15000);

	it("浏览器扫码遇到同站限制页只返回数字错误码，不能把验证或票据交给面板", async () => {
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
	}, 16000);

	it("浏览器扫码拒绝非官网地址和跨站跳转，不把新页面内容当作二维码", async () => {
		const h = loginFixture('<script>location.replace("https://other.example.com/login")</script>');
		try {
			for (const url of [
				"http://login.example.com/",
				"https://127.0.0.1/",
				"https://user:pass@login.example.com/",
				"https://login.example.com:444/",
				"https://login.local/",
				"https://com/",
			]) {
				expect(await h.ctx.beginBrowserLogin({ ...loginRequest, url }, h.ctx.signal)).toMatchObject(
					{ ok: false, code: "invalid" },
				);
			}
			expect(await h.ctx.beginBrowserLogin(loginRequest, h.ctx.signal)).toMatchObject({
				ok: false,
				code: "invalid",
			});
			expect(h.page().isClosed()).toBe(true);
		} finally {
			await h.runtime.dispose();
		}
	}, 12000);

	it("官网扫码没有可用会话时只记录失败阶段和类型，不记录凭据或网页内容", async () => {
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
	}, 11000);

	it("浏览器扫码只给面板二维码，登录标记出现后只带回该站点的独立会话", async () => {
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
	}, 15000);
});
