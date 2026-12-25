import { urlWithoutQuery } from "@bilibili-notify/http";
import type { ImageRef, LiveRoomProfile, MessageBus, Source } from "@bilibili-notify/internal";
import { reportFieldChange } from "../subscriptions/field-changes.js";
import type { SubscriptionStateStore } from "./subscription-state-store.js";

/** 同一订阅依次合并房间快照和实时变更。缺字段不清空，首次见到的字段只记基线。 */
export async function updateRoomProfile(
	store: Pick<SubscriptionStateStore, "get" | "patch">,
	bus: MessageBus,
	id: string,
	details: LiveRoomProfile,
	signal: AbortSignal,
	covers?: {
		fetch?: Source["fetchLiveCover"];
		keep?: (ref: ImageRef) => Promise<boolean>;
		onError: (error: unknown) => void;
	},
): Promise<void> {
	if (signal.aborted) return;
	const prev = store.get(id)?.cachedLiveRoom;
	const title = details.title?.trim() || prev?.title;
	const category = details.category?.trim() || prev?.category;
	const coverUrl = details.cover?.url ? urlWithoutQuery(details.cover.url) : prev?.coverUrl;
	// 首次取得固定封面也留一份引用。只换签名参数不重抓，失败则下次收到同一网址时补图。
	const changed = coverUrl !== prev?.coverUrl;
	let cover = changed ? undefined : prev?.cover;
	let previousImage = prev?.cover;
	if (covers && details.cover?.url) {
		cover = details.cover.ref ?? cover;
		try {
			if (!cover && covers.fetch) {
				const result = await covers.fetch(details.cover.url, signal);
				if (result.ok) cover = result.ref;
			}
			if (changed && previousImage && covers.keep && !(await covers.keep(previousImage)))
				previousImage = undefined;
		} catch (error) {
			if (!signal.aborted) covers.onError(error);
		}
	}
	if (signal.aborted) return;
	if (
		cover === prev?.cover &&
		title === prev?.title &&
		category === prev?.category &&
		coverUrl === prev?.coverUrl
	)
		return;
	await store.patch(id, {
		cachedLiveRoom: {
			...(title && { title }),
			...(category && { category }),
			...(coverUrl && { coverUrl }),
			...(cover && { cover }),
		},
	});
	if (!prev || signal.aborted) return;
	reportFieldChange(bus, id, "liveTitle", prev.title, title);
	reportFieldChange(bus, id, "liveArea", prev.category, category);
	if (prev.coverUrl && details.cover && changed && (!cover || cover !== prev.cover)) {
		bus.emit("subscription-field-changed", {
			subscriptionId: id,
			feature: "liveCover",
			image: { ...details.cover, ...(cover && { ref: cover }) },
			...(previousImage && { previousImage }),
		});
	}
}
