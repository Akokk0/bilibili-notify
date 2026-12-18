import type { ServiceContext } from "@bilibili-notify/internal";
import { vi } from "vite-plus/test";
import { type CreateConfigStoreOptions, createConfigStore } from "../../config/store.js";
import { createNodeMessageBus } from "../../runtime/message-bus.js";

export function makeServiceCtx(warn: ServiceContext["logger"]["warn"] = vi.fn()): ServiceContext {
	return {
		logger: { info: vi.fn(), warn, error: vi.fn(), debug: vi.fn() },
		setInterval: () => ({ dispose: vi.fn() }),
		setTimeout: () => ({ dispose: vi.fn() }),
		onDispose: vi.fn(),
		signal: new AbortController().signal,
		track: vi.fn(),
	};
}

// 同一目录可以反复打开，模拟重启。由用例决定何时 load，以及是否共享事件监听器。
export function createTestConfigStore(
	dataDir: string,
	options: Partial<Omit<CreateConfigStoreOptions, "bootstrap" | "dataRoot">> = {},
) {
	return createConfigStore({
		bootstrap: { server: { host: "127.0.0.1", port: 8787 }, dataDir, logLevel: "info" },
		dataRoot: dataDir,
		...options,
		bus: options.bus ?? createNodeMessageBus(),
		serviceCtx: options.serviceCtx ?? makeServiceCtx(),
	});
}
