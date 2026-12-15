/**
 * 卡片皮肤包的装包门(ADR-0014 决策 2 / 5 / 19)。
 *
 * 两层各钉各的:`parseCardSkinPackage` 是**文件层**(白名单、上限、zip bomb、JSON),
 * `checkCardSkinPackage` 是**清单层**(形状 + 清洗 + 资产引用)。清洗器本身的红线在
 * `css-sanitizer.test.ts` / `html-sanitizer.test.ts` 钉过,这里只问一件它们答不了的事:
 * **洗过的产物真的写回了 manifest 吗** —— 存盘存的是原文的话,出图那头要么现洗一遍,
 * 要么把 `<script>` 原样喂给 puppeteer。
 */

import { CARD_SKIN_LIMITS, DEFAULT_CARD_SKIN } from "@bilibili-notify/internal";
import { strToU8, zipSync } from "fflate";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { i18n } from "../../i18n/index.js";
import { openZipEntries } from "../../zip-junk.js";
import {
	CARD_SKIN_MANIFEST_FILE,
	cardSkinFiles,
	checkCardSkinPackage,
	MAX_CARD_SKIN_MANIFEST_BYTES,
	parseCardSkinPackage,
} from "../package.js";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** woff2 的魔数 `wOF2`;内容不解析,只要求后缀过白名单。 */
const WOFF2 = new Uint8Array([0x77, 0x4f, 0x46, 0x32]);

afterEach(() => i18n.set({ locale: "zh-CN", voice: "maid" }));

function manifest(extra?: Record<string, unknown>): Record<string, unknown> {
	return {
		schemaVersion: 2,
		dataVersion: 2,
		name: "测试卡片皮肤",
		cards: {
			live: {
				width: 600,
				blocks: [
					{ id: "cover", kind: "builtin", builtin: "cover", grid: { row: 1, column: 1, span: 12 } },
				],
			},
		},
		...extra,
	};
}

function pack(files: Record<string, Uint8Array | Record<string, unknown>>): Uint8Array {
	const out: Record<string, Uint8Array> = {};
	for (const [name, data] of Object.entries(files)) {
		out[name] = data instanceof Uint8Array ? data : strToU8(JSON.stringify(data));
	}
	return zipSync(out);
}

/** 摊包 + 验洗一条龙(装包那条路的全程),失败时把错误原样带出来。 */
function open(zip: Uint8Array) {
	const opened = parseCardSkinPackage(zip);
	if (!opened.ok) return opened;
	return checkCardSkinPackage(opened.manifestRaw, new Set(opened.assets.keys()));
}

it.each([
	[
		"en",
		{
			missing: "The package is missing card-skin.json.",
			json: "card-skin.json is not valid JSON.",
			file: "evil.sh: The package may contain only card-skin.json and images (png / jpg / webp / gif) or fonts (woff2 / woff / ttf / otf) under assets/. Names may contain only lowercase letters, digits, . _ -.",
			font: 'fonts[0] "Original Font": references "assets/missing.woff2", which is missing from the package.',
			duplicate:
				'cards.live: SVG id "g" is used 2 times ("a", "b"). IDs share one namespace across the card; url(#g) resolves to the first one in the document. Add a distinct prefix to each ID.',
			knob: "CSS uses var(--bn-knob-accent), but knobs does not declare it; the dashboard has no corresponding control.",
		},
	],
	[
		"ja",
		{
			missing: "パッケージにcard-skin.jsonがありません。",
			json: "card-skin.jsonは有効なJSONではありません。",
			file: "evil.sh：パッケージに含められるのはcard-skin.jsonとassets/内の画像（png / jpg / webp / gif）またはフォント（woff2 / woff / ttf / otf）のみです。名前には小文字の英字、数字、. _ -のみ使用できます。",
			font: "fonts[0]「Original Font」：参照先の「assets/missing.woff2」がパッケージにありません。",
			duplicate:
				"cards.live：SVG id「g」が2回使われています（「a」、「b」）。カード全体で1つのID名前空間を共有するため、url(#g)は文書内の最初のIDを参照します。それぞれ異なる接頭辞を付けてください。",
			knob: "CSSでvar(--bn-knob-accent)を使用していますが、knobsで宣言されていないため、ダッシュボードに対応する操作項目がありません。",
		},
	],
	[
		"zh-TW",
		{
			missing: "套件中缺少 card-skin.json。",
			json: "card-skin.json 不是有效的 JSON。",
			file: "evil.sh：套件中只允許 card-skin.json，以及 assets/ 下的圖片（png / jpg / webp / gif）或字型（woff2 / woff / ttf / otf）；名稱只能包含小寫英文字母、數字、. _ -。",
			font: "fonts[0]「Original Font」：參照的「assets/missing.woff2」不在套件中。",
			duplicate:
				"cards.live：SVG id「g」被使用 2 次（「a」、「b」）。整張卡片共用一個 ID 命名空間，url(#g) 只會參照文件中第一個 ID。請分別加上不同的前綴。",
			knob: "CSS 使用了 var(--bn-knob-accent)，但 knobs 未宣告此項目，面板上沒有對應的控制項。",
		},
	],
] as const)("%s:皮肤包文件错误拒收,SVG重名与未声明控件只告警,保留原始资料", (locale, text) => {
	i18n.set({ locale, voice: "plain" });
	for (const [zip, message] of [
		[pack({ "assets/bg.png": PNG }), text.missing],
		[pack({ [CARD_SKIN_MANIFEST_FILE]: strToU8("{") }), text.json],
		[pack({ [CARD_SKIN_MANIFEST_FILE]: manifest(), "evil.sh": strToU8("no") }), text.file],
	] as const) {
		expect(parseCardSkinPackage(zip)).toEqual({
			ok: false,
			code: "invalid",
			message,
			issues: [{ message }],
		});
	}
	const badFont = manifest({
		fonts: [{ family: "Original Font", asset: "asset:assets/missing.woff2" }],
	});
	expect(checkCardSkinPackage(badFont, new Set())).toEqual({
		ok: false,
		code: "invalid",
		message: text.font,
		issues: [{ message: text.font }],
	});
	const raw = manifest({
		name: "Original skin 原文",
		cards: {
			live: {
				width: 600,
				css: '[data-bn="frame"]{color:var(--bn-knob-accent,#fb7299)}',
				blocks: ["a", "b"].map((id, i) => ({
					id,
					kind: "custom",
					grid: { row: i + 1, column: 1, span: 12 },
					html: '<svg><linearGradient id="g"></linearGradient></svg>',
				})),
			},
		},
	});
	const original = structuredClone(raw);
	const checked = checkCardSkinPackage(raw, new Set());
	expect(checked.ok).toBe(true);
	if (!checked.ok) throw new Error(checked.message);
	expect(checked.warnings).toEqual([text.duplicate, text.knob]);
	expect(checked.manifest.name).toBe("Original skin 原文");
	expect(
		checked.manifest.cards.live?.blocks.map((block) =>
			block.kind === "custom" ? block.html : undefined,
		),
	).toEqual([
		'<svg><linearGradient id="g"></linearGradient></svg>',
		'<svg><linearGradient id="g"></linearGradient></svg>',
	]);
	expect(raw).toEqual(original);
});

describe("parseCardSkinPackage:文件层", () => {
	it("card-skin.json + 资产 → ok,清单与资产都取出", () => {
		const r = parseCardSkinPackage(
			pack({ [CARD_SKIN_MANIFEST_FILE]: manifest(), "assets/bg.png": PNG }),
		);
		expect(r.ok).toBe(true);
		if (!r.ok) return;
		expect((r.manifestRaw as { name: string }).name).toBe("测试卡片皮肤");
		expect(r.assets.get("assets/bg.png")).toEqual(PNG);
	});

	it("缺 card-skin.json → 拒(而且说得出缺的是谁)", () => {
		const r = parseCardSkinPackage(pack({ "assets/bg.png": PNG }));
		expect(r.ok).toBe(false);
		if (r.ok) return;
		expect((r.issues ?? [r]).map((issue) => issue.message).join()).toContain(
			CARD_SKIN_MANIFEST_FILE,
		);
	});

	it("不是 zip 的字节流 → 拒", () => {
		expect(parseCardSkinPackage(strToU8("这不是 zip"))).toEqual(
			expect.objectContaining({
				ok: false,
				code: "invalid",
				issues: ["不是合法的 zip 文件"].map((message) => ({ message })),
			}),
		);
	});

	it("card-skin.json 不是合法 JSON → 拒", () => {
		const r = parseCardSkinPackage(pack({ [CARD_SKIN_MANIFEST_FILE]: strToU8("{ 半截") }));
		expect(r.ok).toBe(false);
		if (r.ok) return;
		expect((r.issues ?? [r]).map((issue) => issue.message).join()).toContain("JSON");
	});

	/**
	 * 资产名是要拼进磁盘路径与出图 HTML 的 `src` 的,所以名字的安全性**由构造保证**:
	 * 一级 `assets/` + 小写白名单字符 + 后缀白名单。这里每一条都留一个哨兵 —— 放宽任
	 * 何一条,下面这些就都进得来。
	 */
	it.each([
		["路径穿越", "assets/../../etc/passwd"],
		["二级目录", "assets/sub/bg.png"],
		["根目录的文件", "bg.png"],
		["能带脚本的 svg", "assets/bg.svg"],
		["没有后缀", "assets/bg"],
		["名字里带 ..", "assets/..png"],
		["大写与空格", "assets/Big Photo.PNG"],
		["夹带的可执行文件", "evil.sh"],
	])("资产名非法(%s)→ 整包拒", (_label, name) => {
		const r = parseCardSkinPackage(pack({ [CARD_SKIN_MANIFEST_FILE]: manifest(), [name]: PNG }));
		expect(r.ok).toBe(false);
	});

	it("字体与图片一视同仁地收下", () => {
		const r = parseCardSkinPackage(
			pack({ [CARD_SKIN_MANIFEST_FILE]: manifest(), "assets/font-a1.woff2": WOFF2 }),
		);
		expect(r.ok).toBe(true);
		if (!r.ok) return;
		expect(r.assets.get("assets/font-a1.woff2")).toEqual(WOFF2);
	});

	it("单份资产超上限 → 拒(解压后按真实字节复核,不信 zip 头)", () => {
		const big = new Uint8Array(CARD_SKIN_LIMITS.maxAssetBytes + 1);
		big.set(PNG);
		const r = parseCardSkinPackage(
			pack({ [CARD_SKIN_MANIFEST_FILE]: manifest(), "assets/big.png": big }),
		);
		expect(r.ok).toBe(false);
		if (r.ok) return;
		expect((r.issues ?? [r]).map((issue) => issue.message).join()).toContain("assets/big.png");
	});

	it("装满 maxAssets 份 → 照收;多一份 → 拒(自己导出的满包必须传得回来)", () => {
		const files = (n: number): Record<string, Uint8Array | Record<string, unknown>> => {
			const out: Record<string, Uint8Array | Record<string, unknown>> = {
				[CARD_SKIN_MANIFEST_FILE]: manifest(),
			};
			for (let i = 0; i < n; i++) out[`assets/img-${i}.png`] = PNG;
			return out;
		};
		const full = parseCardSkinPackage(pack(files(CARD_SKIN_LIMITS.maxAssets)));
		expect(full.ok).toBe(true);
		if (full.ok) expect(full.assets.size).toBe(CARD_SKIN_LIMITS.maxAssets);

		const over = parseCardSkinPackage(pack(files(CARD_SKIN_LIMITS.maxAssets + 1)));
		expect(over.ok).toBe(false);
		if (over.ok) return;
		expect((over.issues ?? [over]).map((issue) => issue.message).join()).toContain(
			String(CARD_SKIN_LIMITS.maxAssets),
		);
	});

	it("macOS 打包垃圾静默忽略(用户自己压的包十有八九带)", () => {
		const r = parseCardSkinPackage(
			pack({
				[CARD_SKIN_MANIFEST_FILE]: manifest(),
				"__MACOSX/._card-skin.json": strToU8("junk"),
				".DS_Store": strToU8("junk"),
				"assets/.DS_Store": strToU8("junk"),
			}),
		);
		expect(r.ok).toBe(true);
	});
});

/**
 * 压缩炸弹的第一道闸:**解压前**按 zip 头声明的数量 / 大小预筛。
 *
 * 数量与清单体积两条拿真包打;总量那条不拿 70MB 的真包打 —— 那道闸是共用的
 * `openZipEntries`,把上限调小一样问得出「它会不会红」,而卡片皮肤传给它的两个数
 * 由上面那条「多一份就拒」与清单体积那条钉着。
 */
describe("zip bomb 两道闸", () => {
	it("公共解包只返回有效文件:目录和 macOS 垃圾不占数量或总大小额度", () => {
		const content = new Uint8Array([1, 2]);
		const zip = zipSync({
			"a.bin": content,
			"folder/": new Uint8Array(),
			"__MACOSX/._a.bin": new Uint8Array(8),
			".DS_Store": new Uint8Array(8),
			"nested/.DS_Store": new Uint8Array(8),
		});
		expect(openZipEntries(zip, { maxFiles: 1, maxTotalBytes: 2 })).toEqual({
			ok: true,
			entries: { "a.bin": content },
		});
	});

	it("公共解包拒绝损坏包,保留格式错误原因", () => {
		expect(openZipEntries(strToU8("这不是 zip"), { maxFiles: 1, maxTotalBytes: 2 })).toEqual({
			ok: false,
			code: "invalid",
			message: "不是合法的 zip 文件",
		});
	});

	it("公共解包条目数超限,保留数量上限原因", () => {
		const zip = zipSync({ "a.bin": new Uint8Array(1), "b.bin": new Uint8Array(1) });
		expect(openZipEntries(zip, { maxFiles: 1, maxTotalBytes: 2 })).toEqual({
			ok: false,
			code: "invalid",
			message: "包内文件太多(上限 1 个)",
		});
	});

	/**
	 * 断言得盯住**是哪道闸开的口**,而且**不许引用实现里那个常量**:
	 *
	 * - 只问 `ok:false` 的话,把条目数那道整个拆掉都不会红 —— 夹带文件与超量资产各自
	 *   也会让它 false。所以它得是**唯一**那条错误(那正是「解压前就停手」的可观测形状)。
	 * - 条目数从 `MAX_CARD_SKIN_PACKAGE_FILES` 现算的话,把常量改成 9999 连包都跟着
	 *   变大,测试照样绿(实测,2026-09-13)—— 数量只从契约的 `maxAssets` 推。
	 */
	it("条目数超上限 → 解压前就拒,而且是唯一那条错误", () => {
		const files: Record<string, Uint8Array> = { "evil.sh": strToU8("rm -rf /") };
		for (let i = 0; i < CARD_SKIN_LIMITS.maxAssets + 3; i++) files[`assets/img-${i}.png`] = PNG;
		const r = parseCardSkinPackage(zipSync(files));
		expect(r.ok).toBe(false);
		if (r.ok) return;
		expect((r.issues ?? [r]).map((issue) => issue.message)).toHaveLength(1);
		expect((r.issues ?? [r]).map((issue) => issue.message)[0]).toContain("包内文件太多");
	});

	it("清单本身过大 → 拒(它和资产不是一条线)", () => {
		const huge = strToU8(`{}${" ".repeat(MAX_CARD_SKIN_MANIFEST_BYTES)}`);
		const r = parseCardSkinPackage(zipSync({ [CARD_SKIN_MANIFEST_FILE]: huge }));
		expect(r.ok).toBe(false);
		if (r.ok) return;
		expect((r.issues ?? [r]).map((issue) => issue.message).join()).toContain(
			CARD_SKIN_MANIFEST_FILE,
		);
	});

	it("声明的解压总量超上限 → 解压前就拒", () => {
		const zip = zipSync({ "a.bin": new Uint8Array(4096), "b.bin": new Uint8Array(4096) });
		expect(openZipEntries(zip, { maxFiles: 10, maxTotalBytes: 8192 }).ok).toBe(true);
		const r = openZipEntries(zip, { maxFiles: 10, maxTotalBytes: 4096 });
		expect(r).toEqual({ ok: false, code: "invalid", message: "包解压后总大小超限" });
	});
});

describe("checkCardSkinPackage:清单层", () => {
	it("CSS 归一后超限保留根及块的逐条路径与原文", () => {
		const css = ".a{color:red}".repeat(1000);
		const result = checkCardSkinPackage(
			manifest({
				cards: {
					live: {
						width: 600,
						css,
						blocks: [
							{
								id: "note",
								kind: "custom",
								grid: { row: 1, column: 1, span: 12 },
								html: "<p>note</p>",
								css,
							},
						],
					},
				},
			}),
			new Set(),
		);
		expect(result).toEqual(
			expect.objectContaining({
				ok: false,
				code: "invalid",
				issues: [
					"cards.live.css: 清洗后的 CSS 超过 16KB 上限",
					"cards.live.blocks[0]「note」.css: 清洗后的 CSS 超过 16KB 上限",
				].map((message) => ({ message })),
			}),
		);
	});

	it("HTML 多条拒绝保留块路径、原文和顺序", () => {
		const result = checkCardSkinPackage(
			manifest({
				cards: {
					live: {
						width: 600,
						blocks: [
							{
								id: "note",
								kind: "custom",
								grid: { row: 1, column: 1, span: 12 },
								html: "<p>{missing.one} {missing.two} {missing.one}</p>",
							},
						],
					},
				},
			}),
			new Set(),
		);
		expect(result).toEqual(
			expect.objectContaining({
				ok: false,
				code: "invalid",
				issues: [
					"cards.live.blocks[0]「note」.html: 占位符「{missing.one}」不在 live 卡的字段表里",
					"cards.live.blocks[0]「note」.html: 占位符「{missing.two}」不在 live 卡的字段表里",
				].map((message) => ({ message })),
			}),
		);
	});

	it("形状不对 → 拒,错误指得出是哪个块", () => {
		const r = checkCardSkinPackage(
			manifest({
				cards: {
					live: {
						width: 600,
						blocks: [
							{
								id: "nope",
								kind: "builtin",
								builtin: "不存在的块",
								grid: { row: 1, column: 1, span: 12 },
							},
						],
					},
				},
			}),
			new Set(),
		);
		expect(r.ok).toBe(false);
		if (r.ok) return;
		expect((r.issues ?? [r]).map((issue) => issue.message).join()).toContain("不存在的块");
	});

	/**
	 * 这条是这一组的主角:**存盘的是洗过的产物**。
	 *
	 * 装一个同时带 `[data-bn="evilhook"]{}`(表上没有的挂点 —— 自 2026-09-13「开放重写」
	 * 起,自由的是挂点**之外**的段,挂点本身仍按块对表)与 `<script>` 的包 —— 产物里
	 * 两样都不许剩,而且得有 warning 说出去,否则作者只会看见「装上了、没生效」。
	 */
	it("CSS 与 HTML 的清洗产物写回 manifest,并各自留下 warning", () => {
		const r = open(
			pack({
				[CARD_SKIN_MANIFEST_FILE]: manifest({
					cards: {
						// 用动态卡的视频封面照 —— 直播卡拆成原子块之后一个挂点都不剩了,
						// 而这条要照的正是「块内部的挂点会被关回块里」(决策 8 的 2026-09-18 🔗)。
						post: {
							width: 600,
							css: '[data-bn="glass"]{border-radius:12px}[data-bn="evilhook"]{color:red}',
							blocks: [
								{
									id: "video-cover",
									kind: "builtin",
									builtin: "videoCover",
									grid: { row: 1, column: 1, span: 12 },
									css: '[data-bn="image"]{border-radius:8px}[data-bn="evilhook"]{color:red}',
								},
								{
									id: "note",
									kind: "custom",
									grid: { row: 2, column: 1, span: 12 },
									html: '<div class="note">{creator.name}</div><script>alert(1)</script>',
								},
							],
						},
					},
				}),
			}),
		);
		expect(r.ok).toBe(true);
		if (!r.ok) return;
		const card = r.manifest.cards.post;
		expect(card?.css).toBe('[data-bn="glass"]{border-radius:12px}');
		const [cover, note] = card?.blocks ?? [];
		// 块级 CSS 的产物带着归一后的 self 前缀(2026-09-13「开放重写」):`image` 是
		// 块内部的挂点、不能打头,清洗时补 `[data-bn="self"] ` 把它关回块里。
		expect(cover?.css).toBe('[data-bn="self"] [data-bn="image"]{border-radius:8px}');
		expect(note?.kind === "custom" ? note.html : "").toBe('<div class="note">{creator.name}</div>');
		expect(JSON.stringify(r.manifest)).not.toContain("evil");
		expect(JSON.stringify(r.manifest)).not.toContain("script");
		expect(r.warnings.join()).toContain("cards.post.css");
		expect(r.warnings.join()).toContain("script");
	});

	it("洗空的 CSS 当没写(不留空串字段),但不拒整包", () => {
		const r = checkCardSkinPackage(
			manifest({
				cards: {
					live: {
						width: 600,
						css: '[data-bn="evilhook"]{color:red}',
						blocks: [
							{
								id: "cover",
								kind: "builtin",
								builtin: "cover",
								grid: { row: 1, column: 1, span: 12 },
								css: '[data-bn="evilhook"]{color:red}',
							},
						],
					},
				},
			}),
			new Set(),
		);
		expect(r.ok).toBe(true);
		if (!r.ok) return;
		expect("css" in (r.manifest.cards.live ?? {})).toBe(false);
		expect("css" in (r.manifest.cards.live?.blocks[0] ?? {})).toBe(false);
	});

	it("自定义块的占位符指向不存在的字段 → 拒(不是留个空洞推到群里)", () => {
		const r = checkCardSkinPackage(
			manifest({
				cards: {
					live: {
						width: 600,
						blocks: [
							{
								id: "note",
								kind: "custom",
								grid: { row: 1, column: 1, span: 12 },
								html: "<div>{up.nickname}</div>",
							},
						],
					},
				},
			}),
			new Set(),
		);
		expect(r.ok).toBe(false);
		if (r.ok) return;
		expect((r.issues ?? [r]).map((issue) => issue.message).join()).toContain("up.nickname");
	});

	it("自定义块引用包内资产:在包里 → 留;不在 → 丢掉那个 <img> 并告警", () => {
		const html = '<div>{creator.name}<img src="asset:assets/logo.png" alt="logo"></div>';
		const card = (h: string) => ({
			live: {
				width: 600,
				blocks: [{ id: "note", kind: "custom", grid: { row: 1, column: 1, span: 12 }, html: h }],
			},
		});

		const kept = checkCardSkinPackage(
			manifest({ cards: card(html) }),
			new Set(["assets/logo.png"]),
		);
		expect(kept.ok).toBe(true);
		if (kept.ok) {
			const block = kept.manifest.cards.live?.blocks[0];
			expect(block?.kind === "custom" ? block.html : "").toContain("asset:assets/logo.png");
		}

		const dropped = checkCardSkinPackage(manifest({ cards: card(html) }), new Set());
		expect(dropped.ok).toBe(true);
		if (!dropped.ok) return;
		const block = dropped.manifest.cards.live?.blocks[0];
		expect(block?.kind === "custom" ? block.html : "").not.toContain("img");
		expect(dropped.warnings.join()).toContain("assets/logo.png");
	});

	// 「backgroundImage 指错」那两条已随 `variables` 一起退役(2026-09-14 主人拍板):整项
	// 都不读了,没有「指错」可言。它的守卫搬到下面「退役的 variables」那一节 —— 钉的换成
	// 「指着不存在的资产也不再是错」,免得这条路以后被人当成还在。

	it("默认皮肤一字不改地过门 —— 它是格式够不够用的验收门(ADR-0014 决策 5)", () => {
		const raw = structuredClone(DEFAULT_CARD_SKIN);
		const r = checkCardSkinPackage(raw, new Set());
		expect(r.ok).toBe(true);
		if (!r.ok) return;
		expect(r.warnings).toEqual([]);
		expect(r.manifest.cards).toEqual(DEFAULT_CARD_SKIN.cards);
	});

	it("清洗不动调用方那份 raw(原对象一字不改)", () => {
		const raw = manifest({
			cards: {
				live: {
					width: 600,
					css: ".evil{color:red}",
					blocks: [
						{
							id: "cover",
							kind: "builtin",
							builtin: "cover",
							grid: { row: 1, column: 1, span: 12 },
						},
					],
				},
			},
		});
		const before = JSON.stringify(raw);
		expect(checkCardSkinPackage(raw, new Set()).ok).toBe(true);
		expect(JSON.stringify(raw)).toBe(before);
	});
});

describe("checkCardSkinPackage:资产变量与皮肤字体的引用(ADR-0014 决策 13 的 🔗)", () => {
	const withAssets = (over: Record<string, unknown>) =>
		manifest({
			cards: {
				live: {
					width: 600,
					blocks: [
						{
							id: "cover",
							kind: "builtin",
							builtin: "cover",
							grid: { row: 1, column: 1, span: 12 },
						},
					],
					...over,
				},
			},
		});

	it("根 / 块的 assets 表指向包里真有的资产 → ok", () => {
		const r = open(
			pack({
				[CARD_SKIN_MANIFEST_FILE]: withAssets({
					assets: { hud: "asset:assets/hud.png" },
					blocks: [
						{
							id: "cover",
							kind: "builtin",
							builtin: "cover",
							grid: { row: 1, column: 1, span: 12 },
							assets: { tex: "asset:assets/hud.png" },
						},
					],
				}),
				"assets/hud.png": PNG,
			}),
		);
		expect(r.ok).toBe(true);
	});

	it("assets 表指了包里没有的资产 → 拒,错误里点名变量与文件", () => {
		const r = open(
			pack({ [CARD_SKIN_MANIFEST_FILE]: withAssets({ assets: { hud: "asset:assets/nope.png" } }) }),
		);
		expect(r.ok).toBe(false);
		if (!r.ok)
			expect((r.issues ?? [r]).map((issue) => issue.message).join()).toMatch(
				/assets\.hud.*assets\/nope\.png/,
			);
	});

	it("fonts 指向包里的字体 → ok;指向不存在的 / 指向图片 → 拒", () => {
		const good = open(
			pack({
				[CARD_SKIN_MANIFEST_FILE]: manifest({
					fonts: [{ family: "Orbitron", asset: "asset:assets/orb.woff2" }],
				}),
				"assets/orb.woff2": WOFF2,
			}),
		);
		expect(good.ok).toBe(true);
		const missing = open(
			pack({
				[CARD_SKIN_MANIFEST_FILE]: manifest({
					fonts: [{ family: "Orbitron", asset: "asset:assets/orb.woff2" }],
				}),
			}),
		);
		expect(missing.ok).toBe(false);
		if (!missing.ok)
			expect((missing.issues ?? [missing]).map((issue) => issue.message).join()).toMatch(
				/fonts\[0\].*orb\.woff2/,
			);
		const notFont = open(
			pack({
				[CARD_SKIN_MANIFEST_FILE]: manifest({
					fonts: [{ family: "Orbitron", asset: "asset:assets/hud.png" }],
				}),
				"assets/hud.png": PNG,
			}),
		);
		expect(notFont.ok).toBe(false);
		if (!notFont.ok)
			expect((notFont.issues ?? [notFont]).map((issue) => issue.message).join()).toContain(
				"不是字体",
			);
	});
});

/**
 * **旋钮声明与 CSS 引用对表**(ADR-0014 决策 16 的 🔗,2026-09-14)。两边都只出 warning ——
 * 拧不动的旋钮画不坏卡,但作者一定想知道。判据是「把对表删掉,这几条红」。
 */
describe("旋钮声明与 css 引用对表", () => {
	const withKnobs = (knobs: unknown, css: string): unknown => ({
		schemaVersion: 2,
		dataVersion: 2,
		name: "旋钮皮肤",
		knobs,
		cards: {
			live: {
				width: 600,
				css,
				blocks: [
					{ id: "t", kind: "builtin", builtin: "title", grid: { row: 1, column: 1, span: 12 } },
				],
			},
		},
	});
	const ACCENT = [{ key: "accent", label: "主色", type: "color", default: "#fb7299" }];

	it("声明了、也用了 → 一句 warning 都没有", () => {
		const res = checkCardSkinPackage(
			withKnobs(ACCENT, '[data-bn="frame"]{color:var(--bn-knob-accent,#fb7299)}'),
			new Set(),
		);
		expect(
			res.ok,
			res.ok ? "" : (res.issues ?? [res]).map((issue) => issue.message).join(" / "),
		).toBe(true);
		if (!res.ok) throw new Error("unreachable");
		expect(res.warnings.filter((w) => w.includes("knob"))).toEqual([]);
	});

	it("css 用了但没声明 → warning(那个变量永远不会被注入)", () => {
		const res = checkCardSkinPackage(
			withKnobs(undefined, '[data-bn="frame"]{color:var(--bn-knob-accent,#fb7299)}'),
			new Set(),
		);
		expect(res.ok).toBe(true);
		if (!res.ok) throw new Error("unreachable");
		expect(res.warnings.join()).toContain("没声明");
	});

	it("声明了但没人用 → warning(面板上多一根拧不动的滑杆)", () => {
		const res = checkCardSkinPackage(
			withKnobs(ACCENT, '[data-bn="frame"]{color:#fb7299}'),
			new Set(),
		);
		expect(res.ok).toBe(true);
		if (!res.ok) throw new Error("unreachable");
		expect(res.warnings.join()).toContain("不会有反应");
	});

	it("块级 css 里的引用也算数", () => {
		const m = withKnobs(ACCENT, '[data-bn="frame"]{color:#fb7299}') as {
			cards: { live: { blocks: Array<Record<string, unknown>> } };
		};
		m.cards.live.blocks[0] = {
			...(m.cards.live.blocks[0] as Record<string, unknown>),
			css: '[data-bn="self"]{color:var(--bn-knob-accent,#fb7299)}',
		};
		const res = checkCardSkinPackage(m, new Set());
		expect(res.ok).toBe(true);
		if (!res.ok) throw new Error("unreachable");
		expect(res.warnings.filter((w) => w.includes("knob"))).toEqual([]);
	});
});

/**
 * **`variables` / `variablesByKind` 随格式版本 2 删除**(㉔e)。
 *
 * 它是旋钮出现**之前**的设计,从来没被接进渲染;从前「留字段 + 清洗时丢弃」只为让老皮肤装得进来。格式版本抬到 2
 * 之后老包整份拒收,这两个字段就不必再留 —— 清单是 `.strict()` 的,版本 2 的包里再写它就是未知键。
 * 验红:把 `variables` 加回清单 schema,第一条红。
 */
describe("已删除的 variables / variablesByKind", () => {
	const withVars = (extra: Record<string, unknown>, version = 2) => ({
		schemaVersion: version,
		dataVersion: version,
		name: "皮肤",
		cards: {},
		...extra,
	});

	it("版本 2 的包里写了它 → 拒,错误点名那个键", () => {
		const res = checkCardSkinPackage(withVars({ variables: { font: "Menlo" } }), new Set());
		expect(res.ok).toBe(false);
		if (res.ok) return;
		expect((res.issues ?? [res]).map((issue) => issue.message).join("\n")).toContain("variables");
		const byKind = checkCardSkinPackage(
			withVars({ variablesByKind: { live: { glassOpacity: 0.5 } } }),
			new Set(),
		);
		expect(byKind.ok).toBe(false);
	});

	it("版本 1 的老包(带着它)→ 只有「旧版本」那一句,不被未知键的报错淹没", () => {
		const res = checkCardSkinPackage(withVars({ variables: { font: "Menlo" } }, 1), new Set());
		expect(res.ok).toBe(false);
		if (res.ok) return;
		expect((res.issues ?? [res]).map((issue) => issue.message)).toEqual([
			"这是旧版本的卡片皮肤，1.0 起卡片皮肤的格式变了，需要重新制作。",
		]);
	});

	it("没写它的版本 2 包照常装进来", () => {
		const res = checkCardSkinPackage(withVars({}), new Set());
		expect(res.ok).toBe(true);
	});
});

/**
 * **整张卡的 svg `id` 是一个命名空间**(ADR-0014 决策 11 的 🔗 记的那笔欠账)。
 *
 * 清洗器一次只看一个块,查不了跨块重名;而渲染出来的是**一份文档**,`url(#g)` 只认文档序
 * 里的第一个 —— 两个块各写一个 `id="g"` 的渐变,第二个块会静静用上第一个块的那份。
 * 汇总放在这一层:只有它同时看得见一张卡的所有块。
 *
 * 是 warning 不是 error:重名画出来的不是废卡,只是「不是你想要的那个渐变」,而拒整包会
 * 让一套只是随手起名撞了的皮肤装不进来。
 */
describe("跨块的 svg id 重名", () => {
	const withBlocks = (blocks: Array<Record<string, unknown>>) =>
		open(
			pack({
				[CARD_SKIN_MANIFEST_FILE]: manifest({ cards: { live: { width: 600, blocks } } }),
			}),
		);

	const svgBlock = (id: string, gradientId: string) => ({
		id,
		kind: "custom",
		grid: { row: 1, column: 1, span: 12 },
		html: `<svg viewBox="0 0 10 10"><defs><linearGradient id="${gradientId}"/></defs><rect fill="url(#${gradientId})"/></svg>`,
	});

	it("两个块撞同一个 id → 报出来,并且说得出是哪两个块", () => {
		const r = withBlocks([svgBlock("a", "g"), svgBlock("b", "g")]);
		expect(r.ok).toBe(true);
		if (!r.ok) return;
		const hit = r.warnings.filter((w) => w.includes("「g」"));
		expect(hit.length).toBe(1);
		expect(hit[0]).toContain("a");
		expect(hit[0]).toContain("b");
	});

	it("各起各的名字就不吭声", () => {
		const r = withBlocks([svgBlock("a", "ga"), svgBlock("b", "gb")]);
		expect(r.ok).toBe(true);
		if (!r.ok) return;
		expect(r.warnings.filter((w) => w.includes("id"))).toEqual([]);
	});

	it("重名不拒包 —— 它是 warning", () => {
		expect(withBlocks([svgBlock("a", "g"), svgBlock("b", "g")]).ok).toBe(true);
	});

	it("同一个块里自己撞自己也算 —— 命名空间是整张卡,不是每个块一份", () => {
		const r = withBlocks([
			{
				id: "solo",
				kind: "custom",
				grid: { row: 1, column: 1, span: 12 },
				html: '<svg viewBox="0 0 10 10"><linearGradient id="g"/><linearGradient id="g"/></svg>',
			},
		]);
		expect(r.ok).toBe(true);
		if (!r.ok) return;
		expect(r.warnings.filter((w) => w.includes("「g」")).length).toBe(1);
	});
});

it("v3 样式只能写挂点允许的属性，v2 不接受新键", () => {
	const m = { schemaVersion: 3, dataVersion: 2, name: "Test", cards: {} };
	const styles = { all: { author: { color: "#abcdef" } } };
	expect(checkCardSkinPackage({ ...m, styles }, new Set()).ok).toBe(true);
	expect(checkCardSkinPackage({ ...m, schemaVersion: 2, styles }, new Set()).ok).toBe(false);
	for (const author of [
		{ color: "#000000}body{display:none" },
		{ radius: 5 },
		{ gridColumn: "1" },
		{ size: 800 },
	]) {
		expect(checkCardSkinPackage({ ...m, styles: { all: { author } } }, new Set()).ok).toBe(false);
	}
});

it("对齐与字族按字段校验，旧包不会静默接受新布局", () => {
	const block = {
		kind: "builtin",
		builtin: "creatorName",
		id: "author",
		grid: { row: 1, column: 1, span: 4 },
	};
	function allowed(schemaVersion: number, x: string, font: string) {
		return checkCardSkinPackage(
			{
				schemaVersion,
				name: "Test",
				dataVersion: 2,
				cards: { live: { width: 600, blocks: [{ ...block, align: { x } }] } },
				...(font ? { styles: { all: { author: { font } } } } : {}),
			},
			new Set(),
		).ok;
	}
	expect(allowed(3, "end", "serif")).toBe(true);
	expect(allowed(2, "end", "")).toBe(false);
	expect(allowed(3, "end;display:none", "")).toBe(false);
	expect(allowed(3, "end", "x;display:none")).toBe(false);
});

it("画布的层次、定位和单块样式经装包及再次导出保留，越界样式不能夹带 CSS", () => {
	const canvas = {
		layout: { mode: "free" },
		height: 420,
		layers: [{ id: "cover", width: 400, height: 250, pin: { x: 12, y: 20, h: "right" } }],
	};
	const cover = {
		id: "cover",
		kind: "builtin",
		builtin: "cover",
		grid: { row: 1, column: 1, span: 12 },
		styles: { media: { radius: 8 } },
	};
	const skin = manifest({
		schemaVersion: 3,
		cards: { live: { width: 600, blocks: [cover], canvas } },
	});
	const checked = open(pack({ [CARD_SKIN_MANIFEST_FILE]: skin }));
	if (!checked.ok) throw new Error(checked.message);
	expect(checked.manifest).toEqual(skin);
	expect(
		open(pack({ [CARD_SKIN_MANIFEST_FILE]: JSON.parse(JSON.stringify(checked.manifest)) })),
	).toEqual(checked);
	Object.assign(canvas.layers[0] ?? {}, { background: "url(https://example.test)" });
	expect(open(pack({ [CARD_SKIN_MANIFEST_FILE]: skin })).ok).toBe(false);
});

it("拒绝两份清单、没有对应卡的源码、模板和布局冲突、未升级的旧卡及越界的挂点值", () => {
	const plain = manifest({ schemaVersion: 3, cards: { live: { width: 600 } } });
	const html = strToU8('<p bn-hook="主播">{creator.name}</p>');
	const invalidCases: Parameters<typeof pack>[0][] = [
		{ "manifest.json": plain, "card-skin.json": plain, "live.html": html },
		{ "manifest.json": plain, "post.html": html },
		{ "manifest.json": plain, "live.css": strToU8("p{color:red}") },
		{ "manifest.json": manifest({ schemaVersion: 3 }), "live.html": html },
		{ "manifest.json": manifest({ cards: { live: { width: 600 } } }), "live.html": html },
		{
			"manifest.json": manifest({
				schemaVersion: 3,
				cards: { live: { width: 600, templateStyles: { 主播: { size: 888 } } } },
			}),
			"live.html": html,
		},
	];
	for (const files of invalidCases) expect(open(pack(files)).ok).toBe(false);
});

describe("整卡模板包的导入提示", () => {
	const cases: Parameters<typeof pack>[0][] = [
		{ "live.html": strToU8("<p>hi</p>") },
		{ "manifest.json": strToU8("{") },
		{ "extra.html": strToU8("no"), "manifest.json": manifest() },
	];
	it.each(cases)("按新包的文件名提示遗漏、解析错误及不支持的文件", (files) => {
		const result = parseCardSkinPackage(pack(files));
		if (result.ok) throw Error("unexpected success");
		expect(result.message).toContain("manifest.json");
		expect(result.message).not.toContain("card-skin.json");
	});
	it.each([
		["live.html", CARD_SKIN_LIMITS.maxTemplateBytes],
		["live.css", CARD_SKIN_LIMITS.maxCssBytes],
		["shared.css", CARD_SKIN_LIMITS.maxCssBytes],
	] as const)("超限时指出 %s 的实际大小限制", (file, limit) => {
		const result = parseCardSkinPackage(
			pack({ "manifest.json": manifest(), [file]: new Uint8Array(limit + 1) }),
		);
		if (result.ok) throw Error("unexpected success");
		expect(result.message).toContain(file);
		expect(result.message).toContain(String(limit / 1024));
	});
});

describe("模板片段与数据绑定", () => {
	const files = (html: string, partial = '<strong onclick="unsafe()">{creator.name}</strong>') =>
		pack({
			"manifest.json": manifest({ schemaVersion: 3, cards: { post: { width: 600, blocks: [] } } }),
			"post.html": strToU8(html),
			"partials/byline.html": strToU8(partial),
		});
	const use = '<div bn-include="byline"></div>';
	it("按引用卡种清洗共享片段并保留分文件往返", () => {
		const first = open(
			files(
				use +
					'<div bn-if="post.isLocked">{locked.hint}</div><div bn-else><p bn-rich="post.text"></p><div bn-state="attachment.state" bn-for="attachment.goods"><img src="{item.cover}">{item.title}</div></div>',
			),
		);
		if (!first.ok) throw Error(first.message);
		expect(first.manifest.partials?.byline).toBe("<strong>{creator.name}</strong>");
		const split = cardSkinFiles(first.manifest);
		expect(split["partials/byline.html"]).toBeDefined();
		const second = open(zipSync(split));
		if (!second.ok) throw Error(second.message);
		expect(second.manifest).toEqual(first.manifest);
	});
	it.each([
		use,
		'<div bn-include="absent"></div>',
		'<p bn-rich="post.text"></p><p bn-rich="post.text"></p>',
		"<div bn-else>x</div>",
		'<div bn-state="creator.name"></div>',
		'<p bn-rich="creator.name"></p>',
		"<p bn-cloud></p>",
		'<b bn-for="attachment.goods">{item.src}</b>',
		'<div bn-for="board.rows"></div>',
		"<div>{live.title}</div>",
		'<div bn-block="attachment"></div>',
	])("拒绝循环、错误上下文和带样式的旧指令 %s", (fragment) => {
		expect(open(files(use, fragment)).ok).toBe(false);
	});
});
