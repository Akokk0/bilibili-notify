import { type ExtensionContext, fail, ok, type Result } from "@bilibili-notify/extension";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { type Handler, host } from "./host";
import { login, owner, ref, signIn, success } from "./login";

beforeEach(() => {
	vi.useFakeTimers();
});
afterEach(() => {
	vi.useRealTimers();
});
function websiteSession(app: ReturnType<typeof host>, session = "session-fixture") {
	const jar = app.ctx.createCookieSession();
	for (const cookie of ["a1=browser-fixture", `web_session=${session}`])
		jar.ingest("https://www.xiaohongshu.com/", `${cookie}; Domain=xiaohongshu.com; Path=/; Secure`);
	return jar.snapshot();
}

it("官网手动核验允许访客在原窗口继续，确认本人后只保存核验过的会话", async () => {
	const attempt = { signal: new AbortController().signal };
	const app = host(login);
	app.ctx.beginInteractiveLogin = async ({ checkSession }, signal, initiator) => {
		expect(initiator).toBe(attempt);
		expect(app.fetch).not.toHaveBeenCalled();
		if (!checkSession) throw Error("missing manual check");
		expect(await checkSession(websiteSession(app, "visitor"), signal)).toMatchObject({
			ok: false,
			code: "unauthorized",
		});
		expect(app.auth.state().status).toBe("confirming");
		expect(app.secrets.size).toBe(0);
		const cookieSnapshot = websiteSession(app);
		expect(await checkSession(cookieSnapshot, signal)).toEqual(ok());
		expect(app.auth.account?.()).toBeNull();
		expect(app.secrets.size).toBe(0);
		return ok({ completion: Promise.resolve(ok({ cookieSnapshot })) });
	};
	const states: string[] = [];
	app.auth.onChange(() => states.push(JSON.stringify(app.auth.state())));
	expect(await app.auth.beginLogin(attempt)).toEqual(ok());
	expect(app.fetch).toHaveBeenCalledTimes(2);
	expect(app.auth.account?.()?.name).toBe("阿青");
	expect(states.join("")).not.toMatch(/data:image|web_session|session-fixture|visitor/);
	expect(app.auth.browserLogin?.preferred).toBe(true);
	app.dispose();
	const restored = host(login, app.secrets);
	await vi.advanceTimersByTimeAsync(0);
	expect(restored.auth.account?.()?.name).toBe("阿青");
	restored.dispose();
});
it("官网核验后切换的会话不能沿用上一个账号的核验结果", async () => {
	const app = host(login);
	app.ctx.beginInteractiveLogin = async ({ checkSession }, signal) => {
		expect(await checkSession?.(websiteSession(app), signal)).toEqual(ok());
		const cookieSnapshot = websiteSession(app, "another");
		return ok({ completion: Promise.resolve(ok({ cookieSnapshot })) });
	};
	expect(await app.auth.beginLogin({ signal: new AbortController().signal })).toMatchObject({
		ok: false,
		code: "unauthorized",
	});
	expect(app.fetch).toHaveBeenCalledOnce();
	expect(app.auth.account?.()).toBeNull();
	expect(app.secrets.size).toBe(0);
	app.dispose();
});
it("官网扫码只向发起面板提供交互，不提取二维码或代发短信", async () => {
	const attempt = { signal: new AbortController().signal };
	const open = vi.fn<ExtensionContext["beginInteractiveLogin"]>(async () =>
		fail("indeterminate", "cancelled"),
	);
	const app = host(login);
	app.ctx.beginInteractiveLogin = open;
	try {
		await app.auth.beginLogin(attempt);
		const [options, , initiator] = open.mock.calls[0];
		expect(initiator).toBe(attempt);
		expect(options.url).toBe("https://www.xiaohongshu.com/explore");
		expect(options.sessionCookieNames).toEqual(["web_session"]);
		expect(options.checkSession).toBeTypeOf("function");
		expect(options).not.toHaveProperty("sms");
		expect(options).not.toHaveProperty("qrSelector");
		expect(options.verificationOrigins).toEqual(["https://www.xiaohongshu.com"]);
		expect(app.secrets.size).toBe(0);
		expect(app.fetch).not.toHaveBeenCalled();
	} finally {
		app.dispose();
	}
});
it("普通扫码只走 HTTP，指定官网时不悄悄改用 HTTP", async () => {
	const open = vi.fn(async () => fail("not_configured", "unavailable"));
	const app = host(login);
	app.ctx.beginInteractiveLogin = open;
	expect((await app.auth.beginLogin({ signal: new AbortController().signal })).ok).toBe(false);
	expect(app.fetch).not.toHaveBeenCalled();
	expect(await app.auth.beginLogin("http")).toEqual(ok());
	expect(open).toHaveBeenCalledTimes(1);
	expect(app.auth.state().status).toBe("awaiting-scan");
	app.dispose();
});
it("uses the official QR, verifies the browser account over HTTP, then restores without a browser", async () => {
	let confirm!: (result: Result<{ cookieSnapshot: string }>) => void;
	const completion = new Promise<Result<{ cookieSnapshot: string }>>((resolve) => {
		confirm = resolve;
	});
	const qr = {
		dataUrl: "data:image/png;base64,ZmFrZQ==",
		expiresAt: new Date(Date.now() + 60000).toISOString(),
	};
	const requests: string[] = [];
	const http: Handler = (url, options) => {
		requests.push(url.pathname);
		if (!new Headers(options.headers).get("cookie")?.includes("web_session=session-fixture"))
			throw Error("Missing session");
		if (url.pathname.endsWith("/otherinfo"))
			return success({ basic_info: { nickname: "梅子", user_id: owner } });
		return login(url, options);
	};
	const browser: ExtensionContext["beginBrowserLogin"] = async (options) => {
		if (new URL(options.url).hostname !== "www.xiaohongshu.com") throw Error("Not official");
		return ok({ qr, completion });
	};
	const app = host(http, undefined, undefined, undefined, browser);
	expect(await app.auth.beginLogin()).toEqual(ok());
	expect(app.auth.state()).toEqual({ status: "awaiting-scan", qr });
	expect(requests).toEqual([]);
	expect(app.secrets.size).toBe(0);
	const jar = app.ctx.createCookieSession();
	jar.ingest(
		"https://www.xiaohongshu.com/",
		"a1=browser-fixture; Domain=xiaohongshu.com; Path=/; Secure",
	);
	jar.ingest(
		"https://www.xiaohongshu.com/",
		"web_session=session-fixture; Domain=xiaohongshu.com; Path=/; Secure; HttpOnly",
	);
	confirm(ok({ cookieSnapshot: jar.snapshot() }));
	await vi.advanceTimersByTimeAsync(0);
	expect(app.auth.state().status).toBe("logged-in");
	expect(app.auth.account?.()).toEqual({ name: "阿青" });
	expect(requests).toEqual(["/api/sns/web/v2/user/me"]);
	expect(
		await app.source.fetchProfile?.(
			{ sourceKey: "xiaohongshu", externalId: owner },
			new AbortController().signal,
		),
	).toMatchObject({ ok: true, name: "梅子" });
	app.dispose();
	const after = host(http, app.secrets);
	await vi.advanceTimersByTimeAsync(0);
	expect(after.auth.account?.()).toEqual({ name: "阿青" });
	await after.auth.logout();
	expect(app.secrets.size).toBe(0);
	after.dispose();
});
it("keeps a blocked website login out of the HTTP fallback and observes its cooldown on restart", async () => {
	const open = vi.fn(async () =>
		fail("rate_limited", "private upstream error", { upstreamCode: 300012 }),
	);
	const app = host(login, undefined, undefined, undefined, open);
	expect(await app.auth.beginLogin()).toMatchObject({
		ok: false,
		code: "rate_limited",
		upstreamCode: 300012,
	});
	expect(app.auth.state()).toMatchObject({
		status: "error",
		message: expect.stringContaining("300012"),
	});
	expect(app.fetch).not.toHaveBeenCalled();
	app.dispose();
	const restarted = host(login, undefined, undefined, app.state, open);
	expect(await restarted.auth.beginLogin()).toMatchObject({ ok: false, code: "rate_limited" });
	expect(open).toHaveBeenCalledTimes(1);
	expect(restarted.fetch).not.toHaveBeenCalled();
	restarted.dispose();
});
it("does not accept a late browser confirmation and does not verify a guest snapshot", async () => {
	let done!: (result: Result<{ cookieSnapshot: string }>) => void;
	const open: ExtensionContext["beginBrowserLogin"] = async () =>
		ok({
			qr: {
				dataUrl: "data:image/png;base64,ZmFrZQ==",
				expiresAt: new Date(Date.now() + 1000).toISOString(),
			},
			completion: new Promise<Result<{ cookieSnapshot: string }>>((resolve) => {
				done = resolve;
			}),
		});
	const app = host(login, undefined, undefined, undefined, open);
	const jar = app.ctx.createCookieSession();
	jar.ingest(
		"https://www.xiaohongshu.com/",
		"a1=browser-fixture; Domain=xiaohongshu.com; Path=/; Secure",
	);
	const guest = jar.snapshot();
	jar.ingest(
		"https://www.xiaohongshu.com/",
		"web_session=session-fixture; Domain=xiaohongshu.com; Path=/; Secure; HttpOnly",
	);
	await app.auth.beginLogin();
	await vi.advanceTimersByTimeAsync(1200);
	done(ok({ cookieSnapshot: jar.snapshot() }));
	await vi.advanceTimersByTimeAsync(0);
	expect(app.auth.state()).toMatchObject({
		status: "error",
		message: expect.stringContaining("过期"),
	});
	expect(app.secrets.size).toBe(0);
	await app.auth.beginLogin();
	done(ok({ cookieSnapshot: guest }));
	await vi.advanceTimersByTimeAsync(0);
	expect(app.auth.account?.()).toBeNull();
	expect(app.fetch).not.toHaveBeenCalled();
	expect(app.secrets.size).toBe(0);
	await app.auth.beginLogin();
	await app.auth.logout();
	done(ok({ cookieSnapshot: jar.snapshot() }));
	await vi.advanceTimersByTimeAsync(0);
	expect(app.auth.state().status).toBe("logged-out");
	expect(app.secrets.size).toBe(0);
	app.dispose();
});
it("verifies the scanned session before exposing it, restores it and forgets it on logout", async () => {
	const app = host(login, undefined, async () => ok({ ref }));
	const changed = vi.fn();
	app.auth.onChange(changed);
	expect(app.auth.state().status).toBe("logged-out");
	expect(await app.auth.beginLogin()).toEqual(ok());
	expect(app.auth.state()).toMatchObject({
		status: "awaiting-scan",
		qr: { dataUrl: expect.stringMatching(/^data:image\/png;base64,/) },
	});
	expect(app.secrets.size).toBe(0);
	await vi.advanceTimersByTimeAsync(3000);
	expect(changed).toHaveBeenCalled();
	expect(app.auth.state().status).toBe("logged-in");
	expect(app.auth.account?.()).toEqual({ name: "阿青", avatar: ref });
	expect(app.secrets.size).toBe(1);
	expect(JSON.stringify(app.auth.state())).not.toContain("session-fixture");
	app.dispose();
	const next = host(login, app.secrets);
	await vi.advanceTimersByTimeAsync(0);
	expect(next.auth.account?.()).toEqual({ name: "阿青" });
	expect(next.fetch).toHaveBeenCalledTimes(1);
	expect(await next.auth.logout()).toEqual(ok());
	expect(app.secrets.size).toBe(0);
	expect(next.auth.account?.()).toBeNull();
	next.dispose();
});

it("starts an isolated QR session and verifies a login_info session when the response sets no cookie", async () => {
	let activated = false;
	const app = host((url, opt) => {
		if (url.pathname.endsWith("/login/activate")) {
			activated = !!JSON.parse(String(opt.body)).client_public_key_base64;
			return success({ session: "anonymous" });
		}
		if (url.pathname.endsWith("/qrcode/status")) {
			if (!url.searchParams.has("client_public_key_base64")) throw Error("incomplete handshake");
			return success({ code_status: 2, login_info: { session: "session-fixture" } });
		}
		return login(url, opt);
	});
	await app.auth.beginLogin();
	await vi.advanceTimersByTimeAsync(3000);
	expect(activated).toBe(true);
	expect(app.auth.state().status).toBe("logged-in");
	app.dispose();
});
it("keeps a security challenge out of the QR and pauses new attempts across restarts", async () => {
	const app = host(() => ({ status: 461, body: { code: 300012, msg: "private-server-text" } }));
	const r = await app.auth.beginLogin();
	expect(r).toMatchObject({ ok: false, code: "rate_limited", upstreamCode: 300012 });
	expect(JSON.stringify(app.auth.state())).not.toContain("private-server-text");
	app.dispose();
	const next = host(login, undefined, undefined, app.state);
	expect(await next.auth.beginLogin()).toMatchObject({ ok: false, code: "rate_limited" });
	expect(next.fetch).not.toHaveBeenCalled();
	next.dispose();
});
it("stops when the QR expires and never commits a late verification after logout", async () => {
	let expired = true;
	let finish!: () => void;
	const app = host(async (url, opt) => {
		if (expired && url.pathname.endsWith("/qrcode/status")) return success({ code_status: 3 });
		if (url.pathname.endsWith("/user/me"))
			await new Promise<void>((done) => {
				finish = done;
			});
		return login(url, opt);
	});
	await app.auth.beginLogin();
	await vi.advanceTimersByTimeAsync(3000);
	expect(app.auth.state().status).toBe("error");
	const calls = app.fetch.mock.calls.length;
	await vi.advanceTimersByTimeAsync(60000);
	expect(app.fetch).toHaveBeenCalledTimes(calls);
	expired = false;
	await app.auth.beginLogin();
	await vi.advanceTimersByTimeAsync(3000);
	await app.auth.logout();
	finish();
	await vi.advanceTimersByTimeAsync(0);
	expect(app.auth.state().status).toBe("logged-out");
	expect(app.secrets.size).toBe(0);
	app.dispose();
});

it("requires a real session transition, not the visitor cookie, when a QR status reports success", async () => {
	const app = host((u, opt) => {
		if (u.pathname.endsWith("/qrcode/status")) return success({ code_status: 2 });
		if (u.pathname.endsWith("/user/me"))
			return success({ nickname: "Guest", user_id: "b".repeat(24) });
		return login(u, opt);
	});
	await app.auth.beginLogin();
	await vi.advanceTimersByTimeAsync(3000);
	expect(app.auth.account?.()).toBeNull();
	expect(app.secrets.size).toBe(0);
	app.dispose();
});
it("a different account returned by the server after restart cannot replace the saved account", async () => {
	const app = host(login);
	await app.auth.beginLogin();
	await vi.advanceTimersByTimeAsync(3000);
	app.dispose();
	const saved = new Map(app.secrets);
	const next = host(
		() => success({ guest: false, nickname: "other", user_id: "c".repeat(24) }),
		saved,
	);
	await vi.advanceTimersByTimeAsync(0);
	expect(next.auth.state().status).toBe("error");
	expect(next.auth.account?.()).toBeNull();
	expect(saved).toEqual(app.secrets);
	next.dispose();
});
it("does not accept a QR confirmation that arrives after the deadline", async () => {
	let send!: () => void;
	const app = host(async (url, opt) => {
		if (url.pathname.endsWith("/qrcode/status"))
			await new Promise<void>((done) => {
				send = done;
			});
		return login(url, opt);
	});
	await app.auth.beginLogin();
	await vi.advanceTimersByTimeAsync(65000);
	send();
	await vi.advanceTimersByTimeAsync(0);
	expect(app.auth.state().status).toBe("error");
	expect(app.secrets.size).toBe(0);
	app.dispose();
});
it("requires a new scan after server session expiry and stops further lookups", async () => {
	const app = host((u, opt) =>
		u.pathname.endsWith("/otherinfo") ? { status: 401 } : login(u, opt),
	);
	await app.auth.beginLogin();
	await vi.advanceTimersByTimeAsync(3000);
	const search = () => app.source.searchCreators("b".repeat(24), new AbortController().signal);
	expect(await search()).toMatchObject({ ok: false, code: "unauthorized" });
	expect(app.auth.state().status).toBe("expired");
	expect(app.auth.account?.()).toBeNull();
	app.fetch.mockClear();
	expect((await search()).ok).toBe(false);
	expect(app.fetch).not.toHaveBeenCalled();
	app.dispose();
});

it("explains an IP restriction before QR creation without leaking identifiers or offering a fake verification link", async () => {
	const app = host(() => ({
		status: 461,
		body: { code: 300012, success: false, msg: "IP at risk. fake-sensitive-id", data: null },
	}));
	const result = await app.auth.beginLogin();
	expect(result).toMatchObject({ ok: false, code: "rate_limited", upstreamCode: 300012 });
	expect(app.auth.state()).toEqual({
		status: "error",
		message: expect.stringMatching(/IP.*300012/),
	});
	expect(JSON.stringify(app.auth.state())).not.toContain("fake-sensitive-id");
	expect(app.fetch).toHaveBeenCalledTimes(1);
	await app.auth.beginLogin();
	expect(app.fetch).toHaveBeenCalledTimes(1);
	expect(app.auth.state()).toMatchObject({ message: expect.stringMatching(/IP.*300012/) });
	expect(app.secrets.size).toBe(0);
	app.dispose();
});

it("resumes the saved account after a restart during Retry-After, without polling early", async () => {
	const app = host((url, options) =>
		url.pathname.endsWith("/otherinfo")
			? { status: 429, headers: { "retry-after": "90" } }
			: login(url, options),
	);
	await signIn(app);
	await app.source.searchCreators("b".repeat(24), new AbortController().signal);
	app.dispose();
	const next = host(login, app.secrets, undefined, app.state);
	await vi.advanceTimersByTimeAsync(89999);
	expect(next.fetch).not.toHaveBeenCalled();
	await vi.advanceTimersByTimeAsync(1);
	expect(next.auth.state().status).toBe("logged-in");
	next.dispose();
});

it.each([{ status: 401 }, success({ guest: true }), success({ user_id: owner })])(
	"does not report an expired account when the first scan cannot be verified (%#)",
	async (reply) => {
		const app = host((url, options) =>
			url.pathname.endsWith("/user/me") ? reply : login(url, options),
		);
		await app.auth.beginLogin("http");
		await vi.advanceTimersByTimeAsync(3000);
		expect(app.auth.state().status).toBe("error");
		expect(app.secrets.size).toBe(0);
		app.dispose();
	},
);

it("announces waiting for confirmation only once and still announces the avatar", async () => {
	let waiting = true;
	const app = host(
		(url, options) =>
			waiting && url.pathname.endsWith("/qrcode/status")
				? success({ code_status: 1 })
				: login(url, options),
		undefined,
		async () => ok({ ref }),
	);
	const events: string[] = [];
	app.auth.onChange(() => events.push(app.auth.account?.()?.avatar ?? app.auth.state().status));
	await app.auth.beginLogin("http");
	events.length = 0;
	await vi.advanceTimersByTimeAsync(6500);
	expect(events).toEqual(["confirming"]);
	waiting = false;
	await vi.advanceTimersByTimeAsync(2000);
	expect(events.slice(-2)).toEqual(["logged-in", ref]);
	app.dispose();
});

it("restores the rotated session from a creator query after a restart", async () => {
	const app = host((url, options) =>
		url.pathname.endsWith("/otherinfo")
			? {
					...success({ basic_info: { nickname: "阿青" } }),
					headers: {
						"set-cookie": "web_session=renewed; Domain=xiaohongshu.com; Path=/; Secure; HttpOnly",
					},
				}
			: login(url, options),
	);
	await signIn(app);
	expect((await app.source.searchCreators(owner, new AbortController().signal)).ok).toBe(true);
	app.dispose();
	const next = host(
		(_, options) =>
			new Headers(options.headers).get("cookie")?.includes("web_session=renewed")
				? success({ nickname: "阿青", user_id: owner })
				: { status: 401 },
		app.secrets,
	);
	await vi.advanceTimersByTimeAsync(0);
	expect(next.auth.account?.()?.name).toBe("阿青");
	await next.auth.logout();
	expect(app.secrets.size).toBe(0);
	next.dispose();
});

it.each([true, false])(
	"cleans up an interrupted save and reports persistent storage errors (temporary failure: %s)",
	async (temporary) => {
		const owner = new AbortController();
		const app = host(login);
		app.ctx.beginInteractiveLogin = async ({ checkSession }, signal) => {
			const cookieSnapshot = websiteSession(app);
			expect(await checkSession?.(cookieSnapshot, signal)).toEqual(ok());
			return ok({ completion: Promise.resolve(ok({ cookieSnapshot })) });
		};
		const save = app.ctx.secrets.set;
		vi.spyOn(app.ctx.secrets, "set").mockImplementation(async (key, value) => {
			owner.abort();
			return save(key, value);
		});
		const remove = vi.spyOn(app.ctx.secrets, "delete");
		if (temporary) remove.mockResolvedValueOnce(fail("unavailable", "disk"));
		else remove.mockResolvedValue(fail("unavailable", "disk"));
		await app.auth.beginLogin({ signal: owner.signal });
		await vi.advanceTimersByTimeAsync(0);
		if (temporary) {
			expect(app.secrets.size).toBe(0);
			expect(app.auth.state().status).toBe("logged-out");
		} else
			expect(app.auth.state()).toMatchObject({
				status: "error",
				message: expect.stringContaining("存储"),
			});
		expect(app.auth.account?.()).toBeNull();
		app.dispose();
		const next = host(login, app.secrets);
		await vi.advanceTimersByTimeAsync(0);
		expect(next.fetch).not.toHaveBeenCalled();
		expect(next.auth.account?.()).toBeNull();
		expect(next.secrets.size).toBe(0);
		next.dispose();
	},
);

it.each(["timeout", "rate_limited"] as const)(
	"preserves %s on browser completion without exposing upstream details",
	async (code) => {
		const app = host(login);
		app.ctx.beginInteractiveLogin = async () =>
			ok({
				completion: Promise.resolve(fail(code, "private failure details")),
			});
		const result = await app.auth.beginLogin({ signal: new AbortController().signal });
		expect(result).toMatchObject({ ok: false, code });
		expect(JSON.stringify(result)).not.toContain("private failure details");
		app.dispose();
	},
);
