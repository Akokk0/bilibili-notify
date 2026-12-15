import type { CardKind, CardSkinManifest } from "@bilibili-notify/contract";
import type { CardSkinBuiltinBlock } from "@bilibili-notify/internal";
import {
	CARD_PREVIEW_SCENES,
	CARD_SKIN_BUILTIN_BLOCKS,
	CARD_SKIN_LIMITS,
} from "@bilibili-notify/internal/card-skin";
import { AddButton, Btn, EmptyNote, Icon, Pill, SELECTED_LANGUAGE } from "@bilibili-notify/ui";
import { useState } from "react";
import { i18n, useT } from "../../i18n";
import { blockInScene, canAddBlock } from "./skin-draft-ops";

type Card = NonNullable<CardSkinManifest["cards"][CardKind]>;
type Block = Card["blocks"][number];
export type SkinSelection =
	| { kind: "block"; id: string }
	| { kind: "frame" }
	| { kind: "skin" }
	| null;

/** 内容与源码按块选择，只读出包里的排版。 */
export function SkinBlocks({
	kind,
	scene,
	card,
	selection,
	onSelect,
	onAdd,
	onAddCustom,
	onAdopt,
	adoptBusy,
}: {
	kind: CardKind;
	scene: string;
	card?: Card;
	selection: SkinSelection;
	onSelect: (s: SkinSelection) => void;
	onAdd?: (builtin: string) => void;
	onAddCustom?: () => void;
	onAdopt?: () => void;
	adoptBusy?: boolean;
}) {
	const tx = useT();
	const [picking, setPicking] = useState(false);
	if (!card) {
		return (
			<div className="flex flex-col items-start gap-2.5">
				<EmptyNote>{tx("skinUi.SkinCanvas.1")}</EmptyNote>
				{onAdopt ? (
					<Btn size="sm" variant="outline" disabled={adoptBusy} onClick={onAdopt}>
						{adoptBusy ? tx("skinUi.SkinCanvas.2") : tx("skinUi.SkinCanvas.3")}
					</Btn>
				) : null}
			</div>
		);
	}

	return (
		<div className="space-y-2.5">
			<button
				type="button"
				onClick={() => onSelect({ kind: "frame" })}
				aria-pressed={selection?.kind === "frame"}
				data-bn="chip"
				className={`flex w-full flex-wrap items-center justify-between gap-1 rounded-bn-sm border px-3 py-2 text-left text-bn-xs transition ${selection?.kind === "frame" ? SELECTED_LANGUAGE : "border-bn-border text-bn-text-secondary"}`}
			>
				<span className="font-semibold">{tx("skinUi.SkinCanvas.4")}</span>
				<span className="font-mono text-bn-2xs">
					{card.canvas
						? `${card.width}px`
						: tx("skinUi.SkinCanvas.dimensions", {
								width: card.width,
								rowGap: card.gap?.row ?? 0,
								columnGap: card.gap?.column ?? 0,
							})}
					{!card.canvas && card.columns ? tx("skinUi.SkinCanvas.8") : ""}
				</span>
			</button>
			<div className="flex max-h-52 flex-wrap gap-1.5 overflow-y-auto">
				{card.blocks
					.filter((b) => blockInScene(kind, b, scene))
					.map((block) => {
						const selected = selection?.kind === "block" && selection.id === block.id;
						const meta =
							block.kind === "builtin" ? CARD_SKIN_BUILTIN_BLOCKS[kind][block.builtin] : undefined;
						const label =
							meta?.label ?? (block.kind === "custom" ? tx("skinUi.SkinCanvas.20") : block.builtin);
						const sceneMark = meta ? sceneMarkOf(kind, meta) : null;

						return (
							<button
								type="button"
								key={block.id}
								aria-pressed={selected}
								data-block-id={block.id}
								data-bn={selected ? "option option-active" : "option"}
								onClick={() => onSelect({ kind: "block", id: block.id })}
								className={`flex max-w-full flex-wrap items-center gap-1.5 rounded-md border px-2 py-1.5 text-bn-xs transition ${selected ? SELECTED_LANGUAGE : "border-bn-border text-bn-text-secondary hover:bg-bn-surface-muted"}`}
							>
								<span className="font-semibold">{label}</span>
								<span className="truncate font-mono text-bn-2xs text-bn-text-tertiary">
									{block.id}
								</span>
								<BlockKindPill block={block} atom={meta?.atom === true} />
								{block.showIf ? (
									<Pill subtle color="var(--color-bn-warn)">
										showIf
									</Pill>
								) : null}
								{sceneMark ? (
									<Pill subtle color="var(--color-bn-purple)">
										{sceneMark}
									</Pill>
								) : null}
							</button>
						);
					})}
			</div>
			{onAdd &&
				(canAddBlock(card) ? (
					<AddButton block aria-expanded={picking} onClick={() => setPicking((v) => !v)}>
						<Icon.plus size={12} />
						{tx("skinUi.SkinCanvas.11")}
					</AddButton>
				) : (
					<EmptyNote>{tx("skinUi.SkinCanvas.9", { count: CARD_SKIN_LIMITS.maxBlocks })}</EmptyNote>
				))}
			{picking && onAdd ? (
				<BlockCatalogue
					kind={kind}
					used={new Set(card.blocks.flatMap((b) => (b.kind === "builtin" ? [b.builtin] : [])))}
					onPick={(builtin) => {
						onAdd(builtin);
						setPicking(false);
					}}
					onPickCustom={
						onAddCustom
							? () => {
									onAddCustom();
									setPicking(false);
								}
							: undefined
					}
				/>
			) : null}
		</div>
	);
}
export function BlockCatalogue({
	kind,
	used,
	onPick,
	onPickCustom,
}: {
	kind: CardKind;
	used: Set<string>;
	onPick: (builtin: string) => void;
	onPickCustom?: () => void;
}) {
	const tx = useT();

	const entries = Object.entries(CARD_SKIN_BUILTIN_BLOCKS[kind]);
	const groups: Array<[label: string, items: Array<[string, CardSkinBuiltinBlock]>]> = [
		[tx("skinUi.SkinCanvas.12"), entries.filter(([, m]) => m.atom !== true)],
		[tx("skinUi.SkinCanvas.13"), entries.filter(([, m]) => m.atom === true)],
	];
	return (
		// `<fieldset>` 而不是 `<div role="group">`:同一个语义(读屏器都念「分组」),但原生
		// 元素不用手写 role —— biome 的 useSemanticElements 钉着这条。
		<fieldset
			aria-label={tx("skinUi.SkinCanvas.14")}
			className="mt-2.5 flex min-w-0 flex-col gap-2 rounded-bn-sm border border-bn-border bg-bn-surface-muted p-2.5"
		>
			{groups.map(([label, items]) =>
				items.length === 0 ? null : (
					<div key={label} className="flex flex-col gap-1.5">
						<span className="text-bn-2xs text-bn-text-tertiary">{label}</span>
						<div className="flex flex-wrap gap-1.5">
							{items.map(([name, meta]) => {
								const only = sceneMarkOf(kind, meta);
								return (
									<Btn
										key={name}
										size="sm"
										variant="outline"
										style={{ maxWidth: "100%", height: "auto" }}
										onClick={() => onPick(name)}
									>
										<span className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 py-1 whitespace-normal text-left">
											<span className="min-w-0">{meta.label}</span>
											{/* 独有块在目录里也打标:加进来之后别的场看不见它,先说在前头。 */}
											{only ? (
												<span className="text-bn-2xs text-bn-text-tertiary">{only}</span>
											) : null}
											{used.has(name) ? (
												<span className="text-bn-2xs text-bn-text-tertiary">
													{tx("skinUi.SkinCanvas.15")}
												</span>
											) : null}
										</span>
									</Btn>
								);
							})}
						</div>
					</div>
				),
			)}
			{onPickCustom ? (
				<div className="flex flex-col gap-1.5">
					<span className="text-bn-2xs text-bn-text-tertiary">{tx("skinUi.SkinCanvas.16")}</span>
					<div className="flex flex-wrap items-center gap-1.5">
						<Btn size="sm" variant="outline" onClick={onPickCustom}>
							{tx("skinUi.SkinCanvas.17")}
						</Btn>
						<span className="text-bn-2xs text-bn-text-tertiary">
							{tx("skinUi.SkinCanvas.18", { example: "{creator.name}" })}
						</span>
					</div>
				</div>
			) : null}
		</fieldset>
	);
}

function sceneMarkOf(kind: CardKind, meta: CardSkinBuiltinBlock): string | null {
	if (!meta.scenes) return null;
	const labels = meta.scenes.map(
		(id) => CARD_PREVIEW_SCENES[kind].find((sc) => sc.id === id)?.label ?? id,
	);
	return i18n.t("skinUi.SkinCanvas.21", { value0: labels.join(" / ") });
}

/** 三档来历:复合内置块 / 原子内置块 / 自定义块。分档是为了让「这块能不能改内容」一眼看出来。 */
function BlockKindPill({ block, atom }: { block: Block; atom: boolean }) {
	const tx = useT();

	if (block.kind === "custom") {
		return (
			<Pill subtle color="var(--color-bn-pink)">
				{tx("skinUi.SkinCanvas.22")}
			</Pill>
		);
	}
	return atom ? (
		<Pill subtle color="var(--color-bn-purple)">
			{tx("skinUi.SkinCanvas.23")}
		</Pill>
	) : (
		<Pill subtle color="var(--color-bn-blue)">
			{tx("skinUi.SkinCanvas.24")}
		</Pill>
	);
}
