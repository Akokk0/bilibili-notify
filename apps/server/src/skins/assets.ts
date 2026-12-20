import { SKIN_LIMITS, type SkinManifest } from "@bilibili-notify/contract";
import { readImageSize, sniffImageFormat } from "@bilibili-notify/internal";
import { t as serverText } from "../i18n/index.js";

export function cursorImages(manifest: SkinManifest): Set<string> {
	const images = new Set<string>();
	for (const mode of Object.values(manifest.modes)) {
		for (const cursor of Object.values(mode.cursors ?? {})) images.add(cursor.image);
	}
	return images;
}

/** Validate PNG headers and pixel coordinates for both imported and edited skins. */
export function cursorImageError(bytes: Uint8Array | undefined, field: string, x = 0, y = 0) {
	const size = bytes && sniffImageFormat(bytes) === "png" && readImageSize(bytes);
	if (
		size &&
		Math.max(size.width, size.height) <= SKIN_LIMITS.cursorSize &&
		x < size.width &&
		y < size.height
	)
		return;
	return serverText("service.skins.schema.cursor", { field, size: SKIN_LIMITS.cursorSize });
}

export function cursorImageErrors(manifest: SkinManifest, assets: ReadonlyMap<string, Uint8Array>) {
	const errors: string[] = [];
	for (const [theme, mode] of Object.entries(manifest.modes)) {
		for (const [key, cursor] of Object.entries(mode.cursors ?? {})) {
			const issue = cursorImageError(
				assets.get(cursor.image),
				`modes.${theme}.cursors.${key} (${cursor.image})`,
				cursor.x,
				cursor.y,
			);
			if (issue) errors.push(issue);
		}
	}
	return errors;
}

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
	for (const image of cursorImages(manifest)) required.add(image);
	const available = new Set(names);
	return {
		missing: [...required].filter((name) => !available.has(name)),
		unused: [...available].filter((name) => !required.has(name)),
	};
}
