import { logText, t as serverText } from "../i18n/index.js";
/**
 * **作品装配**(ADR-0019 决策 66):一条作品进了核心之后的那一段 —— 现折这条订阅的设置 → 过滤(挡下的留痕)→
 * 出卡 → AI 点评 → 回问订阅还在不在 → 套模板 → 按版式装配 → 推送 → 图集。B 站动态与拓展作品共用这一份:
 * 两条流水线各记一份顺序的话,B 站那条以后加了什么,拓展那条会悄悄漏掉。
 *
 * 它**不认 uid、不读任何平台的原始数据**:来源只交一份中立的 `PostEvent`(图已是图库引用,来源交出之前就抓好 / 写好),
 * 核心入口(`PostQueue`,`post-queue.ts`)按订阅排队后调到这里。来源只负责生产 —— 过滤、出卡、点评、推送、图集、
 * 失败了怎么办,都是核心的事:发送抛错在这里往外抛,由入口接住、记日志、不重试(ADR-0019 决策 77;
 * 推送层发送失败本来就收成结果、记进历史,不会抛,抛的只是调用方写错这类意外)。
 */

import {
	type CommentaryCallOverride,
	type CommentaryProvider,
	type CreatorCommentFields,
	type CreatorMemoryOpExecutor,
	type CreatorMemoryOperation,
	formatPostCommentInput,
	PROMPT_NEUTRAL_NOUNS,
} from "@bilibili-notify/ai";
import {
	type CreatorMemoryItemView,
	type CreatorRecentCommentView,
	type SourceNouns,
	sourceNounsOf,
} from "@bilibili-notify/contract";
import type { CardSkinChoice, ImageRenderer } from "@bilibili-notify/image";
import {
	assembleMessageGroups,
	fail,
	type Identity,
	type ImageRef,
	isBlockVisible,
	type Logger,
	type MessageKindLayout,
	type MessagePartType,
	type Post,
	type PostEvent,
	PostFilterReason,
	type PostImage,
	type Result,
} from "@bilibili-notify/internal";
import { t } from "../i18n/index.js";
import { bytesDataUrl } from "../images/image-data-url.js";
import { errorMessageOf } from "../util/error-message.js";
import { renderTemplate } from "../util/render-template.js";
import { filterPost, type PostFilterRules } from "./post-filter";
import type { FilteredPost, PostPushAnchor, PushSegment } from "./post-push";
import { postText, postTitleOf } from "./post-text";

/** AI 点评最多看几张图(决策 71:拓展作品与 B 站同一个数)。 */
export const POST_COMMENT_IMAGES_MAX = 4;

/**
 * 交给 AI 看的图,只有图库引用的那种单张多大就跳过(决策 71)。网址是服务商自己去拉,data URL 却要整张塞进请求体。
 *
 * 取 3 MiB(原始字节;编成 data URL 约 4 MiB):常见服务商对单张 base64 图的上限是 5 MB 上下
 * (Anthropic、智谱都是这个数),Gemini 内联数据整条请求 20 MB —— 四张都顶格时约 16 MiB,两头都放得下。
 * 抖音 CDN 的图多是几百 KB 的 webp,正常的作品碰不到这条线;碰到的多半是原图直出的大图,少看一张
 * 胜过整条点评被服务商 413 掉。
 */
export const POST_COMMENT_IMAGE_MAX_BYTES = 3 * 1024 * 1024;

/**
 * 这条订阅**折好的**作品设置(订阅覆盖与全局已折成一层,每条作品现折)。
 * 模板、图集、出图、AI 各格都是定值:全局那几格的兜底在折的那一头做完,这里不再有「留空继承」。
 *
 * 皮肤两格来自 {@link CardSkinChoice}:`cardSkin` 是这条订阅生效的卡片皮肤 id(ADR-0014),undefined =
 * 内置默认皮肤;`cardSkinKnobs` 是这条订阅自己那层**皮肤旋钮覆盖**,按皮肤 id 分(ADR-0014 决策 17 的 🔗)。
 * 旋钮不折全局值:渲染器出图时与它 config 里的全局那份逐枚合并,所以快照不会把全局冻住。
 */
export interface PostSettings extends CardSkinChoice {
	/** 过滤规则(折好的 `ContentFilters`，同步 8 格 + 可选 Jev 语义过滤两格)。 */
	filter: PostFilterRules & {
		semanticEnabled?: boolean;
		semanticRules?: readonly string[];
	};
	/** 消息版式的作品切片(块顺序 / 显隐 / 分条符 + 分隔符):文本模板以 url='' 渲染,链接独立成部件。 */
	messageLayout: MessageKindLayout;
	/** 是否出图片卡片。`false` 时不调渲染器,推送降级为纯文字。 */
	cardEnabled: boolean;
	/** 作品卡片正文最大行数：`0` = 不限制，正整数 = 自定义上限，缺省 = 出厂默认。 */
	postMaxLines?: number;
	/**
	 * 要不要生成 AI 点评。`false` 时不调 `CommentaryProvider.comment()`,推送只用模板文字。
	 * 折好的结果:AI 总开关开着,且「写正文」(`ai.writing.post`)默认开、或某个现存目标的例外开
	 * (ADR-0032:没有任何目标会用到点评就不花这次调用)。
	 */
	aiEnabled: boolean;
	/** 这位创作者是否开启记忆与近期点评参考（已折完全局 + 单订阅覆盖）。 */
	aiMemoryEnabled?: boolean;
	/** 点评时允不允许联网搜索:搜索按次付费,自动路径必须主人亲手点亮;装配只把它翻成 override.webSearch。 */
	aiWebSearch: boolean;
	/** Per-UP AI 覆盖;undefined 时用生成器的全局配置。 */
	aiOverride?: CommentaryCallOverride;
	/** 非视频作品的推送文本模板,变量 `{name}` `{postNoun}`;链接是版式的独立部件,不是模板变量。 */
	template: string;
	/** 视频作品的推送文本模板,变量同上。 */
	videoTemplate: string;
	/**
	 * 图集推送。enabled=false 时不附图集;mergeForward=true 时多图走合并转发(单图永远不走:一张图包成
	 * 「聊天记录」卡片没有意义)。
	 */
	imageGroup: { enabled: boolean; mergeForward: boolean };
}

/**
 * 出图连续失败的计数:连着失败只提醒主人一次,出图恢复后复位、下一串失败再提醒。
 *
 * 一个小对象(决策 66):B 站与拓展用的是同一个渲染器,两条路共用一份才不会同一次故障各提醒一遍。
 */
export interface CardFailureTracker {
	/** 连着失败了几次;0 = 上一次出卡是好的。 */
	readonly streak: number;
	/** 这一串失败已经提醒过主人了(告警发射出去就算)。 */
	readonly notified: boolean;
	/** 记一次失败,回记完之后连着失败的次数。 */
	recordFailure(): number;
	/**
	 * 领这一串的提醒 —— **发之前**领:还没提醒过、也没有别的提醒在路上,才给一张凭据,否则回 null
	 * (别发)。几条订阅各自并行出卡,「先看没提醒过、发完再记」的话,同一次故障并发的几条失败都
	 * 看见「没提醒过」,各发一遍。发完拿凭据报结果,见 {@link CardFailureNotice}。
	 */
	claimNotice(): CardFailureNotice | null;
	/** 记一次成功、复位,回复位前连着失败的次数(> 0 = 刚恢复)。 */
	recordSuccess(): number;
}

/** 领到的那一次提醒。 */
interface CardFailureNotice {
	/**
	 * 报结果:发出去了 → 这一串算提醒过;发射同步抛了 → 放回去,下一次失败再领。出图恢复时
	 * (`recordSuccess` 复位过)这张凭据作废、报什么都不算 —— 记到下一串头上的话,下一串失败就一声不吭了。
	 */
	settle(delivered: boolean): void;
}

export function createCardFailureTracker(): CardFailureTracker {
	let streak = 0;
	let notified = false;
	// 在路上的那一次提醒;复位时丢掉,晚到的 settle 认不出自己就不算数。
	let pending: CardFailureNotice | null = null;
	return {
		get streak() {
			return streak;
		},
		get notified() {
			return notified;
		},
		recordFailure: () => {
			streak++;
			return streak;
		},
		claimNotice: () => {
			if (notified || pending) return null;
			const notice: CardFailureNotice = {
				settle: (delivered) => {
					if (pending !== notice) return;
					pending = null;
					if (delivered) notified = true;
				},
			};
			pending = notice;
			return notice;
		},
		recordSuccess: () => {
			const before = streak;
			streak = 0;
			notified = false;
			pending = null;
			return before;
		},
	};
}

/** 装配用到的协作者。渲染器 / AI 缺失时降级(纯文字 / 不点评);它们会被热换,所以是每次现取的读口。 */
export interface DeliverPostDeps {
	logger: Logger;
	/**
	 * 这条订阅此刻折好的作品设置;不该推(订阅不在 / 停用 / 作品开关关着 / 来源没在跑)回 `undefined`。
	 * **每次现折**:装配里问两次(开头与回问),入口也问一次。
	 */
	settings(subscriptionId: string): PostSettings | undefined;
	/** 渲染器会被热换:**每次现取**(读外层变量的闭包),别按值传。 */
	image(): ImageRenderer | undefined;
	/** AI 同上,每次现取。 */
	ai(): CommentaryProvider | undefined;
	/** 出图连续失败的计数;两条路传同一份。 */
	cardFailures: CardFailureTracker;
	/** 订阅资料里的头像引用,出卡那一刻现读(作品自己没带头像时用它)。 */
	avatar(subscriptionId: string): ImageRef | undefined;
	/** 图库引用 → 字节(AI 看只有引用的图用);图不在了回 `undefined`。 */
	readImage(ref: ImageRef): Promise<{ bytes: Uint8Array; mime: string } | undefined>;
	/**
	 * 绑到一条订阅上的推送口:一条作品只调一次,主卡(本体)与图集(附加项)是同一次推送的锚点,历史落同一行。
	 * 本体发完时返回;图集在推送层的后台接着发,发不出也不往这边抛。
	 */
	push(subscriptionId: string, anchors: PostPushAnchor[]): Promise<void>;
	/** 被过滤的作品在推送历史里留一行(只留痕,不是推送)。同步调、不等它;抛错只记 warn。 */
	recordFiltered(filtered: FilteredPost): void;
	/**
	 * 异步语义过滤（TypeSafe Jev）。仅在同步 `filterPost` 放行且启用语义过滤、规则非空时调用。
	 * 报错或超时一律降级放行（fail-open），不阻塞正常推送。
	 */
	semanticFilter?(
		text: string,
		rules: readonly string[],
	): Promise<Result<{ blocked: boolean; matchedRule?: string; score?: number }>>;
	/**
	 * 出图失败、这一串还没提醒过时发一次推送链路错误(`pipeline-error`):经主人私聊的限流通知器私聊一条,
	 * 同时点亮告警面板。同步;抛错 = 没发出去,下次失败再提醒。
	 */
	emitPipelineError(message: string): void;
	readCreatorMemory?(identity: Identity): Promise<{
		memories: readonly CreatorMemoryItemView[];
		recentComments: readonly CreatorRecentCommentView[];
	}>;
	recordPostComment?(
		identity: Identity,
		entry: { postId: string; postSummary: string; comment: string; url: string },
	): Promise<void>;
	applyCreatorMemoryOp?(
		identity: Identity,
		op: CreatorMemoryOperation,
	): Promise<Result<{ message: string }>>;
}

/**
 * 两处都要问的叫法:来源声明了(清单 `display.postNoun`)就用它的,没声明时落调用方按读者递进来的中性词。
 * 推送正文给人看,用字典;点评输入给模型,用提示词常量。
 */
const postNounsOf = (event: PostEvent, neutral: SourceNouns): SourceNouns =>
	sourceNounsOf([{ postNoun: event.postNoun }], neutral);

/**
 * 渲染推送文本:`{name}` `{postNoun}` 插值 + `\n` 展开。链接是版式的独立部件,模板里没有链接变量
 * (2026-09 起不再替旧模板剥 `{url}`:写了就原样出现,请从模板里删掉)。
 */
function renderText(template: string, name: string, postNoun: string): string {
	return renderTemplate(template, { name, postNoun });
}

/**
 * AI 看的图(决策 71):候选按 配图 → 文章配图 → 视频封面(只看最外层)。有公网网址的给网址(服务商自己去拉,
 * 与 B 站从前给的是同一批地址);只有图库引用的读出字节、不超过 {@link POST_COMMENT_IMAGE_MAX_BYTES} 才编成
 * data URL,太大或已不在图库的跳过、让后面的顶上;凑够 {@link POST_COMMENT_IMAGES_MAX} 张就停。
 */
async function commentImagesOf(post: Post, deps: DeliverPostDeps): Promise<string[]> {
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
		try {
			const found = await deps.readImage(image.ref);
			if (found && found.bytes.byteLength <= POST_COMMENT_IMAGE_MAX_BYTES) {
				urls.push(bytesDataUrl(found.mime, found.bytes));
			}
		} catch (e) {
			deps.logger.debug(
				logText("log.posts.commentImageReadFailed"),
				{ event: "post.comment_image_read_failed", imageRef: image.ref },
				e,
			);
		}
	}
	return urls;
}

function recordFilteredPost(
	deps: DeliverPostDeps,
	logger: Logger,
	logContext: { subscriptionId: string; identity: PostEvent["identity"]; postId: string },
	subscriptionId: string,
	reason: PostFilterReason,
	text: string,
	url: string,
	extraLog?: Record<string, unknown>,
): void {
	logger.debug(logText("log.posts.filtered"), {
		event: "post.filtered",
		...logContext,
		reason,
		...extraLog,
	});
	// best-effort:记不下就算了,绝不因此让装配往外抛。
	try {
		deps.recordFiltered({
			subscriptionId,
			filteredBy: reason,
			text,
			url,
		});
	} catch (e) {
		logger.warn(
			logText("log.posts.filteredRecordFailed"),
			{ event: "post.filtered_record_failed", ...logContext },
			e,
		);
	}
}

/**
 * 把一条作品装配好推出去。
 *
 * 块隐藏的部件直接跳过其生产成本:卡片块藏起来不出卡,文字块藏起来不调 AI。出图失败降级为纯文字、
 * 连着失败只提醒一次;AI 失败回退到模板;图集是主卡的附属物,发不出就算了(见下)。
 * 主卡发送抛错**往外抛**,由入口接住(不重试)。
 */
export async function deliverPost(event: PostEvent, deps: DeliverPostDeps): Promise<void> {
	const { logger } = deps;
	const { post, subscriptionId } = event;
	const logContext = { subscriptionId, identity: event.identity, postId: event.postId };

	// 现折:在串行闸里排了一阵才跑到,订阅可能已停用 / 删掉 / 换了设置。这一份用到装配结束。
	const settings = deps.settings(subscriptionId);
	if (settings === undefined) {
		logger.debug(logText("log.posts.deliverySkipped"), {
			event: "post.delivery_skipped",
			...logContext,
		});
		return;
	}

	// 过滤:吃中立的 `Post`,一份实现所有来源同一个。挡下的只在推送历史里留一行,不出卡、不点评、不推。
	const plainText = postText(post, "plain");
	const filtered = filterPost(post, settings.filter, logger);
	if (filtered.blocked && filtered.reason) {
		recordFilteredPost(
			deps,
			logger,
			logContext,
			subscriptionId,
			filtered.reason,
			plainText,
			event.url,
		);
		return;
	}

	// 同步过滤通过后再跑异步语义过滤（独立于 ai.enabled 开关，仅传纯文本，任何异常/失败 fail-open 放行）。
	if (settings.filter.semanticEnabled && deps.semanticFilter) {
		const rules = (settings.filter.semanticRules ?? []).map((r) => r.trim()).filter(Boolean);
		if (rules.length > 0 && plainText.trim().length > 0) {
			try {
				const semantic = await deps.semanticFilter(plainText, rules);
				if (semantic.ok) {
					if (semantic.blocked) {
						recordFilteredPost(
							deps,
							logger,
							logContext,
							subscriptionId,
							PostFilterReason.SemanticFilter,
							plainText,
							event.url,
							{ matchedRule: semantic.matchedRule, score: semantic.score },
						);
						return;
					}
				} else if (semantic.code === "not_configured") {
					logger.debug(logText("log.posts.semanticFilterFailed"), {
						event: "post.semantic_filter_skipped",
						...logContext,
						code: semantic.code,
						message: semantic.message,
					});
				} else {
					logger.warn(logText("log.posts.semanticFilterFailed"), {
						event: "post.semantic_filter_failed",
						...logContext,
						code: semantic.code,
						message: semantic.message,
					});
				}
			} catch (e) {
				logger.warn(
					logText("log.posts.semanticFilterFailed"),
					{ event: "post.semantic_filter_failed", ...logContext },
					e,
				);
			}
		}
	}

	const layout = settings.messageLayout;
	const wantPart = (part: MessagePartType): boolean => isBlockVisible(layout, part);

	// 出卡
	let card: Buffer | undefined;
	const image = deps.image();
	if (image && settings.cardEnabled && wantPart("card")) {
		try {
			// 外层作者头像:作品自己没带才用订阅资料里的(出卡这一刻现读、零网络);不改入参。
			const avatar = post.creator.avatar ?? deps.avatar(subscriptionId);
			const forCard: Post =
				avatar === undefined || avatar === post.creator.avatar
					? post
					: { ...post, creator: { ...post.creator, avatar } };
			// 皮肤 id 与这条订阅的旋钮覆盖恒要带上。
			card = await image.generatePostCard(forCard, {
				cardSkin: settings.cardSkin,
				cardSkinKnobs: settings.cardSkinKnobs,
				...(settings.postMaxLines === undefined ? {} : { postMaxLines: settings.postMaxLines }),
			});
		} catch (e) {
			noteCardFailure(e, deps, event);
			card = undefined;
		}
	}
	// 出图成功后复位失败计数,恢复之后的下一串失败才能再提醒。
	if (card) {
		const before = deps.cardFailures.recordSuccess();
		if (before > 0)
			logger.info(logText("log.posts.cardRecovered"), {
				event: "post.card_recovered",
				...logContext,
				previousFailures: before,
			});
	}

	// AI 点评 —— per-UP 的 aiOverride 只对这一次调用生效;缺失时走生成器的全局配置。
	let aiComment: string | undefined;
	const ai = deps.ai();
	if (ai && settings.aiEnabled && wantPart("text")) {
		const commentText = postText(post, "prompt");
		if (commentText) {
			const imageUrls = await commentImagesOf(post, deps);
			let memorySnapshot:
				| {
						memories: readonly CreatorMemoryItemView[];
						recentComments: readonly CreatorRecentCommentView[];
				  }
				| undefined;
			if (settings.aiMemoryEnabled && deps.readCreatorMemory) {
				try {
					memorySnapshot = await deps.readCreatorMemory(event.identity);
				} catch (e) {
					logger.warn(
						logText("log.posts.memoryReadFailed"),
						{ event: "post.memory_read_failed", ...logContext },
						e,
					);
				}
			}
			let memoryOpsApplied = 0;
			const onCreatorMemoryOp: CreatorMemoryOpExecutor | undefined =
				settings.aiMemoryEnabled && deps.applyCreatorMemoryOp
					? async (op) => {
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
					repostContent: post.repost
						? postText(post.repost, "plain").replaceAll("\n", " ")
						: undefined,
					imageCount: imageUrls.length,
				});
				aiComment = await ai.comment(prompt, "post", imageUrls, commentOverride, [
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
					aiComment = undefined;
				}
				if (aiComment && settings.aiMemoryEnabled) {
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
			} catch (e) {
				logger.error(
					logText("log.posts.commentFailed"),
					{ event: "post.comment_failed", ...logContext },
					e,
				);
			}
		} else {
			logger.debug(logText("log.posts.commentNoText"), {
				event: "post.comment_no_text",
				...logContext,
			});
		}
	}

	// 回问:跨出卡 / 点评几个 await 之后,订阅可能已停用 / 删掉 / 来源停了。给已退订的推送是打扰。
	// 模板与版式仍用开头折的那一份(拿陈旧的设置推也不对,但这一条已经装配到这儿了)。
	if (deps.settings(subscriptionId) === undefined) {
		logger.debug(logText("log.posts.deliveryCancelled"), {
			event: "post.delivery_cancelled",
			...logContext,
		});
		return;
	}

	// 文字在「有卡」「没卡」两种情况下完全一致。模板那一份恒做;有 AI 点评时再按同一套版式多做一份 AI 版,
	// 两份一起交给推送层,由它按目标挑(ADR-0032 决策 2)。链接独立成部件,顺序 / 显隐 / 分条全由版式决定。
	const template = post.video !== undefined ? settings.videoTemplate : settings.template;
	// 给人看:中性词从字典现取,切换界面语言后下一条推送跟着变。
	const text = wantPart("text")
		? renderText(
				template,
				post.creator.name,
				postNounsOf(event, {
					creatorNoun: t("nouns.creator"),
					postNoun: t("nouns.post"),
					sources: t("nouns.sources"),
				}).postNoun,
			)
		: "";
	const messages: PushSegment[][] = assembleMessageGroups(layout, { card, text, link: event.url });
	// 点评只在文字块可见时才生成(见上),所以有点评就一定要出 AI 版。
	const aiMessages: PushSegment[][] | undefined =
		aiComment === undefined
			? undefined
			: assembleMessageGroups(layout, { card, text: aiComment, link: event.url });
	// 这一条作品 = 一次推送:主卡(可能分条)是本体,图集是排在它后面的附加项锚点,一起交出去 ——
	// 宿主的历史落同一行。开关、静音与免扰就在交出去的这一刻判一次。
	const anchors: PostPushAnchor[] = [];
	if (messages.length === 0) {
		logger.debug(logText("log.posts.layoutEmpty"), {
			event: "post.main_layout_empty",
			...logContext,
		});
	} else {
		anchors.push({
			role: "main",
			messages,
			...(aiMessages && aiComment
				? {
						aiMessages,
						narration: {
							text: aiComment,
							withoutText: assembleMessageGroups(layout, { card, text: "", link: event.url }),
						},
					}
				: {}),
		});
	}

	// 图集:从外层 `post.images` 推出来,只有带公网网址的图进(只有图库引用的,适配器没有链接可给)。
	// 元素只取 url / 宽 / 高三格(宽高透传给需要原始尺寸的平台,如 QQ 原生 markdown 多图)。
	const gallery: PostImage[] = [];
	for (const img of post.images ?? []) {
		if (img.url) gallery.push({ url: img.url, width: img.width, height: img.height });
	}
	if (settings.imageGroup.enabled && gallery.length > 0) {
		// 单张图永远不走合并转发(1 张图包成「聊天记录」卡片无意义)。
		const mergeForward = settings.imageGroup.mergeForward && gallery.length > 1;
		// 图集是主卡的**附属物**:附加项锚点永不带 @全体,在推送层的后台发。它走 forward/NapCat
		// 长消息通道(不稳),发不出只记在那个目标的历史里,不往这边抛。
		anchors.push({
			role: "extra",
			messages: [[{ kind: "image-group", mergeForward, images: gallery }]],
		});
	}
	if (anchors.length > 0) await deps.push(subscriptionId, anchors);
}

/**
 * 出图失败:软降级(这一条走纯文字),并在连续失败的**头一次**提醒主人 —— 长时间没有卡片又不刷屏。
 * 提醒就是发一次推送链路错误(`pipeline-error`,经主人私聊的限流通知器 + 面板红条),不再另发直聊:
 * 发射是同步的,没有「在路上」与「没送达」,所以发射完就算提醒过;只有发射同步抛了才放回去、下一次失败再试。
 * 提醒在发之前领(`claimNotice`),并发的几条失败只有一条发。
 */
function noteCardFailure(err: unknown, deps: DeliverPostDeps, event: PostEvent): void {
	const streak = deps.cardFailures.recordFailure();
	const reason = errorMessageOf(err);
	const logContext = {
		subscriptionId: event.subscriptionId,
		identity: event.identity,
		postId: event.postId,
	};
	deps.logger.error(
		logText("log.posts.cardFailed"),
		{ event: "post.card_render_failed", ...logContext, streak },
		err,
	);
	const notice = deps.cardFailures.claimNotice();
	if (!notice) return;
	try {
		deps.emitPipelineError(serverText("service.posts.deliver-post.text.2", { value0: reason }));
		notice.settle(true);
	} catch (notifyErr) {
		notice.settle(false);
		deps.logger.warn(
			logText("log.posts.cardNoticeFailed"),
			{ event: "post.card_notice_failed", ...logContext, streak },
			notifyErr,
		);
	}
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
	snapshot:
		| {
				memories: readonly CreatorMemoryItemView[];
				recentComments: readonly CreatorRecentCommentView[];
		  }
		| undefined,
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
