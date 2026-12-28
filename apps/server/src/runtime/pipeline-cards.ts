import { readFileSync } from "node:fs";
import { ImageRenderer, type PuppeteerLike } from "@bilibili-notify/image";
import { atomicWriteJsonSync } from "@bilibili-notify/storage";
import { logText } from "../i18n/index.js";
import {
	CARD_BG_CURSORS_FILE,
	makeExistingCardBgPicker,
	readCardBgDataUrl,
} from "./card-assets.js";
import { type CardBgRotator, createCardBgRotator } from "./card-bg-rotation.js";
import type { PipelineRuntimeOptions } from "./pipeline.js";
import { dataPath } from "./roots.js";

/** 出图器可以在开机后启用或替换。切换浏览器时复用字体读取口与直播封面轮换进度。 */
export function createPipelineCards(
	opts: Pick<
		PipelineRuntimeOptions,
		| "serviceCtx"
		| "configStore"
		| "dataRoot"
		| "loadFontFace"
		| "resolveImageRef"
		| "sources"
		| "cardSkins"
		| "puppeteer"
	>,
) {
	const log = opts.serviceCtx.logger;
	const imageCtx = opts.serviceCtx.forSubsystem("image", "image");
	const globals = () => opts.configStore.getGlobals();
	let imageRenderer: ImageRenderer | null = null;
	// 字体读取口由 runtime 建好传进来,**全进程只有那一个** —— 从前这儿自建一个、
	// 预览路由再自建一个,同一份几十兆的 `@font-face` 就在 512MB 的堆里存了两遍。
	// 热切换浏览器会重建渲染器,读取口跨重建复用,免得又从盘上搓一遍。
	const loadFontFace = opts.loadFontFace;

	const buildImageRenderer = (pup: PuppeteerLike): ImageRenderer => {
		return new ImageRenderer({
			serviceCtx: imageCtx,
			puppeteer: pup,
			config: {
				// 字体与背景图 2026-09-14 退役成皮肤旋钮:值住 `cardSkinKnobs`,由渲染器自己
				// 读盘解析(见 `skin/knob-assets.ts`)。这里不再喂那两样。
				cardSkinKnobs: globals().defaults.cardSkinKnobs,
			},
			resolveAsset: (id) => readCardBgDataUrl(opts.dataRoot, id),
			resolveFontFace: loadFontFace,
			// 卡上的时间按全局时区排;出卡那一刻现取,主人改了设置,后续的卡立刻跟上。
			timezone: () => globals().timezone,
			// 作品卡里的图库引用(配图 / 封面 / 头像 / 小图标)出图前经它转成可画的地址。
			resolveImageRef: opts.resolveImageRef,
			resolveCardSource: (key) => opts.sources.get(key)?.descriptor,
			// 皮肤库那三口(接线层给);没给就是「只有内置默认皮肤」。
			resolveCardSkin: opts.cardSkins?.get,
			resolveCardSkinAsset: opts.cardSkins?.asset,
			onCardSkinFallback: opts.cardSkins?.onFallback,
		});
	};
	if (opts.puppeteer) {
		imageRenderer = buildImageRenderer(opts.puppeteer);
	}

	// ---------- 背景图轮换游标(每次推送轮换 + fs 持久化)----------
	// 游标按 `uid:kind` 独立,落盘 `<dataRoot>/runtime/card-bg-cursors.json`,重启续接不归零。
	// 直播封面在推送时同步轮换，定时只写回有变化的游标。
	const cursorFile = dataPath(opts.dataRoot, ...CARD_BG_CURSORS_FILE);
	const loadCursors = (): Record<string, number> => {
		try {
			const parsed: unknown = JSON.parse(readFileSync(cursorFile, "utf8"));
			return parsed && typeof parsed === "object" ? (parsed as Record<string, number>) : {};
		} catch {
			return {}; // 首次运行 / 文件缺失 / 损坏 → 从零开始
		}
	};
	const cardBgRotator: CardBgRotator = createCardBgRotator(loadCursors());
	const flushCursors = (): void => {
		if (!cardBgRotator.isDirty()) return;
		try {
			atomicWriteJsonSync(cursorFile, cardBgRotator.snapshot());
			cardBgRotator.clearDirty();
		} catch (e) {
			log.warn(
				logText("log.pipeline.cursorWriteFailed"),
				{ event: "pipeline.background_cursors_write_failed", path: cursorFile },
				e,
			);
		}
	};
	const cursorFlushTimer = setInterval(flushCursors, 30_000);
	cursorFlushTimer.unref?.();
	// 轮换前过滤盘上已不存在的资产(配置里的悬空引用):死条目不占游标位、不会渲染成
	// 原封面;全悬空返回 undefined → 推送点静态兜底。今天只剩直播封面在轮 —— 卡片背景图
	// 那条链 2026-09-20 删掉(背景图归皮肤的 `image` 旋钮)。
	const pickExistingCardBg = makeExistingCardBgPicker(opts.dataRoot, cardBgRotator.pick);

	return {
		pickExistingCardBg,
		get imageRenderer() {
			return imageRenderer;
		},
		setImageRenderer(next: ImageRenderer | null) {
			imageRenderer = next;
		},
		enableImageRendering: (pup: PuppeteerLike): boolean => {
			if (imageRenderer) return false; // 幂等:已启用,不重复构造浏览器
			imageRenderer = buildImageRenderer(pup);
			return true;
		},
		// 热切换浏览器来源(dashboard 改 chromePath / chromeEndpoint):无条件重建
		// renderer 并重新注入动态轮询与直播监听。旧 adapter 的 dispose 由调用方(cards 路由)
		// 负责 —— 推送链路各层不持有 adapter,只消费 renderer。
		swapImageRendering: (pup: PuppeteerLike): void => {
			imageRenderer = buildImageRenderer(pup);
		},
		dispose() {
			clearInterval(cursorFlushTimer);
			flushCursors();
		},
	};
}
