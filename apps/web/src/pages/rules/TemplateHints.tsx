import { TEMPLATE_VARIABLES, type TemplateKey } from "@bilibili-notify/internal/template-variables";
import type { ReactNode } from "react";
import { SECTION_ACCENT, sectionTitleColor } from "../../config/section-accents";
import { i18n, useT } from "../../i18n";
import { LIVE_TEMPLATE_KEYS, type LiveTemplateKey } from "./section-scope";

/**
 * 弹幕词云停用词字段上方的说明条 —— 强调「英文逗号分隔」「追加到内置词表」「仅影响
 * 词云,不影响弹幕计数」,与变量提示条同一视觉语言(青色调,区别于紫色变量提示)。
 */
export function StopWordsHint() {
	const tx = useT();
	return (
		<HintBar
			accent="var(--color-bn-blue)"
			title={tx("sourceUi.pages.rules.sections.title.41")}
			leading="leading-6"
		>
			{tx("sourceUi.pages.rules.sections.StopWordsHint.42")}
			<b>{tx("sourceUi.pages.rules.sections.StopWordsHint.43")}</b>
			{tx("sourceUi.pages.rules.sections.StopWordsHint.44")}
			<b>{tx("sourceUi.pages.rules.sections.StopWordsHint.45")}</b>
			{tx("sourceUi.pages.rules.sections.StopWordsHint.46")}
		</HintBar>
	);
}

interface VarSpec {
	code: string;
	desc: string;
}

/** 表里某条文案能用的变量名。 */
type VariableNameOf<K extends TemplateKey> = keyof (typeof TEMPLATE_VARIABLES)[K];

/** 面板给表里某条文案的每个变量各写一句说明;少一个键编译不过。 */
type VariableDescriptions<K extends TemplateKey> = Record<VariableNameOf<K>, string>;

/** 几条文案合看时能用的变量名(直播开播 / 直播中 / 下播共用一个提示条)。 */
type UnionVariableName<K extends readonly TemplateKey[]> = {
	[P in K[number]]: VariableNameOf<P>;
}[K[number]];
type UnionDescriptions<K extends readonly TemplateKey[]> = Record<UnionVariableName<K>, string>;

/**
 * 表里一条文案的变量 → 提示条的一行行。`key` 只用来把说明表钉到表里那条文案的变量名上;
 * 展示次序照说明表(沿用改造前),不跟着表的字段顺序漂。
 */
function varsOf<K extends TemplateKey>(_key: K, desc: VariableDescriptions<K>): VarSpec[] {
	return Object.keys(desc).map((name) => ({
		code: `{${name}}`,
		desc: desc[name as VariableNameOf<K>],
	}));
}

function mergedVars<K extends readonly TemplateKey[]>(
	keys: K,
	desc: UnionDescriptions<K>,
): VarSpec[] {
	return Object.keys(desc)
		.filter((name) => keys.some((key) => Object.hasOwn(TEMPLATE_VARIABLES[key], name)))
		.map((name) => ({ code: `{${name}}`, desc: desc[name as UnionVariableName<K>] }));
}

const summaryDescOf = () =>
	({
		name: i18n.t("sourceUi.pages.rules.sections.name.53"),
		title: i18n.t("rules.liveSummary.title"),
		time: liveTimeDescOf(),
		fanclub: i18n.t("sourceUi.pages.rules.sections.fanclub.50"),
		senders: i18n.t("sourceUi.pages.rules.sections.dmc.49"),
		messages: i18n.t("sourceUi.pages.rules.sections.dca.51"),
		topWords: i18n.t("rules.liveSummary.topWords"),
		topSenders: i18n.t("rules.liveSummary.topSenders"),
		peak: i18n.t("rules.liveSummary.peak"),
		superchats: i18n.t("rules.liveSummary.superchats"),
		memberships: i18n.t("rules.liveSummary.memberships"),
	}) satisfies VariableDescriptions<"liveSummary">;
const summaryVarsOf = () => varsOf("liveSummary", summaryDescOf());

/** 开播 / 直播中 / 下播三格的时长说明同一句,抽出来免得三处漂开。 */
const liveTimeDescOf = () => i18n.t("sourceUi.pages.rules.sections.text.52");

/**
 * 直播三段模板的变量表(链接不再是模板变量:开播链接由消息版式的「链接」部件
 * 提供;直播中 / 下播不带链接)。per-UP 覆盖框合用 LIVE_MSG_VARS(三段并列)。
 */
const liveStartDescOf = () =>
	({
		name: i18n.t("sourceUi.pages.rules.sections.name.53"),
		follower: i18n.t("sourceUi.pages.rules.sections.follower.54"),
		time: liveTimeDescOf(),
	}) satisfies VariableDescriptions<"liveStart">;
const liveStartVarsOf = () => varsOf("liveStart", liveStartDescOf());

const liveStreamingDescOf = () =>
	({
		name: i18n.t("sourceUi.pages.rules.sections.name.53"),
		time: liveTimeDescOf(),
		watched: i18n.t("sourceUi.pages.rules.sections.watched.55"),
		vipViewers: i18n.t("rules.liveTemplates.vipViewers"),
	}) satisfies VariableDescriptions<"liveStreaming">;
const liveStreamingVarsOf = () => varsOf("liveStreaming", liveStreamingDescOf());

const liveEndDescOf = () =>
	({
		name: i18n.t("sourceUi.pages.rules.sections.name.53"),
		time: liveTimeDescOf(),
		follower_change: i18n.t("sourceUi.pages.rules.sections.followerchange.56"),
	}) satisfies VariableDescriptions<"liveEnd">;
const liveEndVarsOf = () => varsOf("liveEnd", liveEndDescOf());

const liveMsgDescOf = (keys: readonly LiveTemplateKey[]) =>
	({
		name: i18n.t("sourceUi.pages.rules.sections.name.53"),
		follower: i18n.t("sourceUi.pages.rules.sections.follower.57"),
		follower_change: i18n.t("sourceUi.pages.rules.sections.followerchange.58"),
		time:
			keys.length === LIVE_TEMPLATE_KEYS.length
				? i18n.t("sourceUi.pages.rules.sections.time.59")
				: liveTimeDescOf(),
		watched: i18n.t("sourceUi.pages.rules.sections.watched.60"),
		vipViewers: i18n.t("rules.liveTemplates.vipViewers"),
	}) satisfies UnionDescriptions<readonly ["liveStart", "liveStreaming", "liveEnd"]>;

/** 动态模板已进消息版式:链接是独立部件,不是模板变量。 */
const dynamicDescOf = () =>
	({
		name: i18n.t("sourceUi.pages.rules.sections.name.53"),
		postNoun: i18n.t("sourceUi.pages.rules.sections.postNoun.61"),
	}) satisfies VariableDescriptions<"post">;
const dynamicMsgVarsOf = () => varsOf("post", dynamicDescOf());

const guardDescOf = () =>
	({
		viewer: i18n.t("sourceUi.pages.rules.sections.viewer.62"),
		name: i18n.t("sourceUi.pages.rules.sections.name.53"),
		tier: i18n.t("sourceUi.pages.rules.sections.tier.63"),
	}) satisfies VariableDescriptions<"membership">;
const guardVarsOf = () => varsOf("membership", guardDescOf());

const specialDanmakuDescOf = () =>
	({
		name: i18n.t("sourceUi.pages.rules.sections.name.53"),
		viewer: i18n.t("sourceUi.pages.rules.sections.viewer.64"),
		msg: i18n.t("sourceUi.pages.rules.sections.msg.65"),
	}) satisfies VariableDescriptions<"viewerChat">;
const specialDanmakuVarsOf = () => varsOf("viewerChat", specialDanmakuDescOf());

const specialEnterDescOf = () =>
	({
		viewer: i18n.t("sourceUi.pages.rules.sections.viewer.66"),
		name: i18n.t("sourceUi.pages.rules.sections.name.53"),
	}) satisfies VariableDescriptions<"viewerEnter">;
const specialEnterVarsOf = () => varsOf("viewerEnter", specialEnterDescOf());

/**
 * 模板编辑器上方那条「可用变量」提示。`accent` 决定描边、底色与标题字的色相;
 * 缺省是 `SummaryVariableHints` 当年那抹紫,现在走 token,跟皮肤换装。
 *
 * **标题字不再单独传** —— 它从 `accent` 现算(见 `sectionTitleColor`)。此前是手调
 * 死的第二个字面量,强调色一跟皮肤走它就脱节,而且那几个值在暗色主题下压在同样
 * 深的底上几乎看不见。
 */
/**
 * 字段上方那条「浅色染底 + 粗体前缀 + 一段说明」的提示条。
 *
 * **三处颜色全从 `accent` 派生**,一个都不许手挑:边 40%、底 10%、标题走
 * `sectionTitleColor()` 往正文色里调 70%。最后那步是暗色模式的命门 —— 底是半透明的,
 * 暗色下挡不住黑页面,写死的深色标题会直接糊进背景(`#076e94` 与 `#946800` 都栽过)。
 * 派生式亮色往黑里调、暗色往白里调,accent 换成什么都跟得住。
 *
 * `leading` 是唯一开的口子:变量速查条里嵌着 `<code>` 芯片要 7,纯文字条 6 就够。
 */
function HintBar({
	accent,
	title,
	leading = "leading-7",
	children,
}: {
	accent: string;
	title: string;
	leading?: string;
	children: ReactNode;
}) {
	return (
		<div
			className={`mb-2 rounded-lg border px-3 py-2 text-bn-xs ${leading} text-bn-text-secondary`}
			style={{
				borderColor: `color-mix(in srgb, ${accent} 40%, transparent)`,
				background: `color-mix(in srgb, ${accent} 10%, transparent)`,
			}}
		>
			<span className="font-bold" style={{ color: sectionTitleColor(accent) }}>
				{title}
			</span>{" "}
			{children}
		</div>
	);
}

function VariableHints({
	vars,
	accent = "var(--color-bn-purple)",
}: {
	vars: () => ReadonlyArray<VarSpec>;
	accent?: string;
}) {
	const tx = useT();
	return (
		<HintBar accent={accent} title={tx("sourceUi.pages.rules.sections.title.67")}>
			{vars().map((v, i, currentVars) => (
				<span key={v.code}>
					<code className="mx-0.5 rounded-sm bg-bn-surface/70 px-1.5 py-px font-mono text-bn-xs">
						{v.code}
					</code>{" "}
					{v.desc}
					{i < currentVars.length - 1 ? " · " : ""}
				</span>
			))}
		</HintBar>
	);
}

export function SummaryVariableHints() {
	return <VariableHints vars={summaryVarsOf} />;
}

const liveVars = {
	liveStart: liveStartVarsOf,
	liveStreaming: liveStreamingVarsOf,
	liveEnd: liveEndVarsOf,
};

export function LiveMsgVariableHints({
	keys = LIVE_TEMPLATE_KEYS,
}: {
	keys?: readonly LiveTemplateKey[];
}) {
	return (
		<VariableHints
			vars={
				keys.length === 1 && keys[0]
					? liveVars[keys[0]]
					: () => mergedVars(keys, liveMsgDescOf(keys))
			}
			accent="var(--color-bn-pink)"
		/>
	);
}

export function DynamicMsgVariableHints() {
	return <VariableHints vars={dynamicMsgVarsOf} accent={SECTION_ACCENT.message} />;
}

export function GuardVariableHints() {
	return <VariableHints vars={guardVarsOf} accent={SECTION_ACCENT.guard} />;
}

export function SpecialDanmakuVariableHints() {
	return <VariableHints vars={specialDanmakuVarsOf} accent={SECTION_ACCENT.persona} />;
}

export function SpecialEnterVariableHints() {
	return <VariableHints vars={specialEnterVarsOf} accent="var(--color-bn-blue)" />;
}
