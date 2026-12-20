/**
 * 字体后缀 → CSS `@font-face` 的 `format()` 提示。
 *
 * 写上它浏览器才能在**下载之前**判断认不认这份字体 —— 一款完整中文字库有八九兆,
 * 拉完才发现格式不支持是实打实的浪费。注意 ttf / otf 的 format 名与后缀**不同名**
 * (`truetype` / `opentype`),照抄后缀等于没写。
 *
 * 住在契约里是因为服务端(收什么后缀)与 web(拼 @font-face)得认同一份清单。
 */
export const SKIN_FONT_FORMATS: Record<string, string> = {
	woff2: "woff2",
	woff: "woff",
	ttf: "truetype",
	otf: "opentype",
};

const IMAGE_EXTENSIONS = new Set(["png", "jpg", "jpeg", "webp"]);
const ASSET_NAME = /^assets\/[a-z0-9._-]+\.([a-z0-9]+)$/i;

/** ZIP, the manifest and both asset pickers accept exactly the same package paths. */
export function skinAssetKind(name: string): "image" | "font" | undefined {
	if (name.includes("..")) return;
	const ext = ASSET_NAME.exec(name)?.[1]?.toLowerCase();
	if (!ext) return;
	if (IMAGE_EXTENSIONS.has(ext)) return "image";
	if (Object.hasOwn(SKIN_FONT_FORMATS, ext)) return "font";
}

export function isSkinAssetName(name: string): boolean {
	return skinAssetKind(name) !== undefined;
}

export function isSkinCursorImage(name: unknown): name is string {
	return typeof name === "string" && skinAssetKind(name) === "image" && /\.png$/i.test(name);
}

export function splitSkinAssets(names: readonly string[]): { images: string[]; fonts: string[] } {
	const images: string[] = [];
	const fonts: string[] = [];
	for (const name of names) {
		const kind = skinAssetKind(name);
		if (kind === "image") images.push(name);
		if (kind === "font") fonts.push(name);
	}
	return { images, fonts };
}
