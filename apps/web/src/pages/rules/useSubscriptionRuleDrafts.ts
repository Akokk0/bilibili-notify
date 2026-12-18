import { useMemo } from "react";
import { useSettingsDraft } from "../../hooks/useSettingsDraft";
import type { Subscription } from "../../types/domain";
import type { SubscriptionRulesDraft } from "./overrides-patch";
import { ruleOverrides } from "./rule-fields";

type UpdateDraft = (previous: SubscriptionRulesDraft) => SubscriptionRulesDraft;

/** 全局和订阅复用同一套快照合并语义。只保留规则数据，切换标签不会重新创建草稿。 */
export function useSubscriptionRuleDrafts(subs: readonly Subscription[] | undefined) {
	const baseline = useMemo<Record<string, SubscriptionRulesDraft> | undefined>(
		() =>
			subs &&
			Object.fromEntries(
				subs.map((sub) => [
					sub.id,
					{ overrides: ruleOverrides(sub.overrides), specialViewers: sub.specialViewers },
				]),
			),
		[subs],
	);
	const [drafts, setDrafts] = useSettingsDraft(baseline);
	return useMemo(() => {
		function get(sub: Subscription): SubscriptionRulesDraft {
			return drafts?.[sub.id] ?? baseline?.[sub.id] ?? sub;
		}
		function update(sub: Subscription, change: UpdateDraft) {
			setDrafts((current) => ({
				...current,
				[sub.id]: change(current?.[sub.id] ?? baseline?.[sub.id] ?? sub),
			}));
		}
		function discard(sub: Subscription) {
			update(sub, () => baseline?.[sub.id] ?? sub);
		}
		return { get, update, discard };
	}, [drafts, baseline, setDrafts]);
}

export type SubscriptionRuleDrafts = ReturnType<typeof useSubscriptionRuleDrafts>;
