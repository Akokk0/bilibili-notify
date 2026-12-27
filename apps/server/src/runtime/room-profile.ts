import type { ImageRef, LiveRoomProfile } from "@bilibili-notify/internal";
import { type PushFieldChange, reportFieldChange } from "../subscriptions/field-changes.js";
import type { RecordChangeBaselines } from "./change-baselines.js";
import type { SubscriptionStateStore } from "./subscription-state-store.js";

/** 同一订阅依次合并房间快照和实时变更。缺字段不清空，首次见到的字段只记基线。 */
export async function updateRoomProfile(
	store: Pick<SubscriptionStateStore, "get" | "patch">,
	pushChange: PushFieldChange,
	id: string,
	details: LiveRoomProfile,
	signal: AbortSignal,
	record: RecordChangeBaselines,
	keep: (ref: ImageRef) => Promise<boolean>,
): Promise<void> {
	if (signal.aborted) return;
	const prev = store.get(id)?.cachedLiveRoom;
	const title = details.title?.trim() || prev?.title;
	const category = details.category?.trim() || prev?.category;
	const incoming = details.cover?.ref;
	const hasCover = !!(incoming || details.coverRevision);
	// 有版本时，取图失败也能识别变化。同版本补图只入库，同图换版本不提醒。
	const coverRevision = hasCover ? details.coverRevision : prev?.coverRevision;
	const versionChanged = coverRevision !== prev?.coverRevision;
	const cover = incoming ?? (versionChanged ? undefined : prev?.cover);
	const changed =
		hasCover &&
		(prev?.coverRevision || prev?.cover) &&
		(coverRevision && prev?.coverRevision ? versionChanged : !!incoming) &&
		(!incoming || incoming !== prev?.cover);
	const previousImage =
		changed && incoming && prev?.cover && (await keep(prev.cover)) ? prev.cover : undefined;
	if (signal.aborted) return;
	const baseline = record({
		liveTitle: !!details.title?.trim(),
		liveArea: !!details.category?.trim(),
		liveCover: hasCover,
	});
	if (
		!baseline.patch &&
		cover === prev?.cover &&
		title === prev?.title &&
		category === prev?.category &&
		!versionChanged
	)
		return;
	await store.patch(id, {
		...baseline.patch,
		cachedLiveRoom: {
			...(title && { title }),
			...(category && { category }),
			...(coverRevision && { coverRevision }),
			...(cover && { cover }),
		},
	});
	if (!prev || signal.aborted) return;
	if (baseline.compare("liveTitle"))
		reportFieldChange(pushChange, id, "liveTitle", prev.title, title);
	if (baseline.compare("liveArea"))
		reportFieldChange(pushChange, id, "liveArea", prev.category, category);
	if (changed && baseline.compare("liveCover")) {
		pushChange({
			subscriptionId: id,
			feature: "liveCover",
			image: incoming ? { ref: incoming } : {},
			...(previousImage && { previousImage }),
		});
	}
}
