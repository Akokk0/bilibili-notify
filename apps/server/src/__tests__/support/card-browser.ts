import { JPEG_BYTES } from "./avatar-fixtures.js";

// 用图库能识别的 JPEG 头，让历史记录和重推原件也走正常的入库路径。
// 保留宿主适配器和 HTML 渲染，只用内存页代替 Chrome。收集器归调用方，不跨套件共用。
export function captureCards(
	real: typeof import("../../runtime/puppeteer.js"),
	renderedHtml: string[],
) {
	const page = () => ({
		setContent: async (html: string) => {
			renderedHtml.push(html);
		},
		waitForFunction: async () => undefined,
		$: async () => ({
			boundingBox: async () => ({ x: 0, y: 0, width: 600, height: 400 }),
			dispose: async () => {},
		}),
		screenshot: async () => Buffer.from(JPEG_BYTES),
		close: async () => {},
		// 适配层给每一页开请求闸(只放行 data:);替身页不发请求,两样都是空操作。
		on: () => {},
		setRequestInterception: async () => {},
	});
	const browser = async () => ({
		connected: true,
		newPage: async () => page(),
		close: async () => {},
		disconnect: () => {},
		process: () => null,
	});
	return {
		...real,
		createPuppeteerAdapter: (opts: Parameters<typeof real.createPuppeteerAdapter>[0]) =>
			real.createPuppeteerAdapter({
				...opts,
				launcher: { launch: browser, connect: browser },
			}),
	};
}
