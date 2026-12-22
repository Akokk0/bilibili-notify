import type { GlobalSettingsView, SubscriptionGroup } from "@bilibili-notify/contract";
import { presetsOf } from "@bilibili-notify/internal/ai";
import { DEFAULT_LOCALE, textSettingsOf } from "@bilibili-notify/internal/i18n";
import { buildPatch } from "@bilibili-notify/internal/patch";
import {
	factoryTemplateAt,
	pendingTemplateUpdates,
	storedTemplateAt,
	syncTemplatesSeen,
	templateFingerprint,
} from "@bilibili-notify/internal/template-defaults";
import {
	builtinPresetsFor,
	mergeMembershipTemplates,
	templateDefaultsFor,
} from "@bilibili-notify/internal/texts/builtin";
import {
	Btn,
	ConfirmDialog,
	ErrorNote,
	type FieldUpdate,
	FieldUpdatesProvider,
	HintNote,
	LoadingBlock,
	RailDot,
	SectionNav,
} from "@bilibili-notify/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { InheritanceNoteContext } from "../components/override-box";
import { type Scope, type ScopeGroupItem, ScopeTabs } from "../components/scope-tabs";
import { useDirtyDraft } from "../hooks/useDirtyDraft";
import { patchCoreSettings, SETTINGS_KEY, useCoreSettings } from "../hooks/useSettings";
import { mergeSettingsDraft, useSettingsDraft } from "../hooks/useSettingsDraft";
import { useSources } from "../hooks/useSources";
import { useT } from "../i18n";
import { api } from "../services/api";
import { SUBSCRIPTIONS_QUERY } from "../services/list-queries";
import { type Subscription, subscriptionIdentityOf } from "../types/domain";
import type { GlobalDefaults, GlobalSettings, GlobalSettingsPatch } from "../types/globals";
import { groupRuleMeta, GroupRulesEditor, useGroupRuleDrafts } from "./rules/GroupRulesEditor";
import { LiveThresholdsSection } from "./rules/LiveRules";
import { GuardSection } from "./rules/MembershipRules";
import { DynamicMsgSection, LiveMsgSection } from "./rules/MessageRules";
import { buildSubscriptionRulesPatch, supportsSpecialViewers } from "./rules/overrides-patch";
import { FilterSection, ImageGroupSection } from "./rules/PostRules";
import { QuietHoursSection } from "./rules/QuietHoursRules";
import { SummarySection } from "./rules/RecapRules";
import {
	globalRules,
	hasGroupRuleCustomization,
	hasRuleCustomization,
	projectGlobalIsland,
	stripRuleOverrides,
} from "./rules/rule-fields";
import {
	isSectionCustomized,
	subscriptionRuleScope,
	type SubscriptionRuleScope,
} from "./rules/section-scope";
import {
	globalSectionsOf,
	perUpSectionsFor,
	type SectionId,
	type SectionMeta,
} from "./rules/sections";
import { SubscriptionRulesEditor } from "./rules/SubscriptionRulesEditor";
import { useSubscriptionRuleDrafts } from "./rules/useSubscriptionRuleDrafts";
import { displayName, profileAvatarUrl, subscriptionColor } from "./subscriptions/helpers";
import { GROUPS_PATH, useSubscriptionGroups } from "./subscriptions/subscription-groups";
import {
	type SubscriptionPlatform,
	subscriptionPlatformOf,
} from "./subscriptions/subscription-source";

// 账本(「默认文案有更新」)按简体原文算,不随语言变:换语言不亮,以后补上别的语言的译文也不亮。
// 输入框显示的「没存时的默认」才跟当前语言(见 `Rules` 里的 `factory`)。
const FACTORY_TEMPLATES = templateDefaultsFor(DEFAULT_LOCALE);
const NO_SEEN: GlobalSettings["templatesSeen"] = Object.freeze({});

// ── Helpers ────────────────────────────────────────────────────────────────

/** 把点路径摊成嵌套对象:`membership.guard.default.template` → `{membership:{guard:{default:{template:v}}}}`。 */
function nestByPath(path: string, value: string | null): Record<string, unknown> {
	const segs = path.split(".");
	let node: Record<string, unknown> = { [segs[segs.length - 1] as string]: value };
	for (let i = segs.length - 2; i >= 0; i -= 1) node = { [segs[i] as string]: node };
	return node;
}

// ── Sidebar (规则分类) ─────────────────────────────────────────────────────

function SectionList({
	sections,
	current,
	onPick,
	heading,
	customizedIds,
}: {
	sections: SectionMeta[];
	current: SectionId;
	onPick: (id: SectionId) => void;
	heading: string;
	/** 已设置覆盖的 sectionId 集合;有则在 section 标签上加红点。 */
	customizedIds?: Set<SectionId>;
}) {
	const tx = useT();
	return (
		<SectionNav
			heading={heading}
			activeId={current}
			onPick={(id) => onPick(id as SectionId)}
			items={sections.map((s) => ({
				id: s.id,
				label: s.label,
				desc: s.desc,
				icon: s.icon,
				badge: customizedIds?.has(s.id) ? (
					<RailDot title={tx("sourceUi.pages.Rules.title.1")} active={s.id === current} />
				) : undefined,
			}))}
		/>
	);
}

// ── GlobalDraftBinder (全局 island,互斥挂载) ───────────────────────────────

/**
 * 全局 island 绑定器 —— 把 GlobalDefaults 打平成扁平 code 结构喂 useDirtyDraft:
 * filters 顶层字段无前缀(字典 code 无前缀)→ 打平;imageGroup / schedule / liveStart /
 * liveStreaming / templates 字典 code 带前缀 → 保 nested,walkTreeDiff 递归出 `imageGroup.X` / `schedule.X` /
 * `liveStart.X` / `liveStreaming.X` / `templates.X`(图集的总开关叫 `enabled`,打平会和 AI 页的 `enabled` 撞键)。`features` 只投影周期那一把(这一页只编辑它)。
 *
 * 刻意抽成独立组件、仅在 isGlobal 时挂载,与 per-UP 的 SubscriptionRulesEditor(自调
 * pageKey "rules-perup" 的 useDirtyDraft)**互斥** —— 同一时刻只有一个 binder
 * 在册,杜绝两个 useDirtyDraft 同时挂载时抢单槽 draftStore 的注册/注销 effect
 * 时序竞态(子 register 先于父 unregister 把当前页 stomp 成 null)。
 */
export function GlobalDraftBinder({
	defaults,
	baseline,
	templatesSeen,
	baselineTemplatesSeen,
	onSave,
	onDiscard,
}: {
	defaults: GlobalDefaults;
	baseline: GlobalDefaults;
	/** 「默认文案看过哪一版」的账本:在核心设置顶层、不在 `defaults` 里,所以另带一格。 */
	templatesSeen: GlobalSettings["templatesSeen"];
	baselineTemplatesSeen: GlobalSettings["templatesSeen"];
	onSave: () => Promise<unknown> | unknown;
	onDiscard: () => void;
}): null {
	const tx = useT();
	const islandDraft = useMemo(
		() => projectGlobalIsland(defaults, templatesSeen),
		[defaults, templatesSeen],
	);
	const islandBaseline = useMemo(
		() => projectGlobalIsland(baseline, baselineTemplatesSeen),
		[baseline, baselineTemplatesSeen],
	);
	useDirtyDraft({
		pageKey: "rules",
		pageLabel: tx("sourceUi.pages.Rules.pageLabel.2"),
		draft: islandDraft,
		baseline: islandBaseline,
		onSave,
		onDiscard,
	});
	return null;
}

// ── Page ────────────────────────────────────────────────────────────────────

function memberDefaults(defaults: GlobalDefaults, group?: SubscriptionGroup): GlobalDefaults {
	if (!group) return defaults;
	const merged = mergeSettingsDraft(defaults, group.overrides);
	if (group.overrides.templates?.membership) {
		merged.templates.membership = mergeMembershipTemplates(
			defaults.templates.membership,
			group.overrides.templates.membership,
		);
	}
	return merged;
}

export default function Rules() {
	const tx = useT();
	const qc = useQueryClient();
	const globalsQuery = useCoreSettings();
	const subsQuery = useQuery(SUBSCRIPTIONS_QUERY);
	const allSubs = useMemo(() => subsQuery.data ?? [], [subsQuery.data]);
	const groups = useSubscriptionGroups(allSubs);
	const groupList = useMemo(() => [...groups.byId.values()], [groups.byId]);
	const groupDrafts = useGroupRuleDrafts(groupList);
	const drafts = useSubscriptionRuleDrafts(allSubs);

	const [searchParams, setSearchParams] = useSearchParams();
	const [scope, setScope] = useState<Scope>("__global");
	const [section, setSection] = useState<SectionId>("filter");
	const [draft, setDraft] = useSettingsDraft(globalsQuery.data);
	// 用户主动通过「添加 UP」加进来,但还没设任何 override 的 sub.id;客户端内存,刷新即清空。
	const [addedSubIds, setAddedSubIds] = useState<Set<string>>(new Set());
	const [addedGroupIds, setAddedGroupIds] = useState<Set<string>>(new Set());
	// 已保存的规则和仅在本地的修改都要确认后才能丢弃。
	const [pendingRemoval, setPendingRemoval] = useState<Subscription | null>(null);
	const [pendingGroupRemoval, setPendingGroupRemoval] = useState<SubscriptionGroup | null>(null);

	const save = useMutation({
		mutationFn: async (next: GlobalSettingsView) => {
			const base = globalsQuery.data;
			if (!base) return;
			const patch = buildPatch(
				globalRules(next.defaults, next.templatesSeen),
				globalRules(base.defaults, base.templatesSeen),
				{ changedOnly: true },
			);
			if (Object.keys(patch).length) await patchCoreSettings(patch);
		},
		onSuccess: () => qc.invalidateQueries({ queryKey: SETTINGS_KEY }),
	});

	const removeSubCustomization = useMutation({
		mutationFn: async (sub: Subscription) => {
			const patch = buildSubscriptionRulesPatch(
				{ overrides: {}, specialViewers: [] },
				sub,
				platformOf(sub).features,
			);
			if (Object.keys(patch).length) await api.patch(`/api/subscriptions/${sub.id}`, patch);
		},
		onSuccess: async (_, sub) => {
			detachSub(sub);
			setPendingRemoval(null);
			await qc.invalidateQueries({ queryKey: SUBSCRIPTIONS_QUERY.queryKey });
		},
	});

	const removeGroupCustomization = useMutation({
		mutationFn: async (group: SubscriptionGroup) => {
			await api.patch(`${GROUPS_PATH}/${group.id}`, {
				overrides: stripRuleOverrides(group.overrides),
			});
		},
		onSuccess: async (_, group) => {
			detachGroup(group);
			setPendingGroupRemoval(null);
			await qc.invalidateQueries({ queryKey: SUBSCRIPTIONS_QUERY.queryKey });
		},
	});

	// useCallback 不是为了省渲染:下面 `fieldUpdates` 那个 useMemo 要把它列进依赖,
	// 每渲染新建一个函数会让 memo 每次都重算,等于白 memo。
	//
	// 账本(`templatesSeen`)在编辑这一层跟着「存没存」走:一条文字从没存变成存了,记下此刻简体出厂原文的指纹;
	// 变回没存(恢复默认、用新默认、编辑到与默认一字不差)就拿掉。账本因此始终是草稿的纯函数,
	// 改了又改回、丢弃草稿都不会留脏条目 —— 放在保存那一层就得再拿基线比一遍,保存条的 diff 也看不见这笔。
	const patchDraft = useCallback(
		(delta: GlobalSettingsPatch): void => {
			setDraft((d) => {
				if (!d) return d;
				const next = mergeSettingsDraft(d, delta);
				// 基线里没有账本这一格(老形态)时别凭空补一个 `{}`,否则草稿与基线对不上、保存条白亮。
				const before = next.templatesSeen ?? NO_SEEN;
				const seen = syncTemplatesSeen(
					d.defaults.templates,
					next.defaults.templates,
					before,
					FACTORY_TEMPLATES,
				);
				return seen === before ? next : { ...next, templatesSeen: seen };
			});
		},
		[setDraft],
	);

	// 文字模板设置里只存主人改过的:没存的格显示「当前语言的默认」(ADR-0037 决策 10)。
	const locale = textSettingsOf(draft ?? globalsQuery.data ?? {}).locale;
	const factory = useMemo(() => templateDefaultsFor(locale), [locale]);
	// 人格库 = 没删的内置(内容取当前语言)+ 主人自己的:「AI 人格」那一节从里面挑一份。
	const personaBuiltins = useMemo(() => builtinPresetsFor(locale), [locale]);
	const personaList = useMemo(
		() => (draft ? presetsOf(draft.ai, personaBuiltins) : []),
		[draft, personaBuiltins],
	);

	// ── 「默认文案有更新」 ───────────────────────────────────────────────────
	//
	// 只对主人改过(存着)的那几条有意义:账本记的是他改那一刻的简体出厂指纹,简体出厂文案后来变了才亮。
	// 这里算出哪几条该亮,经 context 广播下去:`Field` 拿自己的 code 去认领,于是十几个
	// 模板字段的调用点**一个都不用改**(详见 packages/ui 的 field-updates.tsx)。
	const fieldUpdates = useMemo(() => {
		const templates = draft?.defaults.templates;
		const seen = draft?.templatesSeen ?? {};
		const pending = new Set(
			templates ? pendingTemplateUpdates(templates, FACTORY_TEMPLATES, seen) : [],
		);
		const pathOf = (code: string): string | null =>
			code.startsWith("templates.") ? code.slice("templates.".length) : null;
		// 「用新默认」「恢复默认」是同一件事:删键(没存 = 跟随当前语言的默认,下发 `null`),账本那一条也删。
		const dropStored = (path: string): void =>
			patchDraft({
				defaults: {
					templates: nestByPath(path, null) as NonNullable<
						GlobalSettingsPatch["defaults"]
					>["templates"],
				},
				templatesSeen: { [path]: null },
			});
		return {
			lookup(code: string): FieldUpdate | null {
				const path = pathOf(code);
				if (!path || !pending.has(path)) return null;
				// 预览摆当前语言的默认:点「用新默认」后他看到的就是它(没存 = 跟随当前语言)。
				const preview = factoryTemplateAt(factory, path);
				const latest = factoryTemplateAt(FACTORY_TEMPLATES, path);
				if (preview === undefined || latest === undefined) return null;
				return {
					preview,
					accept: () => dropStored(path),
					// 「保持我的」尤其要紧:账本记新的简体指纹,不记的话主人每次打开这页都被问一遍同一件事。
					keep: () => patchDraft({ templatesSeen: { [path]: templateFingerprint(latest) } }),
				};
			},
			// 「恢复默认」跟上面那个提示是两件事:它常驻,管的是「我改坏了想还原」,
			// 只要主人存了一句、又不是当前语言的默认就一直在。
			resetter(code: string): (() => void) | null {
				const path = pathOf(code);
				if (!path || !templates) return null;
				const stored = storedTemplateAt(templates, path);
				if (stored === undefined || stored === factoryTemplateAt(factory, path)) return null;
				return () => dropStored(path);
			},
		};
	}, [draft, factory, patchDraft]);

	// 拓展订阅是哪个平台、那个源报得出什么:决定露哪几节、tab 上怎么称呼它。都照来源表里的描述符;来源表没回来
	// (还在读 / 读失败)时按拓展订阅最多能有的那几种画,同配置弹层。
	const sources = useSources().data?.sources;
	const programs = sources?.flatMap((source) => source.descriptor.membershipPrograms ?? []) ?? [];
	const platformOf = (s: Subscription): SubscriptionPlatform =>
		subscriptionPlatformOf(subscriptionIdentityOf(s), sources);
	// 同一来源的分类和会员体系相同。计算整条标签栏时，每个来源只生成一次导航。
	const rulesBySource = new Map<
		string,
		{ scope: SubscriptionRuleScope; sections: SectionMeta[] }
	>();
	function rulesOf(sub: Subscription) {
		const key = sub.identity.sourceKey;
		let rules = rulesBySource.get(key);
		if (!rules) {
			const scope = subscriptionRuleScope(platformOf(sub));
			rules = { scope, sections: perUpSectionsFor(scope) };
			rulesBySource.set(key, rules);
		}
		return rules;
	}

	const groupEntries = useMemo(() => {
		const map = new Map<string, { group: SubscriptionGroup; members: Subscription[] }>();
		for (const group of groupList) {
			const members = allSubs.filter((sub) => sub.subscriptionGroupId === group.id);
			if (members.length > 0) map.set(group.id, { group, members });
		}
		return map;
	}, [groupList, allSubs]);

	function customizedGroupSections(entry: { group: SubscriptionGroup; members: Subscription[] }) {
		const meta = groupRuleMeta(entry.members, sources);
		const current = groupDrafts.get(entry.group);
		const ids = new Set<SectionId>();
		for (const { id } of meta.sections) {
			if (
				isSectionCustomized({ overrides: current, specialViewers: [] }, id, personaList, meta.scope)
			) {
				ids.add(id);
			}
		}
		return ids;
	}

	function toScopeGroupItem(entry: {
		group: SubscriptionGroup;
		members: Subscription[];
	}): ScopeGroupItem {
		const face =
			entry.members.find((m) => m.id === entry.group.avatarSubscriptionId) ?? entry.members[0];
		return {
			id: `group:${entry.group.id}`,
			name: entry.group.name,
			subtitle: tx("subs.groups.overview", { count: entry.members.length }),
			color: face ? subscriptionColor(face, platformOf(face)) : "var(--color-bn-pink)",
			avatarUrl: face ? profileAvatarUrl(face.cachedProfile) : undefined,
			overridesCount: customizedGroupSections(entry).size,
		};
	}

	const tabGroups = [...groupEntries.values()]
		.filter(({ group }) => {
			const scopeId = `group:${group.id}`;
			return (
				scope === scopeId ||
				hasGroupRuleCustomization(group.overrides) ||
				addedGroupIds.has(group.id) ||
				hasGroupRuleCustomization(groupDrafts.get(group))
			);
		})
		.map(toScopeGroupItem);

	const availableGroups = [...groupEntries.values()]
		.filter(({ group }) => !tabGroups.some((item) => item.id === `group:${group.id}`))
		.map(toScopeGroupItem);

	// 后台清空了覆盖时，仍保留有本地草稿的标签。
	const tabSubs = useMemo(() => {
		const result: Subscription[] = [];
		for (const s of allSubs) {
			if (
				scope === s.id ||
				hasRuleCustomization(s) ||
				addedSubIds.has(s.id) ||
				hasRuleCustomization(drafts.get(s))
			) {
				result.push(s);
			}
		}
		return result;
	}, [allSubs, addedSubIds, drafts, scope]);

	const availableSubs = useMemo(() => {
		const taken = new Set(tabSubs.map((s) => s.id));
		return allSubs.filter((s) => !taken.has(s.id));
	}, [allSubs, tabSubs]);

	function handleAddSub(id: string): void {
		setAddedSubIds((set) => {
			const next = new Set(set);
			next.add(id);
			return next;
		});
		handleScopeChange(id);
	}

	function handleAddGroup(scopeId: string): void {
		const groupId = scopeId.slice("group:".length);
		setAddedGroupIds((set) => {
			const next = new Set(set);
			next.add(groupId);
			return next;
		});
		handleScopeChange(scopeId);
	}

	function detachGroup(group: SubscriptionGroup): void {
		const scopeId = `group:${group.id}`;
		groupDrafts.discard(group);
		setAddedGroupIds((set) => {
			const next = new Set(set);
			next.delete(group.id);
			return next;
		});
		setScope((current) => (current === scopeId ? "__global" : current));
	}

	function handleRemoveGroup(scopeId: string): void {
		const groupId = scopeId.slice("group:".length);
		const entry = groupEntries.get(groupId);
		if (!entry) return;
		if (
			hasGroupRuleCustomization(entry.group.overrides) ||
			hasGroupRuleCustomization(groupDrafts.get(entry.group))
		) {
			removeGroupCustomization.reset();
			setPendingGroupRemoval(entry.group);
			return;
		}
		detachGroup(entry.group);
	}

	function confirmRemoveGroup(): void {
		if (!pendingGroupRemoval || removeGroupCustomization.isPending) return;
		if (hasGroupRuleCustomization(pendingGroupRemoval.overrides)) {
			removeGroupCustomization.mutate(pendingGroupRemoval);
		} else {
			detachGroup(pendingGroupRemoval);
			setPendingGroupRemoval(null);
		}
	}

	// 支持 `/rules?group=<groupId>` 深链跳转
	const groupParam = searchParams.get("group");
	useEffect(() => {
		if (!groupParam || !groups.byId.has(groupParam)) return;
		const entry = groupEntries.get(groupParam);
		if (!entry) return;
		setAddedGroupIds((set) => {
			const next = new Set(set);
			next.add(groupParam);
			return next;
		});
		setScope(`group:${groupParam}`);
		const nextSecs = groupRuleMeta(entry.members, sources).sections;
		if (nextSecs.length > 0 && !nextSecs.some((s) => s.id === section)) {
			setSection(nextSecs[0].id);
		}
		setSearchParams(
			(prev) => {
				prev.delete("group");
				return prev;
			},
			{ replace: true },
		);
	}, [groupParam, groups.byId, groupEntries, sources, section, setSearchParams]);

	// 把 sub 从 tab 栏摘除(仅客户端态:addedSubIds 移除 + scope 回退全局),不动 backend。
	function detachSub(sub: Subscription): void {
		const { id } = sub;
		drafts.discard(sub);
		setAddedSubIds((set) => {
			const next = new Set(set);
			next.delete(id);
			return next;
		});
		setScope((current) => (current === id ? "__global" : current));
	}

	function handleRemoveSub(id: string): void {
		const sub = allSubs.find((s) => s.id === id);
		if (!sub) return;
		if (hasRuleCustomization(sub) || hasRuleCustomization(drafts.get(sub))) {
			removeSubCustomization.reset();
			setPendingRemoval(sub);
			return;
		}
		detachSub(sub);
	}

	function confirmRemoveSub(): void {
		if (!pendingRemoval || removeSubCustomization.isPending) return;
		if (hasRuleCustomization(pendingRemoval)) {
			removeSubCustomization.mutate(pendingRemoval);
		} else {
			detachSub(pendingRemoval);
			setPendingRemoval(null);
		}
	}

	function sectionsFor(next: Scope): SectionMeta[] {
		if (next === "__global") return globalSectionsOf();
		if (next.startsWith("group:")) {
			const entry = groupEntries.get(next.slice("group:".length));
			return entry ? groupRuleMeta(entry.members, sources).sections : [];
		}
		const sub = allSubs.find((s) => s.id === next);
		return sub ? rulesOf(sub).sections : [];
	}

	function handleScopeChange(next: Scope): void {
		setScope(next);
		// 切过去的那边没有当前这一节(全局没有特别关注、拓展订阅没有直播阈值……)就回退到第一项。
		const nextSecs = sectionsFor(next);
		if (nextSecs.length > 0 && !nextSecs.some((s) => s.id === section)) {
			setSection(nextSecs[0].id);
		}
	}

	const isGlobal = scope === "__global";
	const focusedGroupEntry = scope.startsWith("group:")
		? groupEntries.get(scope.slice("group:".length))
		: undefined;
	const focusedSub =
		!isGlobal && !focusedGroupEntry ? allSubs.find((s) => s.id === scope) : undefined;
	const group = focusedSub?.subscriptionGroupId
		? groups.byId.get(focusedSub.subscriptionGroupId)
		: undefined;
	const focusedSource = sources?.find(
		(source) => source.key === focusedSub?.identity.sourceKey,
	)?.descriptor;
	const focusedPlatform = focusedSub ? platformOf(focusedSub) : undefined;
	const sections = sectionsFor(scope);
	// 拓展列表晚一步回来时,源报得出的那几种会从「最多」收窄成它真报的,当前这一节可能就没了 ——
	// 那一刻画第一节,别画一个侧栏里已经不在的节。
	const shownSection: SectionId =
		sections.length === 0 || sections.some((s) => s.id === section)
			? section
			: (sections[0] as SectionMeta).id;

	// 页签数字和侧栏标记只统计来源能显示的分类，并即时反映尚未保存的修改。
	function customizedSections(sub: Subscription) {
		const { scope: ruleScope, sections } = rulesOf(sub);
		const current = drafts.get(sub);
		const ids = new Set<SectionId>();
		for (const { id } of sections) {
			if (isSectionCustomized(current, id, personaList, ruleScope)) {
				ids.add(id);
			}
		}
		return ids;
	}
	const customizedIds = focusedGroupEntry
		? customizedGroupSections(focusedGroupEntry)
		: focusedSub
			? customizedSections(focusedSub)
			: undefined;

	if (!draft || !globalsQuery.data) {
		return <LoadingBlock label={tx("sourceUi.pages.Rules.label.3")} />;
	}

	return (
		<div className="bn-anim-page-in flex flex-col gap-4">
			{isGlobal ? (
				<GlobalDraftBinder
					defaults={draft.defaults}
					baseline={globalsQuery.data.defaults}
					templatesSeen={draft.templatesSeen}
					baselineTemplatesSeen={globalsQuery.data.templatesSeen}
					onSave={() => save.mutateAsync(draft)}
					onDiscard={() => {
						if (globalsQuery.data) setDraft(globalsQuery.data);
					}}
				/>
			) : null}
			<ScopeTabs
				scope={scope}
				onChange={handleScopeChange}
				tabSubs={tabSubs}
				availableSubs={availableSubs}
				onAddSub={handleAddSub}
				onRemoveSub={handleRemoveSub}
				tabGroups={tabGroups}
				availableGroups={availableGroups}
				onAddGroup={handleAddGroup}
				onRemoveGroup={handleRemoveGroup}
				overridesCountFor={(s) =>
					(s.id === scope && customizedIds ? customizedIds : customizedSections(s)).size
				}
				platformOf={(identity) => subscriptionPlatformOf(identity, sources)}
			/>

			<div className="grid min-w-0 grid-cols-1 gap-4 xl:grid-bn-rail">
				<SectionList
					sections={sections}
					current={shownSection}
					onPick={setSection}
					heading={
						isGlobal
							? tx("sourceUi.pages.Rules.heading.4")
							: focusedGroupEntry
								? focusedGroupEntry.group.name
								: tx("sourceUi.pages.Rules.heading.5", {
										value1: focusedSub ? displayName(focusedSub, platformOf(focusedSub)) : "",
									})
					}
					customizedIds={customizedIds}
				/>

				{/* 「默认文案有更新」的提示只对**全局**模板成立:per-UP 的模板是主人显式
				    覆盖出来的,缺字段就跟随全局,没有「他没见过这版默认」这回事。 */}
				<FieldUpdatesProvider value={isGlobal ? fieldUpdates : null}>
					<div className="min-w-0 space-y-4">
						{focusedGroupEntry ? (
							<GroupRulesEditor
								key={focusedGroupEntry.group.id}
								group={focusedGroupEntry.group}
								members={focusedGroupEntry.members}
								sources={sources}
								drafts={groupDrafts}
								defaults={globalsQuery.data.defaults}
								timezone={globalsQuery.data.timezone}
								factory={factory}
								presets={personaList}
								section={shownSection}
								jevConfigured={Boolean(draft.ai.jev.apiKey)}
								globalMemoryEnabled={Boolean(draft.ai.memory?.enabled)}
							/>
						) : !isGlobal && focusedSub ? (
							focusedSub.subscriptionGroupId && !group ? (
								groups.loading ? (
									<LoadingBlock label={tx("subs.list.loading")} />
								) : (
									<ErrorNote>{tx("subs.groups.missing")}</ErrorNote>
								)
							) : (
								<InheritanceNoteContext.Provider
									value={group ? tx("subs.groups.inherit", { name: group.name }) : undefined}
								>
									{group ? (
										<HintNote
											tone="neutral"
											className="flex flex-wrap items-center justify-between gap-2"
										>
											<span>{tx("subs.groups.inherit", { name: group.name })}</span>
											<Btn
												size="sm"
												variant="outline"
												onClick={() => handleAddGroup(`group:${group.id}`)}
											>
												{tx("subs.groups.editGroupRules")}
											</Btn>
										</HintNote>
									) : null}
									<SubscriptionRulesEditor
										key={focusedSub.id}
										sub={focusedSub}
										drafts={drafts}
										platform={focusedPlatform}
										defaults={memberDefaults(globalsQuery.data.defaults, group)}
										timezone={globalsQuery.data.timezone}
										factory={{
											...factory,
											...focusedSource?.postTemplates,
											...focusedSource?.liveTemplates,
										}}
										presets={personaList}
										section={shownSection}
										jevConfigured={Boolean(draft.ai.jev.apiKey)}
										globalMemoryEnabled={
											group?.overrides.ai?.memoryEnabled ?? Boolean(draft.ai.memory?.enabled)
										}
									/>
								</InheritanceNoteContext.Provider>
							)
						) : section === "filter" ? (
							<FilterSection
								value={draft.defaults.filters}
								onPatch={patchDraft}
								jevConfigured={Boolean(draft.ai.jev.apiKey)}
							/>
						) : section === "imageGroup" ? (
							<ImageGroupSection value={draft.defaults.imageGroup} onPatch={patchDraft} />
						) : section === "schedule" ? (
							<QuietHoursSection
								timezone={draft.timezone}
								value={draft.defaults.schedule.quietHours}
								onPatch={patchDraft}
							/>
						) : section === "live" ? (
							<LiveThresholdsSection
								programs={programs}
								superchat={draft.defaults.superchat}
								membership={draft.defaults.membership}
								schedule={draft.defaults.schedule}
								liveStart={draft.defaults.liveStart}
								liveStreaming={draft.defaults.liveStreaming}
								liveStreamingOn={draft.defaults.features.liveStreaming}
								onPatch={patchDraft}
							/>
						) : section === "summary" ? (
							<SummarySection
								templates={draft.defaults.templates}
								factory={factory}
								onPatch={patchDraft}
							/>
						) : section === "msg" ? (
							<LiveMsgSection
								templates={draft.defaults.templates}
								factory={factory}
								layout={draft.defaults.messageLayout.live}
								onPatch={patchDraft}
							/>
						) : section === "dynamicMsg" ? (
							<DynamicMsgSection
								templates={draft.defaults.templates}
								factory={factory}
								layout={draft.defaults.messageLayout.post}
								onPatch={patchDraft}
							/>
						) : section === "guard" ? (
							<GuardSection
								programs={programs}
								templates={draft.defaults.templates}
								factory={factory}
								onPatch={patchDraft}
							/>
						) : null}
					</div>
				</FieldUpdatesProvider>
			</div>

			{pendingRemoval && !hasRuleCustomization(pendingRemoval) ? (
				<ConfirmDialog
					title={tx("sourceUi.pages.up.UpDialog.title.35")}
					message={tx("sourceUi.pages.up.UpDialog.message.36")}
					confirmLabel={tx("sourceUi.pages.up.UpDialog.confirmLabel.37")}
					cancelLabel={tx("sourceUi.pages.up.UpDialog.cancelLabel.38")}
					danger
					onConfirm={confirmRemoveSub}
					onCancel={() => setPendingRemoval(null)}
				/>
			) : pendingRemoval ? (
				<ConfirmDialog
					title={tx("sourceUi.pages.Rules.title.6")}
					message={
						<>
							{tx("sourceUi.pages.Rules.message.7")}
							<b className="text-bn-text-primary">
								{displayName(pendingRemoval, platformOf(pendingRemoval))}
							</b>
							{tx("sourceUi.pages.Rules.message.8")}
							{supportsSpecialViewers(platformOf(pendingRemoval).features)
								? tx("sourceUi.pages.Rules.message.9")
								: ""}
							{tx("sourceUi.pages.Rules.message.10")}
							{removeSubCustomization.error ? (
								<ErrorNote>{removeSubCustomization.error.message}</ErrorNote>
							) : null}
						</>
					}
					confirmLabel={tx("cards.remove.confirm")}
					cancelLabel={tx("subs.new.cancel")}
					danger
					onConfirm={confirmRemoveSub}
					onCancel={() => {
						if (!removeSubCustomization.isPending) setPendingRemoval(null);
					}}
				/>
			) : pendingGroupRemoval ? (
				<ConfirmDialog
					title={tx("sourceUi.pages.Rules.title.6")}
					message={
						<>
							{tx("subs.groups.scopeRemoveMessage", { name: pendingGroupRemoval.name })}
							{removeGroupCustomization.error ? (
								<ErrorNote>{removeGroupCustomization.error.message}</ErrorNote>
							) : null}
						</>
					}
					confirmLabel={tx("cards.remove.confirm")}
					cancelLabel={tx("subs.new.cancel")}
					danger
					onConfirm={confirmRemoveGroup}
					onCancel={() => {
						if (!removeGroupCustomization.isPending) setPendingGroupRemoval(null);
					}}
				/>
			) : null}
		</div>
	);
}
