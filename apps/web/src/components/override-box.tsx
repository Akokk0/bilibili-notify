import { GlassBox, Toggle } from "@bilibili-notify/ui";
/**
 * 「覆盖开关卡」模具 —— per-UP 覆盖那类 GlassBox:右上 Toggle 定开关、badge 写
 * 「覆盖中/继承」、关闭时正文换成一行 InheritNote。收编前这套接线在
 * rules/SubscriptionRulesEditor(9 张)与 Cards(2 张)各拼各的,badge 那行逐字符抄了 11 遍。
 *
 * 开/关时**如何从 baseline 填字段、如何清覆盖**是每张卡自己的业务,全留在
 * `onToggle` 的调用方闭包里 —— 模具只管壳子的长相。
 */
import { createContext, useContext, type ReactNode } from "react";
import { useT } from "../i18n";
import { InheritNote } from "./inherit-note";

/** 嵌套规则可指定更近的继承来源，具体生效值仍由各项展示。 */
export const InheritanceNoteContext = createContext<string | undefined>(undefined);

export interface OverrideBoxProps {
	title: string;
	subtitle?: string;
	/** 角光色,同 GlassBox。 */
	accent?: string;
	icon?: ReactNode;
	enabled: boolean;
	onToggle: (on: boolean) => void;
	/** 关闭(继承)时那句「未启用 · …」的后半句。 */
	inheritNote: ReactNode;
	inheritDetail?: ReactNode;
	/** 开启时的字段区。 */
	children: ReactNode;
}

export function OverrideBox({
	title,
	subtitle,
	accent,
	icon,
	enabled,
	onToggle,
	inheritNote,
	inheritDetail,
	children,
}: OverrideBoxProps) {
	const tx = useT();
	const parentNote = useContext(InheritanceNoteContext);

	return (
		<GlassBox
			title={title}
			subtitle={subtitle}
			accent={accent}
			icon={icon}
			badge={
				enabled ? tx("panelUi.components.override-box.1") : tx("panelUi.components.override-box.2")
			}
			right={
				<Toggle
					value={enabled}
					onChange={onToggle}
					ariaLabel={tx("panelUi.components.override-box.3", { value0: title })}
				/>
			}
		>
			{enabled ? (
				children
			) : (
				<InheritNote>
					{parentNote ?? inheritNote}
					{inheritDetail}
				</InheritNote>
			)}
		</GlassBox>
	);
}
