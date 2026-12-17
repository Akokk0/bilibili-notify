import { setTimeout as delay } from "node:timers/promises";
import type { LoginPanelEvent, LoginPanelInput } from "@bilibili-notify/contract";
import type { BrowserLoginRequest } from "@bilibili-notify/internal";
import type { BrowserLoginOptions } from "@bilibili-notify/internal/extension";
import type { CDPSession, ElementHandle, Frame, Page } from "puppeteer-core";

// The request is an identity capability. Extensions see only cancellation, never the socket.
export interface LoginPanel {
	origin: string;
	send: (event: LoginPanelEvent) => void;
	handle?: (input: LoginPanelInput) => Promise<void>;
}
const panels = new WeakMap<BrowserLoginRequest, LoginPanel>();
export function createLoginPanel(origin: string, signal: AbortSignal, send: LoginPanel["send"]) {
	const request = Object.freeze({ signal });
	const panel: LoginPanel = { origin, send };
	panels.set(request, panel);
	let pending = Promise.resolve();
	let queued = 0;
	let tail: { handle: LoginPanel["handle"]; event: LoginPanelInput } | undefined;
	return {
		request,
		input(event: LoginPanelInput) {
			const handle = panel.handle;
			if (!handle || signal.aborted) return;
			// Only combine adjacent, unprocessed moves on the same challenge.
			// A release must still fit even when Chromium is lagging behind.
			if (
				event.type === "pointer" &&
				event.phase === "move" &&
				tail?.handle === handle &&
				tail.event.type === "pointer" &&
				tail.event.phase === "move" &&
				tail.event.view === event.view
			) {
				tail.event = event;
				return;
			}
			const release =
				event.type === "pointer" && (event.phase === "up" || event.phase === "cancel");
			if (queued >= (release ? 96 : 95)) return;
			const item = { handle, event };
			tail = item;
			queued++;
			pending = pending
				.then(async () => {
					if (tail === item) tail = undefined;
					if (!signal.aborted && panel.handle === handle) await handle(item.event);
				})
				.catch(() => {})
				.finally(() => {
					queued--;
				});
		},
	};
}
export function takeLoginPanel(request: BrowserLoginRequest) {
	const panel = panels.get(request);
	panels.delete(request);
	return panel;
}

type Box = { x: number; y: number; width: number; height: number };
type Scope = { selector: string; box: Box };
type FieldAction = "click" | "pending" | "send" | "sendClick" | { digits: string };
const SEND_COOLDOWN_MS = 30_000;
const SEND_RESPONSE_MS = 5_000;

// SMS controls can be in a scaled verification iframe directly inside the login page.
// The embedded document reports CSS pixels before that transform. Check the hit in both documents.
async function loginPoint(frame: Frame, box: Box) {
	const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
	if (frame === frame.page().mainFrame()) return point;
	const iframe = await frame.frameElement();
	if (!iframe) return;
	try {
		return await iframe.evaluate((node, local) => {
			const el = node as unknown as {
				clientLeft: number;
				clientTop: number;
				offsetWidth: number;
				offsetHeight: number;
				getBoundingClientRect(): Box;
				ownerDocument: {
					defaultView: {
						getComputedStyle(el: unknown): { paddingLeft: string; paddingTop: string };
					};
					elementFromPoint(x: number, y: number): unknown;
				};
			};
			const rect = el.getBoundingClientRect();
			if (!el.offsetWidth || !el.offsetHeight) return;
			const style = el.ownerDocument.defaultView.getComputedStyle(el);
			const x =
				rect.x +
				((local.x + el.clientLeft + parseFloat(style.paddingLeft)) * rect.width) / el.offsetWidth;
			const y =
				rect.y +
				((local.y + el.clientTop + parseFloat(style.paddingTop)) * rect.height) / el.offsetHeight;
			if (el.ownerDocument.elementFromPoint(x, y) !== el) return;
			return { x, y };
		}, point);
	} finally {
		await iframe.dispose();
	}
}

// Prefer actionable controls over other substring matches, including SMS instructions.
async function sendCandidates(matches: ElementHandle[], selector: string) {
	if (!matches.length || (matches.length === 1 && !selector.includes("::-p-text("))) return matches;
	const labels = selector.split(",").map((s) => s.trim().match(/^::-p-text\(([^()]+)\)$/)?.[1]);
	const onlyText = labels.every(Boolean);
	const ranks = await Promise.all(
		matches.map((el) =>
			el.evaluate(
				(node, names) => {
					const e = node as unknown as {
						textContent: string | null;
						closest(css: string): unknown;
						ownerDocument: {
							defaultView: { getComputedStyle(el: unknown): { cursor: string } };
						};
					};
					// Text selectors match substrings, including help links and countdowns.
					// A clickable ancestor alone does not make those a send action.
					if (names && !names.includes(e.textContent?.trim())) return 0;
					if (e.closest('button,[role="button"],a[href],input[type="button"],input[type="submit"]'))
						return 3;
					if (e.ownerDocument.defaultView.getComputedStyle(e).cursor === "pointer") return 2;
					return 1;
				},
				onlyText ? labels : null,
			),
		),
	);
	return matches
		.map((el, i) => ({ el, rank: ranks[i] ?? 0 }))
		.filter((m) => m.rank > 0)
		.sort((a, b) => b.rank - a.rank)
		.map((m) => m.el);
}

// Inspect the actual visible match. Login pages often mount the mobile and desktop
// layouts together, or insert an empty image before the QR has loaded.
async function visible(
	page: Page | Frame,
	selector: string,
	action?: "qr" | "challenge" | FieldAction,
	within?: Scope,
) {
	const matches = await page.$$(selector);
	try {
		const send = action === "send" || action === "sendClick" || action === "pending";
		const candidates = send ? await sendCandidates(matches, selector) : matches;
		for (const el of candidates) {
			if (within) {
				const inside = await el.evaluate((node, { selector, box }: Scope) => {
					type Parent = { contains(n: unknown): boolean; getBoundingClientRect(): Box };
					const doc = (
						node as unknown as {
							ownerDocument: { querySelectorAll(css: string): ArrayLike<Parent> };
						}
					).ownerDocument;
					return Array.from(doc.querySelectorAll(selector)).some((panel) => {
						if (!panel.contains(node)) return false;
						const rect = panel.getBoundingClientRect();
						return (
							rect.x === box.x &&
							rect.y === box.y &&
							rect.width === box.width &&
							rect.height === box.height
						);
					});
				}, within);
				if (!inside) continue;
			}
			const box = await el.evaluate(
				(node, mode) => {
					const qr = mode === "qr";
					const e = node as unknown as {
						tagName: string;
						naturalWidth: number;
						naturalHeight: number;
						type: string;
						disabled: boolean;
						closest(css: string): unknown;
						checkVisibility(o: { visibilityProperty: boolean; opacityProperty: boolean }): boolean;
						getBoundingClientRect(): { x: number; y: number; width: number; height: number };
						contains(n: unknown): boolean;
						parentElement: unknown;
						ownerDocument: { elementFromPoint(x: number, y: number): unknown };
					};
					if (
						!e.checkVisibility({ visibilityProperty: true, opacityProperty: true }) ||
						(mode !== "pending" &&
							(e.disabled ||
								((mode === "send" || mode === "sendClick") &&
									e.closest(':disabled,[aria-disabled="true"],[inert]'))))
					)
						return;
					const { x, y, width, height } = e.getBoundingClientRect();
					if (x < 0 || y < 0 || width < 8 || height < 8 || width > 1280 || height > 1024) return;
					if (!qr && !e.contains(e.ownerDocument.elementFromPoint(x + width / 2, y + height / 2)))
						return;
					if (qr) {
						// A non-interactive QR may put a logo over the centre. Check the corners
						// against the foreground, including images with pointer-events disabled.
						for (const dx of [0.15, 0.85])
							for (const dy of [0.15, 0.85]) {
								const top = e.ownerDocument.elementFromPoint(x + width * dx, y + height * dy);
								if (!top || (!e.contains(top) && top !== e.parentElement)) return;
							}
						if (e.tagName === "IMG" && (!e.naturalWidth || !e.naturalHeight)) return;
						if (
							width < 48 ||
							height < 48 ||
							Math.abs(width - height) > Math.max(width, height) * 0.25
						)
							return;
					}
					return { x, y, width, height };
				},
				typeof action === "string" ? action : undefined,
			);
			if (!box) continue;
			if (action === "click" || send) {
				// The centre is already hit-tested. Scrolling first would wait for an
				// IntersectionObserver delivery that a minimized window can defer.
				const point = await loginPoint(el.frame, box);
				if (!point) continue;
				if (action === "click" || action === "sendClick")
					await el.frame.page().mouse.click(point.x, point.y);
			} else if (typeof action === "object") {
				const ready = await el.evaluate((node) => {
					const input = node as unknown as { tagName: string; type: string; select(): void };
					if (input.tagName !== "INPUT" || !["text", "tel", "number"].includes(input.type))
						return false;
					input.select();
					return true;
				});
				if (!ready) continue;
				await el.type(action.digits);
			}
			return { box, child: action === "challenge" ? await el.contentFrame() : null };
		}
	} finally {
		await Promise.all(matches.map((el) => el.dispose()));
	}
}

function equal(a: Box | undefined, b: Box | undefined) {
	if (!a || !b) return a === b;
	return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

// A screenshot requested while the site changes documents can wait for the
// entire protocol timeout. Drop that frame and inspect the new controls instead.
async function capture(session: CDPSession, box: Box, format: "jpeg" | "png") {
	try {
		const { data } = await session.send(
			"Page.captureScreenshot",
			{
				format,
				...(format === "jpeg" ? { quality: 68 } : {}),
				clip: { ...box, scale: 1 },
				captureBeyondViewport: false,
				fromSurface: true,
			},
			{ timeout: 1500 },
		);
		return data;
	} catch (error) {
		if (
			error instanceof Error &&
			(error.name === "TimeoutError" ||
				/Page\.captureScreenshot timed out|Unable to capture screenshot/.test(error.message))
		)
			return;
		throw error;
	}
}

// Coordinates are relative to a currently visible challenge. No page-wide input.
export async function runLoginPanel(
	page: Page,
	options: BrowserLoginOptions,
	panel: LoginPanel,
	signal: AbortSignal,
	lifetime: number,
	show: (qr: { dataUrl: string; expiresAt: string }) => void,
	watchSession?: () => Promise<() => Promise<boolean>>,
) {
	const session = await page.createCDPSession();
	let sessionChanged: (() => Promise<boolean>) | undefined;
	let deadline = Date.now() + 180000;
	let qrShown = false,
		openDelay = 3500,
		nextOpen = 0,
		smsFrame: Frame | undefined,
		smsOrigin: string | undefined,
		smsArea: Box | undefined,
		smsStatus = "";
	let view = 0;
	let documentId = 0;
	let lastSend = 0;
	let watchingSendView: number | undefined;
	let lastCode = 0;
	let challengeFrame: Frame | null = null;
	let box: Box | undefined;
	let held = false;
	let waiting = false;
	const challenge = options.verificationSelector;
	const getChallenge = () => (challenge ? visible(page, challenge, "challenge") : undefined);
	const allowed = (frame: Frame, origin: string) =>
		!frame.detached &&
		URL.parse(frame.url())?.origin === origin &&
		(frame === page.mainFrame()
			? origin === panel.origin
			: options.verificationOrigins?.includes(origin));
	const valid = () => !signal.aborted && URL.parse(page.url())?.origin === panel.origin;
	// A frame object survives a reload. Clear its queued actions even if the
	// new document renders the very same controls at the same coordinates.
	function resetDocument(frame: Frame) {
		if (frame !== page.mainFrame() && frame !== smsFrame && frame !== challengeFrame) return;
		documentId++;
		panel.handle = undefined;
		smsFrame = undefined;
		challengeFrame = null;
		box = undefined;
		if (held) void page.mouse.up().catch(() => {});
		held = false;
		if (qrShown && !waiting) panel.send({ type: "waiting" });
		waiting = true;
	}
	page.on("framenavigated", resetDocument);
	page.on("framedetached", resetDocument);
	async function poll() {
		const id = documentId;
		const currentDocument = () => id === documentId && valid();
		// A background tab may keep the previous QR or SMS screen painted after
		// the official site confirms login. Only a newly set account marker counts.
		if (await sessionChanged?.()) return true;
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
		const field = (selector: string, action?: FieldAction) =>
			visible(target, selector, action, scope);
		const form = qrShown && !qr && sms && origin && allowed(target, origin);
		const canVerify = !!(form && (await field(sms.input)));
		const phoneRequired = !!(form && sms.phone && (await field(sms.phone)));
		if (form && (canVerify || phoneRequired)) {
			// Some sites enable Send only after the user supplies their bound number.
			const sendAvailable = !!(await field(sms.send, phoneRequired ? "pending" : "send"));
			const error = !!sms.error && !!(await field(sms.error));
			if (!currentDocument()) return;
			if (smsFrame !== target || smsOrigin !== origin || !equal(smsArea, scope?.box)) {
				if (held) await page.mouse.up();
				held = false;
				box = undefined;
				waiting = false;
				challengeFrame = null;
				smsFrame = target;
				smsOrigin = origin;
				smsArea = scope?.box;
				smsStatus = "";
				deadline = Date.now() + 180000;
				view++;
				const active = async () => {
					const foreground = await getChallenge();
					return (
						currentDocument() &&
						allowed(target, origin) &&
						(scope
							? foreground && !foreground.child && equal(scope.box, foreground.box)
							: foreground
								? foreground.child === target
								: target === page.mainFrame())
					);
				};
				panel.handle = async (event) => {
					if (event.view !== view || !(await active())) return;
					if (event.type === "send" && Date.now() - lastSend > SEND_COOLDOWN_MS) {
						if (sms.phone && (await field(sms.phone))) {
							if (!event.phone || !/^\d{6,15}$/.test(event.phone) || !currentDocument()) return;
							if (!(await field(sms.phone, { digits: event.phone })) || !(await active())) return;
						} else if (event.phone !== undefined || !(await field(sms.input))) return;
						if (!currentDocument() || !(await field(sms.send, "sendClick"))) return;
						lastSend = Date.now();
						watchingSendView = event.view;
					} else if (
						event.type === "code" &&
						/^\d{4,8}$/.test(event.code) &&
						Date.now() - lastCode > 1200
					) {
						lastCode = Date.now();
						if ((await field(sms.input, { digits: event.code })) && (await active()))
							await field(sms.submit, "click");
					}
				};
			}
			// The cooldown prevents duplicate clicks. It does not confirm SMS delivery.
			const elapsed = Date.now() - lastSend;
			const canSend = sendAvailable && elapsed > SEND_COOLDOWN_MS;
			if (!sendAvailable || error || canSend || watchingSendView !== view)
				watchingSendView = undefined;
			const sendState =
				watchingSendView === view
					? elapsed < SEND_RESPONSE_MS
						? "waiting"
						: "unconfirmed"
					: undefined;
			const key = [canSend, error, phoneRequired, canVerify, sendState].join();
			if (smsStatus !== key) {
				smsStatus = key;
				panel.send({ type: "sms", view, canSend, error, phoneRequired, canVerify, sendState });
			}
			await delay(350, undefined, { signal });
			return;
		}
		if (!currentDocument()) return;
		if (smsFrame) {
			smsFrame = undefined;
			smsOrigin = undefined;
			panel.handle = undefined;
			waiting = true;
			panel.send({ type: "waiting" });
		}
		const region = current?.box;
		if (region) {
			const sameChallenge = async () => {
				const next = await getChallenge();
				return next?.child === current.child && equal(next?.box, region) && currentDocument();
			};
			if (!equal(box, region) || challengeFrame !== current.child) {
				challengeFrame = current.child;
				waiting = false;
				if (held) await page.mouse.up();
				held = false;
				box = region;
				view++;
				panel.handle = async (event) => {
					if (
						!currentDocument() ||
						event.type !== "pointer" ||
						event.view !== view ||
						!(await sameChallenge())
					)
						return;
					const { x, y, phase } = event;
					if (!(x >= 0 && x <= 1 && y >= 0 && y <= 1)) return;
					if (phase === "cancel") {
						if (held) await page.mouse.up();
						held = false;
						return;
					}
					if (phase === "down" ? held : !held) return;
					await page.mouse.move(
						region.x + Math.min(region.width - 1, x * region.width),
						region.y + Math.min(region.height - 1, y * region.height),
					);
					if (!currentDocument() || event.view !== view) return;
					if (phase === "down") {
						await page.mouse.down();
						held = true;
					}
					if (phase === "up") {
						await page.mouse.up();
						held = false;
					}
				};
			}
			const jpeg = await capture(session, region, "jpeg");
			if (jpeg && jpeg.length <= 1024 * 1024 && (await sameChallenge()))
				panel.send({ type: "frame", view, image: `data:image/jpeg;base64,${jpeg}` });
			await delay(95, undefined, { signal });
			return;
		}
		if (box) {
			box = undefined;
			challengeFrame = null;
			panel.handle = undefined;
			if (held) await page.mouse.up();
			held = false;
			panel.send({ type: "waiting" });
			waiting = true;
		}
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
			(await visible(page, options.openSelector, "click"))
		) {
			// The login button can appear seconds before its handler is mounted.
			// Back off until the QR deadline instead of exhausting retries during page load.
			nextOpen = Date.now() + openDelay;
			openDelay = Math.min(openDelay + 500, 15000);
		}
		if (qr && (!qrShown || waiting)) {
			const image = await capture(session, qr, "png");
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
					deadline = Date.now() + lifetime;
				}
				const dataUrl = `data:image/png;base64,${image}`,
					expiresAt = new Date(deadline).toISOString();
				panel.send({ type: "qr", image: dataUrl, expiresAt });
				show({ dataUrl, expiresAt });
				qrShown = true;
				waiting = false;
			}
		} else if (!qr && qrShown && !waiting) {
			panel.send({ type: "waiting" });
			waiting = true;
		}
		await delay(230, undefined, { signal });
	}
	try {
		while (valid() && Date.now() < deadline) {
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
	} finally {
		page.off("framenavigated", resetDocument);
		page.off("framedetached", resetDocument);
		panel.handle = undefined;
		await session.detach().catch(() => {});
	}
}
