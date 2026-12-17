/**
 * B 站动态与拓展作品共用的装配流程（ADR-0019 决策 66）。来源只交中立作品。
 * 过滤命中只留历史，出卡和点评可降级，发送异常交给队列记录，不自动重试。
 */
import { type PostEvent, PostFilterReason, type Result } from "@bilibili-notify/internal";
import { logText } from "../i18n/index.js";
import { type PostCardDeps, renderPostCard } from "./post-card.js";
import { commentOnPost, type PostCommentDeps } from "./post-comment.js";
import { filterPost } from "./post-filter.js";
import { assemblePostPush, type FilteredPost, type PostPushAnchor } from "./post-push.js";
import type { PostSettings } from "./post-settings.js";
import { postText } from "./post-text.js";

export interface PostDelivery {
	event: PostEvent;
	settings: PostSettings;
	logContext: Pick<PostEvent, "subscriptionId" | "identity" | "postId">;
}

export interface DeliverPostDeps extends PostCardDeps, PostCommentDeps {
	/**
	 * 这条订阅此刻折好的作品设置;不该推(订阅不在 / 停用 / 作品开关关着 / 来源没在跑)回 `undefined`。
	 * **每次现折**:装配里问两次(开头与回问),入口也问一次。
	 */
	settings(subscriptionId: string): PostSettings | undefined;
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
}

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

	const delivery = { event, settings, logContext };
	// 过滤:吃中立的 `Post`,一份实现所有来源同一个。挡下的只在推送历史里留一行,不出卡、不点评、不推。
	const plainText = postText(post, "plain");
	const filtered = filterPost(post, settings.filter, logger);
	if (filtered.blocked && filtered.reason) {
		recordFilteredPost(delivery, deps, filtered.reason, plainText);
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
						recordFilteredPost(delivery, deps, PostFilterReason.SemanticFilter, plainText, {
							matchedRule: semantic.matchedRule,
							score: semantic.score,
						});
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

	const card = await renderPostCard(delivery, deps);
	const aiComment = await commentOnPost(delivery, deps);
	// 回问:跨出卡 / 点评几个 await 之后,订阅可能已停用 / 删掉 / 来源停了。给已退订的推送是打扰。
	// 模板与版式仍用开头折的那一份(拿陈旧的设置推也不对,但这一条已经装配到这儿了)。
	if (deps.settings(subscriptionId) === undefined) {
		logger.debug(logText("log.posts.deliveryCancelled"), {
			event: "post.delivery_cancelled",
			...logContext,
		});
		return;
	}

	const anchors = assemblePostPush(event, settings, card, aiComment);
	if (anchors[0]?.role !== "main") {
		logger.debug(logText("log.posts.layoutEmpty"), {
			event: "post.main_layout_empty",
			...logContext,
		});
	}
	if (anchors.length > 0) await deps.push(subscriptionId, anchors);
}

function recordFilteredPost(
	{ event, logContext }: PostDelivery,
	deps: DeliverPostDeps,
	reason: PostFilterReason,
	text: string,
	extraLog?: Record<string, unknown>,
): void {
	const { logger } = deps;
	logger.debug(logText("log.posts.filtered"), {
		event: "post.filtered",
		...logContext,
		reason,
		...extraLog,
	});
	// best-effort:记不下就算了,绝不因此让装配往外抛。
	try {
		deps.recordFiltered({
			subscriptionId: event.subscriptionId,
			filteredBy: reason,
			text,
			url: event.url,
		});
	} catch (e) {
		logger.warn(
			logText("log.posts.filteredRecordFailed"),
			{ event: "post.filtered_record_failed", ...logContext },
			e,
		);
	}
}
