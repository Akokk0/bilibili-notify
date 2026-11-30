import {
	type ExtensionContext,
	type ExtensionLinkPreview,
	fail,
	ok,
	type Result,
} from "@bilibili-notify/extension";
import type { DouyinClient } from "./client";
import { toPostReport } from "./posts";
import { dict } from "./web";

async function buildPreview(
	ctx: ExtensionContext,
	detail: Record<string, unknown>,
	signal: AbortSignal,
	fetchImages: boolean,
): Promise<Result<ExtensionLinkPreview>> {
	if (signal.aborted) return fail("indeterminate", ctx.i18n.t("error.stopped"));
	const post = await toPostReport(ctx, detail, signal, { fetchImages });
	if (!post.ok) return post;
	if (!post.report.post.creator?.name || signal.aborted) {
		return signal.aborted
			? fail("indeterminate", ctx.i18n.t("error.stopped"))
			: fail("invalid", ctx.i18n.t("api.invalidLink"));
	}
	return ok({
		...post.report,
		post: {
			...post.report.post,
			creator: { ...post.report.post.creator, name: post.report.post.creator.name },
		},
	});
}

export function createLinkResolver(ctx: ExtensionContext, client: DouyinClient) {
	return async (input: string, signal: AbortSignal) => {
		const sessionSignal = client.sessionSignal();
		const resolveSignal = AbortSignal.any([signal, ctx.signal, sessionSignal]);
		const invalid = () => fail("invalid", ctx.i18n.t("api.invalidLink"));
		let url: URL;
		try {
			url = new URL(input);
		} catch {
			return invalid();
		}
		const expanded = await client.expand(url, resolveSignal);
		if (!expanded.ok) return expanded;
		const id = /^\/(?:share\/)?(?:video|note|slides)\/(\d{1,24})\/?$/.exec(
			expanded.url.pathname,
		)?.[1];
		if (!id) return invalid();
		const r = await client.detail(id, resolveSignal);
		if (!r.ok) return r;
		const detail = dict(dict(r.data).aweme_detail);
		if (detail.aweme_id !== id) return invalid();
		const base = await buildPreview(ctx, detail, resolveSignal, false);
		if (!base.ok) return base;
		const { ok: _ok, ...preview } = base;
		return ok({
			...preview,
			prepareForCard: (cardSignal: AbortSignal) =>
				buildPreview(ctx, detail, AbortSignal.any([cardSignal, ctx.signal, sessionSignal]), true),
		});
	};
}
