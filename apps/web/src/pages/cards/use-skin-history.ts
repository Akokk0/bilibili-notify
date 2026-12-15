import type { CardSkinManifest as Manifest } from "@bilibili-notify/contract";
import { useCallback, useEffect, useState } from "react";

type History = { past: Manifest[]; draft: Manifest | null; future: Manifest[] };
const initial = (draft: Manifest | null, beforeWorkshop?: Manifest): History => ({
	past: beforeWorkshop ? [beforeWorkshop] : [],
	draft,
	future: [],
});

/** 历史只跟随清单，切卡种、样例和选区不写入。各次编辑共享未变动的子树。 */
export function useSkinHistory(baseline: Manifest | undefined, beforeWorkshop?: Manifest) {
	const [history, setHistory] = useState<History>(() => initial(baseline ?? null, beforeWorkshop));
	useEffect(() => {
		setHistory(initial(baseline ?? null, beforeWorkshop));
	}, [baseline, beforeWorkshop]);
	const edit = useCallback(
		(change: (draft: Manifest) => Manifest) =>
			setHistory((h) => {
				if (!h.draft) return h;
				const draft = change(h.draft);
				if (draft === h.draft) return h;
				return { past: [...h.past.slice(-39), h.draft], draft, future: [] };
			}),
		[],
	);
	const undo = useCallback(
		() =>
			setHistory((h) => {
				const draft = h.past.at(-1);
				return draft && h.draft
					? { draft, past: h.past.slice(0, -1), future: [h.draft, ...h.future] }
					: h;
			}),
		[],
	);
	const redo = useCallback(
		() =>
			setHistory((h) => {
				const [draft, ...future] = h.future;
				return draft && h.draft ? { draft, past: [...h.past, h.draft], future } : h;
			}),
		[],
	);
	useEffect(() => {
		const keydown = (e: KeyboardEvent) => {
			if (
				e.defaultPrevented ||
				e.isComposing ||
				e.altKey ||
				!(e.ctrlKey || e.metaKey) ||
				e.key.toLowerCase() !== "z"
			)
				return;
			// 缩进、插入字段和 AI 编辑不会进入原生撤销栈。源码区统一走草稿历史。
			if (
				e.target instanceof Element &&
				e.target.closest("input,textarea:not([data-source-editor]),[contenteditable]")
			)
				return;
			e.preventDefault();
			if (e.shiftKey) redo();
			else undo();
		};
		window.addEventListener("keydown", keydown);
		return () => window.removeEventListener("keydown", keydown);
	}, [undo, redo]);
	return {
		draft: history.draft,
		edit,
		undo,
		redo,
		canUndo: history.past.length > 0,
		undoWorkshop: beforeWorkshop !== undefined && history.past.at(-1) === beforeWorkshop,
		canRedo: history.future.length > 0,
	};
}
