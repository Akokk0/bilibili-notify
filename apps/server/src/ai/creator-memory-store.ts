import { createHash, randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type {
	CreatorMemoryItemView,
	CreatorMemoryOrigin,
	CreatorRecentCommentView,
} from "@bilibili-notify/contract";
import {
	AI_MEMORY_ITEM_MAX_CHARS,
	AI_MEMORY_MAX_ITEMS,
	AI_RECENT_COMMENTS_MAX,
	createSerialQueue,
	fail,
	type Identity,
	type Logger,
	ok,
	type Result,
} from "@bilibili-notify/internal";
import { atomicWriteJson } from "@bilibili-notify/storage";
import { z } from "zod";
import { logText, t } from "../i18n/index.js";
import { dataPath } from "../runtime/roots.js";

const CREATOR_MEMORY_DIR = ["ai", "memory"] as const;
const MAX_SUPPRESSED = 100;
const POST_SUMMARY_MAX_CHARS = 240;
const RECENT_COMMENT_MAX_CHARS = 500;

export interface StoredCreatorMemoryItem extends CreatorMemoryItemView {
	/** 用户手动纠正或明确修改过的条目，后续自动整理不再覆盖它。 */
	lockedByUser?: boolean;
}

export interface CreatorMemoryState {
	identity: Identity;
	memories: StoredCreatorMemoryItem[];
	recentComments: CreatorRecentCommentView[];
	updatedAt?: string;
}

const StoredItemSchema = z.object({
	id: z.string(),
	content: z.string(),
	source: z.enum(["chat", "manual"]),
	createdAt: z.string(),
	updatedAt: z.string(),
	lockedByUser: z.boolean().optional(),
});

const RecentCommentSchema = z.object({
	postId: z.string(),
	postSummary: z.string(),
	comment: z.string(),
	url: z.string(),
	createdAt: z.string(),
});

const CreatorMemoryFileSchema = z.object({
	version: z.literal(1),
	identity: z.object({
		sourceKey: z.string(),
		externalId: z.string(),
	}),
	memories: z.array(StoredItemSchema).default([]),
	suppressed: z.array(z.string()).default([]),
	recentComments: z.array(RecentCommentSchema).default([]),
	updatedAt: z.string().optional(),
});

type CreatorMemoryFile = z.infer<typeof CreatorMemoryFileSchema>;

export interface CreatorMemoryStore {
	listIdentities(): Promise<Identity[]>;
	get(identity: Identity): Promise<CreatorMemoryState>;
	addMemory(
		identity: Identity,
		input: { content: string; source: CreatorMemoryOrigin; allowSuppressed: boolean },
	): Promise<Result<{ item: StoredCreatorMemoryItem; deduplicated: boolean }>>;
	updateMemory(
		identity: Identity,
		id: string,
		input: { content: string; byUser: boolean },
	): Promise<Result<{ item: StoredCreatorMemoryItem; previousContent: string }>>;
	deleteMemory(
		identity: Identity,
		id: string,
	): Promise<Result<{ deleted: StoredCreatorMemoryItem }>>;
	recordComment(
		identity: Identity,
		input: { postId: string; postSummary: string; comment: string; url: string },
	): Promise<void>;
	deleteComment(identity: Identity, postId: string): Promise<Result>;
	clearComments(identity: Identity): Promise<void>;
	close(): Promise<void>;
}

function normalizeMemoryKey(text: string): string {
	return text.trim().replace(/\s+/g, " ").toLowerCase();
}

function creatorHashKey(identity: Identity): string {
	return createHash("sha256")
		.update(`${identity.sourceKey}\0${identity.externalId}`)
		.digest("hex")
		.slice(0, 32);
}

function clipText(text: string, max: number): string {
	const trimmed = text.trim();
	return trimmed.length > max ? `${trimmed.slice(0, max - 1)}…` : trimmed;
}

function pushSuppressed(suppressed: string[], normalized: string): string[] {
	if (!normalized) return suppressed;
	const deduped = suppressed.filter((item) => item !== normalized);
	deduped.unshift(normalized);
	return deduped.slice(0, MAX_SUPPRESSED);
}

export function createCreatorMemoryStore(opts: {
	dataRoot: string;
	logger: Logger;
	now?: () => Date;
}): CreatorMemoryStore {
	const { dataRoot, logger } = opts;
	const now = opts.now ?? (() => new Date());
	const dir = dataPath(dataRoot, ...CREATOR_MEMORY_DIR);
	const writes = createSerialQueue();

	const fileOf = (identity: Identity): string => join(dir, `${creatorHashKey(identity)}.json`);
	const queueKey = (identity: Identity): string => creatorHashKey(identity);

	const emptyFile = (identity: Identity): CreatorMemoryFile => ({
		version: 1,
		identity: { sourceKey: identity.sourceKey, externalId: identity.externalId },
		memories: [],
		suppressed: [],
		recentComments: [],
	});

	async function readFileRecord(
		filePath: string,
		fallbackIdentity?: Identity,
	): Promise<CreatorMemoryFile | null> {
		let raw: string;
		try {
			raw = await readFile(filePath, "utf8");
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
			logger.warn(logText("log.memory.readFailed"), { path: filePath }, err);
			return fallbackIdentity ? emptyFile(fallbackIdentity) : null;
		}
		try {
			const parsed = CreatorMemoryFileSchema.safeParse(JSON.parse(raw));
			if (!parsed.success) {
				logger.warn(logText("log.memory.corruptFile"), { path: filePath });
				return null;
			}
			return parsed.data;
		} catch (err) {
			logger.warn(logText("log.memory.corruptFile"), { path: filePath }, err);
			return null;
		}
	}

	async function readForWrite(identity: Identity): Promise<CreatorMemoryFile> {
		return (await readFileRecord(fileOf(identity), identity)) ?? emptyFile(identity);
	}

	async function writeRecord(identity: Identity, record: CreatorMemoryFile): Promise<void> {
		const next: CreatorMemoryFile = { ...record, updatedAt: now().toISOString() };
		await atomicWriteJson(fileOf(identity), next);
	}

	return {
		async listIdentities() {
			let entries: string[];
			try {
				entries = await readdir(dir);
			} catch {
				return [];
			}
			const identities: Identity[] = [];
			for (const name of entries) {
				if (!name.endsWith(".json")) continue;
				const rec = await readFileRecord(join(dir, name));
				if (!rec) continue;
				if (rec.memories.length > 0 || rec.recentComments.length > 0) {
					identities.push(rec.identity);
				}
			}
			return identities;
		},

		async get(identity) {
			const rec = await readFileRecord(fileOf(identity), identity);
			if (!rec) {
				return { identity, memories: [], recentComments: [] };
			}
			return {
				identity: rec.identity,
				memories: rec.memories,
				recentComments: rec.recentComments,
				...(rec.updatedAt ? { updatedAt: rec.updatedAt } : {}),
			};
		},

		addMemory(identity, input) {
			const trimmed = input.content.trim();
			if (!trimmed) return Promise.resolve(fail("invalid", t("memory.emptyContent")));
			if (trimmed.length > AI_MEMORY_ITEM_MAX_CHARS) {
				return Promise.resolve(
					fail("invalid", t("memory.tooLong", { max: AI_MEMORY_ITEM_MAX_CHARS })),
				);
			}
			const norm = normalizeMemoryKey(trimmed);
			return writes.run(queueKey(identity), async () => {
				const rec = await readForWrite(identity);
				const existing = rec.memories.find((m) => normalizeMemoryKey(m.content) === norm);
				if (existing) {
					return ok({ item: existing, deduplicated: true });
				}
				if (!input.allowSuppressed && rec.suppressed.includes(norm)) {
					return fail("conflict", t("memory.suppressed"));
				}
				if (rec.memories.length >= AI_MEMORY_MAX_ITEMS) {
					return fail("conflict", t("memory.limitReached", { max: AI_MEMORY_MAX_ITEMS }));
				}
				const ts = now().toISOString();
				const item: StoredCreatorMemoryItem = {
					id: randomUUID(),
					content: trimmed,
					source: input.source,
					createdAt: ts,
					updatedAt: ts,
					...(input.allowSuppressed ? { lockedByUser: true } : {}),
				};
				const suppressed = input.allowSuppressed
					? rec.suppressed.filter((entry) => entry !== norm)
					: rec.suppressed;
				await writeRecord(identity, {
					...rec,
					memories: [item, ...rec.memories],
					suppressed,
				});
				return ok({ item, deduplicated: false });
			});
		},

		updateMemory(identity, id, input) {
			const trimmed = input.content.trim();
			if (!trimmed) return Promise.resolve(fail("invalid", t("memory.emptyContent")));
			if (trimmed.length > AI_MEMORY_ITEM_MAX_CHARS) {
				return Promise.resolve(
					fail("invalid", t("memory.tooLong", { max: AI_MEMORY_ITEM_MAX_CHARS })),
				);
			}
			const nextNorm = normalizeMemoryKey(trimmed);
			return writes.run(queueKey(identity), async () => {
				const rec = await readForWrite(identity);
				const idx = rec.memories.findIndex((m) => m.id === id);
				if (idx < 0) return fail("not_found", t("memory.notFound"));
				const target = rec.memories[idx] as StoredCreatorMemoryItem;
				if (!input.byUser && target.lockedByUser) {
					return fail("conflict", t("memory.locked"));
				}
				const previousContent = target.content;
				const prevNorm = normalizeMemoryKey(previousContent);
				const ts = now().toISOString();
				const updated: StoredCreatorMemoryItem = {
					...target,
					content: trimmed,
					updatedAt: ts,
					...(input.byUser ? { lockedByUser: true } : {}),
				};
				const nextMemories = rec.memories.map((m, i) => (i === idx ? updated : m));
				let suppressed = rec.suppressed;
				if (input.byUser && prevNorm !== nextNorm) {
					suppressed = pushSuppressed(suppressed, prevNorm).filter((entry) => entry !== nextNorm);
				}
				await writeRecord(identity, { ...rec, memories: nextMemories, suppressed });
				return ok({ item: updated, previousContent });
			});
		},

		deleteMemory(identity, id) {
			return writes.run(queueKey(identity), async () => {
				const rec = await readForWrite(identity);
				const target = rec.memories.find((m) => m.id === id);
				if (!target) return fail("not_found", t("memory.notFound"));
				const suppressed = pushSuppressed(rec.suppressed, normalizeMemoryKey(target.content));
				await writeRecord(identity, {
					...rec,
					memories: rec.memories.filter((m) => m.id !== id),
					suppressed,
				});
				return ok({ deleted: target });
			});
		},

		recordComment(identity, input) {
			return writes.run(queueKey(identity), async () => {
				const rec = await readForWrite(identity);
				const entry: CreatorRecentCommentView = {
					postId: input.postId,
					postSummary: clipText(input.postSummary, POST_SUMMARY_MAX_CHARS),
					comment: clipText(input.comment, RECENT_COMMENT_MAX_CHARS),
					url: input.url,
					createdAt: now().toISOString(),
				};
				const rest = rec.recentComments.filter((c) => c.postId !== input.postId);
				await writeRecord(identity, {
					...rec,
					recentComments: [entry, ...rest].slice(0, AI_RECENT_COMMENTS_MAX),
				});
			});
		},

		deleteComment(identity, postId) {
			return writes.run(queueKey(identity), async () => {
				const rec = await readForWrite(identity);
				const existed = rec.recentComments.some((c) => c.postId === postId);
				if (!existed) return fail("not_found", t("memory.commentNotFound"));
				await writeRecord(identity, {
					...rec,
					recentComments: rec.recentComments.filter((c) => c.postId !== postId),
				});
				return ok();
			});
		},

		clearComments(identity) {
			return writes.run(queueKey(identity), async () => {
				const rec = await readForWrite(identity);
				if (rec.recentComments.length === 0) return;
				await writeRecord(identity, { ...rec, recentComments: [] });
			});
		},

		close() {
			return writes.close();
		},
	};
}
