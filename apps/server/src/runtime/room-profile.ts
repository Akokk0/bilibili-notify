import { urlWithoutQuery } from "@bilibili-notify/http";
import type { LiveRoomProfile, MessageBus } from "@bilibili-notify/internal";
import { reportFieldChange } from "../subscriptions/field-changes.js";
import type { SubscriptionStateStore } from "./subscription-state-store.js";

/** 同一订阅依次合并房间快照和实时变更。缺字段不清空，首次见到的字段只记基线。 */
export async function updateRoomProfile(
	store: Pick<SubscriptionStateStore, "get" | "patch">,
	bus: MessageBus,
	id: string,
	details: LiveRoomProfile,
	signal: AbortSignal,
): Promise<void> {
	if (signal.aborted) return;
	const prev = store.get(id)?.cachedLiveRoom;
	const title = details.title?.trim() || prev?.title;
	const category = details.category?.trim() || prev?.category;
	const coverUrl = details.cover?.url ? urlWithoutQuery(details.cover.url) : prev?.coverUrl;
	if (title === prev?.title && category === prev?.category && coverUrl === prev?.coverUrl) return;
	await store.patch(id, {
		cachedLiveRoom: {
			...(title && { title }),
			...(category && { category }),
			...(coverUrl && { coverUrl }),
		},
	});
	if (!prev || signal.aborted) return;
	reportFieldChange(bus, id, "liveTitle", prev.title, title);
	reportFieldChange(bus, id, "liveArea", prev.category, category);
	if (prev.coverUrl && details.cover && coverUrl !== prev.coverUrl) {
		bus.emit("subscription-field-changed", {
			subscriptionId: id,
			feature: "liveCover",
			image: details.cover,
		});
	}
}
