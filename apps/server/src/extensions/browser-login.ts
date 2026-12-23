import { fail, type Logger, ok, type Result } from "@bilibili-notify/internal";
import type {
	BrowserLoginOptions,
	ExtensionContext,
	InteractiveLoginOptions,
} from "@bilibili-notify/internal/extension";
import type { Browser, Page } from "puppeteer-core";
import { logText, t } from "../i18n/index.js";
import { createCookieSession, isSessionCookie } from "./cookie-session.js";
import { type InteractiveDiagnostics, runInteractiveLogin } from "./login-interactive.js";
import { runLoginPanel, takeLoginPanel } from "./login-panel.js";
import { validPublicHttpsUrl } from "./login-url.js";

export type LaunchLoginBrowser = () => Promise<Pick<Browser, "newPage" | "close">>;
type Login = Pick<ExtensionContext, "beginBrowserLogin" | "beginInteractiveLogin">;
type Completion = Result<{ cookieSnapshot: string }>;
type Started = Result<{
	qr?: { dataUrl: string; expiresAt: string };
	completion: Promise<Completion>;
}>;
type Flow =
	| { interactive: true; options: InteractiveLoginOptions }
	| { interactive: false; options: BrowserLoginOptions };
const DEFAULT_QR_MS = 60_000;
const CRITICAL_BLOCKED_TYPES = new Set(["document", "script", "xhr", "fetch", "websocket"]);

// The server is built without lib.dom. Only these fields are read inside the login page.
type LoginWindow = {
	document: {
		querySelector(css: string): {
			src?: string;
			naturalWidth: number;
			naturalHeight: number;
			checkVisibility(options?: { visibilityProperty: boolean }): boolean;
			getBoundingClientRect(): { width: number; height: number };
		} | null;
	};
};

function failure(
	code: "unavailable" | "timeout" | "indeterminate" | "not_configured" | "conflict" | "invalid",
) {
	return fail(code, t("sources.auth.operationFailed"));
}

// Prevent sites from triggering OS external-protocol confirmation dialogs (e.g. bitbrowser://)
// that modally lock all input on Linux containers without xdg-utils.
async function blockExternalProtocols(page: Page) {
	await page.evaluateOnNewDocument(() => {
		type MetaEl = { httpEquiv: string; content: string };
		type ClickEvent = {
			target: {
				closest?: (selector: string) => { getAttribute: (name: string) => string | null } | null;
			} | null;
			preventDefault: () => void;
		};
		type Observer = {
			observe: (target: unknown, options: { childList: boolean; subtree: boolean }) => void;
			disconnect: () => void;
		};
		type BrowserGlobal = {
			location?: { protocol?: string; href?: string };
			document?: {
				head: { prepend: (node: MetaEl) => void } | null;
				createElement: (tag: string) => MetaEl;
			};
			MutationObserver?: new (callback: () => void) => Observer;
			addEventListener?: (
				type: string,
				listener: (ev: ClickEvent) => void,
				capture?: boolean,
			) => void;
		};
		const win = globalThis as unknown as BrowserGlobal;
		const doc = win.document;
		if (win.location?.protocol !== "https:" || !doc) return;
		let injected = false;
		const inject = () => {
			if (injected || !doc.head) return injected;
			injected = true;
			const meta = doc.createElement("meta");
			meta.httpEquiv = "Content-Security-Policy";
			meta.content = "frame-src https: data: blob:";
			doc.head.prepend(meta);
			return true;
		};
		if (!inject() && win.MutationObserver) {
			const observer = new win.MutationObserver(() => {
				if (inject()) observer.disconnect();
			});
			observer.observe(doc, { childList: true, subtree: true });
		}
		win.addEventListener?.(
			"click",
			(ev) => {
				const anchor = ev.target?.closest?.("a[href]");
				const href = anchor?.getAttribute("href");
				if (!href) return;
				try {
					const dest = new URL(href, win.location?.href);
					if (
						!["https:", "http:", "about:", "blob:", "data:", "javascript:"].includes(dest.protocol)
					)
						ev.preventDefault();
				} catch {}
			},
			true,
		);
	});
}

async function restrict(page: Page, url: URL, blocked: AbortController, logger: Logger) {
	const seenCritical = new Set<string>();
	const seenOther = new Set<string>();
	await page.setBypassServiceWorker(true);
	await blockExternalProtocols(page);
	await page.setRequestInterception(true);
	page.on("request", (req) => {
		const dest = URL.parse(req.url());
		const navigation = req.isNavigationRequest();
		const mainFrame = req.frame() === page.mainFrame();
		const resourceType = req.resourceType();
		const blobOrigin = dest?.protocol === "blob:" ? URL.parse(dest.origin) : null;
		const embeddedSubresource =
			!navigation &&
			((dest?.protocol === "data:" && resourceType !== "document") ||
				(blobOrigin !== null && validPublicHttpsUrl(blobOrigin)));
		const permitted =
			dest !== null &&
			(navigation
				? validPublicHttpsUrl(dest) &&
					(mainFrame ? dest.origin === url.origin : req.frame() !== null)
				: validPublicHttpsUrl(dest, resourceType === "websocket") || embeddedSubresource);
		if (!permitted) {
			if (!(!navigation && dest?.protocol === "chrome-extension:")) {
				const origin = dest?.origin ?? "invalid";
				const key = `${origin}|${resourceType}|${navigation ? 1 : 0}|${mainFrame ? 1 : 0}`;
				const critical = navigation || CRITICAL_BLOCKED_TYPES.has(resourceType);
				const bucket = critical ? seenCritical : seenOther;
				const cap = critical ? 48 : 24;
				if (bucket.size < cap && !bucket.has(key)) {
					bucket.add(key);
					logger.warn(logText("log.extension.browserLoginRequestBlocked"), {
						event: "extension.browser_login_request_blocked",
						origin,
						...(origin === "null" && dest?.protocol ? { protocol: dest.protocol } : {}),
						resourceType,
						navigation,
						mainFrame,
					});
				}
			}
			if (navigation && mainFrame) blocked.abort();
		}
		void (permitted ? req.continue({}, 0) : req.abort()).catch(() => {});
	});
}

async function loginCookies(page: Page, origin: URL, names?: readonly string[]) {
	return (await page.browserContext().cookies()).flatMap((cookie) => {
		const hostOnly = !cookie.domain.startsWith(".");
		const domain = hostOnly ? cookie.domain : cookie.domain.slice(1);
		if (
			cookie.partitionKey ||
			(names && !names.includes(cookie.name)) ||
			(domain !== origin.hostname && (hostOnly || !origin.hostname.endsWith(`.${domain}`)))
		)
			return [];
		const entry = {
			key: cookie.name,
			value: cookie.value,
			domain,
			hostOnly,
			path: cookie.path,
			httpOnly: cookie.httpOnly,
			secure: cookie.secure,
			sameSite: cookie.sameSite?.toLowerCase(),
			expires: cookie.session ? "Infinity" : new Date(cookie.expires * 1000).toJSON(),
		};
		// A site can set auxiliary cookies that Chromium accepts but our HTTP
		// client cannot send. Never let one such entry discard a valid login.
		return isSessionCookie(entry) ? [entry] : [];
	});
}

// Compare only the named markers for this login. Cookie values stay with
// the browser session and are never passed to the interactive panel.
function watchSession(page: Page, url: URL, names?: readonly string[]) {
	if (!names?.length) return;
	const markers = async () =>
		(await loginCookies(page, url, names))
			.filter((cookie) => cookie.value && url.pathname.startsWith(cookie.path))
			.map((cookie) => `${cookie.key}=${cookie.value}`);
	return async () => {
		const initial = new Set(await markers());
		return async () => (await markers()).some((value) => !initial.has(value));
	};
}

async function snapshot(
	page: Page,
	origin: URL,
	redact: (value: string) => void,
	signal: AbortSignal,
	required?: readonly string[],
): Promise<Completion> {
	const cookies = await loginCookies(page, origin);
	if (
		required &&
		!cookies.some((c) => c.value && required.includes(c.key) && origin.pathname.startsWith(c.path))
	)
		return fail("unauthorized", t("sources.auth.verificationFailed"));
	if (!cookies.length) return failure("unavailable");
	const jar = createCookieSession(JSON.stringify({ cookies }), redact, signal);
	return ok({ cookieSnapshot: jar.snapshot() });
}

function roundBox(
	value: unknown,
): { x: number; y: number; width: number; height: number } | undefined {
	if (!value || typeof value !== "object") return;
	const { x, y, width, height } = value as Record<string, unknown>;
	if (
		typeof x !== "number" ||
		!Number.isFinite(x) ||
		typeof y !== "number" ||
		!Number.isFinite(y) ||
		typeof width !== "number" ||
		!Number.isFinite(width) ||
		typeof height !== "number" ||
		!Number.isFinite(height)
	)
		return;
	return {
		x: Math.round(x),
		y: Math.round(y),
		width: Math.round(width),
		height: Math.round(height),
	};
}

function roundViewport(
	value: unknown,
): { width: number; height: number; scrollX: number; scrollY: number } | undefined {
	if (!value || typeof value !== "object") return;
	const { width, height, scrollX, scrollY } = value as Record<string, unknown>;
	if (
		typeof width !== "number" ||
		!Number.isFinite(width) ||
		typeof height !== "number" ||
		!Number.isFinite(height) ||
		typeof scrollX !== "number" ||
		!Number.isFinite(scrollX) ||
		typeof scrollY !== "number" ||
		!Number.isFinite(scrollY)
	)
		return;
	return {
		width: Math.round(width),
		height: Math.round(height),
		scrollX: Math.round(scrollX),
		scrollY: Math.round(scrollY),
	};
}

interface DomInputEntry {
	x: number;
	y: number;
	tag: string;
	trusted: boolean;
}

interface DomInputSnapshot {
	downCount: number;
	clickCount: number;
	lastDown?: DomInputEntry;
	lastClick?: DomInputEntry;
}

function sanitizeDomInputEntry(value: unknown): DomInputEntry | undefined {
	if (!value || typeof value !== "object") return;
	const { x, y, tag, trusted } = value as Record<string, unknown>;
	if (
		typeof x !== "number" ||
		!Number.isFinite(x) ||
		typeof y !== "number" ||
		!Number.isFinite(y) ||
		typeof tag !== "string" ||
		!/^[A-Z0-9-]{1,32}$/.test(tag) ||
		typeof trusted !== "boolean"
	)
		return;
	return { x: Math.round(x), y: Math.round(y), tag, trusted };
}

function sanitizeDomInput(value: unknown): DomInputSnapshot | undefined {
	if (!value || typeof value !== "object") return;
	const { downCount, clickCount, lastDown, lastClick } = value as Record<string, unknown>;
	if (
		typeof downCount !== "number" ||
		!Number.isInteger(downCount) ||
		downCount < 0 ||
		typeof clickCount !== "number" ||
		!Number.isInteger(clickCount) ||
		clickCount < 0
	)
		return;
	const down = sanitizeDomInputEntry(lastDown);
	const click = sanitizeDomInputEntry(lastClick);
	return {
		downCount,
		clickCount,
		...(down ? { lastDown: down } : {}),
		...(click ? { lastClick: click } : {}),
	};
}

function roundOuter(value: unknown): { width: number; height: number } | undefined {
	if (!value || typeof value !== "object") return;
	const { width, height } = value as Record<string, unknown>;
	if (
		typeof width !== "number" ||
		!Number.isFinite(width) ||
		typeof height !== "number" ||
		!Number.isFinite(height)
	)
		return;
	return { width: Math.round(width), height: Math.round(height) };
}

async function installDomInputProbe(page: Page) {
	try {
		await page.evaluate(() => {
			type ProbeState = {
				downCount: number;
				clickCount: number;
				lastDown?: { x: number; y: number; tag: string; trusted: boolean };
				lastClick?: { x: number; y: number; tag: string; trusted: boolean };
			};
			type MouseEv = {
				clientX: number;
				clientY: number;
				isTrusted: boolean;
				target: { tagName?: string } | null;
			};
			const win = globalThis as unknown as Record<symbol, ProbeState | undefined> & {
				addEventListener(
					type: string,
					listener: (ev: MouseEv) => void,
					options: { capture: boolean; passive: boolean },
				): void;
			};
			const key = Symbol.for("__bnLoginProbe");
			if (win[key]) return;
			const state: ProbeState = { downCount: 0, clickCount: 0 };
			win[key] = state;
			win.addEventListener(
				"mousedown",
				(ev) => {
					state.downCount++;
					state.lastDown = {
						x: ev.clientX,
						y: ev.clientY,
						tag: typeof ev.target?.tagName === "string" ? ev.target.tagName : "UNKNOWN",
						trusted: ev.isTrusted === true,
					};
				},
				{ capture: true, passive: true },
			);
			win.addEventListener(
				"click",
				(ev) => {
					state.clickCount++;
					state.lastClick = {
						x: ev.clientX,
						y: ev.clientY,
						tag: typeof ev.target?.tagName === "string" ? ev.target.tagName : "UNKNOWN",
						trusted: ev.isTrusted === true,
					};
				},
				{ capture: true, passive: true },
			);
		});
	} catch {
		// Diagnostic observer must never interrupt login.
	}
}

async function probeHit(
	page: Page,
	point: { x: number; y: number },
): Promise<
	| {
			tag: string;
			fullViewport: boolean;
			point: { x: number; y: number };
			rect?: { x: number; y: number; width: number; height: number };
			cursor?: string;
			viewport?: { width: number; height: number; scrollX: number; scrollY: number };
			outer?: { width: number; height: number };
			dpr?: number;
			hasFocus?: boolean;
			activeTag?: string;
			domInput?: DomInputSnapshot;
			iframeOrigin?: string;
	  }
	| undefined
> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		const raw = await Promise.race([
			page
				.evaluate((p: { x: number; y: number }) => {
					const win = globalThis as unknown as Record<symbol, unknown> & {
						innerWidth: number;
						innerHeight: number;
						outerWidth: number;
						outerHeight: number;
						devicePixelRatio: number;
						scrollX: number;
						scrollY: number;
						getComputedStyle(el: unknown): { cursor: string };
						document: {
							hasFocus(): boolean;
							activeElement: { tagName: string } | null;
							elementFromPoint(
								x: number,
								y: number,
							): {
								tagName: string;
								getAttribute(name: string): string | null;
								getBoundingClientRect(): { x: number; y: number; width: number; height: number };
							} | null;
						};
					};
					const el = win.document.elementFromPoint(p.x, p.y);
					if (!el) return null;
					const rect = el.getBoundingClientRect();
					return {
						tag: el.tagName,
						fullViewport:
							rect.width >= win.innerWidth * 0.9 && rect.height >= win.innerHeight * 0.9,
						rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
						cursor: win.getComputedStyle(el).cursor,
						viewport: {
							width: win.innerWidth,
							height: win.innerHeight,
							scrollX: win.scrollX,
							scrollY: win.scrollY,
						},
						outer: { width: win.outerWidth, height: win.outerHeight },
						dpr: win.devicePixelRatio,
						hasFocus: win.document.hasFocus(),
						activeTag: win.document.activeElement?.tagName,
						domInput: win[Symbol.for("__bnLoginProbe")],
						...(el.tagName === "IFRAME" ? { iframeSrc: el.getAttribute("src") ?? undefined } : {}),
					};
				}, point)
				.catch(() => null),
			new Promise<null>((resolve) => {
				timer = setTimeout(() => resolve(null), 1500);
			}),
		]);
		if (
			!raw ||
			typeof raw !== "object" ||
			typeof raw.tag !== "string" ||
			!/^[A-Z0-9-]{1,32}$/.test(raw.tag)
		)
			return;
		const rect = roundBox(raw.rect);
		const cursor =
			typeof raw.cursor === "string" && /^[a-z-]{1,24}$/.test(raw.cursor) ? raw.cursor : undefined;
		const viewport = roundViewport(raw.viewport);
		const outer = roundOuter(raw.outer);
		const dpr =
			typeof raw.dpr === "number" && Number.isFinite(raw.dpr) && raw.dpr > 0
				? Math.round(raw.dpr * 100) / 100
				: undefined;
		const hasFocus = typeof raw.hasFocus === "boolean" ? raw.hasFocus : undefined;
		const activeTag =
			typeof raw.activeTag === "string" && /^[A-Z0-9-]{1,32}$/.test(raw.activeTag)
				? raw.activeTag
				: undefined;
		const domInput = sanitizeDomInput(raw.domInput);
		const iframeOrigin =
			raw.tag === "IFRAME" && typeof raw.iframeSrc === "string"
				? URL.parse(raw.iframeSrc, page.url())?.origin
				: undefined;
		return {
			tag: raw.tag,
			fullViewport: raw.fullViewport === true,
			point: { x: Math.round(point.x), y: Math.round(point.y) },
			...(rect ? { rect } : {}),
			...(cursor ? { cursor } : {}),
			...(viewport ? { viewport } : {}),
			...(outer ? { outer } : {}),
			...(dpr !== undefined ? { dpr } : {}),
			...(hasFocus !== undefined ? { hasFocus } : {}),
			...(activeTag ? { activeTag } : {}),
			...(domInput ? { domInput } : {}),
			...(iframeOrigin ? { iframeOrigin } : {}),
		};
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
}

// Bound the cookie read and account request together. A stalled check must
// not consume the whole login window, even if the callback ignores abort.
async function checkSnapshot(
	page: Page,
	url: URL,
	redact: (value: string) => void,
	parent: AbortSignal,
	names: readonly string[],
	check: NonNullable<InteractiveLoginOptions["checkSession"]>,
	logger: Logger,
	diagnostics: InteractiveDiagnostics,
): Promise<Completion> {
	const signal = AbortSignal.any([parent, AbortSignal.timeout(20_000)]);
	let logged = false;
	async function logFailed(code: string) {
		if (logged || parent.aborted) return;
		logged = true;
		const cookies = await loginCookies(page, url).catch(() => []);
		const hasRequiredCookie = cookies.some(
			(c) => c.value && names.includes(c.key) && url.pathname.startsWith(c.path),
		);
		const cookieNames = [...new Set(cookies.map((c) => c.key))].sort().slice(0, 30);
		let frameOrigins: string[] = [];
		try {
			frameOrigins = [...new Set(page.frames().map((f) => URL.parse(f.url())?.origin ?? "invalid"))]
				.sort()
				.slice(0, 10);
		} catch {
			frameOrigins = [];
		}
		const lastHit = diagnostics.lastPointer
			? await probeHit(page, diagnostics.lastPointer)
			: undefined;
		logger.warn(logText("log.extension.browserLoginCheckFailed"), {
			event: "extension.browser_login_check_failed",
			code,
			hasRequiredCookie,
			cookieNames,
			regionKind: diagnostics.regionKind,
			frameOrigins,
			pointerDownCount: diagnostics.pointerDownCount,
			pointerUpCount: diagnostics.pointerUpCount,
			pointerCancelCount: diagnostics.pointerCancelCount,
			popupClosedCount: diagnostics.popupClosedCount,
			...(lastHit ? { lastHit } : {}),
		});
	}
	const expired = new Promise<Completion>((resolve) => {
		signal.addEventListener(
			"abort",
			() => {
				if (!parent.aborted) void logFailed("timeout");
				resolve(failure("timeout"));
			},
			{ once: true },
		);
	});
	async function verify() {
		signal.throwIfAborted();
		const candidate = await snapshot(page, url, redact, signal, names);
		if (!candidate.ok) {
			await logFailed(candidate.code);
			return candidate;
		}
		signal.throwIfAborted();
		const result = await check(candidate.cookieSnapshot, signal);
		if (!result.ok) await logFailed(result.code);
		// The website may rotate its cookies during verification.
		return result.ok ? candidate : result;
	}
	return Promise.race([verify(), expired]);
}

// A new, temporary browser for each attempt. The extension never receives a browser handle.
export function createBrowserLogin(
	launch: LaunchLoginBrowser | undefined,
	ctx: Pick<ExtensionContext, "redact" | "signal" | "onDispose" | "logger">,
): Login {
	let active: { completion: Promise<Completion>; signal: AbortSignal } | undefined;
	ctx.onDispose(async () => {
		await active?.completion;
	});
	async function begin(
		flow: Flow,
		caller: AbortSignal,
		request?: import("@bilibili-notify/internal").BrowserLoginRequest,
	): Promise<Started> {
		const { options } = flow;
		if (!launch) return failure("not_configured");
		if (active?.signal.aborted) await active.completion;
		if (active) return failure("conflict");
		const blocked = new AbortController();
		let restriction: ReturnType<typeof fail> | undefined;
		const panel = request ? takeLoginPanel(request) : undefined;
		if (request && !panel) return failure("invalid");
		if (panel) panel.logger = ctx.logger;
		const signal = AbortSignal.any([
			caller,
			ctx.signal,
			blocked.signal,
			...(request ? [request.signal, AbortSignal.timeout(420000)] : []),
		]);
		if (signal.aborted) return failure("indeterminate");
		const url = URL.parse(options.url);
		const origins = panel ? (options.verificationOrigins ?? []) : [];
		if (flow.interactive && (!panel || !options.sessionCookieNames?.length))
			return failure("invalid");
		const lifetime = flow.interactive
			? DEFAULT_QR_MS
			: (flow.options.qrLifetimeMs ?? DEFAULT_QR_MS);
		if (!Number.isInteger(lifetime) || lifetime < 1 || lifetime > 180_000)
			return failure("invalid");
		if (
			!url ||
			!validPublicHttpsUrl(url) ||
			origins.some((value) => {
				const at = URL.parse(value);
				return !at || at.origin !== value || !validPublicHttpsUrl(at);
			}) ||
			(panel && panel.origin !== url.origin)
		)
			return failure("invalid");
		let show!: (result: Started) => void;
		const ready = new Promise<Started>((resolve) => {
			show = resolve;
		});
		let stage = "launch";
		const showQr = (qr: { dataUrl: string; expiresAt: string }) => {
			stage = "verification";
			show(ok({ qr, completion }));
		};
		const collect = (page: Page) => {
			stage = "session";
			return snapshot(page, url, ctx.redact, signal);
		};
		const task = async (): Promise<Completion> => {
			const browser = await launch();
			let closing: Promise<void> | undefined;
			const close = () => {
				closing ??= browser.close().catch(() => {});
			};
			signal.addEventListener("abort", close, { once: true });
			try {
				signal.throwIfAborted();
				const page = await browser.newPage();
				await restrict(page, url, blocked, ctx.logger);
				let popupClosedCount = 0;
				if (flow.interactive) {
					// A user gesture can open a new tab even with popup blocking enabled.
					page.on("popup", (popup) => {
						popupClosedCount++;
						void popup?.close().catch(() => {});
					});
					page.on("dialog", (dialog) => {
						void dialog.dismiss().catch(() => {});
					});
					page.on("domcontentloaded", () => {
						void installDomInputProbe(page);
					});
				}
				// 部分官网失去焦点后会暂停扫码轮询。只让登录页保持活动，宿主窗口仍可最小化。
				await page.emulateFocusedPage(true);
				page.on("framenavigated", (frame) => {
					if (frame !== page.mainFrame()) return;
					const dest = URL.parse(frame.url());
					if (dest?.origin !== url.origin) {
						blocked.abort();
						return;
					}
					if (options.errorPaths?.includes(dest.pathname)) {
						const raw = options.errorCodeParam
							? dest.searchParams.get(options.errorCodeParam)
							: null;
						const upstreamCode = raw && /^\d{1,9}$/.test(raw) ? Number(raw) : undefined;
						restriction = fail("rate_limited", t("sources.auth.verificationFailed"), {
							upstreamCode,
						});
						blocked.abort();
					}
				});
				signal.throwIfAborted();
				stage = "navigation";
				await page.goto(url.href, { waitUntil: "domcontentloaded", timeout: 15000, signal });
				signal.throwIfAborted();
				if (flow.interactive) {
					const watch = watchSession(page, url, options.sessionCookieNames);
					if (!panel || !watch) return failure("invalid");
					const { checkSession, sessionCookieNames } = flow.options;
					const diagnostics: InteractiveDiagnostics = {
						regionKind: "none",
						pointerDownCount: 0,
						pointerUpCount: 0,
						pointerCancelCount: 0,
						get popupClosedCount() {
							return popupClosedCount;
						},
						set popupClosedCount(value: number) {
							popupClosedCount = value;
						},
					};
					await installDomInputProbe(page);
					const check =
						checkSession &&
						(() =>
							checkSnapshot(
								page,
								url,
								ctx.redact,
								signal,
								sessionCookieNames,
								checkSession,
								ctx.logger,
								diagnostics,
							));
					stage = "interactive";
					const verified = await runInteractiveLogin(
						page,
						flow.options,
						panel,
						signal,
						check ? { check } : { changed: await watch() },
						() => {
							stage = "verification";
							show(ok({ completion }));
						},
						diagnostics,
					);
					if (!verified || signal.aborted || URL.parse(page.url())?.origin !== url.origin)
						return failure("timeout");
					return verified === true ? await collect(page) : verified;
				}
				stage = "qr";
				if (panel) {
					const verified = await runLoginPanel(
						page,
						flow.options,
						panel,
						signal,
						lifetime,
						showQr,
						watchSession(page, url, options.sessionCookieNames),
					);
					if (!verified || signal.aborted || URL.parse(page.url())?.origin !== url.origin)
						return failure("timeout");
					return await collect(page);
				}
				// 官网可能先挂空的 img，再异步换成二维码。只读已经加载的图片，不截整页。
				const image = await page.waitForFunction(
					(selector: string) => {
						const el = (globalThis as unknown as LoginWindow).document.querySelector(selector);
						return el?.src?.startsWith("data:image/png;base64,") &&
							el.naturalWidth > 0 &&
							el.naturalHeight > 0 &&
							el.checkVisibility()
							? el.src
							: false;
					},
					{ timeout: 12000, signal, polling: 200 },
					flow.options.qrSelector,
				);
				const dataUrl = await image.jsonValue();
				if (URL.parse(page.url())?.origin !== url.origin) return failure("invalid");
				if (
					!dataUrl ||
					dataUrl.length > 512 * 1024 ||
					!/^data:image\/png;base64,[a-zA-Z0-9+/]+=*$/.test(dataUrl)
				)
					return failure("unavailable");
				signal.throwIfAborted();
				const deadline = Date.now() + lifetime;
				const qr = { dataUrl, expiresAt: new Date(deadline).toISOString() };
				showQr(qr);
				// 最小化后动画帧会暂停。像二维码一样定时检查，仍要求登录标记可见且有尺寸。
				await page.waitForFunction(
					(selector: string) => {
						const el = (globalThis as unknown as LoginWindow).document.querySelector(selector);
						if (!el?.checkVisibility({ visibilityProperty: true })) return false;
						const bounds = el.getBoundingClientRect();
						return bounds.width > 0 && bounds.height > 0;
					},
					{ timeout: lifetime, signal, polling: 200 },
					flow.options.successSelector,
				);
				if (Date.now() >= deadline) return failure("timeout");
				if (URL.parse(page.url())?.origin !== url.origin) return failure("invalid");
				return await collect(page);
			} finally {
				signal.removeEventListener("abort", close);
				close();
				await closing;
			}
		};
		const completion: Promise<Completion> = task()
			.catch((err) => {
				if (restriction) return restriction;
				if (blocked.signal.aborted) return failure("invalid");
				if (signal.aborted) return failure("indeterminate");
				return failure(
					err instanceof Error && err.name === "TimeoutError" ? "timeout" : "unavailable",
				);
			})
			.finally(() => {
				active = undefined;
			});
		active = { completion, signal };
		void completion.then((result) => {
			if (result.ok) return;
			show(result);
			if (caller.aborted || ctx.signal.aborted || request?.signal.aborted) return;
			// Browser errors may contain URLs, cookies or page text. Log only fixed fields.
			ctx.logger.warn(logText("log.extension.browserLoginFailed"), {
				event: "extension.browser_login_failed",
				stage,
				code: result.code,
			});
		});
		return ready;
	}
	return {
		async beginBrowserLogin(options, signal, request) {
			const result = await begin({ interactive: false, options }, signal, request);
			if (!result.ok) return result;
			return result.qr ? ok({ qr: result.qr, completion: result.completion }) : failure("invalid");
		},
		beginInteractiveLogin: (options, signal, request) =>
			begin({ interactive: true, options }, signal, request),
	};
}
