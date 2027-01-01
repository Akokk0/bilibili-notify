import { creatorAccountLabel } from "@bilibili-notify/contract";
import {
	type BuiltinTemplates,
	withTemplateDefaults,
} from "@bilibili-notify/internal/texts/builtin";
import { Avatar } from "@bilibili-notify/ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useMemo } from "react";
import { useDirtyDraft } from "../../hooks/useDirtyDraft";
import { useT } from "../../i18n";
import { api } from "../../services/api";
import { SUBSCRIPTIONS_QUERY } from "../../services/list-queries";
import {
	type OverridesShape,
	type TemplateOverride,
	type SpecialViewer,
	type Subscription,
	subscriptionIdentityOf,
} from "../../types/domain";
import type { AiSettings, GlobalDefaults } from "../../types/globals";
import { displayName, profileAvatarUrl, subscriptionColor } from "../subscriptions/helpers";
import {
	type SubscriptionPlatform,
	subscriptionPlatformOf,
} from "../subscriptions/subscription-source";
import { AiOverrideBox, CreatorPromptMemoryBox } from "./AiRules";
import { LiveOverrideBox } from "./LiveRules";
import { GuardOverrideBox } from "./MembershipRules";
import { MessageOverrideBox, MessageLayoutOverrideBox } from "./MessageRules";
import { buildSubscriptionRulesPatch } from "./overrides-patch";
import { projectPerUpIsland } from "./perup-island";
import { FilterOverrideBox, ImageGroupOverrideBox } from "./PostRules";
import { QuietHoursOverrideBox } from "./QuietHoursRules";
import { SummaryOverrideBox } from "./RecapRules";
import type { SubscriptionRuleKey } from "./rule-fields";
import { subscriptionRuleScope } from "./section-scope";
import type { SectionId } from "./sections";
import {
	useSubscriptionRuleDrafts,
	type SubscriptionRuleDrafts,
} from "./useSubscriptionRuleDrafts";
import { SpecialViewerBox, type ViewerIdSpec } from "./ViewerRules";

export interface SubscriptionRulesEditorProps {
	/**
	 * 调用方按 `perUpSectionsFor` 选择分类。直播设置和消息版式随来源能力显示，
	 * 推送时段适用于该订阅的所有自动推送。
	 */
	sub: Subscription;
	drafts?: SubscriptionRuleDrafts;
	/** 当前来源描述符投影；未取得时不猜测能力。 */
	platform?: SubscriptionPlatform;
	defaults: GlobalDefaults;
	timezone?: string;
	/** 当前语言的出厂文字:全局没存的文字格,订阅覆盖的基线取它。 */
	factory: BuiltinTemplates;
	/** 全局的人格库(没删的内置 + 主人自己的,内置取当前语言):「AI 人格」那一节从里面挑一份。 */
	presets: AiSettings["presets"];
	section: SectionId;
	jevConfigured?: boolean;
	/** 全局「创作者长期记忆」是否开启，用于「跟随全局」选项的状态提示。 */
	globalMemoryEnabled?: boolean;
}

export function SubscriptionRulesEditor({
	sub,
	drafts: sharedDrafts,
	platform,
	...fields
}: SubscriptionRulesEditorProps) {
	const tx = useT();
	const qc = useQueryClient();
	const identity = subscriptionIdentityOf(sub);
	const displayPlatform = platform ?? subscriptionPlatformOf(identity, undefined);
	const scope = subscriptionRuleScope(displayPlatform);
	const specialViewers = sub.specialViewers;
	// 仅按当前来源声明的事件给格；来源表未知时保留草稿，不推断额外能力。
	const features = platform?.features;
	// 页面持有各标签草稿。单独挂载的编辑器只管理本订阅。
	const standalone = useMemo(() => (sharedDrafts ? undefined : [sub]), [sharedDrafts, sub]);
	const localDrafts = useSubscriptionRuleDrafts(standalone);
	const drafts = sharedDrafts ?? localDrafts;
	const draft = drafts.get(sub);

	const save = useMutation({
		mutationFn: async () => {
			const patch = buildSubscriptionRulesPatch(draft, sub, features);
			if (Object.keys(patch).length) await api.patch(`/api/subscriptions/${sub.id}`, patch);
		},
		onSuccess: () => qc.invalidateQueries({ queryKey: SUBSCRIPTIONS_QUERY.queryKey }),
	});

	// per-UP 草稿接入灵动岛:draft / sub 同款投影成扁平 code 结构,walkTreeDiff 出的
	// code 对齐 FIELD_LABELS(section 分组 / 跳转锚点),详见 perup-island.ts。保存 /
	// 丢弃统一由灵动岛触发,不再走页内按钮;保存失败时 mutateAsync reject →
	// useDirtyDraft 捕获并切 error 态展示在灵动岛。
	const islandDraft = useMemo(
		() => projectPerUpIsland(draft.overrides, draft.specialViewers),
		[draft],
	);
	const islandBaseline = useMemo(
		() => projectPerUpIsland(sub.overrides, specialViewers),
		[sub.overrides, specialViewers],
	);
	useDirtyDraft({
		pageKey: "rules-perup",
		pageLabel: tx("sourceUi.pages.rules.PerUpEditor.pageLabel.1", {
			value1: displayName(sub, displayPlatform),
		}),
		draft: islandDraft,
		baseline: islandBaseline,
		onSave: () => save.mutateAsync(),
		onDiscard: () => drafts.discard(sub),
	});

	function setSpecialViewers(next: SpecialViewer[]): void {
		drafts.update(sub, (d) => ({ ...d, specialViewers: next }));
	}

	const color = subscriptionColor(sub, platform);

	return (
		<div className="space-y-4">
			<div
				className="bn-glass flex items-center gap-3 rounded-bn-card p-4 shadow-bn-card"
				style={{
					background: `linear-gradient(135deg, color-mix(in srgb, ${color} 13%, transparent), var(--bn-glass-bg))`,
					borderColor: `color-mix(in srgb, ${color} 20%, transparent)`,
				}}
			>
				<Avatar
					name={displayName(sub, displayPlatform)}
					color={color}
					size={48}
					url={profileAvatarUrl(sub.cachedProfile)}
					ring
				/>
				<div className="min-w-0 flex-1">
					<div className="text-bn-md font-bold text-bn-text-primary">
						{displayName(sub, displayPlatform)}
					</div>
					<div className="text-bn-sm text-bn-text-secondary tabular-nums">
						{creatorAccountLabel(identity, displayPlatform, sub.cachedProfile?.displayId)}{" "}
						{tx("sourceUi.pages.rules.PerUpEditor.PerUpEditor.2")}
					</div>
				</div>
			</div>

			<SubscriptionRuleFields
				{...fields}
				scope={scope}
				overrides={draft.overrides}
				onChange={(change) => drafts.update(sub, (d) => ({ ...d, overrides: change(d.overrides) }))}
				viewers={{
					idSpec: {
						externalIdNoun: displayPlatform.externalIdNoun,
						externalIdRegex: displayPlatform.externalIdRegex,
					},
					value: draft.specialViewers,
					onChange: setSpecialViewers,
				}}
			/>
		</div>
	);
}

type RuleFieldsProps = Omit<SubscriptionRulesEditorProps, "sub" | "drafts" | "platform"> & {
	scope: ReturnType<typeof subscriptionRuleScope>;
	overrides: Subscription["overrides"];
	onChange: (change: (prev: Subscription["overrides"]) => Subscription["overrides"]) => void;
	viewers?: {
		idSpec: ViewerIdSpec;
		value: SpecialViewer[];
		onChange: (next: SpecialViewer[]) => void;
	};
};

export function SubscriptionRuleFields({
	scope,
	overrides,
	onChange,
	viewers,
	defaults,
	timezone,
	factory,
	presets,
	section,
	jevConfigured,
	globalMemoryEnabled = false,
}: RuleFieldsProps) {
	const { programs, msg, summary } = scope;
	// 订阅覆盖的文字基线 = 全局生效值(存的 ?? 当前语言的默认)。
	const baselineTemplates = useMemo(
		() => withTemplateDefaults(defaults.templates, factory),
		[defaults.templates, factory],
	);

	function setSlice<K extends SubscriptionRuleKey>(
		key: K,
		value: OverridesShape[K] | undefined,
	): void {
		onChange((prev) => {
			const next: Subscription["overrides"] = { ...prev };
			if (value === undefined) delete next[key];
			else next[key] = value;
			return next;
		});
	}

	const templateProps = {
		value: overrides.templates,
		onChange: (v: TemplateOverride | undefined) => setSlice("templates", v),
		baseline: baselineTemplates,
	};
	const viewerFeature = section === "specialDanmaku" ? "viewerChat" : "viewerEnter";

	return (
		<>
			{section === "filter" ? (
				<FilterOverrideBox
					value={overrides.filters}
					onChange={(v) => setSlice("filters", v)}
					baseline={defaults.filters}
					jevConfigured={jevConfigured}
				/>
			) : null}
			{section === "live" ? (
				<LiveOverrideBox
					scope={scope}
					overrides={overrides}
					baseline={defaults}
					setSlice={setSlice}
				/>
			) : null}
			{section === "schedule" ? (
				<QuietHoursOverrideBox
					value={overrides.schedule}
					baseline={defaults.schedule.quietHours}
					timezone={timezone}
					onChange={(v) => setSlice("schedule", v)}
				/>
			) : null}
			{section === "summary" ? <SummaryOverrideBox keys={summary} {...templateProps} /> : null}
			{section === "msg" || section === "dynamicMsg" ? (
				<MessageOverrideBox section={section} scope={scope} {...templateProps} />
			) : null}
			{section === "messageLayout" ? (
				<MessageLayoutOverrideBox
					value={overrides.messageLayout}
					onChange={(v) => setSlice("messageLayout", v)}
					baseline={defaults.messageLayout}
					showDynamic={scope.dynamicMsg.length > 0}
					showLive={msg.length > 0}
				/>
			) : null}
			{section === "guard"
				? programs.map((program) => (
						<GuardOverrideBox
							key={program.id}
							program={program}
							{...templateProps}
							factoryGuardText={factory.membership}
						/>
					))
				: null}
			{viewers && (section === "specialDanmaku" || section === "specialEnter") ? (
				<SpecialViewerBox
					key={viewerFeature}
					feature={viewerFeature}
					idSpec={viewers.idSpec}
					viewers={viewers.value}
					onViewersChange={viewers.onChange}
					template={templateProps.value}
					onTemplateChange={templateProps.onChange}
					baselineTemplate={baselineTemplates[viewerFeature]}
				/>
			) : null}
			{section === "ai" ? (
				<div className="space-y-4">
					<AiOverrideBox
						value={overrides.ai}
						onChange={(v) => setSlice("ai", v)}
						presets={presets}
					/>
					<CreatorPromptMemoryBox
						value={overrides.ai}
						onChange={(v) => setSlice("ai", v)}
						globalMemoryEnabled={globalMemoryEnabled}
					/>
				</div>
			) : null}
			{section === "imageGroup" ? (
				<ImageGroupOverrideBox
					value={overrides.imageGroup}
					onChange={(v) => setSlice("imageGroup", v)}
					baseline={defaults.imageGroup}
				/>
			) : null}
		</>
	);
}
