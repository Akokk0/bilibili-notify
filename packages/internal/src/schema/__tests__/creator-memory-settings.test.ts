import { describe, expect, it } from "vite-plus/test";
import {
	AI_CREATOR_PROMPT_MAX,
	AI_MEMORY_ITEM_MAX_CHARS,
	AI_MEMORY_MAX_ITEMS,
	AI_RECENT_COMMENT_PROMPT_COMMENT_MAX_CHARS,
	AI_RECENT_COMMENT_PROMPT_SUMMARY_MAX_CHARS,
	AI_RECENT_COMMENTS_MAX,
	AI_RECENT_COMMENTS_PROMPT_LIMIT,
	hasAnyCreatorMemoryEnabled,
	resolveCreatorMemoryEnabled,
} from "../../ai";
import { AiSettingsSchema } from "../common";
import { AiOverridesSchema } from "../subscriptions";

describe("creator memory & per-UP prompt settings schema", () => {
	it("exports expected creator memory bounds", () => {
		expect(AI_CREATOR_PROMPT_MAX).toBe(2000);
		expect(AI_MEMORY_MAX_ITEMS).toBe(50);
		expect(AI_MEMORY_ITEM_MAX_CHARS).toBe(300);
		expect(AI_RECENT_COMMENTS_MAX).toBe(8);
		expect(AI_RECENT_COMMENTS_PROMPT_LIMIT).toBe(2);
		expect(AI_RECENT_COMMENT_PROMPT_SUMMARY_MAX_CHARS).toBe(120);
		expect(AI_RECENT_COMMENT_PROMPT_COMMENT_MAX_CHARS).toBe(140);
	});

	it("AiSettingsSchema defaults memory.enabled to false", () => {
		const parsed = AiSettingsSchema.parse({ enabled: false });
		expect(parsed.memory).toEqual({ enabled: false });
	});

	it("AiOverridesSchema decouples preset, prompt, and memoryEnabled", () => {
		expect(AiOverridesSchema.parse({})).toEqual({});
		expect(AiOverridesSchema.parse({ preset: "gentle-maid" })).toEqual({ preset: "gentle-maid" });
		expect(AiOverridesSchema.parse({ prompt: "固定系列《夜航》" })).toEqual({
			prompt: "固定系列《夜航》",
		});
		expect(AiOverridesSchema.parse({ memoryEnabled: true })).toEqual({ memoryEnabled: true });
		expect(
			AiOverridesSchema.parse({
				preset: "tsundere",
				prompt: "昵称阿绫",
				memoryEnabled: false,
			}),
		).toEqual({
			preset: "tsundere",
			prompt: "昵称阿绫",
			memoryEnabled: false,
		});
	});

	it("AiOverridesSchema rejects prompts over AI_CREATOR_PROMPT_MAX", () => {
		expect(AiOverridesSchema.safeParse({ prompt: "a".repeat(2000) }).success).toBe(true);
		expect(AiOverridesSchema.safeParse({ prompt: "a".repeat(2001) }).success).toBe(false);
	});

	it("resolveCreatorMemoryEnabled resolves inherit vs force ON/OFF", () => {
		expect(resolveCreatorMemoryEnabled(undefined, { memory: { enabled: false } })).toBe(false);
		expect(resolveCreatorMemoryEnabled({}, { memory: { enabled: true } })).toBe(true);
		expect(
			resolveCreatorMemoryEnabled({ memoryEnabled: true }, { memory: { enabled: false } }),
		).toBe(true);
		expect(
			resolveCreatorMemoryEnabled({ memoryEnabled: false }, { memory: { enabled: true } }),
		).toBe(false);
	});

	it("hasAnyCreatorMemoryEnabled checks global OR enabled per-UP true overrides", () => {
		expect(hasAnyCreatorMemoryEnabled([], { memory: { enabled: false } })).toBe(false);
		expect(hasAnyCreatorMemoryEnabled([], { memory: { enabled: true } })).toBe(true);
		expect(
			hasAnyCreatorMemoryEnabled([{ enabled: false, overrides: { ai: { memoryEnabled: true } } }], {
				memory: { enabled: false },
			}),
		).toBe(false);
		expect(
			hasAnyCreatorMemoryEnabled([{ enabled: true, overrides: { ai: { memoryEnabled: true } } }], {
				memory: { enabled: false },
			}),
		).toBe(true);
	});
});
