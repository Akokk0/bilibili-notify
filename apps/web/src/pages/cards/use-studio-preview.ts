import { CARD_STYLE_PARTS, type CardStyleHook } from "@bilibili-notify/internal/card-skin";
import { useEffect, useMemo } from "react";
import type { SkinSelection } from "./SkinBlocks";

type Target = { node: Element; role: CardStyleHook; id?: string };

/** 只遍历当前卡的格子，引用卡内的同名格子不作为独立图层。 */
function indexPreview(doc: Document) {
	const glass = doc.querySelector<HTMLElement>('[data-bn~="glass"]');
	const frame = doc.querySelector('[data-bn~="frame"]');
	if (!glass || !frame) return;
	const cells = new Map<string, HTMLElement>();
	const targets: Target[] = [];
	const root = glass.querySelector<HTMLElement>(":scope > [data-canvas]");
	const nodes = root
		? Array.from(root.querySelectorAll<HTMLElement>("[data-cell]")).filter(
				(n) => n.closest("[data-canvas]") === root,
			)
		: glass.querySelectorAll<HTMLElement>(":scope > [data-cell]");
	for (const cell of nodes) {
		const id = cell.dataset.cell;
		if (!id) continue;
		cells.set(id, cell);

		const name = cell.firstElementChild?.getAttribute("data-block");
		if (!name || !Object.hasOwn(CARD_STYLE_PARTS, name)) continue;
		for (const [part, role] of Object.entries(CARD_STYLE_PARTS[name])) {
			const selector = part === "heading" ? '[data-bn~="body"] > h1' : `[data-bn~="${part}"]`;
			for (const node of cell.querySelectorAll(selector)) targets.push({ node, role, id });
		}
	}
	targets.push({ node: glass, role: "glass" }, { node: frame, role: "frame" });
	return { glass, cells, targets };
}

function color(css: string) {
	const rgb = css.match(/^rgb\((\d+),\s*(\d+),\s*(\d+)\)$/);
	return rgb
		? "#" +
				rgb
					.slice(1)
					.map((n) => Number(n).toString(16).padStart(2, "0"))
					.join("")
		: undefined;
}

export function readDefaults(node?: Element) {
	if (!node) return;
	const s = node.ownerDocument.defaultView?.getComputedStyle(node);
	if (!s) return;
	const weight = [400, 500, 600, 700, 800].find((v) => v === Number(s.fontWeight)) as
		| 400
		| 500
		| 600
		| 700
		| 800
		| undefined;
	const px = (v: string) => (v.endsWith("px") ? Math.round(Number.parseFloat(v)) : undefined);
	return {
		color: color(s.color),
		background: color(s.backgroundColor),
		weight,
		radius: px(s.borderTopLeftRadius),
		diameter: px(s.width),
		size: px(s.fontSize),
		shadow: !!s.boxShadow && s.boxShadow !== "none",
		opacity: s.opacity ? Math.round(Number(s.opacity) * 100) : 100,
		blur: px(s.backdropFilter?.match(/blur\(([\d.]+px)\)/)?.[1] ?? ""),
	};
}

export function useStudioPreview({
	doc,
	hook,
	selection,
	onPick,
}: {
	doc?: Document;
	hook?: CardStyleHook;
	selection: SkinSelection;
	onPick: (s: SkinSelection, hook?: CardStyleHook) => void;
}) {
	const index = useMemo(() => (doc ? indexPreview(doc) : undefined), [doc]);
	const active = selection?.kind === "block" ? selection.id : undefined;
	const target = index?.targets.find((t) => t.role === hook && (!active || t.id === active));
	useEffect(() => {
		if (!doc || !index) return;
		const { glass, cells, targets } = index;
		const marks = doc.createElement("style");
		marks.textContent =
			"[data-cell]{cursor:pointer}[data-cell]:hover{outline:1px dashed #3185ec;outline-offset:-1px}[data-studio-picked]{outline:2px solid #3185ec !important;outline-offset:-2px}";
		doc.head.append(marks);
		const picked = target?.node ?? (active ? cells.get(active) : undefined);
		if (selection) picked?.setAttribute("data-studio-picked", "");
		const click = (e: MouseEvent) => {
			e.preventDefault();
			const node = e.target as Element | null;
			if (!node?.closest) return;
			// 预览可能包含转发原文，只选当前卡片真正拥有的块。
			let cell = node.closest<HTMLElement>("[data-cell]");
			while (cell && cells.get(cell.dataset.cell ?? "") !== cell)
				cell = cell.parentElement?.closest<HTMLElement>("[data-cell]") ?? null;
			// SVG 图标嵌在文字层，图文标题也嵌在正文层。由内向外找到第一个挂点。
			let hit: Target | undefined;
			for (let at: Element | null = node; at && at !== cell; at = at.parentElement) {
				hit = targets.find((t) => t.id && t.node === at);
				if (hit) break;
			}
			const id = cell?.dataset.cell;
			onPick(
				id ? { kind: "block", id } : { kind: "frame" },
				hit?.role ?? (id ? undefined : glass.contains(node) ? "glass" : "frame"),
			);
		};

		doc.addEventListener("click", click);
		return () => {
			marks.remove();
			picked?.removeAttribute("data-studio-picked");
			doc.removeEventListener("click", click);
		};
	}, [doc, index, selection, onPick, target, active]);
	return { defaults: readDefaults(target?.node), missing: !!index && !target };
}
