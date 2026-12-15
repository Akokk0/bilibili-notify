import type { CardSkinCard } from "@bilibili-notify/internal";
import { h, type VNode } from "vue";

type Canvas = NonNullable<CardSkinCard["canvas"]>;
type Layer = Canvas["layers"][number];
type Layout = Canvas["layout"];

function layerStyle(layer: Layer, parent: Layout) {
	const pinned = parent.mode === "free" || layer.pin;
	const { h = "left", v = "top", x = 0, y = 0 } = layer.pin ?? {};
	const style = [
		"min-width:0",
		"box-sizing:border-box",
		pinned ? "position:absolute" : "position:relative",
	];
	if (pinned) {
		style.push(
			h === "center" ? `left:calc(50% + ${x}px)` : `${h}:${x}px`,
			v === "center" ? `top:calc(50% + ${y}px)` : `${v}:${y}px`,
		);
		if (h === "center" || v === "center")
			style.push(`translate:${h === "center" ? "-50%" : "0"} ${v === "center" ? "-50%" : "0"}`);
	}
	if (layer.angle) style.push(`rotate:${layer.angle}deg`);
	if (layer.background) style.push(`background:${layer.background}`);
	if (layer.radius) style.push(`border-radius:${layer.radius}px`);
	const width = layer.width ?? (pinned ? "hug" : "fill");
	if (!pinned && parent.mode === "row")
		style.push(width === "fill" ? "flex:1 1 0" : "flex:0 0 auto");
	if (typeof width === "number") style.push(`width:${width}px`);
	else if (width === "hug") style.push("width:max-content", "max-width:100%");
	else if (pinned) style.push("width:100%");
	if (layer.height) style.push(`height:${layer.height}px`);
	if (!layer.layout)
		style.push(
			"display:grid",
			"grid-template-columns:minmax(0,1fr)",
			"grid-template-rows:minmax(0,1fr)",
		);
	return style.join(";");
}

function containerStyle(layout: Layout, height: number | undefined, count: number) {
	const { mode, gap = 0, padding = 0, columns = 2 } = layout;
	const style = ["box-sizing:border-box", `padding:${padding}px`];
	if (mode === "free") style.push("display:block", `height:${height ?? 320}px`);
	else {
		style.push(`gap:${gap}px`);
		if (mode === "grid")
			style.push(
				"display:grid",
				`grid-template-columns:repeat(${Math.max(1, Math.min(columns, count))},minmax(0,1fr))`,
			);
		else
			style.push(
				"display:flex",
				`flex-direction:${mode}`,
				mode === "row" ? "align-items:center" : "align-items:stretch",
			);
	}
	return style.join(";");
}

/** 只看可见内容的排版顺序。绝对定位的装饰不占行，也不打断相邻分隔线。 */
export function redundantDividers<T>(inOrder: T[], isDivider: (item: T) => boolean) {
	const dropped = new Set<T>();
	let lastWasContent = false;
	let trailing: T | null = null;
	for (const item of inOrder) {
		if (isDivider(item)) {
			if (!lastWasContent) {
				dropped.add(item);
				continue;
			}
			lastWasContent = false;
			trailing = item;
		} else {
			lastWasContent = true;
			trailing = null;
		}
	}
	if (trailing) dropped.add(trailing);
	return dropped;
}

// 第一层使用父容器的坐标系，第二层才应用皮肤。缺数据的块和空组都不占排版空间。
export function renderCanvas(
	canvas: Canvas,
	content: Map<string, VNode>,
	dividers: Set<string>,
): VNode {
	function build(
		layout: Layout,
		parent?: Layer,
		outer = "position:relative;width:100%",
		reserve = false,
	): VNode | null {
		const visible: { layer: Layer; node: VNode }[] = [];
		let top = 0,
			bottom = 0;
		for (const layer of canvas.layers) {
			if (layer.parent !== parent?.id) continue;
			const style = layerStyle(layer, layout);
			const contentNode = content.get(layer.id);
			const child = layer.layout
				? build(layer.layout, layer, style, layout.mode === "column" && !layer.pin)
				: contentNode
					? h("div", { "data-cell": layer.id, style }, [contentNode])
					: null;
			if (!child) continue;
			visible.push({ layer, node: child });
			// 自由画布允许故意叠放。纵向自动排版给跨出边缘的可见内容留下空间。
			if (reserve && layout.mode !== "free" && layer.pin) {
				if (layer.pin.v === "bottom") bottom = Math.max(bottom, -layer.pin.y);
				else if (layer.pin.v !== "center") top = Math.max(top, -layer.pin.y);
			}
		}
		const flow = layout.mode === "free" ? [] : visible.filter(({ layer }) => !layer.pin);
		const dropped = redundantDividers(flow, ({ layer }) => dividers.has(layer.id));
		const count = flow.length - dropped.size;
		const children = visible.filter((item) => !dropped.has(item)).map((item) => item.node);
		if (parent && !children.length) return null;
		if (top) outer += `;margin-top:${top}px`;
		if (bottom) outer += `;margin-bottom:${bottom}px`;
		const size = parent ? parent.height : canvas.height;
		return h(
			"div",
			{
				...(parent ? { "data-container": parent.id } : { "data-canvas": "" }),
				style: `${outer};${containerStyle(layout, size, count)}`,
			},
			children,
		);
	}
	return build(canvas.layout) ?? h("div");
}
