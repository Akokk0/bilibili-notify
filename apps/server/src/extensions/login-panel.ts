import { setTimeout as delay } from "node:timers/promises";
import type { LoginPanelEvent, LoginPanelInput } from "@bilibili-notify/contract";
import type { BrowserLoginRequest, Logger } from "@bilibili-notify/internal";
import type { BrowserLoginOptions } from "@bilibili-notify/internal/extension";
import type { Frame, Page } from "puppeteer-core";
import { logText } from "../i18n/index.js";
import {
	type Box,
	capture,
	equal,
	type FieldAction,
	openCaptureSession,
	visible,
} from "./login-page.js";
import { createLoginSms } from "./login-sms.js";

// The request is an identity capability. Extensions see only cancellation, never the socket.
export interface LoginPanel {
	origin: string;
	logger?: Logger;
	send: (event: LoginPanelEvent) => boolean | void;
	check?: (view: number) => void;
	handle?: (input: LoginPanelInput) => Promise<void>;
}
const panels = new WeakMap<BrowserLoginRequest, LoginPanel>();
export function createLoginPanel(origin: string, signal: AbortSignal, send: LoginPanel["send"]) {
	const request = Object.freeze({ signal });
	const panel: LoginPanel = { origin, send };
	panels.set(request, panel);
	let queue:
		| {
				handle: LoginPanel["handle"];
				pending: Promise<void>;
				queued: number;
				tail?: { event: LoginPanelInput };
		  }
		| undefined;
	return {
		request,
		input(event: LoginPanelInput) {
			if (signal.aborted) return;
			// Checking the account must not wait on input to a stalled document.
			if (event.type === "check") return panel.check?.(event.view);
			const handle = panel.handle;
			if (!handle) {
				if (!(event.type === "pointer" && event.phase === "move")) {
					panel.logger?.warn(logText("log.extension.browserLoginInputIgnored"), {
						event: "extension.browser_login_input_ignored",
						inputType: event.type,
						reason: "no_handler",
					});
				}
				return;
			}
			// A previous document can still have a pending DOM read. Serialize
			// input within each view without making the new one wait for it.
			if (queue?.handle !== handle) queue = { handle, pending: Promise.resolve(), queued: 0 };
			const current = queue;
			const { tail } = current;
			// Only combine adjacent, unprocessed moves on the same challenge.
			// A release must still fit even when Chromium is lagging behind.
			if (
				event.type === "pointer" &&
				event.phase === "move" &&
				tail?.event.type === "pointer" &&
				tail.event.phase === "move" &&
				tail.event.view === event.view
			) {
				tail.event = event;
				return;
			}
			const release =
				event.type === "pointer" && (event.phase === "up" || event.phase === "cancel");
			if (current.queued >= (release ? 96 : 95)) {
				if (!(event.type === "pointer" && event.phase === "move")) {
					panel.logger?.warn(logText("log.extension.browserLoginInputIgnored"), {
						event: "extension.browser_login_input_ignored",
						inputType: event.type,
						reason: "queue_full",
					});
				}
				return;
			}
			const item = { event };
			current.tail = item;
			current.queued++;
			current.pending = current.pending
				.then(async () => {
					if (current.tail === item) current.tail = undefined;
					if (!signal.aborted && panel.handle === handle) await handle(item.event);
				})
				.catch((error) => {
					panel.logger?.warn(logText("log.extension.browserLoginInputIgnored"), {
						event: "extension.browser_login_input_ignored",
						inputType: item.event.type,
						reason: "handler_error",
						errorName: error instanceof Error ? error.name : typeof error,
					});
				})
				.finally(() => {
					current.queued--;
				});
		},
	};
}
export function takeLoginPanel(request: BrowserLoginRequest) {
	const panel = panels.get(request);
	panels.delete(request);
	return panel;
}

export async function applyPointer(
	page: Page,
	step: { area: Box; held: boolean },
	event: Extract<LoginPanelInput, { type: "pointer" }>,
	current: () => boolean,
	onIgnored?: (reason: "out_of_bounds" | "held_mismatch") => void,
) {
	const region = step.area;
	const { x, y, phase } = event;
	if (!(x >= 0 && x <= 1 && y >= 0 && y <= 1)) {
		if (phase !== "move") onIgnored?.("out_of_bounds");
		return;
	}
	if (phase === "cancel") {
		const held = step.held;
		step.held = false;
		if (held) await page.mouse.up();
		return;
	}
	if (phase === "down" ? step.held : !step.held) {
		if (phase !== "move") onIgnored?.("held_mismatch");
		return;
	}
	await page.mouse.move(
		region.x + Math.min(region.width - 1, x * region.width),
		region.y + Math.min(region.height - 1, y * region.height),
	);
	if (!current()) {
		if (phase === "up" && step.held) {
			step.held = false;
			await page.mouse.up().catch(() => {});
		}
		return;
	}
	if (phase === "down") {
		try {
			step.held = true;
			await page.mouse.down();
		} catch (error) {
			step.held = false;
			throw error;
		}
	}
	if (phase === "up") {
		step.held = false;
		await page.mouse.up();
	}
}

// Only the current interactive view may accept input. A frame can survive a document reload.
type LoginScreenState =
	| { status: "waiting" }
	| { status: "qr" }
	| { status: "sms"; view: number; target: Frame; origin: string; area?: Box }
	| { status: "frame"; view: number; target: Frame | null; area: Box; held: boolean };

const STEP_MS = 180_000;

// 一次扫码只有一个当前期限。页面读取可能阻塞，不能只在两次轮询之间检查。
function loginDeadline(signal: AbortSignal) {
	let expiresAt = 0;
	let timer: ReturnType<typeof setTimeout>;
	let stop!: () => void;
	const ended = new Promise<false>((resolve) => {
		stop = () => resolve(false);
	});
	function start(ms: number) {
		clearTimeout(timer);
		expiresAt = Date.now() + ms;
		timer = setTimeout(stop, ms);
	}
	signal.addEventListener("abort", stop, { once: true });
	start(STEP_MS);
	return {
		start,
		ended,
		get expiresAt() {
			return expiresAt;
		},
		active: () => !signal.aborted && Date.now() < expiresAt,
		dispose() {
			expiresAt = 0;
			clearTimeout(timer);
			signal.removeEventListener("abort", stop);
		},
	};
}

export async function runLoginPanel(
	page: Page,
	options: BrowserLoginOptions,
	panel: LoginPanel,
	signal: AbortSignal,
	lifetime: number,
	show: (qr: { dataUrl: string; expiresAt: string }) => void,
	watchSession?: () => Promise<() => Promise<boolean>>,
) {
	const captureSession = await openCaptureSession(page);
	let sessionChanged: (() => Promise<boolean>) | undefined;
	const deadline = loginDeadline(signal);
	let qrShown = false;
	let openDelay = 3500;
	let nextOpen = 0;
	let view = 0;
	let documentId = 0;
	let screen: LoginScreenState = { status: "waiting" };
	const smsFlow = createLoginSms(panel.send, signal);
	const challenge = options.verificationSelector;
	const getChallenge = () => (challenge ? visible(page, challenge, "challenge") : undefined);
	const allowed = (frame: Frame, origin: string) =>
		!frame.detached &&
		URL.parse(frame.url())?.origin === origin &&
		(frame === page.mainFrame()
			? origin === panel.origin
			: options.verificationOrigins?.includes(origin) === true);
	const valid = () => deadline.active() && URL.parse(page.url())?.origin === panel.origin;
	function transition(next: LoginScreenState) {
		const previous = screen;
		screen = next;
		panel.handle = undefined;
		if (previous.status === "frame" && previous.held) void page.mouse.up().catch(() => {});
		switch (next.status) {
			case "waiting":
				if (!valid()) smsFlow.clear();
				else if (previous.status !== "waiting") smsFlow.observe();
				break;
			case "sms":
				deadline.start(STEP_MS);
				break;
			case "qr":
			case "frame":
				smsFlow.clear();
				break;
		}
	}
	function resetDocument(frame: Frame) {
		if (frame !== page.mainFrame() && (!("target" in screen) || frame !== screen.target)) return;
		documentId++;
		transition({ status: "waiting" });
	}
	page.on("framenavigated", resetDocument);
	page.on("framedetached", resetDocument);
	async function poll() {
		const id = documentId;
		const currentDocument = () => id === documentId && valid();
		// A background tab may keep the previous QR or SMS screen painted after
		// the official site confirms login. Only a newly set account marker counts.
		if (await sessionChanged?.()) return currentDocument();
		const current = await getChallenge();
		const qr = current ? undefined : (await visible(page, options.qrSelector, "qr"))?.box;
		const sms = options.sms;
		// An inline challenge can cover an ordinary sign-in form with identical
		// controls. Restrict every read and action to the foreground dialog.
		const scope =
			current && !current.child && challenge
				? { selector: challenge, box: current.box }
				: undefined;
		const target = current?.child ?? page.mainFrame();
		const origin = URL.parse(target.url())?.origin;
		const inspect = (selector: string, action?: FieldAction) =>
			visible(target, selector, action, scope, currentDocument);
		const form = qrShown && !qr && sms && origin && allowed(target, origin);
		const canVerify = !!(form && (await inspect(sms.input)));
		const phoneRequired = !!(form && sms.phone && (await inspect(sms.phone)));
		if (form && (canVerify || phoneRequired)) {
			// Some sites enable Send only after the user supplies their bound number.
			const sendAvailable = !!(await inspect(sms.send, phoneRequired ? "pending" : "send"));
			const error = !!sms.error && !!(await inspect(sms.error));
			if (!currentDocument()) return;
			if (
				screen.status !== "sms" ||
				screen.target !== target ||
				screen.origin !== origin ||
				!equal(screen.area, scope?.box)
			) {
				const step = { status: "sms" as const, view: ++view, target, origin, area: scope?.box };
				transition(step);
				const live = () => screen === step && currentDocument() && allowed(target, origin);
				const field = (selector: string, action?: FieldAction) =>
					visible(target, selector, action, scope, live);
				const active = async () => {
					const foreground = await getChallenge();
					return (
						live() &&
						(scope
							? !!foreground && !foreground.child && equal(scope.box, foreground.box)
							: foreground
								? foreground.child === target
								: target === page.mainFrame())
					);
				};
				panel.handle = smsFlow.bind({
					view: step.view,
					sms,
					live,
					active,
					field,
					click: (x, y) => page.mouse.click(x, y),
				});
			}
			smsFlow.observe({ view, sendAvailable, error, phoneRequired, canVerify });
			await delay(350, undefined, { signal });
			return;
		}
		if (!currentDocument()) return;
		if (screen.status === "sms") transition({ status: "waiting" });
		const region = current?.box;
		if (region) {
			const sameChallenge = async () => {
				const next = await getChallenge();
				return next?.child === current.child && equal(next?.box, region) && currentDocument();
			};
			if (
				screen.status !== "frame" ||
				!equal(screen.area, region) ||
				screen.target !== current.child
			) {
				const step = {
					status: "frame" as const,
					area: region,
					target: current.child,
					view: ++view,
					held: false,
				};
				transition(step);
				panel.handle = async (event) => {
					if (
						event.type !== "pointer" ||
						event.view !== step.view ||
						!(await sameChallenge()) ||
						screen !== step
					)
						return;
					await applyPointer(page, step, event, () => currentDocument() && screen === step);
				};
			}
			const jpeg = await capture(captureSession.get(), region, "jpeg");
			if (jpeg && jpeg.length <= 1024 * 1024 && (await sameChallenge()))
				panel.send({ type: "frame", view, image: `data:image/jpeg;base64,${jpeg}` });
			await delay(95, undefined, { signal });
			return;
		}
		if (screen.status === "frame" || (screen.status === "qr" && !qr))
			transition({ status: "waiting" });
		// A profile image can appear before the site has issued the login cookie.
		// When a source declares account markers, wait for one to change above.
		if (
			qrShown &&
			!sessionChanged &&
			(await visible(page, options.successSelector)) &&
			currentDocument()
		)
			return true;

		if (
			!qr &&
			!qrShown &&
			Date.now() >= nextOpen &&
			options.openSelector &&
			(await visible(page, options.openSelector, "click", undefined, currentDocument))
		) {
			// The login button can appear seconds before its handler is mounted.
			// Back off until the QR deadline instead of exhausting retries during page load.
			nextOpen = Date.now() + openDelay;
			openDelay = Math.min(openDelay + 500, 15000);
		}
		if (qr && screen.status !== "qr") {
			const image = await capture(captureSession.get(), qr, "png");
			if (
				image &&
				image.length <= 512 * 1024 &&
				equal((await visible(page, options.qrSelector, "qr"))?.box, qr) &&
				currentDocument()
			) {
				if (!qrShown) {
					const changed = await watchSession?.();
					if (!currentDocument()) return;
					sessionChanged = changed;
					deadline.start(lifetime);
				}
				const dataUrl = `data:image/png;base64,${image}`,
					expiresAt = new Date(deadline.expiresAt).toISOString();
				transition({ status: "qr" });
				panel.send({ type: "qr", image: dataUrl, expiresAt });
				show({ dataUrl, expiresAt });
				qrShown = true;
			}
		}
		await delay(230, undefined, { signal });
	}
	async function observe() {
		while (valid()) {
			try {
				if (await poll()) return true;
			} catch (error) {
				// A document can be replaced in the middle of a read. Retry only
				// observation, never a send or a code submission.
				if (
					!valid() ||
					page.isClosed() ||
					!(error instanceof Error) ||
					!/Execution context was destroyed|Cannot find context with specified id|detached Frame|Could not find node with given id/i.test(
						error.message,
					)
				)
					throw error;
				await delay(100, undefined, { signal });
			}
		}
		return false;
	}
	try {
		const verified = await Promise.race([observe(), deadline.ended]);
		signal.throwIfAborted();
		return verified;
	} finally {
		deadline.dispose();
		documentId++;
		smsFlow.clear();
		page.off("framenavigated", resetDocument);
		page.off("framedetached", resetDocument);
		panel.handle = undefined;
		// 不让失去响应的协议连接阻塞上层关闭临时浏览器。
		captureSession.close();
	}
}
