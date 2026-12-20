import type { ExtensionManifest, Logger, ServiceContext } from "@bilibili-notify/internal";
import { Hono } from "hono";
import { noExtensionI18n } from "../../__tests__/support/extension-locales.js";
import { integrationIo } from "../../__tests__/support/integration-io.js";
import { logMessage } from "../../__tests__/support/log-message.js";
import { memoryStores } from "../../__tests__/support/memory-key-value-store.js";
import { silentLogger } from "../../__tests__/support/silent-logger.js";
import { createValueRedactor } from "../../logs/value-redactor.js";
import { createProblemTable } from "../../problems/problem-table.js";
import { createPlatformAdapterRegistry } from "../../push/registry.js";
import { type CreateExtensionContextOptions, createExtensionContext } from "../context.js";
import { createExtensionMounts, EXTENSION_MOUNT_PREFIX } from "../mount.js";
import { createExtensionUpgrades } from "../upgrade.js";

/** 一个手动跑的假宿主 ctx:定时器不真的走时钟,由测试自己 `tick()`。 */
export function fakeHost() {
	const lines: string[] = [];
	const timers = new Set<() => void>();

	const logger: Logger = {
		info: (m, ...args) => lines.push(`info ${logMessage(m, args)}`),
		warn: (m, ...args) => lines.push(`warn ${logMessage(m, args)}`),
		error: (m, ...args) => lines.push(`error ${logMessage(m, args)}`),
		debug: (m, ...args) => lines.push(`debug ${logMessage(m, args)}`),
	};
	const ctx: ServiceContext = {
		logger,
		setInterval(fn) {
			timers.add(fn);
			return { dispose: () => timers.delete(fn) };
		},
		// 同真宿主:一次性的,触发时自己从表里走。
		setTimeout(fn) {
			const run = () => {
				timers.delete(run);
				fn();
			};
			timers.add(run);
			return { dispose: () => timers.delete(run) };
		},
		onDispose() {},
		signal: new AbortController().signal,
		track: () => {},
	};
	/** 按 id 要日志器:每次要都记下是谁要的;行带上要它时的 id,好看出是哪一个日志器写的。 */
	const asked: string[] = [];
	const loggerOf = (id: string): Logger => {
		asked.push(id);
		return {
			info: (m, ...args) => lines.push(`info ${id}: ${logMessage(m, args)}`),
			warn: (m, ...args) => lines.push(`warn ${id}: ${logMessage(m, args)}`),
			error: (m, ...args) => lines.push(`error ${id}: ${logMessage(m, args)}`),
			debug: (m, ...args) => lines.push(`debug ${id}: ${logMessage(m, args)}`),
		};
	};
	return {
		ctx,
		lines,
		asked,
		loggerOf,
		tick: () => {
			for (const fn of [...timers]) fn();
		},
		pending: () => timers.size,
	};
}

/** 这个文件钉的是**生命周期**,与核心打交道那几格由 `context-grants.test.ts` 管。 */
export function coreStubs() {
	return {
		stores: { ...memoryStores(), redact() {} },
		manifest: {
			id: "bridge",
			name: "机器人框架桥接",
			description: "测试用",
			version: "1.0.0",
			apiVersion: 1,
			contributes: { push: { label: "测试", shortLabel: "测", color: "#000000" } },
		} as const satisfies ExtensionManifest,
		adapters: createPlatformAdapterRegistry(),
		connections: () => [],
		onConnectionsChanged: () => ({ dispose() {} }),
		settings: () => undefined,
		onSettingsChanged: () => ({ dispose() {} }),
		inbound: {},
		upgrades: createExtensionUpgrades(),
		problems: createProblemTable({ logger: silentLogger }),
	};
}

export function makeRuntime(
	id = "bridge",
	redactor = createValueRedactor(),
	imageFactory?: CreateExtensionContextOptions["createImageFetcher"],
	launchLoginBrowser?: CreateExtensionContextOptions["launchLoginBrowser"],
	apiRevision = 0,
) {
	const host = fakeHost();
	const mounts = createExtensionMounts({ logger: silentLogger });
	const app = new Hono();
	app.route(EXTENSION_MOUNT_PREFIX, mounts.route);
	const stubs = coreStubs();
	const io = integrationIo();
	const runtime = createExtensionContext({
		createImageFetcher: imageFactory,
		...io,
		...noExtensionI18n(),
		id,
		host: host.ctx,
		loggerOf: host.loggerOf,
		mounts,
		...stubs,
		launchLoginBrowser,
		manifest: launchLoginBrowser
			? {
					...stubs.manifest,
					id,
					apiRevision,
					contributes: {
						subscription: {
							label: "Sample",
							shortLabel: "Sample",
							color: "#123456",
							supportedFeatures: ["post"],
						},
					},
				}
			: stubs.manifest,
		stores: { ...stubs.stores, redact: (kind, values) => redactor.replace(id, kind, values) },
	});
	return { host, mounts, app, runtime, io, ctx: runtime.ctx, problems: stubs.problems };
}

export const loginRequest = {
	url: "https://login.example.com/",
	qrSelector: ".code",
	successSelector: ".signed-in",
	resourceDomains: ["example.com"],
};
