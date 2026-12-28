import type { CardSkinChoice, ImageRenderer } from "@bilibili-notify/image";
import type { ImageRef, Logger } from "@bilibili-notify/internal";
import { logText } from "../../i18n/index.js";

/**
 * Threshold for refusing to render a wordcloud — stays in sync with the
 * original `live-service` heuristic: a board-level wordcloud needs a baseline
 * vocabulary or it looks empty.
 */
const WORDCLOUD_MIN_WORDS = 15;

/** Cap on how many top words are passed into the wordcloud renderer. */
const WORDCLOUD_TOP_WORDS = 100;

export interface WordcloudMeta {
	sourceKey?: string;
	liveTitle?: string;
	duration?: string;
	dateLabel?: string;
	senderCount?: number;
	messageCount?: number;
	topWords?: readonly string[];
}

/**
 * Wraps {@link ImageRenderer.generateWordCloudImg} with the engine's gating
 * logic (≥50 unique words required) and surfaces logger messages identical to
 * the original live-service.
 *
 * The output is a `Buffer` so the caller decides how to frame it as a neutral
 * image segment for the target platform.
 */
export class WordcloudGenerator {
	private readonly getImageRenderer: () => ImageRenderer | null;
	private readonly isImageEnabled: () => boolean;
	private readonly logger: Logger;

	constructor(opts: {
		/**
		 * 渲染器 provider —— 每次 generate() 现取最新引用,使 LiveEngine 在 image
		 * 服务上下线时通过 setImageRenderer 替换内部状态,词云生成自动同步,无需子组件
		 * 接 setter。
		 */
		getImageRenderer: () => ImageRenderer | null;
		/**
		 * 卡片渲染总开关查询。返回 false 时直接跳过 puppeteer 调用,与缺失 imageRenderer
		 * 等价。Adapter 通常用 `() => globals.defaults.cardStyle.enabled` 填充;缺省 () => true。
		 */
		isImageEnabled?: () => boolean;
		logger: Logger;
	}) {
		this.getImageRenderer = opts.getImageRenderer;
		this.isImageEnabled = opts.isImageEnabled ?? (() => true);
		this.logger = opts.logger;
	}

	/**
	 * Render a wordcloud image for `(masterName, masterAvatar)`.
	 *
	 * Returns `undefined` when:
	 * - There are fewer than {@link WORDCLOUD_MIN_WORDS} unique words.
	 * - No `ImageRenderer` was injected (image-engine isn't installed).
	 * - The renderer threw; the error is logged and swallowed so the rest of
	 *   the live-end pipeline (summary + downstream push) keeps running.
	 */
	async generate(
		sortedWords: Array<[string, number]>,
		masterName: string,
		/** 主播头像的图库引用(订阅资料里的那张);没有就不画头像。 */
		masterAvatar?: ImageRef,
		/** 这张卡用哪套皮肤(ADR-0014);undefined = 内置默认。 */
		cardSkin?: string,
		/** 这位 UP 那层旋钮覆盖(按皮肤 id 分,ADR-0014 决策 17 的 🔗);undefined = 全跟全局。 */
		cardSkinKnobs?: CardSkinChoice["cardSkinKnobs"],
		meta?: WordcloudMeta,
	): Promise<Buffer | undefined> {
		if (sortedWords.length < WORDCLOUD_MIN_WORDS) {
			this.logger.debug(logText("log.live.wordcloudTooFew"), {
				event: "live.wordcloud_too_few",
				wordCount: sortedWords.length,
				minimum: WORDCLOUD_MIN_WORDS,
			});
			return undefined;
		}
		if (!this.isImageEnabled()) {
			this.logger.debug(logText("log.live.wordcloudDisabled"), {
				event: "live.wordcloud_disabled",
			});
			return undefined;
		}
		const renderer = this.getImageRenderer();
		if (!renderer?.generateWordCloudImg) return undefined;
		try {
			return await renderer.generateWordCloudImg(
				sortedWords.slice(0, WORDCLOUD_TOP_WORDS),
				masterName,
				masterAvatar,
				{
					...(cardSkin === undefined ? {} : { cardSkin }),
					...(cardSkinKnobs === undefined ? {} : { cardSkinKnobs }),
					...(meta ?? {}),
				},
			);
		} catch (e) {
			this.logger.error(logText("log.live.wordcloudFailed"), { event: "live.wordcloud_failed" }, e);
			return undefined;
		}
	}
}
