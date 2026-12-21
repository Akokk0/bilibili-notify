import { presetsOf } from "@bilibili-notify/internal/ai";
import { textSettingsOf } from "@bilibili-notify/internal/i18n";
import { builtinPresetsFor, templateDefaultsFor } from "@bilibili-notify/internal/texts/builtin";
import { ErrorNote, LoadingBlock, TSelect } from "@bilibili-notify/ui";
import { useState, type ComponentProps } from "react";
import { useCoreSettings } from "../../hooks/useSettings";
import { useT } from "../../i18n";
import type { Subscription } from "../../types/domain";
import { subscriptionRuleScope } from "../rules/section-scope";
import { perUpSectionsFor, type SectionId } from "../rules/sections";
import { SubscriptionRuleFields } from "../rules/SubscriptionRulesEditor";
import { displayName } from "./helpers";
import type { PlatformOf } from "./subscription-groups";

type Props = Pick<ComponentProps<typeof SubscriptionRuleFields>, "overrides" | "onChange"> & {
	members: Subscription[];
	platformOf: PlatformOf;
};

export default function GroupRules({ members, platformOf, overrides, onChange }: Props) {
	const t = useT();
	const [selected, select] = useState<SectionId>("filter");
	const { data, error } = useCoreSettings();
	if (!members.length) return <p>{t("subs.groups.pickFirst")}</p>;
	if (error) return <ErrorNote>{error.message}</ErrorNote>;
	if (!data) return <LoadingBlock label={t("sourceUi.pages.Rules.label.3")} />;
	const rows = members.map((sub) => {
		const platform = platformOf(sub);
		const scope = subscriptionRuleScope(platform);
		return { sub, platform, scope, sections: perUpSectionsFor(scope) };
	});
	const programs = rows.flatMap((r) => r.scope.programs);
	const scope = subscriptionRuleScope({
		features: [...new Set(rows.flatMap((r) => r.platform.features))],
		supportedExtras: [
			...new Set(
				rows
					.filter((r) => r.scope.msg.includes("liveEnd"))
					.flatMap((r) => r.platform.supportedExtras),
			),
		],
		membershipPrograms: [...new Map(programs.map((p) => [p.id, p])).values()],
	});
	const sections = perUpSectionsFor(scope).filter(
		(s) => s.id !== "specialDanmaku" && s.id !== "specialEnter",
	);
	const section = sections.find((s) => s.id === selected) ?? sections[0];
	if (!section) return null;
	const names = rows
		.filter((r) => r.sections.some((s) => s.id === section.id))
		.map(({ sub, platform }) => platform.label + " · " + displayName(sub, platform))
		.join("、");
	const locale = textSettingsOf(data).locale;
	return (
		<div className="space-y-3">
			<p className="text-bn-sm text-bn-text-secondary">{t("subs.groups.rulesHint")}</p>
			<TSelect
				full
				ariaLabel={t("panelUi.config.nav.6")}
				value={section.id}
				options={sections.map((s) => ({ value: s.id, label: s.label, icon: s.icon }))}
				onChange={select}
			/>
			<p className="text-bn-sm">{t("subs.groups.applies", { names })}</p>
			<SubscriptionRuleFields
				defaults={data.defaults}
				timezone={data.timezone}
				factory={templateDefaultsFor(locale)}
				presets={presetsOf(data.ai, builtinPresetsFor(locale))}
				section={section.id}
				jevConfigured={Boolean(data.ai.jev.apiKey)}
				globalMemoryEnabled={Boolean(data.ai.memory?.enabled)}
				scope={scope}
				overrides={overrides}
				onChange={onChange}
			/>
		</div>
	);
}
