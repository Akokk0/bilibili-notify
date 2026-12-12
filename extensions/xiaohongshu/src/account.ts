import {
	type AuthState,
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
type Session = { web: WebSession; uid: string; name: string; avatar?: ImageRef };
export function createAccount(ctx: ExtensionContext) {
	const { request, cancelled, unavailable, cooldown, pause } = createClient(ctx);
	let state: AuthState = { status: "logged-out" };
	const listeners = new Set<() => void>();
	let session: Session | undefined;
	let life = new AbortController();
	let timer: Disposable | undefined;
	let writes = Promise.resolve<Result>(ok());
	function publish(next: AuthState) {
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
	async function verify(web: WebSession, s: AbortSignal, expected?: string) {
		const me = await request(web, { op: "v2/user/me" }, s);
		if (s.aborted) return;
		if (!me.ok) {
			if (me.code === "unauthorized") publish({ status: "expired", message: me.message });
			else {
				error(me.message);
				if (expected && me.code !== "rate_limited")
					timer = ctx.setTimeout(() => verify(web, s, expected), 60000);
			}
			return;
		}
		const uid = id(me.data.user_id),
			name = str(me.data.nickname);
		if (me.data.guest === true || !uid || !name || !webSessionId(web)) {
			publish({ status: "expired", message: ctx.i18n.t("auth.expired") });
			return;
		}
		if (expected && expected !== uid) {
			error(ctx.i18n.t("auth.changed"));
			return;
		}
		const saved = await write(() =>
			s.aborted
				? Promise.resolve(cancelled())
				: ctx.secrets.set(
						SECRET,
						JSON.stringify({
							uid,
							cookies: web.cookies.snapshot(),
							webSsk: JSON.stringify(web.signing.webSsk),
						}),
					),
		);
		if (s.aborted) return;
		if (!saved.ok) {
			error(ctx.i18n.t("auth.storage"));
			return;
		}
		const current: Session = { web, uid, name };
		session = current;
		publish({ status: "logged-in", loggedInAt: new Date().toISOString() });
		const avatar = await image(ctx, mediaUrl(me.data.images ?? me.data.imageb), s);
		if (avatar && !s.aborted && session === current) {
			current.avatar = avatar;
			publish(state);
		}
	}
	function restore() {
		const saved = ctx.secrets.get(SECRET);
		if (!saved) return;
		try {
			if (typeof saved !== "string") throw Error();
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
						error(ctx.i18n.t("auth.expired"));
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
				? await pause(
						result.upstreamCode === 300012 ? "auth.ipRisk" : "auth.verify",
						result.upstreamCode,
					)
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
				url: "https://www.xiaohongshu.com/explore",
				resourceDomains: ["xiaohongshu.com", "xhscdn.com"],
				qrSelector: ".login-container img.qrcode-img",
				successSelector: ".main-container .user .link-wrapper .channel",
				errorPaths: ["/website-login/error", "/website-login/captcha"],
				errorCodeParam: "error_code",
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
				if (s.aborted) return;
				if (!result.ok) {
					await browserFailure(result, s, true);
					return;
				}
				if (!(Date.now() < Date.parse(started.qr.expiresAt))) {
					error(ctx.i18n.t("auth.qrExpired"));
					return;
				}
				const web = restoreSession(ctx, result.cookieSnapshot);
				if (!webSessionId(web)) {
					error(ctx.i18n.t("auth.expired"));
					return;
				}
				publish({ status: "confirming", message: ctx.i18n.t("auth.checking") });
				await verify(web, s);
			})
			.catch(() => {
				if (!s.aborted) error(ctx.i18n.t("request.unavailable"));
			});
		return ok();
	}

	const auth: SourceAuth = {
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
		async beginLogin() {
			if (life.signal.aborted || ctx.signal.aborted) return cancelled();
			const s = replace();
			publish({ status: "confirming", message: ctx.i18n.t("auth.preparing") });
			const limited = cooldown();
			if (limited) {
				error(limited.message);
				return limited;
			}
			const started = await loginInBrowser(s);
			if (started) return started;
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
			const removed = await write(() => ctx.secrets.delete(SECRET));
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
		const s = AbortSignal.any([signal(), caller]);
		const read = await request(current.web, cmd, s);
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
