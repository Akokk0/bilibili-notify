import type { AccountView, LoginPanelEvent, LoginPanelInput } from "@bilibili-notify/contract";
import { Btn, ErrorNote, ModalShell, Picker, QrPanel, Spinner, TInput } from "@bilibili-notify/ui";
import { useQueryClient } from "@tanstack/react-query";
import { type PointerEvent, useEffect, useId, useRef, useState } from "react";
import { ACCOUNTS_QUERY_KEY } from "../../hooks/useAccounts";
import { useT } from "../../i18n";
import { openLoginSocket } from "../../services/ws";
import { SmsVerification } from "./sms-verification";

type Frame = Extract<LoginPanelEvent, { type: "frame" }>;
type Phase = Extract<LoginPanelInput, { type: "pointer" }>["phase"];
type Send = (input: LoginPanelInput) => void;
const digits = ["1", "2", "3", "4", "5", "6", "7", "8", "9", "0"] as const;
const INTERACTIVE_WAITING_OVERLAY_MS = 1500;

function nextLastFrame(prev: Frame | null, next: LoginPanelEvent): Frame | null {
	if (next.type === "frame") return next.interactive ? next : null;
	if (next.type === "waiting") return prev;
	return null;
}

function Challenge({
	frame,
	send,
	waiting = false,
	slowWaiting = false,
	waitingText,
}: {
	frame: Frame;
	send: Send;
	waiting?: boolean;
	slowWaiting?: boolean;
	waitingText?: string;
}) {
	const tx = useT();
	const activePointer = useRef<{ id: number; view: number } | null>(null);
	const surface = useRef<HTMLButtonElement>(null);
	const [keypad, setKeypad] = useState(false);
	useEffect(() => {
		if (waiting || (activePointer.current && activePointer.current.view !== frame.view)) {
			activePointer.current = null;
		}
	}, [frame.view, waiting]);
	function press(key: Extract<LoginPanelInput, { type: "key" }>["key"]) {
		if (waiting) return;
		send({ type: "key", view: frame.view, key });
	}
	function handle(e: PointerEvent<HTMLImageElement>, phase: Phase) {
		if (waiting) return;
		if (phase === "down") {
			if (activePointer.current && activePointer.current.view !== frame.view) {
				activePointer.current = null;
			}
			if (activePointer.current !== null || e.button !== 0) return;
			if (frame.interactive) surface.current?.focus({ preventScroll: true });
			activePointer.current = { id: e.pointerId, view: frame.view };
			e.currentTarget.setPointerCapture?.(e.pointerId);
		} else {
			if (!activePointer.current || activePointer.current.id !== e.pointerId) return;
			if (activePointer.current.view !== frame.view) {
				activePointer.current = null;
				return;
			}
		}
		if (phase === "up" || phase === "cancel") activePointer.current = null;
		const box = e.currentTarget.getBoundingClientRect();
		if (!box.width || !box.height) return;
		const unit = (n: number) => Math.min(1, Math.max(0, n));
		const point = {
			x: unit((e.clientX - box.left) / box.width),
			y: unit((e.clientY - box.top) / box.height),
		};
		send({ type: "pointer", view: frame.view, phase, ...point });
	}
	return (
		<div className="grid min-w-0 gap-3">
			<p className="text-bn-sm text-bn-text-secondary">
				{frame.interactive ? tx("accounts.websiteControl") : tx("accounts.websiteGesture")}
			</p>
			<div className="relative min-w-0 max-h-[55dvh] overflow-auto">
				<button
					ref={surface}
					type="button"
					className={`block w-full border-0 bg-transparent p-0 ${waiting ? "cursor-wait" : "cursor-pointer"}`}
					tabIndex={frame.interactive && !waiting ? 0 : -1}
					onKeyDown={(e) => {
						if (
							waiting ||
							!frame.interactive ||
							e.ctrlKey ||
							e.metaKey ||
							e.altKey ||
							e.nativeEvent.isComposing
						)
							return;
						const key = e.key === "Backspace" ? "Backspace" : digits.find((d) => d === e.key);
						if (!key) return;
						e.preventDefault();
						if (!e.repeat) press(key);
					}}
				>
					<img
						alt={frame.interactive ? tx("accounts.websiteScreen") : tx("accounts.websiteCheck")}
						src={frame.image}
						draggable={false}
						className={`mx-auto h-auto max-h-[55dvh] max-w-full touch-none select-none rounded-md transition-opacity duration-150 ${waiting && slowWaiting ? "opacity-50" : ""}`}
						onPointerDown={(e) => handle(e, "down")}
						onPointerMove={(e) => handle(e, "move")}
						onPointerUp={(e) => handle(e, "up")}
						onPointerCancel={(e) => handle(e, "cancel")}
						onLostPointerCapture={(e) => handle(e, "cancel")}
					/>
				</button>
				{waiting && slowWaiting && waitingText && (
					<div
						role="status"
						className="pointer-events-none absolute inset-0 flex items-center justify-center p-4"
					>
						<div
							data-bn="glass-strong"
							className="bn-glass-strong shadow-bn-elev flex items-center gap-2 rounded-bn-pill px-4 py-2 text-bn-sm text-bn-text-primary"
						>
							<Spinner size={14} />
							<span>{waitingText}</span>
						</div>
					</div>
				)}
			</div>
			{frame.interactive && (
				<>
					<div className="justify-self-end">
						<Btn
							variant="outline"
							size="sm"
							aria-expanded={keypad}
							onClick={() => setKeypad(!keypad)}
						>
							{tx("accounts.websiteKeypad")}
						</Btn>
					</div>
					{keypad && (
						<div className="grid grid-cols-6 gap-1">
							{digits.map((key) => (
								<Btn key={key} variant="outline" disabled={waiting} onClick={() => press(key)}>
									{key}
								</Btn>
							))}
							<div className="col-span-2">
								<Btn full variant="outline" disabled={waiting} onClick={() => press("Backspace")}>
									{tx("accounts.websiteErase")}
								</Btn>
							</div>
						</div>
					)}
				</>
			)}
		</div>
	);
}

function BoundPhone({ view, send }: { view: number; send: Send }) {
	const tx = useT();
	const inputId = useId();
	const [phone, setPhone] = useState("");
	const digits = phone.trim();
	const valid = /^\d{6,15}$/.test(digits);
	return (
		<form
			className="flex flex-wrap items-end gap-2"
			onSubmit={(e) => {
				e.preventDefault();
				if (!valid) return;
				send({ type: "send", view, phone: digits });
				setPhone("");
			}}
		>
			<label htmlFor={inputId} className="grid min-w-0 flex-1 basis-40 gap-1 text-bn-sm">
				{tx("accounts.boundPhone")}
				<TInput id={inputId} type="tel" autoComplete="off" value={phone} onChange={setPhone} />
			</label>
			<Btn variant="outline" size="sm" type="submit" disabled={!valid}>
				{tx("accounts.sendCode")}
			</Btn>
		</form>
	);
}

function WebsiteSession({
	sourceKey,
	label,
	finish,
	tour,
	onInteractive,
}: {
	onInteractive: (active: boolean) => void;
	sourceKey: string;
	label: string;
	finish: () => void;
	tour: boolean;
}) {
	const qc = useQueryClient();
	const tx = useT();
	const [{ step, lastFrame }, setState] = useState<{
		step: LoginPanelEvent;
		lastFrame: Frame | null;
	}>({ step: { type: "waiting" }, lastFrame: null });
	const [slowWaiting, setSlowWaiting] = useState(false);
	const sendState = step.type === "sms" || step.type === "waiting" ? step.sendState : undefined;
	const holdingInteractiveWaiting =
		step.type === "waiting" && step.check?.status !== "checking" && lastFrame !== null;
	useEffect(() => {
		if (!holdingInteractiveWaiting) {
			setSlowWaiting(false);
			return;
		}
		const timer = setTimeout(() => setSlowWaiting(true), INTERACTIVE_WAITING_OVERLAY_MS);
		return () => clearTimeout(timer);
	}, [holdingInteractiveWaiting]);
	// 宿主负责报告点击结果。连接无回包或旧宿主切页时兜底，不重发。
	useEffect(() => {
		if (sendState !== "waiting") return;
		const timer = setTimeout(() => {
			setState((state) => {
				const { step: current } = state;
				if (
					(current.type === "sms" || current.type === "waiting") &&
					current.sendState === "waiting"
				) {
					const resolved: LoginPanelEvent = { ...current, sendState: "unconfirmed" };
					return { step: resolved, lastFrame: nextLastFrame(state.lastFrame, resolved) };
				}
				return state;
			});
		}, 8000);
		return () => clearTimeout(timer);
	}, [sendState]);
	const channel = useRef<WebSocket | null>(null);
	useEffect(() => {
		let done = false;
		let socket: WebSocket | undefined;
		// A stalled proxy may never finish the upgrade. Only bound the initial handshake.
		const handshake = setTimeout(disconnect, 20000);
		function end() {
			if (done) return;
			done = true;
			clearTimeout(handshake);
			channel.current = null;
			socket?.close();
			void qc.invalidateQueries({ queryKey: ACCOUNTS_QUERY_KEY });
		}
		function disconnect() {
			if (done) return;
			setState({ step: { type: "error", code: "unavailable", message: "" }, lastFrame: null });
			end();
		}
		void openLoginSocket()
			.then((ws) => {
				if (done) {
					ws.close();
					return;
				}
				socket = ws;
				channel.current = ws;
				ws.addEventListener("open", () => {
					if (!done) ws.send(JSON.stringify({ type: "start", sourceKey }));
				});
				ws.addEventListener("close", disconnect);
				ws.addEventListener("error", disconnect);
				ws.addEventListener("message", (event) => {
					if (done) return;
					try {
						clearTimeout(handshake);
						const next = JSON.parse(event.data) as LoginPanelEvent;
						switch (next.type) {
							case "complete":
								end();
								finish();
								return;
							case "error":
								end();
								break;
							case "qr":
								if (!next.image.startsWith("data:image/png;base64,")) return disconnect();
								break;
							case "frame":
								if (!next.image.startsWith("data:image/jpeg;base64,")) return disconnect();
								if (next.interactive) onInteractive(true);
								break;
							case "sms":
							case "waiting":
								break;
							default:
								return disconnect();
						}
						setState((state) => {
							const { step: current } = state;
							// A frame already in transit must not re-enable the same check.
							if (
								current.type === "waiting" &&
								current.check?.status === "checking" &&
								(next.type === "frame" || next.type === "waiting") &&
								next.check?.view === current.check.view
							)
								return state;
							// 旧宿主只通知页面切换，保留仍在等待官网反馈的请求。
							const resolved: LoginPanelEvent =
								next.type === "waiting" &&
								!next.sendState &&
								(current.type === "sms" || current.type === "waiting") &&
								(current.sendState === "waiting" || current.sendState === "unconfirmed")
									? { ...next, sendState: current.sendState }
									: next;
							return { step: resolved, lastFrame: nextLastFrame(state.lastFrame, resolved) };
						});
					} catch {
						disconnect();
					}
				});
			})
			.catch(disconnect);
		return end;
	}, [sourceKey, finish, qc, onInteractive]);
	const send: Send = (input) => {
		const ws = channel.current;
		if (ws?.readyState !== WebSocket.OPEN) return;
		if (input.type === "check")
			setState((state) => {
				const resolved: LoginPanelEvent = {
					type: "waiting",
					check: { view: input.view, status: "checking" },
				};
				return { step: resolved, lastFrame: nextLastFrame(state.lastFrame, resolved) };
			});
		if (input.type === "pointer" && input.phase === "move" && ws.bufferedAmount > 8192) return;
		if (input.type !== "pointer" && step.type === "sms" && input.view === step.view)
			setState((state) => {
				const resolved: LoginPanelEvent = {
					...step,
					submitMissed: undefined,
					sendState: input.type === "send" ? "waiting" : undefined,
				};
				return { step: resolved, lastFrame: nextLastFrame(state.lastFrame, resolved) };
			});
		ws.send(JSON.stringify(input));
	};
	const waitingText =
		sendState === "unconfirmed"
			? tx("accounts.websiteSendUnconfirmed")
			: tx("accounts.websiteWaiting");
	if ((step.type === "frame" || step.type === "waiting") && step.check) {
		const { view, status } = step.check;
		if (status === "checking")
			return (
				<p role="status" className="py-6 text-center text-bn-sm text-bn-text-secondary">
					{tx("accounts.websiteChecking")}
				</p>
			);
		const hint =
			status === "incomplete"
				? tx("accounts.websiteIncomplete")
				: status === "retry"
					? tx("accounts.websiteCheckRetry")
					: tx("accounts.websiteCheckHint");
		return (
			<div className="grid min-w-0 gap-3">
				<div className="flex flex-wrap items-center justify-end gap-3">
					<p role="status" className="min-w-0 flex-1 basis-52 text-bn-sm text-bn-text-secondary">
						{hint}
					</p>
					<Btn onClick={() => send({ type: "check", view })}>
						{tx("accounts.websiteCheckAccount")}
					</Btn>
				</div>
				{step.type === "frame" ? (
					<Challenge frame={step} send={send} />
				) : lastFrame ? (
					<Challenge
						frame={lastFrame}
						send={send}
						waiting
						slowWaiting={slowWaiting}
						waitingText={waitingText}
					/>
				) : (
					<p role="status" className="py-6 text-center text-bn-sm text-bn-text-secondary">
						{waitingText}
					</p>
				)}
			</div>
		);
	}
	switch (step.type) {
		case "error":
			return <ErrorNote>{step.message || tx("accounts.websiteDisconnected")}</ErrorNote>;
		case "frame":
			return <Challenge frame={step} send={send} />;
		case "sms":
			return (
				<div className="grid gap-3">
					<div className="flex flex-wrap items-center justify-between gap-2">
						<p role="status" className="min-w-0 flex-1 text-bn-sm text-bn-text-secondary">
							{sendState === "not-clicked"
								? tx("accounts.websiteSendMissed")
								: sendState || (!step.canSend && step.canVerify === false)
									? waitingText
									: tx("accounts.websiteSms")}
						</p>
						{(step.canSend || step.sendState) && !step.phoneRequired && (
							<Btn
								variant="outline"
								size="sm"
								disabled={!step.canSend || sendState === "waiting"}
								onClick={() => send({ type: "send", view: step.view })}
							>
								{tx("accounts.sendCode")}
							</Btn>
						)}
					</div>
					{step.phoneRequired && step.canSend && sendState !== "waiting" && (
						<BoundPhone key={step.view} view={step.view} send={send} />
					)}
					{(step.submitMissed || step.error) && (
						<ErrorNote size="sm">
							{step.submitMissed ? tx("accounts.websiteSubmitMissed") : tx("accounts.websiteRetry")}
						</ErrorNote>
					)}
					{step.canVerify !== false && (
						<SmsVerification
							key={`code-${step.view}`}
							submit={async (code) => send({ type: "code", view: step.view, code })}
						/>
					)}
				</div>
			);
		case "qr":
			return (
				<QrPanel
					variant="bare"
					data-tour={tour ? "source-login-qr" : undefined}
					src={step.image}
					alt={tx("accounts.qrAlt", { source: label })}
				>
					<p>{tx("accounts.scanHint", { source: label })}</p>
				</QrPanel>
			);
		default:
			return lastFrame ? (
				<Challenge
					frame={lastFrame}
					send={send}
					waiting
					slowWaiting={slowWaiting}
					waitingText={waitingText}
				/>
			) : (
				<p role="status" className="py-6 text-center text-bn-sm text-bn-text-secondary">
					{waitingText}
				</p>
			);
	}
}

export function BrowserLoginDialog({
	sourceKey,
	label,
	website,
	retry,
	onCancel,
	startStandard,
	tour,
}: {
	sourceKey: string;
	label: string;
	website: NonNullable<AccountView["browserLogin"]>;
	retry: boolean;
	onCancel: () => void;
	startStandard: () => void;
	tour: boolean;
}) {
	const tx = useT();
	const [web, select] = useState(website.preferred || retry);
	const [started, setStarted] = useState(false);
	const [interactive, setInteractive] = useState(false);
	return (
		<ModalShell
			title={tx("accounts.scanTitle", { source: label })}
			width={interactive ? 880 : 500}
			onCancel={onCancel}
		>
			<div className="grid gap-4">
				{!started && (
					<div>
						<Picker
							value={web}
							onChange={select}
							options={[
								{ value: false, label: tx("accounts.standardQr") },
								{ value: true, label: tx("accounts.websiteQr") },
							]}
						/>
					</div>
				)}
				{web && (
					<p dir="ltr" className="break-all font-mono text-bn-xs text-bn-text-secondary">
						{website.origin}
					</p>
				)}
				{started ? (
					<WebsiteSession
						sourceKey={sourceKey}
						label={label}
						finish={onCancel}
						tour={tour}
						onInteractive={setInteractive}
					/>
				) : (
					<p className="text-bn-sm text-bn-text-secondary">
						{web ? tx("accounts.websiteHelp") : tx("accounts.standardHelp")}
					</p>
				)}
				<div data-bn="modal-footer" className="flex flex-wrap justify-end gap-2">
					<Btn variant="outline" onClick={onCancel}>
						{tx("accounts.cancelScan")}
					</Btn>
					{!started && (
						<Btn onClick={() => (web ? setStarted(true) : startStandard())}>
							{tx("accounts.startScan")}
						</Btn>
					)}
				</div>
			</div>
		</ModalShell>
	);
}
