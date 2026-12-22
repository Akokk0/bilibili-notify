import {
	creatorAccountLabel,
	type SourceEntry,
	type SubscriptionGroup,
	type SubscriptionTag,
} from "@bilibili-notify/contract";
import { formatCount } from "@bilibili-notify/internal/format";
import { Avatar, Btn, ErrorNote, Icon, Pill, Toggle, WarnNote } from "@bilibili-notify/ui";
import { type CSSProperties, useState } from "react";
import { Link } from "react-router-dom";
import { DescriptorIcon } from "../../components/platform-meta";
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
	const [hover, setHover] = useState(false);
	const [show, setShow] = useState<boolean>();
	const expanded = show ?? matchIds.length > 0;
	const face = members.find((m) => m.id === group.avatarSubscriptionId) ?? members[0];
	if (!face) return null;
	const color = subscriptionColor(face, subscriptionPlatformOf(face.identity, sources));
	const base = inheritedFeatures(group, globalFeatures);
	const activeCount = group.enabled ? members.filter((sub) => sub.enabled).length : 0;
	const titlePlatforms = [
		...new Map(
			members.map((sub) => [sub.identity.sourceKey, subscriptionPlatformOf(sub.identity, sources)]),
		),
	].filter(([, platform]) => platform.showBadge);
	return (
		// outer card holds inner <button>s (select / enabled toggle / expanded member / expand); nested HTML <button> is invalid, so a div + role=button is the right escape.
		<div
			role="button"
			tabIndex={0}
			data-bn={[
				"subscription-card",
				selected && "subscription-selected",
				!group.enabled && "subscription-disabled",
			]
				.filter(Boolean)
				.join(" ")}
			onClick={onEdit}
			onKeyDown={(e) => {
				if (e.target !== e.currentTarget) return;
				if (e.key === "Enter" || e.key === " ") {
					e.preventDefault();
					onEdit();
				}
			}}
			onMouseEnter={() => setHover(true)}
			onMouseLeave={() => setHover(false)}
			className={`bn-glass relative flex cursor-pointer flex-col overflow-hidden rounded-xl text-left transition focus:outline-none focus-visible:ring-2 focus-visible:ring-bn-pink ${SUBSCRIPTION_CARD_MIN_HEIGHT} ${
				selected ? "ring-2 ring-bn-pink" : ""
			} ${hover ? "-translate-y-0.5 shadow-bn-elev" : "shadow-bn-card"} ${
				group.enabled ? "" : "opacity-75"
			}`}
		>
			<div
				data-bn="subscription-cover"
				className="bn-subscription-cover relative h-14 shrink-0"
				style={{ "--bn-tint": color } as CSSProperties}
			>
				<div className="absolute right-2 top-2 flex items-center gap-1">
					<button
						type="button"
						aria-pressed={selected}
						aria-label={
							selected
								? t("sourceUi.pages.up.UpCard.arialabel.3")
								: t("sourceUi.pages.up.UpCard.arialabel.4")
						}
						data-bn={selected ? "checkbox checkbox-checked" : "checkbox"}
						onClick={(e) => {
							e.stopPropagation();
							onSelect();
						}}
						className={`${hover || selected ? "opacity-100" : "opacity-0 focus-visible:opacity-100"} flex h-5.5 w-5.5 cursor-pointer items-center justify-center rounded-sm border-0 ${
							selected ? "bg-bn-pink text-bn-on-solid" : "bg-bn-surface/90 text-bn-text-secondary"
						}`}
					>
						{selected ? <Icon.check size={12} /> : <Icon.square size={12} />}
					</button>
				</div>
			</div>
			<div className="relative flex flex-1 flex-col gap-2.5 px-3.5 pb-3">
				<div className="-mt-5 flex items-end justify-between gap-2">
					<Avatar
						name={group.name}
						color={color}
						size={48}
						url={profileAvatarUrl(face.cachedProfile)}
						ring
					/>
					<Pill color={group.enabled ? color : "var(--color-bn-inactive)"} subtle size="sm">
						{t("subs.groups.count", {
							active: activeCount,
							count: members.length,
						})}
					</Pill>
				</div>
				<div className="flex items-center justify-between gap-2">
					<div className="flex min-w-0 items-center gap-1.5">
						{titlePlatforms.map(([sourceKey, platform]) => (
							<span
								key={sourceKey}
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
										size={16}
									/>
								) : (
									<Icon.globe size={16} />
								)}
							</span>
						))}
						<h3
							data-bn="subscription-title"
							className="min-w-0 truncate text-bn-base font-bold text-bn-text-primary"
							title={group.name}
						>
							{group.name}
						</h3>
					</div>
					<Toggle
						size="sm"
						ariaLabel={t("subs.groups.switch", { name: group.name })}
						value={group.enabled}
						disabled={groupBusy}
						onChange={onToggle}
					/>
				</div>
				{!group.enabled ? (
					<p className="text-bn-xs text-bn-text-secondary">{t("subs.groups.off")}</p>
				) : null}
				{group.tagIds.length > 0 ? (
					<div className="flex flex-wrap gap-1">
						{tags
							.filter((tag) => group.tagIds.includes(tag.id))
							.map((tag) => (
								<Pill key={tag.id} color="var(--color-bn-pink)" size="sm" subtle>
									{tag.name}
								</Pill>
							))}
					</div>
				) : null}
				<div className="space-y-2 rounded-lg border border-bn-border-subtle bg-bn-surface-muted/50 px-2.5 py-2">
					{members.map((sub) => {
						const platform = subscriptionPlatformOf(sub.identity, sources);
						const name = displayName(sub, platform);
						const fans = sub.cachedProfile?.followers;
						const paused =
							platform.absent || (platform.status !== "running" && platform.status !== "unknown");
						const matched = matchIds.includes(sub.id);
						return (
							<div key={sub.id} className="space-y-1.5">
								<div
									className={`flex flex-wrap items-center gap-1.5 text-bn-xs text-bn-text-secondary ${
										sub.enabled && group.enabled && !paused ? "" : "opacity-70"
									}`}
								>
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
									<span className="max-w-full truncate font-semibold text-bn-text-primary">
										{platform.label}
									</span>
									<SubscriptionFeatures sub={sub} platform={platform} globalFeatures={base} />
									{matched ? (
										<Pill color="var(--color-bn-pink)" subtle size="sm">
											{t("subs.groups.match")}
										</Pill>
									) : null}
								</div>
								{expanded ? (
									<div className="flex items-center gap-2 rounded-lg border border-bn-border-subtle bg-bn-surface px-2.5 py-2">
										<button
											type="button"
											data-bn="option"
											onClick={(e) => {
												e.stopPropagation();
												onOpen(sub);
											}}
											className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left transition hover:text-bn-pink"
										>
											<Avatar
												name={name}
												color={subscriptionColor(sub, platform)}
												url={profileAvatarUrl(sub.cachedProfile)}
												size={26}
											/>
											<span className="min-w-0 flex-1">
												<span className="block truncate text-bn-xs font-semibold text-bn-text-primary">
													{name}
												</span>
												<span className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-bn-2xs text-bn-text-tertiary">
													<span className="min-w-0 truncate tabular-nums">
														{creatorAccountLabel(
															sub.identity,
															platform,
															sub.cachedProfile?.displayId,
														)}
													</span>
													{fans != null ? (
														<span className="shrink-0 whitespace-nowrap tabular-nums">
															{t("sourceUi.pages.up.UpCard.UpCard.2", {
																value1: formatCount(fans),
															})}
														</span>
													) : null}
												</span>
											</span>
										</button>
										<Toggle
											size="sm"
											value={sub.enabled}
											disabled={memberBusy === sub.id}
											ariaLabel={t("subs.groups.memberSwitch", { name })}
											onChange={(on) => onMemberToggle(sub, on)}
										/>
									</div>
								) : null}
								{paused ? (
									<WarnNote size="sm">
										{platform.absent
											? t("sourceUi.pages.up.UpCard.sourceAbsent", { source: platform.label })
											: t("sourceUi.pages.up.UpCard.UpCard.5", { source: platform.label })}
									</WarnNote>
								) : null}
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
				</div>
				<div className="mt-auto flex items-center justify-between gap-1.5 border-t border-bn-border-subtle pt-2.5">
					<Link
						to={"/history?subscriptionGroupId=" + encodeURIComponent(group.id)}
						onClick={(e) => e.stopPropagation()}
						className="inline-flex h-[26px] items-center gap-1 rounded-md px-2 text-bn-xs font-semibold text-bn-text-secondary transition hover:bg-bn-surface-muted hover:text-bn-pink"
					>
						<Icon.history size={12} />
						{t("panelUi.config.nav.4")}
					</Link>
					<Btn
						size="sm"
						variant="outline"
						ariaExpanded={expanded}
						onClick={(e) => {
							e.stopPropagation();
							setShow(!expanded);
						}}
					>
						{expanded ? t("subs.groups.collapse") : t("subs.groups.expand")}
					</Btn>
				</div>
			</div>
		</div>
	);
}
