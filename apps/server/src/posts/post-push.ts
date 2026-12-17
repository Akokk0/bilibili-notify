/**
 * 作品推送的平台中立片段:一次作品推送里的锚点与它装的消息段。装配(`deliver-post.ts`)产出它们,
 * 宿主把它们交给推送层(`boundPostPush`)。
 */

import {
	assembleMessageGroups,
	isBlockVisible,
	type PostEvent,
	type ExtraKey,
	type PostFilterReason,
	type PostImage,
	type PushMessageRole,
} from "@bilibili-notify/internal";
import { t } from "../i18n/index.js";
import { renderTemplate } from "../util/render-template.js";
import type { PostSettings } from "./post-settings.js";
import { postNounsOf } from "./post-text.js";

/**
 * 一条被过滤挡下的作品,交给宿主留痕(推送历史里的一行 `filtered`,ADR-0021 决策 34 的 🔗)。它不是推送:
 * 不出卡、不调 AI、不往外发任何东西,所以不走推送口,走装配依赖里的 `recordFiltered`。
 */
export interface FilteredPost {
	subscriptionId: string;
	/** 被哪一类规则挡下的。 */
	filteredBy: PostFilterReason;
	/** 这条作品的整条文字:`postText(post, "plain")`,过滤看的就是这一份。没截过,摘要由宿主截。 */
	text: string;
	/** 原帖地址。 */
	url: string;
}

/** 渲染好的图片缓冲（无 mime/扩展信息时默认 image/jpeg）。 */
interface PushImagePart {
	kind: "image";
	buffer: Buffer;
	mime: string;
}

/** 文本片段。 */
interface PushTextPart {
	kind: "text";
	text: string;
}

/** 用于「专题」转发图集等需要折叠成 forward message 的多段图片。 */
interface PushImageGroup {
	kind: "image-group";
	mergeForward: boolean;
	/** 图集单图(url + 可选 B站原始尺寸,透传给需要尺寸的平台如 QQ 原生 markdown)。 */
	images: PostImage[];
}

export type PushSegment = PushImagePart | PushTextPart | PushImageGroup;

/**
 * 一次作品推送里的一个锚点 —— 推送层 `PushAnchor` 在作品装配这一侧的样子:本体(主卡,可能按消息
 * 版式分成几条),或一个附加项(图集)。锚点按先后发;附加项永不带 @全体,所以一条图文动态
 * 不会在主卡和图集各 @ 一次。
 */
export interface PostPushAnchor {
	narration?: { text: string; withoutText: PushSegment[][] };
	/** 本体(`main`)还是附加项(`extra`)。 */
	role: PushMessageRole;
	/** 附加项的键:给了按那张三态表筛目标;不给(图集)发给路由里所有启用的目标。只对 `extra` 有意义。 */
	extra?: ExtraKey;
	/**
	 * 这个锚点的消息,只收一串:一条消息就是单元素,几条是分条序列(同一目标顺序发、一条失败
	 * 中止该目标这个锚点里的后续条)。也可以是一个「等会儿给」的约定;最后为空就跳过。
	 */
	messages: PushSegment[][] | Promise<PushSegment[][] | undefined>;
	/**
	 * 同一个锚点的 AI 写的那一份(ADR-0032 决策 2),形状同 `messages`。只有本体会带:`messages` 是模板版,
	 * 推送层按目标在两份里挑。没有就是没做 AI 版,所有目标用 `messages`。
	 */
	aiMessages?: PushSegment[][] | Promise<PushSegment[][] | undefined>;
}

/** 只组装一次。模板版、AI 版与朗读去正文版共用同一份布局，由推送层按目标挑选。 */
export function assemblePostPush(
	event: PostEvent,
	settings: PostSettings,
	card: Buffer | undefined,
	aiComment: string | undefined,
): PostPushAnchor[] {
	const layout = settings.messageLayout;
	const template = event.post.video !== undefined ? settings.videoTemplate : settings.template;
	const text = isBlockVisible(layout, "text")
		? renderTemplate(template, {
				name: event.post.creator.name,
				postNoun: postNounsOf(event, {
					creatorNoun: t("nouns.creator"),
					postNoun: t("nouns.post"),
					sources: t("nouns.sources"),
				}).postNoun,
			})
		: "";
	const groups = (body: string) =>
		assembleMessageGroups(layout, { card, text: body, link: event.url });
	const messages = groups(text);
	const anchors: PostPushAnchor[] = [];
	if (messages.length > 0) {
		const main: PostPushAnchor = { role: "main", messages };
		if (aiComment) {
			main.aiMessages = groups(aiComment);
			main.narration = { text: aiComment, withoutText: groups("") };
		}
		anchors.push(main);
	}
	if (!settings.imageGroup.enabled) return anchors;
	// 图集:从外层 `post.images` 推出来,只有带公网网址的图进(只有图库引用的,适配器没有链接可给)。
	// 元素只取 url / 宽 / 高三格(宽高透传给需要原始尺寸的平台,如 QQ 原生 markdown 多图)。
	const gallery: PostImage[] = [];
	for (const img of event.post.images ?? []) {
		if (img.url) gallery.push({ url: img.url, width: img.width, height: img.height });
	}
	if (gallery.length > 0) {
		// 单张图永远不走合并转发(1 张图包成「聊天记录」卡片无意义)。
		const mergeForward = settings.imageGroup.mergeForward && gallery.length > 1;
		// 图集是主卡的**附属物**:附加项锚点永不带 @全体,在推送层的后台发。它走 forward/NapCat
		// 长消息通道(不稳),发不出只记在那个目标的历史里,不往这边抛。
		anchors.push({
			role: "extra",
			messages: [[{ kind: "image-group", mergeForward, images: gallery }]],
		});
	}
	return anchors;
}
