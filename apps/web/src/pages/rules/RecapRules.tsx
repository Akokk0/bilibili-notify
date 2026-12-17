import type { BuiltinTemplates, EffectiveTemplates } from "@bilibili-notify/internal/texts/builtin";
import { CollapseBlock, GlassBox, Icon } from "@bilibili-notify/ui";
import { Field, TArea } from "../../components/forms";
import { OverrideBox } from "../../components/override-box";
import { useT } from "../../i18n";
import type { TemplateOverride } from "../../types/domain";
import type { GlobalSettingsPatch, TemplateBundle } from "../../types/globals";
import { templateValueToStore } from "./rule-fields";
import { type SubscriptionRuleScope, hasTemplateGroup, toggleTemplateGroup } from "./section-scope";
import { summaryCaption } from "./sections";
import { StopWordsHint, SummaryVariableHints } from "./TemplateHints";

export function SummarySection({
	templates,
	factory,
	onPatch,
}: {
	templates: TemplateBundle;
	/** 当前语言的出厂文字:没存的格显示它,编辑到与它一字不差就回到没存。 */
	factory: BuiltinTemplates;
	onPatch: (delta: GlobalSettingsPatch) => void;
}) {
	const tx = useT();
	const setT = <K extends keyof TemplateBundle>(k: K, v: TemplateBundle[K]) =>
		onPatch({ defaults: { templates: { [k]: v } as Partial<TemplateBundle> } });
	const setText = (k: "liveSummary", v: string) =>
		onPatch({ defaults: { templates: { [k]: templateValueToStore(v, factory[k]) } } });
	return (
		<GlassBox
			title={tx("sourceUi.pages.rules.sections.label.8")}
			subtitle={tx("sourceUi.pages.rules.sections.subtitle.39")}
			accent="var(--color-bn-purple)"
			icon={<Icon.list size={14} />}
			badge="liveSummary"
		>
			<StopWordsHint />
			<Field code="templates.wordcloudStopWords" full>
				<TArea
					value={templates.wordcloudStopWords}
					onChange={(v) => setT("wordcloudStopWords", v)}
					rows={2}
					mono
					placeholder={tx("sourceUi.pages.rules.sections.placeholder.40")}
				/>
			</Field>
			<div className="my-3 border-t border-bn-border-subtle" />
			<SummaryVariableHints />
			<Field code="templates.liveSummary" full>
				<TArea
					value={templates.liveSummary ?? factory.liveSummary}
					onChange={(v) => setText("liveSummary", v)}
					rows={8}
					mono
				/>
			</Field>
		</GlassBox>
	);
}

/** 两项都可用时，总结正文沿用独立开关。单项直接由分类开关控制。 */
export function SummaryOverrideBox({
	keys,
	value,
	onChange,
	baseline,
}: {
	keys: SubscriptionRuleScope["summary"];
	value: TemplateOverride | undefined;
	onChange: (next: TemplateOverride | undefined) => void;
	baseline: EffectiveTemplates;
}) {
	const tx = useT();
	const cur = value ?? {};
	const wordcloud = keys.includes("wordcloudStopWords");
	const summary = keys.includes("liveSummary");
	const summaryFields = summary ? (
		<>
			<SummaryVariableHints />
			<Field code="templates.liveSummary" full>
				<TArea
					value={cur.liveSummary ?? baseline.liveSummary}
					onChange={(v) => onChange({ ...cur, liveSummary: v })}
					rows={8}
					mono
				/>
			</Field>
		</>
	) : null;
	return (
		<OverrideBox
			title={tx("sourceUi.pages.rules.PerUpEditor.title.22")}
			subtitle={summaryCaption(keys) ?? tx("sourceUi.pages.rules.PerUpEditor.subtitle.23")}
			accent="var(--color-bn-purple)"
			icon={<Icon.list size={14} />}
			enabled={hasTemplateGroup(value, keys)}
			onToggle={(on) => onChange(toggleTemplateGroup(value, keys, baseline, on))}
			inheritNote={
				wordcloud && summary
					? tx("sourceUi.pages.rules.PerUpEditor.inheritNote.24")
					: tx("sourceUi.pages.rules.PerUpEditor.SpecialViewerBox.50")
			}
		>
			{wordcloud ? (
				<>
					<StopWordsHint />
					<Field code="templates.wordcloudStopWords" full>
						<TArea
							value={cur.wordcloudStopWords ?? baseline.wordcloudStopWords}
							onChange={(v) => onChange({ ...cur, wordcloudStopWords: v })}
							rows={2}
							mono
							placeholder={tx("sourceUi.pages.rules.PerUpEditor.placeholder.25")}
						/>
					</Field>
				</>
			) : null}
			{wordcloud && summary ? (
				<>
					<div className="my-3 border-t border-bn-border-subtle" />
					<CollapseBlock
						label={tx("sourceUi.pages.rules.PerUpEditor.label.26")}
						enabled={cur.liveSummary !== undefined}
						onToggle={(on) => onChange(toggleTemplateGroup(value, ["liveSummary"], baseline, on))}
						accent="var(--color-bn-purple)"
					>
						{summaryFields}
					</CollapseBlock>
				</>
			) : (
				summaryFields
			)}
		</OverrideBox>
	);
}
