import { fail, type Result } from "@bilibili-notify/internal";
import { t as serverText } from "../i18n/index.js";
/**
 * **卡片皮肤包**的装包门(ADR-0014 决策 2 / 5 / 19)—— 不可信 zip →
 * `card-skin.json` 或 `manifest.json` 与分卡源码、包内资产,再把清单洗干净。
 *
 * 两段分开(`parseCardSkinPackage` 摊包、`checkCardSkinPackage` 验+洗)不是为了好看:
 * **编辑器保存走的是同一道验+洗**,只是资产清单来自盘上而不是 zip 里。合成一个函数的话,
 * 保存那条路要么绕过清洗(皮肤能在编辑器里把 `<script>` 存进盘),要么得自己拼一个假 zip。
 *
 * 与 dashboard 皮肤包(`skins/package.ts`)同规同纪律:zip-bomb 两道闸(解压前按 zip 头
 * 预筛,解压后按真实字节复核)、`__MACOSX/` 与 `.DS_Store` 静默忽略、资产名走白名单正则
 * 所以路径穿越连正则都进不来。压缩炸弹那道是**共用**的(`../zip-junk.ts`),不抄第二遍。
 *
 * **存盘的是洗过的产物**:清洗结果写回 manifest 再交给调用方。不这么做的话,盘上躺着
 * 的是原文、每次出图现洗一遍 —— 既慢,又让「装的时候报过的警告」在盘上无迹可寻。
 */

import {
	CARD_KINDS,
	CARD_PARTIAL_RE,
	CARD_SKIN_LIMITS,
	type CardSkinManifest,
	ok,
	parseCardSkin,
} from "@bilibili-notify/internal";
import { strFromU8, strToU8 } from "fflate";
import { openZipEntries } from "../zip-junk.js";
import { sanitizeCardBlockCss, sanitizeCardFrameCss } from "./css-sanitizer.js";
import { sanitizeCardBlockHtml } from "./html-sanitizer.js";

/** 清单在包内的名字。与 dashboard 的 `skin.json` 刻意不同名:两种包长得像,别互相认错。 */
export const CARD_SKIN_MANIFEST_FILE = "card-skin.json";

/**
 * 包内资产:**一级** `assets/` 目录 + 后缀白名单,名字只准小写字母 / 数字 / `.` `_` `-`。
 *
 * 与 dashboard 的 `isSkinAssetName` 同一把尺:这个名字要拼进磁盘路径、拼进出图 HTML 的
 * `src`,所以 `/` 与 `..` 连正则都进不来 —— 安全性由构造保证,不靠调用方记得检查。
 */
const CARD_SKIN_IMAGE_RE = /^assets\/[a-z0-9._-]+\.(png|jpe?g|webp|gif)$/;
/** 包内字体。卡片皮肤能自带字(皮肤级 `fonts` 在出图时注成 `@font-face`)。 */
const CARD_SKIN_FONT_RE = /^assets\/[a-z0-9._-]+\.(woff2|woff|ttf|otf)$/;

/** 这个名字能不能作为包内资产落盘 / 回读 —— 写盘、列清单、回读三道闸共用它。 */
export function isCardSkinAssetName(name: string): boolean {
	if (name.includes("..")) return false;
	return CARD_SKIN_IMAGE_RE.test(name) || CARD_SKIN_FONT_RE.test(name);
}

/**
 * `card-skin.json` 的字节上限。**从 schema 自己的上限算出来**,不手拍一个数:拍小了,
 * 一份每块都写满 CSS 的合法皮肤会卡在「清单过大」上,而那句错误里没有半个字提示是这道
 * 闸与 schema 不同意。七种卡各一份外框 CSS + `maxBlocks` 个块(每块 CSS 与自定义 HTML
 * 都顶格),再留四分之一给 JSON 的引号、转义与网格字段。
 */
export const MAX_CARD_SKIN_MANIFEST_BYTES = Math.ceil(
	CARD_KINDS.length *
		(CARD_SKIN_LIMITS.maxCssBytes +
			CARD_SKIN_LIMITS.maxBlocks * (CARD_SKIN_LIMITS.maxCssBytes + CARD_SKIN_LIMITS.maxHtmlBytes)) *
		1.25,
);

/** 每种卡可带一份 HTML、CSS，整套共用一个样式表。素材数仍单独检查。 */
const TEMPLATE_MANIFEST = "manifest.json";
const TEMPLATE_FILES = new Set([
	"shared.css",
	...CARD_KINDS.flatMap((k) => [`${k}.html`, `${k}.css`]),
]);
const MAX_CARD_SKIN_PACKAGE_FILES = CARD_SKIN_LIMITS.maxAssets + 2;
function partialName(name: string) {
	if (!name.startsWith("partials/") || !name.endsWith(".html")) return;
	const key = name.slice(9, -5);
	return CARD_PARTIAL_RE.test(key) ? key : undefined;
}

/** 解压后总量上限:满配资产 + 满配清单,再多就当 zip bomb 拦下。 */
export const MAX_CARD_SKIN_TOTAL_BYTES =
	CARD_SKIN_LIMITS.maxAssets * CARD_SKIN_LIMITS.maxAssetBytes + MAX_CARD_SKIN_MANIFEST_BYTES;

export type ParseCardSkinPackageResult = Result<{
	manifestRaw: unknown;
	assets: Map<string, Uint8Array>;
}>;

/** 预览与安装共同走完文件检查、清单校验和清洗；这里不写盘。 */
export function openCardSkinPackage(zip: Uint8Array) {
	const opened = parseCardSkinPackage(zip);
	if (!opened.ok) return opened;
	const checked = checkCardSkinPackage(opened.manifestRaw, new Set(opened.assets.keys()));
	if (!checked.ok) return checked;
	return ok({ manifest: checked.manifest, assets: opened.assets, warnings: checked.warnings });
}

/**
 * 摊开一个卡片皮肤包。**只管文件层面**(白名单、上限、JSON 合不合法),清单的形状与
 * 清洗归 {@link checkCardSkinPackage} —— 那一道保存时还要再走一遍。
 */
export function parseCardSkinPackage(zip: Uint8Array): ParseCardSkinPackageResult {
	const opened = openZipEntries(zip, {
		maxFiles: MAX_CARD_SKIN_PACKAGE_FILES,
		extraFiles: TEMPLATE_FILES,
		namedFiles: { matches: (name) => !!partialName(name), limit: CARD_SKIN_LIMITS.maxPartials },
		maxTotalBytes: MAX_CARD_SKIN_TOTAL_BYTES,
	});
	if (!opened.ok) return invalid([opened.message]);

	// 先认包的格式，防止 ZIP 中靠前的多余文件把模板作者指向旧清单。
	const split =
		Object.hasOwn(opened.entries, TEMPLATE_MANIFEST) ||
		Object.keys(opened.entries).some((name) => TEMPLATE_FILES.has(name) || partialName(name));
	const manifestName =
		split && !Object.hasOwn(opened.entries, CARD_SKIN_MANIFEST_FILE)
			? TEMPLATE_MANIFEST
			: CARD_SKIN_MANIFEST_FILE;
	const errors: string[] = [];
	let manifestBytes: Uint8Array | null = null;
	const sources = new Map<string, string>();
	const assets = new Map<string, Uint8Array>();
	for (const [name, data] of Object.entries(opened.entries)) {
		if (TEMPLATE_FILES.has(name) || partialName(name)) {
			const html = name.endsWith(".html");
			const max = html ? CARD_SKIN_LIMITS.maxTemplateBytes : CARD_SKIN_LIMITS.maxCssBytes;
			if (data.byteLength > max) {
				const reason = html
					? serverText("service.card-skins.html-sanitizer.text.19", { value0: max / 1024 })
					: serverText("service.skins.scoped-css.text.27", { value0: max / 1024 });
				return invalid([`${name}: ${reason}`]);
			}
			sources.set(name, strFromU8(data));
		} else if (name === CARD_SKIN_MANIFEST_FILE || name === TEMPLATE_MANIFEST) {
			if (manifestBytes) return invalid([serverText("cardSkin.templateFiles")]);
			if (data.byteLength > MAX_CARD_SKIN_MANIFEST_BYTES) {
				errors.push(
					serverText("service.card-skins.package.text.1", {
						value0: name,
						value1: Math.round(MAX_CARD_SKIN_MANIFEST_BYTES / 1024 / 1024),
					}),
				);
			} else {
				manifestBytes = data;
			}
		} else if (isCardSkinAssetName(name)) {
			// 解压后按**真实**字节复核 —— 上面那道信的是 zip 头,而头会撒谎。
			if (data.byteLength > CARD_SKIN_LIMITS.maxAssetBytes) {
				errors.push(
					serverText("service.card-skins.package.text.2", {
						value0: name,
						value1: Math.round(CARD_SKIN_LIMITS.maxAssetBytes / 1024 / 1024),
					}),
				);
			} else {
				assets.set(name, data);
			}
		} else {
			errors.push(
				serverText("service.card-skins.package.text.3", {
					value0: name,
					value1: split
						? `${manifestName}, shared.css, partials/*.html, {${CARD_KINDS.join(",")}}.{html,css}`
						: manifestName,
				}) + serverText("service.card-skins.package.text.4"),
			);
		}
	}
	// 文件数那道是粗筛(它连清单一起数);资产数得单独问一句 —— 不然一个不带清单的包
	// 能在文件数之内多塞一份资产,落盘之后编辑器就再也加不进东西。
	if (assets.size > CARD_SKIN_LIMITS.maxAssets) {
		errors.push(
			serverText("service.card-skins.package.text.5", {
				value0: assets.size,
				value1: CARD_SKIN_LIMITS.maxAssets,
			}),
		);
	}
	if (!manifestBytes && errors.length === 0)
		errors.push(serverText("service.card-skins.package.text.6", { value0: manifestName }));
	if (errors.length > 0 || !manifestBytes) return invalid(errors);

	try {
		const manifestRaw = JSON.parse(strFromU8(manifestBytes));
		if (sources.size) {
			const mismatch = () => invalid([serverText("cardSkin.templateFiles")]);
			if (
				!manifestRaw?.cards ||
				typeof manifestRaw.cards !== "object" ||
				Array.isArray(manifestRaw.cards)
			)
				return mismatch();
			const partials: Record<string, string> = {};
			for (const [file, source] of sources) {
				const key = partialName(file);
				if (key) partials[key] = source;
			}
			if (Object.keys(partials).length) {
				if (manifestRaw.partials !== undefined) return mismatch();
				manifestRaw.partials = partials;
			}
			if (sources.has("shared.css")) {
				if (manifestRaw.sharedCss !== undefined) return mismatch();
				manifestRaw.sharedCss = sources.get("shared.css");
			}
			for (const kind of CARD_KINDS) {
				const html = sources.get(`${kind}.html`),
					css = sources.get(`${kind}.css`);
				if (html === undefined && css === undefined) continue;
				const card = manifestRaw.cards[kind];
				if (
					!card ||
					typeof card !== "object" ||
					Array.isArray(card) ||
					html === undefined ||
					card.template !== undefined ||
					(css !== undefined && card.css !== undefined)
				)
					return mismatch();
				card.template = html;
				if (card.blocks === undefined) card.blocks = [];
				if (css !== undefined) card.css = css;
			}
		}
		return ok({ manifestRaw, assets });
	} catch {
		return invalid([serverText("service.card-skins.package.text.7", { value0: manifestName })]);
	}
}

/** 存储和编辑只操作一份清单。导出时按卡种分离作者可编辑的源码。 */
export function cardSkinFiles(input: CardSkinManifest): Record<string, Uint8Array> {
	const manifest = structuredClone(input);
	const files: Record<string, Uint8Array> = {};
	for (const [name, source] of Object.entries(manifest.partials ?? {}))
		files[`partials/${name}.html`] = strToU8(source);
	delete manifest.partials;
	if (manifest.sharedCss !== undefined) {
		files["shared.css"] = strToU8(manifest.sharedCss);
		delete manifest.sharedCss;
	}
	for (const kind of CARD_KINDS) {
		const card = manifest.cards[kind];
		if (card?.template === undefined) continue;
		files[`${kind}.html`] = strToU8(card.template);
		delete card.template;
		if (card.css !== undefined) {
			files[`${kind}.css`] = strToU8(card.css);
			delete card.css;
		}
	}
	files[Object.keys(files).length ? TEMPLATE_MANIFEST : CARD_SKIN_MANIFEST_FILE] = strToU8(
		JSON.stringify(manifest, null, "\t"),
	);
	return files;
}

export type CheckCardSkinPackageResult = Result<{ manifest: CardSkinManifest; warnings: string[] }>;

/**
 * 清单的形状 + 清洗,**装包与编辑器保存共用这一道**(ADR-0014 决策 19)。
 *
 * 顺序是有讲究的:先 `parseCardSkin` 把形状钉住(块 id、内置块名、网格、`showIf`),
 * 再逐段清洗 —— 反过来的话,清洗器拿到的 `kind` / `builtin` 可能根本不是块名,它只能
 * 按 `self` 洗,而作者收到的是一堆「挂点不在白名单」,真正的毛病在块名上。
 *
 * 清洗是**宽容模式**:非法选择器 / 属性 / 标签逐项丢弃并出 warning,只有超上限、占位符
 * 指向不存在的字段、洗完什么都不剩这三种才 `ok:false`(那三条由清洗器自己判)。洗空的
 * CSS 当「没写」处理(不留空串字段),但**不拒包** —— 拒了的话,一份只是把某个属性写在
 * 白名单外的皮肤会整份装不进来,而那个块的其它东西本来都是好的。
 */
export function checkCardSkinPackage(
	manifestRaw: unknown,
	assetNames: ReadonlySet<string>,
): CheckCardSkinPackageResult {
	const parsed = parseCardSkin(manifestRaw);
	if (!parsed.ok) return parsed;
	// zod 交回来的已经是一份新对象(不是调用方那份 raw),所以就地洗、就地写回。
	const manifest = parsed.manifest;
	const cleanedPartials = new Map<string, string>();
	const errors: string[] = [];
	const warnings: string[] = [];
	if (manifest.sharedCss !== undefined) {
		const res = sanitizeCardFrameCss(manifest.sharedCss);
		if (!res.ok) errors.push(`shared.css: ${res.message}`);
		else {
			warnings.push(...res.warnings.map((w) => `shared.css: ${w}`));
			manifest.sharedCss = res.css;
		}
	}

	for (const kind of CARD_KINDS) {
		const card = manifest.cards[kind];
		if (!card) continue;
		if (card.template !== undefined) {
			const res = sanitizeCardBlockHtml(card.template, {
				kind,
				assets: assetNames,
				template: true,
				partials: manifest.partials,
				cleanedPartials,
			});
			if (!res.ok) errors.push(`${kind}.html: ${res.message}`);
			else {
				warnings.push(...res.warnings.map((w) => `${kind}.html: ${w}`));
				card.template = res.html;
			}
		}
		if (card.css !== undefined) {
			const at = `cards.${kind}.css`;
			const res = sanitizeCardFrameCss(card.css);
			if (!res.ok) {
				errors.push(`${at}: ${res.message}`);
			} else {
				warnings.push(...res.warnings.map((w) => `${at}: ${w}`));
				if (res.css === "") delete card.css;
				else card.css = res.css;
			}
		}
		// svg 的 `id` **整张卡是一个命名空间**:渲染出来是一份文档,`url(#g)` 只认文档序里
		// 第一个。清洗器一次只看一个块,查不了这个,所以在这儿攒 —— 值是「哪些块用过它」,
		// 同一个块用两次也会出现两次(命名空间是卡,不是块)。
		const idUsers = new Map<string, string[]>();
		card.blocks.forEach((block, i) => {
			const at = `cards.${kind}.blocks[${i}]「${block.id}」`;
			if (block.css !== undefined) {
				const res = sanitizeCardBlockCss(block.css, {
					kind,
					...(block.kind === "builtin" ? { builtin: block.builtin } : {}),
				});
				if (!res.ok) {
					errors.push(`${at}.css: ${res.message}`);
				} else {
					warnings.push(...res.warnings.map((w) => `${at}.css: ${w}`));
					if (res.css === "") delete block.css;
					else block.css = res.css;
				}
			}
			if (block.kind !== "custom") return;
			const res = sanitizeCardBlockHtml(block.html, { kind, assets: assetNames });
			if (!res.ok) {
				errors.push(...(res.issues ?? [res]).map((issue) => `${at}.html: ${issue.message}`));
			} else {
				warnings.push(...res.warnings.map((w) => `${at}.html: ${w}`));
				block.html = res.html;
				for (const id of res.ids) {
					const users = idUsers.get(id);
					if (users) users.push(block.id);
					else idUsers.set(id, [block.id]);
				}
			}
		});

		// 重名只报 warning:画出来的不是废卡,只是「不是你想要的那个渐变」,而拒整包会让一套
		// 只是随手起名撞了的皮肤装不进来。
		for (const [id, users] of idUsers) {
			if (users.length < 2) continue;
			warnings.push(
				serverText("service.card-skins.package.text.8", {
					value0: kind,
					value1: id,
					value2: users.length,
					value3: [...new Set(users)]
						.map((id) => serverText("cardSkin.svgIdUser", { id }))
						.join(serverText("cardSkin.svgIdUserSeparator")),
					value4: id,
				}),
			);
		}
	}

	for (const kind of CARD_KINDS) {
		const card = manifest.cards[kind];
		if (!card) continue;
		checkAssetVars(card.assets, `cards.${kind}.assets`, assetNames, errors);
		card.blocks.forEach((block, i) => {
			checkAssetVars(
				block.assets,
				`cards.${kind}.blocks[${i}]「${block.id}」.assets`,
				assetNames,
				errors,
			);
		});
	}
	manifest.fonts?.forEach((font, i) => {
		const name = font.asset.slice(ASSET_REF_PREFIX.length);
		if (!assetNames.has(name)) {
			errors.push(
				serverText("service.card-skins.package.text.9", {
					value0: i,
					value1: font.family,
					value2: name,
				}),
			);
		} else if (!CARD_SKIN_FONT_RE.test(name)) {
			errors.push(
				serverText("service.card-skins.package.text.10", {
					value0: i,
					value1: font.family,
					value2: name,
				}),
			);
		}
	});

	if (manifest.partials) {
		for (const name of Object.keys(manifest.partials)) {
			const source = cleanedPartials.get(name);
			if (!source)
				errors.push(
					serverText("cardSkin.templateDirective", {
						value0: `partials/${name}.html (bn-include)`,
					}),
				);
			else manifest.partials[name] = source;
		}
	}
	warnings.push(...checkKnobUsage(manifest));

	return errors.length > 0 ? invalid(errors) : ok({ manifest, warnings });
}

/** 皮肤 CSS 里对旋钮变量的引用:`var(--bn-knob-<key>` 那一截。 */
/** CSS 里一处旋钮引用,第一组是 key。卡片工坊的 `read_card` 也照它认(别另写一份)。 */
export const KNOB_VAR_RE = /var\(--bn-knob-([a-z][a-z0-9-]*)/g;

/**
 * 旋钮声明与 CSS 里的引用**对一次表**。两边都只出 warning,不拦包:
 *
 * - **用了没声明**:那个变量永远不会被注入(注入面只认声明),兜底照画得出来 —— 只是
 *   面板上没有对应的控件,作者以为可调的东西其实拧不动。
 * - **声明了没人用**:面板上多一根拧了没反应的滑杆。
 *
 * 清洗过的 CSS 才对表(此时挂点与声明都已归一成 css-tree 的规范形态),所以这一步排在
 * 逐卡清洗之后。
 */
function checkKnobUsage(manifest: CardSkinManifest): string[] {
	const declared = new Set((manifest.knobs ?? []).map((k) => k.key));
	const used = new Set<string>();
	for (const kind of CARD_KINDS) {
		const card = manifest.cards[kind];
		if (!card) continue;
		for (const css of [
			card.template ? manifest.sharedCss : undefined,
			card.css,
			...card.blocks.map((b) => b.css),
		]) {
			for (const m of (css ?? "").matchAll(KNOB_VAR_RE)) used.add(m[1] as string);
		}
	}
	const out: string[] = [];
	for (const key of used) {
		if (!declared.has(key)) {
			out.push(serverText("service.card-skins.package.text.11", { value0: key }));
		}
	}
	for (const key of declared) {
		if (!used.has(key)) {
			out.push(serverText("service.card-skins.package.text.12", { value0: key, value1: key }));
		}
	}
	return out;
}

/** 清单里资产引用的前缀(`asset:assets/<文件>`),与 schema 的 `ASSET_REF_RE` 同构。 */
const ASSET_REF_PREFIX = "asset:";

/**
 * 根 / 块的资产变量表:每项都得指向包里真有的资产(图片或字体都行 —— 变量的值只是一个
 * data URL,作者拿它去 `background` 还是别处,不归这道门管)。
 */
function checkAssetVars(
	vars: Record<string, string> | undefined,
	at: string,
	assetNames: ReadonlySet<string>,
	errors: string[],
): void {
	for (const [key, ref] of Object.entries(vars ?? {})) {
		const name = ref.slice(ASSET_REF_PREFIX.length);
		if (!assetNames.has(name))
			errors.push(
				serverText("service.card-skins.package.text.13", { value0: at, value1: key, value2: name }),
			);
	}
}

/** 校验的原文与顺序同时保留在摘要和逐条原因里。 */
function invalid(messages: string[]) {
	return fail("invalid", messages.join("\n"), { issues: messages.map((message) => ({ message })) });
}
