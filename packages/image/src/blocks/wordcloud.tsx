/** @jsxImportSource vue */

import { packageText } from "@bilibili-notify/internal/texts";
import type { WordCloudCardInput } from "../templates/wordcloud-card";
import type { BlockRenderer } from "./types";

/** 装饰落在椭圆轮廓外的两个角，随画布缩放。 */
function sparkles(position: string) {
	return (
		<svg
			aria-hidden="true"
			viewBox="0 0 70 46"
			style={`position:absolute;width:min(10%,66px);${position}`}
		>
			<path fill="#9483ea" d="M18 3Q19 16 31 17Q19 18 18 31Q17 18 5 17Q17 16 18 3" />
			<path fill="#ed97bb" d="M42 21Q43 28 50 29Q43 30 42 37Q41 30 34 29Q41 28 42 21" />
			<circle cx="58" cy="7" r="3" fill="#88b9ef" />
		</svg>
	);
}

function header(p: WordCloudCardInput) {
	const subtitle = p.liveTitle?.trim();
	const meta = [p.duration, p.dateLabel].filter((v) => v?.trim()).join(" · ");
	return (
		<div class="flex items-center justify-between flex-wrap gap-[12px]">
			<div class="flex items-center gap-[12px] min-w-0" style="flex:1 1 200px">
				{p.creatorAvatarUrl && (
					<img
						class="w-[48px] h-[48px] rounded-full object-cover shrink-0"
						style="box-shadow:0 0 0 2px #fff9,0 3px 10px #4b44841a"
						src={p.creatorAvatarUrl}
						alt={packageText("image.blocks.wordcloud.1")}
					/>
				)}
				<div class="flex flex-col gap-[3px] min-w-0">
					<span
						class="text-[18px] font-bold truncate [color:var(--bn-ink)]"
						style="--bn-ink:#23243f"
					>
						{p.creatorName}
					</span>
					{subtitle && (
						<span
							class="text-[14px] truncate [color:var(--bn-ink-faint)]"
							style="--bn-ink-faint:#646b84"
						>
							{subtitle}
						</span>
					)}
				</div>
			</div>
			<div class="flex flex-col items-end gap-[4px] min-w-0 ml-auto">
				<div
					class="flex items-center gap-[7px] font-bold text-[16px] [color:var(--bn-ink)]"
					style="--bn-ink:#6553cb"
				>
					<svg
						aria-hidden="true"
						width="21"
						height="21"
						viewBox="0 0 24 24"
						fill="none"
						stroke="currentColor"
						stroke-width="1.9"
						stroke-linecap="round"
						stroke-linejoin="round"
					>
						<path d="M7 18H6a4 4 0 0 1-4-4V7a4 4 0 0 1 4-4h12a4 4 0 0 1 4 4v7a4 4 0 0 1-4 4h-6l-5 4z" />
						<path d="M8 10v1m4-4v7m4-5v3" />
					</svg>
					{subtitle
						? packageText("image.image-renderer.9")
						: packageText("image.blocks.wordcloud.2")}
				</div>
				{meta && (
					<span
						class="text-[13px] text-right [color:var(--bn-ink-faint)]"
						style="--bn-ink-faint:#646b84"
					>
						{meta}
					</span>
				)}
			</div>
		</div>
	);
}

const tagColors = [
	"--bn-tag-bg:#9062ed1c;--bn-ink:#6244d9",
	"--bn-tag-bg:#499fec1c;--bn-ink:#1475bd",
	"--bn-tag-bg:#ed6c9b1c;--bn-ink:#c03c71",
];

function footer(p: WordCloudCardInput) {
	const topWords = (p.topWords ?? [])
		.map((w) => w.trim())
		.filter(Boolean)
		.slice(0, 3);
	const hasStats = p.senderCount !== undefined || p.messageCount !== undefined;
	if (!hasStats && !topWords.length) return null;

	return (
		<div
			class="flex items-center flex-wrap justify-between gap-[12px] pt-[16px] text-[14px] [color:var(--bn-ink-faint)] [border-top:1px_solid_var(--bn-divider-color)]"
			style="--bn-divider-color:#8085ad33;--bn-ink-faint:#57617d"
		>
			{hasStats && (
				<div class="flex items-center flex-wrap gap-[16px] font-medium">
					{p.senderCount !== undefined && (
						<span class="flex items-center gap-[6px]">
							<svg
								aria-hidden="true"
								width="18"
								height="18"
								viewBox="0 0 24 24"
								fill="none"
								stroke="currentColor"
								stroke-width="1.8"
								stroke-linecap="round"
							>
								<circle cx="9" cy="8" r="4" />
								<path d="M2 20a7 6 0 0 1 14 0m0-16a4 4 0 0 1 0 8m2 2a6 6 0 0 1 4 6" />
							</svg>
							{packageText("image.blocks.wordcloud.senders", { count: p.senderCount })}
						</span>
					)}
					{p.messageCount !== undefined && (
						<span class="flex items-center gap-[6px]">
							<svg
								aria-hidden="true"
								width="18"
								height="18"
								viewBox="0 0 24 24"
								fill="none"
								stroke="currentColor"
								stroke-width="1.8"
								stroke-linecap="round"
							>
								<rect x="2" y="4" width="20" height="16" rx="4" />
								<path d="M7 10h5m4 0h1M7 14h1m4 0h5" />
							</svg>
							{packageText("image.blocks.wordcloud.messages", { count: p.messageCount })}
						</span>
					)}
				</div>
			)}
			{topWords.length > 0 && (
				<div class="flex items-center gap-[7px] min-w-0 flex-wrap">
					<span>{packageText("image.blocks.wordcloud.topWords")}</span>
					{topWords.map((word, index) => (
						<span
							class="max-w-full truncate px-[10px] py-[4px] rounded-[8px] font-bold [background:var(--bn-tag-bg)] [color:var(--bn-ink)]"
							style={tagColors[index]}
						>
							{word}
						</span>
					))}
				</div>
			)}
		</div>
	);
}

/** 整张词云仍是一个 body 块。颜色通过 class 引用变量，让皮肤可以覆盖。 */
export const WORDCLOUD_BLOCKS: Record<string, BlockRenderer<WordCloudCardInput>> = {
	body: (p) => (
		<div style="padding:20px min(4%,24px) 18px">
			{header(p)}
			<div class="relative my-[16px]">
				{sparkles("left:3%;top:7%")}
				{sparkles("right:3%;bottom:7%;transform:rotate(180deg)")}
				<canvas
					id="wordCloudCanvas"
					style="width:100%;aspect-ratio:1.64;min-height:280px;max-height:440px;display:block"
				/>
			</div>
			{footer(p)}
		</div>
	),
};
