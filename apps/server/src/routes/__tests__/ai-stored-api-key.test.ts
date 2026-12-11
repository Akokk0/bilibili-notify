/**
 * `withStoredApiKey` —— AI 试连时「没带密钥的那一格用已存的」。
 *
 * 钉的是指针那一头:草稿的 `activeProfile` 不在表里时原样交回草稿;写成 `constructor` 这类原型名也算
 * 不在表里(下标直读会从原型上摸到内置函数,把它误认作已保存的实例)。
 */

import {
	type AiSettings,
	AiSettingsSchema,
	DEFAULT_AI,
	EMPTY_AI_PROVIDER_PROFILE,
} from "@bilibili-notify/internal";
import { describe, expect, it } from "vite-plus/test";
import { withStoredApiKey } from "../ai.js";

/** 不拿整份去过 schema:要造的正是 schema 会拒的指针(防的是绕过了 schema 的那一条路)。 */
function settings(over: Partial<AiSettings> = {}): AiSettings {
	return { ...AiSettingsSchema.parse(structuredClone(DEFAULT_AI)), ...over };
}

describe("withStoredApiKey", () => {
	const stored = settings({
		activeProfile: "mine",
		providers: { mine: { ...EMPTY_AI_PROVIDER_PROFILE, provider: "deepseek", apiKey: "sk-saved" } },
	});

	it("草稿没带密钥:补上已存的那一把", () => {
		const draft = settings({
			activeProfile: "mine",
			providers: { mine: { ...EMPTY_AI_PROVIDER_PROFILE, provider: "deepseek" } },
		});
		const got = withStoredApiKey(draft, stored, { providers: { mine: {} } });
		expect(got.providers.mine?.apiKey).toBe("sk-saved");
	});

	it.each([
		[undefined, undefined, "sk-fallback", "sk-light"],
		["sk-draft", "", "sk-draft", ""],
	])(
		"restores omitted fallback and light keys while honoring explicit draft keys",
		(fallbackKey, lightKey, expectedFallback, expectedLight) => {
			const draft = settings({
				activeProfile: "mine",
				fallbackProfile: "backup",
				lightProfile: "light",
				providers: {
					mine: EMPTY_AI_PROVIDER_PROFILE,
					backup: { ...EMPTY_AI_PROVIDER_PROFILE, apiKey: fallbackKey ?? "" },
					light: { ...EMPTY_AI_PROVIDER_PROFILE, apiKey: lightKey ?? "" },
				},
			});
			const saved = settings({
				providers: {
					...stored.providers,
					backup: { ...EMPTY_AI_PROVIDER_PROFILE, apiKey: "sk-fallback" },
					light: { ...EMPTY_AI_PROVIDER_PROFILE, apiKey: "sk-light" },
				},
			});
			const got = withStoredApiKey(draft, saved, {
				providers: {
					backup: fallbackKey === undefined ? {} : { apiKey: fallbackKey },
					light: lightKey === undefined ? {} : { apiKey: lightKey },
				},
			});
			expect(got.providers.mine?.apiKey).toBe("sk-saved");
			expect(got.providers.backup?.apiKey).toBe(expectedFallback);
			expect(got.providers.light?.apiKey).toBe(expectedLight);
		},
	);

	it("指针指着表里没有的名字:原样交回草稿", () => {
		const draft = settings({ activeProfile: "nope" });
		expect(withStoredApiKey(draft, stored, {})).toBe(draft);
	});

	it.each(["constructor", "toString", "__proto__"])(
		"指针是原型名 %s:与表里没有的名字一样原样交回,不抛",
		(name) => {
			const draft = settings({ activeProfile: name });
			expect(withStoredApiKey(draft, stored, { providers: { [name]: {} } })).toBe(draft);
		},
	);
});
