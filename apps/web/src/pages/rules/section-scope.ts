/**
 * per-UP section 的「字段分域」判定 —— 单一真源。
 *
 * 「动态过滤」域是 `overrides.filters`(block* / allow*,见 FILTER_CONTENT_KEYS);「直播阈值」域是
 * `overrides.superchat`(醒目留言金额门槛)、`overrides.membership`(上舰档位门槛,B 站的是 `minRank.guard`)、独立的
 * `overrides.schedule`,与直播拆键搬出来的 `overrides.liveStart` / `overrides.liveStreaming`。
 * ㉓d 之前两个门槛和过滤共用 `overrides.filters` 一个切片,开一个域会让另一个 section 的 toggle / 侧栏小点被动亮起;
 * 搬成各自的切片以后这类误判从结构上没有了,但「这个 section 是否已覆盖 / 是否开启」的判定仍要按各自域内的字段来判,
 * box 内部 toggle 与侧栏 isSectionCustomized 共用此处常量,保证两处口径一致。
 */

import type { EffectiveTemplates } from "@bilibili-notify/internal/texts/builtin";
import { type MembershipProgram, membershipTiersOf } from "../../config/membership-programs";
import type {
	ContentFiltersOverride,
	LiveStartOverride,
	LiveStreamingOverride,
	MembershipOverride,
	ScheduleOverride,
	Subscription,
	SuperchatOverride,
	TemplateOverride,
} from "../../types/domain";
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

/**
 * 推送时间那几段 —— 免扰 / 断流接续(`schedule`),外加直播拆键(⑬d)从 `schedule` 里搬出来的周期间隔
 * (`liveStreaming`)与启动补报(`liveStart`)。拓展订阅的「推送时段」就是这几段。
 */
export interface LiveTimingSlices {
	schedule: ScheduleOverride | undefined;
	liveStart: LiveStartOverride | undefined;
	liveStreaming: LiveStreamingOverride | undefined;
}

/** 推送时间那几段是否有任何覆盖。 */
export function hasLiveTimingOverride(slices: LiveTimingSlices): boolean {
	return (
		slices.schedule !== undefined ||
		slices.liveStart !== undefined ||
		slices.liveStreaming !== undefined
	);
}

/** 「直播阈值」域里两个门槛的覆盖(㉓d,原先是 `overrides.filters` 里的 minScPrice / minGuardLevel)。 */
export interface LiveThresholdSlices {
	superchat: SuperchatOverride | undefined;
	membership: MembershipOverride | undefined;
}

/** 门槛那两段是否有任何覆盖:金额门槛,或 B 站的上舰档位门槛(别的体系的门槛没有界面,不看)。 */
function hasLiveGateOverride(
	slices: LiveThresholdSlices,
	programs: readonly MembershipProgram[],
): boolean {
	return (
		slices.superchat?.minAmount !== undefined ||
		programs.some(
			(program) =>
				membershipTiersOf(programs, program.id).length > 0 &&
				slices.membership?.minRank?.[program.id] !== undefined,
		)
	);
}

/** 当前可编辑的门槛或推送时间是否有覆盖。 */
export function hasLiveThresholdOverride(
	slices: LiveThresholdSlices & LiveTimingSlices,
	programs: readonly MembershipProgram[],
): boolean {
	return hasLiveGateOverride(slices, programs) || hasLiveTimingOverride(slices);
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
const TEMPLATE_GROUPS = {
	dynamicMsg: ["post", "postVideo"],
	msg: ["liveStart", "liveStreaming", "liveEnd"],
	summary: ["liveSummary", "wordcloudStopWords"],
} as const satisfies Record<string, readonly (keyof TemplateOverride)[]>;
type TemplateGroup = keyof typeof TEMPLATE_GROUPS;

export function hasTemplateGroup(value: TemplateOverride | undefined, group: TemplateGroup) {
	return TEMPLATE_GROUPS[group].some((key) => value?.[key] !== undefined);
}

export function toggleTemplateGroup(
	value: TemplateOverride | undefined,
	group: TemplateGroup,
	baseline: EffectiveTemplates,
	enabled: boolean,
): TemplateOverride | undefined {
	const next = { ...value };
	for (const key of TEMPLATE_GROUPS[group]) {
		if (!enabled) delete next[key];
		// 直播总结文案有独立开关。首次开启分类只固定词云停用词。
		else if (key !== "liveSummary") next[key] ??= baseline[key];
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
	programs: readonly MembershipProgram[],
): boolean {
	switch (sectionId) {
		case "filter":
			return hasFilterContentOverride(sub.overrides.filters);
		case "live":
			return hasLiveThresholdOverride(
				{
					superchat: sub.overrides.superchat,
					membership: sub.overrides.membership,
					schedule: sub.overrides.schedule,
					liveStart: sub.overrides.liveStart,
					liveStreaming: sub.overrides.liveStreaming,
				},
				programs,
			);
		case "schedule":
			return hasLiveTimingOverride({
				schedule: sub.overrides.schedule,
				liveStart: sub.overrides.liveStart,
				liveStreaming: sub.overrides.liveStreaming,
			});
		case "summary":
		case "msg":
		case "dynamicMsg":
			return hasTemplateGroup(sub.overrides.templates, sectionId);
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
