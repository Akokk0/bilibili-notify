/**
 * `extension.json` —— 拓展包的清单。
 *
 * 清单存在的理由是**它要在代码跑起来之前就能回答问题**(ADR-0012 决策 8):
 * 面板要列出「装了但没启用」的拓展,而没启用就不该 `import()` 它;兼容性不合的拓展要
 * 「不加载 + 说清楚为什么」,而不是「加载了、注册到一半炸掉」;失败记账要拿得到身份,
 * 可偏偏最容易炸的就是 import 那一步 —— 炸了的话代码里的导出根本取不到。
 *
 * 所以这份 schema 校验的是**一段谁都没执行过的 JSON**,它必须自己把话说全。
 *
 * 清单的格式按档位分(ADR-0019 决策 16 / 18):全新1.0契约1 把静态声明全搬进清单(`settings` /
 * `actions` / `contributes`)。宿主认一个区间,**先单读 `apiVersion`,再按那一档的格式
 * 校验其余**。第 1 版(声明写在代码里、清单只报 `provides`)的退路已删,它的清单现在是
 * 严格清单格式不合,不会import。
 */

import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";
import { bindTestTexts } from "../../__tests__/package-texts";
import * as wire from "../../extension/wire";
import { bindPackageText } from "../../texts";
import {
	ActionNameSchema,
	apiVersionAccepted,
	EXTENSION_API_RANGE,
	type ExtensionApiRange,
	ExtensionIdSchema,
	type ExtensionManifest,
	type ExtensionManifestResult,
	extensionNamespaceOf,
	manifestProvides,
	manifestSecretKeys,
	parseExtensionManifest,
	settingsValueSchema,
} from "../extension-manifest";

function historicalV1(over: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		id: "demo-ext",
		name: "机器人框架桥接",
		description: "把 koishi / AstrBot 里已经配好的机器人借给 BN 用。",
		version: "1.0.0",
		apiVersion: 1,
		provides: ["push"],
		...over,
	};
}

const DISPLAY = { label: "抖音", shortLabel: "抖", color: "#fe2c55" };

/** 一枚最小的图片 data URL(1×1 PNG)。 */
const PNG =
	"data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

function currentManifest(over: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		id: "demo-ext",
		name: "抖音订阅",
		description: "盯着抖音作者的新作品与开播。",
		version: "0.1.0",
		apiVersion: 1,
		contributes: { subscription: { ...DISPLAY, supportedFeatures: ["post"] } },
		...over,
	};
}

/** 只改 `contributes.subscription` 里的几格。 */
function sub(over: Record<string, unknown>): Record<string, unknown> {
	const { display, ...fields } = over;
	return currentManifest({
		contributes: {
			subscription: {
				...DISPLAY,
				supportedFeatures: ["post"],
				...(typeof display === "object" && display !== null ? display : {}),
				...fields,
			},
		},
	});
}

/** 只摆一格设置项。 */
function withField(field: Record<string, unknown>): Record<string, unknown> {
	return currentManifest({ settings: { fields: [field] } });
}

function ok(raw: unknown, range?: ExtensionApiRange): ExtensionManifest {
	const r = parseExtensionManifest(raw, range);
	if (!r.ok) throw new Error(`应该收下,却是 ${r.code}:${JSON.stringify(r)}`);
	return r.manifest;
}

function unreadable(raw: unknown, range?: ExtensionApiRange): string[] {
	const r = parseExtensionManifest(raw, range);
	if (r.ok || r.code !== "invalid") {
		throw new Error(`应该读不了,却是 ${JSON.stringify(r)}`);
	}
	return r.issues.map((issue) => issue.message);
}

function incompatible(
	raw: unknown,
	range?: ExtensionApiRange,
): Extract<ExtensionManifestResult, { code: "unsupported" }> {
	const r = parseExtensionManifest(raw, range);
	if (r.ok || r.code !== "unsupported") {
		throw new Error(`应该判不兼容,却是 ${JSON.stringify(r)}`);
	}
	return r;
}

describe("parseExtensionManifest —— 档位区间", () => {
	it("清单不兼容回 unsupported，并保留面板识别它所需的身份", () => {
		const result = parseExtensionManifest(currentManifest({ apiVersion: 99 }));
		expect(result).toMatchObject({
			ok: false,
			code: "unsupported",
			requires: { apiVersion: 99 },
			identity: { id: "demo-ext" },
		});
	});
	it("链接解析清单要求契约 1/1：新宿主接受，旧宿主在解析能力之前报告升级", () => {
		const contributes = {
			subscription: { label: "作品", supportedFeatures: ["post"] },
			linkResolver: { patterns: [{ host: "work.invalid", pathPrefix: "/video/" }] },
		};
		const raw = currentManifest({ apiRevision: 1, contributes });
		expect(ok(raw).contributes.linkResolver).toEqual(contributes.linkResolver);
		expect(incompatible(raw, { min: 1, current: 1, revision: 0 }).requires).toEqual({
			apiVersion: 1,
			apiRevision: 1,
		});
		expect(unreadable(currentManifest({ contributes })).join(" ")).toContain("apiRevision");
		for (const host of [
			"*.work.invalid",
			"work.invalid:443",
			"https://work.invalid",
			"a@work.invalid",
		]) {
			expect(
				unreadable(
					currentManifest({
						apiRevision: 1,
						contributes: {
							...contributes,
							linkResolver: { patterns: [{ host, pathPrefix: "/" }] },
						},
					}),
				).join(" "),
			).toContain("host");
		}
	});

	it("区间两头都算数 —— 读清单与市场判「装得了吗」共用这把尺子", () => {
		const range = { min: 2, current: 3, revision: 0 };
		expect([1, 2, 3, 4].map((v) => apiVersionAccepted({ apiVersion: v }, range))).toEqual([
			false,
			true,
			true,
			false,
		]);
		// 不给区间就是宿主自己那一档。
		expect(apiVersionAccepted({ apiVersion: EXTENSION_API_RANGE.current + 1 })).toBe(false);
		expect(apiVersionAccepted({ apiVersion: EXTENSION_API_RANGE.min })).toBe(true);
	});

	it("档位对、要的小号比 BN 的高 → 装不了;不写小号按 0 算", () => {
		const range = { min: 1, current: 2, revision: 1 };
		expect(apiVersionAccepted({ apiVersion: 2, apiRevision: 2 }, range)).toBe(false);
		expect(apiVersionAccepted({ apiVersion: 2, apiRevision: 1 }, range)).toBe(true);
		expect(apiVersionAccepted({ apiVersion: 2 }, { ...range, revision: 0 })).toBe(true);
		// 档位不合时小号再低也救不回来。
		expect(apiVersionAccepted({ apiVersion: 3, apiRevision: 0 }, range)).toBe(false);
	});

	it("全新1.0契约1 最小清单:开哪一口由 contributes 的键推出来,不再单写 provides", () => {
		const m = ok(currentManifest());
		expect(m.apiVersion).toBe(1);
		expect(manifestProvides(m)).toEqual(["subscription"]);
	});

	it("全新1.0契约1 两口都开时,推出来的次序是固定的(push 在前),不随清单里的键序走", () => {
		const m = ok(
			currentManifest({
				contributes: {
					subscription: { ...DISPLAY, supportedFeatures: ["post"] },
					push: DISPLAY,
				},
			}),
		);
		expect(manifestProvides(m)).toEqual(["push", "subscription"]);
	});

	/** ADR-0019 决策 16 那份示例 —— 文档与代码说的必须是同一种格式。 */
	it("ADR抖音示例按新契约重建后收下", () => {
		const m = ok({
			$schema: "https://example.invalid/extension.schema.json",
			id: "douyin",
			name: "抖音订阅",
			description: "盯着抖音作者的新作品与开播。",
			version: "0.1.0",
			icon: '<svg viewBox="0 0 16 16"><path d="M0 0h16v16H0z"/></svg>',
			apiVersion: 1,
			settings: {
				fields: [
					{
						key: "cookie",
						type: "string",
						label: "Cookie",
						required: true,
						secret: true,
						multiline: true,
					},
				],
			},
			actions: ["login.start"],
			contributes: {
				subscription: {
					label: "抖音",
					shortLabel: "抖",
					color: "#fe2c55",
					postNoun: "作品",
					supportedFeatures: ["post", "liveStart", "liveStreaming", "liveEnd"],
					cardSkin: "card-skin",
				},
			},
		});
		if (m.apiVersion !== 1) throw new Error("应该是 全新1.0契约1");
		expect(m.settings?.fields[0]).toMatchObject({ key: "cookie", type: "string", secret: true });
		expect(m.contributes.subscription?.postNoun).toBe("作品");
	});

	it("推送源那一段:外观与连接配置项摊平;桥那种「连接是挑出来的」可以不写 settingsFields", () => {
		const withConnection = ok(
			currentManifest({
				contributes: {
					push: {
						...DISPLAY,
						settingsFields: [{ key: "endpoint", type: "string", label: "地址" }],
					},
				},
			}),
		);
		expect(withConnection.contributes.push?.settingsFields).toHaveLength(1);
		expect(() => ok(currentManifest({ contributes: { push: DISPLAY } }))).not.toThrow();
	});
});

describe("parseExtensionManifest —— 当前新清单", () => {
	it("第 2 版清单不兼容,回它要的档位与身份", () => {
		const r = incompatible(currentManifest({ apiVersion: 2 }));
		expect(r.requires).toEqual({ apiVersion: 2 });
		expect(r.identity).toMatchObject({ id: "demo-ext", version: "0.1.0" });
	});

	it("订阅段摊平,清单可同时开订阅与推送两口", () => {
		const m = ok(
			currentManifest({
				contributes: {
					subscription: {
						...DISPLAY,
						supportedFeatures: ["post", "liveStart", "liveStreaming", "liveEnd"],
					},
					push: { label: "抖音推送", shortLabel: "推", color: "#fe2c55" },
				},
			}),
		);
		expect(m.apiVersion).toBe(1);
		expect(m.contributes.subscription?.label).toBe("抖音");
		expect(m.contributes.subscription?.supportedFeatures).toEqual([
			"post",
			"liveStart",
			"liveStreaming",
			"liveEnd",
		]);
		expect(manifestProvides(m)).toEqual(["push", "subscription"]);
	});

	it("旧的嵌套 display / events / connection 读不了,并点名旧格", () => {
		const issues = unreadable(
			currentManifest({
				contributes: {
					subscription: {
						display: DISPLAY,
						events: ["post"],
					},
					push: {
						display: DISPLAY,
						connection: { fields: [] },
					},
				},
			}),
		).join("\n");
		for (const [path, field] of [
			["contributes.subscription", "display"],
			["contributes.subscription", "events"],
			["contributes.push", "display"],
			["contributes.push", "connection"],
		]) {
			const line = issues.split("\n").find((one) => one.startsWith(`${path}:`));
			expect(line).toContain(`"${field}"`);
		}
	});

	it.each([
		["未知特性", ["superchat"], "supportedFeatures"],
		["重复特性", ["post", "post"], "supportedFeatures"],
		["周期直播缺开播", ["liveStreaming", "liveEnd"], "supportedFeatures"],
		["周期直播缺下播", ["liveStreaming", "liveStart"], "supportedFeatures"],
		["空特性表", [], "supportedFeatures"],
	])("%s 读不了并点名 supportedFeatures", (_label, supportedFeatures, path) => {
		const issues = unreadable(
			currentManifest({ contributes: { subscription: { ...DISPLAY, supportedFeatures } } }),
		).join("\n");
		expect(issues).toContain(path);
	});

	it("订阅段短名与颜色可缺;推送段的仍必填", () => {
		expect(() =>
			ok(
				currentManifest({
					contributes: { subscription: { label: "抖音", supportedFeatures: ["post"] } },
				}),
			),
		).not.toThrow();
		unreadable(currentManifest({ contributes: { push: { label: "抖音推送", color: "#fe2c55" } } }));
	});

	it("清单密钥键从推送段摊平的 settingsFields 收", () => {
		const m = ok(
			currentManifest({
				contributes: {
					push: {
						label: "抖音推送",
						shortLabel: "推",
						color: "#fe2c55",
						settingsFields: [
							{ key: "apiKey", type: "string", label: "密钥", secret: true },
							{ key: "token", type: "string", label: "令牌", generate: true },
						],
					},
				},
			}),
		);
		expect(manifestSecretKeys(m)).toEqual(["apiKey", "token"]);
	});
});

describe("parseExtensionManifest —— 先单读 apiVersion", () => {
	/**
	 * 为将来的宿主写的清单,**格式本来就可能是我们不认识的**。按今天的规矩挑它的毛病只会
	 * 报出一堆「读不了」,而真正的原因只有一条 —— 版本不合。
	 */
	it("高于当前档:判不兼容,哪怕其余部分是我们不认识的格式", () => {
		const r = incompatible({
			id: "future",
			name: "未来的拓展",
			description: "用的是 v4 的格式。",
			version: "3.0.0",
			apiVersion: 4,
			contributes: { chat: { whatever: true } },
			somethingNew: [1, 2, 3],
		});
		// 档位不合时不读小号 —— 那一档的格式我们可能根本不认识。
		expect(r.requires).toEqual({ apiVersion: 4 });
		// 身份那几格**所有档位都读得出来** —— 面板照样能写出「××× 3.0.0 要更新的 BN」。
		expect(r.identity).toMatchObject({ id: "future", name: "未来的拓展", version: "3.0.0" });
	});

	it("低于最低档:同样判不兼容(宿主抬过最低档之后,老拓展停在门外)", () => {
		const r = incompatible(historicalV1(), { min: 3, current: 3, revision: 0 });
		expect(r.requires).toEqual({ apiVersion: 1 });
		expect(r.identity.id).toBe("demo-ext");
	});

	it("历史v1同号但旧格式:严格新清单在执行前拒收", () => {
		expect(unreadable(historicalV1()).join(";")).toContain("contributes");
	});

	it("区间放宽也不恢复旧v1清单格式", () => {
		expect(unreadable(historicalV1(), { min: 1, current: 5, revision: 0 }).join(";")).toContain(
			"provides",
		);
	});

	it("版本不合、身份那几格也坏了:读不了(那几格在哪一档都是坏的)", () => {
		const issues = unreadable({ ...currentManifest({ apiVersion: 9 }), id: "Bad Id" });
		expect(issues.join("\n")).toContain("id");
	});

	it.each([
		["缺", undefined],
		["不是整数", 1.5],
		["不是数", "2"],
		["零", 0],
	])("apiVersion %s —— 读不了,而且点名是 apiVersion", (_label, apiVersion) => {
		const issues = unreadable(currentManifest({ apiVersion }));
		expect(issues.join("\n")).toContain("apiVersion");
	});

	it("不是对象 —— 读不了", () => {
		expect(unreadable([1, 2]).length).toBeGreaterThan(0);
		expect(unreadable(null).length).toBeGreaterThan(0);
	});
});

/**
 * 档位下面的契约小号(ADR-0019 决策 59):拓展能用的东西变多才加一。拓展在清单里写它要的小号,
 * BN 不够就与「档位不合」走同一条路 —— 装不上、不起、市场标灰。
 */
describe("parseExtensionManifest —— 契约小号", () => {
	const HOST = { min: 1, current: 1, revision: 0 };

	it("依赖 singleAttempt 的适配器能在当前宿主加载，小号 3 的旧宿主要求升级", () => {
		const manifest = currentManifest({ apiRevision: 4 });
		expect(incompatible(manifest, { ...HOST, revision: 3 }).requires.apiRevision).toBe(4);
		expect(parseExtensionManifest(manifest).ok).toBe(true);
	});

	it("全新1.0契约1 不写 apiRevision 按 0 算:0 号的 BN 收下;写 0 一样", () => {
		expect(ok(currentManifest(), HOST).apiVersion).toBe(1);
		expect(ok(currentManifest({ apiRevision: 0 }), HOST).apiVersion).toBe(1);
	});

	it("要的小号比 BN 的高 → 不兼容(不是读不了),身份照样读得出", () => {
		const r = incompatible(currentManifest({ apiRevision: 1 }), HOST);
		expect(r.requires).toEqual({ apiVersion: 1, apiRevision: 1 });
		expect(r.identity).toMatchObject({ id: "demo-ext", version: "0.1.0" });
	});

	/**
	 * 要更高小号的清单里多半有我们不认识的格(新口、新积木的声明)—— 先判小号,别按今天的严格
	 * 格式挑出一串「不认识的键」,而真正的原因只有一条。
	 */
	it("小号高、其余有我们不认识的格 → 仍是不兼容", () => {
		const r = incompatible(
			currentManifest({ apiRevision: 1, contributes: { chat: {} }, brandNew: true }),
			HOST,
		);
		expect(r.requires).toEqual({ apiVersion: 1, apiRevision: 1 });
	});

	it("BN 的小号够就收", () => {
		expect(ok(currentManifest({ apiRevision: 3 }), { ...HOST, revision: 3 }).apiVersion).toBe(1);
	});

	it.each([
		["负数", -1],
		["小数", 1.5],
		["不是数", "1"],
		["null", null],
	])("apiRevision %s —— 读不了,而且点名是 apiRevision", (_label, apiRevision) => {
		const issues = unreadable(currentManifest({ apiRevision }), HOST);
		expect(issues.join("\n")).toContain("apiRevision");
	});
});

/**
 * 身份那几格是跨档位的承诺(以后只许加可选格,不许改)。
 *
 * id 同时是**三个地方的一段**:URL(`/ext/:id/*`)、装载目录
 * (`<dataDir>/extensions/<id>/`)、失败记账的键。所以它比「非空字符串」要严得多,
 * 而且必须**在清单校验这一步**拦住 —— 放过去之后每一处都得自己防一遍。
 */
describe("身份那几格", () => {
	const build = currentManifest;

	it.each(["demo-ext", "douyin-source", "x2"])("id %s —— 收下", (id) => {
		expect(ok(build({ id })).id).toBe(id);
	});

	it.each([
		["..", "路径穿越:装载目录是 <dataDir>/extensions/<id>/"],
		[".", "同上"],
		["a/b", "斜杠会把 /ext/:id/* 劈成两段"],
		["a b", "空格进 URL 要转义,转义完就跟目录名对不上了"],
		["Douyin", "大写:macOS / Windows 的文件系统不分大小写,Douyin 与 douyin 会撞同一个目录"],
		["-lead", "连字符开头 / 结尾:肉眼难认,复制粘贴容易掉"],
		["trail-", "同上"],
		["a".repeat(65), "长度没上限的话它会变成一段没人读得完的 URL"],
		["", "空"],
	])("id %s —— 拒(%s)", (id) => {
		unreadable(build({ id }));
	});

	/**
	 * 版本号是**失败记账的另一半**(ADR-0012 后果段:按 id + 版本记账,连续失败自动停用)。
	 * 记账的键要能比大小、要能一眼看出「换过版本了」,所以它得是个真 semver,不是随手一串。
	 */
	it.each(["1.0.0", "0.1.2", "1.0.0-alpha.1", "10.20.30"])("version %s —— 收下", (version) => {
		expect(ok(build({ version })).version).toBe(version);
	});

	it.each(["1", "1.0", "v1.0.0", "latest", "1.0.0.0", "01.0.0", "1.0.0+build.1"])(
		"version %s —— 拒",
		(version) => {
			unreadable(build({ version }));
		},
	);

	it("图标有长度上限 —— 清单是要进签名摘要、还要随列表发到面板的那份", () => {
		const small = `<svg viewBox="0 0 16 16"><path d="M0 0h16v16H0z"/></svg>`;
		expect(ok(build({ icon: small })).icon).toBe(small);
		unreadable(build({ icon: "x".repeat(64_001) }));
	});
});

/**
 * 全新1.0契约1 是**严格**的:多一个键就读不了。拼错的键(`setings`)放过去就是一格静默失效的声明
 * —— 面板上少了一栏,没人报错。格式要长新东西,跟着升 apiVersion(区间就是干这个的)。
 */
describe("全新1.0契约1:严格", () => {
	it("顶层多一个键 —— 读不了,而且点名那个键", () => {
		expect(unreadable(currentManifest({ setings: { fields: [] } })).join("\n")).toContain(
			"setings",
		);
	});

	it("全新1.0契约1 里还写 provides —— 读不了:它由 contributes 推出来,两处写会打架", () => {
		expect(unreadable(currentManifest({ provides: ["push"] })).join("\n")).toContain("provides");
	});

	it("`$schema` 是唯一额外允许的键(编辑器补全用)", () => {
		expect(() => ok(currentManifest({ $schema: "./extension.schema.json" }))).not.toThrow();
	});

	it("设置项里多一个键 —— 读不了", () => {
		unreadable(withField({ key: "a", type: "string", label: "A", hint: "旧名字" }));
	});

	it("contributes 一口都不开 —— 读不了", () => {
		unreadable(currentManifest({ contributes: {} }));
	});

	it("contributes 里开一个不存在的口 —— 读不了", () => {
		unreadable(currentManifest({ contributes: { chat: DISPLAY } }));
	});
});

describe("contributes.devtools", () => {
	it("只在清单里开口、不带入口路径时收下", () => {
		const m = ok(currentManifest({ contributes: { push: DISPLAY, devtools: {} } }));
		expect(m.contributes.devtools).toEqual({});
	});

	it("入口路径不写进清单 —— 多一格 entry 就读不了", () => {
		expect(
			unreadable(
				currentManifest({ contributes: { push: DISPLAY, devtools: { entry: "x.mjs" } } }),
			).join("\n"),
		).toContain("devtools");
	});

	it("只开 devtools 不算开放 —— 仍因至少要开一口而读不了", () => {
		expect(unreadable(currentManifest({ contributes: { devtools: {} } })).join("\n")).toContain(
			"contributes 至少要开一口",
		);
	});

	it("devtools 不进 manifestProvides —— 开放列表仍只含推送", () => {
		const m = ok(currentManifest({ contributes: { push: DISPLAY, devtools: {} } }));
		expect(manifestProvides(m)).toEqual(["push"]);
	});
});

describe("全新1.0契约1 的订阅与推送外观", () => {
	it.each(["#fe2c55", "#FE2C55", "#abc"])("color %s —— 收下", (color) => {
		expect(() => ok(sub({ display: { ...DISPLAY, color } }))).not.toThrow();
	});

	it.each(["red", "#12345", "url(x)", "#fe2c55; background: red", "rgb(0,0,0)"])(
		"color %s —— 拒(清单来自第三方,颜色进样式,只收 hex)",
		(color) => {
			unreadable(sub({ display: { ...DISPLAY, color } }));
		},
	);

	it("名字与短名都不能空", () => {
		unreadable(sub({ display: { ...DISPLAY, label: "" } }));
		unreadable(sub({ display: { ...DISPLAY, shortLabel: "" } }));
	});

	it("postNoun 只有订阅源那段有 —— 推送源的外观写它读不了", () => {
		expect(() => ok(sub({ display: { ...DISPLAY, postNoun: "作品" } }))).not.toThrow();
		unreadable(currentManifest({ contributes: { push: { ...DISPLAY, postNoun: "作品" } } }));
	});

	it("creatorNoun 收在订阅源外观里,最多 8 字且不能只有空白", () => {
		const withNoun = ok(sub({ creatorNoun: "博主" }));
		expect(withNoun.contributes.subscription?.creatorNoun).toBe("博主");
		expect(() => ok(sub({ creatorNoun: "字".repeat(8) }))).not.toThrow();
		unreadable(sub({ creatorNoun: "字".repeat(9) }));
		unreadable(sub({ creatorNoun: " \n\t " }));
		unreadable(currentManifest({ contributes: { push: { ...DISPLAY, creatorNoun: "博主" } } }));
	});

	it("订阅段与推送段各收一张图片 data URL 作为图标", () => {
		const subscription = ok(sub({ icon: PNG }));
		expect(subscription.contributes.subscription?.icon).toBe(PNG);
		const push = ok(currentManifest({ contributes: { push: { ...DISPLAY, icon: PNG } } }));
		expect(push.contributes.push?.icon).toBe(PNG);
	});

	it("非图片 data URL、内联 SVG 与超长图标 —— 订阅段和推送段都拒", () => {
		const icons = [
			"https://example.invalid/icon.png",
			'<svg viewBox="0 0 1 1"><path d="M0 0"/></svg>',
			`data:image/png;base64,${"A".repeat(wire.EXTENSION_IMAGE_MAX_CHARS)}`,
		];
		for (const icon of icons) {
			unreadable(sub({ icon }));
			unreadable(currentManifest({ contributes: { push: { ...DISPLAY, icon } } }));
		}
	});

	it("externalIdNoun 收在订阅源外观里,最多 8 字且不能只有空白", () => {
		const withNoun = ok(sub({ display: { ...DISPLAY, externalIdNoun: "账号" } }));
		expect(withNoun.contributes.subscription?.externalIdNoun).toBe("账号");

		expect(() =>
			ok(sub({ display: { ...DISPLAY, externalIdNoun: "字".repeat(8) } })),
		).not.toThrow();
		unreadable(sub({ display: { ...DISPLAY, externalIdNoun: "字".repeat(9) } }));
		unreadable(sub({ display: { ...DISPLAY, externalIdNoun: " \n\t " } }));
		unreadable(currentManifest({ contributes: { push: { ...DISPLAY, externalIdNoun: "账号" } } }));
	});

	it("展示账号叫法只在修订号2开放，旧宿主给出不兼容而不是格式错误", () => {
		const raw = {
			...sub({ displayIdNoun: "账号" }),
			apiRevision: 2,
		};
		expect(parseExtensionManifest(raw, { min: 1, current: 1, revision: 2 })).toMatchObject({
			ok: true,
			manifest: { contributes: { subscription: { displayIdNoun: "账号" } } },
		});
		expect(parseExtensionManifest(raw, { min: 1, current: 1, revision: 1 })).toMatchObject({
			ok: false,
			code: "unsupported",
			requires: { apiVersion: 1, apiRevision: 2 },
		});
		expect(parseExtensionManifest({ ...raw, apiRevision: 1 })).toMatchObject({
			ok: false,
			code: "invalid",
			issues: [expect.objectContaining({ message: expect.stringContaining("apiRevision") })],
		});
		for (const displayIdNoun of [" ", "字".repeat(9)])
			expect(
				parseExtensionManifest({
					...raw,
					contributes: { subscription: { ...DISPLAY, supportedFeatures: ["post"], displayIdNoun } },
				}),
			).toMatchObject({ ok: false, code: "invalid" });
	});

	/**
	 * 新建订阅的输入框只声明收哪几种输入(ADR-0021 决策 10 的 🔗),提示句由核心按这份声明拼。
	 * 自由文字若还混在清单里,新旧两份建议迟早说成两种样子。
	 */
	it("searchAccepts:订阅源可选地声明收 id / link / name,不为空且不重复", () => {
		for (const accepts of [["id"], ["link"], ["name"], ["id", "link", "name"]] as const) {
			const m = ok(sub({ searchAccepts: accepts }));
			expect(m.contributes.subscription?.searchAccepts).toEqual(accepts);
		}
		unreadable(sub({ searchAccepts: ["url"] }));
		unreadable(sub({ searchAccepts: [] }));
		unreadable(sub({ searchAccepts: ["id", "id"] }));
	});

	it("featureHints 接收全部特性键的自由提示，保持原文且不扩大能力声明", () => {
		const featureHints = { post: "  Custom post reminder  ", membership: "Club reminder" };
		const m = ok(sub({ featureHints }));
		expect(m.contributes.subscription?.featureHints).toEqual(featureHints);
		expect(m.contributes.subscription?.supportedFeatures).not.toContain("membership");
	});

	it.each([null, [], { unknown: "Hint" }, { post: 1 }, { post: "" }, { post: " \n\t " }])(
		"featureHints 拒绝错误外壳、未知键与空白提示: %j",
		(featureHints) => {
			expect(parseExtensionManifest(sub({ featureHints })).ok).toBe(false);
		},
	);

	it("lookupPlaceholder 已从清单退场 —— 不论订阅段还是推送段都读不了", () => {
		unreadable(sub({ lookupPlaceholder: "粘链接" }));
		unreadable(
			currentManifest({ contributes: { push: { ...DISPLAY, lookupPlaceholder: "粘链接" } } }),
		);
	});

	/**
	 * 外部 id 长什么样由来源声明(3b-58):写正则的源码字符串,宿主按整串匹配。编译不过 / 超长 /
	 * 疑似灾难性回溯的让清单读不了(拓展装不上),不留到新建订阅时才炸。
	 */
	it("externalIdRegex:订阅源那段可选一条正则源码;合法的过", () => {
		const m = ok(sub({ display: { ...DISPLAY, externalIdRegex: "^MS4w[\\w-]+$" } }));
		if (m.apiVersion !== 1) throw new Error("应该是 全新1.0契约1");
		expect(m.contributes.subscription?.externalIdRegex).toBe("^MS4w[\\w-]+$");
		expect(() => ok(sub({ display: { ...DISPLAY, externalIdRegex: "\\d+" } }))).not.toThrow();
	});

	it("externalIdRegex:编译不过的被拒", () => {
		unreadable(sub({ display: { ...DISPLAY, externalIdRegex: "(" } }));
	});

	it("externalIdRegex:源码超过 200 字被拒,恰 200 字过", () => {
		expect(() =>
			ok(sub({ display: { ...DISPLAY, externalIdRegex: "a".repeat(200) } })),
		).not.toThrow();
		expect(unreadable(sub({ display: { ...DISPLAY, externalIdRegex: "a".repeat(201) } }))).toEqual([
			expect.stringContaining("正则过长(>200 字符),拒绝以防 ReDoS"),
		]);
	});

	it("externalIdRegex 只有订阅源那段有 —— 推送源没有外部 id", () => {
		unreadable(
			currentManifest({ contributes: { push: { ...DISPLAY, externalIdRegex: "^\\d+$" } } }),
		);
	});
});

describe("全新1.0契约1 的订阅源段", () => {
	it("supportedFeatures 至少一种、只能是那四种、不能重复", () => {
		unreadable(sub({ supportedFeatures: [] }));
		unreadable(sub({ supportedFeatures: ["post", "gift"] }));
		unreadable(sub({ supportedFeatures: ["post", "post"] }));
	});

	it("声明周期直播必须同时声明开播与下播", () => {
		unreadable(sub({ supportedFeatures: ["liveStreaming"] }));
		unreadable(sub({ supportedFeatures: ["liveStreaming", "liveStart"] }));
		unreadable(sub({ supportedFeatures: ["liveStreaming", "liveEnd"] }));
		expect(() =>
			ok(sub({ supportedFeatures: ["liveStreaming", "liveStart", "liveEnd"] })),
		).not.toThrow();
	});

	/** 包内路径一律相对拓展根、不带 `./`、不许 `..`(ADR-0019 决策 16)。 */
	it.each(["card-skin", "skins/card-skin", "card_skin.v2"])("cardSkin %s —— 收下", (cardSkin) => {
		expect(() => ok(sub({ cardSkin }))).not.toThrow();
	});

	it.each(["./card-skin", "../card-skin", "/card-skin", "a/../b", "a//b", "a/", "", "a\\b"])(
		"cardSkin %s —— 拒",
		(cardSkin) => {
			unreadable(sub({ cardSkin }));
		},
	);
});

/**
 * 设置项按**数据类型**分,不按控件分(ADR-0019 决策 17),与 zod 一一对应。
 */
describe("全新1.0契约1 的设置项", () => {
	it.each([
		{ key: "cookie", type: "string", label: "Cookie", secret: true, multiline: true },
		{ key: "token", type: "string", label: "Token", secret: true, generate: true, monospace: true },
		{ key: "interval", type: "number", label: "间隔", min: 30, max: 600, step: 10, unit: "秒" },
		{ key: "enabled", type: "boolean", label: "启用", default: true },
		{
			key: "kind",
			type: "enum",
			label: "种类",
			options: [
				{ value: "koishi", label: "koishi", icon: PNG },
				{ value: "astrbot", label: "AstrBot" },
			],
			default: "koishi",
		},
		{
			key: "links",
			type: "list",
			label: "桥接入",
			itemLabel: "接入",
			title: "name",
			fields: [
				{ key: "name", type: "string", label: "名字", required: true },
				{ key: "token", type: "string", label: "Token", secret: true, generate: true },
			],
		},
	])("$type —— 收下", (field) => {
		const m = ok(withField(field));
		if (m.apiVersion !== 1) throw new Error("应该是 全新1.0契约1");
		expect(m.settings?.fields[0]).toMatchObject(field);
	});

	it.each([
		["空", ""],
		["数字开头", "1a"],
		["下划线开头(挡住 __proto__ 这一类)", "__proto__"],
		["带点(面板拿它拼路径)", "a.b"],
		["带连字符", "a-b"],
	])("key %s —— 拒", (_label, key) => {
		unreadable(withField({ key, type: "string", label: "X" }));
	});

	/**
	 * 🔴 `Object.prototype` 上的名字字母开头,正则挡不住。key 会被当成普通对象的键查表 ——
	 * `key in obj` / `obj[key]` 顺着原型链摸到内置函数,一格根本没有的被当成「有」。
	 */
	it.each(["valueOf", "toString", "constructor", "hasOwnProperty"])(
		"key %s(Object.prototype 上的名字)—— 拒,并说清为什么",
		(key) => {
			expect(unreadable(withField({ key, type: "string", label: "X" })).join("\n")).toMatch(/原型/);
		},
	);

	it("同一张表里 key 重复 —— 读不了(哪一栏说了算没有答案)", () => {
		const issues = unreadable(
			currentManifest({
				settings: {
					fields: [
						{ key: "a", type: "string", label: "A" },
						{ key: "a", type: "number", label: "A2" },
					],
				},
			}),
		);
		expect(issues.join("\n")).toContain("a");
	});

	it("默认值的类型要与 type 对得上", () => {
		unreadable(withField({ key: "a", type: "string", label: "A", default: 1 }));
		unreadable(withField({ key: "a", type: "number", label: "A", default: "1" }));
		unreadable(withField({ key: "a", type: "boolean", label: "A", default: "true" }));
	});

	it("enum:至少一个选项、值不重复、默认值必须是选项之一", () => {
		unreadable(withField({ key: "a", type: "enum", label: "A", options: [] }));
		unreadable(
			withField({
				key: "a",
				type: "enum",
				label: "A",
				options: [
					{ value: "x", label: "X" },
					{ value: "x", label: "X2" },
				],
			}),
		);
		unreadable(
			withField({
				key: "a",
				type: "enum",
				label: "A",
				options: [{ value: "x", label: "X" }],
				default: "y",
			}),
		);
	});

	it("number:min 不能大于 max", () => {
		unreadable(withField({ key: "a", type: "number", label: "A", min: 10, max: 1 }));
	});

	it("list:每项至少一栏、只嵌一层(项里不能再有 list)、项里的 key 也不能重复", () => {
		unreadable(withField({ key: "a", type: "list", label: "A", title: "b", fields: [] }));
		unreadable(
			withField({
				key: "a",
				type: "list",
				label: "A",
				title: "b",
				fields: [
					{
						key: "b",
						type: "list",
						label: "B",
						fields: [{ key: "c", type: "string", label: "C" }],
					},
				],
			}),
		);
		unreadable(
			withField({
				key: "a",
				type: "list",
				label: "A",
				title: "b",
				fields: [
					{ key: "b", type: "string", label: "B", required: true },
					{ key: "b", type: "string", label: "B2" },
				],
			}),
		);
	});

	it("不认识的 type —— 读不了(旧名字 text / toggle / select 也不认)", () => {
		for (const type of ["text", "toggle", "select", "json"]) {
			unreadable(withField({ key: "a", type, label: "A" }));
		}
	});

	it("连接配置项与设置项是同一种形状", () => {
		unreadable(
			currentManifest({
				contributes: {
					push: {
						...DISPLAY,
						settingsFields: [{ key: "a", type: "text", label: "A" }],
					},
				},
			}),
		);
	});
});

/**
 * 选项图标是**图片 data URL**,一律当 `<img>` 画(ADR-0019 决策 31):`<img>` 里的 SVG 不跑脚本、
 * 拉不进外部资源,所以不用过 SVG 白名单。规矩与桥协议里 bot 图标那条相同。
 */
describe("全新1.0契约1 的选项图标", () => {
	const enumWith = (icon: unknown) =>
		withField({ key: "a", type: "enum", label: "A", options: [{ value: "x", label: "X", icon }] });

	it.each([
		PNG,
		"data:image/jpeg;base64,/9j/4AAQ",
		"data:image/webp;base64,UklGRg==",
		"data:image/svg+xml;base64,PHN2Zy8+",
	])("%s —— 收下", (icon) => {
		expect(() => ok(enumWith(icon))).not.toThrow();
	});

	it.each([
		["内联 SVG 标记", "<svg viewBox='0 0 1 1'/>"],
		["http 地址(面板一开就去对家点名)", "https://example.invalid/logo.png"],
		["不是 base64", "data:image/svg+xml;utf8,<svg/>"],
		["不是图片", "data:text/html;base64,PGgxPg=="],
		["超过 32 KB", `data:image/png;base64,${"A".repeat(32 * 1024)}`],
	])("%s —— 拒", (_label, icon) => {
		unreadable(enumWith(icon));
	});
});

/**
 * 面板也要这几样判据(列表项的保留键、图片那道门),而它只能从零依赖的
 * `@bilibili-notify/internal/extension/wire` 拿值 —— 所以本体住那边、清单的 schema 从那边引。
 * 两边拿的必须是**同一份**:各写一份的话,改了一边,另一边静默漂开。
 */
describe("extension/wire 的拓展判据", () => {
	it("只从拓展 wire 子路径拿值", () => {
		expect(wire.LIST_ITEM_ID_KEY).toBe("id");
		expect(wire.EXTENSION_IMAGE_MAX_CHARS).toBe(32 * 1024);
		expect(wire.EXTENSION_IMAGE_DATA_URL_RE).toBeInstanceOf(RegExp);
	});

	it("面板拿那条正则判出来的,与清单收不收是同一个答案", () => {
		const enumWith = (icon: string) =>
			withField({
				key: "a",
				type: "enum",
				label: "A",
				options: [{ value: "x", label: "X", icon }],
			});
		for (const icon of [
			PNG,
			"data:image/svg+xml;base64,PHN2Zy8+",
			"data:image/svg+xml;utf8,<svg/>",
			"data:text/html;base64,PGgxPg==",
			"https://example.invalid/logo.png",
		]) {
			const accepted = parseExtensionManifest(enumWith(icon)).ok;
			expect(wire.EXTENSION_IMAGE_DATA_URL_RE.test(icon), icon).toBe(accepted);
		}
	});
});

/**
 * 列表设置项自己声明怎么画成卡(ADR-0019 决策 29)。引用的格必须真在项里、类型也对得上 ——
 * 指歪了的话,面板上那张卡就少一块而没人报错。
 */
describe("全新1.0契约1 的列表声明", () => {
	const ITEM = [
		{ key: "name", type: "string", label: "名字", required: true },
		{
			key: "kind",
			type: "enum",
			label: "种类",
			options: [
				{ value: "koishi", label: "koishi", icon: PNG },
				{ value: "astrbot", label: "AstrBot" },
			],
			default: "koishi",
		},
		{ key: "token", type: "string", label: "token", secret: true, generate: true, monospace: true },
		{ key: "enabled", type: "boolean", label: "启用", default: true },
	];
	const list = (over: Record<string, unknown> = {}) =>
		withField({
			key: "links",
			type: "list",
			label: "桥接入",
			title: "name",
			fields: ITEM,
			...over,
		});

	it("桥那份:标题 / 方块 / 停用开关 / 叫法 / 成对复制 / 删除后果 —— 收下", () => {
		const m = ok(
			list({
				itemLabel: "接入",
				mark: "kind",
				toggle: "enabled",
				description: "在这里建一条,把生成的 token 和 BN 地址填进插件设置里。",
				newItemCopy: [{ host: "extensionUrl", label: "BN 地址" }, { field: "token" }],
				removeWarning: "那一头的插件会连不上,从它借来的 bot 建的连接也会发不出去。",
			}),
		);
		if (m.apiVersion !== 1) throw new Error("应该是 全新1.0契约1");
		expect(m.settings?.fields[0]).toMatchObject({ title: "name", mark: "kind", toggle: "enabled" });
	});

	it("title 必填,而且要指向项里一格**必填的** string —— 卡片总得有个名字", () => {
		unreadable(withField({ key: "links", type: "list", label: "L", fields: ITEM }));
		unreadable(list({ title: "nope" }));
		unreadable(list({ title: "enabled" }));
		unreadable(list({ title: "token" }));
	});

	it("mark 要指向 enum,toggle 要指向 boolean", () => {
		unreadable(list({ mark: "name" }));
		unreadable(list({ mark: "nope" }));
		unreadable(list({ toggle: "kind" }));
		unreadable(list({ toggle: "nope" }));
	});

	it("newItemCopy:host 只认 extensionUrl;field 要指向项里一格 string", () => {
		unreadable(list({ newItemCopy: [{ host: "publicUrl", label: "地址" }] }));
		unreadable(list({ newItemCopy: [{ field: "enabled" }] }));
		unreadable(list({ newItemCopy: [{ field: "nope" }] }));
		unreadable(list({ newItemCopy: [{ host: "extensionUrl" }] }));
	});

	/**
	 * 标题印在卡头与删除确认框里,一直明晃晃地摆在屏幕上 —— 指向密钥格就等于把密钥全文上屏
	 * (ADR-0019 决策 38)。`generate` 的格一律算密钥(决策 35),没标 `secret` 也一样。
	 */
	it("title 不许指向密钥格(secret 或 generate)—— 读不了,并说清为什么", () => {
		const withTitle = (title: Record<string, unknown>) =>
			list({ title: "key", fields: [title, ...ITEM] });
		const secretTitle = { key: "key", type: "string", label: "钥匙", required: true, secret: true };
		const generatedTitle = {
			key: "key",
			type: "string",
			label: "钥匙",
			required: true,
			generate: true,
		};
		for (const title of [secretTitle, generatedTitle]) {
			const issues = unreadable(withTitle(title)).join("\n");
			expect(issues).toMatch(/settings\.fields\.0\.title/);
			expect(issues).toMatch(/卡头|确认框/);
		}
		// 同一格去掉密钥标记就收下 —— 拒的是「指向密钥」,不是别的。
		ok(withTitle({ key: "key", type: "string", label: "钥匙", required: true }));
	});

	it("项里的字段不许叫 id —— 它由 BN 生成、藏起来(视图按它把积木挂到那一项上)", () => {
		unreadable(
			withField({
				key: "links",
				type: "list",
				label: "L",
				title: "name",
				fields: [...ITEM, { key: "id", type: "string", label: "id" }],
			}),
		);
	});
});

/**
 * 备份脱敏照清单里的密钥声明抹(ADR-0019 决策 17「白捡的三样」之一):清单在代码跑起来之前就
 * 读得到,所以**没在跑的拓展也能精确地抹**,不必整片当密钥。
 */
describe("manifestSecretKeys", () => {
	it("设置项、列表项、连接配置项里标了 secret 的键都算,去重", () => {
		const m = ok(
			currentManifest({
				settings: {
					fields: [
						{ key: "cookie", type: "string", label: "Cookie", secret: true },
						{ key: "interval", type: "number", label: "间隔" },
						{
							key: "links",
							type: "list",
							label: "接入",
							title: "name",
							fields: [
								{ key: "name", type: "string", label: "名字", required: true },
								{ key: "token", type: "string", label: "token", secret: true, generate: true },
							],
						},
					],
				},
				contributes: {
					push: {
						...DISPLAY,
						settingsFields: [
							{ key: "botKey", type: "string", label: "密钥", secret: true },
							{ key: "token", type: "string", label: "token", secret: true },
						],
					},
				},
			}),
		);
		expect(manifestSecretKeys(m)).toEqual(["botKey", "cookie", "token"]);
	});

	/**
	 * `generate` 的格一律按密钥算(ADR-0019 决策 35):它生成的就是 token,没标 `secret` 也不能
	 * 原样进备份、原样下发给浏览器。
	 */
	it("generate 的格没标 secret 也算密钥 —— 设置项、列表项里都算", () => {
		const m = ok(
			currentManifest({
				settings: {
					fields: [
						{ key: "apiKey", type: "string", label: "Key", generate: true },
						{
							key: "links",
							type: "list",
							label: "接入",
							title: "name",
							fields: [
								{ key: "name", type: "string", label: "名字", required: true },
								{ key: "token", type: "string", label: "token", generate: true },
							],
						},
					],
				},
			}),
		);
		expect(manifestSecretKeys(m)).toEqual(["apiKey", "token"]);
	});

	it("全新1.0契约1 一格密钥都没声明 —— 空表", () => {
		expect(manifestSecretKeys(ok(currentManifest()))).toEqual([]);
	});
});

/**
 * BN 写设置之前照声明先校验(ADR-0019 决策 17「白捡的三样」之一)—— 今天那一格是
 * `z.unknown()`,写坏了拓展读到的是一份它解不出的设置(桥:空名单、所有 token 当场失效)。
 */
describe("settingsValueSchema", () => {
	const FIELDS = (() => {
		const m = ok(
			currentManifest({
				settings: {
					fields: [
						{ key: "cookie", type: "string", label: "Cookie", required: true, secret: true },
						{ key: "interval", type: "number", label: "间隔", min: 30, max: 600, default: 60 },
						{
							key: "quality",
							type: "enum",
							label: "清晰度",
							options: [
								{ value: "raw", label: "原图" },
								{ value: "lite", label: "省流量" },
							],
						},
						{ key: "live", type: "boolean", label: "开播也推" },
						{
							key: "links",
							type: "list",
							label: "接入",
							title: "name",
							fields: [
								{ key: "name", type: "string", label: "名字", required: true },
								{ key: "token", type: "string", label: "token", secret: true, generate: true },
							],
						},
					],
				},
			}),
		);
		if (m.apiVersion !== 1 || !m.settings) throw new Error("应该是带设置的 全新1.0契约1");
		return m.settings.fields;
	})();
	const accepts = (value: unknown) => settingsValueSchema(FIELDS).safeParse(value).success;
	const GOOD = {
		cookie: "sessionid=abc",
		interval: 90,
		quality: "lite",
		live: true,
		links: [{ id: "a1", name: "家里那台", token: "" }],
	};

	it("照声明写的 —— 收下;没声明的键原样放过(拓展自己可能有面板不管的格)", () => {
		expect(accepts(GOOD)).toBe(true);
		expect(accepts({ ...GOOD, extra: { anything: 1 } })).toBe(true);
		expect(accepts({ cookie: "c" })).toBe(true);
	});

	it.each([
		["必填的 string 是空串", { ...GOOD, cookie: "" }],
		["必填的 string 缺了", { interval: 90 }],
		["number 越界", { ...GOOD, interval: 10 }],
		["number 写成字符串", { ...GOOD, interval: "90" }],
		["enum 不是选项之一", { ...GOOD, quality: "hd" }],
		["boolean 写成字符串", { ...GOOD, live: "true" }],
		["列表不是数组", { ...GOOD, links: {} }],
		["列表项没有 id", { ...GOOD, links: [{ name: "家里那台", token: "" }] }],
		["列表项的 id 是空串", { ...GOOD, links: [{ id: "", name: "家里那台", token: "" }] }],
		[
			"列表项的 id 重复",
			{
				...GOOD,
				links: [
					{ id: "a1", name: "一", token: "" },
					{ id: "a1", name: "二", token: "" },
				],
			},
		],
		["列表项里必填的 string 是空串", { ...GOOD, links: [{ id: "a1", name: "", token: "" }] }],
		["整份不是对象", ["cookie"]],
	])("%s —— 拒", (_label, value) => {
		expect(accepts(value)).toBe(false);
	});

	/**
	 * 有默认值的格,存储里没有它也不算缺 —— 拓展那份 zod 会补上默认值。当成「必填却缺了」的话,
	 * 主人还没碰过它,改别的格就被 400 拦下。
	 */
	it("必填但有默认值的格,存储里没有 —— 收下(拓展那份 zod 会补上)", () => {
		const m = ok(
			withField({ key: "interval", type: "number", label: "间隔", required: true, default: 60 }),
		);
		if (m.apiVersion !== 1 || !m.settings) throw new Error("应该是带设置的 全新1.0契约1");
		expect(settingsValueSchema(m.settings.fields).safeParse({}).success).toBe(true);
		expect(settingsValueSchema(m.settings.fields).safeParse({ interval: "60" }).success).toBe(
			false,
		);
	});

	it("没设过(undefined)—— 收下:那是「按没有算」,不是写坏了", () => {
		expect(settingsValueSchema(FIELDS).safeParse(undefined).success).toBe(true);
	});
});

/**
 * 清单的 `actions` 只是**动作名的一串**(ADR-0019 决策 42):按钮上的字只认视图里那一份,从前每项
 * 带的 `label` / `description` 从没被读过 —— 两份字,改了一份另一份静默作废。
 */
describe("全新1.0契约1 的动作", () => {
	it("只有名字的一串 —— 收下,原样留着", () => {
		const m = ok(currentManifest({ actions: ["login.start", "refresh"] }));
		if (m.apiVersion !== 1) throw new Error("应该是 全新1.0契约1");
		expect(m.actions).toEqual(["login.start", "refresh"]);
	});

	it.each(["login.start", "refresh", "login.qrCode"])("%s —— 收下", (name) => {
		expect(() => ok(currentManifest({ actions: [name] }))).not.toThrow();
	});

	it.each(["", "Login", "login..start", ".login", "login.", "login/start", "login-start"])(
		"%s —— 拒(动作名要进 URL:/api/ext/:id/actions/:name)",
		(name) => {
			unreadable(currentManifest({ actions: [name] }));
		},
	);

	it.each(["toString", "constructor", "valueOf", "hasOwnProperty", "isPrototypeOf"])(
		"%s(Object.prototype 上的名字)—— 拒:动作按名字查表,没声明的也会被当成声明了",
		(name) => {
			expect(ActionNameSchema.safeParse(name).success).toBe(false);
			expect(unreadable(currentManifest({ actions: [name] })).join("\n")).toMatch(/原型/);
		},
	);

	/** 重名:第二个是笔误还是本意,宿主猜不了 —— 点名是哪个名字、第几个。 */
	it("重名 —— 拒,点名那一个", () => {
		const issues = unreadable(currentManifest({ actions: ["refresh", "login.start", "refresh"] }));
		expect(issues.join("\n")).toMatch(/actions\.2.*refresh/);
	});

	/** 旧形状(名字 → { label, description } 的表)全新1.0契约1 还没发出去,不留退路(决策 46)。 */
	it("旧形状(带 label 的表)—— 拒", () => {
		unreadable(currentManifest({ actions: { refresh: { label: "刷新" } } }));
		unreadable(currentManifest({ actions: {} }));
	});
});

/**
 * 命名空间(ADR-0013):第三方源发的拓展 id 是 `<命名空间>.<名字>`,**没有点的 id 保留给
 * 官方源**。命名空间烧进 id 而不是装的时候拼 —— id 在 BN 里是落盘的键(连接的
 * `extensionId`、设置槽、目录名),它必须与用户怎么称呼那个源无关。
 */
describe("拓展 id 的命名空间", () => {
	it("一个点分两段,两段各自仍是小写字母数字连字符", () => {
		for (const id of ["alice.douyin", "a1.b-2", "bridge", "x"]) {
			expect(ExtensionIdSchema.safeParse(id).success, id).toBe(true);
		}
	});

	it("只许一个点,点两边都不能空,也不能连着点", () => {
		for (const id of ["a.b.c", ".x", "x.", "a..b", "A.b", "a.-b", "a-.b"]) {
			expect(ExtensionIdSchema.safeParse(id).success, id).toBe(false);
		}
	});

	/**
	 * 🔴 id 是落盘的键(`globals.extensions[id]`、脱敏表、装载器的名册),会被当成普通对象的键
	 * 查表。小写那几个 `Object.prototype` 上的名字里,正则放得过的只有 `constructor`。
	 */
	it("constructor(Object.prototype 上的名字)—— 拒,并说清为什么", () => {
		const parsed = ExtensionIdSchema.safeParse("constructor");
		expect(parsed.success).toBe(false);
		expect(parsed.error?.issues.map((issue) => issue.message).join("\n")).toMatch(/原型/);
		unreadable(currentManifest({ id: "constructor" }));
	});

	it("extensionNamespaceOf:有点的取点前那段,没点的是官方(undefined)", () => {
		expect(extensionNamespaceOf("alice.douyin")).toBe("alice");
		expect(extensionNamespaceOf("bridge")).toBeUndefined();
	});
});

it("全新1.0契约仍接受1/0的严格清单,拒历史v1及伪装旧v2嵌套", () => {
	const current = currentManifest({ apiVersion: 1 });
	expect(parseExtensionManifest(current).ok).toBe(true);
	expect(EXTENSION_API_RANGE).toEqual({ min: 1, current: 1, revision: 15 });
	expect(parseExtensionManifest(historicalV1()).ok).toBe(false);
	expect(parseExtensionManifest({ ...current, provides: ["push"] }).ok).toBe(false);
	const oldV2 = {
		...current,
		contributes: { push: { display: DISPLAY, connection: { fields: [] } } },
	};
	expect(parseExtensionManifest(oldV2).ok).toBe(false);
	expect(parseExtensionManifest({ ...oldV2, apiVersion: 2 }).ok).toBe(false);
	expect(parseExtensionManifest({ ...current, apiVersion: 3 }).ok).toBe(false);
});

it("直播源从修订 15 起可声明观看限制识别能力，旧清单仍可省略", () => {
	const source = sub({ supportedFeatures: ["liveStart"], supportsLiveAccessCheck: true });
	const raw = { ...source, apiRevision: 15 };
	expect(ok(raw).contributes.subscription?.supportsLiveAccessCheck).toBe(true);
	expect(incompatible(raw, { ...EXTENSION_API_RANGE, revision: 14 }).requires.apiRevision).toBe(15);
	expect(unreadable({ ...source, apiRevision: 14 }).join(" ")).toContain("apiRevision");
	expect(
		unreadable({ ...sub({ supportsLiveAccessCheck: true }), apiRevision: 15 }).join(" "),
	).toContain("supportsLiveAccessCheck");
	expect(ok(sub({ supportedFeatures: ["liveStart"] })).contributes.subscription).not.toHaveProperty(
		"supportsLiveAccessCheck",
	);
});

it("viewerEnter 要求 apiRevision 9 且同时声明 liveStart 与 liveEnd", () => {
	const withEnter = currentManifest({
		apiVersion: 1,
		apiRevision: 9,
		contributes: {
			subscription: {
				label: "虎牙",
				externalIdRegex: "[0-9]+",
				supportedFeatures: ["liveStart", "liveEnd", "viewerEnter"],
			},
		},
	});
	expect(parseExtensionManifest(withEnter).ok).toBe(true);

	const oldRevision = currentManifest({
		apiVersion: 1,
		apiRevision: 8,
		contributes: {
			subscription: {
				label: "虎牙",
				externalIdRegex: "[0-9]+",
				supportedFeatures: ["liveStart", "liveEnd", "viewerEnter"],
			},
		},
	});
	expect(parseExtensionManifest(oldRevision).ok).toBe(false);

	const missingLive = currentManifest({
		apiVersion: 1,
		apiRevision: 9,
		contributes: {
			subscription: {
				label: "虎牙",
				externalIdRegex: "[0-9]+",
				supportedFeatures: ["viewerEnter"],
			},
		},
	});
	expect(parseExtensionManifest(missingLive).ok).toBe(false);
});

it("历史宽松v1解析器仍要求provides:新包不可混入该字段", () => {
	// 冻结历史60f5f99f1^的关键形状;只处理JSON,不加载旧宿主或业务代码。
	const historicalSchema = z.object({
		id: z.string(),
		name: z.string(),
		version: z.string(),
		apiVersion: z.literal(1),
		provides: z.array(z.enum(["push", "subscription"])).min(1),
	});
	const current = currentManifest();
	expect(historicalSchema.safeParse(historicalV1()).success).toBe(true);
	expect(historicalSchema.safeParse(current).success).toBe(false);
	const mixed = { ...current, provides: ["push"] };
	expect(historicalSchema.safeParse(mixed).success).toBe(true);
	expect(parseExtensionManifest(mixed).ok).toBe(false);
});

it("宿主追加 ID 规则仍拒绝顶层多余键，清单不降为宽松格式", () => {
	const hostId = ExtensionIdSchema.refine((id) => id !== "reserved-source");
	expect(
		parseExtensionManifest(currentManifest({ provides: ["push"] }), undefined, hostId),
	).toMatchObject({ ok: false, code: "invalid" });
	expect(
		parseExtensionManifest(currentManifest({ id: "reserved-source" }), undefined, hostId),
	).toMatchObject({ ok: false, code: "invalid" });
	expect(parseExtensionManifest(currentManifest(), undefined, hostId).ok).toBe(true);
});

it("已加载的清单schema在校验发生时取当前文案", () => {
	const original = ExtensionIdSchema.safeParse("INVALID ID");
	expect(original.success).toBe(false);
	const binding = bindPackageText(() => "Use a lowercase extension id");
	try {
		const translated = ExtensionIdSchema.safeParse("INVALID ID");
		expect(translated.success).toBe(false);
		if (!translated.success)
			expect(translated.error.issues[0]?.message).toBe("Use a lowercase extension id");
		expect(ExtensionIdSchema.safeParse("preview.notes").success).toBe(true);
	} finally {
		binding.dispose();
	}
	expect(ExtensionIdSchema.safeParse("INVALID ID")).toEqual(original);
});

it("reports contract incompatibility in the current language and keeps extension identity intact", () => {
	const { texts, binding } = bindTestTexts();
	try {
		for (const [locale, message] of [
			["en", "The extension requires contract version 99, which is incompatible with this host."],
			["ja", "拡張機能が要求する契約バージョン99は、このホストと互換性がありません。"],
			["zh-TW", "拓展要求的契約版本 99 與此宿主不相容。"],
		] as const) {
			texts.set({ locale });
			expect(parseExtensionManifest(currentManifest({ apiVersion: 99 }))).toMatchObject({
				ok: false,
				code: "unsupported",
				message,
				requires: { apiVersion: 99 },
				identity: { id: "demo-ext", name: "抖音订阅", version: "0.1.0" },
			});
		}
	} finally {
		binding.dispose();
	}
});

it("订阅源可从修订 6 起分别声明普通作品或视频的默认推送模板", () => {
	const manifest = sub({ postTemplates: { postVideo: "{name} 的视频" } });
	expect(parseExtensionManifest({ ...manifest, apiRevision: 6 }).ok).toBe(true);
	expect(parseExtensionManifest({ ...manifest, apiRevision: 5 }).ok).toBe(false);
	expect(
		parseExtensionManifest({ ...sub({ postTemplates: { post: " " } }), apiRevision: 6 }).ok,
	).toBe(false);
});
