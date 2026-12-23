import type { CDPSession, ElementHandle, Frame, Page } from "puppeteer-core";

export type Box = { x: number; y: number; width: number; height: number };
type Scope = { selector: string; box: Box };
export type FieldAction = "click" | "pending" | "send" | "submit" | { digits: string };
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

function isStaleNodeError(error: unknown): boolean {
	return error instanceof Error && /Could not find node with given id/i.test(error.message);
}

// Prefer actionable controls over other substring matches, including SMS instructions.
async function sendCandidates(matches: ElementHandle[], selector: string) {
	if (!matches.length || (matches.length === 1 && !selector.includes("::-p-text("))) return matches;
	const labels = selector.split(",").map((s) => s.trim().match(/^::-p-text\(([^()]+)\)$/)?.[1]);
	const onlyText = labels.every(Boolean);
	const ranks = await Promise.all(
		matches.map(async (el) => {
			try {
				return await el.evaluate(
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
						if (
							e.closest('button,[role="button"],a[href],input[type="button"],input[type="submit"]')
						)
							return 3;
						if (e.ownerDocument.defaultView.getComputedStyle(e).cursor === "pointer") return 2;
						return 1;
					},
					onlyText ? labels : null,
				);
			} catch (error) {
				if (isStaleNodeError(error)) return 0;
				throw error;
			}
		}),
	);
	return matches
		.map((el, i) => ({ el, rank: ranks[i] ?? 0 }))
		.filter((m) => m.rank > 0)
		.sort((a, b) => b.rank - a.rank)
		.map((m) => m.el);
}

// Inspect the actual visible match. Login pages often mount the mobile and desktop
// layouts together, or insert an empty image before the QR has loaded.
export async function visible(
	page: Page | Frame,
	selector: string,
	action?: "qr" | "challenge" | FieldAction,
	within?: Scope,
	current: () => boolean = () => true,
) {
	const matches = await page.$$(selector);
	try {
		const send = action === "send" || action === "pending";
		const candidates = send ? await sendCandidates(matches, selector) : matches;
		for (const el of candidates) {
			try {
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
							checkVisibility(o: {
								visibilityProperty: boolean;
								opacityProperty: boolean;
							}): boolean;
							getBoundingClientRect(): { x: number; y: number; width: number; height: number };
							contains(n: unknown): boolean;
							parentElement: unknown;
							ownerDocument: { elementFromPoint(x: number, y: number): unknown };
						};
						if (
							!e.checkVisibility({ visibilityProperty: true, opacityProperty: true }) ||
							(mode !== "pending" &&
								(e.disabled ||
									((mode === "send" || mode === "submit") &&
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
				if (action === "click" || action === "submit" || send) {
					// The centre is already hit-tested. Scrolling first would wait for an
					// IntersectionObserver delivery that a minimized window can defer.
					const point = await loginPoint(el.frame, box);
					if (!point) continue;
					if (!current()) return;
					if (action !== "click") return { box, point, child: null };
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
					if (!current()) return;
					await el.type(action.digits);
				}
				return { box, child: action === "challenge" ? await el.contentFrame() : null };
			} catch (error) {
				if (isStaleNodeError(error)) continue;
				throw error;
			}
		}
	} finally {
		await Promise.all(matches.map((el) => el.dispose()));
	}
}

export function equal(a: Box | undefined, b: Box | undefined) {
	if (!a || !b) return a === b;
	return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

export type CaptureClient = Pick<CDPSession, "send">;

function isCaptureClient(value: unknown): value is CaptureClient {
	return (
		typeof value === "object" &&
		value !== null &&
		"send" in value &&
		typeof (value as { send?: unknown }).send === "function"
	);
}

function primaryClient(page: Page): CaptureClient | undefined {
	const frameClient = (page.mainFrame() as unknown as { client?: unknown }).client;
	if (isCaptureClient(frameClient)) return frameClient;
	const getClient = (page as unknown as { _client?: unknown })._client;
	if (typeof getClient === "function") {
		const pageClient = (getClient as () => unknown).call(page);
		if (isCaptureClient(pageClient)) return pageClient;
	}
	return undefined;
}

export async function openCaptureSession(
	page: Page,
): Promise<{ get: () => CaptureClient; close: () => void }> {
	if (primaryClient(page)) {
		return {
			get() {
				const client = primaryClient(page);
				if (!client) throw new Error("Primary CDP session unavailable");
				return client;
			},
			// Never detach the page's primary CDP session.
			close() {},
		};
	}
	const session = await page.createCDPSession();
	return {
		get: () => session,
		close: () => {
			void session.detach().catch(() => {});
		},
	};
}

// A screenshot requested while the site changes documents can wait for the
// entire protocol timeout. Drop that frame and inspect the new controls instead.
export async function capture(
	session: CaptureClient,
	box: Box,
	format: "jpeg" | "png",
	onTimeout?: () => void,
) {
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
			{ timeout: 3000 },
		);
		return data;
	} catch (error) {
		if (
			error instanceof Error &&
			(error.name === "TimeoutError" ||
				/Page\.captureScreenshot timed out|Unable to capture screenshot/.test(error.message))
		) {
			onTimeout?.();
			return;
		}
		throw error;
	}
}
