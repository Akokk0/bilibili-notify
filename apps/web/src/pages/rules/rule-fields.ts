import type { OverridesShape, Subscription } from "../../types/domain";
import type { GlobalDefaults, GlobalSettings } from "../../types/globals";

// 只列高级规则拥有的字段。订阅开关、统计和卡片即使出现在同一份 overrides 里也不能写回或清除。
const commonKeys = [
	"filters",
	"schedule",
	"liveStart",
	"liveStreaming",
	"superchat",
	"membership",
	"templates",
	"imageGroup",
	"messageLayout",
] as const satisfies readonly (keyof OverridesShape & keyof GlobalDefaults)[];
const subscriptionKeys = [...commonKeys, "ai"] as const;
export type SubscriptionRuleKey = (typeof subscriptionKeys)[number];

function pick<T extends object, K extends keyof T>(source: T, keys: readonly K[]): Pick<T, K> {
	return Object.fromEntries(
		keys.filter((key) => source[key] !== undefined).map((key) => [key, source[key]]),
	) as Pick<T, K>;
}

/**
 * 文字模板输入框的下发值(ADR-0037 决策 10):编辑到与当前语言的默认一字不差 = 回到「没存」(`null` 删键),
 * 否则存主人写的这句。草稿合并认 `null` 删键,`buildPatch` 据此下发 `null`。
 */
export function templateValueToStore(value: string, factoryText: string): string | null {
	return value === factoryText ? null : value;
}

export function ruleOverrides(overrides: OverridesShape) {
	return pick(overrides, subscriptionKeys);
}

export function stripRuleOverrides(overrides: OverridesShape): OverridesShape {
	const next: OverridesShape = { ...overrides };
	for (const key of subscriptionKeys) delete next[key];
	return next;
}

export function hasGroupRuleCustomization(overrides: OverridesShape): boolean {
	return subscriptionKeys.some((key) => overrides[key] !== undefined);
}

export function hasRuleCustomization(sub: Pick<Subscription, "overrides" | "specialViewers">) {
	return sub.specialViewers.length > 0 || hasGroupRuleCustomization(sub.overrides);
}

export function globalRules(
	defaults: GlobalDefaults,
	templatesSeen: GlobalSettings["templatesSeen"],
) {
	return {
		defaults: {
			...pick(defaults, commonKeys),
			features: { liveStreaming: defaults.features.liveStreaming },
		},
		templatesSeen,
	};
}

export function projectGlobalIsland(
	defaults: GlobalDefaults,
	seen: GlobalSettings["templatesSeen"],
) {
	const {
		defaults: { filters, ...rules },
		templatesSeen,
	} = globalRules(defaults, seen);
	return { ...filters, ...rules, templatesSeen };
}
