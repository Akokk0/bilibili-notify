import { BLOCK_CARD_SKIN } from "@bilibili-notify/internal";
import { ImageRenderer, type ImageRendererOptions } from "../image-renderer";
import type { PageLike } from "../puppeteer";

// 只替代最后的截图，保留模板、皮肤与高度检查。每次创建单独的页面和 HTML 记录。
export function makeCardRenderer(extra: Partial<ImageRendererOptions> = {}, height = 400) {
	const captured: string[] = [];
	const page: PageLike = {
		setContent: async (html) => {
			captured.push(html);
		},
		waitForFunction: async () => undefined,
		$: async () => ({
			boundingBox: async () => ({ x: 0, y: 0, width: 600, height }),
			dispose: async () => {},
		}),
		screenshot: async () => Buffer.from("fake-jpeg"),
		close: async () => {},
	};
	const renderer = new ImageRenderer({
		serviceCtx: {
			logger: { debug() {}, info() {}, warn() {}, error() {} },
			setInterval: () => ({ dispose() {} }),
			setTimeout: () => ({ dispose() {} }),
			onDispose: () => {},
			signal: new AbortController().signal,
			track: () => {},
		},
		puppeteer: { page: async () => page },
		config: { font: "sans-serif" },
		resolveAsset: async () => "",
		resolveFontFace: async () => "",
		timezone: () => "Asia/Shanghai",
		...extra,
	});
	return { renderer, captured };
}

export function makeBlockRenderer(options: Partial<ImageRendererOptions> = {}) {
	return makeCardRenderer({ resolveCardSkin: () => BLOCK_CARD_SKIN, ...options });
}
