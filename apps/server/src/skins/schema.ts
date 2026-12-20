import {
	SKIN_LIMITS as L,
	SKIN_COLOR_FUNCTIONS,
	SKIN_COLOR_TOKEN_MAP,
	SKIN_CONTROL_KEYS,
	SKIN_CONTROL_RANGES,
	SKIN_CURSOR_KEYS,
	SKIN_EASINGS,
	SKIN_MOTION,
	SKIN_SCHEMA_VERSION,
	SKIN_TEXT_SLOTS,
	type SkinControls,
	type SkinEffects,
	type SkinManifest,
	type SkinMode,
	isSkinCursorImage,
	skinAssetKind,
} from "@bilibili-notify/contract";
import { fail, ok, type Result } from "@bilibili-notify/internal";
/**
 * skin.json 校验层。类型与语义字段清单在 `@bilibili-notify/contract`(skin.ts);
 * 这里负责把不可信输入变成 SkinManifest:非法拒绝(errors)、未知字段忽略并告警
 * (warnings)、缺字段留空由前端回默认装。
 *
 * 值最终会注入页面 CSS 变量,所以一切颜色/背景值都过注入面防御:禁 url()(外联
 * 隐私泄露面)、var()(读内部变量)、分号/大括号/注释符(逃逸声明块)。
 */
import { z } from "zod";
import { t as serverText } from "../i18n/index.js";
import { sanitizeSkinCss } from "./css-sanitizer.js";

export type ParseSkinResult = Result<{ skin: SkinManifest; warnings: string[] }>;

// ---- 值语法校验 -----------------------------------------------------------

const FORBIDDEN_SUBSTRINGS = ["url(", "var(", "expression", ";", "{", "}", "@", "\\", "/*"];

const HEX_RE = /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
/** 函数名走契约那份共用名单;括号内容的判据是这一头自己的事。 */
const COLOR_FN_RE = new RegExp(
	`^(${SKIN_COLOR_FUNCTIONS.join("|")})\\(\\s*[0-9a-z%.,\\s/-]*\\)$`,
	"i",
);
const GRADIENT_HEAD_RE = /^(repeating-)?(linear|radial|conic)-gradient\(/i;
const GRADIENT_BODY_RE = /^[a-z0-9#%.,()\s/-]+$/i;

function hasForbidden(v: string): boolean {
	const low = v.toLowerCase();
	return FORBIDDEN_SUBSTRINGS.some((s) => low.includes(s));
}

/** 纯色:hex / transparent / rgb·hsl·oklch 函数色。 */
function isColor(v: string): boolean {
	if (hasForbidden(v)) return false;
	const t = v.trim();
	return HEX_RE.test(t) || t === "transparent" || COLOR_FN_RE.test(t);
}

/** 整页背景:纯色或渐变(可多层逗号叠加,整串限安全字符集)。 */
function isBackground(v: string): boolean {
	if (hasForbidden(v)) return false;
	const t = v.trim();
	if (isColor(t)) return true;
	return GRADIENT_HEAD_RE.test(t) && GRADIENT_BODY_RE.test(t);
}

// ---- mode 解析 ------------------------------------------------------------

const KNOWN_COLOR_KEYS = new Set(Object.keys(SKIN_COLOR_TOKEN_MAP));
const MAX_BOKEH_COLORS = L.maxBokehColors;
/** 阴影语法:与渐变同一把安全尺(数字/px/颜色函数/逗号),再叠 FORBIDDEN 黑名单。 */
const SHADOW_RE = /^[a-z0-9#%.,()\s/-]{1,200}$/i;

export { isSkinAssetName } from "@bilibili-notify/contract";

const WALLPAPER_FITS = new Set(["cover", "contain", "tile"]);
const POSITION_RE = /^[a-z0-9%\s]{1,40}$/i;
/** 字体名:任意语言文字/数字/空格/点/连字符;引号等标点进不来,合成层自己加引号。 */
const FONT_NAME_RE = /^[\p{L}\p{N}\s._-]{1,50}$/u;

/** 字体栈保留几个。超出的截掉 —— 回退链有 8 个已经绰绰有余。 */
const MAX_FONTS = L.maxFonts;

/**
 * css 字段的统一入口:清洗后存产物,warnings 挂 path 前缀透传;
 * 清洗后为空 = 与没写同构(不留空串字段)。
 */
function parseCssField(
	raw: unknown,
	path: string,
	errors: string[],
	warnings: string[],
): string | undefined {
	if (typeof raw !== "string") {
		errors.push(serverText("service.skins.schema.text.1", { value0: path }));
		return undefined;
	}
	const res = sanitizeSkinCss(raw);
	if (!res.ok) {
		errors.push(`${path}: ${res.message}`);
		return undefined;
	}
	warnings.push(...res.warnings.map((w) => `${path}: ${w}`));
	return res.css !== "" ? res.css : undefined;
}

function numberIn(v: unknown, min: number, max: number): v is number {
	return typeof v === "number" && Number.isFinite(v) && v >= min && v <= max;
}

function asRecord(v: unknown): Record<string, unknown> | null {
	return typeof v === "object" && v !== null && !Array.isArray(v)
		? (v as Record<string, unknown>)
		: null;
}

/**
 * 「这个段必须是对象」—— parseMode 里九个段落各手写过一遍的同一段前奏。
 *
 * 与 takeNumber 同规矩:**缺字段回 null 且不报错**(没写 ≠ 写错),写了但不是对象
 * 才记一条。调用方拿到 null 就整段跳过 —— 这也是为什么它不能早退:一个 mode 里
 * 几个段同时写错,要各报各的。
 */
function takeRecord(
	src: Record<string, unknown>,
	key: string,
	path: string,
	errors: string[],
	note = "",
): Record<string, unknown> | null {
	const v = src[key];
	if (v === undefined) return null;
	const rec = asRecord(v);
	// path 为空 = 顶层字段(texts),别给它拼出个前导点。
	if (!rec)
		errors.push(
			serverText("service.skins.schema.text.2", {
				value0: path ? `${path}.` : "",
				value1: key,
				value2: note,
			}),
		);
	return rec;
}

/**
 * 「可选数值字段 + 范围校验 + 越界记一条错」—— 壁纸、玻璃、圆角里都是同一套。
 *
 * 缺字段与越界都回 `undefined`,调用方只在有值时才写进 out:这几个 out 都用
 * `Object.keys(out).length > 0` 判空,写一个 `undefined` 进去会让空对象显得非空。
 */
function takeNumber(
	src: Record<string, unknown>,
	key: string,
	min: number,
	max: number,
	path: string,
	unit: string,
	errors: string[],
): number | undefined {
	const v = src[key];
	if (v === undefined) return undefined;
	if (!numberIn(v, min, max)) {
		errors.push(
			serverText("service.skins.schema.text.3", {
				value0: path,
				value1: key,
				value2: min,
				value3: max,
				value4: unit,
			}),
		);
		return undefined;
	}
	return v;
}

/** 壁纸段解析:整页 wallpaper 与 chat.wallpaper 同构,共用这一把尺。 */
function parseWallpaper(
	raw: unknown,
	path: string,
	errors: string[],
): SkinMode["wallpaper"] | undefined {
	const wp = asRecord(raw);
	if (!wp) {
		errors.push(serverText("service.skins.schema.text.4", { value0: path }));
		return undefined;
	}
	const out: NonNullable<SkinMode["wallpaper"]> = {};
	if (wp.image !== undefined) {
		if (typeof wp.image !== "string" || skinAssetKind(wp.image) !== "image") {
			errors.push(serverText("service.skins.schema.text.5", { value0: path }));
		} else {
			out.image = wp.image;
		}
	}
	if (wp.fit !== undefined) {
		if (typeof wp.fit !== "string" || !WALLPAPER_FITS.has(wp.fit)) {
			errors.push(serverText("service.skins.schema.text.6", { value0: path }));
		} else {
			out.fit = wp.fit as NonNullable<SkinMode["wallpaper"]>["fit"];
		}
	}
	if (wp.position !== undefined) {
		if (typeof wp.position !== "string" || !POSITION_RE.test(wp.position)) {
			errors.push(serverText("service.skins.schema.text.7", { value0: path }));
		} else {
			out.position = wp.position.trim();
		}
	}
	const overlay = takeNumber(
		wp,
		"overlay",
		L.wallpaperOverlay.min,
		L.wallpaperOverlay.max,
		path,
		"",
		errors,
	);
	if (overlay !== undefined) out.overlay = overlay;
	const blur = takeNumber(
		wp,
		"blur",
		L.wallpaperBlur.min,
		L.wallpaperBlur.max,
		path,
		"(px)",
		errors,
	);
	if (blur !== undefined) out.blur = blur;
	return Object.keys(out).length > 0 ? out : undefined;
}

// Every declared mode field must have a reader. The same keys decide which
// unknown fields deserve a compatibility warning, including retired sections.
type ModeReaders = {
	[K in keyof SkinMode]-?: (
		raw: Record<string, unknown>,
		path: string,
		errors: string[],
		warnings: string[],
	) => SkinMode[K];
};

const MODE_READERS: ModeReaders = {
	cursors(raw, path, errors, warnings) {
		const values = takeRecord(raw, "cursors", path, errors);
		if (!values) return;
		const base = `${path}.cursors`;
		const out: NonNullable<SkinMode["cursors"]> = {};
		for (const key of SKIN_CURSOR_KEYS) {
			const item = takeRecord(values, key, base, errors);
			if (!item) continue;
			const { image, x, y } = item;
			if (
				!isSkinCursorImage(image) ||
				![x, y].every(
					(n) => n === undefined || (numberIn(n, 0, L.cursorSize - 1) && Number.isInteger(n)),
				)
			) {
				errors.push(
					serverText("service.skins.schema.cursor", {
						field: `${base}.${key}`,
						size: L.cursorSize,
					}),
				);
				continue;
			}
			out[key] = {
				image,
				...(typeof x === "number" && { x }),
				...(typeof y === "number" && { y }),
			};
		}
		for (const key of Object.keys(values)) {
			if (!SKIN_CURSOR_KEYS.some((k) => k === key))
				warnings.push(serverText("service.skins.schema.text.21", { value0: base, value1: key }));
		}
		return Object.keys(out).length ? out : undefined;
	},
	colors(raw, path, errors, warnings) {
		const rawColors = takeRecord(raw, "colors", path, errors);
		if (!rawColors) return;
		const colors: Record<string, string> = {};
		for (const [key, value] of Object.entries(rawColors)) {
			if (!KNOWN_COLOR_KEYS.has(key)) {
				warnings.push(serverText("service.skins.schema.text.8", { value0: path, value1: key }));
				continue;
			}
			if (typeof value !== "string" || !isColor(value)) {
				errors.push(serverText("service.skins.schema.text.9", { value0: path, value1: key }));
				continue;
			}
			colors[key] = value.trim();
		}
		return Object.keys(colors).length > 0 ? colors : undefined;
	},
	page(raw, path, errors) {
		const page = takeRecord(raw, "page", path, errors);
		if (page?.background === undefined) return;
		if (typeof page.background !== "string" || !isBackground(page.background)) {
			errors.push(serverText("service.skins.schema.text.10", { value0: path }));
			return;
		}
		return { background: page.background.trim() };
	},
	wallpaper(raw, path, errors) {
		return parseWallpaper(raw.wallpaper, `${path}.wallpaper`, errors);
	},
	chat(raw, path, errors) {
		const chat = takeRecord(raw, "chat", path, errors);
		if (!chat) return;
		// chat 段只管背景:强调色派生自 colors.accent、玻璃件直用 glass 段,
		// 不另设一套参数。老包里的 accent/accentSecondary 静默忽略。
		const out: NonNullable<SkinMode["chat"]> = {};
		if (chat.background !== undefined) {
			if (typeof chat.background !== "string" || !isBackground(chat.background)) {
				errors.push(serverText("service.skins.schema.text.11", { value0: path }));
			} else {
				out.background = chat.background.trim();
			}
		}
		if (chat.wallpaper !== undefined) {
			const wp = parseWallpaper(chat.wallpaper, `${path}.chat.wallpaper`, errors);
			if (wp) out.wallpaper = wp;
		}
		return Object.keys(out).length > 0 ? out : undefined;
	},
	glass(raw, path, errors) {
		const glass = takeRecord(raw, "glass", path, errors);
		if (!glass) return;
		const out: NonNullable<SkinMode["glass"]> = {};
		for (const key of ["background", "border", "strongBackground", "strongBorder"] as const) {
			const v = glass[key];
			if (v === undefined) continue;
			if (typeof v !== "string" || !isColor(v)) {
				errors.push(serverText("service.skins.schema.text.12", { value0: path, value1: key }));
			} else {
				out[key] = v.trim();
			}
		}
		for (const key of ["blur", "strongBlur"] as const) {
			const v = takeNumber(
				glass,
				key,
				L.glassBlur.min,
				L.glassBlur.max,
				`${path}.glass`,
				"(px)",
				errors,
			);
			if (v !== undefined) out[key] = v;
		}
		return Object.keys(out).length > 0 ? out : undefined;
	},
	fonts(raw, path, errors, warnings) {
		const fonts = takeRecord(raw, "fonts", path, errors);
		if (!fonts) return;
		const out: NonNullable<SkinMode["fonts"]> = {};
		if (fonts.asset !== undefined) {
			if (typeof fonts.asset !== "string" || skinAssetKind(fonts.asset) !== "font") {
				errors.push(serverText("service.skins.schema.text.13", { value0: path }));
			} else {
				out.asset = fonts.asset;
			}
		}
		if (fonts.body !== undefined) {
			/**
			 * 字体栈**宽容收**:超长截断、CSS 原文的引号剥掉,只有真出现注入字符
			 * 才拒整包。
			 *
			 * 分寸在这里:一串十来个名字的中文字体栈是 AI 照 CSS 习惯写出来的格式
			 * 毛病(真机踩过,白烧一趟两分半的生成),截到 8 个毫发无伤;而 `url(`、
			 * 分号这类东西不是笔误是攻击信号,静默剔掉等于把它藏起来 —— 那种照旧拒。
			 */
			const list = Array.isArray(fonts.body) ? fonts.body : null;
			const names = list?.every((f) => typeof f === "string")
				? (list as string[]).map((f) =>
						f
							.trim()
							.replace(/^["']|["']$/g, "")
							.trim(),
					)
				: null;
			if (!names || names.length === 0 || !names.every((f) => FONT_NAME_RE.test(f))) {
				errors.push(serverText("service.skins.schema.text.14", { value0: path }));
			} else {
				if (names.length > MAX_FONTS) {
					warnings.push(
						serverText("service.skins.schema.text.15", { value0: path, value1: MAX_FONTS }),
					);
				}
				out.body = names.slice(0, MAX_FONTS);
			}
		}
		// 两栏各自成立:只传了字体文件、或只写了字体栈,都算数。全空 = 与没写同构。
		return Object.keys(out).length > 0 ? out : undefined;
	},
	radius(raw, path, errors) {
		const radius = takeRecord(raw, "radius", path, errors);
		if (!radius) return;
		const out: NonNullable<SkinMode["radius"]> = {};
		// 与 glass 段同形,只是两档圆角各有各的范围 —— 范围跟着键一起走在表里。
		for (const [key, range] of [
			["card", L.radiusCard],
			["pill", L.radiusPill],
			["button", L.radiusControl],
			["input", L.radiusControl],
			["popup", L.radiusControl],
		] as const) {
			const v = takeNumber(radius, key, range.min, range.max, `${path}.radius`, "(px)", errors);
			if (v !== undefined) out[key] = v;
		}
		return Object.keys(out).length > 0 ? out : undefined;
	},
	controls(raw, path, errors, warnings) {
		const values = takeRecord(raw, "controls", path, errors);
		if (!values) return;
		const out: SkinControls = {};
		const base = `${path}.controls`;
		for (const key of SKIN_CONTROL_KEYS) {
			const { min, max, unit } = SKIN_CONTROL_RANGES[key];
			const value = takeNumber(values, key, min, max, base, unit, errors);
			if (value !== undefined) out[key] = value;
		}
		if (values.easing !== undefined) {
			const easing = SKIN_EASINGS.find((name) => name === values.easing);
			if (easing) out.easing = easing;
			else
				errors.push(
					serverText("service.skins.schema.easing", {
						value0: base,
						value1: SKIN_EASINGS.join(" / "),
					}),
				);
		}
		for (const key of Object.keys(values)) {
			if (key !== "easing" && !Object.hasOwn(SKIN_CONTROL_RANGES, key)) {
				warnings.push(serverText("service.skins.schema.text.21", { value0: base, value1: key }));
			}
		}
		return Object.keys(out).length ? out : undefined;
	},
	railWidth(raw, path, errors) {
		return takeNumber(raw, "railWidth", L.railWidth.min, L.railWidth.max, path, "(px)", errors);
	},
	statValueFirst(raw, path, errors) {
		if (typeof raw.statValueFirst === "boolean") return raw.statValueFirst;
		errors.push(serverText("service.skins.schema.statValueFirst", { value0: path }));
	},
	shadows(raw, path, errors) {
		const shadows = takeRecord(raw, "shadows", path, errors);
		if (!shadows) return;
		const out: NonNullable<SkinMode["shadows"]> = {};
		for (const key of ["card", "elev"] as const) {
			const v = shadows[key];
			if (v === undefined) continue;
			if (typeof v !== "string" || hasForbidden(v) || !SHADOW_RE.test(v)) {
				errors.push(serverText("service.skins.schema.text.16", { value0: path, value1: key }));
			} else {
				out[key] = v.trim();
			}
		}
		return Object.keys(out).length > 0 ? out : undefined;
	},
	css(raw, path, errors, warnings) {
		return parseCssField(raw.css, `${path}.css`, errors, warnings);
	},
	effects(raw, path, errors, warnings) {
		const fx = takeRecord(raw, "effects", path, errors);
		if (!fx) return;
		const out: SkinEffects = {};

		const g = takeRecord(
			fx,
			"glassShine",
			`${path}.effects`,
			errors,
			serverText("service.skins.schema.text.17"),
		);
		if (g) {
			if (g.color !== undefined && (typeof g.color !== "string" || !isColor(g.color))) {
				errors.push(serverText("service.skins.schema.text.18", { value0: path }));
			} else {
				out.glassShine = g.color !== undefined ? { color: (g.color as string).trim() } : {};
			}
		}

		if (fx.bokeh !== undefined) {
			const b = asRecord(fx.bokeh);
			if (
				!b ||
				!Array.isArray(b.colors) ||
				b.colors.length === 0 ||
				b.colors.length > MAX_BOKEH_COLORS ||
				!b.colors.every((c) => typeof c === "string" && isColor(c))
			) {
				errors.push(
					serverText("service.skins.schema.text.19", { value0: path, value1: MAX_BOKEH_COLORS }),
				);
			} else {
				out.bokeh = { colors: b.colors.map((c) => (c as string).trim()) };
			}
		}

		for (const [key, spec] of Object.entries(SKIN_MOTION)) {
			const item = takeRecord(fx, key, `${path}.effects`, errors);
			if (!item) continue;
			const field = `${path}.effects.${key}`;
			const kind = spec.kinds.find((value) => value === item.kind);
			if (!kind) {
				errors.push(
					serverText("service.skins.schema.motionKind", { field, kinds: spec.kinds.join(" / ") }),
				);
			}
			const durationMs = takeNumber(item, "durationMs", spec.min, spec.max, field, "ms", errors);
			const color = typeof item.color === "string" ? item.color.trim() : undefined;
			if (item.color !== undefined && (!color || !isColor(color))) {
				errors.push(serverText("service.skins.schema.motionColor", { field }));
			}
			for (const name of Object.keys(item)) {
				if (!["kind", "durationMs", "color"].includes(name)) {
					warnings.push(
						serverText("service.skins.schema.text.21", { value0: field, value1: name }),
					);
				}
			}
			if (kind)
				Object.assign(out, {
					[key]: { kind, ...(color && { color }), ...(durationMs && { durationMs }) },
				});
		}
		for (const key of Object.keys(fx)) {
			// backgroundFlow(卡顿)与 particles(主人砍掉)均已移除:存量皮肤里的它们
			// 走这里的未知字段告警 + 忽略,优雅降级。
			if (!Object.hasOwn(SKIN_MOTION, key) && !["glassShine", "bokeh"].includes(key)) {
				warnings.push(serverText("service.skins.schema.text.20", { value0: path, value1: key }));
			}
		}
		return Object.keys(out).length > 0 ? out : undefined;
	},
};

const MODE_KEYS = Object.keys(MODE_READERS) as (keyof SkinMode)[];

function parseMode(
	raw: Record<string, unknown>,
	path: string,
	errors: string[],
	warnings: string[],
): SkinMode {
	const mode: SkinMode = {};

	for (const key of MODE_KEYS) {
		if (raw[key] === undefined) continue;
		const value = MODE_READERS[key](raw, path, errors, warnings);
		if (value !== undefined) Object.assign(mode, { [key]: value });
	}
	for (const key of Object.keys(raw)) {
		if (!Object.hasOwn(MODE_READERS, key))
			warnings.push(serverText("service.skins.schema.text.21", { value0: path, value1: key }));
	}
	return mode;
}

// ---- manifest 骨架 --------------------------------------------------------

const ManifestSchema = z.looseObject({
	schemaVersion: z.literal(SKIN_SCHEMA_VERSION, {
		error: () => serverText("service.skins.schema.text.22", { value0: SKIN_SCHEMA_VERSION }),
	}),
	name: z
		.string({ error: () => serverText("service.skins.schema.text.23") })
		.min(1, { error: () => serverText("service.skins.schema.text.24") })
		.max(50, { error: () => serverText("service.skins.schema.text.25") }),
	author: z
		.string()
		.max(50, { error: () => serverText("service.skins.schema.text.26") })
		.optional(),
	description: z
		.string()
		.max(200, { error: () => serverText("service.skins.schema.text.27") })
		.optional(),
	modes: z.looseObject({
		light: z.looseObject({}).optional(),
		dark: z.looseObject({}).optional(),
	}),
});

export function parseSkinManifest(input: unknown): ParseSkinResult {
	if (typeof input !== "object" || input === null || Array.isArray(input)) {
		return invalid([serverText("service.skins.schema.text.28")]);
	}
	const parsed = ManifestSchema.safeParse(input);
	if (!parsed.success) {
		return invalid(
			parsed.error.issues.map((i) =>
				i.path.length > 0 ? `${i.path.join(".")}: ${i.message}` : i.message,
			),
		);
	}
	const raw = parsed.data;
	if (!raw.modes.light && !raw.modes.dark) {
		return invalid([serverText("service.skins.schema.text.29")]);
	}

	const errors: string[] = [];
	const warnings: string[] = [];
	const KNOWN_TOP_KEYS = [
		"schemaVersion",
		"name",
		"author",
		"description",
		"modes",
		"texts",
		"css",
	];
	for (const key of Object.keys(input)) {
		if (!KNOWN_TOP_KEYS.includes(key))
			warnings.push(serverText("service.skins.schema.text.30", { value0: key }));
	}

	let texts: SkinManifest["texts"];
	const rec = takeRecord(input as Record<string, unknown>, "texts", "", errors);
	if (rec) {
		const out: Record<string, string> = {};
		for (const [slot, value] of Object.entries(rec)) {
			if (!(SKIN_TEXT_SLOTS as readonly string[]).includes(slot)) {
				warnings.push(serverText("service.skins.schema.text.31", { value0: slot }));
				continue;
			}
			if (typeof value !== "string" || value.length === 0 || value.length > L.maxTextChars) {
				errors.push(serverText("service.skins.schema.text.32", { value0: slot }));
				continue;
			}
			out[slot] = value;
		}
		if (Object.keys(out).length > 0) texts = out as SkinManifest["texts"];
	}

	let css: string | undefined;
	const rawCss = (input as Record<string, unknown>).css;
	if (rawCss !== undefined) css = parseCssField(rawCss, "css", errors, warnings);

	const modes: SkinManifest["modes"] = {};
	if (raw.modes.light) modes.light = parseMode(raw.modes.light, "modes.light", errors, warnings);
	if (raw.modes.dark) modes.dark = parseMode(raw.modes.dark, "modes.dark", errors, warnings);
	if (errors.length > 0) return invalid(errors);

	const skin: SkinManifest = {
		schemaVersion: SKIN_SCHEMA_VERSION,
		name: raw.name,
		...(raw.author !== undefined ? { author: raw.author } : {}),
		...(raw.description !== undefined ? { description: raw.description } : {}),
		modes,
		...(texts !== undefined ? { texts } : {}),
		...(css !== undefined ? { css } : {}),
	};
	return ok({ skin, warnings });
}

/** 校验的原文与顺序同时保留在摘要和逐条原因里。 */
function invalid(messages: string[]) {
	return fail("invalid", messages.join("\n"), { issues: messages.map((message) => ({ message })) });
}
