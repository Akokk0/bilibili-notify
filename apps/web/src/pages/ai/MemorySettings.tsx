import type { CreatorMemorySummaryView } from "@bilibili-notify/contract";
import {
	AI_MEMORY_ITEM_MAX_CHARS,
	AI_RECENT_COMMENTS_MAX,
	AI_RECENT_COMMENTS_PROMPT_LIMIT,
} from "@bilibili-notify/internal/ai";
import {
	Avatar,
	Btn,
	EmptyNote,
	ErrorNote,
	GlassBox,
	HintNote,
	Icon,
	LoadingBlock,
	Pill,
	SectionNav,
	TInput,
} from "@bilibili-notify/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { AI_PURPLE } from "../../config/colors";
import { useT } from "../../i18n";
import {
	addCreatorMemoryItem,
	CREATOR_MEMORIES_KEY,
	clearCreatorRecentComments,
	deleteCreatorMemoryItem,
	deleteCreatorRecentComment,
	getCreatorMemory,
	listCreatorMemories,
	updateCreatorMemoryItem,
} from "../../services/creatorMemory";
import { identityColor } from "../../types/domain";
import { profileAvatarUrl } from "../../utils/creator-display";

function creatorKey(identity: { sourceKey: string; externalId: string }): string {
	return `${identity.sourceKey}\0${identity.externalId}`;
}

export function MemorySettings() {
	const tx = useT();
	const qc = useQueryClient();
	const [selectedKey, setSelectedKey] = useState<string | null>(null);
	const [draftMemory, setDraftMemory] = useState("");
	const [editingId, setEditingId] = useState<string | null>(null);
	const [editingText, setEditingText] = useState("");
	const [mutationError, setMutationError] = useState<string | null>(null);

	const listQuery = useQuery({
		queryKey: CREATOR_MEMORIES_KEY,
		queryFn: listCreatorMemories,
	});

	const creators = useMemo(() => listQuery.data?.creators ?? [], [listQuery.data?.creators]);
	const selectedSummary: CreatorMemorySummaryView | undefined = useMemo(
		() => creators.find((c) => creatorKey(c.identity) === selectedKey) ?? creators[0],
		[creators, selectedKey],
	);

	const selectedIdentity = selectedSummary?.identity;

	const detailQuery = useQuery({
		queryKey: [
			...CREATOR_MEMORIES_KEY,
			selectedIdentity?.sourceKey ?? "",
			selectedIdentity?.externalId ?? "",
		],
		queryFn: () => {
			if (!selectedIdentity) throw new Error("No creator selected");
			return getCreatorMemory(selectedIdentity);
		},
		enabled: Boolean(selectedIdentity),
	});

	function selectCreator(nextKey: string): void {
		setSelectedKey(nextKey);
		setEditingId(null);
		setEditingText("");
		setMutationError(null);
	}

	const invalidate = () => {
		void qc.invalidateQueries({ queryKey: CREATOR_MEMORIES_KEY });
	};

	const addMut = useMutation({
		mutationFn: async () => {
			if (!selectedSummary) return;
			const trimmed = draftMemory.trim();
			if (!trimmed) return;
			return addCreatorMemoryItem(selectedSummary.identity, trimmed);
		},
		onSuccess: () => {
			setDraftMemory("");
			setMutationError(null);
			invalidate();
		},
		onError: (err: Error) => setMutationError(err.message),
	});

	const updateMut = useMutation({
		mutationFn: async ({ id, content }: { id: string; content: string }) => {
			if (!selectedSummary) return;
			return updateCreatorMemoryItem(selectedSummary.identity, id, content.trim());
		},
		onSuccess: () => {
			setEditingId(null);
			setEditingText("");
			setMutationError(null);
			invalidate();
		},
		onError: (err: Error) => setMutationError(err.message),
	});

	const deleteItemMut = useMutation({
		mutationFn: async (id: string) => {
			if (!selectedSummary) return;
			return deleteCreatorMemoryItem(selectedSummary.identity, id);
		},
		onSuccess: () => {
			setMutationError(null);
			invalidate();
		},
		onError: (err: Error) => setMutationError(err.message),
	});

	const deleteCommentMut = useMutation({
		mutationFn: async (postId: string) => {
			if (!selectedSummary) return;
			return deleteCreatorRecentComment(selectedSummary.identity, postId);
		},
		onSuccess: () => {
			setMutationError(null);
			invalidate();
		},
		onError: (err: Error) => setMutationError(err.message),
	});

	const clearCommentsMut = useMutation({
		mutationFn: async () => {
			if (!selectedSummary) return;
			return clearCreatorRecentComments(selectedSummary.identity);
		},
		onSuccess: () => {
			setMutationError(null);
			invalidate();
		},
		onError: (err: Error) => setMutationError(err.message),
	});

	const detail = detailQuery.data?.creator;

	if (listQuery.isLoading) {
		return <LoadingBlock label={tx("shell.loadingPage")} />;
	}
	if (creators.length === 0) {
		return <EmptyNote>{tx("aiSettings.page.memory.emptyCreators")}</EmptyNote>;
	}

	return (
		<div className="grid gap-4 xl:grid-bn-rail">
			<SectionNav
				heading={tx("aiSettings.page.memory.railTitle")}
				items={creators.map((c) => {
					const count = c.memoryCount + c.recentCommentCount;
					return {
						id: creatorKey(c.identity),
						label: c.displayName,
						desc: tx("aiSettings.page.memory.detailSubtitle", {
							platform: c.platformLabel,
							identity: c.identityLabel,
						}),
						badge: (
							<div className="flex items-center gap-1">
								{count > 0 ? (
									<Pill color="var(--color-bn-text-tertiary)" subtle size="sm">
										{count}
									</Pill>
								) : null}
								<Pill
									color={c.memoryEnabled ? AI_PURPLE : "var(--color-bn-text-tertiary)"}
									subtle
									size="sm"
								>
									{c.memoryEnabled
										? tx("aiSettings.page.memory.enabledBadge")
										: tx("aiSettings.page.memory.disabledBadge")}
								</Pill>
							</div>
						),
					};
				})}
				activeId={selectedSummary ? creatorKey(selectedSummary.identity) : null}
				onPick={selectCreator}
			/>

			{selectedSummary ? (
				<GlassBox
					title={selectedSummary.displayName}
					subtitle={tx("aiSettings.page.memory.detailSubtitle", {
						platform: selectedSummary.platformLabel,
						identity: selectedSummary.identityLabel,
					})}
					accent={AI_PURPLE}
					mark={
						<Avatar
							name={selectedSummary.displayName}
							color={identityColor(selectedSummary.identity, undefined)}
							size={36}
							url={profileAvatarUrl(selectedSummary)}
						/>
					}
					right={
						<div className="flex items-center gap-1.5">
							{!selectedSummary.subscriptionId && !selectedSummary.subscriptionGroupId ? (
								<Pill color="var(--color-bn-text-tertiary)" subtle size="sm">
									{tx("aiSettings.page.memory.orphanBadge")}
								</Pill>
							) : null}
							<Pill
								color={selectedSummary.memoryEnabled ? AI_PURPLE : "var(--color-bn-text-tertiary)"}
								subtle
								size="sm"
							>
								{selectedSummary.memoryEnabled
									? tx("aiSettings.page.memory.enabledBadge")
									: tx("aiSettings.page.memory.disabledBadge")}
							</Pill>
						</div>
					}
				>
					<div className="flex flex-col gap-4">
						{selectedSummary.prompt ? (
							<HintNote>
								{tx("aiSettings.page.memory.promptPreview", {
									prompt: selectedSummary.prompt,
								})}
							</HintNote>
						) : null}

						{mutationError ? <ErrorNote>{mutationError}</ErrorNote> : null}

						<div className="flex flex-wrap items-center gap-2">
							<div className="min-w-0 flex-1">
								<TInput
									value={draftMemory}
									onChange={(v) => setDraftMemory(v.slice(0, AI_MEMORY_ITEM_MAX_CHARS))}
									placeholder={tx("aiSettings.page.memory.addPlaceholder")}
								/>
							</div>
							<Btn
								size="sm"
								variant="primary"
								disabled={draftMemory.trim().length === 0 || addMut.isPending}
								onClick={() => addMut.mutate()}
							>
								<Icon.plus size={13} />
								{tx("aiSettings.page.memory.addButton")}
							</Btn>
						</div>

						<div>
							<div className="mb-2 text-bn-sm font-semibold text-bn-text-primary">
								{tx("aiSettings.page.memory.memoriesHeading")}
							</div>
							{detailQuery.isLoading ? (
								<LoadingBlock variant="inset" label={tx("shell.loadingPage")} />
							) : (detail?.memories.length ?? 0) === 0 ? (
								<EmptyNote size="sm">{tx("aiSettings.page.memory.emptyMemories")}</EmptyNote>
							) : (
								<div className="flex flex-col gap-2">
									{detail?.memories.map((item) => (
										<div
											key={item.id}
											className="rounded-bn-sm border border-bn-border-subtle bg-bn-surface-muted p-3"
										>
											{editingId === item.id ? (
												<div className="flex flex-wrap items-center gap-2">
													<div className="min-w-0 flex-1">
														<TInput
															value={editingText}
															onChange={(v) => setEditingText(v.slice(0, AI_MEMORY_ITEM_MAX_CHARS))}
														/>
													</div>
													<Btn
														size="sm"
														variant="primary"
														disabled={editingText.trim().length === 0 || updateMut.isPending}
														onClick={() => updateMut.mutate({ id: item.id, content: editingText })}
													>
														{tx("aiSettings.page.memory.save")}
													</Btn>
													<Btn
														size="sm"
														variant="outline"
														onClick={() => {
															setEditingId(null);
															setEditingText("");
														}}
													>
														{tx("aiSettings.page.memory.cancel")}
													</Btn>
												</div>
											) : (
												<div className="flex items-start justify-between gap-3">
													<div className="min-w-0 flex-1">
														<div className="text-bn-sm text-bn-text-primary wrap-break-word">
															{item.content}
														</div>
														<div className="mt-1.5 flex items-center gap-2 text-bn-xs text-bn-text-tertiary">
															<Pill color="var(--color-bn-text-tertiary)" subtle size="sm">
																{item.source === "manual"
																	? tx("aiSettings.page.memory.sourceManual")
																	: item.source === "comment"
																		? tx("aiSettings.page.memory.sourceComment")
																		: tx("aiSettings.page.memory.sourceChat")}
															</Pill>
															<span>{item.updatedAt.slice(0, 10)}</span>
														</div>
													</div>
													<div className="flex shrink-0 items-center gap-1">
														<Btn
															size="sm"
															variant="outline"
															onClick={() => {
																setEditingId(item.id);
																setEditingText(item.content);
															}}
														>
															<Icon.edit size={12} />
															{tx("aiSettings.page.memory.edit")}
														</Btn>
														<Btn
															size="sm"
															variant="outline"
															disabled={deleteItemMut.isPending}
															onClick={() => deleteItemMut.mutate(item.id)}
														>
															<Icon.trash size={12} />
															{tx("aiSettings.page.memory.delete")}
														</Btn>
													</div>
												</div>
											)}
										</div>
									))}
								</div>
							)}
						</div>

						<div>
							<div className="mb-2 flex items-center justify-between gap-2">
								<div className="flex flex-wrap items-baseline gap-2">
									<span className="text-bn-sm font-semibold text-bn-text-primary">
										{tx("aiSettings.page.memory.recentHeading")}
									</span>
									{(detail?.recentComments.length ?? 0) > 0 ? (
										<span className="text-bn-xs text-bn-text-tertiary">
											{tx("aiSettings.page.memory.recentWindowHint", {
												count: AI_RECENT_COMMENTS_PROMPT_LIMIT,
											})}
										</span>
									) : null}
								</div>
								{(detail?.recentComments.length ?? 0) > 0 ? (
									<Btn
										size="sm"
										variant="outline"
										disabled={clearCommentsMut.isPending}
										onClick={() => clearCommentsMut.mutate()}
									>
										<Icon.trash size={12} />
										{tx("aiSettings.page.memory.clearComments")}
									</Btn>
								) : null}
							</div>
							{detailQuery.isLoading ? null : (detail?.recentComments.length ?? 0) === 0 ? (
								<EmptyNote size="sm">{tx("aiSettings.page.memory.emptyComments")}</EmptyNote>
							) : (
								<div className="flex flex-col gap-2">
									{detail?.recentComments.slice(0, AI_RECENT_COMMENTS_MAX).map((entry, index) => {
										const archived = index >= AI_RECENT_COMMENTS_PROMPT_LIMIT;
										return (
											<div
												key={entry.postId}
												data-recent-window={archived ? "archived" : "active"}
												className={
													archived
														? "rounded-bn-sm border border-dashed border-bn-border-subtle/70 bg-bn-surface-muted/40 p-3 opacity-55 transition-opacity hover:opacity-85"
														: "rounded-bn-sm border border-bn-border-subtle bg-bn-surface-muted p-3"
												}
											>
												<div className="flex items-start justify-between gap-3">
													<div className="min-w-0 flex-1 space-y-1">
														<div className="flex flex-wrap items-center gap-1.5 text-bn-xs text-bn-text-tertiary">
															{archived ? (
																<Pill color="var(--color-bn-text-tertiary)" subtle size="sm">
																	{tx("aiSettings.page.memory.recentArchivedBadge")}
																</Pill>
															) : null}
															<span>
																{entry.createdAt.slice(0, 10)} · {entry.postSummary}
															</span>
														</div>
														<div className="text-bn-sm text-bn-text-primary wrap-break-word">
															{entry.comment}
														</div>
													</div>
													<Btn
														size="sm"
														variant="outline"
														disabled={deleteCommentMut.isPending}
														onClick={() => deleteCommentMut.mutate(entry.postId)}
													>
														<Icon.trash size={12} />
														{tx("aiSettings.page.memory.delete")}
													</Btn>
												</div>
											</div>
										);
									})}
								</div>
							)}
						</div>
					</div>
				</GlassBox>
			) : null}
		</div>
	);
}
