import {
	AI_MEMORY_ITEM_MAX_CHARS,
	AI_MEMORY_MAX_ITEMS,
	fail,
	ok,
	type Result,
} from "@bilibili-notify/internal";
import type OpenAI from "openai";
import { COMMENT_MEMORY_TOOL_TEXTS } from "./tool-texts";

export const MAX_MEMORY_OPS_PER_COMMENT = 3;
const MEMORY_NEAR_LIMIT_THRESHOLD = Math.floor(AI_MEMORY_MAX_ITEMS * 0.8);

export type CreatorMemoryOperation =
	| { action: "add"; content: string }
	| { action: "update"; id: string; content: string }
	| { action: "delete"; id: string };

export type CreatorMemoryOpExecutor = (
	op: CreatorMemoryOperation,
) => Promise<Result<{ message: string }>>;

export const COMMENT_MEMORY_TOOL_NAMES = new Set([
	"remember_creator_fact",
	"update_creator_memory",
	"forget_creator_memory",
]);

export const COMMENT_MEMORY_TOOLS: readonly OpenAI.ChatCompletionFunctionTool[] = [
	{
		type: "function",
		function: {
			name: "remember_creator_fact",
			description:
				"Save one durable, reusable long-term fact about the current subscribed creator based strictly on the current post.",
			parameters: {
				type: "object",
				properties: {
					content: {
						type: "string",
						description: `Concise factual memory (15-80 chars, max ${AI_MEMORY_ITEM_MAX_CHARS}). Do not include AI persona traits, caller nicknames, or narrator style.`,
					},
				},
				required: ["content"],
			},
		},
	},
	{
		type: "function",
		function: {
			name: "update_creator_memory",
			description:
				"Update or merge an existing long-term memory of the current creator when the new post refines or extends it.",
			parameters: {
				type: "object",
				properties: {
					id: { type: "string", description: "Existing memory id shown in [id]." },
					content: {
						type: "string",
						description: `Updated concise factual memory (max ${AI_MEMORY_ITEM_MAX_CHARS} chars).`,
					},
				},
				required: ["id", "content"],
			},
		},
	},
	{
		type: "function",
		function: {
			name: "forget_creator_memory",
			description:
				"Delete an existing long-term memory of the current creator when it is clearly outdated, contradicted, or low-value when freeing capacity.",
			parameters: {
				type: "object",
				properties: {
					id: { type: "string", description: "Existing memory id shown in [id]." },
				},
				required: ["id"],
			},
		},
	},
];

export function buildCommentMemoryCapacityHint(memoryCount: number): string {
	return COMMENT_MEMORY_TOOL_TEXTS.capacityHint(
		memoryCount,
		AI_MEMORY_MAX_ITEMS,
		MEMORY_NEAR_LIMIT_THRESHOLD,
	);
}

export function buildCommentMemoryGuidance(memoryCount?: number): string {
	return COMMENT_MEMORY_TOOL_TEXTS.guidance(
		memoryCount === undefined ? undefined : buildCommentMemoryCapacityHint(memoryCount),
	);
}

function clipText(text: string, max: number): string {
	const trimmed = text.trim();
	return trimmed.length > max ? `${trimmed.slice(0, max - 1)}…` : trimmed;
}

export async function executeCommentMemoryTool(
	name: string,
	args: Record<string, string>,
	executor: CreatorMemoryOpExecutor,
	budget: { ops: number },
	guard?: { personaTerms: readonly string[]; creatorName?: string },
): Promise<Result<{ text: string }>> {
	if (!COMMENT_MEMORY_TOOL_NAMES.has(name)) {
		return fail("invalid", `Unknown memory tool: ${name}`);
	}
	if (budget.ops >= MAX_MEMORY_OPS_PER_COMMENT) {
		return ok({ text: COMMENT_MEMORY_TOOL_TEXTS.limitReached(MAX_MEMORY_OPS_PER_COMMENT) });
	}

	let op: CreatorMemoryOperation;
	if (name === "remember_creator_fact") {
		const content = clipText(args.content ?? "", AI_MEMORY_ITEM_MAX_CHARS);
		if (!content) return fail("invalid", COMMENT_MEMORY_TOOL_TEXTS.emptyContent);
		op = { action: "add", content };
	} else if (name === "update_creator_memory") {
		const id = (args.id ?? "").trim();
		const content = clipText(args.content ?? "", AI_MEMORY_ITEM_MAX_CHARS);
		if (!id || !content) return fail("invalid", COMMENT_MEMORY_TOOL_TEXTS.emptyIdAndContent);
		op = { action: "update", id, content };
	} else {
		const id = (args.id ?? "").trim();
		if (!id) return fail("invalid", COMMENT_MEMORY_TOOL_TEXTS.emptyId);
		op = { action: "delete", id };
	}

	if (guard && op.action !== "delete") {
		const content = (args.content ?? "").toLowerCase();
		const creatorName = guard.creatorName?.toLowerCase();
		const hasPersonaTerm = guard.personaTerms.some((term) => {
			const trimmed = term.trim();
			const normalized = trimmed.toLowerCase();
			return (
				[...trimmed].length >= 2 &&
				!creatorName?.includes(normalized) &&
				content.includes(normalized)
			);
		});
		if (hasPersonaTerm) return fail("invalid", COMMENT_MEMORY_TOOL_TEXTS.personaLeak);
	}

	budget.ops += 1;
	const res = await executor(op);
	if (!res.ok) return res;
	return ok({ text: res.message });
}
