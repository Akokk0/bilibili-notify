import {
	creatorAccountLabel,
	type SourceEntry,
	type SubscriptionGroupDelivery,
} from "@bilibili-notify/contract";
import {
	AddButton,
	Avatar,
	Btn,
	EmptyNote,
	HintNote,
	Icon,
	IconButton,
	MenuItem,
	Pill,
} from "@bilibili-notify/ui";
import { useState } from "react";
import { DescriptorIcon } from "../../components/platform-meta";
import { TargetLabel, targetDisplay } from "../../components/target-display";
import { useT } from "../../i18n";
import { FEATURE_KEYS, type FeatureFlagValues, type Subscription } from "../../types/domain";
import type { LiveStartSettings } from "../../types/globals";
import { displayName, profileAvatarUrl, subscriptionColor } from "./helpers";
import { subscriptionPlatformOf } from "./subscription-source";
import { SubscriptionFeatures } from "./SubscriptionCard";
import {
	detachTargetFromDraft,
	GroupMemberTarget,
	inferCustomSet,
	SectionHeader,
	setMemberExtraFeature,
	setMemberFeature,
	setMemberMode,
	setMemberRestrictedLiveFilter,
	stableStr,
	type SubscriptionDialogProps,
	SubscriptionFeatureSwitches,
} from "./SubscriptionDialog";

export type TargetInputs = Pick<
	SubscriptionDialogProps,
	"connections" | "capabilities" | "targets" | "globalFeatures"
>;
type Draft = { base: Subscription; current: Subscription; custom: Set<string> };
type Drafts = Map<string, Draft>;

function delivery(sub: Subscription) {
	return {
		routing: sub.routing,
		...(sub.independentTargets ? { independentTargets: sub.independentTargets } : {}),
		extraTargets: sub.extraTargets,
		...(sub.pausedChanges ? { pausedChanges: sub.pausedChanges } : {}),
		...(sub.overrides.features !== undefined ? { features: sub.overrides.features } : {}),
		...(sub.overrides.liveStart?.isRestrictedLiveFilterEnabled !== undefined
			? { isRestrictedLiveFilterEnabled: sub.overrides.liveStart.isRestrictedLiveFilterEnabled }
			: {}),
	};
}

export function groupDeliveries(drafts: Drafts, ids: string[]): SubscriptionGroupDelivery[] {
	const result: SubscriptionGroupDelivery[] = [];
	for (const [id, { base, current }] of drafts) {
		if (!ids.includes(id)) continue;
		const before = delivery(base);
		const after = delivery(current);
		if (stableStr(before) !== stableStr(after)) result.push({ id, before, after });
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
	liveStart,
	avatarUrls,
}: {
	members: Subscription[];
	sources: readonly SourceEntry[] | undefined;
	inputs: TargetInputs;
	drafts: Drafts;
	onChange: (drafts: Drafts) => void;
	features: FeatureFlagValues;
	liveStart: LiveStartSettings;
	avatarUrls?: ReadonlyMap<string, string>;
}) {
	const t = useT();
	const { targets, connections, capabilities } = inputs;
	const [showPicker, setShowPicker] = useState(false);
	const [expandedFeatures, setExpandedFeatures] = useState<Set<string>>(() => new Set());
	if (!members.length) return <EmptyNote size="sm">{t("subs.groups.pickFirst")}</EmptyNote>;

	const memberDrafts = members.map((member) => {
		const draft = drafts.get(member.id) ?? {
			base: member,
			current: member,
			custom: inferCustomSet(member, targets),
		};
		return { member, draft };
	});

	function updateMember(draft: Draft, updater: (sub: Subscription) => Subscription) {
		onChange(new Map(drafts).set(draft.base.id, { ...draft, current: updater(draft.current) }));
	}

	function toggleExpanded(id: string) {
		setExpandedFeatures((prev) => {
			const next = new Set(prev);
			if (next.has(id)) next.delete(id);
			else next.add(id);
			return next;
		});
	}

	const isAttached = (draft: Draft, targetId: string) =>
		draft.custom.has(targetId) ||
		FEATURE_KEYS.some((k) => draft.current.routing[k].includes(targetId));

	const activeTargets = targets.filter((target) =>
		memberDrafts.some(({ draft }) => isAttached(draft, target.id)),
	);
	const unattachedTargets = targets.filter(
		(target) => !activeTargets.some((active) => active.id === target.id),
	);

	function attach(items: typeof memberDrafts, targetId: string) {
		const next = new Map(drafts);
		for (const { draft } of items) {
			if (!isAttached(draft, targetId)) {
				next.set(draft.base.id, {
					...draft,
					current: setMemberMode(draft.current, targetId, false, features),
				});
			}
		}
		onChange(next);
	}

	function detachAll(items: typeof memberDrafts, targetId: string) {
		const next = new Map(drafts);
		for (const { draft } of items) {
			if (!isAttached(draft, targetId)) continue;
			const custom = new Set(draft.custom);
			custom.delete(targetId);
			next.set(draft.base.id, {
				...draft,
				current: detachTargetFromDraft(draft.current, targetId),
				custom,
			});
		}
		onChange(next);
	}

	return (
		<div className="space-y-4">
			{/* Section 1: per-member default subscription items */}
			<section>
				<SectionHeader label={t("sourceUi.pages.up.UpDialog.label.20")} />
				<p className="mb-2 text-bn-xs text-bn-text-secondary">{t("subs.groups.featuresHint")}</p>
				<div className="divide-y divide-bn-border-subtle overflow-hidden rounded-lg border border-bn-border bg-bn-surface">
					{memberDrafts.map(({ draft }) => {
						const sub = draft.current;
						const platform = subscriptionPlatformOf(sub.identity, sources);
						const name = displayName(sub, platform);
						const color = subscriptionColor(sub, platform);
						const open = expandedFeatures.has(sub.id);
						return (
							<div key={sub.id}>
								<div className="flex items-center gap-2.5 px-3.5 py-2.5">
									<Avatar
										name={name}
										color={color}
										url={avatarUrls?.get(sub.id) ?? profileAvatarUrl(sub.cachedProfile)}
										size={28}
									/>
									<div className="min-w-0 flex-1">
										<div className="flex min-w-0 flex-wrap items-center gap-1.5">
											{platform.showBadge ? (
												<span
													role="img"
													aria-label={platform.label}
													title={platform.label}
													className="inline-flex shrink-0 items-center"
												>
													{platform.icon ? (
														<DescriptorIcon
															descriptor={{
																icon: platform.icon,
																color: platform.color ?? "var(--color-bn-inactive)",
																shortLabel: platform.shortLabel ?? platform.label,
															}}
															size={14}
														/>
													) : (
														<Icon.globe size={14} />
													)}
												</span>
											) : null}
											<span className="truncate text-bn-sm font-semibold text-bn-text-primary">
												{name}
											</span>
											<span className="truncate text-bn-xs tabular-nums text-bn-text-tertiary">
												{creatorAccountLabel(sub.identity, platform, sub.cachedProfile?.displayId)}
											</span>
										</div>
										<div className="mt-1.5">
											<SubscriptionFeatures
												sub={sub}
												platform={platform}
												globalFeatures={features}
											/>
										</div>
									</div>
									{platform.features.length > 0 ? (
										<Btn
											size="sm"
											variant="outline"
											ariaExpanded={open}
											onClick={() => toggleExpanded(sub.id)}
										>
											{open ? t("subs.groups.collapseFeatures") : t("subs.groups.editFeatures")}
										</Btn>
									) : null}
								</div>
								{open ? (
									<div className="border-t border-bn-border-subtle bg-bn-surface-muted p-3">
										<SubscriptionFeatureSwitches
											sub={sub}
											platform={platform}
											globalFeatures={features}
											globalLiveStart={liveStart}
											scopeName={name}
											onToggleFeature={(k, on) =>
												updateMember(draft, (cur) => setMemberFeature(cur, k, on, features))
											}
											onToggleExtra={(k, on) =>
												updateMember(draft, (cur) => setMemberExtraFeature(cur, k, on, features))
											}
											onToggleRestrictedLive={(on) =>
												updateMember(draft, (cur) =>
													setMemberRestrictedLiveFilter(cur, on, liveStart),
												)
											}
										/>
									</div>
								) : null}
							</div>
						);
					})}
				</div>
			</section>

			{/* Section 2: push targets */}
			<section className="space-y-3">
				<SectionHeader label={t("stats.push.target")} />
				{!targets.length ? (
					<EmptyNote size="sm">{t("sourceUi.pages.up.UpDialog.UpDialog.22")}</EmptyNote>
				) : (
					<>
						<HintNote tone="neutral">{t("subs.groups.routeHint")}</HintNote>

						{activeTargets.length === 0 ? (
							<EmptyNote size="sm">{t("subs.groups.noTargets")}</EmptyNote>
						) : (
							activeTargets.map((target) => {
								const rows = memberDrafts.map((item) => ({
									...item,
									attached: isAttached(item.draft, target.id),
								}));
								const attachedCount = rows.filter((row) => row.attached).length;
								return (
									<section
										key={target.id}
										className="overflow-hidden rounded-lg border border-bn-border bg-bn-surface"
									>
										<div className="flex flex-wrap items-center gap-2 border-b border-bn-border-subtle bg-bn-surface-muted px-3.5 py-2.5">
											<div className="min-w-0 flex-1">
												<TargetLabel target={target} connections={connections ?? []} />
											</div>
											<Pill color="var(--color-bn-inactive)" subtle size="sm">
												{t("subs.groups.targetCoverage", {
													active: attachedCount,
													total: members.length,
												})}
											</Pill>
											{attachedCount < members.length ? (
												<Btn variant="outline" size="sm" onClick={() => attach(rows, target.id)}>
													{attachedCount === 0
														? t("subs.groups.routeAll")
														: t("subs.groups.routeRest")}
												</Btn>
											) : null}
											<IconButton
												icon={<Icon.close size={12} />}
												label={t("subs.groups.removeTargetAll", { name: target.name })}
												size="sm"
												tone="danger"
												shape="pill"
												onClick={() => detachAll(rows, target.id)}
											/>
										</div>
										<div className="divide-y divide-bn-border-subtle">
											{rows.map((row) => {
												const { draft, attached } = row;
												const sub = draft.current;
												const platform = subscriptionPlatformOf(sub.identity, sources);
												const name = displayName(sub, platform);
												if (attached) {
													return (
														<GroupMemberTarget
															key={sub.id}
															sub={sub}
															target={target}
															platform={platform}
															connections={connections}
															capabilities={capabilities}
															globalFeatures={features}
															custom={draft.custom.has(target.id)}
															avatarUrl={
																avatarUrls?.get(sub.id) ?? profileAvatarUrl(sub.cachedProfile)
															}
															featuresBadge={
																<SubscriptionFeatures
																	sub={sub}
																	platform={platform}
																	globalFeatures={features}
																/>
															}
															onChange={(current, mode) => {
																const custom = new Set(draft.custom);
																if (mode) custom.add(target.id);
																else custom.delete(target.id);
																onChange(
																	new Map(drafts).set(sub.id, { ...draft, current, custom }),
																);
															}}
														/>
													);
												}
												return (
													<div
														key={sub.id}
														className="flex items-center gap-2.5 px-3.5 py-2.5 opacity-75"
													>
														<Avatar
															name={name}
															color={subscriptionColor(sub, platform)}
															url={avatarUrls?.get(sub.id) ?? profileAvatarUrl(sub.cachedProfile)}
															size={28}
														/>
														<div className="min-w-0 flex-1">
															<div className="flex min-w-0 items-center gap-1.5">
																{platform.showBadge ? (
																	<span
																		role="img"
																		aria-label={platform.label}
																		title={platform.label}
																		className="inline-flex shrink-0 items-center"
																	>
																		{platform.icon ? (
																			<DescriptorIcon
																				descriptor={{
																					icon: platform.icon,
																					color: platform.color ?? "var(--color-bn-inactive)",
																					shortLabel: platform.shortLabel ?? platform.label,
																				}}
																				size={14}
																			/>
																		) : (
																			<Icon.globe size={14} />
																		)}
																	</span>
																) : null}
																<span className="truncate text-bn-sm font-semibold text-bn-text-primary">
																	{name}
																</span>
															</div>
															<div className="mt-0.5 truncate text-bn-xs tabular-nums text-bn-text-tertiary">
																{creatorAccountLabel(
																	sub.identity,
																	{ label: platform.label },
																	sub.cachedProfile?.displayId,
																)}
															</div>
														</div>
														<Btn
															size="sm"
															variant="outline"
															onClick={() => attach([row], target.id)}
														>
															{t("subs.groups.routeOne")}
														</Btn>
													</div>
												);
											})}
										</div>
									</section>
								);
							})
						)}

						{unattachedTargets.length > 0 ? (
							showPicker ? (
								<div className="rounded-lg border border-bn-border bg-bn-surface p-3">
									<div className="mb-2.5 flex items-center justify-between">
										<span className="text-bn-xs font-semibold text-bn-text-primary">
											{t("sourceUi.pages.up.UpDialog.UpDialog.24")}
										</span>
										<Btn size="sm" variant="ghost" onClick={() => setShowPicker(false)}>
											{t("subs.new.cancel")}
										</Btn>
									</div>
									<div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
										{unattachedTargets.map((target) => {
											const display = targetDisplay(target, connections ?? []);
											return (
												<div
													key={target.id}
													title={`${display.label} · ${display.description}`}
													className="min-w-0 overflow-hidden rounded-lg border border-dashed border-bn-inactive/50 bg-bn-surface transition-colors hover:border-bn-pink/40 focus-within:border-bn-pink"
												>
													<MenuItem
														ariaLabel={`${display.label} · ${display.description}`}
														onClick={() => {
															attach(memberDrafts, target.id);
															setShowPicker(false);
														}}
													>
														<span aria-hidden="true" className="shrink-0">
															{display.icon}
														</span>
														<span className="min-w-0 flex-1">
															<span className="block truncate font-semibold">{display.label}</span>
															<span className="block truncate text-bn-xs text-bn-text-tertiary">
																{display.description}
															</span>
														</span>
														<span
															aria-hidden="true"
															className="grid size-6 shrink-0 place-items-center rounded-full bg-bn-pink/10 text-bn-pink"
														>
															<Icon.plus size={12} />
														</span>
													</MenuItem>
												</div>
											);
										})}
									</div>
								</div>
							) : (
								<AddButton block onClick={() => setShowPicker(true)}>
									<Icon.plus size={12} />
									{t("sourceUi.pages.up.UpDialog.UpDialog.25", {
										count: unattachedTargets.length,
									})}
								</AddButton>
							)
						) : null}
					</>
				)}
			</section>
		</div>
	);
}
