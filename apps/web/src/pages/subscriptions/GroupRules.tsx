import type { SourceEntry } from "@bilibili-notify/contract";
import { presetsOf } from "@bilibili-notify/internal/ai";
import { textSettingsOf } from "@bilibili-notify/internal/i18n";
import { builtinPresetsFor, templateDefaultsFor } from "@bilibili-notify/internal/texts/builtin";
import { ErrorNote, LoadingBlock, TSelect } from "@bilibili-notify/ui";
import { useState, type ComponentProps } from "react";
import { useCoreSettings } from "../../hooks/useSettings";
import { useT } from "../../i18n";
import type { Subscription } from "../../types/domain";
import { subscriptionRuleScope, type SubscriptionRuleScope } from "../rules/section-scope";
import { perUpSectionsFor, type SectionId } from "../rules/sections";
import { SubscriptionRuleFields } from "../rules/SubscriptionRulesEditor";
import { displayName } from "./helpers";
import { extraLabelOf, featureLabelOf, subscriptionPlatformOf } from "./subscription-source";

type Props = Pick<ComponentProps<typeof SubscriptionRuleFields>, "overrides" | "onChange"> & {
	members: Subscription[];
	sources: readonly SourceEntry[] | undefined;
};

/** 同一页里可能只有部分选项适用于某个成员。按来源能力标注，不受当前开关影响。 */
function supportedOptions(section: SectionId, scope: SubscriptionRuleScope) {
	const messages = scope.msg.map((key) => featureLabelOf(key, undefined));
	switch (section) {
		case "msg":
			return messages;
		case "live":
			return [
				...messages,
				...(scope.superchat ? [featureLabelOf("superchat", undefined)] : []),
				...scope.ranked.map(({ program }) => program.name),
			];
		case "guard":
			return scope.programs.map((program) => program.name);
		case "summary":
			return scope.summary.map((key) => extraLabelOf(key === "liveSummary" ? key : "wordcloud"));
		case "messageLayout":
			return scope.dynamicMsg.length ? [featureLabelOf("post", undefined), ...messages] : messages;
		default:
			return [];
	}
}

export default function GroupRules({ members, sources, overrides, onChange }: Props) {
	const t = useT();
	const [selected, select] = useState<SectionId>("filter");
	const { data, error } = useCoreSettings();
	if (!members.length) return <p>{t("subs.groups.pickFirst")}</p>;
	if (error) return <ErrorNote>{error.message}</ErrorNote>;
	if (!data) return <LoadingBlock label={t("sourceUi.pages.Rules.label.3")} />;
	const rows = members.map((sub) => {
		const platform = subscriptionPlatformOf(sub.identity, sources);
		const scope = subscriptionRuleScope(platform);
		return {
			name: platform.label + " · " + displayName(sub, platform),
			features: platform.features,
			extras: platform.supportedExtras,
			scope,
			sections: perUpSectionsFor(scope),
		};
	});
	const programs = rows.flatMap((r) => r.scope.programs);
	const scope = subscriptionRuleScope({
		features: [...new Set(rows.flatMap((r) => r.features))],
		supportedExtras: [
			...new Set(rows.filter((r) => r.scope.msg.includes("liveEnd")).flatMap((r) => r.extras)),
		],
		membershipPrograms: [...new Map(programs.map((p) => [p.id, p])).values()],
	});
	const sections = perUpSectionsFor(scope).filter(
		(s) => s.id !== "specialDanmaku" && s.id !== "specialEnter",
	);
	const section = sections.find((s) => s.id === selected) ?? sections[0];
	if (!section) return null;
	const applicable = rows
		.filter((r) => r.sections.some((s) => s.id === section.id))
		.map(({ name, scope: member }) => ({
			name,
			options: supportedOptions(section.id, member).join(" / "),
		}));
	const mixed = applicable.some((row) => row.options !== applicable[0]?.options);
	const names = applicable
		.map(({ name, options }) => (mixed && options ? `${name} (${options})` : name))
		.join(t("subs.new.acceptsSeparator"));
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
