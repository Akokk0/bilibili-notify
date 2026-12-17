import { CollapseBlock, GlassBox, HintNote, Icon, Toggle } from "@bilibili-notify/ui";
import { useState } from "react";
import { ArrayEditor, Field } from "../../components/forms";
import { OverrideBox } from "../../components/override-box";
import { useT } from "../../i18n";
import type { ContentFiltersOverride, ImageGroupOverride } from "../../types/domain";
import type {
	ContentFilters,
	GlobalSettingsPatch,
	ImageGroupSettings,
	GlobalDefaults,
} from "../../types/globals";
import { FILTER_CONTENT_KEYS, hasFilterContentOverride } from "./section-scope";

function AllowListFields({
	keywords,
	regex,
	onChange,
}: {
	keywords: string[];
	regex: string[];
	onChange: (key: "allowKeywords" | "allowRegex", values: string[]) => void;
}) {
	return (
		<>
			<Field code="allowKeywords" full>
				<ArrayEditor value={keywords} onChange={(n) => onChange("allowKeywords", n)} />
			</Field>
			<Field code="allowRegex" full>
				<ArrayEditor value={regex} onChange={(n) => onChange("allowRegex", n)} />
			</Field>
		</>
	);
}

function SemanticFilterCollapse({
	enabled,
	rules,
	jevConfigured,
	onToggle,
	onChangeRules,
}: {
	enabled: boolean;
	rules: string[];
	jevConfigured?: boolean;
	onToggle: (on: boolean) => void;
	onChangeRules: (next: string[]) => void;
}) {
	const tx = useT();
	return (
		<CollapseBlock
			label={tx("semanticFilter.title")}
			enabled={enabled}
			onToggle={onToggle}
			accent="var(--color-bn-pink)"
		>
			<div className="flex flex-col gap-2">
				<HintNote>{tx("semanticFilter.privacyNotice")}</HintNote>
				{jevConfigured === false ? (
					<HintNote tone="danger">{tx("semanticFilter.unconfiguredNotice")}</HintNote>
				) : null}
				<Field code="semanticRules" full>
					<ArrayEditor
						value={rules}
						onChange={onChangeRules}
						placeholder={tx("semanticFilter.rulePlaceholder")}
					/>
				</Field>
			</div>
		</CollapseBlock>
	);
}

export function FilterSection({
	value,
	onPatch,
	jevConfigured,
}: {
	value: ContentFilters;
	onPatch: (delta: GlobalSettingsPatch) => void;
	jevConfigured?: boolean;
}) {
	const tx = useT();
	const set = <K extends keyof ContentFilters>(key: K, v: ContentFilters[K]) => {
		onPatch({ defaults: { filters: { [key]: v } as Partial<ContentFilters> } });
	};
	// schema 里没有独立的 whitelistEnabled 字段,所以本地 forceOpen 状态 + 数组非空双取 OR。
	// toggle on → forceOpen=true 立即展开;关闭 → 清空两数组 + 复位 forceOpen。
	const [forceOpenWhitelist, setForceOpenWhitelist] = useState(false);
	const whitelistEnabled =
		forceOpenWhitelist || value.allowKeywords.length > 0 || value.allowRegex.length > 0;
	function toggleWhitelist(on: boolean): void {
		if (on) {
			setForceOpenWhitelist(true);
		} else {
			setForceOpenWhitelist(false);
			onPatch({ defaults: { filters: { allowKeywords: [], allowRegex: [] } } });
		}
	}
	return (
		<GlassBox
			title={tx("sourceUi.pages.Rules.pageLabel.2")}
			subtitle={tx("sourceUi.pages.rules.sections.subtitle.30")}
			accent="var(--color-bn-pink)"
			icon={<Icon.filter size={14} />}
			badge="filters"
		>
			<Field code="blockKeywords" full>
				<ArrayEditor
					value={value.blockKeywords}
					onChange={(n) => set("blockKeywords", n)}
					placeholder={tx("sourceUi.pages.rules.sections.placeholder.31")}
				/>
			</Field>
			<Field code="blockRegex" full>
				<ArrayEditor
					value={value.blockRegex}
					onChange={(n) => set("blockRegex", n)}
					placeholder={tx("sourceUi.pages.rules.sections.placeholder.32")}
				/>
			</Field>
			<div className="mt-1.5 grid grid-cols-1 gap-2 sm:grid-cols-2">
				<Field code="blockReposts">
					<div className="flex h-7.5 items-center">
						<Toggle value={value.blockReposts} onChange={(v) => set("blockReposts", v)} size="sm" />
					</div>
				</Field>
				<Field code="blockArticles">
					<div className="flex h-7.5 items-center">
						<Toggle
							value={value.blockArticles}
							onChange={(v) => set("blockArticles", v)}
							size="sm"
						/>
					</div>
				</Field>
				<Field code="blockImages">
					<div className="flex h-7.5 items-center">
						<Toggle value={value.blockImages} onChange={(v) => set("blockImages", v)} size="sm" />
					</div>
				</Field>
				<Field code="blockVideos">
					<div className="flex h-7.5 items-center">
						<Toggle value={value.blockVideos} onChange={(v) => set("blockVideos", v)} size="sm" />
					</div>
				</Field>
			</div>
			<CollapseBlock
				label={tx("sourceUi.pages.rules.sections.label.33")}
				enabled={whitelistEnabled}
				onToggle={toggleWhitelist}
				accent="var(--color-bn-pink)"
			>
				<AllowListFields keywords={value.allowKeywords} regex={value.allowRegex} onChange={set} />
			</CollapseBlock>
			<SemanticFilterCollapse
				enabled={value.semanticEnabled}
				rules={value.semanticRules}
				jevConfigured={jevConfigured}
				onToggle={(on) => set("semanticEnabled", on)}
				onChangeRules={(n) => set("semanticRules", n)}
			/>
		</GlassBox>
	);
}

export function ImageGroupSection({
	value,
	onPatch,
}: {
	value: ImageGroupSettings;
	onPatch: (delta: GlobalSettingsPatch) => void;
}) {
	const tx = useT();
	const set = <K extends keyof ImageGroupSettings>(key: K, v: ImageGroupSettings[K]) => {
		onPatch({ defaults: { imageGroup: { [key]: v } as Partial<ImageGroupSettings> } });
	};
	return (
		<GlassBox
			title={tx("sourceUi.pages.rules.sections.label.3")}
			subtitle={tx("sourceUi.pages.rules.sections.subtitle.34")}
			accent="var(--color-bn-pink)"
			icon={<Icon.dyn size={14} />}
			badge="imageGroup"
		>
			<Field code="imageGroup.enabled">
				<Toggle value={value.enabled} onChange={(v) => set("enabled", v)} />
			</Field>
			<Field code="imageGroup.mergeForward">
				<Toggle
					value={value.mergeForward}
					onChange={(v) => set("mergeForward", v)}
					disabled={!value.enabled}
				/>
			</Field>
		</GlassBox>
	);
}

export function FilterOverrideBox({
	value,
	onChange,
	baseline,
	jevConfigured,
}: {
	value: ContentFiltersOverride | undefined;
	onChange: (next: ContentFiltersOverride | undefined) => void;
	baseline: GlobalDefaults["filters"];
	jevConfigured?: boolean;
}) {
	const tx = useT();
	const enabled = hasFilterContentOverride(value);
	const cur = value ?? {};
	const get = <K extends keyof typeof baseline>(k: K) =>
		(cur[k] ?? baseline[k]) as (typeof baseline)[K];
	function set<K extends keyof typeof baseline>(k: K, v: (typeof baseline)[K]): void {
		onChange({ ...cur, [k]: v });
	}
	function toggle(on: boolean): void {
		if (on) {
			const seeded: ContentFiltersOverride = { ...cur };
			for (const k of FILTER_CONTENT_KEYS) {
				Object.assign(seeded, { [k]: baseline[k] });
			}
			onChange(seeded);
		} else {
			const next = { ...cur };
			for (const k of FILTER_CONTENT_KEYS) delete next[k];
			onChange(Object.keys(next).length > 0 ? next : undefined);
		}
	}
	return (
		<OverrideBox
			title={tx("sourceUi.pages.rules.PerUpEditor.title.7")}
			subtitle={tx("sourceUi.pages.rules.PerUpEditor.subtitle.8")}
			accent="var(--color-bn-pink)"
			icon={<Icon.filter size={14} />}
			enabled={enabled}
			onToggle={toggle}
			inheritNote={tx("sourceUi.pages.rules.PerUpEditor.inheritNote.9")}
		>
			<Field code="blockKeywords" full>
				<ArrayEditor value={get("blockKeywords")} onChange={(n) => set("blockKeywords", n)} />
			</Field>
			<Field code="blockRegex" full>
				<ArrayEditor value={get("blockRegex")} onChange={(n) => set("blockRegex", n)} />
			</Field>
			<AllowListFields keywords={get("allowKeywords")} regex={get("allowRegex")} onChange={set} />
			<div className="mt-1.5 grid grid-cols-1 gap-2 sm:grid-cols-2">
				<Field code="blockReposts">
					<div className="flex h-7.5 items-center">
						<Toggle
							value={get("blockReposts")}
							onChange={(v) => set("blockReposts", v)}
							size="sm"
						/>
					</div>
				</Field>
				<Field code="blockArticles">
					<div className="flex h-7.5 items-center">
						<Toggle
							value={get("blockArticles")}
							onChange={(v) => set("blockArticles", v)}
							size="sm"
						/>
					</div>
				</Field>
				<Field code="blockImages">
					<div className="flex h-7.5 items-center">
						<Toggle value={get("blockImages")} onChange={(v) => set("blockImages", v)} size="sm" />
					</div>
				</Field>
				<Field code="blockVideos">
					<div className="flex h-7.5 items-center">
						<Toggle value={get("blockVideos")} onChange={(v) => set("blockVideos", v)} size="sm" />
					</div>
				</Field>
			</div>
			<SemanticFilterCollapse
				enabled={get("semanticEnabled")}
				rules={get("semanticRules")}
				jevConfigured={jevConfigured}
				onToggle={(on) => set("semanticEnabled", on)}
				onChangeRules={(n) => set("semanticRules", n)}
			/>
		</OverrideBox>
	);
}

export function ImageGroupOverrideBox({
	value,
	onChange,
	baseline,
}: {
	value: ImageGroupOverride | undefined;
	onChange: (next: ImageGroupOverride | undefined) => void;
	baseline: ImageGroupSettings;
}) {
	const tx = useT();
	const enabled = value !== undefined;
	const cur = value ?? {};
	const effEnable = cur.enabled ?? baseline.enabled;
	const effForward = cur.mergeForward ?? baseline.mergeForward;
	function set<K extends keyof ImageGroupOverride>(k: K, v: ImageGroupOverride[K]): void {
		onChange({ ...cur, [k]: v });
	}
	return (
		<OverrideBox
			title={tx("sourceUi.pages.rules.PerUpEditor.title.58")}
			subtitle={tx("sourceUi.pages.rules.PerUpEditor.subtitle.59")}
			accent="var(--color-bn-pink)"
			icon={<Icon.dyn size={14} />}
			enabled={enabled}
			onToggle={(on) =>
				onChange(
					on ? { enabled: baseline.enabled, mergeForward: baseline.mergeForward } : undefined,
				)
			}
			inheritNote={tx("sourceUi.pages.rules.PerUpEditor.inheritNote.60")}
		>
			<Field code="imageGroup.enabled">
				<Toggle value={effEnable} onChange={(v) => set("enabled", v)} />
			</Field>
			<Field code="imageGroup.mergeForward">
				<Toggle value={effForward} onChange={(v) => set("mergeForward", v)} disabled={!effEnable} />
			</Field>
		</OverrideBox>
	);
}
