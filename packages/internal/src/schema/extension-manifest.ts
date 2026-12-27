import { z } from "zod";
import {
	EXTENSION_IMAGE_DATA_URL_RE,
	EXTENSION_IMAGE_MAX_CHARS,
	LIST_ITEM_ID_KEY,
} from "../extension/wire";
import { EXTENSION_SOURCE_FEATURES, BASE_FEATURE_KEYS } from "../features";
import { RESERVED_EXTENSION_IDS } from "../identity";
import { fail, type Issue, ok, type Result } from "../result";
import type { SettingsField, SettingsListField } from "../settings-field";
import { CREATOR_SEARCH_KINDS, LIVE_TEMPLATE_KEYS, POST_TEMPLATE_KEYS } from "../source";
import { packageText } from "../texts";
import { checkUserRegex } from "../util/regex-safety";

/**
 * 宿主认的契约:**档位区间** `[min, current]`(ADR-0019 决策 18)+ 档位下面的**契约小号**
 * `revision`(决策 59)。
 *
 * 清单里的 `apiVersion` 是拓展**要的那一档**。落在区间里就收;高于 `current` 是给更新的
 * BN 写的,低于 `min` 是给已经删掉退路的旧契约写的 —— 两头都是「不加载 + 说清楚为什么」,
 * 加载了再炸的话,炸在哪一半全凭运气。
 *
 * - 拓展**能用的东西变多**(事件表加一格、ctx 多一个方法、多一种积木)= `revision` 加一:要新东西
 *   的拓展在清单里写 `apiRevision`,旧 BN 当场说「要先升级 BN」,而不是照装、再把它报的东西整条
 *   拒掉。为别的原因发版不动它;形状与它一起由 `extension-contract-shape.test.ts` 钉着。
 * - `revision` **只增不归零** —— 抬档位也不归零:比较只看「拓展要的 ≤ BN 的」,归了零,在老档位上
 *   要过高小号的拓展就会被新 BN 错拒。
 * - **不兼容**的改动 = 抬 `min` 并删掉对应的退路。
 *
 * 1.0 契约从 1/0 起号。公开 SDK 首版后，群聊作品与来源账号使用小号 1。
 * 只保留当前strict清单。历史v1/v2不兼容,不转换;
 * 同号旧开发包不能单凭数字区分,历史provides及旧嵌套形状由严格清单拒收。
 */
export interface ExtensionApiRange {
	readonly min: number;
	readonly current: number;
	readonly revision: number;
}
export const EXTENSION_LIVE_INTERACTIONS_REVISION = 7;
export const EXTENSION_LINK_PREPARE_CARD_REVISION = 8;
export const EXTENSION_VIEWER_ENTER_REVISION = 9;
export const EXTENSION_API_RANGE: ExtensionApiRange = Object.freeze({
	min: 1,
	current: 1,
	revision: 15,
});

/**
 * 拓展要的契约:档位 + 小号。小号**缺省 0** —— 清单与市场索引里都是选填。
 * 清单、索引条目与读清单的结论都长这样,判「装得了吗」只认这一种形状。
 */
export interface ExtensionApiRequirement {
	readonly apiVersion: number;
	readonly apiRevision?: number;
}

/** 这一档落不落在区间里(不看小号)。 */
function tierAccepted(apiVersion: number, range: ExtensionApiRange): boolean {
	return apiVersion >= range.min && apiVersion <= range.current;
}

/**
 * 拓展要的这台 BN 给不给得起:档位落在区间里,**且**要的小号不比 BN 的高 —— 读清单与市场判
 * 「装得了吗」用的是同一把尺子。
 */
export function apiVersionAccepted(
	requires: ExtensionApiRequirement,
	range: ExtensionApiRange = EXTENSION_API_RANGE,
): boolean {
	return tierAccepted(requires.apiVersion, range) && (requires.apiRevision ?? 0) <= range.revision;
}

/** 契约小号那一格:非负整数。清单 v3 与市场索引共用这一条。 */
export const ApiRevisionSchema = z.number().int().nonnegative();

/**
 * 清单里可译文字的长度上限（3b-43）。译文文件与清单共用这几个数：两边各写一份，
 * 迟早会一边改了、另一边还在用旧数。
 */
export const EXTENSION_DISPLAY_LABEL_MAX_CHARS = 64;
export const EXTENSION_SHORT_LABEL_MAX_CHARS = 8;
export const EXTENSION_ITEM_LABEL_MAX_CHARS = 16;

/**
 * 这个拓展开的是哪一口。
 *
 * 只有两口(ADR-0012):**推送源**接进「推送目标」,**订阅源**接进「订阅 UP 主」。
 * 面板要在不加载代码的前提下把卡片归类,所以它得从清单里读得出来:由
 * `contributes` 的键推出来({@link manifestProvides})。
 *
 * `devtools` 不在这里:开发入口只在开发版生效,单开这一口的拓展在发行版里什么都不做;
 * 而 `provides` 要供面板分节、数连接,不能混进开发版专属的能力。
 */
export const EXTENSION_PROVIDES = ["push", "subscription"] as const;
export const ExtensionProvidesSchema = z.enum(EXTENSION_PROVIDES);
export type ExtensionProvides = z.infer<typeof ExtensionProvidesSchema>;

/**
 * 一个拓展现在处于什么状态 —— 与主人按的那个开关是**两件事**:开关开着而它没跑,
 * 恰恰是最需要看见的那一格。宿主的装载器产出它,面板契约原样转出,所以只在这儿写一份。
 */
export const EXTENSION_RUN_STATES = [
	/** 跑着。 */
	"running",
	/** 主人把开关关了。没启用的拓展一行代码都不会被 import。 */
	"disabled",
	/** 连着加载失败,自动停用了。 */
	"blocked",
	/** 这一次加载炸了。 */
	"failed",
	/** 清单读不了 / 与目录对不上 / 缺入口。 */
	"unreadable",
	/** 给别的宿主契约版本写的。 */
	"incompatible",
	/**
	 * 开着,但盘上那份代码这个进程**干净地换不上**(同一个 URL 早被 import 过另一份,ESM 的
	 * 模块缓存删不掉)—— 不跑,等主人选重启或只重载(ADR-0012 决策 47)。
	 */
	"staged",
	/**
	 * 开着,但存着的设置过不了它**自己交的那份 zod**(`ctx.settings(schema)`)—— 不跑,等主人把
	 * 设置改对;改对了自己起来(ADR-0019 决策 36)。
	 *
	 * 🔴 不是加载失败:代码没毛病,不记失败账。也不「按没有算」地照跑 —— 桥拿到一份空名单,插件
	 * 来连收 401,按协议**永久**不再重连;不起的话插件收 404、退避重连,改对了自己回来。
	 */
	"settings-invalid",
] as const;
export type ExtensionRunState = (typeof EXTENSION_RUN_STATES)[number];

/**
 * 拓展 id —— 它同时是**三个地方的一段**:URL(`/ext/:id/*`)、装载目录
 * (`<dataDir>/extensions/<id>/`)、失败记账的键。所以「非空字符串」远远不够,而且必须
 * **在清单校验这一步**就拦住:放过去之后每一处都得自己防一遍,漏一处就是路径穿越。
 *
 * 一律**小写** —— 不是洁癖:macOS 与 Windows 的文件系统不分大小写,`Douyin` 与 `douyin`
 * 会落进同一个目录,而 URL 那一段是分的,两边对不上。
 */
/**
 * id 的一段:小写字母、数字、连字符,首尾必须是字母或数字。
 *
 * 导出的是**这一份**,不是抄一份 —— 市场索引的 `namespace`(ADR-0013)长的就是 id 的
 * 一段:各写一份正则的话,哪天放宽一边,另一边会静默把合法的命名空间判成非法。
 */
export const ID_SEGMENT = "[a-z0-9](?:[a-z0-9-]*[a-z0-9])?";

/** 光是「一段」的 schema;长度上限由用它的人各自加(id 是 64,命名空间是 32)。 */
export const IdSegmentSchema = z.string().regex(new RegExp(`^${ID_SEGMENT}$`), {
	error: () => packageText("internal.schema.extension-manifest.1"),
});

/**
 * `Object.prototype` 自己身上的名字(`constructor` / `toString` / `valueOf` / `hasOwnProperty`
 * / `__proto__` …)。
 *
 * 拓展 id、设置项的 key、动作名都是**拿来查表的键** —— 查的若是普通对象,`name in obj` 与
 * `obj[name]` 会顺着原型链摸到内置函数,一个根本没声明的名字就被当成「有」。各自的正则挡不全
 * (字母开头照样拼得出 `toString`),所以单独拒;查表那头也用 Map / Set(或 `Object.hasOwn`)
 * 而不是裸下标,两道都在。
 */
export function isPrototypeName(name: string): boolean {
	return Object.hasOwn(Object.prototype, name);
}

export function prototypeNameMessage(what: string): string {
	return packageText("internal.schema.extension-manifest.2", { value0: what });
}

/**
 * 形状是 `<名字>` 或 `<命名空间>.<名字>`(ADR-0013):**没有点的 id 保留给官方源**,第三方源
 * 发的拓展必须带自己的命名空间。命名空间烧进 id 而不是装的时候拼 —— id 在 BN 里是落盘的
 * 键(连接的 `extensionId`、设置槽、目录名),它必须与用户怎么称呼那个源无关。
 * 一个点、两段各自非空,所以拼不出 `..`,当目录名与 URL 段都安全。
 */
export const ExtensionIdSchema = z
	.string()
	.min(1)
	.max(64)
	.regex(new RegExp(`^${ID_SEGMENT}(?:\\.${ID_SEGMENT})?$`), {
		error: () => packageText("internal.schema.extension-manifest.3"),
	})
	// 小写那几个里正则放得过的只有 `constructor`,但 id 是 `globals.extensions` 等处的键。
	.refine((id) => !isPrototypeName(id), {
		error: () => prototypeNameMessage(packageText("internal.schema.extension-manifest.4")),
	})
	// 内置集成键由宿主在接收时另验；通用打包器这里只保留核心自己的名字。
	// `core`、`image`、`ai` 是核心自己的名字(日志等级里核心那三格的键;`core` 还是设置文件名),拓展叫它们就和核心撞。
	.refine((id) => !RESERVED_EXTENSION_IDS.includes(id), {
		error: () =>
			packageText("internal.schema.extension-manifest.5", {
				value0: RESERVED_EXTENSION_IDS.join("、"),
			}),
	});

/** 命名空间那一段;没有点 = 官方源的拓展,回 `undefined`。 */
export function extensionNamespaceOf(id: string): string | undefined {
	const dot = id.indexOf(".");
	return dot < 0 ? undefined : id.slice(0, dot);
}

/**
 * 拓展版本号 —— 一个真 semver(`1.0.0` / `1.0.0-alpha.1`)。
 *
 * 它是**失败记账的另一半**:记账按 id + 版本(ADR-0012 后果段),换一版就该重新给机会。
 * 所以它必须能比大小、必须一眼看得出「换过版本」——`latest` 这种活标签做不到。
 */
export const ExtensionVersionSchema = z.string().regex(
	// 与 tag 守卫(assert-extension-tag.sh)、并索引脚本(marketplace-index.mjs 的 SEMVER)
	// 是同一把尺子:不收前导零、不收 build 元数据。三把对同一批样本的答案由
	// marketplace-index.test.mjs 钉着。
	/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$/,
	{ error: () => packageText("internal.schema.extension-manifest.6") },
);

/*
 * ---- `extension.json` —— 拓展包的清单 ----------------------------------------------
 *
 * **它要在代码跑起来之前就把话说全**:面板列出「装了但没启用」的拓展、执行之前判兼容、
 * 失败记账拿得到身份,这三件事都发生在 `import()` 之前(ADR-0012 决策 8)。所以清单里不放
 * 任何「要跑一下才知道」的东西 —— 而表单声明、外观、开哪一口**是静态数据**,从来不属于
 * 那一类:v3 把它们全搬进了清单(ADR-0019 决策 16),代码那边只剩行为与 zod 校验。
 *
 * 读法固定是**先单读 `apiVersion`,再按那一档的格式校验其余**({@link parseExtensionManifest})
 * —— 以后格式再变,旧宿主说的是「版本不合」,而不是「清单读不了」。
 */

/**
 * **身份那几格** —— 每一档清单都有、而且读法永远不变。
 *
 * 版本不合的拓展也要在面板上占一行、写得出「××× 3.0.0 要更新的 BN」,所以这几格是
 * 跨档位的承诺:它们以后只许加可选格,不许改。
 */
const identityShape = {
	id: ExtensionIdSchema,
	name: z.string().min(1),
	/** 一句话说清它是干嘛的 —— 拓展页卡片上印的就是这句。 */
	description: z.string().min(1),
	version: ExtensionVersionSchema,
	/**
	 * 卡片上的图标,一段 SVG。**可选** —— 没有就退回灰方章,不是拒绝加载的理由。
	 * 内容在加载时过白名单(拓展能独立发版的代价:图标不能住在主程序的闭表里)。
	 */
	icon: z.string().max(64_000).optional(),
};

/** 不认识的档位只按这几格读 —— 其余部分可能是我们根本不认识的格式,不挑它的毛病。 */
const ExtensionIdentitySchema = z.object(identityShape);
export type ExtensionIdentity = z.infer<typeof ExtensionIdentitySchema>;

// ---- v3 的积木 -----------------------------------------------------------------------

/**
 * 设置项的键 —— 值落在 `settings[key]` / `config[key]`,面板还拿它拼表单路径。
 *
 * 字母开头挡住 `__proto__` 这类下划线开头的;字母开头的 `constructor` / `toString` / `valueOf`
 * 正则挡不住,由后面那道单独拒。不带点与连字符:面板拼路径用的就是点。
 */
export const FieldKeySchema = z
	.string()
	.max(64)
	.regex(/^[a-zA-Z][a-zA-Z0-9_]*$/, {
		error: () => packageText("internal.schema.extension-manifest.7"),
	})
	.refine((key) => !isPrototypeName(key), {
		error: () => prototypeNameMessage(packageText("internal.schema.extension-manifest.8")),
	});

const fieldBase = {
	key: FieldKeySchema,
	label: z.string().min(1),
	description: z.string().optional(),
	required: z.boolean().optional(),
};

const StringFieldSchema = z.strictObject({
	...fieldBase,
	type: z.literal("string"),
	default: z.string().optional(),
	placeholder: z.string().optional(),
	/** 面板遮住、备份脱敏 —— 拓展的键名归拓展自己起,密钥必须声明出来,不能靠猜。 */
	secret: z.boolean().optional(),
	multiline: z.boolean().optional(),
	monospace: z.boolean().optional(),
	/** 面板替主人生成一串(格式由 BN 定),新建时明文显示一次(ADR-0019 决策 21)。 */
	generate: z.boolean().optional(),
});

const NumberFieldSchema = z.strictObject({
	...fieldBase,
	type: z.literal("number"),
	default: z.number().optional(),
	min: z.number().optional(),
	max: z.number().optional(),
	step: z.number().positive().optional(),
	unit: z.string().optional(),
});

const BooleanFieldSchema = z.strictObject({
	...fieldBase,
	type: z.literal("boolean"),
	default: z.boolean().optional(),
});

/**
 * 拓展交的图片 —— 判据见 {@link EXTENSION_IMAGE_DATA_URL_RE} 与 {@link EXTENSION_IMAGE_MAX_CHARS}
 * (住 `extension/wire`,面板也用同一份)。
 */
export const ExtensionImageSchema = z
	.string()
	.max(EXTENSION_IMAGE_MAX_CHARS, {
		error: () => packageText("internal.schema.extension-manifest.9"),
	})
	.regex(EXTENSION_IMAGE_DATA_URL_RE, {
		error: () => packageText("internal.schema.extension-manifest.10"),
	});

const EnumFieldSchema = z.strictObject({
	...fieldBase,
	type: z.literal("enum"),
	options: z
		.array(
			z.strictObject({
				value: z.string().min(1),
				label: z.string().min(1),
				/** 选项卡片上那枚图标(桥的 koishi / AstrBot logo)。 */
				icon: ExtensionImageSchema.optional(),
			}),
		)
		.min(1),
	default: z.string().optional(),
});

/** 一格「单值」设置项 —— 列表的每一项、推送源的连接配置项都只能由它们拼。 */
const ScalarFieldSchema = z.discriminatedUnion("type", [
	StringFieldSchema,
	NumberFieldSchema,
	BooleanFieldSchema,
	EnumFieldSchema,
]);

/**
 * 这一格是不是**密钥**:标了 `secret` 的,以及 `generate` 的 —— 后者一律算(ADR-0019 决策 35),
 * 它生成的就是 token,没标 `secret` 也不能原样下发给浏览器、原样进备份。
 *
 * 🔴 判「是不是密钥」一律走这里:遮挡、备份脱敏、`title` 不许指向密钥,三处各写一份的话,
 * 迟早有一处只认 `secret` —— 那一处就是明文漏出去的地方。
 */
export function isSecretField(field: {
	type: string;
	secret?: boolean;
	generate?: boolean;
}): boolean {
	return field.type === "string" && (field.secret === true || field.generate === true);
}

/** 形状宽松的一格,只给 {@link checkFieldList} 用 —— 四种单值与列表都能塞进来。 */
interface FieldLike {
	key: string;
	type: string;
	default?: unknown;
	required?: boolean;
	secret?: boolean;
	generate?: boolean;
	min?: number;
	max?: number;
	options?: readonly { value: string }[];
	// 列表才有的那几格
	fields?: readonly FieldLike[];
	title?: string;
	mark?: string;
	toggle?: string;
	newItemCopy?: readonly ({ field: string } | { host: string })[];
}

/**
 * 列表自己声明的那几格引用(`title` / `mark` / `toggle` / `newItemCopy`)必须指到项里一格、
 * 类型也对得上 —— 指歪了的话面板上那张卡就少一块,而没人报错。
 */
function checkListRefs(list: FieldLike, at: number, ctx: z.RefinementCtx): void {
	const items = list.fields ?? [];
	const find = (key: string | undefined) => items.find((item) => item.key === key);
	const issue = (path: (string | number)[], message: string) =>
		ctx.addIssue({ code: "custom", path: [at, ...path], message });

	const title = find(list.title);
	if (title?.type !== "string" || title.required !== true) {
		issue(
			["title"],
			packageText("internal.schema.extension-manifest.11", { value0: String(list.title) }),
		);
	} else if (isSecretField(title)) {
		// 标题印在卡头与删除确认框里、一直摆在屏幕上 —— 指向密钥就是把密钥全文上屏(决策 38)。
		issue(
			["title"],
			packageText("internal.schema.extension-manifest.12", { value0: String(list.title) }),
		);
	}
	if (list.mark !== undefined && find(list.mark)?.type !== "enum") {
		issue(["mark"], packageText("internal.schema.extension-manifest.13", { value0: list.mark }));
	}
	if (list.toggle !== undefined && find(list.toggle)?.type !== "boolean") {
		issue(
			["toggle"],
			packageText("internal.schema.extension-manifest.14", { value0: list.toggle }),
		);
	}
	list.newItemCopy?.forEach((entry, i) => {
		if ("field" in entry && find(entry.field)?.type !== "string") {
			issue(
				["newItemCopy", i, "field"],
				packageText("internal.schema.extension-manifest.15", { value0: entry.field }),
			);
		}
	});
	items.forEach((item, i) => {
		if (item.key === LIST_ITEM_ID_KEY) {
			issue(
				["fields", i, "key"],
				packageText("internal.schema.extension-manifest.16", { value0: LIST_ITEM_ID_KEY }),
			);
		}
	});
}

/**
 * 一张表里跨格 / 格内跨字段的规矩 —— 单格的 schema 表达不了的那些。
 *
 * 每一条都点名到具体那一格:拓展是我们自己写的,信息给足才修得快。
 */
function checkFieldList(fields: readonly FieldLike[], ctx: z.RefinementCtx): void {
	const seen = new Set<string>();
	fields.forEach((field, i) => {
		if (seen.has(field.key)) {
			ctx.addIssue({
				code: "custom",
				path: [i, "key"],
				message: packageText("internal.schema.extension-manifest.17", { value0: field.key }),
			});
		}
		seen.add(field.key);
		if (field.min !== undefined && field.max !== undefined && field.min > field.max) {
			ctx.addIssue({
				code: "custom",
				path: [i, "min"],
				message: packageText("internal.schema.extension-manifest.18"),
			});
		}
		if (field.options) {
			const values = new Set<string>();
			field.options.forEach((option, j) => {
				if (values.has(option.value)) {
					ctx.addIssue({
						code: "custom",
						path: [i, "options", j, "value"],
						message: packageText("internal.schema.extension-manifest.19", { value0: option.value }),
					});
				}
				values.add(option.value);
			});
			if (typeof field.default === "string" && !values.has(field.default)) {
				ctx.addIssue({
					code: "custom",
					path: [i, "default"],
					message: packageText("internal.schema.extension-manifest.20", { value0: field.default }),
				});
			}
		}
		if (field.type === "list") checkListRefs(field, i, ctx);
	});
}

/** 列表:对象数组,每一项一张卡(ADR-0019 决策 21)。**只嵌一层** —— 项里不能再有列表。 */
const ListFieldSchema = z.strictObject({
	...fieldBase,
	type: z.literal("list"),
	fields: z.array(ScalarFieldSchema).min(1).max(64).superRefine(checkFieldList),
	/** 哪一格当卡片标题 —— 必须是项里一格必填的 string。 */
	title: FieldKeySchema,
	/** 一项叫什么(「接入」)—— 「新建接入」「还没有接入」「删掉这条接入?」。不给就用 `label`。 */
	itemLabel: z.string().min(1).max(EXTENSION_ITEM_LABEL_MAX_CHARS).optional(),
	/** 哪个 enum 的选中项图标当卡片左上的方块。 */
	mark: FieldKeySchema.optional(),
	/** 哪一格 boolean 画成卡上的「停用 / 启用」;关着的项 BN 盖成「已停用」。 */
	toggle: FieldKeySchema.optional(),
	/**
	 * 新建弹窗底部要成对复制的几样(ADR-0009 决策 21「token 与地址成对交出去」):BN 现算的
	 * 值,或者本项的某一格 string(新建时它还是明文)。
	 */
	newItemCopy: z
		.array(
			z.union([
				z.strictObject({ host: z.literal("extensionUrl"), label: z.string().min(1) }),
				z.strictObject({ field: FieldKeySchema }),
			]),
		)
		.max(8)
		.optional(),
	/** 删除确认里「删了会怎样」那句 —— 安全提示,通用说法说不出来。 */
	removeWarning: z.string().min(1).optional(),
});

/** 一格设置项 —— 按**数据类型**分,不按控件分(ADR-0019 决策 17)。 */
export const SettingsFieldSchema = z.discriminatedUnion("type", [
	StringFieldSchema,
	NumberFieldSchema,
	BooleanFieldSchema,
	EnumFieldSchema,
	ListFieldSchema,
]);

/**
 * `{ fields: [...] }` —— 表单永远是这一个形状。
 *
 * 推送源的连接配置项只收单值:连接的 config 是**扁平的一层键值**,面板那侧生成的是
 * `config[key] = v`。
 */
const SettingsSchema = z.strictObject({
	fields: z.array(SettingsFieldSchema).max(64).superRefine(checkFieldList),
});
/**
 * 颜色进样式,而清单来自第三方 —— 只收 hex,别的写法(`url(...)`、带分号的)一律拒。
 */
const HexColorSchema = z.string().regex(/^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/, {
	error: () => packageText("internal.schema.extension-manifest.21"),
});

/** 一个口在界面上的样子(ADR-0012 决策 46 那三格,`tint` 改名 `color`)。 */
const displayShape = {
	/** 全名:新建连接 / 平台选择那一排。 */
	label: z.string().min(1).max(EXTENSION_DISPLAY_LABEL_MAX_CHARS),
	/** 短名:卡片上那个方章。 */
	shortLabel: z.string().min(1).max(EXTENSION_SHORT_LABEL_MAX_CHARS),
	color: HexColorSchema,
	/** 平台图标:图片 data URL(面板第 4 期当 `<img>` 画)。与清单身份那格的内联 SVG 是两回事。 */
	icon: ExtensionImageSchema.optional(),
};
const ShortNounSchema = z
	.string()
	.min(1)
	.max(EXTENSION_SHORT_LABEL_MAX_CHARS)
	.refine((value) => value.trim() !== "");
/**
 * 订阅源声明的特性(ADR-0019 决策 4 / 5):配置弹层只列这几种,上报没声明的那一种宿主不收。
 *
 * 周期「正在直播」(`liveStreaming`)要**同时声明开播与下播**(⑬d):只报开播的源没有下播事件把这一场
 * 收掉。声明了它还得实现 `fetchLiveStatus`,那一条在登记时核(宿主的 `assertSourceDef`)。
 */
const SupportedFeaturesSchema = z
	.array(z.enum(EXTENSION_SOURCE_FEATURES))
	.min(1)
	.refine(
		(features) => new Set(features).size === features.length,
		"supportedFeatures must not repeat a feature",
	)
	.superRefine((features, ctx) => {
		for (const feature of ["liveStreaming", "viewerChat", "viewerEnter"] as const) {
			if (
				features.includes(feature) &&
				!(features.includes("liveStart") && features.includes("liveEnd"))
			) {
				ctx.addIssue({
					code: "custom",
					message: `${feature} also requires liveStart and liveEnd`,
				});
			}
		}
	});

/**
 * 包内路径:相对拓展根、不带 `./`、不许 `..` —— 每一段都得以字母或数字开头,
 * 所以 `.`、`..`、空段都拼不出来。
 */
const PACKAGE_PATH_SEGMENT = "[A-Za-z0-9][A-Za-z0-9._-]*";
const PackagePathSchema = z
	.string()
	.max(128)
	.regex(new RegExp(`^${PACKAGE_PATH_SEGMENT}(?:/${PACKAGE_PATH_SEGMENT})*$`), {
		error: () => packageText("internal.schema.extension-manifest.22"),
	});

const ContributesSchema = z
	.strictObject({
		/** 宿主按完整域名和路径范围挑出候选，拓展没有观察群消息的入口。 */
		linkResolver: z
			.strictObject({
				patterns: z
					.array(
						z.strictObject({
							host: z
								.string()
								.max(253)
								.regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/),
							pathPrefix: z
								.string()
								.max(256)
								.regex(/^\/(?:[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*\/?)?$/),
						}),
					)
					.min(1)
					.max(32),
			})
			.optional(),
		push: z
			.strictObject({
				...displayShape,
				/** 主人新建连接时要填的那几栏。桥那种「连接是挑出来的」可以不写。 */
				settingsFields: z.array(ScalarFieldSchema).max(64).superRefine(checkFieldList).optional(),
			})
			.optional(),
		subscription: z
			.strictObject({
				...displayShape,
				shortLabel: displayShape.shortLabel.optional(),
				color: displayShape.color.optional(),
				/** 这个平台管「一条动态」叫什么(抖音:作品)。不给就叫「动态」。 */
				postNoun: ShortNounSchema.optional(),
				/** 这个平台管创作者叫什么(抖音:博主)。不给就落中性叫法(`sourceNounsOf` 的中性词)。 */
				creatorNoun: ShortNounSchema.optional(),
				/** 这个平台管外部 id 叫什么(如「账号」)。身份标签用它,不给就写平台名。 */
				externalIdNoun: ShortNounSchema.optional(),
				displayIdNoun: ShortNounSchema.optional(),
				/**
				 * 搜人输入框收哪几种输入(id / 链接 / 名字);提示句由核心按这份声明拼,来源不自己写句子。拼句的
				 * 叫法函数随第 4 期,在那之前面板对拓展一律用通用说法。
				 */
				searchAccepts: z
					.array(z.enum(CREATOR_SEARCH_KINDS))
					.min(1)
					.refine(
						(inputs) => new Set(inputs).size === inputs.length,
						"searchAccepts must not repeat an input",
					)
					.optional(),
				/**
				 * 外部 id 长什么样(3b-58):正则的源码字符串,宿主按整串匹配,核新建订阅的外部 id。不给就只做中立
				 * 校验。编译不过 / 超长 / 疑似灾难性回溯的在这里就拒 —— 清单读不了、拓展装不上,不留到每次
				 * 新建订阅时才炸(长度上限与疑似回溯的判法同内容过滤的 blockRegex,同一道 `checkUserRegex`)。
				 */
				externalIdRegex: z
					.string()
					.min(1)
					.superRefine((src, ctx) => {
						const r = checkUserRegex(src);
						if (!r.ok) ctx.addIssue({ code: "custom", message: r.message });
					})
					.optional(),
				/** 这个源能报的几种特性,见 {@link SupportedFeaturesSchema}。 */
				supportedFeatures: SupportedFeaturesSchema,
				supportsLiveAccessCheck: z.boolean().optional(),
				postTemplates: z
					.partialRecord(z.enum(POST_TEMPLATE_KEYS), z.string().trim().min(1).max(4096))
					.optional(),
				liveTemplates: z
					.partialRecord(z.enum(LIVE_TEMPLATE_KEYS), z.string().trim().min(1).max(4096))
					.optional(),
				featureHints: z
					.partialRecord(
						z.enum(BASE_FEATURE_KEYS),
						z.string().refine((text) => text.trim().length > 0),
					)
					.optional(),
				/** 自带的卡片皮肤目录(ADR-0019 决策 13)。 */
				cardSkin: PackagePathSchema.optional(),
			})
			.optional(),
		/**
		 * 只开口、不带路径 —— 入口文件名由宿主定(ADR-0012 决策 35)。开发入口只在开发版生效,
		 * 单开这一口的拓展在发行版里什么都不做。
		 */
		devtools: z.strictObject({}).optional(),
	})
	.refine((contributes) => !contributes.linkResolver || contributes.subscription, {
		path: ["linkResolver"],
		message: "linkResolver requires contributes.subscription",
	})
	.refine((contributes) => EXTENSION_PROVIDES.some((key) => contributes[key] !== undefined), {
		error: () => packageText("internal.schema.extension-manifest.23"),
	});

/**
 * 动作名 —— 它要进 URL(`POST /api/ext/:id/actions/:name`),所以只许小写字母开头的
 * 字母数字,点分段(`login.start`)。
 */
export const ActionNameSchema = z
	.string()
	.max(64)
	.regex(/^[a-z][a-zA-Z0-9]*(?:\.[a-z][a-zA-Z0-9]*)*$/, {
		error: () => packageText("internal.schema.extension-manifest.24"),
	})
	// `toString` 这类放过去,「清单里有没有这个动作」一查就是有 —— 面板能按一个没声明的名字。
	.refine((name) => !isPrototypeName(name), {
		error: () => prototypeNameMessage(packageText("internal.schema.extension-manifest.25")),
	});

/**
 * 当前新契约:静态声明全住清单(ADR-0019 决策16,4-55重新起号)。
 *
 * **严格**:多一个键就读不了。拼错的键(`setings`)放过去就是一格静默失效的声明 ——
 * 面板上少了一栏,没人报错。格式要长新东西,跟着抬 {@link EXTENSION_API_RANGE} 的 `revision`
 * (决策 59):要新格的清单写上更高的 `apiRevision`,旧 BN 在挑格式之前就判「要先升级 BN」。
 *
 * 导出只为给契约形状的守卫登记(`extension-contract-shape.test.ts`);读清单一律走
 * {@link parseExtensionManifest}。
 */
export const ExtensionManifestSchema = z
	.strictObject({
		/** 编辑器补全用,宿主不读。 */
		$schema: z.string().optional(),
		...identityShape,
		apiVersion: z.literal(1),
		/** 要的契约小号(ADR-0019 决策 59)。不写 = 0。 */
		apiRevision: ApiRevisionSchema.optional(),
		/** 这个拓展自己的设置项(桥的接入名单、抖音的 cookie)。 */
		settings: SettingsSchema.optional(),
		/**
		 * 面板上能按的「调拓展」按钮 —— **只有动作名**,代码那边 `ctx.onAction` 注册(ADR-0019 决策 22 / 42)。
		 * 按钮上的字只认视图里那一份:从前每项还带 `label` / `description`,从没被读过,两份字改了一份
		 * 另一份静默作废。
		 */
		actions: z
			.array(ActionNameSchema)
			.superRefine((names, ctx) => {
				// 重名:第二个是笔误还是本意宿主猜不了,点名它让作者自己看。
				const seen = new Set<string>();
				names.forEach((name, i) => {
					if (seen.has(name)) {
						ctx.addIssue({
							code: "custom",
							path: [i],
							message: packageText("internal.schema.extension-manifest.26", { value0: name }),
						});
					}
					seen.add(name);
				});
			})
			.optional(),
		/** 开哪几口、每口的声明 —— `provides` 由它的键推出来。 */
		contributes: ContributesSchema,
	})
	.refine(
		(manifest) =>
			manifest.contributes.subscription?.supportsLiveAccessCheck === undefined ||
			(manifest.apiRevision ?? 0) >= 15,
		{ path: ["apiRevision"], message: "supportsLiveAccessCheck requires apiRevision 15" },
	)
	.refine(
		({ contributes: { subscription } }) =>
			!subscription?.supportsLiveAccessCheck ||
			LIVE_TEMPLATE_KEYS.some((key) => subscription.supportedFeatures.includes(key)),
		{
			path: ["contributes", "subscription", "supportsLiveAccessCheck"],
			message: "supportsLiveAccessCheck requires a live feature",
		},
	)
	.refine(
		(manifest) =>
			!manifest.contributes.subscription?.supportedFeatures.includes("viewerChat") ||
			(manifest.apiRevision ?? 0) >= EXTENSION_LIVE_INTERACTIONS_REVISION,
		{ path: ["apiRevision"], message: "viewerChat requires apiRevision 7" },
	)
	.refine(
		(manifest) =>
			!manifest.contributes.subscription?.supportedFeatures.includes("viewerEnter") ||
			(manifest.apiRevision ?? 0) >= EXTENSION_VIEWER_ENTER_REVISION,
		{ path: ["apiRevision"], message: "viewerEnter requires apiRevision 9" },
	)
	.refine(
		(manifest) =>
			!manifest.contributes.subscription?.postTemplates || (manifest.apiRevision ?? 0) >= 6,
		{ path: ["apiRevision"], message: "postTemplates requires apiRevision 6" },
	)
	.refine(
		(manifest) =>
			!manifest.contributes.subscription?.liveTemplates || (manifest.apiRevision ?? 0) >= 6,
		{ path: ["apiRevision"], message: "liveTemplates requires apiRevision 6" },
	)
	.refine((manifest) => !manifest.contributes.linkResolver || (manifest.apiRevision ?? 0) >= 1, {
		path: ["apiRevision"],
		message: "contributes.linkResolver requires apiRevision 1",
	})
	.refine(
		(manifest) =>
			!manifest.contributes.subscription?.displayIdNoun || (manifest.apiRevision ?? 0) >= 2,
		{
			path: ["apiRevision"],
			message: "contributes.subscription.displayIdNoun requires apiRevision 2",
		},
	);
export type ExtensionManifest = z.infer<typeof ExtensionManifestSchema>;

/** 每一档的格式。区间里有、这里没有的档位按「不认识」算。 */
const MANIFEST_SCHEMAS: Readonly<Record<number, z.ZodType<ExtensionManifest>>> = {
	1: ExtensionManifestSchema,
};

/** 只读这一格 —— 其余部分长什么样要看它。 */
const ApiVersionOnlySchema = z.object({ apiVersion: z.number().int().min(1) });
/** 档位认得了,再单读这一格 —— 小号不够就不必挑其余格式的毛病。 */
const ApiRevisionOnlySchema = z.object({ apiRevision: ApiRevisionSchema.optional() });

/** 读清单失败仍保留诊断身份；只供宿主发现/安装使用，不直接作为 HTTP 错误体。 */
export type ExtensionManifestResult = Result<{ manifest: ExtensionManifest }> &
	(
		| { ok: true }
		| { ok: false; code: "invalid"; issues: Issue[] }
		| {
				ok: false;
				code: "unsupported";
				identity: ExtensionIdentity;
				requires: ExtensionApiRequirement;
		  }
	);

/**
 * zod 的错误摊成「路径: 原因」一条一条 —— 读清单与校验拓展交上来的视图共用这一套说法。
 */
export function formatZodIssues(error: z.ZodError): string[] {
	return error.issues.map((issue) => {
		// 键不合规矩(清单的动作名、视图里 items / set 的键)时 zod 只说一句「Invalid key in
		// record」,真正的原因(正则 / 原型上的名字)在里层 —— 摊出来,不然拓展作者只知道这个
		// 名字不行、不知道为什么。
		const message =
			issue.code === "invalid_key" && issue.issues.length > 0
				? issue.issues.map((inner) => inner.message).join(";")
				: issue.message;
		return `${issue.path.join(".") || packageText("internal.schema.extension-manifest.27")}: ${message}`;
	});
}

/**
 * 读一份清单(已经 `JSON.parse` 过的)。
 *
 * 顺序是有讲究的:**先单读 `apiVersion`,档位认得了再单读 `apiRevision`**。为将来的宿主写的
 * 清单,格式本来就可能是我们不认识的 —— 按今天的规矩挑它的毛病只会报一堆「读不了」,而真正的
 * 原因只有一条。
 */
export function parseExtensionManifest(
	raw: unknown,
	range: ExtensionApiRange = EXTENSION_API_RANGE,
	/** 宿主追加本次装配的保留键；打包器不传，使用通用 ID 规则。 */
	idSchema?: typeof ExtensionIdSchema,
): ExtensionManifestResult {
	const head = ApiVersionOnlySchema.safeParse(raw);
	if (!head.success) {
		return invalidManifest(formatZodIssues(head.error));
	}
	const apiVersion = head.data.apiVersion;
	const schema = tierAccepted(apiVersion, range) ? MANIFEST_SCHEMAS[apiVersion] : undefined;

	// 认得的档位才读小号 —— 坏了就是读不了,点名这一格。
	let requires: ExtensionApiRequirement = { apiVersion };
	if (schema) {
		const revision = ApiRevisionOnlySchema.safeParse(raw);
		if (!revision.success) {
			return invalidManifest(formatZodIssues(revision.error));
		}
		requires = { apiVersion, apiRevision: revision.data.apiRevision ?? 0 };
	}

	if (!schema || !apiVersionAccepted(requires, range)) {
		const identity = (
			idSchema ? ExtensionIdentitySchema.extend({ id: idSchema }) : ExtensionIdentitySchema
		).safeParse(raw);
		if (!identity.success) {
			return invalidManifest(formatZodIssues(identity.error));
		}
		return {
			...fail(
				"unsupported",
				packageText("internal.schema.extension-manifest.incompatible", {
					version: requires.apiVersion,
				}),
			),
			identity: identity.data,
			requires,
		};
	}

	// ID 只追加校验；交叉合并会改变 strictObject 对额外键的拒收语义。
	const hostSchema = idSchema
		? schema.superRefine((manifest, ctx) => {
				const id = idSchema.safeParse(manifest.id);
				if (!id.success) {
					for (const issue of id.error.issues)
						ctx.addIssue({ ...issue, path: ["id", ...issue.path] });
				}
			})
		: schema;
	const parsed = hostSchema.safeParse(raw);
	if (!parsed.success) {
		return invalidManifest(formatZodIssues(parsed.error));
	}
	return ok({ manifest: parsed.data });
}

/** 它开的是哪几口 —— 由 `contributes` 的键推出来(次序固定)。 */
export function manifestProvides(manifest: ExtensionManifest): ExtensionProvides[] {
	return EXTENSION_PROVIDES.filter((key) => manifest.contributes[key] !== undefined);
}

/**
 * 清单里的密钥键({@link isSecretField}:`secret`,以及一律算密钥的 `generate`)—— 备份脱敏
 * 照它抹(ADR-0019 决策 17 / 35)。设置项、列表项、推送源的连接配置项都算,排序去重。
 *
 * ⚠️ 回的是**一套键名,不分出处**:设置、列表项、连接字段三处同名的键会一起当密钥抹,脱敏那头
 * 也拿这一套同时抹它的设置与它的连接配置(按键名、整棵往下找)。于是某处一格叫 `botKey` 的
 * 没标 `secret`,只要别处有同名的标了,它也会被抹。方向是**多抹不是漏抹**;完整备份不受影响
 * (抹掉的真值在加密袋里,照样原样恢复)。
 */
export function manifestSecretKeys(manifest: ExtensionManifest): string[] {
	const keys = new Set<string>();
	const collect = (fields: readonly SettingsField[]) => {
		for (const field of fields) {
			if (isSecretField(field)) keys.add(field.key);
			if (field.type === "list") collect(field.fields);
		}
	};
	collect(manifest.settings?.fields ?? []);
	collect(manifest.contributes.push?.settingsFields ?? []);
	return [...keys].sort();
}

/** 一格设置项的值该长什么样 —— BN 这头照声明现造,不看拓展那份 zod(它可能根本没在跑)。 */
function valueSchemaOf(field: SettingsField): z.ZodType {
	// 有默认值的格,存储里没有它也不算缺 —— 拓展那份 zod 会补上(对表时已经钉住两边的默认值
	// 一样)。当成「必填却缺了」的话,主人还没碰过它,改别的格就被拦下。
	const need = (schema: z.ZodType) =>
		field.required && !("default" in field && field.default !== undefined)
			? schema
			: schema.optional();
	switch (field.type) {
		case "string":
			// 必填 = 不许空串:面板上那颗星的意思是「得填点什么」。
			return need(
				field.required
					? z.string().min(1, { error: () => packageText("internal.schema.extension-manifest.28") })
					: z.string(),
			);
		case "number": {
			const { min, max } = field;
			let n = z.number();
			if (min !== undefined)
				n = n.min(min, {
					error: () => packageText("internal.schema.extension-manifest.29", { value0: min }),
				});
			if (max !== undefined)
				n = n.max(max, {
					error: () => packageText("internal.schema.extension-manifest.30", { value0: max }),
				});
			return need(n);
		}
		case "boolean":
			return need(z.boolean());
		case "enum":
			return need(
				z.enum(field.options.map((option) => option.value) as [string, ...string[]], {
					error: () => packageText("internal.schema.extension-manifest.31"),
				}),
			);
		case "list":
			return need(
				z.array(fieldsObjectSchema(field.fields, true)).superRefine((items, ctx) => {
					const seen = new Set<string>();
					items.forEach((item, i) => {
						const id = (item as Record<string, unknown>)[LIST_ITEM_ID_KEY] as string;
						if (seen.has(id)) {
							ctx.addIssue({
								code: "custom",
								path: [i, LIST_ITEM_ID_KEY],
								message: packageText("internal.schema.extension-manifest.32", { value0: id }),
							});
						}
						seen.add(id);
					});
				}),
			);
	}
}

/**
 * 没声明的键**原样放过**(loose):拓展可能有面板不管的格,BN 不认识不等于写坏了。列表项多一格
 * BN 管的 `id`(ADR-0019 决策 29),必须是非空字符串。
 */
function fieldsObjectSchema(fields: readonly SettingsField[], listItem: boolean) {
	const shape: Record<string, z.ZodType> = {};
	if (listItem)
		shape[LIST_ITEM_ID_KEY] = z
			.string()
			.min(1, { error: () => packageText("internal.schema.extension-manifest.33") });
	for (const field of fields) shape[field.key] = valueSchemaOf(field);
	return z.looseObject(shape);
}

/**
 * 一份拓展设置照清单声明该长什么样 —— BN **写设置之前**拿它拦一道(ADR-0019 决策 17)。
 *
 * 核心那一格是 `z.unknown()`(核心不认识拓展设置的形状);写坏了的话拓展读到的是一份它自己的
 * zod 解不出的设置,按「没设过」算 —— 桥就是接入名单变空、所有 token 当场失效,而面板上一切
 * 正常。没设过(`undefined`)照收:那是「按没有算」,不是写坏了。
 */
export function settingsValueSchema(fields: readonly SettingsField[]): z.ZodType {
	return fieldsObjectSchema(fields, false).optional();
}

/**
 * **一格**设置项的值该长什么样 —— 按项写设置(`/api/ext/:id/settings`)时,`set` 只照它校验
 * 动到的那一格(ADR-0019 决策 35「存量里别的不合规的不连坐」)。清掉(`undefined`)照「必填
 * 且没默认值」判。
 */
export function settingsFieldSchema(field: SettingsField): z.ZodType {
	return valueSchemaOf(field);
}

/**
 * 列表的**一项**该长什么样(带 BN 管的 `id`)—— 增 / 改一项只照它校验合并之后的那一项,
 * 同一列表里别的项不看。
 */
export function settingsListItemSchema(list: SettingsListField): z.ZodType {
	return fieldsObjectSchema(list.fields, true);
}

function invalidManifest(messages: string[]) {
	const issues = messages.map((message) => ({ message }));
	return { ...fail("invalid", messages.join(";")), issues };
}
