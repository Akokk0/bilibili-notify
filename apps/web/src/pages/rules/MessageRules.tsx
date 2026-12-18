import type { BuiltinTemplates, EffectiveTemplates } from "@bilibili-notify/internal/texts/builtin";
import { GlassBox, Icon } from "@bilibili-notify/ui";
import { useState } from "react";
import { Field, Picker, TArea } from "../../components/forms";
import { OverrideBox } from "../../components/override-box";
import { SECTION_ACCENT } from "../../config/section-accents";
import { useT } from "../../i18n";
import type {
	MessageKindLayoutFull,
	MessageLayoutOverride,
	TemplateOverride,
} from "../../types/domain";
import type { GlobalSettingsPatch, TemplateBundle, GlobalDefaults } from "../../types/globals";
import { MessageLayoutEditor } from "./MessageLayoutEditor";
import { templateValueToStore } from "./rule-fields";
import {
	LIVE_TEMPLATE_KEYS,
	POST_TEMPLATE_KEYS,
	type SubscriptionRuleScope,
	hasTemplateGroup,
	toggleTemplateGroup,
} from "./section-scope";
import { liveMessageCaption } from "./sections";
import { LiveMsgVariableHints, DynamicMsgVariableHints } from "./TemplateHints";

interface MessageSectionProps {
	templates: TemplateBundle;
	factory: BuiltinTemplates;
	layout: MessageKindLayoutFull;
	onPatch: (delta: GlobalSettingsPatch) => void;
}

type MessageKey = (typeof LIVE_TEMPLATE_KEYS)[number] | (typeof POST_TEMPLATE_KEYS)[number];

/** 同类消息共用版式。切换文案时，变量提示、默认值、保存字段都取同一个键。 */
function MessageSection({
	kind,
	templates,
	factory,
	layout,
	onPatch,
}: MessageSectionProps & { kind: "live" | "post" }) {
	const tx = useT();
	const live = kind === "live";
	const keys = live ? LIVE_TEMPLATE_KEYS : POST_TEMPLATE_KEYS;
	const [tab, setTab] = useState<MessageKey>(keys[0]);
	const labels = {
		liveStart: tx("sourceUi.pages.Stats.label.31"),
		liveStreaming: tx("sourceUi.pages.rules.sections.label.68"),
		liveEnd: tx("sourceUi.pages.rules.sections.label.69"),
		post: tx("sourceUi.pages.Dashboard.TrendPanel.3"),
		postVideo: tx("sourceUi.pages.rules.sections.label.71"),
	};
	const accent = live ? "var(--color-bn-pink)" : SECTION_ACCENT.message;
	return (
		<GlassBox
			title={
				live
					? tx("sourceUi.pages.rules.PerUpEditor.MessageLayoutOverrideBox.37")
					: tx("sourceUi.pages.rules.PerUpEditor.MessageLayoutOverrideBox.36")
			}
			subtitle={
				live
					? tx("sourceUi.pages.rules.sections.subtitle.70")
					: tx("sourceUi.pages.rules.sections.subtitle.72")
			}
			accent={accent}
			icon={<Icon.chat size={14} />}
		>
			<MessageLayoutEditor
				value={layout}
				onChange={(next) => onPatch({ defaults: { messageLayout: { [kind]: next } } })}
				separatorCode={`messageLayout.${kind}.separator`}
				accent={accent}
				textSlot={
					<>
						<div className="mb-2">
							<Picker<MessageKey>
								value={tab}
								onChange={setTab}
								options={keys.map((key) => ({ value: key, label: labels[key] }))}
							/>
						</div>
						{tab === "post" || tab === "postVideo" ? (
							<DynamicMsgVariableHints />
						) : (
							<LiveMsgVariableHints keys={[tab]} />
						)}
						<Field code={`templates.${tab}`} full>
							<TArea
								key={tab}
								value={templates[tab] ?? factory[tab]}
								onChange={(v) =>
									onPatch({
										defaults: { templates: { [tab]: templateValueToStore(v, factory[tab]) } },
									})
								}
								rows={live ? 3 : 2}
								mono
							/>
						</Field>
					</>
				}
			/>
		</GlassBox>
	);
}

export function LiveMsgSection(props: MessageSectionProps) {
	return <MessageSection kind="live" {...props} />;
}

export function DynamicMsgSection(props: MessageSectionProps) {
	return <MessageSection kind="post" {...props} />;
}

export function MessageOverrideBox({
	section,
	scope,
	value,
	onChange,
	baseline,
}: {
	section: "msg" | "dynamicMsg";
	scope: SubscriptionRuleScope;
	value: TemplateOverride | undefined;
	onChange: (next: TemplateOverride | undefined) => void;
	baseline: EffectiveTemplates;
}) {
	const tx = useT();
	const live = section === "msg";
	const keys = scope[section];
	return (
		<OverrideBox
			title={
				live
					? tx("sourceUi.pages.rules.PerUpEditor.title.27")
					: tx("sourceUi.pages.rules.PerUpEditor.title.30")
			}
			subtitle={
				live
					? (liveMessageCaption(scope.msg) ?? tx("sourceUi.pages.rules.PerUpEditor.subtitle.28"))
					: tx("sourceUi.pages.rules.PerUpEditor.subtitle.31")
			}
			accent={live ? "var(--color-bn-pink)" : SECTION_ACCENT.message}
			icon={<Icon.chat size={14} />}
			enabled={hasTemplateGroup(value, keys)}
			onToggle={(on) => onChange(toggleTemplateGroup(value, keys, baseline, on))}
			inheritNote={
				live
					? tx("sourceUi.pages.rules.PerUpEditor.inheritNote.29")
					: tx("sourceUi.pages.rules.PerUpEditor.inheritNote.32")
			}
		>
			{live ? <LiveMsgVariableHints keys={scope.msg} /> : <DynamicMsgVariableHints />}
			{keys.map((key) => (
				<Field key={key} code={`templates.${key}`} full>
					<TArea
						value={value?.[key] ?? baseline[key]}
						onChange={(text) => onChange({ ...value, [key]: text })}
						rows={key === "liveStart" || key === "liveStreaming" ? 3 : 2}
						mono
					/>
				</Field>
			))}
		</OverrideBox>
	);
}

export function MessageLayoutOverrideBox({
	value,
	onChange,
	baseline,
	showDynamic,
	showLive,
}: {
	value: MessageLayoutOverride | undefined;
	onChange: (next: MessageLayoutOverride | undefined) => void;
	baseline: GlobalDefaults["messageLayout"];
	/**
	 * 画不画动态 / 直播那一套。拓展订阅只画源报得出的那套;覆盖仍是整份(schema 要两套齐全),
	 * 没画的那套就是开覆盖时抄来的全局副本,用不上。
	 */
	showDynamic: boolean;
	showLive: boolean;
}) {
	const tx = useT();
	const enabled = value !== undefined;
	const cur = value ?? baseline;
	return (
		<OverrideBox
			title={tx("sourceUi.pages.rules.PerUpEditor.title.33")}
			subtitle={
				showDynamic && showLive
					? tx("sourceUi.pages.rules.PerUpEditor.subtitle.34")
					: tx("sourceUi.pages.rules.sections.desc.18")
			}
			accent={SECTION_ACCENT.message}
			icon={<Icon.list size={14} />}
			enabled={enabled}
			onToggle={(on) => onChange(on ? structuredClone(baseline) : undefined)}
			inheritNote={tx("sourceUi.pages.rules.PerUpEditor.inheritNote.35")}
		>
			{showDynamic ? (
				<>
					<div className="mb-2 text-bn-sm font-bold text-bn-text-primary">
						{tx("sourceUi.pages.rules.PerUpEditor.MessageLayoutOverrideBox.36")}
					</div>
					<MessageLayoutEditor
						value={cur.post}
						onChange={(next) => onChange({ ...cur, post: next })}
						separatorCode="messageLayout.post.separator"
						accent={SECTION_ACCENT.message}
					/>
				</>
			) : null}
			{showDynamic && showLive ? <div className="my-3 border-t border-bn-border-subtle" /> : null}
			{showLive ? (
				<>
					<div className="mb-2 text-bn-sm font-bold text-bn-text-primary">
						{tx("sourceUi.pages.rules.PerUpEditor.MessageLayoutOverrideBox.37")}
					</div>
					<MessageLayoutEditor
						value={cur.live}
						onChange={(next) => onChange({ ...cur, live: next })}
						separatorCode="messageLayout.live.separator"
						accent="var(--color-bn-pink)"
					/>
				</>
			) : null}
			{showDynamic && showLive ? (
				<div className="mt-2 text-bn-xs text-bn-text-tertiary">
					{tx("sourceUi.pages.rules.PerUpEditor.MessageLayoutOverrideBox.38")}
				</div>
			) : null}
		</OverrideBox>
	);
}
