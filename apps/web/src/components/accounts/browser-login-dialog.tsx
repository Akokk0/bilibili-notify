import type { AccountView, LoginPanelEvent, LoginPanelInput } from "@bilibili-notify/contract";
import { Btn, ErrorNote, ModalShell, Picker, QrPanel, TInput } from "@bilibili-notify/ui";
import { useQueryClient } from "@tanstack/react-query";
import { type PointerEvent, useEffect, useId, useRef, useState } from "react";
import { ACCOUNTS_QUERY_KEY } from "../../hooks/useAccounts";
import { useT } from "../../i18n";
import { openLoginSocket } from "../../services/ws";
import { SmsVerification } from "./sms-verification";

type Frame = Extract<LoginPanelEvent, { type: "frame" }>;
type Phase = Extract<LoginPanelInput, { type: "pointer" }>["phase"];
type Send = (input: LoginPanelInput) => void;

function Challenge({ frame, send }: { frame: Frame; send: Send }) {
	const tx = useT();
	const active = useRef<number | null>(null);
	function handle(e: PointerEvent<HTMLImageElement>, phase: Phase) {
		if (phase === "down") {
			if (active.current !== null || e.button !== 0) return;
			active.current = e.pointerId;
			e.currentTarget.setPointerCapture?.(e.pointerId);
		}
		if (e.pointerId !== active.current) return;
		if (phase === "up" || phase === "cancel") active.current = null;
		const box = e.currentTarget.getBoundingClientRect();
		if (!box.width || !box.height) return;
		const unit = (n: number) => Math.min(1, Math.max(0, n));
		send({
			type: "pointer",
			view: frame.view,
			phase,
			x: unit((e.clientX - box.left) / box.width),
			y: unit((e.clientY - box.top) / box.height),
		});
	}
	return (
		<div className="grid gap-3">
			<p className="text-bn-sm text-bn-text-secondary">{tx("accounts.websiteGesture")}</p>
			<img
				alt={tx("accounts.websiteCheck")}
				src={frame.image}
				draggable={false}
				className="mx-auto h-auto max-h-[55dvh] max-w-full touch-none select-none rounded-md"
				onPointerDown={(e) => handle(e, "down")}
				onPointerMove={(e) => handle(e, "move")}
				onPointerUp={(e) => handle(e, "up")}
				onPointerCancel={(e) => handle(e, "cancel")}
				onLostPointerCapture={(e) => handle(e, "cancel")}
			/>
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
}: {
	sourceKey: string;
	label: string;
	finish: () => void;
	tour: boolean;
}) {
	const qc = useQueryClient();
	const tx = useT();
	const [step, setStep] = useState<LoginPanelEvent>({ type: "waiting" });
	const sendState = step.type === "sms" || step.type === "waiting" ? step.sendState : undefined;
	// 宿主负责报告点击结果。连接无回包或旧宿主切页时兜底，不重发。
	useEffect(() => {
		if (sendState !== "waiting") return;
		const timer = setTimeout(() => {
			setStep((current) =>
				(current.type === "sms" || current.type === "waiting") && current.sendState === "waiting"
					? { ...current, sendState: "unconfirmed" }
					: current,
			);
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
			setStep({ type: "error", code: "unavailable", message: "" });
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
								break;
							case "sms":
							case "waiting":
								break;
							default:
								return disconnect();
						}
						setStep((current) => {
							// 旧宿主只通知页面切换，保留仍在等待官网反馈的请求。
							if (
								next.type === "waiting" &&
								!next.sendState &&
								(current.type === "sms" || current.type === "waiting") &&
								(current.sendState === "waiting" || current.sendState === "unconfirmed")
							)
								return { ...next, sendState: current.sendState };
							return next;
						});
					} catch {
						disconnect();
					}
				});
			})
			.catch(disconnect);
		return end;
	}, [sourceKey, finish, qc]);
	const send: Send = (input) => {
		const ws = channel.current;
		if (ws?.readyState !== WebSocket.OPEN) return;
		if (input.type === "pointer" && input.phase === "move" && ws.bufferedAmount > 8192) return;
		if (input.type !== "pointer" && step.type === "sms" && input.view === step.view)
			setStep({
				...step,
				submitMissed: undefined,
				sendState: input.type === "send" ? "waiting" : undefined,
			});
		ws.send(JSON.stringify(input));
	};
	const waitingText =
		sendState === "unconfirmed"
			? tx("accounts.websiteSendUnconfirmed")
			: tx("accounts.websiteWaiting");
	switch (step.type) {
		case "error":
			return <ErrorNote>{step.message || tx("accounts.websiteDisconnected")}</ErrorNote>;
		case "frame":
			return <Challenge frame={step} key={step.view} send={send} />;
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
			return (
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
	return (
		<ModalShell title={tx("accounts.scanTitle", { source: label })} width={500} onCancel={onCancel}>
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
					<WebsiteSession sourceKey={sourceKey} label={label} finish={onCancel} tour={tour} />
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
