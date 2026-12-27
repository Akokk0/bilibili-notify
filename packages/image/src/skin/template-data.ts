import {
	CARD_SKIN_LIMITS,
	type CARD_TEMPLATE_LISTS,
	type CardKind,
	DEFAULT_ARTICLE_MAX_LINES,
	DEFAULT_POST_MAX_LINES,
	formatClock,
	type Post,
	type TemplateListName,
} from "@bilibili-notify/internal";
import { packageText } from "@bilibili-notify/internal/texts";
import type { CardPropsByKind } from "../blocks/frames";
import { splitRichText } from "../rich-text";
import { pictureUrl } from "../templates/picture-url";
import type { PostNodeFormatters } from "../templates/post-node";
import type { RoastCardCreator } from "../templates/roast-card";
import type { CardSource } from "../types";
import { type CardFields, type CardFieldValue, cardFieldsOf } from "./card-fields";

type Lists = {
	[Name in TemplateListName]?: Array<{
		[Key in keyof (typeof CARD_TEMPLATE_LISTS)[Name]["fields"]]?: CardFieldValue;
	}>;
};
export type PostDetails = ReturnType<typeof postDetails>;
export function postDetails(post: Post, { imageUrl, postMaxLines }: PostNodeFormatters) {
	const a = post.attachment;
	const card = a?.kind === "card" ? a : undefined;
	const clip = a?.kind === "video" ? a : undefined;
	const cover = card?.cover ?? clip?.cover;
	const rich = splitRichText(
		post.richText ?? [{ kind: "text", text: post.text }],
		postMaxLines ?? (post.article ? DEFAULT_ARTICLE_MAX_LINES : DEFAULT_POST_MAX_LINES),
		imageUrl,
	);
	const text = rich.segs
		.map((s) => (s.kind === "break" ? "\n" : s.kind === "emojiImage" ? s.alt : s.text))
		.join("");
	return {
		rich,
		post: {
			title: post.article?.title ?? post.title ?? "",
			text,
			notice: post.notice ?? "",
			isLocked: !!post.locked,
			isArticle: !!post.article,
			isTruncated: rich.truncated,
		},
		locked: {
			title: post.locked?.title ?? "",
			hint: post.locked?.hint ?? "",
			icon: post.locked?.icon ? pictureUrl(post.locked.icon, imageUrl) : "",
		},
		attachment: {
			kind: a?.kind ?? "",
			title: card?.title ?? clip?.title ?? "",
			eyebrow: a && a.kind !== "video" ? (a.eyebrow ?? "") : "",
			cover: cover ? pictureUrl(cover, imageUrl) : "",
			button: card?.button?.text ?? "",
			enabled: card?.button?.enabled ?? false,
			state: card?.button ? (card.button.enabled ? "enabled" : "disabled") : "",
			duration: clip?.durationSec === undefined ? "" : formatClock(clip.durationSec),
			subtitle: clip?.subtitle ?? "",
			isGoods: a?.kind === "goods",
			isCard: !!card,
			isVideo: !!clip,
		},
		lists: {
			"attachment.lines": (card?.lines ?? [])
				.slice(0, CARD_SKIN_LIMITS.maxTemplateRows)
				.map((line) => ({ text: line.text, icon: line.icon ? (imageUrl?.(line.icon) ?? "") : "" })),
			"attachment.goods": (a?.kind === "goods" ? a.items : [])
				.slice(0, CARD_SKIN_LIMITS.maxTemplateRows)
				.map((g) => ({
					title: g.name,
					cover: pictureUrl(g.cover, imageUrl),
					price: g.price ?? "",
				})),
		} satisfies Lists,
	};
}

function reportCreator({ name, avatar, color }: RoastCardCreator) {
	return { name, avatar: avatar ?? "", initial: [...name][0] ?? "?", color };
}

export type TemplateData = {
	fields: CardFields;
	lists: Lists;
	rich?: PostDetails["rich"];
	repost?: () => TemplateData;
};
export function templateData(
	kind: CardKind,
	props: CardPropsByKind[CardKind],
	source?: CardSource,
): TemplateData {
	const fields = cardFieldsOf(kind, props, source);
	const lists: Lists = {};
	if (kind === "post") {
		const { node } = props as CardPropsByKind["post"];
		const d = node.details?.();
		Object.assign(fields.post, d?.post, {
			isReposted: !!node.isReposted,
			hasStats: !!node.stats,
			hasAttachment: !!d?.attachment.kind,
		});
		fields.locked = d?.locked ?? {};
		fields.attachment = d?.attachment ?? {};
		Object.assign(lists, d?.lists);
		lists["post.images"] = node.images?.slice(0, CARD_SKIN_LIMITS.maxTemplateImages).map((i) => ({
			src: i.url,
			width: i.width,
			height: i.height,
			animated: !!i.animated,
			tall: !!i.width && !!i.height && i.height > i.width * 2,
		}));
		const original = node.repost;
		return {
			fields,
			lists,
			rich: d?.rich,
			repost: original ? () => templateData("post", { node: original }) : undefined,
		};
	}
	if (kind === "live") {
		fields.live.isOffline = !fields.live.isStreaming && !fields.live.isEnded;
		fields.live.state = fields.live.isStreaming
			? "streaming"
			: fields.live.isEnded
				? "ended"
				: "offline";
	}
	if (kind === "roastSolo") {
		const p = props as CardPropsByKind["roastSolo"];
		fields.creator = reportCreator(p.creator);
		fields.report.verdict = p.verdict;
		fields.report.score = Math.round(p.score);
		lists["report.highlights"] = p.highlights.map(({ label, comment }) => ({ label, comment }));
	}
	if (kind === "roastBoard") {
		const p = props as CardPropsByKind["roastBoard"];
		fields.report.creatorNoun = p.creatorNoun ?? packageText("image.roast.creatorNoun");
		lists["board.awards"] = [p.pigeon, p.diligent].map((creator, i) => ({
			...reportCreator(creator),
			reason: creator.reason,
			isPigeon: i === 0,
			award: i ? "diligent" : "pigeon",
		}));
		lists["board.rows"] = p.roast.map((creator) => ({
			...reportCreator(creator),
			comment: creator.comment,
		}));
		lists["board.scores"] = [...p.scores]
			.sort((a, b) => b.score - a.score)
			.map((creator) => ({ ...reportCreator(creator), score: Math.round(creator.score) }));
	}
	if (kind === "wordcloud") {
		const p = props as CardPropsByKind["wordcloud"];
		fields.cloud = {
			title: p.liveTitle ?? "",
			date: p.dateLabel ?? "",
			duration: p.duration ?? "",
			senders: String(p.senderCount ?? ""),
			messages: String(p.messageCount ?? ""),
		};
		lists["cloud.words"] = p.topWords?.map((word) => ({ word }));
	}
	return { fields, lists };
}
