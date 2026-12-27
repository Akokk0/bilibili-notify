/**
 * 卡片皮肤库(ADR-0014 决策 2 / 5)。
 *
 * 这一组钉三件盘上的事:**内置那份是索引外的第八套**(列得出、拿得到、复制得了、
 * 删不掉存不了)、**落盘的是洗过的产物**、**一份坏皮肤不拖死 init**。往返(导出 → 再装
 * 回来内容一致)单独一条 —— 那是「主人把皮肤发给别人」这件事的全部依据。
 *
 * 全程在 `mkdtemp` 的临时目录里跑,一个字节都不碰真实 dataDir。
 */

import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	CARD_SKIN_LIMITS,
	DEFAULT_CARD_SKIN,
	DEFAULT_CARD_SKIN_ID,
} from "@bilibili-notify/internal";
import { strToU8, unzipSync, zipSync } from "fflate";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { i18n } from "../../i18n/index.js";
import { CARD_SKIN_MANIFEST_FILE } from "../package.js";
import { CardSkinPackageError, CardSkinStore } from "../store.js";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function manifest(extra?: Record<string, unknown>): Record<string, unknown> {
	return {
		schemaVersion: 2,
		dataVersion: 2,
		name: "测试卡片皮肤",
		author: "伦伦酱",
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

function pack(
	m: Record<string, unknown> = manifest(),
	assets: Record<string, Uint8Array> = {},
): Uint8Array {
	return zipSync({ [CARD_SKIN_MANIFEST_FILE]: strToU8(JSON.stringify(m)), ...assets });
}

let dir: string;
let store: CardSkinStore;

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "bn-card-skins-"));
	store = new CardSkinStore({ dir });
	await store.init();
});

afterEach(async () => {
	await rm(dir, { recursive: true, force: true });
});

describe("init 与内置那份", () => {
	it.each([
		[
			"en",
			{
				reserved: "This ID is reserved for the built-in skin; the directory will not be loaded.",
				invalid: "Invalid manifest (",
				reason:
					"This card skin was made with a newer version of BN. Update BN before installing it.",
			},
		],
		[
			"ja",
			{
				reserved: "このIDは内蔵スキン用に予約されているため、このディレクトリは読み込みません。",
				invalid: "マニフェストが不正です（",
				reason:
					"このカードスキンは新しいバージョンのBNで作成されています。BNを最新版に更新してからインストールしてください。",
			},
		],
		[
			"zh-TW",
			{
				reserved: "此 ID 保留給內建外觀，此目錄不會載入。",
				invalid: "清單格式無效（",
				reason: "此卡片皮膚使用較新版本的 BN 製作，請先將 BN 更新至最新版再安裝。",
			},
		],
	] as const)(
		"localizes skipped directory warnings in %s while preserving valid and invalid resources",
		async (locale, w) => {
			const previous = i18n.state();
			try {
				i18n.set({ locale, voice: "plain" });
				const good = await store.install(pack(manifest({ name: "Original good skin" })));
				for (const name of ["default", "original-bad"])
					await mkdir(join(dir, name), { recursive: true });
				await writeFile(join(dir, "default", CARD_SKIN_MANIFEST_FILE), JSON.stringify(manifest()));
				await writeFile(
					join(dir, "original-bad", CARD_SKIN_MANIFEST_FILE),
					JSON.stringify(manifest({ schemaVersion: 99 })),
				);
				const reopened = new CardSkinStore({ dir });
				await reopened.init();
				const warnings = reopened.warnings().join("\n");
				for (const phrase of ["default", "original-bad", w.reserved, w.invalid, w.reason])
					expect(warnings).toContain(phrase);
				expect(reopened.list().map((skin) => skin.id)).toEqual([DEFAULT_CARD_SKIN_ID, good.id]);
				expect(reopened.get(good.id)?.name).toBe("Original good skin");
				expect(await readdir(dir)).toEqual(
					expect.arrayContaining(["default", "original-bad", good.id]),
				);
			} finally {
				i18n.set(previous);
			}
		},
	);

	it.each([
		[
			"en",
			{
				font: "Font Original Family",
				prefix: "“assets/original.png” is still in use (",
				card: "live card asset variables",
				block: "live card block “raw-block”",
				html: "HTML of live card block “raw-html”",
				generic: "The manifest still contains references",
			},
		],
		[
			"ja",
			{
				font: "フォント Original Family",
				prefix: "「assets/original.png」はまだ使用中です（",
				card: "liveカードの素材変数",
				block: "liveカードのブロック「raw-block」",
				html: "liveカードのブロック「raw-html」のHTML",
				generic: "マニフェスト内に参照が残っています",
			},
		],
		[
			"zh-TW",
			{
				font: "字型 Original Family",
				prefix: "「assets/original.png」仍被使用（",
				card: "live 卡片的素材變數",
				block: "live 卡片的區塊「raw-block」",
				html: "live 卡片的區塊「raw-html」的 HTML",
				generic: "清單中仍有其他位置引用此素材",
			},
		],
	] as const)(
		"localizes asset reference protection in %s while retaining family names and block IDs",
		async (locale, w) => {
			const previous = i18n.state();
			try {
				i18n.set({ locale, voice: "plain" });
				const ref = "asset:assets/original.png";
				const { id } = await store.install(
					pack(
						manifest({
							fonts: [{ family: "Original Family", asset: "asset:assets/original.ttf" }],
							cards: {
								live: {
									width: 600,
									assets: { art: ref },
									blocks: [
										{
											id: "raw-block",
											kind: "builtin",
											builtin: "cover",
											grid: { row: 1, column: 1, span: 12 },
											assets: { art: ref },
										},
										{
											id: "raw-html",
											kind: "custom",
											grid: { row: 2, column: 1, span: 12 },
											html: `<img src="${ref}">`,
										},
									],
								},
							},
						}),
						{ "assets/original.png": PNG, "assets/original.ttf": new Uint8Array([0, 1, 0, 0]) },
					),
				);
				await expect(store.removeAsset(id, "assets/original.ttf")).rejects.toThrow(w.font);
				const error = await store.removeAsset(id, "assets/original.png").catch((e) => e);
				expect(error).toBeInstanceOf(CardSkinPackageError);
				expect(error.code).toBe("conflict");
				for (const phrase of [w.prefix, w.card, w.block, w.html])
					expect(error.message).toContain(phrase);
				expect(await store.readAsset(id, "assets/original.png")).toEqual(PNG);
				const generic = await store.install(
					pack(manifest({ description: `Original reference ${ref}` }), {
						"assets/original.png": PNG,
					}),
				);
				await expect(store.removeAsset(generic.id, "assets/original.png")).rejects.toThrow(
					w.generic,
				);
				expect(await store.readAsset(generic.id, "assets/original.png")).toEqual(PNG);
			} finally {
				i18n.set(previous);
			}
		},
	);

	it.each([
		[
			"en",
			{
				invalid:
					"“bad.svg” is not a supported skin asset. Use png, jpg, webp, gif, woff2, woff, ttf or otf; names may contain lowercase letters, digits, ., _ and -.",
				size: "“large.png” is too large. Each asset must be at most 5 MB.",
				duplicate:
					"An asset named “original.png” already exists. Remove it before uploading another.",
				name: "Invalid asset name",
				count:
					"This skin already has 12 assets (limit: 12). Remove unused assets before uploading more.",
			},
		],
		[
			"ja",
			{
				invalid:
					"「bad.svg」はスキン素材として使えません。png / jpg / webp / gif / woff2 / woff / ttf / otfに対応し、名前には英小文字、数字、.、_、-を使えます。",
				size: "「large.png」が大きすぎます。素材1個の上限は5 MBです。",
				duplicate:
					"「original.png」という素材はすでにあります。先に削除してからアップロードしてください。",
				name: "素材名が不正です",
				count:
					"このスキンにはすでに12個の素材があります（上限12個）。不要な素材を削除してからアップロードしてください。",
			},
		],
		[
			"zh-TW",
			{
				invalid:
					"「bad.svg」無法作為外觀素材，僅支援 png / jpg / webp / gif 與 woff2 / woff / ttf / otf，名稱僅限小寫英文字母、數字、.、_、-。",
				size: "「large.png」過大，單份素材上限為 5 MB。",
				duplicate: "已存在名為「original.png」的素材，請先刪除再上傳。",
				name: "素材名稱無效",
				count: "此外觀已有 12 份素材，上限為 12 份，請先刪除不需要的素材再上傳。",
			},
		],
	] as const)(
		"localizes asset validation in %s while rejecting overwrites and preserving counts",
		async (locale, w) => {
			const previous = i18n.state();
			try {
				i18n.set({ locale, voice: "plain" });
				const { id } = await store.install(pack());
				await expect(store.addAsset(id, "bad.svg", PNG)).rejects.toThrow(w.invalid);
				await expect(
					store.addAsset(id, "large.png", new Uint8Array(5 * 1024 * 1024 + 1)),
				).rejects.toThrow(w.size);
				await store.addAsset(id, "original.png", PNG);
				await expect(store.addAsset(id, "original.png", new Uint8Array([1, 2]))).rejects.toThrow(
					w.duplicate,
				);
				await expect(store.removeAsset(id, "../original.png")).rejects.toThrow(w.name);
				for (let i = 0; i < 11; i++) await store.addAsset(id, `original-${i}.png`, PNG);
				await expect(store.addAsset(id, "extra.png", PNG)).rejects.toThrow(w.count);
				expect(await store.listAssets(id)).toHaveLength(12);
				expect(await store.readAsset(id, "assets/original.png")).toEqual(PNG);
			} finally {
				i18n.set(previous);
			}
		},
	);

	it.each([
		[
			"en",
			{
				remove: "The built-in default skin cannot be deleted. Duplicate it before editing.",
				add: "Assets cannot be added to the built-in default skin. Duplicate it before editing.",
				assets: "The built-in default skin has no stored assets.",
				save: "The built-in default skin cannot be edited directly. Duplicate it first.",
				summary: "This skin failed validation (2 issues).",
			},
		],
		[
			"ja",
			{
				remove: "内蔵の標準スキンは削除できません。編集するには先に複製してください。",
				add: "内蔵の標準スキンには素材を追加できません。編集するには先に複製してください。",
				assets: "内蔵の標準スキンには保存済みの素材がありません。",
				save: "内蔵の標準スキンは直接編集できません。先に複製してください。",
				summary: "このスキンが検証に通りませんでした（計2件）。",
			},
		],
		[
			"zh-TW",
			{
				remove: "無法刪除內建預設外觀，請先複製再修改。",
				add: "內建預設外觀無法新增素材，請先複製再修改。",
				assets: "內建預設外觀沒有儲存於磁碟的素材。",
				save: "內建預設外觀無法直接修改，請先複製。",
				summary: "此外觀未通過檢查（共 2 項）。",
			},
		],
	] as const)(
		"localizes builtin restrictions and validation summaries in %s without mutating builtin resources",
		async (locale, w) => {
			const previous = i18n.state();
			try {
				i18n.set({ locale, voice: "plain" });
				await expect(store.remove(DEFAULT_CARD_SKIN_ID)).rejects.toThrow(w.remove);
				await expect(store.addAsset(DEFAULT_CARD_SKIN_ID, "original.png", PNG)).rejects.toThrow(
					w.add,
				);
				await expect(
					store.removeAsset(DEFAULT_CARD_SKIN_ID, "assets/original.png"),
				).rejects.toThrow(w.assets);
				await expect(store.save(DEFAULT_CARD_SKIN_ID, manifest())).rejects.toThrow(w.save);
				expect(
					new CardSkinPackageError(["Original issue A", "Original issue B"]).toFailure(),
				).toEqual({
					ok: false,
					code: "invalid",
					message: w.summary,
					issues: [{ message: "Original issue A" }, { message: "Original issue B" }],
				});
				expect(store.list()).toHaveLength(1);
				expect(await readdir(dir)).toEqual([]);
			} finally {
				i18n.set(previous);
			}
		},
	);

	it.each([
		["en", "Original skin 原件 (copy)", "Skin not found: missing-skin", "Card skin not found"],
		[
			"ja",
			"Original skin 原件のコピー",
			"スキンが見つかりません：missing-skin",
			"カードスキンが見つかりません",
		],
		["zh-TW", "Original skin 原件 副本", "找不到外觀：missing-skin", "找不到卡片外觀"],
	] as const)(
		"localizes generated copies and missing-skin errors in %s without rewriting IDs or original names",
		async (locale, copyName, missing, missingAsset) => {
			const previous = i18n.state();
			try {
				i18n.set({ locale, voice: "plain" });
				const { id } = await store.install(pack(manifest({ name: "Original skin 原件" })));
				const copied = await store.duplicate(id);
				expect(store.get(copied.id)?.name).toBe(copyName);
				expect(store.get(id)?.name).toBe("Original skin 原件");
				await expect(store.duplicate("missing-skin")).rejects.toThrow(missing);
				await expect(store.exportZip("missing-skin")).rejects.toThrow(missing);
				await expect(store.remove("missing-skin")).rejects.toThrow(missing);
				await expect(store.save("missing-skin", manifest())).rejects.toThrow(missing);
				await expect(store.addAsset("missing-skin", "original.png", PNG)).rejects.toThrow(
					missingAsset,
				);
				await expect(store.removeAsset("missing-skin", "assets/original.png")).rejects.toThrow(
					missingAsset,
				);
			} finally {
				i18n.set(previous);
			}
		},
	);

	it.each([
		["zh-CN", ["背景渐变起色", "背景渐变止色", "玻璃白纱", "玻璃模糊", "字体", "卡片背景图"]],
		[
			"en",
			[
				"Gradient start color",
				"Gradient end color",
				"Glass white overlay",
				"Glass blur",
				"Font",
				"Card background image",
			],
		],
		[
			"ja",
			[
				"背景グラデーションの開始色",
				"背景グラデーションの終了色",
				"ガラスの白いオーバーレイ",
				"ガラスのぼかし",
				"フォント",
				"カードの背景画像",
			],
		],
		[
			"zh-TW",
			["背景漸層起始色", "背景漸層結束色", "玻璃白色遮罩", "玻璃模糊", "字型", "卡片背景圖片"],
		],
	] as const)(
		"can duplicate the builtin skin in %s and retain the saved copy after a language change",
		async (locale, labels) => {
			const previous = i18n.state();
			try {
				i18n.set({ locale, voice: "plain" });
				const { id } = await store.duplicate(DEFAULT_CARD_SKIN_ID, "Original copy 原文");
				const copy = store.get(id);
				expect(copy?.name).toBe("Original copy 原文");
				expect(copy?.knobs?.map((knob) => knob.label)).toEqual(labels);
				i18n.set({ locale: locale === "en" ? "ja" : "en", voice: "plain" });
				const reopened = new CardSkinStore({ dir });
				await reopened.init();
				expect(reopened.get(id)).toEqual(copy);
				expect(reopened.warnings()).toEqual([]);
			} finally {
				i18n.set(previous);
			}
		},
	);

	it("空目录(连目录都还没有)→ 只有内置那一套,摆在首位", async () => {
		const fresh = new CardSkinStore({ dir: join(dir, "还没建") });
		await fresh.init();
		const list = fresh.list();
		expect(list).toHaveLength(1);
		expect(list[0]).toMatchObject({
			id: DEFAULT_CARD_SKIN_ID,
			name: DEFAULT_CARD_SKIN.name,
			builtin: true,
		});
	});

	it("默认八张卡全部使用公开模板，导出再导入没有告警或隐式内置块", async () => {
		const original = store.get(DEFAULT_CARD_SKIN_ID);
		expect(original?.schemaVersion).toBe(3);
		expect(Object.keys(original?.cards ?? {})).toHaveLength(8);
		for (const card of Object.values(original?.cards ?? {})) {
			expect(card?.template).toContain("bn-hook");
			expect(card?.template).not.toContain("bn-block");
			expect(card?.blocks).toEqual([]);
		}
		const copy = await store.install(await store.exportZip(DEFAULT_CARD_SKIN_ID));
		expect(copy.warnings).toEqual([]);
		expect(store.get(copy.id)?.cards).toEqual(original?.cards);
	});
	it("get(default) 每次给一份拷贝 —— 调用方改它不该污染整个进程", () => {
		const a = store.get(DEFAULT_CARD_SKIN_ID);
		expect(a).toEqual(DEFAULT_CARD_SKIN);
		if (!a) return;
		a.name = "被改过了";
		if (a.cards.live) a.cards.live.template = "<div></div>";
		expect(store.get(DEFAULT_CARD_SKIN_ID)).toEqual(DEFAULT_CARD_SKIN);
		expect(DEFAULT_CARD_SKIN.name).toBe("默认");
	});

	it("不存在的 id → null,路径穿越的写法也一样", () => {
		expect(store.get("没有这套")).toBeNull();
		expect(store.get("../../etc")).toBeNull();
	});
});

describe("install", () => {
	it("装完:list / get 一致,盘上是 <id>/card-skin.json + assets/*", async () => {
		const { id, warnings } = await store.install(pack(manifest(), { "assets/bg.png": PNG }));
		expect(warnings).toEqual([]);

		const list = store.list();
		expect(list.map((s) => s.id)).toEqual([DEFAULT_CARD_SKIN_ID, id]);
		expect(list[1]).toMatchObject({ name: "测试卡片皮肤", author: "伦伦酱", builtin: false });
		// 清单文件的 mtime,带时区的 UTC ISO(ADR-0019 决策 62 下 4-05 的 🔗);内置那份不落盘,没有这一格。
		expect(list[1]?.updatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
		expect(list[0]).not.toHaveProperty("updatedAt");
		expect(store.get(id)?.name).toBe("测试卡片皮肤");

		expect(await readdir(join(dir, id))).toEqual(
			expect.arrayContaining([CARD_SKIN_MANIFEST_FILE, "assets"]),
		);
		expect(await readdir(join(dir, id, "assets"))).toEqual(["bg.png"]);
		expect(await store.readAsset(id, "assets/bg.png")).toEqual(PNG);
		// 暂存目录不许留下 —— 它会被下一次 init 当成半套皮肤;整个皮肤根目录里只该有这一套。
		expect(await readdir(dir)).toEqual([id]);
	});

	it("重启(重建一家店 init 一次)之后索引还在", async () => {
		const { id } = await store.install(pack());
		const reopened = new CardSkinStore({ dir });
		await reopened.init();
		expect(reopened.get(id)?.name).toBe("测试卡片皮肤");
		expect(reopened.warnings()).toEqual([]);
	});

	it("坏包一律抛 CardSkinPackageError,错误逐条带着", async () => {
		await expect(store.install(strToU8("这不是 zip"))).rejects.toBeInstanceOf(CardSkinPackageError);
		await expect(store.install(pack({ ...manifest(), name: "" }))).rejects.toBeInstanceOf(
			CardSkinPackageError,
		);
		expect(store.list()).toHaveLength(1);
		expect(await readdir(dir)).toEqual([]);
	});

	/** 盘上躺着原文的话,出图那头要么现洗一遍,要么把 `<script>` 原样喂给 puppeteer。 */
	it("落盘的是洗过的产物,不是原文", async () => {
		const { id, warnings } = await store.install(
			pack(
				manifest({
					cards: {
						live: {
							width: 600,
							css: '[data-bn="glass"]{border-radius:12px}[data-bn="evilhook"]{color:red}',
							blocks: [
								{
									id: "note",
									kind: "custom",
									grid: { row: 1, column: 1, span: 12 },
									html: "<div>{creator.name}</div><script>alert(1)</script>",
								},
							],
						},
					},
				}),
			),
		);
		const onDisk = await readFile(join(dir, id, CARD_SKIN_MANIFEST_FILE), "utf8");
		expect(onDisk).not.toContain("evil");
		expect(onDisk).not.toContain("script");
		expect(onDisk).toContain("border-radius:12px");
		expect(warnings.join()).toContain("script");
	});
});

describe("duplicate", () => {
	it("只升级选定的副本，v2 原件与新版的样式可以分别导出再装入", async () => {
		const { id } = await store.install(pack());
		const copied = await store.duplicate(id, undefined, true);
		const copy = store.get(copied.id);
		expect(copy?.schemaVersion).toBe(3);
		const styles = { all: { author: { color: "#ee7755" } }, live: { author: { size: 20 } } };
		await store.save(copied.id, { ...copy, styles });
		for (const key of [id, copied.id]) {
			const reinstalled = await store.install(await store.exportZip(key));
			expect(store.get(reinstalled.id)?.schemaVersion).toBe(key === id ? 2 : 3);
			expect(store.get(reinstalled.id)?.styles).toEqual(key === id ? undefined : styles);
		}
	});
	it("复制内置那份 → 新 id、内容等于 DEFAULT_CARD_SKIN、builtin:false、名字带「副本」", async () => {
		const { id } = await store.duplicate(DEFAULT_CARD_SKIN_ID);
		expect(id).not.toBe(DEFAULT_CARD_SKIN_ID);
		const copy = store.get(id);
		expect(copy).toEqual({ ...DEFAULT_CARD_SKIN, name: `${DEFAULT_CARD_SKIN.name} 副本` });
		expect(store.list().find((s) => s.id === id)).toMatchObject({ builtin: false });
		// 内置那份纹丝不动(它还在首位,还是内置)。
		expect(store.list()[0]).toMatchObject({ id: DEFAULT_CARD_SKIN_ID, builtin: true });
	});

	it("复制普通皮肤时资产跟着走", async () => {
		const { id } = await store.install(pack(manifest(), { "assets/bg.png": PNG }));
		const { id: copyId } = await store.duplicate(id, "另一套");
		expect(store.get(copyId)?.name).toBe("另一套");
		expect(await store.readAsset(copyId, "assets/bg.png")).toEqual(PNG);
		// 两份各存各的:删了源,副本的资产还在。
		await store.remove(id);
		expect(await store.readAsset(copyId, "assets/bg.png")).toEqual(PNG);
	});

	it("名字超 schema 上限就截断 —— 不让它在下一次保存时才炸", async () => {
		const { id } = await store.install(pack({ ...manifest(), name: "咪".repeat(40) }));
		const { id: copyId } = await store.duplicate(id);
		expect(store.get(copyId)?.name).toHaveLength(40);
	});

	it("不存在的 id → 抛", async () => {
		await expect(store.duplicate("没有这套")).rejects.toThrow("皮肤不存在");
	});
});

describe("remove", () => {
	it("内置那份删不掉,而且话说得清", async () => {
		await expect(store.remove(DEFAULT_CARD_SKIN_ID)).rejects.toThrow("复制");
		expect(store.get(DEFAULT_CARD_SKIN_ID)).not.toBeNull();
	});

	it("删完:索引没了、目录没了、残骸也没留", async () => {
		const { id } = await store.install(pack(manifest(), { "assets/bg.png": PNG }));
		await store.remove(id);
		expect(store.get(id)).toBeNull();
		expect(store.list()).toHaveLength(1);
		expect(await readdir(dir)).toEqual([]);
	});

	it("不认识的 id 抛错,一个字节都不动(路径穿越的写法同理)", async () => {
		const { id } = await store.install(pack());
		await expect(store.remove("../..")).rejects.toThrow("皮肤不存在");
		await expect(store.remove("没有这套")).rejects.toThrow("皮肤不存在");
		expect(await readdir(dir)).toEqual([id]);
	});
});

describe("exportZip", () => {
	it("导出再装回来,内容一字不差(主人把皮肤发给别人就靠这条)", async () => {
		const { id } = await store.install(pack(manifest(), { "assets/bg.png": PNG }));
		const zip = await store.exportZip(id);
		const { id: backId } = await store.install(zip);
		expect(backId).not.toBe(id);
		expect(store.get(backId)).toEqual(store.get(id));
		expect(await store.readAsset(backId, "assets/bg.png")).toEqual(PNG);
	});

	it("内置那份也导得出(拿它当模板改)", async () => {
		const zip = await store.exportZip(DEFAULT_CARD_SKIN_ID);
		const { id } = await store.install(zip);
		expect(store.get(id)?.cards).toEqual(DEFAULT_CARD_SKIN.cards);
	});

	it("不存在的 id → 抛", async () => {
		await expect(store.exportZip("没有这套")).rejects.toThrow("皮肤不存在");
	});
});

describe("save(编辑器保存)", () => {
	it("走的是同一道清洗:越界挂点与 <script> 进不了盘", async () => {
		const { id } = await store.install(pack());
		const { warnings } = await store.save(
			id,
			manifest({
				cards: {
					live: {
						width: 600,
						css: '[data-bn="glass"]{border-radius:20px}[data-bn="evilhook"]{color:red}',
						blocks: [
							{
								id: "note",
								kind: "custom",
								grid: { row: 1, column: 1, span: 12 },
								html: "<div>{creator.name}</div><script>alert(1)</script>",
							},
						],
					},
				},
			}),
		);
		expect(warnings.join()).toContain("script");
		const onDisk = await readFile(join(dir, id, CARD_SKIN_MANIFEST_FILE), "utf8");
		expect(onDisk).not.toContain("evil");
		expect(onDisk).not.toContain("script");
		expect(store.get(id)?.cards.live?.css).toBe('[data-bn="glass"]{border-radius:20px}');
	});

	it("资产清单来自盘上:引用盘上真有的图 → 过;引用没有的 → 拒", async () => {
		const { id } = await store.install(pack(manifest(), { "assets/bg.png": PNG }));
		const withAsset = (name: string) => {
			const m = manifest();
			(m.cards as { live: Record<string, unknown> }).live.assets = { bg: `asset:${name}` };
			return m;
		};
		await expect(store.save(id, withAsset("assets/bg.png"))).resolves.toMatchObject({
			warnings: [],
		});
		await expect(store.save(id, withAsset("assets/nope.png"))).rejects.toBeInstanceOf(
			CardSkinPackageError,
		);
	});

	it("形状不对 → 抛 CardSkinPackageError,盘上那份原封不动", async () => {
		const { id } = await store.install(pack());
		const before = await readFile(join(dir, id, CARD_SKIN_MANIFEST_FILE), "utf8");
		await expect(store.save(id, { schemaVersion: 99 })).rejects.toBeInstanceOf(
			CardSkinPackageError,
		);
		expect(await readFile(join(dir, id, CARD_SKIN_MANIFEST_FILE), "utf8")).toBe(before);
	});

	it("内置那份存不了;不认识的 id 也存不了", async () => {
		await expect(store.save(DEFAULT_CARD_SKIN_ID, manifest())).rejects.toThrow("复制");
		await expect(store.save("没有这套", manifest())).rejects.toThrow("皮肤不存在");
	});
});

describe("坏皮肤不拖死 init", () => {
	it("读不动 / 形状不对 / 占了保留字的目录各自跳过并记 warning,好的那套照旧在", async () => {
		const { id } = await store.install(pack());
		await mkdir(join(dir, "没有清单"), { recursive: true });
		await mkdir(join(dir, "坏json"), { recursive: true });
		await writeFile(join(dir, "坏json", CARD_SKIN_MANIFEST_FILE), "{ 半截");
		await mkdir(join(dir, "形状不对"), { recursive: true });
		await writeFile(
			join(dir, "形状不对", CARD_SKIN_MANIFEST_FILE),
			JSON.stringify({ schemaVersion: 2, name: "缺 cards" }),
		);
		await mkdir(join(dir, DEFAULT_CARD_SKIN_ID), { recursive: true });
		await writeFile(
			join(dir, DEFAULT_CARD_SKIN_ID, CARD_SKIN_MANIFEST_FILE),
			JSON.stringify(manifest({ name: "冒名顶替" })),
		);

		const reopened = new CardSkinStore({ dir });
		await reopened.init();
		expect(reopened.list().map((s) => s.id)).toEqual([DEFAULT_CARD_SKIN_ID, id]);
		// 内置那份还是代码里那份,不是盘上那个冒名的。
		expect(reopened.get(DEFAULT_CARD_SKIN_ID)?.name).toBe(DEFAULT_CARD_SKIN.name);
		const warnings = reopened.warnings().join("\n");
		expect(warnings).toContain("没有清单");
		expect(warnings).toContain("坏json");
		expect(warnings).toContain("形状不对");
		expect(warnings).toContain(DEFAULT_CARD_SKIN_ID);
		// 坏目录不动它 —— 交给人查,别静默删数据。
		expect(await readdir(dir)).toEqual(expect.arrayContaining(["坏json", "形状不对"]));
	});

	// ㉔e:格式版本抬到 2,盘上版本 1 的皮肤(开发期装的)不迁、不删,init 跳过并记一句话让人知道为什么不见了。
	// 验红:把 `parseCardSkin` 的按版本分流去掉,warning 变成逐格原因,这条红;让 init 删目录,最后一条红。
	it("盘上版本 1 的老皮肤:init 跳过并记「旧版本」warning,目录原样留着,装包 / 保存同样拒", async () => {
		const { id } = await store.install(pack());
		await mkdir(join(dir, "老皮肤"), { recursive: true });
		await writeFile(
			join(dir, "老皮肤", CARD_SKIN_MANIFEST_FILE),
			JSON.stringify(manifest({ schemaVersion: 1, dataVersion: 1 })),
		);
		const reopened = new CardSkinStore({ dir });
		await reopened.init();
		expect(reopened.list().map((s) => s.id)).toEqual([DEFAULT_CARD_SKIN_ID, id]);
		expect(reopened.warnings().join("\n")).toContain("这是旧版本的卡片皮肤");
		expect(await readdir(dir)).toContain("老皮肤");

		const old = manifest({ schemaVersion: 1, dataVersion: 1 });
		await expect(store.install(pack(old))).rejects.toThrow("这是旧版本的卡片皮肤");
		await expect(store.save(id, old)).rejects.toThrow("这是旧版本的卡片皮肤");
	});

	it("写到一半的 .tmp / 删到一半的 .deleting 静默跳过,不当成坏皮肤刷警告", async () => {
		await mkdir(join(dir, "abc.tmp"), { recursive: true });
		await mkdir(join(dir, "abc.deleting"), { recursive: true });
		const reopened = new CardSkinStore({ dir });
		await reopened.init();
		expect(reopened.list()).toHaveLength(1);
		expect(reopened.warnings()).toEqual([]);
	});
});

describe("坏皮肤不拖死 init:落盘底层留下的残骸", () => {
	it("暂存目录与整目录替换换下来的旧目录(bn-tmp / bn-old)同样静默跳过,哪怕里面是一份合格的清单", async () => {
		const { id } = await store.install(pack());
		const good = await readFile(join(dir, id, CARD_SKIN_MANIFEST_FILE), "utf8");
		for (const name of [`${id}.bn-tmp.123.abcdef`, `${id}.bn-old.123.abcdef`]) {
			await mkdir(join(dir, name), { recursive: true });
			await writeFile(join(dir, name, CARD_SKIN_MANIFEST_FILE), good);
		}

		const reopened = new CardSkinStore({ dir });
		await reopened.init();

		expect(reopened.list().map((s) => s.id)).toEqual([DEFAULT_CARD_SKIN_ID, id]);
		expect(reopened.warnings()).toEqual([]);
	});
});

describe("readAsset", () => {
	/**
	 * ⚠️ 穿越的例子**必须真能穿到一个存在的文件上**:`assets/../../../etc/passwd` 从
	 * 临时目录往上爬三层落在 `/var/folders/…/etc/passwd`,那儿本来就没东西 —— 把白名单
	 * 整个拆掉,这条照样绿(实测,2026-09-13)。所以先在皮肤目录的**上一层**放一份
	 * 真文件,再去够它。
	 */
	it("名字不合白名单 → null,哪怕那条路径真够得到一份文件", async () => {
		const { id } = await store.install(pack(manifest(), { "assets/bg.png": PNG }));
		await writeFile(join(dir, "secret.txt"), "主人的秘密");
		expect(await store.readAsset(id, "assets/../../secret.txt")).toBeNull();
		expect(await store.readAsset(id, "../../../etc/passwd")).toBeNull();
	});

	it("皮肤不存在 / 文件不在 / 内置那份 → null,都不抛", async () => {
		const { id } = await store.install(pack(manifest(), { "assets/bg.png": PNG }));
		expect(await store.readAsset(id, "assets/nope.png")).toBeNull();
		expect(await store.readAsset("没有这套", "assets/bg.png")).toBeNull();
		expect(await store.readAsset(DEFAULT_CARD_SKIN_ID, "assets/bg.png")).toBeNull();
	});
});

/**
 * **往一套已存盘的皮肤里加 / 删资产**。在这之前资产只能随 zip 装包进来 —— 于是编辑器里
 * 「皮肤自带字体」永远指不到任何东西(清单里的 `asset:assets/<文件>` 必须是包内文件)。
 *
 * 加进来的那道闸得**与装包门同一把尺**:名字白名单(它要拼进磁盘路径)、单份体积、份数
 * 上限。少一条就是「装包进不来的东西,换个门能进」。
 *
 * 删那道闸是另一件事:清单还引用着就不许删 —— 删了之后这套皮肤连自己都存不下去
 * (下次保存装包门判「指了…,但包里没有这份资产」),而主人只会看到一句莫名其妙的报错。
 */
describe("addAsset / removeAsset —— 编辑器往皮肤里加文件", () => {
	const TTF = new Uint8Array([0x00, 0x01, 0x00, 0x00, 0x00]);

	async function withSkin(fn: (s: CardSkinStore, id: string) => Promise<void>): Promise<void> {
		const { id } = await store.install(pack({ ...manifest(), name: "霓虹" }));
		await fn(store, id);
	}

	it("加一份字体 → 回它在清单里该写的名字,而且列得出来、读得回来", async () => {
		await withSkin(async (store, id) => {
			const { name } = await store.addAsset(id, "Song.TTF", TTF);
			expect(name).toBe("assets/song.ttf");
			expect(await store.listAssets(id)).toContain("assets/song.ttf");
			expect(await store.readAsset(id, "assets/song.ttf")).toEqual(TTF);
		});
	});

	it("后缀不在白名单里 → 拒(装包门进不来的东西,这条门也别放进来)", async () => {
		await withSkin(async (store, id) => {
			await expect(store.addAsset(id, "evil.svg", TTF)).rejects.toThrow();
			await expect(store.addAsset(id, "evil.js", TTF)).rejects.toThrow();
		});
	});

	it("名字带路径 → 拒(它要拼进磁盘路径)", async () => {
		await withSkin(async (store, id) => {
			await expect(store.addAsset(id, "../../etc/passwd.ttf", TTF)).rejects.toThrow();
			await expect(store.addAsset(id, "sub/dir/a.ttf", TTF)).rejects.toThrow();
		});
	});

	it("同名的已经有了 → 拒并说清楚(悄悄覆盖会把别处正用着的那份换掉)", async () => {
		await withSkin(async (store, id) => {
			await store.addAsset(id, "song.ttf", TTF);
			await expect(store.addAsset(id, "song.ttf", TTF)).rejects.toThrow(/已经有/);
		});
	});

	it("超过单份体积 / 份数上限 → 拒", async () => {
		await withSkin(async (store, id) => {
			const huge = new Uint8Array(CARD_SKIN_LIMITS.maxAssetBytes + 1);
			await expect(store.addAsset(id, "big.ttf", huge)).rejects.toThrow();

			for (let i = 0; i < CARD_SKIN_LIMITS.maxAssets; i++) {
				await store.addAsset(id, `f${i}.ttf`, TTF);
			}
			await expect(store.addAsset(id, "one-more.ttf", TTF)).rejects.toThrow(/上限/);
		});
	});

	it("删一份 → 真的没了", async () => {
		await withSkin(async (store, id) => {
			await store.addAsset(id, "song.ttf", TTF);
			await store.removeAsset(id, "assets/song.ttf");
			expect(await store.listAssets(id)).not.toContain("assets/song.ttf");
		});
	});

	it("清单还引用着 → 不许删,并说出是谁在引用", async () => {
		await withSkin(async (store, id) => {
			await store.addAsset(id, "song.ttf", TTF);
			await store.save(id, {
				...manifest(),
				name: "霓虹",
				fonts: [{ family: "Song", asset: "asset:assets/song.ttf" }],
			});
			await expect(store.removeAsset(id, "assets/song.ttf")).rejects.toThrow(/Song/);
			// 拒了就得真没删掉 —— 半途而废比不做更糟。
			expect(await store.listAssets(id)).toContain("assets/song.ttf");
		});
	});

	it("内置那份加不了也删不了(它没有落盘的身子)", async () => {
		await withSkin(async (store) => {
			await expect(store.addAsset(DEFAULT_CARD_SKIN_ID, "a.ttf", TTF)).rejects.toThrow();
			await expect(store.removeAsset(DEFAULT_CARD_SKIN_ID, "assets/a.ttf")).rejects.toThrow();
		});
	});
});

/**
 * **两条「写进去之后重启还在不在」的守卫**(2026-09-19 审查)。
 *
 * 盘是唯一权威,所以这两条都不看内存里的索引,一律新建一家店重读一遍再问 —— 内存里
 * 活着、重启就没了,正是这两个毛病最难发现的地方。
 */
describe("写路径:存进去的东西重启之后还得在", () => {
	it("复制时给空名字按「没给」算 —— 从前它会写一份重启即消失的皮肤", async () => {
		const { id } = await store.install(pack());
		const source = store.get(id)?.name as string;

		for (const asked of ["", "   ", "\t\n"]) {
			const dup = await store.duplicate(id, asked);
			expect(store.get(dup.id)?.name).toBe(`${source} 副本`);
			// 盘上那份也得立得住:重开一家店读回来,它必须还在。
			const reread = new CardSkinStore({ dir });
			await reread.init();
			expect(reread.has(dup.id)).toBe(true);
			expect(reread.warnings().join()).not.toContain(dup.id);
		}
	});

	/**
	 * ⚠️ 这条钉的是**截断**,不是装包门。`duplicate` 现在也过 `checkCardSkinPackage` 了
	 * (install / create / save 三条一直都过,只有它没过),但源清单本来就是洗过的,
	 * **今天没有任何输入能让那道门红** —— 所以它是给「下一个往这儿写盘的人」留的,
	 * 不是这条测试守得住的东西。别把这条改名成「守装包门」:它验不了那件事。
	 */
	it("名字超上限照旧截断 —— 不该因为名字长而复制失败", async () => {
		const { id } = await store.install(pack());
		const dup = await store.duplicate(id, "名".repeat(CARD_SKIN_LIMITS.name.max + 20));
		const reread = new CardSkinStore({ dir });
		await reread.init();
		expect(reread.get(dup.id)?.name).toHaveLength(CARD_SKIN_LIMITS.name.max);
	});

	it("init() 自己把 ensureReady 那把锁点上 —— 开机读过盘,首个请求不许在请求路径上重读", async () => {
		let reread = 0;
		const original = CardSkinStore.prototype.init;
		// oxlint-disable-next-line typescript/no-explicit-any -- 只为数一数它有没有被再调一次
		(store as any).init = function counted(this: CardSkinStore) {
			reread += 1;
			return original.call(this);
		};
		await store.ensureReady();
		await store.ensureReady();
		expect(reread).toBe(0);
	});
});

/**
 * 并发写。编辑器传字体、聊天里做皮肤可以同时打出好几个请求;「同名检查 → 写盘」「数份数 → 写盘」
 * 之间要是留着空隙,几个请求就一起穿过闸门 —— 同名的互相覆盖(覆盖掉的那份可能正被清单引用着),
 * 份数也会一起越过上限。每条都是「几个请求同时到」,不是「一个接一个」。
 */
describe("并发 addAsset", () => {
	const TTF = new Uint8Array([0x00, 0x01, 0x00, 0x00, 0x00]);

	it("同名的同时来:只进去一份,另一个被拒并说清楚", async () => {
		const { id } = await store.install(pack());

		const settled = await Promise.allSettled([
			store.addAsset(id, "song.ttf", TTF),
			store.addAsset(id, "song.ttf", TTF),
		]);

		expect(settled.filter((s) => s.status === "fulfilled")).toHaveLength(1);
		const rejected = settled.find((s) => s.status === "rejected") as PromiseRejectedResult;
		expect(String(rejected.reason)).toMatch(/已经有/);
	});

	it("不同名的同时来也不会一起越过份数上限", async () => {
		const { id } = await store.install(pack());
		for (let i = 0; i < CARD_SKIN_LIMITS.maxAssets - 1; i++) {
			await store.addAsset(id, `f${i}.ttf`, TTF);
		}

		const settled = await Promise.allSettled(
			Array.from({ length: 4 }, (_, i) => store.addAsset(id, `late${i}.ttf`, TTF)),
		);

		expect(settled.filter((s) => s.status === "fulfilled")).toHaveLength(1);
		expect(await store.listAssets(id)).toHaveLength(CARD_SKIN_LIMITS.maxAssets);
	});

	it("remove 排在前面的话,随后到的 addAsset 只能落空,不能把刚删掉的皮肤目录又写出来", async () => {
		const { id } = await store.install(pack());

		const [, added] = await Promise.allSettled([
			store.remove(id),
			store.addAsset(id, "a.ttf", TTF),
		]);

		expect(added.status).toBe("rejected");
		expect(await readdir(dir)).toEqual([]);
	});

	it("save 与 addAsset 同时到:save 看到的资产清单就是它落盘那一刻的清单", async () => {
		// 清单引用了一份「这一刻刚传进来」的字体:save 排在 addAsset 后面才认得它。
		const { id } = await store.install(pack());
		const withFont = { ...manifest(), fonts: [{ family: "Song", asset: "asset:assets/song.ttf" }] };

		const [added, saved] = await Promise.allSettled([
			store.addAsset(id, "song.ttf", TTF),
			store.save(id, withFont),
		]);

		expect(added.status).toBe("fulfilled");
		expect(saved.status).toBe("fulfilled");
		expect(store.get(id)?.fonts?.[0]?.family).toBe("Song");
	});
});

/**
 * 拒收**自带码**(ADR-0026):路由靠 `CardSkinPackageError.code` 回给面板,不再嗅文案 ——
 * 从前「还被用着」是 409、「名字不合法」是 400,分档全凭 `errors` 里有没有那四个字。
 * 这里钉每一处拒收各是哪个码,以及 `toFailure()` 怎么把一串意见摆给面板。
 */
describe("CardSkinPackageError:拒收各带各的码", () => {
	const TTF = new Uint8Array([0x00, 0x01, 0x00, 0x00, 0x00]);
	const codeOf = async (run: () => Promise<unknown>): Promise<unknown> => {
		try {
			await run();
		} catch (e) {
			expect(e).toBeInstanceOf(CardSkinPackageError);
			return (e as CardSkinPackageError).code;
		}
		return "没有拒收";
	};

	it("内容不合规矩 → invalid(装包门、资产名、体积、不认的类型)", async () => {
		const { id } = await store.install(pack());
		expect(await codeOf(() => store.install(strToU8("这不是 zip")))).toBe("invalid");
		expect(await codeOf(() => store.save(id, { schemaVersion: 99 }))).toBe("invalid");
		expect(await codeOf(() => store.addAsset(id, "evil.svg", TTF))).toBe("invalid");
		expect(await codeOf(() => store.removeAsset(id, "nope.exe"))).toBe("invalid");
	});

	it("要动的皮肤不存在 → not_found(传资产 / 删资产:路由前面的 has() 与店里之间被删了)", async () => {
		expect(await codeOf(() => store.addAsset("nope-1234", "a.ttf", TTF))).toBe("not_found");
		expect(await codeOf(() => store.removeAsset("nope-1234", "assets/a.ttf"))).toBe("not_found");
	});

	it("与当前状态冲突 → conflict(内置只读、撞名、份数满了、清单还引用着)", async () => {
		expect(await codeOf(() => store.addAsset(DEFAULT_CARD_SKIN_ID, "a.ttf", TTF))).toBe("conflict");
		expect(await codeOf(() => store.removeAsset(DEFAULT_CARD_SKIN_ID, "assets/a.ttf"))).toBe(
			"conflict",
		);

		const { id } = await store.install(pack());
		await store.addAsset(id, "song.ttf", TTF);
		expect(await codeOf(() => store.addAsset(id, "song.ttf", TTF))).toBe("conflict");

		await store.save(id, {
			...manifest(),
			fonts: [{ family: "Song", asset: "asset:assets/song.ttf" }],
		});
		expect(await codeOf(() => store.removeAsset(id, "assets/song.ttf"))).toBe("conflict");

		const full = await store.install(pack());
		for (let i = 0; i < CARD_SKIN_LIMITS.maxAssets; i++) {
			await store.addAsset(full.id, `f${i}.ttf`, TTF);
		}
		expect(await codeOf(() => store.addAsset(full.id, "more.ttf", TTF))).toBe("conflict");
	});

	it("toFailure():一句话就是 message,不带 issues", () => {
		const f = new CardSkinPackageError(["卡片皮肤不存在"], "not_found").toFailure();
		expect(f).toEqual({ ok: false, code: "not_found", message: "卡片皮肤不存在" });
	});

	it("toFailure():一串意见 → message 概括(带 subject 与条数),逐条进 issues,码不变", () => {
		const f = new CardSkinPackageError(["name 缺失", "cards 不是对象"]).toFailure("这个皮肤包");
		expect(f).toEqual({
			ok: false,
			code: "invalid",
			message: "这个皮肤包没通过检查（共 2 条）",
			issues: [{ message: "name 缺失" }, { message: "cards 不是对象" }],
		});
	});
});

it("整卡模板和旧布局混装，导出独立文件再安装仍能编辑，清理不允许的 HTML 和 CSS", async () => {
	const zip = zipSync({
		"manifest.json": strToU8(
			JSON.stringify(
				manifest({
					schemaVersion: 3,
					cards: { live: { width: 612 }, post: { width: 550, blocks: [] } },
				}),
			),
		),
		"live.html": strToU8(
			'<div class="poster" bn-hook="海报"><script>bad()</script><h2>{live.title}</h2></div>',
		),
		"live.css": strToU8(".poster {color:red;background-image:url(https://bad.invalid/a.png)}"),
		"shared.css": strToU8("h2{font-weight:700}"),
	});
	const { id } = await store.install(zip);
	const saved = store.get(id);
	expect(saved?.cards.live?.template).toBe(
		'<div class="poster" bn-hook="海报"><h2>{live.title}</h2></div>',
	);
	expect(saved?.cards.live?.css).toContain("color:red");
	expect(saved?.cards.live?.css).not.toContain("bad.invalid");
	expect(saved?.sharedCss).toContain("font-weight:700");
	const exported = await store.exportZip(id);
	const files = unzipSync(exported);
	expect(Object.keys(files).sort()).toEqual([
		"live.css",
		"live.html",
		"manifest.json",
		"shared.css",
	]);
	expect(new TextDecoder().decode(files["live.html"])).toEqual(saved?.cards.live?.template);
	const copy = await store.install(exported);
	expect(store.get(copy.id)).toEqual(saved);
});
