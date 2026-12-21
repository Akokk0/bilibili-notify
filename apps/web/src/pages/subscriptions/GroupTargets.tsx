import {
	creatorAccountLabel,
	type SourceEntry,
	type SubscriptionGroupDelivery,
} from "@bilibili-notify/contract";
import { Btn, EmptyNote, TSelect } from "@bilibili-notify/ui";
import { useState } from "react";
import { targetDisplay } from "../../components/target-display";
import { useT } from "../../i18n";
import { FEATURE_KEYS, type FeatureFlagValues, type Subscription } from "../../types/domain";
import { displayName } from "./helpers";
import { subscriptionPlatformOf } from "./subscription-source";
import {
	GroupMemberTarget,
	inferCustomSet,
	setMemberMode,
	type SubscriptionDialogProps,
} from "./SubscriptionDialog";

export type TargetInputs = Pick<
	SubscriptionDialogProps,
	"connections" | "capabilities" | "targets" | "globalFeatures"
>;
type Draft = { base: Subscription; current: Subscription; custom: Set<string> };
type Drafts = Map<string, Draft>;

function delivery({ routing, extraTargets }: Subscription) {
	return { routing, extraTargets };
}

export function groupDeliveries(drafts: Drafts, ids: string[]): SubscriptionGroupDelivery[] {
	const result: SubscriptionGroupDelivery[] = [];
	for (const [id, { base, current }] of drafts) {
		if (!ids.includes(id)) continue;
		const before = delivery(base);
		const after = delivery(current);
		if (JSON.stringify(before) !== JSON.stringify(after)) result.push({ id, before, after });
	}
	return result;
}

export function useGroupTargets() {
	return useState<Drafts>(() => new Map());
}

export function GroupTargets({
	members,
	sources,
	inputs,
	drafts,
	onChange,
	features,
}: {
	members: Subscription[];
	sources: readonly SourceEntry[] | undefined;
	inputs: TargetInputs;
	drafts: Drafts;
	onChange: (drafts: Drafts) => void;
	features: FeatureFlagValues;
}) {
	const t = useT();
	const { targets, connections, capabilities } = inputs;
	const [selected, select] = useState("");
	const target = targets.find((item) => item.id === selected) ?? targets[0];
	if (!target)
		return <EmptyNote size="sm">{t("sourceUi.pages.up.UpDialog.UpDialog.22")}</EmptyNote>;
	if (!members.length) return <EmptyNote size="sm">{t("subs.groups.pickFirst")}</EmptyNote>;
	const id = target.id;
	const rows = members.map((member) => {
		const draft = drafts.get(member.id) ?? {
			base: member,
			current: member,
			custom: inferCustomSet(member, targets),
		};
		const attached =
			draft.custom.has(id) || FEATURE_KEYS.some((k) => draft.current.routing[k].includes(id));
		return { draft, attached };
	});
	function attach(items: typeof rows) {
		const next = new Map(drafts);
		for (const { draft, attached } of items) {
			if (!attached)
				next.set(draft.base.id, {
					...draft,
					current: setMemberMode(draft.current, id, false, features),
				});
		}
		onChange(next);
	}
	return (
		<div className="space-y-3">
			<TSelect
				full
				ariaLabel={t("stats.push.target")}
				value={id}
				options={targets.map((item) => targetDisplay(item, connections ?? []))}
				onChange={select}
			/>
			<p className="text-bn-xs text-bn-text-secondary">{t("subs.groups.routeHint")}</p>
			{rows.every((row) => !row.attached) && (
				<Btn variant="outline" size="sm" onClick={() => attach(rows)}>
					{t("subs.groups.routeAll")}
				</Btn>
			)}
			{rows.map((row) => {
				const { draft, attached } = row;
				const sub = draft.current;
				const platform = subscriptionPlatformOf(sub.identity, sources);
				return (
					<section key={sub.id} className="space-y-1">
						<div className="truncate text-bn-xs text-bn-text-secondary tabular-nums">
							{creatorAccountLabel(
								sub.identity,
								{ label: platform.label },
								sub.cachedProfile?.displayId,
							)}
						</div>
						{attached ? (
							<GroupMemberTarget
								sub={sub}
								target={target}
								platform={platform}
								connections={connections}
								capabilities={capabilities}
								globalFeatures={features}
								custom={draft.custom.has(id)}
								onChange={(current, mode) => {
									const custom = new Set(draft.custom);
									if (mode) custom.add(id);
									else custom.delete(id);
									onChange(new Map(drafts).set(sub.id, { ...draft, current, custom }));
								}}
							/>
						) : (
							<div className="flex items-center justify-between gap-2 rounded-lg border border-bn-border p-3">
								<span className="truncate font-semibold text-bn-sm">
									{displayName(sub, platform)}
								</span>
								<Btn size="sm" variant="outline" onClick={() => attach([row])}>
									{t("subs.groups.routeOne")}
								</Btn>
							</div>
						)}
					</section>
				);
			})}
		</div>
	);
}
