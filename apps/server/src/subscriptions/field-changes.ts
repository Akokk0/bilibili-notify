import type { ChangeKey, ImageRef } from "@bilibili-notify/internal";

/** 仅在宿主内传递。没有新图时仍发送文字提醒。 */
export type SubscriptionFieldChange = { subscriptionId: string } & (
	| { feature: Exclude<ChangeKey, "profileAvatar" | "liveCover">; before: string; after: string }
	| { feature: "profileAvatar" | "liveCover"; previousImage?: ImageRef; image: { ref?: ImageRef } }
);

export type PushFieldChange = (change: SubscriptionFieldChange) => void;

/** 未知字段第一次取到值时只记录。签名可以明确清空，其他字段缺值时保留原值。 */
export function reportFieldChange(
	pushChange: PushFieldChange,
	subscriptionId: string,
	feature: Extract<SubscriptionFieldChange, { before: string }>["feature"],
	before: string | undefined,
	after: string | undefined,
): void {
	if (before === undefined || after === undefined || before === after) return;
	if (feature !== "profileBio" && (!before || !after)) return;
	pushChange({ subscriptionId, feature, before, after });
}
