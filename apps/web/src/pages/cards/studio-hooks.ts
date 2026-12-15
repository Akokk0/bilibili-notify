import type { CardSkinManifest } from "@bilibili-notify/contract";
import { CARD_STYLE_PARTS, type CardStyleHook } from "@bilibili-notify/internal/card-skin";
import type { SkinSelection } from "./SkinBlocks";
import { blockOf } from "./skin-draft-ops";
export type StudioKind = "post" | "live";
export type StudioCard = NonNullable<CardSkinManifest["cards"][StudioKind]>;
export type StudioEdit = (fn: (m: CardSkinManifest) => CardSkinManifest) => void;

export function hooksOf(block: StudioCard["blocks"][number] | undefined) {
	return block?.kind === "builtin" ? Object.values(CARD_STYLE_PARTS[block.builtin] ?? {}) : [];
}

export function hookForSelection(
	card: StudioCard | undefined,
	selection: SkinSelection,
	previous: CardStyleHook,
): CardStyleHook {
	if (selection?.kind === "frame") return previous === "frame" ? "frame" : "glass";
	if (selection?.kind === "block") {
		const hooks = hooksOf(blockOf(card, selection.id));
		if (hooks.length) return hooks.includes(previous) ? previous : hooks[0];
	}
	if (previous === "frame" || previous === "glass") return previous;
	return card?.blocks.some((b) => hooksOf(b).includes(previous)) ? previous : "glass";
}
