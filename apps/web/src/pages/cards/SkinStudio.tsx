import type { CardSkinManifest, CardSkinPreviewRequest } from "@bilibili-notify/contract";
import type { CardKind, CardStyleHook } from "@bilibili-notify/internal/card-skin";
import { Btn, GlassBox, HintNote, Picker, Toggle } from "@bilibili-notify/ui";
import { type ReactNode, useCallback, useState } from "react";
import { useSources } from "../../hooks/useSources";
import { useT } from "../../i18n";
import { supportsPreview } from "./preview-source";
import { blockOf } from "./skin-draft-ops";
import type { SkinSelection } from "./SkinBlocks";
import { SkinPreviewPane } from "./SkinPreviewPane";
import { hookForSelection, hooksOf, type StudioEdit } from "./studio-hooks";
import { StudioChat, type StudioConversation } from "./StudioChat";
import { StudioHooks, StudioProperties } from "./StudioStyle";
import { StartTemplate, TemplateProperties, TemplateSource } from "./TemplateStudio";
import { useStudioLabels } from "./use-studio-labels";
import { useStudioPreview } from "./use-studio-preview";

type Mode = "style" | "source" | "compare" | "chat";
type Sample = NonNullable<CardSkinPreviewRequest["sample"]>;
interface Props {
	chat: StudioConversation;
	id: string;
	kind: CardKind;
	scene: string;
	draft: CardSkinManifest;
	edit?: StudioEdit;
	selection: SkinSelection;
	onSelect: (s: SkinSelection) => void;
	blocks: ReactNode;
	inspector: ReactNode;
}

export function SkinStudio({
	chat,
	id,
	kind,
	scene,
	draft,
	edit,
	selection,
	onSelect,
	blocks,
	inspector,
}: Props) {
	const tx = useT();
	const labels = useStudioLabels();
	const modeLabels = {
		chat: tx("studio.chatTitle"),
		style: tx("studio.style"),
		compare: tx("studio.compare"),
		source: tx("studio.source"),
	} satisfies Record<Mode, string>;
	const sampleLabels = {
		standard: tx("studio.standard"),
		full: tx("studio.full"),
		sparse: tx("studio.sparse"),
		long: tx("studio.long"),
		locked: tx("studio.locked"),
	} satisfies Record<Sample, string>;
	const card = draft.cards[kind];
	const dynamic = kind === "post" || kind === "live";
	const template = card?.template !== undefined;
	const styled = dynamic && draft.schemaVersion === 3;
	const [preferredMode, setMode] = useState<Mode>(template || styled ? "style" : "source");
	// 同一页签的场景共享编辑模式，缺少模板的场景只能在源码里接管。
	const mode = preferredMode === "style" && !template && !styled ? "source" : preferredMode;
	const [scope, setScope] = useState<"all" | "card" | "block">("all");
	const [chosen, setChosen] = useState<CardStyleHook>("glass");
	const [clean, setClean] = useState(false);
	const [source, setSource] = useState<string>();
	const [sample, setSample] = useState<Sample>("standard");
	const [limit, setLimit] = useState(4);
	const [frame, setFrame] = useState<{ key: string; doc: Document }>();
	const directory = useSources();
	const sources = (directory.data?.sources ?? []).filter(
		(entry, i) =>
			(i === 0 || entry.status === "running") &&
			supportsPreview(entry.descriptor.supportedFeatures, kind, entry.descriptor.supportedExtras),
	);
	const selected = sources.find((s) => s.key === source) ?? sources[0];
	const sourceKey = selected?.key;
	const example = kind === "live" && sample === "locked" ? "standard" : sample;
	const previewKey = JSON.stringify([id, kind, sourceKey, scene, example]);
	const previewDoc = frame?.key === previewKey && mode !== "compare" ? frame.doc : undefined;
	const hook = hookForSelection(card, selection, chosen);
	const selectedBlock = selection?.kind === "block" ? blockOf(card, selection.id) : undefined;
	const styledBlock = hooksOf(selectedBlock).includes(hook) ? selectedBlock : undefined;
	const selectHook = (h: CardStyleHook) => {
		setChosen(h);
		const block = hooksOf(selectedBlock).includes(h)
			? selectedBlock
			: card?.blocks.find((b) => hooksOf(b).includes(h));
		onSelect(block ? { kind: "block", id: block.id } : { kind: "frame" });
	};
	const pick = useCallback(
		(s: SkinSelection, h?: CardStyleHook) => {
			onSelect(s);
			if (h) setChosen(h);
			if (s?.kind === "block" && !hooksOf(blockOf(card, s.id)).length) setMode("source");
		},
		[card, onSelect],
	);
	const { defaults, missing } = useStudioPreview({
		doc:
			mode === "chat" || template || clean || selection?.kind === "skin" ? undefined : previewDoc,
		selection,
		hook: mode === "style" ? hook : undefined,
		onPick: pick,
	});
	const modes: Mode[] =
		template && !dynamic
			? ["style", "source"]
			: styled
				? ["style", "source", "compare"]
				: dynamic
					? ["source", "compare"]
					: ["source"];
	modes.push("chat");
	const samples: Sample[] =
		kind === "post"
			? ["standard", "full", "sparse", "long", "locked"]
			: ["standard", "full", "sparse", "long"];
	const viewingMeta = selection?.kind === "skin";
	const comparing = mode === "compare" && !viewingMeta;
	const previews = sources.length
		? sources.map((s) => ({ key: s.key, label: s.descriptor.label }))
		: [{ key: undefined, label: tx("studio.generic") }];
	return (
		<div className="space-y-3.5">
			<div className="flex flex-wrap items-center gap-3">
				{modes.length > 1 && (
					<Picker<Mode>
						value={mode}
						onChange={(next) => {
							setMode(next);
							setClean(false);
							if (viewingMeta) onSelect({ kind: "frame" });
						}}
						options={modes.map((value) => ({
							value,
							label: modeLabels[value],
						}))}
					/>
				)}
				{!template && draft.schemaVersion === 3 && edit && !viewingMeta && mode === "source" ? (
					<StartTemplate
						key={kind}
						kind={kind}
						card={card}
						edit={edit}
						onStart={() => onSelect({ kind: "frame" })}
					/>
				) : null}
				{!comparing && sourceKey ? (
					<Picker
						value={sourceKey}
						onChange={setSource}
						options={sources.map((s) => ({ value: s.key, label: s.descriptor.label }))}
					/>
				) : null}
				{!comparing && dynamic ? (
					<>
						<Picker<Sample>
							value={example}
							onChange={setSample}
							options={samples.map((value) => ({ value, label: sampleLabels[value] }))}
						/>
						<div className="ml-auto flex items-center gap-2 text-bn-text-secondary text-bn-xs">
							{tx("studio.clean")}
							<Toggle size="sm" value={clean} onChange={setClean} ariaLabel={tx("studio.clean")} />
						</div>
					</>
				) : null}
			</div>
			{dynamic && <p className="text-bn-text-tertiary text-bn-xs">{tx("studio.disclaimer")}</p>}
			{comparing ? (
				<div className="space-y-3">
					<div className="grid grid-cols-1 items-start gap-3 lg:grid-cols-2">
						{previews.slice(0, limit).flatMap((entry) =>
							(["full", "sparse"] as const).map((variant) => (
								<GlassBox
									key={JSON.stringify([entry.key, variant])}
									title={`${entry.label} · ${sampleLabels[variant]}`}
								>
									<SkinPreviewPane
										compact
										sourceKey={entry.key}
										sample={variant}
										skinId={id}
										kind={kind}
										scene={scene}
										manifest={draft}
										boxWidth={card?.width ?? 600}
									/>
									<div className="mt-2 flex justify-end">
										<Btn
											variant="outline"
											size="sm"
											onClick={() => {
												setSource(entry.key);
												setSample(variant);
												setMode(styled ? "style" : "source");
											}}
										>
											{tx("studio.editSample")}
										</Btn>
									</div>
								</GlassBox>
							)),
						)}
					</div>
					{limit < previews.length ? (
						<Btn variant="outline" onClick={() => setLimit((n) => n + 4)}>
							{tx("studio.more")}
						</Btn>
					) : null}
				</div>
			) : (
				<div className="grid grid-cols-1 items-start gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(380px,0.72fr)] xl:grid-cols-[minmax(0,1fr)_minmax(420px,0.6fr)]">
					<div className="min-w-0 lg:sticky lg:top-0 lg:max-h-[calc(100dvh-9rem)] lg:overflow-y-auto">
						<SkinPreviewPane
							key={previewKey}
							skinId={id}
							kind={kind}
							sourceKey={sourceKey}
							sample={dynamic ? example : undefined}
							scene={scene}
							manifest={mode === "chat" ? (chat.preview ?? draft) : draft}
							boxWidth={Math.min(
								(mode === "chat" ? chat.preview?.cards[kind]?.width : undefined) ??
									card?.width ??
									600,
								720,
							)}
							onPreviewDocument={(doc) => setFrame({ doc, key: previewKey })}
						/>
					</div>
					<div key={kind} className="min-w-0 space-y-3">
						{viewingMeta ? (
							inspector
						) : mode === "chat" ? (
							<StudioChat chat={chat} />
						) : template && card ? (
							mode === "style" ? (
								<TemplateProperties
									kind={kind}
									card={card}
									draft={draft}
									edit={edit}
									doc={previewDoc}
									clean={clean}
								/>
							) : (
								<>
									<TemplateSource card={card} draft={draft} edit={edit} kind={kind} />
									{inspector}
								</>
							)
						) : mode === "style" && styled ? (
							<>
								<GlassBox title={tx("studio.hooks")}>
									<div className="space-y-3">
										<p className="text-bn-xs text-bn-text-secondary">{tx("studio.pickNote")}</p>
										<StudioHooks
											card={card}
											hook={hook}
											onSelect={selectHook}
											styles={draft.styles}
											kind={kind}
										/>
									</div>
								</GlassBox>
								{card ? (
									<GlassBox title={labels[hook]}>
										<div className="space-y-3">
											{missing ? <HintNote>{tx("studio.noData")}</HintNote> : null}
											<StudioProperties
												fonts={draft.fonts}
												key={hook}
												hook={hook}
												kind={kind}
												block={styledBlock}
												scope={
													scope === "block" && styledBlock
														? "block"
														: scope === "card"
															? kind
															: "all"
												}
												onScope={(s) => setScope(s === "block" || s === "all" ? s : "card")}
												styles={draft.styles}
												edit={edit}
												defaults={defaults}
											/>
										</div>
									</GlassBox>
								) : (
									blocks
								)}
							</>
						) : (
							<>
								{blocks}
								{card ? inspector : null}
							</>
						)}
					</div>
				</div>
			)}
		</div>
	);
}
