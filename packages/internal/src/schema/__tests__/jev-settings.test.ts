import { describe, expect, it } from "vite-plus/test";
import {
	JEV_DEFAULT_BASE_URL,
	JEV_DEFAULT_MODEL,
	JEV_HIGH_CONFIDENCE_THRESHOLD,
	JEV_MAX_RULES,
	resolveJevService,
} from "../../ai";
import { AiSettingsSchema, ContentFiltersPartialSchema, ContentFiltersSchema } from "../common";
import { makeDefaultGlobalSettings } from "../globals";
import { resolve } from "../resolve";
import { makeEmptySubscription, type Subscription } from "../subscriptions";

const SUB_BASE: Subscription = makeEmptySubscription({
	id: "11111111-1111-1111-1111-111111111111",
	identity: { sourceKey: "bilibili", externalId: "12345" },
});

describe("Jev settings & semantic filter schema", () => {
	it("exposes expected Jev constants", () => {
		expect(JEV_DEFAULT_BASE_URL).toBe("https://api.typesafe.ai");
		expect(JEV_DEFAULT_MODEL).toBe("jev-latest");
		expect(JEV_HIGH_CONFIDENCE_THRESHOLD).toBe(0.85);
		expect(JEV_MAX_RULES).toBe(20);
	});

	it("AiSettingsSchema defaults jev without enabling AI commentary", () => {
		const parsed = AiSettingsSchema.parse({ enabled: false });
		expect(parsed.jev).toEqual({
			baseUrl: "",
			apiKey: "",
			model: "jev-latest",
		});
	});

	it("AiSettingsSchema validates jev.baseUrl protocol and accepts empty string", () => {
		expect(
			AiSettingsSchema.safeParse({ enabled: false, jev: { baseUrl: "ftp://bad.example" } }).success,
		).toBe(false);
		expect(
			AiSettingsSchema.safeParse({ enabled: false, jev: { baseUrl: "https://api.typesafe.ai/" } })
				.success,
		).toBe(true);
		expect(AiSettingsSchema.safeParse({ enabled: false, jev: { baseUrl: "" } }).success).toBe(true);
	});

	it("resolveJevService fills defaults and trims values", () => {
		expect(resolveJevService()).toEqual({
			baseUrl: "https://api.typesafe.ai",
			apiKey: "",
			model: "jev-latest",
		});
		expect(
			resolveJevService({
				baseUrl: " https://jev.example.com/// ",
				apiKey: " sk-test ",
				model: " jev-custom ",
			}),
		).toEqual({
			baseUrl: "https://jev.example.com",
			apiKey: "sk-test",
			model: "jev-custom",
		});
	});

	it("ContentFiltersSchema defaults semanticEnabled=false and semanticRules=[]", () => {
		const parsed = ContentFiltersSchema.parse({
			blockReposts: false,
			blockArticles: false,
			blockKeywords: [],
			blockRegex: [],
			allowKeywords: [],
			allowRegex: [],
		});
		expect(parsed.semanticEnabled).toBe(false);
		expect(parsed.semanticRules).toEqual([]);
	});

	it("ContentFiltersPartialSchema does not inject defaults for semantic fields", () => {
		const parsed = ContentFiltersPartialSchema.parse({ blockKeywords: ["ad"] });
		expect("semanticEnabled" in parsed).toBe(false);
		expect("semanticRules" in parsed).toBe(false);
		expect(parsed.semanticEnabled).toBeUndefined();
		expect(parsed.semanticRules).toBeUndefined();
	});

	it("resolve() inherits and overrides semantic filter fields per subscription", () => {
		const globals = makeDefaultGlobalSettings();
		globals.defaults.filters.semanticEnabled = true;
		globals.defaults.filters.semanticRules = ["推广商品或付费课程"];

		const inherited = resolve(SUB_BASE, globals.defaults);
		expect(inherited.filters.semanticEnabled).toBe(true);
		expect(inherited.filters.semanticRules).toEqual(["推广商品或付费课程"]);

		const overridden = resolve(
			{
				...SUB_BASE,
				overrides: {
					filters: {
						semanticEnabled: false,
						semanticRules: ["自定义规则"],
					},
				},
			},
			globals.defaults,
		);
		expect(overridden.filters.semanticEnabled).toBe(false);
		expect(overridden.filters.semanticRules).toEqual(["自定义规则"]);
	});
});
