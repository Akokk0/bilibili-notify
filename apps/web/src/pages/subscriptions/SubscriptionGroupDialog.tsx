import {
	creatorAccountLabel,
	type SourceEntry,
	type SubscriptionGroup,
	type SubscriptionGroupCreateRequest,
	type SubscriptionCreateRequest,
	type SubscriptionGroupPatchRequest,
	type SubscriptionTag,
} from "@bilibili-notify/contract";
import {
	Avatar,
	Btn,
	CheckRow,
	ConfirmDialog,
	ErrorNote,
	Input,
	ModalShell,
	Picker,
} from "@bilibili-notify/ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { lazy, Suspense, type ReactNode, useState } from "react";
import { useT } from "../../i18n";
import { api } from "../../services/api";
import { newId, type Subscription } from "../../types/domain";
import { GroupTargets, groupDeliveries, useGroupTargets, type TargetInputs } from "./GroupTargets";
import { displayName, profileAvatarUrl, subscriptionColor } from "./helpers";
import { inheritedFeatures, accountMatches, GROUPS_PATH } from "./subscription-groups";
import { subscriptionPlatformOf } from "./subscription-source";
import { resolveTagNames, toggleTagId } from "./tag-edit";
import { TagEditDialog } from "./TagEditDialog";

const GroupRules = lazy(() => import("./GroupRules"));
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
	const [id] = useState(() => group?.id ?? newId());
	const [name, setName] = useState(group?.name ?? "");
	const [ids, setIds] = useState(draft.memberIds);
	const [avatar, setAvatar] = useState(group?.avatarSubscriptionId ?? ids[0]);
	const [tagIds, setTagIds] = useState(group?.tagIds ?? []);
	const [editingTags, setEditingTags] = useState(false);
	const tagNames = resolveTagNames(tagIds, tags ?? []);
	const [search, setSearch] = useState("");
	const [confirm, setConfirm] = useState(false);
	const [tab, setTab] = useState<"members" | "targets" | "rules">("members");
	const [overrides, setOverrides] = useState<Subscription["overrides"]>(group?.overrides ?? {});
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
	const avatarSubscriptionId = avatar && ids.includes(avatar) ? avatar : ids[0];
	const canSave =
		name.trim().length > 0 &&
		name.trim().length <= 80 &&
		ids.length > 0 &&
		ids.every((member) => candidates.some((s) => s.id === member));
	const save = useMutation({
		mutationFn: async (dissolve: boolean) => {
			if (dissolve) return api.delete(GROUPS_PATH + "/" + id);
			if (!canSave || !avatarSubscriptionId) return;
			const deliveries = groupDeliveries(routes, ids);
			const fields = {
				...(deliveries.length ? { deliveries } : {}),
				name: name.trim(),
				avatarSubscriptionId,
				tagIds,
				memberIds: ids,
				...(newMembers.length ? { newMembers } : {}),
			};
			if (group) {
				const changes: SubscriptionGroupPatchRequest = {};
				if (overrides !== group.overrides) changes.overrides = overrides;
				if (newMembers.length) changes.newMembers = newMembers;
				if (deliveries.length) changes.deliveries = deliveries;
				if (name.trim() !== group.name) changes.name = name.trim();
				if (avatarSubscriptionId !== group.avatarSubscriptionId)
					changes.avatarSubscriptionId = avatarSubscriptionId;
				if (ids !== draft.memberIds) changes.memberIds = ids;
				if (tagIds !== group.tagIds) changes.tagIds = tagIds;
				return api.patch(GROUPS_PATH + "/" + id, changes);
			}
			return api.post(GROUPS_PATH, {
				...fields,
				id,
				enabled: true,
				overrides,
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
	return (
		<ModalShell
			title={group ? t("subs.groups.manage") : t("subs.groups.create")}
			onCancel={() => {
				if (!busy && !editingTags) onClose();
			}}
			width={tab === "rules" ? 820 : 620}
			bodyClassName="space-y-3 p-5"
		>
			<Picker
				value={tab}
				onChange={setTab}
				options={[
					{ value: "members", label: t("subs.groups.members") },
					{ value: "targets", label: t("stats.push.target") },
					{ value: "rules", label: t("panelUi.config.nav.6") },
				]}
			/>
			<div hidden={tab !== "members"} className="space-y-3">
				<label className="flex flex-col gap-1 text-bn-sm font-semibold">
					{t("subs.groups.name")}
					<Input
						full
						value={name}
						onChange={(v) => setName(v.slice(0, 80))}
						placeholder={t("subs.groups.name")}
					/>
				</label>
				<p className="text-bn-xs text-bn-text-secondary">{t("subs.groups.hint")}</p>
				<div className="flex items-center justify-between gap-2">
					<h3 className="text-bn-sm font-semibold">
						{t("subs.groups.accounts")} · {ids.length}
					</h3>
					{renderLookup && (
						<Btn variant="outline" size="sm" disabled={busy} onClick={() => setLookup(true)}>
							{t("subs.groups.add")}
						</Btn>
					)}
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
				{newMembers.length > 0 && (
					<p className="text-bn-xs text-bn-text-secondary">{t("subs.groups.addHint")}</p>
				)}
				<Input
					full
					size="sm"
					value={search}
					onChange={setSearch}
					placeholder={t("subs.groups.search")}
				/>
				<div className="max-h-64 divide-y divide-bn-border overflow-y-auto">
					{candidates.map((sub) => {
						const platform = subscriptionPlatformOf(sub.identity, sources);
						if (q && !accountMatches(sub, q, platform, tags ?? [])) return null;
						const selected = ids.includes(sub.id);
						const chosen = avatarSubscriptionId === sub.id;
						const title = displayName(sub, platform);
						return (
							<div key={sub.id} className="flex items-center justify-between gap-2 py-2">
								<div className="min-w-0">
									<CheckRow
										checked={selected}
										onChange={() => setIds((rows) => toggleTagId(rows, sub.id))}
									>
										<span className="flex items-center gap-2">
											<Avatar
												name={title}
												color={subscriptionColor(sub, platform)}
												url={
													added.find((a) => a.sub.id === sub.id)?.profile.avatarUrl ??
													profileAvatarUrl(sub.cachedProfile)
												}
												size={30}
											/>
											<span className="min-w-0 text-left">
												<span className="block truncate font-semibold">{title}</span>
												<span className="block truncate text-bn-xs text-bn-text-secondary tabular-nums">
													{creatorAccountLabel(
														sub.identity,
														{ label: platform.label },
														sub.cachedProfile?.displayId,
													)}
												</span>
											</span>
										</span>
									</CheckRow>
								</div>
								{selected && (
									<Btn
										size="sm"
										variant={chosen ? "outline" : "ghost"}
										disabled={chosen || busy}
										onClick={() => setAvatar(sub.id)}
									>
										{chosen ? t("subs.groups.selectedAvatar") : t("subs.groups.avatar")}
									</Btn>
								)}
							</div>
						);
					})}
				</div>
				<div className="flex items-center gap-2 text-bn-sm">
					<span className="font-semibold">{t("subs.tags.title")}</span>
					<span className="min-w-0 flex-1 break-words text-bn-text-secondary">
						{tagNames.join(t("panelUi.pages.backup.summary.listSeparator")) ||
							t("subs.tags.untagged")}
					</span>
					<Btn
						size="sm"
						variant="outline"
						disabled={busy || !tags}
						onClick={() => setEditingTags(true)}
					>
						{t("panelUi.pages.up.TagEditDialog.1")}
					</Btn>
				</div>
				{group && <p className="text-bn-xs text-bn-text-secondary">{t("subs.groups.detach")}</p>}
			</div>
			<div hidden={tab !== "targets"}>
				<GroupTargets
					inputs={inputs}
					members={members}
					drafts={routes}
					onChange={setRoutes}
					sources={sources}
					features={inheritedFeatures(group, inputs.globalFeatures)}
				/>
			</div>
			{tab === "rules" && (
				<Suspense fallback={t("sourceUi.pages.Rules.label.3")}>
					<GroupRules
						members={members}
						sources={sources}
						overrides={overrides}
						onChange={setOverrides}
					/>
				</Suspense>
			)}
			{save.error && <ErrorNote>{save.error.message}</ErrorNote>}
			<div data-bn="modal-footer" className="flex flex-wrap justify-end gap-2">
				{group && ids.length > 0 && (
					<div className="mr-auto">
						<Btn variant="danger" disabled={busy} onClick={() => setConfirm(true)}>
							{t("subs.groups.dissolve")}
						</Btn>
					</div>
				)}
				<Btn variant="outline" disabled={busy} onClick={onClose}>
					{t("subscriptionTags.cancel")}
				</Btn>
				<Btn
					variant="primary"
					disabled={busy || (!canSave && !(group && ids.length === 0))}
					onClick={() => (ids.length === 0 ? setConfirm(true) : save.mutate(false))}
				>
					{group && ids.length === 0 ? t("subs.groups.dissolve") : t("subscriptionTags.save")}
				</Btn>
			</div>
			{editingTags && (
				<TagEditDialog
					tags={tags}
					current={tagIds}
					onConfirm={(next) => {
						setTagIds(next);
						setEditingTags(false);
					}}
					onCancel={() => setEditingTags(false)}
				/>
			)}
			{confirm && group && (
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
			)}
		</ModalShell>
	);
}
