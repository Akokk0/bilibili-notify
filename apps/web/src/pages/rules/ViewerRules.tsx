import { viewerIdFormat } from "@bilibili-notify/contract";
import { GlassBox, Toggle, Icon } from "@bilibili-notify/ui";
import { useState } from "react";
import { ArrayEditor, Field, TArea } from "../../components/forms";
import { InheritNote } from "../../components/inherit-note";
import { SECTION_ACCENT } from "../../config/section-accents";
import { useT } from "../../i18n";
import type { SpecialViewer, TemplateOverride } from "../../types/domain";
import type { SubscriptionPlatform } from "../subscriptions/subscription-source";
import { SpecialDanmakuVariableHints, SpecialEnterVariableHints } from "./TemplateHints";

export type ViewerIdSpec = Pick<SubscriptionPlatform, "externalIdNoun" | "externalIdRegex">;

export function SpecialViewerBox({
	feature,
	idSpec,
	viewers,
	onViewersChange,
	template,
	onTemplateChange,
	baselineTemplate,
}: {
	/** 这一节管的特性键;同名的也是文案键。 */
	feature: SpecialViewer["features"][number];
	idSpec: ViewerIdSpec;
	viewers: SpecialViewer[];
	onViewersChange: (next: SpecialViewer[]) => void;
	template: TemplateOverride | undefined;
	onTemplateChange: (next: TemplateOverride | undefined) => void;
	baselineTemplate: string;
}) {
	const tx = useT();
	const chat = feature === "viewerChat";
	const { noun, digitsOnly } = viewerIdFormat(
		idSpec,
		tx("sourceUi.pages.rules.PerUpEditor.placeholder.46"),
	);
	// 编辑时允许空行和暂时重复的 ID。丢弃草稿或换入新名单后，重新从名单取行。
	const [edit, setEdit] = useState<{
		rows: string[];
		base: SpecialViewer[];
		result: SpecialViewer[];
	}>();
	const editing = edit?.result === viewers ? edit : undefined;
	const uids =
		editing?.rows ?? viewers.filter((v) => v.features.includes(feature)).map((v) => v.id);

	function setUids(nextUids: string[]): void {
		// 每次都和本轮编辑前的名单合并，避免重输相同 ID 时丢掉备注或改变顺序。
		const base = editing?.base ?? viewers;
		const set = new Set(nextUids.filter((u) => u.trim() !== ""));
		const next: SpecialViewer[] = [];
		const seen = new Set<string>();
		for (const v of base) {
			if (set.has(v.id)) {
				const features = v.features.includes(feature) ? v.features : [...v.features, feature];
				next.push({ ...v, features });
				seen.add(v.id);
			} else if (v.features.includes(feature)) {
				const features = v.features.filter((k) => k !== feature);
				if (features.length > 0) next.push({ ...v, features });
				// features 为空 → 整个条目从 specialViewers 里去掉
			} else {
				next.push(v);
			}
		}
		for (const id of set) {
			if (!seen.has(id)) next.push({ id, features: [feature] });
		}
		setEdit(nextUids.length ? { rows: nextUids, base, result: next } : undefined);
		onViewersChange(next);
	}

	const curTemplate = template ?? {};
	const tplValue = curTemplate[feature] ?? baselineTemplate;
	const tplOverridden = curTemplate[feature] !== undefined;

	function setTemplate(v: string | undefined): void {
		const next = { ...curTemplate };
		if (v === undefined) delete next[feature];
		else next[feature] = v;
		onTemplateChange(Object.keys(next).length > 0 ? next : undefined);
	}

	// 清空最后一个 ID 时保留输入框，直到用户移除该行或关闭规则。
	const enabled = tplOverridden || uids.length > 0;

	function toggle(on: boolean): void {
		if (on) {
			if (!enabled) setTemplate(baselineTemplate);
		} else {
			// 关闭:清空本 kind 所有 UID + 移除 template 覆盖
			setUids([]);
			setTemplate(undefined);
		}
	}

	const inheritLabel = chat
		? tx("sourceUi.pages.rules.PerUpEditor.SpecialViewerBox.41")
		: tx("sourceUi.pages.rules.PerUpEditor.SpecialViewerBox.42");

	return (
		<GlassBox
			title={
				chat
					? tx("sourceUi.pages.rules.PerUpEditor.title.3")
					: tx("sourceUi.pages.rules.PerUpEditor.title.5")
			}
			subtitle={
				chat
					? tx("sourceUi.pages.rules.PerUpEditor.subtitle.4")
					: tx("sourceUi.pages.rules.PerUpEditor.subtitle.6")
			}
			accent={chat ? SECTION_ACCENT.persona : "var(--color-bn-blue)"}
			icon={chat ? <Icon.star size={14} /> : <Icon.user size={14} />}
			badge={
				enabled
					? tx("sourceUi.pages.rules.PerUpEditor.badge.43")
					: tx("sourceUi.pages.Dashboard.SystemHealthCard.33")
			}
			right={<Toggle value={enabled} onChange={toggle} />}
		>
			{enabled ? (
				<>
					<Field
						code="specialViewers"
						hint={
							digitsOnly
								? tx("rules.viewers.digitsHint", { noun })
								: tx("rules.viewers.idHint", { noun })
						}
						full
					>
						<ArrayEditor value={uids} onChange={setUids} placeholder={noun} />
					</Field>
					{chat ? <SpecialDanmakuVariableHints /> : <SpecialEnterVariableHints />}
					<Field
						code={`templates.${feature}`}
						hint={
							tplOverridden
								? tx("sourceUi.pages.rules.PerUpEditor.hint.47")
								: tx("sourceUi.pages.rules.PerUpEditor.hint.48")
						}
						full
					>
						<TArea
							value={tplValue}
							onChange={(v) => setTemplate(v)}
							rows={2}
							mono
							placeholder={baselineTemplate}
						/>
						{tplOverridden ? (
							<button
								type="button"
								onClick={() => setTemplate(undefined)}
								className="mt-1 text-bn-xs text-bn-text-tertiary underline-offset-2 hover:text-bn-pink hover:underline"
							>
								{tx("sourceUi.pages.rules.PerUpEditor.SpecialViewerBox.49")}
							</button>
						) : null}
					</Field>
				</>
			) : (
				<InheritNote>
					{tx("sourceUi.pages.rules.PerUpEditor.SpecialViewerBox.50")}
					{inheritLabel}
				</InheritNote>
			)}
		</GlassBox>
	);
}
