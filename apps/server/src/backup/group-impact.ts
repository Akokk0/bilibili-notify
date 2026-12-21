import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { ImportResult } from "@bilibili-notify/contract";
import type { CurrentState, FoldedSections, ImportPlan } from "./restore.js";

/** 预演和最终提交均在配置写锁内根据真实终态计算。客户端不需要看到规则正文。 */
export function groupImpact(
	current: CurrentState,
	next: FoldedSections,
	plan: ImportPlan,
): ImportResult["groupImpact"] {
	if (!next.subscriptionGroups) return;
	const groups = current.subscriptionGroups ?? [];
	const before = new Map(groups.map((group) => [group.id, group]));
	const after = new Map(next.subscriptionGroups.map((group) => [group.id, group]));
	const removed = groups.filter((group) => !after.has(group.id)).map((group) => group.name);
	const replaced = groups
		.filter((group) => after.has(group.id) && !isDeepStrictEqual(after.get(group.id), group))
		.map((group) => group.name);
	const prior = new Map(current.subscriptions.map((sub) => [sub.id, sub]));
	const resumed = [];
	const rulesChanged = [];
	const conflicts = plan.conflicts ?? [];
	const changed = [];
	for (const sub of next.subscriptions ?? []) {
		const old = prior.get(sub.id);
		if (!old || (!old.subscriptionGroupId && !sub.subscriptionGroupId)) continue;
		if (old.subscriptionGroupId !== sub.subscriptionGroupId) {
			changed.push({
				identity: sub.identity,
				from: before.get(old.subscriptionGroupId ?? "")?.name,
				to: after.get(sub.subscriptionGroupId ?? "")?.name,
			});
		}
		if (Object.keys(old.overrides).length && !isDeepStrictEqual(old.overrides, sub.overrides))
			rulesChanged.push(sub.identity);
		const wasActive =
			old.enabled && (!old.subscriptionGroupId || before.get(old.subscriptionGroupId)?.enabled);
		if (
			!wasActive &&
			sub.enabled &&
			(!sub.subscriptionGroupId || after.get(sub.subscriptionGroupId)?.enabled)
		)
			resumed.push(sub.identity);
	}
	if (
		!removed.length &&
		!replaced.length &&
		!rulesChanged.length &&
		!resumed.length &&
		!changed.length &&
		!conflicts.length
	)
		return;
	const revision = createHash("sha256")
		.update(
			JSON.stringify([
				groups,
				current.subscriptions,
				next.subscriptionGroups,
				next.subscriptions,
				conflicts,
				plan.connections.delete,
				plan.targets.delete,
			]),
		)
		.digest("hex");
	return { removed, replaced, rulesChanged, resumed, revision, conflicts, changed };
}
