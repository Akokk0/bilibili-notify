import type { SkinManifest } from "@bilibili-notify/contract";

/** Only wallpapers count when the chat tool reports that it created a background. */
export function referencedImages(manifest: SkinManifest): Set<string> {
	const images = new Set<string>();
	for (const mode of [manifest.modes.light, manifest.modes.dark]) {
		if (mode?.wallpaper?.image) images.add(mode.wallpaper.image);
		if (mode?.chat?.wallpaper?.image) images.add(mode.chat.wallpaper.image);
	}
	return images;
}

/** Import, editor saves and AI drafts must resolve every reference in both modes. */
export function checkSkinAssets(manifest: SkinManifest, names: Iterable<string>) {
	const required = referencedImages(manifest);
	for (const mode of [manifest.modes.light, manifest.modes.dark]) {
		if (mode?.fonts?.asset) required.add(mode.fonts.asset);
	}
	const available = new Set(names);
	return {
		missing: [...required].filter((name) => !available.has(name)),
		unused: [...available].filter((name) => !required.has(name)),
	};
}
