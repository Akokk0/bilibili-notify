import { urlWithoutQuery } from "@bilibili-notify/http";
import type { ImageRef, LiveRoomProfile, MessageBus, Source } from "@bilibili-notify/internal";
import { reportFieldChange } from "../subscriptions/field-changes.js";
import type { RecordChangeBaselines } from "./change-baselines.js";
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
	record?: RecordChangeBaselines,
): Promise<void> {
	if (signal.aborted) return;
	const prev = store.get(id)?.cachedLiveRoom;
	const title = details.title?.trim() || prev?.title;
	const category = details.category?.trim() || prev?.category;
	const incoming = details.cover;
	const refChanged = !!incoming?.ref && incoming.ref !== prev?.cover;
	const coverUrl = incoming?.url
		? urlWithoutQuery(incoming.url)
		: refChanged
			? undefined
			: prev?.coverUrl;
	// 纯引用也能标识封面。相同 URL 重试补图时只更新缓存，不再通知。
	const changed = coverUrl !== prev?.coverUrl || (refChanged && !!prev?.cover);
	let cover = incoming?.ref ?? (changed ? undefined : prev?.cover);
	let previousImage = prev?.cover;
	if (covers && incoming) {
		try {
			if (!cover && incoming.url && covers.fetch) {
				const result = await covers.fetch(incoming.url, signal);
				if (result.ok) cover = result.ref;
			}
			if (changed && previousImage && covers.keep && !(await covers.keep(previousImage)))
				previousImage = undefined;
		} catch (error) {
			if (!signal.aborted) covers.onError(error);
		}
	}
	if (signal.aborted) return;
	const baseline = record?.({
		liveTitle: !!details.title?.trim(),
		liveArea: !!details.category?.trim(),
		liveCover: !!(incoming?.url || incoming?.ref),
	});
	if (
		!baseline?.patch &&
		cover === prev?.cover &&
		title === prev?.title &&
		category === prev?.category &&
		coverUrl === prev?.coverUrl
	)
		return;
	await store.patch(id, {
		...baseline?.patch,
		cachedLiveRoom: {
			...(title && { title }),
			...(category && { category }),
			...(coverUrl && { coverUrl }),
			...(cover && { cover }),
		},
	});
	if (!prev || signal.aborted) return;
	if (!baseline || baseline.compare("liveTitle"))
		reportFieldChange(bus, id, "liveTitle", prev.title, title);
	if (!baseline || baseline.compare("liveArea"))
		reportFieldChange(bus, id, "liveArea", prev.category, category);
	if (
		(!baseline || baseline.compare("liveCover")) &&
		(prev.coverUrl || prev.cover) &&
		incoming &&
		changed &&
		(!cover || cover !== prev.cover)
	) {
		bus.emit("subscription-field-changed", {
			subscriptionId: id,
			feature: "liveCover",
			image: { ...incoming, ...(cover && { ref: cover }) },
			...(previousImage && { previousImage }),
		});
	}
}
