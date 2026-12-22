import type { LoginPanelEvent, LoginPanelInput } from "@bilibili-notify/contract";
import type { FailureCode, SourceAuth } from "@bilibili-notify/internal";
import { WebSocket } from "ws";
import { z } from "zod";
import { createLoginPanel } from "../extensions/login-panel.js";
import { t } from "../i18n/index.js";

const start = z.strictObject({ type: z.literal("start"), sourceKey: z.string().min(1).max(128) });
const view = z.number().int().positive(),
	unit = z.number().min(0).max(1);
const controls: z.ZodType<LoginPanelInput> = z.discriminatedUnion("type", [
	z.strictObject({ type: z.literal("check"), view }),
	z.strictObject({
		type: z.literal("key"),
		view,
		key: z.enum(["0", "1", "2", "3", "4", "5", "6", "7", "8", "9", "Backspace"]),
	}),
	z.strictObject({
		type: z.literal("pointer"),
		view,
		x: unit,
		y: unit,
		phase: z.enum(["down", "move", "up", "cancel"]),
	}),
	z.strictObject({
		type: z.literal("send"),
		view,
		phone: z
			.string()
			.regex(/^\d{6,15}$/)
			.optional(),
	}),
	z.strictObject({ type: z.literal("code"), view, code: z.string().regex(/^\d{4,8}$/) }),
]);

// No shared channel or resume token. The socket that starts the attempt owns it.
const owners = new WeakMap<SourceAuth, AbortController>();
export function browserLoginActive(auth: SourceAuth) {
	return owners.has(auth);
}
export function handleLoginConnection(
	socket: WebSocket,
	lookup: (key: string) => SourceAuth | undefined,
) {
	const controller = new AbortController();
	const { signal } = controller;
	let auth: SourceAuth | undefined;
	let panel: ReturnType<typeof createLoginPanel> | undefined;
	let alive = true;
	let lastFrameView = 0;
	const stop = () => {
		if (signal.aborted) return;
		clearTimeout(timer);
		clearInterval(heartbeat);
		if (auth && owners.get(auth) === controller) owners.delete(auth);
		controller.abort();
		socket.close();
	};
	function send(event: LoginPanelEvent): boolean {
		if (socket.readyState !== WebSocket.OPEN || signal.aborted) return false;
		if (
			event.type === "frame" &&
			event.view === lastFrameView &&
			socket.bufferedAmount > 256 * 1024
		)
			return false;
		socket.send(JSON.stringify(event));
		if (event.type === "frame") lastFrameView = event.view;
		return true;
	}
	function failure(code: FailureCode = "unavailable", message = t("sources.auth.operationFailed")) {
		send({ type: "error", code, message });
		stop();
	}
	const timeout = () => failure("timeout");
	let timer = setTimeout(timeout, 10000);
	const heartbeat = setInterval(() => {
		if (!alive) {
			stop();
			return;
		}
		alive = false;
		if (socket.readyState === WebSocket.OPEN) socket.ping();
	}, 20000);
	socket.on("pong", () => {
		alive = true;
	});
	socket.once("close", stop);
	socket.on("error", stop);
	async function begin(key: string) {
		auth = lookup(key);
		if (!auth?.browserLogin) return failure("unsupported", t("sources.auth.unsupported"));
		if (
			owners.has(auth) ||
			auth.state().status === "awaiting-scan" ||
			auth.state().status === "logged-in"
		)
			return failure("conflict", t("sources.auth.alreadyScanning"));
		owners.set(auth, controller);
		clearTimeout(timer);
		timer = setTimeout(timeout, 430000);
		panel = createLoginPanel(auth.browserLogin.origin, signal, send);
		send({ type: "waiting" });
		const result = await auth.beginLogin(panel.request);
		if (signal.aborted) return;
		if (lookup(key) !== auth) return failure("unavailable", t("sources.notRunning"));
		if (!result.ok) return failure(result.code, result.message);
		if (auth.state().status !== "logged-in") return failure();
		send({ type: "complete" });
		stop();
	}
	socket.on("message", (raw, binary) => {
		if (signal.aborted) return;
		if (binary || raw.toString().length > 1024) return stop();
		let json: unknown;
		try {
			json = JSON.parse(raw.toString());
		} catch {
			return stop();
		}
		if (!panel) {
			const hello = start.safeParse(json);
			if (!hello.success) return stop();
			void begin(hello.data.sourceKey).catch(() => failure());
			return;
		}
		const control = controls.safeParse(json);
		if (!control.success) return stop();
		panel.input(control.data);
	});
}
