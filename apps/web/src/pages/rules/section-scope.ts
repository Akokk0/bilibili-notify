/** 订阅规则分域。按来源声明决定哪些字段可编辑，表单开关与导航标记共用同一套判定。 */

import type { EffectiveTemplates } from "@bilibili-notify/internal/texts/builtin";
import { rankedMembershipPrograms } from "../../config/membership-programs";
import type {
	ContentFiltersOverride,
	LiveStartOverride,
	LiveStreamingOverride,
	ScheduleOverride,
	Subscription,
	TemplateOverride,
} from "../../types/domain";
import type { SubscriptionPlatform } from "../subscriptions/subscription-source";
import type { SectionId } from "./sections";

/**
 * ContentFilters 里属于「动态过滤」域的字段:看内容的那几格 + 看作品「有没有转发 / 专栏 / 图集 / 视频」的四个开关。
 * 过滤吃中立的 `Post`,这两样对所有来源(B 站、拓展)一视同仁(ADR-0021 决策 43)。
 */
export const FILTER_CONTENT_KEYS = [
	"blockKeywords",
	"blockRegex",
	"allowKeywords",
	"allowRegex",
	"blockReposts",
	"blockArticles",
	"blockImages",
	"blockVideos",
	"semanticEnabled",
	"semanticRules",
] as const satisfies readonly (keyof ContentFiltersOverride)[];

/** 「动态过滤」域是否有任何覆盖字段。 */
export function hasFilterContentOverride(f: ContentFiltersOverride | undefined): boolean {
	return FILTER_CONTENT_KEYS.some((k) => f?.[k] !== undefined);
}

/** 同一套时间字段用于展示、覆盖判定、固定全局值和恢复继承。 */
export interface LiveTimingFields {
	schedule: Exclude<keyof ScheduleOverride, "quietHours">[];
	liveStart: (keyof LiveStartOverride)[];
	liveStreaming: (keyof LiveStreamingOverride)[];
}

type LiveTimingSlices = Pick<Subscription["overrides"], keyof LiveTimingFields>;

function hasLiveTimingOverride(slices: LiveTimingSlices, timing: LiveTimingFields) {
	return (
		timing.schedule.some((key) => slices.schedule?.[key] !== undefined) ||
		timing.liveStart.some((key) => slices.liveStart?.[key] !== undefined) ||
		timing.liveStreaming.some((key) => slices.liveStreaming?.[key] !== undefined)
	);
}

export function hasLiveThresholdOverride(
	slices: Pick<Subscription["overrides"], "superchat" | "membership"> & LiveTimingSlices,
	scope: SubscriptionRuleScope,
) {
	return (
		(scope.superchat && slices.superchat?.minAmount !== undefined) ||
		scope.ranked.some(({ program }) => slices.membership?.minRank?.[program.id] !== undefined) ||
		hasLiveTimingOverride(slices, scope.timing)
	);
}

/**
 * 「AI 人格」域是否真的覆盖着 —— 判据是**挑中的那份人格真实存在**,而不是
 * `overrides.ai` 这个键在不在。
 *
 * 盘上有三种指不着人格的老值:当年那档「继承全局」(`'inherit'`)、当年那档
 * 「完全自定义」(`'custom'`)、以及指向一份后来被删掉的人格。它们在 `resolveSubscriptionPersona`
 * 眼里都是完整继承全局,所以设置页那一格照实显示「继承」—— 侧栏小点必须跟着同一
 * 个判据,否则就会在一个明明写着「继承」的分类旁边亮起来。
 */
export function hasAiPersonaOverride(
	ai: Subscription["overrides"]["ai"],
	presets: readonly { id: string }[],
): boolean {
	return ai !== undefined && presets.some((p) => p.id === ai.preset);
}

/** 「AI」域是否配置了任一项覆盖（人格预设、手写提示词或创作者记忆开关）。 */
export function hasAiCustomization(
	ai: Subscription["overrides"]["ai"],
	presets: readonly { id: string }[],
): boolean {
	return (
		hasAiPersonaOverride(ai, presets) ||
		Boolean(ai?.prompt?.trim()) ||
		ai?.memoryEnabled !== undefined
	);
}

// 一个 templates 对象下有多组独立开关。判断、开启和恢复继承都按同一组键操作。
export const LIVE_TEMPLATE_KEYS = ["liveStart", "liveStreaming", "liveEnd"] as const;
export type LiveTemplateKey = (typeof LIVE_TEMPLATE_KEYS)[number];
export const POST_TEMPLATE_KEYS = ["post", "postVideo"] as const;
const SUMMARY_TEMPLATE_KEYS = ["liveSummary", "wordcloudStopWords"] as const;
type TemplateField =
	| LiveTemplateKey
	| (typeof POST_TEMPLATE_KEYS)[number]
	| (typeof SUMMARY_TEMPLATE_KEYS)[number];

export function subscriptionRuleScope({
	features,
	supportedExtras,
	supportsLiveAccessCheck,
	membershipPrograms = [],
}: Pick<
	SubscriptionPlatform,
	"features" | "supportedExtras" | "supportsLiveAccessCheck" | "membershipPrograms"
>) {
	const programs = features.includes("membership") ? membershipPrograms : [];
	const msg = LIVE_TEMPLATE_KEYS.filter((key) => features.includes(key));
	const timing: LiveTimingFields = { schedule: [], liveStart: [], liveStreaming: [] };
	if (msg.length && supportsLiveAccessCheck === true)
		timing.liveStart.push("isRestrictedLiveFilterEnabled");
	if (msg.includes("liveStart")) timing.liveStart.push("catchUpOnBoot");
	if (msg.includes("liveEnd")) timing.schedule.push("liveEndGrace", "liveEndGraceMinutes");
	if (msg.includes("liveStreaming")) timing.liveStreaming.push("streamingIntervalHours");
	return {
		timing,
		programs,
		ranked: rankedMembershipPrograms(programs),
		superchat: features.includes("superchat"),
		viewerChat: features.includes("viewerChat"),
		viewerEnter: features.includes("viewerEnter"),
		msg,
		dynamicMsg: features.includes("post") ? POST_TEMPLATE_KEYS : [],
		summary: msg.includes("liveEnd")
			? SUMMARY_TEMPLATE_KEYS.filter((key) =>
					supportedExtras.includes(key === "liveSummary" ? "liveSummary" : "wordcloud"),
				)
			: [],
	};
}
export type SubscriptionRuleScope = ReturnType<typeof subscriptionRuleScope>;

export function hasTemplateGroup(
	value: TemplateOverride | undefined,
	keys: readonly TemplateField[],
) {
	return keys.some((key) => value?.[key] !== undefined);
}

export function toggleTemplateGroup(
	value: TemplateOverride | undefined,
	keys: readonly TemplateField[],
	baseline: EffectiveTemplates,
	enabled: boolean,
): TemplateOverride | undefined {
	const next = { ...value };
	for (const key of keys) {
		if (!enabled) delete next[key];
		// 词云和总结同时可用时，总结正文沿用独立开关。
		else if (key !== "liveSummary" || !keys.includes("wordcloudStopWords"))
			next[key] ??= baseline[key];
	}
	return Object.keys(next).length > 0 ? next : undefined;
}

export function hasViewerRule(
	viewers: Subscription["specialViewers"],
	templates: TemplateOverride | undefined,
	feature: "viewerChat" | "viewerEnter",
) {
	return templates?.[feature] !== undefined || viewers.some((v) => v.features.includes(feature));
}

/**
 * per-UP 子分类是否当前 sub 已设置覆盖 → 侧栏小红点。
 *
 * `presets` 只有 AI 那一格用得上(见 {@link hasAiPersonaOverride})。缺省空列表 =
 * 任何 preset 都指不着 = AI 那格恒不亮,对其余分类没有影响。
 */
export function isSectionCustomized(
	sub: Pick<Subscription, "overrides" | "specialViewers">,
	sectionId: SectionId,
	presets: readonly { id: string }[],
	scope: SubscriptionRuleScope,
): boolean {
	const { programs } = scope;
	switch (sectionId) {
		case "filter":
			return hasFilterContentOverride(sub.overrides.filters);
		case "live":
			return hasLiveThresholdOverride(sub.overrides, scope);
		case "schedule":
			return sub.overrides.schedule?.quietHours !== undefined;
		case "summary":
		case "msg":
		case "dynamicMsg":
			return hasTemplateGroup(sub.overrides.templates, scope[sectionId]);
		case "messageLayout":
			return sub.overrides.messageLayout !== undefined;
		case "guard":
			return programs.some(
				(program) => sub.overrides.templates?.membership?.[program.id]?.enabled === true,
			);
		case "specialDanmaku":
			return hasViewerRule(sub.specialViewers, sub.overrides.templates, "viewerChat");
		case "specialEnter":
			return hasViewerRule(sub.specialViewers, sub.overrides.templates, "viewerEnter");
		case "ai":
			return hasAiCustomization(sub.overrides.ai, presets);
		case "imageGroup":
			return sub.overrides.imageGroup !== undefined;
		default:
			return false;
	}
}
