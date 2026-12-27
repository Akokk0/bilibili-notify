import type { CardKind } from "@bilibili-notify/internal/card-skin";
import { CHANGE_KEYS, type ExtraKey, type FeatureKey } from "@bilibili-notify/internal/features";

export function supportsPreview(
	features: readonly FeatureKey[],
	kind: CardKind,
	extras: readonly ExtraKey[] = [],
) {
	switch (kind) {
		case "change":
			return CHANGE_KEYS.some((key) => features.includes(key));
		case "live":
			return features.includes("liveStart");
		case "wordcloud":
			return features.includes("liveEnd") && extras.includes("wordcloud");
		case "roastBoard":
		case "roastSolo":
			// 示例锐评可能跨平台，不能沿用上一张卡选中的来源。
			return false;
		default:
			return features.includes(kind);
	}
}
