/**
 * zip 皮肤包解析:不可信 zip → { manifest, assets } 或拒绝。
 *
 * 要点:① 包内文件白名单(skin.json + assets/ 图片),macOS 打包垃圾静默忽略;
 * ② manifest 引用的壁纸必须真的在包里;③ 大小 / 文件数上限防 zip bomb。
 */

import { strToU8, zipSync } from "fflate";
import { beforeEach, describe, expect, it } from "vite-plus/test";
import { i18n } from "../../i18n/index.js";
import { MAX_SKIN_ASSETS, openSkinPackage } from "../package.js";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** woff2 的魔数 `wOF2`;内容不解析,只要求后缀过白名单。 */
const WOFF2 = new Uint8Array([0x77, 0x4f, 0x46, 0x32]);
beforeEach(() => i18n.set({ locale: "zh-CN", voice: "maid" }));

function makeZip(files: Record<string, Uint8Array>): Uint8Array {
	return zipSync(files);
}

function manifestJson(extra?: Record<string, unknown>): Uint8Array {
	return strToU8(
		JSON.stringify({
			schemaVersion: 1,
			name: "测试皮肤",
			modes: { light: { colors: { accent: "#fb7299" } } },
			...extra,
		}),
	);
}

describe("openSkinPackage", () => {
	it.each([
		["assets/a.png", 2, 0],
		["assets/a.png", 0, 1],
		["assets/a.png", -1, 0],
		["assets/a.png", 0, 0.5],
		["assets/a.png", null, 0],
		["assets/missing.png", 0, 0],
		["assets/large.png", 0, 0],
		["assets/fake.png", 0, 0],
		["assets/a.jpg", 0, 0],
		["https://example.org/a.png", 0, 0],
		["assets/../a.png", 0, 0],
	])("rejects invalid cursor images and hotspots (%s %s %s)", (image, x, y) => {
		const modes = { dark: { cursors: { text: { image, x, y } } } };
		const header = (width: number) =>
			new Uint8Array([...PNG, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, width, 0, 0, 0, 1]);
		const result = openSkinPackage(
			makeZip({
				"skin.json": manifestJson({ modes }),
				"assets/a.png": header(2),
				"assets/large.png": header(129),
				"assets/fake.png": WOFF2,
				"assets/a.jpg": header(2),
			}),
		);
		expect(result).toMatchObject({ ok: false, code: "invalid" });
	});

	it("keeps independent click, startup, chat and success presets in a version 1 package", () => {
		const modes = {
			light: {
				effects: {
					click: { kind: "shards", color: "#09bafa", durationMs: 200 },
					startup: { kind: "flight" },
					chat: { kind: "flight", durationMs: 500, color: "#356ced" },
					success: { kind: "burst" },
				},
			},
			dark: { effects: { click: { kind: "ripple" }, glassShine: {} } },
		};
		const result = openSkinPackage(makeZip({ "skin.json": manifestJson({ modes }) }));
		expect(result).toMatchObject({ ok: true, warnings: [], manifest: { modes } });
	});

	it.each([
		[
			"en",
			{
				zip: "Invalid zip file.",
				missing: "The package is missing skin.json.",
				json: "skin.json is not valid JSON.",
				manifest: "skin.json is too large (limit: 512KB).",
				forbidden:
					"Original.sh: only skin.json and webp/jpg/png or woff2/woff/ttf/otf files under assets/ are allowed in the package.",
				ref: "assets/Original.png: referenced by the manifest but missing from the package.",
				unused:
					"assets/Original.png: included in the package but not referenced by the manifest; it will not be used.",
				assets:
					"Too many assets in the package (13; limit: 12). Remove unused assets and upload again.",
				files: "Too many files in the package (limit: 14).",
			},
		],
		[
			"ja",
			{
				zip: "無効なzipファイルです。",
				missing: "パッケージにskin.jsonがありません。",
				json: "skin.jsonが有効なJSONではありません。",
				manifest: "skin.jsonが大きすぎます（上限512KB）。",
				forbidden:
					"Original.sh: パッケージに含められるのはskin.jsonとassets/内のwebp/jpg/pngおよびwoff2/woff/ttf/otfのみです。",
				ref: "assets/Original.png: マニフェストに参照がありますが、パッケージにファイルがありません。",
				unused:
					"assets/Original.png: パッケージにありますがマニフェストから参照されていないため、使用されません。",
				assets:
					"パッケージのアセットが多すぎます（13個、上限12個）。不要なアセットを削除して再アップロードしてください。",
				files: "パッケージ内のファイルが多すぎます（上限14個）。",
			},
		],
		[
			"zh-TW",
			{
				zip: "不是有效的 zip 檔案。",
				missing: "套件中缺少 skin.json。",
				json: "skin.json 不是有效的 JSON。",
				manifest: "skin.json 過大（上限 512KB）。",
				forbidden:
					"Original.sh: 套件只允許 skin.json 與 assets/ 下的 webp/jpg/png、woff2/woff/ttf/otf 檔案。",
				ref: "assets/Original.png: 清單有引用，但套件中沒有此檔案。",
				unused: "assets/Original.png: 套件中有此檔案，但清單未引用，因此不會使用。",
				assets: "套件內資源過多（13 份，上限 12 份），請刪除不需要的資源後再上傳。",
				files: "套件內檔案過多（上限 14 個）。",
			},
		],
	] as const)(
		"%s localizes package rejection and unused-asset warnings while preserving original names and bytes",
		(locale, text) => {
			i18n.set({ locale, voice: "plain" });
			const cases = [
				[strToU8("Original invalid zip"), text.zip],
				[makeZip({ "assets/Original.png": PNG }), text.missing],
				[makeZip({ "skin.json": strToU8("{") }), text.json],
				[makeZip({ "skin.json": new Uint8Array(512 * 1024 + 1) }), text.manifest],
				[
					makeZip({ "skin.json": manifestJson(), "Original.sh": strToU8("Original file") }),
					text.forbidden,
				],
				[
					makeZip({
						"skin.json": manifestJson({
							modes: { light: { wallpaper: { image: "assets/Original.png" } } },
						}),
					}),
					text.ref,
				],
				[
					makeZip({
						"skin.json": manifestJson(),
						...Object.fromEntries(Array.from({ length: 13 }, (_, i) => [`assets/a${i}.png`, PNG])),
					}),
					text.assets,
				],
				[
					makeZip({
						"skin.json": manifestJson(),
						...Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`assets/a${i}.png`, PNG])),
					}),
					text.files,
				],
			] as const;
			for (const [bytes, message] of cases)
				expect(openSkinPackage(bytes)).toEqual({
					ok: false,
					code: "invalid",
					message,
					issues: [{ message }],
				});
			const valid = openSkinPackage(
				makeZip({
					"skin.json": manifestJson({ name: "Original skin 原文" }),
					"assets/Original.png": PNG,
					"__MACOSX/._Original": PNG,
					".DS_Store": PNG,
				}),
			);
			expect(valid.ok).toBe(true);
			if (!valid.ok) throw new Error(valid.message);
			expect(valid.manifest.name).toBe("Original skin 原文");
			expect(valid.warnings).toEqual([text.unused]);
			expect([...valid.assets.keys()]).toEqual(["assets/Original.png"]);
			expect(valid.assets.get("assets/Original.png")).toEqual(PNG);
		},
	);
	it("skin.json + 被引用的壁纸 → ok,manifest 与资产都取出", () => {
		const zip = makeZip({
			"skin.json": manifestJson({
				modes: { light: { wallpaper: { image: "assets/bg.png" } } },
			}),
			"assets/bg.png": PNG,
		});
		const r = openSkinPackage(zip);
		expect(r.ok).toBe(true);
		if (!r.ok) return;
		expect(r.manifest.name).toBe("测试皮肤");
		expect(r.assets.get("assets/bg.png")).toEqual(PNG);
	});

	it("导入旧版导出的包:烙印在解析前摘掉 —— 不刷警告,残留也不随包落盘", () => {
		// ≤v0.7.0 导出的 zip,css 里烙着清洗层旧笔迹(pointer-events:none;z-index:-1)。
		// 读盘迁移只盖住 init/getDefault,导入这条路不先摘的话:parseCssField 对每条
		// 装饰规则刷一遍「pointer-events 不在白名单」(正是迁移要消灭的刷屏),白名单
		// 内的 z-index:-1 还会原样存进新皮肤。
		const residue = '[data-bn="page"]::before{content:"";pointer-events:none;z-index:-1}';
		const zip = makeZip({
			"skin.json": manifestJson({
				css: residue,
				modes: { light: { colors: { accent: "#fb7299" }, css: residue } },
			}),
		});
		const r = openSkinPackage(zip);
		expect(r.ok).toBe(true);
		if (!r.ok) return;
		expect(r.manifest.css ?? "").not.toContain("pointer-events");
		expect(r.manifest.css ?? "").not.toContain("z-index");
		expect(r.manifest.modes.light?.css ?? "").not.toContain("pointer-events");
		expect(r.manifest.modes.light?.css ?? "").not.toContain("z-index");
		expect(r.warnings.join()).not.toContain("pointer-events");
	});

	it("纯配色包(只有 skin.json)→ ok", () => {
		const r = openSkinPackage(makeZip({ "skin.json": manifestJson() }));
		expect(r.ok).toBe(true);
	});

	it("不是 zip 的字节流 → 拒绝", () => {
		const r = openSkinPackage(strToU8("这不是 zip"));
		expect(r).toEqual(
			expect.objectContaining({
				ok: false,
				code: "invalid",
				issues: ["不是合法的 zip 文件"].map((message) => ({ message })),
			}),
		);
	});

	it("缺 skin.json → 拒绝", () => {
		const r = openSkinPackage(makeZip({ "assets/bg.png": PNG }));
		expect(r.ok).toBe(false);
		if (r.ok) return;
		expect((r.issues ?? [r]).map((issue) => issue.message).join()).toContain("skin.json");
	});

	it("skin.json 不是合法 JSON → 拒绝", () => {
		const r = openSkinPackage(makeZip({ "skin.json": strToU8("{oops") }));
		expect(r.ok).toBe(false);
	});

	it("manifest 校验失败(非法颜色)→ 拒绝并透传字段级错误", () => {
		const zip = makeZip({
			"skin.json": strToU8(
				JSON.stringify({
					schemaVersion: 1,
					name: "t",
					modes: { light: { colors: { accent: "url(https://evil.example)" } } },
				}),
			),
		});
		const r = openSkinPackage(zip);
		expect(r.ok).toBe(false);
		if (r.ok) return;
		expect((r.issues ?? [r]).map((issue) => issue.message).join()).toContain("accent");
	});

	it("manifest 引用的壁纸不在包里 → 拒绝", () => {
		const zip = makeZip({
			"skin.json": manifestJson({
				modes: { dark: { wallpaper: { image: "assets/missing.webp" } } },
			}),
		});
		const r = openSkinPackage(zip);
		expect(r.ok).toBe(false);
		if (r.ok) return;
		expect((r.issues ?? [r]).map((issue) => issue.message).join()).toContain("assets/missing.webp");
	});

	it("chat.wallpaper 引用的图同样要在包里 → 缺了拒绝", () => {
		const zip = makeZip({
			"skin.json": manifestJson({
				modes: { light: { chat: { wallpaper: { image: "assets/chat-missing.webp" } } } },
			}),
		});
		const r = openSkinPackage(zip);
		expect(r.ok).toBe(false);
		if (r.ok) return;
		expect((r.issues ?? [r]).map((issue) => issue.message).join()).toContain(
			"assets/chat-missing.webp",
		);
	});

	it("包里混入白名单外的文件 → 拒绝;macOS 打包垃圾静默忽略", () => {
		const evil = openSkinPackage(
			makeZip({ "skin.json": manifestJson(), "evil.sh": strToU8("rm -rf /") }),
		);
		expect(evil.ok).toBe(false);

		const macJunk = openSkinPackage(
			makeZip({
				"skin.json": manifestJson(),
				"__MACOSX/._skin.json": strToU8("junk"),
				".DS_Store": strToU8("junk"),
			}),
		);
		expect(macJunk.ok).toBe(true);
	});

	it("包内未被引用的多余资产 → 不拒绝,给告警", () => {
		const r = openSkinPackage(makeZip({ "skin.json": manifestJson(), "assets/unused.png": PNG }));
		expect(r.ok).toBe(true);
		if (!r.ok) return;
		expect(r.warnings.join()).toContain("assets/unused.png");
	});

	it("单个资产超 5MB → 拒绝", () => {
		const big = new Uint8Array(5 * 1024 * 1024 + 1);
		big.set(PNG);
		const zip = makeZip({
			"skin.json": manifestJson({
				modes: { light: { wallpaper: { image: "assets/big.png" } } },
			}),
			"assets/big.png": big,
		});
		const r = openSkinPackage(zip);
		expect(r.ok).toBe(false);
		if (r.ok) return;
		expect((r.issues ?? [r]).map((issue) => issue.message).join()).toMatch(/5\s*MB|过大/);
	});

	it("被引用的字体文件 → ok,和壁纸一样取出来", () => {
		const zip = makeZip({
			"skin.json": manifestJson({
				modes: { light: { fonts: { asset: "assets/font-a1b2c3d4.woff2" } } },
			}),
			"assets/font-a1b2c3d4.woff2": WOFF2,
		});
		const r = openSkinPackage(zip);
		expect(r.ok).toBe(true);
		if (!r.ok) return;
		expect(r.assets.get("assets/font-a1b2c3d4.woff2")).toEqual(WOFF2);
	});

	it("manifest 引用的字体不在包里 → 拒绝(与壁纸同一条纪律)", () => {
		// 收下的话,装上就是「编辑器里明明选着这款字、页面却是系统字」——
		// 本仓库反复复发的那类「选得动、存得住、就是不生效」。
		const zip = makeZip({
			"skin.json": manifestJson({
				modes: { dark: { fonts: { asset: "assets/font-missing.woff2" } } },
			}),
		});
		const r = openSkinPackage(zip);
		expect(r.ok).toBe(false);
		if (r.ok) return;
		expect((r.issues ?? [r]).map((issue) => issue.message).join()).toContain(
			"assets/font-missing.woff2",
		);
	});

	it("字体上限 20MB,图片仍旧 5MB —— 两条线各管各的", () => {
		// 一款完整中文 woff2 就有八九兆,拿图片那条 5MB 线卡它等于这功能不存在;
		// 反过来,别让字体放宽顺手把图片也放宽了(壁纸没有大到 20MB 的理由)。
		const bigFont = new Uint8Array(20 * 1024 * 1024 + 1);
		bigFont.set(WOFF2);
		const rejected = openSkinPackage(
			makeZip({
				"skin.json": manifestJson({
					modes: { light: { fonts: { asset: "assets/font-big.woff2" } } },
				}),
				"assets/font-big.woff2": bigFont,
			}),
		);
		expect(rejected.ok).toBe(false);

		const okFont = new Uint8Array(6 * 1024 * 1024);
		okFont.set(WOFF2);
		const accepted = openSkinPackage(
			makeZip({
				"skin.json": manifestJson({
					modes: { light: { fonts: { asset: "assets/font-ok.woff2" } } },
				}),
				"assets/font-ok.woff2": okFont,
			}),
		);
		expect(accepted.ok).toBe(true);

		const bigImage = new Uint8Array(6 * 1024 * 1024);
		bigImage.set(PNG);
		const image = openSkinPackage(
			makeZip({
				"skin.json": manifestJson({
					modes: { light: { wallpaper: { image: "assets/big.png" } } },
				}),
				"assets/big.png": bigImage,
			}),
		);
		expect(image.ok).toBe(false);
	});

	it("包里的原名清单被解析出来,而它自己不算一份资产", () => {
		const zip = makeZip({
			"skin.json": manifestJson({
				modes: { light: { wallpaper: { image: "assets/img-a1.png" } } },
			}),
			"assets/img-a1.png": PNG,
			"assets/index.json": strToU8(JSON.stringify({ "assets/img-a1.png": "樱花壁纸.png" })),
		});
		const r = openSkinPackage(zip);
		expect(r.ok).toBe(true);
		if (!r.ok) return;
		expect(r.names).toEqual({ "assets/img-a1.png": "樱花壁纸.png" });
		// 不进 assets:进了就会被当成一份资产落盘、列出、甚至 serve 出去。
		expect(r.assets.has("assets/index.json")).toBe(false);
		// 也不该被当成「带了但没引用的多余资产」告警。
		expect(r.warnings.join()).not.toContain("index.json");
	});

	it("清单坏掉 → 照收这个包,只是没名字(名字不是包的必要成分)", () => {
		const zip = makeZip({
			"skin.json": manifestJson(),
			"assets/index.json": strToU8("{这不是 JSON"),
		});
		const r = openSkinPackage(zip);
		expect(r.ok).toBe(true);
		if (!r.ok) return;
		expect(r.names).toEqual({});
	});

	it("清单里的键不是合法资产名 → 丢掉那条", () => {
		const zip = makeZip({
			"skin.json": manifestJson(),
			"assets/index.json": strToU8(
				JSON.stringify({ "../../etc/passwd": "坏", "assets/ok.png": "好.png" }),
			),
		});
		const r = openSkinPackage(zip);
		expect(r.ok).toBe(true);
		if (!r.ok) return;
		expect(r.names).toEqual({ "assets/ok.png": "好.png" });
	});

	it("文件数超上限 → 拒绝", () => {
		const files: Record<string, Uint8Array> = { "skin.json": manifestJson() };
		for (let i = 0; i < 20; i++) files[`assets/a${i}.png`] = PNG;
		const r = openSkinPackage(makeZip(files));
		expect(r).toEqual(
			expect.objectContaining({
				ok: false,
				code: "invalid",
				issues: ["包内文件太多(上限 14 个)"].map((message) => ({ message })),
			}),
		);
	});
});

describe("openSkinPackage / decorations 已下线", () => {
	it("存量包里的 decorations → 字段忽略告警,引用的图按未使用资产提示", () => {
		const zip = makeZip({
			"skin.json": manifestJson({
				modes: { dark: { decorations: [{ image: "assets/chara.png" }] } },
			}),
			"assets/chara.png": PNG,
		});
		const r = openSkinPackage(zip);
		expect(r.ok).toBe(true);
		if (!r.ok) return;
		expect(r.warnings.some((w) => w.includes("decorations"))).toBe(true);
		expect(r.warnings.some((w) => w.includes("assets/chara.png"))).toBe(true);
	});
});

/**
 * 「一套皮肤最多放 N 份资产」这条线,编辑器那头(`addAsset`)一直守着,zip 这头却
 * 只数**文件总数**。两个数对不上时,一个手搓的超量包能整份存进去 —— 然后编辑器
 * 里再传一份就被拒,而资产列表早已越过它自己声称的上限,删到 N 以下才动得了。
 *
 * `MAX_SKIN_ASSETS` 那句注释写的正是这条不变式:「留在 zip 那道闸之内 —— 传到
 * 超过上限的包会连自己的导出都传不回来」。测它。
 */
describe("资产数上限:zip 这头与编辑器那头同一把尺", () => {
	function packWithAssets(n: number, extra: Record<string, Uint8Array> = {}): Uint8Array {
		const files: Record<string, Uint8Array> = { "skin.json": manifestJson(), ...extra };
		for (let i = 0; i < n; i++) files[`assets/img-${i}.png`] = PNG;
		return makeZip(files);
	}

	it("装满 MAX_SKIN_ASSETS 份 + 原名清单 → 照旧收下(导出的满包必须传得回来)", () => {
		const zip = packWithAssets(MAX_SKIN_ASSETS, {
			"assets/index.json": strToU8(JSON.stringify({ "assets/img-0.png": "壁纸.png" })),
		});
		const r = openSkinPackage(zip);
		expect(r.ok).toBe(true);
		if (!r.ok) return;
		expect(r.assets.size).toBe(MAX_SKIN_ASSETS);
	});

	it("超过一份就拒 —— 别让它存进来之后卡在改不动的状态", () => {
		const r = openSkinPackage(packWithAssets(MAX_SKIN_ASSETS + 1));
		expect(r.ok).toBe(false);
		if (r.ok) return;
		expect((r.issues ?? [r]).map((issue) => issue.message).join()).toContain(
			String(MAX_SKIN_ASSETS),
		);
	});
});
