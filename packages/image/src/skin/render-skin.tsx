/** @jsxImportSource vue */

/**
 * **皮肤渲染器**(ADR-0014 决策 18)—— 一份洗过的皮肤条目 + 一张卡的 props,装配成
 * 「外框 + 12 列网格 + 块」的 VNode,外加一段要拼在 UnoCSS 之后的 CSS。
 *
 * **出图只有这一条路**:从前旁边还有一条整卡模板(按旧版式竖栈 / 上舰受限 2D 装),
 * 它 2026-09-18 退役、2026-09-20 连同外框里给它留的兜底一起删干净了(ADR-0014 决策 24
 * 的 🔗)。块库(`blocks/*`)与外框(`blocks/frames.tsx`)如今只有这里在用。
 *
 * 四条纪律:
 * - **只吃洗过的皮肤**:CSS 与自定义 HTML 的清洗归 server 的清洗器(装包时做一次),
 *   这里只做**替换与转义**,不再清洗 —— 别在这儿补第二道闸,补了就会有人以为这儿能拦。
 * - **块内层一个字节都不碰**:块库返回什么就铺什么,皮肤只能从外面(wrapper + CSS)改。
 * - **挂点按 hook 翻译**:皮肤写 `[data-bn="avatar"]`,这里翻成 `.bn-blk-<id> [data-bn~="avatar"]`。
 *   用 `~=` 不用 `=`:单图图廊那个容器挂的是 `"images image"` 双挂点,`=` 会漏掉它。
 * - **取不到的字段一律空串**,绝不让 `undefined` 或原样的 `{a.b}` 进图里。
 */

import type { CardSkinAssetVars, CardSkinFont } from "@bilibili-notify/internal";
import {
	CARD_SKIN_BUILTIN_BLOCKS,
	CARD_SKIN_FIELDS,
	CARD_SKIN_LIMITS,
	CARD_SKIN_RANKED_KINDS,
	CARD_SKIN_SELF_HOOK,
	CARD_SKIN_VARIABLES,
	CARD_STYLE_FONTS,
	CARD_STYLE_PARTS,
	type CardKind,
	type CardSkinBlock,
	type CardSkinCard,
	type CardSkinKnob,
	type CardSkinKnobOverrides,
	type CardSkinManifest,
	type CardStyleHook,
	cardSkinKnobDeclarations,
	DIVIDER_TYPE,
	fallbackCard,
	rowMapOf,
} from "@bilibili-notify/internal";
import { h, type VNode } from "vue";
import { CHANGE_BLOCKS } from "../blocks/change";
import { type CardPropsByKind, FRAMES, type FrameExtra, rankAttrs } from "../blocks/frames";
import { LIVE_BLOCKS } from "../blocks/live";
import { MEMBERSHIP_BLOCKS } from "../blocks/membership";
import { POST_BLOCKS } from "../blocks/post";
import { ROAST_BOARD_BLOCKS, ROAST_SOLO_BLOCKS } from "../blocks/roast";
import { SUPERCHAT_BLOCKS } from "../blocks/superchat";
import type { BlockRenderer } from "../blocks/types";
import { WORDCLOUD_BLOCKS } from "../blocks/wordcloud";
import { escapeHtml } from "../html-escape";
import { renderCard } from "../render";
import type { PostCardView } from "../templates/post-card";
import type { PostNode } from "../templates/post-content";
import type { CardSource } from "../types";
import { type CardFields, cardFieldsOf, readCardField } from "./card-fields";
import type { ResolvedKnobAssets } from "./knob-assets";
import { redundantDividers, renderCanvas } from "./render-canvas";
import { bindTemplate } from "./render-template";
import { templateData } from "./template-data";

/**
 * 1×1 透明 GIF —— 取不到的包内资产、解析不到的图库引用都退成它。
 * 单点定义:各处各写一份的话,迟早出现「一处换了、另一处还是老的」。
 */
export const BLOCKED_IMG_PLACEHOLDER =
	"data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==";

/** 每种卡的块表(键名对齐 `CARD_SKIN_BUILTIN_BLOCKS`)。 */
const BLOCK_TABLES: Record<CardKind, Record<string, BlockRenderer<never>>> = {
	live: LIVE_BLOCKS,
	post: POST_BLOCKS,
	superchat: SUPERCHAT_BLOCKS,
	change: CHANGE_BLOCKS,
	membership: MEMBERSHIP_BLOCKS,
	roastBoard: ROAST_BOARD_BLOCKS,
	roastSolo: ROAST_SOLO_BLOCKS,
	wordcloud: WORDCLOUD_BLOCKS,
} as unknown as Record<CardKind, Record<string, BlockRenderer<never>>>;

export interface SkinRenderOptions<K extends CardKind = CardKind> {
	source?: CardSource;
	kind: K;
	styles?: CardSkinManifest["styles"];
	sharedCss?: string;
	partials?: CardSkinManifest["partials"];
	/** 该卡种的皮肤条目(已由 server 清洗 / 校验过)。 */
	card: CardSkinCard;
	/** 与模板同一份 props。 */
	props: CardPropsByKind[K];
	/** 包内资产名 → data URL(宿主注入)。缺省或回 undefined → 用透明占位 GIF。 */
	resolveAsset?: (name: string) => string | undefined;
	/** 皮肤自带的字体(清单级),每款注一条 `@font-face`;解析不出资产的那款跳过。 */
	fonts?: readonly CardSkinFont[];
	/** 皮肤声明的旋钮(清单级)。注入面只认这张表,存储里多出来的 key 一概不认。 */
	knobs?: readonly CardSkinKnob[];
	/** 用户拧过的旋钮值(按皮肤 id 存的那一份)。没拧过的 key 不在里面。 */
	knobValues?: CardSkinKnobOverrides;
	/**
	 * 宿主已经解析好的那两档旋钮(字体文件 / 图):额外的 `@font-face` 与要注在根块上的
	 * 变量。**在这儿注不在 `knobValues` 里注** —— 它们要读盘,而这条路径是同步的。
	 */
	knobAssets?: ResolvedKnobAssets;
}

export interface SkinRenderResult {
	vnode: VNode;
	/** 皮肤的 CSS(挂点已翻成真实选择器)。调用方塞进 `renderCard` 的 `extraCss`。 */
	css: string;
}

// ── 小工具 ────────────────────────────────────────────────────────────────────

/**
 * 块 id → wrapper 的 class。**同一个函数既生成 class 属性也生成 CSS 选择器**,所以
 * 两边永远对得上;顺手把 id 里的怪字符换成下划线,皮肤 id 再脏也拼不出第二个选择器。
 */
function blockClass(id: string): string {
	return `bn-blk-${id.replace(/[^A-Za-z0-9_-]/g, "_")}`;
}

/** 皮肤 CSS 里的挂点选择器。清洗器的产物只有 `[data-bn="x"]` 这一种写法(css-tree generate)。 */
const HOOK_SELECTOR_RE = /\[data-bn="([^"]*)"\]/g;

/**
 * 块级 CSS:`self` → 该块的 class;其余挂点只把 `=` 换成 `~=`。
 *
 * 前缀**不在这里补**:清洗器已把每条选择器归一成以 `[data-bn="self"]` 起头(ADR-0014
 * 决策 13 的 🔗),挂点永远出现在它后面;这里若再给挂点补 `.bn-blk-x `,就成了
 * `.bn-blk-x .bn-blk-x [data-bn~=…]`,一条都选不中。
 */
function translateBlockCss(css: string, cls: string): string {
	return css.replace(HOOK_SELECTOR_RE, (_m, hook: string) =>
		hook === CARD_SKIN_SELF_HOOK ? `.${cls}` : `[data-bn~="${hook}"]`,
	);
}

/** `asset:assets/x.png` → `assets/x.png`(与自定义块 `src` 那条路同一个前缀)。 */
const ASSET_PREFIX = "asset:";

/**
 * 一张资产变量表 → 一串 inline 声明 `--bn-asset-<名>:url("<data URL>");`。
 * 解析不出的资产**不注**:留一个指向空串的 `url("")` 会让浏览器去请求文档自身,而作者
 * 在 CSS 里写的 `var(--bn-asset-x, none)` 兜底反倒失效。
 */
function assetVarsStyle(
	vars: CardSkinAssetVars | undefined,
	resolveAsset: SkinRenderOptions["resolveAsset"],
): string {
	if (!vars) return "";
	let out = "";
	for (const [name, ref] of Object.entries(vars)) {
		const url = resolveAsset?.(ref.slice(ASSET_PREFIX.length));
		if (url) out += `--bn-asset-${name}:url("${url}");`;
	}
	return out;
}

/** 皮肤字体 → 一串 `@font-face`(每款一条;资产解析不出的跳过)。 */
function fontFaces(
	fonts: readonly CardSkinFont[] | undefined,
	resolveAsset: SkinRenderOptions["resolveAsset"],
): string {
	if (!fonts) return "";
	let out = "";
	for (const f of fonts) {
		const url = resolveAsset?.(f.asset.slice(ASSET_PREFIX.length));
		if (url) out += `@font-face{font-family:"${f.family}";src:url("${url}")}`;
	}
	return out;
}

/** 根级 CSS:`frame` / `glass` 本就挂在 DOM 上,只把 `=` 换成 `~=`。 */
function translateRootCss(css: string): string {
	return css.replace(HOOK_SELECTOR_RE, (_m, hook: string) => `[data-bn~="${hook}"]`);
}

// ── 自定义块的内容 ────────────────────────────────────────────────────────────

/** `src="…"` 整值占位符 / 资产名,或文本位置的 `{a.b}`。src 分支先匹配,所以它里头的花括号不会被二次替换。 */
const CUSTOM_HTML_RE = /src="([^"]*)"|\{([A-Za-z_][\w]*(?:\.[A-Za-z_][\w]*)*)\}/g;

/** 该卡种里这个字段是不是图片类型 —— 只有图片类型才准进 `src`(ADR-0014 决策 12)。 */
function isImageField(kind: CardKind, path: string): boolean {
	return CARD_SKIN_FIELDS[kind].some((f) => f.path === path && f.type === "image");
}

/**
 * 自定义块的 HTML:替换占位符 + 转义。**不做清洗**(装包时已按白名单重建过节点树)。
 *
 * - 文本 / 普通属性里的 `{a.b}` → 字段值,HTML 转义;取不到给空串。
 * - `src="{a.b}"` → 只在该字段是图片类型时替换,否则空串(别让任意文本变成一次取网)。
 * - `src="asset:<名>"` → 宿主解析出的 data URL,解析不出给透明占位 GIF。
 * - 其余 `src="…"`(清洗器放行的字面地址)原样带过。
 */
function renderCustomHtml(
	html: string,
	kind: CardKind,
	data: CardFields,
	resolveAsset?: (name: string) => string | undefined,
): string {
	return html.replace(
		CUSTOM_HTML_RE,
		(match, src: string | undefined, path: string | undefined) => {
			if (src !== undefined) {
				if (src.startsWith("asset:")) {
					const url = resolveAsset?.(src.slice("asset:".length)) ?? BLOCKED_IMG_PLACEHOLDER;
					return `src="${escapeHtml(url)}"`;
				}
				const whole = /^\{([A-Za-z_][\w]*(?:\.[A-Za-z_][\w]*)*)\}$/.exec(src);
				if (!whole) return match;
				if (!isImageField(kind, whole[1])) return 'src=""';
				return `src="${escapeHtml(String(readCardField(data, whole[1]) ?? ""))}"`;
			}
			return escapeHtml(String(readCardField(data, path as string) ?? ""));
		},
	);
}

// ── 皮肤变量 ──────────────────────────────────────────────────────────────────

/**
 * 用户在面板里调的那几样 → 根块上的 CSS 自定义属性(ADR-0014 决策 15、16)。
 * 字体不在 props 里(它经 `renderCard` 的 `font` 进来),所以不写 `--bn-card-font`。
 *
 * 渐变起 / 止色**不在这里注**(决策 15 的 🔗):底色归皮肤自己的外框 CSS,props 上那两个
 * 颜色字段 2026-09-20 起没有任何人读,已从各卡的 props 上删掉。**玻璃同理**(决策 16 的 🔗,
 * 2026-09-14):它退役成皮肤自己的旋钮,值从 `cardSkinKnobs` 经 `knobValues` 进来,
 * 不再从 props 翻译。
 */
function frameVariables(props: unknown): string {
	const p = props as { bgColor?: readonly [string, string] };
	const V = CARD_SKIN_VARIABLES;
	let out = "";
	// 档位色(SC 按价位、上舰按舰长等级)只有那两种卡的 props 才带;皮肤 CSS 用它按档变色。
	if (p.bgColor) out += `${V.tierColor.css}:${p.bgColor[0]};${V.tierColorEnd.css}:${p.bgColor[1]};`;
	// ⛔ **`--bn-card-bg-image` 不再注**(2026-09-19 补上 ADR-0014 决策 15 那条 2026-09-14 🔗
	// 的最后一步,原文:「旧皮肤里引用 `--bn-card-bg-image` 的那句**从此没人喂**」)。
	// 背景图 2026-09-14 退役成皮肤自己的 `image` 旋钮,值走 `--bn-knob-wallpaper`
	// (宿主经 `resolveKnobAssets` 读盘解析,见 `skin/knob-assets.ts`);全仓**零条 CSS**
	// 再读 `--bn-card-bg-image`,默认外框读的是 `var(--bn-knob-wallpaper, <渐变>)`。
	// 2026-09-20 连带把 `props.backgroundImage` 那条入参链(schema / engines / ImageRenderer /
	// 模板)整条删掉 —— 留着只会骗人:2026-09-19 主人正是看见这个变量,才把「背景图旋钮
	// 不生效」错怪到改名头上(真因是面板预览那条路没调 `resolveKnobAssets`,已修)。
	return out;
}

// ── 块 ────────────────────────────────────────────────────────────────────────

/**
 * 块表吃的 props:除作品卡外就是卡片 props 本身。
 *
 * 作品卡多一样 `renderForward` —— 转发框里是**另一张完整的卡**,按同一份皮肤再装一遍
 * (数据换成内层那条动态)。这条递归以前走的是模板那条一维竖栈,而且因为全仓已经没人往
 * props 里传 `layout`,实际是钉死在出厂默认版式上:换皮肤不跟,迁移过自己版式的也拿不回来。
 */
function blockPropsOf(ctx: SkinAssemblyState, props: unknown): unknown {
	if (ctx.kind !== "post") return props;
	const p = props as PostCardView;
	return {
		node: p.node,
		renderForward: (node: PostNode): VNode =>
			h(
				"div",
				{ style: gridStyleOf(ctx.card) },
				// 内层那张卡的契约数据(`{video.title}` / `post.hasImages`…)跟着内层
				// 那棵 node 走 —— 它自己带着类型与图,不必再回头找外层的原始数据。
				placeBlocks(ctx, { ...p, node }),
			),
	};
}

/** 一个进了网格的块:块本身 + 它的内层 VNode(自定义块是一段 HTML)。 */
interface PlacedBlock {
	block: CardSkinBlock;
	inner: VNode | null;
	html?: string;
	isDivider: boolean;
	/** 块自己的根上已经有 `data-block` 了(今天只有 guard.badge),wrapper 就不再挂。 */
	selfLabelled: boolean;
}

/**
 * **格子层**的样式(ADR-0018):网格坐标(行号已压过)+ `min-width:0` + `display:grid`
 * + 可选的层次与限高。
 *
 * 这一层的全部意义是「**画布画的那个矩形,DOM 里真有一个盒子与它同宽同高**」。所以它
 * 只能由这里写,皮肤一个字都碰不到 —— 清洗器强制每条块 CSS 以 `[data-bn="self"]` 打头,
 * 渲染器把 `self` 翻成 `.bn-blk-<id>`,而那个 class 挂在**内层**。class 一旦挪上来,
 * 皮肤写一句 `justify-self:start` 就能把格子捏小,恒等当场没了。
 *
 * `display:grid` 不是装饰:内层得**仍然是 grid item**,皮肤写的 `justify-self` /
 * `align-self` 才跟从前一样生效,而且参照系(这一格)与从前那个格子一样大 —— 观感一字不差。
 * `min-width:0` 两层都要:外层那份挡的是「超宽内容把卡的列撑爆」,内层那份挡的是「内层
 * 被自己的 min-content 撑得比格子宽」—— 从前那唯一一层 wrapper 挡的正是后者,少写一份
 * 就是皮肤画的底色跟着内容变宽,像素当场红。
 *
 * 🔴 **`place-self:stretch` 与 `place-items:inherit` 这两句,少一句都会动像素**(2026-09-20
 * 真机量出来的,当时 5 张卡红了):
 *
 * - `place-self:stretch` —— 外框那层写着 `align-items:center`(上舰卡的玻璃层就是),
 *   格子层不显式 stretch 就会**缩成内容高再居中**,于是它不再等于格子,恒等当场失守。
 *   实测:上舰卡的用户名胶囊从 `y=20`(贴行底)变成 `y=10`(整格居中)。
 * - `place-items:inherit` —— 把外框那层的默认对齐**透给内层**。不写的话,**没有**自己
 *   写 `align-self` 的块会从「跟着外框居中」变成「填满格子」,那是另一种像素差。
 *   两句合起来才是「格子恒等于格子,而内层的行为与从前一字不差」。
 *
 * **层次不写就一个字节都不注**(0 也不注):存量皮肤一个 `z` 都没有,多一句 `z-index:0`
 * 就是 23 份字节基准与像素门一起红,而外观根本没变。而且「没声明」是个有用的档 ——
 * 块 CSS 里手写的 `z-index` 一直是放行的,不声明就等于把这件事交还给它。
 *
 * grid item 的 `z-index` **不需要 `position`** 就生效(与 flex item 同,CSS Grid 规范里
 * grid item 自成一个 painting 层级),所以这里只写一句就够。**它必须注在外层**:内层是
 * 外层那个单格网格的 item,它的 `z-index` 只在外层内部排序,压不过隔壁块。
 */
const CELL_LAYOUT = "min-width:0;display:grid;place-self:stretch;place-items:inherit";

type CellFit = { range: string; size: string };
function cellStyle(block: CardSkinBlock, row: number, fit?: CellFit): string {
	const { column, span, rowSpan, z } = block.grid;
	const layer = z ? `;z-index:${z}` : "";
	return `grid-row:${row} / span ${rowSpan ?? 1};grid-column:${fit?.range ?? `${column} / span ${span}`};${CELL_LAYOUT}${fit?.size ?? ""}${layer}`;
}

/**
 * 限高那一句(`heightFromRows`),注在**内层**。
 *
 * **「跨几行」对单张图的块是真高度**(2026-09-18 主人拍板)。行是隐式的、按内容撑,所以
 * 别的块写了 `rowSpan` 也只是给画布看的一句声明;标了 `heightFromRows` 的块(两张封面)
 * 才由这里注成真高度,图自己 `object-fit:cover` 填满。没写 `rowSpan` 就一个字节都不注 ——
 * 存量皮肤那条路原样有效。
 *
 * 🔴 **它留在内层,不跟 `z` 一起搬去格子层**(2026-09-20 实测改判,ADR-0018 决策 2 原文
 * 写的是「搬到外层」)。两条理由:
 *
 * - **搬上去会动像素**:内层是格子层那一格的 item,`stretch` 之后它的**外边距从高度里
 *   扣**。动态卡封面实测 336 → 332,那一块占的五行跟着从 62.2344 矮到 61.4375,整张卡
 *   短了 4px(设备像素 8px)。留在内层则与从前逐字节同形:高度写在带外边距的那一层上,
 *   外边距在高度之外。
 * - **它本来就不是格子的高度**:它是**块**声明自己多高,格子的高度归行轨道。格子层
 *   `stretch` 到行,正好等于那块地 —— 混成一句反而两头都说不准。
 *
 * (`z` 不一样:内层的 `z-index` 只在自己那一格里排序,压不过隔壁块,所以它必须在外层。)
 */
function sizedHeight(kind: CardKind, block: CardSkinBlock): string {
	const { rowSpan } = block.grid;
	const sized =
		rowSpan !== undefined &&
		block.kind === "builtin" &&
		CARD_SKIN_BUILTIN_BLOCKS[kind][block.builtin]?.heightFromRows === true;
	return sized ? `;height:${(rowSpan ?? 1) * CARD_SKIN_LIMITS.rowHeight}px` : "";
}

/**
 * 网格的列宽。皮肤不写 `columns` 就是 12 等分;写了就逐列拼 —— 等分列走
 * `minmax(0, nfr)`(与缺省那句同形:不加 `minmax(0, …)` 的话超宽内容会把列撑爆),
 * 定宽列原样写 px(上舰卡的徽章是 175px 的方图,等分列落不到这个数)。
 */
function templateColumns(card: CardSkinCard): string {
	if (!card.columns) return `repeat(${CARD_SKIN_LIMITS.columns}, minmax(0, 1fr))`;
	return card.columns.map((c) => ("px" in c ? `${c.px}px` : `minmax(0, ${c.fr}fr)`)).join(" ");
}

/**
 * 网格容器那一句。外层落在玻璃层上,内层(转发框里那张卡)落在自己的一层 div 上 ——
 * **同一个函数**吐给两处,两层的分栏才不会漂。
 */
function gridStyleOf(card: CardSkinCard): string {
	if (card.canvas) return "display:block;width:100%;min-width:0;padding:0;";
	const gap = `${card.gap?.row ?? 0}px ${card.gap?.column ?? 0}px`;
	return `display:grid;grid-template-columns:${templateColumns(card)};width:100%;gap:${gap};`;
}

/**
 * 一个块的 wrapper。自定义块把清洗过的 HTML 经 `innerHTML` 铺进去;内置块把块的内层
 * VNode 原样放进来 —— 内层一个字节都不碰,皮肤只能从 wrapper 与 CSS 这两面改它。
 */
function wrapBlock(item: PlacedBlock, cls: string, style: string, rank?: number): VNode {
	const label = item.block.kind === "builtin" ? item.block.builtin : "custom";
	// 档位卡的块 wrapper 带 `data-rank`(㉔d):块 CSS 必须以 `self` 起头,而 `self` 翻成的就是这一层的 class,
	// 所以属性得写在这一层上,皮肤才写得出 `[data-bn="self"][data-rank="3"]`。
	const rankAttr = rankAttrs(rank);
	if (item.html !== undefined) {
		return <div data-block={label} {...rankAttr} class={cls} style={style} innerHTML={item.html} />;
	}
	// 块自带 `data-block` 时 wrapper 不重复挂:一个块在 DOM 里出现两个 `[data-block]`,
	// 按「一块一个」数序列的验收门当场对不上(今天只有 guard.badge 这一个)。
	if (item.selfLabelled) {
		return (
			<div {...rankAttr} class={cls} style={style}>
				{item.inner}
			</div>
		);
	}
	return (
		<div data-block={label} {...rankAttr} class={cls} style={style}>
			{item.inner}
		</div>
	);
}

/**
 * 块外面那层**格子层**(ADR-0018)。`data-cell` 是块 id —— 画布按它找格子,本机那道
 * 几何门也按它逐块比。
 *
 * 挂的是 `data-cell` 而不是 `data-block`:后者是挂点契约的一部分,而且 `guard.badge`
 * 的块根自带一个,外层再挂就又是「一块两个 `[data-block]`」。换个名字,既有的验收门、
 * 挂点对表、`selfLabelled` 那个特例全都一个字不用改。
 */
function wrapCell(id: string, style: string, inner: VNode): VNode {
	return (
		<div data-cell={id} style={style}>
			{inner}
		</div>
	);
}

/**
 * 一次装配从头到尾共用的东西。`used` 是**跨层**的:转发框里那张内层卡用的是同一批块、
 * 同一批 class,所以同一段 CSS 只写一次,而内层独有的块(外层被 `showIf` 筛掉的那些)
 * 也得记上 —— 漏了它的规则就只有内层没样式。
 */
interface SkinAssemblyState {
	kind: CardKind;
	/** 这张卡的版式。**只有这一份** —— 出图端没有形态,每一层拿的都是它。 */
	card: CardSkinCard;
	resolveAsset?: (name: string) => string | undefined;
	/** 真画出来过的块 id(内外两层合起来)。 */
	used: Set<string>;
	/** 档位卡的有效档位(醒目留言 1–6、会员 rank);别的卡与没有 rank 的会员档是 `undefined`,不写 `data-rank`。 */
	rank?: number;
}

/** 只接管明确选择的方向。未选方向（含旧皮肤）仍保留原有留白和对齐。 */
function alignmentInsets({ align }: CardSkinBlock): string {
	const x = align?.x;
	let style = "";
	if (x) {
		style += "margin-left:0;margin-right:0;padding-left:0;padding-right:0;";
		if (x !== "stretch") style += `text-align:${x};justify-content:${x};`;
	}
	if (align?.y) style += "margin-top:0;margin-bottom:0;padding-top:0;padding-bottom:0;";
	return style;
}

function alignmentStyle(block: CardSkinBlock): string {
	const { x, y } = block.align ?? {};
	if (!x && !y) return "";
	// 旧包可能用绝对定位或平移代替网格。回到格内排版，保留子元素的定位参照。
	let style = `;${alignmentInsets(block)}position:relative;transform:none;translate:none`;
	if (x) {
		// 分割线没有固有宽度，按内容收缩会变成 0。
		const width = block.kind === "builtin" && block.builtin === DIVIDER_TYPE ? "100%" : "auto";
		style += `;left:auto;right:auto;width:${width};max-width:100%;justify-self:${x}`;
	}
	if (y) style += `;top:auto;bottom:auto;height:auto;min-height:0;max-height:none;align-self:${y}`;
	return style;
}

/** 按整组占用范围分配宽度，过滤数据后只给本层仍然可见的成员分格。 */
function evenCells(card: CardSkinCard, placed: PlacedBlock[]) {
	const cells = new Map<string, CellFit>();
	if (!card.groups?.length) return cells;
	const grids = new Map(card.blocks.map((b) => [b.id, b.grid]));
	const visible = new Set(placed.map((b) => b.block.id));
	for (const group of card.groups) {
		if (group.layout !== "even") continue;
		const first = grids.get(group.members[0]),
			last = grids.get(group.members[group.members.length - 1]);
		if (!first || !last) continue;
		const end = last.column + last.span;
		const range = `${first.column} / ${end === CARD_SKIN_LIMITS.columns + 1 ? "-1" : end}`;
		const members = group.members.filter((id) => visible.has(id));
		for (const [index, id] of members.entries()) {
			cells.set(id, {
				range,
				size: `;width:${100 / members.length}%;margin-inline-start:${(index * 100) / members.length}%`,
			});
		}
	}
	return cells;
}

/**
 * 按皮肤把一张卡的块铺成网格的孩子(**不含外框**)。外层由 `renderSkinnedCard` 套外框,
 * 内层由转发框里那一层 div 套。
 *
 * 顺序是刻意的:先按 `showIf` 与「块自己有没有数据」筛,再**按行号排**定视觉先后,然后
 * 按 `renderBlocks` 那三条规矩收分割线,最后才压行号 —— 反过来的话,被收起的块会在网格
 * 里留一行空白,而 `gap` 会把那行空白撑成看得见的缝。
 */
function placeBlocks(
	ctx: SkinAssemblyState,
	props: CardPropsByKind[CardKind],
	source?: CardSource,
): VNode[] {
	const { kind, card } = ctx;
	// 来源只标注在本次推送的最外层，转发内层不会继承。
	const data = cardFieldsOf(kind, props, source);
	const table = BLOCK_TABLES[kind] as Record<string, BlockRenderer<unknown>>;
	const blockProps = blockPropsOf(ctx, props);

	// ① 筛:showIf 为假、内置块没数据(返回 null)的整块不画。
	const kept: PlacedBlock[] = [];
	for (const block of card.blocks) {
		if (block.showIf && !readCardField(data, block.showIf)) continue;
		if (block.kind === "custom") {
			kept.push({
				block,
				inner: null,
				html: renderCustomHtml(block.html, kind, data, ctx.resolveAsset),
				isDivider: false,
				selfLabelled: false,
			});
			continue;
		}
		const inner = table[block.builtin]?.(blockProps);
		if (inner == null) continue;
		kept.push({
			block,
			inner,
			isDivider: block.builtin === DIVIDER_TYPE,
			selfLabelled: Boolean((inner.props as Record<string, unknown> | null)?.["data-block"]),
		});
	}

	if (card.canvas) {
		const content = new Map<string, VNode>();
		for (const item of kept) {
			const block = item.block;
			ctx.used.add(block.id);
			const vars = assetVarsStyle(block.assets, ctx.resolveAsset);
			const style =
				"min-width:0;overflow-wrap:anywhere" +
				alignmentStyle({ ...block, align: { x: "stretch", y: "stretch" } }) +
				";" +
				vars;
			content.set(block.id, wrapBlock(item, blockClass(block.id), style, ctx.rank));
		}
		return [
			renderCanvas(
				card.canvas,
				content,
				new Set(kept.filter((item) => item.isDivider).map((item) => item.block.id)),
			),
		];
	}
	// ② 排出一份**视觉顺序**的视图:`grid.row` 才是「第几行」,数组先后只管同一行内的
	// 左右。下面两步问的都是「画出来谁在谁上面」,得照这份视图走 —— 照数组走的话,编辑器
	// 里把块拖到别的行,出图会一动不动(④ 按「出现顺序」重编行号,正好把换行抵消掉)。
	// `sort` 稳定,同一行仍按数组先后。
	const inOrder = [...kept].sort((a, b) => a.block.grid.row - b.block.grid.row);

	// ③ 收分割线:开头抑制、前一块不是内容块就抑制、末尾弹出(与 `renderBlocks` 同一套)。
	// 「前一块」「末尾」都按 ② 那份视觉顺序问。
	const dropped = redundantDividers(inOrder, (item) => item.isDivider);

	// 出 DOM 的序**照旧是数组先后**:位置整个由 `grid-row` / `grid-column` 定,DOM 先后只
	// 决定叠放的缺省档,而那一档的约定就是「跟数组先后走」(见 schema 里 `z` 那段);验收门
	// A 也照这个序跟模板逐块比。
	const placed = kept.filter((item) => !dropped.has(item));
	const even = evenCells(card, placed);
	// ④ 压行:把剩下的块占到的行重编成 1..n,免得被收起的块留下吃 gap 的空行。算法住
	// `@bilibili-notify/internal`,画布与这里共用同一份(见 `rowMapOf` 的注释)。
	const rowMap = rowMapOf(placed.map((item) => item.block.grid));

	// ⑤ 铺 wrapper。CSS 不在这儿拼:内外两层会走到这里两遍,拼在这儿就会按「谁先画完」
	// 排序,而且同一条规则出现两次。统一在 `renderSkinnedCard` 里按 `card.blocks` 的顺序拼。
	// ⑤ 铺两层:外面一层格子(网格坐标住这儿,皮肤够不着),里面一层是皮肤的自留地
	// (class、`data-block`、资产变量)。理由整段在 `cellStyle` 的注释里。
	return placed.map((item) => {
		const id = item.block.id;
		const cls = blockClass(id);
		ctx.used.add(id);
		// 资产变量是给**皮肤 CSS** 用的,而皮肤写在内层 —— 跟 class 待在同一个元素上。
		const vars = assetVarsStyle(item.block.assets, ctx.resolveAsset);
		const placement = alignmentStyle(item.block);
		const inner = `min-width:0${placement}${sizedHeight(kind, item.block)}${vars ? `;${vars}` : ""}`;
		const row = rowMap.get(item.block.grid.row) ?? 1;
		const style = cellStyle(item.block, row, even.get(id));
		return wrapCell(id, style, wrapBlock(item, cls, inner, ctx.rank));
	});
}

/**
 * 档位卡的有效档位(㉔d):醒目留言用视图上夹进 1–6 的 `rank`,会员用视图的 `rank`;**没有真档位**(不是正整数,
 * 会员没有 rank 的档是 0)与不是档位卡的一律 `undefined`,不写 `data-rank`。
 */
function rankOf(kind: CardKind, props: unknown): number | undefined {
	if (!(CARD_SKIN_RANKED_KINDS as readonly string[]).includes(kind)) return undefined;
	const rank = (props as { rank?: unknown } | null)?.rank;
	return typeof rank === "number" && Number.isInteger(rank) && rank > 0 ? rank : undefined;
}

/** 整卡模板只绑定公开数据。旧块布局另走网格和内置外框。 */
export function renderSkinnedCard<K extends CardKind>(o: SkinRenderOptions<K>): SkinRenderResult {
	const { kind, card } = o;
	const { props } = o;
	const ctx: SkinAssemblyState = {
		kind,
		card,
		resolveAsset: o.resolveAsset,
		used: new Set(),
		rank: rankOf(kind, props),
	};
	const children = card.template ? [] : placeBlocks(ctx, props, o.source);

	// 翻译 CSS。按 `card.blocks` 的顺序走而不是按画出来的顺序 —— 内层先画完也不会把
	// 它的规则插到前面去;真没画出来过的块照旧不留 CSS。
	const parts: string[] = [];
	const faces = fontFaces(o.fonts, o.resolveAsset) + (o.knobAssets?.fontFaces ?? "");
	if (faces) parts.push(faces);
	if (card.template && o.sharedCss) parts.push(translateRootCss(o.sharedCss));
	if (card.css) parts.push(translateRootCss(card.css));
	for (const block of card.blocks) {
		if (!ctx.used.has(block.id)) continue;
		const cls = blockClass(block.id);
		if (block.css) parts.push(translateBlockCss(block.css, cls));
		// 有些块把与格线的距离写在文字或分割线上。只处理直属挂点，不穿透转发卡或改胶囊内部。
		const insets = alignmentInsets(
			card.canvas ? { ...block, align: { x: "stretch", y: "stretch" } } : block,
		);
		if (insets && block.kind === "builtin") {
			parts.push(`.${cls} > [data-bn~="text"],.${cls} > [data-bn~="line"]{${insets}}`);
		}
	}

	if (
		!card.template &&
		(card.canvas || o.styles || card.blocks.some((b) => b.styles)) &&
		(kind === "post" || kind === "live")
	)
		parts.push(hookCss(o.styles ?? {}, kind, card));
	const extra: FrameExtra = {
		frame:
			frameVariables(props) +
			cardSkinKnobDeclarations(o.knobs, o.knobValues) +
			// 宿主解析出来的那两档排在后面:同一个 key 时以读盘拿到的为准(纯字面量那条
			// 路径对它们一律回 null,本来也注不出东西来)。
			(o.knobAssets?.vars ?? "") +
			assetVarsStyle(card.assets, o.resolveAsset),
		glass: gridStyleOf(card),
		width: card.width,
		rank: ctx.rank,
	};
	if (card.template) {
		const nodes = bindTemplate(
			card,
			templateData(kind, props, o.source),
			o.partials,
			(name) => o.resolveAsset?.(name) ?? BLOCKED_IMG_PLACEHOLDER,
			styleDeclarations,
		);
		return {
			vnode: h(
				"div",
				{ "data-bn": "frame", "data-template": "", style: extra.frame, ...rankAttrs(ctx.rank) },
				nodes,
			),
			css: parts.join("\n"),
		};
	}
	// 外框不吃 props(见 `FrameRenderer`)—— 于是 `FRAMES[kind]` 对每个卡种都是同一个
	// 类型,这儿不必再 cast 一次。从前那句 `as` 是唯一调用点上一道关着的闸。
	return { vnode: FRAMES[kind](children, extra), css: parts.join("\n") };
}

// ── 一整张卡的 HTML ──────────────────────────────────────────────────────────

/** 这份清单里该卡种的条目;没有就回落出厂默认皮肤的同一种卡。 */
export function cardOfManifest(manifest: CardSkinManifest, kind: CardKind): CardSkinCard {
	return manifest.cards[kind] ?? fallbackCard(kind, manifest.schemaVersion);
}

export interface SkinCardHtmlOptions {
	source?: CardSource;
	skinId?: string;
	/** `<title>`(截图不显示,排障时看得见)。 */
	title?: string;
	/** CSS 家族名;自带字体时传 `USER_FONT_FAMILY`。 */
	font?: string;
	/** 一整条 `@font-face`(宿主解析出来的)。 */
	fontFace?: string;
	/** 包内资产名 → data URL。**同步**:调用方须先把该皮肤用到的资产预取成表。 */
	resolveAsset?: (name: string) => string | undefined;
	/** 用户为**这套**皮肤拧过的旋钮值(宿主按皮肤 id 取好再传)。 */
	knobValues?: CardSkinKnobOverrides;
	/** 字体 / 图两档旋钮的解析结果(见 {@link resolveKnobAssets})。 */
	knobAssets?: ResolvedKnobAssets;
}

/**
 * 一份皮肤 + 一张卡的 props → **完整 HTML**。
 *
 * 出图(`ImageRenderer`)与预览路由(`routes/cards.ts` 那条绕开渲染器的 SSR 路)共用
 * 这一处 —— 两边各拼一份的话,必然出现「预览是这套皮肤、推出去是另一副样子」,而两边
 * 都说不出哪儿错了(字体那条链就这么漏过一次)。
 *
 * 卡宽取皮肤定的 `card.width`,不再是写死的 600 / 430 / 290 / 720。
 */
export async function renderCardWithSkin<K extends CardKind>(
	kind: K,
	props: CardPropsByKind[K],
	manifest: CardSkinManifest,
	options: SkinCardHtmlOptions = {},
): Promise<string> {
	const card = cardOfManifest(manifest, kind);
	const { vnode, css } = renderSkinnedCard({
		kind,
		source: options.source,
		styles: manifest.styles,
		sharedCss: manifest.cards[kind] ? manifest.sharedCss : undefined,
		partials: manifest.cards[kind] ? manifest.partials : undefined,
		card,
		props,
		resolveAsset: options.resolveAsset,
		fonts: manifest.fonts,
		knobs: manifest.knobs,
		knobValues: options.knobValues,
		knobAssets: options.knobAssets,
	});
	// **出血**:卡外那圈只为辉光存在的余量(ADR-0014 决策 19 的 🔗)。
	//
	// 做成外框**外面**一层壳,而不是给 `html` 加内边距 —— 外壳里有
	// `* { box-sizing: border-box }`,`html` 一旦既定宽又带 padding,那 padding 是
	// **从里面吃掉**的,卡当场被挤窄(600 → 544)。所以 `htmlWidth` 也要把两边的量加回去。
	//
	// 壳的样式走 inline 而不是进 `extraCss`:这两个数是渲染器按清单算出来的,不经皮肤 CSS
	// 那道清洗门,inline 就不必在门上再开一个「只有我们自己能用」的选择器。
	// 顺带,预览路由与出图共用这个函数,壳做在 HTML 里,编辑器里看到的辉光与推出去的那张
	// 自动对齐 —— 这正是这条特性要解决的那件事。
	const bleed = card.bleed && card.bleed.size > 0 ? card.bleed : undefined;
	const framed = bleed
		? h(
				"div",
				{
					"data-bn": "bleed",
					style: `padding:${bleed.size}px;background:${bleed.color}`,
				},
				[vnode],
			)
		: vnode;

	return await renderCard(
		{ render: (): VNode => framed },
		{},
		{
			title: options.title,
			font: options.font,
			fontFace: options.fontFace,
			htmlWidth: card.width + (bleed ? bleed.size * 2 : 0),
			extraCss: css,
		},
	);
}

// ── 包内资产的引用面 ─────────────────────────────────────────────────────────

/** 自定义块里 `src="asset:<名>"` 的那一种引用。 */
const ASSET_REF_RE = /src="asset:([^"]*)"/g;

/**
 * 这张卡会用到哪些**包内资产**(名字,即 `asset:` 后面那截)。
 *
 * 渲染器的 `resolveAsset` 是**同步**的(替换发生在字符串替换的回调里),而宿主读盘是
 * 异步的 —— 所以调用方得先按这份名单把资产预取成表,再给一个同步的查表函数。
 */
export function skinAssetRefs(
	card: CardSkinCard,
	fonts?: readonly CardSkinFont[],
	partials?: CardSkinManifest["partials"],
): string[] {
	const names = new Set<string>();
	const addVars = (vars: CardSkinAssetVars | undefined): void => {
		for (const ref of Object.values(vars ?? {})) names.add(ref.slice(ASSET_PREFIX.length));
	};
	addVars(card.assets);
	if (card.template) {
		const seen = new Set<string>();
		function collect(source: string) {
			for (const m of source.matchAll(ASSET_REF_RE)) names.add(m[1]);
			for (const [, key] of source.matchAll(/\bbn-(?:include|repost)="([a-z][a-z0-9_-]*)"/g)) {
				if (partials && Object.hasOwn(partials, key) && !seen.has(key)) {
					seen.add(key);
					collect(partials[key]);
				}
			}
		}
		collect(card.template);
	}
	for (const block of card.blocks) {
		addVars(block.assets);
		if (block.kind !== "custom") continue;
		for (const m of block.html.matchAll(ASSET_REF_RE)) names.add(m[1]);
	}
	for (const f of fonts ?? []) names.add(f.asset.slice(ASSET_PREFIX.length));
	return [...names];
}

function styleDeclarations(
	v: NonNullable<CardSkinCard["templateStyles"]>[string],
	hook?: CardStyleHook,
) {
	const values: string[] = [];
	if (v.font)
		values.push(
			`font-family:${CARD_STYLE_FONTS.some((f) => f === v.font) ? v.font : JSON.stringify(v.font)}`,
		);
	if (v.stroke) values.push(`outline:1px solid ${v.stroke}`, "outline-offset:-1px");
	if (v.color) values.push(`color:${v.color}`);
	if (v.background) values.push(`background:${v.background}`);
	if (v.size !== undefined) values.push(`font-size:${v.size}px`);
	if (v.weight !== undefined) values.push(`font-weight:${v.weight}`);
	if (v.diameter !== undefined)
		values.push(
			`width:${v.diameter}px`,
			`height:${v.diameter}px`,
			"max-width:100%",
			"aspect-ratio:1",
		);
	if (v.radius !== undefined) {
		values.push(`border-radius:${v.radius}px`);
		if (hook === "media" || hook === "quote") values.push("overflow:hidden");
	}
	if (v.opacity !== undefined) values.push(`opacity:${v.opacity / 100}`);
	if (v.blur !== undefined) values.push(`backdrop-filter:blur(${v.blur}px)`);
	if (v.shadow !== undefined)
		values.push(`box-shadow:${v.shadow ? "0 4px 16px #16294724" : "none"}`);
	return values;
}
/** 受控属性最后写入。仅目标内层接收样式，外层 data-cell 的占位和定位始终由布局计算。 */
function hookCss(
	styles: NonNullable<CardSkinManifest["styles"]>,
	kind: "live" | "post",
	card: CardSkinCard,
) {
	const rules: string[] = [];
	function emit(hook: CardStyleHook, selector: string, local?: CardSkinBlock["styles"]) {
		const v = { ...styles.all?.[hook], ...styles[kind]?.[hook], ...local?.[hook] };
		const values = styleDeclarations(v, hook);
		if (values.length) rules.push(`${selector}{${values.join(";")}}`);
	}
	emit("frame", '[data-bn~="frame"]');
	emit("glass", '[data-bn~="glass"]');
	for (const block of card.blocks) {
		if (block.kind !== "builtin") continue;
		for (const [part, hook] of Object.entries(CARD_STYLE_PARTS[block.builtin] ?? {})) {
			const target = part === "heading" ? '[data-bn~="body"] > h1' : `[data-bn~="${part}"]`;
			// 固定宽度的头像随画布等比缩放。切回适应内容后复用原有的挂点直径。
			const width =
				hook === "avatar" ? card.canvas?.layers.find((l) => l.id === block.id)?.width : undefined;
			const local =
				typeof width === "number"
					? { avatar: { ...block.styles?.avatar, diameter: width } }
					: block.styles;
			emit(hook, `.${blockClass(block.id)} ${target}`, local);
		}
	}
	return rules.join("\n");
}
