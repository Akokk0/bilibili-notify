/** 全屏微调页。预览和内容编辑共享一份清单，预览选区不参与排版。 */
import type { CardSkinManifest } from "@bilibili-notify/contract";
// 值走**零依赖子路径**:从根入口取值会把 zod 整张 schema 图拽进前端 bundle,而症状只是
// 产物悄悄胖一圈,任何门禁都是绿的(`internal-entry-conformance.test.ts` 钉着这条)。
import type { CardKind } from "@bilibili-notify/internal";
import {
	CARD_KIND_SHORT_NAMES,
	CARD_KINDS,
	CARD_PREVIEW_SCENES,
} from "@bilibili-notify/internal/card-skin";
import {
	Btn,
	ErrorNote,
	GlassBox,
	Icon,
	LoadingBlock,
	Picker,
	Pill,
	SELECTED_TINT_BG,
	StatusDot,
} from "@bilibili-notify/ui";
import { useMemo, useRef, useState } from "react";
import { useLocation, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { useCoreSettings } from "../hooks/useSettings";
import { useT } from "../i18n";
import { streamCardSkinAiCss } from "../services/cardSkinAi";
import { errorTextOf } from "../services/error-text";
import { cardSkinAiReadiness } from "./cards/card-skin-ai";
import { useCardSkinList } from "./cards/card-skins-query";
import { CardWorkshopButton } from "./cards/CardWorkshopButton";
import { serverErrors } from "./cards/preview-error";
import {
	addBlock,
	addCustomBlock,
	addFont,
	addKnob,
	addKnobOption,
	adoptCard,
	blockInScene,
	cardOf,
	dropCard,
	fontsError,
	knobsError,
	removeBlock,
	removeFont,
	removeKnob,
	removeKnobOption,
	setBlockCss,
	setBlockHtml,
	setBlockShowIf,
	setFont,
	setFrame,
	setFrameCss,
	setKnobDecl,
	setKnobDefault,
	setKnobNumber,
	setKnobOption,
	setKnobSwitch,
	setKnobType,
	setSkinMeta,
	skinMetaError,
} from "./cards/skin-draft-ops";
import {
	useCardSkinAssets,
	useCardSkinManifest,
	useDeleteCardSkinAsset,
	useSaveCardSkin,
	useStudioCopy,
	useUploadCardSkinAsset,
} from "./cards/skin-editor-query";
import { SkinBlocks, type SkinSelection } from "./cards/SkinBlocks";
import { type InspectorAi, SkinInspector } from "./cards/SkinInspector";
import { SkinStudio } from "./cards/SkinStudio";
import { useStudioChat } from "./cards/StudioChat";
import { useSkinHistory } from "./cards/use-skin-history";

// 两种锐评只在导航中共用一个入口。预览、草稿和工坊继续使用各自的卡种键。
const ROAST_KINDS = ["roastBoard", "roastSolo"] as const;
const KIND_TABS = CARD_KINDS.filter((k) => k !== "roastSolo");
const KIND_ICONS: Record<(typeof KIND_TABS)[number], keyof typeof Icon> = {
	live: "live",
	post: "dyn",
	superchat: "sc",
	membership: "guard",
	roastBoard: "trophy",
	change: "user",
	wordcloud: "sparkle",
};

export default function CardSkinEditor() {
	const tx = useT();

	const { id = "" } = useParams();
	const navigate = useNavigate();
	const manifestQuery = useCardSkinManifest(id);
	const listQuery = useCardSkinList();
	const save = useSaveCardSkin(id);

	/** 正在编的那份草稿。`null` = 清单还没到。 */
	const baseline = manifestQuery.data?.manifest;
	const { draft, edit, undo, redo, canUndo, canRedo, undoWorkshop } = useSkinHistory(
		baseline,
		manifestQuery.data?.beforeWorkshop,
	);
	const copy = useStudioCopy(id);
	const [params] = useSearchParams();
	const location = useLocation();
	const [kind, setKind] = useState<CardKind>(
		() => CARD_KINDS.find((k) => k === params.get("kind")) ?? "live",
	);
	const [selection, setSelection] = useState<SkinSelection>(null);
	const [scene, setScene] = useState<string>(CARD_PREVIEW_SCENES[kind][0]?.id ?? "");

	const activeTab = kind === "roastSolo" ? "roastBoard" : kind;
	const firstRoast = ROAST_KINDS.find((key) => draft?.cards[key]);
	const switchKind = (next: CardKind) => {
		if (next === kind) return;
		setKind(next);
		setScene(CARD_PREVIEW_SCENES[next][0]?.id ?? "");
		setSelection(null);
	};

	const switchScene = (next: string) => {
		setScene(next);
		if (selection?.kind !== "block") return;
		const block = cardOf(draft, kind)?.blocks.find((b) => b.id === selection.id);
		if (block && !blockInScene(kind, block, next)) setSelection(null);
	};

	const dirty = useMemo(
		() => draft !== null && baseline !== undefined && !sameManifest(draft, baseline),
		[draft, baseline],
	);
	// 只读判定读列表里那面 `builtin` 旗,不写死内置那份的 id —— 服务端才是「哪套改不了」
	// 的权威,面板照抄一份 id 等于把同一条规矩写两遍。
	const readOnly = listQuery.data?.skins.find((s) => s.id === id)?.builtin === true;
	const inUse = listQuery.data?.active === id;
	const scenes = CARD_PREVIEW_SCENES[kind];
	const fallbackMark = (
		<span
			aria-hidden="true"
			className="text-bn-text-disabled"
			title={tx("skinUi.CardSkinEditor.5")}
		>
			·
		</span>
	);

	// 接管一种卡要抄出厂那份。**哪套是出厂的问列表要**(同 `readOnly` 的道理:服务端才是
	// 权威),而且只在真缺这种卡时才去拉 —— 平时白打一趟。
	const factoryId = listQuery.data?.skins.find((s) => s.builtin)?.id ?? "";
	const missingCard = draft !== null && draft.cards[kind] === undefined;
	const assetsQuery = useCardSkinAssets(id);
	const upload = useUploadCardSkinAsset(id);
	const removeAsset = useDeleteCardSkinAsset(id);
	const factory = useCardSkinManifest(factoryId, !readOnly && missingCard && factoryId !== "");

	// CSS 框旁的「请女仆帮忙写」(ADR-0015 第二片)。发出去的是**这一刻的草稿**:AI 看的
	// 该是用户眼前这份,不是盘上那份。草稿走 ref —— 流是异步的,闭包里那份早就旧了。
	const globalsQuery = useCoreSettings();
	const draftRef = useRef(draft);
	draftRef.current = draft;
	const ai: InspectorAi = {
		readiness: cardSkinAiReadiness({ globals: globalsQuery.data, readOnly }),
		run: (target, instruction, handlers, signal) =>
			streamCardSkinAiCss(
				id,
				{ kind, ...target, instruction, manifest: draftRef.current },
				handlers,
				signal,
			),
	};

	const chat = useStudioChat(id, kind, draft, edit, ai.readiness);
	// 存不下去的草稿不许按保存:装包门那头只回一句「name: 太短」或「knobs[3]: …」,
	// 序号对不上界面上第几行,主人根本不知道说的是哪一个。
	const draftError =
		draft === null
			? null
			: (skinMetaError(draft) ??
				knobsError(draft) ??
				fontsError(draft, assetsQuery.data?.assets ?? []));

	/** 添块的收尾:换草稿 + 选中新块。两种添法(内置 / 自定义)只差前半句。 */
	const landBlock = (added: { manifest: CardSkinManifest; blockId: string } | null) => {
		if (!added) return;
		edit(() => added.manifest);
		setSelection({ kind: "block", id: added.blockId });
	};

	const readonlyStudio = draft?.schemaVersion === 3 && readOnly;
	const blocks = (
		<GlassBox
			title={tx("studio.blocks")}
			subtitle={scenes.length > 1 ? tx("skinUi.CardSkinEditor.12") : undefined}
			icon={<Icon.square size={14} />}
		>
			<SkinBlocks
				key={kind}
				kind={kind}
				card={cardOf(draft, kind)}
				selection={selection}
				onSelect={setSelection}
				scene={scene}
				onAdopt={
					readOnly
						? undefined
						: () => {
								const source = factory.data?.manifest.cards[kind];
								if (draft === null || !source) return;
								edit((d) => adoptCard(d, kind, source));
								// 接管完先停在外框上:接下来多半是改卡宽 / 间距,而不是某一个块。
								setSelection({ kind: "frame" });
							}
				}
				adoptBusy={factory.data === undefined}
				onAdd={
					readOnly
						? undefined
						: (builtin) => {
								if (draft === null) return;
								// 添加后直接显示新块的内容。
								landBlock(addBlock(draft, kind, builtin));
							}
				}
				onAddCustom={
					readOnly ? undefined : () => draft !== null && landBlock(addCustomBlock(draft, kind))
				}
			/>
		</GlassBox>
	);
	const inspectorContent = (
		<GlassBox title={tx("skinUi.CardSkinEditor.13")} icon={<Icon.sliders size={14} />}>
			<SkinInspector
				manifest={draft}
				kind={kind}
				ai={ai}
				selection={
					draft?.cards[kind]?.template !== undefined && selection?.kind !== "skin"
						? { kind: "frame" }
						: selection
				}
				onShowIf={(blockId, path) => edit((d) => setBlockShowIf(d, kind, blockId, path))}
				onHtml={(blockId, html) => edit((d) => setBlockHtml(d, kind, blockId, html))}
				onCss={(blockId, css) => edit((d) => setBlockCss(d, kind, blockId, css))}
				onFrameCss={(css) => edit((d) => setFrameCss(d, kind, css))}
				onMeta={readOnly ? undefined : (patch) => edit((d) => setSkinMeta(d, patch))}
				onKnobs={
					readOnly
						? undefined
						: {
								onAdd: () => edit((d) => addKnob(d)?.manifest ?? d),
								onRemove: (rowId) => edit((d) => removeKnob(d, rowId)),
								onDecl: (rowId, patch) => edit((d) => setKnobDecl(d, rowId, patch)),
								onType: (rowId, type) => edit((d) => setKnobType(d, rowId, type)),
								onDefault: (rowId, value) => edit((d) => setKnobDefault(d, rowId, value)),
								onNumber: (rowId, patch) => edit((d) => setKnobNumber(d, rowId, patch)),
								onSwitch: (rowId, patch) => edit((d) => setKnobSwitch(d, rowId, patch)),
								onOptionAdd: (rowId) => edit((d) => addKnobOption(d, rowId)),
								onOption: (rowId, index, patch) =>
									edit((d) => setKnobOption(d, rowId, index, patch)),
								onOptionRemove: (rowId, index) => edit((d) => removeKnobOption(d, rowId, index)),
							}
				}
				assets={{
					names: assetsQuery.data?.assets ?? [],
					pending: assetsQuery.isPending,
					uploadError: serverErrors(upload.error).join(";") || null,
				}}
				onAssets={
					readOnly
						? undefined
						: {
								onUpload: (file) => upload.mutate(file),
								onDeleteAsset: (name) => removeAsset.mutate(name),
								onAddFont: () => edit((d) => addFont(d)),
								onFont: (index, patch) => edit((d) => setFont(d, index, patch)),
								onRemoveFont: (index) => edit((d) => removeFont(d, index)),
							}
				}
				onFrame={(patch) => edit((d) => setFrame(d, kind, patch))}
				onDropCard={
					readOnly
						? undefined
						: () => {
								edit((d) => dropCard(d, kind));
								setSelection(null);
							}
				}
				onRemove={
					readOnly
						? undefined
						: (blockId) => {
								edit((d) => removeBlock(d, kind, blockId));
								// 选中得跟着撤,不然检查器对着一个已经没了的块。
								setSelection(null);
							}
				}
			/>
		</GlassBox>
	);
	const inspector =
		readOnly && selection?.kind !== "skin" ? (
			<fieldset disabled className="min-w-0">
				{inspectorContent}
			</fieldset>
		) : (
			inspectorContent
		);
	return (
		<div
			className="fixed inset-0 z-bn-scrim flex flex-col"
			// 整页底直接引 `--bn-page-bg`(同聊天页):那是皮肤能重绘的那一层,
			// 而工具类里没有对应的 token。
			style={{ background: "var(--bn-page-bg)" }}
		>
			<header
				data-bn="glass-strong"
				className="bn-glass-strong flex min-h-14 shrink-0 flex-wrap items-center gap-x-3 gap-y-2 px-4 py-2 xl:h-14 xl:flex-nowrap xl:px-7 xl:py-0"
			>
				{/* 宽屏下左右两栏都 `flex-1`:剩下的宽度两边**平分**,中间那条卡种 tab 才真的落在页面
				    正中。只给中间 `flex-1` 的话,它的中心跟着两侧内容宽度漂 —— 直播卡有场景选择器
				    时看着是正的,切到没有场景的卡种就整条往右偏。 */}
				<div className="flex w-full min-w-0 items-center gap-3 xl:w-auto xl:flex-1">
					<Btn size="sm" variant="ghost" onClick={() => navigate("/library?category=card-skins")}>
						<Icon.arrowLeft size={14} /> {tx("skinUi.CardSkinEditor.1")}
					</Btn>
					<span className="h-5.5 w-px bg-bn-border" />
					<div className="flex min-w-0 items-center gap-2">
						{/* 皮肤名就是**皮肤这一档的入口** —— 名字 / 作者 / 说明不属于任何一种卡,
						    塞进卡种 tab 那条里反而找不着;点自己的名字改自己是最短的那条路。 */}
						<button
							type="button"
							disabled={draft === null}
							onClick={() => setSelection({ kind: "skin" })}
							data-bn="chip"
							className={`truncate rounded-sm px-1.5 py-0.5 font-semibold text-bn-md transition ${
								selection?.kind === "skin"
									? `${SELECTED_TINT_BG} text-bn-pink`
									: "text-bn-text-primary hover:text-bn-pink"
							}`}
						>
							{draft?.name ?? tx("skinUi.CardSkinEditor.2")}
						</button>
						{inUse ? (
							<Pill subtle color="var(--color-bn-pink)">
								{tx("skinUi.CardSkinEditor.3")}
							</Pill>
						) : null}
						{dirty ? (
							<span className="flex items-center gap-1.5 text-bn-text-tertiary text-bn-xs">
								<StatusDot kind="warn" size="sm" />
								{tx("skinUi.CardSkinEditor.4")}
							</span>
						) : null}
					</div>
				</div>

				{/* 窄屏将入口、卡种和操作区分行；卡种只在自己的区域横向滚动，不能把保存挤出视口。 */}
				<div className="bn-no-scrollbar w-full min-w-0 overflow-x-auto xl:w-auto xl:shrink-0">
					<div className="flex w-max gap-1 rounded-md bg-bn-surface-muted p-1">
						{KIND_TABS.map((k) => {
							const IconComp = Icon[KIND_ICONS[k]];
							const active = k === activeTab;
							const roast = k === "roastBoard";
							const target = roast ? (firstRoast ?? k) : k;
							return (
								<button
									type="button"
									key={k}
									onClick={() => !active && switchKind(target)}
									aria-pressed={active}
									data-bn={active ? "tab tab-active" : "tab"}
									className={`flex items-center gap-1.5 rounded-sm px-3 py-1.25 font-semibold text-bn-xs transition ${
										active ? "bg-bn-surface-strong text-bn-pink shadow-sm" : "text-bn-text-tertiary"
									}`}
								>
									<IconComp size={13} />
									{roast ? tx("studio.roast") : CARD_KIND_SHORT_NAMES[k]}
									{!draft?.cards[target] && fallbackMark}
								</button>
							);
						})}
					</div>
				</div>

				<div className="flex w-full min-w-0 flex-wrap items-center justify-end gap-2 xl:w-auto xl:flex-1 xl:flex-nowrap">
					{activeTab === "roastBoard" || scenes.length > 1 ? (
						<>
							<span className="text-bn-text-tertiary text-bn-xs">
								{tx("skinUi.CardSkinEditor.6")}
							</span>
							<div className="bn-no-scrollbar min-w-0 max-w-full overflow-x-auto">
								{activeTab === "roastBoard" ? (
									<Picker
										value={kind}
										onChange={switchKind}
										options={ROAST_KINDS.map((key) => ({
											value: key,
											label: (
												<>
													{CARD_KIND_SHORT_NAMES[key]}
													{!draft?.cards[key] && fallbackMark}
												</>
											),
										}))}
									/>
								) : (
									<Picker
										value={scene}
										onChange={switchScene}
										options={scenes.map((sc) => ({ value: sc.id, label: sc.label }))}
									/>
								)}
							</div>
						</>
					) : null}
					<Btn
						size="sm"
						variant="primary"
						disabled={!dirty || readOnly || save.isPending || !!chat.pending || draftError !== null}
						onClick={() => draft && save.mutate(draft)}
					>
						{save.isPending ? tx("skinUi.CardSkinEditor.7") : tx("skinUi.CardSkinEditor.8")}
					</Btn>
				</div>
			</header>

			<div className="min-h-0 flex-1 overflow-y-auto px-3 pt-4 pb-6 md:px-7">
				{draft ? (
					<div className="mb-3 flex flex-wrap items-center gap-2">
						<CardWorkshopButton
							target={{ id, kind }}
							returnToChat={location.state?.fromWorkshop === true}
							dirty={dirty || save.isPending || copy.isPending}
						/>
						{draft.schemaVersion === 2 ? (
							<span className="text-bn-text-secondary text-bn-xs">{tx("studio.preserve")}</span>
						) : null}
						{readonlyStudio ? (
							<span className="text-bn-text-secondary text-bn-xs">{tx("studio.readOnly")}</span>
						) : null}
						{draft.schemaVersion === 2 || readOnly ? (
							<Btn
								size="sm"
								variant="outline"
								disabled={copy.isPending || dirty || save.isPending}
								onClick={() =>
									copy.mutate(undefined, {
										onSuccess: (res) =>
											navigate(`/cards/skins/${encodeURIComponent(res.id)}?kind=${kind}`),
									})
								}
							>
								{draft.schemaVersion === 2 ? tx("studio.upgrade") : tx("studio.copy")}
							</Btn>
						) : null}
						{!readOnly ? (
							<div className="ml-auto flex items-center gap-1">
								<Btn size="sm" variant="outline" disabled={!canUndo} onClick={undo}>
									{undoWorkshop ? tx("studio.undoWorkshop") : tx("studio.undo")}
								</Btn>
								<Btn size="sm" variant="outline" disabled={!canRedo} onClick={redo}>
									{tx("studio.redo")}
								</Btn>
							</div>
						) : null}
						{copy.isError ? <ErrorNote>{errorTextOf(copy.error)}</ErrorNote> : null}
					</div>
				) : null}
				{manifestQuery.isPending ? (
					<LoadingBlock label={tx("skinUi.CardSkinEditor.9")} />
				) : manifestQuery.isError ? (
					<ErrorNote>
						{tx("skinUi.CardSkinEditor.10", {
							reason: String((manifestQuery.error as Error).message),
						})}
					</ErrorNote>
				) : draft ? (
					<SkinStudio
						chat={chat}
						key={`${id}:${activeTab}`}
						id={id}
						draft={draft}
						kind={kind}
						scene={scene}
						selection={selection}
						onSelect={setSelection}
						edit={readOnly ? undefined : edit}
						blocks={blocks}
						inspector={inspector}
					/>
				) : null}
				{readOnly && draft?.schemaVersion === 2 ? (
					<ErrorNote className="mt-3">{tx("skinUi.CardSkinEditor.14")}</ErrorNote>
				) : null}
				{save.isError ? (
					<ErrorNote className="mt-3">
						{tx("skinUi.CardSkinEditor.15", { reason: errorTextOf(save.error) })}
					</ErrorNote>
				) : null}
			</div>
		</div>
	);
}

/** 草稿与基线一不一样。清单是纯 JSON(schema 只收 JSON 值),序列化比对够用。 */
function sameManifest(a: CardSkinManifest | null, b: CardSkinManifest | undefined): boolean {
	return JSON.stringify(a) === JSON.stringify(b);
}
