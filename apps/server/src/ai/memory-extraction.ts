import type { CommentaryProvider, CreatorMemoryOperation } from "@bilibili-notify/ai";
import {
	AI_RECENT_COMMENTS_PROMPT_LIMIT,
	createSerialQueue,
	type Identity,
	type Logger,
} from "@bilibili-notify/internal";
import { logText } from "../i18n/index.js";
import type { CreatorMemoryStore } from "./creator-memory-store.js";

const ACTION_RANK: Record<CreatorMemoryOperation["action"], number> = {
	delete: 0,
	update: 1,
	add: 2,
};

export interface ScheduleMemoryExtractionInput {
	creatorName: string;
	model?: string;
}

export interface CreatorMemoryExtractor {
	schedule(identity: Identity, input: ScheduleMemoryExtractionInput): void;
	drain(): Promise<void>;
	close(): Promise<void>;
}

export function createCreatorMemoryExtractor(opts: {
	ai: () => CommentaryProvider | undefined;
	memoryStore: CreatorMemoryStore;
	logger: Logger;
}): CreatorMemoryExtractor {
	const queue = createSerialQueue();
	const controllers = new Set<AbortController>();
	const inFlight = new Set<Promise<void>>();
	let closed = false;

	const queueKey = (identity: Identity): string => `${identity.sourceKey}\0${identity.externalId}`;

	return {
		schedule(identity, input) {
			if (closed) return;
			const provider = opts.ai();
			if (!provider?.extractCreatorMemory) return;

			const task = queue
				.run(queueKey(identity), async () => {
					if (closed) return;
					const currentProvider = opts.ai();
					if (!currentProvider?.extractCreatorMemory) return;

					const controller = new AbortController();
					controllers.add(controller);
					try {
						const state = await opts.memoryStore.get(identity);
						if (controller.signal.aborted) return;

						const activeWindow = state.recentComments
							.slice(0, AI_RECENT_COMMENTS_PROMPT_LIMIT)
							.map((c) => ({
								postSummary: c.postSummary,
								comment: c.comment,
								createdAt: c.createdAt,
							}));
						const rolledOff = state.recentComments
							.slice(AI_RECENT_COMMENTS_PROMPT_LIMIT)
							.filter((c) => !c.memoryExtracted)
							.reverse();
						if (rolledOff.length === 0) return;

						const ops = await currentProvider.extractCreatorMemory({
							creatorName: input.creatorName,
							existingMemories: state.memories.map((m) => ({
								id: m.id,
								content: m.content,
							})),
							rolledOffComments: rolledOff.map((c) => ({
								postSummary: c.postSummary,
								comment: c.comment,
								createdAt: c.createdAt,
							})),
							activeWindowComments: activeWindow,
							...(input.model ? { model: input.model } : {}),
							signal: controller.signal,
						});
						if (controller.signal.aborted) return;

						// 先删后改再增，确保满容（50 条）时同一批腾出的槽位能立刻容纳新条目。
						const orderedOps = [...ops].sort(
							(a, b) => ACTION_RANK[a.action] - ACTION_RANK[b.action],
						);
						let applied = 0;
						for (const op of orderedOps) {
							if (op.action === "add") {
								const res = await opts.memoryStore.addMemory(identity, {
									content: op.content,
									source: "comment",
								});
								if (res.ok && !res.deduplicated) applied += 1;
							} else if (op.action === "update") {
								const res = await opts.memoryStore.updateMemory(identity, op.id, {
									content: op.content,
								});
								if (res.ok) applied += 1;
							} else if (op.action === "delete") {
								const res = await opts.memoryStore.deleteMemory(identity, op.id);
								if (res.ok) applied += 1;
							}
						}
						await opts.memoryStore.markCommentsExtracted(
							identity,
							rolledOff.map((c) => c.postId),
						);
						if (applied > 0) {
							opts.logger.debug(logText("log.posts.memoryExtracted"), {
								event: "post.memory_extracted",
								sourceKey: identity.sourceKey,
								externalId: identity.externalId,
								compacted: rolledOff.length,
								applied,
							});
						}
					} catch (err) {
						if (!closed) {
							opts.logger.warn(
								logText("log.posts.memoryExtractFailed"),
								{
									event: "post.memory_extract_failed",
									sourceKey: identity.sourceKey,
									externalId: identity.externalId,
								},
								err,
							);
						}
					} finally {
						controllers.delete(controller);
					}
				})
				.catch(() => {
					// SerialQueueClosedError during shutdown is expected; ignore.
				});

			inFlight.add(task);
			void task.finally(() => inFlight.delete(task));
		},

		async drain() {
			await Promise.allSettled([...inFlight]);
		},

		async close() {
			closed = true;
			for (const controller of controllers) {
				controller.abort();
			}
			await Promise.allSettled([...inFlight]);
			await queue.close();
		},
	};
}
