/**
 * 抽屉内嵌 AI 的服务端逻辑:
 * - buildSkinAiSystemPrompt:schema 规格 + CSS hook/白名单 + 包内资产约束 + 只输出 JSON
 * - runSkinAiEdit:调 generateRaw → 剥围栏 → parseSkinManifest + 资产引用校验;
 *   失败**带错误反馈自动重试一次**,二败才对外报错。产物是清洗后的 manifest,不落盘。
 */

import {
	SKIN_CSS_HOOK_MAP,
	SKIN_CSS_HOOK_NOTES,
	SKIN_CSS_MODEL_HOOK_NOTES,
} from "@bilibili-notify/contract";
import { createI18n, type Locale } from "@bilibili-notify/internal/i18n";
import {
	bindPackageText,
	type PackageTextKey,
	withPackageDicts,
} from "@bilibili-notify/internal/texts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { i18n } from "../../i18n/index.js";
import { buildSkinAiSystemPrompt, runSkinAiEdit } from "../ai-edit.js";

const ASSETS = ["assets/bg.png", "assets/deco.webp"];

const DRAFT = { schemaVersion: 1, name: "樱花夜", modes: { light: {} } };

afterEach(() => i18n.set({ locale: "zh-CN", voice: "maid" }));

function validJson(extra?: object): string {
	return JSON.stringify({ ...DRAFT, name: "樱花夜·AI", ...extra });
}

it.each([
	[
		"en",
		"The output is not valid JSON.",
		"assets/missing.png: manifest references this file, but it is missing from the package.",
	],
	[
		"ja",
		"出力は有効なJSONではありません。",
		"assets/missing.png：manifestが参照していますが、このファイルはパッケージにありません。",
	],
	[
		"zh-TW",
		"輸出不是有效的 JSON。",
		"assets/missing.png：manifest 參照了此檔案，但套件中沒有這個檔案。",
	],
] as const)(
	"%s:模型格式与引用错误本地化,只重试一次且不改输入草稿",
	async (locale, jsonError, assetError) => {
		i18n.set({ locale, voice: "plain" });
		const draft = structuredClone(DRAFT);
		for (const [reply, message] of [
			["Original invalid JSON", jsonError],
			[validJson({ modes: { light: { wallpaper: { image: "assets/missing.png" } } } }), assetError],
		] as const) {
			const generateRaw = vi.fn(async (_system: string, _user: string) => reply);
			expect(
				await runSkinAiEdit({ generateRaw, draft, instruction: "Original request", assets: [] }),
			).toEqual({ ok: false, code: "invalid", message, issues: [{ message }] });
			expect(generateRaw).toHaveBeenCalledTimes(2);
			expect(generateRaw.mock.calls[1]?.[1]).toContain(message);
			expect(generateRaw.mock.calls[1]?.[1]).toContain(reply);
		}
		expect(draft).toEqual(DRAFT);
	},
);

describe("buildSkinAiSystemPrompt", () => {
	/**
	 * 文字四档的**顺序**得写进提示词,不能指望模型自己猜。
	 *
	 * 亮色默认装曾把 secondary 配得比 tertiary 还淡(照抄设计稿),站内正文因此
	 * 按 2.85:1 渲染 —— 那是人写的都会栽的坑,模型只会更容易栽。现存皮肤恰好
	 * 都排对了,但那是运气不是保证。断言落在共用常量拼出的成品提示词上 ——
	 * 常量改了措辞、而拼装这一步把那一行弄丢,这里才会红。
	 */
	it("教会 AI 文字四档的轻重顺序(secondary 恒重于 tertiary)", () => {
		const p = buildSkinAiSystemPrompt(ASSETS);
		// 断言绑在讲这条规则的那一行、且顺序词与两个键名同处**一句**之内。
		// 松一档就白测:整份提示词里 textSecondary / textTertiary 各出现多次,
		// `textSecondary[^\n]*重[^\n]*textTertiary` 会在任意组合上蒙中(实测把
		// 「更重于」抽掉仍然绿);`textPrimary.*textSecondary.*textTertiary` 更是
		// COLOR_KEY_LIST 的天然排列,恒真。
		const rule = p.split("\n").find((l) => l.includes("文字四档"));
		expect(`提示词里有讲文字四档的那条 ${rule !== undefined}`).toBe(
			"提示词里有讲文字四档的那条 true",
		);
		expect(rule).toMatch(/textSecondary[^。]*更重于[^。]*textTertiary/);
	});

	it("包含 hook 名单、skin- 前缀规则、资产清单与「只输出 JSON」", () => {
		const p = buildSkinAiSystemPrompt(ASSETS);
		for (const hook of Object.keys(SKIN_CSS_HOOK_MAP)) {
			expect(p).toContain(`"${hook}"`);
		}
		expect(p).toContain("skin-");
		expect(p).toContain("assets/bg.png");
		expect(p).toContain("assets/deco.webp");
		expect(p).toMatch(/只输出|仅输出/);
	});

	it("壁纸糊化与行条键都教到(玻璃叠玻璃定案)", () => {
		const p = buildSkinAiSystemPrompt(ASSETS);
		expect(p).toContain("blur 0~40");
		expect(p).toContain("白纱");
		expect(p).toContain("listRow");
	});

	it("字体资产与图片资产分开讲 —— 别把 woff2 当壁纸引用", () => {
		// listAssets 是一份全集(图 + 字体),混在同一句「必须用上、写进
		// wallpaper.image」里,设计师就会拿 woff2 去当壁纸 —— 产物必被
		// 壁纸名称校验拒收,白烧一趟两分半的生成。
		const p = buildSkinAiSystemPrompt([...ASSETS, "assets/font-a1b2c3d4.woff2"]);
		const wallpaperLine = p.split("\n").find((l) => l.includes("包内图片")) ?? "";
		expect(wallpaperLine).not.toContain("woff2");
		expect(p).toContain("assets/font-a1b2c3d4.woff2");
		expect(p).toContain("fonts.asset");
	});

	it("包里没有字体 → 明说别写 fonts.asset(它不能凭空造一款字)", () => {
		const p = buildSkinAiSystemPrompt(ASSETS);
		expect(p).toContain("fonts.asset");
		expect(p).toMatch(/没有.*字体|字体.*没有/);
	});

	it("带上原文件名,并**说死了只准照抄哪一个** —— 两个字符串摆一起就有歧义", () => {
		// 原名对设计师是有用的:提示词本来就要求「整套配色要跟这张图搭」,而
		// assets/img-a1b2c3d4.png 这串 hex 什么也没告诉它。代价是同一行出现两个
		// 字符串,所以必须点名 manifest 里写哪个 —— 写错就是产物被拒收、白烧一趟。
		const p = buildSkinAiSystemPrompt(["assets/img-a1b2c3d4.png", "assets/font-a1.woff2"], "edit", {
			"assets/img-a1b2c3d4.png": "樱花壁纸.png",
			"assets/font-a1.woff2": "霞鹜文楷.woff2",
		});
		expect(p).toContain("assets/img-a1b2c3d4.png —— 原文件名「樱花壁纸.png」");
		expect(p).toContain("assets/font-a1.woff2 —— 原文件名「霞鹜文楷.woff2」");
		// 消歧那句必须真的在,而且要点名「原文件名不许写进 manifest」。
		expect(p).toContain("原文件名只是让你知道");
		expect(p).toMatch(/原文件名[^\n]*会被拒收/);
	});

	it("只有一部分登记了原名 → 没登记的那条仍是干净的一行,不留空引号", () => {
		const p = buildSkinAiSystemPrompt(["assets/img-a1.png", "assets/img-b2.png"], "edit", {
			"assets/img-a1.png": "樱花.png",
		});
		expect(p).toContain("- assets/img-a1.png —— 原文件名「樱花.png」");
		expect(p).toContain("- assets/img-b2.png\n");
		expect(p).not.toContain("「」");
	});

	it("一个原名都没有 → 措辞与从前一字不差,别凭空多出消歧的废话", () => {
		// 聊天里做皮肤那条路(create)的图叫 assets/wallpaper.png,本来就认得出,
		// 不该为此在提示词里多背一句它用不上的规矩。
		const p = buildSkinAiSystemPrompt(ASSETS);
		expect(p).toContain("(路径一字不差照抄)");
		expect(p).not.toContain("原文件名");
	});

	it("动效预设都点名;已移除的动效与贴纸不许再教给内嵌 AI", () => {
		const p = buildSkinAiSystemPrompt(ASSETS);
		for (const k of ["glassShine", "bokeh", "shards", "flight", "burst", "durationMs"])
			expect(p).toContain(k);
		for (const gone of ["backgroundFlow", "particles", "decorations"]) {
			expect(p).not.toContain(gone);
		}
	});

	it("包里没有图时明说别引用图片字段", () => {
		expect(buildSkinAiSystemPrompt([])).toMatch(/没有.*图片|无.*图片/);
	});
});

describe("runSkinAiEdit", () => {
	it("一次给出合法 JSON(哪怕带代码围栏)→ ok,manifest 是清洗后的产物", async () => {
		const gen = vi.fn(async (_system: string, _user: string) =>
			[
				"```json",
				validJson({ css: '[data-bn="glass"]{border-width:2px} div{color:red}' }),
				"```",
			].join("\n"),
		);
		const res = await runSkinAiEdit({
			generateRaw: gen,
			assets: ASSETS,
			draft: DRAFT,
			instruction: "名字加个 AI 后缀",
		});
		expect(res.ok).toBe(true);
		if (!res.ok) return;
		expect(res.manifest.name).toBe("樱花夜·AI");
		// css 过了清洗:div 选择器被丢并进 warnings
		expect(res.manifest.css).toContain("border-width:2px");
		expect(res.manifest.css).not.toContain("color");
		expect(res.warnings.join()).toContain("div");
		expect(gen).toHaveBeenCalledTimes(1);
		// user 消息里带着草稿与要求
		const user = gen.mock.calls[0]?.[1] ?? "";
		expect(user).toContain("樱花夜");
		expect(user).toContain("名字加个 AI 后缀");
	});

	it("首答烂 JSON → 自动重试且反馈里带错误;二答合法 → ok", async () => {
		const gen = vi
			.fn<(system: string, user: string) => Promise<string>>()
			.mockResolvedValueOnce("这不是 JSON 哦~")
			.mockResolvedValueOnce(validJson());
		const res = await runSkinAiEdit({
			generateRaw: gen,
			assets: ASSETS,
			draft: DRAFT,
			instruction: "改名",
		});
		expect(res.ok).toBe(true);
		expect(gen).toHaveBeenCalledTimes(2);
		const retryUser = gen.mock.calls[1]?.[1] ?? "";
		expect(retryUser).toMatch(/校验|不是合法|错误/);
	});

	it("引用清单外的图片 → 校验失败进重试;两答都不合法 → ok:false 带 errors,只调两次", async () => {
		const bad = JSON.stringify({
			...DRAFT,
			modes: { light: { wallpaper: { image: "assets/nope.png" } } },
		});
		const gen = vi.fn<(system: string, user: string) => Promise<string>>().mockResolvedValue(bad);
		const res = await runSkinAiEdit({
			generateRaw: gen,
			assets: ASSETS,
			draft: DRAFT,
			instruction: "加壁纸",
		});
		expect(res.ok).toBe(false);
		if (res.ok) return;
		expect((res.issues ?? [res]).map((issue) => issue.message).join()).toContain("assets/nope.png");
		expect(gen).toHaveBeenCalledTimes(2);
	});
});

it("keeps model rules fixed while the human hook guide follows the current translator", () => {
	const original = SKIN_CSS_MODEL_HOOK_NOTES.glass;
	const binding = bindPackageText(() => "Changed human help");
	try {
		expect(SKIN_CSS_HOOK_NOTES.glass).toBe("Changed human help");
		expect(SKIN_CSS_MODEL_HOOK_NOTES.glass).toBe(original);
		expect(buildSkinAiSystemPrompt(ASSETS)).toContain(original);
	} finally {
		binding.dispose();
	}
});

it("human CSS help follows the locale while fixed model guidance stays Chinese", () => {
	const original = SKIN_CSS_MODEL_HOOK_NOTES.input;
	const texts = createI18n<PackageTextKey, Locale>({
		dicts: withPackageDicts({
			"zh-CN": { plain: {} },
			en: { plain: {} },
			ja: { plain: {} },
			"zh-TW": { plain: {} },
		}),
		fallback: "zh-CN",
		locale: "zh-CN",
		voice: "plain",
	});
	const binding = bindPackageText(texts.t);
	try {
		for (const [locale, header, caution] of [
			["en", "Header (horizontal bar)", "Use `:focus-within`, not `:focus`"],
			["ja", "ヘッダー（横長のバー）", "`:focus`ではなく`:focus-within`"],
			["zh-TW", "頂欄（橫向長條）", "`:focus-within`，不要用`:focus`"],
		] as const) {
			texts.set({ locale });
			expect(SKIN_CSS_HOOK_NOTES.header).toBe(header);
			expect(SKIN_CSS_HOOK_NOTES.input).toContain(caution);
			expect(SKIN_CSS_MODEL_HOOK_NOTES.input).toBe(original);
			expect(SKIN_CSS_MODEL_HOOK_NOTES.input).toContain("包壳 div");
		}
	} finally {
		binding.dispose();
	}
});
