import type {
	SubscriptionGroup,
	SubscriptionGroupCreate,
	SubscriptionGroupPatch,
	SubscriptionTag,
} from "@bilibili-notify/contract";
import {
	Avatar,
	Btn,
	CheckRow,
	ConfirmDialog,
	ErrorNote,
	Input,
	ModalShell,
} from "@bilibili-notify/ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useT } from "../../i18n";
import { api } from "../../services/api";
import { newId, type Subscription } from "../../types/domain";
import { displayName, profileAvatarUrl, subscriptionColor } from "./helpers";
import { accountMatches, GROUPS_PATH, type PlatformOf } from "./subscription-groups";
import { toggleTagId } from "./tag-edit";

export interface SubscriptionGroupDraft {
	group?: SubscriptionGroup;
	memberIds: string[];
}

export function SubscriptionGroupDialog({
	draft,
	subs,
	platformOf,
	tags,
	onClose,
	onSaved,
}: {
	draft: SubscriptionGroupDraft;
	subs: Subscription[];
	platformOf: PlatformOf;
	tags: readonly SubscriptionTag[];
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
	const [search, setSearch] = useState("");
	const [confirm, setConfirm] = useState(false);
	const candidates = subs.filter((s) => !s.groupId || s.groupId === id);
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
			const fields = {
				name: name.trim(),
				avatarSubscriptionId,
				tagIds,
				memberIds: ids,
			};
			if (group) {
				const changes: SubscriptionGroupPatch = {};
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
				overrides: {},
			} satisfies SubscriptionGroupCreate);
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
			title={t(group ? "subs.groups.manage" : "subs.groups.create")}
			onCancel={() => {
				if (!busy) onClose();
			}}
			width={480}
			bodyClassName="space-y-3 p-5"
		>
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
			<h3 className="text-bn-sm font-semibold">
				{t("subs.groups.accounts")} · {ids.length}
			</h3>
			<Input
				full
				size="sm"
				value={search}
				onChange={setSearch}
				placeholder={t("subs.groups.search")}
			/>
			<div className="max-h-64 divide-y divide-bn-border overflow-y-auto">
				{candidates.map((sub) => {
					const platform = platformOf(sub);
					if (q && !accountMatches(sub, q, platform, tags)) return null;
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
											url={profileAvatarUrl(sub.cachedProfile)}
											size={30}
										/>
										<span className="min-w-0 text-left">
											<span className="block truncate font-semibold">{title}</span>
											<span className="block truncate text-bn-xs text-bn-text-secondary">
												{platform.label} · {sub.identity.externalId}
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
									{t(chosen ? "subs.groups.selectedAvatar" : "subs.groups.avatar")}
								</Btn>
							)}
						</div>
					);
				})}
			</div>
			{tags.length > 0 && (
				<div className="flex flex-wrap items-center gap-2 text-bn-sm">
					<span className="font-semibold">{t("subs.tags.title")}</span>
					{tags.map((tag) => (
						<CheckRow
							key={tag.id}
							checked={tagIds.includes(tag.id)}
							onChange={() => setTagIds((rows) => toggleTagId(rows, tag.id))}
						>
							{tag.name}
						</CheckRow>
					))}
				</div>
			)}
			{group && <p className="text-bn-xs text-bn-text-secondary">{t("subs.groups.detach")}</p>}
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
					{t(group && ids.length === 0 ? "subs.groups.dissolve" : "subscriptionTags.save")}
				</Btn>
			</div>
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
