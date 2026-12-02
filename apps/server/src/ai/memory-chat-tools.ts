import { type AiTool, parseCreator } from "@bilibili-notify/ai";
import {
	AI_TOOL_CREATOR_MEMORY_DELETE,
	AI_TOOL_CREATOR_MEMORY_GET,
	AI_TOOL_CREATOR_MEMORY_SAVE,
	AI_TOOL_CREATOR_MEMORY_UPDATE,
} from "@bilibili-notify/contract";
import {
	type AiSettings,
	fail,
	type Identity,
	ok,
	type Result,
	resolveCreatorMemoryEnabled,
	type Subscription,
	sameIdentity,
	subscriptionIdentityOf,
} from "@bilibili-notify/internal";
import { t as serverText } from "../i18n/index.js";
import type { CreatorMemoryStore } from "./creator-memory-store.js";
import {
	CREATOR_MEMORY_CHAT_GUIDANCE,
	CREATOR_MEMORY_TOOL_TEXTS,
} from "./memory-chat-tool-texts.js";
import { CREATOR_MEMORY_LABELS } from "./tool-label-texts.js";

export { CREATOR_MEMORY_CHAT_GUIDANCE };

export interface CreatorMemoryToolsDeps {
	memoryStore: CreatorMemoryStore;
	listSubscriptions(): readonly Subscription[];
	getAiSettings(): AiSettings;
	describeCreator?(identity: Identity): { platformLabel: string; identityLabel: string };
}

export function createCreatorMemoryTools(deps: CreatorMemoryToolsDeps): AiTool[] {
	function resolveCreatorTarget(raw: unknown): Result<{ identity: Identity }> {
		if (typeof raw !== "string") {
			return fail("invalid", serverText("memory.invalidCreator"));
		}
		const identity = parseCreator(raw.trim());
		if (!identity) {
			return fail("invalid", serverText("memory.invalidCreator"));
		}
		const sub = deps
			.listSubscriptions()
			.find((s) => s.enabled && sameIdentity(subscriptionIdentityOf(s), identity));
		if (!sub) {
			return fail("not_found", serverText("memory.creatorNotSubscribed"));
		}
		if (!resolveCreatorMemoryEnabled(sub.overrides.ai, deps.getAiSettings())) {
			return fail("unsupported", serverText("memory.creatorDisabled"));
		}
		return ok({ identity });
	}

	const getTool: AiTool = {
		...CREATOR_MEMORY_LABELS.get,
		definition: {
			type: "function",
			function: {
				name: AI_TOOL_CREATOR_MEMORY_GET,
				description: CREATOR_MEMORY_TOOL_TEXTS.getDescription,
				parameters: {
					type: "object",
					properties: {
						creator: {
							type: "string",
							description: CREATOR_MEMORY_TOOL_TEXTS.getCreatorParam,
						},
					},
					required: ["creator"],
				},
			},
		},
		execute: async (args) => {
			const target = resolveCreatorTarget(args.creator);
			if (!target.ok) return target;
			const { identity } = target;
			const data = await deps.memoryStore.get(identity);
			const desc = deps.describeCreator?.(identity);
			const header = desc
				? `${identity.sourceKey}:${identity.externalId} (${desc.platformLabel} · ${desc.identityLabel})`
				: `${identity.sourceKey}:${identity.externalId}`;
			const lines: string[] = [CREATOR_MEMORY_TOOL_TEXTS.creatorHeader(header)];
			if (data.memories.length === 0) {
				lines.push(CREATOR_MEMORY_TOOL_TEXTS.memoriesEmpty);
			} else {
				lines.push(CREATOR_MEMORY_TOOL_TEXTS.memoriesHeading);
				for (const item of data.memories) {
					lines.push(`- [${item.id}] (${item.source}) ${item.content}`);
				}
			}
			if (data.recentComments.length > 0) {
				lines.push(CREATOR_MEMORY_TOOL_TEXTS.recentCommentsHeading);
				for (const comment of data.recentComments) {
					lines.push(
						CREATOR_MEMORY_TOOL_TEXTS.recentCommentLine(
							comment.createdAt.slice(0, 10),
							comment.postSummary,
							comment.comment,
						),
					);
				}
			}
			return ok({ text: lines.join("\n") });
		},
	};

	const saveTool: AiTool = {
		...CREATOR_MEMORY_LABELS.save,
		definition: {
			type: "function",
			function: {
				name: AI_TOOL_CREATOR_MEMORY_SAVE,
				description: CREATOR_MEMORY_TOOL_TEXTS.saveDescription,
				parameters: {
					type: "object",
					properties: {
						creator: {
							type: "string",
							description: CREATOR_MEMORY_TOOL_TEXTS.saveCreatorParam,
						},
						content: {
							type: "string",
							description: CREATOR_MEMORY_TOOL_TEXTS.saveContentParam,
						},
						trigger: {
							type: "string",
							enum: ["auto", "user_explicit"],
							description: CREATOR_MEMORY_TOOL_TEXTS.saveTriggerParam,
						},
					},
					required: ["creator", "content"],
				},
			},
		},
		execute: async (args) => {
			const target = resolveCreatorTarget(args.creator);
			if (!target.ok) return target;
			const trigger = args.trigger === "user_explicit" ? "user_explicit" : "auto";
			const res = await deps.memoryStore.addMemory(target.identity, {
				content: typeof args.content === "string" ? args.content : "",
				source: "chat",
				allowSuppressed: trigger === "user_explicit",
			});
			if (!res.ok) return res;
			return ok({
				text: res.deduplicated
					? CREATOR_MEMORY_TOOL_TEXTS.savedDeduplicated(res.item.id, res.item.content)
					: CREATOR_MEMORY_TOOL_TEXTS.savedNew(res.item.id, res.item.content),
			});
		},
	};

	const updateTool: AiTool = {
		...CREATOR_MEMORY_LABELS.update,
		definition: {
			type: "function",
			function: {
				name: AI_TOOL_CREATOR_MEMORY_UPDATE,
				description: CREATOR_MEMORY_TOOL_TEXTS.updateDescription,
				parameters: {
					type: "object",
					properties: {
						creator: {
							type: "string",
							description: CREATOR_MEMORY_TOOL_TEXTS.saveCreatorParam,
						},
						id: {
							type: "string",
							description: CREATOR_MEMORY_TOOL_TEXTS.updateIdParam,
						},
						content: {
							type: "string",
							description: CREATOR_MEMORY_TOOL_TEXTS.updateContentParam,
						},
						trigger: {
							type: "string",
							enum: ["auto", "user_explicit"],
							description: CREATOR_MEMORY_TOOL_TEXTS.updateTriggerParam,
						},
					},
					required: ["creator", "id", "content"],
				},
			},
		},
		execute: async (args) => {
			const target = resolveCreatorTarget(args.creator);
			if (!target.ok) return target;
			const id = typeof args.id === "string" ? args.id.trim() : "";
			if (!id) return fail("invalid", serverText("memory.notFound"));
			const res = await deps.memoryStore.updateMemory(target.identity, id, {
				content: typeof args.content === "string" ? args.content : "",
				byUser: args.trigger === "user_explicit",
			});
			if (!res.ok) return res;
			return ok({ text: CREATOR_MEMORY_TOOL_TEXTS.updated(res.item.id, res.item.content) });
		},
	};

	const deleteTool: AiTool = {
		...CREATOR_MEMORY_LABELS.delete,
		definition: {
			type: "function",
			function: {
				name: AI_TOOL_CREATOR_MEMORY_DELETE,
				description: CREATOR_MEMORY_TOOL_TEXTS.deleteDescription,
				parameters: {
					type: "object",
					properties: {
						creator: {
							type: "string",
							description: CREATOR_MEMORY_TOOL_TEXTS.saveCreatorParam,
						},
						id: {
							type: "string",
							description: CREATOR_MEMORY_TOOL_TEXTS.deleteIdParam,
						},
					},
					required: ["creator", "id"],
				},
			},
		},
		execute: async (args) => {
			const target = resolveCreatorTarget(args.creator);
			if (!target.ok) return target;
			const id = typeof args.id === "string" ? args.id.trim() : "";
			if (!id) return fail("invalid", serverText("memory.notFound"));
			const res = await deps.memoryStore.deleteMemory(target.identity, id);
			if (!res.ok) return res;
			return ok({ text: CREATOR_MEMORY_TOOL_TEXTS.deleted(id) });
		},
	};

	return [getTool, saveTool, updateTool, deleteTool];
}
