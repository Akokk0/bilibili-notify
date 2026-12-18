import {
	CARD_SKIN_AI_INSTRUCTION_MAX,
	CARD_SKIN_CHAT_TURNS,
	type CardKind,
	type CardSkinChatDone,
	type CardSkinChatTurn,
	type CardSkinManifest,
} from "@bilibili-notify/contract";
import {
	Btn,
	ErrorNote,
	GlassBox,
	HintNote,
	Icon,
	Spinner,
	TArea,
	WarnNote,
} from "@bilibili-notify/ui";
import { useLayoutEffect, useRef, useState } from "react";
import { useT } from "../../i18n";
import { streamCardSkinChat } from "../../services/cardSkinAi";
import { errorTextOf } from "../../services/error-text";
import type { CardSkinAiReadiness } from "./card-skin-ai";
import { mapCard } from "./skin-draft-ops";
import type { StudioEdit } from "./studio-hooks";

type Turn = CardSkinChatTurn & { id: number; changed: boolean; warnings: string[] };
type Pending = {
	instruction: string;
	reply?: string;
	retry?: boolean;
	card?: CardSkinChatDone["card"];
};

/** 对话按卡种保存在编辑页。流中的卡片只给预览，最后一次性写入撤销栈。 */
export function useStudioChat(
	id: string,
	kind: CardKind,
	draft: CardSkinManifest | null,
	edit: StudioEdit,
	readiness: CardSkinAiReadiness,
) {
	const [threads, setThreads] = useState<Partial<Record<CardKind, Turn[]>>>({});
	const turns = threads[kind] ?? [];
	const [text, setText] = useState("");
	const [error, setError] = useState("");
	const [pending, setPending] = useState<Pending>();
	const controller = useRef<AbortController | null>(null);
	const serial = useRef(0);
	const tx = useT();
	const reason = !readiness.ready
		? readiness.reason
		: !draft?.cards[kind]
			? tx("studio.chatNeedCard")
			: undefined;
	const editor = useRef({ id, kind, draft });
	useLayoutEffect(() => {
		const prev = editor.current;
		if (prev.id !== id) setThreads({});
		if (prev.id !== id || prev.kind !== kind) {
			setText("");
			setError("");
		}
		editor.current = { id, kind, draft };
		setPending(undefined);
		return () => {
			controller.current?.abort();
			controller.current = null;
		};
	}, [id, kind, draft]);
	function stop() {
		controller.current?.abort();
		controller.current = null;
		setPending(undefined);
	}
	async function submit() {
		const instruction = text.trim();
		if (
			controller.current ||
			!draft ||
			reason ||
			!instruction ||
			instruction.length > CARD_SKIN_AI_INSTRUCTION_MAX
		)
			return;
		const abort = new AbortController();
		controller.current = abort;
		setError("");
		setPending({ instruction });
		try {
			const history = turns
				.slice(-CARD_SKIN_CHAT_TURNS)
				.map(({ instruction, reply }) => ({ instruction, reply }));
			const { card, reply, warnings } = await streamCardSkinChat(
				id,
				{ mode: "chat", instruction, kind, history, manifest: draft },
				(e) => {
					if (abort.signal.aborted) return;
					if (e.event === "retry") setPending({ instruction, retry: true });
					else if (e.event === "reply")
						setPending((p) => ({ ...p, instruction, reply: e.data.text, retry: false }));
					else setPending((p) => ({ ...p, instruction, card: e.data.card, retry: false }));
				},
				abort.signal,
			);
			if (abort.signal.aborted) return;
			const turn = { id: ++serial.current, instruction, reply, warnings, changed: !!card };
			setThreads((t) => ({ ...t, [kind]: [...turns, turn] }));
			setText("");
			if (card) edit((m) => (m === draft ? mapCard(m, kind, () => card) : m));
		} catch (err) {
			if (!abort.signal.aborted) setError(errorTextOf(err));
		} finally {
			if (controller.current === abort) {
				controller.current = null;
				setPending(undefined);
			}
		}
	}
	const previewCard = pending?.card;
	return {
		text,
		setText,
		turns,
		reason,
		pending,
		error,
		stop,
		submit,
		preview: previewCard && draft ? mapCard(draft, kind, () => previewCard) : undefined,
		clear: () => {
			setThreads((t) => ({ ...t, [kind]: [] }));
			setError("");
		},
	};
}

export type StudioConversation = ReturnType<typeof useStudioChat>;

export function StudioChat({ chat }: { chat: StudioConversation }) {
	const tx = useT();
	const { text, setText, turns, reason, pending, stop, submit, error, clear } = chat;
	const log = useRef<HTMLDivElement>(null);
	useLayoutEffect(() => {
		const node = log.current;
		if (node && (turns.length || pending || error)) node.scrollTop = node.scrollHeight;
	}, [turns.length, pending, error]);
	const disabled = !!reason || !!pending;
	const tooLong = text.length > CARD_SKIN_AI_INSTRUCTION_MAX;
	return (
		<GlassBox
			title={tx("studio.chatTitle")}
			icon={<Icon.ai size={15} />}
			right={
				turns.length ? (
					<Btn size="sm" variant="ghost" disabled={!!pending} onClick={clear}>
						{tx("studio.chatClear")}
					</Btn>
				) : undefined
			}
		>
			<div className="space-y-3">
				{reason ? (
					<HintNote>{reason}</HintNote>
				) : (
					<p className="text-bn-xs text-bn-text-secondary">{tx("studio.chatInfo")}</p>
				)}
				<div
					role="log"
					ref={log}
					aria-label={tx("studio.chatTitle")}
					className="space-y-3 overflow-y-auto max-h-[42dvh] text-bn-sm leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere]"
				>
					{turns.map((turn) => (
						<div key={turn.id} className="space-y-2">
							<Question text={turn.instruction} />
							{turn.reply && <p>{turn.reply}</p>}
							{turn.changed && (
								<div className="flex items-center gap-1 text-bn-xs text-bn-text-secondary">
									<Icon.check size={13} />
									{tx("studio.chatDraft")}
								</div>
							)}
							{turn.warnings.length > 0 && <WarnNote>{turn.warnings.join("\n")}</WarnNote>}
						</div>
					))}
					{pending && (
						<>
							<Question text={pending.instruction} />
							{pending.reply && <p>{pending.reply}</p>}
							<div className="flex items-center gap-2 text-bn-text-secondary">
								<Spinner />
								{pending.retry ? tx("studio.chatRetry") : tx("studio.chatBusy")}
							</div>
						</>
					)}
					{error && <ErrorNote>{error}</ErrorNote>}
				</div>
				{!disabled && !turns.length && (
					<div className="flex flex-wrap gap-1.5">
						{[tx("studio.chatPalette"), tx("studio.chatSpacing")].map((s) => (
							<Btn key={s} size="sm" variant="outline" onClick={() => setText(s)}>
								{s}
							</Btn>
						))}
					</div>
				)}
				{/* oxlint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- 表单接收输入框冒泡的快捷键，提交按钮仍可独立操作。 */}
				<form
					className="space-y-2"
					onSubmit={(e) => {
						e.preventDefault();
						void submit();
					}}
					onKeyDown={(e) => {
						if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !e.nativeEvent.isComposing) {
							e.preventDefault();
							void submit();
						}
					}}
				>
					<TArea
						rows={4}
						ariaLabel={tx("studio.chatAsk")}
						value={pending ? "" : text}
						placeholder={tx("studio.chatPlaceholder")}
						onChange={setText}
						disabled={disabled}
					/>
					<div className="flex flex-wrap items-center justify-between gap-2">
						<span
							className={tooLong ? "text-bn-xs text-bn-danger" : "text-bn-xs text-bn-text-tertiary"}
						>
							{text.length > CARD_SKIN_AI_INSTRUCTION_MAX * 0.8
								? `${text.length} / ${CARD_SKIN_AI_INSTRUCTION_MAX}`
								: tx("studio.chatKeyboard")}
						</span>
						{pending ? (
							<Btn variant="outline" size="sm" onClick={stop}>
								{tx("studio.chatStop")}
							</Btn>
						) : (
							<Btn
								size="sm"
								variant="primary"
								disabled={disabled || !text.trim() || tooLong}
								onClick={() => void submit()}
							>
								<Icon.send size={14} />
								{tx("studio.chatSend")}
							</Btn>
						)}
					</div>
				</form>
			</div>
		</GlassBox>
	);
}
function Question({ text }: { text: string }) {
	return (
		<div className="ml-auto w-fit max-w-[92%] rounded-xl rounded-br-sm bg-bn-pink/10 px-3 py-2 text-bn-text-primary">
			{text}
		</div>
	);
}
