import { creatorAccountLabel } from "@bilibili-notify/contract";
import { BASE_FEATURE_KEYS, CHANGE_KEYS } from "@bilibili-notify/internal/features";
import { formatCount } from "@bilibili-notify/internal/format";
import { Avatar, ErrorNote, Icon, Pill, Toggle, WarnNote } from "@bilibili-notify/ui";
import { type CSSProperties, type ReactNode, useState } from "react";
import { DescriptorIcon } from "../../components/platform-meta";
import { familyTone, PUSH_TONE } from "../../config/push-features";
import { useLongPress } from "../../hooks/useLongPress";
import { useT } from "../../i18n";
import {
	type FeatureFlagValues,
	type Subscription,
	type SubscriptionTag,
	subscriptionIdentityOf,
} from "../../types/domain";
import { displayName, profileAvatarUrl, subscribedFeatures, subscriptionColor } from "./helpers";
import { RelativeTime } from "./relative-time";
import {
	featureLabelOf,
	type SubscriptionPlatform,
	visibleFeaturesOf,
} from "./subscription-source";

export interface SubscriptionCardProps {
	sub: Subscription;
	selected: boolean;
	onClick: () => void;
	onToggleSelect: () => void;
	onToggleEnabled: (next: boolean) => void;
	togglePending: boolean;
	/** 右键 / 长按请求在给定坐标弹出快捷菜单。 */
	onRequestMenu: (pos: { x: number; y: number }) => void;
	/** Current source descriptor projection, including status and declared capabilities. */
	platform: SubscriptionPlatform;
	extensionSettings?: ReactNode;
	/**
	 * 标签表(ADR-0034):订阅上只记标签 id,角标上写的名字得按 id 到这里查。没读到(`undefined`)
	 * 或表里没有那个 id,都当没挂标签 —— 什么都不写。
	 */
	tags?: ReadonlyArray<SubscriptionTag>;
	/** 全局特性开关,没覆盖的订阅继承它(见 `SubscriptionDialog` 的同名属性);不给 = 出厂值。 */
	globalFeatures?: FeatureFlagValues;
}

/** 订阅卡与添加卡共用的最小高度，筛选时订阅卡也维持这个高度。 */
export const SUBSCRIPTION_CARD_MIN_HEIGHT = "min-h-55";

export function SubscriptionCard({
	sub,
	selected,
	onClick,
	onToggleSelect,
	onToggleEnabled,
	togglePending,
	onRequestMenu,
	platform,
	extensionSettings,
	tags,
	globalFeatures,
}: SubscriptionCardProps) {
	const tx = useT();
	const [hover, setHover] = useState(false);
	const longPress = useLongPress({ onLongPress: onRequestMenu });
	const color = subscriptionColor(sub, platform);
	const identity = subscriptionIdentityOf(sub);
	const ext = platform;
	const paused = ext.absent === true || (ext.status !== "running" && ext.status !== "unknown");
	const fans = sub.cachedProfile?.followers;
	const accountLabel = creatorAccountLabel(identity, ext, sub.cachedProfile?.displayId);
	const fansLabel =
		fans == null
			? tx("sourceUi.pages.up.UpCard.UpCard.1")
			: tx("sourceUi.pages.up.UpCard.UpCard.2", { value1: formatCount(fans) });
	// Display order belongs to the registry; subscription tagIds remain unchanged.
	const cardTags = (tags ?? []).filter((tag) => sub.tagIds.includes(tag.id));
	const warnings = sub.problems.filter((problem) => problem.warning);
	return (
		// outer card holds inner <button>s (select / enabled toggle); nested HTML <button> is invalid, so a div + role=button is the right escape.
		<div
			role="button"
			data-bn={[
				"subscription-card",
				selected && "subscription-selected",
				paused && "subscription-paused",
				!sub.enabled && "subscription-disabled",
			]
				.filter(Boolean)
				.join(" ")}
			tabIndex={0}
			onClick={onClick}
			onClickCapture={longPress.onClickCapture}
			onPointerDown={longPress.onPointerDown}
			onPointerMove={longPress.onPointerMove}
			onPointerUp={longPress.onPointerUp}
			onContextMenu={(e) => {
				e.preventDefault();
				onRequestMenu({ x: e.clientX, y: e.clientY });
			}}
			onKeyDown={(e) => {
				if (e.target !== e.currentTarget) return;
				if (e.key === "Enter" || e.key === " ") {
					e.preventDefault();
					onClick();
				}
			}}
			onMouseEnter={() => setHover(true)}
			onMouseLeave={() => setHover(false)}
			// 玻璃底(皮肤壁纸可透出);玻璃卡无描边(卡片风),未选中态靠阴影分层,选中态叠粉色 ring
			className={`bn-glass group relative flex cursor-pointer flex-col overflow-hidden rounded-xl text-left transition focus:outline-none focus-visible:ring-2 focus-visible:ring-bn-pink ${SUBSCRIPTION_CARD_MIN_HEIGHT} ${
				selected ? "ring-2 ring-bn-pink" : ""
			} ${hover ? "-translate-y-0.5 shadow-bn-elev" : "shadow-bn-card"} ${
				sub.enabled && !paused ? "" : "opacity-70"
			} ${paused ? "grayscale" : ""}`}
		>
			{/* cover band */}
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
								? tx("sourceUi.pages.up.UpCard.arialabel.3")
								: tx("sourceUi.pages.up.UpCard.arialabel.4")
						}
						onClick={(e) => {
							e.stopPropagation();
							onToggleSelect();
						}}
						className={`${hover || selected ? "opacity-100" : "opacity-0 focus-visible:opacity-100"} flex h-5.5 w-5.5 cursor-pointer items-center justify-center rounded-sm border-0 ${
							selected ? "bg-bn-pink text-bn-on-solid" : "bg-bn-surface/90 text-bn-text-secondary"
						}`}
					>
						{selected ? <Icon.check size={12} /> : <Icon.square size={12} />}
					</button>
					{extensionSettings}
				</div>
			</div>

			{/* body */}
			<div className="relative flex flex-1 flex-col px-3.5 pb-3">
				<div className="-mt-5 mb-2">
					<Avatar
						name={displayName(sub, ext)}
						color={color}
						size={48}
						url={profileAvatarUrl(sub.cachedProfile)}
						ring
					/>
				</div>
				<div className="mb-1 flex items-center justify-between">
					<div className="flex min-w-0 items-center gap-1.5">
						{ext.showBadge ? (
							<span
								role="img"
								aria-label={ext.label}
								title={ext.label}
								className="inline-flex shrink-0 items-center"
							>
								{ext.icon ? (
									<DescriptorIcon
										descriptor={{
											icon: ext.icon,
											color: ext.color ?? "var(--color-bn-inactive)",
											shortLabel: ext.shortLabel ?? ext.label,
										}}
										size={16}
									/>
								) : (
									<Icon.globe size={16} />
								)}
							</span>
						) : null}
						<span
							data-bn="subscription-title"
							className="max-w-40 truncate text-bn-base font-bold text-bn-text-primary"
							title={displayName(sub, ext)}
						>
							{displayName(sub, ext)}
						</span>
					</div>
					<Toggle
						value={sub.enabled}
						onChange={onToggleEnabled}
						size="sm"
						disabled={togglePending}
					/>
				</div>
				<div className="mb-2.5 flex items-center gap-1.5 text-bn-xs text-bn-text-secondary">
					<span className="min-w-0 flex-1 truncate tabular-nums" title={accountLabel}>
						{accountLabel}
					</span>
					<span className="shrink-0 whitespace-nowrap tabular-nums">{fansLabel}</span>
				</div>
				{paused && ext ? (
					<WarnNote size="sm" icon={<Icon.extension size={12} />} className="mb-2.5">
						{ext.absent
							? tx("sourceUi.pages.up.UpCard.sourceAbsent", { source: ext.label })
							: tx("sourceUi.pages.up.UpCard.UpCard.5", { source: ext.label })}
					</WarnNote>
				) : null}
				{sub.problems
					.filter((problem) => !problem.warning)
					.map((problem) => (
						<ErrorNote
							key={`${problem.reporter}/${problem.code}`}
							size="sm"
							icon={<Icon.warning size={12} />}
							className="mb-2.5"
						>
							{problem.message}
						</ErrorNote>
					))}
				<SubscriptionFeatures sub={sub} platform={ext} globalFeatures={globalFeatures} />
				{sub.notes ? (
					<div className="mt-2 truncate text-bn-xs italic text-bn-text-secondary" title={sub.notes}>
						{sub.notes}
					</div>
				) : null}
				{cardTags.length > 0 ? (
					<ul
						aria-label={tx("subscriptionTags.cardLabels")}
						className="m-0 mt-2 flex min-w-0 list-none flex-wrap gap-1 p-0"
					>
						{cardTags.map((tag) => (
							<li key={tag.id} className="max-w-full" title={tag.name}>
								<Pill color="var(--color-bn-pink)" subtle size="sm">
									<span className="break-all">{tag.name}</span>
								</Pill>
							</li>
						))}
					</ul>
				) : null}
				{warnings.length > 0 ? (
					<div className="mt-2.5 space-y-2">
						{warnings.map((problem) => (
							<WarnNote
								key={`${problem.reporter}/${problem.code}`}
								size="sm"
								icon={<Icon.warning size={12} />}
							>
								{problem.message}
							</WarnNote>
						))}
					</div>
				) : null}
				<div className="mt-auto pt-2.5 text-right text-bn-xs leading-4 text-bn-text-secondary">
					{tx("sourceUi.pages.up.UpCard.UpCard.8")}{" "}
					<RelativeTime at={sub.cachedProfile?.refreshedAt} />
				</div>
			</div>
		</div>
	);
}

export function SubscriptionFeatures({
	sub,
	platform: ext,
	globalFeatures,
}: Pick<SubscriptionCardProps, "sub" | "platform" | "globalFeatures">) {
	const tx = useT();
	const visible = visibleFeaturesOf(sub, ext);
	const features = subscribedFeatures(sub, globalFeatures).filter((k) => visible.includes(k));
	const changes = CHANGE_KEYS.filter((key) => features.includes(key));
	const individual =
		changes.length > 1 ? BASE_FEATURE_KEYS.filter((key) => features.includes(key)) : features;
	return (
		<div className="flex flex-wrap items-center gap-1">
			{features.length === 0 ? (
				<span className="text-bn-2xs text-bn-text-secondary">
					{tx("sourceUi.pages.up.UpCard.UpCard.6")}
				</span>
			) : (
				individual.map((f) => (
					<Pill
						key={f}
						color={f === "viewerEnter" || f === "viewerChat" ? PUSH_TONE.derived : familyTone(f)}
						subtle
						size="sm"
					>
						{featureLabelOf(f, ext)}
					</Pill>
				))
			)}
			{changes.length > 1 && (
				<span
					className="inline-flex"
					title={changes.map((key) => featureLabelOf(key, ext)).join(" · ")}
				>
					<Pill color={PUSH_TONE.profile} subtle size="sm">
						{tx("sources.alerts.changes")} · {changes.length}
					</Pill>
				</span>
			)}
		</div>
	);
}
