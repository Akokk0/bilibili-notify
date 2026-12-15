import { t as serverText } from "../i18n/index.js";
/**
 * **自定义块的 HTML 清洗层**(ADR-0014 决策 11 / 12,2026-09-13「开放重写」那一版:
 * 标签白名单放宽到排版语义标签全集,见 {@link ALLOWED_TAGS};`style=""` 照旧走
 * 声明级过滤,而那一层的属性策略同日改成了黑名单)。
 *
 * 自定义块的内容是一个**受限 HTML 子集**:标签白名单 + 属性白名单 + `{a.b.c}` 占位符;
 * 内联 svg 走第二张白名单({@link SVG_TAGS} / {@link SVG_ATTRS}),按命名空间分表。
 * 清洗的做法是**按白名单重建节点树** —— 用 parse5 把输入解析成 fragment,再往一棵新的
 * fragment 里逐个搬认识的节点;不在名单里的标签**连整个子树一起丢**,不在名单里的属性
 * 丢掉。**不是正则过滤**:正则挡不住 `<img src=x onerror=alert(1)//>`、`<svg/onload=…>`
 * 这一类分隔符花活,而 parse5 是 spec 级的 HTML parser,浏览器怎么读它就怎么读。
 *
 * 🔴 硬底线(ADR-0014 决策 13):`<script>` / 事件属性 / 外部 URL 任何情况下不放行 ——
 * 出图的 puppeteer 是 `--no-sandbox` 跑在 server 旁边的,皮肤包又是要分享的。
 *
 * 用 parse5 **不用 jsdom**:server 是自包含 bundle,jsdom 运行时要用 `__dirname` 读包内
 * 的 `xhr-sync-worker.js`,内联进 bundle 后必炸,且构建全绿、只在运行期炸(见 CLAUDE.md)。
 * parse5 是纯 JS、零磁盘读。
 *
 * 转义不用自己写:序列化走 parse5 的 serializer,文本位置的 `<` `&`、属性位置的 `"`
 * 都由它按 spec 转义 —— 我们只负责决定**哪些节点能活下来**。
 */

import {
	CARD_SKIN_FIELDS,
	CARD_SKIN_LIMITS,
	CARD_TEMPLATE_HOOK_RE,
	CARD_TEMPLATE_PROPERTIES,
	CARD_TEMPLATE_STATES,
	type CardKind,
	type CardSkinFieldType,
	cardTemplateFields,
	cardTemplateLists,
	fail,
	ok,
	type Result,
} from "@bilibili-notify/internal";
import {
	type DefaultTreeAdapterTypes,
	defaultTreeAdapter,
	html as htmlNs,
	parseFragment,
	serialize,
	type Token,
} from "parse5";
import { sanitizeDeclarationList } from "../skins/scoped-css.js";
import { CARD_DECL_OPTIONS } from "./css-sanitizer.js";

/**
 * 标签白名单 —— **排版语义标签全集**(ADR-0014 决策 11 的 🔗,2026-09-13「开放重写」)。
 *
 * 原来只有 12 个(排版壳 + 行内强调 + 换行 + 图),理由是「标题 / 列表 / 引用在卡片上
 * 没有用武之地」;主人推翻了那条判断 —— 卡片渲染是用户体验感知最大的那一面,能写什么
 * 不该由我们替作者猜。放宽的这一批全是**排版语义**:标题、列表、表格、分节、引用、代码、
 * 行内标注,一个都不带行为。
 *
 * 🔴 **不放**的那几类,理由各自不同、一条都没松:
 * - `script` / `style` / `link`:直接是执行面与外联取网面。
 * - `a`:出图是 PNG,链接点不了;但它是**分享出去的**皮肤包里最顺手的钓鱼面。
 * - `iframe` / `object` / `embed`:内嵌文档,等于把别人的页面拉进我们的浏览器。
 * - `form` 族(`form` / `input` / `button` / `select` / `textarea`):静态图上没有意义,
 *   却带一身提交与自动聚焦的行为。
 * - `video` / `audio`:取网面,且截图里只会留个空框。
 * - `svg`:**不在这张表里,但不是拒** —— 它是另一个命名空间,走 {@link SVG_TAGS} 那张
 *   自己的白名单(2026-09-14 补的最后一片)。
 *
 * 名单是**白名单**,所以上面这些不是靠「记得拦」活着的 —— 没写进来的一律连子树丢。
 */
const ALLOWED_TAGS = new Set([
	// 排版壳与行内强调(原来那 12 个)
	"div",
	"span",
	"p",
	"b",
	"i",
	"strong",
	"em",
	"u",
	"s",
	"small",
	"br",
	"img",
	// 标题
	"h1",
	"h2",
	"h3",
	"h4",
	"h5",
	"h6",
	// 列表与分隔
	"ul",
	"ol",
	"li",
	"hr",
	// 表格
	"table",
	"thead",
	"tbody",
	"tr",
	"th",
	"td",
	// 分节与图注
	"section",
	"header",
	"footer",
	"article",
	"figure",
	"figcaption",
	// 引用与代码
	"blockquote",
	"code",
	"pre",
	// 行内标注
	"sup",
	"sub",
	"mark",
	"del",
	"ins",
	"time",
	"abbr",
]);

/**
 * 内联 svg 的标签白名单(ADR-0014 决策 11 的 🔗,2026-09-14)。**按命名空间查**:HTML 标签
 * 在 svg 里出现(`<svg><b>`)parse5 会把它建成 SVG 命名空间的 `b`,对不上这张表就丢;
 * 反过来 `<svg>` 之外的 `<path>` 是 HTML 命名空间的未知标签,对不上 {@link ALLOWED_TAGS}
 * 也丢 —— 两张表互不串门。
 *
 * 收的是**画静态图要用的全部**:容器、形状、文字、渐变 / 图案、裁剪 / 蒙版 / 标记、
 * 滤镜整套(霓虹辉光就靠 `feGaussianBlur` + `feMerge`)。
 *
 * 🔴 **不放**的:
 * - `script` / `style` / `a`:与 HTML 那边同一条理由。
 * - `foreignObject`:把 HTML 再塞回 svg 的门 —— 放了它,HTML 那张白名单就得在这里再守一遍。
 * - `image` / `feImage`:svg 里的取图面(`href` 指外部文档)。要放图用 HTML 的 `<img>`。
 * - `animate` / `animateMotion` / `animateTransform` / `set` / `mpath`:能在渲染期把
 *   `href` 这类属性改成别的值(`<set attributeName="href" to="…">`),等于绕过属性闸;
 *   出图是一帧,动画本来也没意义。
 * - `use` 留下,但它的 `href` 只准 `#片段`(见 {@link FRAGMENT_REF_RE})。
 */
const SVG_TAGS = new Set([
	// 容器与结构
	"svg",
	"g",
	"defs",
	"symbol",
	"use",
	"title",
	"desc",
	// 形状
	"path",
	"rect",
	"circle",
	"ellipse",
	"line",
	"polyline",
	"polygon",
	// 文字
	"text",
	"tspan",
	"textPath",
	// 渐变与图案
	"linearGradient",
	"radialGradient",
	"stop",
	"pattern",
	// 裁剪 / 蒙版 / 标记
	"clipPath",
	"mask",
	"marker",
	// 滤镜
	"filter",
	"feBlend",
	"feColorMatrix",
	"feComponentTransfer",
	"feFuncR",
	"feFuncG",
	"feFuncB",
	"feFuncA",
	"feComposite",
	"feConvolveMatrix",
	"feDiffuseLighting",
	"feDisplacementMap",
	"feDistantLight",
	"feDropShadow",
	"feFlood",
	"feGaussianBlur",
	"feMerge",
	"feMergeNode",
	"feMorphology",
	"feOffset",
	"fePointLight",
	"feSpecularLighting",
	"feSpotLight",
	"feTile",
	"feTurbulence",
]);

/**
 * svg 元素共用的一张属性白名单:几何 + 表现 + 文字 + 渐变 / 图案 + 裁剪 / 蒙版 / 标记 +
 * 滤镜原语的参数。**不按标签分**(与 HTML 那边不同):svg 的属性面上百个,按标签分表
 * 只换来「`<rect>` 上写 `cx` 会被丢」这种作者自己就能看出来的错,不换来安全 ——
 * 危险面只在三处:`href`(取网)、`url()`(表现属性里指外部文档)、事件属性,前两处
 * 各有专门的闸,第三处 `on*` 根本不在表里。
 *
 * `class` / `style` / `id` / `href` 不在这里,各走各的检查。
 */
const SVG_ATTRS = new Set([
	// 视口 / 几何 / 变换
	"viewBox",
	"width",
	"height",
	"x",
	"y",
	"preserveAspectRatio",
	"transform",
	"transform-origin",
	"d",
	"cx",
	"cy",
	"r",
	"rx",
	"ry",
	"x1",
	"y1",
	"x2",
	"y2",
	"points",
	"pathLength",
	// 表现
	"opacity",
	"visibility",
	"display",
	"overflow",
	"fill",
	"fill-opacity",
	"fill-rule",
	"stroke",
	"stroke-width",
	"stroke-opacity",
	"stroke-linecap",
	"stroke-linejoin",
	"stroke-miterlimit",
	"stroke-dasharray",
	"stroke-dashoffset",
	"color",
	"paint-order",
	"vector-effect",
	"shape-rendering",
	"mix-blend-mode",
	"isolation",
	"color-interpolation",
	"color-interpolation-filters",
	// 文字
	"font-family",
	"font-size",
	"font-weight",
	"font-style",
	"font-variant",
	"letter-spacing",
	"word-spacing",
	"text-anchor",
	"dominant-baseline",
	"alignment-baseline",
	"baseline-shift",
	"text-decoration",
	"text-rendering",
	"writing-mode",
	"dx",
	"dy",
	"rotate",
	"textLength",
	"lengthAdjust",
	"startOffset",
	"method",
	"spacing",
	"side",
	// 渐变 / 图案
	"gradientUnits",
	"gradientTransform",
	"spreadMethod",
	"offset",
	"stop-color",
	"stop-opacity",
	"fx",
	"fy",
	"fr",
	"patternUnits",
	"patternContentUnits",
	"patternTransform",
	// 裁剪 / 蒙版 / 标记
	"clip-path",
	"clip-rule",
	"clipPathUnits",
	"mask",
	"maskUnits",
	"maskContentUnits",
	"marker-start",
	"marker-mid",
	"marker-end",
	"markerWidth",
	"markerHeight",
	"markerUnits",
	"refX",
	"refY",
	"orient",
	// 滤镜
	"filter",
	"filterUnits",
	"primitiveUnits",
	"in",
	"in2",
	"result",
	"stdDeviation",
	"edgeMode",
	"mode",
	"type",
	"values",
	"tableValues",
	"slope",
	"intercept",
	"amplitude",
	"exponent",
	"k1",
	"k2",
	"k3",
	"k4",
	"operator",
	"radius",
	"flood-color",
	"flood-opacity",
	"lighting-color",
	"surfaceScale",
	"specularConstant",
	"specularExponent",
	"diffuseConstant",
	"kernelMatrix",
	"order",
	"divisor",
	"bias",
	"targetX",
	"targetY",
	"kernelUnitLength",
	"azimuth",
	"elevation",
	"pointsAtX",
	"pointsAtY",
	"pointsAtZ",
	"limitingConeAngle",
	"z",
	"scale",
	"xChannelSelector",
	"yChannelSelector",
	"baseFrequency",
	"numOctaves",
	"seed",
	"stitchTiles",
]);

/**
 * svg 元素的 `id`:渐变 / 裁剪 / 滤镜都靠 `url(#id)` 引用,没有 id 这些东西就画不出来,
 * 所以 svg 这边放行(HTML 那边照旧不给)。形状限死成 CSS 标识符的保守子集。
 *
 * ⚠️ id 在整张卡的 DOM 里是同一个命名空间:两个自定义块都写 `id="g"`,浏览器只认第一个。
 * 清洗器一次只看一个块,查不了跨块重名 —— 作者自己给 id 起个带前缀的名字。
 */
const SVG_ID_RE = /^[A-Za-z][A-Za-z0-9_-]*$/;
/** `href` 在 svg 里唯一放行的形状:同文档的片段引用。`#` 后面必须是一个 {@link SVG_ID_RE}。 */
const FRAGMENT_REF_RE = /^#([A-Za-z][A-Za-z0-9_-]*)$/;
/** 表现属性里出现了 `url(` 时,整个值必须恰好是一个片段引用。 */
const URL_FRAGMENT_RE = /^url\(\s*#([A-Za-z][A-Za-z0-9_-]*)\s*\)$/;
const HAS_URL_RE = /url\s*\(/i;

/** 所有标签共用的属性。`id` 不在里面 —— 卡片 DOM 的 id 归渲染器,皮肤不许占坑。 */
const COMMON_ATTRS = new Set(["class", "style"]);
/** `img` 额外多的两个。`srcset` / `loading` / `crossorigin` 一律不给。 */
const IMG_ATTRS = new Set(["src", "alt"]);
/** `td` / `th` 额外多的两个。值域见 {@link SPAN_RE}。 */
const CELL_ATTRS = new Set(["colspan", "rowspan"]);
/**
 * 每个标签独有的那几格属性。名单是**按标签查**的,不是「有这个属性名就行」——
 * `<div colspan="2">` 一样得丢,不然属性白名单就从「这个标签能有什么」松成「全集」。
 */
const EXTRA_ATTRS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
	["img", IMG_ATTRS],
	["td", CELL_ATTRS],
	["th", CELL_ATTRS],
]);

/**
 * `colspan` / `rowspan` 的值:**正整数**,没有前导零之外的花样。
 *
 * `0` 在 HTML 里有「铺满整个列组」的特殊含义,负数与小数各家容错不同 —— 画出来的表
 * 跟作者以为的不是一回事,不如整格丢掉,让它退回普通单元格。
 */
const SPAN_RE = /^[1-9][0-9]*$/;

/** class 的每个 token。`{` `.` `:` 都进不来,所以占位符写进 class 会让整个属性被丢。 */
const CLASS_TOKEN_RE = /^[A-Za-z0-9_-]+$/;

/** 文本 / alt 里的占位符。与 `CARD_SKIN_FIELDS` 的路径形状同一套规矩。 */
const PLACEHOLDER_RE = /\{([a-z][a-zA-Z0-9]*(?:\.[a-z][a-zA-Z0-9]*)+)\}/g;
/** `src` 那一档:**整个值**恰好是一个占位符才算数(ADR-0014 决策 12)。 */
const WHOLE_PLACEHOLDER_RE = /^\{([a-z][a-zA-Z0-9]*(?:\.[a-z][a-zA-Z0-9]*)+)\}$/;
/**
 * 「这个属性值里有没有占位符」。**刻意不带 `g`** —— `PLACEHOLDER_RE` 带 `g`,而带 `g`
 * 的正则 `.test()` 是有状态的(`lastIndex` 跨调用累积),隔一次就假阴性一次。
 */
const ANY_PLACEHOLDER_RE = /\{[a-z][a-zA-Z0-9]*(?:\.[a-z][a-zA-Z0-9]*)+\}/;

/**
 * **属性位置只有两档认占位符**(ADR-0014 决策 12 原文:「属性位置只准整个值是一个占位符、
 * 且该字段在契约里是图片 URL 类型,**其他属性不认占位符**」):`src` 与文本类的 `alt`。
 * 其余一律整个属性丢掉。返回 true = 已丢、已告警。
 *
 * 这条不是洁癖。占位符的替换发生在清洗**之后**,而且是**字符串级**的
 * (`packages/image/src/skin/render-skin.tsx` 的 `renderCustomHtml`),只做 HTML 转义 ——
 * 它不知道自己替的是文本位置还是属性位置。于是 `style="color:{live.title}"` 会让
 * **直播间标题**(B 站来的第三方原文)直接当 CSS 声明用:一句
 * `red;position:absolute;left:0;top:0;width:600px;height:400px;background:#000`
 * 就铺一层不透明块盖住整张卡 —— 卡片外壳没有 positioned 祖先,包含块是 ICB,飞得出去。
 * svg 的表现属性(`r` / `transform` / `fill` …)是同一个形状。六条声明一条都没过 CSS
 * 清洗器,`scoped-css.ts` 文件头「存盘的永远是清洗后的 CSS」那条保证就此不成立
 * (2026-09-19 审查实测)。
 *
 * 顺带治一个更常咬人的毛病:写进属性的占位符**拼错字段名是完全静默的** —— 同一个不存在
 * 的字段写在文本里整包拒收(`checkPlaceholders`),写在 `style` 里连一条警告都没有。
 */
function rejectsPlaceholder(
	tag: string,
	name: string,
	value: string,
	ctx: HtmlSanitizerState,
): boolean {
	if (!ANY_PLACEHOLDER_RE.test(value)) return false;
	ctx.warnings.push(
		serverText("service.card-skins.html-sanitizer.text.1", { value0: tag, value1: name }),
	);
	return true;
}
/** 包内资产的引用前缀。 */
const ASSET_PREFIX = "asset:";

/** 标签白名单的只读出口:卡片工坊的提示词照它列(ADR-0015 决策 25),不另抄一份。 */
export const CARD_HTML_ALLOWED_TAGS: ReadonlySet<string> = ALLOWED_TAGS;

export interface SanitizeCardHtmlOptions {
	partials?: Readonly<Record<string, string>>;
	cleanedPartials?: Map<string, string>;
	template?: boolean;
	kind: CardKind;
	/** 包内资产名。`src="asset:<名>"` 必须落在这里面。 */
	assets: ReadonlySet<string>;
}

export type SanitizeCardHtmlResult = Result<{
	html: string;
	warnings: string[];
	/**
	 * 留在产物里的 svg `id`,按出现顺序。清洗器一次只看一个块,**查不了跨块重名** ——
	 * 而整张卡渲染出来是一份文档,`id` 是全卡一个命名空间。所以这里只负责如实报出来,
	 * 汇总与判重归 package 那一层(只有它同时看得见一张卡的所有块)。
	 */
	ids: string[];
}>;

/** 整块拒收的逐条原因，原文与顺序同时供摘要及调用方的列表使用。 */
function rejectHtml(messages: string[]) {
	return fail("invalid", messages.join("\n"), {
		issues: messages.map((message) => ({ message })),
	});
}

type Element = DefaultTreeAdapterTypes.Element;
type ParentNode = DefaultTreeAdapterTypes.ParentNode;
type ChildNode = DefaultTreeAdapterTypes.ChildNode;

interface HtmlSanitizerState {
	templateErrors: Set<string>;
	hooks: Set<string>;
	slots: Set<string>;
	partials: Readonly<Record<string, string>>;
	cleanedPartials: Map<string, string>;
	stack: Set<string>;
	expanded: number;
	includes: number;
	imageCount: number;
	template?: boolean;
	kind: CardKind;
	assets: ReadonlySet<string>;
	fields: Map<string, CardSkinFieldType>;
	warnings: string[];
	/** 指向不存在字段的占位符路径 —— 这是 error 面,攒齐一次报全。 */
	unknownPaths: Set<string>;
	/** 留下来的 svg `id`,按出现顺序(判重归 package 层,见 {@link SanitizeCardHtmlResult})。 */
	ids: string[];
}

/**
 * 文本 / `alt` 里的占位符对表。
 *
 * 缺字段是 **error(整块拒收)**,不是丢弃也不是原样保留:出图给空串的话,写错的皮肤
 * 会带着一个空洞被推到群里;原样留 `{xxx}` 更糟,推出去的是一行大括号(ADR-0014 决策 12)。
 * `{` 后面不是路径形状的(`{ margin }`、`{1}`)照字面保留 —— 那是作者真想写的花括号。
 */
function checkPlaceholders(text: string, ctx: HtmlSanitizerState): void {
	for (const m of text.matchAll(PLACEHOLDER_RE)) {
		const path = m[1] as string;
		if (!ctx.fields.has(path)) ctx.unknownPaths.add(path);
		// 模板循环会把行内图片数据重复展开。图片只能绑定到 src，旧 HTML 块沿用原规则。
		else if (ctx.template && ctx.fields.get(path) === "image")
			ctx.templateErrors.add(`img src="{${path}}"`);
	}
}

/**
 * `img` 的 `src` 只准两种值,其余一律丢掉整个 `<img>`:
 *
 * 1. `asset:<资产名>` —— 名字必须真在包里(装包时拷进来的那份清单);
 * 2. **恰好一个**占位符 `{a.b.c}`,且该字段在这张卡的契约里是 `image` 类型。
 *
 * 第 2 条的类型闸是要紧的:`{live.title}` 是文本,塞进 `src` 出图时会变成一个对
 * 「直播标题」发起的请求 —— 既画不出图,又把标题当 URL 送了出去。
 *
 * 返回 null = 放行(值已归一化),字符串 = 丢弃原因。
 */
function checkSrc(raw: string, ctx: HtmlSanitizerState): { value: string } | { reason: string } {
	const value = raw.trim();
	if (value.startsWith(ASSET_PREFIX)) {
		const name = value.slice(ASSET_PREFIX.length);
		if (!ctx.assets.has(name))
			return { reason: serverText("service.card-skins.html-sanitizer.text.2", { value0: name }) };
		return { value };
	}
	const m = WHOLE_PLACEHOLDER_RE.exec(value);
	if (!m) {
		return {
			reason: serverText("service.card-skins.html-sanitizer.text.3", {
				value0: value,
				value1: ASSET_PREFIX,
			}),
		};
	}
	const path = m[1] as string;
	const type = ctx.fields.get(path);
	if (type === undefined)
		return {
			reason: serverText("service.card-skins.html-sanitizer.text.4", {
				value0: path,
				value1: ctx.kind,
			}),
		};
	if (type !== "image") {
		return {
			reason: serverText("service.card-skins.html-sanitizer.text.5", {
				value0: path,
				value1: type,
			}),
		};
	}
	return { value };
}

/** `class`:HTML 与 svg 同一条规矩。返回 null = 丢掉这个属性(warning 已记)。 */
function cleanClass(tag: string, value: string, ctx: HtmlSanitizerState): Token.Attribute | null {
	const tokens = value.split(/\s+/).filter((t) => t !== "");
	if (tokens.length === 0 || !tokens.every((t) => CLASS_TOKEN_RE.test(t))) {
		ctx.warnings.push(
			serverText("service.card-skins.html-sanitizer.text.6", { value0: tag, value1: value }),
		);
		return null;
	}
	return { name: "class", value: tokens.join(" ") };
}

/**
 * `style`:交给 CSS 那一层的声明级过滤 —— 同一份属性黑名单、`url()` 拒、`position` 只准
 * static / relative / absolute(内联样式没有伪元素,「装饰」那一档整个不适用)。
 * svg 元素同一条:`style="fill:url(#g)"` 会被拒,要用属性写 `fill="url(#g)"`。
 */
function cleanStyle(tag: string, value: string, ctx: HtmlSanitizerState): Token.Attribute | null {
	const cleaned = sanitizeDeclarationList(value, CARD_DECL_OPTIONS);
	if (!cleaned) {
		ctx.warnings.push(serverText("service.card-skins.html-sanitizer.text.7", { value0: tag }));
		return null;
	}
	for (const w of cleaned.warnings)
		ctx.warnings.push(
			serverText("service.card-skins.html-sanitizer.text.8", { value0: tag, value1: w }),
		);
	if (cleaned.css.trim() === "") return null;
	return { name: "style", value: cleaned.css };
}

/**
 * svg 元素的属性。三道闸各管一处危险面:
 * - `href`(含 `xlink:href`,归一成 `href`)只准 `#片段`;
 * - 表现属性里出现 `url(` 时整个值必须恰好是 `url(#id)`;
 * - 带命名空间前缀的其它属性(`xml:space` / `xmlns:xlink`)与不在 {@link SVG_ATTRS} 的一律丢。
 */
function filterSvgAttrs(el: Element, ctx: HtmlSanitizerState): Token.Attribute[] {
	const tag = el.tagName;
	const out: Token.Attribute[] = [];
	let hasHref = false;
	for (const attr of el.attrs) {
		const name = attr.name;
		// 命名空间声明**静静丢掉**:`xmlns` / `xmlns:xlink` 是每一份从设计工具复制出来的
		// svg 都带的,而在 HTML 里它们本来就不起作用(解析器按标签名就把 `<svg>` 放进 svg
		// 命名空间)。为它们各报一条,等于让作者第一次贴 svg 就先吃两条看不懂的红字,然后
		// 学会不看警告栏 —— 而警告栏里真该看的是「你那个 `<image>` 被丢了」。
		// parse5 把 `xmlns` 存成 name="xmlns" + prefix=""(空串,不是 undefined)。
		if (name === "xmlns" || attr.prefix === "xmlns") continue;
		// parse5 把 `xlink:href` 存成 name="href" + prefix="xlink";别的前缀一律不认。
		if (attr.prefix !== undefined && !(attr.prefix === "xlink" && name === "href")) {
			// 前缀是空串时别拼出一个 `:name` 来 —— 报出去的名字得是作者写的那个。
			const shown = attr.prefix ? `${attr.prefix}:${name}` : name;
			ctx.warnings.push(
				serverText("service.card-skins.html-sanitizer.text.9", { value0: tag, value1: shown }),
			);
			continue;
		}
		// svg 这边一个认占位符的属性都没有(`src` / `alt` 都不在 SVG_ATTRS 里)。
		if (rejectsPlaceholder(tag, name, attr.value, ctx)) continue;
		if (name === "href") {
			const value = attr.value.trim();
			if (!FRAGMENT_REF_RE.test(value)) {
				ctx.warnings.push(
					serverText("service.card-skins.html-sanitizer.text.10", {
						value0: tag,
						value1: attr.value,
					}),
				);
				continue;
			}
			if (hasHref) continue;
			hasHref = true;
			out.push({ name: "href", value });
			continue;
		}
		if (name === "id") {
			if (!SVG_ID_RE.test(attr.value)) {
				ctx.warnings.push(
					serverText("service.card-skins.html-sanitizer.text.11", {
						value0: tag,
						value1: attr.value,
					}),
				);
				continue;
			}
			// 循环里的同一个 SVG id 在展开后会重复。定义可放在循环外共用。
			if (ctx.template && ctx.fields.has("item.index")) ctx.templateErrors.add("bn-for + svg id");
			ctx.ids.push(attr.value);
			out.push({ name, value: attr.value });
			continue;
		}
		if (name === "class") {
			const cleaned = cleanClass(tag, attr.value, ctx);
			if (cleaned) out.push(cleaned);
			continue;
		}
		if (name === "style") {
			const cleaned = cleanStyle(tag, attr.value, ctx);
			if (cleaned) out.push(cleaned);
			continue;
		}
		if (!SVG_ATTRS.has(name)) {
			ctx.warnings.push(
				serverText("service.card-skins.html-sanitizer.text.12", { value0: tag, value1: name }),
			);
			continue;
		}
		if (HAS_URL_RE.test(attr.value)) {
			const m = URL_FRAGMENT_RE.exec(attr.value.trim());
			if (!m) {
				ctx.warnings.push(
					serverText("service.card-skins.html-sanitizer.text.13", {
						value0: tag,
						value1: name,
						value2: attr.value,
					}),
				);
				continue;
			}
			out.push({ name, value: `url(#${m[1]})` });
			continue;
		}
		out.push({ name, value: attr.value });
	}
	return out;
}

// 片段沿用引用方的字段、资源、ID 和展开预算。只把洗净的源文件写回包。
function include(name: string, ctx: HtmlSanitizerState): boolean {
	const source = Object.hasOwn(ctx.partials, name) ? ctx.partials[name] : undefined;
	if (
		!source ||
		ctx.stack.has(name) ||
		ctx.stack.size >= CARD_SKIN_LIMITS.maxIncludeDepth ||
		++ctx.includes > CARD_SKIN_LIMITS.maxIncludes
	)
		return false;
	ctx.expanded += Buffer.byteLength(source);
	if (ctx.expanded > CARD_SKIN_LIMITS.maxExpandedBytes) return false;
	ctx.stack.add(name);
	const out = defaultTreeAdapter.createDocumentFragment();
	rebuild(parseFragment(source).childNodes, out, ctx);
	ctx.stack.delete(name);
	const html = serialize(out);
	if (!html.trim() || Buffer.byteLength(html) > CARD_SKIN_LIMITS.maxTemplateBytes) return false;
	ctx.cleanedPartials.set(name, html);
	return true;
}

const slots = new Set(["bn-cloud", "bn-repost", "bn-include", "bn-rich"]);
function templateAttr(el: Element, attr: Token.Attribute, ctx: HtmlSanitizerState): boolean {
	const { name, value } = attr;
	const inLoop = ctx.fields.has("item.index");
	if (slots.has(name)) {
		if (
			inLoop ||
			el.tagName === "img" ||
			el.tagName === "br" ||
			el.attrs.filter((a) => slots.has(a.name)).length !== 1 ||
			el.childNodes.some(
				(n) =>
					defaultTreeAdapter.isElementNode(n) ||
					(defaultTreeAdapter.isTextNode(n) && n.value.trim()),
			)
		)
			return false;
		if (name === "bn-include") return el.tagName === "div" && include(value, ctx);
		if (ctx.slots.has(name)) return false;
		ctx.slots.add(name);
		if (name === "bn-cloud") return el.tagName === "div" && ctx.kind === "wordcloud" && !value;
		if (ctx.kind !== "post") return false;
		if (name === "bn-rich") return value === "post.text";
		if (el.tagName !== "div") return false;
		if (!value) return true;
		// 转发的原作品是一份独立的数据，可以再次排正文。片段预算、素材和 SVG ID 仍按整张卡核算。
		const outerSlots = ctx.slots;
		ctx.slots = new Set(["bn-repost"]);
		const valid = include(value, ctx);
		ctx.slots = outerSlots;
		return valid;
	}
	switch (name) {
		case "bn-if":
			return ctx.fields.has(value) || cardTemplateLists(ctx.kind).some(([key]) => key === value);
		case "bn-limit":
			return (
				el.attrs.some((a) => a.name === "bn-for") &&
				/^[1-9][0-9]?$/.test(value) &&
				Number(value) <= CARD_SKIN_LIMITS.maxTemplateRows
			);
		case "bn-for":
			return inLoop;
		case "bn-else":
			return !value && !el.attrs.some((a) => a.name === "bn-if" || a.name === "bn-for");
		case "bn-state":
			return ctx.fields.has(value) && Object.hasOwn(CARD_TEMPLATE_STATES, value);
		case "bn-meter":
			return ctx.fields.get(value) === "number";
		case "bn-hook":
			ctx.hooks.add(value);
			return CARD_TEMPLATE_HOOK_RE.test(value) && ctx.hooks.size <= CARD_SKIN_LIMITS.maxBlocks;
		case "bn-edit":
			return (
				el.attrs.some((a) => a.name === "bn-hook") &&
				value
					.trim()
					.split(/\s+/)
					.every((k) => CARD_TEMPLATE_PROPERTIES.some((prop) => prop === k))
			);
		default:
			return false;
	}
}

/** 过滤一个 HTML 元素的属性;返回 null = 这个元素整个丢掉。 */
function filterAttrs(el: Element, ctx: HtmlSanitizerState): Token.Attribute[] | null {
	const tag = el.tagName;
	const allowed = EXTRA_ATTRS.get(tag) ?? null;
	/** `src` 先判:它不合格时整个 `<img>` 就没了,后面的属性连看都不用看。 */
	let srcValue: string | null = null;
	if (tag === "img") {
		const src = el.attrs.find((a) => a.name === "src");
		if (!src) {
			ctx.warnings.push(serverText("service.card-skins.html-sanitizer.text.14"));
			return null;
		}
		const verdict = checkSrc(src.value, ctx);
		if ("reason" in verdict) {
			ctx.warnings.push(
				serverText("service.card-skins.html-sanitizer.text.15", { value0: verdict.reason }),
			);
			return null;
		}
		srcValue = verdict.value;
	}

	const out: Token.Attribute[] = [];
	for (const attr of el.attrs) {
		const name = attr.name;
		// 有命名空间的属性(`xlink:href` 那一类)连名字都对不上白名单,顺带被这一问拦下。
		if (ctx.template && name.startsWith("bn-")) {
			if (templateAttr(el, attr, ctx)) out.push(attr);
			else ctx.templateErrors.add(`${name}=${attr.value.slice(0, 64)}`);
			continue;
		}
		if (!COMMON_ATTRS.has(name) && !(allowed?.has(name) ?? false)) {
			ctx.warnings.push(
				serverText("service.card-skins.html-sanitizer.text.16", { value0: tag, value1: name }),
			);
			continue;
		}
		if (name !== "src" && name !== "alt" && rejectsPlaceholder(tag, name, attr.value, ctx)) {
			continue;
		}
		if (name === "colspan" || name === "rowspan") {
			if (!SPAN_RE.test(attr.value.trim())) {
				ctx.warnings.push(
					serverText("service.card-skins.html-sanitizer.text.17", {
						value0: tag,
						value1: name,
						value2: attr.value,
					}),
				);
				continue;
			}
			out.push({ name, value: attr.value.trim() });
			continue;
		}
		if (name === "src") {
			out.push({ name, value: srcValue as string });
			continue;
		}
		if (name === "alt") {
			checkPlaceholders(attr.value, ctx);
			out.push({ name, value: attr.value });
			continue;
		}
		if (name === "class") {
			const cleaned = cleanClass(tag, attr.value, ctx);
			if (cleaned) out.push(cleaned);
			continue;
		}
		const cleaned = cleanStyle(tag, attr.value, ctx);
		if (cleaned) out.push(cleaned);
	}
	return out;
}

/** 往新树里逐个搬认识的节点;不认识的标签**连子树一起**留在原地不搬。 */
function rebuild(
	nodes: readonly ChildNode[],
	parent: ParentNode,
	ctx: HtmlSanitizerState,
	depth = 0,
): void {
	if (ctx.template && depth > 48) {
		ctx.templateErrors.add("depth > 48");
		return;
	}
	let canElse = false;
	for (const node of nodes) {
		if (defaultTreeAdapter.isTextNode(node)) {
			if (node.value.trim()) canElse = false;
			checkPlaceholders(node.value, ctx);
			defaultTreeAdapter.insertText(parent, node.value);
			continue;
		}
		// 注释 / doctype:静默丢弃(不是威胁,也没有保留的理由)。
		if (!defaultTreeAdapter.isElementNode(node)) continue;
		const tag = node.tagName;
		const ns = node.namespaceURI;
		// 两张白名单按命名空间各查各的;MathML 这种第三个命名空间没有表,整个丢。
		if (ns === htmlNs.NS.SVG && SVG_TAGS.has(tag)) {
			canElse = false;
			const el = defaultTreeAdapter.createElement(tag, ns, filterSvgAttrs(node, ctx));
			defaultTreeAdapter.appendChild(parent, el);
			rebuild(node.childNodes, el, ctx, depth + 1);
			continue;
		}
		if (ns !== htmlNs.NS.HTML || !ALLOWED_TAGS.has(tag)) {
			ctx.warnings.push(serverText("service.card-skins.html-sanitizer.text.18", { value0: tag }));
			continue;
		}
		if (ctx.template && node.attrs.some((a) => a.name === "bn-else") && !canElse)
			ctx.templateErrors.add("bn-else");
		canElse = false;
		const loop = ctx.template ? node.attrs.find((a) => a.name === "bn-for") : undefined;
		const outerFields = ctx.fields;
		if (loop) {
			const list = cardTemplateLists(ctx.kind).find(([key]) => key === loop.value)?.[1];
			if (!list || ctx.fields.has("item.index")) {
				ctx.templateErrors.add("bn-for");
				continue;
			}
			ctx.fields = new Map(outerFields);
			ctx.fields.set("item.index", "number");
			ctx.fields.set("item.remaining", "text");
			for (const [key, type] of Object.entries(list.fields)) ctx.fields.set(`item.${key}`, type);
		}
		const attrs = filterAttrs(node, ctx);
		if (attrs) {
			if (ctx.template && tag === "img" && ++ctx.imageCount > CARD_SKIN_LIMITS.maxBlocks)
				ctx.templateErrors.add("img src");
			canElse = !loop && attrs.some((a) => a.name === "bn-if");
			const el = defaultTreeAdapter.createElement(tag, htmlNs.NS.HTML, attrs);
			defaultTreeAdapter.appendChild(parent, el);
			rebuild(node.childNodes, el, ctx, depth + 1);
		}
		ctx.fields = outerFields;
	}
}

/**
 * 清洗一个自定义块的 HTML。
 *
 * 宽容模式与 CSS 那一层同哲学:非法标签 / 属性 / 声明**逐项丢弃并出 warning**。
 * 拒绝超长、未知字段、清洗后为空的输入，以及整卡模板中无法安全展开的指令。
 */
export function sanitizeCardBlockHtml(
	input: string,
	opts: SanitizeCardHtmlOptions,
): SanitizeCardHtmlResult {
	const max = opts.template ? CARD_SKIN_LIMITS.maxTemplateBytes : CARD_SKIN_LIMITS.maxHtmlBytes;
	// 按 UTF-8 字节算,不是 `input.length` —— 那是 UTF-16 单元数,一个汉字才记 1。
	if (Buffer.byteLength(input, "utf8") > max) {
		return rejectHtml([
			serverText("service.card-skins.html-sanitizer.text.19", { value0: max / 1024 }),
		]);
	}

	const ctx: HtmlSanitizerState = {
		kind: opts.kind,
		template: opts.template,
		templateErrors: new Set(),
		hooks: new Set(),
		slots: new Set(),
		partials: opts.partials ?? {},
		cleanedPartials: opts.cleanedPartials ?? new Map(),
		stack: new Set(),
		expanded: Buffer.byteLength(input),
		includes: 0,
		imageCount: 0,
		assets: opts.assets,
		fields: new Map(
			(opts.template ? cardTemplateFields(opts.kind) : CARD_SKIN_FIELDS[opts.kind]).map((f) => [
				f.path,
				f.type,
			]),
		),
		warnings: [],
		unknownPaths: new Set(),
		ids: [],
	};

	const source = parseFragment(input);
	const out = defaultTreeAdapter.createDocumentFragment();
	rebuild(source.childNodes, out, ctx);

	if (ctx.template && new Set(ctx.ids).size !== ctx.ids.length) ctx.templateErrors.add("svg id");
	if (ctx.templateErrors.size)
		return rejectHtml([
			serverText("cardSkin.templateDirective", { value0: [...ctx.templateErrors].join(", ") }),
		]);
	if (ctx.unknownPaths.size > 0) {
		return rejectHtml(
			[...ctx.unknownPaths].map((p) =>
				serverText("service.card-skins.html-sanitizer.text.20", { value0: p, value1: opts.kind }),
			),
		);
	}

	const html = serialize(out);
	if (html.trim() === "")
		return rejectHtml([serverText("service.card-skins.html-sanitizer.text.21")]);
	// 上限量的也是**存盘那份**:转义会让文本变长(`&` → `&amp;`),所以产物得自己再过一次闸。
	if (Buffer.byteLength(html, "utf8") > max) {
		return rejectHtml([
			serverText("service.card-skins.html-sanitizer.text.22", { value0: max / 1024 }),
		]);
	}
	return ok({ html, warnings: ctx.warnings, ids: ctx.ids });
}
