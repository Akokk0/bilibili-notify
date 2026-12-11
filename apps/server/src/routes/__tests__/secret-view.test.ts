/**
 * 单元测试 —— 下发给浏览器的核心设置:密钥格换 `{ masked }`(ADR-0021 决策 44)。
 *
 * 遍历所有实例，确保 schema 标记的密钥都能打码。
 */

import { AI_PROVIDER_IDS, makeDefaultGlobalSettings } from "@bilibili-notify/internal";
import { describe, expect, it } from "vite-plus/test";
import { globalConfigView } from "../secret-view.js";

const DOTS = "••••••••";

/** 造一份「每家都配齐、两把 key 都填了」的 globals,key 里嵌 provider 名便于溯源。 */
function withAllBuckets() {
	const g = makeDefaultGlobalSettings();
	g.ai.providers = Object.fromEntries(
		AI_PROVIDER_IDS.map((id) => [
			id,
			{
				provider: id,
				label: "",
				apiKey: `sk-main-${id}`,
				baseUrl: "https://x/v1",
				model: "m",
				apiFlavor: "chat" as const,
				enableThinking: false,
				thinkingLevel: "medium" as const,
				extraParams: "",
				enableVision: false,
			},
		]),
	);
	return g;
}

function bucket(apiKey: string) {
	return {
		provider: "deepseek" as const,
		label: "",
		apiKey,
		baseUrl: "",
		model: "",
		apiFlavor: "chat" as const,
		enableThinking: false,
		thinkingLevel: "medium" as const,
		extraParams: "",
		enableVision: false,
	};
}

describe("globalConfigView — 每个桶的 key 都要打码", () => {
	it("各桶的 key 全换成 { masked }", () => {
		const out = globalConfigView(withAllBuckets());
		for (const id of AI_PROVIDER_IDS) {
			expect(out.ai.providers[id]?.apiKey).toEqual({ masked: DOTS });
		}
	});

	it("整个响应里搜不到任何一段真 key", () => {
		// 兜底:哪怕将来加了新的密钥字段,只要它带 `sk-` 前缀又标了 secret 就会被这里抓到。
		const json = JSON.stringify(globalConfigView(withAllBuckets()));
		expect(json).not.toContain("sk-main-");
	});

	it("baseUrl 是仅备份那一档,面板照常看见明文", () => {
		const out = globalConfigView(withAllBuckets());
		expect(out.ai.providers.deepseek?.baseUrl).toBe("https://x/v1");
	});

	it("空值保持空串 —— 前端要靠它区分「未配置」和「已配置」", () => {
		const g = makeDefaultGlobalSettings();
		g.ai.providers = { deepseek: bucket("") };
		const out = globalConfigView(g);
		expect(out.ai.providers.deepseek?.apiKey).toBe("");
	});

	it("没添加过的家不会被凭空造出来", () => {
		const g = makeDefaultGlobalSettings();
		g.ai.providers = { deepseek: bucket("sk-x") };
		expect(Object.keys(globalConfigView(g).ai.providers)).toEqual(["deepseek"]);
	});

	it("联网搜索的 key:非空换遮挡,空的保持空串", () => {
		const g = makeDefaultGlobalSettings();
		g.ai.search.keys = { bocha: "sk-bocha", tavily: "", deepseek: "sensitive-search-key" };
		const out = globalConfigView(g);
		expect(out.ai.search.keys.bocha).toEqual({ masked: DOTS });
		expect(out.ai.search.keys.tavily).toBe("");
		expect(out.ai.search.keys.deepseek).toEqual({ masked: DOTS });
		expect(JSON.stringify(out)).not.toContain("sensitive-search-key");
		expect(JSON.stringify(out)).not.toContain("sk-bocha");
	});

	it("24 位及以上露头尾各 4 位", () => {
		const g = makeDefaultGlobalSettings();
		g.ai.providers = { deepseek: bucket(`sk-a${"x".repeat(20)}-end`) };
		expect(globalConfigView(g).ai.providers.deepseek?.apiKey).toEqual({
			masked: `sk-a${DOTS}-end`,
		});
	});

	it("不改传进来的那份(store 里仍是真 key)", () => {
		const g = withAllBuckets();
		globalConfigView(g);
		expect(g.ai.providers.deepseek?.apiKey).toBe("sk-main-deepseek");
	});
});
