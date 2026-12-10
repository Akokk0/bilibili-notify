import {
	type CommentaryCallOverride,
	type CommentaryProvider,
	type CreatorCommentFields,
	formatLiveSummaryInput,
	type LiveSummaryPeakInput,
	type LiveSummarySuperchatInput,
} from "@bilibili-notify/ai";
import type { Logger } from "@bilibili-notify/internal";
import { logText } from "../../i18n/index.js";
import { renderLiveSummary } from "../live-text";

function formatPeakSummary(peaks: readonly LiveSummaryPeakInput[] | undefined): string {
	if (!peaks || peaks.length === 0) return "";
	let best = peaks[0] as LiveSummaryPeakInput;
	for (const p of peaks) {
		if (p.multiplier > best.multiplier) best = p;
	}
	const h = Math.floor(best.offsetMinutes / 60);
	const m = best.offsetMinutes % 60;
	const hhmm = `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
	const words = best.topWords.slice(0, 3).join("、");
	return words ? `${hhmm} · ${best.multiplier}x (${words})` : `${hhmm} · ${best.multiplier}x`;
}

/**
 * Threshold below which the requester refuses to generate a live summary.
 * Mirrors the original live-service heuristic.
 */
export const LIVE_SUMMARY_MIN_SENDERS = 5;

/**
 * Hands back two bodies (ADR-0032): the template summary is always rendered
 * (`customLiveSummary` per-sub or the global default); the AI one is only made
 * when `commentary` is non-null and the gate is open — a prompt summarising
 * sender count, medal name, total danmaku, top-10 words and top-5 senders,
 * sent through `commentary.comment(prompt, "liveSummary")`. Which body a target
 * gets is the push layer's call, not ours.
 *
 * Returns `undefined` when sender count is below the threshold (signals the
 * caller to skip the summary push entirely).
 */
export class LiveSummaryRequester {
	private commentary: CommentaryProvider | null;
	private readonly isAiEnabled: () => boolean;
	private readonly isWebSearchEnabled: () => boolean;
	private readonly logger: Logger;

	constructor(opts: {
		commentary: CommentaryProvider | null;
		/**
		 * AI 那份要不要做的查询。返回 false 时跳过 commentary 调用,只交模板那份,
		 * 与 commentary === null 行为等价。Adapter 用 `() => globals.ai.enabled` 填充,
		 * 缺省 () => true。
		 */
		isAiEnabled?: () => boolean;
		/**
		 * 联网搜索开关查询。true 时给这一次 comment() 的 override 盖 webSearch 章;
		 * 执行器在不在是生成器的事。Adapter 用
		 * `() => globals.ai.search.scenes.live` 填充,缺省 () => false ——
		 * 搜索按次付费,方向要紧:漏接的 adapter 拿到的是不烧钱的那侧。
		 */
		isWebSearchEnabled?: () => boolean;
		logger: Logger;
	}) {
		this.commentary = opts.commentary;
		this.isAiEnabled = opts.isAiEnabled ?? (() => true);
		this.isWebSearchEnabled = opts.isWebSearchEnabled ?? (() => false);
		this.logger = opts.logger;
	}

	/** 热替换 CommentaryProvider 实例。null 表示降级到模板回退。 */
	setCommentary(commentary: CommentaryProvider | null): void {
		this.commentary = commentary;
	}

	/**
	 * 同步交两份正文:`template` 恒在(此刻就渲染好);`ai` 只在门开着且有 commentary 时才有,是不会拒绝的
	 * 约定 —— 失败记 error、回空串都兑现成 `undefined`,由推送层回落模板(ADR-0032 决策 2)。
	 * 没有 AI 版就不带 `ai` 这个键。人数不足回 `undefined`,两份都没有、不问 AI。
	 */
	generate(params: {
		/** 这场直播所属订阅的来源键;提示词叫法只按这一条来源取。 */
		sourceKey: string;
		creatorName?: string;
		title?: string;
		category?: string;
		duration?: string;
		followersDelta?: number;
		/** 发言最多的人(收集器已按条数降序截好前五)。 */
		topSenders: Array<[string, number]>;
		/** 发过弹幕的人数(去重人头)。 */
		senderCount: number;
		/** 这场收到的弹幕总数。 */
		viewerChatCount: number;
		sortedWords: Array<[string, number]>;
		peaks?: readonly LiveSummaryPeakInput[];
		superchats?: { count: number; highlights: readonly LiveSummarySuperchatInput[] };
		memberships?: { count: number; byTier: Readonly<Record<string, number>> };
		/** 粉丝团的名字;没有就不带(提示词里整项不写,模板里渲染成空串)。 */
		fanClubName?: string;
		customLiveSummary: string;
		/**
		 * per-UP AI 覆盖。adapter 在 SubItemView.aiOverride 上注入,room-session 在调
		 * `generate()` 时透传过来。CommentaryProvider 内部 `?? this.config` 兜底,
		 * 缺失字段不影响其它字段生效。
		 */
		aiOverride?: CommentaryCallOverride;
		loadCreatorContext?: () => Promise<CreatorCommentFields | undefined>;
	}): { template: string; ai?: Promise<string | undefined> } | undefined {
		const {
			sourceKey,
			creatorName,
			title,
			category,
			duration,
			followersDelta,
			topSenders,
			senderCount,
			viewerChatCount,
			sortedWords,
			peaks,
			superchats,
			memberships,
			fanClubName,
			customLiveSummary,
			aiOverride,
			loadCreatorContext,
		} = params;
		if (senderCount < LIVE_SUMMARY_MIN_SENDERS) {
			this.logger.debug(logText("log.live.summaryTooFew"), {
				event: "live.summary_too_few",
				sourceKey,
				senderCount,
				minimum: LIVE_SUMMARY_MIN_SENDERS,
			});
			return undefined;
		}

		const topWords = sortedWords.slice(0, 5).map(([word]) => word);
		const peakSummary = formatPeakSummary(peaks);
		const template = renderLiveSummary({
			template: customLiveSummary,
			creatorName,
			title,
			time: duration,
			senderCount,
			fanClubName,
			viewerChatCount,
			topWords,
			topSenders,
			peakSummary,
			superchatCount: superchats?.count,
			membershipCount: memberships?.count,
		});
		const commentary = this.commentary;
		if (!commentary || !this.isAiEnabled()) return { template };

		const prompt = formatLiveSummaryInput({
			creatorName,
			title,
			category,
			duration,
			fanClubName,
			followersDelta,
			senderCount,
			viewerChatCount,
			topWords: sortedWords.slice(0, 12),
			topSenders,
			peaks,
			superchatCount: superchats?.count,
			superchatHighlights: superchats?.highlights,
			membershipCount: memberships?.count,
			membershipsByTier: memberships?.byTier,
		});
		const webSearchOverride = this.isWebSearchEnabled()
			? { ...aiOverride, webSearch: true }
			: aiOverride;
		const ai = (async (): Promise<string | undefined> => {
			let effectiveOverride = webSearchOverride;
			if (loadCreatorContext) {
				try {
					const loaded = await loadCreatorContext();
					if (loaded) {
						const mergedContext: CreatorCommentFields = {
							...(loaded.prompt ? { prompt: loaded.prompt } : {}),
							...(loaded.memories ? { memories: loaded.memories } : {}),
						};
						effectiveOverride = {
							...webSearchOverride,
							creatorContext: {
								...mergedContext,
								...webSearchOverride?.creatorContext,
							},
						};
					}
				} catch {
					// 只读上下文读取失败时忽略，继续生成直播总结
				}
			}
			if (creatorName && effectiveOverride?.creatorContext) {
				effectiveOverride = {
					...effectiveOverride,
					creatorContext: { ...effectiveOverride.creatorContext, creatorName },
				};
			}
			try {
				const aiResult = await commentary.comment(
					prompt,
					"liveSummary",
					undefined,
					effectiveOverride,
					[sourceKey],
				);
				this.logger.debug(logText("log.live.summaryCompleted"), {
					event: "live.summary_completed",
					sourceKey,
					textLength: aiResult.length,
				});
				// 空串不是一份正文:当没有 AI 版,让推送层用模板。
				return aiResult || undefined;
			} catch (e) {
				this.logger.error(
					logText("log.live.summaryFailed"),
					{ event: "live.summary_failed", sourceKey },
					e,
				);
				return undefined;
			}
		})();
		return { template, ai };
	}
}
