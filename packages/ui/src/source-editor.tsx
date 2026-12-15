import {
	type CSSProperties,
	type ReactNode,
	type Ref,
	useImperativeHandle,
	useMemo,
	useRef,
} from "react";

type Language = "html" | "css";

interface SourceEditorProps {
	ref?: Ref<SourceEditorHandle>;
	language: Language;
	value: string;
	onChange: (value: string) => void;
	ariaLabel: string;
	placeholder?: string;
	rows?: number;
	readOnly?: boolean;
}

// 只做着色，未闭合的代码也按原文显示。注释、字符串、数值、名称分别取色。
const tokens = {
	html: /<!--[\s\S]*?(?:-->|$)|"[^"\n]*"|'[^'\n]*'|\{[\w.]+\}|<\/?[\w:-]+|\/?>|(?<![\w:-])[\w:-]+(?==)/g,
	css: /\/\*[\s\S]*?(?:\*\/|$)|"[^"\n]*"|'[^'\n]*'|#[\da-fA-F]{3,8}\b|-?\b\d+(?:\.\d+)?(?:px|rem|em|%|s)?|[.#][\w-]+|(?<![\w-])[\w-]+(?=\s*:)|[{}]/g,
};

function color(token: string) {
	if (token.startsWith("<!--") || token.startsWith("/*")) return "text-bn-text-tertiary";
	if (/^["']/.test(token)) return "text-bn-success-text";
	if (/^(\{\w|#|-?\d)/.test(token)) return "text-bn-warning-text";
	if (/^[</>.]/.test(token))
		return "text-[color-mix(in_srgb,var(--color-bn-blue),var(--color-bn-text-primary)_42%)]";
	return "text-[color-mix(in_srgb,var(--color-bn-purple),var(--color-bn-text-primary)_42%)]";
}

function highlight(text: string, language: Language) {
	const parts: ReactNode[] = [];
	let start = 0;
	for (const match of text.matchAll(tokens[language])) {
		if (start < match.index) parts.push(text.slice(start, match.index));
		parts.push(
			<span key={match.index} className={color(match[0])}>
				{match[0]}
			</span>,
		);
		start = match.index + match[0].length;
	}
	parts.push(text.slice(start));
	return parts;
}

// 皮肤可调整输入框的外观，文字层与编辑层必须保持相同的字距、内边距和行高。
const metrics: CSSProperties = {
	font: "inherit",
	letterSpacing: "inherit",
	fontVariantLigatures: "none",
	tabSize: 2,
	whiteSpace: "pre",
	padding: "10px 12px",
	border: 0,
	margin: 0,
};

/** 在工具栏操作后继续使用上次的选区。可传入单次提交函数，把插入与外部修改合成一步。 */
export interface SourceEditorHandle {
	insert: (code: string, commit?: (next: string) => void) => void;
}

function indent(input: HTMLTextAreaElement, outdent: boolean) {
	const { value, selectionStart: start, selectionEnd: end } = input;
	if (!outdent && start === end) {
		input.setRangeText("  ", start, end, "end");
		return;
	}
	const from = value.slice(0, start).lastIndexOf("\n") + 1;
	// 选择到下一行第 0 列时，不移动那一行。
	const eol = value.indexOf("\n", Math.max(start, end - 1));
	const to = eol < 0 ? value.length : eol;
	let left = start,
		right = end;
	const replacement = value.slice(from, to).replace(/^[\t ]*/gm, (spaces, offset: number) => {
		const next = outdent ? spaces.replace(/^(?: {1,2}|\t)/, "") : `  ${spaces}`;
		const delta = next.length - spaces.length;
		const pos = from + offset;
		if (pos === from) left += Math.max(delta, pos - start);
		right += Math.max(delta, pos - end);
		return next;
	});
	input.setRangeText(replacement, from, to);
	input.setSelectionRange(left, right);
}

function newLine(input: HTMLTextAreaElement, language: Language) {
	const prefix = input.value.slice(0, input.selectionStart);
	const line = prefix.slice(prefix.lastIndexOf("\n") + 1);
	const padding = line.match(/^[ \t]*/)?.[0] ?? "";
	const before = line.trimEnd();
	const tag = before.match(/<([a-z][\w:-]*)\b[^<>]*>$/i)?.[1];
	const nested =
		language === "css"
			? before.endsWith("{")
			: tag && !before.endsWith("/>") && !/^(?:img|br|hr|input)$/i.test(tag);
	input.setRangeText(
		`\n${padding}${nested ? "  " : ""}`,
		input.selectionStart,
		input.selectionEnd,
		"end",
	);
}

/** 保留原生文本选择、输入法和滚动行为。高亮只输出 React 文本节点。 */
export function SourceEditor({
	ref,
	language,
	value,
	onChange,
	ariaLabel,
	placeholder,
	rows = 15,
	readOnly,
}: SourceEditorProps) {
	const input = useRef<HTMLTextAreaElement>(null);
	const focused = useRef(false);
	const releaseTab = useRef(false);
	useImperativeHandle(
		ref,
		() => ({
			insert(piece, commit = onChange) {
				const el = input.current;
				if (!el || readOnly || el.matches(":disabled")) return;
				if (!focused.current && el.selectionEnd === 0)
					el.setSelectionRange(el.value.length, el.value.length);
				el.focus();
				el.setRangeText(piece, el.selectionStart, el.selectionEnd, "end");
				commit(el.value);
			},
		}),
		[onChange, readOnly],
	);
	const gutter = useRef<HTMLPreElement>(null);
	const code = useRef<HTMLPreElement>(null);
	const text = value.replace(/\r\n?/g, "\n");
	const parts = useMemo(() => highlight(text, language), [text, language]);
	const count = text.split("\n").length;
	return (
		<div
			className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] overflow-hidden rounded-md border border-bn-border bg-bn-field font-mono text-bn-base leading-[21px] text-bn-text-primary focus-within:border-bn-pink focus-within:ring-1 focus-within:ring-bn-pink/30"
			dir="ltr"
		>
			<div
				aria-hidden="true"
				className="relative overflow-hidden border-r border-bn-border bg-bn-surface-muted px-2.5 text-bn-text-tertiary select-none"
			>
				<span className="invisible">{count}</span>
				<pre ref={gutter} style={metrics} className="absolute top-0 right-0 text-right">
					{Array.from({ length: count }, (_, i) => i + 1).join("\n")}
				</pre>
			</div>
			<div className="relative min-w-0 overflow-hidden">
				<textarea
					ref={input}
					data-bn="input textarea"
					data-source-editor=""
					onFocus={() => {
						focused.current = true;
						releaseTab.current = false;
					}}
					onKeyDown={(e) => {
						if (readOnly || e.nativeEvent.isComposing || e.ctrlKey || e.metaKey || e.altKey) return;
						const skip = releaseTab.current;
						releaseTab.current = e.key === "Escape";
						if (skip && e.key === "Tab") return;
						if (e.key === "Tab") indent(e.currentTarget, e.shiftKey);
						else if (e.key === "Enter") newLine(e.currentTarget, language);
						else return;
						e.preventDefault();
						onChange(e.currentTarget.value);
					}}
					className="block w-full min-w-0 resize-y rounded-none bg-bn-field caret-bn-text-primary outline-none placeholder:text-bn-text-tertiary selection:bg-bn-blue/25 forced-colors:text-[CanvasText]"
					style={{ ...metrics, color: text ? "transparent" : undefined }}
					aria-label={ariaLabel}
					value={text}
					rows={rows}
					onChange={(e) => onChange(e.currentTarget.value)}
					readOnly={readOnly}
					placeholder={placeholder}
					spellCheck={false}
					autoCapitalize="off"
					autoCorrect="off"
					wrap="off"
					onScroll={({ currentTarget: el }) => {
						if (gutter.current) gutter.current.style.transform = `translateY(${-el.scrollTop}px)`;
						if (code.current)
							code.current.style.transform = `translate(${-el.scrollLeft}px,${-el.scrollTop}px)`;
					}}
				/>
				<pre
					aria-hidden="true"
					ref={code}
					style={metrics}
					className="pointer-events-none absolute top-0 left-0 w-max select-none forced-colors:hidden"
				>
					{parts}
				</pre>
			</div>
		</div>
	);
}
