import { buildPatch } from "@bilibili-notify/internal/patch";
import type { Subscription } from "../../types/domain";
import type { SubscriptionPlatform } from "../subscriptions/subscription-source";
import { ruleOverrides } from "./rule-fields";

export type SubscriptionRulesDraft = Pick<Subscription, "overrides" | "specialViewers">;

export function supportsSpecialViewers(platform: SubscriptionPlatform | undefined) {
	return (
		platform?.features.some((feature) => feature === "viewerChat" || feature === "viewerEnter") ??
		false
	);
}

/** 保存与整条移除走同一份投影。未声明特别关注时，连基线也不投影它，避免发出误删哨兵。 */
export function buildSubscriptionRulesPatch(
	draft: SubscriptionRulesDraft,
	base: SubscriptionRulesDraft,
	platform?: SubscriptionPlatform,
) {
	const viewers = supportsSpecialViewers(platform);
	const project = (value: SubscriptionRulesDraft) => ({
		overrides: ruleOverrides(value.overrides),
		...(viewers ? { specialViewers: value.specialViewers } : {}),
	});
	return buildPatch(project(draft), project(base), { changedOnly: true });
}
