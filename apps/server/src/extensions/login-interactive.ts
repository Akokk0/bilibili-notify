import { setTimeout as delay } from "node:timers/promises";
import type { LoginPanelEvent, LoginPanelInput } from "@bilibili-notify/contract";
import type { Result } from "@bilibili-notify/internal";
import type { InteractiveLoginOptions } from "@bilibili-notify/internal/extension";
import type { Frame, Page } from "puppeteer-core";
import { logText } from "../i18n/index.js";
import { type Box, capture, openCaptureSession, visible } from "./login-page.js";
import { applyPointer, type LoginPanel } from "./login-panel.js";
import { validPublicHttpsUrl } from "./login-url.js";

type Region = { area: Box; target: Frame; kind: "challenge" | "dialog" | "viewport" };
export interface InteractiveDiagnostics {
	regionKind: "challenge" | "dialog" | "viewport" | "none";
	pointerDownCount: number;
	pointerUpCount: number;
	pointerCancelCount: number;
	popupClosedCount: number;
	lastPointer?: { x: number; y: number };
}
type View = Region & { view: number; held: boolean };
type Check = NonNullable<Extract<LoginPanelEvent, { type: "frame" }>["check"]>;
type Confirmation =
	| { changed: () => Promise<boolean>; check?: never }
	| { changed?: never; check: () => Promise<Result<{ cookieSnapshot: string }>> };

function same(a: Region | undefined, b: Region | undefined) {
	if (!a || !b || a.target !== b.target || a.kind !== b.kind) return false;
	// Layout reports fractional CSS pixels. Tiny changes during a capture or
	// press must not discard a frame or swallow the corresponding release.
	const left = a.area.x - b.area.x;
	const top = a.area.y - b.area.y;
	return (
		Math.abs(left) < 1 &&
		Math.abs(top) < 1 &&
		Math.abs(left + a.area.width - b.area.width) < 1 &&
		Math.abs(top + a.area.height - b.area.height) < 1
	);
}

// Selectors improve framing only. A new site layout must not leave the user waiting for a QR.
async function locate(
	page: Page,
	options: InteractiveLoginOptions,
	onFrameBlocked?: (origin: string) => void,
): Promise<Region | undefined> {
	const viewport = page.viewport();
	if (!viewport) return;
	const challenge =
		options.verificationSelector &&
		(await visible(page, options.verificationSelector, "challenge"));
	const dialog =
		!challenge &&
		options.dialogSelector &&
		(await visible(page, options.dialogSelector, "challenge"));
	const region = challenge || dialog;
	if (region) {
		const { box, child } = region;
		if (child) {
			const parsed = URL.parse(child.url());
			const approved = parsed !== null && validPublicHttpsUrl(parsed);
			const origin = parsed?.origin ?? "";
			if (!approved && origin && origin !== "null") onFrameBlocked?.(origin);
			if (child.detached || !approved) return;
		}
		if (box.x + box.width <= viewport.width && box.y + box.height <= viewport.height)
			return {
				area: box,
				target: child ?? page.mainFrame(),
				kind: challenge ? "challenge" : "dialog",
			};
	}
	return {
		area: { x: 0, y: 0, width: viewport.width, height: viewport.height },
		target: page.mainFrame(),
		kind: "viewport",
	};
}

// No value, key handler or input selector leaves the host. The website owns focus and submission.
async function hasNumberTarget(page: Page, step: View) {
	const candidates = step.target === page.mainFrame() ? page.frames() : [step.target];
	for (const frame of candidates) {
		const main = frame === page.mainFrame();
		if (!main) {
			const parsed = URL.parse(frame.url());
			if (!parsed || !validPublicHttpsUrl(parsed)) continue;
		}
		if (
			await frame.evaluate(
				(bounds) => {
					type Field = {
						tagName: string;
						type: string;
						disabled: boolean;
						readOnly: boolean;
						checkVisibility(): boolean;
						getBoundingClientRect(): Box;
					};
					const doc = (
						globalThis as unknown as {
							document: {
								activeElement: Field | null;
								hasFocus(): boolean;
								elementFromPoint(x: number, y: number): unknown;
							};
						}
					).document;
					const field = doc.activeElement;
					if (
						!doc.hasFocus() ||
						field?.tagName !== "INPUT" ||
						field.disabled ||
						field.readOnly ||
						!["text", "tel", "number"].includes(field.type) ||
						!field.checkVisibility()
					)
						return false;
					const box = field.getBoundingClientRect();
					const x = box.x + box.width / 2,
						y = box.y + box.height / 2;
					return (
						doc.elementFromPoint(x, y) === field &&
						(!bounds ||
							(x >= bounds.x &&
								y >= bounds.y &&
								x < bounds.x + bounds.width &&
								y < bounds.y + bounds.height))
					);
				},
				main ? step.area : null,
			)
		)
			return true;
	}
	return false;
}

function readLoaderId(frame: Frame): string | undefined {
	const id = (frame as unknown as { _loaderId?: unknown })._loaderId;
	return typeof id === "string" && id.length > 0 ? id : undefined;
}

export async function runInteractiveLogin(
	page: Page,
	options: InteractiveLoginOptions,
	panel: LoginPanel,
	caller: AbortSignal,
	confirmation: Confirmation,
	ready: () => void,
	diagnostics?: InteractiveDiagnostics,
) {
	const captureSession = await openCaptureSession(page);
	const done = new AbortController();
	const signal = AbortSignal.any([caller, done.signal]);
	let generation = 0;
	let mainLoaderId = readLoaderId(page.mainFrame());
	let interrupt: (() => void) | undefined;
	let view = 0;
	let announced = false;
	let previous: string | undefined;
	let lastSent = Date.now();
	let lastCaptured = lastSent;
	let backpressured = false;
	let screen: View | undefined;
	let check: Check | undefined;
	let nextOpen = 0;
	let lastInput = 0;
	let lastCaptureTimeoutLog = 0;
	const seenFrameOrigins = new Set<string>();
	const frameBlocked = (origin: string) => {
		if (origin === "null" || seenFrameOrigins.size >= 12 || seenFrameOrigins.has(origin)) return;
		seenFrameOrigins.add(origin);
		panel.logger?.warn(logText("log.extension.browserLoginFrameBlocked"), {
			event: "extension.browser_login_frame_blocked",
			origin,
		});
	};
	const isMove = (event: LoginPanelInput) => event.type === "pointer" && event.phase === "move";
	const logIgnored = (inputType: string, reason: string) => {
		panel.logger?.warn(logText("log.extension.browserLoginInputIgnored"), {
			event: "extension.browser_login_input_ignored",
			inputType,
			reason,
		});
	};
	const onCaptureTimeout = () => {
		const now = Date.now();
		if (now - lastCaptureTimeoutLog < 5000) return;
		lastCaptureTimeoutLog = now;
		panel.logger?.warn(logText("log.extension.browserLoginCaptureTimeout"), {
			event: "extension.browser_login_capture_timeout",
		});
	};
	const valid = () =>
		!signal.aborted && !page.isClosed() && URL.parse(page.url())?.origin === panel.origin;
	function invalidate(notify = true) {
		generation++;
		interrupt?.();
		previous = undefined;
		backpressured = false;
		panel.handle = undefined;
		// The previous image can no longer accept input. Do not leave a dead QR
		// on the panel while a verification frame is changing documents.
		if (notify && screen && valid()) panel.send({ type: "waiting", check });
		if (screen?.held) {
			screen.held = false;
			void page.mouse.up().catch(() => {});
		}
		screen = undefined;
	}
	function navigated(frame: Frame) {
		if (frame === page.mainFrame()) {
			const nextLoaderId = readLoaderId(frame);
			if (nextLoaderId && mainLoaderId && nextLoaderId === mainLoaderId) return;
			mainLoaderId = nextLoaderId;
			invalidate();
			return;
		}
		if (frame === screen?.target) invalidate();
	}
	function detached(frame: Frame) {
		if (frame === page.mainFrame() || frame === screen?.target) invalidate();
	}
	function present(region: Region) {
		if (!mainLoaderId) mainLoaderId = readLoaderId(page.mainFrame());
		view = Math.max(view + 1, check?.view ?? 0);
		const step: View = { ...region, view, held: false };
		screen = step;
		if (diagnostics) diagnostics.regionKind = region.kind;
		if (confirmation.check) check = { view, status: check?.status ?? "ready" };
		const current = () => screen === step && valid();
		panel.handle = async (event) => {
			if (event.type !== "pointer" && event.type !== "key") return;
			if (event.view !== step.view) {
				if (!isMove(event)) logIgnored(event.type, "view_mismatch");
				return;
			}
			if (!current()) {
				if (!isMove(event)) logIgnored(event.type, "not_current");
				return;
			}
			lastInput = Date.now();
			const release =
				event.type === "pointer" && (event.phase === "up" || event.phase === "cancel");
			if (
				(!isMove(event) && !same(step, await locate(page, options, frameBlocked))) ||
				(await confirmation.changed?.()) ||
				!current()
			) {
				if (release && step.held) {
					step.held = false;
					await page.mouse.up().catch(() => {});
				}
				if (!isMove(event)) logIgnored(event.type, !current() ? "not_current" : "region_changed");
				return;
			}
			if (event.type === "key") {
				if (!(await hasNumberTarget(page, step))) {
					if (current()) logIgnored("key", "no_focus_target");
					return;
				}
				if (current()) await page.keyboard.press(event.key);
				return;
			}
			const wasHeld = step.held;
			await applyPointer(page, step, event, current, (reason) => logIgnored("pointer", reason));
			if (diagnostics) {
				if (event.phase === "down" && !wasHeld && step.held) {
					diagnostics.pointerDownCount++;
					diagnostics.lastPointer = {
						x: step.area.x + Math.min(step.area.width - 1, event.x * step.area.width),
						y: step.area.y + Math.min(step.area.height - 1, event.y * step.area.height),
					};
				} else if (event.phase === "up" && wasHeld && !step.held) {
					diagnostics.pointerUpCount++;
				} else if (event.phase === "cancel" && wasHeld && !step.held) {
					diagnostics.pointerCancelCount++;
				}
			}
		};
	}
	page.on("framenavigated", navigated);
	page.on("framedetached", detached);
	if (confirmation.check) {
		panel.check = (requested) => {
			if (!check || requested !== check.view || check.status === "checking" || !valid()) return;
			lastInput = Date.now();
			check = { view: requested, status: "checking" };
			invalidate(false);
			panel.send({ type: "waiting", check });
		};
	}
	async function poll() {
		if (check?.status === "checking") return false;
		const id = generation;
		const current = () => id === generation && valid();
		const region = await locate(page, options, frameBlocked);
		if (!current()) return false;
		if (!region) {
			if (screen) invalidate();
			return false;
		}
		const regionChanged = screen !== undefined && !same(screen, region);
		if (region.kind !== "viewport") nextOpen = Infinity;
		if (!lastInput && options.openSelector && Date.now() >= nextOpen) {
			// Open the login dialog only. Once the user takes over, never click on their behalf.
			if (
				await visible(page, options.openSelector, "click", undefined, () => current() && !lastInput)
			) {
				nextOpen = Date.now() + 4000;
				return false;
			}
		}
		const data = await capture(captureSession.get(), region.area, "jpeg", onCaptureTimeout);
		if (
			!data ||
			data.length > 1024 * 1024 ||
			!current() ||
			!same(region, await locate(page, options, frameBlocked))
		)
			return false;
		// Automatic mode stops even if login completed during capture.
		if (await confirmation.changed?.()) return true;
		if (!current()) return false;
		lastCaptured = Date.now();
		// A backlogged socket may drop images. Refresh even static content occasionally.
		if (!regionChanged && screen && previous === data && Date.now() - lastSent < 3000) return false;
		if (regionChanged) {
			if (screen?.held) {
				screen.held = false;
				void page.mouse.up().catch(() => {});
			}
			previous = undefined;
		}
		if (!screen || regionChanged) present(region);
		const sent =
			panel.send({
				type: "frame",
				interactive: true,
				view,
				image: "data:image/jpeg;base64," + data,
				check,
			}) !== false;
		backpressured = !sent;
		if (sent) {
			previous = data;
			lastSent = Date.now();
			if (!announced) {
				announced = true;
				ready();
			}
		}
		return false;
	}
	async function render() {
		while (valid()) {
			// A navigation invalidates the old read even when its promise is
			// still pending. The generation check also rejects late results.
			const changed = new Promise<false>((resolve) => {
				interrupt = () => resolve(false);
			});
			try {
				if (await Promise.race([poll(), changed])) return true;
			} catch (error) {
				if (
					valid() &&
					error instanceof Error &&
					/Could not find node with given id/i.test(error.message)
				) {
					// Transient DOM churn (e.g. hover popups/loading) must not flash waiting or bump view.
				} else if (
					!valid() ||
					!(error instanceof Error) ||
					!/Execution context was destroyed|Cannot find context with specified id|detached Frame/i.test(
						error.message,
					)
				) {
					throw error;
				} else {
					invalidate();
				}
			} finally {
				interrupt = undefined;
			}
			await delay(backpressured ? 400 : Date.now() - lastInput < 1500 ? 100 : 300, undefined, {
				signal,
			});
		}
		return false;
	}
	// Cookie reads use the browser context, independent of the renderer. A
	// stale document can block a selector query even after phone confirmation.
	async function monitor() {
		while (valid()) {
			await delay(400, undefined, { signal });
			if (view && (await confirmation.changed?.())) return true;
			if (confirmation.check && check?.status === "checking") {
				const result = await confirmation.check();
				if (!valid()) return false;
				if (result.ok || !["unauthorized", "unavailable", "timeout"].includes(result.code))
					return result;
				// A new check must remain possible even if the next render is
				// blocked on a document which is still changing.
				check = {
					view: check.view + 1,
					status: result.code === "unauthorized" ? "incomplete" : "retry",
				};
				panel.send({ type: "waiting", check });
				lastSent = Date.now();
				lastCaptured = lastSent;
				continue;
			}
			// Even a static screen is retransmitted every three seconds. If
			// the site swaps controls without navigating, retire the stuck read.
			const now = Date.now();
			if (screen && now - lastCaptured >= 5000) invalidate();
			if (now - lastSent >= 30_000) throw new Error("Login screen unavailable");
		}
		return false;
	}
	try {
		const verified = await Promise.race([render(), monitor()]);
		if (!verified || !view || !valid()) return false;
		panel.send({ type: "waiting" });
		return verified;
	} finally {
		done.abort();
		panel.check = undefined;
		invalidate(false);
		page.off("framenavigated", navigated);
		page.off("framedetached", detached);
		captureSession.close();
	}
}
