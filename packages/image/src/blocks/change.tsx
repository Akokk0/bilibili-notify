/** @jsxImportSource vue */
import { packageText } from "@bilibili-notify/internal/texts";
import type { ChangeCardInput } from "../types";
import type { BlockRenderer } from "./types";

/** 块布局皮肤的正文，旧皮肤也能显示新旧值。 */
export const CHANGE_BLOCKS: Record<string, BlockRenderer<ChangeCardInput>> = {
	body: (p) => (
		<div class="flex flex-col gap-3">
			<header class="flex items-center gap-3 border-b border-black/5 pb-3">
				{p.creator.avatar && (
					<img alt="" width="52" height="52" class="rounded-full" src={p.creator.avatar} />
				)}
				<div class="min-w-0 break-words">
					<strong class="text-[17px]">{p.creator.name}</strong>
					<small class="block text-xs text-[#999]">
						{p.time} · {p.label}
					</small>
				</div>
			</header>
			{!p.long && p.before && p.after ? (
				<div class="flex items-center gap-4 text-center">
					<p class="flex-1 min-w-0 break-words text-[#61666d]">{p.before}</p>
					<span class="text-xl text-[#9499a0]">→</span>
					<strong class="flex-1 min-w-0 break-words">{p.after}</strong>
				</div>
			) : (
				<div class={p.long ? "flex flex-col gap-3" : "flex gap-4 text-center"}>
					{[
						[packageText("internal.change.before"), p.before, p.beforeImage],
						[packageText("internal.change.after"), p.after, p.afterImage],
					].map(([label, value, image]) =>
						value || image ? (
							<div class="flex-1 min-w-0">
								<small>{label}</small>
								{image ? (
									<img
										alt=""
										src={image}
										class={
											p.avatar
												? "rounded-full w-28 h-28 mx-auto"
												: "rounded-lg w-full aspect-video object-contain"
										}
									/>
								) : (
									<p class="whitespace-pre-wrap break-words">{value}</p>
								)}
							</div>
						) : null,
					)}
				</div>
			)}
		</div>
	),
};
