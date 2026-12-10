/**
 * AI 实例表(`ai.providers`)的键是实例 id:拿来查表的键,所以过原型名那道检查(与日志模块的键、来源键同一条)。
 *
 * 钉:`constructor` / `toString` 这类原型名当键被拒,逐格原因的路径落在 `["providers", "<id>"]`;
 * 面板生成的 id(`deepseek`、`deepseek-2`)与带点、带冒号的手写 id 不受影响(这一道只管原型名,不改别的)。
 * `__proto__` 不在这里钉:zod 的 record 在把键交给键的规则之前就跳过它,schema 拦不住,由配置仓的解析层自己记坏格。
 */

import { describe, expect, it } from "vite-plus/test";
import { EMPTY_AI_PROVIDER_PROFILE, resolveAIProfileById } from "../../ai";
import { AiSettingsSchema } from "../common";
import { DEFAULT_AI } from "../globals";

const GOOD_PROFILE = { provider: "deepseek" };

function withProviders(providers: Record<string, unknown>): unknown {
	return { ...structuredClone(DEFAULT_AI), providers };
}

describe("ai.providers 的实例 id", () => {
	it("面板生成的 id 与手写的带点、带冒号的 id 照常通过", () => {
		for (const id of ["deepseek", "deepseek-2", "my.local", "a:vision"]) {
			expect(AiSettingsSchema.safeParse(withProviders({ [id]: GOOD_PROFILE })).success).toBe(true);
		}
	});

	it("原型名当实例 id 被拒,原因落在这一家的键上", () => {
		for (const id of ["constructor", "toString", "hasOwnProperty", "valueOf"]) {
			const parsed = AiSettingsSchema.safeParse(withProviders({ [id]: GOOD_PROFILE }));
			expect(parsed.success).toBe(false);
			if (parsed.success) continue;
			const paths = parsed.error.issues.map((i) => i.path.join("."));
			expect(paths.some((p) => p.startsWith("providers"))).toBe(true);
		}
	});
});

describe("ai.activeProfile —— 指着实例 id 的指针,同一道检查", () => {
	const withPointer = (activeProfile: string): unknown => ({
		...structuredClone(DEFAULT_AI),
		activeProfile,
	});

	it("空着、指着表里没有的普通名字都照常通过(指针可以悬空)", () => {
		for (const id of ["", "deepseek", "nope", "my.local"]) {
			expect(AiSettingsSchema.safeParse(withPointer(id)).success).toBe(true);
		}
	});

	it("原型名当指针被拒,原因落在 activeProfile 上", () => {
		for (const id of ["constructor", "toString", "hasOwnProperty", "__proto__"]) {
			const parsed = AiSettingsSchema.safeParse(withPointer(id));
			expect(parsed.success).toBe(false);
			if (parsed.success) continue;
			expect(parsed.error.issues.map((i) => i.path.join("."))).toContain("activeProfile");
		}
	});
});

it("defaults the routing fields for existing AI settings", () => {
	expect(AiSettingsSchema.parse(DEFAULT_AI)).toMatchObject({
		fallbackProfile: "",
		lightProfile: "",
		lightForCommentary: false,
	});
});

it.each(["fallbackProfile", "lightProfile"])("rejects prototype names in %s", (field) => {
	const result = AiSettingsSchema.safeParse({ ...DEFAULT_AI, [field]: "constructor" });
	expect(result.error?.issues[0]?.path).toEqual([field]);
});

it("resolves only complete provider profiles with an explicit ID", () => {
	const complete = {
		...EMPTY_AI_PROVIDER_PROFILE,
		apiKey: "profile-key",
		baseUrl: "https://example.test/v1",
		model: "light-model",
	};
	const ai = {
		providers: {
			"": complete,
			light: complete,
			noKey: { ...complete, apiKey: " " },
			noUrl: { ...complete, baseUrl: "" },
			noModel: { ...complete, model: "" },
		},
	};
	expect(resolveAIProfileById(ai, "light")).toEqual(complete);
	for (const id of ["", "missing", "constructor", "noKey", "noUrl", "noModel"]) {
		expect(resolveAIProfileById(ai, id)).toBeUndefined();
	}
});
