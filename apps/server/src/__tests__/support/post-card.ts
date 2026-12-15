import { type DefaultTreeAdapterTypes, defaultTreeAdapter, parseFragment } from "parse5";

/** 从发往截图器的作品卡中读取图标的说明和紧随其后的可见文字。 */
export function postCardIcons(html: string | undefined, hook: "topic" | "stats") {
	const icons: { title: string; text: string }[] = [];
	function visit(parent: DefaultTreeAdapterTypes.ParentNode, inside = false) {
		for (const [i, node] of parent.childNodes.entries()) {
			if (!defaultTreeAdapter.isElementNode(node)) continue;
			if (inside && node.tagName === "svg") {
				const title = node.childNodes.find(
					(child) => defaultTreeAdapter.isElementNode(child) && child.tagName === "title",
				);
				const label = title && defaultTreeAdapter.isElementNode(title) && title.childNodes[0];
				const next = parent.childNodes[i + 1];
				icons.push({
					title: label && defaultTreeAdapter.isTextNode(label) ? label.value.trim() : "",
					text: next && defaultTreeAdapter.isTextNode(next) ? next.value.trim() : "",
				});
			} else {
				visit(node, inside || node.attrs.some((a) => a.name === "bn-hook" && a.value === hook));
			}
		}
	}
	visit(parseFragment(html ?? ""));
	return icons;
}
