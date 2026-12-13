import { type ExtensionContext, fail, ok, type Result } from "@bilibili-notify/extension";
import { trusted } from "./client";

const main = new Set(["www.xiaohongshu.com", "xiaohongshu.com"]);
const short = new Set(["xhslink.com", "www.xhslink.com", "xhslink.cn", "www.xhslink.cn"]);

// Shorteners are public. Never send an account cookie or let the HTTP client follow a redirect.
export async function expand(
	ctx: ExtensionContext,
	input: string,
	signal: AbortSignal,
): Promise<Result<{ url: URL }>> {
	const invalid = () => fail("invalid", ctx.i18n.t("link.invalid"));
	const link = /https?:\/\/[^\s，。！？、；）】<>"'【]+/i.exec(input)?.[0];
	if (!link || link.length > 4096) return invalid();
	let url = URL.parse(link);
	const visited = new Set<string>();
	while (url) {
		if (signal.aborted) return fail("indeterminate", ctx.i18n.t("request.cancelled"));
		if (url.protocol === "http:") url.protocol = "https:";
		if (!trusted(url)) return invalid();
		if (main.has(url.hostname)) return ok({ url });
		if (!short.has(url.hostname) || visited.has(url.href) || visited.size >= 4) return invalid();
		visited.add(url.href);
		const response = await ctx.http.fetch(url, {
			bare: true,
			maxRedirects: 0,
			maxBodyBytes: 256 * 1024,
			timeoutMs: 8000,
			signal,
		});
		if (!response.ok) return fail(response.code, ctx.i18n.t("request.unavailable"));
		if (response.status === 429)
			return fail("rate_limited", ctx.i18n.t("request.limited"), { upstreamCode: response.status });
		if (response.status >= 500)
			return fail("unavailable", ctx.i18n.t("request.unavailable"), {
				upstreamCode: response.status,
			});
		const location = response.headers.get("location");
		if (!location || ![301, 302, 303, 307, 308].includes(response.status)) return invalid();
		url = URL.parse(location, url);
	}
	return invalid();
}
export function count(raw: unknown): number | undefined {
	if (typeof raw === "number") return Number.isSafeInteger(raw) && raw >= 0 ? raw : undefined;
	if (typeof raw !== "string") return;
	const m = /^(\d+(?:\.\d+)?)(万|亿)?$/.exec(raw.trim());
	if (!m) return;
	const value = Number(m[1]) * (m[2] === "万" ? 10000 : m[2] === "亿" ? 100000000 : 1);
	if (Number.isSafeInteger(value)) return value;
}
