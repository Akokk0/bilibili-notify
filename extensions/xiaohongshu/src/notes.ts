import {
	type ExtensionContext,
	type ExtensionLinkPreview,
	type ExtensionRichText,
	fail,
	ok,
	type Result,
} from "@bilibili-notify/extension";
import type { Account } from "./account";
import { id, image, mediaUrl, type Row, row, str } from "./client";
import { count, expand } from "./share";

export type Entry = { noteId: string; token: string; source: string; author?: string };
export type Note = { entry: Entry; card: Row; time: number; name: string };

function bodyOf(raw: string) {
	const richText: ExtensionRichText = [];
	let start = 0;
	for (const match of raw.matchAll(/#([^#\r\n]{1,64}?)\[话题\]#/gu)) {
		const topic = match[1];
		if (!topic?.trim()) continue;
		if (match.index > start) richText.push({ kind: "text", text: raw.slice(start, match.index) });
		richText.push({ kind: "topic", name: topic, text: `#${topic}` });
		start = match.index + match[0].length;
	}
	if (!start) return { text: raw };
	if (start < raw.length) richText.push({ kind: "text", text: raw.slice(start) });
	return { text: richText.map((v) => v.text).join(""), richText };
}
function pictures(card: Row) {
	if (!Array.isArray(card.image_list)) return [];
	return card.image_list
		.slice(0, 30)
		.map(row)
		.flatMap((pic) => {
			const variants = Array.isArray(pic.info_list) ? pic.info_list.map(row) : [];
			const url =
				mediaUrl(pic.url_default) ??
				mediaUrl(variants.find((v) => v.image_scene === "WB_DFT")?.url) ??
				mediaUrl(pic.url) ??
				mediaUrl(variants[0]?.url);
			return url ? [url] : [];
		});
}
function counts(info: Row) {
	const stats: NonNullable<ExtensionLinkPreview["post"]["stats"]> = {};
	for (const [key, field] of [
		["likes", "liked_count"],
		["shares", "share_count"],
		["comments", "comment_count"],
		["saves", "collected_count"],
	] as const) {
		const value = count(info[field]);
		if (value !== undefined) stats[key] = value;
	}
	return Object.keys(stats).length ? { stats } : {};
}
export function timestamp(raw: unknown) {
	if (typeof raw !== "number" && !(typeof raw === "string" && /^\d+$/.test(raw))) return;
	const n = Number(raw);
	const ms = n < 1e11 ? n * 1000 : n;
	if (Number.isSafeInteger(ms) && ms > 0 && ms <= Date.now() + 300000) return ms;
}
export async function readNote(
	ctx: ExtensionContext,
	account: Account,
	entry: Entry,
	signal: AbortSignal,
): Promise<Result<{ note: Note }>> {
	const { noteId, token, source, author } = entry;
	const r = await account.query(
		{
			op: "v1/feed",
			body: {
				source_note_id: noteId,
				image_formats: ["jpg", "webp", "avif"],
				extra: { need_body_topic: "1" },
				xsec_token: token,
				xsec_source: source,
			},
		},
		signal,
	);
	if (!r.ok) return r;
	const first = row(Array.isArray(r.data.items) ? r.data.items[0] : undefined);
	const card = row(first.note_card);
	const user = row(card.user);
	const name = str(user.nickname);
	const uid = id(user.user_id);
	const time = timestamp(card.time);
	if (
		!time ||
		!uid ||
		!name ||
		(author && uid !== author) ||
		id(card.note_id ?? first.id) !== noteId ||
		(first.id !== undefined && id(first.id) !== noteId) ||
		(card.type !== "normal" && card.type !== "video") ||
		(!str(card.title) && !str(card.desc) && !pictures(card).length)
	) {
		return fail("unavailable", ctx.i18n.t("note.incomplete"));
	}
	return ok({ note: { entry, card, time, name } });
}
export async function renderNote(
	ctx: ExtensionContext,
	note: Note,
	signal: AbortSignal,
	withImages: boolean,
): Promise<Result<ExtensionLinkPreview>> {
	const stopped = () => fail("indeterminate", ctx.i18n.t("request.cancelled"));
	if (signal.aborted) return stopped();
	const {
		entry: { noteId },
		card,
		time,
		name,
	} = note;
	const title = str(card.title);
	const creator: ExtensionLinkPreview["post"]["creator"] = { name };
	if (withImages) {
		const avatar = await image(ctx, mediaUrl(row(card.user).avatar), signal);
		if (avatar) creator.avatar = avatar;
	}
	const post: ExtensionLinkPreview["post"] = {
		creator,
		publishedAt: new Date(time).toISOString(),
		...bodyOf(str(card.desc)),
		...counts(row(card.interact_info)),
	};
	const urls = pictures(card);
	if (card.type === "video") {
		const duration = count(row(row(row(card.video).media).video).duration);
		const cover = withImages ? await image(ctx, urls[0], signal) : undefined;
		post.video = {
			...(title && { title }),
			...(duration !== undefined && { durationSec: duration }),
			...(cover && { cover }),
		};
	} else {
		if (title) post.title = title;
		if (withImages) {
			const images = [];
			for (let i = 0; i < urls.length && !signal.aborted; i += 3) {
				const batch = await Promise.all(urls.slice(i, i + 3).map((url) => image(ctx, url, signal)));
				for (const ref of batch) if (ref) images.push(ref);
			}
			if (images.length) post.images = images;
		}
	}
	if (signal.aborted) return stopped();
	if (withImages && !post.title && !post.text && !post.video && !post.images)
		return fail("unavailable", ctx.i18n.t("note.incomplete"));
	return ok({ postId: noteId, url: `https://www.xiaohongshu.com/explore/${noteId}`, post });
}

export function links(ctx: ExtensionContext, account: Account) {
	return async (input: string, caller: AbortSignal) => {
		const session = account.signal();
		const signal = AbortSignal.any([caller, session]);
		const res = await expand(ctx, input, signal);
		if (!res.ok) return res;
		const { pathname, searchParams } = res.url;
		const match =
			/^\/(?:explore|discovery\/item|user\/profile\/([a-f0-9]{24}))\/([a-f0-9]{24})\/?$/i.exec(
				pathname,
			);
		const noteId = id(match?.[2]);
		const author = id(match?.[1]);
		const token = searchParams.get("xsec_token") ?? "";
		const source = searchParams.get("xsec_source") ?? "pc_share";
		if (!noteId || token.length > 2048 || !/^[\w-]{0,64}$/.test(source))
			return fail("invalid", ctx.i18n.t("link.invalid"));
		const data = await readNote(
			ctx,
			account,
			{ noteId, token, source, ...(author && { author }) },
			signal,
		);
		if (!data.ok) return data;
		const base = await renderNote(ctx, data.note, signal, false);
		if (!base.ok) return base;
		const { ok: _ok, ...preview } = base;
		return ok({
			...preview,
			prepareForCard: (card: AbortSignal) =>
				renderNote(ctx, data.note, AbortSignal.any([session, card]), true),
		});
	};
}
