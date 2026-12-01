/**
 * AI 密钥在「各家一套配置」下的收集 / 回填 / 剥离。
 *
 * 密钥不再是一把,而是**每个服务商桶两把**(主模型 + 看图副模型),桶最多五个。
 * 这三个函数是加密袋与 globals.json 之间唯一的通道:
 *
 *   落盘:`stripAiSecrets` 把明文抠掉 → globals.json 里一把都不留
 *   读回:`applyAiSecrets` 从加密袋灌回内存 → 引擎照旧读得到
 *   写入:`collectAiSecrets` 收集要存进袋子的
 *
 * 漏掉任何一把的后果分两种,都很难发现:
 * - `strip` 漏 → 那把 key **明文躺在 config/globals.json 里**,而这个文件不加密。
 * - `apply` 漏 → 重启后那家静默失效(内存里是空 key),看着像「配置丢了」。
 *
 * 所以这里刻意遍历所有桶断言,不挑一两家试 —— 写死家数的实现会在注册表加一家时
 * 静默漏掉新那家。
 */

import { AI_PROVIDER_IDS, makeDefaultGlobalSettings } from "@bilibili-notify/internal";
import { describe, expect, it } from "vite-plus/test";
import {
	aiSecretKey,
	applyAiSecrets,
	collectAiSecrets,
	isInstanceSecretKey,
	stripAiSecrets,
} from "../ai-secrets.js";

describe("isInstanceSecretKey", () => {
	it("只认这一个实例 id 名下的主、副两把键;别的实例与搜索域的不算", () => {
		expect(isInstanceSecretKey(aiSecretKey("mid"), "mid")).toBe(true);
		expect(isInstanceSecretKey(aiSecretKey("mid", true), "mid")).toBe(true);
		expect(isInstanceSecretKey("last", "mid")).toBe(false);
		expect(isInstanceSecretKey("mid2", "mid")).toBe(false);
		expect(isInstanceSecretKey("mid2:vision", "mid")).toBe(false);
		expect(isInstanceSecretKey("search:bocha", "mid")).toBe(false);
	});
});

function profile(over: Record<string, unknown> = {}) {
	return {
		provider: "deepseek" as const,
		apiFlavor: "chat" as const,
		label: "",
		apiKey: "",
		baseUrl: "",
		model: "",
		enableThinking: false,
		thinkingLevel: "medium" as const,
		extraParams: "",
		enableVision: false,
		vision: { baseUrl: "", apiKey: "", model: "" },
		...over,
	};
}

/** 每家都配齐、两把 key 都填了。 */
function withAllBuckets() {
	const g = makeDefaultGlobalSettings();
	g.ai.providers = Object.fromEntries(
		AI_PROVIDER_IDS.map((id) => [
			id,
			profile({
				apiKey: `sk-main-${id}`,
				vision: { baseUrl: "", apiKey: `sk-v-${id}`, model: "" },
			}),
		]),
	);
	return g;
}

describe("collectAiSecrets", () => {
	it("每桶两把全收进来,键能认出是谁的", () => {
		const bag = collectAiSecrets(withAllBuckets());
		for (const id of AI_PROVIDER_IDS) {
			expect(bag[id]).toBe(`sk-main-${id}`);
			expect(bag[`${id}:vision`]).toBe(`sk-v-${id}`);
		}
	});

	it("空 key 不进袋 —— 袋里存个空串等于把「未配置」写成「配置了空的」", () => {
		const g = makeDefaultGlobalSettings();
		g.ai.providers = { deepseek: profile({ apiKey: "sk-x" }) };
		const bag = collectAiSecrets(g);
		expect(bag).toEqual({ deepseek: "sk-x" });
	});

	it("一家都没添加时是个空袋", () => {
		expect(collectAiSecrets(makeDefaultGlobalSettings())).toEqual({});
	});
});

describe("stripAiSecrets — 落盘前抠干净", () => {
	it("序列化之后搜不到任何一段真 key", () => {
		const json = JSON.stringify(stripAiSecrets(withAllBuckets()));
		expect(json).not.toContain("sk-main-");
		expect(json).not.toContain("sk-v-");
	});

	it("抠的是密钥,不碰同桶的别的字段", () => {
		const g = makeDefaultGlobalSettings();
		g.ai.providers = {
			deepseek: profile({
				apiKey: "sk-x",
				baseUrl: "https://api.deepseek.com",
				model: "deepseek-v4-pro",
				vision: { baseUrl: "https://other/v1", apiKey: "sk-v", model: "qwen-vl" },
			}),
		};
		const out = stripAiSecrets(g).ai.providers.deepseek;
		expect(out?.baseUrl).toBe("https://api.deepseek.com");
		expect(out?.model).toBe("deepseek-v4-pro");
		expect(out?.vision.baseUrl).toBe("https://other/v1");
		expect(out?.vision.model).toBe("qwen-vl");
	});

	it("不改动传进来的那份 —— 内存里的明文还要给引擎用", () => {
		const g = withAllBuckets();
		stripAiSecrets(g);
		expect(g.ai.providers.deepseek?.apiKey).toBe("sk-main-deepseek");
	});
});

describe("applyAiSecrets — 读回时灌回内存", () => {
	it("袋里的每一把都回到自己的桶", () => {
		const stripped = stripAiSecrets(withAllBuckets());
		const bag = collectAiSecrets(withAllBuckets());
		const out = applyAiSecrets(stripped, bag);
		for (const id of AI_PROVIDER_IDS) {
			expect(out.ai.providers[id]?.apiKey).toBe(`sk-main-${id}`);
			expect(out.ai.providers[id]?.vision.apiKey).toBe(`sk-v-${id}`);
		}
	});

	it("收集 → 剥离 → 回填 是个恒等回路", () => {
		// 这条一红,就意味着「重启一次配置就掉一部分」。
		const g = withAllBuckets();
		expect(applyAiSecrets(stripAiSecrets(g), collectAiSecrets(g))).toEqual(g);
	});

	it("袋里没有对应键的桶,key 归空串而不是 undefined", () => {
		// 下游 `!p.apiKey` 判「还没配齐」,undefined 也成立;但空串能与 zod
		// 的默认形状对上,避免 globals 偏离 parse 后的规范形态(那会让引擎的
		// config-changed diff 误判)。
		const g = makeDefaultGlobalSettings();
		g.ai.providers = { deepseek: profile({ apiKey: "sk-x" }) };
		const out = applyAiSecrets(stripAiSecrets(g), {});
		expect(out.ai.providers.deepseek?.apiKey).toBe("");
	});

	it("袋里有一把属于「还没添加的家」→ 忽略,不凭空造桶", () => {
		// 主人删掉一家但袋里还留着它的 key 时会走到这儿。造出桶来的话,
		// 设置页左栏会凭空多一块。
		const g = makeDefaultGlobalSettings();
		g.ai.providers = { deepseek: profile({ apiKey: "sk-x" }) };
		const out = applyAiSecrets(g, { deepseek: "sk-x", openrouter: "sk-ghost" });
		expect(Object.keys(out.ai.providers)).toEqual(["deepseek"]);
	});
});

describe("联网搜索的 key 也走袋子", () => {
	/**
	 * `ai.search.keys` 按后端各存一格,袋键 `search:<backend>` —— 与实例桶的袋键
	 * (裸实例 id / `<id>:vision`)不同域,实例 id 由 addProfile 生成、永不带冒号,
	 * 不会撞车。漏收 = 明文躺进不加密的 globals.json;漏灌 = 重启后搜索静默失效。
	 */
	function withSearchKeys() {
		const g = makeDefaultGlobalSettings();
		g.ai.search.keys = { bocha: "sk-bocha", tavily: "tvly-x" };
		return g;
	}

	it("collect:两家的 key 都进袋,键名带 search: 前缀", () => {
		const bag = collectAiSecrets(withSearchKeys());
		expect(bag["search:bocha"]).toBe("sk-bocha");
		expect(bag["search:tavily"]).toBe("tvly-x");
	});

	it("collect:空 key 不进袋 —— 「未配置」不该被记成「配置了个空的」", () => {
		const g = makeDefaultGlobalSettings();
		g.ai.search.keys = { bocha: "sk-bocha", tavily: "" };
		const bag = collectAiSecrets(g);
		expect(bag["search:bocha"]).toBe("sk-bocha");
		expect("search:tavily" in bag).toBe(false);
	});

	it("strip:落盘前抠成空串,别的字段不动", () => {
		const g = withSearchKeys();
		g.ai.search.backend = "tavily";
		const out = stripAiSecrets(g);
		expect(out.ai.search.keys).toEqual({ bocha: "", tavily: "" });
		expect(out.ai.search.backend).toBe("tavily");
		// 原对象不动 —— 内存里的明文还要给引擎用。
		expect(g.ai.search.keys.bocha).toBe("sk-bocha");
	});

	it("apply(strip(g), collect(g)) 恒等往返 —— 破了就是「重启掉配置」", () => {
		const g = withSearchKeys();
		g.ai.search.keys.deepseek = "deepseek-search-test";
		const stripped = stripAiSecrets(g);
		expect(stripped.ai.search.keys.deepseek).toBe("");
		expect(applyAiSecrets(stripped, collectAiSecrets(g)).ai.search.keys).toEqual(g.ai.search.keys);
	});
});

/**
 * 恢复路径会把**未经 schema 迁移**的老备份 globals 原样递进 applyAiSecrets
 * (assemble.ts 的 openFullBackup 在 GlobalSettingsSchema 补默认之前灌密钥)。
 * 老备份可能没有 ai.search 段(搜索上线前)、甚至没有 providers 桶(扁平时代)。
 * 曾经这里无守卫地 Object.keys(undefined) —— 于是升级前的所有全量备份不可恢复。
 * 缺段就跳过:密钥灌回只对存在的形状负责,补默认是下游 schema parse 的事。
 */
describe("applyAiSecrets — 老备份缺段不许炸", () => {
	it("缺 ai.search 段(搜索上线前的备份)→ 原样跳过,不抛 TypeError", () => {
		const g = makeDefaultGlobalSettings();
		delete (g.ai as Record<string, unknown>).search;
		const out = applyAiSecrets(g, { deepseek: "sk-x" });
		expect((out.ai as Record<string, unknown>).search).toBeUndefined();
	});

	it("缺 providers 桶(实例桶迁移前的扁平备份)→ 原样跳过,搜索段照灌", () => {
		const g = makeDefaultGlobalSettings();
		delete (g.ai as Record<string, unknown>).providers;
		const out = applyAiSecrets(g, { "search:bocha": "sk-b" });
		expect((out.ai as Record<string, unknown>).providers).toBeUndefined();
		expect(out.ai.search.keys.bocha).toBe("sk-b");
	});

	it("连 ai 都没有(AI 上线前的化石备份)→ 原物返回", () => {
		const g = makeDefaultGlobalSettings();
		delete (g as Record<string, unknown>).ai;
		expect(applyAiSecrets(g, {})).toEqual(g);
	});
});

describe("ai 在顶层(3a-38 提交 ④)", () => {
	it("strip / apply 之后顶层键的顺序与入参一样(规范形态,热更按段比较靠它)", () => {
		const g = withAllBuckets();
		expect(Object.keys(stripAiSecrets(g))).toEqual(Object.keys(g));
		expect(Object.keys(applyAiSecrets(stripAiSecrets(g), collectAiSecrets(g)))).toEqual(
			Object.keys(g),
		);
	});

	it("strip 不在 defaults 里留一个 ai(不把整段又写回老位置)", () => {
		const out = stripAiSecrets(withAllBuckets());
		expect("ai" in out.defaults).toBe(false);
	});

	it("正对照:脱敏前确实有这把 key,脱敏后整份序列化里没有", () => {
		const g = withAllBuckets();
		expect(JSON.stringify(g)).toContain("sk-main-");
		expect(JSON.stringify(stripAiSecrets(g))).not.toContain("sk-main-");
	});
});

describe("Jev 的 key 也走袋子与剥离", () => {
	it("strip 把 ai.jev.apiKey 抠成空串且保持键序、不碰 model/baseUrl", () => {
		const g = makeDefaultGlobalSettings();
		g.ai.jev = {
			baseUrl: "https://jev.example.com",
			apiKey: "sk-jev-secret",
			model: "jev-latest",
		};
		const keysBefore = Object.keys(g.ai.jev);
		const stripped = stripAiSecrets(g);
		expect(stripped.ai.jev).toEqual({
			baseUrl: "https://jev.example.com",
			apiKey: "",
			model: "jev-latest",
		});
		expect(Object.keys(stripped.ai.jev)).toEqual(keysBefore);
		expect(g.ai.jev.apiKey).toBe("sk-jev-secret");
	});

	it("apply 从 extraSecrets.jevApiKey 回填到 ai.jev.apiKey", () => {
		const g = makeDefaultGlobalSettings();
		g.ai.jev = {
			baseUrl: "https://jev.example.com",
			apiKey: "sk-jev-secret",
			model: "jev-latest",
		};
		const stripped = stripAiSecrets(g);
		expect(stripped.ai.jev.apiKey).toBe("");
		const restored = applyAiSecrets(stripped, {}, { jevApiKey: "sk-jev-secret" });
		expect(restored.ai.jev).toEqual(g.ai.jev);
	});

	it("缺 ai.jev 段的老备份不抛错", () => {
		const g = makeDefaultGlobalSettings();
		delete (g.ai as Record<string, unknown>).jev;
		expect(() => stripAiSecrets(g)).not.toThrow();
		expect(() => applyAiSecrets(g, {}, { jevApiKey: "sk-jev-secret" })).not.toThrow();
	});
});
