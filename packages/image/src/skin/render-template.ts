import {
	CARD_SKIN_LIMITS,
	CARD_TEMPLATE_STATES,
	type CardSkinCard,
	type CardSkinManifest,
	type TemplateListName,
} from "@bilibili-notify/internal";
import { packageText } from "@bilibili-notify/internal/texts";
import { type DefaultTreeAdapterTypes, defaultTreeAdapter, parseFragment } from "parse5";
import { h, type VNode } from "vue";
import { type CardFieldValue, readCardField } from "./card-fields";
import type { TemplateData } from "./template-data";

type Styles = NonNullable<CardSkinCard["templateStyles"]>[string];
type Child = VNode | string;
type Item = Record<string, CardFieldValue | undefined>;
type Element = DefaultTreeAdapterTypes.Element;
const attr = (node: Element, name: string) => node.attrs.find((a) => a.name === name)?.value;

function richText(data: TemplateData): Child[] {
	const out: Child[] = [];
	for (const seg of data.rich?.segs ?? []) {
		if (seg.kind === "break") out.push(h("br"));
		else if (seg.kind === "emojiImage")
			out.push(h("img", { "data-part": "emoji", src: seg.src, alt: seg.alt }));
		else if (seg.kind === "text") out.push(seg.text);
		else {
			if (seg.kind === "link" && seg.icon)
				out.push(h("img", { "data-part": "link-icon", src: seg.icon, alt: "" }));
			out.push(h("span", { "data-part": seg.kind === "at" ? "mention" : seg.kind }, seg.text));
		}
	}
	if (data.rich?.truncated)
		out.push(
			h(
				"span",
				{ "data-part": "truncated" },
				data.fields.post.isArticle
					? packageText("image.rich-text.2")
					: packageText("image.rich-text.1"),
			),
		);
	return out;
}

/** 模板只读。用户数据始终作为文本或已解析的图片传给 Vue，绝不重新解析为源码。 */
export function bindTemplate(
	card: CardSkinCard,
	data: TemplateData,
	partials: CardSkinManifest["partials"],
	asset: (name: string) => string,
	declarations: (s: Styles) => string[],
) {
	const root = parseFragment(card.template ?? "");
	const parsed = new Map<string, DefaultTreeAdapterTypes.DocumentFragment>();
	const fragment = (name: string) => {
		if (!name) return root;
		let tree = parsed.get(name);
		if (!tree) {
			tree = parseFragment(partials?.[name] ?? "");
			parsed.set(name, tree);
		}
		return tree;
	};
	function render(
		source: DefaultTreeAdapterTypes.ParentNode,
		ctx: TemplateData,
		depth = 0,
	): Child[] {
		if (depth > CARD_SKIN_LIMITS.maxIncludeDepth + 8) return [];
		const read = (path: string, item?: Item) => {
			if (path.startsWith("item.")) return item?.[path.slice(5)];
			if (Object.hasOwn(ctx.lists, path)) return !!ctx.lists[path as TemplateListName]?.length;
			return readCardField(ctx.fields, path);
		};
		const fill = (text: string, item?: Item) =>
			text.replace(/\{([a-z][a-zA-Z0-9]*\.[a-z][a-zA-Z0-9]*)\}/g, (_, path: string) =>
				String(read(path, item) ?? ""),
			);
		function matches(node: Element, item?: Item) {
			const condition = attr(node, "bn-if");
			if (condition === undefined) return true;
			const field = read(condition, item);
			return field !== undefined && field !== "" && field !== false;
		}
		function children(parent: DefaultTreeAdapterTypes.ParentNode, item?: Item) {
			const result: Child[] = [];
			let otherwise = false;
			for (const node of parent.childNodes) {
				if (defaultTreeAdapter.isTextNode(node)) result.push(fill(node.value, item));
				if (!defaultTreeAdapter.isElementNode(node)) continue;
				if (attr(node, "bn-else") !== undefined && !otherwise) continue;
				const loop = attr(node, "bn-for") as TemplateListName | undefined;
				if (loop) {
					otherwise = false;
					const rows = ctx.lists[loop] ?? [];
					const total = loop === "post.images" ? Number(ctx.fields.images.count) : rows.length;
					const limit = Math.min(
						Number(attr(node, "bn-limit") ?? CARD_SKIN_LIMITS.maxTemplateRows),
						rows.length,
					);
					rows.slice(0, limit).forEach((row, i) => {
						const entry = {
							...row,
							index: i + 1,
							remaining: i + 1 === limit && total > limit ? String(total - limit) : "",
						};
						if (matches(node, entry)) element(node, result, entry);
					});
				} else {
					// bn-else 只认条件值。正文或图片缺失时，当前元素收起也不应选中另一分支。
					otherwise = !matches(node, item);
					if (!otherwise) element(node, result, item);
				}
			}
			return result;
		}
		function element(node: Element, out: Child[], item?: Item): void {
			const attrs: Record<string, string> = {};
			let body: Child[] | undefined;
			const css: string[] = [];
			// 与档位色一样，只提供色值。模板自行决定是否拿它画头像、标签或进度条。
			const rowColor = attr(node, "bn-for") ? item?.color : undefined;
			const accent = rowColor ?? (node.parentNode === root ? ctx.fields.creator?.color : undefined);
			if (typeof accent === "string" && /^#[\da-f]{6}$/i.test(accent))
				css.push(`--bn-row-color:${accent}`);
			for (const { name, value } of node.attrs) {
				if (name === "bn-if") continue;
				if (name === "bn-state") {
					const state = String(read(value, item));
					if (CARD_TEMPLATE_STATES[value]?.includes(state)) attrs["data-state"] = state;
				} else if (name === "bn-meter") {
					const n = Number(read(value, item));
					if (Number.isFinite(n)) css.push(`--bn-value:${Math.min(100, Math.max(0, n))}%`);
				} else if (name === "bn-rich") {
					body = richText(ctx);
					if (!body.length) return;
				} else if (name === "bn-cloud") body = [h("canvas", { id: "wordCloudCanvas" })];
				else if (name === "bn-include") body = render(fragment(value), ctx, depth + 1);
				else if (name === "bn-repost") {
					if (!ctx.repost) return;
					body = render(fragment(value), ctx.repost(), depth + 1);
				} else if (name === "src") {
					const url = value.startsWith("asset:")
						? asset(value.slice(6))
						: read(value.slice(1, -1), item);
					if (!url) return;
					attrs.src = String(url);
				} else if (name !== "bn-for" && name !== "bn-else" && name !== "bn-limit")
					attrs[name] = name === "alt" ? fill(value, item) : value;
			}
			const hook = attrs["bn-hook"];
			const styles = card.templateStyles;
			if (hook && styles && Object.hasOwn(styles, hook)) {
				const allowed = attrs["bn-edit"]?.split(/\s+/);
				const style = styles[hook];
				css.push(
					...declarations(
						allowed
							? Object.fromEntries(Object.entries(style).filter(([key]) => allowed.includes(key)))
							: style,
					),
				);
			}
			if (css.length) attrs.style = [attrs.style, ...css].filter(Boolean).join(";");
			out.push(h(node.tagName, attrs, body ?? children(node, item)));
		}
		return children(source);
	}
	return render(root, data);
}
