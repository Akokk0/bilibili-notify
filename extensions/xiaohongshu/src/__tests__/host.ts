import { readFileSync } from "node:fs";
import {
	type ExtensionContext,
	type FetchOptions,
	fail,
	ok,
	type Result,
	type SourceAuth,
	type SourceDef,
} from "@bilibili-notify/extension";
import { CookieJar } from "tough-cookie";
import { type Mock, vi } from "vite-plus/test";
import { activate } from "../index";

const messages: Record<string, unknown> = JSON.parse(
	readFileSync(new URL("../../locales/zh-CN.json", import.meta.url), "utf8"),
);

export type Reply = { body?: unknown; status?: number; headers?: HeadersInit };
export type Handler = (url: URL, options: FetchOptions) => Reply | Promise<Reply>;

interface TestHost {
	source: SourceDef;
	auth: SourceAuth;
	ctx: Pick<
		ExtensionContext,
		"reportProblem" | "resolveProblem" | "createCookieSession" | "beginInteractiveLogin"
	> & {
		secrets: {
			set: (key: string, value: string) => Promise<Result>;
			delete: (key: string) => Promise<Result>;
		};
	};
	fetch: Mock<ExtensionContext["http"]["fetch"]>;
	secrets: Map<string, string>;
	state: Map<string, unknown>;
	dispose(): void;
}
export function host(
	handle: Handler,
	secrets = new Map<string, string>(),
	fetchImage: ExtensionContext["fetchImage"] = async () => fail("not_found", "image"),
	state = new Map<string, unknown>(),
	beginBrowserLogin: ExtensionContext["beginBrowserLogin"] = async () =>
		fail("not_configured", "no browser"),
): TestHost {
	const life = new AbortController();
	const disposals: (() => void)[] = [];
	let source!: SourceDef;
	const fetch = vi.fn(async (input: URL | string, options: FetchOptions = {}) => {
		const url = new URL(input);
		const { body = "", status = 200, headers } = await handle(url, options);
		const raw = typeof body === "string" ? body : JSON.stringify(body);
		return ok({
			url: url.href,
			status,
			isSuccess: status >= 200 && status < 300,
			headers: new Headers(headers),
			body: body instanceof Uint8Array ? body : new TextEncoder().encode(raw),
			text: () => raw,
			json: () => {
				try {
					return ok({ value: JSON.parse(raw) });
				} catch {
					return fail("invalid", "JSON");
				}
			},
		});
	});
	const ctx = {
		beginBrowserLogin,
		beginInteractiveLogin: async () => fail("not_configured", "no browser"),
		signal: life.signal,
		http: { fetch },
		state: {
			get: (key: string) => state.get(key),
			set: async (key: string, value: unknown) => {
				state.set(key, value);
				return ok();
			},
		},
		fetchImage,
		secrets: {
			get: (key: string) => secrets.get(key),
			set: async (key: string, value: string) => {
				secrets.set(key, value);
				return ok();
			},
			delete: async (key: string) => {
				secrets.delete(key);
				return ok();
			},
		},
		createCookieSession(saved?: string) {
			const jar = saved ? CookieJar.deserializeSync(saved) : new CookieJar();
			return {
				header: (url: string) => jar.getCookieStringSync(url),
				ingest: (url: string, line: string) => {
					jar.setCookieSync(line, url, { ignoreError: true });
				},
				snapshot: () => JSON.stringify(jar.serializeSync()),
			};
		},
		i18n: {
			t(key: string, values?: Record<string, string | number>) {
				const message = messages[key];
				return typeof message === "string"
					? message.replace(/\{(\w+)\}/g, (_, field) => String(values?.[field]))
					: key;
			},
		},
		onDispose: (fn: () => void) => disposals.push(fn),
		redact: vi.fn(),
		reportProblem: vi.fn(),
		resolveProblem: vi.fn(),
		logger: { warn: vi.fn() },
		setTimeout(fn: () => void, ms: number) {
			const timer = setTimeout(fn, ms);
			return { dispose: () => clearTimeout(timer) };
		},
		setInterval(fn: () => void, ms: number) {
			const timer = setInterval(fn, ms);
			return { dispose: () => clearInterval(timer) };
		},
		registerSource: (s: SourceDef) => {
			source = s;
			return { dispose() {} };
		},
	};
	activate(ctx as unknown as ExtensionContext);
	if (!source.auth) throw new Error("Xiaohongshu did not register a system account");
	return {
		source,
		auth: source.auth,
		ctx,
		fetch,
		secrets,
		state,
		dispose() {
			life.abort();
			for (const fn of disposals.reverse()) fn();
		},
	};
}
