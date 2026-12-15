/** 编辑器只修改指定内容，并保留已有布局。 */
import type { CardSkinManifest } from "@bilibili-notify/contract";
import { DEFAULT_CARD_SKIN } from "@bilibili-notify/internal";
import { CARD_SKIN_KNOB_LIMITS, CARD_SKIN_LIMITS } from "@bilibili-notify/internal/card-skin";
import { beforeEach, describe, expect, it } from "vite-plus/test";
import { i18n } from "../../../i18n";
import {
	addBlock,
	addCustomBlock,
	addFont,
	addKnob,
	addKnobOption,
	adoptCard,
	blockOf,
	canAddBlock,
	cardOf,
	clampInt,
	dropCard,
	fontsError,
	knobsError,
	removeBlock,
	removeFont,
	removeKnob,
	removeKnobOption,
	setBlockCss,
	setBlockHtml,
	setBlockShowIf,
	setFont,
	setFrame,
	setFrameCss,
	setKnobDecl,
	setKnobDefault,
	setKnobNumber,
	setKnobOption,
	setKnobSwitch,
	setKnobType,
	setSkinMeta,
	skinMetaError,
} from "../skin-draft-ops";

beforeEach(() => i18n.set({ locale: "zh-CN", voice: "plain" }));

describe("localized draft seeds", () => {
	it.each([
		["en", "<div>New custom block</div>", "New control", "Option one", "Option 2"],
		["ja", "<div>新しいカスタムブロック</div>", "新しい調整項目", "選択肢1", "選択肢2"],
		["zh-TW", "<div>新的自訂區塊</div>", "新增調整項目", "選項一", "選項 2"],
	] as const)(
		"%s seeds new content in the current language without relabeling earlier drafts",
		(locale, html, label, first, second) => {
			const old = addKnob(manifest());
			if (!old) throw new Error("control was not added");
			const previous = setKnobType(old.manifest, old.key, "select");
			i18n.set({ locale, voice: "plain" });
			const custom = addCustomBlock(manifest(), "live");
			expect(custom).not.toBeNull();
			expect(custom?.manifest.cards.live?.blocks.at(-1)).toMatchObject({ kind: "custom", html });
			const added = addKnob(manifest());
			if (!added) throw new Error("control was not added");
			expect(added.manifest.knobs?.[0].label).toBe(label);
			const selected = setKnobType(added.manifest, added.key, "select");
			const withOption = addKnobOption(selected, added.key);
			expect(withOption.knobs?.[0]).toMatchObject({
				options: [
					{ value: "none", label: first },
					{ value: "option", label: second },
				],
			});
			expect(previous.knobs?.[0]).toMatchObject({
				label: "新旋钮",
				options: [{ value: "none", label: "候选一" }],
			});
			i18n.set({ locale: "zh-CN", voice: "plain" });
			expect(withOption.knobs?.[0]).toMatchObject({
				label,
				options: [
					{ value: "none", label: first },
					{ value: "option", label: second },
				],
			});
			expect(selected.knobs?.[0]).toMatchObject({ options: [{ value: "none", label: first }] });
		},
	);
});

const manifest = (): CardSkinManifest =>
	({
		schemaVersion: 2,
		name: "测试皮肤",
		cards: {
			live: {
				width: 600,
				css: "",
				blocks: [
					{ id: "cover", kind: "builtin", builtin: "cover", grid: { row: 1, column: 1, span: 12 } },
					{ id: "title", kind: "builtin", builtin: "title", grid: { row: 2, column: 1, span: 6 } },
				],
			},
		},
	}) as unknown as CardSkinManifest;

/**
 * ⚠️ 形状**从真类型取**,别在这儿手抄一份 —— 抄的那份不会跟着 schema 走,给 grid 加一个
 * 字段(2026-09-15 的层次 `z`)就会在这儿冒出一串「属性不存在」,而产物其实是新的。
 */
type BlockGrid = NonNullable<ReturnType<typeof blockOf>>["grid"];

const gridOf = (m: CardSkinManifest, id: string) =>
	blockOf(cardOf(m, "live"), id)?.grid as BlockGrid;

describe("clampInt", () => {
	it("越界夹回边界,不是拒", () => {
		expect(clampInt(0, 1, 12)).toBe(1);
		expect(clampInt(99, 1, 12)).toBe(12);
		expect(clampInt(5, 1, 12)).toBe(5);
	});

	it("空框 / NaN 退到下限 —— 数字框清空时 Number('') 是 NaN,不能让它写进清单", () => {
		expect(clampInt(Number.NaN, 1, 12)).toBe(1);
		expect(clampInt(Number.POSITIVE_INFINITY, 1, 12)).toBe(1);
	});

	it("小数取整 —— 网格没有半列", () => {
		expect(clampInt(3.6, 1, 12)).toBe(4);
	});
});

describe("addBlock", () => {
	it("新块落在最后一行的下一行、整宽 —— 「空行往这儿放」那句话的兑现", () => {
		const added = addBlock(manifest(), "live", "desc");
		if (!added) throw new Error("这张卡还加得下,不该回 null");
		expect(gridOf(added.manifest, added.blockId)).toEqual({ row: 3, column: 1, span: 12 });
	});

	it("id 与既有块撞了就带后缀 —— 撞了不换名的话装包门直接判「块 id 重复」", () => {
		const once = addBlock(manifest(), "live", "title");
		if (!once) throw new Error("加得下");
		expect(once.blockId).toBe("title-2");
		const twice = addBlock(once.manifest, "live", "title");
		expect(twice?.blockId).toBe("title-3");
	});

	it("回的是新清单,原件一个字节都没动", () => {
		const before = manifest();
		const snapshot = JSON.stringify(before);
		const added = addBlock(before, "live", "desc");
		expect(JSON.stringify(before)).toBe(snapshot);
		expect(added?.manifest).not.toBe(before);
	});

	it("一块都没有的卡 → 落在第 1 行", () => {
		const empty = manifest();
		(empty.cards.live as { blocks: unknown[] }).blocks = [];
		expect(
			gridOf(addBlock(empty, "live", "cover")?.manifest as CardSkinManifest, "cover").row,
		).toBe(1);
	});

	it("满了就加不进去 —— canAddBlock 与 addBlock 说的是同一句话", () => {
		const full = manifest();
		(full.cards.live as { blocks: unknown[] }).blocks = Array.from(
			{ length: CARD_SKIN_LIMITS.maxBlocks },
			(_, i) => ({
				id: `b${i}`,
				kind: "builtin",
				builtin: "divider",
				grid: { row: i + 1, column: 1, span: 12 },
			}),
		);
		expect(canAddBlock(cardOf(full, "live"))).toBe(false);
		expect(addBlock(full, "live", "desc")).toBe(null);
	});

	it("这套皮肤没定义这种卡 → 回 null(别凭空造一张出来)", () => {
		expect(addBlock(manifest(), "superchat", "amount")).toBe(null);
		expect(canAddBlock(cardOf(manifest(), "superchat"))).toBe(false);
	});
});

describe("removeBlock", () => {
	it("删掉选中那块,其余原样带着走", () => {
		const after = removeBlock(manifest(), "live", "title");
		expect(cardOf(after, "live")?.blocks.map((b) => b.id)).toEqual(["cover"]);
		expect(gridOf(after, "cover")).toEqual({ row: 1, column: 1, span: 12 });
	});

	it("回的是新清单,原件一个字节都没动", () => {
		const before = manifest();
		const snapshot = JSON.stringify(before);
		const after = removeBlock(before, "live", "title");
		expect(JSON.stringify(before)).toBe(snapshot);
		expect(after).not.toBe(before);
	});

	it("id 对不上 / 没这种卡 → 原样返回", () => {
		const before = manifest();
		expect(removeBlock(before, "live", "没这个块")).toBe(before);
		expect(removeBlock(before, "superchat", "amount")).toBe(before);
	});
});

describe("setFrame", () => {
	it("卡宽夹在门里 —— 越界的数落进清单,主人看到的是保存时一句报错", () => {
		expect(cardOf(setFrame(manifest(), "live", { width: 99 }), "live")?.width).toBe(
			CARD_SKIN_LIMITS.width.min,
		);
		expect(cardOf(setFrame(manifest(), "live", { width: 9999 }), "live")?.width).toBe(
			CARD_SKIN_LIMITS.width.max,
		);
	});

	it("间距写 0 = 把键删掉 —— 0 与不写在出图上同义,留个 0 只是 diff 里的噪音", () => {
		const withGap = setFrame(manifest(), "live", { gapRow: 12 });
		expect(cardOf(withGap, "live")?.gap).toEqual({ row: 12 });
		const back = setFrame(withGap, "live", { gapRow: 0 });
		expect("gap" in (cardOf(back, "live") as object)).toBe(false);
	});

	it("出血:给了宽度就连色一起落进清单(schema 里两个是一套)", () => {
		const m = setFrame(manifest(), "live", { bleedSize: 24 });
		expect(cardOf(m, "live")?.bleed).toEqual({ size: 24, color: "#000000" });
	});

	it("出血写 0 = 把键删掉 —— 与间距同一条规矩", () => {
		const on = setFrame(manifest(), "live", { bleedSize: 24, bleedColor: "#07091a" });
		expect(cardOf(on, "live")?.bleed).toEqual({ size: 24, color: "#07091a" });
		const off = setFrame(on, "live", { bleedSize: 0 });
		expect("bleed" in (cardOf(off, "live") as object)).toBe(false);
	});

	it("只改色时宽度原样留着", () => {
		const on = setFrame(manifest(), "live", { bleedSize: 18, bleedColor: "#07091a" });
		const recolored = setFrame(on, "live", { bleedColor: "#ff0080" });
		expect(cardOf(recolored, "live")?.bleed).toEqual({ size: 18, color: "#ff0080" });
	});

	it("没有出血时单改色不凭空造一圈出来", () => {
		const m = setFrame(manifest(), "live", { bleedColor: "#ff0080" });
		expect(cardOf(m, "live")?.bleed).toBeUndefined();
	});

	it("出血也夹在门里", () => {
		const over = setFrame(manifest(), "live", { bleedSize: 9999 });
		expect(cardOf(over, "live")?.bleed?.size).toBe(CARD_SKIN_LIMITS.bleed.max);
	});

	it("只改行距时列距原样留着", () => {
		const both = setFrame(manifest(), "live", { gapRow: 8, gapColumn: 6 });
		const after = setFrame(both, "live", { gapRow: 10 });
		expect(cardOf(after, "live")?.gap).toEqual({ row: 10, column: 6 });
	});

	it("回的是新清单,原件一个字节都没动;没这种卡就原样返回", () => {
		const before = manifest();
		const snapshot = JSON.stringify(before);
		const after = setFrame(before, "live", { width: 500 });
		expect(JSON.stringify(before)).toBe(snapshot);
		expect(after).not.toBe(before);
		expect(setFrame(before, "superchat", { width: 500 })).toBe(before);
	});
});

describe("setBlockCss / setFrameCss", () => {
	const CSS = '[data-bn="self"]{color:red}';

	it("写进去的就是那一份;清空 = 把键删掉(清洗器那头也把洗空的当没写)", () => {
		const withCss = setBlockCss(manifest(), "live", "title", CSS);
		expect(blockOf(cardOf(withCss, "live"), "title")?.css).toBe(CSS);
		const cleared = setBlockCss(withCss, "live", "title", "   ");
		expect("css" in (blockOf(cardOf(cleared, "live"), "title") as object)).toBe(false);
	});

	it("外框 CSS 同理", () => {
		const withCss = setFrameCss(manifest(), "live", CSS);
		expect(cardOf(withCss, "live")?.css).toBe(CSS);
		expect("css" in (cardOf(setFrameCss(withCss, "live", ""), "live") as object)).toBe(false);
	});

	it("回的是新清单,原件一个字节都没动;对不上的块 / 卡原样返回", () => {
		const before = manifest();
		const snapshot = JSON.stringify(before);
		expect(setBlockCss(before, "live", "title", CSS)).not.toBe(before);
		expect(JSON.stringify(before)).toBe(snapshot);
		expect(setBlockCss(before, "live", "没这个块", CSS)).toBe(before);
		expect(setBlockCss(before, "superchat", "title", CSS)).toBe(before);
		expect(setFrameCss(before, "superchat", CSS)).toBe(before);
	});
});

describe("setBlockShowIf", () => {
	it("选一个字段就写进去,选「总是显示」把键删掉", () => {
		const gated = setBlockShowIf(manifest(), "live", "title", "live.isStreaming");
		expect(blockOf(cardOf(gated, "live"), "title")?.showIf).toBe("live.isStreaming");
		const always = setBlockShowIf(gated, "live", "title", undefined);
		expect("showIf" in (blockOf(cardOf(always, "live"), "title") as object)).toBe(false);
	});

	it("回的是新清单,原件一个字节都没动;对不上的块 / 卡原样返回", () => {
		const before = manifest();
		const snapshot = JSON.stringify(before);
		expect(setBlockShowIf(before, "live", "title", "live.isEnded")).not.toBe(before);
		expect(JSON.stringify(before)).toBe(snapshot);
		expect(setBlockShowIf(before, "live", "没这个块", "live.isEnded")).toBe(before);
		expect(setBlockShowIf(before, "superchat", "title", "live.isEnded")).toBe(before);
	});
});

describe("addCustomBlock / setBlockHtml", () => {
	it("自定义块也落在最底下那一行,自带一段能看见的起手 HTML", () => {
		const added = addCustomBlock(manifest(), "live");
		if (!added) throw new Error("加得下");
		const block = blockOf(cardOf(added.manifest, "live"), added.blockId);
		expect(block?.kind).toBe("custom");
		expect((block as { html: string }).html.trim()).not.toBe("");
		expect(gridOf(added.manifest, added.blockId)).toEqual({ row: 3, column: 1, span: 12 });
	});

	it("第二个自定义块换个 id —— 撞名在装包门那头是「块 id 重复」", () => {
		const one = addCustomBlock(manifest(), "live");
		if (!one) throw new Error("加得下");
		const two = addCustomBlock(one.manifest, "live");
		expect(two?.blockId).not.toBe(one.blockId);
	});

	it("改 HTML → 写进那一块;内置块没有 html 可改,原样返回", () => {
		const one = addCustomBlock(manifest(), "live");
		if (!one) throw new Error("加得下");
		const edited = setBlockHtml(one.manifest, "live", one.blockId, "<div>{creator.name}</div>");
		expect((blockOf(cardOf(edited, "live"), one.blockId) as { html: string }).html).toBe(
			"<div>{creator.name}</div>",
		);
		expect(setBlockHtml(edited, "live", "title", "<div>x</div>")).toBe(edited);
	});
});

describe("adoptCard / dropCard", () => {
	const source = () => cardOf(manifest(), "live") as NonNullable<ReturnType<typeof cardOf>>;

	it("接管:把出厂那张卡整份抄进来,而且连块都是新的一份(不是同一批对象)", () => {
		const src = source();
		const after = adoptCard(manifest(), "superchat", src);
		expect(cardOf(after, "superchat")?.blocks).toHaveLength(2);
		// 钉的是**引用**:源是 react-query 缓存里出厂皮肤的那一份,共用同一批块对象的话,
		// 哪天有人写了个就地改的 op,改的就是缓存里的出厂皮肤。
		expect(cardOf(after, "superchat")).not.toBe(src);
		expect(cardOf(after, "superchat")?.blocks[0]).not.toBe(src.blocks[0]);
	});

	it("已经有这种卡就不动它 —— 接管只对空着的卡种开口", () => {
		const before = manifest();
		expect(adoptCard(before, "live", source())).toBe(before);
	});

	it("交还:整张卡从清单里消失(出图时跟着出厂默认)", () => {
		const before = manifest();
		const after = dropCard(before, "live");
		expect("live" in after.cards).toBe(false);
		expect(dropCard(after, "live")).toBe(after);
		expect(JSON.stringify(before)).toBe(JSON.stringify(manifest()));
	});
});

/**
 * 皮肤级的元信息(名字 / 作者 / 说明)。装皮肤时定下的名字从前**再也改不了** ——
 * 编辑器与皮肤库都没有入口。
 *
 * 钉三条静默失败:① 可选的两项留空要**删键**(留个空串,皮肤库那行就显示一个空作者 /
 * 空说明,看着像坏了);② 名字留空**照样存进草稿**,让上层当场说「皮肤得有个名字」——
 * 悄悄保留旧名的话,主人会看到一个「怎么删都弹回去」的框;③ patch 语义,没给的键不动。
 */
describe("setSkinMeta", () => {
	it("改名回一份新的,原件一个字没动", () => {
		const before = manifest();
		const after = setSkinMeta(before, { name: "青柠" });
		expect(after.name).toBe("青柠");
		expect(before.name).toBe("测试皮肤");
		expect(after).not.toBe(before);
	});

	it("作者 / 说明留空 → 删键(不是存个空串)", () => {
		const withMeta = setSkinMeta(manifest(), { author: "伦伦酱", description: "试的" });
		expect(withMeta.author).toBe("伦伦酱");
		expect(withMeta.description).toBe("试的");

		const cleared = setSkinMeta(withMeta, { author: "  ", description: "" });
		expect("author" in cleared).toBe(false);
		expect("description" in cleared).toBe(false);
	});

	it("名字留空照样落进草稿 —— 拦是上层的事,不在这儿偷偷弹回去", () => {
		expect(setSkinMeta(manifest(), { name: "" }).name).toBe("");
	});

	it("没给的键不动", () => {
		const withAuthor = setSkinMeta(manifest(), { author: "伦伦酱" });
		const renamed = setSkinMeta(withAuthor, { name: "青柠" });
		expect(renamed.author).toBe("伦伦酱");
		expect(renamed.cards.live?.blocks).toHaveLength(2);
	});
});

/**
 * 存不存得下去 —— 保存钮照它变灰。**不能让主人按下去吃一个 400**:装包门那头只会回
 * 一句「name: 太短」,而主人根本不知道是哪儿的名字(块也有 id、字体也有 family)。
 */
describe("skinMetaError", () => {
	it.each([
		[
			"en",
			"A skin name is required.",
			"Skin name allows at most 40 characters; it currently has 41.",
			"Author allows at most 40 characters; it currently has 41.",
			"Description allows at most 200 characters; it currently has 201.",
		],
		[
			"ja",
			"スキン名を入力してください。",
			"スキン名は40文字以内にしてください。現在41文字です。",
			"作者は40文字以内にしてください。現在41文字です。",
			"説明は200文字以内にしてください。現在201文字です。",
		],
		[
			"zh-TW",
			"請填寫外觀名稱。",
			"外觀名稱最多 40 個字元，目前有 41 個。",
			"作者最多 40 個字元，目前有 41 個。",
			"說明最多 200 個字元，目前有 201 個。",
		],
	] as const)(
		"%s identifies metadata validation errors without truncating the draft",
		(locale, empty, name, author, description) => {
			i18n.set({ locale, voice: "plain" });
			const before = manifest();
			expect(skinMetaError(setSkinMeta(before, { name: " " }))).toBe(empty);
			for (const [key, value, expected] of [
				["name", "字".repeat(41), name],
				["author", "字".repeat(41), author],
				["description", "字".repeat(201), description],
			] as const) {
				const draft = setSkinMeta(before, { [key]: value });
				expect(skinMetaError(draft)).toBe(expected);
				expect(draft[key]).toBe(value);
			}
			expect(before.name).toBe("测试皮肤");
			expect(skinMetaError(before)).toBeNull();
		},
	);
	it("名字空了 / 全是空格 → 说出是哪儿不对", () => {
		expect(skinMetaError(setSkinMeta(manifest(), { name: "" }))).toBe("皮肤得有个名字");
		expect(skinMetaError(setSkinMeta(manifest(), { name: "   " }))).toBe("皮肤得有个名字");
	});

	it.each([
		["name", "皮肤名", CARD_SKIN_LIMITS.name.max],
		["author", "作者", CARD_SKIN_LIMITS.author.max],
		["description", "说明", CARD_SKIN_LIMITS.description.max],
	])("%s 超上限 → 说出是哪一项、超了多少(三个框都不截断)", (key, label, max) => {
		const long = "绫".repeat(max + 1);
		const err = skinMetaError(setSkinMeta(manifest(), { [key]: long }));
		expect(err).toContain(label);
		expect(err).toContain(String(max));
	});

	it("正常的皮肤没有错", () => {
		expect(skinMetaError(manifest())).toBeNull();
	});
});

/**
 * 旋钮声明 —— 皮肤自己决定给面板几个控件(ADR-0014 决策 16)。编辑器从前一枚都编不了,
 * 于是**自制皮肤的旋钮区永远是空的**,只有出厂那套有旋钮。
 *
 * 钉的都是「存不下去」那一类静默失败:① 改档得把值**整个重建**成那一档的合法形状 ——
 * 从颜色改成数值,`default` 还是 `"#e0c3fc"` 的话装包门当场拒,而主人只看见保存失败;
 * ② 新旋钮的 key 撞了要让开(同块 id 那条);③ key 非法 / 撞了 / label 空了要当场说,
 * 而不是等装包门回一句 `knobs[3]: …`。
 */
describe("旋钮声明", () => {
	const withKnobs = (...knobs: unknown[]) =>
		({ ...manifest(), knobs }) as unknown as CardSkinManifest;

	it("加一枚:落在末尾,给一个不撞的 key,并把它回给调用方去选中", () => {
		const first = addKnob(manifest());
		expect(first?.manifest.knobs).toHaveLength(1);
		expect(first?.key).toMatch(/^[a-z][a-z0-9-]*$/);

		const second = addKnob(first?.manifest as CardSkinManifest);
		const keys = second?.manifest.knobs?.map((k) => k.key);
		expect(new Set(keys).size).toBe(2);
	});

	it("加满 16 枚就加不动了(装包门的上限,不是我编的)", () => {
		let m = manifest();
		for (let i = 0; i < CARD_SKIN_KNOB_LIMITS.maxKnobs; i++) {
			m = (addKnob(m) as { manifest: CardSkinManifest }).manifest;
		}
		expect(m.knobs).toHaveLength(CARD_SKIN_KNOB_LIMITS.maxKnobs);
		expect(addKnob(m)).toBeNull();
	});

	it("删最后一枚 → 整个 knobs 键删掉(别在清单里留个空数组)", () => {
		const one = addKnob(manifest()) as { manifest: CardSkinManifest; key: string };
		expect("knobs" in removeKnob(one.manifest, one.key)).toBe(false);
	});

	it.each([
		["number", { default: 0, min: 0, max: 100 }],
		["switch", { default: false, on: "block", off: "none" }],
		["font", { default: "" }],
	] as const)("改档到 %s:值整个重建成那一档的形状,key 与 label 留着", (type, shape) => {
		const m = withKnobs({ key: "accent", label: "主色", type: "color", default: "#e0c3fc" });
		const after = setKnobType(m, "accent", type);
		expect(after.knobs?.[0]).toEqual({ key: "accent", label: "主色", type, ...shape });
	});

	it("改成当前这一档 = 什么都不动 —— 否则点一下现在选着的档位就把值冲掉了", () => {
		const m = withKnobs({ key: "accent", label: "主色", type: "color", default: "#e0c3fc" });
		expect(setKnobType(m, "accent", "color").knobs?.[0]).toMatchObject({ default: "#e0c3fc" });
	});

	it("改档到 image:连 default 都不该留 —— 图没有默认值(装包门是 strict 的)", () => {
		const m = withKnobs({ key: "wall", label: "壁纸", type: "color", default: "#e0c3fc" });
		expect(setKnobType(m, "wall", "image").knobs?.[0]).toEqual({
			key: "wall",
			label: "壁纸",
			type: "image",
		});
	});

	it("改档到 select:带一个能用的候选 —— 空候选表存不下去", () => {
		const m = withKnobs({ key: "corner", label: "圆角", type: "color", default: "#e0c3fc" });
		const knob = setKnobType(m, "corner", "select").knobs?.[0] as {
			options: Array<{ value: string; label: string }>;
			default: string;
		};
		expect(knob.options.length).toBeGreaterThan(0);
		expect(knob.options.some((o) => o.value === knob.default)).toBe(true);
	});

	it("改 key / label / default 各改各的,不动别枚", () => {
		const m = withKnobs(
			{ key: "a", label: "甲", type: "color", default: "#000000" },
			{ key: "b", label: "乙", type: "color", default: "#ffffff" },
		);
		const renamed = setKnobDecl(m, "a", { key: "accent" });
		expect(renamed.knobs?.map((k) => k.key)).toEqual(["accent", "b"]);

		const relabelled = setKnobDecl(renamed, "accent", { label: "主色" });
		expect(relabelled.knobs?.[0]).toMatchObject({ key: "accent", label: "主色" });

		const recoloured = setKnobDefault(relabelled, "accent", "#123456");
		expect(recoloured.knobs?.[0]).toMatchObject({ default: "#123456" });
		expect(recoloured.knobs?.[1]).toMatchObject({ key: "b", default: "#ffffff" });
	});
});

/**
 * 旋钮声明存不存得下去。装包门那头回的是 `knobs[3]: 旋钮 key「…」重复` —— 序号对不上
 * 界面上第几行,主人得自己数。这里提前说人话。
 */
describe("knobsError", () => {
	const withKnobs = (...knobs: unknown[]) =>
		({ ...manifest(), knobs }) as unknown as CardSkinManifest;

	it.each([
		[
			"en",
			"Control “Original corner”: Option “”: The value cannot be empty.",
			"Control “Original badge”: “On” value: The value must not contain `;`.",
			"Control “Original badge”: “Off” value: The value must be at most 80 characters.",
		],
		[
			"ja",
			"調整項目「Original corner」：選択肢「」：値を空にできません。",
			"調整項目「Original badge」：「オン」の値：値に `;` は使えません。",
			"調整項目「Original badge」：「オフ」の値：値は80文字以内にしてください。",
		],
		[
			"zh-TW",
			"調整項目「Original corner」：選項「」：此值不可為空白。",
			"調整項目「Original badge」：「開啟」的值：此值不可包含 `;`。",
			"調整項目「Original badge」：「關閉」的值：此值最多 80 個字元。",
		],
	] as const)(
		"%s literal errors identify option and switch sides without rewriting unsafe input",
		(locale, empty, unsafe, long) => {
			i18n.set({ locale, voice: "plain" });
			expect(
				knobsError(
					withKnobs({
						key: "corner",
						label: "Original corner",
						type: "select",
						default: "",
						options: [{ value: "", label: "Original empty" }],
					}),
				),
			).toBe(empty);
			const toggle = {
				key: "badge",
				label: "Original badge",
				type: "switch",
				default: true,
				on: "block",
				off: "none",
			};
			const draft = withKnobs({ ...toggle, on: "block;display:none" });
			expect(knobsError(draft)).toBe(unsafe);
			expect(draft.knobs?.[0]).toMatchObject({ on: "block;display:none" });
			expect(knobsError(withKnobs({ ...toggle, off: "x".repeat(81) }))).toBe(long);
			expect(knobsError(withKnobs(toggle))).toBeNull();
		},
	);

	it.each([
		[
			"en",
			"Control “Original blur”: Minimum 40 exceeds maximum 0.",
			"Control “Original blur”: Initial value 30 is outside the range 0–24.",
			"Control “Original corner”: At least one option is required.",
			"Control “Original corner”: At most 8 options are allowed.",
			"Control “Original corner”: Every option must have a label.",
			"Control “Original corner”: Initial value “99px” is not in the options list.",
		],
		[
			"ja",
			"調整項目「Original blur」：最小値40が最大値0を超えています。",
			"調整項目「Original blur」：初期値30は0〜24の範囲外です。",
			"調整項目「Original corner」：選択肢を1つ以上用意してください。",
			"調整項目「Original corner」：選択肢は8個までです。",
			"調整項目「Original corner」：すべての選択肢に表示名を入力してください。",
			"調整項目「Original corner」：初期値「99px」が選択肢にありません。",
		],
		[
			"zh-TW",
			"調整項目「Original blur」：最小值 40 大於最大值 0。",
			"調整項目「Original blur」：起始值 30 不在 0–24 範圍內。",
			"調整項目「Original corner」：至少需要一個選項。",
			"調整項目「Original corner」：最多可設定 8 個選項。",
			"調整項目「Original corner」：每個選項都必須有名稱。",
			"調整項目「Original corner」：起始值「99px」不在選項清單中。",
		],
	] as const)(
		"%s numeric and select validation reports the offending control without correcting user values",
		(locale, range, initial, empty, full, unnamed, absent) => {
			i18n.set({ locale, voice: "plain" });
			const number = {
				key: "blur",
				label: "Original blur",
				type: "number",
				default: 30,
				min: 0,
				max: 40,
			};
			const select = {
				key: "corner",
				label: "Original corner",
				type: "select",
				default: "12px",
				options: [{ value: "12px", label: "Original round" }],
			};
			expect(knobsError(withKnobs({ ...number, min: 40, max: 0 }))).toBe(range);
			const draft = withKnobs({ ...number, max: 24 });
			expect(knobsError(draft)).toBe(initial);
			expect(draft.knobs?.[0]).toMatchObject({ default: 30, max: 24 });
			expect(knobsError(withKnobs({ ...select, options: [] }))).toBe(empty);
			expect(
				knobsError(
					withKnobs({
						...select,
						options: Array.from({ length: 9 }, (_, i) => ({
							value: `v${i}`,
							label: `Original ${i}`,
						})),
					}),
				),
			).toBe(full);
			expect(knobsError(withKnobs({ ...select, options: [{ value: "12px", label: " " }] }))).toBe(
				unnamed,
			);
			expect(knobsError(withKnobs({ ...select, default: "99px" }))).toBe(absent);
			expect(knobsError(withKnobs(number, select))).toBeNull();
		},
	);

	it.each([
		[
			"en",
			"Control key “Bad_Key” is invalid. Use lowercase kebab-case starting with a letter, such as accent or glass-opacity.",
			"Control key “accent” is duplicated; both controls would inject the same variable.",
			"Control “accent” needs a label.",
			"The label for control “accent” must be at most 24 characters.",
		],
		[
			"ja",
			"調整項目のキー「Bad_Key」は無効です。accent や glass-opacity のように、小文字の英字で始まるkebab-caseを使ってください。",
			"調整項目のキー「accent」が重複しています。同じ変数に複数の値が注入されます。",
			"調整項目「accent」の表示名を入力してください。",
			"調整項目「accent」の表示名は24文字以内にしてください。",
		],
		[
			"zh-TW",
			"調整項目鍵名「Bad_Key」無效。請使用小寫英文字母開頭的 kebab-case，例如 accent 或 glass-opacity。",
			"調整項目鍵名「accent」重複；兩個項目會注入相同變數。",
			"請填寫調整項目「accent」的名稱。",
			"調整項目「accent」的名稱最多 24 個字元。",
		],
	] as const)(
		"%s explains invalid control identities while preserving the input",
		(locale, invalid, duplicate, empty, long) => {
			i18n.set({ locale, voice: "plain" });
			const knob = { key: "accent", label: "Original accent", type: "color", default: "#123456" };
			expect(knobsError(withKnobs({ ...knob, key: "Bad_Key" }))).toBe(invalid);
			expect(knobsError(withKnobs(knob, knob))).toBe(duplicate);
			expect(knobsError(withKnobs({ ...knob, label: " " }))).toBe(empty);
			const draft = withKnobs({ ...knob, label: "字".repeat(25) });
			expect(knobsError(draft)).toBe(long);
			expect(draft.knobs?.[0].label).toBe("字".repeat(25));
			expect(knobsError(withKnobs(knob))).toBeNull();
		},
	);

	it("没有旋钮 → 没有错", () => {
		expect(knobsError(manifest())).toBeNull();
	});

	it("key 撞了 → 说出是哪个 key", () => {
		const m = withKnobs(
			{ key: "accent", label: "甲", type: "color", default: "#000000" },
			{ key: "accent", label: "乙", type: "color", default: "#ffffff" },
		);
		expect(knobsError(m)).toContain("accent");
	});

	it.each([["Accent"], ["1accent"], ["accent_2"], [""]])(
		"key「%s」不合法 → 说清楚要什么形状",
		(key) => {
			const m = withKnobs({ key, label: "甲", type: "color", default: "#000000" });
			expect(knobsError(m)).toContain("kebab");
		},
	);

	it("label 空了 → 也拦(面板上会画出一个没名字的控件)", () => {
		const m = withKnobs({ key: "accent", label: "  ", type: "color", default: "#000000" });
		expect(knobsError(m)).toContain("名字");
	});
});

/**
 * 三档的附加字段:数值的取值域与单位、下拉的候选表、开关两端的字面量。不补这些,那三档
 * 在编辑器里就是「声明得出、调不了」—— 加一枚数值旋钮永远是 0~100 无单位。
 *
 * 钉的仍是「存不下去」:改窄取值域会把起手位置甩到域外、删候选会把起手位置删成悬空。
 * 两样都**不偷偷改起手位置** —— 那是主人自己摆的,冲掉了他不会知道。当场说。
 */
describe("旋钮的附加字段", () => {
	const oneKnob = (knob: unknown) =>
		({ ...manifest(), knobs: [knob] }) as unknown as CardSkinManifest;
	/** 第一枚旋钮的候选表。夹具只放一枚,取不到就是用例自己写错了。 */
	const optionsOf = (m: CardSkinManifest): Array<{ value: string; label: string }> => {
		const knob = m.knobs?.[0];
		if (knob === undefined || knob.type !== "select") throw new Error("第一枚不是下拉旋钮");
		return knob.options;
	};
	const num = () =>
		oneKnob({ key: "blur", label: "糊化", type: "number", default: 8, min: 0, max: 40 });
	const sel = () =>
		oneKnob({
			key: "corner",
			label: "圆角",
			type: "select",
			default: "12px",
			options: [{ value: "12px", label: "圆" }],
		});

	it("数值:取值域与步长各改各的", () => {
		const after = setKnobNumber(num(), "blur", { min: 2, max: 24, step: 0.5 });
		expect(after.knobs?.[0]).toMatchObject({ min: 2, max: 24, step: 0.5, default: 8 });
	});

	it("数值:步长清零 / 单位选「无」都是**删键** —— optional 的键留个 0 在清单里是噪音", () => {
		const withExtras = setKnobNumber(num(), "blur", { step: 2, unit: "px" });
		expect(withExtras.knobs?.[0]).toMatchObject({ step: 2, unit: "px" });

		const cleared = setKnobNumber(withExtras, "blur", { step: 0, unit: "" });
		expect("step" in (cleared.knobs?.[0] ?? {})).toBe(false);
		expect("unit" in (cleared.knobs?.[0] ?? {})).toBe(false);
	});

	it("开关:两端的字面量各改各的", () => {
		const m = oneKnob({
			key: "badge",
			label: "徽章",
			type: "switch",
			default: true,
			on: "block",
			off: "none",
		});
		expect(setKnobSwitch(m, "badge", { on: "flex" }).knobs?.[0]).toMatchObject({
			on: "flex",
			off: "none",
		});
	});

	it("下拉:加一个候选,值不撞已有的", () => {
		const after = addKnobOption(sel(), "corner");
		const options = optionsOf(after);
		expect(options).toHaveLength(2);
		expect(new Set(options.map((o) => o.value)).size).toBe(2);
	});

	it("下拉:加满 8 个就加不动了", () => {
		let m = sel();
		for (let i = 1; i < CARD_SKIN_KNOB_LIMITS.maxOptions; i++) m = addKnobOption(m, "corner");
		expect(optionsOf(m)).toHaveLength(CARD_SKIN_KNOB_LIMITS.maxOptions);
		// 加不动时**整份原样返回**:回一份内容相同的新清单会让脏标凭空亮起来。
		expect(addKnobOption(m, "corner")).toBe(m);
	});

	it("下拉:改一个候选的值 / 人话名,删一个候选", () => {
		const two = addKnobOption(sel(), "corner");
		const edited = setKnobOption(two, "corner", 1, { value: "0px", label: "直角" });
		expect(optionsOf(edited)[1]).toEqual({ value: "0px", label: "直角" });
		const dropped = removeKnobOption(edited, "corner", 0);
		expect(optionsOf(dropped)).toEqual([{ value: "0px", label: "直角" }]);
	});

	it("下拉:最后一个候选删不掉 —— 空候选表存不下去", () => {
		const m = sel();
		expect(removeKnobOption(m, "corner", 0)).toBe(m);
	});
});

describe("knobsError 也管这三档", () => {
	const oneKnob = (knob: unknown) =>
		({ ...manifest(), knobs: [knob] }) as unknown as CardSkinManifest;

	it("数值:min 大于 max", () => {
		const m = oneKnob({ key: "blur", label: "糊化", type: "number", default: 8, min: 40, max: 0 });
		expect(knobsError(m)).toContain("糊化");
	});

	it("数值:改窄取值域把起手位置甩出去了 → 说清楚,不偷偷把它夹回来", () => {
		const m = setKnobNumber(
			oneKnob({ key: "blur", label: "糊化", type: "number", default: 30, min: 0, max: 40 }),
			"blur",
			{ max: 24 },
		);
		// 起手位置原样留着 —— 主人自己摆的,冲掉了他不会知道。
		expect(m.knobs?.[0]).toMatchObject({ default: 30 });
		expect(knobsError(m)).toContain("30");
	});

	it("下拉:起手位置不在候选里", () => {
		const m = oneKnob({
			key: "corner",
			label: "圆角",
			type: "select",
			default: "99px",
			options: [{ value: "12px", label: "圆" }],
		});
		expect(knobsError(m)).toContain("圆角");
	});

	it("下拉 / 开关:字面量带 `;` 或 `}` → 拦下来(那是凭空多出来的 CSS 声明)", () => {
		const m = oneKnob({
			key: "badge",
			label: "徽章",
			type: "switch",
			default: true,
			on: "block;color:red",
			off: "none",
		});
		expect(knobsError(m)).toContain("徽章");
	});
});

/**
 * 皮肤自带字体。清单里的 `asset:assets/<文件>` 只能指**包内**文件 —— 指到别处的话导出的
 * zip 里没有那份文件,别人装上是回落字体,而门禁与本机全绿。
 */
describe("自带字体", () => {
	const withFonts = (...fonts: unknown[]) =>
		({ ...manifest(), fonts }) as unknown as CardSkinManifest;

	it.each([
		[
			"en",
			"A bundled font is missing its family name.",
			"Font family “Original Font 原文” is duplicated.",
			"Choose an asset for font “Original Font 原文”.",
			"Font “Original Font 原文” refers to “assets/missing.ttf”, which is not bundled with this skin.",
		],
		[
			"ja",
			"同梱フォントに名前がない行があります。",
			"フォント名「Original Font 原文」が重複しています。",
			"フォント「Original Font 原文」のアセットを選んでください。",
			"フォント「Original Font 原文」が参照する「assets/missing.ttf」は、このスキンに同梱されていません。",
		],
		[
			"zh-TW",
			"有一列附帶字型尚未填寫名稱。",
			"字型名稱「Original Font 原文」重複。",
			"請為字型「Original Font 原文」選取素材。",
			"字型「Original Font 原文」引用「assets/missing.ttf」，但此外觀未附帶此素材。",
		],
	] as const)(
		"%s reports font validation errors and preserves original names and package paths",
		(locale, empty, duplicate, unselected, absent) => {
			i18n.set({ locale, voice: "plain" });
			expect(fontsError(withFonts({ family: " ", asset: "" }), [])).toBe(empty);
			expect(
				fontsError(
					withFonts(
						{ family: "Original Font 原文", asset: "asset:assets/a.ttf" },
						{ family: "Original Font 原文", asset: "asset:assets/b.ttf" },
					),
					["assets/a.ttf", "assets/b.ttf"],
				),
			).toBe(duplicate);
			expect(fontsError(withFonts({ family: "Original Font 原文", asset: "" }), [])).toBe(
				unselected,
			);
			const draft = withFonts({ family: "Original Font 原文", asset: "asset:assets/missing.ttf" });
			expect(fontsError(draft, [])).toBe(absent);
			expect(fontsError(draft, ["assets/missing.ttf"])).toBeNull();
			expect(draft.fonts).toEqual([
				{ family: "Original Font 原文", asset: "asset:assets/missing.ttf" },
			]);
		},
	);

	it("加一行 / 改 / 删;删空了整个 fonts 键也没了", () => {
		const one = addFont(manifest());
		expect(one.fonts).toHaveLength(1);
		const filled = setFont(setFont(one, 0, { family: "Song" }), 0, {
			asset: "asset:assets/song.ttf",
		});
		expect(filled.fonts?.[0]).toEqual({ family: "Song", asset: "asset:assets/song.ttf" });
		expect("fonts" in removeFont(filled, 0)).toBe(false);
	});

	it("加满上限就加不动了,而且原样返回(空操作不该让草稿变脏)", () => {
		let m = manifest();
		for (let i = 0; i < CARD_SKIN_LIMITS.maxFonts; i++) m = addFont(m);
		expect(m.fonts).toHaveLength(CARD_SKIN_LIMITS.maxFonts);
		expect(addFont(m)).toBe(m);
	});

	it("指着一份还没传上去的资产 → 说清楚(最常见的那一种:先写名字、忘了传文件)", () => {
		const m = withFonts({ family: "Song", asset: "asset:assets/song.ttf" });
		expect(fontsError(m, [])).toContain("没有这份资产");
		expect(fontsError(m, ["assets/song.ttf"])).toBeNull();
	});

	it("名字空了 / 重了 / 没选资产,各说各的", () => {
		expect(fontsError(withFonts({ family: " ", asset: "" }), [])).toContain("名字");
		expect(fontsError(withFonts({ family: "Song", asset: "" }), [])).toContain("哪份资产");
		expect(
			fontsError(
				withFonts(
					{ family: "Song", asset: "asset:assets/a.ttf" },
					{ family: "Song", asset: "asset:assets/b.ttf" },
				),
				["assets/a.ttf", "assets/b.ttf"],
			),
		).toContain("重复");
	});
});

it.each([
	[
		"ja",
		"ご主人様、まずこのスキンに名前を付けてくださいね。",
		"ご主人様、まだ名前のないフォントの行がありますよ。",
		"ご主人様、スキン名は40文字以内にしてくださいね。現在は41文字あります。",
		"ご主人様、作者は40文字以内にしてくださいね。現在は41文字あります。",
		"ご主人様、説明は200文字以内にしてくださいね。現在は201文字あります。",
	],
	[
		"zh-TW",
		"主人，先替這套外觀取個名字吧。",
		"主人，有一列字型還沒取名字喔。",
		"主人，外觀名稱最多 40 個字元，目前有 41 個，請縮短一些喔。",
		"主人，作者最多 40 個字元，目前有 41 個，請縮短一些喔。",
		"主人，說明最多 200 個字元，目前有 201 個，請縮短一些喔。",
	],
] as const)(
	"%s 女仆元信息与字体校验保留原文且随当前语言取字",
	(locale, empty, font, name, author, description) => {
		const before = manifest();
		const blank = setSkinMeta(before, { name: " " });
		i18n.set({ locale, voice: "maid" });
		expect(skinMetaError(blank)).toBe(empty);
		for (const [key, value, expected] of [
			["name", "字".repeat(41), name],
			["author", "字".repeat(41), author],
			["description", "字".repeat(201), description],
		] as const) {
			const draft = setSkinMeta(before, { [key]: value });
			expect(skinMetaError(draft)).toBe(expected);
			expect(draft[key]).toBe(value);
		}
		const fonts = { ...before, fonts: [{ family: " ", asset: "asset:assets/original.woff2" }] };
		expect(fontsError(fonts, ["assets/original.woff2"])).toBe(font);
		expect(fonts.fonts[0]).toEqual({ family: " ", asset: "asset:assets/original.woff2" });
		expect(before.name).toBe("测试皮肤");
	},
);

it.each([
	[
		"ja",
		"ご主人様、調整項目のキー「Bad_Key」は使えませんよ。accent や glass-opacity のように、小文字の英字で始まるkebab-caseにしてくださいね。",
		"ご主人様、調整項目「accent」に表示名を付けてくださいね。",
		"ご主人様、調整項目「accent」の表示名は24文字以内にしてくださいね。",
		"ご主人様、調整項目「Original blur 原文」に問題があります：最小値40が最大値0を超えています。",
	],
	[
		"zh-TW",
		"主人，調整項目鍵名「Bad_Key」不能使用喔，請用小寫英文字母開頭的 kebab-case，例如 accent 或 glass-opacity。",
		"主人，請替調整項目「accent」取個名稱喔。",
		"主人，調整項目「accent」的名稱最多 24 個字元喔。",
		"主人，調整項目「Original blur 原文」有個問題喔：最小值 40 大於最大值 0。",
	],
] as const)("%s 女仆旋钮校验保留键名、显示名和越界数值", (locale, invalid, empty, long, range) => {
	const knob = { key: "accent", label: "Original accent 原文", type: "color", default: "#123456" };
	const withOne = (k: unknown) => ({ ...manifest(), knobs: [k] }) as CardSkinManifest;
	const unsafe = withOne({ ...knob, key: "Bad_Key" });
	i18n.set({ locale, voice: "maid" });
	expect(knobsError(unsafe)).toBe(invalid);
	expect(unsafe.knobs?.[0].key).toBe("Bad_Key");
	expect(knobsError(withOne({ ...knob, label: " " }))).toBe(empty);
	const oversized = withOne({ ...knob, label: "字".repeat(25) });
	expect(knobsError(oversized)).toBe(long);
	expect(oversized.knobs?.[0].label).toBe("字".repeat(25));
	const numeric = withOne({
		key: "blur",
		label: "Original blur 原文",
		type: "number",
		default: 8,
		min: 40,
		max: 0,
	});
	expect(knobsError(numeric)).toBe(range);
	expect(numeric.knobs?.[0]).toMatchObject({ default: 8, min: 40, max: 0 });
	expect(knobsError(withOne(knob))).toBeNull();
});

it("增删内容只同步图层引用，不更改原有容器、坐标与样式", () => {
	const original = structuredClone(DEFAULT_CARD_SKIN);
	const live = original.cards.live;
	if (!live) throw new Error("missing live");
	live.canvas = {
		layout: { mode: "column" },
		layers: [
			{ id: "hero", layout: { mode: "free" } },
			...live.blocks.map((b) => ({ id: b.id, parent: "hero", pin: { x: 1, y: 3 } })),
		],
	};
	const added = addCustomBlock(original, "live");
	if (!added) throw new Error("missing block");
	expect(added.manifest.cards.live?.canvas?.layers.at(-1)?.id).toBe(added.blockId);
	expect(removeBlock(added.manifest, "live", added.blockId)).toEqual(original);
});
