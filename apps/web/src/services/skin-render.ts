import type { SkinEffects, SkinManifest } from "@bilibili-notify/contract";
import { effectiveSkin, type SkinState } from "../store/skin";
import type { ResolvedTheme } from "../store/theme";
import {
	applySkinCss,
	applySkinVars,
	clearSkinCss,
	clearSkinVars,
	composeChatWallpaperCss,
	composeCursorCss,
	composeEffectsCss,
	composeFontFaceCss,
	composeSkinCss,
	composeSkinVars,
	composeWallpaperCss,
	resolveSkinMode,
	type SkinVars,
} from "./skin";
import { composeControlCss } from "./skin-controls";

type Selection = Pick<SkinState, "active" | "preview" | "killSwitch" | "cursorsEnabled">;

export interface DashboardSkin {
	vars: SkinVars;
	css: string;
	lockedTheme: ResolvedTheme | null;
	id: string;
	theme: ResolvedTheme;
	effects: SkinEffects | undefined;
}

/** Only previews can override the user's theme. An editor pin can disappear when deleting one mode. */
function selectedMode(
	manifest: SkinManifest,
	resolved: ResolvedTheme,
	preview: Selection["preview"],
) {
	if (!preview) return { mode: manifest.modes[resolved] ?? {}, theme: resolved, locked: false };
	const pinned = preview.mode;
	const mode = pinned && manifest.modes[pinned];
	if (pinned && mode) return { mode, theme: pinned, locked: true };
	return resolveSkinMode(manifest, resolved);
}

export function skinAssetUrl(id: string, name: string): string {
	return `/api/dashboard/skins/${id}/${name}`;
}

/** Resolve once so the document and the React effects layer always use the same mode and assets. */
export function composeDashboardSkin(s: Selection, resolved: ResolvedTheme): DashboardSkin | null {
	const skin = effectiveSkin(s, resolved);
	if (!skin) return null;
	const { mode, theme, locked } = selectedMode(skin.manifest, resolved, s.preview);
	const assetUrl = (name: string) => skinAssetUrl(skin.id, name);
	return {
		vars: composeSkinVars(mode, assetUrl, theme),
		css: [
			composeControlCss(mode),
			composeSkinCss(skin.manifest, theme),
			composeWallpaperCss(mode, assetUrl, theme),
			composeChatWallpaperCss(mode, assetUrl, theme),
			composeFontFaceCss(mode, assetUrl),
			composeEffectsCss(mode),
			s.cursorsEnabled && composeCursorCss(mode, assetUrl),
		]
			.filter(Boolean)
			.join("\n"),
		lockedTheme: locked ? theme : null,
		id: skin.id,
		theme,
		effects: mode.effects,
	};
}

/** Patch only the values owned by this skin. Never clear all styles between editor keystrokes. */
export function applyDashboardSkin(skin: DashboardSkin | null): void {
	const root = document.documentElement;
	if (!skin) {
		clearSkinVars(root);
		clearSkinCss();
		return;
	}
	applySkinVars(root, skin.vars);
	applySkinCss(skin.css);
}
