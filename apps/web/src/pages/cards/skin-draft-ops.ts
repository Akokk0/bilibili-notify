import { i18n } from "../../i18n";
/**
 * 编辑器改草稿的那几个纯函数 —— **不碰 React**,所以行为能单独钉住。
 *
 * 一律「回一份新的,不动原件」:草稿的脏标与预览的重画都靠**引用变了**触发,就地改的话
 * 两边都察觉不到,界面上看着值变了、预览一动不动(正是「拧了没反应」那一类)。
 */

import type { CardKind, CardSkinKnob, CardSkinManifest } from "@bilibili-notify/contract";
import type { CardSkinColumn } from "@bilibili-notify/internal";
import {
	CARD_SKIN_BUILTIN_BLOCKS,
	CARD_SKIN_KNOB_KEY_RE,
	CARD_SKIN_KNOB_LIMITS,
	CARD_SKIN_KNOB_UNITS,
	CARD_SKIN_LIMITS,
} from "@bilibili-notify/internal/card-skin";

type Card = NonNullable<CardSkinManifest["cards"][CardKind]>;
type Block = Card["blocks"][number];
type Grid = Block["grid"];
/** 加完一个块:新清单 + 新块的 id(调用方要拿它立刻选中)。 */
type AddedBlock = { manifest: CardSkinManifest; blockId: string };

/** 这张卡的块表。皮肤没定义这种卡时是 `undefined`(出图跟着出厂默认)。 */
export function cardOf(manifest: CardSkinManifest | null, kind: CardKind): Card | undefined {
	return manifest?.cards[kind];
}

export function blockOf(card: Card | undefined, id: string): Block | undefined {
	return card?.blocks.find((b) => b.id === id);
}

/**
 * 把一个数夹进取值域并取整。**夹不是拒**:位置那几个框是数字输入,主人边敲边过 —— 敲到
 * 一半的 `1` 在「0–12」里是合法的,拒了他就永远敲不出 `13` 之外的任何两位数。越界的值
 * 夹回边界,比弹一句错更少打断。
 */
export function clampInt(v: number, min: number, max: number): number {
	if (!Number.isFinite(v)) return min;
	return Math.min(max, Math.max(min, Math.round(v)));
}

/** 位置那四个数各自的取值域。`span` 的上限还要减去起始列 —— 跨出第 12 列没有意义。 */
export function gridLimits(grid: Grid): Record<keyof Grid, { min: number; max: number }> {
	const cols = CARD_SKIN_LIMITS.columns;
	return {
		row: { min: 1, max: CARD_SKIN_LIMITS.maxRows },
		column: { min: 1, max: cols },
		span: { min: 1, max: cols - grid.column + 1 },
		rowSpan: { min: 1, max: CARD_SKIN_LIMITS.maxRows },
		z: { min: CARD_SKIN_LIMITS.layer.min, max: CARD_SKIN_LIMITS.layer.max },
	};
}

/**
 * 换掉其中一张卡。**这套皮肤没定义这种卡就原样返回**(出图跟着出厂默认),`fn` 原样
 * 把卡交回来也一样 —— 回一份内容相同的新清单的话,脏标只看引用,主人会看到「有未保存
 * 的改动」凭空亮起来(同 {@link mapKnob} 那条)。
 */
function mapCard(
	manifest: CardSkinManifest,
	kind: CardKind,
	fn: (card: Card) => Card,
): CardSkinManifest {
	const card = manifest.cards[kind];
	if (!card) return manifest;
	const next = fn(card);
	if (next === card) return manifest;
	return { ...manifest, cards: { ...manifest.cards, [kind]: next } };
}

/**
 * 换掉这张卡里的一个块。这张卡里没有这个块就原样返回,空操作同样不换引用
 * (理由见 {@link mapCard})。
 */
function mapBlock(
	manifest: CardSkinManifest,
	kind: CardKind,
	blockId: string,
	fn: (block: Block) => Block,
): CardSkinManifest {
	return mapCard(manifest, kind, (card) => {
		const at = card.blocks.findIndex((b) => b.id === blockId);
		const block = card.blocks[at];
		if (block === undefined) return card;
		const next = fn(block);
		if (next === block) return card;
		return { ...card, blocks: card.blocks.map((b, i) => (i === at ? next : b)) };
	});
}

/**
 * 改一个块的位置。`span` 会跟着起始列收 —— 把块往右拖到第 10 列时,原来跨 12 列的
 * `span` 必须缩到 3,否则清洗器那头直接判它越界,主人看到的是一句「保存失败」而不是
 * 「刚才那一下把它挤出去了」。
 */
export function setBlockGrid(
	manifest: CardSkinManifest,
	kind: CardKind,
	blockId: string,
	patch: Partial<Grid>,
): CardSkinManifest {
	return mapBlock(manifest, kind, blockId, (b) => {
		const merged = { ...b.grid, ...patch };
		// **列必须先夹,再拿夹过的列去算 `span` 的上界。** `gridLimits` 的 `span.max` 是
		// `12 - column + 1`,拿未夹的列去算,手输一个 13 就让上界变成 0、14 变成 -1 ——
		// 而 `clampInt` 在 `max < min` 时返回的是 **max**(先抬到 min 再压到 max),于是
		// 草稿里躺着 `span: 0`,列却已经被夹回 12。此后每次保存与预览都被装包门判越界
		// (schema 要求 `span ≥ 1`),而报错指着一个主人根本没碰过的字段。
		// `column` 那档的取值域与 column 自己无关,所以第一次调用拿它来夹是安全的。
		const column = clampInt(merged.column, gridLimits(merged).column.min, CARD_SKIN_LIMITS.columns);
		const lim = gridLimits({ ...merged, column });
		const grid: Grid = {
			row: clampInt(merged.row, lim.row.min, lim.row.max),
			column,
			span: clampInt(merged.span, lim.span.min, lim.span.max),
		};
		// `rowSpan` 缺省是 1,而「写一个 1 进去」与「不写」在出图上一样 —— 不写更干净,
		// 也让 diff 里少一行噪音。
		const rowSpan = clampInt(merged.rowSpan ?? 1, lim.rowSpan.min, lim.rowSpan.max);
		if (rowSpan > 1) grid.rowSpan = rowSpan;
		// 层次同理,而且多一条理由:**0 的语义是「没声明」**,而「没声明」是个有用的档 ——
		// 块 CSS 里手写的 `z-index` 一直放行,调回 0 就是把这件事交还给它;写一个 `z: 0`
		// 进去反而会由 inline 永久压住那条手写的路。
		const z = clampInt(merged.z ?? 0, lim.z.min, lim.z.max);
		if (z > 0) grid.z = z;
		return { ...b, grid };
	});
}

/** 一个块占的行区间与列区间(都是闭区间)。 */
function spanOf(grid: Grid): { r0: number; r1: number; c0: number; c1: number } {
	return {
		r0: grid.row,
		r1: grid.row + (grid.rowSpan ?? 1) - 1,
		c0: grid.column,
		c1: grid.column + grid.span - 1,
	};
}

/**
 * 两个格子**占着同一片地方**吗 —— 行与列两个区间都相交才算。
 *
 * 单独导出是因为**这条判据只准有一份**:画布拖拽那道闸(`canvas-drag.ts`)问的是
 * 「落到这儿会不会叠成第三层」,而 {@link overlappingBlocks} 问的是「现在谁跟谁叠着」。
 * 两处要是各写一份,拦住的和画出来的就会是两回事。
 */
export function gridsOverlap(a: Grid, b: Grid): boolean {
	const x = spanOf(a);
	const y = spanOf(b);
	return x.r0 <= y.r1 && y.r0 <= x.r1 && x.c0 <= y.c1 && y.c0 <= x.c1;
}

/**
 * 这个块和哪些块**占着同一片格子**(按块的先后回 id)。
 *
 * 判据是**行与列两个区间都相交** —— 同一行不同列是分栏,那正是决策 6 选网格换来的东西,
 * 不算叠。紧挨着(1–4 与 5–8)也不算:它们没有共用的列。
 *
 * ⚠️ **这不是错误检查。** 靠 `showIf` 互斥地占同一格是合法技巧(有视频画视频卡、有图廊画
 * 图廊,两个块摆同一处),而编辑器判不出运行时哪个为真。所以它只够说一句「你俩在同一片
 * 格子上」,不出警告、不拦保存 —— 2026-09-15 主人拍板「重叠是特性」,配套的是层次,不是闸。
 */
export function overlappingBlocks(card: Card | undefined, blockId: string): string[] {
	const me = card?.blocks.find((b) => b.id === blockId);
	if (!card || !me) return [];
	return card.blocks
		.filter((b) => b.id !== blockId && gridsOverlap(me.grid, b.grid))
		.map((b) => b.id);
}

/**
 * 画布**放下**一个块:改位置,顺手把它提到它压着的那些块之上。
 *
 * 与检查器那几个数字框(`setBlockGrid`)刻意**不是**同一个口。「把块拖到对方上面」这个
 * 动作本身就带着「我要它在上面」的意思,而叠放次序不在 `grid` 里 —— 没写层次时它是
 * **块在数组里的先后**。只改 `grid` 的话,拖上去的块照旧被对方盖住(2026-09-15 主人报的)。
 * 数字框反过来:那是精确编辑,不该悄悄改块的先后,要换层次有「层次」那个旋钮。
 *
 * 提法分两步,都只做最小的那一下:
 * - **层次只抬到与压着的那些块里最高的那个持平**,不凭空发明更高的一层 —— 于是永远撞
 *   不到上限,也不会把一个没声明过层次的块推到别处去(谁都没写就一个字节都不写)。
 * - **排到最后一个相交块之后**,不是甩到数组末尾:皮肤包是要被人读、被人 diff 的。
 */
export function dropBlockGrid(
	manifest: CardSkinManifest,
	kind: CardKind,
	blockId: string,
	patch: Partial<Grid>,
): CardSkinManifest {
	const moved = setBlockGrid(manifest, kind, blockId, patch);
	const card = moved.cards[kind];
	if (!card) return moved;
	const under = new Set(overlappingBlocks(card, blockId));
	if (under.size === 0) return moved;
	const me = card.blocks.find((b) => b.id === blockId);
	if (!me) return moved;

	const top = card.blocks.reduce((m, b) => (under.has(b.id) ? Math.max(m, b.grid.z ?? 0) : m), 0);
	const z = Math.max(me.grid.z ?? 0, top);
	const raised = z > 0 ? { ...me, grid: { ...me.grid, z } } : me;

	const rest = card.blocks.filter((b) => b.id !== blockId);
	const last = rest.reduce((m, b, i) => (under.has(b.id) ? i : m), -1);
	const blocks = [...rest.slice(0, last + 1), raised, ...rest.slice(last + 1)];
	return { ...moved, cards: { ...moved.cards, [kind]: { ...card, blocks } } };
}

/**
 * 叠放的**方向** —— 与这个块占着同一片格子的块里,谁压在它上面、它又压着谁。
 *
 * 排序规矩**必须与渲染器一模一样**(`render-skin` 的 `gridStyle`):写了层次的按层次,
 * 没写就交还给数组先后(后来者在上,CSS 的老规矩)。两边对不上的话,画布画出来的深浅
 * 与出图正好相反 —— 那比不画还坏。
 *
 * 「没写层次」不是「第 0 层」:0 的语义是没声明。所以这里不给缺省值凑数,而是把
 * 「有没有写」并进同一把尺子 —— 写了的按数比,没写的一律退到数组先后那一档。
 */
export function stackingOf(
	card: Card | undefined,
	blockId: string,
): { above: string[]; below: string[] } {
	const above: string[] = [];
	const below: string[] = [];
	const me = card?.blocks.findIndex((b) => b.id === blockId) ?? -1;
	if (!card || me < 0) return { above, below };
	const mine = card.blocks[me];
	for (const id of overlappingBlocks(card, blockId)) {
		const i = card.blocks.findIndex((b) => b.id === id);
		const other = card.blocks[i];
		const dz = (other.grid.z ?? 0) - (mine.grid.z ?? 0);
		(dz > 0 || (dz === 0 && i > me) ? above : below).push(id);
	}
	return { above, below };
}

/** 这张卡还加得下块吗。皮肤没定义这种卡(`undefined`)与块数到顶都算加不下。 */
/**
 * 这块在这一场露不露面(ADR-0014 决策 10 的 2026-09-19 🔗)。**由目录说了算**:内置块标了
 * `scenes` 就只属于那几场,没标 = 共有块、每一场都有;自定义块永远共有。皮肤格式里没有任何
 * 场景名单 —— 场景只决定画布上露不露它,块的位置只有一份。
 */
export function blockInScene(kind: CardKind, block: Block, scene: string): boolean {
	if (block.kind !== "builtin") return true;
	const scenes = CARD_SKIN_BUILTIN_BLOCKS[kind][block.builtin]?.scenes;
	return scenes === undefined || scenes.includes(scene);
}

export function canAddBlock(card: Card | undefined): boolean {
	return card !== undefined && card.blocks.length < CARD_SKIN_LIMITS.maxBlocks;
}

/**
 * 往卡里添一个内置块:落在**最后一行的下一行、整宽 12 列**。
 *
 * 这个落点是唯一不会与既有块打架的起手式 —— 往中间塞要么盖住别人、要么得把后面整体
 * 挪一行,而「先落在最底下、再拖到想要的位置」是所有版式工具的通用手势。画布上那条
 * 「空行」画的就是它。
 *
 * 回 `null` 的两种情形:这套皮肤没定义这种卡、块数到顶。**新 id 与新清单一起回** ——
 * 调用方要拿它立刻选中新块,让它自己再算一次就有算出第二个答案的机会。
 */
export function addBlock(
	manifest: CardSkinManifest,
	kind: CardKind,
	builtin: string,
): AddedBlock | null {
	return appendBlock(manifest, kind, builtin, (id, grid) => ({
		id,
		kind: "builtin",
		builtin,
		grid,
	}));
}

/**
 * 添一个**自定义块** —— 里面的 HTML 由作者自己写(受限子集,清洗在 server)。
 *
 * 起手那段 HTML 刻意不带占位符:占位符是**按卡种**承诺的,写死一个 `{creator.name}` 在榜单卡
 * 里就是一条「契约里没有这个字段」的装包错误,而块刚建出来就红着,人会以为是自己点坏了。
 */
export function addCustomBlock(manifest: CardSkinManifest, kind: CardKind): AddedBlock | null {
	return appendBlock(manifest, kind, "custom", (id, grid) => ({
		id,
		kind: "custom",
		html: i18n.t("skinUi.skin-draft-ops.1"),
		grid,
	}));
}

/** 新块落在**最后一行的下一行、整宽**,理由见 {@link addBlock}。 */
function appendBlock(
	manifest: CardSkinManifest,
	kind: CardKind,
	idBase: string,
	make: (id: string, grid: Grid) => unknown,
): AddedBlock | null {
	const card = manifest.cards[kind];
	if (!card || !canAddBlock(card)) return null;
	const blockId = nextBlockId(card, idBase);
	const lastRow = card.blocks.reduce(
		(m, b) => Math.max(m, b.grid.row + (b.grid.rowSpan ?? 1) - 1),
		0,
	);
	const block = make(blockId, {
		row: lastRow + 1,
		column: 1,
		span: CARD_SKIN_LIMITS.columns,
	}) as Block;
	return {
		manifest: mapCard(manifest, kind, (c) => ({ ...c, blocks: [...c.blocks, block] })),
		blockId,
	};
}

/**
 * 取一个**没被占着**的名字:没人用就用 `base`,占了就一路试 `base-2` / `base-3`。
 *
 * 块 id、旋钮 key、下拉候选的值三处共用这一份 —— 三者写进去的都是 schema 有形状要求的
 * 字段,撞名在装包门那头一律判「重复」,而从前三份各写各的、边界还各不相同。
 *
 * `maxLen` 是**连后缀在内**的上限(只有块 id 有:`^[a-z][a-z0-9-]{0,31}$`),截的是前半截
 * 而不是后缀 —— 把 `-2` 截掉就白让了。洗非法字符那一步留在调用方(那条规矩也只有块 id 有)。
 * 候选是无穷的,所以一定挑得出一个。
 */
function uniqueName(base: string, taken: ReadonlySet<string>, maxLen?: number): string {
	if (!taken.has(base)) return base;
	for (let n = 2; ; n += 1) {
		const suffix = `-${n}`;
		const head = maxLen === undefined ? base : base.slice(0, maxLen - suffix.length);
		const next = `${head}${suffix}`;
		if (!taken.has(next)) return next;
	}
}

/**
 * 给新块起一个这张卡里没人用的 id。
 *
 * 内置块名不全合规(2026-09-18 起有驼峰的 `shareCount` 这类),而 id 是**存进皮肤包**的
 * 东西,门在 schema 那头(`^[a-z][a-z0-9-]{0,31}$`)—— 所以这里先洗一遍,不靠目录里的
 * 名字恰好都是小写。让开撞名那半归 {@link uniqueName}。
 */
function nextBlockId(card: Card, base: string): string {
	const clean =
		base
			.toLowerCase()
			.replace(/[^a-z0-9-]/g, "-")
			.replace(/^[^a-z]+/, "")
			.slice(0, 32) || "block";
	return uniqueName(clean, new Set(card.blocks.map((b) => b.id)), 32);
}

/**
 * 从卡里删掉一个块。**不回收行号** —— 删掉中间那行后把后面整体上移,会把主人手摆好的
 * 位置全冲掉;空出来的行在出图时高度是 0,留着不碍事。
 */
export function removeBlock(
	manifest: CardSkinManifest,
	kind: CardKind,
	blockId: string,
): CardSkinManifest {
	return mapCard(manifest, kind, (card) =>
		card.blocks.some((b) => b.id === blockId)
			? { ...card, blocks: card.blocks.filter((b) => b.id !== blockId) }
			: card,
	);
}

/**
 * 改卡片外框的几个数。`gap` 写 0 **把键删掉** —— 出图时 `gap?.row ?? 0`,0 与不写同义,
 * 留一个 0 在清单里只是 diff 里的噪音(同 `rowSpan` 为 1 时的处理)。 出血同一条规矩:写 0
 * 就整份删掉。
 */
export function setFrame(
	manifest: CardSkinManifest,
	kind: CardKind,
	patch: {
		width?: number;
		gapRow?: number;
		gapColumn?: number;
		bleedSize?: number;
		bleedColor?: string;
	},
): CardSkinManifest {
	return mapCard(manifest, kind, (card) => {
		const L = CARD_SKIN_LIMITS;
		const next: Card = { ...card };
		if (patch.width !== undefined) next.width = clampInt(patch.width, L.width.min, L.width.max);
		if (patch.gapRow !== undefined || patch.gapColumn !== undefined) {
			const row = clampInt(patch.gapRow ?? card.gap?.row ?? 0, L.gap.min, L.gap.max);
			const column = clampInt(patch.gapColumn ?? card.gap?.column ?? 0, L.gap.min, L.gap.max);
			const gap: NonNullable<Card["gap"]> = {};
			if (row > 0) gap.row = row;
			if (column > 0) gap.column = column;
			if (Object.keys(gap).length > 0) next.gap = gap;
			else delete next.gap;
		}
		if (patch.bleedSize !== undefined || patch.bleedColor !== undefined) {
			const size = clampInt(patch.bleedSize ?? card.bleed?.size ?? 0, L.bleed.min, L.bleed.max);
			// 单改色而这张卡还没有出血:什么都不做。凭空造一圈出来不是主人按那个色块的意思。
			if (size > 0) {
				next.bleed = {
					size,
					// schema 里 size 与 color 是一套,给了宽度就得连色一起落。出厂黑是**刻意挑
					// 一个一眼就看得见的** —— 预览是实时的,色不对当场能改;挑白的话与那个
					// 「卡外一圈白边」的老毛病长得一模一样,反而会被当成 bug。
					color: patch.bleedColor ?? card.bleed?.color ?? "#000000",
				};
			} else delete next.bleed;
		}
		return next;
	});
}

/**
 * 这张卡 12 列各自多宽 —— 没写 `columns` 就是 12 等分。编辑器照它画那 12 行控件,
 * 「没写」与「写了 12 个 fr:1」在出图上本来就是同一件事。
 */
export function columnsOf(card: Card | undefined): CardSkinColumn[] {
	const fallback = Array.from({ length: CARD_SKIN_LIMITS.columns }, () => ({ fr: 1 }));
	return card?.columns ? [...card.columns] : fallback;
}

/**
 * 改 12 列的宽度。传 `undefined` 把整份 `columns` 删掉(回到 12 等分)。
 *
 * 长度**在这里补齐到恰好 12**:装包门只收 12 项,而少一项的症状是保存时一句
 * 「columns 必须恰好 12 项」—— 面板上根本看不出是哪一步弄丢的。
 */
export function setColumns(
	manifest: CardSkinManifest,
	kind: CardKind,
	columns: CardSkinColumn[] | undefined,
): CardSkinManifest {
	return mapCard(manifest, kind, (card) => {
		const next: Card = { ...card };
		if (columns === undefined) delete next.columns;
		else {
			next.columns = Array.from({ length: CARD_SKIN_LIMITS.columns }, (_, i) =>
				normalizeColumn(columns[i] ?? { fr: 1 }),
			);
		}
		return next;
	});
}

/** 一列的宽度夹回门里。`px` 收两位小数 —— 175 / 4 = 43.75 是上舰卡徽章的真实数字。 */
function normalizeColumn(c: CardSkinColumn): CardSkinColumn {
	if ("px" in c) {
		const px = Math.min(CARD_SKIN_LIMITS.width.max, Math.max(1, c.px));
		return { px: Number.isFinite(px) ? Math.round(px * 100) / 100 : 1 };
	}
	return { fr: clampInt(c.fr, 1, CARD_SKIN_LIMITS.columns) };
}

/**
 * 改一个块的 CSS。**只剩空白就把键删掉** —— 装包门那头洗空的 CSS 也是当「没写」处理
 * (不留空串字段),草稿这边留个空串,存一趟回来键就没了,脏标当场又亮起来。
 */
export function setBlockCss(
	manifest: CardSkinManifest,
	kind: CardKind,
	blockId: string,
	css: string,
): CardSkinManifest {
	return mapBlock(manifest, kind, blockId, (b) => {
		const next = { ...b };
		if (css.trim() === "") delete next.css;
		else next.css = css;
		return next;
	});
}

/** 改卡片外框的 CSS(根块两层)。空白同样删键,理由见 {@link setBlockCss}。 */
export function setFrameCss(
	manifest: CardSkinManifest,
	kind: CardKind,
	css: string,
): CardSkinManifest {
	return mapCard(manifest, kind, (card) => {
		const next: Card = { ...card };
		if (css.trim() === "") delete next.css;
		else next.css = css;
		return next;
	});
}

/**
 * 改一个块的 `showIf`(字段为真才画)。`undefined` = 总是显示,把键删掉 —— 空串在装包门
 * 那头过不了字段路径的形状。
 */
export function setBlockShowIf(
	manifest: CardSkinManifest,
	kind: CardKind,
	blockId: string,
	showIf: string | undefined,
): CardSkinManifest {
	return mapBlock(manifest, kind, blockId, (b) => {
		const next = { ...b };
		if (showIf === undefined || showIf === "") delete next.showIf;
		else next.showIf = showIf;
		return next;
	});
}

/**
 * 改一个**自定义块**的 HTML。内置块没有 html 可改(内容是模板里那一段),原样返回。
 *
 * 空串照写不误:装包门那头会判「清洗后这个块什么都不剩」,而检查器在框底下就先说了这句
 * —— 边删边改的中途状态不该被控件自己拦掉。
 */
export function setBlockHtml(
	manifest: CardSkinManifest,
	kind: CardKind,
	blockId: string,
	html: string,
): CardSkinManifest {
	return mapBlock(manifest, kind, blockId, (b) => (b.kind === "custom" ? { ...b, html } : b));
}

/**
 * 接管一种卡:把出厂默认那张**整份抄进来**,作者在它的基础上改。
 *
 * 抄的必须是深拷贝 —— 源是 react-query 缓存里出厂皮肤的那一份,共用同一批块对象的话,
 * 在这套皮肤里挪一格会顺手改掉缓存里的出厂皮肤(下一次接管抄到的就是改过的)。
 *
 * 已经定义了这种卡就不动它:接管只对空着的卡种开口,覆盖是另一件事(那是「恢复出厂」)。
 */
export function adoptCard(
	manifest: CardSkinManifest,
	kind: CardKind,
	source: Card,
): CardSkinManifest {
	if (manifest.cards[kind]) return manifest;
	const copy = structuredClone(source);
	if (manifest.schemaVersion === 2) delete copy.groups;
	return {
		...manifest,
		cards: { ...manifest.cards, [kind]: copy },
	};
}

/** 交还一种卡:整张从清单里删掉,出图时它跟着出厂默认走。 */
export function dropCard(manifest: CardSkinManifest, kind: CardKind): CardSkinManifest {
	if (!manifest.cards[kind]) return manifest;
	const cards = { ...manifest.cards };
	delete cards[kind];
	return { ...manifest, cards };
}

/** 皮肤级元信息的补丁。没给的键不动 —— 三个框各自独立地改。 */
export type SkinMetaPatch = { name?: string; author?: string; description?: string };

/**
 * 改皮肤的名字 / 作者 / 说明。
 *
 * 作者与说明是可选的,**留空删键**(理由同 {@link setBlockCss}:存个空串,皮肤库那行
 * 就画出一个空作者,看着像坏了)。名字不一样 —— 它是必填的,但空的照样落进草稿:在这儿
 * 偷偷保留旧名的话,主人看到的是一个「怎么删都弹回去」的框。拦在 {@link skinMetaError}。
 */
export function setSkinMeta(manifest: CardSkinManifest, patch: SkinMetaPatch): CardSkinManifest {
	const next: CardSkinManifest = { ...manifest };
	if (patch.name !== undefined) next.name = patch.name;
	for (const key of ["author", "description"] as const) {
		const v = patch[key];
		if (v === undefined) continue;
		if (v.trim() === "") delete next[key];
		else next[key] = v;
	}
	return next;
}

/**
 * 这份草稿存不存得下去 —— 保存钮照它变灰。回 `null` = 没问题。
 *
 * 不让主人按下去吃一个 400:装包门那头只回一句「name: 太短」,而皮肤里带名字的东西有
 * 好几样(块有 id、字体有 family),主人根本不知道说的是哪一个。
 */
export function skinMetaError(manifest: CardSkinManifest): string | null {
	const L = CARD_SKIN_LIMITS;
	if (manifest.name.trim().length < L.name.min) return i18n.t("skinUi.skin-draft-ops.2");
	// 三个框都**不设 `maxLength`**:截断等于悄悄吞掉按键(同 `clampInt` 那条「夹不是拒」
	// 的反面 —— 那边夹的是数,这边吞的是字)。敲得进去,存不下去当场说。
	const over: Array<[string, string, number]> = [
		[i18n.t("skinUi.skin-draft-ops.3"), manifest.name, L.name.max],
		[i18n.t("skinUi.skin-draft-ops.4"), manifest.author ?? "", L.author.max],
		[i18n.t("skinUi.skin-draft-ops.5"), manifest.description ?? "", L.description.max],
	];
	for (const [label, value, max] of over) {
		if (value.length > max)
			return i18n.t("skinUi.skin-draft-ops.6", {
				value0: label,
				count: max,
				value2: value.length,
			});
	}
	return null;
}

// ---- 旋钮声明 ---------------------------------------------------------------
//
// 皮肤声明几枚旋钮,卡片页那个旋钮区就照声明画几个控件(ADR-0014 决策 16)。编辑器从前
// 一枚都编不了 —— 自制皮肤的旋钮区于是永远是空的,只有出厂那套有。

/** 加完一枚旋钮:新清单 + 新旋钮的 key(调用方要拿它立刻选中)。 */
type AddedKnob = { manifest: CardSkinManifest; key: string };

type Knob = CardSkinKnob;
type KnobType = Knob["type"];

// 清单只保存 CSS key。编辑行另有稳定的编号，改名和删除相邻行时都沿用它。
const knobRowIds = new WeakMap<Knob, number>();
let nextKnobRowId = 0;

export function knobRowId(knob: Knob): number {
	const id = knobRowIds.get(knob);
	if (id !== undefined) return id;
	const newId = nextKnobRowId++;
	knobRowIds.set(knob, newId);
	return newId;
}

/** 编辑中的行用编号定位；已知名称唯一的清单也可按 CSS key 操作。 */
type KnobTarget = number | string;

function knobIndex(knobs: Knob[], target: KnobTarget): number {
	return typeof target === "number"
		? knobs.findIndex((knob) => knobRowIds.get(knob) === target)
		: knobs.findIndex((knob) => knob.key === target);
}

/**
 * 各档的**出厂形状**。改档时整份换成这里的 —— 只改 `type` 不换值的话,
 * 「颜色 → 数值」留下的 `default: "#e0c3fc"` 当场违约,而主人只看见保存失败。
 *
 * `image` 连 `default` 都没有(图是主人自己的东西,皮肤起不出默认值),而清单是 `strict`
 * 的:多带一个键就整份拒收。
 */
function knobShapes(): {
	[T in KnobType]: Omit<Extract<Knob, { type: T }>, "key" | "label" | "type">;
} {
	return {
		color: { default: "#ffffff" },
		number: { default: 0, min: 0, max: 100 },
		select: {
			default: "none",
			options: [
				{
					value: "none",
					label: i18n.t("skinUi.skin-draft-ops.7"),
				},
			],
		},
		switch: { default: false, on: "block", off: "none" },
		font: { default: "" },
		image: {},
	};
}

const knobsOf = (manifest: CardSkinManifest): Knob[] => manifest.knobs ?? [];

/** 回一份换了旋钮表的清单。空表**删键** —— 清单里留个空数组只是噪音。 */
function withKnobs(manifest: CardSkinManifest, knobs: Knob[]): CardSkinManifest {
	const next: CardSkinManifest = { ...manifest };
	if (knobs.length === 0) delete next.knobs;
	else next.knobs = knobs;
	return next;
}

/** 加一枚颜色旋钮(六档里最常用的那个起手)。加满 {@link CARD_SKIN_KNOB_LIMITS.maxKnobs} 回 `null`。 */
export function addKnob(manifest: CardSkinManifest): AddedKnob | null {
	const knobs = knobsOf(manifest);
	if (knobs.length >= CARD_SKIN_KNOB_LIMITS.maxKnobs) return null;
	// 撞了不让开的话,两枚同 key 的旋钮注的是同一个变量,装包门直接判重复。
	const key = uniqueName("knob", new Set(knobs.map((k) => k.key)));
	return {
		manifest: withKnobs(manifest, [
			...knobs,
			{ key, label: i18n.t("skinUi.skin-draft-ops.8"), type: "color", ...knobShapes().color },
		]),
		key,
	};
}

export function removeKnob(manifest: CardSkinManifest, target: KnobTarget): CardSkinManifest {
	const knobs = knobsOf(manifest);
	const at = knobIndex(knobs, target);
	if (at === -1) return manifest;
	return withKnobs(
		manifest,
		knobs.filter((_, i) => i !== at),
	);
}

/** 改一枚旋钮的 key / 人话名。都**照敲的存**,合不合法交给 {@link knobsError} 当场说。 */
export function setKnobDecl(
	manifest: CardSkinManifest,
	target: KnobTarget,
	patch: { key?: string; label?: string },
): CardSkinManifest {
	return mapKnob(manifest, target, (k) => ({
		...k,
		...(patch.key !== undefined ? { key: patch.key } : {}),
		...(patch.label !== undefined ? { label: patch.label } : {}),
	}));
}

/** 改档。key 与人话名留着,其余整份换成那一档的出厂形状(理由见 {@link knobShapes})。 */
export function setKnobType(
	manifest: CardSkinManifest,
	target: KnobTarget,
	type: KnobType,
): CardSkinManifest {
	return mapKnob(manifest, target, (k) =>
		k.type === type
			? k
			: ({ key: k.key, label: k.label, type, ...knobShapes()[type] } as unknown as Knob),
	);
}

/** 改起手位置。各档的 `default` 类型不同(颜色是 hex、数值是数、开关是布尔)。 */
export function setKnobDefault(
	manifest: CardSkinManifest,
	target: KnobTarget,
	value: string | number | boolean,
): CardSkinManifest {
	return mapKnob(manifest, target, (k) =>
		k.type === "image" ? k : ({ ...k, default: value } as unknown as Knob),
	);
}

/**
 * 换掉其中一枚。**空操作原样返回** —— 回一份内容相同的新清单的话,脏标只看引用,
 * 主人会看到「有未保存的改动」凭空亮起来(比如点了最后一个候选的删除钮,而那一下按设计
 * 什么都没发生)。
 */
function mapKnob(
	manifest: CardSkinManifest,
	target: KnobTarget,
	fn: (knob: Knob) => Knob,
): CardSkinManifest {
	const knobs = knobsOf(manifest);
	const at = knobIndex(knobs, target);
	const current = knobs[at];
	if (!current) return manifest;
	const next = fn(current);
	if (next === current) return manifest;
	knobRowIds.set(next, knobRowId(current));
	return withKnobs(
		manifest,
		knobs.map((k, i) => (i === at ? next : k)),
	);
}

/**
 * 这套旋钮声明存不存得下去。装包门那头回的是 `knobs[3]: 旋钮 key「accent」重复` ——
 * 那个 3 对不上界面上第几行(主人得自己数),而且要按保存才看得见。这里提前说人话。
 */
export function knobsError(manifest: CardSkinManifest): string | null {
	const seen = new Set<string>();
	for (const knob of knobsOf(manifest)) {
		if (!CARD_SKIN_KNOB_KEY_RE.test(knob.key) || knob.key.length > CARD_SKIN_KNOB_LIMITS.key.max) {
			return i18n.t("skinUi.skin-draft-ops.9", { value0: knob.key });
		}
		if (seen.has(knob.key)) return i18n.t("skinUi.skin-draft-ops.10", { value0: knob.key });
		seen.add(knob.key);
		if (knob.label.trim() === "") return i18n.t("skinUi.skin-draft-ops.11", { value0: knob.key });
		if (knob.label.length > CARD_SKIN_KNOB_LIMITS.label.max) {
			return i18n.t("skinUi.skin-draft-ops.12", {
				value0: knob.key,
				count: CARD_SKIN_KNOB_LIMITS.label.max,
			});
		}
		const shape = knobShapeError(knob);
		if (shape !== null)
			return i18n.t("skinUi.skin-draft-ops.13", { value0: knob.label || knob.key, value1: shape });
	}
	return null;
}

/**
 * 各档自己那几项的规矩。**起手位置越界不偷偷夹回来** —— 那是主人自己摆的位置,改窄取值域
 * 顺手把它冲掉,他不会知道;当场说,他改哪一头由他定。
 */
function knobShapeError(knob: Knob): string | null {
	switch (knob.type) {
		case "number": {
			if (knob.min > knob.max)
				return i18n.t("skinUi.skin-draft-ops.14", { value0: knob.min, value1: knob.max });
			if (knob.default < knob.min || knob.default > knob.max) {
				return i18n.t("skinUi.skin-draft-ops.15", {
					value0: knob.default,
					value1: knob.min,
					value2: knob.max,
				});
			}
			return null;
		}
		case "select": {
			if (knob.options.length === 0) return i18n.t("skinUi.skin-draft-ops.16");
			if (knob.options.length > CARD_SKIN_KNOB_LIMITS.maxOptions) {
				return i18n.t("skinUi.skin-draft-ops.17", { count: CARD_SKIN_KNOB_LIMITS.maxOptions });
			}
			for (const o of knob.options) {
				const bad = knobLiteralError(o.value);
				if (bad !== null)
					return i18n.t("skinUi.skin-draft-ops.18", { value0: o.value, value1: bad });
				if (o.label.trim() === "") return i18n.t("skinUi.skin-draft-ops.19");
			}
			if (!knob.options.some((o) => o.value === knob.default)) {
				return i18n.t("skinUi.skin-draft-ops.20", { value0: knob.default });
			}
			return null;
		}
		case "switch": {
			for (const [side, value] of [
				[i18n.t("skinUi.skin-draft-ops.21"), knob.on],
				[i18n.t("skinUi.skin-draft-ops.22"), knob.off],
			] as const) {
				const bad = knobLiteralError(value);
				if (bad !== null) return i18n.t("skinUi.skin-draft-ops.23", { value0: side, value1: bad });
			}
			return null;
		}
		default:
			return null;
	}
}

/**
 * 候选 / 开关两端那种**注进 CSS 的字面量**。值最后落成 `--bn-knob-x:<值>`,一个 `;` 就是
 * 一条凭空多出来的声明、一个 `}` 就是提前收尾 —— 与契约那头同一张字符表(装包门会再判一次,
 * 这里只是提前把话说明白)。
 */
function knobLiteralError(value: string): string | null {
	if (value.length === 0) return i18n.t("skinUi.skin-draft-ops.24");
	if (value.length > CARD_SKIN_KNOB_LIMITS.value.max) {
		return i18n.t("skinUi.skin-draft-ops.25", { count: CARD_SKIN_KNOB_LIMITS.value.max });
	}
	const bad = [...`;{}:"'\\`].find((c) => value.includes(c));
	return bad === undefined ? null : i18n.t("skinUi.skin-draft-ops.26", { value0: bad });
}

/** 数值旋钮的取值域与单位。`step: 0` / `unit: ""` = 删键(两项都是 optional)。 */
export function setKnobNumber(
	manifest: CardSkinManifest,
	target: KnobTarget,
	patch: { min?: number; max?: number; step?: number; unit?: string },
): CardSkinManifest {
	return mapKnob(manifest, target, (k) => {
		if (k.type !== "number") return k;
		const next = { ...k };
		if (patch.min !== undefined) next.min = patch.min;
		if (patch.max !== undefined) next.max = patch.max;
		if (patch.step !== undefined) {
			if (patch.step > 0) next.step = patch.step;
			else delete next.step;
		}
		if (patch.unit !== undefined) {
			const unit = CARD_SKIN_KNOB_UNITS.find((u) => u === patch.unit);
			if (unit) next.unit = unit;
			else delete next.unit;
		}
		return next;
	});
}

/** 开关两端各自注进 CSS 的字面量(如 `block` / `none`)。 */
export function setKnobSwitch(
	manifest: CardSkinManifest,
	target: KnobTarget,
	patch: { on?: string; off?: string },
): CardSkinManifest {
	return mapKnob(manifest, target, (k) =>
		k.type === "switch"
			? {
					...k,
					...(patch.on !== undefined ? { on: patch.on } : {}),
					...(patch.off !== undefined ? { off: patch.off } : {}),
				}
			: k,
	);
}

type KnobOption = Extract<Knob, { type: "select" }>["options"][number];

/** 加一个候选。加满 {@link CARD_SKIN_KNOB_LIMITS.maxOptions} 原样返回。 */
export function addKnobOption(manifest: CardSkinManifest, target: KnobTarget): CardSkinManifest {
	return mapKnob(manifest, target, (k) => {
		if (k.type !== "select" || k.options.length >= CARD_SKIN_KNOB_LIMITS.maxOptions) return k;
		// 候选的值也得让开:两个同值的候选在装包门那里同样判重复。
		const value = uniqueName("option", new Set(k.options.map((o) => o.value)));
		return {
			...k,
			options: [
				...k.options,
				{ value, label: i18n.t("skinUi.skin-draft-ops.27", { value0: k.options.length + 1 }) },
			],
		};
	});
}

export function setKnobOption(
	manifest: CardSkinManifest,
	target: KnobTarget,
	index: number,
	patch: Partial<KnobOption>,
): CardSkinManifest {
	return mapKnob(manifest, target, (k) =>
		k.type !== "select" || k.options[index] === undefined
			? k
			: { ...k, options: k.options.map((o, i) => (i === index ? { ...o, ...patch } : o)) },
	);
}

/**
 * 删一个候选。**最后一个删不掉** —— 空候选表存不下去(装包门:「下拉至少要有一个候选」),
 * 让它删成空的话,主人看到的是保存时一句莫名其妙的报错。
 */
export function removeKnobOption(
	manifest: CardSkinManifest,
	target: KnobTarget,
	index: number,
): CardSkinManifest {
	return mapKnob(manifest, target, (k) =>
		k.type !== "select" || k.options.length <= 1 || k.options[index] === undefined
			? k
			: { ...k, options: k.options.filter((_, i) => i !== index) },
	);
}

// ---- 皮肤自带字体 -----------------------------------------------------------
//
// 清单里的 `asset:assets/<文件>` 只能指**包内**文件 —— 所以自带字体的前提是先把文件传进
// 这套皮肤(`POST /api/cards/skins/:id/assets`)。指到主人自己的字体库是不行的:导出的 zip
// 里没有那份文件,别人装上就是回落字体。

type Font = NonNullable<CardSkinManifest["fonts"]>[number];

const fontsOf = (manifest: CardSkinManifest): Font[] => manifest.fonts ?? [];

/** 回一份换了字体表的清单。空表**删键**,同 {@link setSkinMeta} 那几项。 */
function withFonts(manifest: CardSkinManifest, fonts: Font[]): CardSkinManifest {
	const next: CardSkinManifest = { ...manifest };
	if (fonts.length === 0) delete next.fonts;
	else next.fonts = fonts;
	return next;
}

/** 起一行空的。装满 {@link CARD_SKIN_LIMITS.maxFonts} 回原件(空操作不换引用)。 */
export function addFont(manifest: CardSkinManifest): CardSkinManifest {
	const fonts = fontsOf(manifest);
	if (fonts.length >= CARD_SKIN_LIMITS.maxFonts) return manifest;
	return withFonts(manifest, [...fonts, { family: "", asset: "" } as Font]);
}

export function removeFont(manifest: CardSkinManifest, index: number): CardSkinManifest {
	const fonts = fontsOf(manifest);
	if (fonts[index] === undefined) return manifest;
	return withFonts(
		manifest,
		fonts.filter((_, i) => i !== index),
	);
}

export function setFont(
	manifest: CardSkinManifest,
	index: number,
	patch: { family?: string; asset?: string },
): CardSkinManifest {
	const fonts = fontsOf(manifest);
	if (fonts[index] === undefined) return manifest;
	return withFonts(
		manifest,
		fonts.map((f, i) => (i === index ? ({ ...f, ...patch } as Font) : f)),
	);
}

/**
 * 字体表存不存得下去。装包门那头回的是 `fonts[1]「」: 指了「…」,但包里没有这份资产` ——
 * 这里提前说人话,而且**指到还没传上去的文件**是最常见的那一种(先写 family、忘了传文件)。
 */
export function fontsError(manifest: CardSkinManifest, assets: readonly string[]): string | null {
	const families = new Set<string>();
	for (const f of fontsOf(manifest)) {
		if (f.family.trim() === "") return i18n.t("skinUi.skin-draft-ops.28");
		if (families.has(f.family)) return i18n.t("skinUi.skin-draft-ops.29", { value0: f.family });
		families.add(f.family);
		if (f.asset === "") return i18n.t("skinUi.skin-draft-ops.30", { value0: f.family });
		const name = f.asset.replace(/^asset:/, "");
		if (!assets.includes(name)) {
			return i18n.t("skinUi.skin-draft-ops.31", { value0: f.family, value1: name });
		}
	}
	return null;
}
