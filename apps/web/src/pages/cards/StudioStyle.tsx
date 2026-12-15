import type { CardSkinManifest } from "@bilibili-notify/contract";
import {
	CARD_STYLE_FONTS,
	CARD_STYLE_HOOKS,
	CARD_STYLE_PROPERTIES,
	type CardStyleHook,
	type CardStyleProperty,
	type CardTemplateProperty,
} from "@bilibili-notify/internal/card-skin";
import { Btn, HintNote, Picker, TColor, TNum, Toggle, TSelect } from "@bilibili-notify/ui";
import { useT } from "../../i18n";
import { hooksOf, type StudioCard, type StudioEdit, type StudioKind } from "./studio-hooks";
import { useStudioLabels } from "./use-studio-labels";

type Styles = NonNullable<CardSkinManifest["styles"]>;

import { mapBlock } from "./skin-draft-ops";

type Scope = keyof Styles | "block";
type Settings = NonNullable<StudioCard["templateStyles"]>[string];
type Value = string | number | boolean;

function changeProperty(
	draft: CardSkinManifest,
	kind: StudioKind,
	blockId: string | undefined,
	scope: Scope,
	hook: CardStyleHook,
	key?: CardStyleProperty,
	value?: Value,
): CardSkinManifest {
	const styles: Styles = { ...draft.styles };
	const sheet: NonNullable<Styles["all"]> = {
		...(scope === "block"
			? draft.cards[kind]?.blocks.find((b) => b.id === blockId)?.styles
			: styles[scope]),
	};
	const values: Settings = { ...sheet[hook] };
	if (key && value !== undefined) Object.assign(values, { [key]: value });
	else if (key) delete values[key];
	if (key && Object.keys(values).length) sheet[hook] = values;
	else delete sheet[hook];
	if (scope === "block") {
		if (!blockId) return draft;
		return mapBlock(draft, kind, blockId, (b) => {
			const block = { ...b };
			if (Object.keys(sheet).length) block.styles = sheet;
			else delete block.styles;
			return block;
		});
	}
	if (Object.keys(sheet).length) styles[scope] = sheet;
	else delete styles[scope];
	const next = { ...draft };
	if (Object.keys(styles).length) next.styles = styles;
	else delete next.styles;
	return next;
}

export function StudioHooks({
	card,
	hook,
	onSelect,
	styles,
	kind,
}: {
	card?: StudioCard;
	hook: CardStyleHook;
	onSelect: (h: CardStyleHook) => void;
	styles?: Styles;
	kind: StudioKind;
}) {
	const labels = useStudioLabels();
	const available = new Set<CardStyleHook>([
		"frame",
		"glass",
		...(card?.blocks.flatMap(hooksOf) ?? []),
	]);
	return (
		<HookList
			names={CARD_STYLE_HOOKS.filter((h) => available.has(h))}
			hook={hook}
			label={(h) => labels[h]}
			changed={(h) => !!(styles?.[kind]?.[h] || styles?.all?.[h])}
			onSelect={onSelect}
		/>
	);
}
export function HookList<T extends string>({
	names,
	hook,
	label,
	changed,
	onSelect,
}: {
	names: readonly T[];
	hook: T;
	label: (h: T) => string;
	changed: (h: T) => boolean;
	onSelect: (h: T) => void;
}) {
	return (
		<div className="flex flex-wrap gap-1">
			{names.map((h) => {
				const selected = hook === h;
				return (
					<button
						key={h}
						type="button"
						aria-pressed={selected}
						data-bn={selected ? "option option-active" : "option"}
						onClick={() => onSelect(h)}
						className={`flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-bn-xs transition ${selected ? "bg-bn-pink/10 font-semibold text-bn-pink" : "text-bn-text-secondary hover:bg-bn-surface-muted"}`}
					>
						{label(h)}
						{changed(h) ? (
							<span aria-hidden="true" className="size-1.5 rounded-full bg-bn-pink" />
						) : null}
					</button>
				);
			})}
		</div>
	);
}

const numeric = {
	radius: [0, 100, 0],
	diameter: [16, 160, 44],
	size: [8, 72, 14],
	opacity: [0, 100, 100],
	blur: [0, 40, 0],
} as const;
function PropertyControl({
	label,
	fonts,
	property,
	values,
	disabled,
	onChange,
}: {
	label: string;
	property: CardTemplateProperty;
	fonts?: CardSkinManifest["fonts"];
	values: Settings;
	disabled: boolean;
	onChange: (v: Value) => void;
}) {
	const tx = useT();
	if (property === "font") {
		const fontLabels = {
			"sans-serif": tx("studio.font.sans-serif"),
			serif: tx("studio.font.serif"),
			monospace: tx("studio.font.monospace"),
			"system-ui": tx("studio.font.system-ui"),
		};
		const choices = CARD_STYLE_FONTS.map((v) => ({
			value: String(v),
			label: fontLabels[v],
		}));
		for (const entry of fonts ?? [])
			if (entry.family && !choices.some((c) => c.value === entry.family))
				choices.push({ value: entry.family, label: entry.family });
		if (values.font && !choices.some((c) => c.value === values.font))
			choices.push({ value: values.font, label: values.font });
		return (
			<TSelect
				disabled={disabled}
				ariaLabel={label}
				value={values.font ?? ""}
				options={[{ value: "", label: tx("studio.default"), disabled: true }, ...choices]}
				onChange={onChange}
			/>
		);
	}
	if (property === "shadow")
		return (
			<Toggle
				size="sm"
				disabled={disabled}
				value={values.shadow ?? true}
				ariaLabel={label}
				onChange={onChange}
			/>
		);
	if (property === "weight")
		return (
			<TSelect
				ariaLabel={label}
				disabled={disabled}
				value={String(values.weight ?? 400)}
				onChange={(v) => onChange(Number(v))}
				options={["400", "500", "600", "700", "800"].map((v) => ({ label: v, value: v }))}
			/>
		);
	if (property === "background" || property === "color" || property === "stroke") {
		const color = values[property] ?? (property === "color" ? "#202535" : "#ffffff");
		return (
			<TColor
				ariaLabel={label}
				disabled={disabled}
				value={color.slice(0, 7)}
				onChange={(v) => {
					const hex = v.length === 4 ? `#${[...v.slice(1)].map((c) => c + c).join("")}` : v;
					onChange(hex + color.slice(7));
				}}
			/>
		);
	}
	const [min, max, start] = numeric[property];
	return (
		<TNum
			disabled={disabled}
			value={values[property] ?? start}
			min={min}
			max={max}
			ariaLabel={label}
			suffix={property === "opacity" ? "%" : "px"}
			onChange={(v) => onChange(Math.min(max, Math.max(min, Math.round(v))))}
		/>
	);
}

export function StudioProperties({
	block,
	fonts,
	hook,
	kind,
	scope,
	onScope,
	styles,
	edit,
	defaults,
}: {
	hook: CardStyleHook;
	kind: StudioKind;
	block?: StudioCard["blocks"][number];
	scope: Scope;
	onScope: (s: Scope) => void;
	styles?: Styles;
	edit?: StudioEdit;
	defaults?: Settings;
	fonts?: CardSkinManifest["fonts"];
}) {
	const tx = useT();
	const own = scope === "block" ? block?.styles?.[hook] : styles?.[scope]?.[hook];
	const inherited =
		scope === "all"
			? undefined
			: { ...styles?.all?.[hook], ...(scope === "block" ? styles?.[kind]?.[hook] : undefined) };
	const overrides = styles?.[kind]?.[hook];
	return (
		<div className="space-y-3">
			<Picker<Scope>
				value={scope}
				onChange={onScope}
				options={[
					{ value: "all", label: tx("studio.all") },
					{ value: kind, label: kind === "live" ? tx("studio.only.live") : tx("studio.only.post") },
					...(block ? [{ value: "block" as const, label: tx("studio.onlyBlock") }] : []),
				]}
			/>
			{scope === "all" && overrides ? <HintNote>{tx("studio.overrides")}</HintNote> : null}
			{block && scope === "block" ? (
				<div className="break-all font-mono text-bn-xs text-bn-text-secondary">{block.id}</div>
			) : null}
			{block?.styles?.[hook] && scope !== "block" ? (
				<HintNote>{tx("studio.blockOverrides")}</HintNote>
			) : null}
			<PropertyList
				properties={CARD_STYLE_PROPERTIES[hook]}
				fonts={fonts}
				defaults={defaults}
				own={own}
				inherited={inherited}
				block={scope === "block"}
				onChange={
					edit
						? (key, value) =>
								edit((m) => changeProperty(m, kind, block?.id, scope, hook, key, value))
						: undefined
				}
			/>
		</div>
	);
}

export function PropertyList<K extends CardTemplateProperty>({
	properties,
	fonts,
	defaults,
	own,
	inherited,
	block,
	onChange,
}: {
	properties: readonly K[];
	fonts?: CardSkinManifest["fonts"];
	defaults?: Settings;
	own?: Settings;
	inherited?: Settings;
	block?: boolean;
	onChange?: (key?: K, value?: Value) => void;
}) {
	const tx = useT();
	const labels = useStudioLabels();
	const values = { ...defaults, ...inherited, ...own };
	return (
		<div className="space-y-3">
			<div className="divide-y divide-bn-border">
				{properties.map((property) => {
					const label = labels[property];
					const changed = own?.[property] !== undefined;
					return (
						<div key={property} className="flex flex-wrap items-center justify-between gap-2 py-3">
							<div>
								<div className="font-medium text-bn-sm text-bn-text-primary">{label}</div>
								<div className="text-bn-2xs text-bn-text-tertiary">
									{changed
										? tx("studio.modified")
										: inherited?.[property] !== undefined
											? block
												? tx("studio.canvas.inherit")
												: tx("studio.inherits")
											: tx("studio.default")}
								</div>
							</div>
							<div className="flex flex-wrap items-center gap-1">
								<PropertyControl
									label={label}
									fonts={fonts}
									property={property}
									values={values}
									disabled={!onChange}
									onChange={(v) => onChange?.(property, v)}
								/>
								<Btn
									variant="ghost"
									size="sm"
									aria-label={tx("studio.resetOne", { label })}
									disabled={!onChange || !changed}
									onClick={() => onChange?.(property)}
								>
									{tx("studio.reset")}
								</Btn>
							</div>
						</div>
					);
				})}
			</div>
			<Btn
				full
				variant="outline"
				size="sm"
				disabled={!onChange || !own}
				onClick={() => onChange?.()}
			>
				{tx("studio.resetHook")}
			</Btn>
		</div>
	);
}
