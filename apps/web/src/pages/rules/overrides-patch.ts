import { buildPatch } from "@bilibili-notify/internal/patch";
import type { FeatureKey, Subscription } from "../../types/domain";
import { ruleOverrides } from "./rule-fields";

export type SubscriptionRulesDraft = Pick<Subscription, "overrides" | "specialViewers">;

export function supportsSpecialViewers(features: readonly FeatureKey[] | undefined) {
	return (
		features?.some((feature) => feature === "viewerChat" || feature === "viewerEnter") ?? false
	);
}

/** 保存与整条移除走同一份投影。未声明特别关注时，连基线也不投影它，避免发出误删哨兵。 */
export function buildSubscriptionRulesPatch(
	draft: SubscriptionRulesDraft,
	base: SubscriptionRulesDraft,
	features?: readonly FeatureKey[],
) {
	const viewers = supportsSpecialViewers(features);
	const project = (value: SubscriptionRulesDraft) => ({
		overrides: ruleOverrides(value.overrides),
		...(viewers ? { specialViewers: value.specialViewers } : {}),
	});
	return buildPatch(project(draft), project(base), { changedOnly: true });
}
