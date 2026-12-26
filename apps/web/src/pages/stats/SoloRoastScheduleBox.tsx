import type { SubscriptionGroup } from "@bilibili-notify/contract";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useState } from "react";
import { useDirtyDraft } from "../../hooks/useDirtyDraft";
import { useT } from "../../i18n";
import { api } from "../../services/api";
import { SUBSCRIPTIONS_QUERY, TARGETS_QUERY } from "../../services/list-queries";
import type { Subscription } from "../../types/domain";
import {
	GROUPS_PATH,
	GROUPS_QUERY_KEY,
	useSubscriptionGroups,
} from "../subscriptions/subscription-groups";
import { RoastScheduleCard, useApprovalReachability } from "./RoastScheduleFields";

/**
 * 这位 UP 或聚合的定时锐评。
 *
 * 与全局那条(`RoastScheduleBox`)并列同一个位置:页头切到某位 UP 或聚合,下面这两张卡就
 * 从「榜单周报 + 榜单锐评」换成「这位的定时锐评 + 这位的锐评」。配置跟着看的人走,
 * 不必再跑去别的页面找。
 *
 * 排程本体住在 `Subscription.roastSchedule` 或 `SubscriptionGroup.roastSchedule`(不是 overrides ——
 * 全局那条排的是榜单周报,这条排的是「单独点评这一位」,两件事各开各的,没有「继承全局」可言)。
 *
 * 表单与全局共用 {@link RoastScheduleFields},字段不会两边漂。
 */
export function SoloRoastScheduleBox({
	subscriptionId,
	name,
}: {
	subscriptionId: string;
	name: string;
}) {
	const tx = useT();

	const qc = useQueryClient();
	const subsQuery = useQuery(SUBSCRIPTIONS_QUERY);
	const groups = useSubscriptionGroups(subsQuery.data);
	const targetsQuery = useQuery(TARGETS_QUERY);
	const group = groups.byId.get(subscriptionId);
	const sub = (subsQuery.data ?? []).find((s) => s.id === subscriptionId);
	const target = group ?? sub;

	const [draft, setDraft] = useState<Subscription["roastSchedule"] | null>(null);
	// `target` 是从列表里找出来的:换一位 UP 或聚合就是另一个对象引用,effect 自然重跑。
	// (Stats 那边还按 id 给这个组件上了 key,换人时整个重挂,这里只是第二道。)
	useEffect(() => {
		if (target) setDraft(target.roastSchedule);
	}, [target]);

	const { canApprove } = useApprovalReachability();

	const save = useMutation({
		// 要发的东西走 variables,不从闭包里捞 —— 闭包捞到的是这一轮渲染的旧值。
		mutationFn: async (next: Subscription["roastSchedule"]) => {
			if (group) {
				await api.patch<SubscriptionGroup>(`${GROUPS_PATH}/${group.id}`, { roastSchedule: next });
				return;
			}
			if (!sub) return;
			// 整份回传:服务端 deepMerge 对数组是整体替换,所以 targets 清空也是
			// 一次真的清除,不必再走 buildPatch。
			await api.patch<Subscription>(`/api/subscriptions/${sub.id}`, { roastSchedule: next });
		},
		onSuccess: () => {
			void qc.invalidateQueries({ queryKey: ["subscriptions"] });
			if (group) void qc.invalidateQueries({ queryKey: GROUPS_QUERY_KEY });
		},
	});

	const baseline = target?.roastSchedule ?? null;
	const saveMutate = save.mutateAsync;
	// 与全局那条共用 pageKey:两者**永远不会同时挂载**(页头选了某位 UP 就没有
	// 榜单那张),同一个 key 不会打架,而灵动岛上「数据统计」也就始终只有一条。
	// code 投影包一层 `roastSchedule`,与字典里那几条 code 对齐。
	useDirtyDraft({
		pageKey: "stats",
		pageLabel: tx("panelUi.pages.stats.SoloRoastScheduleBox.1", { value0: name }),
		draft: draft ? { roastSchedule: draft } : null,
		baseline: baseline ? { roastSchedule: baseline } : null,
		onSave: useCallback(async () => {
			if (draft) await saveMutate(draft);
		}, [draft, saveMutate]),
		onDiscard: useCallback(() => setDraft(baseline), [baseline]),
	});

	if (!target || !draft) return null;

	return (
		<RoastScheduleCard
			title={tx("panelUi.pages.stats.SoloRoastScheduleBox.2")}
			subtitle={tx("panelUi.pages.stats.SoloRoastScheduleBox.3", { value0: name })}
			toggleAriaLabel={tx("panelUi.pages.stats.SoloRoastScheduleBox.4", { value0: name })}
			noun={tx("panelUi.pages.stats.SoloRoastScheduleBox.5")}
			subscriptionId={subscriptionId}
			draft={draft}
			baseline={baseline}
			onChange={setDraft}
			canApprove={canApprove}
			targetName={(id) => (targetsQuery.data ?? []).find((t) => t.id === id)?.name ?? id}
		/>
	);
}
