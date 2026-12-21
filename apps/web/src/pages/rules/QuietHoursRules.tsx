import { GlassBox, Icon } from "@bilibili-notify/ui";
import { Field, QuietHoursEditor } from "../../components/forms";
import { OverrideBox } from "../../components/override-box";
import { useT } from "../../i18n";
import type { ScheduleOverride } from "../../types/domain";
import type { GlobalSettingsPatch, ScheduleSettings } from "../../types/globals";

type Hours = ScheduleSettings["quietHours"];
const hour = (h: number) => `${String(h).padStart(2, "0")}:00`;

export function QuietHoursSection({
	value,
	timezone,
	onPatch,
}: {
	value: Hours;
	timezone: string;
	onPatch: (patch: GlobalSettingsPatch) => void;
}) {
	const tx = useT();
	return (
		<GlassBox
			title={tx("sourceUi.pages.rules.sections.label.27")}
			subtitle={tx("sourceUi.pages.rules.sections.desc.28")}
			icon={<Icon.sliders size={14} />}
			badge={timezone}
		>
			<Field code="schedule.quietHours" full>
				<QuietHoursEditor
					value={value}
					onChange={(quietHours) => onPatch({ defaults: { schedule: { quietHours } } })}
				/>
			</Field>
		</GlassBox>
	);
}

export function QuietHoursOverrideBox({
	value,
	baseline,
	timezone,
	onChange,
}: {
	value?: ScheduleOverride;
	baseline: Hours;
	timezone?: string;
	onChange: (value: ScheduleOverride | undefined) => void;
}) {
	const tx = useT();
	// 空数组表示明确不免扰，只有字段缺失才继承。断流接续也在 schedule 里，独立保留。
	const { quietHours, ...rest } = value ?? {};
	const ranges = baseline.map(({ start, end }) => `${hour(start)}–${hour(end)}`).join(" / ");
	return (
		<OverrideBox
			title={tx("sourceUi.pages.rules.PerUpEditor.title.18")}
			subtitle={[tx("sourceUi.pages.rules.PerUpEditor.subtitle.20"), timezone]
				.filter(Boolean)
				.join(" · ")}
			icon={<Icon.sliders size={14} />}
			enabled={quietHours !== undefined}
			onToggle={(on) =>
				onChange(
					on ? { ...rest, quietHours: baseline } : Object.keys(rest).length ? rest : undefined,
				)
			}
			inheritNote={tx("sourceUi.pages.rules.PerUpEditor.inheritNote.21")}
			inheritDetail={` · ${ranges || tx("panelUi.utils.formatDiffValue.2")}`}
		>
			<Field code="schedule.quietHours" hint={tx("sourceUi.pages.rules.PerUpEditor.hint.17")} full>
				<QuietHoursEditor
					value={quietHours ?? baseline}
					onChange={(next) => onChange({ ...rest, quietHours: next })}
				/>
			</Field>
		</OverrideBox>
	);
}
