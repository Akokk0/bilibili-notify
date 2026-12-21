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
import {
	createClient,
	id,
	image,
	mediaUrl,
	newSession,
	type Query,
	restoreSession,
	str,
	trusted,
	type WebSession,
	webSessionId,
} from "./client";

const SECRET = "login.session";
// A cancelled save may survive a failed delete. Only a confirmed session can be restored.
const pendingPrefix = "pending:";
const challenge =
	":is(#captcha_container, #captcha-container, .captcha-container, .verify-container, .r-captcha-modal, .captcha-modal, .fe-captcha-app:has(.captcha-modal__header, .sms-code-get-text))";
const website = {
	url: "https://www.xiaohongshu.com/explore",
	resourceDomains: ["xiaohongshu.com", "xhscdn.com"],
	verificationSelector: `${challenge}, iframe[src*="/captcha/"]`,
	errorCodeParam: "error_code",
};
type Profile = { uid: string; name: string; avatarUrl: string | undefined };
type Session = { web: WebSession; uid: string; name: string; avatar?: ImageRef };
export function createAccount(ctx: ExtensionContext) {
	const { request, cancelled, unavailable, cooldown, cooldownMs, pause } = createClient(ctx);
	let state: AuthState = { status: "logged-out" };
	const listeners = new Set<() => void>();
	let session: Session | undefined;
	let life = new AbortController();
	let timer: Disposable | undefined;
	let writes = Promise.resolve<Result>(ok());
	let announcedName: string | undefined;
	let announcedAvatar: ImageRef | undefined;
	function publish(next: AuthState) {
		if (
			announcedName === session?.name &&
			announcedAvatar === session?.avatar &&
			JSON.stringify(state) === JSON.stringify(next)
		)
			return;
		announcedName = session?.name;
		announcedAvatar = session?.avatar;
		state = next;
		for (const callback of listeners) callback();
	}
	function signal() {
		return AbortSignal.any([life.signal, ctx.signal]);
	}
	function clear() {
		life.abort();
		timer?.dispose();
		session = undefined;
	}
	function replace() {
		clear();
		life = new AbortController();
		return signal();
	}
	function write(task: () => Promise<Result>) {
		writes = writes.then(task, task);
		return writes;
	}
	function error(message: string) {
		publish({ status: "error", message });
	}
	function saveSession(web: WebSession, uid: string, s: AbortSignal, pending = false) {
		return write(async () => {
			if (s.aborted) return cancelled();
			const snapshot = JSON.stringify({
				uid,
				cookies: web.cookies.snapshot(),
				webSsk: JSON.stringify(web.signing.webSsk),
			});
			const value = pending ? pendingPrefix + snapshot : snapshot;
			if (ctx.secrets.get(SECRET) === value) return ok();
			return ctx.secrets.set(SECRET, value);
		});
	}
	async function inspect(web: WebSession, s: AbortSignal): Promise<Result<Profile>> {
		const me = await request(web, { op: "v2/user/me" }, s);
		if (s.aborted) return cancelled();
		if (!me.ok) return me;
		// 小红书也会给游客发 web_session，必须从账号接口确认身份。
		if (me.data.guest === true || !webSessionId(web))
			return fail("unauthorized", ctx.i18n.t("auth.failed"));
		const uid = id(me.data.user_id),
			name = str(me.data.nickname);
		if (!uid || !name) return unavailable();
		return ok({ uid, name, avatarUrl: mediaUrl(me.data.images ?? me.data.imageb) });
	}
	async function verify(web: WebSession, s: AbortSignal, expected?: string): Promise<Result> {
		const profile = await inspect(web, s);
		if (s.aborted) return cancelled();
		if (!profile.ok) {
			if (profile.code === "unauthorized") {
				const message = ctx.i18n.t(expected ? "auth.expired" : "auth.failed");
				publish({ status: expected ? "expired" : "error", message });
				return fail(profile.code, message, { upstreamCode: profile.upstreamCode });
			}
			error(profile.message);
			if (expected && !s.aborted) {
				const delay = cooldownMs() || 60000;
				timer = ctx.setTimeout(() => verify(web, s, expected), Math.min(delay, 2_147_483_647));
			}
			return profile;
		}
		if (expected && expected !== profile.uid) {
			const message = ctx.i18n.t("auth.changed");
			error(message);
			return fail("conflict", message);
		}
		return saveAccount(web, profile, s, false);
	}
	async function saveAccount(
		web: WebSession,
		profile: Profile,
		s: AbortSignal,
		interactive: boolean,
	): Promise<Result> {
		const { uid, name, avatarUrl } = profile;
		const saved = await saveSession(web, uid, s, interactive);
		if (s.aborted) return cancelled();
		if (!saved.ok) {
			const message = ctx.i18n.t("auth.storage");
			error(message);
			return fail(saved.code, message);
		}
		const current: Session = { web, uid, name };
		session = current;
		publish({ status: "logged-in", loggedInAt: new Date().toISOString() });
		if (interactive) {
			const committed = await saveSession(web, uid, s);
			if (s.aborted) return cancelled();
			if (!committed.ok) ctx.logger.warn(ctx.i18n.t("auth.storage"), { code: committed.code });
		}
		const avatar = await image(ctx, avatarUrl, s);
		if (avatar && !s.aborted && session === current) {
			current.avatar = avatar;
			publish(state);
		}
		return s.aborted ? cancelled() : ok();
	}
	function restore() {
		const saved = ctx.secrets.get(SECRET);
		if (!saved) return;
		try {
			if (typeof saved !== "string") throw Error();
			if (saved.startsWith(pendingPrefix)) {
				void auth.logout();
				return;
			}
			const raw = JSON.parse(saved);
			const uid = id(raw?.uid);
			if (!uid || typeof raw.cookies !== "string") throw Error();
			const web = restoreSession(
				ctx,
				raw.cookies,
				typeof raw.webSsk === "string" ? raw.webSsk : undefined,
			);
			publish({ status: "confirming", message: ctx.i18n.t("auth.checking") });
			void verify(web, signal(), uid);
		} catch {
			error(ctx.i18n.t("auth.storage"));
		}
	}
	function poll(
		web: WebSession,
		query: { qr_id: string; code: string },
		until: number,
		s: AbortSignal,
	) {
		timer = ctx.setTimeout(
			async () => {
				if (s.aborted) return;
				if (Date.now() >= until) {
					error(ctx.i18n.t("auth.qrExpired"));
					return;
				}
				const previous = webSessionId(web);
				const read = await request(web, { op: "v1/login/qrcode/status", query }, s);
				if (s.aborted) return;
				if (Date.now() >= until) {
					error(ctx.i18n.t("auth.qrExpired"));
					return;
				}
				if (!read.ok) {
					error(read.message);
					return;
				}
				const status = read.data.code_status ?? read.data.codeStatus;
				if (status === 2) {
					if (!webSessionId(web) || webSessionId(web) === previous) {
						error(ctx.i18n.t("auth.failed"));
						return;
					}
					publish({ status: "confirming", message: ctx.i18n.t("auth.checking") });
					await verify(web, s);
					return;
				}
				if (status === 1) publish({ status: "confirming", message: ctx.i18n.t("auth.scanned") });
				else if (status !== 0) {
					error(ctx.i18n.t(status === 3 ? "auth.qrExpired" : "request.unavailable"));
					return;
				}
				poll(web, query, until, s);
			},
			Math.min(2000, Math.max(until - Date.now(), 0)),
		);
	}
	async function browserFailure(result: Failure, s: AbortSignal, waiting = false) {
		const reason =
			result.code === "rate_limited"
				? (cooldown() ??
					(await pause(
						result.upstreamCode === 300012 ? "auth.ipRisk" : "auth.verify",
						result.upstreamCode,
					)))
				: fail(
						result.code,
						ctx.i18n.t(waiting && result.code === "timeout" ? "auth.qrExpired" : "auth.browser"),
					);
		if (s.aborted) return cancelled();
		error(reason.message);
		return reason;
	}
	async function loginInBrowser(s: AbortSignal) {
		const started = await ctx.beginBrowserLogin(
			{
				...website,
				qrSelector: ".login-container img.qrcode-img",
				successSelector: ".main-container .user .link-wrapper .channel",
				errorPaths: ["/website-login/error", "/website-login/captcha"],
			},
			s,
		);
		if (s.aborted) return cancelled();
		if (!started.ok) {
			if (started.code === "not_configured") return;
			return browserFailure(started, s);
		}
		publish({ status: "awaiting-scan", qr: started.qr });
		void started.completion
			.then(async (result) => {
				if (s.aborted) return cancelled();
				if (!result.ok) return browserFailure(result, s, true);
				if (!(Date.now() < Date.parse(started.qr.expiresAt))) {
					const message = ctx.i18n.t("auth.qrExpired");
					error(message);
					return fail("timeout", message);
				}
				const web = restoreSession(ctx, result.cookieSnapshot);
				if (!webSessionId(web)) {
					const message = ctx.i18n.t("auth.failed");
					error(message);
					return fail("unauthorized", message);
				}
				publish({ status: "confirming", message: ctx.i18n.t("auth.checking") });
				return verify(web, s);
			})
			.catch(() => {
				if (s.aborted) return cancelled();
				const reason = unavailable();
				error(reason.message);
				return reason;
			});
		return ok();
	}
	async function interactive(s: AbortSignal, owner: BrowserLoginRequest) {
		let cleanup: Promise<Result> | undefined;
		const cancel = () => {
			if (!s.aborted && !session) cleanup = auth.logout();
		};
		owner.signal.addEventListener("abort", cancel, { once: true });
		let checked: { snapshot: string; web: WebSession; profile: Profile } | undefined;
		try {
			const started = await ctx.beginInteractiveLogin(
				{
					...website,
					verificationOrigins: ["https://www.xiaohongshu.com"],
					dialogSelector: ".login-container",
					errorPaths: ["/website-login/error"],
					sessionCookieNames: ["web_session"],
					async checkSession(snapshot, checking) {
						if (s.aborted || checking.aborted) return cancelled();
						const web = restoreSession(ctx, snapshot);
						if (!webSessionId(web)) return fail("unauthorized", ctx.i18n.t("auth.failed"));
						const profile = await inspect(web, checking);
						if (s.aborted || checking.aborted) return cancelled();
						if (!profile.ok) return profile;
						checked = { snapshot, web, profile };
						return ok();
					},
				},
				s,
				owner,
			);
			const result = started.ok ? await started.completion : started;
			if (s.aborted) return cancelled();
			if (!result.ok) return await browserFailure(result, s, started.ok);
			if (!checked || checked.snapshot !== result.cookieSnapshot) {
				const message = ctx.i18n.t("auth.failed");
				error(message);
				return fail("unauthorized", message);
			}
			publish({ status: "confirming", message: ctx.i18n.t("auth.checking") });
			return await saveAccount(checked.web, checked.profile, s, true);
		} catch {
			if (s.aborted) return cancelled();
			const result = fail("unavailable", ctx.i18n.t("auth.browser"));
			error(result.message);
			return result;
		} finally {
			owner.signal.removeEventListener("abort", cancel);
			await cleanup;
		}
	}

	const auth: SourceAuth = {
		browserLogin: { origin: "https://www.xiaohongshu.com", preferred: true },
		state: () => state,
		account: () =>
			session ? { name: session.name, ...(session.avatar && { avatar: session.avatar }) } : null,
		onChange(fn) {
			listeners.add(fn);
			return {
				dispose() {
					listeners.delete(fn);
				},
			};
		},
		async beginLogin(method) {
			if (
				life.signal.aborted ||
				ctx.signal.aborted ||
				(method && method !== "http" && method.signal.aborted)
			)
				return cancelled();
			const limited = cooldown();
			if (limited) {
				if (!session) error(limited.message);
				return limited;
			}
			const s = replace();
			publish({ status: "confirming", message: ctx.i18n.t("auth.preparing") });
			if (method !== "http") {
				if (method) return interactive(s, method);
				const started = await loginInBrowser(s);
				if (started) return started;
			}
			const web = newSession(ctx);
			const activated = await request(web, { op: "v1/login/activate" }, s);
			if (s.aborted) return cancelled();
			if (!activated.ok) {
				error(activated.message);
				return activated;
			}
			const qr = await request(web, { op: "v1/login/qrcode/create", body: { qr_type: 1 } }, s);
			if (s.aborted) return cancelled();
			if (!qr.ok) {
				error(qr.message);
				return qr;
			}
			const qr_id = str(qr.data.qr_id ?? qr.data.qrId),
				code = str(qr.data.code),
				link = str(qr.data.url);
			const url = URL.parse(link);
			if (
				!url ||
				!trusted(url) ||
				!/(?:^|\.)xiaohongshu\.com$/.test(url.hostname) ||
				link.length > 2048 ||
				![code, qr_id].every((v) => /^[\w.~=-]{1,512}$/.test(v))
			) {
				error(ctx.i18n.t("auth.qr"));
				return unavailable();
			}
			for (const token of [qr_id, code, link]) ctx.redact(token);
			const seconds = Number(qr.data.expires_in);
			const until = Date.now() + (seconds > 0 && seconds <= 300 ? seconds : 60) * 1000;
			const dataUrl = await QRCode.toDataURL(link, { width: 320, margin: 3 }).catch(
				() => undefined,
			);
			if (s.aborted) return cancelled();
			if (!dataUrl) {
				error(ctx.i18n.t("auth.qr"));
				return unavailable();
			}
			publish({
				status: "awaiting-scan",
				qr: { dataUrl, expiresAt: new Date(until).toISOString() },
			});
			poll(web, { qr_id, code }, until, s);
			return ok();
		},
		async logout() {
			if (life.signal.aborted || ctx.signal.aborted) return cancelled();
			const s = replace();
			const removed = await write(async () => {
				const result = await ctx.secrets.delete(SECRET);
				if (!result.ok && result.code === "unavailable" && !s.aborted)
					return ctx.secrets.delete(SECRET);
				return result;
			});
			if (s.aborted) return cancelled();
			if (!removed.ok) {
				error(ctx.i18n.t("auth.storage"));
				return removed;
			}
			publish({ status: "logged-out" });
			return ok();
		},
	};
	const query: Query = async (cmd, caller) => {
		const current = session;
		if (!current) return fail("unauthorized", ctx.i18n.t("auth.required"));
		const accountSignal = signal();
		const s = AbortSignal.any([accountSignal, caller]);
		const read = await request(current.web, cmd, s);
		if (read.ok && !accountSignal.aborted && session === current) {
			const saved = await saveSession(current.web, current.uid, accountSignal);
			if (!saved.ok && !accountSignal.aborted)
				ctx.logger.warn(ctx.i18n.t("auth.storage"), { code: saved.code });
		}
		if (s.aborted) return cancelled();
		if (!read.ok && read.code === "unauthorized") {
			replace();
			publish({ status: "expired", message: read.message });
		}
		return read;
	};
	function stop() {
		clear();
		state = { status: "logged-out" };
	}
	ctx.onDispose(stop);
	restore();
	return {
		auth,
		query,
		signal,
		uid: () => session?.uid,
		stop,
		start() {
			if (life.signal.aborted && !ctx.signal.aborted) {
				replace();
				restore();
			}
		},
	};
}
export type Account = ReturnType<typeof createAccount>;
