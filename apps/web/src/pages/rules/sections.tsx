import { Icon } from "@bilibili-notify/ui";
import type { ReactNode } from "react";
import { i18n } from "../../i18n";
import { featureLabelOf } from "../subscriptions/subscription-source";
import {
	LIVE_TEMPLATE_KEYS,
	type LiveTemplateKey,
	type SubscriptionRuleScope,
} from "./section-scope";

export type SectionId =
	| "filter"
	| "live"
	| "schedule"
	| "summary"
	| "msg"
	| "dynamicMsg"
	| "messageLayout"
	| "guard"
	| "specialDanmaku"
	| "specialEnter"
	| "ai"
	| "imageGroup";

export interface SectionMeta {
	id: SectionId;
	label: string;
	icon: ReactNode;
	desc: string;
}

function scheduleSection(desc: string): SectionMeta {
	return {
		id: "schedule",
		label: i18n.t("sourceUi.pages.rules.sections.label.27"),
		icon: <Icon.sliders size={14} />,
		desc,
	};
}

/** 全局分类按面板展示顺序排列，描述保持简短，适配窄侧栏。 */
export const globalSectionsOf = (): SectionMeta[] => [
	{
		id: "filter",
		label: i18n.t("sourceUi.pages.rules.sections.label.1"),
		icon: <Icon.filter size={14} />,
		desc: i18n.t("sourceUi.pages.rules.sections.desc.2"),
	},
	{
		id: "imageGroup",
		label: i18n.t("sourceUi.pages.rules.sections.label.3"),
		icon: <Icon.dyn size={14} />,
		desc: i18n.t("sourceUi.pages.rules.sections.desc.4"),
	},
	{
		id: "dynamicMsg",
		label: i18n.t("sourceUi.pages.rules.PerUpEditor.MessageLayoutOverrideBox.36"),
		icon: <Icon.chat size={14} />,
		desc: i18n.t("sourceUi.pages.rules.sections.desc.5"),
	},
	scheduleSection(i18n.t("sourceUi.pages.rules.sections.desc.28")),
	{
		id: "live",
		label: i18n.t("sourceUi.pages.rules.sections.label.6"),
		icon: <Icon.mic size={14} />,
		desc: i18n.t("sourceUi.pages.rules.sections.desc.7"),
	},
	{
		id: "summary",
		label: i18n.t("sourceUi.pages.rules.sections.label.8"),
		icon: <Icon.list size={14} />,
		desc: i18n.t("sourceUi.pages.rules.sections.desc.9"),
	},
	{
		id: "msg",
		label: i18n.t("sourceUi.pages.rules.PerUpEditor.MessageLayoutOverrideBox.37"),
		icon: <Icon.chat size={14} />,
		desc: i18n.t("sourceUi.pages.rules.sections.desc.10"),
	},
	{
		id: "guard",
		label: i18n.t("sourceUi.pages.rules.sections.label.11"),
		icon: <Icon.anchor size={14} />,
		desc: i18n.t("sourceUi.pages.rules.sections.desc.12"),
	},
];

/** 非完整能力的来源只列出实际支持的项目，完整来源沿用原有的说明。 */
export function liveMessageCaption(keys: readonly LiveTemplateKey[]) {
	return keys.length === LIVE_TEMPLATE_KEYS.length
		? undefined
		: keys.map((key) => featureLabelOf(key, undefined)).join(" / ");
}

export function thresholdCaption({ superchat, ranked, msg }: SubscriptionRuleScope) {
	if (superchat && ranked.length) return undefined;
	const labels: string[] = [];
	if (superchat) labels.push(i18n.t("sources.features.superchat"));
	if (ranked.length) labels.push(i18n.t("sources.features.membership"));
	if (msg.length)
		labels.push(liveMessageCaption(msg) ?? i18n.t("sourceUi.pages.rules.PerUpEditor.subtitle.19"));
	return labels.join(" / ");
}

export function summaryCaption(keys: SubscriptionRuleScope["summary"]) {
	if (keys.length !== 1) return undefined;
	return keys.includes("liveSummary")
		? i18n.t("sources.extras.liveSummary")
		: i18n.t("sources.extras.wordcloud");
}

const subscriptionSectionsOf = (scope: SubscriptionRuleScope): SectionMeta[] => [
	{
		id: "filter",
		label: i18n.t("sourceUi.pages.rules.sections.label.1"),
		icon: <Icon.filter size={14} />,
		desc: i18n.t("sourceUi.pages.rules.sections.desc.13"),
	},
	{
		id: "imageGroup",
		label: i18n.t("sourceUi.pages.rules.sections.label.3"),
		icon: <Icon.dyn size={14} />,
		desc: i18n.t("sourceUi.pages.rules.sections.desc.14"),
	},
	{
		id: "dynamicMsg",
		label: i18n.t("sourceUi.pages.rules.sections.label.15"),
		icon: <Icon.chat size={14} />,
		desc: i18n.t("sourceUi.pages.rules.sections.desc.16"),
	},
	{
		id: "messageLayout",
		label: i18n.t("sourceUi.pages.rules.sections.label.17"),
		icon: <Icon.list size={14} />,
		desc: i18n.t("sourceUi.pages.rules.sections.desc.18"),
	},
	scheduleSection(i18n.t("sourceUi.pages.rules.sections.desc.29")),
	{
		id: "live",
		label:
			scope.superchat || scope.ranked.length
				? i18n.t("sourceUi.pages.rules.sections.label.6")
				: i18n.t("rules.liveTiming"),
		icon: <Icon.mic size={14} />,
		desc: thresholdCaption(scope) ?? i18n.t("sourceUi.pages.rules.sections.desc.19"),
	},
	{
		id: "summary",
		label: i18n.t("sourceUi.pages.rules.sections.label.8"),
		icon: <Icon.list size={14} />,
		desc: summaryCaption(scope.summary) ?? i18n.t("sourceUi.pages.rules.sections.desc.20"),
	},
	{
		id: "msg",
		label: i18n.t("sourceUi.pages.rules.sections.label.21"),
		icon: <Icon.chat size={14} />,
		desc: liveMessageCaption(scope.msg) ?? i18n.t("sourceUi.pages.rules.sections.desc.22"),
	},
	{
		id: "guard",
		label: i18n.t("sourceUi.pages.rules.sections.label.11"),
		icon: <Icon.anchor size={14} />,
		desc: i18n.t("sourceUi.pages.rules.sections.desc.23"),
	},
	{
		id: "specialDanmaku",
		label: i18n.t("sourceUi.pages.rules.PerUpEditor.title.3"),
		icon: <Icon.star size={14} />,
		desc: i18n.t("sourceUi.pages.rules.sections.desc.24"),
	},
	{
		id: "specialEnter",
		label: i18n.t("sourceUi.pages.rules.PerUpEditor.title.5"),
		icon: <Icon.user size={14} />,
		desc: i18n.t("sourceUi.pages.rules.sections.desc.25"),
	},
	{
		id: "ai",
		label: i18n.t("sourceUi.pages.rules.PerUpEditor.title.51"),
		icon: <Icon.ai size={14} />,
		desc: i18n.t("sourceUi.pages.rules.sections.desc.26"),
	},
];

/** 免扰适用于全部订阅推送。只有来源提供直播事件或门槛时才需要直播设置。 */
export function perUpSectionsFor(scope: SubscriptionRuleScope): SectionMeta[] {
	const post = scope.dynamicMsg.length > 0;
	const live = scope.msg.length > 0;
	return subscriptionSectionsOf(scope).flatMap<SectionMeta>((section) => {
		switch (section.id) {
			case "filter":
			case "imageGroup":
			case "dynamicMsg":
				return post ? section : [];
			case "messageLayout":
				return post || live ? section : [];
			case "msg":
				return live ? section : [];
			case "guard":
				return scope.programs.length ? section : [];
			case "summary":
				return scope.summary.length ? section : [];
			case "specialDanmaku":
				return scope.viewerChat ? section : [];
			case "specialEnter":
				return scope.viewerEnter ? section : [];
			case "live":
				return live || scope.superchat || scope.ranked.length ? section : [];
			default:
				return section;
		}
	});
}
