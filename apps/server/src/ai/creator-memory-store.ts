import { createHash, randomUUID } from "node:crypto";
import { readdir, readFile, rm } from "node:fs/promises";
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
const GROUP_MEMORY_DIR = "groups";
const SAFE_GROUP_STEM_RE = /^[a-zA-Z0-9_-]{1,128}$/;
export const GROUP_MEMORY_SOURCE_KEY = "__group";
const LIST_IDENTITIES_BATCH_SIZE = 16;
const POST_SUMMARY_MAX_CHARS = 240;
const RECENT_COMMENT_MAX_CHARS = 500;

export function groupMemoryIdentity(subscriptionGroupId: string): Identity {
	return { sourceKey: GROUP_MEMORY_SOURCE_KEY, externalId: subscriptionGroupId };
}

export function parseGroupMemoryIdentity(identity: Identity): string | undefined {
	if (identity.sourceKey !== GROUP_MEMORY_SOURCE_KEY) return undefined;
	const trimmed = identity.externalId.trim();
	return trimmed ? trimmed : undefined;
}

export interface CreatorMemoryState {
	identity: Identity;
	memories: CreatorMemoryItemView[];
	recentComments: CreatorRecentCommentView[];
	updatedAt?: string;
}

const StoredItemSchema = z.object({
	id: z.string(),
	content: z.string(),
	source: z.enum(["chat", "comment", "manual"]),
	createdAt: z.string(),
	updatedAt: z.string(),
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
	mergedInto: z.string().optional(),
	identity: z.object({
		sourceKey: z.string(),
		externalId: z.string(),
	}),
	memories: z.array(StoredItemSchema).default([]),
	recentComments: z.array(RecentCommentSchema).default([]),
	updatedAt: z.string().optional(),
});

type CreatorMemoryFile = z.infer<typeof CreatorMemoryFileSchema>;

export interface CreatorMemoryStore {
	listIdentities(): Promise<Identity[]>;
	get(identity: Identity): Promise<CreatorMemoryState>;
	addMemory(
		identity: Identity,
		input: { content: string; source: CreatorMemoryOrigin },
	): Promise<Result<{ item: CreatorMemoryItemView; deduplicated: boolean }>>;
	updateMemory(
		identity: Identity,
		id: string,
		input: { content: string },
	): Promise<Result<{ item: CreatorMemoryItemView; previousContent: string }>>;
	deleteMemory(identity: Identity, id: string): Promise<Result<{ deleted: CreatorMemoryItemView }>>;
	recordComment(
		identity: Identity,
		input: { postId: string; postSummary: string; comment: string; url: string },
	): Promise<void>;
	deleteComment(identity: Identity, postId: string): Promise<Result>;
	clearComments(identity: Identity): Promise<void>;
	mergeIntoGroup(subscriptionGroupId: string, sourceIdentities: readonly Identity[]): Promise<void>;
	copyGroupToMembers(
		subscriptionGroupId: string,
		targetIdentities: readonly Identity[],
		opts?: { removeGroupFile?: boolean },
	): Promise<void>;
	close(): Promise<void>;
}

function mergeMemoryItems(
	sources: readonly (readonly CreatorMemoryItemView[])[],
): CreatorMemoryItemView[] {
	const tagged: Array<{ item: CreatorMemoryItemView; sourceIndex: number }> = [];
	sources.forEach((items, sourceIndex) => {
		for (const item of items) tagged.push({ item, sourceIndex });
	});
	tagged.sort((a, b) => {
		const byTime = b.item.updatedAt.localeCompare(a.item.updatedAt);
		return byTime !== 0 ? byTime : a.sourceIndex - b.sourceIndex;
	});
	const seenContent = new Set<string>();
	const seenIds = new Set<string>();
	const out: CreatorMemoryItemView[] = [];
	for (const { item } of tagged) {
		const key = normalizeMemoryKey(item.content);
		if (seenContent.has(key)) continue;
		seenContent.add(key);
		const id = seenIds.has(item.id) ? randomUUID() : item.id;
		seenIds.add(id);
		out.push(id === item.id ? item : { ...item, id });
		if (out.length >= AI_MEMORY_MAX_ITEMS) break;
	}
	return out;
}

function mergeRecentComments(
	sources: readonly (readonly CreatorRecentCommentView[])[],
): CreatorRecentCommentView[] {
	const tagged: Array<{ item: CreatorRecentCommentView; sourceIndex: number }> = [];
	sources.forEach((items, sourceIndex) => {
		for (const item of items) tagged.push({ item, sourceIndex });
	});
	tagged.sort((a, b) => {
		const byTime = b.item.createdAt.localeCompare(a.item.createdAt);
		return byTime !== 0 ? byTime : a.sourceIndex - b.sourceIndex;
	});
	const seenPosts = new Set<string>();
	const out: CreatorRecentCommentView[] = [];
	for (const { item } of tagged) {
		if (seenPosts.has(item.postId)) continue;
		seenPosts.add(item.postId);
		out.push(item);
		if (out.length >= AI_RECENT_COMMENTS_MAX) break;
	}
	return out;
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

export function createCreatorMemoryStore(opts: {
	dataRoot: string;
	logger: Logger;
	now?: () => Date;
}): CreatorMemoryStore {
	const { dataRoot, logger } = opts;
	const now = opts.now ?? (() => new Date());
	const dir = dataPath(dataRoot, ...CREATOR_MEMORY_DIR);
	const writes = createSerialQueue();

	const fileOf = (identity: Identity): string => {
		const subscriptionGroupId = parseGroupMemoryIdentity(identity);
		if (subscriptionGroupId) {
			const stem = SAFE_GROUP_STEM_RE.test(subscriptionGroupId)
				? subscriptionGroupId
				: creatorHashKey(identity);
			return join(dir, GROUP_MEMORY_DIR, `${stem}.json`);
		}
		return join(dir, `${creatorHashKey(identity)}.json`);
	};
	const queueKey = (identity: Identity): string => {
		const subscriptionGroupId = parseGroupMemoryIdentity(identity);
		return subscriptionGroupId ? `group:${subscriptionGroupId}` : creatorHashKey(identity);
	};

	const emptyFile = (identity: Identity): CreatorMemoryFile => ({
		version: 1,
		identity: { sourceKey: identity.sourceKey, externalId: identity.externalId },
		memories: [],
		recentComments: [],
	});

	async function readFileRecord(
		filePath: string,
		mode: "lenient" | "strict" = "lenient",
	): Promise<CreatorMemoryFile | null> {
		let raw: string;
		try {
			raw = await readFile(filePath, "utf8");
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
			if (mode === "strict") throw err;
			logger.warn(logText("log.memory.readFailed"), { path: filePath }, err);
			return null;
		}
		try {
			return CreatorMemoryFileSchema.parse(JSON.parse(raw));
		} catch (err) {
			if (mode === "strict") throw err;
			logger.warn(logText("log.memory.corruptFile"), { path: filePath }, err);
			return null;
		}
	}

	async function readForWrite(identity: Identity): Promise<CreatorMemoryFile> {
		return (await readFileRecord(fileOf(identity))) ?? emptyFile(identity);
	}

	async function writeRecord(identity: Identity, record: CreatorMemoryFile): Promise<void> {
		const next: CreatorMemoryFile = { ...record, updatedAt: now().toISOString() };
		await atomicWriteJson(fileOf(identity), next);
	}

	return {
		async listIdentities() {
			let filenames: string[];
			try {
				filenames = (await readdir(dir)).filter((name) => name.endsWith(".json")).sort();
			} catch {
				return [];
			}
			const identities: Identity[] = [];
			for (let offset = 0; offset < filenames.length; offset += LIST_IDENTITIES_BATCH_SIZE) {
				const batch = filenames.slice(offset, offset + LIST_IDENTITIES_BATCH_SIZE);
				const records = await Promise.all(batch.map((name) => readFileRecord(join(dir, name))));
				for (const rec of records) {
					if (rec && (rec.memories.length > 0 || rec.recentComments.length > 0)) {
						identities.push(rec.identity);
					}
				}
			}
			return identities;
		},

		async get(identity) {
			const rec = await readFileRecord(fileOf(identity));
			if (!rec) {
				return { identity, memories: [], recentComments: [] };
			}
			return {
				identity: rec.identity,
				memories: rec.memories,
				recentComments: rec.recentComments.slice(0, AI_RECENT_COMMENTS_MAX),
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
				if (rec.memories.length >= AI_MEMORY_MAX_ITEMS) {
					return fail("conflict", t("memory.limitReached", { max: AI_MEMORY_MAX_ITEMS }));
				}
				const ts = now().toISOString();
				const item: CreatorMemoryItemView = {
					id: randomUUID(),
					content: trimmed,
					source: input.source,
					createdAt: ts,
					updatedAt: ts,
				};
				await writeRecord(identity, {
					...rec,
					memories: [item, ...rec.memories],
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
			return writes.run(queueKey(identity), async () => {
				const rec = await readForWrite(identity);
				const idx = rec.memories.findIndex((m) => m.id === id);
				if (idx < 0) return fail("not_found", t("memory.notFound"));
				const target = rec.memories[idx] as CreatorMemoryItemView;
				const previousContent = target.content;
				const ts = now().toISOString();
				const updated: CreatorMemoryItemView = {
					...target,
					content: trimmed,
					updatedAt: ts,
				};
				const nextMemories = rec.memories.map((m, i) => (i === idx ? updated : m));
				await writeRecord(identity, { ...rec, memories: nextMemories });
				return ok({ item: updated, previousContent });
			});
		},

		deleteMemory(identity, id) {
			return writes.run(queueKey(identity), async () => {
				const rec = await readForWrite(identity);
				const target = rec.memories.find((m) => m.id === id);
				if (!target) return fail("not_found", t("memory.notFound"));
				await writeRecord(identity, {
					...rec,
					memories: rec.memories.filter((m) => m.id !== id),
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

		async mergeIntoGroup(subscriptionGroupId, sourceIdentities) {
			if (sourceIdentities.length === 0) return;
			const target = groupMemoryIdentity(subscriptionGroupId);
			await writes.run([queueKey(target), ...sourceIdentities.map(queueKey)], async () => {
				const existing = await readFileRecord(fileOf(target), "strict");
				const sources = [];
				for (const identity of sourceIdentities) {
					const record = await readFileRecord(fileOf(identity), "strict");
					if (!record || (existing && record.mergedInto === subscriptionGroupId)) continue;
					if (record.memories.length || record.recentComments.length)
						sources.push({ identity, record });
				}
				if (sources.length === 0) return;
				const memories = mergeMemoryItems([
					existing?.memories ?? [],
					...sources.map(({ record }) => record.memories),
				]);
				const recentComments = mergeRecentComments([
					existing?.recentComments ?? [],
					...sources.map(({ record }) => record.recentComments),
				]);
				// 先落盘共享本，再移走已并入的个人条目。重启时重复执行仍可按内容和作品去重。
				await writeRecord(target, { ...(existing ?? emptyFile(target)), memories, recentComments });
				const shared = new Set(memories.map((item) => normalizeMemoryKey(item.content)));
				const posts = new Set(recentComments.map((item) => item.postId));
				for (const { identity, record } of sources) {
					const remaining = record.memories.filter(
						(item) => !shared.has(normalizeMemoryKey(item.content)),
					);
					const comments = record.recentComments.filter((item) => !posts.has(item.postId));
					if (!remaining.length && !comments.length) {
						await rm(fileOf(identity), { force: true });
						continue;
					}
					// 超出共享上限的条目留给本人，不能因为重启填补刚刚清空的位置。
					await writeRecord(identity, {
						...record,
						mergedInto: subscriptionGroupId,
						memories: remaining,
						recentComments: comments,
					});
				}
			});
		},

		async copyGroupToMembers(subscriptionGroupId, targetIdentities, copyOpts) {
			const target = groupMemoryIdentity(subscriptionGroupId);
			await writes.run([queueKey(target), ...targetIdentities.map(queueKey)], async () => {
				const group = await readFileRecord(fileOf(target), "strict");
				if (!group) return;
				for (const identity of targetIdentities) {
					const current = (await readFileRecord(fileOf(identity), "strict")) ?? emptyFile(identity);
					if (!group.memories.length && !group.recentComments.length && !current.mergedInto)
						continue;
					await writeRecord(identity, {
						...current,
						mergedInto: undefined,
						memories: mergeMemoryItems([group.memories, current.memories]),
						recentComments: mergeRecentComments([group.recentComments, current.recentComments]),
					});
				}
				if (copyOpts?.removeGroupFile) await rm(fileOf(target), { force: true });
			});
		},

		close() {
			return writes.close();
		},
	};
}
