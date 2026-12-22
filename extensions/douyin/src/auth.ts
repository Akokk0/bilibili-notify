import { randomBytes, randomUUID } from "node:crypto";
import {
	type AuthState,
	type BrowserLoginRequest,
	type Disposable,
	type ExtensionContext,
	type Failure,
	fail,
	type ImageRef,
	ok,
	type Result,
	type SourceAuth,
} from "@bilibili-notify/extension";
import QRCode from "qrcode";
import { image } from "./media";
import { passport, smsFields } from "./passport";
import { cookieValue, dict, str, trusted, WEB } from "./web";

// 发码后的二次验证或登录状态回传可能换用另一个已获准的嵌入页。可交互区域与导航许可使用同一份来源。
const verificationOrigins = [
	"https://rmc.bytedance.com",
	"https://verify.snssdk.com",
	"https://lf-rc1.yhgfb-cn-static.com",
	"https://lf-rc2.yhgfb-cn-static.com",
	"https://lf-zt.douyin.com",
	"https://login.douyin.com",
	"https://sso.douyin.com",
] as const;
const verificationSelector = [
	...verificationOrigins.map((origin) => `iframe[src^="${origin}/"]`),
	"#captcha_container",
].join(",");

const cookieKey = "login.cookies";
// Until the login is accepted, a failed cancellation cleanup must leave no resumable session.
const pendingPrefix = "pending:";
type VerifiedAccount = { name: string; avatarUrl: string };
type Attempt = {
	controller: AbortController;
	session: ReturnType<typeof passport>;
	id: string;
	expires: number;
	token: string;
	timer?: Disposable;
	challenge?: { data: Record<string, unknown>; way: string; trace: string; busy: boolean };
};
export function createDouyinAuth(ctx: ExtensionContext) {
	const listeners = new Set<() => void>();
	let state: AuthState = { status: "logged-out" },
		accountName: string | null = null,
		accountAvatar: ImageRef | undefined,
		active: Attempt | undefined;
	let cookies = ctx.createCookieSession(),
		identity = new AbortController(),
		epoch = 0,
		pending: Promise<unknown> = Promise.resolve();
	let avatarRetry: Disposable | undefined;
	const t = (key: string) => ctx.i18n.t(`auth.${key}`);
	const publish = (s: AuthState) => {
		state = s;
		for (const cb of listeners) cb();
	};
	function end() {
		active?.controller.abort();
		active?.timer?.dispose();
		active = undefined;
	}
	function replace() {
		epoch++;
		avatarRetry?.dispose();
		avatarRetry = undefined;
		accountName = null;
		accountAvatar = undefined;
		state = { status: "logged-out" };
		if (!ctx.signal.aborted) cookies = ctx.createCookieSession();
		identity.abort();
		identity = new AbortController();
		end();
	}
	async function loadAvatar(url: string, retryMs = 60_000) {
		if (!url) return;
		const token = epoch;
		const signal = AbortSignal.any([identity.signal, ctx.signal]);
		const ref = await image(ctx, { url_list: [url] }, signal);
		if (signal.aborted || token !== epoch || state.status !== "logged-in") return;
		if (ref) {
			accountAvatar = ref;
			publish(state);
		} else {
			// Image failures do not invalidate a verified login. Retry independently,
			// with a capped backoff so temporary network trouble can heal without a QR scan.
			avatarRetry = ctx.setTimeout(() => {
				if (signal.aborted || token !== epoch || state.status !== "logged-in") return;
				avatarRetry = undefined;
				return loadAvatar(url, Math.min(retryMs * 2, 15 * 60_000));
			}, retryMs);
		}
	}
	const signal = (a: Attempt) => AbortSignal.any([ctx.signal, a.controller.signal]);
	const valid = (a: Attempt) => active === a && !signal(a).aborted;
	function enqueue<T>(op: () => Promise<T>) {
		const result = pending.then(op, op);
		pending = result.catch(() => {});
		return result;
	}
	function failure(a: Attempt, message: string, reason?: Failure) {
		if (valid(a)) {
			end();
			publish({ status: "error", message });
		}
		return fail(reason?.code ?? "unavailable", message, { upstreamCode: reason?.upstreamCode });
	}
	function later(a: Attempt, delay: number) {
		if (!valid(a)) return;
		a.timer?.dispose();
		a.timer = ctx.setTimeout(() => poll(a), Math.max(0, Math.min(a.expires - Date.now(), delay)));
	}
	async function poll(a: Attempt) {
		if (!valid(a)) return;
		if (Date.now() >= a.expires) {
			failure(a, t("expired"));
			return;
		}
		const { result: r, retryAfterMs } = await a.session.exchange("check_qrconnect", signal(a), {
			token: a.token,
			next: `${WEB}/`,
			is_frontier: "true",
			need_short_url: "true",
			need_logo: "false",
			is_new_login: "1",
		});
		if (!valid(a)) return;
		if (!r.ok) {
			later(a, retryAfterMs ?? 6000);
			return;
		}
		const d = dict(r.body.data),
			err = Number(d.error_code ?? r.body.error_code ?? 0),
			interval =
				typeof d.interval === "number" ? Math.min(30000, Math.max(1500, d.interval)) : 3000;
		if (err === 7) {
			later(a, Math.max(6000, interval * 2));
			return;
		}
		if (err === 2046 || d.account_flow === "verify") {
			if (a.challenge) return;
			const ways = Array.isArray(d.verify_ways)
				? d.verify_ways.map((w) => str(dict(w).verify_way))
				: [];
			const way =
				ways.find((w) => /^(?:assist_)?mobile_sms_verify$/.test(w)) ??
				(/^(?:assist_)?mobile_sms_verify$/.test(str(d.std_verify_way))
					? str(d.std_verify_way)
					: undefined);
			if (way) {
				const trace = randomBytes(4).toString("hex");
				for (const k of ["verify_ticket", "std_verify_token", "encrypt_uid"])
					if (str(d[k])) ctx.redact(str(d[k]));
				const { result: sent } = await a.session.exchange(
					"send_code",
					signal(a),
					smsFields(d, way),
					trace,
				);
				if (!valid(a)) return;
				if (!sent.ok || !accepted(sent.body)) {
					failure(a, t("sendFailed"));
					return;
				}
				a.challenge = { data: d, way, trace, busy: false };
				publish({
					status: "confirming",
					message: t("sms"),
					verification: { kind: "sms", attemptId: a.id },
				});
				a.timer = ctx.setTimeout(
					() => {
						failure(a, t("expired"));
					},
					Math.max(0, a.expires - Date.now()),
				);
				return;
			}
			const link = str(d.verify_url) || str(d.verify_center_url);
			try {
				const u = new URL(link);
				if (!trusted(u, ["www.douyin.com", "login.douyin.com", "verify.snssdk.com"])) throw Error();
				publish({
					status: "confirming",
					message: t("official"),
					verification: { kind: "external", url: u.href },
				});
				later(a, 6000);
				return;
			} catch {
				failure(a, t("noVerify"));
				return;
			}
		}
		if (err === 2156 || err === 4031) {
			failure(a, ctx.i18n.t("auth.risk", { code: err }));
			return;
		}
		if (d.status === "expired") {
			failure(a, t("expired"));
			return;
		}
		if (err && Number.isSafeInteger(err) && err > 0 && err < 100000) {
			failure(a, ctx.i18n.t("auth.pollCode", { code: err }));
			return;
		}
		if (err !== 0 || r.body.message === "error") {
			failure(a, t("pollUnknown"));
			return;
		}
		if (d.status === "new") {
			later(a, interval);
			return;
		}
		if (d.status === "scanned" || d.status === "confirming") {
			publish({ status: "confirming", message: t("scanned") });
			later(a, interval);
			return;
		}
		if (d.status !== "confirmed") {
			failure(a, t("pollUnknown"));
			return;
		}
		const raw =
			str(d.redirect_url) || (Array.isArray(d.redirect_urls) ? str(d.redirect_urls[0]) : "");
		if (raw) {
			const jumped = await a.session.sso(raw, signal(a));
			if (!valid(a)) return;
			if (!jumped.ok) {
				failure(a, jumped.code === "invalid" ? jumped.message : t("ssoFailed"));
				return;
			}
		}
		await confirmAccount(a, 0);
	}
	async function confirmAccount(a: Attempt, retries: number): Promise<Result> {
		if (!valid(a)) return fail("conflict", t("expired"));
		const verified = await a.session.account(signal(a));
		if (!valid(a)) return fail("conflict", t("expired"));
		if (!verified.ok) {
			if (verified.code === "unavailable" && retries < 2) {
				publish({ status: "confirming", message: t("accountChecking") });
				a.timer = ctx.setTimeout(() => confirmAccount(a, retries + 1), 3000 * (retries + 1));
				return ok();
			}
			return failure(
				a,
				verified.code === "unauthorized" ? verified.message : t("accountFailed"),
				verified,
			);
		}
		return saveAccount(a, verified, false);
	}
	async function saveAccount(
		a: Attempt,
		verified: VerifiedAccount,
		interactive: boolean,
	): Promise<Result> {
		const stored = await enqueue(async () => {
			if (!valid(a)) return fail("conflict", t("expired"));
			const snapshot = a.session.jar.snapshot();
			return ctx.secrets.set(cookieKey, interactive ? pendingPrefix + snapshot : snapshot);
		});
		if (!valid(a)) return fail("conflict", t("expired"));
		if (!stored.ok) return failure(a, t("saveFailed"), stored);
		cookies = a.session.jar;
		accountName = verified.name;
		identity.abort();
		identity = new AbortController();
		end();
		const from = identity.signal;
		publish({ status: "logged-in", loggedInAt: new Date().toISOString() });
		if (interactive) {
			const committed = await persistCookies(from);
			if (!currentSession(from)) return fail("conflict", t("expired"));
			if (!committed.ok) ctx.logger.warn(t("saveFailed"), { code: committed.code });
		}
		await loadAvatar(verified.avatarUrl);
		return ok();
	}
	function accepted(obj: Record<string, unknown>, hasValidationTicket = false) {
		if (obj.message === "error") return false;
		const codes = [obj.error_code, dict(obj.data).error_code].filter((code) => code != null);
		if (codes.length) return codes.every((code) => code === 0 || code === "0");
		return obj.message === "success" || (obj.message === undefined && hasValidationTicket);
	}
	async function loginInBrowser(a: Attempt, request: BrowserLoginRequest): Promise<Result> {
		let cleanup: Promise<Result> | undefined;
		const cancel = () => {
			if (active === a) cleanup = logout();
		};
		if (request.signal.aborted) {
			cancel();
			await cleanup;
			return fail("conflict", t("expired"));
		}
		request.signal.addEventListener("abort", cancel, { once: true });
		let interrupted = "browser";
		let checked:
			| { snapshot: string; session: Attempt["session"]; account: VerifiedAccount }
			| undefined;
		try {
			const started = await ctx.beginInteractiveLogin(
				{
					url: `${WEB}/`,
					resourceDomains: [
						"douyin.com",
						"bytetos.com",
						"douyinstatic.com",
						"byteimg.com",
						"bytedance.com",
						"snssdk.com",
						"bytegoofy.com",
						"bytescm.com",
						"yhgfb-cn-static.com",
						"privacy.zijieapi.com",
						"verify.zijieapi.com",
						// 部分网络会先显示“Please wait...”，加载官网脚本后才进入登录页。
						"lf-waf-js.byted-static.com",
						// 登录组件动态脚本、配置、图片与校验请求依赖这些站点。
						"bytednsdoc.com",
						"douyinpic.com",
						"bytetcc.com",
						"vcs.zijieapi.com",
					],
					verificationOrigins,
					verificationSelector,
					openSelector:
						'#douyin-header-menuCt button ::-p-text(登录),[data-e2e="login-button"],[data-e2e="login-btn"],header button ::-p-text(登录)',
					dialogSelector: '#douyin_login_comp,.douyin_login_comp,[role="dialog"]',
					sessionCookieNames: ["sessionid", "sessionid_ss"],
					async checkSession(snapshot, checking) {
						if (!valid(a) || checking.aborted) return fail("conflict", t("expired"));
						const session = passport(ctx, ctx.createCookieSession(snapshot));
						const account = await session.account(checking);
						if (!valid(a) || checking.aborted) return fail("conflict", t("expired"));
						if (!account.ok) return account;
						checked = { snapshot, session, account };
						return ok();
					},
				},
				signal(a),
				request,
			);
			if (started.ok) interrupted = "verificationInterrupted";
			const done = started.ok ? await started.completion : started;
			if (!valid(a)) return fail("conflict", t("expired"));
			if (!done.ok) {
				if (done.code === "timeout") return failure(a, t("expired"), done);
				if (started.ok && done.code === "invalid") return failure(a, t("redirect"), done);
				return failure(a, t(interrupted), done);
			}
			if (!checked || checked.snapshot !== done.cookieSnapshot)
				return failure(a, t("accountFailed"));
			a.session = checked.session;
			publish({ status: "confirming", message: t("accountChecking") });
			return await saveAccount(a, checked.account, true);
		} catch {
			return failure(a, t(interrupted));
		} finally {
			request.signal.removeEventListener("abort", cancel);
			await cleanup;
		}
	}
	async function beginLogin(method?: BrowserLoginRequest | "http") {
		const request = method === "http" ? undefined : method;
		if (request?.signal.aborted) return fail("conflict", t("expired"));
		replace();
		const token = epoch;
		// A previous user's credentials must not travel with the new QR or later appear after a restart.
		const removal = enqueue(() => ctx.secrets.delete(cookieKey));
		publish({ status: "confirming", message: t("requesting") });
		const removed = await removal;
		if (epoch !== token || ctx.signal.aborted) return fail("conflict", t("expired"));
		if (!removed.ok) {
			publish({ status: "error", message: t("saveFailed") });
			return removed;
		}
		const a: Attempt = {
			controller: new AbortController(),
			session: passport(ctx),
			id: randomUUID(),
			expires: Date.now() + 180000,
			token: "",
		};
		active = a;
		if (request) return loginInBrowser(a, request);
		const prepared = await a.session.prepare(signal(a));
		if (!valid(a)) return fail("conflict", t("expired"));
		if (!prepared.ok) return failure(a, prepared.message);
		const { result: r } = await a.session.exchange("get_qrcode", signal(a), {
			next: `${WEB}/`,
			need_short_url: "true",
			need_logo: "false",
			is_new_login: "1",
		});
		if (!valid(a)) return fail("conflict", t("expired"));
		if (!r.ok) return failure(a, t("qrFailed"));
		const d = dict(r.body.data);
		a.token = str(d.token);
		if (!a.token) return failure(a, t("qrFailed"));
		ctx.redact(a.token);
		const url = str(d.qrcode_index_url) || a.token;
		ctx.redact(url);
		const exp = Number(d.expire_time) * 1000;
		if (Number.isFinite(exp) && exp > 0) a.expires = Math.min(a.expires, exp);
		if (a.expires <= Date.now() || url.length > 2000) return failure(a, t("expired"));
		const png = await QRCode.toDataURL(url, { errorCorrectionLevel: "M", width: 256 });
		if (!valid(a)) return fail("conflict", t("expired"));
		publish({
			status: "awaiting-scan",
			qr: { dataUrl: png, expiresAt: new Date(a.expires).toISOString() },
		});
		later(a, 3000);
		return ok();
	}
	async function logout() {
		replace();
		const token = epoch;
		const r = await enqueue(async () => {
			const removed = await ctx.secrets.delete(cookieKey);
			if (!removed.ok && removed.code === "unavailable" && token === epoch && !ctx.signal.aborted)
				return ctx.secrets.delete(cookieKey);
			return removed;
		});
		if (epoch === token && !ctx.signal.aborted)
			publish(r.ok ? state : { status: "error", message: t("saveFailed") });
		if (!r.ok) return r;
		return ok();
	}
	async function submitVerification(id: string, code: string): Promise<Result> {
		const a = active,
			c = a?.challenge;
		if (!a || !c || !valid(a) || a.id !== id || a.expires <= Date.now() || c.busy)
			return fail("conflict", t("expired"));
		if (!/^\d{6}$/.test(code)) return fail("invalid", t("wrongCode"));
		c.busy = true;
		ctx.redact(code);
		try {
			const { result: r } = await a.session.exchange(
				"validate_code",
				signal(a),
				smsFields(c.data, c.way, code),
				c.trace,
			);
			if (!valid(a) || a.challenge !== c) return fail("conflict", t("expired"));
			if (!r.ok) return r;
			const ticket = str(dict(r.body.data).ticket).trim();
			if (ticket) ctx.redact(ticket);
			if (!accepted(r.body, Boolean(ticket))) return fail("invalid", t("wrongCode"));
			a.challenge = undefined;
			publish({ status: "confirming", message: t("scanned") });
			later(a, 1000);
			return ok();
		} finally {
			c.busy = false;
		}
	}
	// A transport error on startup isn't evidence of logout. Recheck with backoff.
	async function restore(token: number) {
		const from = identity.signal;
		const r = await passport(ctx, cookies).account(AbortSignal.any([from, ctx.signal]));
		if (!currentSession(from)) return;
		let retryMessage = t("checking");
		if (r.ok) {
			const saved = await persistCookies(from);
			if (!currentSession(from)) return;
			if (saved.ok) {
				accountName = r.name;
				publish({ status: "logged-in", loggedInAt: new Date().toISOString() });
				await loadAvatar(r.avatarUrl);
				return;
			}
			retryMessage = saved.message;
		} else if (r.code === "unauthorized") {
			await invalidate(from, true);
			return;
		}
		publish({ status: "confirming", message: retryMessage });
		ctx.setTimeout(() => {
			if (token === epoch && !ctx.signal.aborted) return restore(token);
		}, 60000);
	}
	async function invalidate(old: AbortSignal, fromStoredCheck = false) {
		if (
			identity.signal !== old ||
			old.aborted ||
			ctx.signal.aborted ||
			(!fromStoredCheck &&
				!cookieValue(cookies.header(WEB), "sessionid") &&
				!cookieValue(cookies.header(WEB), "sessionid_ss"))
		)
			return;
		replace();
		const token = epoch;
		const saved = await enqueue(() => ctx.secrets.delete(cookieKey));
		if (token === epoch && !ctx.signal.aborted)
			publish(
				saved.ok
					? { status: "expired", message: t("credentials") }
					: { status: "error", message: t("saveFailed") },
			);
	}
	function currentSession(from: AbortSignal) {
		return identity.signal === from && !from.aborted && !ctx.signal.aborted;
	}
	async function persistCookies(from: AbortSignal): Promise<Result> {
		if (!currentSession(from)) return fail("unavailable", t("expired"));
		if (cookies.snapshot() === ctx.secrets.get(cookieKey)) return ok();
		return enqueue(async () => {
			if (!currentSession(from)) return fail("unavailable", t("expired"));
			const snapshot = cookies.snapshot();
			if (snapshot === ctx.secrets.get(cookieKey)) return ok();
			const saved = await ctx.secrets.set(cookieKey, snapshot);
			return saved.ok ? ok() : fail("unavailable", t("saveFailed"));
		});
	}
	async function receiveCookies(url: URL, headers: Headers, from: AbortSignal): Promise<Result> {
		if (!currentSession(from)) return fail("unavailable", t("expired"));
		for (const line of headers.getSetCookie()) {
			const equals = line.indexOf("=");
			const value = equals > 0 ? line.slice(equals + 1).split(";")[0] : undefined;
			if (value) ctx.redact(value);
			cookies.ingest(url.href, line);
		}
		const token = headers.get("x-ms-token");
		if (token && /^[A-Za-z0-9_~+/%=-]{1,4096}$/.test(token)) {
			ctx.redact(token);
			cookies.ingest(url.href, `msToken=${token}; Domain=douyin.com; Path=/; Secure`);
		}
		return state.status === "logged-in" ? persistCookies(from) : ok();
	}
	const saved = ctx.secrets.get<string>(cookieKey);
	if (typeof saved === "string" && saved.startsWith(pendingPrefix)) {
		void logout();
	} else if (saved) {
		try {
			cookies = ctx.createCookieSession(saved);
			state = { status: "confirming", message: t("checking") };
			void restore(epoch);
		} catch {
			state = { status: "error", message: t("credentials") };
		}
	}
	ctx.onDispose(() => {
		replace();
		listeners.clear();
	});
	const auth: SourceAuth = {
		browserLogin: { origin: WEB },
		beginLogin,
		logout,
		submitVerification,
		state: () => state,
		account: () =>
			accountName
				? { name: accountName, ...(accountAvatar ? { avatar: accountAvatar } : {}) }
				: null,
		onChange(cb) {
			listeners.add(cb);
			return {
				dispose: () => {
					listeners.delete(cb);
				},
			};
		},
	};
	return {
		...auth,
		credentials: (url: URL) => cookies.header(url.href),
		receiveCookies,
		sessionSignal: () => identity.signal,
		async invalidate(from: AbortSignal, url: URL, sentCookies: string) {
			// A late 401 for a previous cookie must not discard a session renewed by
			// another response from the same account in the meantime.
			if (cookies.header(url.href) === sentCookies) await invalidate(from);
		},
	};
}
