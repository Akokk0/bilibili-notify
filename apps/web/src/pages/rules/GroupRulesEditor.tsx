import type { SourceEntry, SubscriptionGroup } from "@bilibili-notify/contract";
import { Avatar, HintNote } from "@bilibili-notify/ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { FIELD_LABELS } from "../../config/field-labels";
import { useDirtyDraft } from "../../hooks/useDirtyDraft";
import { useT } from "../../i18n";
import { api } from "../../services/api";
import { SUBSCRIPTIONS_QUERY } from "../../services/list-queries";
import type { OverridesShape, Subscription } from "../../types/domain";
import { displayName, profileAvatarUrl, subscriptionColor } from "../subscriptions/helpers";
import { GROUPS_PATH } from "../subscriptions/subscription-groups";
import {
	extraLabelOf,
	featureLabelOf,
	subscriptionPlatformOf,
} from "../subscriptions/subscription-source";
import { projectPerUpIsland } from "./perup-island";
import { ruleOverrides, stripRuleOverrides } from "./rule-fields";
import { subscriptionRuleScope, type SubscriptionRuleScope } from "./section-scope";
import { perUpSectionsFor, type SectionId } from "./sections";
import {
	SubscriptionRuleFields,
	type SubscriptionRulesEditorProps,
} from "./SubscriptionRulesEditor";

/** 同一分类里成员支持的能力可能不同，按来源能力标注适用选项，不受当前开关影响。 */
function supportedOptions(section: SectionId, scope: SubscriptionRuleScope) {
	const messages = scope.msg.map((key) => featureLabelOf(key, undefined));
	switch (section) {
		case "msg":
			return messages;
		case "live":
			return [
				...messages,
				...(scope.timing.liveStart.includes("isRestrictedLiveFilterEnabled")
					? [FIELD_LABELS["liveStart.isRestrictedLiveFilterEnabled"].label]
					: []),
				...(scope.superchat ? [featureLabelOf("superchat", undefined)] : []),
				...scope.ranked.map(({ program }) => program.name),
			];
		case "guard":
			return scope.programs.map((program) => program.name);
		case "summary":
			return scope.summary.map((key) => extraLabelOf(key === "liveSummary" ? key : "wordcloud"));
		case "messageLayout":
			return scope.dynamicMsg.length ? [featureLabelOf("post", undefined), ...messages] : messages;
		default:
			return [];
	}
}

export function groupRuleMeta(
	members: readonly Subscription[],
	sources: readonly SourceEntry[] | undefined,
) {
	const rows = members.map((sub) => {
		const platform = subscriptionPlatformOf(sub.identity, sources);
		const scope = subscriptionRuleScope(platform);
		return {
			name: `${platform.label} · ${displayName(sub, platform)}`,
			features: platform.features,
			extras: platform.supportedExtras,
			scope,
			sections: perUpSectionsFor(scope),
		};
	});
	const programs = rows.flatMap((r) => r.scope.programs);
	const scope = subscriptionRuleScope({
		features: [...new Set(rows.flatMap((r) => r.features))],
		supportsLiveAccessCheck: rows.some((r) =>
			r.scope.timing.liveStart.includes("isRestrictedLiveFilterEnabled"),
		),
		supportedExtras: [
			...new Set(rows.filter((r) => r.scope.msg.includes("liveEnd")).flatMap((r) => r.extras)),
		],
		membershipPrograms: [...new Map(programs.map((p) => [p.id, p])).values()],
	});
	const sections = perUpSectionsFor(scope).filter(
		(s) => s.id !== "specialDanmaku" && s.id !== "specialEnter",
	);
	const applicableLabel = (sectionId: SectionId, separator: string) => {
		const applicable = rows
			.filter((r) => r.sections.some((s) => s.id === sectionId))
			.map(({ name, scope: member }) => ({
				name,
				options: supportedOptions(sectionId, member).join(" / "),
			}));
		const mixed = applicable.some((row) => row.options !== applicable[0]?.options);
		return applicable
			.map(({ name, options }) => (mixed && options ? `${name} (${options})` : name))
			.join(separator);
	};
	return { scope, sections, applicableLabel };
}

type UpdateGroupDraft = (previous: OverridesShape) => OverridesShape;

/** 按聚合 id 保存本地规则草稿；不套用 merge-patch，避免误删聚合 overrides。 */
export function useGroupRuleDrafts(groups: readonly SubscriptionGroup[] | undefined) {
	const [drafts, setDrafts] = useState<Record<string, OverridesShape>>({});
	const baselines = useMemo(
		() =>
			new Map(
				(groups ?? []).map((group) => [
					group.id,
					{ source: group.overrides, rules: ruleOverrides(group.overrides) },
				]),
			),
		[groups],
	);
	return useMemo(() => {
		function get(group: SubscriptionGroup): OverridesShape {
			return drafts[group.id] ?? baselines.get(group.id)?.rules ?? ruleOverrides(group.overrides);
		}
		function update(group: SubscriptionGroup, change: UpdateGroupDraft) {
			setDrafts((current) => {
				const prev =
					current[group.id] ?? baselines.get(group.id)?.rules ?? ruleOverrides(group.overrides);
				return { ...current, [group.id]: change(prev) };
			});
		}
		function discard(group: SubscriptionGroup) {
			setDrafts((current) => {
				if (!(group.id in current)) return current;
				const next = { ...current };
				delete next[group.id];
				return next;
			});
		}
		function hasDraft(groupId: string): boolean {
			return groupId in drafts;
		}
		return { get, update, discard, hasDraft };
	}, [drafts, baselines]);
}

export type GroupRuleDrafts = ReturnType<typeof useGroupRuleDrafts>;

export type GroupRulesEditorProps = Omit<
	SubscriptionRulesEditorProps,
	"sub" | "drafts" | "platform"
> & {
	group: SubscriptionGroup;
	members: readonly Subscription[];
	sources: readonly SourceEntry[] | undefined;
	drafts: GroupRuleDrafts;
};

export function GroupRulesEditor({
	group,
	members,
	sources,
	drafts,
	section,
	...fields
}: GroupRulesEditorProps) {
	const tx = useT();
	const qc = useQueryClient();
	const face = members.find((m) => m.id === group.avatarSubscriptionId) ?? members[0];
	const color = face
		? subscriptionColor(face, subscriptionPlatformOf(face.identity, sources))
		: "var(--color-bn-pink)";
	const meta = useMemo(() => groupRuleMeta(members, sources), [members, sources]);
	const draftOverrides = drafts.get(group);
	const baselineOverrides = useMemo(() => ruleOverrides(group.overrides), [group.overrides]);

	const save = useMutation({
		mutationFn: async () => {
			await api.patch(`${GROUPS_PATH}/${group.id}`, {
				overrides: {
					...stripRuleOverrides(group.overrides),
					...ruleOverrides(draftOverrides),
				},
			});
		},
		onSuccess: async () => {
			await qc.invalidateQueries({ queryKey: SUBSCRIPTIONS_QUERY.queryKey });
			drafts.discard(group);
		},
	});

	const islandDraft = useMemo(() => projectPerUpIsland(draftOverrides, []), [draftOverrides]);
	const islandBaseline = useMemo(
		() => projectPerUpIsland(baselineOverrides, []),
		[baselineOverrides],
	);
	useDirtyDraft({
		pageKey: "rules-group",
		pageLabel: group.name,
		draft: islandDraft,
		baseline: islandBaseline,
		onSave: () => save.mutateAsync(),
		onDiscard: () => drafts.discard(group),
	});

	const names = meta.applicableLabel(section, tx("subs.new.acceptsSeparator"));

	return (
		<div className="space-y-4">
			<div
				className="bn-glass flex items-center gap-3 rounded-bn-card p-4 shadow-bn-card"
				style={{
					background: `linear-gradient(135deg, color-mix(in srgb, ${color} 13%, transparent), var(--bn-glass-bg))`,
					borderColor: `color-mix(in srgb, ${color} 20%, transparent)`,
				}}
			>
				<Avatar
					name={group.name}
					color={color}
					size={48}
					url={face ? profileAvatarUrl(face.cachedProfile) : undefined}
					ring
				/>
				<div className="min-w-0 flex-1">
					<div className="text-bn-md font-bold text-bn-text-primary">{group.name}</div>
					<div className="text-bn-sm text-bn-text-secondary">
						{tx("subs.groups.overview", { count: members.length })} · {tx("subs.groups.rulesHint")}
					</div>
				</div>
			</div>

			{names ? <HintNote tone="neutral">{tx("subs.groups.applies", { names })}</HintNote> : null}

			<SubscriptionRuleFields
				{...fields}
				section={section}
				scope={meta.scope}
				overrides={draftOverrides}
				onChange={(change) => drafts.update(group, change)}
			/>
		</div>
	);
}
