import { z } from "zod";
import { defaultTemplates } from "../default-card-templates";
import { fail, ok, type Result } from "../result";
import { packageText } from "../texts";

/**
 * 卡片皮肤契约（ADR-0014、ADR-0058）。v2 使用块布局，v3 可按卡种编写完整模板。
 * 公开字段与变量在这里声明，HTML、CSS 和资源引用在服务端校验。
 * 所有默认卡片也必须能按第三方包的格式无损导入、编辑和导出。
 */

// ---- 版本 -------------------------------------------------------------------

/**
 * 皮肤包格式的版本。结构不兼容地演进时递增。
 *
 * 2 = 1.0:卡种键、字段路径、块名与挂点名改用同一套词(ADR-0023 决策 3 的 2026-10-06 🔗),退役的 `variables` /
 * `variablesByKind` 删掉。版本 1(0.x 与 1.0 开发期做的包)一律拒收,不写转换 —— 提示见 {@link oldCardSkinMessage}。
 */
// v3 增加整卡模板、共享片段和显式组合。已安装的 v2 保留原版本，原样保存和导出。
export const CARD_SKIN_SCHEMA_VERSION = 3;

/** 老版本(格式版本比当前小)的包被拒收时给的话。装包、编辑器保存、预览、AI 写 CSS 走的是同一道门(`parseCardSkin`)。 */
export const oldCardSkinMessage = () => packageText("internal.schema.card-skin.1");

/** 新版本(格式版本比当前大)的包被拒收时给的话:它来自更新的 BN,这一版读不了。不报版本数字,用户不关心。 */
export const newerCardSkinMessage = () => packageText("internal.schema.card-skin.2");

/**
 * 数据契约(`CARD_SKIN_FIELDS`)的版本。字段**只增**,所以它只在「有字段被加进来」时递增,
 * 老皮肤永远能画 —— 皮肤包记下自己写时依据的版本,只是给编辑器提示「有新字段可用」。
 */
export const CARD_DATA_VERSION = 2;

// ---- 卡种 -------------------------------------------------------------------

import {
	CARD_KINDS,
	CARD_PARTIAL_RE,
	CARD_SKIN_BUILTIN_BLOCKS,
	CARD_SKIN_FIELDS,
	CARD_SKIN_KNOB_KEY_RE,
	CARD_SKIN_KNOB_LIMITS,
	CARD_SKIN_KNOB_UNITS,
	CARD_SKIN_LIMITS,
	type CARD_SKIN_VARIABLES,
	CARD_STYLE_HOOKS,
	CARD_STYLE_PARTS,
	CARD_STYLE_PROPERTIES,
	CARD_TEMPLATE_HOOK_RE,
	type CardKind,
	cardSkinBytes,
	DIVIDER_TYPE,
} from "../card-skin";
export const CardKindSchema = z.enum(CARD_KINDS);

// ---- 挂点 -------------------------------------------------------------------

// ---- 变量 -------------------------------------------------------------------

export { CARD_SKIN_VARIABLES } from "../card-skin";

/**
 * 默认皮肤自己声明的那四枚旋钮的 key。**对外 API**:第三方皮肤想复刻默认皮肤的可调项
 * 就照抄这几个名字,存量用户的旋钮覆盖也按这几个键存。
 */
export const DEFAULT_SKIN_KNOB_KEYS = {
	gradientStart: "gradient-start",
	gradientEnd: "gradient-end",
	glassOpacity: "glass-opacity",
	glassBlur: "glass-blur",
	/**
	 * 字体与壁纸(2026-09-14 主人拍板)。从前是 `cardStyle.font` / `backgroundImages` 那两项
	 * **全局**设置,而用了皮肤多半不生效 —— 皮肤自己写一句 `font-family`、自己画一层背景,
	 * 面板上那两个控件就成了摆设,却照样让人调。退成旋钮之后:皮肤声明了才有得调。
	 */
	font: "font",
	wallpaper: "wallpaper",
} as const;

/**
 * **出厂渐变**:直播 / 动态 / 锐评两张 / 词云的外框底色。从前是 `cardStyle.cardColorStart /
 * cardColorEnd` 两个用户配置项,现在写死在这儿、由默认皮肤的外框 CSS 画出来(ADR-0014
 * 决策 15 的 🔗)。存量用户改过的颜色**不会**派生成皮肤 —— 本该干这件事的开机迁移已于
 * 2026-09-18 整个退役(ADR-0014 决策 17 的 🔗),升级上来的一律用出厂默认皮肤。
 */
export const DEFAULT_CARD_GRADIENT = ["#e0c3fc", "#8ec5fc"] as const;

/**
 * 一张卡外框的底色规则(ADR-0014 决策 15 的 🔗:底色归皮肤 CSS,外框不再 inline)。
 * 与旧 `frameBg` 同一条逻辑:有背景图就整张换成图(变量的值自带 `center / cover`,所以
 * 兜底的渐变**不能**再跟尺寸 —— 给渐变加 `center / cover` 会改变它的光栅抖动,像素门 14 张红),
 * 没有就画渐变。图与字体都吃**旋钮**变量(2026-09-14):`--bn-card-bg-image` 那条老路
 * 随 `cardStyle.backgroundImages` 一起退役,详见 {@link CARD_SKIN_VARIABLES}。
 *
 * 字体那句的兜底是 `inherit` —— 没拧过时与「这条规则不存在」等价(照旧继承页面那层
 * `font-family`),像素上一模一样。
 *
 * ⚠️ 生成的字面量必须是 css-tree `generate` 的规范形态(逗号后不留空格),默认皮肤要
 * 一字不改地过清洗器那道门(`apps/server` 的 `default-skin-*.test.ts` 钉着)。
 */
export const cardSkinFrameBgRule = (start: string, end: string): string =>
	`[data-bn="frame"]{background:var(--bn-knob-${DEFAULT_SKIN_KNOB_KEYS.wallpaper},linear-gradient(to right bottom,${start},${end}));font-family:var(--bn-knob-${DEFAULT_SKIN_KNOB_KEYS.font},inherit)}`;

/** 默认皮肤里那条用户渐变规则。迁移换色时**替换**它,不另加一条(两条 background 会打架)。 */
export const DEFAULT_FRAME_BG_RULE = cardSkinFrameBgRule(
	`var(--bn-knob-${DEFAULT_SKIN_KNOB_KEYS.gradientStart},${DEFAULT_CARD_GRADIENT[0]})`,
	`var(--bn-knob-${DEFAULT_SKIN_KNOB_KEYS.gradientEnd},${DEFAULT_CARD_GRADIENT[1]})`,
);
const FRAME_BG_USER = DEFAULT_FRAME_BG_RULE;

/**
 * 外框那层的**尺寸与内边距** —— 2026-09-19 从 `blocks/frames.tsx` 的 class 上搬进来
 * (ADR-0014 决策 7 的 🔗:外观整批住进默认皮肤)。
 *
 * **单开一条规则**接在底色那条后面,不并进 {@link cardSkinFrameBgRule}:那一条是「底色 +
 * 字体」这一件事的单品,迁移换色时**整条替换**它,掺进内边距就会被一起换掉。
 */
const frameBox = (decls: string): string => `[data-bn="frame"]{${decls}}`;

/** 七种外框有五种只是留一圈 15px 的边;SC 与上舰另带定死的卡宽卡高,各写各的。 */
const FRAME_PAD = frameBox("padding:15px");

/**
 * 默认皮肤各卡玻璃层的规则(外框在皮肤路径不再 inline 白纱,见 `blocks/frames.tsx` 的
 * `ownGlass`)。白纱与模糊吃两枚**旋钮**变量;其余(阴影 / 内边距 / 最小宽)是各卡原来
 * inline 的那几句,逐值照抄。写成 css-tree `generate` 的规范形态(`.12` 不写 `0.12`),
 * 装包门那条「默认皮肤一字不改地过门」钉着。
 *
 * ⚠️ **兜底值按卡种各写各的**,不能共用一个数:白纱基线本来就是三档(直播 / 动态 /
 * 词云 .82、SC / 上舰 .75、锐评两张 .86)。从前三档由变量注入,CSS 里共用一句;现在
 * 「没拧过就不注」,三档全靠这里的兜底 —— 写成同一个数,五张卡的像素当场变。
 */
const glassBase = (opacity: string): string =>
	`background:rgba(255,255,255,var(--bn-knob-${DEFAULT_SKIN_KNOB_KEYS.glassOpacity},${opacity}));backdrop-filter:blur(var(--bn-knob-${DEFAULT_SKIN_KNOB_KEYS.glassBlur},10px))`;
const GLASS_SHADOW = "box-shadow:0 4px 16px rgba(0,0,0,.12)";
/** 玻璃层的圆角:直播 / 动态 / 锐评两张 / 词云 12px,SC / 上舰 10px(它们自己写)。 */
const GLASS_RADIUS = "border-radius:12px";
/** SC / 上舰那圈更小更实的阴影(从前是玻璃层 class 上的 `shadow-[…]`)。 */
const GLASS_TIER_SHADOW = "box-shadow:0 4px 8px 0 rgba(0,0,0,.2)";
/**
 * 档位卡(SC / 上舰)的玻璃层。两张共用同一条基线:白纱 .75、10px 圆角、
 * {@link GLASS_TIER_SHADOW};各自不同的只有尺寸(`mid`)与上舰多出来的那句行模板(`tail`)。
 *
 * 上舰那条从前是整串内联在 `cards.guard.css` 里的 —— 基线在两个长得完全不同的地方各写
 * 一份,调这一档时漏改一处,红的是像素门而不是逻辑门,查起来贵。
 */
const glassTier = (mid: string, tail = ""): string =>
	`[data-bn="glass"]{${glassBase(".75")};${mid};border-radius:10px;${GLASS_TIER_SHADOW}${tail}}`;
const GLASS_LIVE = `[data-bn="glass"]{${glassBase(".82")};${GLASS_SHADOW};${GLASS_RADIUS};min-width:360px;padding-top:14px;padding-bottom:10px}`;
const GLASS_DYNAMIC = `[data-bn="glass"]{${glassBase(".82")};${GLASS_SHADOW};${GLASS_RADIUS};padding-top:14px;padding-bottom:12px}`;
/**
 * SC 的玻璃层。卡宽 260 = 外框 290 − 两边各 15 的边;皮肤路径的网格容器另有一句 inline
 * 的 `width:100%`(`gridStyleOf`)盖在它上面,两条算出来是同一个数。
 */
const GLASS_SC = glassTier("width:260px;padding:20px 16px");
/**
 * 上舰卡的玻璃层。两行胶囊 + 一行文字:前两行按内容高,最后一行吃掉剩下的卡高,文字贴底。
 */
const GLASS_GUARD = glassTier("width:400px;height:190px", ";grid-template-rows:auto auto 1fr");
const GLASS_ROAST = `[data-bn="glass"]{${glassBase(".86")};${GLASS_SHADOW};${GLASS_RADIUS}}`;
/** 词云与锐评两张共用版式,白纱基线却是 .82 那一档 —— 规则同形、兜底不同。 */
const GLASS_WORDCLOUD = `[data-bn="glass"]{${glassBase(".82")};${GLASS_SHADOW};${GLASS_RADIUS}}`;
const FRAME_BG_TIER = cardSkinFrameBgRule(
	"var(--bn-card-tier-color)",
	"var(--bn-card-tier-color-end)",
);
export type CardSkinVariable = keyof typeof CARD_SKIN_VARIABLES;

// ---- 旋钮 -------------------------------------------------------------------

/** 旋钮的 CSS 变量名。**对外 API**,只增不改。 */
export const cardSkinKnobVar = (key: string): string => `--bn-knob-${key}`;

/**
 * 颜色:**只认 3 位 / 6 位 hex**(2026-09-14 主人拍板收紧)。
 *
 * 判据是**与面板对齐**:取色器 `TColor` 只吐 `#rgb` / `#rrggbb`,契约从前还收命名色与
 * `rgb()` 族 —— 皮肤把 default 写成 `tomato` 时,面板的文本框就以「格式不对」的样子摆着
 * (点一下色块能换成 hex,功能是通的,但看上去像坏了)。收紧之后作者**装包当场报错**,
 * 比默默显示怪样早得多;另一条路(面板造一张命名色翻译表)得跟着 CSS 规范走,是长期负担。
 *
 * 带透明度的 8 位 hex 一并不收 —— 面板那个文本框同样读不了。半透明走
 * `color-mix(in srgb,var(--bn-knob-x,#hex) 35%,transparent)`:它过得了清洗器且零告警,
 * 是这套旋钮里派生半透明色的唯一做法(`rgba()` 读不了变量)。
 */
const KNOB_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;

/**
 * 下拉候选 / 开关两端的字面量。允许的字符集**不含** `;` `{` `}` `:` `"` `'` 与反斜杠:
 * 值最后注成 `--bn-knob-x:<值>`,一个 `;` 就是一条凭空多出来的声明,一个 `}` 就是
 * 跳出这条规则、接着写任意选择器。反斜杠是 CSS 转义,在 tokenizer 里**先于** ident
 * 判定解开(`\75 rl(` 到浏览器手上就是 `url(`),所以整类拒掉,与清洗器那头同口径。
 */
const KNOB_VALUE_RE = /^[A-Za-z0-9#%.,()/ _-]+$/;

/**
 * 值里不准出现的函数。`url(` / `image-set(` / `src(` 是取网面;`element(` / `expression(`
 * 是执行面;`attr(` 能把 DOM 上别处的字符串读进来;`var(` 挡的是自引用套娃
 * (`--bn-knob-a:var(--bn-knob-b)`)—— 与 `apps/server` 清洗器的 `FORBIDDEN_VALUE` 同源,
 * 多挡后两个。
 */
const KNOB_VALUE_DENY = ["url(", "image-set(", "element(", "expression(", "src(", "attr(", "var("];

/** 一个字面量能不能进(下拉候选 / 开关两端)。返回原因或 null。 */
function knobValueReason(raw: string): string | null {
	if (raw.length === 0 || raw.length > CARD_SKIN_KNOB_LIMITS.value.max) {
		return packageText("internal.schema.card-skin.5", { value0: CARD_SKIN_KNOB_LIMITS.value.max });
	}
	if (!KNOB_VALUE_RE.test(raw)) return packageText("internal.schema.card-skin.6");
	const flat = raw.toLowerCase().replace(/\s+/g, "");
	for (const bad of KNOB_VALUE_DENY) {
		if (flat.includes(bad))
			return packageText("internal.schema.card-skin.7", { value0: bad.slice(0, -1) });
	}
	return null;
}

const knobValue = z.string().refine((v) => knobValueReason(v) === null, {
	error: (iss) =>
		knobValueReason(iss.input as string) ?? packageText("internal.schema.card-skin.8"),
});
const knobKey = z
	.string()
	.max(CARD_SKIN_KNOB_LIMITS.key.max)
	.regex(CARD_SKIN_KNOB_KEY_RE, { error: () => packageText("internal.schema.card-skin.9") });
const knobLabel = z.string().min(1).max(CARD_SKIN_KNOB_LIMITS.label.max);

export const CardSkinKnobSchema = z.discriminatedUnion("type", [
	z
		.object({
			key: knobKey,
			label: knobLabel,
			type: z.literal("color"),
			default: z
				.string()
				.regex(KNOB_COLOR_RE, { error: () => packageText("internal.schema.card-skin.10") }),
		})
		.strict(),
	z
		.object({
			key: knobKey,
			label: knobLabel,
			type: z.literal("number"),
			default: z.number().finite(),
			min: z.number().finite(),
			max: z.number().finite(),
			step: z.number().positive().optional(),
			/** 不写 = 无单位(如玻璃不透明度这种纯比例)。 */
			unit: z.enum(CARD_SKIN_KNOB_UNITS).optional(),
		})
		.strict(),
	z
		.object({
			key: knobKey,
			label: knobLabel,
			type: z.literal("select"),
			default: knobValue,
			options: z
				.array(z.object({ value: knobValue, label: knobLabel }).strict())
				.min(1, { error: () => packageText("internal.schema.card-skin.11") })
				.max(CARD_SKIN_KNOB_LIMITS.maxOptions, {
					error: () =>
						packageText("internal.schema.card-skin.12", {
							value0: CARD_SKIN_KNOB_LIMITS.maxOptions,
						}),
				}),
		})
		.strict(),
	z
		.object({
			key: knobKey,
			label: knobLabel,
			type: z.literal("switch"),
			default: z.boolean(),
			/** 开 / 关各自对应的 CSS 字面量(如 `block` / `none`)。 */
			on: knobValue,
			off: knobValue,
		})
		.strict(),
	/**
	 * 字体(2026-09-14 主人拍板):从前是 `cardStyle.font` / `fontAsset` 那一对全局设置,
	 * 而**用了皮肤就多半不生效** —— 皮肤只要自己写一句 `font-family`,面板上选的字体就被
	 * 盖掉,而面板照样让人选(赛博朋克那套正是如此)。改成旋钮之后,这一档由皮肤决定给不给:
	 * 不声明 = 面板上根本没有这个控件,不骗人。
	 *
	 * 值不是 CSS 字面量(见 {@link parseCardSkinFontKnobValue}):可能是主人传上来的字体
	 * **文件**,得由宿主读盘拼成 `@font-face` 才用得上。
	 */
	z
		.object({
			key: knobKey,
			label: knobLabel,
			type: z.literal("font"),
			/** 面板的起手位置:一个家族名(皮肤自带的那几款写这儿),空串 = 跟着兜底链。 */
			default: z.string().max(CARD_SKIN_KNOB_LIMITS.value.max),
		})
		.strict(),
	/**
	 * 图(同上):从前的 `cardStyle.backgroundImages`。值是**主人资产库里的一串 id**,
	 * 多张按推送轮换 —— 与从前那个背景图库一字不差,只是这回由皮肤声明要不要这一档。
	 *
	 * **没有 `default`**:图是主人自己的东西,皮肤起不出一个默认值来。皮肤想自带一张,
	 * 写在自己的 CSS 里当 `var(--bn-knob-<key>, …)` 的兜底 —— 那本来就是所有旋钮的真默认值
	 * 所在(`default` 从来只是面板的起手位置,不注入)。
	 */
	z
		.object({
			key: knobKey,
			label: knobLabel,
			type: z.literal("image"),
		})
		.strict(),
]);
export type CardSkinKnob = z.infer<typeof CardSkinKnobSchema>;

/** 用户拧出来的那一个值。按皮肤 id 存(ADR-0014 决策 16 的 🔗:换皮肤各留各的)。 */
export const CardSkinKnobValueSchema = z.union([
	z.string().max(CARD_SKIN_KNOB_LIMITS.value.max),
	z.number(),
	z.boolean(),
	/** 图片旋钮那一串资产 id。 */
	z.array(z.string().max(CARD_SKIN_KNOB_LIMITS.value.max)).max(CARD_SKIN_KNOB_LIMITS.maxImages),
]);
export type CardSkinKnobValue = z.infer<typeof CardSkinKnobValueSchema>;

/** 一套皮肤的旋钮覆盖:key → 值。没拧过的 key 不在里面(存覆盖不存值)。 */
export const CardSkinKnobOverridesSchema = z.record(knobKey, CardSkinKnobValueSchema);
export type CardSkinKnobOverrides = z.infer<typeof CardSkinKnobOverridesSchema>;

/**
 * 一个旋钮值的 **CSS 字面量**,不合法给 null(= 不注入)。
 *
 * 这是注入前的最后一道闸:存储里的覆盖值可能被手改过,也可能是旧包换了旋钮类型之后
 * 留下的残值。宁可不注(皮肤 CSS 的兜底生效),也不能把一个没验过的字符串写进 CSS。
 */
export function cardSkinKnobCss(knob: CardSkinKnob, value: unknown): string | null {
	switch (knob.type) {
		case "color":
			return typeof value === "string" && KNOB_COLOR_RE.test(value) ? value : null;
		case "number": {
			if (typeof value !== "number" || !Number.isFinite(value)) return null;
			if (value < knob.min || value > knob.max) return null;
			return `${value}${knob.unit ?? ""}`;
		}
		case "select":
			return typeof value === "string" && knob.options.some((o) => o.value === value)
				? value
				: null;
		case "switch":
			return typeof value === "boolean" ? (value ? knob.on : knob.off) : null;
		// 字体与图**不是纯 CSS 字面量**:一个是主人传的字体文件(要拼 `@font-face`),
		// 一个是资产 id(要读盘变成 data URL)。两档都由宿主解析完再自己注变量 ——
		// 这里回 null,免得把一个资产 id 原样写进 CSS。
		case "font":
		case "image":
			return null;
	}
}

/**
 * 皮肤声明的旋钮 + 用户覆盖 → 注在外框上的那串自定义属性。
 * 没覆盖的旋钮**不出现**(`default` 不注入,见 {@link CARD_SKIN_KNOB_LIMITS} 的说明)。
 */
export function cardSkinKnobDeclarations(
	knobs: readonly CardSkinKnob[] | undefined,
	overrides: CardSkinKnobOverrides | undefined,
): string {
	if (!knobs?.length || !overrides) return "";
	let out = "";
	for (const knob of knobs) {
		if (!(knob.key in overrides)) continue;
		const css = cardSkinKnobCss(knob, overrides[knob.key]);
		if (css !== null) out += `${cardSkinKnobVar(knob.key)}:${css};`;
	}
	return out;
}

// ---- 数据契约 ----------------------------------------------------------------

const FIELD_PATH_RE = /^[a-z][a-zA-Z0-9]*(\.[a-z][a-zA-Z0-9]*)+$/;

// ---- schema -----------------------------------------------------------------

const GridSchema = z.object({
	row: z.number().int().min(1).max(CARD_SKIN_LIMITS.maxRows),
	column: z.number().int().min(1).max(CARD_SKIN_LIMITS.columns),
	span: z.number().int().min(1).max(CARD_SKIN_LIMITS.columns),
	/** 跨几行,缺省 1(上舰卡的徽章要跨两行)。 */
	rowSpan: z.number().int().min(1).max(CARD_SKIN_LIMITS.maxRows).optional(),
	/**
	 * **层次** —— 两个块的列区间相交时谁压在上面。缺省不写 = 跟数组先后走(CSS 的老规矩)。
	 *
	 * ⚠️ 与手写 `z-index` 并存:块 CSS 里写 `[data-bn="self"]{z-index:5}` 一直是放行的
	 * (属性走黑名单)。**不写这个字段就一个字节都不注**,老皮肤那条路原样有效;写了才由
	 * 渲染器注成 inline,而 inline 恒压过 CSS(清洗器一律摘 `!important`)。
	 *
	 * 之所以不把它做成第 8 枚常用旋钮、而是结构化字段:**画布要按它排**,而画布不解析
	 * 块 CSS —— 留在 CSS 里的话,编辑器里看到的叠放顺序和出图对不上。
	 */
	z: z.number().int().min(CARD_SKIN_LIMITS.layer.min).max(CARD_SKIN_LIMITS.layer.max).optional(),
});

/**
 * 一列的宽度。缺省(整份 `columns` 不写)= 12 列全 `{ fr: 1 }`,也就是 12 等分。
 *
 * 定宽列(`px`)是为**定尺寸的图**留的:上舰卡的徽章是 175px 的方图,12 等分里落不到
 * 整数列(400 / 12 × 4 = 133.33),只有定宽列能把它复刻到像素(ADR-0014 决策 13)。
 * 两位小数是必要的 —— 175 / 4 = 43.75。
 */
const CardSkinColumnSchema = z.union([
	z.object({ fr: z.number().int().min(1).max(CARD_SKIN_LIMITS.columns) }).strict(),
	z
		.object({
			px: z
				.number()
				.min(1)
				.max(CARD_SKIN_LIMITS.width.max)
				.multipleOf(0.01, { error: () => packageText("internal.schema.card-skin.13") }),
		})
		.strict(),
]);
export type CardSkinColumn = z.infer<typeof CardSkinColumnSchema>;

const BLOCK_ID_RE = /^[a-z][a-z0-9-]{0,31}$/;

/**
 * 包内资产的引用:`asset:assets/<文件>`。形状与 server 落盘的名字同构(一级 `assets/`、
 * 小写、无 `..`);扩展名白名单与「包里真有没有」归 server 装包那道门,这里只把路径穿越
 * 与外网写法挡在 schema 层。
 */
const ASSET_REF_RE = /^asset:assets\/[a-z0-9._-]+$/;
const assetRef = z
	.string()
	.regex(ASSET_REF_RE, { error: () => packageText("internal.schema.card-skin.14") })
	.refine((v) => !v.includes(".."), { error: () => packageText("internal.schema.card-skin.15") });

/** CSS 变量名(`--bn-asset-<名>` 的那截 `<名>`)。 */
const ASSET_VAR_RE = /^[a-z][a-z0-9-]{0,31}$/;

/**
 * 资产变量表:变量名 → 包内资产。渲染器把每项注成该元素上的 `--bn-asset-<名>`(值是
 * data URL),作者在 CSS 里 `var(--bn-asset-<名>)` 自己用 —— 这是 `url()` 一律拒收之下
 * 资产进 CSS 的**唯一**一条路(ADR-0014 决策 13 的 🔗)。
 */
const AssetVarsSchema = z
	.record(
		z.string().regex(ASSET_VAR_RE, { error: () => packageText("internal.schema.card-skin.16") }),
		assetRef,
	)
	.refine((m) => Object.keys(m).length <= CARD_SKIN_LIMITS.maxAssetVars, {
		error: () =>
			packageText("internal.schema.card-skin.17", { value0: CARD_SKIN_LIMITS.maxAssetVars }),
	});
export type CardSkinAssetVars = z.infer<typeof AssetVarsSchema>;

// 长度闸量 **UTF-8 字节**,不是 `.max()` 的 UTF-16 单元数 —— 后者一个汉字只记 1,
// 而退这份包的清洗器量的是字节。两把尺不一样的话,中文密集的皮肤过得了这道门,
// 存的时候才被清洗器退回来。
const cssField = z
	.string()
	.refine((v) => cardSkinBytes(v) <= CARD_SKIN_LIMITS.maxCssBytes, {
		error: () =>
			packageText("internal.schema.card-skin.18", { value0: CARD_SKIN_LIMITS.maxCssBytes / 1024 }),
	})
	.optional();

/** CSS `font-family` 名:能不加引号地出现在 `@font-face` 与 `font-family` 里的那种。 */
const FONT_FAMILY_RE = /^[A-Za-z0-9][A-Za-z0-9 _-]{0,59}$/;

/**
 * 皮肤自带的字体:渲染器按每项注一条 `@font-face{font-family:<family>;src:url(<data URL>)}`,
 * 皮肤 CSS 里直接写 `font-family:<family>`。`url()` 在皮肤 CSS 里一律拒收,字体只能从这条
 * 结构化的路进。
 */
export const CardSkinFontSchema = z
	.object({
		family: z
			.string()
			.regex(FONT_FAMILY_RE, { error: () => packageText("internal.schema.card-skin.25") }),
		asset: assetRef,
	})
	.strict();
export type CardSkinFont = z.infer<typeof CardSkinFontSchema>;

const styleColor = z.string().regex(/^#[\da-fA-F]{6}(?:[\da-fA-F]{2})?$/);
const styleValues = z
	.object({
		color: styleColor.optional(),
		stroke: styleColor.optional(),
		font: z.string().regex(FONT_FAMILY_RE).optional(),
		background: styleColor.optional(),
		size: z.number().int().min(8).max(72).optional(),
		weight: z.literal([400, 500, 600, 700, 800]).optional(),
		radius: z.number().int().min(0).max(100).optional(),
		diameter: z.number().int().min(16).max(160).optional(),
		shadow: z.boolean().optional(),
	})
	.strict();
const styleSheet = z
	.partialRecord(z.enum(CARD_STYLE_HOOKS), styleValues)
	.superRefine((sheet, ctx) => {
		for (const hook of CARD_STYLE_HOOKS) {
			const allowed: readonly string[] = CARD_STYLE_PROPERTIES[hook];
			for (const key of Object.keys(sheet[hook] ?? {})) {
				if (!allowed.includes(key))
					ctx.addIssue({ code: "unrecognized_keys", keys: [key], path: [hook] });
			}
		}
	});

// 画布按 ID 连接扁平图层，避免不可信包在形状校验时递归。未启用画布的卡沿用网格。
const distance = z.number().int().min(-4096).max(4096);
const extent = z.number().int().min(1).max(4096);
const spacing = z.number().int().min(0).max(128);
const layoutSchema = z
	.object({
		mode: z.enum(["free", "column", "row", "grid"]),
		gap: spacing.optional(),
		padding: spacing.optional(),
		columns: z.number().int().min(1).max(12).optional(),
	})
	.strict();
const layerName = z.string().regex(BLOCK_ID_RE);
const canvasSchema = z
	.object({
		layout: layoutSchema,
		height: extent.optional(),
		layers: z
			.array(
				z
					.object({
						id: layerName,
						parent: layerName.optional(),
						// 容器有自己的排版。普通图层的 id 直接引用块。
						layout: layoutSchema.optional(),
						width: z.union([extent, z.enum(["hug", "fill"])]).optional(),
						height: extent.optional(),
						pin: z
							.object({
								x: distance,
								y: distance,
								h: z.enum(["left", "center", "right"]).optional(),
								v: z.enum(["top", "center", "bottom"]).optional(),
							})
							.strict()
							.optional(),
						locked: z.boolean().optional(),
						angle: z.number().int().min(-180).max(180).optional(),
						background: styleColor.optional(),
						radius: z.number().int().min(0).max(256).optional(),
					})
					.strict(),
			)
			.max(CARD_SKIN_LIMITS.maxBlocks * 2),
	})
	.strict();

const alignment = z.enum(["start", "center", "end", "stretch"]);
const BlockBaseSchema = z.object({
	styles: styleSheet.optional(),
	align: z.object({ x: alignment.optional(), y: alignment.optional() }).strict().optional(),
	id: z.string().regex(BLOCK_ID_RE, { error: () => packageText("internal.schema.card-skin.19") }),
	grid: GridSchema,
	/** 字段路径,真值才画;字段必须在该卡种的 `CARD_SKIN_FIELDS` 里(装包时对表)。 */
	showIf: z
		.string()
		.regex(FIELD_PATH_RE, { error: () => packageText("internal.schema.card-skin.20") })
		.optional(),
	css: cssField,
	/** 这个块的资产变量(注在 wrapper 上)。 */
	assets: AssetVarsSchema.optional(),
});

/**
 * 块与包一律 `.strict()`:皮肤包是要被人手写、被人分享的格式,`showif` 这种笔误静默剥掉
 * 比报错贵得多;将来加字段靠 `schemaVersion` 递增,不靠老版本默默忽略。
 */
const BuiltinBlockSchema = BlockBaseSchema.extend({
	kind: z.literal("builtin"),
	builtin: z.string(),
}).strict();

const CustomBlockSchema = BlockBaseSchema.extend({
	kind: z.literal("custom"),
	/** 受限 HTML 子集(清洗在 server),文本里可写 `{a.b.c}` 占位符。 */
	html: z.string().refine((v) => cardSkinBytes(v) <= CARD_SKIN_LIMITS.maxHtmlBytes, {
		error: () =>
			packageText("internal.schema.card-skin.21", {
				value0: CARD_SKIN_LIMITS.maxHtmlBytes / 1024,
			}),
	}),
}).strict();

export const CardSkinBlockSchema = z.discriminatedUnion("kind", [
	BuiltinBlockSchema,
	CustomBlockSchema,
]);
export type CardSkinBlock = z.infer<typeof CardSkinBlockSchema>;
export type CardSkinBuiltinBlockRef = z.infer<typeof BuiltinBlockSchema>;
export type CardSkinCustomBlock = z.infer<typeof CustomBlockSchema>;

/**
 * **出血** —— 卡片四周那圈只为辉光存在的余量(2026-09-14 主人拍板)。
 *
 * 出图截的是 `html` 的 boundingBox,而 `box-shadow` / `filter` 的辉光**不参与布局**,
 * 画在卡外就被裁掉 —— 皮肤里那句 `box-shadow:0 0 28px …` 在成品里等于没写。留出这圈,
 * 辉光才有地方落。
 *
 * `size` 与 `color` **绑在一起必填**:出血那圈得有颜色,而 JPEG 没有 alpha —— 不给色
 * 就是一圈白边,暗色皮肤上比没有辉光更难看。色只收 hex,与旋钮的颜色档同一把尺子
 * ({@link KNOB_COLOR_RE}),不收 `var()` —— 这一句是渲染器拼出来的,不过清洗器那道门。
 *
 * **整个字段可以不写,不写就是没有出血**:存量皮肤与默认皮肤出的图逐字节不变。
 */
const CardSkinBleedSchema = z
	.object({
		size: z.number().int().min(CARD_SKIN_LIMITS.bleed.min).max(CARD_SKIN_LIMITS.bleed.max),
		color: z
			.string()
			.regex(KNOB_COLOR_RE, { error: () => packageText("internal.schema.card-skin.22") }),
	})
	.strict();
export type CardSkinBleed = z.infer<typeof CardSkinBleedSchema>;

const GroupSchema = z
	.object({
		members: z.array(z.string().regex(BLOCK_ID_RE)).min(2).max(CARD_SKIN_LIMITS.maxBlocks),
		layout: z.enum(["fixed", "even"]),
	})
	.strict();

const CardSkinCardShapeSchema = z
	.object({
		templateStyles: z
			.record(
				z.string().regex(CARD_TEMPLATE_HOOK_RE),
				styleValues.extend({
					opacity: z.number().int().min(0).max(100).optional(),
					blur: z.number().int().min(0).max(40).optional(),
				}),
			)
			.refine((v) => Object.keys(v).length <= CARD_SKIN_LIMITS.maxBlocks)
			.optional(),
		template: z
			.string()
			.min(1)
			.refine((s) => cardSkinBytes(s) <= CARD_SKIN_LIMITS.maxTemplateBytes)
			.optional(),
		canvas: canvasSchema.optional(),
		width: z.number().int().min(CARD_SKIN_LIMITS.width.min).max(CARD_SKIN_LIMITS.width.max),
		/** 卡片四周留给辉光的余量。不写 = 没有出血,见 {@link CardSkinBleedSchema}。 */
		bleed: CardSkinBleedSchema.optional(),
		gap: z
			.object({
				row: z
					.number()
					.int()
					.min(CARD_SKIN_LIMITS.gap.min)
					.max(CARD_SKIN_LIMITS.gap.max)
					.optional(),
				column: z
					.number()
					.int()
					.min(CARD_SKIN_LIMITS.gap.min)
					.max(CARD_SKIN_LIMITS.gap.max)
					.optional(),
			})
			.optional(),
		/**
		 * 12 列各自的宽度。不写 = 12 等分;写就得**恰好 12 项**(列数是固定的,块的
		 * `column` / `span` 都按它算)。
		 */
		columns: z
			.array(CardSkinColumnSchema)
			.length(CARD_SKIN_LIMITS.columns, {
				error: () =>
					packageText("internal.schema.card-skin.23", { value0: CARD_SKIN_LIMITS.columns }),
			})
			.optional(),
		/** 根块两层的 CSS(清洗后每条选择器以 `[data-bn="frame"]` / `[data-bn="glass"]` 起头)。 */
		css: cssField,
		/** 这张卡外框的资产变量(注在 frame 上)。 */
		assets: AssetVarsSchema.optional(),
		groups: z
			.array(GroupSchema)
			.max(Math.floor(CARD_SKIN_LIMITS.maxBlocks / 2))
			.optional(),
		blocks: z.array(CardSkinBlockSchema).max(CARD_SKIN_LIMITS.maxBlocks, {
			error: () =>
				packageText("internal.schema.card-skin.24", { value0: CARD_SKIN_LIMITS.maxBlocks }),
		}),
		/**
		 * 🪦 **已退役**(ADR-0014 决策 10 的 2026-09-19 🔗)。形态覆盖 —— 一份基础版式 + 每个
		 * 形态在它上面改几块。出图端从此没有形态:块照数据画,没数据的不画、整行空的行压掉。
		 *
		 * 字段**留着不删**:这张卡是 `.strict()` 的,删了之后已经写着这一项的老皮肤会以
		 * `Unrecognized key: "variants"` 装不进来也存不下去。收进来之后由下面那道 transform
		 * 当场丢掉,谁都读不到它。
		 */
		variants: z.unknown().optional(),
	})
	.strict();

/**
 * 一张卡。**装进来的那一刻就把退役的 `variants` 摘掉**:留在结果里的话,下游(渲染器、
 * AI 工具面、编辑器)随手就能再把它读回去,而这一层已经没人认它了 —— 一个读得到、
 * 不生效的字段比没有更糟。所以口子只开在**入口**,出口那头它不存在。
 */
export const CardSkinCardSchema = CardSkinCardShapeSchema.transform(
	({ variants, ...card }) => card,
);
export type CardSkinCard = z.infer<typeof CardSkinCardSchema>;

function validCanvas(card: CardSkinCard) {
	const canvas = card.canvas;
	if (!canvas) return true;
	const blocks = new Set(card.blocks.map((b) => b.id));
	const byId = new Map(canvas.layers.map((l) => [l.id, l]));
	if (byId.size !== canvas.layers.length) return false;
	for (const layer of canvas.layers) {
		if (layer.layout ? blocks.has(layer.id) : !blocks.delete(layer.id)) return false;
		const seen = new Set([layer.id]);
		let parent = layer.parent;
		while (parent) {
			const container = byId.get(parent);
			if (!container?.layout || seen.has(parent)) return false;
			seen.add(parent);
			parent = container.parent;
		}
	}
	return blocks.size === 0;
}

export const CardSkinManifestSchema = z
	.object({
		schemaVersion: z.literal([2, CARD_SKIN_SCHEMA_VERSION], {
			error: () =>
				packageText("internal.schema.card-skin.26", { value0: CARD_SKIN_SCHEMA_VERSION }),
		}),
		dataVersion: z.number().int().min(1),
		name: z.string().min(CARD_SKIN_LIMITS.name.min).max(CARD_SKIN_LIMITS.name.max),
		author: z.string().max(CARD_SKIN_LIMITS.author.max).optional(),
		description: z.string().max(CARD_SKIN_LIMITS.description.max).optional(),
		/** 这套皮肤自己的旋钮(面板照它生成控件)。 */
		knobs: z
			.array(CardSkinKnobSchema)
			.max(CARD_SKIN_KNOB_LIMITS.maxKnobs, {
				error: () =>
					packageText("internal.schema.card-skin.27", { value0: CARD_SKIN_KNOB_LIMITS.maxKnobs }),
			})
			.optional(),
		/** 皮肤自带的字体(family 全表唯一,装包时对包内资产)。 */
		fonts: z
			.array(CardSkinFontSchema)
			.max(CARD_SKIN_LIMITS.maxFonts, {
				error: () =>
					packageText("internal.schema.card-skin.28", { value0: CARD_SKIN_LIMITS.maxFonts }),
			})
			.optional(),
		sharedCss: cssField,
		partials: z
			.record(
				z.string().regex(CARD_PARTIAL_RE),
				z
					.string()
					.trim()
					.min(1)
					.refine((s) => cardSkinBytes(s) <= CARD_SKIN_LIMITS.maxTemplateBytes),
			)
			.refine((value) => Object.keys(value).length <= CARD_SKIN_LIMITS.maxPartials)
			.optional(),
		cards: z.partialRecord(CardKindSchema, CardSkinCardSchema),
		styles: z
			.object({
				all: styleSheet.optional(),
				live: styleSheet.optional(),
				post: styleSheet.optional(),
			})
			.strict()
			.optional(),
	})
	.strict()
	.superRefine((m, ctx) => {
		if (m.schemaVersion === 2 && (m.styles || m.sharedCss !== undefined || m.partials))
			ctx.addIssue({
				code: "custom",
				path: ["styles"],
				message: packageText("internal.card-skin.needsV3"),
			});
		for (const kind of CARD_KINDS) {
			const card = m.cards[kind];
			if (m.schemaVersion === 2 && card?.blocks.some((b) => b.align))
				ctx.addIssue({
					code: "custom",
					path: ["cards", kind, "blocks"],
					message: packageText("internal.card-skin.needsV3"),
				});
			if (!card) continue;
			if (
				(card.templateStyles && !card.template) ||
				(card.template !== undefined &&
					(m.schemaVersion === 2 ||
						card.blocks.length ||
						card.canvas ||
						card.groups ||
						card.columns ||
						card.gap))
			) {
				ctx.addIssue({
					code: "custom",
					path: ["cards", kind, "template"],
					message:
						m.schemaVersion === 2
							? packageText("internal.card-skin.needsV3")
							: packageText("internal.card-skin.templateConflict"),
				});
			}
			const enhanced = card.canvas || card.blocks.some((b) => b.styles);
			if (enhanced) {
				const supported = kind === "post" || kind === "live";
				const validStyles = card.blocks.every((b) => {
					if (!b.styles) return true;
					const roles =
						b.kind === "builtin" && Object.hasOwn(CARD_STYLE_PARTS, b.builtin)
							? Object.values(CARD_STYLE_PARTS[b.builtin])
							: [];
					return Object.keys(b.styles).every((h) => roles.some((r) => r === h));
				});
				if (m.schemaVersion === 2 || !supported || !validCanvas(card) || !validStyles)
					ctx.addIssue({
						code: "custom",
						path: ["cards", kind],
						message:
							m.schemaVersion === 2
								? packageText("internal.card-skin.needsV3")
								: packageText("internal.card-skin.invalidCanvas"),
					});
			}
			if (!card.groups) continue;
			const path = ["cards", kind, "groups"];
			if (m.schemaVersion === 2) {
				ctx.addIssue({ code: "custom", path, message: packageText("internal.card-skin.needsV3") });
				continue;
			}
			const byId = new Map(card.blocks.map((b) => [b.id, b.grid]));
			const grouped = new Set<string>();
			for (const [i, group] of card.groups.entries()) {
				const first = byId.get(group.members[0]);
				let right = 0;
				for (const id of group.members) {
					const grid = byId.get(id);
					if (
						!grid ||
						grouped.has(id) ||
						(group.layout === "even" &&
							(grid.row !== first?.row ||
								(grid.rowSpan ?? 1) !== (first.rowSpan ?? 1) ||
								grid.column <= right))
					) {
						ctx.addIssue({
							code: "custom",
							path: [...path, i],
							message: packageText("internal.card-skin.invalidGroup"),
						});
						break;
					}
					grouped.add(id);
					right = grid.column + grid.span - 1;
				}
			}
		}
	});
export type CardSkinManifest = z.infer<typeof CardSkinManifestSchema>;

export type ParseCardSkinResult = Result<{ manifest: CardSkinManifest }>;

/**
 * 格式版本不对的包,只回那一句话(没有就是版本没毛病、往下走形状校验)。先于一切形状校验:老包的字段名整套换过,
 * 逐项报「认不得的键」只会淹没真正的原因。清单里 `schemaVersion` 是字面量,版本不对时形状校验一定也过不了。
 */
function versionRejection(raw: unknown): string[] | undefined {
	const version = (raw as { schemaVersion?: unknown } | null)?.schemaVersion;
	if (typeof version !== "number" || !Number.isInteger(version)) return undefined;
	if (version < 2) return [oldCardSkinMessage()];
	if (version > CARD_SKIN_SCHEMA_VERSION) return [newerCardSkinMessage()];
	return undefined;
}

const LEGACY_LIVE_BLOCKS = new Map([
	["heatScore", "currentViewers"],
	["vipViewers", "totalViewers"],
]);

function upgradeLiveSlots(card: CardSkinCard): void {
	const builtins = new Set(card.blocks.flatMap((b) => (b.kind === "builtin" ? [b.builtin] : [])));
	// 开发版的两个独立块折回共用位置。如果皮肤只有旧块，保留其 ID、位置和样式。
	card.blocks = card.blocks.filter((b) => {
		if (b.kind !== "builtin") return true;
		const slot = LEGACY_LIVE_BLOCKS.get(b.builtin);
		if (!slot) return true;
		if (builtins.has(slot)) return false;
		b.builtin = slot;
		return true;
	});
	// 旧皮肤可以让粉丝与累计观看共用一整行。两者现在能同时出现，平分这一行。
	const fullRow = card.blocks.filter(
		(b) =>
			b.kind === "builtin" &&
			!b.showIf &&
			b.grid.column === 1 &&
			b.grid.span === 12 &&
			(b.grid.rowSpan ?? 1) === 1 &&
			b.grid.z === undefined,
	);
	for (const audience of fullRow) {
		if (audience.kind !== "builtin" || audience.builtin !== "totalViewers") continue;
		const fans = fullRow.find(
			(b) => b.kind === "builtin" && b.builtin === "followers" && b.grid.row === audience.grid.row,
		);
		if (!fans) continue;
		audience.grid.span = 6;
		fans.grid.column = 7;
		fans.grid.span = 6;
	}
}

/**
 * 装包 / 保存的门:形状(zod)+ 跨字段规矩(id 唯一、内置块名在目录里、网格不越界、
 * showIf 指向该卡种真有的字段)。**不清洗 CSS / HTML**,那是 server 清洗器的事。
 */
export function parseCardSkin(raw: unknown): ParseCardSkinResult {
	const parsed = CardSkinManifestSchema.safeParse(raw);
	if (!parsed.success) {
		return invalid(
			versionRejection(raw) ??
				parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`),
		);
	}
	const m = parsed.data;
	if (m.cards.live && !m.cards.live.canvas && !m.cards.live.template)
		upgradeLiveSlots(m.cards.live);
	const errors: string[] = [];
	const families = new Set<string>();
	m.fonts?.forEach((f, i) => {
		if (families.has(f.family))
			errors.push(packageText("internal.schema.card-skin.29", { value0: i, value1: f.family }));
		families.add(f.family);
	});
	const knobKeys = new Set<string>();
	m.knobs?.forEach((k, i) => {
		const at = `knobs[${i}]`;
		// 两枚同 key 的旋钮注的是同一个变量:面板画两个控件,拧哪个都被另一个盖掉。
		if (knobKeys.has(k.key))
			errors.push(packageText("internal.schema.card-skin.30", { value0: at, value1: k.key }));
		knobKeys.add(k.key);
		if (k.type === "number") {
			if (k.min > k.max)
				errors.push(
					packageText("internal.schema.card-skin.31", { value0: at, value1: k.min, value2: k.max }),
				);
			else if (k.default < k.min || k.default > k.max) {
				errors.push(
					packageText("internal.schema.card-skin.32", {
						value0: at,
						value1: k.default,
						value2: k.min,
						value3: k.max,
					}),
				);
			}
		}
		if (k.type === "select" && !k.options.some((o) => o.value === k.default)) {
			errors.push(packageText("internal.schema.card-skin.33", { value0: at, value1: k.default }));
		}
	});
	for (const kind of CARD_KINDS) {
		const card = m.cards[kind];
		if (!card) continue;
		// 定宽列吃光卡宽 → fr 列全塌成 0,块要么互相叠、要么整列看不见。宁可拒收:
		// 这种包在编辑器里也画不出人想要的样子,进门再报比进门前报难查得多。
		if (card.columns) {
			const px = card.columns.reduce((sum, c) => sum + ("px" in c ? c.px : 0), 0);
			if (px >= card.width) {
				errors.push(
					packageText("internal.schema.card-skin.34", {
						value0: kind,
						value1: px,
						value2: card.width,
					}),
				);
			}
		}
		const ids = new Set<string>();
		const fields = new Set(CARD_SKIN_FIELDS[kind].map((x) => x.path));
		const catalogue = CARD_SKIN_BUILTIN_BLOCKS[kind];
		card.blocks.forEach((b, i) => {
			const at = `cards.${kind}.blocks[${i}]`;
			if (ids.has(b.id))
				errors.push(packageText("internal.schema.card-skin.35", { value0: at, value1: b.id }));
			ids.add(b.id);
			if (b.grid.column + b.grid.span - 1 > CARD_SKIN_LIMITS.columns) {
				errors.push(
					packageText("internal.schema.card-skin.36", {
						value0: at,
						value1: b.grid.column,
						value2: b.grid.span,
						value3: CARD_SKIN_LIMITS.columns,
					}),
				);
			}
			if (b.grid.row + (b.grid.rowSpan ?? 1) - 1 > CARD_SKIN_LIMITS.maxRows) {
				errors.push(
					packageText("internal.schema.card-skin.37", {
						value0: at,
						value1: CARD_SKIN_LIMITS.maxRows,
					}),
				);
			}
			if (b.kind === "builtin" && !(b.builtin in catalogue)) {
				errors.push(
					packageText("internal.schema.card-skin.38", {
						value0: at,
						value1: kind,
						value2: b.builtin,
					}),
				);
			}
			if (b.showIf && !fields.has(b.showIf)) {
				errors.push(
					packageText("internal.schema.card-skin.39", {
						value0: at,
						value1: kind,
						value2: b.showIf,
					}),
				);
			}
		});
	}
	return errors.length ? invalid(errors) : ok({ manifest: m });
}

// ---- 默认皮肤 ----------------------------------------------------------------

/** 默认皮肤的 id,保留字;内置只读,要改先复制一份。 */
export const DEFAULT_CARD_SKIN_ID = "default";

/**
 * 皮肤 id:`default` 是内置那份,其余由 server 的皮肤库生成(时间戳 36 进制 + 随机 hex,
 * 与 dashboard 皮肤同款)。它是落盘目录名与配置里的引用键,所以在 schema 这一步就把
 * 路径穿越那类字符挡在门外。
 */
export const CardSkinIdSchema = z
	.string()
	.regex(/^[a-z0-9][a-z0-9-]{0,63}$/, { error: () => packageText("internal.schema.card-skin.40") });

type B = CardSkinBlock;

/**
 * 块名 → 默认块 id。块名是驼峰(`creatorAvatar`),而块 id 只准小写字母、数字与连字符(`CardSkinBlockSchema`),
 * 所以默认 id 是它的连字符写法(`creator-avatar`);单词的块名原样(`title` → `title`)。
 */
const kebabId = (name: string): string => name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);

/**
 * 一个内置块。id 默认是块名的连字符写法({@link kebabId});会出现两次的(分割线)
 * 另给。`css` 只写这一块自己的。
 */
const at = (
	builtin: string,
	grid: CardSkinBlock["grid"],
	css?: string,
	/**
	 * 块里部件的规则,接在 self 那条后面。写成清洗器的规范形(`[data-bn="self"] ` 起头)——
	 * 默认皮肤要一字不改地过装包门。
	 */
	rules = "",
	/**
	 * 自定义 id。**排在 `rules` 后面**是因为几乎每块都要 rules、几乎没块要自定义 id ——
	 * 反过来的顺序逼着 26 处各摆一个 `undefined` 占位,读的时候得数逗号才知道末尾那串
	 * 是什么。今天只剩投稿视频封面那一处要占位。
	 */
	id: string = kebabId(builtin),
): B => ({
	id,
	kind: "builtin",
	builtin,
	grid,
	...(css || rules ? { css: `${css ? `[data-bn="self"]{${css}}` : ""}${rules}` } : {}),
});

/**
 * 块里一件部件(多半是块的根:`image` / `text` / `pill` / `line` …)的规则,接在 self 那条后面。
 * 这些规则就是内置块**长什么样**的全部(ADR-0014 决策 7 的 2026-09-19 🔗):渲染器只画结构,
 * 字号 / 字色 / 圆角 / 胶囊底色都在这里,一份皮肤 JSON 就是卡片的全部样子。
 */
const part = (hook: string, decls: string) => `[data-bn="self"] [data-bn="${hook}"]{${decls}}`;

/** 分割线自己:1px 高、两边各留 16px、淡淡一条。四种卡同一条。 */
const DIVIDER_LINE = part("line", "height:1px;margin:0 16px;background:rgba(0,0,0,.06)");

/** 醒目留言卡的分割线:两头透明、中间档位色的一道渐变(档位色是数据,渲染器注在变量里)。 */
const SC_LINE = part(
	"line",
	"height:1px;background:linear-gradient(to right,transparent,var(--bn-card-tier-color),transparent)",
);

/** 直播卡数据区三件(人气 / 分区 / 粉丝)共用的文字样子。 */
const DATA_TEXT = part("text", "padding:0 16px;font-size:13px;color:#666");

/** 作品卡互动数共用的文字样子，图标跟着 `color` 走。 */
const STAT_TEXT = part("text", "gap:6px;font-size:13px;color:#999");

/** 通栏一行。 */
const full = (row: number) => ({ row, column: 1, span: CARD_SKIN_LIMITS.columns });

/**
 * 通栏、且**跨好几行**的高块(封面、图廊)。
 *
 * `rowSpan` 在这儿是块在网格里的**高度声明**(2026-09-18 主人拍板,ADR-0014 决策 6 的 🔗):
 * 真卡的行由内容撑,跨行数只是把「这块大约有多高」写进数据 —— 按编辑器画布一行 56px
 * 折算,封面 300 来像素就是 5 行。出图不受影响(中间那几行空着,高度是 0),画布却能照
 * 着画出真实的比例,而且检查器、画布、JSON 三处说的是同一个数。后面的块行号顺着往后排。
 */
const tall = (row: number, rowSpan: number) => ({ ...full(row), rowSpan });

/**
 * 两侧各一列定宽、中间十列等分。左边那列就是**头像列**:宽度 = 左内边距 + 头像 + 头像与名字
 * 的间距,名字从第 2 列起正好落在原来的位置。右边补一列同宽的,整张卡才左右对称 ——
 * 动态卡的三个互动数各占四列,居中后仍落在卡的三等分附近。
 */
const avatarColumns = (px: number): CardSkinColumn[] => [
	{ px },
	...Array.from({ length: CARD_SKIN_LIMITS.columns - 2 }, () => ({ fr: 1 })),
	{ px },
];

/** 块在格子里水平居中(块里是定宽的圆框 / 自带底色的胶囊,不居中就贴左)。 */
const CENTER = "display:flex;justify-content:center";

/**
 * 视频卡那圈灰底圆角容器 —— **没有这个元素**,它是封面 + 标题 / 简介 / 播放数四块**各带一段
 * 灰底**拼出来的(决策 8 的 2026-09-18 🔗:覆盖层与容器一律用网格 + CSS 表达,不造隐形底板块)。
 * `margin:0 16px` 让灰底与封面同宽,块自己的 `padding` 再把文字往里缩 12px。
 */
const VIDEO_BG = "background:rgba(0,0,0,.04)";
const VIDEO_INSET = `margin:0 16px;${VIDEO_BG}`;
/** 首尾两块分担上下圆角(`rounded-lg` = .5rem = 8px)。 */
const VIDEO_TOP_RADIUS = "border-radius:8px 8px 0 0";
const VIDEO_BOTTOM_RADIUS = "border-radius:0 0 8px 8px";

/**
 * 头部三件(头像 img、名字 span、时间 span)都是**行内**元素。在复合块里它们是 flex 子项,
 * 高度就是自己那一行;单独放进块的 wrapper(普通块容器)里,行盒会按继承来的字号撑高、
 * img 底下还会多出基线那一截 —— 头部整体高出好几个像素。wrapper 做成 flex 把它们块化。
 */
const HEAD = "display:flex";

/** v2 缺卡时沿用原有块布局。v3 的出厂皮肤在下方独立定义。 */
export const BLOCK_CARD_SKIN: CardSkinManifest = {
	schemaVersion: CARD_SKIN_SCHEMA_VERSION,
	dataVersion: CARD_DATA_VERSION,
	get name() {
		return packageText("internal.schema.card-skin.41");
	},
	get description() {
		return packageText("internal.schema.card-skin.42");
	},
	/**
	 * 出厂那四枚旋钮。`default` 只是面板控件的起始位置,**不注入** —— 玻璃白纱那枚的
	 * 各卡兜底写在 CSS 里({@link glassBase}),一注就把三档基线塌成一档。
	 */
	knobs: [
		{
			key: DEFAULT_SKIN_KNOB_KEYS.gradientStart,
			get label() {
				return packageText("internal.schema.card-skin.43");
			},
			type: "color",
			default: DEFAULT_CARD_GRADIENT[0],
		},
		{
			key: DEFAULT_SKIN_KNOB_KEYS.gradientEnd,
			get label() {
				return packageText("internal.schema.card-skin.44");
			},
			type: "color",
			default: DEFAULT_CARD_GRADIENT[1],
		},
		{
			key: DEFAULT_SKIN_KNOB_KEYS.glassOpacity,
			get label() {
				return packageText("internal.schema.card-skin.45");
			},
			type: "number",
			default: 0.82,
			min: 0,
			max: 1,
			step: 0.01,
		},
		{
			key: DEFAULT_SKIN_KNOB_KEYS.glassBlur,
			get label() {
				return packageText("internal.schema.card-skin.46");
			},
			type: "number",
			default: 10,
			min: 0,
			max: 40,
			step: 1,
			unit: "px",
		},
		// 起手位置是空 = 跟着渲染那台机器的兜底链走(从前那句「默认(交给渲染那台机器)」)。
		{
			key: DEFAULT_SKIN_KNOB_KEYS.font,
			get label() {
				return packageText("internal.schema.card-skin.47");
			},
			type: "font",
			default: "",
		},
		// 图片旋钮没有 default:主人自己的图,皮肤起不出默认值来 —— 没选时外框那条规则里
		// 的渐变兜底顶上。
		{
			key: DEFAULT_SKIN_KNOB_KEYS.wallpaper,
			get label() {
				return packageText("internal.schema.card-skin.48");
			},
			type: "image",
		},
	],
	cards: {
		live: {
			width: 600,
			// 16 + 44(头像)+ 10(间距)
			columns: avatarColumns(70),
			css: `${FRAME_BG_USER}${FRAME_PAD}${GLASS_LIVE}`,
			blocks: [
				// **跨行在这块是真高度**(决策 6 的 2026-09-18 🔗):封面标了 `heightFromRows`,
				// 6 行 = 336px,图按 `object-fit:cover` 填满。
				//
				// 原先写的是 5 行,而那是**低报**的 —— 568 宽(600 减两边 16px 内边距)的 16:9
				// 封面自然高约 319.5px,画布上一直画矮了一行。高度变真之后取最接近的 6 行:
				// 比从前高约 16px,而且从此**不管 B 站给的是什么比例都是这个高度**(4:3 那种
				// 会被裁掉一截),换来的是卡片高度可预期。
				at("cover", tall(1, 6), "padding:0 16px", part("image", "border-radius:8px")),
				// 角标与封面同占第 1 行、层次更高:靠上靠右收成内容宽,外边距把它推到从前
				// `top-3 right-3` 的位置(右边那 28px = 封面的 16px 内边距 + 12px)。
				// **列号收到它真正占的那两列**(本机量过:角标 501–557,第 11 列 472–515、
				// 第 12 列 515–585)—— 出图一个像素都不差(右边缘由格子右沿定,而两种写法的
				// 右沿是同一条),但画布只看 JSON,声明通栏它就画一整行。
				// `HEAD`(flex)不能省 —— 角标是 inline-flex,块容器里会起一条线盒,行高的
				// 半个 leading 把它往下压 1.5px(本机量过)。
				// 胶囊的底色是数据(直播中粉 / 下播灰),渲染器注在 `--bn-live-status-color` 里。
				at(
					"status",
					{ row: 1, column: 11, span: 2, z: 1 },
					`${HEAD};align-self:start;justify-self:end;margin:12px 28px 0 0`,
					part(
						"pill",
						"height:24px;padding:1px 10px 0;border-radius:12px;background-color:var(--bn-live-status-color);color:#fff;font-size:12px;font-weight:700;line-height:1",
					),
				),
				// ⚠️ 从第 7 行起 —— **封面占的是 r1–r6**(跨 6 行)。封面改行数时这一摞必须跟着推,
				// 不然头像就落进封面的最后一行、半个身子压在图里(2026-09-18 栽过一次,主人指着
				// 预览说「UP 主信息已经和封面嵌到一起了」)。「没有不小心叠上的块」那条守卫
				// 现在钉着它。
				at(
					"creatorAvatar",
					{ row: 7, column: 1, span: 1, rowSpan: 2 },
					`${HEAD};padding:14px 0 0 16px;align-self:center`,
					part("image", "width:44px;height:44px;border-radius:9999px"),
				),
				at(
					"creatorName",
					{ row: 7, column: 2, span: 11 },
					`${HEAD};padding-top:14px;align-self:end`,
					part("text", "font-size:16px;font-weight:700;line-height:1;color:#18191C"),
				),
				at(
					"time",
					{ row: 8, column: 2, span: 11 },
					`${HEAD};padding-top:2px;align-self:start`,
					part("text", "font-size:12px;color:#999"),
				),
				at(
					"title",
					full(9),
					"padding-top:10px",
					part(
						"text",
						"padding:0 16px;font-size:17px;font-weight:700;line-height:1.375;color:#18191C",
					),
				),
				at(DIVIDER_TYPE, full(10), "padding-top:10px", DIVIDER_LINE, "divider-1"),
				// 第一行左侧开播时显示人气，下播时显示点赞。第二行给观众人数和粉丝数各留半行。
				at("currentViewers", { row: 11, column: 1, span: 6 }, "padding-top:10px", DATA_TEXT),
				at("likes", { row: 11, column: 1, span: 6 }, "padding-top:10px", DATA_TEXT),
				at(
					"category",
					{ row: 11, column: 7, span: 6 },
					"padding-top:10px;text-align:right",
					DATA_TEXT,
				),
				at("totalViewers", { row: 12, column: 1, span: 6 }, "padding-top:4px", DATA_TEXT),
				at(
					"followers",
					{ row: 12, column: 7, span: 6 },
					"padding-top:4px;text-align:right",
					DATA_TEXT,
				),
				at(
					"description",
					full(13),
					"padding-top:16px",
					part("text", "padding:0 16px;font-size:13px;line-height:1.5;color:#999"),
				),
			],
		},
		post: {
			width: 600,
			// 16 + 52(头像)+ 12(间距)
			columns: avatarColumns(80),
			groups: [
				{ layout: "even", members: ["share-count", "comment-count", "like-count", "save-count"] },
			],
			css: `${FRAME_BG_USER}${FRAME_PAD}${GLASS_DYNAMIC}`,
			blocks: [
				at(
					"creatorAvatar",
					{ row: 1, column: 1, span: 1, rowSpan: 2 },
					`${HEAD};padding-left:16px;align-self:center`,
					part("image", "width:52px;height:52px;border-radius:9999px"),
				),
				// UP 主名的颜色是数据(大会员粉 / 常规墨色),渲染器注在 `--bn-up-name-color` 里。
				at(
					"creatorName",
					{ row: 1, column: 2, span: 11 },
					`${HEAD};align-self:end`,
					part(
						"text",
						"font-size:17px;font-weight:700;line-height:1;color:var(--bn-up-name-color)",
					),
				),
				at(
					"time",
					{ row: 2, column: 2, span: 11 },
					`${HEAD};padding-top:3px;align-self:start`,
					part("text", "font-size:12px;color:#999"),
				),
				at(DIVIDER_TYPE, full(3), "padding:12px 0", DIVIDER_LINE, "divider-1"),
				// 话题行:图标跟着 `color` 走(`fill="currentColor"`),所以只写一处颜色。
				at(
					"topic",
					full(4),
					"padding:0 16px",
					part("text", "gap:5px;margin-bottom:8px;font-size:13px;font-weight:700;color:#00AEEC"),
				),
				// 正文富文本整段留在渲染器(决策 7 正文「内置块渲染逻辑不动」),这块只排版。
				at("text", full(5), "padding:0 16px"),
				// ── 投稿视频那张卡:五块 + 一圈用 CSS 拼出来的灰底容器 ──────────────
				// 容器不是块(不造隐形底板),而是三段文字**各带一段灰底**、首尾分担圆角;
				// 封面上那 4px 是从前容器的 `mt-1`。568 宽的 16:9 封面约 320px 高 → 6 行。
				// 灰底也垫在封面下面 —— 从前那圈容器就是这么包的,封面预取失败时露出来的是这层灰
				// 而不是卡片背景。`overflow:hidden` 让圆角真的切到图上(圆角在 wrapper 上,
				// 图是它的孩子)。上面那 4px 是从前容器的 `mt-1`,用 margin 让灰底跟着让出来。
				at(
					"videoCover",
					tall(6, 6),
					`margin:4px 16px 0;${VIDEO_BG};${VIDEO_TOP_RADIUS};overflow:hidden`,
					// 整份默认皮肤里唯一「有 id 没 rules」的块 —— 占位只剩这一处。
					"",
					"video-cover",
				),
				// 角标叠在封面右下角、层次更高(24px = 16px 内边距 + 8px)。格子收到它真正占的
				// 那一小块:封面跨 6–11 行,角标只摆在**最后那一行**(第 11 行的下沿就是封面的
				// 下沿,贴底的结果一模一样),列也只占第 12 列(本机量过:角标 519–561,
				// 第 12 列 505–585)。
				at(
					"videoDuration",
					{ row: 11, column: 12, span: 1, z: 1 },
					`${HEAD};align-self:end;justify-self:end;margin:0 24px 8px 0`,
					part(
						"pill",
						"padding:2px 6px;border-radius:4px;background:rgba(0,0,0,.6);color:#fff;font-size:12px;font-weight:700;line-height:1.4",
					),
					"video-duration",
				),
				at(
					"videoTitle",
					full(12),
					`${VIDEO_INSET};padding:12px 12px 0`,
					part("text", "font-size:16px;font-weight:700;color:#18191C"),
					"video-title",
				),
				at(
					"videoDescription",
					full(13),
					`${VIDEO_INSET};padding:6px 12px 0`,
					part("text", "font-size:12px;color:#999"),
					"video-description",
				),
				at(
					"videoStats",
					full(14),
					`${VIDEO_INSET};padding:10px 12px 12px;${VIDEO_BOTTOM_RADIUS}`,
					`${part("text", "gap:12px;font-size:12px;color:#999")}${part("stat", "gap:4px")}`,
					"video-stats",
				),
				// 图廊与视频互斥,**摆在同一片行**(决策 10 的 2026-09-18 🔗)。分开排行号的话
				// 出图一样,但画布上看「视频投稿」那一场时,图廊那七行就是七行标着「这一场
				// 不画」的死地,反过来也一样。
				//
				// ⚠️ 互斥**由数据自己表达**:没视频的卡,那五块取不到东西、整块不画;没图的卡
				// 图廊同理。从前另写过一层「形态覆盖」把对方藏起来,2026-09-19 现查过它在这份
				// 默认皮上零作用,已整层退役(决策 10 的 🔗)。画布那头靠块目录的 `scenes`
				// 知道两组各属哪一场,出图端不读它。
				// 图廊前那 8px 是旧正文里跟在文字后面的间距。九图图廊约 400px 高 → 7 行。
				at("images", tall(6, 7), "padding:8px 16px 0"),
				// 转发框整个缩到 85%(`zoom`)—— 框里是一整张内层卡,不缩的话两层同字号,
				// 读不出谁是谁。左边那道蓝与灰底是它作为「引用」的标记。
				at(
					"repost",
					full(15),
					"padding:0 16px",
					part(
						"bubble",
						"margin-top:8px;padding:12px 0;border-radius:8px;background:rgba(0,0,0,.04);border-left:5px solid #00AEEC;zoom:.85",
					),
				),
				// 附加卡自己带全套观感(builder 画的),这块只管把它摆进来:上面 12px、
				// 两边 16px —— 那 16px 从前写在块里的一层壳上。
				at("attachment", full(16), "padding:12px 16px 0"),
				at(DIVIDER_TYPE, full(17), "padding:12px 0", DIVIDER_LINE, "divider-2"),
				at("shareCount", { row: 18, column: 1, span: 3 }, CENTER, STAT_TEXT, "share-count"),
				at("commentCount", { row: 18, column: 4, span: 3 }, CENTER, STAT_TEXT, "comment-count"),
				at("likeCount", { row: 18, column: 7, span: 3 }, CENTER, STAT_TEXT, "like-count"),
				at("saveCount", { row: 18, column: 10, span: 3 }, CENTER, STAT_TEXT, "save-count"),
			],
		},
		superchat: {
			width: 290,
			css: `${FRAME_BG_TIER}${frameBox("width:290px;padding:15px")}${GLASS_SC}`,
			blocks: [
				// 金额是渐变裁字:用 text-align 居中,渐变才与旧的一样铺满整行。字本身透明,
				// 看见的是背景那道渐变被 `background-clip:text` 裁成字形 —— 两枚档位色是数据,
				// 渲染器注在 `--bn-card-tier-color` / `--bn-card-tier-color-end` 里。
				at(
					"amount",
					full(1),
					"text-align:center",
					part(
						"text",
						"font-size:36px;font-weight:700;color:transparent;-webkit-background-clip:text;background-clip:text;background-image:linear-gradient(135deg,var(--bn-card-tier-color),var(--bn-card-tier-color-end))",
					),
				),
				at(
					"duration",
					full(2),
					CENTER,
					part(
						"pill",
						"gap:4px;margin-top:5px;padding:4px 10px;border-radius:12px;background-color:var(--bn-card-tier-color);color:#fff;font-size:12px;font-weight:700",
					),
				),
				at(DIVIDER_TYPE, full(3), "padding-top:15px", SC_LINE, "divider-1"),
				// 圆与尺寸写在**框**上(它 `overflow:hidden`),里头的图填满即可。
				at(
					"viewerAvatar",
					full(4),
					`padding-top:12px;${CENTER}`,
					part("image", "width:70px;height:70px;border-radius:9999px"),
				),
				at(
					"viewerName",
					full(5),
					`padding-top:8px;${CENTER}`,
					part(
						"pill",
						"padding:5px 14px;border-radius:15px;background-color:var(--bn-card-tier-color);color:#fff;font-weight:700;font-size:14px",
					),
				),
				at(
					"to",
					full(6),
					`padding-top:8px;${CENTER}`,
					`${part("text", "gap:5px;font-size:12px;color:#666")}${part("label", "margin-right:3px")}${part("creator", "gap:2px")}${part("creatorAvatar", "width:18px;height:18px;border-radius:9999px;border:1px solid rgba(0,0,0,.1)")}`,
				),
				// 留言整块居中:块的根是一层撑满格子的壳,`text-align` 写在格子上继承下去。
				at(
					"message",
					full(7),
					"padding-top:12px;text-align:center",
					`${part("bubble", "padding:10px 12px;background:rgba(255,255,255,.5);border-radius:8px")}${part("text", "font-size:13px;color:#333;line-height:1.6")}`,
				),
			],
		},
		membership: {
			width: 430,
			columns: [
				...Array.from({ length: 8 }, () => ({ fr: 1 })),
				...Array.from({ length: 4 }, () => ({ px: 43.75 })),
			],
			css: `${FRAME_BG_TIER}${frameBox("width:430px;height:220px;padding:15px")}${GLASS_GUARD}`,
			blocks: [
				// 圆与尺寸写在**框**上(它 `overflow:hidden`),里头的图填满即可。
				at(
					"viewerAvatar",
					{ row: 1, column: 1, span: 4, rowSpan: 2 },
					"padding:12px 0 0 16px;align-self:start",
					part("image", "width:90px;height:90px;border-radius:9999px"),
				),
				// 两颗胶囊贴着头像的中线上下排,各自收窄到内容宽。底色是档位色(数据),
				// 渲染器注在 `--bn-card-tier-color` 里;名字过长时靠 `max-width` + 截断收住。
				at(
					"viewerName",
					{ row: 1, column: 5, span: 4 },
					"align-self:end;justify-self:start",
					`${part("pill", "height:30px;padding:0 10px;border-radius:25px;background-color:var(--bn-card-tier-color)")}${part("text", "max-width:100px;font-weight:700;font-size:12px;color:#fff")}`,
				),
				at(
					"creator",
					{ row: 2, column: 5, span: 4 },
					"padding-top:7px;align-self:start;justify-self:start",
					`${part("pill", "gap:5px;height:25px;border-radius:25px;background-color:var(--bn-card-tier-color)")}${part("creatorAvatar", "width:25px;height:25px;border-radius:9999px")}${part("creatorName", "max-width:85px;margin-right:5px;color:#fff;font-size:10px;font-weight:700")}`,
				),
				at(
					"announcement",
					{ row: 3, column: 1, span: 8 },
					"padding:0px 16px 12px;align-self:end",
					part(
						"text",
						"font-size:16px;font-weight:700;font-style:italic;color:var(--bn-card-tier-color)",
					),
				),
				at(
					"icon",
					{ row: 1, column: 9, span: 4, rowSpan: 3 },
					"height:190px;display:flex;align-items:center;align-self:start",
					part("image", "width:175px;height:175px"),
				),
			],
		},
		// 整张卡是一个固定内置块的三种:块模型进不去(词云是页面里跑画布脚本画的),
		// 皮肤只管它们外面那层外框。原来这三张长在旧默认皮肤上,由这里展开继承;
		// 旧默认已经删了(决策 17 / 24 的 2026-09-18 🔗),所以搬进来自己写。
		roastBoard: {
			width: 600,
			css: `${FRAME_BG_USER}${FRAME_PAD}${GLASS_ROAST}`,
			blocks: [at("body", full(1))],
		},
		change: {
			width: 600,
			css: `${FRAME_BG_USER}${FRAME_PAD}${GLASS_ROAST}`,
			blocks: [at("body", full(1))],
		},
		roastSolo: {
			width: 430,
			css: `${FRAME_BG_USER}${FRAME_PAD}${GLASS_ROAST}`,
			blocks: [at("body", full(1))],
		},
		wordcloud: {
			width: 720,
			css: `${FRAME_BG_USER}${FRAME_PAD}${GLASS_WORDCLOUD}`,
			blocks: [at("body", full(1))],
		},
	},
};

/** 可直接复制、导出的 v3 模板。文案按读取时的语言生成。 */
export const DEFAULT_CARD_SKIN: CardSkinManifest = {
	schemaVersion: CARD_SKIN_SCHEMA_VERSION,
	dataVersion: CARD_DATA_VERSION,
	get name() {
		return BLOCK_CARD_SKIN.name;
	},
	get description() {
		return BLOCK_CARD_SKIN.description;
	},
	knobs: BLOCK_CARD_SKIN.knobs,
	get cards() {
		return defaultTemplates(FRAME_BG_USER + FRAME_PAD, FRAME_BG_TIER + FRAME_PAD);
	},
};

export function fallbackCard(
	kind: CardKind,
	version: CardSkinManifest["schemaVersion"],
): CardSkinCard {
	const skin = version === 2 ? BLOCK_CARD_SKIN : DEFAULT_CARD_SKIN;
	// oxlint-disable-next-line typescript/no-non-null-assertion -- 两份出厂皮肤都覆盖所有卡种
	return skin.cards[kind]!;
}

/** 校验的原文与顺序同时保留在摘要和逐条原因里。 */
function invalid(messages: string[]) {
	return fail("invalid", messages.join("\n"), { issues: messages.map((message) => ({ message })) });
}
