import {
	type BuiltinTemplates,
	type EffectiveMembershipTemplate,
	withMembershipDefaults,
	type EffectiveTemplates,
} from "@bilibili-notify/internal/texts/builtin";
import { GlassBox, Icon, Toggle } from "@bilibili-notify/ui";
import { Field, TInput } from "../../components/forms";
import { InheritNote } from "../../components/inherit-note";
import { OverrideBox } from "../../components/override-box";
import { type MembershipProgram, membershipTiersOf } from "../../config/membership-programs";
import { SECTION_ACCENT } from "../../config/section-accents";
import { useT } from "../../i18n";
import type { TemplateOverride } from "../../types/domain";
import type {
	GlobalSettingsPatch,
	MembershipTemplateEntry,
	TemplateBundle,
} from "../../types/globals";
import { templateValueToStore } from "./rule-fields";
import { GuardVariableHints } from "./TemplateHints";

/** 这一屏的每一档,由低到高,每档一块。 */

/** 一个体系文案里一格的补丁:`null` = 清掉这一格(JSON Merge Patch 语义,下发时由 buildPatch 编成显式 null)。 */
type TierFieldPatch = Partial<Record<"template" | "imageUrl", string | null>>;

/** 对 B 站体系文案(`templates.membership.guard`)的补丁。 */
interface GuardBundlePatch {
	enabled?: boolean;
	default?: Partial<Record<keyof MembershipTemplateEntry, string | null>>;
	/** 按档 key:`null` = 整档拿掉。 */
	tiers?: Record<string, TierFieldPatch | null>;
}

/**
 * 画 B 站体系文案用的整份:配置里没有这个体系(新装、或手改删掉了)就是出厂那一份 —— 自定义关着,体系默认是当前语言的出厂文案;
 * 体系默认的文字没存(没改过)也取出厂那一句。
 */
function guardBundleOf(
	templates: Pick<TemplateBundle, "membership">,
	factory: BuiltinTemplates,
	programId: string,
): EffectiveMembershipTemplate {
	return withMembershipDefaults(templates.membership[programId], factory.membership);
}

/**
 * 体系默认 + 每档,三块文案与图片输入框(上舰提示的全局一节与逐订阅覆盖共用,两边只差「怎么落字」)。
 * 最上面一块是体系默认(文案 + 图片),下面每档一块;某档某一格没填(空串)时,输入框的占位显示跟随的默认 ——
 * 文案跟随体系默认的文案,图片跟随体系默认的图片,默认也没填就是该档的官方徽章图。
 * 清空一格 = 这一档不再覆盖它(`onTier` 收到空串,由调用方决定怎么删)。
 */
function GuardTemplateFields({
	program,
	bundle,
	onDefault,
	onTier,
	tiersClassName = "space-y-2.5",
}: {
	program: MembershipProgram;
	bundle: EffectiveMembershipTemplate;
	onDefault: (field: "template" | "imageUrl", value: string) => void;
	onTier: (key: string, field: "template" | "imageUrl", value: string) => void;
	/** 三档那一块外面的排版(逐订阅覆盖里排成三列)。 */
	tiersClassName?: string;
}) {
	const tx = useT();
	const accent = SECTION_ACCENT.guard;
	return (
		<>
			<div
				className="mb-2.5 rounded-lg border p-3"
				style={{
					background: `color-mix(in srgb, ${accent} 4%, transparent)`,
					borderColor: `color-mix(in srgb, ${accent} 20%, transparent)`,
				}}
			>
				<div className="mb-2 flex items-center gap-2">
					<span className="text-bn-sm font-bold text-bn-text-primary">
						{tx("sourceUi.pages.rules.sections.GuardTemplateFields.73")}
					</span>
					<span className="text-bn-2xs text-bn-text-tertiary">
						{program.tiers === "custom"
							? tx("sources.membership.customHint")
							: tx("sourceUi.pages.rules.sections.GuardTemplateFields.74")}
					</span>
				</div>
				{/* 体系默认这两格用完整路径当 code:「默认文案有更新」的提示与「恢复默认」按路径认领(同别的文案),
				    逐订阅覆盖里没有 Provider,不受影响。 */}
				<Field
					code={`templates.membership.${program.id}.default.template`}
					label={tx("sourceUi.config.field.labels.label.134")}
					full
				>
					<TInput value={bundle.default.template} onChange={(v) => onDefault("template", v)} mono />
				</Field>
				<Field
					code={`templates.membership.${program.id}.default.imageUrl`}
					label={tx("sourceUi.config.field.labels.label.135")}
					full
				>
					<TInput
						value={bundle.default.imageUrl}
						onChange={(v) => onDefault("imageUrl", v)}
						mono
						placeholder="https://..."
					/>
				</Field>
			</div>
			<div className={tiersClassName}>
				{membershipTiersOf([program], program.id).map(({ key, name, color = accent }) => {
					const tier = bundle.tiers[key] ?? {};
					return (
						<div
							key={key}
							className="rounded-lg border p-3"
							style={{
								background: `color-mix(in srgb, ${color} 4%, transparent)`,
								borderColor: `color-mix(in srgb, ${color} 20%, transparent)`,
							}}
						>
							<div className="mb-2 flex items-center gap-2">
								<span className="block h-2 w-2 rounded-sm" style={{ background: color }} />
								<span className="text-bn-sm font-bold text-bn-text-primary">{name}</span>
								<code className="ml-1 rounded-sm bg-bn-code-bg px-1.5 py-px font-mono text-bn-2xs text-bn-text-tertiary">
									{key}
								</code>
							</div>
							<Field
								code={`templates.membership.${program.id}.tiers.${key}.template`}
								label={tx("sourceUi.config.field.labels.getFieldLabel.183")}
								full
							>
								<TInput
									value={tier.template ?? ""}
									onChange={(v) => onTier(key, "template", v)}
									mono
									placeholder={
										bundle.default.template || tx("sourceUi.pages.rules.sections.placeholder.75")
									}
								/>
							</Field>
							<Field
								code={`templates.membership.${program.id}.tiers.${key}.imageUrl`}
								label={tx("sourceUi.config.field.labels.getFieldLabel.184")}
								full
							>
								<TInput
									value={tier.imageUrl ?? ""}
									onChange={(v) => onTier(key, "imageUrl", v)}
									mono
									placeholder={
										bundle.default.imageUrl || tx("sourceUi.pages.rules.sections.placeholder.76")
									}
								/>
							</Field>
						</div>
					);
				})}
			</div>
		</>
	);
}

function MembershipProgramSection({
	program,
	templates,
	factory,
	onPatch,
}: {
	program: MembershipProgram;
	templates: TemplateBundle;
	factory: BuiltinTemplates;
	onPatch: (delta: GlobalSettingsPatch) => void;
}) {
	const tx = useT();
	const guard = guardBundleOf(templates, factory, program.id);
	const patchGuard = (delta: GuardBundlePatch) =>
		onPatch({ defaults: { templates: { membership: { [program.id]: delta } } } });
	/** 改一档的一格;清空 = 这一格不再覆盖,一档两格都空了就把这一档拿掉(盘上不留空壳)。 */
	const setTier = (key: string, field: "template" | "imageUrl", value: string): void => {
		const left = { ...guard.tiers[key], [field]: value === "" ? undefined : value };
		const emptied = !left.template && !left.imageUrl;
		patchGuard({
			tiers: { [key]: emptied ? null : { [field]: value === "" ? null : value } },
		});
	};
	const enabled = guard.enabled;
	return (
		<GlassBox
			title={program.name}
			subtitle={tx("sourceUi.pages.rules.sections.subtitle.77")}
			accent={SECTION_ACCENT.guard}
			icon={<Icon.anchor size={14} />}
			badge={
				enabled ? tx("subs.filter.enabled") : tx("sourceUi.pages.Dashboard.SystemHealthCard.33")
			}
			right={<Toggle value={enabled} onChange={(v) => patchGuard({ enabled: v })} />}
		>
			{enabled ? (
				<>
					<GuardVariableHints />
					<GuardTemplateFields
						program={program}
						bundle={guard}
						onDefault={(field, v) =>
							patchGuard({
								default: {
									[field]: field === "template" ? templateValueToStore(v, factory.membership) : v,
								},
							})
						}
						onTier={setTier}
					/>
				</>
			) : (
				<InheritNote>{tx("sourceUi.pages.rules.sections.MembershipProgramSection.78")}</InheritNote>
			)}
		</GlassBox>
	);
}

export function GuardSection({
	programs = [],
	...props
}: {
	programs?: readonly MembershipProgram[];
	templates: TemplateBundle;
	factory: BuiltinTemplates;
	onPatch: (delta: GlobalSettingsPatch) => void;
}) {
	return (
		<>
			{programs.map((program) => (
				<MembershipProgramSection key={program.id} program={program} {...props} />
			))}
		</>
	);
}

/** 只清当前体系的会员文案；其他体系原样保留，空段才恢复继承。 */
function withoutProgramTemplate(
	templates: TemplateOverride,
	programId: string,
): TemplateOverride | undefined {
	const { [programId]: _guard, ...otherPrograms } = templates.membership ?? {};
	const { membership: _membership, ...rest } = templates;
	const next: TemplateOverride =
		Object.keys(otherPrograms).length > 0 ? { ...rest, membership: otherPrograms } : rest;
	return Object.keys(next).length > 0 ? next : undefined;
}

export function GuardOverrideBox({
	program,
	value,
	onChange,
	baseline,
	factoryGuardText,
}: {
	program: MembershipProgram;
	value: TemplateOverride | undefined;
	onChange: (next: TemplateOverride | undefined) => void;
	baseline: EffectiveTemplates;
	/** 当前语言的体系默认那一句:订阅覆盖里没存的体系默认文字取它(与引擎取文案同一规矩)。 */
	factoryGuardText: string;
}) {
	const tx = useT();
	// 覆盖语义:开 = 该 UP 强制启用自定义上舰文案/图片(membership.guard.enabled=true,整份换成订阅这一份);关 = 继承全局决定。
	const own = value?.membership?.[program.id];
	const enabled = own?.enabled === true;
	const cur = value ?? {};
	const baselineGuard = withMembershipDefaults(baseline.membership[program.id], factoryGuardText);
	/** 画出来的那一份:订阅自己的整份(没有就拿全局的当起点)。 */
	const bundle: EffectiveMembershipTemplate = own
		? withMembershipDefaults(own, factoryGuardText)
		: baselineGuard;
	function writeBundle(next: EffectiveMembershipTemplate): void {
		onChange({ ...cur, membership: { ...cur.membership, [program.id]: next } });
	}
	/** 改一档的一格;清空 = 这一格不再覆盖,一档两格都空了就把这一档拿掉(整份是普通对象,下发时 buildSubscriptionRulesPatch 编出 null)。 */
	function setTier(key: string, field: "template" | "imageUrl", v: string): void {
		const tier = { ...bundle.tiers[key], [field]: v };
		if (v === "") delete tier[field];
		const { [key]: _old, ...others } = bundle.tiers;
		writeBundle({
			...bundle,
			tiers: tier.template || tier.imageUrl ? { ...others, [key]: tier } : others,
		});
	}
	function toggle(on: boolean): void {
		if (on) {
			// 以全局那一份为起点(带上全局已有的体系默认与每档文案),再把开关打开。
			writeBundle({ ...structuredClone(baselineGuard), enabled: true });
		} else {
			onChange(withoutProgramTemplate(cur, program.id));
		}
	}
	return (
		<OverrideBox
			title={program.name}
			subtitle={tx("sourceUi.pages.rules.PerUpEditor.subtitle.39")}
			accent={SECTION_ACCENT.guard}
			icon={<Icon.anchor size={14} />}
			enabled={enabled}
			onToggle={toggle}
			inheritNote={tx("sourceUi.pages.rules.PerUpEditor.inheritNote.40")}
		>
			<GuardVariableHints />
			<GuardTemplateFields
				program={program}
				bundle={bundle}
				onDefault={(field, v) =>
					writeBundle({ ...bundle, default: { ...bundle.default, [field]: v } })
				}
				onTier={setTier}
				tiersClassName="grid grid-cols-1 gap-2.5 lg:grid-cols-3"
			/>
		</OverrideBox>
	);
}
