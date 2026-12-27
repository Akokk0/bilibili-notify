import {
	creatorAccountLabel,
	type SourceEntry,
	type SubscriptionCreateRequest,
	type SubscriptionGroup,
	type SubscriptionGroupCreateRequest,
	type SubscriptionGroupPatchRequest,
	type SubscriptionTag,
} from "@bilibili-notify/contract";
import { DEFAULT_LIVE_START } from "@bilibili-notify/internal/live-monitor";
import {
	Avatar,
	Btn,
	CheckRow,
	ConfirmDialog,
	EmptyNote,
	ErrorNote,
	HintNote,
	Icon,
	IconButton,
	Input,
	ModalShell,
	Picker,
	Pill,
	TInput,
} from "@bilibili-notify/ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { useCoreSettings } from "../../hooks/useSettings";
import { useT } from "../../i18n";
import { api } from "../../services/api";
import { newId, type Subscription } from "../../types/domain";
import { groupDeliveries, GroupTargets, type TargetInputs, useGroupTargets } from "./GroupTargets";
import { displayName, profileAvatarUrl, subscriptionColor } from "./helpers";
import { accountMatches, GROUPS_PATH, inheritedFeatures } from "./subscription-groups";
import { subscriptionPlatformOf } from "./subscription-source";
import { resolveTagNames, toggleTagId } from "./tag-edit";
import { TagEditDialog } from "./TagEditDialog";

type Profile = NonNullable<SubscriptionCreateRequest["cachedProfile"]>;

export interface SubscriptionGroupDraft {
	group?: SubscriptionGroup;
	memberIds: string[];
}

export function SubscriptionGroupDialog({
	draft,
	renderLookup,
	inputs,
	subs,
	sources,
	tags,
	onClose,
	onSaved,
}: {
	draft: SubscriptionGroupDraft;
	inputs: TargetInputs;
	renderLookup?: (
		pending: Subscription[],
		onPick: (sub: Subscription, profile: Profile) => void,
		onClose: () => void,
	) => ReactNode;
	subs: Subscription[];
	sources: readonly SourceEntry[] | undefined;
	tags?: readonly SubscriptionTag[];
	onClose: () => void;
	onSaved: () => void;
}) {
	const t = useT();
	const qc = useQueryClient();
	const { group } = draft;
	const settings = useCoreSettings().data;
	const [id] = useState(() => group?.id ?? newId());
	const [name, setName] = useState(group?.name ?? "");
	const [ids, setIds] = useState(draft.memberIds);
	const [avatar, setAvatar] = useState(group?.avatarSubscriptionId ?? draft.memberIds[0]);
	const [tagIds, setTagIds] = useState(group?.tagIds ?? []);
	const [editingTags, setEditingTags] = useState(false);
	const tagNames = resolveTagNames(tagIds, tags ?? []);
	const [search, setSearch] = useState("");
	const [confirm, setConfirm] = useState(false);
	const [confirmDiscard, setConfirmDiscard] = useState(false);
	const [tab, setTab] = useState<"members" | "targets">("members");
	const [routes, setRoutes] = useGroupTargets();
	const [lookup, setLookup] = useState(false);
	const [added, setAdded] = useState<{ sub: Subscription; profile: Profile }[]>([]);

	const candidates = [
		...subs.filter((s) => !s.subscriptionGroupId || s.subscriptionGroupId === id),
		...added.map((a) => a.sub),
	];
	const members = candidates.filter((s) => ids.includes(s.id));
	const newMembers = added
		.filter((a) => ids.includes(a.sub.id))
		.map(({ sub, profile }) => ({ id: sub.id, identity: sub.identity, cachedProfile: profile }));
	const newMemberIds = new Set(newMembers.map((m) => m.id));
	const pendingAvatarUrls = new Map(
		added.flatMap((a) => (a.profile.avatarUrl ? [[a.sub.id, a.profile.avatarUrl] as const] : [])),
	);
	const avatarSubscriptionId = avatar && ids.includes(avatar) ? avatar : ids[0];
	const face = members.find((s) => s.id === avatarSubscriptionId) ?? members[0];
	const facePlatform = face ? subscriptionPlatformOf(face.identity, sources) : undefined;
	const faceAvatarUrl = face
		? (pendingAvatarUrls.get(face.id) ?? profileAvatarUrl(face.cachedProfile))
		: undefined;
	const faceColor =
		face && facePlatform ? subscriptionColor(face, facePlatform) : "var(--color-bn-pink)";
	const trimmedName = name.trim();
	const hasValidName = trimmedName.length > 0 && trimmedName.length <= 80;
	const hasMembers =
		ids.length > 0 && ids.every((member) => candidates.some((s) => s.id === member));
	const canSave = hasValidName && hasMembers;

	const pendingDeliveries = groupDeliveries(routes, ids);
	const baseAvatar = group?.avatarSubscriptionId ?? draft.memberIds[0];
	const baseTags = group?.tagIds ?? [];
	const isDirty =
		trimmedName !== (group?.name ?? "") ||
		avatarSubscriptionId !== baseAvatar ||
		JSON.stringify(ids) !== JSON.stringify(draft.memberIds) ||
		JSON.stringify(tagIds) !== JSON.stringify(baseTags) ||
		newMembers.length > 0 ||
		pendingDeliveries.length > 0;

	const save = useMutation({
		mutationFn: async (dissolve: boolean): Promise<SubscriptionGroup | undefined> => {
			if (dissolve) {
				await api.delete(`${GROUPS_PATH}/${id}`);
				return undefined;
			}
			if (!canSave || !avatarSubscriptionId) return undefined;
			const deliveries = groupDeliveries(routes, ids);
			const fields = {
				...(deliveries.length ? { deliveries } : {}),
				name: trimmedName,
				avatarSubscriptionId,
				tagIds,
				memberIds: ids,
				...(newMembers.length ? { newMembers } : {}),
			};
			if (group) {
				const changes: SubscriptionGroupPatchRequest = {};
				if (newMembers.length) changes.newMembers = newMembers;
				if (deliveries.length) changes.deliveries = deliveries;
				if (trimmedName !== group.name) changes.name = trimmedName;
				if (avatarSubscriptionId !== group.avatarSubscriptionId)
					changes.avatarSubscriptionId = avatarSubscriptionId;
				if (JSON.stringify(ids) !== JSON.stringify(draft.memberIds)) changes.memberIds = ids;
				if (JSON.stringify(tagIds) !== JSON.stringify(group.tagIds)) changes.tagIds = tagIds;
				return api.patch<SubscriptionGroup>(`${GROUPS_PATH}/${id}`, changes);
			}
			return api.post<SubscriptionGroup>(GROUPS_PATH, {
				...fields,
				id,
				enabled: true,
				overrides: {},
			} satisfies SubscriptionGroupCreateRequest);
		},
		onSuccess: async () => {
			await qc.invalidateQueries({ queryKey: ["subscriptions"] });
			onSaved();
		},
		onSettled: () => setConfirm(false),
	});

	const busy = save.isPending;
	const q = search.trim().toLowerCase();
	const filteredCandidates = candidates.filter(
		(sub) =>
			!q || accountMatches(sub, q, subscriptionPlatformOf(sub.identity, sources), tags ?? []),
	);

	function requestClose() {
		if (busy) return;
		if (isDirty) setConfirmDiscard(true);
		else onClose();
	}

	const isCreateTargetsStep = !group && tab === "targets";
	const needsTargetsStep = !group && tab === "members" && newMembers.length > 0;

	const missingHint =
		!group && !canSave
			? !hasValidName && !hasMembers
				? t("subs.groups.needNameAndMember")
				: !hasValidName
					? t("subs.groups.needName")
					: t("subs.groups.needMember")
			: null;

	const primaryLabel =
		group && ids.length === 0
			? t("subs.groups.dissolve")
			: group
				? t("subscriptionTags.save")
				: needsTargetsStep
					? t("subs.groups.nextTargets")
					: t("subs.groups.create");

	function handlePrimaryClick() {
		if (group && ids.length === 0) {
			setConfirm(true);
			return;
		}
		if (needsTargetsStep) {
			setTab("targets");
			return;
		}
		save.mutate(false);
	}

	return (
		<ModalShell
			onCancel={() => {
				if (!busy && !editingTags && !lookup && !confirm && !confirmDiscard) requestClose();
			}}
			width={640}
			bodyClassName="flex flex-col overflow-hidden"
			customSections
		>
			{/* Fixed header */}
			<div
				data-bn="modal-header"
				className="shrink-0 space-y-3 border-b border-bn-border-subtle px-4 py-3.5 sm:px-5 sm:py-4"
			>
				<div className="flex items-start justify-between gap-3">
					<div className="min-w-0">
						<h2 className="text-bn-md font-bold text-bn-text-primary">
							{group ? t("subs.groups.manage") : t("subs.groups.create")}
						</h2>
						<p className="mt-1 text-bn-xs text-bn-text-secondary">{t("subs.groups.hint")}</p>
					</div>
					<IconButton
						icon={<Icon.close size={14} />}
						modalClose
						label={t("subs.new.close")}
						size="md"
						shape="pill"
						onClick={requestClose}
					/>
				</div>
				{group ? (
					<Picker
						value={tab}
						onChange={setTab}
						options={[
							{ value: "members", label: t("subs.groups.members") },
							{ value: "targets", label: t("stats.push.target") },
						]}
					/>
				) : null}
			</div>

			{/* Scrollable body */}
			<div
				data-bn="modal-body"
				className="min-h-0 flex-1 space-y-5 overflow-y-auto overscroll-y-contain px-4 py-4 sm:px-5"
			>
				{tab === "members" ? (
					<>
						{/* Basic info card */}
						<div className="overflow-hidden rounded-lg border border-bn-border bg-bn-surface">
							<div className="flex items-center gap-3.5 px-3.5 py-3">
								<Avatar
									name={face && facePlatform ? displayName(face, facePlatform) : ""}
									fallbackIcon={face ? undefined : <Icon.users size={20} />}
									color={faceColor}
									url={faceAvatarUrl}
									size={44}
									ring
								/>
								<label className="flex min-w-0 flex-1 flex-col gap-1.5 text-bn-xs font-semibold text-bn-text-secondary">
									{t("subs.groups.name")}
									<TInput
										full
										value={name}
										onChange={(v) => setName(v.slice(0, 80))}
										placeholder={t("subs.groups.namePlaceholder")}
										ariaLabel={t("subs.groups.name")}
									/>
								</label>
							</div>
							<div className="flex items-center gap-2 border-t border-bn-border-subtle px-3.5 py-2.5 text-bn-sm">
								<span className="shrink-0 font-semibold text-bn-text-primary">
									{t("subs.tags.title")}
								</span>
								<div className="flex min-w-0 flex-1 flex-wrap gap-1">
									{tagNames.length === 0 ? (
										<span className="text-bn-xs text-bn-text-secondary">
											{t("subs.tags.untagged")}
										</span>
									) : (
										tagNames.map((tagName) => (
											<Pill key={tagName} size="sm" subtle color="var(--color-bn-inactive)">
												{tagName}
											</Pill>
										))
									)}
								</div>
								<Btn
									size="sm"
									variant="outline"
									disabled={busy || !tags}
									onClick={() => setEditingTags(true)}
								>
									{t("panelUi.pages.up.TagEditDialog.1")}
								</Btn>
							</div>
						</div>

						{/* Members section */}
						<section className="space-y-2.5">
							<div className="flex flex-wrap items-center justify-between gap-2">
								<div className="flex items-center gap-2">
									<h3 className="text-bn-sm font-semibold text-bn-text-primary">
										{t("subs.groups.accounts")}
									</h3>
									<Pill color="var(--color-bn-pink)" subtle size="sm">
										{ids.length}
									</Pill>
								</div>
								{renderLookup ? (
									<Btn
										variant="outline"
										size="sm"
										icon={<Icon.plus size={12} />}
										disabled={busy}
										onClick={() => setLookup(true)}
									>
										{t("subs.groups.add")}
									</Btn>
								) : null}
							</div>

							{members.length > 0 ? (
								<div className="flex flex-wrap gap-1.5">
									{members.map((sub) => {
										const platform = subscriptionPlatformOf(sub.identity, sources);
										const title = displayName(sub, platform);
										const isNew = newMemberIds.has(sub.id);
										const avatarUrl =
											pendingAvatarUrls.get(sub.id) ?? profileAvatarUrl(sub.cachedProfile);
										return (
											<span
												key={sub.id}
												className="inline-flex max-w-full items-center gap-1.5 rounded-bn-pill border border-bn-border bg-bn-surface-muted py-0.5 pl-1 pr-1.5 text-bn-xs text-bn-text-primary"
											>
												<Avatar
													name={title}
													color={subscriptionColor(sub, platform)}
													url={avatarUrl}
													size={20}
												/>
												<span className="max-w-36 truncate font-semibold">{title}</span>
												{isNew ? (
													<Pill color="var(--color-bn-pink)" subtle size="sm">
														{t("subs.groups.newBadge")}
													</Pill>
												) : null}
												<IconButton
													icon={<Icon.close size={10} />}
													label={t("subs.groups.removeMember", { name: title })}
													size="xs"
													tone="danger"
													shape="pill"
													disabled={busy}
													onClick={() => setIds((rows) => rows.filter((row) => row !== sub.id))}
												/>
											</span>
										);
									})}
								</div>
							) : null}

							<Input
								full
								size="sm"
								icon={<Icon.search size={14} />}
								value={search}
								onChange={setSearch}
								placeholder={t("subs.groups.search")}
							/>

							<div className="space-y-1 rounded-lg border border-bn-border bg-bn-surface p-1.5 sm:max-h-64 sm:overflow-y-auto sm:overscroll-y-contain">
								{filteredCandidates.length === 0 ? (
									<EmptyNote size="sm">
										{q ? t("subs.groups.emptySearch") : t("subs.groups.emptyCandidates")}
									</EmptyNote>
								) : (
									filteredCandidates.map((sub) => {
										const platform = subscriptionPlatformOf(sub.identity, sources);
										const selected = ids.includes(sub.id);
										const chosen = avatarSubscriptionId === sub.id;
										const title = displayName(sub, platform);
										const nameChosen = trimmedName === title.slice(0, 80).trim();
										const isNew = newMemberIds.has(sub.id);
										return (
											<CheckRow
												key={sub.id}
												checked={selected}
												onChange={() => setIds((rows) => toggleTagId(rows, sub.id))}
												aside={
													selected ? (
														<>
															<Btn
																size="sm"
																variant={nameChosen ? "outline" : "ghost"}
																disabled={nameChosen || busy}
																onClick={() => setName(title.slice(0, 80))}
															>
																{nameChosen
																	? t("subs.groups.selectedName")
																	: t("subs.groups.useName")}
															</Btn>
															<Btn
																size="sm"
																variant={chosen ? "outline" : "ghost"}
																disabled={chosen || busy}
																onClick={() => setAvatar(sub.id)}
															>
																{chosen ? t("subs.groups.selectedAvatar") : t("subs.groups.avatar")}
															</Btn>
														</>
													) : undefined
												}
											>
												<span className="flex min-w-0 items-center gap-2.5">
													<Avatar
														name={title}
														color={subscriptionColor(sub, platform)}
														url={
															pendingAvatarUrls.get(sub.id) ?? profileAvatarUrl(sub.cachedProfile)
														}
														size={30}
													/>
													<span className="min-w-0 flex-1 text-left">
														<span className="flex min-w-0 items-center gap-1.5">
															<span className="truncate font-semibold text-bn-text-primary">
																{title}
															</span>
															{isNew ? (
																<Pill color="var(--color-bn-pink)" subtle size="sm">
																	{t("subs.groups.newBadge")}
																</Pill>
															) : null}
														</span>
														<span className="block truncate text-bn-xs tabular-nums text-bn-text-secondary">
															{creatorAccountLabel(
																sub.identity,
																{ label: platform.label },
																sub.cachedProfile?.displayId,
															)}
														</span>
													</span>
												</span>
											</CheckRow>
										);
									})
								)}
							</div>

							{newMembers.length > 0 ? (
								<HintNote tone="neutral">{t("subs.groups.addHint")}</HintNote>
							) : null}
							{group ? <HintNote tone="neutral">{t("subs.groups.detach")}</HintNote> : null}
						</section>
					</>
				) : (
					<GroupTargets
						inputs={inputs}
						members={members}
						drafts={routes}
						onChange={setRoutes}
						sources={sources}
						avatarUrls={pendingAvatarUrls}
						features={inheritedFeatures(group, inputs.globalFeatures)}
						liveStart={{
							...(settings?.defaults.liveStart ?? DEFAULT_LIVE_START),
							...group?.overrides.liveStart,
						}}
					/>
				)}

				{save.error ? <ErrorNote>{save.error.message}</ErrorNote> : null}
			</div>

			{/* Fixed footer */}
			<div
				data-bn="modal-footer"
				className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-bn-border-subtle bg-bn-surface-muted/40 px-4 py-3 sm:px-5 sm:py-3.5"
			>
				<div className="min-w-0">
					{isCreateTargetsStep ? (
						<Btn variant="outline" size="sm" disabled={busy} onClick={() => setTab("members")}>
							{t("subs.groups.prevStep")}
						</Btn>
					) : group && ids.length > 0 ? (
						<Btn variant="danger" size="sm" disabled={busy} onClick={() => setConfirm(true)}>
							{t("subs.groups.dissolve")}
						</Btn>
					) : missingHint ? (
						<span className="text-bn-xs text-bn-text-secondary">{missingHint}</span>
					) : null}
				</div>
				<div className="flex items-center gap-2">
					<Btn variant="outline" size="sm" disabled={busy} onClick={requestClose}>
						{t("subscriptionTags.cancel")}
					</Btn>
					<Btn
						variant="primary"
						size="sm"
						disabled={busy || (!canSave && !(group && ids.length === 0))}
						onClick={handlePrimaryClick}
					>
						{primaryLabel}
					</Btn>
				</div>
			</div>

			{lookup &&
				renderLookup?.(
					added.map((a) => a.sub),
					(sub, profile) => {
						setAdded((prev) => [
							...prev,
							{
								sub: {
									...sub,
									cachedProfile: {
										name: profile.name,
										displayId: profile.displayId,
										followers: profile.followers,
										refreshedAt: "",
									},
								},
								profile,
							},
						]);
						setIds((prev) => [...prev, sub.id]);
						setSearch("");
						setLookup(false);
					},
					() => setLookup(false),
				)}

			{editingTags ? (
				<TagEditDialog
					tags={tags}
					current={tagIds}
					onConfirm={(next) => {
						setTagIds(next);
						setEditingTags(false);
					}}
					onCancel={() => setEditingTags(false)}
				/>
			) : null}

			{confirm && group ? (
				<ConfirmDialog
					title={t("subs.groups.dissolve")}
					message={t("subs.groups.dissolveConfirm", { name: group.name })}
					confirmLabel={t("subs.groups.dissolve")}
					danger
					onCancel={() => setConfirm(false)}
					onConfirm={() => {
						setConfirm(false);
						save.mutate(true);
					}}
				/>
			) : null}

			{confirmDiscard ? (
				<ConfirmDialog
					title={t("sourceUi.pages.up.UpDialog.title.35")}
					message={t("sourceUi.pages.up.UpDialog.message.36")}
					confirmLabel={t("sourceUi.pages.up.UpDialog.confirmLabel.37")}
					cancelLabel={t("sourceUi.pages.up.UpDialog.cancelLabel.38")}
					danger
					onCancel={() => setConfirmDiscard(false)}
					onConfirm={() => {
						setConfirmDiscard(false);
						onClose();
					}}
				/>
			) : null}
		</ModalShell>
	);
}
