import {
	creatorAccountLabel,
	type PreviewResponse,
	type SubscriptionGroup,
	type TestPushResponse,
} from "@bilibili-notify/contract";
import {
	CARD_KIND_EVENT_NAMES,
	CARD_PREVIEW_SCENES,
	DEFAULT_POST_MAX_LINES,
	POST_MAX_LINES_MAX,
} from "@bilibili-notify/internal/card-skin";
import { CHANGE_KEYS, type FeatureKey } from "@bilibili-notify/internal/features";
/**
 * Cards page — image plugin card preview. Ports `GlassPreviewTab` from
 * `.bn-design/variation-ac.jsx`.
 *
 * A scope switcher (全局默认 / 各 UP) sits on top. Three columns: a left rail
 * (SectionNav) = 全局 + the available card kinds. On the 全局 tab the middle column holds the
 * skin library and its knobs and the right column shows a four-card 全家福; to see
 * one kind you open its tab. On a kind tab the middle column holds the live cover
 * gallery (live only) and 测试推送 + preview-content form, and the right column is
 * the single live puppeteer preview. 设置只剩出图总开关与直播封面(㉔e):全局绑
 * `GlobalSettings.defaults.cards`,per-UP 绑该订阅的 `overrides.cards`(只有直播封面),
 * 由「覆盖全局」开关控制。
 *
 * 排版归卡片皮肤(ADR-0014):「全局」tab 上的皮肤库是整套外观的入口,per-UP 挑一套
 * (`overrides.cardSkin`)并可单独拧那套的旋钮(`overrides.cardSkinKnobs`,决策 17 的 🔗)。
 * 旧的一维版式编辑器连同它的配置字段已随决策 15 整个退役 ——
 * 面板里现在搜不到它,那个键只剩服务端一次性迁移时读一遍。
 */
import { buildPatch } from "@bilibili-notify/internal/patch";
import {
	Btn,
	ConfirmDialog,
	EmptyNote,
	GlassBox,
	HintNote,
	Icon,
	type IconName,
	LoadingBlock,
	Pill,
	SectionNav,
	Toggle,
} from "@bilibili-notify/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { ChromeAutoDetect } from "../components/chrome-autodetect";
import { Field, Picker, TArea, TInput, TNum, TSelect } from "../components/forms";
import { HeroStrip } from "../components/hero-strip";
import { InheritNote } from "../components/inherit-note";
import { useResourceState } from "../components/library/resource-drafts";
import { type Scope, type ScopeGroupItem, ScopeTabs } from "../components/scope-tabs";
import { targetDisplay } from "../components/target-display";
import { type MembershipProgram, membershipTiersOf } from "../config/membership-programs";
import { PUSH_TONE } from "../config/push-features";
import { SECTION_ACCENT } from "../config/section-accents";
import { useDirtyDraft } from "../hooks/useDirtyDraft";
import { patchCoreSettings, SETTINGS_KEY, useCoreSettings } from "../hooks/useSettings";
import { useSettingsDraft } from "../hooks/useSettingsDraft";
import { useSources } from "../hooks/useSources";
import { useT, useTextOptions } from "../i18n";
import { ApiError, api } from "../services/api";
import { CONNECTIONS_QUERY, SUBSCRIPTIONS_QUERY, TARGETS_QUERY } from "../services/list-queries";
import { type Subscription, subscriptionIdentityOf } from "../types/domain";
type SubscriptionOverrides = Subscription["overrides"];
import type { CardsSettings } from "../types/globals";
import { walkTreeDiff } from "../utils/walkTreeDiff";
import { CardSkinKnobsSection } from "./cards/CardSkinKnobs";
import { CardSkinPicker, CardSkinSection } from "./cards/CardSkinSection";
import { removeFromGallery } from "./cards/gallery-ops";
import { GalleryPicker } from "./cards/GalleryPicker";
import type { CardSkinKnobsBySkin } from "./cards/knob-ops";
import { previewErrorHint, previewErrorTitle } from "./cards/preview-error";
import { enqueuePreview, PREVIEW_TIMEOUT_MS } from "./cards/preview-queue";
import { displayName, profileAvatarUrl, subscriptionColor } from "./subscriptions/helpers";
import {
	GROUPS_PATH,
	GROUPS_QUERY_KEY,
	useSubscriptionGroups,
} from "./subscriptions/subscription-groups";
import { subscriptionPlatformOf } from "./subscriptions/subscription-source";

/** 本页能预览的卡片(卡种键与全仓同一套,没有页面自己的缩写)。 */
type PreviewKind = (typeof PREVIEW_KINDS)[number];
function supportsPreview(features: readonly FeatureKey[], kind: PreviewKind) {
	return kind === "change"
		? CHANGE_KEYS.some((key) => features.includes(key))
		: features.includes(kind === "live" ? "liveStart" : kind);
}
const PREVIEW_KINDS = ["live", "post", "superchat", "membership", "change"] as const;

/** 预览与测试推送请求里的样式:直播封面 + 作品正文行数上限(字体与玻璃归皮肤的旋钮)。 */
interface PreviewStyle {
	liveCoverImageIds: string[];
	postMaxLines?: number;
}

function withPostMaxLines(cards: CardsSettings, next: number | undefined): CardsSettings {
	const { postMaxLines: _omitted, ...rest } = cards;
	return next === undefined ? rest : { ...rest, postMaxLines: next };
}

interface PreviewContent {
	/**
	 * 全局作用域「从订阅里挑一条」挑中的那条订阅(真数据问它的来源要);空串 = 不挑,画示例。
	 * 按订阅作用域用的是正在改的那一条,不读它。
	 */
	subscriptionId: string;
	/** `nth`:作品卡取最近的第几条(1 = 最新那条);挑了订阅才有用。 */
	post: { nth: number };
	/** 金额、配色档位、展示时长互相独立，只用于示例。 */
	change: { scene: string };
	superchat: { text: string; amount: number; rank: number; durationSec: number };
	/** `program`:会员体系 id;`tierKey`:那一档在这个体系里的 key。两个一起随预览请求体发给服务端。 */
	membership: { program: string; text: string; tierKey: string };
}

/** 上舰预览能选的档,由低到高(会员体系的档位表本身的顺序);默认选最低一档。 */
const DEFAULT_PREVIEW_CONTENT: PreviewContent = {
	subscriptionId: "",
	post: { nth: 1 },
	// 留言默认空:服务端画示例留言(一句话只在服务端字典里存一份)。
	change: { scene: CARD_PREVIEW_SCENES.change[0].id },
	superchat: { text: "", amount: 30, rank: 1, durationSec: 60 },
	// membership.text 默认空:挑了订阅时服务端取那个来源登录着的账号名,没挑或没登录才是示例名。
	membership: { program: "", text: "", tierKey: "" },
};

/**
 * 按卡种拼预览 / 测试推送请求的 `content`:挑了订阅就带上它的 id(作品再带第几条),醒目留言 / 上舰另带示例消息。
 * 没挑订阅时作品与直播一格都不带 —— 服务端画示例。
 */
function previewContentOf(
	kind: PreviewKind,
	content: PreviewContent,
	subscriptionId: string | undefined,
	sourceKey?: string,
): Record<string, unknown> {
	const picked = subscriptionId ? { subscriptionId } : sourceKey ? { sourceKey } : {};
	if (kind === "live") return picked;
	if (kind === "post") return subscriptionId ? { ...picked, nth: content.post.nth } : picked;
	return { ...content[kind], ...picked };
}

const KIND_META: Record<PreviewKind, { tone: string; icon: IconName }> = {
	live: { tone: PUSH_TONE.live, icon: "live" },
	post: { tone: PUSH_TONE.post, icon: "dyn" },
	change: { tone: PUSH_TONE.profile, icon: "user" },
	superchat: { tone: PUSH_TONE.superchat, icon: "sc" },
	membership: {
		tone: PUSH_TONE.membership,
		icon: "guard",
	},
};

/** 交给取字口当名字占位的记号:取回整句后在它那里切开,名字画成元素。 */
const NAME_MARK = "\u0000";

/**
 * 字典里的一整句,把 `{name}` 那一格画成加粗的元素 —— 译文里那一格放在哪都行,句子不拆成前后两截去翻。
 * `text` 是 `t(键, { name: NAME_MARK })` 取回的那句。
 */
function EmphasizedName({
	text,
	name,
	className,
}: {
	text: string;
	name: React.ReactNode;
	className: string;
}) {
	const [before = "", after = ""] = text.split(NAME_MARK);
	return (
		<>
			{before}
			<b className={className}>{name}</b>
			{after}
		</>
	);
}

function PreviewImage({
	kind,
	style,
	content,
	cardSkin,
	cardSkinKnobs,
	frame = true,
}: {
	kind: PreviewKind;
	style: PreviewStyle;
	/** 已按 kind 选好的内容载荷(`previewContentOf`):挑了订阅带它的 id,醒目留言 / 上舰带示例消息。 */
	content: Record<string, unknown>;
	/**
	 * 这张卡用哪套皮肤。**不传 = 全局在用的那套**(服务端那边就是这么解释的);只有
	 * per-UP 单独指了一套时才填,否则「单独指定」的选择器与预览里的卡对不上。
	 */
	cardSkin?: string;
	/**
	 * per-UP 那侧的**草稿**旋钮(按皮肤 id 分,ADR-0014 决策 17 的 🔗)。全局作用域不传 ——
	 * 全局那份是存完再看的,服务端自己从配置里读;per-UP 传草稿,拧一格预览当场变。
	 */
	cardSkinKnobs?: CardSkinKnobsBySkin;
	/** 带边框大容器(单卡预览)。false = 裸图缩放填满父格(全家福格子复用)。 */
	frame?: boolean;
}) {
	const t = useT();
	const { locale, voice } = useTextOptions();
	// 把整份请求(kind/style/content/cardSkin)合成一个 spec 做**单一**防抖。
	// 关键:kind 不能直接进 queryKey 而其余走独立防抖 —— 否则切类型时
	// kind 立刻变、content 防抖没追上,会先用「上一个类型残留的内容」白发一次请求
	// (per-UP 下还会真去拉一次接口),一次操作打两条日志、跑两次 puppeteer。整体防抖
	// 后一次变更只触发一次 refetch。TArea / 图廊等控件的高频 onChange 同样收敛。
	const spec = useMemo(
		() => ({ kind, style, content, cardSkin, cardSkinKnobs }),
		[kind, style, content, cardSkin, cardSkinKnobs],
	);
	const [debouncedSpec, setDebouncedSpec] = useState(spec);
	useEffect(() => {
		const timer = setTimeout(() => setDebouncedSpec(spec), 500);
		return () => clearTimeout(timer);
	}, [spec]);

	const query = useQuery({
		queryKey: ["card-preview", debouncedSpec, locale, voice],
		// 经串行队列 —— 全家福一次预览多张卡,请求一起打出去的话,后续请求只是挂在服务端
		// 渲染闸门口空等(服务端本来就串行,见 runtime/serial-gate.ts)。等在浏览器这边
		// 总耗时一样,但每条连接的存活时间只剩自己那张卡的渲染时间,不会被反代的读超时
		// 连坐掐断。详见 cards/preview-queue.ts。
		queryFn: () =>
			enqueuePreview(async () => {
				// 带死线:队伍是串行的,一个永不落地的请求会让后面几张卡连发都发不出去。
				const res = await api.post<PreviewResponse>("/api/cards/preview", debouncedSpec, {
					timeoutMs: PREVIEW_TIMEOUT_MS,
				});
				// 画不出来是 200 + 失败那一支(`Result`):请求没毛病、这一趟没成。造成 `ApiError`
				// 是为了让下面按 `code` / `message` 读的地方与非 2xx(如 `not_configured`)走同一条路。
				if (!res.ok) throw new ApiError(200, res, res.message);
				// 挑了订阅却画成示例(来源没交出真数据):原因随图一起带回来,不吞(4-14 主人定)。
				return { dataUrl: res.dataUrl, sampleReason: res.sampleReason };
			}),
		retry: false,
	});

	const showSkeleton = query.isPending;
	const apiErr = query.error as ApiError | undefined;

	const body = showSkeleton ? (
		/* `inset` + 自带外壳:这块占的是预览图的位置,底与宽度要跟着预览框走,
		   `card` 变体那层玻璃会和外面的预览区叠成玻璃叠玻璃。 */
		<LoadingBlock
			label={t("cards.preview.rendering")}
			variant="inset"
			className="w-full max-w-95 rounded-bn-card bg-bn-surface/70"
		/>
	) : query.error ? (
		<div className="w-full max-w-95 rounded-xl bg-bn-surface p-4 text-bn-sm">
			<div className="mb-1 font-bold text-bn-danger-text">{previewErrorTitle(apiErr)}</div>
			<div className="text-bn-text-secondary">
				{apiErr?.message ?? t("cards.preview.unknownError")}
			</div>
			{previewErrorHint(apiErr?.status) ? (
				<div className="mt-2 text-bn-xs text-bn-text-tertiary">
					{previewErrorHint(apiErr?.status)}
				</div>
			) : null}
			{/* 没配浏览器(`not_configured`)才摆「一键检测并启用 Chrome」;引擎还没就绪是
			    `unavailable`,等一会儿就好,摆了也没用。从前按状态码 503 认,两件事分不开。 */}
			{apiErr?.code === "not_configured" ? (
				<ChromeAutoDetect onEnabled={() => query.refetch()} />
			) : null}
		</div>
	) : (
		<img
			src={query.data?.dataUrl}
			srcSet={`${query.data?.dataUrl} 2x`}
			alt={t("cards.preview.imageAlt")}
			className={
				frame
					? "bn-anim-fade-in max-w-full rounded-xl shadow-[0_6px_20px_rgba(0,0,0,0.14)]"
					: "bn-anim-fade-in max-h-full max-w-full rounded-lg object-contain shadow-[0_4px_14px_rgba(0,0,0,0.12)]"
			}
		/>
	);

	const sampleReason = query.data?.sampleReason;
	const reasonLine = sampleReason ? (
		<div className="mt-2 text-center text-bn-xs text-bn-text-tertiary">
			{t("cards.preview.sampleBecause", { reason: sampleReason })}
		</div>
	) : null;
	// 全家福格子复用裸图模式:不套大边框,缩放填满父格(父格定高 + overflow-hidden)。
	if (!frame) {
		return (
			<div className="flex h-full w-full flex-col items-center justify-center">
				{body}
				{reasonLine}
			</div>
		);
	}
	return (
		<div className="relative flex min-h-105 flex-col items-center justify-center rounded-bn-card border border-bn-border p-7">
			{body}
			{reasonLine}
		</div>
	);
}

/**
 * 预览内容 + 测试推送(合并卡)—— 上半编辑该类型的预览内容(全局可改 mock,per-UP 用真实
 * 数据),下半把当前预览卡片(草稿样式 + 皮肤 + 类型 + 内容)渲染成图片推给所选 PushTarget。
 * 所见即所推:用的是当前预览正在调的草稿,无需先保存。
 */
function TestPushCard({
	programs,
	membershipAvailable,
	kind,
	style,
	pushContent,
	cardSkin,
	cardSkinKnobs,
	mockContent,
	setMockContent,
	realData,
	realDataLabel,
	subscriptions,
}: {
	kind: PreviewKind;
	style: PreviewStyle;
	/** 已解析的预览/推送内容载荷(`previewContentOf`,与预览同一份)。 */
	pushContent: Record<string, unknown>;
	programs: readonly MembershipProgram[];
	membershipAvailable: boolean;
	/** 与预览同一份(`previewSkin` / `previewKnobs`):全局作用域不传,per-UP 传这位 UP 的皮肤与草稿旋钮。 */
	cardSkin?: string;
	cardSkinKnobs?: CardSkinKnobsBySkin;
	/** 可编辑的 mock 内容状态(供上半内容编辑)。 */
	mockContent: PreviewContent;
	setMockContent: React.Dispatch<React.SetStateAction<PreviewContent>>;
	realData?: boolean;
	realDataLabel?: string;
	/** 全局作用域「从订阅里挑一条」的候选。 */
	subscriptions: readonly Subscription[];
}) {
	const t = useT();
	const connectionsQuery = useQuery(CONNECTIONS_QUERY);
	const targetsQuery = useQuery(TARGETS_QUERY);
	const targets = useMemo(
		() => (targetsQuery.data ?? []).filter((target) => target.enabled),
		[targetsQuery.data],
	);
	const [targetId, setTargetId] = useState("");
	useEffect(() => {
		// 目标列表到位后默认选第一个;所选目标被删 / 停用则回退到第一个。
		const first = targets[0];
		if (first && !targets.some((target) => target.id === targetId)) setTargetId(first.id);
	}, [targets, targetId]);

	const push = useMutation({
		mutationFn: async (submitted: {
			targetId: string;
			kind: PreviewKind;
			style: PreviewStyle;
			content: Record<string, unknown>;
			cardSkin?: string;
			cardSkinKnobs?: CardSkinKnobsBySkin;
		}) => {
			// 同 PreviewImage 的过渡注释:版式已归皮肤,这一轮一个字也不传 layout。
			const res = await api.post<TestPushResponse>("/api/cards/test", submitted);
			// 没送达是 200 + 失败那一支,`message` 就是对端的原话。
			if (!res.ok) throw new ApiError(200, res, res.message);
			return res;
		},
	});

	return (
		<GlassBox
			title={t("cards.testPush.title")}
			subtitle={t("cards.testPush.subtitle")}
			accent={SECTION_ACCENT.capability}
			icon={<Icon.bell size={14} />}
			badge="test"
		>
			<PreviewContentFields
				programs={programs}
				kind={kind}
				content={mockContent}
				setContent={setMockContent}
				realData={realData}
				realDataLabel={realDataLabel}
				subscriptions={subscriptions}
			/>
			<div className="my-3 border-t border-bn-border-subtle" />
			<Field code="targetId" full>
				<TSelect
					full
					value={targetId}
					onChange={setTargetId}
					disabled={targets.length === 0}
					options={
						targets.length === 0
							? [{ value: "", label: t("cards.testPush.noTargets") }]
							: targets.map((target) => targetDisplay(target, connectionsQuery.data ?? []))
					}
				/>
			</Field>
			<div className="pt-2.5">
				<Btn
					variant="primary"
					size="sm"
					full
					onClick={() =>
						push.mutate({ targetId, kind, style, content: pushContent, cardSkin, cardSkinKnobs })
					}
					disabled={push.isPending || !targetId || (kind === "membership" && !membershipAvailable)}
				>
					{push.isPending ? t("cards.testPush.pushing") : t("cards.testPush.button")}
				</Btn>
				{push.isError ? (
					<div className="mt-2 text-bn-xs text-bn-danger-text">
						{t("cards.testPush.failed", {
							reason: (push.error as ApiError)?.message ?? t("cards.preview.unknownError"),
						})}
					</div>
				) : push.isSuccess ? (
					<div className="mt-2 text-bn-xs text-bn-success-text">
						{t("cards.testPush.delivered", { ms: push.data.latencyMs })}
						{push.data.sampleReason ? (
							<div className="text-bn-text-tertiary">
								{t("cards.testPush.sampleBecause", { reason: push.data.sampleReason })}
							</div>
						) : null}
					</div>
				) : null}
			</div>
		</GlassBox>
	);
}

// 背景图选择改用图廊多选组件 GalleryPicker(支持上传 / 删盘 / 轮换序);缩略图 hook
// 抽到 ./cards/useAssetObjectUrl 与之共享。

/**
 * 直播封面继承聚合或全局设置。开启时复制上层列表，关闭时移除覆盖。
 * 显式空列表表示使用来源的直播间封面，仍然算单独设置。
 */
export function PerUpCoverSection({
	base,
	fromGroup,
	value,
	onChange,
	onAssetDeleted,
}: {
	base: string[];
	fromGroup?: boolean;
	value: string[] | undefined;
	onChange: (next: string[] | undefined) => void;
	/** 封面图删盘回调,透传给 GalleryPicker(Cards 页借它清扫其他草稿)。 */
	onAssetDeleted?: (id: string) => void;
}) {
	const t = useT();
	const active = value !== undefined;
	const source = fromGroup ? t("cards.badgeGroup") : t("cards.cover.badgeInherit");
	const toggleOverride = (on: boolean) => {
		onChange(on ? [...base] : undefined);
	};
	return (
		<GlassBox
			title={t("cards.cover.title")}
			subtitle={t("cards.cover.perSubSubtitle")}
			accent={KIND_META.live.tone}
			icon={<Icon.live size={14} />}
			badge={active ? t("cards.cover.badgeOwn") : source}
			right={<Toggle value={active} onChange={toggleOverride} />}
		>
			{active ? (
				<Field code="liveCoverImageIds" full>
					<GalleryPicker
						value={value ?? []}
						onChange={(next) => onChange(next)}
						onAssetDeleted={onAssetDeleted}
						emptyHint={t("cards.cover.emptyHint")}
						singleHint={t("cards.cover.singleHint")}
					/>
				</Field>
			) : (
				<InheritNote>
					{base.length === 0
						? t("cards.cover.inheritNone", { source })
						: fromGroup
							? t("cards.cover.inheritGroupCount", { count: base.length })
							: t("cards.cover.inheritCount", { count: base.length })}
				</InheritNote>
			)}
		</GlassBox>
	);
}

type PostMaxLinesMode = "default" | "unlimited" | "custom";

function postMaxLinesModeOf(value: number | undefined): PostMaxLinesMode {
	if (value === undefined) return "default";
	return value === 0 ? "unlimited" : "custom";
}

function PostMaxLinesControl({
	value,
	onChange,
	allowDefault,
}: {
	value: number | undefined;
	onChange: (next: number | undefined) => void;
	allowDefault: boolean;
}) {
	const t = useT();
	const mode = postMaxLinesModeOf(value);
	const [lastCustomLines, setLastCustomLines] = useState<number>(() =>
		value !== undefined && value > 0 ? value : DEFAULT_POST_MAX_LINES,
	);
	useEffect(() => {
		if (value !== undefined && value > 0) setLastCustomLines(value);
	}, [value]);

	const options: { value: PostMaxLinesMode; label: string }[] = [
		...(allowDefault
			? [{ value: "default" as const, label: t("cards.postMaxLines.modeDefault") }]
			: []),
		{ value: "unlimited" as const, label: t("cards.postMaxLines.modeUnlimited") },
		{ value: "custom" as const, label: t("cards.postMaxLines.modeCustom") },
	];

	return (
		<div className="flex flex-col gap-3">
			<Picker
				value={mode}
				onChange={(nextMode) => {
					if (nextMode === "default") {
						onChange(undefined);
					} else if (nextMode === "unlimited") {
						onChange(0);
					} else {
						onChange(value !== undefined && value > 0 ? value : lastCustomLines);
					}
				}}
				options={options}
			/>
			{mode === "custom" ? (
				<Field
					code="postMaxLines"
					label={t("cards.postMaxLines.linesLabel")}
					hint={t("cards.postMaxLines.linesHint", { max: POST_MAX_LINES_MAX })}
					full
				>
					<TNum
						value={value ?? lastCustomLines}
						onChange={(next) => {
							if (!Number.isFinite(next)) return;
							const clamped = Math.max(1, Math.min(POST_MAX_LINES_MAX, Math.floor(next)));
							setLastCustomLines(clamped);
							onChange(clamped);
						}}
						min={1}
						max={POST_MAX_LINES_MAX}
						step={1}
						width={96}
						suffix={t("cards.postMaxLines.unit")}
						ariaLabel={t("cards.postMaxLines.linesLabel")}
					/>
				</Field>
			) : null}
		</div>
	);
}

function PerUpPostMaxLinesSection({
	base,
	fromGroup,
	value,
	onChange,
}: {
	base: number | undefined;
	fromGroup: boolean;
	value: number | undefined;
	onChange: (next: number | undefined) => void;
}) {
	const t = useT();
	const active = value !== undefined;
	const source = fromGroup ? t("cards.badgeGroup") : t("cards.postMaxLines.badgeInherit");
	const toggleOverride = (on: boolean) => {
		onChange(on ? (base ?? 0) : undefined);
	};
	return (
		<div data-code="postMaxLines" className="rounded-bn-card">
			<GlassBox
				title={t("cards.postMaxLines.title")}
				subtitle={t("cards.postMaxLines.perSubSubtitle")}
				accent={KIND_META.post.tone}
				icon={<Icon.dyn size={14} />}
				badge={active ? t("cards.postMaxLines.badgeOwn") : source}
				right={<Toggle value={active} onChange={toggleOverride} />}
			>
				{active ? (
					<PostMaxLinesControl
						value={value}
						onChange={(next) => onChange(next)}
						allowDefault={false}
					/>
				) : (
					<InheritNote>
						{base === undefined
							? t("cards.postMaxLines.inheritDefault")
							: base === 0
								? t("cards.postMaxLines.inheritUnlimited", { source })
								: t("cards.postMaxLines.inheritCount", { count: base, source })}
					</InheritNote>
				)}
			</GlassBox>
		</div>
	);
}

/**
 * 「这条预览用的是真实数据」的绿色说明条。四个 kind 分支各自写了一遍,连
 * `realDataLabel` 缺省时的那句兜底也抄了两份;局部收编后又与 FontPicker /
 * SubscriptionDialog 的旁注各配各的圆角 —— 观感统一升进了库的 {@link HintNote},这里
 * 只剩「这条旁注是报喜档」这层领域语义。
 */
function RealDataNote({ children }: { children: React.ReactNode }) {
	return <HintNote tone="success">{children}</HintNote>;
}

/** 「这一档的某些样式不归你管」的中性说明条 —— SC 与上舰各一条。 */
function KindHintNote({ children }: { children: React.ReactNode }) {
	return <HintNote>{children}</HintNote>;
}

/**
 * 「预览内容」框 —— 卡片类型切换 + 各类型的 mock/真实内容字段。与作用域无关
 * (预览的是哪类卡片、用什么内容,跟改谁的样式独立)。
 */
function PreviewContentFields({
	programs,
	kind,
	content,
	setContent,
	realData = false,
	realDataLabel,
	subscriptions,
}: {
	kind: PreviewKind;
	programs: readonly MembershipProgram[];
	content: PreviewContent;
	setContent: React.Dispatch<React.SetStateAction<PreviewContent>>;
	/** per-UP 作用域:仅类型选择,不提供 mock 内容编辑(用该 UP 真实数据)。 */
	realData?: boolean;
	realDataLabel?: string;
	/** 全局作用域「从订阅里挑一条」的候选。 */
	subscriptions: readonly Subscription[];
}) {
	const t = useT();
	const sourceEntries = useSources().data?.sources;
	const setPost = (next: Partial<PreviewContent["post"]>) =>
		setContent((c) => ({ ...c, post: { ...c.post, ...next } }));
	const setSuperchat = (next: Partial<PreviewContent["superchat"]>) =>
		setContent((c) => ({ ...c, superchat: { ...c.superchat, ...next } }));
	const setMembership = (next: Partial<PreviewContent["membership"]>) =>
		setContent((c) => ({ ...c, membership: { ...c.membership, ...next } }));

	return (
		<>
			{kind === "membership" ? (
				<>
					<Field code="program" label={t("cards.content.program")}>
						<TSelect
							value={content.membership.program}
							onChange={(program) =>
								setMembership({
									program,
									tierKey: membershipTiersOf(programs, program)[0]?.key ?? "",
								})
							}
							options={programs.map((program) => ({ value: program.id, label: program.name }))}
						/>
					</Field>
					<Field code="tierKey">
						<TSelect
							value={content.membership.tierKey}
							onChange={(tierKey) => setMembership({ tierKey })}
							options={membershipTiersOf(programs, content.membership.program).map((tier) => ({
								value: tier.key,
								label: tier.name,
							}))}
						/>
					</Field>
				</>
			) : null}
			{/* 卡片类型由左侧「卡片类型」导航选择;此处只显示当前类型的内容字段。 */}
			{kind === "change" ? (
				<Field code="scene">
					<TSelect
						value={content.change.scene}
						onChange={(scene) => setContent((c) => ({ ...c, change: { scene } }))}
						options={CARD_PREVIEW_SCENES.change.map(({ id, label }) => ({ value: id, label }))}
					/>
				</Field>
			) : realData ? (
				kind === "post" ? (
					// per-UP 作品:仍用这条订阅的真实作品,但可选渲染「第几条」。
					<>
						<Field code="nth">
							<TInput
								value={String(content.post.nth)}
								onChange={(v) => {
									const n = Number.parseInt(v, 10);
									setPost({ nth: Number.isFinite(n) && n > 0 ? n : 1 });
								}}
								placeholder="1"
							/>
						</Field>
						<RealDataNote>{realDataLabel ?? t("cards.preview.realDataNote")}</RealDataNote>
					</>
				) : (
					<RealDataNote>
						{kind === "live"
							? (realDataLabel ?? t("cards.preview.realDataNote"))
							: t("cards.preview.messageNote")}
					</RealDataNote>
				)
			) : kind === "live" || kind === "post" ? (
				// 全局:从订阅里挑一条(可不挑)。挑了且它的来源能出真实预览,就画真数据;不挑画示例。
				<>
					<Field code="subscriptionId">
						<TSelect
							value={content.subscriptionId}
							onChange={(subscriptionId) => setContent((c) => ({ ...c, subscriptionId }))}
							options={[
								{ value: "", label: t("cards.preview.noSubscription") },
								...subscriptions.map((sub) => ({
									value: sub.id,
									label: displayName(sub, subscriptionPlatformOf(sub.identity, sourceEntries)),
								})),
							]}
						/>
					</Field>
					{kind === "post" && content.subscriptionId ? (
						<Field code="nth">
							<TInput
								value={String(content.post.nth)}
								onChange={(v) => {
									const n = Number.parseInt(v, 10);
									setPost({ nth: Number.isFinite(n) && n > 0 ? n : 1 });
								}}
								placeholder="1"
							/>
						</Field>
					) : null}
				</>
			) : kind === "superchat" ? (
				<>
					<Field code="text" full>
						<TArea
							value={content.superchat.text}
							onChange={(v) => setSuperchat({ text: v })}
							placeholder={t("cards.content.superchatPlaceholder")}
							rows={3}
						/>
					</Field>
					<Field
						code="amount"
						label={t("cards.content.superchatAmount")}
						hint={t("cards.content.superchatAmountHint")}
						full
					>
						<TInput
							value={String(content.superchat.amount)}
							onChange={(v) => {
								const n = Number.parseInt(v, 10);
								setSuperchat({ amount: Number.isFinite(n) && n > 0 ? n : 30 });
							}}
							placeholder="30"
						/>
					</Field>
					<Field code="rank" label={t("cards.content.superchatRank")} full>
						<Picker
							value={content.superchat.rank}
							onChange={(rank) => setSuperchat({ rank })}
							options={[1, 2, 3, 4, 5, 6].map((rank) => ({ value: rank, label: String(rank) }))}
						/>
					</Field>
					<Field code="durationSec" label={t("cards.content.superchatDuration")} full>
						<TNum
							value={content.superchat.durationSec}
							onChange={(durationSec) =>
								setSuperchat({ durationSec: Math.max(0, Math.floor(durationSec)) })
							}
							min={0}
							ariaLabel={t("cards.content.superchatDuration")}
						/>
					</Field>
					<KindHintNote>{t("cards.content.superchatHint")}</KindHintNote>
				</>
			) : (
				<>
					<Field
						label={t("cards.content.memberNameLabel")}
						code="text"
						hint={t("cards.content.memberNameHint")}
					>
						<TArea
							value={content.membership.text}
							onChange={(v) => setMembership({ text: v })}
							placeholder={t("cards.content.memberNamePlaceholder")}
							rows={2}
						/>
					</Field>
					<KindHintNote>{t("cards.content.membershipHint")}</KindHintNote>
				</>
			)}
		</>
	);
}

/** 预览列的头行:左粗标题 + 右小字说明 —— 全家福与单卡两分支此前各抄一份。 */
function PreviewHead({ title, note }: { title: React.ReactNode; note: React.ReactNode }) {
	return (
		<div className="flex items-center justify-between text-bn-base text-bn-text-primary">
			<span className="font-bold">{title}</span>
			<span className="text-bn-xs font-normal text-bn-text-secondary">{note}</span>
		</div>
	);
}

/** 该作用域是否单独设了直播封面(`overrides.cards.liveCoverImageIds`;空列表也算 —— 那是「不用自定义封面」)。 */
function hasCoverOverride(owner: { overrides: SubscriptionOverrides }): boolean {
	return owner.overrides.cards?.liveCoverImageIds !== undefined;
}
/** 该作用域是否单独设了作品正文行数上限(`overrides.cards.postMaxLines`)。 */
function hasPostMaxLinesOverride(owner: { overrides: SubscriptionOverrides }): boolean {
	return owner.overrides.cards?.postMaxLines !== undefined;
}
/** 该作用域单独拧过皮肤旋钮没有(非空才算;按皮肤 id 分层,哪一套拧过都算)。 */
function hasCardSkinKnobs(owner: { overrides: SubscriptionOverrides }): boolean {
	const k = owner.overrides.cardSkinKnobs;
	return k !== undefined && Object.keys(k).length > 0;
}
/** 该作用域已覆盖的卡片切片数(0..4),供 ScopeTabs 计数徽章。 */
function cardOverrideCount(owner: { overrides: SubscriptionOverrides }): number {
	return (
		(hasCoverOverride(owner) ? 1 : 0) +
		(hasPostMaxLinesOverride(owner) ? 1 : 0) +
		(owner.overrides.cardSkin ? 1 : 0) +
		(hasCardSkinKnobs(owner) ? 1 : 0)
	);
}
function hasCardCustomization(owner: { overrides: SubscriptionOverrides }): boolean {
	return (
		hasCoverOverride(owner) ||
		hasPostMaxLinesOverride(owner) ||
		owner.overrides.cardSkin !== undefined ||
		hasCardSkinKnobs(owner)
	);
}

/** 按皮肤 id 逐枚合并两层旋钮覆盖(顶层优先),并去掉空层。 */
function mergeKnobLayers(
	base?: CardSkinKnobsBySkin,
	top?: CardSkinKnobsBySkin,
): CardSkinKnobsBySkin {
	const out: CardSkinKnobsBySkin = {};
	const skinIds = new Set([...Object.keys(base ?? {}), ...Object.keys(top ?? {})]);
	for (const skinId of skinIds) {
		const merged = { ...(base?.[skinId] ?? {}), ...(top?.[skinId] ?? {}) };
		if (Object.keys(merged).length > 0) out[skinId] = merged;
	}
	return out;
}

/** 仅移除卡片三片覆盖,保留其他 overrides(如 rules/ai)。聚合 PATCH 不收 null 哨兵。 */
function stripCardOverrides(existing: SubscriptionOverrides): SubscriptionOverrides {
	const { cards: _cards, cardSkin: _cardSkin, cardSkinKnobs: _cardSkinKnobs, ...rest } = existing;
	return rest;
}

/** 用草稿中的卡片覆盖整体替换卡片三片,保留非卡片切片,绝不带 null。 */
function withCardOverrides(
	existing: SubscriptionOverrides,
	next: {
		liveCoverImageIds: string[] | undefined;
		postMaxLines: number | undefined;
		cardSkin: string | undefined;
		cardSkinKnobs: CardSkinKnobsBySkin;
	},
): SubscriptionOverrides {
	const out: SubscriptionOverrides = { ...stripCardOverrides(existing) };
	const cards: NonNullable<SubscriptionOverrides["cards"]> = {};
	if (next.liveCoverImageIds !== undefined) cards.liveCoverImageIds = next.liveCoverImageIds;
	if (next.postMaxLines !== undefined) cards.postMaxLines = next.postMaxLines;
	if (Object.keys(cards).length > 0) out.cards = cards;
	if (next.cardSkin !== undefined) out.cardSkin = next.cardSkin;
	const knobs = mergeKnobLayers(undefined, next.cardSkinKnobs);
	if (Object.keys(knobs).length > 0) out.cardSkinKnobs = knobs;
	return out;
}

export default function Cards() {
	const qc = useQueryClient();
	const globalsQuery = useCoreSettings();
	const subsQuery = useQuery(SUBSCRIPTIONS_QUERY);
	const groups = useSubscriptionGroups(subsQuery.data);
	const groupList = useMemo(() => [...groups.byId.values()], [groups.byId]);
	const [searchParams, setSearchParams] = useSearchParams();

	const [scope, setScope] = useResourceState<Scope>("cards.scope", "__global");
	// 客户端临时添加(还没设覆盖)的 sub.id / group.id;刷新即清空。
	const [addedSubIds, setAddedSubIds] = useResourceState<Set<string>>(
		"cards.added",
		() => new Set(),
	);
	const [addedGroupIds, setAddedGroupIds] = useResourceState<Set<string>>(
		"cards.addedGroups",
		() => new Set(),
	);
	const [pendingRemoval, setPendingRemoval] = useState<Subscription | null>(null);
	const [pendingGroupRemoval, setPendingGroupRemoval] = useState<SubscriptionGroup | null>(null);

	// 全局草稿:出图总开关 + 直播封面
	const [gCards, setGCards] = useSettingsDraft(globalsQuery.data?.defaults.cards, "cards.settings");
	// 皮肤旋钮的覆盖,按皮肤 id 分层(ADR-0014 决策 16 的 🔗)。全局那一份,不分卡种;
	// 每位 UP 自己那层见下面的 `puKnobs`。
	const globalKnobsBaseline = useMemo(
		() => (globalsQuery.data ? (globalsQuery.data.defaults.cardSkinKnobs ?? {}) : undefined),
		[globalsQuery.data],
	);
	const [globalKnobsDraft, setGSkinKnobs] = useSettingsDraft(globalKnobsBaseline, "cards.knobs");
	const gSkinKnobs = useMemo(() => globalKnobsDraft ?? {}, [globalKnobsDraft]);

	// 删盘后清扫页面上所有仍引用该 id 的封面草稿(全局 / per-UP)。picker 自身的 onChange 只清
	// 它绑定的那一个;另一份草稿若攥着这个 id 不放,下次保存就落盘成悬空引用(封面是幽灵占轮换位)。
	// 服务端 409 只拦「已保存配置」里的引用,未保存草稿只能靠这里。
	const sweepDeletedAsset = (id: string) => {
		setGCards((c) =>
			c ? { ...c, liveCoverImageIds: removeFromGallery(c.liveCoverImageIds, id) } : c,
		);
		setPerSubDraft((d) =>
			d
				? {
						...d,
						liveCoverImageIds: d.liveCoverImageIds
							? removeFromGallery(d.liveCoverImageIds, id)
							: d.liveCoverImageIds,
					}
				: d,
		);
	};

	// 左侧导航:「全局」(基准通用样式)或某卡片类型。与作用域无关。
	const t = useT();
	const sourceEntries = useSources().data?.sources;
	const [activeTab, setActiveTab] = useResourceState<"__global" | PreviewKind>(
		"cards.tab",
		"__global",
	);
	const [content, setContent] = useResourceState<PreviewContent>(
		"cards.preview",
		DEFAULT_PREVIEW_CONTENT,
	);

	// 按订阅/聚合覆盖卡片皮肤与旋钮对所有订阅开放(ADR-0021 决策 12):真数据由各自的来源出,来源没有真实预览就画示例。
	const allSubs = useMemo(() => subsQuery.data ?? [], [subsQuery.data]);
	const groupEntries = useMemo(() => {
		const map = new Map<string, { group: SubscriptionGroup; members: Subscription[] }>();
		for (const group of groupList) {
			const members = allSubs.filter((sub) => sub.subscriptionGroupId === group.id);
			if (members.length > 0) map.set(group.id, { group, members });
		}
		return map;
	}, [groupList, allSubs]);
	const isGlobalScope = scope === "__global";
	const isGroupScope = scope.startsWith("group:");
	const focusedGroupId = isGroupScope ? scope.slice("group:".length) : undefined;
	const focusedGroupEntry = focusedGroupId ? groupEntries.get(focusedGroupId) : undefined;
	const focusedGroup = focusedGroupEntry?.group;
	const focusedSub =
		!isGlobalScope && !isGroupScope ? allSubs.find((s) => s.id === scope) : undefined;
	const focusedOwner = focusedGroup ?? focusedSub;
	const memberGroup = focusedSub?.subscriptionGroupId
		? groups.byId.get(focusedSub.subscriptionGroupId)
		: undefined;
	// 来源接口把内置来源排在拓展前面。
	const defaultSourceKey = sourceEntries?.[0]?.key;
	const [sourceKey, setSourceKey] = useResourceState<string | undefined>(
		"cards.preview.source",
		undefined,
	);
	const previewSources =
		sourceEntries?.filter(
			(source) =>
				(source.status === "running" || source.key === defaultSourceKey) &&
				PREVIEW_KINDS.some((kind) => supportsPreview(source.descriptor.supportedFeatures, kind)),
		) ?? [];
	const selectedSource = isGlobalScope
		? (previewSources.find((source) => source.key === sourceKey) ??
			previewSources.find((source) => source.key === defaultSourceKey))
		: undefined;
	const previewSourceKey = isGlobalScope ? (selectedSource?.key ?? defaultSourceKey) : undefined;
	const previewSource =
		selectedSource ?? sourceEntries?.find((s) => s.key === focusedSub?.identity.sourceKey);
	const previewKinds = (() => {
		if (previewSource)
			return PREVIEW_KINDS.filter((kind) =>
				supportsPreview(previewSource.descriptor.supportedFeatures, kind),
			);
		if (!focusedGroupEntry || !sourceEntries) return PREVIEW_KINDS;
		const features = new Set<FeatureKey>();
		for (const member of focusedGroupEntry.members) {
			const source = sourceEntries.find((s) => s.key === member.identity.sourceKey);
			if (!source) return PREVIEW_KINDS;
			for (const feature of source.descriptor.supportedFeatures) features.add(feature);
		}
		const supported = [...features];
		const matched = PREVIEW_KINDS.filter((kind) => supportsPreview(supported, kind));
		return matched.length ? matched : PREVIEW_KINDS;
	})();
	const selectedTab =
		activeTab !== "__global" && previewKinds.includes(activeTab) ? activeTab : "__global";
	const isGlobalTab = selectedTab === "__global";
	const kind: PreviewKind = isGlobalTab ? "live" : selectedTab;
	const previewSubscriptions = previewSourceKey
		? allSubs.filter((sub) => sub.identity.sourceKey === previewSourceKey)
		: allSubs;

	// 选中聚合/UP 的存储覆盖 → 编辑草稿。
	const seededPuCover = focusedOwner?.overrides.cards?.liveCoverImageIds;
	const seededPuPostMaxLines = focusedOwner?.overrides.cards?.postMaxLines;
	const seededPuSkin = focusedOwner?.overrides.cardSkin;
	const seededPuKnobs = useMemo<CardSkinKnobsBySkin>(
		() => focusedOwner?.overrides.cardSkinKnobs ?? {},
		[focusedOwner?.overrides.cardSkinKnobs],
	);

	const perSubBaseline = useMemo(
		() =>
			focusedOwner
				? {
						liveCoverImageIds: seededPuCover,
						postMaxLines: seededPuPostMaxLines,
						cardSkin: seededPuSkin,
						cardSkinKnobs: seededPuKnobs,
					}
				: undefined,
		[focusedOwner, seededPuCover, seededPuPostMaxLines, seededPuSkin, seededPuKnobs],
	);
	// 每个作用域单独识别基线；管理返回时合并新快照，显式切作用域仍从该作用域重新开始。
	const [perSubDraft, setPerSubDraft] = useSettingsDraft(
		perSubBaseline,
		isGroupScope ? `cards.group.${focusedGroupId ?? ""}` : `cards.subscription.${scope}`,
	);
	const puCover = perSubDraft?.liveCoverImageIds;
	const puPostMaxLines = perSubDraft?.postMaxLines;
	const puSkin = perSubDraft?.cardSkin;
	const puKnobs = useMemo(() => perSubDraft?.cardSkinKnobs ?? {}, [perSubDraft?.cardSkinKnobs]);
	const setPuCover = (liveCoverImageIds: string[] | undefined) =>
		setPerSubDraft((d) => (d ? { ...d, liveCoverImageIds } : d));
	const setPuPostMaxLines = (postMaxLines: number | undefined) =>
		setPerSubDraft((d) => (d ? { ...d, postMaxLines } : d));
	const setPuSkin = (cardSkin: string | undefined) =>
		setPerSubDraft((d) => (d ? { ...d, cardSkin } : d));
	const setPuKnobs = (cardSkinKnobs: CardSkinKnobsBySkin) =>
		setPerSubDraft((d) => (d ? { ...d, cardSkinKnobs } : d));

	// 支持 `/cards?group=<groupId>` 深链跳转
	const groupParam = searchParams.get("group");
	useEffect(() => {
		if (!groupParam || !groups.byId.has(groupParam)) return;
		if (!groupEntries.has(groupParam)) return;
		setAddedGroupIds((set) => {
			const next = new Set(set);
			next.add(groupParam);
			return next;
		});
		setScope(`group:${groupParam}`);
		setSearchParams(
			(prev) => {
				prev.delete("group");
				return prev;
			},
			{ replace: true },
		);
	}, [groupParam, groups.byId, groupEntries, setAddedGroupIds, setScope, setSearchParams]);

	// 选中的聚合或 UP 从列表消失 → 回退全局。
	useEffect(() => {
		if (isGroupScope) {
			if (subsQuery.data && !groups.loading && !focusedGroupEntry) {
				setScope("__global");
			}
			return;
		}
		if (!isGlobalScope && subsQuery.data && !allSubs.some((s) => s.id === scope)) {
			setScope("__global");
		}
	}, [
		isGlobalScope,
		isGroupScope,
		scope,
		subsQuery.data,
		groups.loading,
		focusedGroupEntry,
		allSubs,
		setScope,
	]);

	const saveGlobal = useMutation({
		mutationFn: async (payload: { cards: CardsSettings; cardSkinKnobs: CardSkinKnobsBySkin }) => {
			// 只挑本页真正编辑的 scope 做 diff —— 下发全量会让服务端的 enable-check
			// 每次保存都跑一遍 puppeteer 启动 + chat.completions 探针。草稿里消失的键
			// 由 buildPatch 自动变成显式 null,不必再逐个记着手写。
			const base = globalsQuery.data;
			await patchCoreSettings(
				buildPatch(
					{
						defaults: {
							cards: payload.cards,
							// 「还原」一枚旋钮是把键删掉,而删除只有走 buildPatch 的 diff 才发得出去
							// (草稿里没了 + 基线里有 → 显式 null)。手写 payload 的话那个键只是
							// 「不出现」= 服务端读作「别动」,于是还原永远不生效。
							cardSkinKnobs: payload.cardSkinKnobs,
						},
					},
					{
						defaults: {
							cards: base?.defaults.cards,
							cardSkinKnobs: base?.defaults.cardSkinKnobs ?? {},
						},
					},
				),
			);
			// 旋钮变没变要在这儿算:这是**保存前**那份基线,onSuccess 里 globals 已经在重取了。
			return {
				knobsChanged:
					walkTreeDiff(base?.defaults.cardSkinKnobs ?? {}, payload.cardSkinKnobs).length > 0,
			};
		},
		onSuccess: (res) => {
			void qc.invalidateQueries({ queryKey: SETTINGS_KEY });
			// 旋钮**不进预览 spec** —— 服务端出图时自己从 globals 里读那一层。于是拧完保存,
			// `["card-preview", spec]` 这个 key 一个字都没变,react-query 端出来的还是保存前
			// 那张图,看着就是「拧了没反应」。别的卡片设置没这个毛病:它们本来就在 spec 里,
			// 编辑当场就重画了。按需作废 —— 无条件作废等于每次保存白跑一遍 puppeteer。
			if (res.knobsChanged) void qc.invalidateQueries({ queryKey: ["card-preview"] });
		},
	});

	// per-UP 保存:只下发卡片那几片(缺席键 = 不改其它 slice;null = 清除)。
	const savePerUp = useMutation({
		mutationFn: async (sub: Subscription) => {
			const nextCards: Record<string, unknown> = {};
			if (puCover !== undefined) nextCards.liveCoverImageIds = puCover;
			if (puPostMaxLines !== undefined) nextCards.postMaxLines = puPostMaxLines;
			await api.patch<Subscription>(`/api/subscriptions/${sub.id}`, {
				overrides: {
					// 卡片覆盖:任一有值(含空封面列表 / postMaxLines = 0)→ 与该 UP 服务端当前值做 diff
					// (谁关了就变显式 null);都没开 = 「跟随全局」→ 显式 null 把 `cards` 整个清掉(undefined
					// 在 JSON 里表达不出来,键消失只会被读作「不改」,清不掉)。
					cards:
						Object.keys(nextCards).length > 0
							? buildPatch(nextCards, sub.overrides.cards ?? {})
							: null,
					// 「跟随全局」= 把这个键清掉。同上,必须落成显式 null 才是删除哨兵。
					cardSkin: puSkin ?? null,
					// 旋钮:一枚都不剩 → 整份 null(不留空壳);还有 → 与服务端当前值做 diff,「还原」掉的
					// 那一枚由 buildPatch 变成显式 null(键消失 = 不改,还原就永远不生效)。
					cardSkinKnobs:
						Object.keys(puKnobs).length > 0
							? buildPatch(puKnobs, sub.overrides.cardSkinKnobs ?? {})
							: null,
				},
			});
		},
		onSuccess: () => qc.invalidateQueries({ queryKey: ["subscriptions"] }),
	});

	const saveGroup = useMutation({
		mutationFn: async (group: SubscriptionGroup) => {
			await api.patch<SubscriptionGroup>(`${GROUPS_PATH}/${group.id}`, {
				overrides: withCardOverrides(group.overrides, {
					liveCoverImageIds: puCover,
					postMaxLines: puPostMaxLines,
					cardSkin: puSkin,
					cardSkinKnobs: puKnobs,
				}),
			});
		},
		onSuccess: () => {
			void qc.invalidateQueries({ queryKey: GROUPS_QUERY_KEY });
			void qc.invalidateQueries({ queryKey: SUBSCRIPTIONS_QUERY.queryKey });
		},
	});

	const removeCardCustomization = useMutation({
		mutationFn: async (sub: Subscription) =>
			api.patch<Subscription>(`/api/subscriptions/${sub.id}`, {
				overrides: { cards: null, cardSkin: null, cardSkinKnobs: null },
			}),
		onSuccess: () => qc.invalidateQueries({ queryKey: ["subscriptions"] }),
	});

	const removeGroupCardCustomization = useMutation({
		mutationFn: async (group: SubscriptionGroup) =>
			api.patch<SubscriptionGroup>(`${GROUPS_PATH}/${group.id}`, {
				overrides: stripCardOverrides(group.overrides),
			}),
		onSuccess: () => {
			void qc.invalidateQueries({ queryKey: GROUPS_QUERY_KEY });
			void qc.invalidateQueries({ queryKey: SUBSCRIPTIONS_QUERY.queryKey });
		},
	});

	// Tab 栏:已有卡片覆盖 / 本轮客户端添加的聚合与 sub。
	const toScopeGroupItem = (entry: {
		group: SubscriptionGroup;
		members: Subscription[];
	}): ScopeGroupItem => {
		const face =
			entry.members.find((m) => m.id === entry.group.avatarSubscriptionId) ?? entry.members[0];
		return {
			id: `group:${entry.group.id}`,
			name: entry.group.name,
			subtitle: t("subs.groups.overview", { count: entry.members.length }),
			color: face
				? subscriptionColor(face, subscriptionPlatformOf(face.identity, sourceEntries))
				: "var(--color-bn-pink)",
			avatarUrl: face ? profileAvatarUrl(face.cachedProfile) : undefined,
			overridesCount: cardOverrideCount(entry.group),
		};
	};
	const tabGroups = [...groupEntries.values()]
		.filter(({ group }) => hasCardCustomization(group) || addedGroupIds.has(group.id))
		.map(toScopeGroupItem);
	const availableGroups = [...groupEntries.values()]
		.filter(({ group }) => !tabGroups.some((item) => item.id === `group:${group.id}`))
		.map(toScopeGroupItem);

	const tabSubs = useMemo(
		() => allSubs.filter((s) => hasCardCustomization(s) || addedSubIds.has(s.id)),
		[allSubs, addedSubIds],
	);
	const availableSubs = useMemo(() => {
		const taken = new Set(tabSubs.map((s) => s.id));
		return allSubs.filter((s) => !taken.has(s.id));
	}, [allSubs, tabSubs]);

	function handleAddGroup(scopeId: string): void {
		const groupId = scopeId.slice("group:".length);
		setAddedGroupIds((set) => {
			const next = new Set(set);
			next.add(groupId);
			return next;
		});
		setScope(scopeId);
	}
	function detachGroup(groupId: string): void {
		setAddedGroupIds((set) => {
			const next = new Set(set);
			next.delete(groupId);
			return next;
		});
		if (scope === `group:${groupId}`) setScope("__global");
	}
	function handleRemoveGroup(scopeId: string): void {
		const groupId = scopeId.slice("group:".length);
		const entry = groupEntries.get(groupId);
		if (!entry) return;
		if (hasCardCustomization(entry.group)) {
			setPendingGroupRemoval(entry.group);
			return;
		}
		detachGroup(groupId);
	}
	function confirmRemoveGroup(): void {
		if (!pendingGroupRemoval) return;
		removeGroupCardCustomization.mutate(pendingGroupRemoval);
		detachGroup(pendingGroupRemoval.id);
		setPendingGroupRemoval(null);
	}

	function handleAddSub(id: string): void {
		setAddedSubIds((set) => {
			const next = new Set(set);
			next.add(id);
			return next;
		});
		setScope(id);
	}
	function detachSub(id: string): void {
		setAddedSubIds((set) => {
			const next = new Set(set);
			next.delete(id);
			return next;
		});
		if (scope === id) setScope("__global");
	}
	function handleRemoveSub(id: string): void {
		const sub = allSubs.find((s) => s.id === id);
		if (sub && hasCardCustomization(sub)) {
			setPendingRemoval(sub);
			return;
		}
		detachSub(id);
	}
	function confirmRemoveSub(): void {
		if (!pendingRemoval) return;
		removeCardCustomization.mutate(pendingRemoval);
		detachSub(pendingRemoval.id);
		setPendingRemoval(null);
	}

	// 灵动岛:单一 hook 按作用域切换,杜绝双挂载抢单槽竞态。
	//
	// 全局那份**不含** cardSkin:换全局皮肤是皮肤库里点一下就生效(PUT /active 直改
	// globals),不是草稿 —— 塞进来只会让灵动岛拿一个永远不脏的键去 diff。
	const globalIslandDraft = useMemo(() => {
		if (gCards === null) return null;
		return { ...gCards, cardSkinKnobs: gSkinKnobs };
	}, [gCards, gSkinKnobs]);
	const globalIslandBaseline = useMemo(() => {
		if (!globalsQuery.data) return null;
		return {
			...globalsQuery.data.defaults.cards,
			cardSkinKnobs: globalsQuery.data.defaults.cardSkinKnobs ?? {},
		};
	}, [globalsQuery.data]);
	const perUpIslandDraft = useMemo(
		() => ({
			liveCoverImageIds: puCover ?? null,
			postMaxLines: puPostMaxLines ?? null,
			cardSkin: puSkin ?? null,
			cardSkinKnobs: puKnobs,
		}),
		[puCover, puPostMaxLines, puSkin, puKnobs],
	);
	const perUpIslandBaseline = useMemo(
		() => ({
			liveCoverImageIds: seededPuCover ?? null,
			postMaxLines: seededPuPostMaxLines ?? null,
			cardSkin: seededPuSkin ?? null,
			cardSkinKnobs: seededPuKnobs,
		}),
		[seededPuCover, seededPuPostMaxLines, seededPuSkin, seededPuKnobs],
	);

	// 聚合预览按卡种挑一个支持该能力的成员(优先头像成员)。
	const groupPreviewMemberFor = (k: PreviewKind): Subscription | undefined => {
		if (!focusedGroupEntry) return undefined;
		const { group, members } = focusedGroupEntry;
		const avatarSub = members.find((m) => m.id === group.avatarSubscriptionId) ?? members[0];
		const supports = (sub: Subscription | undefined) => {
			if (!sub) return false;
			if (!sourceEntries) return true;
			const src = sourceEntries.find((s) => s.key === sub.identity.sourceKey);
			return !src || supportsPreview(src.descriptor.supportedFeatures, k);
		};
		if (supports(avatarSub)) return avatarSub;
		return members.find((m) => supports(m)) ?? avatarSub;
	};

	// 预览内容:全局 = 挑的那条订阅(可不挑)+ 可编辑的示例消息;聚合 = 优先头像成员(不支持该卡种时选支持成员);
	// per-UP = 正在改的这条订阅。真数据由服务端问那条订阅的来源要,取不到就画示例并说原因。
	const previewSubscriptionId = isGlobalScope
		? previewSubscriptions.find((sub) => sub.id === content.subscriptionId)?.id
		: isGroupScope
			? groupPreviewMemberFor(kind)?.id
			: focusedSub?.id;
	const previewSub = allSubs.find((sub) => sub.id === previewSubscriptionId);
	const membershipSources = isGroupScope
		? focusedGroupEntry && sourceEntries
			? sourceEntries.filter((source) =>
					focusedGroupEntry.members.some((m) => m.identity.sourceKey === source.key),
				)
			: sourceEntries
		: (() => {
				const membershipSourceKey = previewSub?.identity.sourceKey ?? selectedSource?.key;
				return membershipSourceKey
					? sourceEntries?.filter((source) => source.key === membershipSourceKey)
					: sourceEntries;
			})();
	const membershipPrograms =
		membershipSources?.flatMap((source) => source.descriptor.membershipPrograms ?? []) ?? [];
	const firstPreviewableProgram = membershipSources
		?.filter((source) => source.status === "running")
		.flatMap((source) => source.descriptor.membershipPrograms ?? [])
		.find((program) => Array.isArray(program.tiers) && program.tiers.length > 0);
	const selectedProgram =
		membershipPrograms.find((program) => program.id === content.membership.program) ??
		firstPreviewableProgram ??
		membershipPrograms[0];
	const membershipTiers = selectedProgram
		? membershipTiersOf(membershipPrograms, selectedProgram.id)
		: [];
	const selectedTier =
		membershipTiers.find((tier) => tier.key === content.membership.tierKey) ?? membershipTiers[0];
	const membershipAvailable = Boolean(
		selectedProgram &&
		selectedTier &&
		membershipSources?.some(
			(source) =>
				source.status === "running" &&
				source.descriptor.membershipPrograms?.some((program) => program.id === selectedProgram.id),
		),
	);
	const resolvedContent = useMemo(
		() => ({
			...content,
			subscriptionId: isGlobalScope ? (previewSubscriptionId ?? "") : content.subscriptionId,
			membership: {
				...content.membership,
				program: selectedProgram?.id ?? "",
				tierKey: selectedTier?.key ?? "",
			},
		}),
		[content, isGlobalScope, previewSubscriptionId, selectedProgram?.id, selectedTier?.key],
	);
	const previewContent = useMemo(
		() => previewContentOf(kind, resolvedContent, previewSubscriptionId, previewSourceKey),
		[kind, resolvedContent, previewSubscriptionId, previewSourceKey],
	);

	const inheritedKnobs = useMemo(
		() =>
			isGroupScope
				? (globalsQuery.data?.defaults.cardSkinKnobs ?? {})
				: mergeKnobLayers(
						globalsQuery.data?.defaults.cardSkinKnobs,
						memberGroup?.overrides.cardSkinKnobs,
					),
		[isGroupScope, globalsQuery.data?.defaults.cardSkinKnobs, memberGroup?.overrides.cardSkinKnobs],
	);

	useDirtyDraft({
		pageKey: isGlobalScope ? "cards" : isGroupScope ? "cards-group" : "cards-perup",
		pageLabel: isGlobalScope
			? t("cards.page.label")
			: isGroupScope
				? t("cards.page.perSubLabel", { name: focusedGroup?.name ?? "" })
				: t("cards.page.perSubLabel", {
						name: focusedSub
							? displayName(focusedSub, subscriptionPlatformOf(focusedSub.identity, sourceEntries))
							: "",
					}),
		draft: isGlobalScope ? globalIslandDraft : focusedOwner ? perUpIslandDraft : null,
		baseline: isGlobalScope ? globalIslandBaseline : focusedOwner ? perUpIslandBaseline : null,
		onSave: async () => {
			if (isGlobalScope) {
				if (gCards !== null) {
					await saveGlobal.mutateAsync({ cards: gCards, cardSkinKnobs: gSkinKnobs });
				}
			} else if (focusedGroup) {
				await saveGroup.mutateAsync(focusedGroup);
			} else if (focusedSub) {
				await savePerUp.mutateAsync(focusedSub);
			}
		},
		onDiscard: () => {
			if (isGlobalScope) {
				if (!globalsQuery.data) return;
				setGCards(globalsQuery.data.defaults.cards);
				setGSkinKnobs(globalsQuery.data.defaults.cardSkinKnobs ?? {});
			} else if (perSubBaseline) {
				setPerSubDraft(perSubBaseline);
			}
		},
	});

	if (!gCards) {
		return <LoadingBlock label={t("cards.page.loading")} />;
	}

	// 三层继承(全局 → 聚合 → 成员):聚合作用域继承全局,成员作用域优先继承所属聚合。
	const groupCards = memberGroup?.overrides.cards;
	const coverBase = groupCards?.liveCoverImageIds ?? gCards.liveCoverImageIds;
	const postMaxLinesBase = groupCards?.postMaxLines ?? gCards.postMaxLines;
	const inheritedSkinId = memberGroup?.overrides.cardSkin;

	// 预览请求带的样式:全局 = 全局样式;聚合 = 聚合覆盖(无则全局);成员 = 成员覆盖(无则聚合再无则全局)。
	const effPostMaxLines = isGlobalScope
		? gCards.postMaxLines
		: (puPostMaxLines ?? postMaxLinesBase);
	const effStyle: PreviewStyle = {
		liveCoverImageIds: isGlobalScope ? gCards.liveCoverImageIds : (puCover ?? coverBase),
		...(effPostMaxLines !== undefined ? { postMaxLines: effPostMaxLines } : {}),
	};
	// 全局 tab:右侧卡片「全家福」,逐类型用同一份生效样式 + 各自内容渲染。
	const familyPreviews = previewKinds
		.filter((fk) => fk !== "membership" || membershipAvailable)
		.map((fk) => ({
			fk,
			style: effStyle,
			content: previewContentOf(
				fk,
				resolvedContent,
				isGroupScope ? groupPreviewMemberFor(fk)?.id : previewSubscriptionId,
				previewSourceKey,
			),
		}));

	/**
	 * 预览要用哪套皮肤。全局作用域不传;聚合传草稿;成员传草稿或继承的聚合皮肤。
	 */
	const previewSkin = isGlobalScope ? undefined : (puSkin ?? inheritedSkinId);
	/** 预览草稿旋钮:成员需折叠聚合旋钮(服务端预览只合并全局 + 请求体)。 */
	const effMemberKnobs =
		!isGlobalScope && !isGroupScope
			? mergeKnobLayers(memberGroup?.overrides.cardSkinKnobs, puKnobs)
			: puKnobs;
	const previewKnobs =
		isGlobalScope || Object.keys(effMemberKnobs).length === 0 ? undefined : effMemberKnobs;
	/** 左侧类型导航的副标题(对齐 Rules 左栏的「label + desc」观感)。 */
	const kindDesc: Record<PreviewKind, string> = {
		live: t("cards.kind.liveDesc"),
		post: t("cards.kind.postDesc"),
		superchat: t("cards.kind.superchatDesc"),
		membership: t("cards.kind.membershipDesc"),
		change: t("cards.kind.changeDesc"),
	};
	const scopeName = isGlobalScope
		? t("cards.preview.scopeGlobal")
		: isGroupScope
			? t("cards.preview.scopeGroup")
			: t("cards.preview.scopeSub");
	const ownerDisplayName = focusedGroup
		? focusedGroup.name
		: focusedSub
			? displayName(focusedSub, subscriptionPlatformOf(focusedSub.identity, sourceEntries))
			: "";

	return (
		<div className="bn-anim-page-in flex flex-col gap-4">
			{/* Hero strip — 全局插件信息 + (仅全局作用域)总开关 */}
			<HeroStrip
				icon={<Icon.eye size={26} />}
				title={
					<>
						{t("cards.hero.title")}
						<Pill color="var(--color-bn-purple)" subtle size="sm">
							image
						</Pill>
					</>
				}
				subtitle={t("cards.hero.subtitle")}
				right={
					isGlobalScope ? (
						<Picker
							value={gCards.enabled}
							onChange={(v) => setGCards((d) => (d ? { ...d, enabled: v } : d))}
							options={[
								{ value: true, label: t("cards.hero.enable"), color: "var(--color-bn-purple)" },
								{ value: false, label: t("cards.hero.disable"), color: "var(--color-bn-inactive)" },
							]}
						/>
					) : (
						<span className="rounded-md border border-bn-border-subtle bg-bn-surface/70 px-2.5 py-1 text-bn-xs text-bn-text-tertiary">
							{t("cards.hero.switchInGlobal")}
						</span>
					)
				}
			/>

			{/* 作用域切换 */}
			<ScopeTabs
				platformOf={(identity) => subscriptionPlatformOf(identity, sourceEntries)}
				scope={scope}
				onChange={setScope}
				tabSubs={tabSubs}
				availableSubs={availableSubs}
				tabGroups={tabGroups}
				availableGroups={availableGroups}
				onAddGroup={handleAddGroup}
				onRemoveGroup={handleRemoveGroup}
				onAddSub={handleAddSub}
				onRemoveSub={handleRemoveSub}
				overridesCountFor={cardOverrideCount}
				globalHint={t("cards.scope.globalHint")}
				perUpHint={(sub) => {
					if (!sub) return null;
					const grp = sub.subscriptionGroupId
						? groups.byId.get(sub.subscriptionGroupId)
						: undefined;
					const account = creatorAccountLabel(
						subscriptionIdentityOf(sub),
						subscriptionPlatformOf(sub.identity, sourceEntries),
						sub.cachedProfile?.displayId,
					);
					return grp ? (
						<EmphasizedName
							text={t("cards.scope.perMemberHint", { name: NAME_MARK, group: grp.name })}
							name={account}
							className="text-bn-pink"
						/>
					) : (
						<EmphasizedName
							text={t("cards.scope.perSubHint", { name: NAME_MARK })}
							name={account}
							className="text-bn-pink"
						/>
					);
				}}
			/>

			{/* 中间那栏 440 而不是 380(2026-09-19 主人:「又被挤占了」):旋钮那节的标签列吃掉
			    160px,剩给控件的才是真正要摆字体选择器、图廊、滑杆的地方 —— 380 时它只有 180,
			    上传按钮与它旁边那句说明挤成一团。预览那栏是 1fr 且卡片按 object-contain 缩放,
			    让出这 60px 只是卡片画小一点。 */}
			<div className="grid grid-cols-1 gap-3.5 xl:grid-cols-[220px_440px_minmax(0,1fr)]">
				{/* RAIL: 全局基准 + 各卡片类型 —— 选中决定编辑的样式 + 预览的卡片种类 */}
				<SectionNav
					heading={t("cards.page.label")}
					items={[
						{
							id: "__global",
							label: t("cards.nav.global"),
							desc: t("cards.nav.globalDesc"),
							icon: <Icon.edit size={15} />,
						},
						...previewKinds.map((k) => {
							const Ic = Icon[KIND_META[k].icon];
							return {
								id: k,
								label: CARD_KIND_EVENT_NAMES[k],
								desc: kindDesc[k],
								icon: <Ic size={15} />,
							};
						}),
					]}
					activeId={selectedTab}
					onPick={(id) => setActiveTab(id === "__global" ? "__global" : (id as PreviewKind))}
				/>

				{/* LEFT: style config */}
				<div className="flex flex-col gap-3">
					{/* 字体与背景图 2026-09-14 退役成**皮肤自己的旋钮**(主人拍板);㉔e 又把「按卡种单独
					    样式」那一层整个撤了(它只剩直播封面一个用途)。这一栏只剩直播封面一个盒子。 */}
					{!isGlobalTab && kind !== "live" && kind !== "post" ? (
						<EmptyNote>{t("cards.skin.byCardHint")}</EmptyNote>
					) : null}

					{/* 卡片皮肤 —— 仅「全局」tab。皮肤是**整套外观**(所有卡片一起换),不分卡种,
					    所以它不该出现在类型 tab 上;旧的「卡片版式」一节正是按卡种各一份,
					    那一节连同它的数据模型一起退役了(ADR-0014 决策 15 / 20)。 */}
					{isGlobalTab &&
						(isGlobalScope ? (
							<>
								<CardSkinSection />
								{/* 全局那份旋钮(按皮肤 id 分层、不分卡种),拧的是全局在用的那套。 */}
								<CardSkinKnobsSection value={gSkinKnobs} onChange={setGSkinKnobs} />
							</>
						) : (
							<>
								<GlassBox
									title={t("cards.skin.perSubTitle")}
									subtitle={
										inheritedSkinId
											? t("cards.skin.memberSubtitle")
											: t("cards.skin.perSubSubtitle")
									}
									accent="var(--color-bn-purple)"
									icon={<Icon.palette size={14} />}
									badge={
										puSkin
											? t("cards.skin.badgeOwn")
											: inheritedSkinId
												? t("cards.badgeGroup")
												: t("cards.skin.badgeInherit")
									}
								>
									<CardSkinPicker
										value={puSkin}
										onChange={setPuSkin}
										inheritSkinId={inheritedSkinId}
									/>
								</GlassBox>
								{/* 这位作用域实际用的那套(单独指了就是它,否则继承聚合/全局)的旋钮。 */}
								<CardSkinKnobsSection
									value={puKnobs}
									onChange={setPuKnobs}
									perUp={{
										inherit: inheritedKnobs,
										group: memberGroup?.overrides.cardSkinKnobs,
										skinId: puSkin ?? inheritedSkinId,
									}}
								/>
							</>
						))}

					{/* 直播封面 —— 仅「直播开播」tab。全局作用域改 `defaults.cards.liveCoverImageIds`
					    (推送链路的全局默认封面即读它);per-UP 单独覆盖走 `overrides.cards.liveCoverImageIds`。 */}
					{!isGlobalTab &&
						kind === "live" &&
						(isGlobalScope ? (
							<GlassBox
								title={t("cards.cover.title")}
								subtitle={t("cards.cover.globalSubtitle")}
								accent={KIND_META.live.tone}
								icon={<Icon.live size={14} />}
								badge="liveCover"
							>
								<Field code="liveCoverImageIds" full>
									<GalleryPicker
										value={gCards.liveCoverImageIds}
										onChange={(next) => setGCards({ ...gCards, liveCoverImageIds: next })}
										onAssetDeleted={sweepDeletedAsset}
										emptyHint={t("cards.cover.emptyHint")}
										singleHint={t("cards.cover.singleHint")}
									/>
								</Field>
							</GlassBox>
						) : (
							<PerUpCoverSection
								base={coverBase}
								fromGroup={groupCards?.liveCoverImageIds !== undefined}
								value={puCover}
								onChange={setPuCover}
								onAssetDeleted={sweepDeletedAsset}
							/>
						))}

					{/* 正文行数限制 —— 仅「作品 / 视频投稿」tab。全局作用域改 `defaults.cards.postMaxLines`;
					    per-UP 单独覆盖走 `overrides.cards.postMaxLines`。 */}
					{!isGlobalTab &&
						kind === "post" &&
						(isGlobalScope ? (
							<div data-code="postMaxLines" className="rounded-bn-card">
								<GlassBox
									title={t("cards.postMaxLines.title")}
									subtitle={t("cards.postMaxLines.globalSubtitle")}
									accent={KIND_META.post.tone}
									icon={<Icon.dyn size={14} />}
									badge="postMaxLines"
								>
									<PostMaxLinesControl
										value={gCards.postMaxLines}
										onChange={(next) => setGCards(withPostMaxLines(gCards, next))}
										allowDefault
									/>
								</GlassBox>
							</div>
						) : (
							<PerUpPostMaxLinesSection
								base={postMaxLinesBase}
								fromGroup={groupCards?.postMaxLines !== undefined}
								value={puPostMaxLines}
								onChange={setPuPostMaxLines}
							/>
						))}

					{/* 测试推送 + 预览内容编辑 —— 仅「类型」tab(全局只看四卡全家福,不带测试推送)。 */}
					{!isGlobalTab && (
						<TestPushCard
							programs={membershipPrograms}
							membershipAvailable={membershipAvailable}
							kind={kind}
							style={effStyle}
							pushContent={previewContent}
							cardSkin={previewSkin}
							cardSkinKnobs={previewKnobs}
							mockContent={resolvedContent}
							setMockContent={setContent}
							realData={!isGlobalScope}
							realDataLabel={
								previewSub
									? t("cards.preview.realDataNoteOf", {
											name: displayName(
												previewSub,
												subscriptionPlatformOf(previewSub.identity, sourceEntries),
											),
										})
									: undefined
							}
							subscriptions={previewSubscriptions}
						/>
					)}
				</div>

				{/* PREVIEW: 全局 tab = 四卡全家福;类型 tab = 单卡 */}
				<div className="@container/card-previews flex flex-col gap-2.5">
					{selectedSource ? (
						<fieldset className="flex min-w-0 flex-wrap items-center justify-between gap-2 text-bn-sm text-bn-text-secondary">
							<legend className="sr-only">{t("cards.preview.source")}</legend>
							<span aria-hidden="true">{t("cards.preview.source")}</span>
							<Picker
								value={selectedSource.key}
								onChange={setSourceKey}
								options={previewSources.map((source) => ({
									value: source.key,
									label: source.descriptor.label,
								}))}
							/>
						</fieldset>
					) : null}
					{isGlobalTab ? (
						<>
							<PreviewHead
								title={t("cards.preview.familyTitle", { scope: scopeName })}
								note={selectedSource?.descriptor.label ?? t("cards.preview.familyNote")}
							/>
							{/* 预览列够宽时保留固定高度的2×2布局；窄列改为单列自然增高，
							    避免错误说明和浏览器设置表单被挤进半张卡或裁掉。 */}
							<div
								className={`flex flex-col rounded-bn-card border border-bn-border p-4 ${
									familyPreviews.length > 2 ? "@min-[480px]/card-previews:h-180" : ""
								}`}
							>
								<div
									className={`grid min-h-0 flex-1 grid-cols-1 gap-3 @min-[480px]/card-previews:grid-cols-2 ${
										familyPreviews.length > 2 ? "@min-[480px]/card-previews:grid-rows-2" : ""
									}`}
								>
									{!selectedSource && !membershipAvailable ? (
										<EmptyNote size="sm">{t("cards.preview.membershipUnavailable")}</EmptyNote>
									) : null}
									{familyPreviews.map(({ fk, style, content: fcontent }) => {
										const FkIcon = Icon[KIND_META[fk].icon];
										return (
											<div key={fk} className="flex min-h-0 flex-col gap-1">
												<div className="flex items-center gap-1 text-bn-xs font-bold text-bn-text-tertiary">
													<FkIcon size={11} />
													{CARD_KIND_EVENT_NAMES[fk]}
												</div>
												<div className="flex min-h-0 flex-1 items-center justify-center overflow-hidden">
													<PreviewImage
														kind={fk}
														style={style}
														content={fcontent}
														cardSkin={previewSkin}
														cardSkinKnobs={previewKnobs}
														frame={false}
													/>
												</div>
											</div>
										);
									})}
								</div>
							</div>
							<div className="rounded-md border border-bn-border-subtle bg-bn-surface/60 px-3 py-2 text-bn-xs italic text-bn-text-secondary">
								{selectedSource
									? t("cards.preview.filteredHint")
									: isGlobalScope
										? t("cards.preview.familyGlobalHint")
										: ownerDisplayName
											? t("cards.preview.familySubHint", { name: ownerDisplayName })
											: ""}
							</div>
						</>
					) : (
						<>
							<PreviewHead
								title={t("cards.preview.singleTitle", { scope: scopeName })}
								note={t("cards.preview.renderWidth", {
									width: kind === "superchat" ? 280 : kind === "membership" ? 430 : 600,
								})}
							/>
							{kind === "membership" && !membershipAvailable ? (
								<EmptyNote>{t("cards.preview.membershipUnavailable")}</EmptyNote>
							) : (
								<PreviewImage
									kind={kind}
									style={effStyle}
									content={previewContent}
									cardSkin={previewSkin}
									cardSkinKnobs={previewKnobs}
								/>
							)}

							{/* 生效封面读数 */}
							<div className="flex flex-wrap gap-3.5 rounded-md border border-bn-border-subtle bg-bn-surface/60 px-3 py-2 font-mono text-bn-2xs text-bn-text-tertiary">
								{kind === "live" ? (
									<span>
										liveCoverImageIds:{" "}
										<b className="text-bn-text-primary">{effStyle.liveCoverImageIds.length}</b>
									</span>
								) : null}
								{kind === "post" ? (
									<span>
										postMaxLines:{" "}
										<b className="text-bn-text-primary">
											{effStyle.postMaxLines === undefined
												? t("cards.postMaxLines.readoutDefault")
												: effStyle.postMaxLines === 0
													? t("cards.postMaxLines.readoutUnlimited")
													: t("cards.postMaxLines.readoutLines", {
															count: effStyle.postMaxLines,
														})}
										</b>
									</span>
								) : null}
								<span className="italic text-bn-text-secondary">
									{isGlobalScope
										? t("cards.preview.globalFooter")
										: ownerDisplayName
											? t("cards.preview.subFooter", { name: ownerDisplayName })
											: ""}
								</span>
							</div>
						</>
					)}
				</div>
			</div>

			{pendingRemoval ? (
				<ConfirmDialog
					title={t("cards.remove.title")}
					message={
						<EmphasizedName
							text={
								pendingRemoval.subscriptionGroupId
									? t("cards.remove.memberMessage", { name: NAME_MARK })
									: t("cards.remove.message", { name: NAME_MARK })
							}
							name={displayName(
								pendingRemoval,
								subscriptionPlatformOf(pendingRemoval.identity, sourceEntries),
							)}
							className="text-bn-text-primary"
						/>
					}
					confirmLabel={t("cards.remove.confirm")}
					cancelLabel={t("cards.remove.cancel")}
					danger
					onConfirm={confirmRemoveSub}
					onCancel={() => setPendingRemoval(null)}
				/>
			) : null}

			{pendingGroupRemoval ? (
				<ConfirmDialog
					title={t("cards.remove.title")}
					message={
						<EmphasizedName
							text={t("cards.remove.groupMessage", { name: NAME_MARK })}
							name={pendingGroupRemoval.name}
							className="text-bn-text-primary"
						/>
					}
					confirmLabel={t("cards.remove.confirm")}
					cancelLabel={t("cards.remove.cancel")}
					danger
					onConfirm={confirmRemoveGroup}
					onCancel={() => setPendingGroupRemoval(null)}
				/>
			) : null}
		</div>
	);
}
