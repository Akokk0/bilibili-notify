import { beforeEach, describe, expect, it } from "vite-plus/test";
import { i18n } from "../../i18n/index.js";
import { parseSkinManifest } from "../schema";

beforeEach(() => i18n.set({ locale: "zh-CN", voice: "maid" }));

/** 最小合法 manifest:骨架三件套 schemaVersion + name + 至少一个 mode。 */
function minimal(): Record<string, unknown> {
	return { schemaVersion: 1, name: "测试皮肤", modes: { light: {} } };
}

describe("parseSkinManifest / 骨架校验", () => {
	it.each([
		[
			"en",
			{
				root: "skin.json must contain an object at the top level.",
				version:
					"schemaVersion: schemaVersion must be 1. This version is not recognized; an application update may be required.",
				name: "name: name must not be empty.",
				mode: "modes must include at least one of light / dark.",
				css: "css: must be a CSS string",
				image:
					"modes.light.wallpaper.image: only in-package assets/<filename>.webp|jpg|png references are allowed",
				top: "Original-field: unknown field; ignored",
				color: "modes.light.colors.Original-color: unknown color key; ignored",
				text: "texts.Original-slot: unknown text slot; ignored",
			},
		],
		[
			"ja",
			{
				root: "skin.jsonの最上位はオブジェクトで指定してください。",
				version:
					"schemaVersion: schemaVersionは1で指定してください。未対応のバージョンのため、アプリの更新が必要な場合があります。",
				name: "name: nameは空にできません。",
				mode: "modesにはlight / darkの少なくとも一方が必要です。",
				css: "css: CSS文字列で指定してください",
				image:
					"modes.light.wallpaper.image: パッケージ内のassets/<filename>.webp|jpg|pngのみ参照できます",
				top: "Original-field: 不明なフィールドのため無視しました",
				color: "modes.light.colors.Original-color: 不明な色キーのため無視しました",
				text: "texts.Original-slot: 不明なテキストスロットのため無視しました",
			},
		],
		[
			"zh-TW",
			{
				root: "skin.json 最上層必須是物件。",
				version: "schemaVersion: schemaVersion 必須是 1；此版本無法辨識，可能需要更新主程式。",
				name: "name: name 不可為空。",
				mode: "modes 至少必須提供 light / dark 其中一套。",
				css: "css: 必須是 CSS 字串",
				image: "modes.light.wallpaper.image: 只能引用套件內的 assets/<filename>.webp|jpg|png",
				top: "Original-field: 無法辨識的欄位，已忽略",
				color: "modes.light.colors.Original-color: 無法辨識的顏色鍵，已忽略",
				text: "texts.Original-slot: 無法辨識的文案欄位，已忽略",
			},
		],
	] as const)(
		"%s distinguishes rejected manifests from ignored fields while preserving user names and values",
		(locale, text) => {
			i18n.set({ locale, voice: "plain" });
			const root = parseSkinManifest(null);
			expect(root).toEqual({
				ok: false,
				code: "invalid",
				message: text.root,
				issues: [{ message: text.root }],
			});
			const bad = parseSkinManifest({ ...minimal(), schemaVersion: 2, name: "" });
			expect(bad).toMatchObject({
				ok: false,
				code: "invalid",
				issues: [{ message: text.version }, { message: text.name }],
			});
			expect(parseSkinManifest({ ...minimal(), modes: {} })).toMatchObject({
				ok: false,
				code: "invalid",
				message: text.mode,
			});
			const unsafe = parseSkinManifest({
				...minimal(),
				css: 42,
				modes: { light: { wallpaper: { image: "../Original-file.png" } } },
			});
			expect(unsafe).toMatchObject({
				ok: false,
				code: "invalid",
				issues: [{ message: text.css }, { message: text.image }],
			});
			const input = {
				...minimal(),
				name: "Original name 原文",
				author: "Original author",
				texts: { headerTitle: "Original title 原文", "Original-slot": "Ignored" },
				"Original-field": true,
				modes: { light: { colors: { accent: "#fb7299", "Original-color": "#ffffff" } } },
			};
			const parsed = parseSkinManifest(input);
			expect(parsed.ok).toBe(true);
			if (!parsed.ok) throw new Error(parsed.message);
			expect(parsed.warnings).toEqual([text.top, text.text, text.color]);
			expect(parsed.skin).toMatchObject({
				name: "Original name 原文",
				author: "Original author",
				texts: { headerTitle: "Original title 原文" },
				modes: { light: { colors: { accent: "#fb7299" } } },
			});
			expect(parsed.skin).not.toHaveProperty("Original-field");
			expect(parsed.skin.texts).not.toHaveProperty("Original-slot");
			expect(parsed.skin.modes.light?.colors).not.toHaveProperty("Original-color");
		},
	);
	it("CSS 拒绝逐条保留全局与模式路径及原文", () => {
		const css = "x".repeat(65537);
		expect(parseSkinManifest({ ...minimal(), css, modes: { dark: { css } } })).toEqual(
			expect.objectContaining({
				ok: false,
				code: "invalid",
				issues: ["css: 自定义 CSS 超过 64KB 上限", "modes.dark.css: 自定义 CSS 超过 64KB 上限"].map(
					(message) => ({ message }),
				),
			}),
		);
	});

	it("最小合法 manifest → ok,无告警", () => {
		const r = parseSkinManifest(minimal());
		expect(r.ok).toBe(true);
		if (!r.ok) return;
		expect(r.skin.name).toBe("测试皮肤");
		expect(r.warnings).toEqual([]);
	});

	it("非对象输入(字符串/null/数组)→ 拒绝", () => {
		for (const bad of ["{}", null, [], 42]) {
			const r = parseSkinManifest(bad);
			expect(r.ok).toBe(false);
		}
	});

	it("缺 name / 空 name / 超 50 字 name → 拒绝", () => {
		for (const name of [undefined, "", "皮".repeat(51)]) {
			const r = parseSkinManifest({ ...minimal(), name });
			expect(r.ok).toBe(false);
		}
	});

	it("schemaVersion 不是 1 → 拒绝,错误信息提示版本不兼容", () => {
		const r = parseSkinManifest({ ...minimal(), schemaVersion: 2 });
		expect(r.ok).toBe(false);
		if (r.ok) return;
		expect((r.issues ?? [r]).map((issue) => issue.message).join()).toMatch(/schemaVersion|版本/);
	});

	it("modes 缺失或空对象 → 拒绝(皮肤至少要给一套模式)", () => {
		for (const modes of [undefined, {}]) {
			const r = parseSkinManifest({ ...minimal(), modes });
			expect(r.ok).toBe(false);
		}
	});

	it("light + dark 双套 → ok,两套都保留", () => {
		const r = parseSkinManifest({ ...minimal(), modes: { light: {}, dark: {} } });
		expect(r.ok).toBe(true);
		if (!r.ok) return;
		expect(r.skin.modes.light).toBeDefined();
		expect(r.skin.modes.dark).toBeDefined();
	});
});

describe("parseSkinManifest / colors 值校验(注入面)", () => {
	function withColors(colors: Record<string, unknown>) {
		return { schemaVersion: 1, name: "t", modes: { light: { colors } } };
	}

	it("合法颜色语法全放行:hex/rgb/hsl/oklch/transparent", () => {
		const r = parseSkinManifest(
			withColors({
				accent: "#fb7299",
				accentAlt: "#00aeec80",
				surface: "rgb(255 255 255)",
				border: "rgba(0, 0, 0, 0.35)",
				textPrimary: "hsl(220 30% 10% / 0.9)",
				success: "oklch(0.7 0.15 160)",
				overlay: "transparent",
			}),
		);
		expect(r.ok).toBe(true);
		if (!r.ok) return;
		expect(r.skin.modes.light?.colors?.accent).toBe("#fb7299");
	});

	it("url() / 分号 / 大括号 / var() / expression → 拒绝且错误带字段路径", () => {
		const bads = [
			"url(https://evil.example/p.png)",
			"#fff; background: url(x)",
			"red } body { display: none",
			"var(--color-bn-pink)",
			"expression(alert(1))",
		];
		for (const bad of bads) {
			const r = parseSkinManifest(withColors({ accent: bad }));
			expect(r.ok).toBe(false);
			if (r.ok) continue;
			expect((r.issues ?? [r]).map((issue) => issue.message).join()).toContain("accent");
		}
	});

	it("colors 里的渐变 → 拒绝(渐变只属于 page.background)", () => {
		const r = parseSkinManifest(withColors({ surface: "linear-gradient(#fff, #000)" }));
		expect(r.ok).toBe(false);
	});

	it("未知 colors 键 → 忽略 + 告警(向前兼容),已知键照常保留", () => {
		const r = parseSkinManifest(withColors({ accent: "#fb7299", futureKey: "#000" }));
		expect(r.ok).toBe(true);
		if (!r.ok) return;
		expect(r.skin.modes.light?.colors?.accent).toBe("#fb7299");
		expect(
			(r.skin.modes.light?.colors as Record<string, unknown> | undefined)?.futureKey,
		).toBeUndefined();
		expect(r.warnings.join()).toContain("futureKey");
	});

	it("非字符串颜色值 → 拒绝", () => {
		const r = parseSkinManifest(withColors({ accent: 42 }));
		expect(r.ok).toBe(false);
	});
});

describe("parseSkinManifest / page.background(允许渐变,仍禁注入)", () => {
	function withPage(background: unknown) {
		return { schemaVersion: 1, name: "t", modes: { light: { page: { background } } } };
	}

	it("纯色与 linear/radial 渐变 → ok", () => {
		for (const v of [
			"#fef0f4",
			"linear-gradient(135deg, #fef0f4 0%, #f0f7fd 50%, #faf2ff 100%)",
			"radial-gradient(circle at 12% 12%, rgba(251, 114, 153, 0.22), transparent 28%)",
		]) {
			const r = parseSkinManifest(withPage(v));
			expect(r.ok).toBe(true);
		}
	});

	it("repeating-* 渐变(静态纹理层,如扫描线)→ ok", () => {
		for (const v of [
			"repeating-linear-gradient(0deg, rgba(125, 249, 255, 0.03) 0px, rgba(125, 249, 255, 0.03) 1px, transparent 1px, transparent 4px), linear-gradient(160deg, #05060f, #170b2b)",
			"repeating-radial-gradient(circle, #111 0, #111 2px, #222 2px, #222 4px)",
		]) {
			const r = parseSkinManifest(withPage(v));
			expect(r.ok).toBe(true);
		}
	});

	it("渐变里藏 url() 或注释符 → 拒绝", () => {
		for (const v of [
			"linear-gradient(#fff, #000), url(https://evil.example/x.png)",
			"linear-gradient(#fff /* sneak */, #000)",
		]) {
			const r = parseSkinManifest(withPage(v));
			expect(r.ok).toBe(false);
		}
	});
});

describe("parseSkinManifest / wallpaper", () => {
	function withWallpaper(wallpaper: Record<string, unknown>) {
		return { schemaVersion: 1, name: "t", modes: { dark: { wallpaper } } };
	}

	it("完整合法 wallpaper → ok", () => {
		const r = parseSkinManifest(
			withWallpaper({
				image: "assets/bg.webp",
				fit: "cover",
				position: "center top",
				overlay: 0.35,
			}),
		);
		expect(r.ok).toBe(true);
		if (!r.ok) return;
		expect(r.skin.modes.dark?.wallpaper?.image).toBe("assets/bg.webp");
	});

	it("image 不在 assets/ 下、带路径穿越或非白名单扩展名 → 拒绝", () => {
		for (const image of [
			"https://evil.example/x.png",
			"assets/../secrets.txt",
			"assets/x.svg",
			"/etc/passwd",
			"bg.webp",
		]) {
			const r = parseSkinManifest(withWallpaper({ image }));
			expect(r.ok).toBe(false);
		}
	});

	it("blur 0~40 收下;越界或非数字 → 拒绝", () => {
		const ok = parseSkinManifest(withWallpaper({ image: "assets/a.png", blur: 12 }));
		expect(ok.ok).toBe(true);
		if (!ok.ok) return;
		expect(ok.skin.modes.dark?.wallpaper?.blur).toBe(12);
		expect(parseSkinManifest(withWallpaper({ image: "assets/a.png", blur: 41 })).ok).toBe(false);
		expect(parseSkinManifest(withWallpaper({ image: "assets/a.png", blur: -1 })).ok).toBe(false);
		expect(parseSkinManifest(withWallpaper({ image: "assets/a.png", blur: "12" })).ok).toBe(false);
	});

	it("overlay 超出 0~0.8 或 fit 非枚举 → 拒绝", () => {
		expect(parseSkinManifest(withWallpaper({ image: "assets/a.png", overlay: 0.9 })).ok).toBe(
			false,
		);
		expect(parseSkinManifest(withWallpaper({ image: "assets/a.png", overlay: -1 })).ok).toBe(false);
		expect(parseSkinManifest(withWallpaper({ image: "assets/a.png", fit: "stretch" })).ok).toBe(
			false,
		);
	});

	it("position 只收关键词/百分比字符,注入形状 → 拒绝", () => {
		const r = parseSkinManifest(
			withWallpaper({ image: "assets/a.png", position: "center; background:url(x)" }),
		);
		expect(r.ok).toBe(false);
	});
});

describe("parseSkinManifest / glass · fonts · radius", () => {
	it("glass 合法值 → ok;blur 超 0~40 → 拒绝", () => {
		const ok = parseSkinManifest({
			schemaVersion: 1,
			name: "t",
			modes: {
				light: {
					glass: {
						background: "rgba(255, 255, 255, 0.6)",
						border: "rgba(255, 255, 255, 0.4)",
						strongBackground: "rgba(255, 255, 255, 0.9)",
						blur: 20,
						strongBlur: 24,
					},
				},
			},
		});
		expect(ok.ok).toBe(true);
		if (ok.ok) {
			expect(ok.skin.modes.light?.glass).toEqual({
				background: "rgba(255, 255, 255, 0.6)",
				border: "rgba(255, 255, 255, 0.4)",
				strongBackground: "rgba(255, 255, 255, 0.9)",
				blur: 20,
				strongBlur: 24,
			});
		}
		const bad = parseSkinManifest({
			schemaVersion: 1,
			name: "t",
			modes: { light: { glass: { blur: 41 } } },
		});
		expect(bad.ok).toBe(false);
	});

	it("fonts.body 字体名白名单字符 → ok;含注入字符 → 拒绝", () => {
		const ok = parseSkinManifest({
			schemaVersion: 1,
			name: "t",
			modes: { light: { fonts: { body: ["LXGW WenKai", "Noto Sans SC", "霞鹜文楷"] } } },
		});
		expect(ok.ok).toBe(true);
		const bad = parseSkinManifest({
			schemaVersion: 1,
			name: "t",
			modes: { light: { fonts: { body: ['x"; src: url(evil)'] } } },
		});
		expect(bad.ok).toBe(false);
	});

	it("fonts.asset 引用包内字体文件 → ok;非字体后缀 / 路径穿越 → 拒绝", () => {
		// 字体与壁纸同构:字段里只存包内名字,拼 URL 是注入层的事。所以这把尺
		// 与壁纸使用同一份资产规则 —— 一级 assets/ 目录 + 后缀白名单。
		const ok = parseSkinManifest({
			schemaVersion: 1,
			name: "t",
			modes: { light: { fonts: { asset: "assets/font-a1b2c3d4.woff2", body: ["霞鹜文楷"] } } },
		});
		expect(ok.ok).toBe(true);
		if (ok.ok) expect(ok.skin.modes.light?.fonts?.asset).toBe("assets/font-a1b2c3d4.woff2");

		for (const bad of [
			"assets/../../etc/passwd",
			"assets/evil.svg",
			"font.woff2",
			"assets/a..b.woff2",
			"assets/sub/dir/f.woff2",
		]) {
			const res = parseSkinManifest({
				schemaVersion: 1,
				name: "t",
				modes: { light: { fonts: { asset: bad } } },
			});
			expect(`${bad}: ${res.ok}`).toBe(`${bad}: false`);
		}
	});

	it("fonts 只给 asset 不给 body → 收下(上传一款字体就够了,别逼着再填字体栈)", () => {
		const res = parseSkinManifest({
			schemaVersion: 1,
			name: "t",
			modes: { light: { fonts: { asset: "assets/font-00112233.ttf" } } },
		});
		expect(res.ok).toBe(true);
		if (res.ok) expect(res.skin.modes.light?.fonts).toEqual({ asset: "assets/font-00112233.ttf" });
	});

	it("fonts.body 超过 8 个 → 截到 8 个收下,不整包拒收", () => {
		// 真机踩过(2026-08-18):AI 写了一整条中文字体栈(十来个名字),整包被拒
		// → 白跑一趟两分半的生成。字体栈长一点是格式毛病不是安全问题,截断即可。
		const res = parseSkinManifest({
			schemaVersion: 1,
			name: "t",
			modes: {
				light: {
					fonts: {
						body: [
							"PingFang SC",
							"Hiragino Sans GB",
							"Microsoft YaHei",
							"Source Han Sans SC",
							"Noto Sans CJK SC",
							"system-ui",
							"-apple-system",
							"BlinkMacSystemFont",
							"Segoe UI",
							"Helvetica Neue",
							"Arial",
							"sans-serif",
						],
					},
				},
			},
		});
		expect(res.ok).toBe(true);
		if (!res.ok) return;
		expect(res.skin.modes.light?.fonts?.body).toEqual([
			"PingFang SC",
			"Hiragino Sans GB",
			"Microsoft YaHei",
			"Source Han Sans SC",
			"Noto Sans CJK SC",
			"system-ui",
			"-apple-system",
			"BlinkMacSystemFont",
		]);
		expect(res.warnings.some((w) => w.includes("fonts.body"))).toBe(true);
	});

	it("fonts.body 字体名带 CSS 原文的引号 → 剥掉引号收下", () => {
		const res = parseSkinManifest({
			schemaVersion: 1,
			name: "t",
			modes: { light: { fonts: { body: ['"PingFang SC"', "'Segoe UI'", "sans-serif"] } } },
		});
		expect(res.ok).toBe(true);
		if (!res.ok) return;
		expect(res.skin.modes.light?.fonts?.body).toEqual(["PingFang SC", "Segoe UI", "sans-serif"]);
	});

	it("控件样式按模式保留，零时长和零圆角有效，旧包不会写入缺省值", () => {
		const modes = {
			light: {
				controls: {
					titleWeight: 800,
					titleSpacing: -0.02,
					descriptionLineHeight: 1.65,
					pressScale: 0.95,
					pressMs: 0,
					popupMs: 333,
					easing: "ease-out",
				},
				radius: { button: 0, input: 8, popup: 14 },
				colors: { sliderThumb: "#72daff", sliderTrack: "#eaf4ff", overlay: "rgba(0,0,0,0.42)" },
			},
			dark: {},
		};
		const parsed = parseSkinManifest({ ...minimal(), modes });
		expect(parsed.ok && parsed.skin.modes).toEqual(modes);
		expect(parsed.ok && parsed.warnings).toEqual([]);
	});
	it.each([
		{ controls: { pressScale: 0 } },
		{ controls: { pressMs: -1 } },
		{ controls: { popupMs: 10000 } },
		{ controls: { titleSpacing: "1em" } },
		{ controls: { titleWeight: 0 } },
		{ controls: { descriptionLineHeight: 12 } },
		{ controls: { easing: "ease;position:fixed" } },
		{ colors: { sliderThumb: "url(https://example.org/)" } },
		{ radius: { button: -1 } },
		{ radius: { popup: 999 } },
		{ radius: { input: 200 } },
	])("拒绝越界或未许可的控件值 %j", (light) => {
		expect(parseSkinManifest({ ...minimal(), modes: { light } }).ok).toBe(false);
	});
	it("忽略并指出未知的控件键", () => {
		const result = parseSkinManifest({
			...minimal(),
			modes: { light: { controls: { pressMs: 167, extra: 42 } } },
		});
		expect(result.ok && result.skin.modes.light?.controls).toEqual({ pressMs: 167 });
		expect(result.ok && result.warnings.join(" ")).toContain("extra");
	});

	it("数字卡的数值优先按明暗分别保留，不把字符串当成开关", () => {
		const modes = { light: { statValueFirst: true }, dark: { statValueFirst: false } };
		const result = parseSkinManifest({ ...minimal(), modes });
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.skin.modes).toEqual(modes);
		expect(result.warnings).toEqual([]);
		expect(
			parseSkinManifest({ ...minimal(), modes: { light: { statValueFirst: "false" } } }).ok,
		).toBe(false);
	});

	it("radius card 0~32 / pill 0~999 → ok;越界 → 拒绝", () => {
		const ok = parseSkinManifest({
			schemaVersion: 1,
			name: "t",
			modes: { light: { radius: { card: 20, pill: 999 } } },
		});
		expect(ok.ok).toBe(true);
		const bad = parseSkinManifest({
			schemaVersion: 1,
			name: "t",
			modes: { light: { radius: { card: 40 } } },
		});
		expect(bad.ok).toBe(false);
	});
});

describe("parseSkinManifest / 未知字段告警(向前兼容)", () => {
	it("v1 各段并存时都保留，仅对未知段告警", () => {
		const fields = {
			colors: { accent: "#149bbc" },
			page: { background: "#fff" },
			wallpaper: { image: "assets/sky.png" },
			chat: { background: "#aabbcc" },
			glass: { blur: 12, strongBlur: 16 },
			fonts: { body: ["Lato"] },
			radius: { card: 12 },
			railWidth: 220,
			shadows: { card: "0 1px 3px #aaa" },
			effects: { glassShine: {} },
		};
		const result = parseSkinManifest({
			...minimal(),
			modes: {
				light: {
					...fields,
					css: '[data-bn="btn"]{color:#fff}',
					extra: "ignore",
				},
			},
		});
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.warnings).toEqual([expect.stringContaining("extra")]);
		expect(result.skin.modes.light).toEqual({
			...fields,
			css: expect.stringContaining('[data-bn="btn"]'),
		});
	});

	it("manifest 顶层与 mode 顶层的未知键 → 忽略 + 告警,不拒绝", () => {
		const r = parseSkinManifest({
			schemaVersion: 1,
			name: "t",
			futureTop: true,
			modes: { light: { colors: { accent: "#fff" }, futureSection: { x: 1 } } },
		});
		expect(r.ok).toBe(true);
		if (!r.ok) return;
		expect(r.warnings.join()).toContain("futureTop");
		expect(r.warnings.join()).toContain("futureSection");
		expect(r.skin.modes.light?.colors?.accent).toBe("#fff");
	});
});

describe("parseSkinManifest / decorations 已下线", () => {
	it("存量皮肤里的 decorations → 按未知字段忽略并告警,优雅降级", () => {
		const r = parseSkinManifest({
			schemaVersion: 1,
			name: "t",
			modes: { dark: { decorations: [{ image: "assets/chara.png" }] } },
		});
		expect(r.ok).toBe(true);
		if (!r.ok) return;
		expect((r.skin.modes.dark as Record<string, unknown>).decorations).toBeUndefined();
		expect(r.warnings.some((w) => w.includes("decorations"))).toBe(true);
	});
});

describe("parseSkinManifest / shadows(辉光阴影)", () => {
	it("合法阴影语法 → ok;藏 url()/分号 → 拒绝", () => {
		const ok = parseSkinManifest({
			schemaVersion: 1,
			name: "t",
			modes: {
				dark: {
					shadows: {
						card: "0 10px 30px rgba(57, 197, 187, 0.25)",
						elev: "0 18px 50px rgba(57, 197, 187, 0.4), 0 0 0 1px #39c5bb",
					},
				},
			},
		});
		expect(ok.ok).toBe(true);
		if (ok.ok) {
			expect(ok.skin.modes.dark?.shadows?.card).toContain("rgba(57, 197, 187, 0.25)");
		}
		const bad = parseSkinManifest({
			schemaVersion: 1,
			name: "t",
			modes: { dark: { shadows: { card: "0 0 4px red; background: url(x)" } } },
		});
		expect(bad.ok).toBe(false);
	});
});

describe("parseSkinManifest / banner 已下线", () => {
	it("存量皮肤里的 banner → 按未知字段忽略并告警,优雅降级", () => {
		const r = parseSkinManifest({
			schemaVersion: 1,
			name: "t",
			modes: { light: { banner: { image: "assets/hero.png" } } },
		});
		expect(r.ok).toBe(true);
		if (!r.ok) return;
		expect((r.skin.modes.light as Record<string, unknown>).banner).toBeUndefined();
		expect(r.warnings.some((w) => w.includes("banner"))).toBe(true);
	});
});

describe("parseSkinManifest / texts(主题文案槽,manifest 顶层)", () => {
	it("已知槽位收下,未知槽位告警忽略,超长拒绝", () => {
		const r = parseSkinManifest({
			schemaVersion: 1,
			name: "t",
			texts: {
				headerTitle: "Miku Codex · 电子歌姬值班室",
				chatPlaceholder: "和 Miku 酱说点什么吧~",
				futureSlot: "x",
			},
			modes: { light: {} },
		});
		expect(r.ok).toBe(true);
		if (!r.ok) return;
		expect(r.skin.texts?.headerTitle).toBe("Miku Codex · 电子歌姬值班室");
		expect(r.skin.texts?.chatPlaceholder).toBe("和 Miku 酱说点什么吧~");
		expect((r.skin.texts as Record<string, unknown>).futureSlot).toBeUndefined();
		expect(r.warnings.join()).toContain("futureSlot");

		const long = parseSkinManifest({
			schemaVersion: 1,
			name: "t",
			texts: { headerTitle: "长".repeat(61) },
			modes: { light: {} },
		});
		expect(long.ok).toBe(false);
	});
});

describe("parseSkinManifest / 自定义 CSS(清洗层接入)", () => {
	it("mode.css 与顶层 css 都过清洗,存的是清洗后的产物,warnings 透传", () => {
		const r = parseSkinManifest({
			schemaVersion: 1,
			name: "t",
			css: `[data-bn="glass"] { border-width: 2px; } div { color: red; }`,
			modes: {
				light: { css: `[data-bn="btn"] { transform: rotate(-1deg); display: none; }` },
			},
		});
		expect(r.ok).toBe(true);
		if (!r.ok) return;
		expect(r.skin.css).toContain("border-width:2px");
		expect(r.skin.css).not.toContain("color");
		expect(r.skin.modes.light?.css).toContain("transform:");
		expect(r.skin.modes.light?.css).not.toContain("display");
		// div 整条 + display 一条 = 两条告警
		expect(r.warnings).toHaveLength(2);
	});

	it("清洗后为空串 → css 字段整个消失(与没写同构)", () => {
		const r = parseSkinManifest({
			schemaVersion: 1,
			name: "t",
			css: "div { color: red; }",
			modes: { light: { css: "  " } },
		});
		expect(r.ok).toBe(true);
		if (!r.ok) return;
		expect(r.skin.css).toBeUndefined();
		expect(r.skin.modes.light?.css).toBeUndefined();
	});

	it("css 不是字符串 / 超 64KB → 拒绝", () => {
		expect(
			parseSkinManifest({ schemaVersion: 1, name: "t", css: 1, modes: { light: {} } }).ok,
		).toBe(false);
		const big = `[data-bn="glass"]{border-width:1px}`.repeat(3000);
		expect(
			parseSkinManifest({ schemaVersion: 1, name: "t", css: big, modes: { light: {} } }).ok,
		).toBe(false);
	});
});

describe("parseSkinManifest / effects(动效预设)", () => {
	function withEffects(effects: unknown) {
		return { schemaVersion: 1, name: "t", modes: { light: { effects } } };
	}

	it("rejects an unrelated preset, unsafe color and excessive duration at the matching paths", () => {
		const result = parseSkinManifest(
			withEffects({
				click: { kind: "flight" },
				startup: { kind: "flight", durationMs: 1001 },
				success: { kind: "check", color: "url(https://example.org)" },
			}),
		);
		expect(result.ok).toBe(false);
		if (result.ok) return;
		const issues = result.issues?.map((issue) => issue.message).join();
		for (const key of ["click.kind", "startup.durationMs", "success.color"]) {
			expect(issues).toContain(`modes.light.effects.${key}`);
		}
	});

	it("drops unexpected motion fields without passing any handler through", () => {
		const result = parseSkinManifest(
			withEffects({ click: { kind: "shards", onClick: "alert(1)" } }),
		);
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.skin.modes.light?.effects).toEqual({ click: { kind: "shards" } });
		expect(result.warnings[0]).toContain("effects.click.onClick");
	});

	it("两道全开的合法 effects → 原样收下", () => {
		const r = parseSkinManifest(
			withEffects({
				glassShine: { color: "#39c5bb" },
				bokeh: { colors: ["#fb7299", "rgba(0,174,236,0.5)"] },
			}),
		);
		expect(r.ok).toBe(true);
		if (!r.ok) return;
		const fx = r.skin.modes.light?.effects;
		expect(fx?.glassShine).toEqual({ color: "#39c5bb" });
		expect(fx?.bokeh?.colors).toHaveLength(2);
	});

	it("particles 已下线:按未知字段忽略并告警,存量皮肤优雅降级", () => {
		const r = parseSkinManifest(
			withEffects({ particles: { kind: "sakura", density: 0.8 }, glassShine: {} }),
		);
		expect(r.ok).toBe(true);
		if (!r.ok) return;
		expect(r.skin.modes.light?.effects).toEqual({ glassShine: {} });
		expect(r.warnings.some((w) => w.includes("particles"))).toBe(true);
	});

	it("backgroundFlow 已下线:按未知字段忽略并告警,存量皮肤优雅降级", () => {
		const r = parseSkinManifest(withEffects({ backgroundFlow: true, glassShine: {} }));
		expect(r.ok).toBe(true);
		if (!r.ok) return;
		expect(r.skin.modes.light?.effects).toEqual({ glassShine: {} });
		expect(r.warnings.some((w) => w.includes("backgroundFlow"))).toBe(true);
	});

	it("非法值逐项拒绝:bokeh 超 4 团 / 颜色带 url(", () => {
		expect(
			parseSkinManifest(withEffects({ bokeh: { colors: ["#1", "#2", "#3", "#4", "#5"] } })).ok,
		).toBe(false);
		expect(parseSkinManifest(withEffects({ glassShine: { color: "url(evil)" } })).ok).toBe(false);
	});

	it("空 effects 对象 → 字段消失;未知子键告警忽略", () => {
		const r = parseSkinManifest(withEffects({ future: 1 }));
		expect(r.ok).toBe(true);
		if (!r.ok) return;
		expect(r.skin.modes.light?.effects).toBeUndefined();
		expect(r.warnings.join()).toContain("future");
	});
});

describe("parseSkinManifest / chat(AI 聊天页专属外观)", () => {
	it("完整合法 chat 段(只有背景与壁纸)→ ok,全部保留", () => {
		const r = parseSkinManifest({
			...minimal(),
			modes: {
				light: {
					chat: {
						background: "linear-gradient(135deg, #f2f7e8, #edf4e0)",
						wallpaper: { image: "assets/chat-bg.webp", fit: "cover", overlay: 0.3, blur: 8 },
					},
				},
			},
		});
		expect(r.ok).toBe(true);
		if (!r.ok) return;
		const chat = r.skin.modes.light?.chat;
		expect(chat?.background).toContain("linear-gradient");
		expect(chat?.wallpaper?.image).toBe("assets/chat-bg.webp");
		expect(chat?.wallpaper?.overlay).toBe(0.3);
	});

	it("老包里的 accent/accentSecondary 静默忽略 —— chat 段只管背景,颜色派生自 colors.accent", () => {
		const r = parseSkinManifest({
			...minimal(),
			modes: {
				light: {
					chat: { accent: "#a3de4f", accentSecondary: "rgb(62, 201, 138)", background: "#fff" },
				},
			},
		});
		expect(r.ok).toBe(true);
		if (!r.ok) return;
		const chat = r.skin.modes.light?.chat as Record<string, unknown> | undefined;
		expect(chat?.background).toBe("#fff");
		expect(chat?.accent).toBeUndefined();
		expect(chat?.accentSecondary).toBeUndefined();
	});

	it("background 收渐变不收 url();非法值报错", () => {
		const evil = parseSkinManifest({
			...minimal(),
			modes: { light: { chat: { background: "url(https://x/y.png)" } } },
		});
		expect(evil.ok).toBe(false);
	});

	it("chat.wallpaper.image 走同一把资产白名单尺", () => {
		const r = parseSkinManifest({
			...minimal(),
			modes: { light: { chat: { wallpaper: { image: "../../etc/passwd" } } } },
		});
		expect(r.ok).toBe(false);
		if (r.ok) return;
		expect((r.issues ?? [r]).map((issue) => issue.message).join()).toContain(
			"chat.wallpaper.image",
		);
	});

	it("空 chat 对象 → 与没写同构(不留空字段)", () => {
		const r = parseSkinManifest({ ...minimal(), modes: { light: { chat: {} } } });
		expect(r.ok).toBe(true);
		if (!r.ok) return;
		expect(r.skin.modes.light?.chat).toBeUndefined();
	});
});

/**
 * 「这个段必须是对象」是 parseMode 里手写了九遍的同一段前奏,却一条测试都没有 ——
 * 抽公共 helper 之前先把行为钉住:路径要准、每段各报各的、缺字段不算错、数组和
 * null 都不是对象。
 */
describe("parseSkinManifest / 段必须是对象", () => {
	/** mode 里每个对象段,配它该报出来的路径。 */
	const OBJECT_SECTIONS = [
		"colors",
		"page",
		"chat",
		"glass",
		"fonts",
		"radius",
		"shadows",
		"effects",
		"wallpaper",
	] as const;

	it.each(OBJECT_SECTIONS)("modes.light.%s 收到非对象 → 拒绝,错误带该段路径", (section) => {
		for (const bad of ["字符串", 42, true, [], null]) {
			const r = parseSkinManifest({ ...minimal(), modes: { light: { [section]: bad } } });
			expect(r.ok, `${section} = ${JSON.stringify(bad)}`).toBe(false);
			if (r.ok) return;
			expect((r.issues ?? [r]).map((issue) => issue.message).join("\n")).toContain(
				`modes.light.${section}`,
			);
		}
	});

	it("多个段同时非对象 → 每段各报一条,不是遇错就停", () => {
		const r = parseSkinManifest({
			...minimal(),
			modes: { light: { colors: 1, glass: 2, radius: 3, shadows: 4 } },
		});
		expect(r.ok).toBe(false);
		if (r.ok) return;
		for (const section of ["colors", "glass", "radius", "shadows"]) {
			expect((r.issues ?? [r]).map((issue) => issue.message).join("\n")).toContain(
				`modes.light.${section}`,
			);
		}
	});

	it("段缺失(undefined)不算错 —— 只有写了才校验", () => {
		const light: Record<string, unknown> = {};
		for (const section of OBJECT_SECTIONS) light[section] = undefined;
		const r = parseSkinManifest({ ...minimal(), modes: { light } });
		expect(r.ok).toBe(true);
	});

	it("effects.glassShine 非对象 → 报的是它自己的路径,文案点明可为空对象", () => {
		const r = parseSkinManifest({
			...minimal(),
			modes: { light: { effects: { glassShine: "亮" } } },
		});
		expect(r.ok).toBe(false);
		if (r.ok) return;
		expect((r.issues ?? [r]).map((issue) => issue.message).join("\n")).toContain(
			"modes.light.effects.glassShine",
		);
		expect((r.issues ?? [r]).map((issue) => issue.message).join("\n")).toContain("可为空对象");
	});

	it("顶层 texts 非对象 → 拒绝,路径不带前缀点", () => {
		const r = parseSkinManifest({ ...minimal(), texts: ["首页"] });
		expect(r.ok).toBe(false);
		if (r.ok) return;
		expect(
			(r.issues ?? [r]).map((issue) => issue.message).some((e) => e.startsWith("texts:")),
		).toBe(true);
	});
});
