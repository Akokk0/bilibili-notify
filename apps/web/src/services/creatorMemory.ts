import type {
	CreatorMemoryDetailResponse,
	CreatorMemoryItemResponse,
	CreatorMemoryListResponse,
} from "@bilibili-notify/contract";
import type { Identity } from "@bilibili-notify/internal";
import { api } from "./api";

export const CREATOR_MEMORIES_KEY = ["ai-memories"] as const;

function creatorPath(identity: Identity): string {
	return `/api/ai/memories/${encodeURIComponent(identity.sourceKey)}/${encodeURIComponent(identity.externalId)}`;
}

export const listCreatorMemories = () => api.get<CreatorMemoryListResponse>("/api/ai/memories");

export const getCreatorMemory = (identity: Identity) =>
	api.get<CreatorMemoryDetailResponse>(creatorPath(identity));

export const addCreatorMemoryItem = (identity: Identity, content: string) =>
	api.post<CreatorMemoryItemResponse>(`${creatorPath(identity)}/items`, { content });

export const updateCreatorMemoryItem = (identity: Identity, itemId: string, content: string) =>
	api.patch<CreatorMemoryItemResponse>(
		`${creatorPath(identity)}/items/${encodeURIComponent(itemId)}`,
		{ content },
	);

export const deleteCreatorMemoryItem = (identity: Identity, itemId: string) =>
	api.delete<{ ok: boolean }>(`${creatorPath(identity)}/items/${encodeURIComponent(itemId)}`);

export const deleteCreatorRecentComment = (identity: Identity, postId: string) =>
	api.delete<{ ok: boolean }>(`${creatorPath(identity)}/comments/${encodeURIComponent(postId)}`);

export const clearCreatorRecentComments = (identity: Identity) =>
	api.delete<{ ok: boolean }>(`${creatorPath(identity)}/comments`);
