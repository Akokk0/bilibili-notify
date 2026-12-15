import { type DefaultTreeAdapterMap, parseFragment, defaultTreeAdapter as tree } from "parse5";

type Child = DefaultTreeAdapterMap["childNode"];
const block =
	/^(?:article|section|header|footer|div|figure|figcaption|blockquote|ul|ol|li|table|thead|tbody|tr|th|td|h[1-6]|hr|p|pre)$/;
const verbatim = /^(?:pre|code|textarea|script|style|text|tspan)$/;
const whitespace = /^[\t\n\f\r ]*$/;

function boundary(node: Child) {
	return (
		tree.isElementNode(node) &&
		(block.test(node.tagName) || node.namespaceURI === "http://www.w3.org/2000/svg")
	);
}

/** 只用 parse5 定位标签，不序列化正文、属性、实体或模板指令。行内元素之间的空格有含义。 */
export function formatCardHtml(source: string): string | null {
	let invalid = false;
	const root = parseFragment(source, {
		sourceCodeLocationInfo: true,
		onParseError: () => {
			invalid = true;
		},
	});
	if (invalid) return null;
	function layout(nodes: Child[], from: number, to: number, level: number, parentTag = ""): string {
		if (level > 64) {
			invalid = true;
			return "";
		}
		const children = nodes.filter((n) => !tree.isTextNode(n));
		if (!children.length) return source.slice(from, to);
		const pad = "  ".repeat(level);
		let previous = from;
		let out = "";
		const structured =
			(children.some(boundary) ||
				/^(?:article|section|header|footer|figure|div)$/.test(parentTag)) &&
			nodes.every((n) => !tree.isTextNode(n) || whitespace.test(n.value));
		for (const [i, child] of children.entries()) {
			const loc = child.sourceCodeLocation;
			if (!loc || loc.startOffset < previous || loc.endOffset > to) {
				invalid = true;
				return "";
			}
			const gap = source.slice(previous, loc.startOffset);
			const split =
				structured &&
				whitespace.test(gap) &&
				(i === 0 || boundary(child) || boundary(children[i - 1]));
			out += split ? (level || i ? "\n" : "") + pad : gap;
			if (tree.isElementNode(child) && !verbatim.test(child.tagName)) {
				const span = child.sourceCodeLocation;
				if (span?.startTag && span.endTag) {
					out += source.slice(loc.startOffset, span.startTag.endOffset);
					out += layout(
						child.childNodes,
						span.startTag.endOffset,
						span.endTag.startOffset,
						level + 1,
						child.tagName,
					);
					out += source.slice(span.endTag.startOffset, loc.endOffset);
				} else {
					const tag = source.slice(loc.startOffset, loc.endOffset);
					if (!/^(?:img|br|hr)$/.test(child.tagName) && !tag.endsWith("/>")) invalid = true;
					out += tag;
				}
			} else out += source.slice(loc.startOffset, loc.endOffset);
			previous = loc.endOffset;
		}
		const tail = source.slice(previous, to);
		if (!structured || !whitespace.test(tail)) return out + tail;
		return level ? `${out}\n${pad.slice(2)}` : out;
	}
	const formatted = layout(root.childNodes, 0, source.length, 0);
	return invalid ? null : formatted;
}
