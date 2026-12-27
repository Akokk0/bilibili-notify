import type { CardKind, CardSkinManifest } from "@bilibili-notify/contract";
import {
	CARD_PARTIAL_RE,
	CARD_SKIN_LIMITS,
	CARD_TEMPLATE_HOOK_RE,
	CARD_TEMPLATE_PROPERTIES,
	type CardTemplateProperty,
	cardTemplateLists,
} from "@bilibili-notify/internal/card-skin";
import {
	Btn,
	ConfirmDialog,
	GlassBox,
	HintNote,
	Picker,
	type SourceEditorHandle,
	TInput,
} from "@bilibili-notify/ui";
import { type RefObject, useEffect, useMemo, useRef, useState } from "react";
import { useT } from "../../i18n";
import { CardSourceEditor } from "./CardSourceEditor";
import { mapCard, setFrameCss } from "./skin-draft-ops";
import { HtmlSection } from "./SkinInspector";
import type { StudioCard, StudioEdit } from "./studio-hooks";
import { HookList, PropertyList } from "./StudioStyle";
import { useStudioLabels } from "./use-studio-labels";
import { readDefaults } from "./use-studio-preview";

type Props = { kind: CardKind; card: StudioCard; draft: CardSkinManifest; edit?: StudioEdit };

/** 只读已渲染的预览文档。草稿文本不会在面板 DOM 内解析，隐藏区也不会成为误点目标。 */
function indexHooks(doc?: Document) {
	const groups = new Map<string, { nodes: Element[]; properties: Set<CardTemplateProperty> }>();
	for (const node of doc?.querySelectorAll("[bn-hook]") ?? []) {
		const name = node.getAttribute("bn-hook");
		if (!name || !CARD_TEMPLATE_HOOK_RE.test(name)) continue;
		const group = groups.get(name) ?? {
			nodes: [] as Element[],
			properties: new Set<CardTemplateProperty>(),
		};
		group.nodes.push(node);
		const allowed = node.getAttribute("bn-edit")?.split(/\s+/);
		for (const key of CARD_TEMPLATE_PROPERTIES)
			if (!allowed || allowed.includes(key)) group.properties.add(key);
		groups.set(name, group);
	}
	return groups;
}

export function TemplateProperties({
	kind,
	card,
	draft,
	edit,
	doc,
	clean,
}: Props & { doc?: Document; clean: boolean }) {
	const tx = useT();
	const groups = useMemo(() => indexHooks(doc), [doc]);
	const [chosen, setChosen] = useState("");
	const hook = groups.has(chosen) ? chosen : groups.keys().next().value;
	const active = hook ? groups.get(hook) : undefined;
	useEffect(() => {
		if (!doc || !active || clean) return;
		const mark = doc.createElement("style");
		mark.textContent =
			"[bn-hook]{cursor:pointer}[bn-hook]:hover{outline:1px dashed #3185ec;outline-offset:-1px}[data-studio-picked]{outline:2px solid #3185ec !important;outline-offset:-2px}";
		doc.head.append(mark);
		for (const n of active.nodes) n.setAttribute("data-studio-picked", "");
		const pick = (e: MouseEvent) => {
			const name = (e.target as Element | null)?.closest?.("[bn-hook]")?.getAttribute("bn-hook");
			if (name && groups.has(name)) setChosen(name);
		};
		doc.addEventListener("click", pick);
		return () => {
			doc.removeEventListener("click", pick);
			mark.remove();
			for (const n of active.nodes) n.removeAttribute("data-studio-picked");
		};
	}, [active, clean, doc, groups]);
	if (!hook || !active)
		return (
			<GlassBox title={tx("studio.hooks")}>
				<HintNote>{tx("studio.noTemplateHooks")}</HintNote>
			</GlassBox>
		);
	const defaults = readDefaults(active.nodes[0]);
	const change = (key?: CardTemplateProperty, value?: string | number | boolean) =>
		edit?.((m) =>
			mapCard(m, kind, (current) => {
				const next = { ...current };
				const styles = { ...current.templateStyles };
				const values = { ...styles[hook] };
				if (key && value !== undefined) Object.assign(values, { [key]: value });
				else if (key) delete values[key];
				if (key && Object.keys(values).length) styles[hook] = values;
				else delete styles[hook];
				if (Object.keys(styles).length) next.templateStyles = styles;
				else delete next.templateStyles;
				return next;
			}),
		);
	return (
		<>
			<GlassBox title={tx("studio.hooks")}>
				<div className="space-y-3">
					<p className="text-bn-xs text-bn-text-secondary">{tx("studio.hookNote")}</p>
					<HookList
						names={[...groups.keys()]}
						hook={hook}
						changed={(name) => !!card.templateStyles?.[name]}
						label={(name) => name}
						onSelect={setChosen}
					/>
				</div>
			</GlassBox>
			<GlassBox title={hook}>
				<PropertyList
					key={hook}
					properties={[...active.properties]}
					fonts={draft.fonts}
					defaults={defaults}
					own={card.templateStyles?.[hook]}
					onChange={edit ? change : undefined}
				/>
			</GlassBox>
		</>
	);
}

function Partials({
	kind,
	draft,
	edit,
	sourceRef,
}: Props & { sourceRef: RefObject<SourceEditorHandle | null> }) {
	const tx = useT();
	const [name, setName] = useState("");
	const partials = Object.entries(draft.partials ?? {});
	const valid =
		CARD_PARTIAL_RE.test(name) &&
		!Object.hasOwn(draft.partials ?? {}, name) &&
		partials.length < CARD_SKIN_LIMITS.maxPartials;
	function save(key: string, source?: string, template?: string) {
		edit?.((m) => {
			const entries = { ...m.partials };
			if (source === undefined) delete entries[key];
			else entries[key] = source;
			const next = { ...m, partials: Object.keys(entries).length ? entries : undefined };
			return template === undefined ? next : mapCard(next, kind, (c) => ({ ...c, template }));
		});
	}
	function insert(key: string, source: string) {
		sourceRef.current?.insert(`<div bn-include="${key}"></div>`, (template) =>
			save(key, source, template),
		);
	}
	return (
		<GlassBox title={tx("studio.partials")}>
			<div className="space-y-3">
				<HintNote>{tx("studio.partialHelp")}</HintNote>
				{partials.map(([key, source]) => (
					<details key={key}>
						<summary className="cursor-pointer break-all text-bn-sm">{`partials/${key}.html`}</summary>
						<div className="space-y-2 pt-2">
							<CardSourceEditor
								language="html"
								readOnly={!edit}
								rows={7}
								ariaLabel={`partials/${key}.html`}
								value={source}
								onChange={(value) => save(key, value)}
							/>
							<div className="flex flex-wrap gap-2">
								<Btn
									size="sm"
									variant="outline"
									disabled={!edit}
									onClick={() => insert(key, source)}
								>
									{tx("studio.insertPartial")}
								</Btn>
								<Btn size="sm" variant="outline" disabled={!edit} onClick={() => save(key)}>
									{tx("studio.removePartial")}
								</Btn>
							</div>
						</div>
					</details>
				))}
				<div className="flex flex-wrap items-center gap-2">
					<div className="min-w-32 flex-1">
						<TInput
							disabled={!edit}
							ariaLabel={tx("studio.partialName")}
							placeholder="author"
							value={name}
							onChange={setName}
						/>
					</div>
					<Btn
						size="sm"
						variant="outline"
						disabled={!edit || !valid}
						onClick={() => {
							insert(name, `<span bn-hook="${name}">${name}</span>`);
							setName("");
						}}
					>
						{tx("studio.newPartial")}
					</Btn>
				</div>
			</div>
		</GlassBox>
	);
}

function snippets(kind: CardKind) {
	const examples = cardTemplateLists(kind).map(([key, list]) => {
		const body = Object.entries(list.fields)
			.map(([name, type]) =>
				type === "image" ? `<img src="{item.${name}}" alt="">` : `{item.${name}}`,
			)
			.join(" ");
		return { key, source: `<div bn-for="${key}">{item.index} ${body}</div>` };
	});
	if (kind === "post")
		examples.push(
			{ key: "bn-rich", source: '<div bn-rich="post.text"></div>' },
			{ key: "bn-repost", source: "<div bn-repost></div>" },
			{
				key: "bn-state",
				source:
					'<span bn-if="attachment.button" bn-state="attachment.state">{attachment.button}</span>',
			},
		);
	if (kind === "wordcloud") examples.push({ key: "bn-cloud", source: "<div bn-cloud></div>" });
	return examples;
}

export function TemplateSource({ kind, card, draft, edit }: Props) {
	const tx = useT();
	const options = snippets(kind);
	const sourceRef = useRef<SourceEditorHandle>(null);
	const [file, setFile] = useState<"html" | "css" | "shared">("html");
	const change = (template: string) => edit?.((m) => mapCard(m, kind, (c) => ({ ...c, template })));
	return (
		<div className="min-w-0 space-y-3">
			<GlassBox
				title={tx("studio.template")}
				footer={
					edit ? (
						<span className="text-bn-xs text-bn-text-tertiary">{tx("studio.sourceKeys")}</span>
					) : undefined
				}
			>
				<div className="space-y-3">
					<Picker
						value={file}
						onChange={setFile}
						options={[
							{ value: "html", label: `${kind}.html` },
							{ value: "css", label: `${kind}.css` },
							{ value: "shared", label: "shared.css" },
						]}
					/>
					<div hidden={file !== "html"}>
						<div className="space-y-3">
							<p className="text-bn-xs text-bn-text-secondary">{tx("studio.templateHelp")}</p>
							<HtmlSection
								template
								sourceRef={sourceRef}
								readOnly={!edit}
								kind={kind}
								value={card.template ?? ""}
								onChange={change}
							/>
							{options.length > 0 && (
								<div className="flex flex-wrap gap-1">
									{options.map(({ key, source }) => (
										<Btn
											key={key}
											size="sm"
											variant="outline"
											disabled={
												!edit ||
												(key.startsWith("bn-") &&
													key !== "bn-state" &&
													card.template?.includes(key))
											}
											onClick={() => sourceRef.current?.insert(source)}
										>
											{key}
										</Btn>
									))}
								</div>
							)}
						</div>
					</div>
					<div hidden={file !== "css"}>
						<CardSourceEditor
							language="css"
							readOnly={!edit}
							rows={18}
							ariaLabel={`${kind}.css`}
							value={card.css ?? ""}
							onChange={(css) => edit?.((m) => setFrameCss(m, kind, css))}
						/>
					</div>
					<div className="space-y-2" hidden={file !== "shared"}>
						<HintNote>{tx("studio.sharedCssNote")}</HintNote>
						<CardSourceEditor
							language="css"
							readOnly={!edit}
							rows={18}
							ariaLabel="shared.css"
							value={draft.sharedCss ?? ""}
							onChange={(css) =>
								edit?.((m) => {
									const next = { ...m };
									if (css.trim()) next.sharedCss = css;
									else delete next.sharedCss;
									return next;
								})
							}
						/>
					</div>
				</div>
			</GlassBox>
			<div hidden={file !== "html"}>
				<Partials sourceRef={sourceRef} kind={kind} card={card} draft={draft} edit={edit} />
			</div>
		</div>
	);
}

/** 仅替换当前卡种，保留宽度、出血、素材和其他卡片。 */
function starter(
	kind: CardKind,
	old: StudioCard | undefined,
	labels: ReturnType<typeof useStudioLabels>,
): StudioCard {
	const name = (key: "body" | "title" | "author" | "avatar" | "time" | "background") => {
		const label = labels[key];
		return CARD_TEMPLATE_HOOK_RE.test(label) ? label : key;
	};
	const author = `<header>
    <img bn-hook="${name("avatar")}" bn-edit="radius diameter" src="{creator.avatar}">
    <div><b bn-hook="${name("author")}" bn-edit="color size weight">{creator.name}</b>
    <p bn-hook="${name("time")}" bn-edit="color size">{${kind}.time}</p></div>
  </header>`;
	const body =
		kind === "live"
			? `<img class="cover" src="{live.cover}">
  ${author}
  <h2 bn-hook="${name("title")}" bn-edit="color size weight">{live.title}</h2>
  <p bn-if="live.category">{live.category}</p>
  <p bn-if="live.description">{live.description}</p>`
			: kind === "post"
				? `${author}
  <section bn-if="post.isLocked"><img src="{locked.icon}"><b>{locked.title}</b><p>{locked.hint}</p></section>
  <p bn-if="post.topic">#{post.topic}</p>
  <h2 bn-if="post.title" bn-hook="${name("title")}">{post.title}</h2>
  <div bn-rich="post.text" bn-hook="${name("body")}" bn-edit="color size"></div>
  <p bn-if="post.notice">{post.notice}</p>
  <img class="cover" bn-for="post.images" src="{item.src}">
  <img class="cover" bn-if="post.hasVideo" src="{video.cover}">
  <h2 bn-if="video.title">{video.title}</h2>
  <section bn-if="post.hasAttachment">
    <img src="{attachment.cover}"><b>{attachment.title}</b>
    <p bn-for="attachment.lines">{item.text}</p>
    <figure bn-for="attachment.goods"><img src="{item.cover}">{item.title} {item.price}</figure>
    <span bn-if="attachment.button" bn-state="attachment.state">{attachment.button}</span>
  </section>
  <div bn-repost></div>`
				: {
						superchat:
							'<header><img src="{viewer.avatar}">{viewer.name} {superchat.amount}</header><p bn-hook="message">{superchat.text}</p>',
						membership:
							'<header><img src="{viewer.avatar}">{viewer.name}</header><h2 bn-hook="tier">{membership.tierName}</h2><p>{membership.announcement}</p>',
						change:
							'<header><img bn-if="creator.avatar" src="{creator.avatar}">{creator.name} · {change.label}</header><small>{change.time}</small><p bn-if="change.before">{change.before}</p><img bn-if="change.beforeImage" src="{change.beforeImage}"><p>{change.after}</p><img bn-if="change.afterImage" src="{change.afterImage}">',
						roastSolo:
							'<h2>{creator.name} · {report.score}%</h2><p bn-hook="verdict">{report.verdict}</p><p bn-for="report.highlights"><b>{item.label}</b> {item.comment}</p>',
						roastBoard:
							'<p bn-for="board.awards">{item.name} {item.reason}</p><p bn-for="board.rows">{item.name} {item.comment}</p><p bn-for="board.scores">{item.name} {item.score}%</p>',
						wordcloud:
							'<h2>{creator.name}</h2><p bn-if="cloud.title">{cloud.title}</p><div bn-cloud bn-hook="cloud"></div>',
					}[kind];
	return {
		width: old?.width ?? 600,
		bleed: old?.bleed,
		assets: old?.assets,
		blocks: [],
		template: `<article class="sheet" bn-hook="${name("background")}" bn-edit="background radius shadow stroke">
  ${body}
</article>`,
		css: `.sheet {display:grid;gap:12px;padding:24px;background:#f3f8ff;color:#183554;font-size:16px;overflow-wrap:anywhere}
.sheet header {display:flex;align-items:center;gap:12px}
.sheet header img {width:48px;height:48px;border-radius:50%;object-fit:cover}
.sheet header p {font-size:13px;color:#59718a}
.sheet .cover {width:100%;border-radius:12px}
.sheet img {max-width:100%}
.sheet [data-part] {color:#196395}
.sheet img[data-part] {width:1.1em;vertical-align:middle}
.sheet canvas {width:100%;aspect-ratio:1.64;display:block}
.sheet h2 {font-size:22px;font-weight:700}`,
	};
}

export function StartTemplate({
	kind,
	card,
	edit,
	onStart,
}: {
	kind: CardKind;
	card?: StudioCard;
	edit: StudioEdit;
	onStart: () => void;
}) {
	const tx = useT();
	const labels = useStudioLabels();
	const [confirm, setConfirm] = useState(false);
	const start = () => {
		setConfirm(false);
		edit((m) => ({ ...m, cards: { ...m.cards, [kind]: starter(kind, m.cards[kind], labels) } }));
		onStart();
	};
	return (
		<>
			<Btn size="sm" variant="outline" onClick={() => (card ? setConfirm(true) : start())}>
				{tx("studio.useTemplate")}
			</Btn>
			{confirm && (
				<ConfirmDialog
					title={tx("studio.useTemplate")}
					message={tx("studio.templateNote")}
					confirmLabel={tx("studio.replaceLayout")}
					onConfirm={start}
					onCancel={() => setConfirm(false)}
				/>
			)}
		</>
	);
}
