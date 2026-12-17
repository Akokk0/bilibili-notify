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
import type { PostSettings, PostSettingsReader } from "./post-settings.js";
import { postText } from "./post-text.js";

export interface PostDelivery {
	event: PostEvent;
	isActive(): boolean;
	settings: PostSettings;
	logContext: Pick<PostEvent, "subscriptionId" | "identity" | "postId">;
}

export interface DeliverPostDeps extends PostCardDeps, PostCommentDeps, PostSettingsReader {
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

	// 一旦停用，这条作品作废。后续检查不再查询或重复记录。
	let cancelled = false;
	const isActive = () => {
		if (cancelled) return false;
		if (deps.isActive(subscriptionId)) return true;
		cancelled = true;
		logger.debug(logText("log.posts.deliveryCancelled"), {
			event: "post.delivery_cancelled",
			...logContext,
		});
		return false;
	};
	const delivery = { event, settings, logContext, isActive };
	// 过滤:吃中立的 `Post`,一份实现所有来源同一个。挡下的只在推送历史里留一行,不出卡、不点评、不推。
	const filtered = filterPost(post, settings.filter, logger);
	if (filtered.blocked && filtered.reason) {
		recordFilteredPost(delivery, deps, filtered.reason, postText(post, "plain"));
		return;
	}

	if (settings.filter.semanticEnabled && deps.semanticFilter) {
		const rules = (settings.filter.semanticRules ?? []).map((r) => r.trim()).filter(Boolean);
		const text = postText(post, "plain");
		if (rules.length > 0 && text.trim()) {
			const match = await semanticMatch(deps.semanticFilter, text, rules, logger, logContext);
			if (!isActive()) return;
			if (match) {
				recordFilteredPost(delivery, deps, PostFilterReason.SemanticFilter, text, match);
				return;
			}
		}
	}

	const card = await renderPostCard(delivery, deps);
	if (!isActive()) return;
	const aiComment = await commentOnPost(delivery, deps);
	if (!isActive()) return;

	const anchors = assemblePostPush(event, settings, card, aiComment);
	if (anchors[0]?.role !== "main") {
		logger.debug(logText("log.posts.layoutEmpty"), {
			event: "post.main_layout_empty",
			...logContext,
		});
	}
	if (anchors.length > 0) await deps.push(subscriptionId, anchors);
}

/** 语义服务失败时放行。订阅状态检查在调用方，不能随服务异常一起跳过。 */
async function semanticMatch(
	filter: NonNullable<DeliverPostDeps["semanticFilter"]>,
	text: string,
	rules: readonly string[],
	logger: DeliverPostDeps["logger"],
	logContext: PostDelivery["logContext"],
) {
	try {
		const result = await filter(text, rules);
		if (result.ok) {
			return result.blocked ? { matchedRule: result.matchedRule, score: result.score } : undefined;
		}
		const details = { ...logContext, code: result.code, message: result.message };
		if (result.code === "not_configured") {
			logger.debug(logText("log.posts.semanticFilterFailed"), {
				event: "post.semantic_filter_skipped",
				...details,
			});
		} else {
			logger.warn(logText("log.posts.semanticFilterFailed"), {
				event: "post.semantic_filter_failed",
				...details,
			});
		}
	} catch (e) {
		logger.warn(
			logText("log.posts.semanticFilterFailed"),
			{ event: "post.semantic_filter_failed", ...logContext },
			e,
		);
	}
	return undefined;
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
