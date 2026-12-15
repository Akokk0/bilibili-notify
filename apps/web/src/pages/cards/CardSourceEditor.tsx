import { CARD_SKIN_LIMITS, cardSkinBytes } from "@bilibili-notify/internal/card-skin";
import { Btn, SourceEditor } from "@bilibili-notify/ui";
import { type ComponentProps, useMemo, useState } from "react";
import { useT } from "../../i18n";
import { formatCardCss } from "./css-rules";
import { formatCardHtml } from "./html-format";

type Props = ComponentProps<typeof SourceEditor> & { limit?: number };

/** 自动展开只改变显示，手动格式化和普通输入都通过同一个草稿入口，便于撤销。 */
export function CardSourceEditor({
	value,
	onChange,
	readOnly,
	language,
	limit = language === "css" ? CARD_SKIN_LIMITS.maxCssBytes : CARD_SKIN_LIMITS.maxTemplateBytes,
	...props
}: Props) {
	const tx = useT();
	const messages = {
		error: tx("studio.formatError"),
		limit: tx("studio.formatLimit"),
		same: tx("studio.formatSame"),
		done: tx("studio.formatted"),
	};
	const [action, setAction] = useState<{
		source: string;
		notice?: keyof typeof messages;
	}>();
	const current = action?.source === value ? action : undefined;
	const display = useMemo(() => {
		if (current || value.length > limit || /[\r\n]/.test(value.trim())) return value;
		const formatted = language === "css" ? formatCardCss(value, true) : formatCardHtml(value);
		return formatted && cardSkinBytes(formatted) <= limit ? formatted : value;
	}, [value, current, limit, language]);
	function change(next: string) {
		setAction({ source: next });
		onChange(next);
	}
	function format() {
		const formatted = language === "css" ? formatCardCss(value, false) : formatCardHtml(value);
		if (formatted === null) setAction({ source: value, notice: "error" });
		else if (cardSkinBytes(formatted) > limit) setAction({ source: value, notice: "limit" });
		else if (formatted === value) setAction({ source: value, notice: "same" });
		else {
			setAction({ source: formatted, notice: "done" });
			onChange(formatted);
		}
	}
	const notice = current?.notice
		? messages[current.notice]
		: display !== value
			? tx("studio.autoExpanded")
			: "";
	return (
		<div className="min-w-0 space-y-1.5">
			<div className="flex items-center justify-between gap-2">
				<span className="text-bn-xs text-bn-text-secondary" aria-live="polite">
					{notice}
				</span>
				<Btn size="sm" variant="outline" onClick={format} disabled={readOnly || !value.trim()}>
					{tx("studio.format")}
				</Btn>
			</div>
			<SourceEditor
				{...props}
				language={language}
				readOnly={readOnly}
				value={display}
				onChange={change}
			/>
		</div>
	);
}
