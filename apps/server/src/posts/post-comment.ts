import {
	type CommentaryCallOverride,
	type CommentaryProvider,
	type CreatorCommentFields,
	type CreatorMemoryOpExecutor,
	type CreatorMemoryOperation,
	formatPostCommentInput,
	PROMPT_NEUTRAL_NOUNS,
} from "@bilibili-notify/ai";
import type { CreatorMemoryItemView, CreatorRecentCommentView } from "@bilibili-notify/contract";
import {
	fail,
	type Identity,
	type ImageRef,
	isBlockVisible,
	type Logger,
	type PostImage,
	type Result,
} from "@bilibili-notify/internal";
import { logText } from "../i18n/index.js";
import { bytesDataUrl } from "../images/image-data-url.js";
import { errorMessageOf } from "../util/error-message.js";
import type { PostDelivery } from "./deliver-post.js";
import { postNounsOf, postText, postTitleOf } from "./post-text.js";

interface CreatorMemorySnapshot {
	memories: readonly CreatorMemoryItemView[];
	recentComments: readonly CreatorRecentCommentView[];
}

export interface PostCommentDeps {
	logger: Logger;
	/** AI 会热换，准备点评时现取。 */
	ai(): CommentaryProvider | undefined;
	/** 图库引用 → 字节(AI 看只有引用的图用);图不在了回 `undefined`。 */
	readImage(ref: ImageRef): Promise<{ bytes: Uint8Array; mime: string } | undefined>;
	readCreatorMemory?(identity: Identity): Promise<CreatorMemorySnapshot>;
	recordPostComment?(
		identity: Identity,
		entry: { postId: string; postSummary: string; comment: string; url: string },
	): Promise<void>;
	applyCreatorMemoryOp?(
		identity: Identity,
		op: CreatorMemoryOperation,
	): Promise<Result<{ message: string }>>;
}

/** AI 点评最多看几张图(决策 71:拓展作品与 B 站同一个数)。 */
const POST_COMMENT_IMAGES_MAX = 4;

/**
 * 交给 AI 看的图,只有图库引用的那种单张多大就跳过(决策 71)。网址是服务商自己去拉,data URL 却要整张塞进请求体。
 *
 * 取 3 MiB(原始字节;编成 data URL 约 4 MiB):常见服务商对单张 base64 图的上限是 5 MB 上下
 * (Anthropic、智谱都是这个数),Gemini 内联数据整条请求 20 MB —— 四张都顶格时约 16 MiB,两头都放得下。
 * 抖音 CDN 的图多是几百 KB 的 webp,正常的作品碰不到这条线;碰到的多半是原图直出的大图,少看一张
 * 胜过整条点评被服务商 413 掉。
 */
const POST_COMMENT_IMAGE_MAX_BYTES = 3 * 1024 * 1024;

/** 只为可见的正文生成点评。没有素材、点评为空或调用失败都由推送层使用模板。 */
export async function commentOnPost(
	delivery: PostDelivery,
	deps: PostCommentDeps,
): Promise<string | undefined> {
	const { event, settings, logContext, isActive } = delivery;
	const { post } = event;
	const { logger } = deps;
	if (!settings.aiEnabled || !isBlockVisible(settings.messageLayout, "text")) return;
	const ai = deps.ai();
	if (!ai) return;
	const commentText = postText(post, "prompt");
	if (!commentText) {
		logger.debug(logText("log.posts.commentNoText"), {
			event: "post.comment_no_text",
			...logContext,
		});
		return;
	}

	const imageUrls = await commentImagesOf(delivery, deps);
	if (!isActive()) return;
	let memorySnapshot: CreatorMemorySnapshot | undefined;
	if (settings.aiMemoryEnabled && deps.readCreatorMemory) {
		memorySnapshot = await readMemory(delivery, deps);
		if (!isActive()) return;
	}
	let memoryOpsApplied = 0;
	const onCreatorMemoryOp: CreatorMemoryOpExecutor | undefined =
		settings.aiMemoryEnabled && deps.applyCreatorMemoryOp
			? async (op) => {
					if (!isActive()) return fail("unavailable", "post delivery cancelled");
					try {
						const res = await deps.applyCreatorMemoryOp?.(event.identity, op);
						if (!res) return fail("unavailable", "creator memory unavailable");
						if (res.ok) memoryOpsApplied += 1;
						return res;
					} catch (err) {
						logger.warn(
							logText("log.posts.memoryExtractFailed"),
							{ event: "post.memory_extract_failed", ...logContext },
							err,
						);
						return fail("unavailable", errorMessageOf(err));
					}
				}
			: undefined;
	const commentOverride = mergeCommentOverride(
		settings.aiOverride,
		post.creator.name,
		memorySnapshot,
		settings.aiWebSearch,
		onCreatorMemoryOp,
	);
	logger.debug(logText("log.posts.commentStarted"), {
		event: "post.comment_started",
		...logContext,
		textLength: commentText.length,
		imageCount: imageUrls.length,
		hasOverride: Boolean(commentOverride),
	});
	try {
		const prompt = formatPostCommentInput({
			creatorName: post.creator.name,
			postNoun: postNounsOf(event, PROMPT_NEUTRAL_NOUNS).postNoun,
			isVideo: Boolean(post.video),
			isRepost: Boolean(post.repost),
			title: postTitleOf(post),
			body: post.text,
			videoTitle: post.video?.title,
			repostAuthor: post.repost?.creator.name,
			repostContent: post.repost ? postText(post.repost, "plain").replaceAll("\n", " ") : undefined,
			imageCount: imageUrls.length,
		});
		const aiComment = await ai.comment(prompt, "post", imageUrls, commentOverride, [
			event.identity.sourceKey,
		]);
		logger.debug(logText("log.posts.commentCompleted"), {
			event: "post.comment_completed",
			...logContext,
			textLength: aiComment?.length ?? 0,
		});
		// 点评回来是空串 / 只有空白等于 AI 没写出来:当没有 AI 版,所有目标用模板(不推一条空文字)。
		if (aiComment !== undefined && aiComment.trim() === "") {
			logger.warn(logText("log.posts.commentEmpty"), {
				event: "post.comment_empty",
				...logContext,
			});
			return;
		}
		if (aiComment && settings.aiMemoryEnabled && isActive()) {
			await rememberComment(delivery, deps, commentText, aiComment, memoryOpsApplied);
		}
		return aiComment;
	} catch (e) {
		logger.error(
			logText("log.posts.commentFailed"),
			{ event: "post.comment_failed", ...logContext },
			e,
		);
	}
}

async function readMemory(
	{ event, logContext }: PostDelivery,
	deps: PostCommentDeps,
): Promise<CreatorMemorySnapshot | undefined> {
	try {
		return await deps.readCreatorMemory?.(event.identity);
	} catch (e) {
		deps.logger.warn(
			logText("log.posts.memoryReadFailed"),
			{ event: "post.memory_read_failed", ...logContext },
			e,
		);
	}
}

async function rememberComment(
	{ event, logContext }: PostDelivery,
	deps: PostCommentDeps,
	commentText: string,
	aiComment: string,
	memoryOpsApplied: number,
): Promise<void> {
	const { logger } = deps;
	if (deps.recordPostComment) {
		try {
			await deps.recordPostComment(event.identity, {
				postId: event.postId,
				postSummary: summarizePostForMemory(commentText),
				comment: aiComment,
				url: event.url,
			});
		} catch (e) {
			logger.warn(
				logText("log.posts.memoryWriteFailed"),
				{ event: "post.memory_write_failed", ...logContext },
				e,
			);
		}
	}
	if (memoryOpsApplied > 0) {
		logger.debug(logText("log.posts.memoryExtracted"), {
			event: "post.memory_extracted",
			...logContext,
			applied: memoryOpsApplied,
		});
	}
}

/**
 * AI 看的图(决策 71):候选按 配图 → 文章配图 → 视频封面(只看最外层)。有公网网址的给网址(服务商自己去拉,
 * 与 B 站从前给的是同一批地址);只有图库引用的读出字节、不超过 {@link POST_COMMENT_IMAGE_MAX_BYTES} 才编成
 * data URL,太大或已不在图库的跳过、让后面的顶上;凑够 {@link POST_COMMENT_IMAGES_MAX} 张就停。
 */
async function commentImagesOf(
	{ event: { post }, isActive }: PostDelivery,
	deps: PostCommentDeps,
): Promise<string[]> {
	const candidates: PostImage[] = [
		...(post.images ?? []),
		...(post.article?.images ?? []),
		...(post.video ? [post.video.cover] : []),
	];
	const urls: string[] = [];
	for (const image of candidates) {
		if (urls.length >= POST_COMMENT_IMAGES_MAX) break;
		// 经 as-cast 进来的字段运行时可能是对象:`typeof === string` 守卫,杜绝对象被当网址喂给多模态 AI。
		if (typeof image.url === "string" && image.url) {
			urls.push(image.url);
			continue;
		}
		if (image.ref === undefined) continue;
		let found;
		try {
			found = await deps.readImage(image.ref);
		} catch (e) {
			deps.logger.debug(
				logText("log.posts.commentImageReadFailed"),
				{ event: "post.comment_image_read_failed", imageRef: image.ref },
				e,
			);
		}
		if (!isActive()) break;
		if (found && found.bytes.byteLength <= POST_COMMENT_IMAGE_MAX_BYTES) {
			urls.push(bytesDataUrl(found.mime, found.bytes));
		}
	}
	return urls;
}

const POST_MEMORY_SUMMARY_MAX_CHARS = 200;

function summarizePostForMemory(commentText: string): string {
	const collapsed = commentText.trim().replace(/\s+/g, " ");
	return collapsed.length > POST_MEMORY_SUMMARY_MAX_CHARS
		? `${collapsed.slice(0, POST_MEMORY_SUMMARY_MAX_CHARS - 1)}…`
		: collapsed;
}

function mergeCommentOverride(
	base: CommentaryCallOverride | undefined,
	creatorName: string,
	snapshot: CreatorMemorySnapshot | undefined,
	webSearch: boolean,
	onCreatorMemoryOp?: CreatorMemoryOpExecutor,
): CommentaryCallOverride | undefined {
	const prompt = base?.creatorContext?.prompt;
	const memories =
		snapshot && snapshot.memories.length > 0
			? snapshot.memories.map((m) => ({ id: m.id, content: m.content, source: m.source }))
			: undefined;
	const recentComments =
		snapshot && snapshot.recentComments.length > 0
			? snapshot.recentComments.map((c) => ({
					postSummary: c.postSummary,
					comment: c.comment,
					createdAt: c.createdAt,
				}))
			: undefined;

	const creatorContext: CreatorCommentFields | undefined =
		prompt || memories || recentComments || onCreatorMemoryOp
			? {
					...(onCreatorMemoryOp ? { creatorName } : {}),
					...(prompt ? { prompt } : {}),
					...(memories ? { memories } : {}),
					...(recentComments ? { recentComments } : {}),
				}
			: undefined;

	if (!base && !creatorContext && !webSearch && !onCreatorMemoryOp) return undefined;
	const merged: CommentaryCallOverride = {
		...base,
		...(creatorContext ? { creatorContext } : {}),
		...(webSearch ? { webSearch: true } : {}),
		...(onCreatorMemoryOp ? { onCreatorMemoryOp } : {}),
	};
	return Object.keys(merged).length > 0 ? merged : undefined;
}
