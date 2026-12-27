/**
 * UP 主的展示名 —— 从 `pages/subscriptions/helpers` 挪来:`components/scope-tabs` 也要用它,
 * 而组件层反向 import 页面层是圈套(pages 本来就 import components,迟早成环)。
 * helpers 原地转口,页面侧引用点不用改。
 */

import {
	creatorAccountLabel,
	displayNameOf,
	type HistoryEntryView,
	type SourceEntry,
	type SubscriptionGroup,
	subscriptionIdentityLabel,
} from "@bilibili-notify/contract";
import type { HistoryRowIdentity } from "@bilibili-notify/internal";
import type { SubscriptionLookup } from "../pages/subscriptions/subscription-lookup";
import {
	type SubscriptionPlatform,
	subscriptionPlatformOf,
} from "../pages/subscriptions/subscription-source";
import { identityColor, type Subscription, subscriptionIdentityOf } from "../types/domain";
import { imageUrl } from "./image-url";

/**
 * B 站订阅没拿到资料时回落到「UID xxx」;拓展订阅(ADR-0019 决策 9)没有 uid,回落到它的外部 id ——
 * 总得认得出是哪一个(别名已退役,ADR-0021 决策 16)。
 */
export function displayName(
	sub: Subscription,
	platform: { label: string; externalIdNoun?: string; displayIdNoun?: string },
): string {
	return displayNameOf(
		{ profileName: sub.cachedProfile?.name },
		creatorAccountLabel(subscriptionIdentityOf(sub), platform, sub.cachedProfile?.displayId),
	);
}

/**
 * 订阅资料里头像的显示地址(ADR-0022 决策 9 下 10-04「⑳ 开片」的 🔗):存进图库的头像 `avatar` 走图库的
 * 同源读口 `/api/images/<ref>`;没有就是 `undefined`(头像件画首字)。所有读订阅头像的地方都走这一个。
 */
export function profileAvatarUrl(profile: { avatar?: string } | undefined): string | undefined {
	if (profile?.avatar) return imageUrl(profile.avatar);
	return undefined;
}

/**
 * 历史行上 UP 的头像地址(ADR-0022 决策 9 下 10-04「⑳ 开片」的 🔗):行写入那一刻的头像快照(图库引用,只有拓展行有)优先;
 * 没有快照(B 站行)就退到订阅**现在**的头像({@link profileAvatarUrl}),再没有就是 `undefined`(头像件画首字)。
 *
 * **过了保留期的行不用快照**:那几天的行已经不是图库的引用方,图随时可能被清扫收走,用它就是一张裂图;
 * 退到订阅现在的头像更稳。Dashboard 与历史页的行都走这一个。
 */
export function historyRowAvatarUrl(
	row: Pick<HistoryEntryView, "avatarSnapshot" | "isPastRetention">,
	profile: { avatar?: string } | undefined,
): string | undefined {
	if (row.avatarSnapshot && !row.isPastRetention) return imageUrl(row.avatarSnapshot);
	return profileAvatarUrl(profile);
}

/** 身份强调色服从来源描述符，与服务端出图使用同一规则。 */
export function subscriptionColor(
	sub: Subscription,
	platform: { colorByExternalId?: boolean } | undefined,
): string {
	return identityColor(subscriptionIdentityOf(sub), platform);
}

/** 历史与订阅使用同一来源规则；订阅删后仍按历史身份取色。 */
export function historyRowColor(
	row: HistoryRowIdentity,
	platform: { colorByExternalId?: boolean } | undefined,
): string {
	return identityColor(row.identity, platform);
}

/**
 * 历史行「这是谁」的那行字(决策 73),名字对不上时拿它兜底:B 站行「UID xxx」;拓展行「平台名 ·
 * 外部 id」。平台名由调用方按已装拓展的清单取(`subscriptionPlatformOf`);不给、或拓展卸载了取不到,
 * 写拓展 id(同决策 10)。
 */
export function historyRowIdentity(
	row: HistoryRowIdentity,
	platform: { label: string; externalIdNoun?: string },
): string {
	return subscriptionIdentityLabel(row.identity, platform);
}

export interface HistoryRowDisplay {
	name: string;
	avatar: string | undefined;
	color: string;
	platform: SubscriptionPlatform;
	isGrouped: boolean;
	currentGroup: SubscriptionGroup | undefined;
	triggerMember: {
		name: string;
		accountLabel: string;
		sub: Subscription | undefined;
	};
}

/**
 * 历史行 / 时间轴的统一展示解析（Q2/Q3）：
 * - 触发成员仍在某个聚合内 → 用当前聚合名与头像（含入组前的历史记录）；
 * - 否则若记录带 `groupSnapshot` → 回退写入时的聚合名与头像（过了保留期不用快照图）；
 * - 否则按普通订阅展示。
 * 平台图标始终表示触发本次推送的来源账号。
 */
export function resolveHistoryRowDisplay(
	entry: HistoryEntryView,
	subs: SubscriptionLookup,
	groupById: ReadonlyMap<string, SubscriptionGroup>,
	sources: readonly SourceEntry[] | undefined,
): HistoryRowDisplay {
	const sub = subs.forRow(entry);
	const platform = subscriptionPlatformOf(entry.identity, sources);
	const accountLabel = creatorAccountLabel(entry.identity, platform, sub?.cachedProfile?.displayId);
	const memberName = displayNameOf(
		{ eventName: entry.nameSnapshot, profileName: sub?.cachedProfile?.name },
		accountLabel,
	);
	const memberAvatar = historyRowAvatarUrl(entry, sub?.cachedProfile);
	const memberColor = historyRowColor(entry, platform);
	const currentGroup = sub?.subscriptionGroupId
		? groupById.get(sub.subscriptionGroupId)
		: undefined;
	if (currentGroup) {
		const avatarSub = subs.byId(currentGroup.avatarSubscriptionId);
		const groupSnapshotAvatar =
			!entry.isPastRetention &&
			entry.groupSnapshot?.subscriptionGroupId === currentGroup.id &&
			entry.groupSnapshot.avatar
				? imageUrl(entry.groupSnapshot.avatar)
				: undefined;
		return {
			name: currentGroup.name,
			avatar: profileAvatarUrl(avatarSub?.cachedProfile) ?? groupSnapshotAvatar,
			color: avatarSub
				? subscriptionColor(avatarSub, subscriptionPlatformOf(avatarSub.identity, sources))
				: memberColor,
			platform,
			isGrouped: true,
			currentGroup,
			triggerMember: { name: memberName, accountLabel, sub },
		};
	}
	if (entry.groupSnapshot) {
		return {
			name: entry.groupSnapshot.name,
			avatar:
				entry.groupSnapshot.avatar && !entry.isPastRetention
					? imageUrl(entry.groupSnapshot.avatar)
					: undefined,
			color: memberColor,
			platform,
			isGrouped: true,
			currentGroup: undefined,
			triggerMember: { name: memberName, accountLabel, sub },
		};
	}
	return {
		name: memberName,
		avatar: memberAvatar,
		color: memberColor,
		platform,
		isGrouped: false,
		currentGroup: undefined,
		triggerMember: { name: memberName, accountLabel, sub },
	};
}
