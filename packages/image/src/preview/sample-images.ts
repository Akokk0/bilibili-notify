import type { PostImage } from "@bilibili-notify/internal";
import { packageText } from "@bilibili-notify/internal/texts";
import { escapeHtml } from "../html-escape";

// 只有预览解析器认得这些引用。与真实出卡一样，作品、观众和徽章均通过引用取图。
export const SAMPLE_AVATAR_REF = `${"0".repeat(63)}1.png`;
export const SAMPLE_FAN_AVATAR_REF = `${"0".repeat(63)}2.png`;
export const SAMPLE_PINK_AVATAR_REF = `${"0".repeat(63)}3.png`;
/** 示例视频的封面、会员卡的档位徽章:同样是引用(出图只认引用,只有地址的图画占位)。 */
export const SAMPLE_COVER_REF = `${"0".repeat(63)}4.png`;
export const SAMPLE_BADGE_REF = `${"0".repeat(63)}5.png`;
function cover(fill: string) {
	return `data:image/svg+xml;utf8,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 600 338'%3E%3Crect width='600' height='338' fill='%23${fill}'/%3E%3Ctext x='50%25' y='50%25' fill='white' font-size='32' text-anchor='middle' dominant-baseline='middle'%3ECover%3C/text%3E%3C/svg%3E`;
}
export const SVG_COVER = cover("FB7299");
export const SVG_PREVIOUS_COVER = cover("00AEEC");

function avatar(fill: string, size: number, label: string) {
	return `data:image/svg+xml;utf8,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'%3E%3Ccircle cx='32' cy='32' r='32' fill='%23${fill}'/%3E%3Ctext x='50%25' y='52%25' fill='white' font-size='${size}' text-anchor='middle' dominant-baseline='middle'%3E${encodeURIComponent(escapeHtml(label))}%3C/text%3E%3C/svg%3E`;
}

export const SVG_AVATAR_BLUE = avatar("00AEEC", 30, "C");
export const SVG_AVATAR_PINK = avatar("FB7299", 28, "C");
export const OVERVIEW_AVATAR_URL = avatar("00AEEC", 30, "UP");
const REPOST_AVATAR_URL = avatar("FB7299", 28, "UP");

/** 图文场面一共几张图(图廊最满的样子)。 */
export const SAMPLE_PIC_COUNT = 9;
/** 图文场面第 `n` 张图(从 1 数)的引用,排在上面那几个内置引用之后。 */
const samplePicRef = (n: number): string => `${(5 + n).toString(16).padStart(64, "0")}.png`;

/**
 * 图文场面的占位图:编了号、两色相间,一眼看得出排列顺序。现画的内联 SVG,不带任何外部素材。
 */
function samplePicImage(n: number, width: number, height: number): string {
	const fill = n % 2 === 1 ? "%23FB7299" : "%2300AEEC";
	return `data:image/svg+xml;utf8,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 ${width} ${height}'%3E%3Crect width='${width}' height='${height}' fill='${fill}'/%3E%3Ctext x='50%25' y='50%25' fill='white' font-size='96' text-anchor='middle' dominant-baseline='middle'%3E${n}%3C/text%3E%3C/svg%3E`;
}

/** 图文场面每张图的尺寸:第 5 张是**长图**(高超过宽的两倍),好让九宫格里那个「长图」角标也有地方露面。 */
const samplePicSize = (n: number): { width: number; height: number } => ({
	width: 400,
	height: n === 5 ? 1000 : 400,
});

export function samplePic(n: number): PostImage {
	return { ref: samplePicRef(n), ...samplePicSize(n) };
}

const SAMPLE_IMAGES: Readonly<Record<string, string>> = {
	[SAMPLE_AVATAR_REF]: SVG_AVATAR_BLUE,
	get [SAMPLE_FAN_AVATAR_REF]() {
		return avatar("fdcb6e", 28, packageText("image.preview.sample-cards.1"));
	},
	[SAMPLE_PINK_AVATAR_REF]: SVG_AVATAR_PINK,
	[SAMPLE_COVER_REF]: SVG_COVER,
	get [SAMPLE_BADGE_REF]() {
		return `data:image/svg+xml;utf8,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 175 175'%3E%3Ccircle cx='87' cy='87' r='72' fill='%234ebcec' opacity='0.85'/%3E%3Ctext x='50%25' y='52%25' fill='white' font-size='42' font-weight='bold' text-anchor='middle' dominant-baseline='middle'%3E${encodeURIComponent(escapeHtml(packageText("image.preview.sample-cards.2")))}%3C/text%3E%3C/svg%3E`;
	},
	...Object.fromEntries(
		Array.from({ length: SAMPLE_PIC_COUNT }, (_, i) => {
			const { width, height } = samplePicSize(i + 1);
			return [samplePicRef(i + 1), samplePicImage(i + 1, width, height)];
		}),
	),
};

export function sampleImageUrl(ref: string): string | undefined {
	return SAMPLE_IMAGES[ref];
}

export function overviewImageUrl(ref: string): string | undefined {
	if (ref === SAMPLE_AVATAR_REF) return OVERVIEW_AVATAR_URL;
	if (ref === SAMPLE_PINK_AVATAR_REF) return REPOST_AVATAR_URL;
	return sampleImageUrl(ref);
}
