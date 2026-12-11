import {
	AI_RECENT_COMMENT_PROMPT_COMMENT_MAX_CHARS,
	AI_RECENT_COMMENT_PROMPT_SUMMARY_MAX_CHARS,
	AI_RECENT_COMMENTS_PROMPT_LIMIT,
} from "@bilibili-notify/internal";
import type {
	AiScene,
	CommentaryCallOverride,
	CommentaryGeneratorSettings,
	CreatorCommentFields,
} from "./commentary-generator";
import { buildCommentMemoryCapacityHint } from "./creator-memory-tools";
import { buildSystemPrompt } from "./persona-presets";
import { type PromptNouns, renderPromptNouns } from "./prompt-nouns";
import { CREATOR_CONTEXT_TEXTS, SCENE_GUIDANCE_TEXTS, TITLE_PROMPT_LINES } from "./tool-texts";

export const TITLE_PROMPT = TITLE_PROMPT_LINES.join("\n");

/** 侧栏一行放得下的字数,超了截断加省略号。 */
const TITLE_MAX_CHARS = 16;

export function buildGeneratorSystemPrompt(
	config: CommentaryGeneratorSettings,
	override: CommentaryCallOverride | undefined,
	nouns: PromptNouns,
	opts: {
		scene?: AiScene;
		allowMarkdown?: boolean;
		withTools?: boolean;
		withPersona?: boolean;
	} = {},
): string {
	const { scene } = opts;
	const persona = override?.persona ?? config.persona;
	const personaPrompt = buildSystemPrompt({
		...persona,
		nouns,
		allowMarkdown: opts.allowMarkdown,
		withTools: opts.withTools,
		withPersona: opts.withPersona,
	});
	const dynamicPrompt = override?.dynamicPrompt ?? config.dynamicPrompt;
	const liveSummaryPrompt = override?.liveSummaryPrompt ?? config.liveSummaryPrompt;
	const sceneTemplate =
		scene === "post" ? dynamicPrompt : scene === "liveSummary" ? liveSummaryPrompt : "";
	const sceneGuidance =
		scene === "post" || scene === "liveSummary" ? SCENE_GUIDANCE_TEXTS[scene] : "";
	const sceneAddition = sceneTemplate ? renderPromptNouns(sceneTemplate, nouns) : "";

	return [personaPrompt, sceneGuidance, sceneAddition].filter(Boolean).join("\n");
}

export function buildCreatorContextAddition(
	ctx: CreatorCommentFields | undefined,
	opts: { canManageMemory?: boolean; includeRecent?: boolean } = {},
): string {
	const { canManageMemory = false, includeRecent = true } = opts;
	if (!ctx && !canManageMemory) return "";
	const sections: string[] = [];
	const prompt = ctx?.prompt?.trim();
	if (prompt) {
		sections.push(CREATOR_CONTEXT_TEXTS.prompt(prompt));
	}
	const memories = (ctx?.memories ?? []).filter((m) => m.content.trim().length > 0);
	if (memories.length > 0 || canManageMemory) {
		const lines = memories.map((m) =>
			m.id ? `- [${m.id}] ${m.content.trim()}` : `- ${m.content.trim()}`,
		);
		const memorySection = lines.length
			? CREATOR_CONTEXT_TEXTS.memories(lines)
			: CREATOR_CONTEXT_TEXTS.noMemories;
		const capacityHint = canManageMemory
			? `\n${buildCommentMemoryCapacityHint(ctx?.memories?.length ?? 0)}`
			: "";
		sections.push(memorySection + capacityHint);
	}
	const recent = includeRecent
		? (ctx?.recentComments ?? []).slice(0, AI_RECENT_COMMENTS_PROMPT_LIMIT)
		: [];
	if (recent.length > 0) {
		const clip = (text: string, max: number): string => {
			const trimmed = text.trim();
			return trimmed.length > max ? `${trimmed.slice(0, max - 1)}…` : trimmed;
		};
		const lines = recent.map((raw) => {
			const date = raw.createdAt.slice(0, 10);
			const entry = {
				postSummary: clip(raw.postSummary, AI_RECENT_COMMENT_PROMPT_SUMMARY_MAX_CHARS),
				comment: clip(raw.comment, AI_RECENT_COMMENT_PROMPT_COMMENT_MAX_CHARS),
			};
			return CREATOR_CONTEXT_TEXTS.recentEntry(date, entry.postSummary, entry.comment);
		});
		sections.push(CREATOR_CONTEXT_TEXTS.recent(lines));
	}
	return sections.length > 0 ? `\n${sections.join("\n\n")}` : "";
}

/**
 * 洗掉模型爱加的装饰:包裹的引号、「标题:」这类前缀、结尾的句号。
 *
 * 提示词里已经说了不要,但各家模型的听话程度差很多 —— 这些装饰一旦漏进去就
 * 直接显示在侧栏那一行上,所以不指望提示词,在这儿兜住。
 */
export function stripTitleDecoration(raw: string): string {
	// 先按行取**最后一个非空行**。推理模型常先写一段思考再给结论,而结论在最后;
	// 整段压成一行再截断的话,侧栏那行会变成半截思考。
	const lines = raw
		.split("\n")
		.map((l) => l.trim())
		.filter(Boolean);
	let s = (lines[lines.length - 1] ?? "").replace(/\s+/g, " ");
	s = s.replace(/^(?:标题|標題|タイトル|title)\s*[:：]\s*/i, "");
	// 句末装饰可能在包裹引号外面；先去外层句末，再剥成对引号和里面的句末。
	s = s.replace(/[。｡.!！?？]+$/, "").trim();
	// 成对的引号才剥,只有一边的多半是内容的一部分。
	const pairs: Array<[string, string]> = [
		['"', '"'],
		["'", "'"],
		["「", "」"],
		["『", "』"],
		["《", "》"],
		["“", "”"],
		["‘", "’"],
	];
	for (const [open, close] of pairs) {
		if (s.startsWith(open) && s.endsWith(close) && s.length > open.length + close.length) {
			s = s.slice(open.length, -close.length).trim();
			break;
		}
	}
	return s.replace(/[。｡.!！?？]+$/, "").trim();
}

/** 超长就截断加省略号 —— 侧栏一行放不下。 */
export function clipTitle(text: string): string {
	const chars = [...text];
	return chars.length <= TITLE_MAX_CHARS ? text : `${chars.slice(0, TITLE_MAX_CHARS).join("")}…`;
}
