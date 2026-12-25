import type { MessageBus, SubscriptionFieldChange } from "@bilibili-notify/internal";

/** 未知字段第一次取到值时只记录。签名可以明确清空，其他字段缺值时保留原值。 */
export function reportFieldChange(
	bus: MessageBus,
	subscriptionId: string,
	feature: Extract<SubscriptionFieldChange, { before: string }>["feature"],
	before: string | undefined,
	after: string | undefined,
): void {
	if (before === undefined || after === undefined || before === after) return;
	if (feature !== "profileBio" && (!before || !after)) return;
	bus.emit("subscription-field-changed", { subscriptionId, feature, before, after });
}
