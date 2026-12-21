import { AI_CREATOR_PROMPT_MAX } from "@bilibili-notify/internal/ai";
import { GlassBox, Icon } from "@bilibili-notify/ui";
import { useContext } from "react";
import { Field, Picker, TArea } from "../../components/forms";
import { InheritNote } from "../../components/inherit-note";
import { InheritanceNoteContext, OverrideBox } from "../../components/override-box";
import { AI_PURPLE } from "../../config/colors";
import { useT } from "../../i18n";
import type { AiOverrides } from "../../types/domain";
import type { AiSettings } from "../../types/globals";
import { hasAiPersonaOverride } from "./section-scope";

/**
 * 写回当前使用的人格、创作者提示词与记忆开关。
 *
 * 刻意**从零造**而不是 `{ ...value, preset }`:老配置里可能还留着当年那档「完全自定义」
 * 写下的 persona 与两段 prompt,以及已退役的 temperature(它们都已不在 schema 里,见
 * schema/subscriptions.ts 的说明)。原样带上就等于把一份死配置重新写回盘上,下一个人
 * 打开文件照样看得见,还以为它在起作用;从零造之后 buildPatch 会对它们发显式 null。
 */
function normalizeAiOverrides(
	current: AiOverrides | undefined,
	patch: { preset?: string | null; prompt?: string | null; memoryEnabled?: boolean | null },
): AiOverrides | undefined {
	const preset = patch.preset === null ? undefined : (patch.preset ?? current?.preset);
	const promptRaw = patch.prompt === null ? undefined : (patch.prompt ?? current?.prompt);
	const prompt = promptRaw && promptRaw.length > 0 ? promptRaw : undefined;
	const memoryEnabled =
		patch.memoryEnabled === null ? undefined : (patch.memoryEnabled ?? current?.memoryEnabled);
	const next: AiOverrides = {
		...(preset !== undefined ? { preset } : {}),
		...(prompt !== undefined ? { prompt } : {}),
		...(memoryEnabled !== undefined ? { memoryEnabled } : {}),
	};
	return Object.keys(next).length > 0 ? next : undefined;
}

export function AiOverrideBox({
	value,
	onChange,
	presets,
}: {
	value: AiOverrides | undefined;
	onChange: (next: AiOverrides | undefined) => void;
	presets: AiSettings["presets"];
}) {
	const tx = useT();
	// 人格一律在「资源库 → 女仆性格」里写,这里只负责**挑一份**。所以选项就是已有的那几份,
	// 没有「继承全局」(关掉开关就是继承,再摆一个同义的选项纯属多此一举),也没有
	// 「完全自定义」(想要专属人格就去那边新建一份,再回来挑它)。
	const presetOptions = presets.map((p) => ({ value: p.id, label: p.label }));
	const activePreset = presets.find((p) => p.id === value?.preset);
	/*
	 * 覆盖到底开着没有 —— 判据是**挑中的那份人格真实存在**(判定本身住在
	 * `section-scope`,侧栏那颗小点用的是同一个,两处口径不许各走各的)。
	 *
	 * 三种指不着人格的老值在 `resolveSubscriptionPersona` 眼里都是完整继承全局 —— 与关掉开关一模
	 * 一样,所以这里就照实显示成「关」。界面和实际行为于是永远对得上;主人哪天真去
	 * 开它,写回去的是一个干干净净的新对象,当年残留的 persona / prompt 顺手就没了。
	 */
	const enabled = hasAiPersonaOverride(value, presets);
	// 开关打开时落到第一份。人格库按约定恒非空(设置页删不掉最后一份,内置的又不落盘、只记删了哪几份),
	// 所以这里不必为空列表留一条走不到的分支。
	const firstPresetId = presets[0]?.id ?? "";

	return (
		<OverrideBox
			title={tx("sourceUi.pages.rules.PerUpEditor.title.51")}
			subtitle={tx("sourceUi.pages.rules.PerUpEditor.subtitle.52")}
			accent={AI_PURPLE}
			icon={<Icon.ai size={14} />}
			enabled={enabled}
			// 开:落到第一份人格并剥掉历史脏字段(同时保留手写提示词与记忆开关)。
			// 关:仅清除 preset;当提示词和记忆开关也为空时整块回 undefined。
			onToggle={(on) =>
				onChange(normalizeAiOverrides(value, { preset: on ? firstPresetId : null }))
			}
			inheritNote={tx("sourceUi.pages.rules.PerUpEditor.inheritNote.53")}
		>
			{/* 开着却索引不到预设(理论不可达)时沿用继承文案兜底 —— 与收编前行为一致。 */}
			{activePreset ? (
				<>
					<Field code="ai.preset" full>
						<Picker
							value={activePreset.id}
							onChange={(v) => onChange(normalizeAiOverrides(value, { preset: v }))}
							options={presetOptions}
						/>
					</Field>

					<div className="rounded-lg border border-bn-purple/30 bg-bn-purple/8 px-3 py-2 text-bn-xs text-bn-text-secondary">
						{tx("sourceUi.pages.rules.PerUpEditor.AiOverrideBox.54")}
						{activePreset.label}
						{tx("sourceUi.pages.rules.PerUpEditor.AiOverrideBox.55")}
						{activePreset.persona.name}
						{tx("sourceUi.pages.rules.PerUpEditor.AiOverrideBox.56")}{" "}
						{activePreset.persona.addressUser}
						{tx("sourceUi.pages.rules.PerUpEditor.AiOverrideBox.57")}
					</div>
				</>
			) : (
				<InheritNote>{tx("sourceUi.pages.rules.PerUpEditor.inheritNote.53")}</InheritNote>
			)}
		</OverrideBox>
	);
}

type MemoryOverrideMode = "inherit" | "on" | "off";

export function CreatorPromptMemoryBox({
	value,
	onChange,
	globalMemoryEnabled,
}: {
	value: AiOverrides | undefined;
	onChange: (next: AiOverrides | undefined) => void;
	globalMemoryEnabled: boolean;
}) {
	const tx = useT();
	const grouped = useContext(InheritanceNoteContext) !== undefined;
	const mode: MemoryOverrideMode =
		value?.memoryEnabled === undefined ? "inherit" : value.memoryEnabled ? "on" : "off";

	return (
		<GlassBox
			title={tx("sourceUi.pages.rules.PerUpEditor.CreatorPromptMemoryBox.title")}
			subtitle={tx("sourceUi.pages.rules.PerUpEditor.CreatorPromptMemoryBox.subtitle")}
			accent={AI_PURPLE}
			icon={<Icon.edit size={14} />}
		>
			<Field code="ai.prompt" full>
				<TArea
					value={value?.prompt ?? ""}
					onChange={(next) =>
						onChange(
							normalizeAiOverrides(value, {
								prompt: next.length === 0 ? null : next.slice(0, AI_CREATOR_PROMPT_MAX),
							}),
						)
					}
					rows={4}
					placeholder={tx(
						"sourceUi.pages.rules.PerUpEditor.CreatorPromptMemoryBox.promptPlaceholder",
					)}
				/>
			</Field>
			<Field code="ai.memoryEnabled" full>
				<Picker<MemoryOverrideMode>
					value={mode}
					onChange={(nextMode) =>
						onChange(
							normalizeAiOverrides(value, {
								memoryEnabled: nextMode === "inherit" ? null : nextMode === "on",
							}),
						)
					}
					options={[
						{
							value: "inherit",
							label: grouped
								? globalMemoryEnabled
									? tx("subs.groups.memoryOn")
									: tx("subs.groups.memoryOff")
								: globalMemoryEnabled
									? tx("sourceUi.pages.rules.PerUpEditor.CreatorPromptMemoryBox.inheritOn")
									: tx("sourceUi.pages.rules.PerUpEditor.CreatorPromptMemoryBox.inheritOff"),
						},
						{
							value: "on",
							label: tx("sourceUi.pages.rules.PerUpEditor.CreatorPromptMemoryBox.forceOn"),
						},
						{
							value: "off",
							label: tx("sourceUi.pages.rules.PerUpEditor.CreatorPromptMemoryBox.forceOff"),
						},
					]}
				/>
			</Field>
		</GlassBox>
	);
}
