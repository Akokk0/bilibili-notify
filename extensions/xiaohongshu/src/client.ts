import { type ExtensionContext, fail, ok, type Result } from "@bilibili-notify/extension";
import {
	buildUrl,
	CryptoConfig,
	createWebSskExchange,
	extractEncryptedSsk,
	SessionManager,
	Xhshow,
} from "@ikenxuan/xhshow-ts";

const API = "https://edith.xiaohongshu.com";
const HOME = "https://www.xiaohongshu.com";
export type WebSession = {
	cookies: ReturnType<ExtensionContext["createCookieSession"]>;
	signing: SessionManager;
};
export function webSessionId(web: WebSession) {
	return /(?:^|;\s*)web_session=([^;]+)/.exec(web.cookies.header(`${API}/`))?.[1];
}

export function restoreSession(
	ctx: ExtensionContext,
	snapshot: string,
	webSsk?: string,
): WebSession {
	return {
		cookies: ctx.createCookieSession(snapshot),
		signing: new SessionManager(undefined, { webSsk: webSsk ?? null }),
	};
}
function setSession(session: WebSession, value: unknown) {
	if (typeof value === "string" && /^[\w.~=+/-]{1,1024}$/.test(value)) {
		session.cookies.ingest(
			`${API}/`,
			`web_session=${value}; Domain=xiaohongshu.com; Path=/; Secure; HttpOnly`,
		);
	}
}
export type Row = Record<string, unknown>;
export function row(value: unknown): Row {
	return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Row) : {};
}
export function str(value: unknown) {
	return typeof value === "string" ? value.trim() : "";
}
export function id(value: unknown) {
	const s = str(value);
	return /^[0-9a-f]{24}$/i.test(s) ? s.toLowerCase() : "";
}
export function trusted(url: URL) {
	return url.protocol === "https:" && !url.port && !url.username && !url.password;
}
export function mediaUrl(raw: unknown) {
	const value = str(raw);
	if (!value) return;
	const u = URL.parse(value, HOME);
	if (!u || !/(?:^|\.)xhscdn\.com$/.test(u.hostname)) return;
	if (u.protocol === "http:") u.protocol = "https:";
	if (trusted(u)) return u.href;
}
export async function image(ctx: ExtensionContext, url: string | undefined, signal: AbortSignal) {
	if (!url || signal.aborted) return;
	const r = await ctx.fetchImage(url, { headers: { Referer: `${HOME}/` }, signal });
	if (r.ok && !signal.aborted) return r.ref;
}
export function newSession(ctx: ExtensionContext) {
	const cookies = ctx.createCookieSession();
	const a1 = Xhshow.generateA1();
	for (const [key, value] of Object.entries({ a1, webId: Xhshow.generateWebId(a1) })) {
		cookies.ingest(`${HOME}/`, `${key}=${value}; Domain=xiaohongshu.com; Path=/; Secure`);
	}
	return { cookies, signing: new SessionManager() };
}
type Command =
	| { op: "v1/login/activate" }
	| { op: "v1/login/qrcode/create"; body: { qr_type: 1 } }
	| { op: "v1/login/qrcode/status"; query: { qr_id: string; code: string } }
	| { op: "v2/user/me" }
	| { op: "v1/user/otherinfo"; query: { target_user_id: string } }
	| { op: "v1/search/usersearch"; keyword: string }
	| { op: "v1/user_posted"; query: Record<string, string> }
	| { op: "v1/feed"; body: Row };
export type ReadData = Result<{ data: Row }>;
export function createClient(ctx: ExtensionContext) {
	const signer = new Xhshow();
	const saved = row(ctx.state.get("requests.cooldown"));
	let retryAt = typeof saved.until === "number" ? saved.until : 0;
	let reason =
		saved.reason === "auth.ipRisk" || saved.reason === "auth.verify"
			? saved.reason
			: "request.limited";

	function businessFailure(code: unknown) {
		if (
			(typeof code === "number" && code !== 0) ||
			(typeof code === "string" && code !== "" && code !== "0")
		)
			return fail("unknown", ctx.i18n.t("request.unavailable"), { upstreamCode: code });
		return unavailable();
	}
	const unavailable = () => fail("unavailable", ctx.i18n.t("request.unavailable"));
	const cancelled = () => fail("indeterminate", ctx.i18n.t("request.cancelled"));
	function cooldownMs() {
		return Math.max(0, retryAt - Date.now());
	}
	function cooldown() {
		return retryAt > Date.now() ? fail("rate_limited", ctx.i18n.t(reason)) : undefined;
	}
	async function pause(
		key: "auth.ipRisk" | "auth.verify" | "request.limited",
		upstreamCode?: number | string,
		after = "",
	) {
		const now = Date.now();
		const limit = /^\d+$/.test(after) ? now + Number(after) * 1000 : Date.parse(after);
		retryAt = Math.max(retryAt, now + 60000, Number.isFinite(limit) ? limit : 0);
		reason = key;
		const saved = await ctx.state.set("requests.cooldown", { until: retryAt, reason });
		if (!saved.ok) ctx.logger.warn(ctx.i18n.t("auth.storage"), { code: saved.code });
		return fail("rate_limited", ctx.i18n.t(reason), { upstreamCode });
	}
	async function request(
		session: WebSession,
		cmd: Command,
		signal: AbortSignal,
	): Promise<ReadData> {
		if (signal.aborted) return cancelled();
		const limited = cooldown();
		if (limited) return limited;
		const route = `/api/sns/web/${cmd.op}`;
		const { cookies, signing } = session;
		try {
			const exchange =
				cmd.op === "v1/login/activate" || cmd.op === "v1/login/qrcode/status"
					? createWebSskExchange(new CryptoConfig().SSK_SERVER_PUBLIC_KEY)
					: undefined;
			const key = exchange
				? { client_public_key_base64: exchange.clientPublicKeyBase64 }
				: undefined;
			let body: Row | undefined;
			if (cmd.op === "v1/login/activate") body = key;
			else if (cmd.op === "v1/search/usersearch") {
				body = {
					search_user_request: {
						keyword: cmd.keyword,
						search_id: signer.getSearchId(),
						page: 1,
						page_size: 15,
						biz_type: "web_search_user",
						request_id: signer.getSearchRequestId(),
					},
				};
			} else if ("body" in cmd) body = cmd.body;
			const params = "query" in cmd ? { ...cmd.query, ...key } : undefined;
			const method = body ? "POST" : "GET";
			const url = buildUrl(API + route, params);
			const cookie = cookies.header(url);
			const headers = new Headers(
				signer.signHeaders(method, route, cookie, undefined, params, body, undefined, signing),
			);
			headers.set("Cookie", cookie);
			headers.set("Origin", HOME);
			headers.set("Referer", `${HOME}/`);
			headers.set("Accept", "application/json");
			if (body) headers.set("Content-Type", "application/json;charset=UTF-8");
			const res = await ctx.http.fetch(url, {
				method,
				headers,
				...(body && { body: JSON.stringify(body) }),
				bare: true,
				maxRedirects: 0,
				timeoutMs: 15000,
				maxBodyBytes: 4 * 1024 * 1024,
				signal,
			});
			if (signal.aborted) return cancelled();
			if (!res.ok) return fail(res.code, ctx.i18n.t("request.unavailable"));
			const parsed = res.json();
			const value = parsed.ok ? row(parsed.value) : {};
			const code = typeof value.code === "number" ? value.code : res.status;
			if (
				[412, 418, 429, 461, 471].includes(res.status) ||
				[-13020, -13002, 300012, 461, 471, 429].includes(code)
			) {
				const after = res.headers.get("retry-after")?.trim() ?? "";
				const risk =
					code === 300012 && /ip (?:at risk|is at risk)|ip.{0,8}风险/i.test(str(value.msg));
				return await pause(
					risk
						? "auth.ipRisk"
						: res.status === 429 || code === 429
							? "request.limited"
							: "auth.verify",
					code,
					after,
				);
			}
			if (res.status === 401 || code === -100)
				return fail("unauthorized", ctx.i18n.t("auth.expired"));
			// 用户搜索也会以 1000 表示成功，其他接口仍要求 0。
			const searchSuccess =
				cmd.op === "v1/search/usersearch" && code === 1000 && value.success === true;
			if (!res.isSuccess)
				return fail("unavailable", ctx.i18n.t("request.unavailable"), { upstreamCode: res.status });
			if (value.success === false || (code !== 0 && !searchSuccess))
				return businessFailure(value.code);
			if (!value.data || typeof value.data !== "object" || Array.isArray(value.data))
				return unavailable();
			for (const line of res.headers.getSetCookie()) cookies.ingest(url, line);
			const data = row(value.data);
			if (cmd.op === "v1/search/usersearch" && row(data.result).success === false)
				return businessFailure(row(data.result).code);
			if (exchange) {
				const encrypted = extractEncryptedSsk(value);
				if (encrypted) signing.setWebSsk({ "xhs-pc-web": exchange.acceptEncryptedSsk(encrypted) });
				setSession(
					session,
					cmd.op === "v1/login/activate" ? data.session : row(data.login_info).session,
				);
			}
			return ok({ data });
		} catch {
			return signal.aborted ? cancelled() : unavailable();
		}
	}
	return { request, cancelled, unavailable, cooldown, cooldownMs, pause };
}
export type Query = (cmd: Command, signal: AbortSignal) => Promise<ReadData>;
