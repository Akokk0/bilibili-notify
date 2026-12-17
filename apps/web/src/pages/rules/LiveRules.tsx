import { GlassBox, Icon, Toggle } from "@bilibili-notify/ui";
import { Field, QuietHoursEditor, TNum, TSelect } from "../../components/forms";
import { OverrideBox } from "../../components/override-box";
import { type MembershipProgram, rankedMembershipPrograms } from "../../config/membership-programs";
import { useT } from "../../i18n";
import type { MembershipOverride, OverridesShape } from "../../types/domain";
import type {
	GlobalSettingsPatch,
	LiveStartSettings,
	LiveStreamingSettings,
	MembershipSettings,
	ScheduleSettings,
	SuperchatSettings,
	GlobalDefaults,
} from "../../types/globals";
import {
	type SubscriptionRuleScope,
	type LiveTimingFields,
	hasLiveThresholdOverride,
	hasLiveTimingOverride,
} from "./section-scope";
import { thresholdCaption } from "./sections";

export function LiveThresholdsSection({
	superchat,
	membership,
	schedule,
	liveStart,
	liveStreaming,
	liveStreamingOn,
	programs = [],
	onPatch,
}: {
	/** 醒目留言门槛(㉓d,原先是 `filters.minScPrice`)。 */
	superchat: SuperchatSettings;
	/** 会员门槛(㉓d,原先是 `filters.minGuardLevel`):按体系存,B 站的体系是 `guard`。 */
	membership: MembershipSettings;
	schedule: ScheduleSettings;
	/** 启动补报(⑬d 起自成一段,原先在 `schedule` 里)。 */
	liveStart: LiveStartSettings;
	/** 周期「正在直播」的间隔(⑬d 起自成一段,原先在 `schedule` 里),整数小时 1–24。 */
	liveStreaming: LiveStreamingSettings;
	/** 周期「正在直播」的全局开关(`features.liveStreaming`):出厂关,各订阅可在订阅弹框里单独覆盖。 */
	liveStreamingOn: boolean;
	programs?: readonly MembershipProgram[];
	onPatch: (delta: GlobalSettingsPatch) => void;
}) {
	const tx = useT();
	const setS = <K extends keyof ScheduleSettings>(k: K, v: ScheduleSettings[K]) =>
		onPatch({ defaults: { schedule: { [k]: v } as Partial<ScheduleSettings> } });
	return (
		<GlassBox
			title={tx("sourceUi.pages.rules.sections.title.35")}
			subtitle={tx("sourceUi.pages.rules.sections.subtitle.36")}
			accent="var(--color-bn-blue)"
			icon={<Icon.mic size={14} />}
			badge="live"
		>
			<div className="grid grid-cols-1 gap-0 sm:grid-cols-2">
				<Field code="superchat.minAmount">
					<TNum
						value={superchat.minAmount ?? 0}
						onChange={(v) => onPatch({ defaults: { superchat: { minAmount: v } } })}
						min={0}
						max={9999}
						suffix={tx("sourceUi.pages.rules.PerUpEditor.suffix.13")}
					/>
				</Field>
				{rankedMembershipPrograms(programs).map(({ program, tiers, lowestRank }) => (
					<Field key={program.id} code={`membership.minRank.${program.id}`} label={program.name}>
						<TSelect
							value={String(membership.minRank?.[program.id] ?? lowestRank)}
							onChange={(rank) =>
								onPatch({ defaults: { membership: { minRank: { [program.id]: Number(rank) } } } })
							}
							options={tiers.map((tier) => ({ value: String(tier.rank), label: tier.name }))}
						/>
					</Field>
				))}
				<Field code="features.liveStreaming">
					<div className="flex h-7.5 items-center">
						<Toggle
							value={liveStreamingOn}
							onChange={(v) => onPatch({ defaults: { features: { liveStreaming: v } } })}
							size="sm"
						/>
					</div>
				</Field>
				<Field code="liveStreaming.streamingIntervalHours">
					<TNum
						value={liveStreaming.streamingIntervalHours}
						onChange={(v) =>
							onPatch({ defaults: { liveStreaming: { streamingIntervalHours: v } } })
						}
						min={1}
						max={24}
						suffix={tx("sourceUi.pages.rules.PerUpEditor.suffix.14")}
					/>
				</Field>
				<Field code="liveStart.catchUpOnBoot">
					<div className="flex h-7.5 items-center">
						<Toggle
							value={liveStart.catchUpOnBoot}
							onChange={(v) => onPatch({ defaults: { liveStart: { catchUpOnBoot: v } } })}
							size="sm"
						/>
					</div>
				</Field>
				<Field code="liveStart.isRestrictedLiveFilterEnabled">
					<div className="flex h-7.5 items-center">
						<Toggle
							value={liveStart.isRestrictedLiveFilterEnabled}
							onChange={(v) =>
								onPatch({ defaults: { liveStart: { isRestrictedLiveFilterEnabled: v } } })
							}
							size="sm"
						/>
					</div>
				</Field>
				<Field code="schedule.liveEndGrace" hint={tx("sourceUi.pages.rules.sections.hint.37")}>
					<div className="flex h-7.5 items-center">
						<Toggle
							value={schedule.liveEndGrace}
							onChange={(v) => setS("liveEndGrace", v)}
							size="sm"
						/>
					</div>
				</Field>
				{schedule.liveEndGrace ? (
					<Field
						code="schedule.liveEndGraceMinutes"
						hint={tx("sourceUi.pages.rules.sections.hint.38")}
					>
						<TNum
							value={schedule.liveEndGraceMinutes}
							onChange={(v) => setS("liveEndGraceMinutes", v)}
							min={1}
							max={10}
							suffix={tx("sourceUi.pages.rules.PerUpEditor.suffix.16")}
						/>
					</Field>
				) : null}
				<Field code="schedule.quietHours" full>
					<QuietHoursEditor value={schedule.quietHours} onChange={(v) => setS("quietHours", v)} />
				</Field>
			</div>
		</GlassBox>
	);
}

type LiveRuleKey = "superchat" | "membership" | keyof LiveTimingFields;

interface LiveRuleProps {
	overrides: Pick<OverridesShape, LiveRuleKey>;
	baseline: Pick<GlobalDefaults, LiveRuleKey>;
	setSlice: <K extends LiveRuleKey>(key: K, value: OverridesShape[K] | undefined) => void;
}

/** 只更新当前来源可编辑的字段。来源能力变动后，同段里的其他历史覆盖保持原样。 */
function toggleTiming(
	{ overrides, baseline, setSlice }: LiveRuleProps,
	timing: LiveTimingFields,
	on: boolean,
) {
	function update<T extends object>(
		value: Partial<T> | undefined,
		defaults: T,
		keys: readonly (keyof T)[],
	) {
		if (!keys.length) return value;
		const next: Partial<T> = { ...value };
		for (const key of keys) {
			if (on) next[key] = defaults[key];
			else delete next[key];
		}
		return Object.keys(next).length ? next : undefined;
	}
	setSlice("schedule", update(overrides.schedule, baseline.schedule, timing.schedule));
	setSlice("liveStart", update(overrides.liveStart, baseline.liveStart, timing.liveStart));
	setSlice(
		"liveStreaming",
		update(overrides.liveStreaming, baseline.liveStreaming, timing.liveStreaming),
	);
}

/** 只清当前可编辑体系的门槛；隐藏或未知体系原样保留，空了才恢复整段继承。 */
function withoutProgramRanks(
	membership: MembershipOverride | undefined,
	programIds: readonly string[],
): MembershipOverride | undefined {
	if (!membership) return undefined;
	const rest = { ...membership.minRank };
	for (const id of programIds) delete rest[id];
	if (Object.keys(rest).length > 0) return { ...membership, minRank: rest };
	const { minRank: _minRank, ...others } = membership;
	return Object.keys(others).length > 0 ? others : undefined;
}

export function LiveOverrideBox({
	scope,
	...props
}: LiveRuleProps & { scope: SubscriptionRuleScope }) {
	const tx = useT();
	const { timing, ranked, superchat: showSuperchat } = scope;
	const { overrides, baseline, setSlice } = props;
	const { superchat, membership } = overrides;
	const enabled = hasLiveThresholdOverride(overrides, scope);
	/** 这个订阅生效的上舰门槛(rank):覆盖有就用覆盖,否则全局,都没配 = 全推 = 最低一档。 */
	const baselineRank = (id: string, lowest: number) => baseline.membership.minRank?.[id] ?? lowest;
	function toggle(on: boolean): void {
		if (on) {
			// 写成显式的值(跟全局一样也写):覆盖开着就是「这个订阅自己说了算」,以后全局再改也不跟着变。
			if (showSuperchat)
				setSlice("superchat", { ...superchat, minAmount: baseline.superchat.minAmount ?? 0 });
			if (ranked.length)
				setSlice("membership", {
					...membership,
					minRank: {
						...membership?.minRank,
						...Object.fromEntries(
							ranked.map(({ program, lowestRank }) => [
								program.id,
								baselineRank(program.id, lowestRank),
							]),
						),
					},
				});
		} else {
			// 整段拿掉(下发时编成显式 null,服务端才真的删):金额门槛一段只有一个字段；会员门槛只清当前可编辑体系。
			if (showSuperchat) setSlice("superchat", undefined);
			if (ranked.length)
				setSlice(
					"membership",
					withoutProgramRanks(
						membership,
						ranked.map(({ program }) => program.id),
					),
				);
		}
		toggleTiming(props, timing, on);
	}
	return (
		<OverrideBox
			title={tx("sourceUi.pages.rules.PerUpEditor.title.10")}
			subtitle={thresholdCaption(scope) ?? tx("sourceUi.pages.rules.PerUpEditor.subtitle.11")}
			accent="var(--color-bn-pink)"
			icon={<Icon.mic size={14} />}
			enabled={enabled}
			onToggle={toggle}
			inheritNote={tx("sourceUi.pages.rules.PerUpEditor.inheritNote.12")}
		>
			<div className="grid grid-cols-1 gap-0 sm:grid-cols-2">
				{showSuperchat ? (
					<Field code="superchat.minAmount">
						<TNum
							value={superchat?.minAmount ?? baseline.superchat.minAmount ?? 0}
							onChange={(v) => setSlice("superchat", { ...superchat, minAmount: v })}
							min={0}
							suffix={tx("sourceUi.pages.rules.PerUpEditor.suffix.13")}
						/>
					</Field>
				) : null}
				{ranked.map(({ program, tiers, lowestRank }) => (
					<Field key={program.id} code={`membership.minRank.${program.id}`} label={program.name}>
						<TSelect
							value={String(
								membership?.minRank?.[program.id] ?? baselineRank(program.id, lowestRank),
							)}
							onChange={(rank) =>
								setSlice("membership", {
									...membership,
									minRank: { ...membership?.minRank, [program.id]: Number(rank) },
								})
							}
							options={tiers.map((tier) => ({ value: String(tier.rank), label: tier.name }))}
						/>
					</Field>
				))}
				<TimingFields {...props} timing={timing} />
			</div>
		</OverrideBox>
	);
}

function TimingFields({
	overrides,
	baseline,
	setSlice,
	timing,
}: LiveRuleProps & { timing: LiveTimingFields }) {
	const tx = useT();
	const schedule = overrides.schedule ?? {};
	const liveStart = overrides.liveStart ?? {};
	const liveStreaming = overrides.liveStreaming ?? {};
	return (
		<>
			{timing.liveStreaming.includes("streamingIntervalHours") ? (
				<Field code="liveStreaming.streamingIntervalHours">
					<TNum
						value={
							liveStreaming.streamingIntervalHours ?? baseline.liveStreaming.streamingIntervalHours
						}
						onChange={(v) =>
							setSlice("liveStreaming", { ...liveStreaming, streamingIntervalHours: v })
						}
						min={1}
						max={24}
						suffix={tx("sourceUi.pages.rules.PerUpEditor.suffix.14")}
					/>
				</Field>
			) : null}
			{timing.liveStart.includes("catchUpOnBoot") ? (
				<Field code="liveStart.catchUpOnBoot">
					<div className="flex h-7.5 items-center">
						<Toggle
							value={liveStart.catchUpOnBoot ?? baseline.liveStart.catchUpOnBoot}
							onChange={(v) => setSlice("liveStart", { ...liveStart, catchUpOnBoot: v })}
							size="sm"
						/>
					</div>
				</Field>
			) : null}
			{timing.liveStart.includes("isRestrictedLiveFilterEnabled") ? (
				<Field code="liveStart.isRestrictedLiveFilterEnabled">
					<div className="flex h-7.5 items-center">
						<Toggle
							value={
								liveStart.isRestrictedLiveFilterEnabled ??
								baseline.liveStart.isRestrictedLiveFilterEnabled
							}
							onChange={(v) =>
								setSlice("liveStart", { ...liveStart, isRestrictedLiveFilterEnabled: v })
							}
							size="sm"
						/>
					</div>
				</Field>
			) : null}
			{timing.schedule.includes("liveEndGrace") ? (
				<>
					<Field code="schedule.liveEndGrace" hint={tx("sourceUi.pages.rules.PerUpEditor.hint.15")}>
						<div className="flex h-7.5 items-center">
							<Toggle
								value={schedule.liveEndGrace ?? baseline.schedule.liveEndGrace}
								onChange={(v) => setSlice("schedule", { ...schedule, liveEndGrace: v })}
								size="sm"
							/>
						</div>
					</Field>
					{(schedule.liveEndGrace ?? baseline.schedule.liveEndGrace) ? (
						<Field code="schedule.liveEndGraceMinutes">
							<TNum
								value={schedule.liveEndGraceMinutes ?? baseline.schedule.liveEndGraceMinutes}
								onChange={(v) => setSlice("schedule", { ...schedule, liveEndGraceMinutes: v })}
								min={1}
								max={10}
								suffix={tx("sourceUi.pages.rules.PerUpEditor.suffix.16")}
							/>
						</Field>
					) : null}
				</>
			) : null}
			<Field code="schedule.quietHours" hint={tx("sourceUi.pages.rules.PerUpEditor.hint.17")} full>
				<QuietHoursEditor
					value={schedule.quietHours ?? baseline.schedule.quietHours}
					onChange={(v) => setSlice("schedule", { ...schedule, quietHours: v })}
				/>
			</Field>
		</>
	);
}

/** 没有可编辑门槛的来源也可以设置免扰和支持的直播时段。 */
export function ScheduleOverrideBox({
	timing,
	...props
}: { timing: LiveTimingFields } & LiveRuleProps) {
	const tx = useT();
	function toggle(on: boolean): void {
		toggleTiming(props, timing, on);
	}
	return (
		<OverrideBox
			title={tx("sourceUi.pages.rules.PerUpEditor.title.18")}
			subtitle={
				timing.liveStart.length > 0
					? tx("sourceUi.pages.rules.PerUpEditor.subtitle.19")
					: tx("sourceUi.pages.rules.PerUpEditor.subtitle.20")
			}
			accent="var(--color-bn-pink)"
			icon={<Icon.sliders size={14} />}
			enabled={hasLiveTimingOverride(props.overrides, timing)}
			onToggle={toggle}
			inheritNote={
				timing.liveStart.length
					? tx("sourceUi.pages.rules.PerUpEditor.inheritNote.21")
					: tx("sourceUi.pages.rules.PerUpEditor.SpecialViewerBox.50")
			}
		>
			<div className="grid grid-cols-1 gap-0 sm:grid-cols-2">
				<TimingFields {...props} timing={timing} />
			</div>
		</OverrideBox>
	);
}
