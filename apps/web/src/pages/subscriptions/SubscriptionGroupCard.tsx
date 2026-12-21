import {
	creatorAccountLabel,
	type SourceEntry,
	type SubscriptionGroup,
	type SubscriptionTag,
} from "@bilibili-notify/contract";
import { formatCount } from "@bilibili-notify/internal/format";
import {
	Avatar,
	Btn,
	Icon,
	IconButton,
	Pill,
	Toggle,
	WarnNote,
	ErrorNote,
} from "@bilibili-notify/ui";
import { type CSSProperties, useState } from "react";
import { Link } from "react-router-dom";
import { useT } from "../../i18n";
import type { FeatureFlagValues, Subscription } from "../../types/domain";
import { displayName, profileAvatarUrl, subscriptionColor } from "./helpers";
import { inheritedFeatures } from "./subscription-groups";
import { subscriptionPlatformOf } from "./subscription-source";
import { SUBSCRIPTION_CARD_MIN_HEIGHT, SubscriptionFeatures } from "./SubscriptionCard";

export function SubscriptionGroupCard({
	group,
	members,
	sources,
	selected,
	matchIds,
	onSelect,
	onEdit,
	onToggle,
	onOpen,
	onMemberToggle,
	groupBusy,
	memberBusy,
	globalFeatures,
	tags,
}: {
	group: SubscriptionGroup;
	members: Subscription[];
	sources: readonly SourceEntry[] | undefined;
	selected: boolean;
	matchIds: string[];
	onSelect: () => void;
	onEdit: () => void;
	onToggle: (on: boolean) => void;
	onOpen: (sub: Subscription) => void;
	onMemberToggle: (sub: Subscription, on: boolean) => void;
	groupBusy: boolean;
	memberBusy?: string;
	globalFeatures?: FeatureFlagValues;
	tags: readonly SubscriptionTag[];
}) {
	const t = useT();
	const [show, setShow] = useState<boolean>();
	const expanded = show ?? matchIds.length > 0;
	const face = members.find((m) => m.id === group.avatarSubscriptionId) ?? members[0];
	if (!face) return null;
	const color = subscriptionColor(face, subscriptionPlatformOf(face.identity, sources));
	const base = inheritedFeatures(group, globalFeatures);
	return (
		<section
			data-bn={[
				"subscription-card",
				selected && "subscription-selected",
				!group.enabled && "subscription-disabled",
			]
				.filter(Boolean)
				.join(" ")}
			className={`bn-glass relative flex flex-col overflow-hidden rounded-xl text-left shadow-bn-card ${SUBSCRIPTION_CARD_MIN_HEIGHT} ${selected ? "ring-2 ring-bn-pink" : ""}`}
		>
			<div
				data-bn="subscription-cover"
				className="bn-subscription-cover relative h-14 shrink-0"
				style={{ "--bn-tint": color } as CSSProperties}
			>
				<div className="absolute right-2 top-2 flex items-center gap-1">
					<IconButton
						label={
							selected
								? t("sourceUi.pages.up.UpCard.arialabel.3")
								: t("sourceUi.pages.up.UpCard.arialabel.4")
						}
						icon={selected ? <Icon.check size={14} /> : <Icon.square size={14} />}
						onClick={onSelect}
					/>
				</div>
			</div>
			<div className="relative flex flex-1 flex-col gap-2 px-3.5 pb-3">
				<div className="-mt-5 flex items-end justify-between gap-2">
					<Avatar
						name={group.name}
						color={color}
						size={48}
						url={profileAvatarUrl(face.cachedProfile)}
						ring
					/>
					<span className="text-bn-xs text-bn-text-secondary">
						{t("subs.groups.count", {
							active: group.enabled ? members.filter((sub) => sub.enabled).length : 0,
							count: members.length,
						})}
					</span>
				</div>
				<div className="flex items-center justify-between gap-2">
					<h3
						data-bn="subscription-title"
						className="truncate text-bn-base font-bold text-bn-text-primary"
						title={group.name}
					>
						{group.name}
					</h3>
					<Toggle
						size="sm"
						ariaLabel={t("subs.groups.switch", { name: group.name })}
						value={group.enabled}
						disabled={groupBusy}
						onChange={onToggle}
					/>
				</div>
				{!group.enabled && (
					<p className="text-bn-xs text-bn-text-secondary">{t("subs.groups.off")}</p>
				)}
				{group.tagIds.length > 0 && (
					<div className="flex flex-wrap gap-1">
						{tags
							.filter((tag) => group.tagIds.includes(tag.id))
							.map((tag) => (
								<Pill key={tag.id} color={color} size="sm" subtle>
									{tag.name}
								</Pill>
							))}
					</div>
				)}
				{members.map((sub) => {
					const platform = subscriptionPlatformOf(sub.identity, sources);
					const name = displayName(sub, platform);
					const fans = sub.cachedProfile?.followers;
					const paused =
						platform.absent || (platform.status !== "running" && platform.status !== "unknown");
					return (
						<div key={sub.id} className="space-y-1">
							<div
								className={`flex flex-wrap items-center gap-1.5 text-bn-xs text-bn-text-secondary ${sub.enabled && group.enabled && !paused ? "" : "opacity-70"}`}
							>
								<span className="max-w-full truncate font-semibold">{platform.label}</span>
								<SubscriptionFeatures sub={sub} platform={platform} globalFeatures={base} />
								{matchIds.includes(sub.id) && (
									<span className="font-semibold text-bn-pink">{t("subs.groups.match")}</span>
								)}
							</div>
							{expanded && (
								<div className="flex items-center gap-2 rounded-md bg-bn-field p-2">
									<div className="min-w-0 flex-1">
										<Btn size="sm" variant="ghost" onClick={() => onOpen(sub)}>
											<span className="truncate">{name}</span>
										</Btn>
										<div className="flex flex-wrap justify-between gap-1 text-bn-xs text-bn-text-secondary">
											<span className="min-w-0 truncate tabular-nums">
												{creatorAccountLabel(sub.identity, platform, sub.cachedProfile?.displayId)}
											</span>
											{fans != null && (
												<span>
													{t("sourceUi.pages.up.UpCard.UpCard.2", { value1: formatCount(fans) })}
												</span>
											)}
										</div>
									</div>
									<Toggle
										size="sm"
										value={sub.enabled}
										disabled={memberBusy === sub.id}
										ariaLabel={t("subs.groups.memberSwitch", { name })}
										onChange={(on) => onMemberToggle(sub, on)}
									/>
								</div>
							)}
							{paused && (
								<WarnNote size="sm">
									{platform.absent
										? t("sourceUi.pages.up.UpCard.sourceAbsent", { source: platform.label })
										: t("sourceUi.pages.up.UpCard.UpCard.5", { source: platform.label })}
								</WarnNote>
							)}
							{sub.problems.map((problem) => {
								const Note = problem.warning ? WarnNote : ErrorNote;
								return (
									<Note key={problem.reporter + "/" + problem.code} size="sm">
										{problem.message}
									</Note>
								);
							})}
						</div>
					);
				})}
				<div className="mt-auto flex flex-wrap justify-between gap-1 pt-1">
					<Btn size="sm" variant="ghost" ariaExpanded={expanded} onClick={() => setShow(!expanded)}>
						{expanded ? t("subs.groups.collapse") : t("subs.groups.expand")}
					</Btn>
					<Link
						to={"/history?subscriptionGroupId=" + encodeURIComponent(group.id)}
						className="inline-flex items-center px-1 text-bn-xs font-semibold text-bn-pink hover:underline"
					>
						{t("panelUi.config.nav.4")}
					</Link>
					<Btn size="sm" variant="outline" onClick={onEdit}>
						{t("subs.groups.manage")}
					</Btn>
				</div>
			</div>
		</section>
	);
}
