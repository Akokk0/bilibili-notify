import type { SubscriptionGroup, SubscriptionTag } from "@bilibili-notify/contract";
import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { api } from "../../services/api";
import {
	DEFAULT_FEATURE_FLAGS,
	type Subscription,
	type FeatureFlagValues,
} from "../../types/domain";
import { displayName } from "./helpers";
import type { SubscriptionPlatform } from "./subscription-source";

export const GROUPS_PATH = "/api/subscriptions/groups";
export const GROUPS_QUERY_KEY = ["subscriptions", "groups"] as const;
export function useSubscriptionGroups(subs: readonly Subscription[] | undefined) {
	const query = useQuery({
		queryKey: GROUPS_QUERY_KEY,
		queryFn: () => api.get<SubscriptionGroup[]>(GROUPS_PATH),
		enabled: subs?.some((sub) => sub.subscriptionGroupId) ?? false,
	});
	const byId = useMemo(() => new Map(query.data?.map((group) => [group.id, group])), [query.data]);
	const missing =
		subs?.some((sub) => sub.subscriptionGroupId && !byId.has(sub.subscriptionGroupId)) ?? false;
	return { byId, loading: missing && query.isFetching, error: missing && !query.isFetching };
}

export type SubscriptionItem = {
	id: string;
	group?: SubscriptionGroup;
	members: Subscription[];
	enabled: boolean;
	tagIds: string[];
};

export function subscriptionItems(
	subs: Subscription[],
	byId: ReadonlyMap<string, SubscriptionGroup>,
): SubscriptionItem[] {
	const items: SubscriptionItem[] = [];
	const seen = new Map<string, SubscriptionItem>();
	for (const sub of subs) {
		const group = sub.subscriptionGroupId ? byId.get(sub.subscriptionGroupId) : undefined;
		if (!group) {
			// 订阅与聚合分开读取。只拿到成员时无法判断总开关，不临时当成独立订阅。
			if (sub.subscriptionGroupId) continue;
			items.push({ id: sub.id, enabled: sub.enabled, tagIds: sub.tagIds, members: [sub] });
			continue;
		}
		let item = seen.get(group.id);
		if (!item) {
			item = {
				id: "groups/" + group.id,
				group,
				enabled: group.enabled,
				tagIds: group.tagIds,
				members: [],
			};
			seen.set(group.id, item);
			items.push(item);
		}
		item.members.push(sub);
	}
	for (const item of seen.values()) {
		item.tagIds = [...new Set([...item.tagIds, ...item.members.flatMap((sub) => sub.tagIds)])];
		item.enabled = item.enabled && item.members.some((sub) => sub.enabled);
	}
	return items;
}

export function accountMatches(
	sub: Subscription,
	q: string,
	platform: SubscriptionPlatform,
	tags: readonly SubscriptionTag[],
) {
	return (
		[
			displayName(sub, platform),
			sub.identity.externalId,
			sub.cachedProfile?.displayId,
			sub.notes,
			platform.label,
			sub.id,
		].some((value) => value?.toLowerCase().includes(q)) ||
		tags.some((tag) => sub.tagIds.includes(tag.id) && tag.name.toLowerCase().includes(q))
	);
}

export function inheritedFeatures(
	group: SubscriptionGroup | undefined,
	defaults: FeatureFlagValues = DEFAULT_FEATURE_FLAGS,
): FeatureFlagValues {
	const features = group?.overrides.features;
	return features
		? { ...defaults, ...features, extras: { ...defaults.extras, ...features.extras } }
		: defaults;
}
