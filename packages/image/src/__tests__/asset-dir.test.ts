/**
 * 单元测试 —— 自带静态资源的定位,以及「ESM 源码里不许用裸 `__dirname`」这条守卫。
 *
 * 起因是主人报的一个 bug:dev 服务器下生成词云当场
 * `__dirname is not defined`。这些包全是 ESM(`"type": "module"`),源码里本来就没有
 * 这个变量;当时 `vite.config.ts` 开着 `shims: true`,给**产物**注入了一个,所以
 * 生产一直好的。而 dev 服务器不走产物 —— `apps/server/tsconfig.dev.json` 的 paths
 * 把工作区包直接映到各包的 `src/index.ts`,tsx 加载源码,shim 无从注入。
 *
 * 修法是改用 `dirname(fileURLToPath(import.meta.url))`(见 ASSET_DIR),源码与两种
 * 产物都成立,那个 shims 开关也就一并撤了。
 *
 * ## 为什么守卫是「扫源码」而不是「跑一遍」
 *
 * 因为 vitest **会**给源码注入 `__dirname`(它的 SSR 变换为 CJS 互操作补的)。
 * 也就是说在这个测试文件里调 `generateWordCloudImg`,裸 `__dirname` 照样能过 ——
 * 那是一条假绿的测试,恰恰漏掉的就是主人踩到的这个坑。实测确认过:同一段代码在
 * `tsx --tsconfig tsconfig.dev.json` 下报 `__dirname is not defined`,在 vitest 下
 * 一切正常。
 *
 * 所以要抓住它只有两条路:去 spawn 一个 tsx 进程(慢且脆),或者**静态扫源码**。
 * 取后者。
 */

import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vite-plus/test";
import { injectWordCloudScript, wordCloudInitScript } from "../templates/wordcloud";
import { renderViaDefaultSkin } from "./fixtures/skin-render";

describe("wordCloudInitScript — 零依赖内联词云布局", () => {
	it("无需读盘即可生成包含确定性螺旋布局的词云 HTML", async () => {
		const html = injectWordCloudScript(
			await renderViaDefaultSkin("wordcloud", { creatorName: "咩栗" }, { title: "弹幕词云" }),
			wordCloudInitScript([["弹幕", 3]]),
		);
		expect(html).toContain("renderZeroDepWordCloud");
		expect(html).toContain("window.wordcloudDone = true");
		expect(html).not.toContain("WordCloud(canvas");
	});

	function draw(
		words: Array<[string, number]>,
		fontsReady = Promise.resolve(),
		colors: Record<string, string> = {},
	) {
		const script = wordCloudInitScript(words).match(/<script>([\s\S]*?)<\/script>/)?.[1];
		if (!script) throw new Error("Missing wordcloud script");
		const ctx = {
			font: "",
			fillStyle: "",
			scale: vi.fn(),
			measureText: vi.fn((text: string) => ({
				width: Array.from(text).length * Number(ctx.font.match(/(\d+)px/)?.[1]),
			})),
			rotate: vi.fn(),
			save: vi.fn(),
			translate: vi.fn(),
			fillText: vi.fn(),
			restore: vi.fn(),
		};
		const frame = { querySelector: vi.fn(() => null) };
		const canvas = {
			closest: vi.fn((selector: string) => (selector === '[data-bn="frame"]' ? frame : null)),
			getContext: () => ctx,
		};
		const window = { wordcloudDone: false };
		const rendering: unknown = runInNewContext(script, {
			document: {
				body: { querySelector: () => null },
				fonts: { ready: fontsReady },
				getElementById: () => canvas,
			},
			getComputedStyle: (element: unknown) =>
				element === canvas
					? {
							width: "640px",
							height: "400px",
							fontFamily: "CanvasFont",
							getPropertyValue: (key: string) => colors[key] ?? "",
						}
					: { fontFamily: "serif" },
			window,
		});

		return { ctx, canvas, window, rendering };
	}

	it("整卡模板可用局部 CSS 指定词频配色", async () => {
		const { ctx, rendering } = draw([["chat", 8]], Promise.resolve(), {
			"--bn-cloud-top": "#1d79ba",
		});
		await rendering;
		expect(ctx.fillStyle).toBe("#1d79ba");
	});
	it("最高频长词按可用宽度缩放保留，不能让它从词云里消失", async () => {
		const top = "这首歌可以再唱一遍吗真的太好听了";
		const { ctx, rendering } = draw([
			[top, 100],
			["安可", 5],
		]);
		await rendering;
		expect(ctx.fillText.mock.calls.map(([text]) => text)).toEqual([top, "安可"]);
	});

	it("满额词云能同时读到头部热词和低频词，英文和数字保持横排", async () => {
		const words = Array.from({ length: 100 }, (_, i): [string, number] => [`A${i}`, 100 - i]);
		const { ctx, rendering } = draw(words);
		await rendering;
		const painted = ctx.fillText.mock.calls.map(([text]) => text);
		expect(painted.slice(0, 3)).toEqual(["A0", "A1", "A2"]);
		expect(new Set(painted).size).toBeGreaterThanOrEqual(60);
		expect(painted.some((word) => /^A9\d$/.test(word))).toBe(true);
		expect(ctx.rotate).not.toHaveBeenCalled();
	});

	it("等待字体就绪后，以画布自身的字体测量并绘制词云", async () => {
		let finishLoading: () => void = () => {};
		const fontsReady = new Promise<void>((resolve) => {
			finishLoading = resolve;
		});
		const { ctx, canvas, window, rendering } = draw([["chat", 3]], fontsReady);
		await Promise.resolve();
		expect(ctx.measureText).not.toHaveBeenCalled();
		expect(window.wordcloudDone).toBe(false);
		finishLoading();
		await rendering;
		expect(canvas.closest).toHaveBeenCalledWith('[data-bn="frame"]');
		expect(ctx.font).toMatch(/ CanvasFont$/);
		expect(ctx.fillText).toHaveBeenCalledWith("chat", 0, 0);
		expect(window.wordcloudDone).toBe(true);
	});
});

/**
 * 这条守卫管的是**整个** `packages/`,不只是 image —— 任何一个包在源码里写裸
 * `__dirname`,dev 服务器加载它的那一刻就会以同样的方式炸,而产物照旧全绿。
 * 守卫落在 image 包只是因为这里是踩坑现场。
 *
 */
describe("packages 源码里不许出现裸 __dirname", () => {
	const PACKAGES_DIR = join(dirname(fileURLToPath(import.meta.url)), "../../..");

	// `__tests__` 也跳过:测试文件不会被 dev 服务器加载,而它们(包括本文件)为了
	// 讲清楚这条规则,正文里必然要提到那个标识符。
	const SKIP = new Set(["node_modules", "lib", "dist", "__tests__"]);

	async function* walk(dir: string): AsyncGenerator<string> {
		for (const entry of await readdir(dir, { withFileTypes: true })) {
			if (SKIP.has(entry.name)) continue;
			const full = join(dir, entry.name);
			if (entry.isDirectory()) yield* walk(full);
			else if (/\.(ts|tsx|mts)$/.test(entry.name)) yield full;
		}
	}

	it("扫一遍所有 src,一处都不该有", async () => {
		const pkgs = (await readdir(PACKAGES_DIR, { withFileTypes: true }))
			.filter((e) => e.isDirectory())
			.map((e) => join(PACKAGES_DIR, e.name, "src"))
			.filter((p) => existsSync(p));
		expect(pkgs.length).toBeGreaterThan(3); // 目录没扫到时别假绿

		const offenders: string[] = [];
		for (const pkgSrc of pkgs) {
			for await (const file of walk(pkgSrc)) {
				const text = await readFile(file, "utf8");
				for (const [i, line] of text.split("\n").entries()) {
					// 只看代码里真的**读**这个标识符的地方。注释里提它是允许的 ——
					// 本文件和 image 的 vite.config 都得解释这件事。
					const code = line.replace(/\/\/.*$/, "").replace(/^\s*\*.*$/, "");
					if (/(?<![\w$."'])__dirname\b/.test(code)) {
						offenders.push(`${relative(PACKAGES_DIR, file)}:${i + 1}`);
					}
				}
			}
		}
		expect(
			offenders,
			"ESM 源码里 __dirname 不存在;改用 dirname(fileURLToPath(import.meta.url))",
		).toEqual([]);
	});
});
