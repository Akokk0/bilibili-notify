import { packageText } from "@bilibili-notify/internal/texts";
/** @jsxImportSource vue */

/**
 * 弹幕词云卡的块库 —— 整张正文一个 `body` 块。
 *
 * `body` 是从 `templates/wordcloud-card.tsx` **原样搬**进来的玻璃层整段正文(头部 +
 * 分隔线 + 画布),class、inline style、文案一个字都没动;外框仍留在模板里。这张卡在
 * `CARD_SKIN_BUILTIN_BLOCKS` 里整张就是一个内置块,所以没有原子块可抠。
 *
 * 键名对齐 `CARD_SKIN_BUILTIN_BLOCKS.wordcloud`,一个不多一个不少
 * (`__tests__/card-blocks.test.ts` 对表钉着)。
 *
 * **这块暴露的 CSS 变量**(ADR-0014 决策 13 的 🔗):颜色的**值**留在 inline 的 `--bn-*`
 * 自定义属性里,颜色**属性**写到 class 上 —— 皮肤 CSS 的 `!important` 被清洗器摘掉,
 * inline 声明永远压不过,写成 class 皮肤才染得动。
 *
 * | 变量 | 含义 | 挂在哪 |
 * | --- | --- | --- |
 * | `--bn-ink` | 主文字色(主播名) | 头部的名字 span |
 * | `--bn-ink-faint` | 最弱的文字色(副标题) | 头部的副标题 span |
 * | `--bn-divider-color` | 分割线色 | 分割线自己 |
 *
 * 写法用 UnoCSS 的**任意属性** `[color:var(--bn-x)]`,不用 `text-[var(--bn-x)]`:preset-wind4 的
 * 颜色工具类会编成 `color-mix(in oklab, … , transparent)`,那趟色彩空间往返**会动像素**
 * (本机 Chrome 实测,14 个颜色里 12 个栅格字节变了),像素门当场红。
 */

import { Fragment, h, type VNode } from "vue";
import type { WordCloudCardInput } from "../templates/wordcloud-card";
import type { BlockRenderer } from "./types";

/**
 * 正文的三个同级子节点。模板直接铺这一串而不是铺 `body` 的 Fragment:Vue SSR 给每个
 * Fragment 插锚点注释(`<!--[-->`),多套一层就凭空多两条注释 —— 那既是白白的字节,
 * 也会被 UnoCSS 的 extractor 当成「任意值方括号」吞掉紧随其后的类名(见 `render.ts`)。
 */
function wordCloudBodyChildren(p: WordCloudCardInput): VNode[] {
	const subtitle = p.liveTitle?.trim() || packageText("image.blocks.wordcloud.2");
	const meta = [p.duration, p.dateLabel].filter((v) => Boolean(v && v.trim() !== "")).join(" · ");
	const topWords = (p.topWords ?? [])
		.map((w) => w.trim())
		.filter(Boolean)
		.slice(0, 3);
	const hasStats = p.senderCount !== undefined || p.messageCount !== undefined;
	const hasFooter = hasStats || topWords.length > 0;

	const nodes: VNode[] = [
		/* ── 头部：头像 + 标题 + 直播元信息 ── */
		<div class="flex items-center justify-between gap-[12px] px-[16px] pt-[14px] pb-[10px]">
			<div class="flex items-center gap-[10px] min-w-0">
				{p.creatorAvatarUrl && (
					<img
						class="w-[44px] h-[44px] rounded-full object-cover shrink-0"
						src={p.creatorAvatarUrl}
						alt={packageText("image.blocks.wordcloud.1")}
					/>
				)}
				<div class="flex flex-col gap-[3px] min-w-0">
					<span
						class="text-[16px] font-bold leading-none truncate [color:var(--bn-ink)]"
						style="--bn-ink: #18191C;"
					>
						{p.creatorName}
					</span>
					<span
						class="text-[12px] truncate [color:var(--bn-ink-faint)]"
						style="--bn-ink-faint: #999;"
					>
						{subtitle}
					</span>
				</div>
			</div>
			{meta !== "" && (
				<span
					class="text-[12px] shrink-0 [color:var(--bn-ink-faint)]"
					style="--bn-ink-faint: #999;"
				>
					{meta}
				</span>
			)}
		</div>,

		/* ── 分隔线 ── */
		<div
			class="[background:var(--bn-divider-color)]"
			style="height: 1px; --bn-divider-color: rgba(0,0,0,0.06); margin: 0 16px;"
		/>,

		/* ── 词云画布 ── */
		<div class="px-[16px] pt-[12px] pb-[14px]">
			<canvas id="wordCloudCanvas" style="width: 100%; height: 400px; display: block;" />
		</div>,
	];

	if (hasFooter) {
		nodes.push(
			<div
				class="[background:var(--bn-divider-color)]"
				style="height: 1px; --bn-divider-color: rgba(0,0,0,0.06); margin: 0 16px;"
			/>,
			<div class="flex items-center justify-between gap-[12px] px-[16px] py-[10px] text-[12px]">
				<div
					class="flex items-center gap-[10px] shrink-0 [color:var(--bn-ink-faint)]"
					style="--bn-ink-faint: #999;"
				>
					{p.senderCount !== undefined && (
						<span>{packageText("image.blocks.wordcloud.senders", { count: p.senderCount })}</span>
					)}
					{p.messageCount !== undefined && (
						<span>{packageText("image.blocks.wordcloud.messages", { count: p.messageCount })}</span>
					)}
				</div>
				{topWords.length > 0 && (
					<div class="flex items-center gap-[6px] min-w-0 flex-wrap justify-end">
						<span class="[color:var(--bn-ink-faint)]" style="--bn-ink-faint: #999;">
							{packageText("image.blocks.wordcloud.topWords")}
						</span>
						{topWords.map((word) => (
							<span
								class="px-[8px] py-[2px] rounded-full text-[11px] font-medium [background:var(--bn-tag-bg)] [color:var(--bn-ink)]"
								style="--bn-tag-bg: rgba(128,128,128,0.12); --bn-ink: #18191C;"
							>
								{word}
							</span>
						))}
					</div>
				)}
			</div>,
		);
	}

	return nodes;
}

/** wordcloud 卡的块表(整张正文一个块)。 */
export const WORDCLOUD_BLOCKS: Record<string, BlockRenderer<WordCloudCardInput>> = {
	body: (p) => h(Fragment, null, wordCloudBodyChildren(p)),
};
