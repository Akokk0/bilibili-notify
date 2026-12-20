import { setTimeout as delay } from "node:timers/promises";
import type { InteractiveLoginOptions } from "@bilibili-notify/internal/extension";
import type { Frame, Page } from "puppeteer-core";
import { type Box, capture, equal, visible } from "./login-page.js";
import { applyPointer, type LoginPanel } from "./login-panel.js";

type Region = { area: Box; target: Frame; kind: "challenge" | "dialog" | "viewport" };
type View = Region & { view: number; held: boolean };

function same(a: Region | undefined, b: Region | undefined) {
	return !!a && !!b && a.target === b.target && a.kind === b.kind && equal(a.area, b.area);
}

// Selectors improve framing only. A new site layout must not leave the user waiting for a QR.
async function locate(page: Page, options: InteractiveLoginOptions): Promise<Region | undefined> {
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
		if (
			child &&
			(child.detached ||
				!options.verificationOrigins?.includes(URL.parse(child.url())?.origin ?? ""))
		)
			return;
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
async function hasNumberTarget(page: Page, step: View, options: InteractiveLoginOptions) {
	const candidates = step.target === page.mainFrame() ? page.frames() : [step.target];
	for (const frame of candidates) {
		const main = frame === page.mainFrame();
		if (!main && !options.verificationOrigins?.includes(URL.parse(frame.url())?.origin ?? ""))
			continue;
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

export async function runInteractiveLogin(
	page: Page,
	options: InteractiveLoginOptions,
	panel: LoginPanel,
	signal: AbortSignal,
	sessionChanged: () => Promise<boolean>,
	ready: () => void,
) {
	const session = await page.createCDPSession();
	let generation = 0;
	let view = 0;
	let previous: string | undefined;
	let lastSent = 0;
	let screen: View | undefined;
	let nextOpen = 0;
	let lastInput = 0;
	const valid = () =>
		!signal.aborted && !page.isClosed() && URL.parse(page.url())?.origin === panel.origin;
	function invalidate() {
		generation++;
		previous = undefined;
		panel.handle = undefined;
		if (screen?.held) void page.mouse.up().catch(() => {});
		screen = undefined;
	}
	function navigated(frame: Frame) {
		if (frame === page.mainFrame() || frame === screen?.target) invalidate();
	}
	function present(region: Region) {
		invalidate();
		const step: View = { ...region, view: ++view, held: false };
		screen = step;
		const current = () => screen === step && valid();
		panel.handle = async (event) => {
			if (
				(event.type !== "pointer" && event.type !== "key") ||
				event.view !== step.view ||
				!current()
			)
				return;
			lastInput = Date.now();
			if (!same(step, await locate(page, options)) || (await sessionChanged()) || !current())
				return;
			if (event.type === "key") {
				if ((await hasNumberTarget(page, step, options)) && current())
					await page.keyboard.press(event.key);
				return;
			}
			await applyPointer(page, step, event, current);
		};
	}
	page.on("framenavigated", navigated);
	page.on("framedetached", navigated);
	async function poll() {
		if (view && (await sessionChanged())) return true;
		const id = generation;
		const current = () => id === generation && valid();
		const region = await locate(page, options);
		if (!current()) return false;
		if (screen && !same(screen, region)) {
			invalidate();
			return false;
		}
		if (!region) return false;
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
		const data = await capture(session, region.area, "jpeg");
		if (
			!data ||
			data.length > 1024 * 1024 ||
			!current() ||
			!same(region, await locate(page, options))
		)
			return false;
		// Do not publish the first authenticated page, even if login completed during capture.
		if (await sessionChanged()) return true;
		if (!current()) return false;
		// A backlogged socket may drop images. Refresh even static content occasionally.
		if (screen && previous === data && Date.now() - lastSent < 3000) return false;
		const first = view === 0;
		if (!screen) present(region);
		previous = data;
		lastSent = Date.now();
		panel.send({ type: "frame", interactive: true, view, image: "data:image/jpeg;base64," + data });
		if (first) ready();
		return false;
	}
	try {
		while (valid()) {
			try {
				if (await poll()) {
					if (!view || !valid()) return false;
					panel.send({ type: "waiting" });
					return true;
				}
			} catch (error) {
				if (
					!valid() ||
					!(error instanceof Error) ||
					!/Execution context was destroyed|Cannot find context with specified id|detached Frame|Could not find node with given id/i.test(
						error.message,
					)
				)
					throw error;
				invalidate();
			}
			await delay(Date.now() - lastInput < 1500 ? 100 : 300, undefined, { signal });
		}
		return false;
	} finally {
		invalidate();
		page.off("framenavigated", navigated);
		page.off("framedetached", navigated);
		void session.detach().catch(() => {});
	}
}
