/**
 * 卡片皮肤库的 wire 契约 —— `/api/cards/skins` 上面板与服务端之间的那几样形状
 * (ADR-0014 决策 2 / 5 / 17)。
 *
 * **皮肤包本体的形状不在这里**:`card-skin.json`(`CardSkinManifest`、字段表、挂点表、
 * 各项上限)是 `packages/internal/src/schema/card-skin.ts` 的契约常量 —— 出图那头
 * (`packages/image`)也要读它,而 `packages/*` 不许反向依赖 `apps/contract`(决策 14 的
 * 同一条依赖方向)。这里只借一道类型给面板。
 *
 * 与 dashboard 皮肤(`skin.ts`)刻意的两处不同:**启用的是一套不是两套**(卡片没有深浅
 * 两色之分,`active` 是单个 id),以及 **`builtin` 那份列得出但改不了删不了**(决策 5)。
 */

import type {
	CardKind,
	CardSkinKnob,
	CardSkinManifest,
	Issue,
	Result,
} from "@bilibili-notify/internal";
import type { ErrorResponse } from "./rest";

export type { CardKind, CardSkinKnob, CardSkinManifest };

/**
 * 皮肤库列表里的一行。**服务端 `CardSkinStore.list()` 实现的就是这个类型** ——
 * 盘上那份(`card-skin.json`)字段多得多,列表只要这几样。
 */
export interface CardSkinSummary {
	id: string;
	name: string;
	author?: string;
	description?: string;
	/** 内置只读那份(改不了、删不了,只能「复制一份」)。 */
	builtin: boolean;
	/** `card-skin.json` 的 mtime,带时区的 UTC ISO;内置那份不落盘,没有这一格。 */
	updatedAt?: string;
	/**
	 * 这套皮肤自己声明的旋钮(ADR-0014 决策 16 的 🔗)。面板照它生成控件,所以列表这一趟
	 * 就带上 —— 每套最多 16 枚,比再跑一趟清单便宜。没声明的皮肤不带这个键。
	 */
	knobs?: CardSkinKnob[];
	/**
	 * 这套皮肤写了哪几种卡。同上那条理由:列表这一趟就带上 —— 否则问的人只能挨个去取
	 * 整份清单(那是七张卡的 CSS 与 HTML,一份到 MB 级),只为读一串键名。
	 */
	kinds: CardKind[];
}

/**
 * GET /api/cards/skins
 *
 * `active` = `globals.defaults.cardSkin`(全局在用哪套)。per-UP 的那一层住订阅里
 * (`overrides.cardSkin`),不在这张表上 —— 皮肤页管的是库与全局默认。
 */
export interface CardSkinListResponse {
	skins: CardSkinSummary[];
	active: string;
	/**
	 * 这次运行里出图**回落过**默认皮肤的记录(ADR-0014 决策 19「回落必须可见」)。
	 * 最近的在前、封顶 20 条、不落盘。空数组 = 一次都没回落过。
	 */
	fallbacks: CardSkinFallback[];
}

/** 一条回落记录。同一套皮肤 + 同一种卡 + 同一个原因只占一条,`count` 说它发生了几次。 */
export interface CardSkinFallback {
	skinId: string;
	kind: CardKind;
	/** 人话原因:「皮肤不存在」「渲染失败(…)」「卡片高度 5200 超过上限 4000」。 */
	reason: string;
	/** 最近一次发生的时刻(ms)。 */
	at: number;
	count: number;
}

/** GET /api/cards/skins/:id —— `assets` 是包内资产清单(`assets/<名>`),编辑器背景图那一栏的可选项。 */
export interface CardSkinManifestResponse {
	/** 最近一轮工坊改动之前的清单，只供编辑器撤销，不随皮肤导出。 */
	beforeWorkshop?: CardSkinManifest;
	manifest: CardSkinManifest;
	assets: string[];
}

/** POST /api/cards/skins(multipart zip 装包)。`warnings` = 清洗时丢掉了什么,逐条列给作者。 */
export interface CardSkinInstallResponse {
	id: string;
	warnings: string[];
}

/** POST /api/cards/skins/:id/duplicate —— 名字缺省「<原名> 副本」。 */
export interface CardSkinDuplicateRequest {
	name?: string;
	upgrade?: boolean;
}

/** POST /api/cards/skins/:id/duplicate 的回值。 */
export interface CardSkinDuplicateResponse {
	id: string;
}

/** PUT /api/cards/skins/:id(编辑器就地保存,资产不动)。 */
export interface CardSkinSaveResponse {
	warnings: string[];
}

/**
 * POST /api/cards/skins/:id/preview —— 编辑器的实时预览(ADR-0014 决策 22)。
 *
 * **回的是 HTML 不是截图**:编辑器把它塞进不给 `allow-scripts` 的 sandbox iframe 里画,
 * 于是没装 Chrome 也能编皮肤。像素级与截图有细微差(iframe 是浏览器渲染、截图是 server
 * 上的 Chrome),所以「最终效果」那颗按钮仍然走 `POST /api/cards/preview`。
 *
 * 草稿**过的是与保存同一道装包门**:预览要显示的是「存下去之后长什么样」,而不是草稿
 * 原样 —— 两边各走各的,作者就会看着一个能用的预览、存出一套被清洗器削过的皮肤。
 */
export interface CardSkinPreviewRequest {
	sourceKey?: string;
	sample?: "standard" | "full" | "sparse" | "long" | "locked";
	kind: CardKind;
	/** 场景 id(`CARD_PREVIEW_SCENES`);缺省 / 不认识 = 该卡种的第一个。 */
	scene?: string;
	/** 正在编辑的**草稿**清单(还没存盘)。 */
	manifest: unknown;
}

/** POST /api/cards/skins/:id/preview 的回值。装包门拒了就是 400 的 {@link ErrorResponse}(`issues` 是逐条原因)。 */
export interface CardSkinPreviewResponse {
	html: string;
	/** 卡宽(px),面板按它摆 iframe。 */
	width: number;
	/** 清洗时丢掉了什么 —— 与保存那条同源,作者边编边看得见。 */
	warnings: string[];
	/** 真正用上的场景 id(请求没传 / 传了不认识时,这里说的是回落到了哪一个)。 */
	scene: string;
}

/** 「请女仆帮忙写」那句话的长度上限(字符)。面板的输入框与服务端的闸共用。 */
export const CARD_SKIN_AI_INSTRUCTION_MAX = 2000;

/**
 * POST /api/cards/skins/:id/ai —— CSS 框旁那颗「请女仆帮忙写」(ADR-0015 决策 3–10)。
 *
 * 开流之前的拒绝(id 不对 / 默认皮肤 / 没配模型 / 草稿不合法 / 块不存在)回普通 JSON 的
 * {@link ErrorResponse};都过了才开 SSE,事件见 {@link CardSkinAiCssEvent}。
 * 用户点「停」就断开这条连接,服务端跟着掐断到模型的请求。
 */
export interface CardSkinAiCssRequest {
	kind: CardKind;
	/** 写哪一块;不给 = 这种卡的外框。 */
	blockId?: string;
	instruction: string;
	/** 正在编辑的**草稿**清单 —— AI 看的是用户眼前这份,不是盘上那份。 */
	manifest: unknown;
}

/**
 * 那条 SSE 上的事件。
 *
 * - `rule`:写完的一整条规则,按到达顺序拼起来就是框里的新内容;
 * - `retry`:第一趟没过清洗器、要重来 —— 框退回动手前的原文,之后的 `rule` 从头拼;
 * - `done`:框里该留的最终内容(模型原文,不是清洗后的版本)+ 清洗器削掉了什么;
 * - `error`:两趟都没过,或生成本身失败了。框退回原文。帧体与非 2xx 的错误体同形
 *   ({@link ErrorResponse}):两趟都没过是 `invalid`,`message` 一句话概括、`issues` 是清洗器逐条的意见;
 *   生成本身失败是 `unavailable`,`message` 带对端给的原因。
 */
export type CardSkinAiCssEvent =
	| { event: "rule"; data: { text: string } }
	| { event: "retry"; data: { issues: Issue[] } }
	| { event: "done"; data: { css: string; warnings: string[] } }
	| { event: "error"; data: ErrorResponse };

/** 编辑器内的会话只发当前草稿和最近几轮文字。不接工坊的持久会话和写盘工具。 */
export const CARD_SKIN_CHAT_TURNS = 6;
export interface CardSkinChatTurn {
	instruction: string;
	reply: string;
}

export interface CardSkinChatRequest extends Omit<CardSkinAiCssRequest, "blockId"> {
	mode: "chat";
	history: CardSkinChatTurn[];
}

export interface CardSkinChatDone {
	reply: string;
	/** 纯对话没有改动。返回值只包含当前卡种，不能替换整套清单。 */
	card?: NonNullable<CardSkinManifest["cards"][CardKind]>;
	warnings: string[];
}

export type CardSkinChatEvent =
	| { event: "reply"; data: { text: string } }
	| { event: "preview"; data: { card: NonNullable<CardSkinChatDone["card"]> } }
	| { event: "done"; data: CardSkinChatDone }
	| Extract<CardSkinAiCssEvent, { event: "error" | "retry" }>;

/**
 * POST /api/cards/skins/:id/screenshot —— 编辑器那颗「最终效果」(皮肤 id 在路径里,ADR-0036)。
 *
 * 与实时预览**同源**(共用「清单 → HTML」那一步),差别只在这张是 server 上的 Chrome 画的。
 * 试了一次、回报结果,**照旧回 200**,体是 `Result<…>`:截成了是 `{ ok: true, … }`,截不出来
 * (渲染抛错)是 `{ ok: false, code, message }`。
 *
 * 请求本身不成是非 2xx 的 {@link ErrorResponse}:草稿没过装包门 `invalid`(`issues` 逐条),
 * 没配 Chrome `not_configured`(面板据此把按钮禁掉并说清楚该去配什么)。
 */
export type CardSkinShotResponse = Result<{
	/** `data:image/jpeg;base64,…`。 */
	dataUrl: string;
	width: number;
	/** 截出来的真实高度(px)。 */
	height: number;
	/** 超过卡片最大高度 —— 出图那头会静默回落默认皮肤,这里得说出来。 */
	overHeight: boolean;
	warnings: string[];
	scene: string;
}>;

/** PUT /api/cards/skins/active —— 改 `globals.defaults.cardSkin`。 */
export interface CardSkinActiveRequest {
	id: string;
}
