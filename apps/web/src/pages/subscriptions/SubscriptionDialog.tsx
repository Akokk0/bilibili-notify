import type {
	CapabilitySupport,
	ConnectionCapabilitiesMap,
	SubscriptionCreateRequest,
} from "@bilibili-notify/contract";
import { creatorAccountLabel } from "@bilibili-notify/contract";
import {
	CHANGE_KEYS,
	type ChangeKey,
	PROFILE_CHANGE_KEYS,
	LIVE_CHANGE_KEYS,
} from "@bilibili-notify/internal/features";
import { formatCount } from "@bilibili-notify/internal/format";
import { DEFAULT_LIVE_START } from "@bilibili-notify/internal/live-monitor";
import { isPrivateTarget } from "@bilibili-notify/internal/push-target";
import {
	AddButton,
	Avatar,
	Btn,
	ConfirmDialog,
	EmptyNote,
	HintNote,
	Icon,
	IconButton,
	MenuItem,
	ModalShell,
	Pill,
	Toggle,
} from "@bilibili-notify/ui";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { TInput } from "../../components/forms";
import { DescriptorIcon } from "../../components/platform-meta";
import { TargetLabel, targetDisplay } from "../../components/target-display";
import { i18n, useT } from "../../i18n";
import {
	type Connection,
	DEFAULT_FEATURE_FLAGS,
	EXTRA_KEYS,
	type ExtraKey,
	FEATURE_KEYS,
	type FeatureFlagValues,
	type FeatureKey,
	PUSH_EXTRAS,
	type PushTarget,
	platformOfTarget,
	type Subscription,
	type SubscriptionTag,
	subscriptionIdentityOf,
} from "../../types/domain";
import type { LiveStartSettings } from "../../types/globals";
import {
	displayName,
	targetsById as makeTargetsById,
	profileAvatarUrl,
	routingAlignedToFeatures,
	shouldSendAtAll,
	subscriptionColor,
} from "./helpers";
import {
	extraLabelOf,
	featureLabelOf,
	type SubscriptionPlatform,
	visibleFeaturesOf,
} from "./subscription-source";
import { resolveTagNames } from "./tag-edit";
import { TagEditDialog } from "./TagEditDialog";

type FeatureSelection = FeatureKey | readonly ChangeKey[];
type FeatureGroup = {
	label: string;
	keys: ReadonlyArray<{ key: FeatureKey; sub?: string }>;
};

/** 周期「正在直播」那一行的小字:平台中立,B 站与拓展订阅共用。 */
const liveStreamingSubOf = () => i18n.t("sourceUi.pages.up.UpDialog.text.1");

const featureGroupsOf = (): ReadonlyArray<FeatureGroup> => [
	{
		label: i18n.t("sources.alerts.common"),
		keys: [{ key: "post" }, { key: "liveStart" }, { key: "liveStreaming" }, { key: "liveEnd" }],
	},
	{
		label: i18n.t("sources.alerts.interactions"),
		keys: [{ key: "membership" }, { key: "superchat" }],
	},
	{
		label: i18n.t("sourceUi.pages.up.UpDialog.label.7"),
		keys: [{ key: "viewerChat" }, { key: "viewerEnter" }],
	},
];

/**
 * 挂在某把主特性那一行下面的附加项(ADR-0016:四把键一视同仁)。@全体 与下播的词云 /
 * 总结从这里起走同一段代码 —— 表由注册表自己说了算,加一把键不用回这个文件补分支。
 *
 * 三层:全局默认 + per-UP 覆盖 `overrides.features.extras.X`(两层合起来就是
 * {@link effExtra})+ per-target 三态表 `extraTargets.X[targetId]`。「key ⊆ 主特性目标」由后端
 * schema 强制,所以主特性没给这个目标时这儿的开关一律禁用。
 *
 * 这个函数也是「关掉某把主特性的路由时,跟着作废哪几把覆写」的依据。
 */
function extrasUnder(feature: FeatureKey): ExtraKey[] {
	return EXTRA_KEYS.filter((k) => PUSH_EXTRAS[k].feature === feature);
}

function featureGroupsFor(
	platform: SubscriptionPlatform,
	visible: readonly FeatureKey[],
): ReadonlyArray<FeatureGroup> {
	return featureGroupsOf()
		.map((g) => ({
			label: g.label,
			keys: g.keys
				.filter(({ key }) => visible.includes(key))
				.map(({ key }) => ({
					key,
					sub: platform.featureHints?.[key]?.trim()
						? platform.featureHints[key]
						: key === "membership"
							? (platform.membershipPrograms ?? [])
									.flatMap((p) =>
										Array.isArray(p.tiers)
											? [...p.tiers].sort((a, b) => a.rank - b.rank).map((t) => t.name)
											: [],
									)
									.join(" / ")
							: key === "liveEnd"
								? [
										i18n.t("sources.featureHints.liveEnd"),
										...extrasUnder(key)
											.filter((k) => platform.supportedExtras.includes(k))
											.map((k) => extraLabelOf(k)),
									].join(" / ")
								: extensionFeatureSubsOf()[key],
				})),
		}))
		.filter((g) => g.keys.length > 0);
}
const extensionFeatureSubsOf = (): Partial<Record<FeatureKey, string>> => ({
	post: i18n.t("sources.featureHints.post"),
	superchat: i18n.t("sources.featureHints.superchat"),
	liveStart: i18n.t("sourceUi.pages.up.UpDialog.sub.3"),
	liveStreaming: liveStreamingSubOf(),
});

/**
 * 每把附加项在面板上的一句说明。注册表里只放领域事实(挂哪、叫什么、默认值),界面措辞
 * 留在界面这一层;缺了也不炸 —— 新加的键先走兜底那句,补文案是另一回事。
 */
const extraHintsOf = (): Partial<Record<ExtraKey, string>> => ({
	atAllPost: i18n.t("sourceUi.pages.up.UpDialog.atAllPost.10"),
	atAllLiveStart: i18n.t("sourceUi.pages.up.UpDialog.atAllLiveStart.11"),
	wordcloud: i18n.t("sourceUi.pages.up.UpDialog.wordcloud.12"),
	liveSummary: i18n.t("sourceUi.pages.up.UpDialog.wordcloud.12"),
});

/** 特性在弹层上叫什么 —— 拓展订阅的「动态」按平台的叫法走(`postNoun`)。 */
type FeatureLabelOf = (k: FeatureKey) => string;

function extraHint(k: ExtraKey, labelOf: FeatureLabelOf): string {
	return (
		extraHintsOf()[k] ??
		i18n.t("sourceUi.pages.up.UpDialog.extraHint.13", { value1: labelOf(PUSH_EXTRAS[k].feature) })
	);
}

/** 主特性关着时的 tooltip —— 说清楚「先开哪个」,而不是干巴巴一句「不可用」。 */
function extraOffHint(k: ExtraKey, labelOf: FeatureLabelOf): string {
	return i18n.t("sourceUi.pages.up.UpDialog.extraOffHint.14", {
		value1: labelOf(PUSH_EXTRAS[k].feature),
	});
}

export interface SubscriptionDialogProps {
	sub: Subscription | null;
	targets: PushTarget[];
	/**
	 * 连接表 —— 目标的平台取自它挂着的连接(目标自己不带平台)。`undefined` = 连接列表还没回来:
	 * 平台未知但不下结论(@全体 不置灰);与「回来了却找不到这条连接」是两回事。
	 */
	connections: readonly Connection[] | undefined;
	/**
	 * 连接能力表(`GET /api/connections/capabilities`)—— @全体 开关读目标所挂连接的 `atAll` 能力。
	 * `undefined` = 还没回来:不下结论,开关照已存的值显示、可点。表里没这条连接也是「还不知道」,
	 * 同样可点(服务端对「还不知道」照发)。
	 */
	capabilities?: ConnectionCapabilitiesMap;
	/**
	 * "edit"   — 现行行为:已有的 Subscription, 改 draft 后 onSave 触发 PATCH-like upsert。
	 * "create" — 新建模式:sub 是父组件构造的草稿(还没落盘),onSave 触发 POST。
	 *           按钮区:"移除订阅" 隐藏(还没创建);"保存配置" 即使 draft 未改也可点(因
	 *           为草稿本身就是「待提交的修改」);"取消" 关闭即丢弃,不调任何 API。
	 */
	mode?: "create" | "edit";
	/**
	 * 打开时滚到哪一节。`"targets"` = 推送目标 —— 无目标小卡上的「去配置」经 `/subs?open=`
	 * 跳过来时用;缺省从头开始。
	 */
	focusSection?: "targets";
	onClose: () => void;
	onSave: (next: Subscription) => void;
	onDelete: () => void;
	saving: boolean;
	/** 新建草稿另拿的候选资料。它只用于预览与随 POST 提交,不冒充服务端回来的资料缓存。 */
	createProfile?: NonNullable<SubscriptionCreateRequest["cachedProfile"]>;
	/** Current source descriptor projection, including declared features and extras. */
	platform: SubscriptionPlatform;
	/**
	 * 标签表(ADR-0034):「基础 → 标签」那一行按 id 查名字,点开的挑标签弹框也吃它。`undefined` = 还没读到
	 * (此时弹框不许新建);不给等同没读到。
	 */
	tags?: ReadonlyArray<SubscriptionTag>;
	/**
	 * 全局特性开关(`globals.defaults.features`):订阅没覆盖的那几把继承它。不给 = 出厂值。面板没有全局特性开关的
	 * 界面,所以通常就是出厂值;唯独旧的「周期间隔大于 0」迁成了全局的 `features.liveStreaming = true`
	 * (直播拆键,⑬d)—— 继承着它的订阅得显示成开、也得能关,基线就得是真正的全局值。
	 */
	globalFeatures?: FeatureFlagValues;
	/**
	 * 全局开播设置(`globals.defaults.liveStart`):订阅没覆盖的那一格继承它。不给 = 出厂值。
	 */
	globalLiveStart?: LiveStartSettings;
}

/**
 * Read sub's effective feature flag (override or inherit-default).
 */
/**
 * P2:稳定序列化(递归按 key 排序、跳过 undefined)。dirty 此前用裸
 * JSON.stringify 比较,对 key 序 / undefined 敏感 → 仅字段顺序不同即误判
 * dirty,关闭时假阳弹"丢弃未保存?"。与 subscription 包同策略。
 */
export function stableStr(value: unknown): string {
	if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
	if (Array.isArray(value)) return `[${value.map(stableStr).join(",")}]`;
	const obj = value as Record<string, unknown>;
	const keys = Object.keys(obj)
		.filter((k) => obj[k] !== undefined)
		.sort();
	return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStr(obj[k])}`).join(",")}}`;
}

function effFeature(sub: Subscription, k: FeatureKey, base: FeatureFlagValues): boolean {
	return sub.overrides.features?.[k] ?? base[k];
}

/** 附加项的生效值:per-UP 覆盖 ?? 全局默认。 */
function effExtra(sub: Subscription, k: ExtraKey, base: FeatureFlagValues): boolean {
	return sub.overrides.features?.extras?.[k] ?? base.extras[k];
}

type FeaturesOverride = NonNullable<Subscription["overrides"]["features"]>;

/**
 * 把 features 覆盖收拾干净:附加项小对象空了就去掉,整个对象空了就是 undefined ——
 * 与默认值相同的开关不落 override,schema 里不留壳。
 */
function compactFeatures(f: FeaturesOverride): FeaturesOverride | undefined {
	const { extras, ...flags } = f;
	const kept = extras && Object.keys(extras).length > 0 ? extras : undefined;
	const out: FeaturesOverride = kept ? { ...flags, extras: kept } : flags;
	return Object.keys(out).length > 0 ? out : undefined;
}

/** 总开关只批量切换来源支持的提醒项。记忆与实际推送分开，另一组的选择保持原样。 */
function changeGroupSelection(
	items: readonly ChangeKey[],
	on: boolean,
	paused: readonly ChangeKey[] | undefined,
	selected: (key: ChangeKey) => boolean,
) {
	const restore = items.filter((key) => paused?.includes(key));
	const remember = CHANGE_KEYS.filter((key) =>
		items.includes(key) ? !on && selected(key) : paused?.includes(key),
	);
	return { keys: on && restore.length ? restore : items, remember };
}

function withPausedChanges(
	sub: Subscription,
	keys: ChangeKey[] | undefined,
	targetId?: string,
): Subscription {
	const paused = { ...sub.pausedChanges };
	if (targetId === undefined) {
		if (keys?.length) paused.defaults = keys;
		else delete paused.defaults;
	} else {
		const targets = { ...paused.targets };
		// 逐项关完后用空选择保留绑定。再次开启时没有要恢复的子项，按首次开启全选。
		if (keys && (keys.length || !FEATURE_KEYS.some((k) => sub.routing[k].includes(targetId))))
			targets[targetId] = keys;
		else delete targets[targetId];
		if (Object.keys(targets).length) paused.targets = targets;
		else delete paused.targets;
	}
	return { ...sub, pausedChanges: Object.keys(paused).length ? paused : undefined };
}

/**
 * 路由不全或单独指定了附加项都属于自定义。显式关闭同样是覆盖。
 * 没有关联任何内容的自定义目标由 pausedChanges.targets 保留。
 */
export function inferCustomSet(sub: Subscription | null, targets: PushTarget[]): Set<string> {
	if (!sub) return new Set();
	const out = new Set<string>();
	for (const t of targets) {
		if (sub.independentTargets?.includes(t.id) || sub.pausedChanges?.targets?.[t.id]) {
			out.add(t.id);
			continue;
		}
		const referenced = FEATURE_KEYS.some((k) => sub.routing[k].includes(t.id));
		if (!referenced) continue;
		const incomplete = FEATURE_KEYS.some((k) => !sub.routing[k].includes(t.id));
		if (incomplete || EXTRA_KEYS.some((k) => Object.hasOwn(sub.extraTargets[k], t.id)))
			out.add(t.id);
	}
	return out;
}

function targetMode(sub: Subscription, id: string, independent: boolean): Subscription {
	const ids = new Set(sub.independentTargets);
	if (independent) ids.add(id);
	else if (!ids.delete(id)) return sub;
	return { ...sub, independentTargets: [...ids] };
}

export function detachTargetFromDraft(d: Subscription, targetId: string): Subscription {
	const routing = { ...d.routing };
	for (const k of FEATURE_KEYS) {
		routing[k] = routing[k].filter((id) => id !== targetId);
	}
	let extraTargets = d.extraTargets;
	for (const k of EXTRA_KEYS) {
		if (targetId in extraTargets[k]) {
			const { [targetId]: _gone, ...rest } = extraTargets[k];
			extraTargets = { ...extraTargets, [k]: rest };
		}
	}
	return withPausedChanges(
		targetMode({ ...d, routing, extraTargets }, targetId, false),
		undefined,
		targetId,
	);
}

function targetSelected(sub: Subscription, id: string, key: FeatureKey, base: FeatureFlagValues) {
	return (
		sub.routing[key].includes(id) &&
		(sub.independentTargets?.includes(id) || effFeature(sub, key, base))
	);
}

// 旧版定制只能从默认里减项。第一次编辑时按实际收得到的内容起步，避免顺带打开别的提醒。
function setMemberRoute(
	previous: Subscription,
	targetId: string,
	k: FeatureSelection,
	on: boolean,
	globalFeatures: FeatureFlagValues,
): Subscription {
	const d = targetMode(previous, targetId, true);
	const selected = (key: FeatureKey) => targetSelected(previous, targetId, key, globalFeatures);
	const paused = d.pausedChanges?.targets?.[targetId];
	const { keys, remember } =
		typeof k === "string"
			? { keys: [k], remember: paused ?? [] }
			: changeGroupSelection(k, on, paused, selected);
	const routing = { ...d.routing };
	let extraTargets = d.extraTargets;
	for (const key of FEATURE_KEYS) {
		const list = routing[key];
		if (keys.some((item) => item === key) ? on : selected(key)) {
			if (!list.includes(targetId)) routing[key] = [...list, targetId];
			continue;
		}
		routing[key] = list.filter((id) => id !== targetId);
		for (const ek of extrasUnder(key)) {
			if (!(targetId in extraTargets[ek])) continue;
			const { [targetId]: _gone, ...rest } = extraTargets[ek];
			extraTargets = { ...extraTargets, [ek]: rest };
		}
	}
	return withPausedChanges({ ...d, routing, extraTargets }, remember, targetId);
}

function setMemberExtra(
	d: Subscription,
	targetId: string,
	extraKey: ExtraKey,
	explicit: boolean | undefined,
): Subscription {
	const feature = PUSH_EXTRAS[extraKey].feature;
	if (explicit !== undefined && !d.routing[feature].includes(targetId)) return d;
	const map = d.extraTargets[extraKey];
	if (explicit === undefined) {
		if (!(targetId in map)) return d;
		const { [targetId]: _gone, ...rest } = map;
		return { ...d, extraTargets: { ...d.extraTargets, [extraKey]: rest } };
	}
	return {
		...d,
		extraTargets: { ...d.extraTargets, [extraKey]: { ...map, [targetId]: explicit } },
	};
}

export function setMemberMode(
	d: Subscription,
	targetId: string,
	toCustom: boolean,
	globalFeatures: FeatureFlagValues,
): Subscription {
	let extraTargets = d.extraTargets;
	const clearExtras = (feature: FeatureKey): void => {
		for (const ek of extrasUnder(feature)) {
			if (!(targetId in extraTargets[ek])) continue;
			const { [targetId]: _gone, ...rest } = extraTargets[ek];
			extraTargets = { ...extraTargets, [ek]: rest };
		}
	};
	if (toCustom) {
		const routing = routingAlignedToFeatures(d, targetId, globalFeatures);
		// 对齐时若把 target 移出某把主特性,它名下附加项的显式覆写一并作废。
		for (const k of FEATURE_KEYS) {
			if (!routing[k].includes(targetId)) clearExtras(k);
		}
		return withPausedChanges(
			targetMode({ ...d, routing, extraTargets }, targetId, true),
			[],
			targetId,
		);
	}
	let routing = d.routing;
	for (const k of FEATURE_KEYS) {
		if (!routing[k].includes(targetId)) {
			routing = { ...routing, [k]: [...routing[k], targetId] };
		}
	}
	// 切回 follow:per-target 的附加项显式覆写清掉,回归「跟订阅默认走」。
	for (const k of FEATURE_KEYS) clearExtras(k);
	return withPausedChanges(
		targetMode({ ...d, routing, extraTargets }, targetId, false),
		undefined,
		targetId,
	);
}

export function setMemberFeature(
	d: Subscription,
	k: FeatureSelection,
	on: boolean,
	globalFeatures: FeatureFlagValues,
): Subscription {
	if (typeof k !== "string") {
		// 独立开关没有子项需要记忆，目标则要保留暂停记录，避免唯一一条路由关闭后丢失关联。
		const { keys, remember } = changeGroupSelection(
			k,
			on,
			d.pausedChanges?.defaults,
			(key) => k.length > 1 && effFeature(d, key, globalFeatures),
		);
		const next = keys.reduce((sub, key) => setMemberFeature(sub, key, on, globalFeatures), d);
		return withPausedChanges(next, remember);
	}
	const { [k]: _drop, ...rest } = d.overrides.features ?? {};
	const next: FeaturesOverride = on === globalFeatures[k] ? rest : { ...rest, [k]: on };
	return { ...d, overrides: { ...d.overrides, features: compactFeatures(next) } };
}

export function setMemberExtraFeature(
	d: Subscription,
	k: ExtraKey,
	on: boolean,
	globalFeatures: FeatureFlagValues,
): Subscription {
	const cur = d.overrides.features ?? {};
	const { [k]: _drop, ...extras } = cur.extras ?? {};
	const nextExtras = on === globalFeatures.extras[k] ? extras : { ...extras, [k]: on };
	return {
		...d,
		overrides: {
			...d.overrides,
			features: compactFeatures({ ...cur, extras: nextExtras }),
		},
	};
}

export function setMemberRestrictedLiveFilter(
	d: Subscription,
	on: boolean,
	globalLiveStart: LiveStartSettings,
): Subscription {
	const { isRestrictedLiveFilterEnabled: _drop, ...rest } = d.overrides.liveStart ?? {};
	const next =
		on === globalLiveStart.isRestrictedLiveFilterEnabled
			? rest
			: { ...rest, isRestrictedLiveFilterEnabled: on };
	return {
		...d,
		overrides: {
			...d.overrides,
			...(Object.keys(next).length > 0 ? { liveStart: next } : { liveStart: undefined }),
		},
	};
}

export function SubscriptionDialog({
	sub,
	targets,
	connections,
	capabilities,
	mode = "edit",
	onClose,
	onSave,
	onDelete,
	saving,
	createProfile,
	focusSection,
	platform,
	tags,
	globalFeatures = DEFAULT_FEATURE_FLAGS,
	globalLiveStart = DEFAULT_LIVE_START,
}: SubscriptionDialogProps) {
	const tx = useT();
	const [draft, setDraft] = useState<Subscription | null>(sub);
	const [customSet, setCustomSet] = useState<Set<string>>(() => inferCustomSet(sub, targets));
	// Targets the user attached during this dialog session — kept separately
	// from routing so a freshly-attached follow target still shows up even
	// while the user is mid-toggling the master feature switches (which is
	// when its routing entries can transiently be empty).
	const [sessionAttached, setSessionAttached] = useState<Set<string>>(new Set());
	const [showPicker, setShowPicker] = useState(false);
	// dirty 关闭时弹自定义「丢弃确认」对话框,替代浏览器原生 window.confirm。
	const [confirmingDiscard, setConfirmingDiscard] = useState(false);
	// 挑标签的弹框开着(叠在本弹窗上)。
	const [editingTags, setEditingTags] = useState(false);

	useEffect(() => {
		setDraft(sub);
		setCustomSet(inferCustomSet(sub, targets));
		setSessionAttached(new Set());
		setShowPicker(false);
		setConfirmingDiscard(false);
	}, [sub, targets]);

	const targetsByIdMap = useMemo(() => makeTargetsById(targets), [targets]);

	const attachedIds = useMemo(() => {
		const ids = new Set([...sessionAttached, ...customSet]);
		if (draft) {
			for (const k of FEATURE_KEYS) for (const id of draft.routing[k]) ids.add(id);
			for (const id of Object.keys(draft.pausedChanges?.targets ?? {})) ids.add(id);
		}
		return ids;
	}, [draft, sessionAttached, customSet]);

	const attachedTargets = useMemo(
		() => targets.filter((t) => attachedIds.has(t.id)),
		[targets, attachedIds],
	);
	const unattachedTargets = useMemo(
		() => targets.filter((t) => !attachedIds.has(t.id)),
		[targets, attachedIds],
	);

	// 「去配置」跳过来时滚到推送目标一节;别的打开方式从头开始。
	const targetsSectionRef = useRef<HTMLElement>(null);
	useEffect(() => {
		if (focusSection !== "targets") return;
		targetsSectionRef.current?.scrollIntoView({ block: "start", behavior: "smooth" });
	}, [focusSection]);

	if (!draft) return null;

	const color = subscriptionColor(draft, platform);
	const identity = subscriptionIdentityOf(draft);
	const ext = platform;
	const previewName = createProfile?.name.trim() ? createProfile.name : displayName(draft, ext);
	const followers = createProfile?.followers ?? draft.cachedProfile?.followers;
	const accountLabel = creatorAccountLabel(
		identity,
		ext,
		createProfile?.displayId ?? draft.cachedProfile?.displayId,
	);
	const visibleFeatures = visibleFeaturesOf(draft, ext);
	const labelOf: FeatureLabelOf = (k) => featureLabelOf(k, ext);
	const tagNames = resolveTagNames(draft.tagIds, tags ?? []);
	const featureGroups = featureGroupsFor(ext, visibleFeatures);
	const extrasFor = (feature: FeatureKey): ExtraKey[] =>
		extrasUnder(feature).filter((k) => ext.supportedExtras.includes(k));
	// create 模式下 draft 本身就是「待提交」,无论用户改没改字段都视为 dirty——保存按钮
	// 始终可点 + 关闭时一律走丢弃确认。
	const dirty = mode === "create" || (sub ? stableStr(sub) !== stableStr(draft) : false);

	function requestClose(): void {
		// 确认弹窗 / 挑标签弹框已开 → 交给它处理(ESC / 点遮罩),避免本函数重复触发
		// (ModalShell 的 ESC 挂在 window 上,叠着的两层会同时收到)。
		if (confirmingDiscard || editingTags) return;
		if (dirty) {
			setConfirmingDiscard(true);
			return;
		}
		onClose();
	}

	function setEnabled(on: boolean): void {
		setDraft((d) => (d ? { ...d, enabled: on } : d));
	}

	function setNotes(value: string): void {
		setDraft((d) => (d ? { ...d, notes: value || undefined } : d));
	}

	function setTagIds(next: string[]): void {
		setDraft((d) => (d ? { ...d, tagIds: next } : d));
	}

	/** 只改订阅默认，单独定制的目标保留自己的选择。 */
	function setFeatureEnabled(k: FeatureSelection, on: boolean): void {
		setDraft((d) => (d ? setMemberFeature(d, k, on, globalFeatures) : d));
	}

	/** 不推送受限直播:写 `overrides.liveStart.isRestrictedLiveFilterEnabled`,与全局相同就删覆盖。 */
	function setRestrictedLiveFilter(on: boolean): void {
		setDraft((d) => (d ? setMemberRestrictedLiveFilter(d, on, globalLiveStart) : d));
	}

	/**
	 * 附加项的 per-UP 值(@全体 / 词云 / AI 总结):只写 `overrides.features.extras.<k>`
	 * 那一个键,与全局默认相同就不落。它们没有自己的路由,跟着各自的主特性走。
	 */
	function setExtraEnabled(k: ExtraKey, on: boolean): void {
		setDraft((d) => (d ? setMemberExtraFeature(d, k, on, globalFeatures) : d));
	}

	/**
	 * 跟随订阅项的目标默认加入所有路由。这样关掉某项再打开时，目标仍能收到推送。
	 *
	 * 不再按 effFeature 过滤添加:routing 是「per-target 收哪些 feature」的意图表达,
	 * 跟 features 总开关解耦,新加 target 默认意图就是「全部都收」。
	 */
	function attachTarget(targetId: string): void {
		setDraft((d) => {
			if (!d) return d;
			let routing = d.routing;
			for (const k of FEATURE_KEYS) {
				if (!routing[k].includes(targetId)) {
					routing = { ...routing, [k]: [...routing[k], targetId] };
				}
			}
			return { ...d, routing };
		});
		setSessionAttached((prev) => {
			if (prev.has(targetId)) return prev;
			const next = new Set(prev);
			next.add(targetId);
			return next;
		});
	}

	/**
	 * Remove a target completely: clear all routing entries and any local
	 * mode/attachment bookkeeping. The user can re-attach via the picker.
	 */
	function detachTarget(targetId: string): void {
		setDraft((d) => {
			if (!d) return d;
			return detachTargetFromDraft(d, targetId);
		});
		setCustomSet((prev) => {
			if (!prev.has(targetId)) return prev;
			const next = new Set(prev);
			next.delete(targetId);
			return next;
		});
		setSessionAttached((prev) => {
			if (!prev.has(targetId)) return prev;
			const next = new Set(prev);
			next.delete(targetId);
			return next;
		});
	}

	/**
	 * Toggle one feature on a single target. Only ever invoked in custom mode
	 * (the UI does not show the per-feature toggles in follow mode).
	 *
	 * Side effect:关掉某把主特性时,同步把该 target 从它名下附加项的三态表里删掉
	 * ——schema 强制「附加项的 key ⊆ 主特性目标」,留着会 parse 失败。
	 */
	function toggleRouteForTarget(targetId: string, k: FeatureSelection, on: boolean): void {
		setDraft((d) => (d ? setMemberRoute(d, targetId, k, on, globalFeatures) : d));
	}

	/**
	 * 某个目标上某把附加项的显式覆写(写 extraTargets.X Map)。主特性没给这个目标时不允许写 ——
	 * 后端 schema 那条「key ⊆ routing[主特性]」本来就不收。
	 * `explicit === undefined` 表示重置回跟随(删 Map key)。
	 */
	function setExtraExplicit(
		targetId: string,
		extraKey: ExtraKey,
		explicit: boolean | undefined,
	): void {
		setDraft((d) => (d ? setMemberExtra(d, targetId, extraKey, explicit) : d));
	}

	/**
	 * Flip a target between follow and custom mode.
	 * - To custom: routing 对齐订阅项生效特性(routingAlignedToFeatures)——「从跟随
	 *   订阅项现状起步」再由用户在矩阵里微调,避免默认全开。
	 * - To follow: 把 target 加回所有主特性的 routing，
	 *   per-target 的附加项显式覆写一并清掉,回归「跟订阅默认走」。
	 */
	function switchTargetMode(targetId: string, toCustom: boolean): void {
		setCustomSet((prev) => {
			const next = new Set(prev);
			if (toCustom) next.add(targetId);
			else next.delete(targetId);
			return next;
		});
		setDraft((d) => (d ? setMemberMode(d, targetId, toCustom, globalFeatures) : d));
	}

	function removeStaleId(id: string): void {
		setDraft((d) => {
			if (!d) return d;
			return detachTargetFromDraft(d, id);
		});
	}

	const staleIds = [...attachedIds].filter((id) => !targetsByIdMap.has(id));

	return (
		<ModalShell
			onCancel={requestClose}
			width={560}
			bodyClassName="flex flex-col overflow-hidden"
			customSections
		>
			{/* Cover header */}
			<div
				data-bn="modal-header"
				className="relative shrink-0 px-4 py-3 sm:h-35 sm:px-5 sm:pb-4 sm:pt-4"
				style={{
					background: `linear-gradient(135deg, ${color}, color-mix(in srgb, ${color} 67%, transparent))`,
				}}
			>
				<IconButton
					icon={<Icon.close size={14} />}
					modalClose
					label={tx("subs.new.close")}
					onClick={requestClose}
					size="lg"
					shape="pill"
					surface="scrim"
					className="absolute right-3 top-3 sm:right-3.5 sm:top-3.5"
				/>
				<div className="flex min-w-0 items-center gap-3 pr-10 sm:absolute sm:inset-x-5 sm:-bottom-7 sm:items-end sm:pr-0">
					<Avatar
						name={previewName}
						color={color}
						size={64}
						url={createProfile?.avatarUrl ?? profileAvatarUrl(draft.cachedProfile)}
						ring
					/>
					<div className="min-w-0 flex-1 sm:pb-2">
						<div
							className="flex min-w-0 items-center gap-1.5 text-bn-on-solid"
							style={{ filter: "drop-shadow(0 1px 2px rgb(0 0 0 / 45%))" }}
						>
							{ext.showBadge ? (
								<DescriptorIcon
									descriptor={{
										icon: ext.icon,
										color: ext.color ?? "var(--color-bn-inactive)",
										shortLabel: ext.shortLabel ?? ext.label,
									}}
									label={ext.label}
									fallbackIcon="globe"
									inheritColor
								/>
							) : null}
							<div className="truncate text-bn-md font-bold" title={previewName}>
								{previewName}
							</div>
						</div>
						<div className="mt-0.5 flex min-w-0 items-center gap-1.5 text-bn-xs font-semibold text-bn-on-solid/90 drop-shadow-[0_1px_2px_rgb(0_0_0/45%)] sm:text-bn-text-secondary sm:drop-shadow-none">
							<span className="min-w-0 flex-1 truncate tabular-nums" title={accountLabel}>
								{accountLabel}
							</span>
							{followers != null ? (
								<span className="shrink-0 whitespace-nowrap tabular-nums">
									{tx("sourceUi.pages.up.UpDialog.UpDialog.15", { count: formatCount(followers) })}
								</span>
							) : null}
						</div>
					</div>
				</div>
			</div>

			{/* Body */}
			<div
				data-bn="modal-body"
				className="min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-y-contain px-4 pb-5 pt-4 sm:px-5 sm:pt-10"
			>
				{/* 基础 */}
				<section>
					<SectionHeader label={tx("sourceUi.pages.up.UpDialog.label.16")} />
					<div className="overflow-hidden rounded-lg border border-bn-border bg-bn-surface">
						<BasicRow
							label={tx("sourceUi.pages.up.UpCardMenu.label.3")}
							sub={tx("sourceUi.pages.up.UpDialog.sub.17")}
						>
							<Toggle value={draft.enabled} onChange={setEnabled} size="sm" />
						</BasicRow>
						<BasicRow label={tx("subs.tags.title")}>
							<div className="flex min-w-0 items-center justify-end gap-2">
								<div className="flex min-w-0 flex-wrap justify-end gap-1">
									{tagNames.length === 0 ? (
										<span className="text-bn-xs text-bn-text-secondary">
											{tx("subs.tags.untagged")}
										</span>
									) : (
										tagNames.map((name) => (
											<Pill key={name} size="sm" subtle color="var(--color-bn-inactive)">
												{name}
											</Pill>
										))
									)}
								</div>
								<Btn
									variant="outline"
									size="sm"
									aria-label={tx("sourceUi.pages.up.UpCardMenu.label.5")}
									onClick={() => setEditingTags(true)}
								>
									{tx("sourceUi.pages.up.UpDialog.UpDialog.18")}
								</Btn>
							</div>
						</BasicRow>
						<BasicRow label={tx("sourceUi.pages.up.UpDialog.label.19")}>
							<TInput
								ariaLabel={tx("sourceUi.pages.up.UpDialog.label.19")}
								width={160}
								value={draft.notes ?? ""}
								onChange={setNotes}
							/>
						</BasicRow>
					</div>
				</section>

				{/* 订阅项总开关 */}
				<section>
					<SectionHeader label={tx("sourceUi.pages.up.UpDialog.label.20")} />
					<p className="mb-2 text-bn-xs text-bn-text-secondary">
						{tx("sourceUi.pages.up.UpDialog.UpDialog.21")}
					</p>
					<SubscriptionFeatureSwitches
						sub={draft}
						platform={ext}
						globalFeatures={globalFeatures}
						globalLiveStart={globalLiveStart}
						onToggleFeature={setFeatureEnabled}
						onToggleExtra={setExtraEnabled}
						onToggleRestrictedLive={setRestrictedLiveFilter}
					/>
				</section>

				{/* 推送目标 */}
				<section ref={targetsSectionRef}>
					<SectionHeader label={tx("stats.push.target")} />
					{targets.length === 0 ? (
						<EmptyNote size="sm">{tx("sourceUi.pages.up.UpDialog.UpDialog.22")}</EmptyNote>
					) : (
						<div className="space-y-2">
							{attachedTargets.length === 0 ? (
								<EmptyNote size="sm">{tx("sourceUi.pages.up.UpDialog.UpDialog.23")}</EmptyNote>
							) : (
								attachedTargets.map((t) => (
									<TargetRoutingCard
										key={t.id}
										target={t}
										platform={platformOfTarget(t, connections ?? [])}
										connections={connections ?? []}
										connectionsLoaded={connections !== undefined}
										atAll={capabilities?.[t.connectionId]?.atAll}
										isCustom={customSet.has(t.id)}
										sub={draft}
										globalFeatures={globalFeatures}
										features={visibleFeatures}
										groups={featureGroups}
										labelOf={labelOf}
										extrasFor={extrasFor}
										onToggleMode={(toCustom) => switchTargetMode(t.id, toCustom)}
										onToggleRoute={(k, on) => toggleRouteForTarget(t.id, k, on)}
										onSetExtra={(extraKey, explicit) => setExtraExplicit(t.id, extraKey, explicit)}
										onDetach={() => detachTarget(t.id)}
									/>
								))
							)}

							{/* Add-target picker */}
							{unattachedTargets.length > 0 ? (
								showPicker ? (
									<div className="rounded-lg border border-bn-border bg-bn-surface p-3">
										<div className="mb-2.5 flex items-center justify-between">
											<span className="text-bn-xs font-semibold text-bn-text-primary">
												{tx("sourceUi.pages.up.UpDialog.UpDialog.24")}
											</span>
											<button
												type="button"
												onClick={() => setShowPicker(false)}
												className="text-bn-xs text-bn-text-tertiary hover:text-bn-text-primary"
											>
												{tx("subs.new.cancel")}
											</button>
										</div>
										<div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
											{unattachedTargets.map((t) => {
												const display = targetDisplay(t, connections ?? []);
												return (
													<div
														key={t.id}
														title={`${display.label} · ${display.description}`}
														className="min-w-0 overflow-hidden rounded-lg border border-dashed border-bn-inactive/50 bg-bn-surface transition-colors hover:border-bn-pink/40 focus-within:border-bn-pink"
													>
														<MenuItem
															ariaLabel={`${display.label} · ${display.description}`}
															onClick={() => attachTarget(t.id)}
														>
															<span aria-hidden="true" className="shrink-0">
																{display.icon}
															</span>
															<span className="min-w-0 flex-1">
																<span className="block truncate font-semibold">
																	{display.label}
																</span>
																<span className="block truncate text-bn-xs text-bn-text-tertiary">
																	{display.description}
																</span>
															</span>
															<span
																aria-hidden="true"
																className="grid size-6 shrink-0 place-items-center rounded-full bg-bn-pink/10 text-bn-pink"
															>
																<Icon.plus size={12} />
															</span>
														</MenuItem>
													</div>
												);
											})}
										</div>
									</div>
								) : (
									<AddButton block onClick={() => setShowPicker(true)}>
										<Icon.plus size={12} />
										{tx("sourceUi.pages.up.UpDialog.UpDialog.25", {
											count: unattachedTargets.length,
										})}
									</AddButton>
								)
							) : null}
						</div>
					)}
				</section>

				{/* Stale routing entries */}
				{staleIds.length > 0 ? (
					<section>
						<SectionHeader label={tx("sourceUi.pages.up.UpDialog.label.27")} />
						{/* 虚线警示旁注 —— 「引用落了空」,不是「操作失败」,所以不是 ErrorNote。 */}
						<HintNote tone="danger">
							<div className="mb-1.5">{tx("sourceUi.pages.up.UpDialog.UpDialog.28")}</div>
							<div className="flex flex-wrap gap-1.5">
								{staleIds.map((id) => (
									<button
										type="button"
										key={id}
										onClick={() => removeStaleId(id)}
										data-bn="btn"
										className="inline-flex items-center gap-1.5 rounded-bn-pill border border-bn-danger-border bg-bn-surface px-2.5 py-1 text-bn-xs text-bn-danger hover:bg-bn-danger/10"
									>
										{id.slice(0, 8)} ×
									</button>
								))}
							</div>
						</HintNote>
					</section>
				) : null}
			</div>

			{/* Footer */}
			<div
				data-bn="modal-footer"
				className="flex shrink-0 flex-col gap-1.5 border-t border-bn-border px-3.5 py-3"
			>
				{attachedTargets.length === 0 && targets.length > 0 ? (
					<div className="flex items-start gap-1.5 rounded-md border border-bn-warning-border bg-bn-warning-soft px-2.5 py-1.5 text-bn-xs text-bn-warning-text">
						<Icon.warning size={12} className="mt-0.5 shrink-0" />
						<span>{tx("sourceUi.pages.up.UpDialog.UpDialog.29")}</span>
					</div>
				) : null}
				<div className="flex flex-wrap items-center gap-2">
					{mode === "edit" ? (
						<Btn
							variant="danger"
							size="sm"
							icon={<Icon.trash size={12} />}
							onClick={onDelete}
							disabled={saving}
						>
							{tx("sourceUi.pages.up.UpDialog.UpDialog.30")}
						</Btn>
					) : null}
					<div className="flex-1" />
					<Btn variant="outline" size="sm" onClick={requestClose} disabled={saving}>
						{tx("subs.new.cancel")}
					</Btn>
					<Btn
						variant="primary"
						size="sm"
						onClick={() => {
							if (!dirty) {
								onClose();
								return;
							}
							onSave(draft);
						}}
						disabled={saving}
					>
						{saving
							? mode === "create"
								? tx("sourceUi.pages.up.UpDialog.UpDialog.31")
								: tx("sourceUi.pages.up.UpDialog.UpDialog.32")
							: mode === "create"
								? tx("sourceUi.pages.up.UpDialog.UpDialog.33")
								: tx("sourceUi.pages.up.UpDialog.UpDialog.34")}
					</Btn>
				</div>
			</div>
			{editingTags ? (
				<TagEditDialog
					tags={tags}
					current={draft.tagIds}
					onConfirm={(next) => {
						setTagIds(next);
						setEditingTags(false);
					}}
					onCancel={() => setEditingTags(false)}
				/>
			) : null}
			{confirmingDiscard ? (
				<ConfirmDialog
					title={tx("sourceUi.pages.up.UpDialog.title.35")}
					message={tx("sourceUi.pages.up.UpDialog.message.36")}
					confirmLabel={tx("sourceUi.pages.up.UpDialog.confirmLabel.37")}
					cancelLabel={tx("sourceUi.pages.up.UpDialog.cancelLabel.38")}
					danger
					onConfirm={onClose}
					onCancel={() => setConfirmingDiscard(false)}
				/>
			) : null}
		</ModalShell>
	);
}

// ── Section header ───────────────────────────────────────────────────────────

export function SubscriptionFeatureSwitches({
	sub,
	platform,
	globalFeatures,
	globalLiveStart,
	scopeName,
	onToggleFeature,
	onToggleExtra,
	onToggleRestrictedLive,
}: {
	sub: Subscription;
	platform: SubscriptionPlatform;
	globalFeatures: FeatureFlagValues;
	globalLiveStart: LiveStartSettings;
	scopeName?: string;
	onToggleFeature: (k: FeatureSelection, on: boolean) => void;
	onToggleExtra: (k: ExtraKey, on: boolean) => void;
	onToggleRestrictedLive: (on: boolean) => void;
}) {
	const tx = useT();
	const labelOf: FeatureLabelOf = (k) => featureLabelOf(k, platform);
	const visible = visibleFeaturesOf(sub, platform);
	const featureGroups = featureGroupsFor(platform, visible);
	const extrasFor = (feature: FeatureKey): ExtraKey[] =>
		extrasUnder(feature).filter((k) => platform.supportedExtras.includes(k));
	const restrictedLabel = tx("sourceUi.config.field.labels.label.189");
	return (
		<div className="space-y-2">
			{featureGroups.map((g) => (
				<div
					key={g.label}
					className="overflow-hidden rounded-lg border border-bn-border bg-bn-surface"
				>
					<div className="border-b border-bn-border-subtle bg-bn-surface-muted px-3 py-1.5 text-bn-2xs font-bold uppercase tracking-wider text-bn-text-tertiary">
						{g.label}
					</div>
					<div className="grid grid-cols-1 gap-x-4 gap-y-2.5 px-3 py-2.5 sm:grid-cols-2 sm:gap-y-2 sm:py-2">
						{g.keys.map(({ key, sub: featSub }) => {
							const parentOn = effFeature(sub, key, globalFeatures);
							const featLabel = labelOf(key);
							return (
								<div key={key}>
									<FeatureToggleRow
										label={featLabel}
										sub={featSub}
										value={parentOn}
										ariaLabel={scopeName ? `${featLabel} · ${scopeName}` : undefined}
										onChange={(on) => onToggleFeature(key, on)}
									/>
									<ExtraInlineToggles
										feature={key}
										keys={extrasFor(key)}
										labelOf={labelOf}
										scopeName={scopeName}
										parentOn={parentOn}
										value={(k) => effExtra(sub, k, globalFeatures)}
										onChange={onToggleExtra}
									/>
								</div>
							);
						})}
						{platform.supportsLiveAccessCheck &&
						g.keys.some(({ key }) => key === "liveStart" || key === "liveEnd") ? (
							<div className="border-t border-bn-border-subtle pt-2 sm:col-span-2">
								<FeatureToggleRow
									label={restrictedLabel}
									sub={tx("sourceUi.config.field.labels.hint.190")}
									value={
										sub.overrides.liveStart?.isRestrictedLiveFilterEnabled ??
										globalLiveStart.isRestrictedLiveFilterEnabled
									}
									ariaLabel={scopeName ? `${restrictedLabel} · ${scopeName}` : undefined}
									onChange={onToggleRestrictedLive}
								/>
							</div>
						) : null}
					</div>
				</div>
			))}
			<ChangeSettings
				features={visible}
				scopeName={scopeName}
				value={(key) => effFeature(sub, key, globalFeatures)}
				onChange={onToggleFeature}
			/>
		</div>
	);
}

export function SectionHeader({ label }: { label: string }) {
	return (
		<div className="mb-1.5 text-bn-2xs font-bold uppercase tracking-wider text-bn-text-tertiary">
			{label}
		</div>
	);
}

function BasicRow({
	label,
	sub,
	children,
}: {
	label: string;
	sub?: string;
	children: React.ReactNode;
}) {
	return (
		<div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 border-b border-bn-border-subtle px-3 py-2.5 last:border-b-0">
			<div className="min-w-0 flex-1">
				<div className="text-bn-sm font-semibold text-bn-text-primary">{label}</div>
				{sub ? <div className="mt-0.5 text-bn-xs text-bn-text-secondary">{sub}</div> : null}
			</div>
			{children}
		</div>
	);
}

/** 展开只是查看设置。订阅、聚合成员和自定义目标都按各自的选择显示摘要。 */
function ChangeSettings({
	features,
	scopeName,
	value,
	onChange,
}: {
	features: readonly FeatureKey[];
	scopeName?: string;
	value: (key: FeatureKey) => boolean;
	onChange: (keys: FeatureSelection, on: boolean) => void;
}) {
	const tx = useT();
	const [open, setOpen] = useState(false);
	const panelId = useId();
	const items = CHANGE_KEYS.filter((key) => features.includes(key));
	if (!items.length) return null;
	const groups = [
		{
			title: tx("sources.profileChanges"),
			hint: tx("sources.profileChanges.hint"),
			offHint: tx("sources.profileChanges.offHint"),
			keys: PROFILE_CHANGE_KEYS.filter((key) => features.includes(key)),
		},
		{
			title: tx("sources.roomChanges"),
			hint: tx("sources.roomChanges.hint"),
			offHint: tx("sources.roomChanges.offHint"),
			keys: LIVE_CHANGE_KEYS.filter((key) => features.includes(key)),
		},
	].filter(({ keys }) => keys.length);
	const labels = {
		profileName: tx("sources.profileChanges.name"),
		profileAvatar: tx("sources.profileChanges.avatar"),
		profileBio: tx("sources.profileChanges.bio"),
		fanClubName: tx("sources.profileChanges.fanClubName"),
		liveTitle: tx("sources.roomChanges.title"),
		liveArea: tx("sources.roomChanges.area"),
		liveCover: tx("sources.roomChanges.cover"),
	};
	const groupLabel = ({ title, keys }: (typeof groups)[number]) =>
		keys.length === 1 && keys[0] ? featureLabelOf(keys[0], undefined) : title;
	const selected = items.filter(value);
	const label = tx("sources.alerts.changes");
	const scoped = (name: string) => (scopeName ? `${name} · ${scopeName}` : name);
	const summary = selected.length
		? selected.map((key) => featureLabelOf(key, undefined)).join(" · ")
		: groups.map(groupLabel).join(" · ");
	return (
		<div
			data-bn="list"
			className="overflow-hidden rounded-lg border border-bn-border bg-bn-surface"
		>
			<button
				type="button"
				data-bn="list-header"
				aria-label={scoped(label)}
				aria-expanded={open}
				aria-controls={panelId}
				aria-describedby={`${panelId}-count`}
				onClick={() => setOpen(!open)}
				className="flex w-full cursor-pointer items-center gap-3 bg-bn-surface-muted px-3 py-2.5 text-left transition hover:bg-bn-hover-muted focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-bn-pink"
			>
				<span className="min-w-0 flex-1">
					<span className="block text-bn-sm font-semibold text-bn-text-primary">{label}</span>
					{!open && (
						<span
							className="mt-0.5 block truncate text-bn-xs text-bn-text-secondary"
							title={summary}
						>
							{summary}
						</span>
					)}
				</span>
				<span
					id={`${panelId}-count`}
					className={`shrink-0 text-bn-xs font-semibold tabular-nums ${selected.length ? "text-bn-pink" : "text-bn-text-tertiary"}`}
				>
					{selected.length}/{items.length}
				</span>
				<span
					className={`shrink-0 text-bn-text-tertiary transition-transform motion-reduce:transition-none ${open ? "rotate-90" : ""}`}
				>
					<Icon.chevronRight size={14} />
				</span>
			</button>
			<div id={panelId} hidden={!open}>
				{groups.map((group) => {
					const { keys, hint, offHint } = group;
					const name = groupLabel(group);
					const enabled = keys.some(value);
					return (
						<div key={keys[0]} className="border-t border-bn-border-subtle px-3 py-2.5">
							<FeatureToggleRow
								label={name}
								sub={keys.length > 1 ? hint : undefined}
								ariaLabel={scoped(name)}
								value={enabled}
								onChange={(on) => onChange(keys, on)}
							/>
							{keys.length > 1 && (
								<div className="mt-2 ml-9 flex flex-wrap gap-x-5 gap-y-2 text-bn-xs">
									{keys.map((key) => (
										<SubscriptionToggleRow
											key={key}
											parentOn={enabled}
											offHint={offHint}
											value={value(key)}
											onChange={(on) => onChange(key, on)}
											label={labels[key]}
											ariaLabel={scoped(`${name} · ${labels[key]}`)}
										/>
									))}
								</div>
							)}
						</div>
					);
				})}
			</div>
		</div>
	);
}

// ── Feature toggle row (used for both subscription master and target custom) ─

function FeatureToggleRow({
	label,
	sub,
	value,
	ariaLabel,
	onChange,
}: {
	label: string;
	sub?: string;
	value: boolean;
	ariaLabel?: string;
	onChange: (on: boolean) => void;
}) {
	return (
		<div className="flex items-center gap-2.5">
			<Toggle value={value} onChange={onChange} size="sm" {...(ariaLabel ? { ariaLabel } : {})} />
			<div className="min-w-0 flex-1">
				<div
					className={`text-bn-sm font-semibold ${
						value ? "text-bn-text-primary" : "text-bn-text-secondary"
					}`}
				>
					{label}
				</div>
				{sub ? (
					<div className="mt-0.5 whitespace-normal wrap-anywhere text-bn-2xs text-bn-text-secondary">
						{sub}
					</div>
				) : null}
			</div>
		</div>
	);
}

// ── 下播附加项 sub-toggles ───────────────────────────────────────────────────

/**
 * 下播下面的两个附加项(词云 / AI 总结),形制同 @全体 那一行:父项(下播)关着就
 * 整行灰掉、显示为关、点了不写。
 */
/**
 * 父订阅项下面那一行小开关:「+ 词云」「+ @全体」。父关着时整行变灰、开关禁用 ——
 * 附加项从来不能脱离本体单独发。三态覆写那一档(AtAllPerTargetToggle)不吃这个:
 * 它多一个「跟随默认」态、一颗重置钮和平台不支持的提示,揉进来只会让参数比正文长。
 */
function SubscriptionToggleRow({
	parentOn,
	value,
	onChange,
	label,
	hint,
	offHint,
	ariaLabel,
}: {
	parentOn: boolean;
	value: boolean;
	onChange: (on: boolean) => void;
	label: string;
	/** 父开着时的 tooltip。 */
	hint?: string;
	/** 父关着时的 tooltip —— 说清楚「先开哪个」。 */
	offHint?: string;
	ariaLabel?: string;
}) {
	return (
		<div
			className={`flex items-center gap-1.5 ${parentOn ? "text-bn-text-secondary" : "text-bn-text-disabled"}`}
			title={parentOn ? hint : offHint}
		>
			<Toggle
				value={parentOn && value}
				onChange={(on) => parentOn && onChange(on)}
				size="sm"
				disabled={!parentOn}
				{...(ariaLabel ? { ariaLabel } : {})}
			/>
			<span>+ {label}</span>
		</div>
	);
}

/**
 * per-UP 默认那一层的附加项开关(默认 panel 用):挂在该主特性那一行下面,一把键一行,
 * 一把都没有就整块不渲染。写 `overrides.features.extras.X`,作用于所有跟随态的目标。
 */
function ExtraInlineToggles({
	feature,
	keys,
	labelOf,
	scopeName,
	parentOn,
	value,
	onChange,
}: {
	feature: FeatureKey;
	/** 这把主特性下面摆哪几把附加项(拓展订阅不摆只有 B 站报得出的那几把)。 */
	keys: readonly ExtraKey[];
	labelOf: FeatureLabelOf;
	scopeName?: string;
	parentOn: boolean;
	value: (k: ExtraKey) => boolean;
	onChange: (k: ExtraKey, on: boolean) => void;
}) {
	if (keys.length === 0) return null;
	return (
		<div className="mt-0.5 ml-9 flex flex-col gap-1 text-bn-xs">
			{keys.map((k) => (
				<SubscriptionToggleRow
					key={k}
					parentOn={parentOn}
					value={value(k)}
					onChange={(on) => onChange(k, on)}
					label={extraLabelOf(k)}
					// 带上所属主特性:@全体 在动态与开播下各有一枚,光一句「@全体」读屏分不清
					// 是哪一枚 —— 同一屏里两个同名控件,按名字找必然找错一个。
					ariaLabel={
						scopeName
							? `${extraLabelOf(k)} · ${labelOf(feature)} · ${scopeName}`
							: `${extraLabelOf(k)} · ${labelOf(feature)}`
					}
					hint={extraHint(k, labelOf)}
					offHint={extraOffHint(k, labelOf)}
				/>
			))}
		</div>
	);
}

// ── per-target 三态 ──────────────────────────────────────────────────────────

/**
 * 某个推送目标自己的附加项开关(自定义 panel 矩阵用),三态:
 * - 显示值 = `explicit ?? inheritedValue`
 * - 点 Toggle = 切到 explicit 反向值(写 extraTargets.X Map)
 * - explicit !== undefined 时旁边出 reset 图标(⟲),点击清掉 Map key = 重置为跟随
 * - parentOn=false(主特性没给这个目标)时整行 disabled —— 后端 schema 那条子集约束
 *   本来就不收,能点才是骗人
 * - unsupported 时强制禁用、显示为关、不出 reset,并在主特性已开时补一行说明。数据
 *   (extraTargets.X Map)不动 —— 仅 UI 拦截,后端本就 best-effort 跳过。这一档只可能来自
 *   平台能力或私聊会话限制，与配置面的三态是两回事。
 *
 * aria-label 带上目标名:一次能展开好几个目标,光一句「弹幕词云」读屏和测试都分不清
 * 是哪个群的。
 */
function ExtraPerTargetToggle({
	extraKey,
	targetName,
	labelOf,
	parentOn,
	explicit,
	inheritedValue,
	unsupportedNote,
	onSet,
}: {
	extraKey: ExtraKey;
	targetName: string;
	labelOf: FeatureLabelOf;
	parentOn: boolean;
	explicit: boolean | undefined;
	inheritedValue: boolean;
	/** 这个附加项在这个目标上被平台能力挡住时,给用户看的那一句;没被挡 = `undefined`。 */
	unsupportedNote: string | undefined;
	onSet: (explicit: boolean | undefined) => void;
}) {
	const tx = useT();
	const label = extraLabelOf(extraKey);
	const unsupported = unsupportedNote !== undefined;
	const isExplicit = explicit !== undefined;
	const blocked = unsupported || !parentOn;
	const display = !unsupported && parentOn && (explicit ?? inheritedValue);
	const inheritedLabel = inheritedValue
		? tx("sourceUi.pages.up.UpDialog.extraOn")
		: tx("sourceUi.pages.up.UpDialog.extraOff");
	const follow = tx("sourceUi.pages.up.UpDialog.ExtraPerTargetToggle.39", {
		value1: inheritedLabel,
	});
	const hint = unsupported
		? unsupportedNote
		: !parentOn
			? extraOffHint(extraKey, labelOf)
			: isExplicit
				? tx("sourceUi.pages.up.UpDialog.ExtraPerTargetToggle.40", {
						value1: explicit
							? tx("sourceUi.pages.up.UpDialog.extraOn")
							: tx("sourceUi.pages.up.UpDialog.extraOff"),
						value2: inheritedLabel,
					})
				: `${follow} · ${extraHint(extraKey, labelOf)}`;
	return (
		<div className="mt-0.5 ml-9">
			<div
				className={`flex items-center gap-1.5 text-bn-xs ${blocked ? "text-bn-text-disabled" : "text-bn-text-secondary"}`}
				title={hint}
			>
				<Toggle
					value={display}
					onChange={(on) => !blocked && onSet(on)}
					size="sm"
					disabled={blocked}
					ariaLabel={`${label} · ${targetName}`}
				/>
				<span className={isExplicit && !unsupported ? "font-semibold text-bn-text-primary" : ""}>
					+ {label}
				</span>
				{isExplicit && parentOn && !unsupported ? (
					<IconButton
						icon={<Icon.refresh size={10} />}
						label={tx("sourceUi.pages.up.UpDialog.label.41", { value1: label })}
						size="xs"
						onClick={() => onSet(undefined)}
					/>
				) : null}
			</div>
			{unsupported && parentOn ? (
				<div className="mt-0.5 text-bn-2xs text-bn-text-tertiary">{unsupportedNote}</div>
			) : null}
		</div>
	);
}

/**
 * 这条连接不能 @全体 时那一句 —— tooltip 与行下说明共用,别各写一份。判断是服务端同一份
 * (`shouldSendAtAll`):只有适配器明确答「不支持」才拦,原因取能力里带的那句;「还不知道」不拦、没有提示。
 */
function atAllBlockedNote(
	support: CapabilitySupport | undefined,
	target: PushTarget,
): string | undefined {
	if (isPrivateTarget(target)) return i18n.t("subs.atAllPrivateUnsupported");
	if (shouldSendAtAll(support)) return undefined;
	return support?.state === "unsupported"
		? i18n.t("sourceUi.pages.up.UpDialog.atAllBlockedNote.42", { value1: support.reason })
		: undefined;
}
/** 连接列表回来了却找不到这条连接 —— 平台未知,不能把它说成 QQ 官方。 */
const missingConnectionAtAllNoteOf = () => i18n.t("sourceUi.pages.up.UpDialog.text.43");

// ── Target routing card (master switch + collapsed details) ──────────────────

export function GroupMemberTarget({
	sub,
	target,
	platform,
	connections,
	capabilities,
	globalFeatures,
	custom,
	avatarUrl,
	featuresBadge,
	onChange,
}: Pick<SubscriptionDialogProps, "platform" | "connections" | "capabilities"> & {
	sub: Subscription;
	target: PushTarget;
	globalFeatures: FeatureFlagValues;
	custom: boolean;
	avatarUrl?: string;
	featuresBadge?: React.ReactNode;
	onChange: (next: Subscription, custom: boolean) => void;
}) {
	const name = displayName(sub, platform);
	const labelOf: FeatureLabelOf = (k) => featureLabelOf(k, platform);
	return (
		<TargetRoutingCard
			member={{
				name,
				color: subscriptionColor(sub, platform),
				avatarUrl: avatarUrl ?? profileAvatarUrl(sub.cachedProfile),
				accountLabel: creatorAccountLabel(
					subscriptionIdentityOf(sub),
					platform,
					sub.cachedProfile?.displayId,
				),
				platform,
				featuresBadge,
			}}
			target={target}
			platform={platformOfTarget(target, connections ?? [])}
			connections={connections ?? []}
			connectionsLoaded={connections !== undefined}
			atAll={capabilities?.[target.connectionId]?.atAll}
			isCustom={custom}
			sub={sub}
			globalFeatures={globalFeatures}
			features={platform.features}
			groups={featureGroupsFor(platform, platform.features)}
			labelOf={labelOf}
			extrasFor={(feature) =>
				extrasUnder(feature).filter((key) => platform.supportedExtras.includes(key))
			}
			onToggleMode={(mode) => onChange(setMemberMode(sub, target.id, mode, globalFeatures), mode)}
			onToggleRoute={(k, on) =>
				onChange(setMemberRoute(sub, target.id, k, on, globalFeatures), true)
			}
			onSetExtra={(key, value) => onChange(setMemberExtra(sub, target.id, key, value), true)}
			onDetach={() => onChange(detachTargetFromDraft(sub, target.id), false)}
		/>
	);
}

function TargetRoutingCard({
	member,
	target,
	connections,
	platform,
	connectionsLoaded,
	atAll,
	isCustom,
	sub,
	globalFeatures,
	features,
	groups,
	labelOf,
	extrasFor,
	onToggleMode,
	onToggleRoute,
	onSetExtra,
	onDetach,
}: {
	member?: {
		name: string;
		color: string;
		avatarUrl?: string;
		accountLabel: string;
		platform: SubscriptionPlatform;
		featuresBadge?: React.ReactNode;
	};
	target: PushTarget;
	connections: readonly Connection[];
	/** 目标的平台,取自它挂着的连接;连接不在(或还没加载回来)是 `undefined`。 */
	platform: string | undefined;
	/** 连接列表是否已经回来 —— 没回来时平台未知不算「连接不在」,不下结论。 */
	connectionsLoaded: boolean;
	/** 目标所挂连接的 `atAll` 能力;能力表没回来、或表里没这条连接是 `undefined`(还不知道)。 */
	atAll: CapabilitySupport | undefined;
	isCustom: boolean;
	sub: Subscription;
	/** 全局特性开关,继承它的主开关与附加项都按它算(见 {@link UpDialogProps.globalFeatures})。 */
	globalFeatures: FeatureFlagValues;
	/** 这条订阅摆出来的那几把特性 —— 计数只算它们(拓展订阅没有 B 站独有的那几把)。 */
	features: readonly FeatureKey[];
	groups: ReadonlyArray<FeatureGroup>;
	labelOf: FeatureLabelOf;
	extrasFor: (feature: FeatureKey) => ExtraKey[];
	onToggleMode: (toCustom: boolean) => void;
	onToggleRoute: (k: FeatureSelection, on: boolean) => void;
	onSetExtra: (extraKey: ExtraKey, explicit: boolean | undefined) => void;
	onDetach: () => void;
}) {
	const tx = useT();
	const selected = (key: FeatureKey) => targetSelected(sub, target.id, key, globalFeatures);
	const enabledCount = isCustom
		? features.filter(selected).length
		: features.filter((k) => effFeature(sub, k, globalFeatures)).length;

	return (
		<div
			className={member ? "" : "overflow-hidden rounded-lg border border-bn-border bg-bn-surface"}
		>
			{/* Header */}
			<div className="flex flex-wrap items-center gap-x-2.5 gap-y-2 px-3.5 py-2.5">
				{member ? (
					<Avatar name={member.name} color={member.color} url={member.avatarUrl} size={28} />
				) : null}
				<div className="min-w-0 flex-1">
					<div className="flex min-w-0 items-center gap-1.5">
						{member?.platform.showBadge ? (
							<span
								role="img"
								aria-label={member.platform.label}
								title={member.platform.label}
								className="inline-flex shrink-0 items-center"
							>
								{member.platform.icon ? (
									<DescriptorIcon
										descriptor={{
											icon: member.platform.icon,
											color: member.platform.color ?? "var(--color-bn-inactive)",
											shortLabel: member.platform.shortLabel ?? member.platform.label,
										}}
										size={14}
									/>
								) : (
									<Icon.globe size={14} />
								)}
							</span>
						) : null}
						<span className="truncate text-bn-sm font-semibold text-bn-text-primary">
							{member ? member.name : <TargetLabel target={target} connections={connections} />}
						</span>
					</div>
					<div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-bn-xs text-bn-text-secondary">
						{member ? (
							<span className="truncate tabular-nums text-bn-text-tertiary">
								{member.accountLabel}
							</span>
						) : null}
						<span>
							{isCustom
								? tx("sourceUi.pages.up.UpDialog.TargetRoutingCard.45")
								: tx("sourceUi.pages.up.UpDialog.TargetRoutingCard.46", { value1: enabledCount })}
						</span>
					</div>
					{member?.featuresBadge && !isCustom ? (
						<div className="mt-1.5">{member.featuresBadge}</div>
					) : null}
				</div>
				<div className="ml-auto flex shrink-0 items-center gap-2">
					{isCustom ? (
						<span className="text-bn-2xs tabular-nums text-bn-text-tertiary">
							{enabledCount}/{features.length}
						</span>
					) : null}
					{member ? (
						<span className="shrink-0 text-bn-2xs text-bn-text-tertiary">
							{tx("subs.groups.customShort")}
						</span>
					) : null}
					<Toggle
						value={isCustom}
						onChange={onToggleMode}
						ariaLabel={member ? tx("subs.groups.custom", { name: member.name }) : undefined}
						size="sm"
					/>
					<IconButton
						icon={<Icon.close size={11} />}
						label={
							member
								? tx("subs.groups.removeRoute", { name: member.name })
								: tx("sourceUi.pages.up.UpDialog.label.47")
						}
						size="md"
						tone="danger"
						shape="pill"
						onClick={onDetach}
					/>
				</div>
			</div>

			{/* Detail (only when custom) */}
			{isCustom ? (
				<div className="border-t border-bn-border-subtle bg-bn-surface-muted">
					{groups.map((g) => (
						<div
							key={g.label}
							className="border-b border-bn-border-subtle px-3 py-2 last:border-b-0"
						>
							<SectionHeader label={g.label} />
							<div className="grid grid-cols-1 gap-x-4 gap-y-2 sm:grid-cols-2 sm:gap-y-1.5">
								{g.keys.map(({ key, sub: featSub }) => {
									// 这一行下面挂的附加项由注册表说了算:动态 / 开播是 @全体,下播是词云与 AI 总结。
									const parentOn = selected(key);
									return (
										<div key={key}>
											<FeatureToggleRow
												label={labelOf(key)}
												sub={featSub}
												value={parentOn}
												onChange={(on) => onToggleRoute(key, on)}
											/>
											{extrasFor(key).map((ek) => (
												<ExtraPerTargetToggle
													key={ek}
													extraKey={ek}
													targetName={target.name}
													labelOf={labelOf}
													parentOn={parentOn}
													explicit={
														Object.hasOwn(sub.extraTargets[ek], target.id)
															? sub.extraTargets[ek][target.id]
															: undefined
													}
													inheritedValue={effExtra(sub, ek, globalFeatures)}
													// 要不要看平台能力由注册表说了算(别拿 label 判,那是文案)。
													unsupportedNote={
														PUSH_EXTRAS[ek].capability !== "atAll"
															? undefined
															: platform !== undefined
																? atAllBlockedNote(atAll, target)
																: connectionsLoaded
																	? missingConnectionAtAllNoteOf()
																	: undefined
													}
													onSet={(val) => onSetExtra(ek, val)}
												/>
											))}
										</div>
									);
								})}
							</div>
						</div>
					))}
					<ChangeSettings
						features={features}
						scopeName={member?.name ?? target.name}
						value={selected}
						onChange={onToggleRoute}
					/>
				</div>
			) : null}
		</div>
	);
}
