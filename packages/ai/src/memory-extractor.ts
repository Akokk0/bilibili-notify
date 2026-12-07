import { AI_MEMORY_ITEM_MAX_CHARS, AI_MEMORY_MAX_ITEMS } from "@bilibili-notify/internal";

const MAX_OPS_PER_EXTRACT = 3;
const MEMORY_NEAR_LIMIT_THRESHOLD = Math.floor(AI_MEMORY_MAX_ITEMS * 0.8);
const MAX_ROLLED_OFF_SUMMARY_CHARS = 240;
const MAX_ROLLED_OFF_COMMENT_CHARS = 500;
const MAX_ACTIVE_SUMMARY_CHARS = 120;
const MAX_ACTIVE_COMMENT_CHARS = 140;

export type CreatorMemoryOperation =
	| { action: "add"; content: string }
	| { action: "update"; id: string; content: string }
	| { action: "delete"; id: string };

export interface CreatorMemoryExtractComment {
	postSummary: string;
	comment: string;
	createdAt: string;
}

export interface CreatorMemoryExtractInput {
	creatorName: string;
	existingMemories: ReadonlyArray<{
		id: string;
		content: string;
	}>;
	rolledOffComments: ReadonlyArray<CreatorMemoryExtractComment>;
	activeWindowComments?: ReadonlyArray<CreatorMemoryExtractComment>;
	model?: string;
	signal?: AbortSignal;
}

export const MEMORY_EXTRACT_SYSTEM_PROMPT = [
	"You are a conservative ChatGPT-style long-term memory manager for a subscribed creator.",
	"Entries in the creator's recent commentary list older than the active 2-item short-term window have just rolled off. Distill reusable long-term facts ONLY from those rolled-off entries.",
	"Active 2-item window entries are provided solely as read-only continuity reference; do NOT extract facts that appear only in the active window yet (wait until they roll off).",
	"What IS worth remembering (concise 15-80 chars each, objective, reusable across future posts):",
	"- Recurring series/project titles, episode themes, milestones, or long-term creative plans.",
	"- Stable creator habits, schedules, signature catchphrases/running gags, or ongoing status changes (e.g., started a new series, graduated, changed schedule).",
	"What is NOT worth remembering:",
	"- One-off daily chatter, transient mood, single post plot details without long-term value, URLs, timestamps, or unverified guesses.",
	"Rules:",
	"- Prefer `update` on an existing memory when new info refines, extends, or merges with it instead of creating a near-duplicate `add`.",
	"- Only use `delete` when an existing memory is clearly outdated, contradicted, or superseded.",
	`- Capacity limit is ${AI_MEMORY_MAX_ITEMS} memories. When existing memories are nearing or at the limit, prioritize merging overlapping entries via \`update\` and pruning stale or low-value entries via \`delete\` to free slots before using \`add\`.`,
	"- Write memory `content` in the requested output language, concise and factual.",
	`- Output strict JSON only: {"operations":[...]} with at most ${MAX_OPS_PER_EXTRACT} operations.`,
	'- Allowed operation shapes: {"action":"add","content":"..."}, {"action":"update","id":"...","content":"..."}, {"action":"delete","id":"..."}.',
	'- Return {"operations":[]} if nothing in the rolled-off entries is worth saving.',
].join("\n");

function clip(text: string, max: number): string {
	const trimmed = text.trim();
	return trimmed.length > max ? `${trimmed.slice(0, max - 1)}…` : trimmed;
}

export function buildMemoryExtractUserMessage(input: CreatorMemoryExtractInput): string {
	const memoryCount = input.existingMemories.length;
	const memoryLines =
		memoryCount > 0
			? input.existingMemories.map((m) => `- [${m.id}] ${m.content.trim()}`)
			: ["(none)"];
	const capacityNotice =
		memoryCount >= AI_MEMORY_MAX_ITEMS
			? [
					`(At capacity ${memoryCount}/${AI_MEMORY_MAX_ITEMS}: delete outdated entries or merge overlapping ones via update; any add requires a delete in the same batch to free a slot.)`,
				]
			: memoryCount >= MEMORY_NEAR_LIMIT_THRESHOLD
				? [
						`(Approaching capacity ${memoryCount}/${AI_MEMORY_MAX_ITEMS}: prefer merging overlapping memories via update or pruning stale ones via delete.)`,
					]
				: [];

	const rolledOffLines =
		input.rolledOffComments.length > 0
			? input.rolledOffComments.map((c) => {
					const date = c.createdAt.slice(0, 10);
					return `- [${date}] Post: ${clip(c.postSummary, MAX_ROLLED_OFF_SUMMARY_CHARS)} | Commentary: ${clip(c.comment, MAX_ROLLED_OFF_COMMENT_CHARS)}`;
				})
			: ["(none)"];

	const active = input.activeWindowComments ?? [];
	const activeLines =
		active.length > 0
			? active.map((c) => {
					const date = c.createdAt.slice(0, 10);
					return `- [${date}] Post: ${clip(c.postSummary, MAX_ACTIVE_SUMMARY_CHARS)} | Commentary: ${clip(c.comment, MAX_ACTIVE_COMMENT_CHARS)}`;
				})
			: ["(none)"];

	return [
		`Creator: ${input.creatorName}`,
		"",
		`Existing long-term memories (${memoryCount}/${AI_MEMORY_MAX_ITEMS}):`,
		...capacityNotice,
		...memoryLines,
		"",
		"Rolled-off commentary entries to distill (older than the newest 2):",
		...rolledOffLines,
		"",
		"Active 2-item short-term window (read-only continuity context; do not extract yet):",
		...activeLines,
	].join("\n");
}

function extractJsonObject(raw: string): unknown {
	const trimmed = raw.trim();
	if (!trimmed) return null;
	const fenceMatch = /```(?:json)?\s*([\s\S]*?)\s*```/i.exec(trimmed);
	const candidate = fenceMatch ? fenceMatch[1].trim() : trimmed;
	try {
		return JSON.parse(candidate);
	} catch {
		const start = candidate.indexOf("{");
		const end = candidate.lastIndexOf("}");
		if (start < 0 || end <= start) return null;
		try {
			return JSON.parse(candidate.slice(start, end + 1));
		} catch {
			return null;
		}
	}
}

export function parseMemoryExtractResponse(raw: string): CreatorMemoryOperation[] {
	const parsed = extractJsonObject(raw);
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
	const ops = (parsed as { operations?: unknown }).operations;
	if (!Array.isArray(ops)) return [];

	const result: CreatorMemoryOperation[] = [];
	for (const entry of ops) {
		if (result.length >= MAX_OPS_PER_EXTRACT) break;
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
		const rec = entry as Record<string, unknown>;
		if (rec.action === "add" && typeof rec.content === "string") {
			const content = clip(rec.content, AI_MEMORY_ITEM_MAX_CHARS);
			if (content) result.push({ action: "add", content });
		} else if (
			rec.action === "update" &&
			typeof rec.id === "string" &&
			typeof rec.content === "string"
		) {
			const id = rec.id.trim();
			const content = clip(rec.content, AI_MEMORY_ITEM_MAX_CHARS);
			if (id && content) result.push({ action: "update", id, content });
		} else if (rec.action === "delete" && typeof rec.id === "string") {
			const id = rec.id.trim();
			if (id) result.push({ action: "delete", id });
		}
	}
	return result;
}
