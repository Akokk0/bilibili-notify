/**
 * 文字模板「只存主人改过的」(ADR-0037 决策 10):
 * 新装写下的 core.json 里 `defaults.templates` 没有任何文字格,写别的格之后仍然没有;
 * 主人改了才有,发 `null` 删键后又没了(= 改回跟当前语言的默认走)。
 * 用真配置仓、真文件:schema 若给文字格补了 `.default`,第一次保存就会把整份默认文字写进盘。
 */

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vite-plus/test";
import { createTestConfigStore } from "../../__tests__/support/config-store.js";
import { testDataDir } from "../../__tests__/support/test-data-dir.js";
import { CORE_SETTINGS_FILE, type ConfigStore } from "../store.js";

let dataDir: string;
let store: ConfigStore;

const onDisk = async (): Promise<Record<string, unknown>> =>
	JSON.parse(await readFile(join(dataDir, ...CORE_SETTINGS_FILE), "utf8")) as Record<
		string,
		unknown
	>;

beforeEach(async () => {
	dataDir = await testDataDir("bn-template-settings-");
	store = createTestConfigStore(dataDir);
	await store.load();
});

const TEXT_KEYS = [
	"liveStart",
	"liveStreaming",
	"liveEnd",
	"liveSummary",
	"post",
	"postVideo",
	"viewerChat",
	"viewerEnter",
] as const;

const templatesOnDisk = async (): Promise<Record<string, unknown>> => {
	const raw = await onDisk();
	return (raw.defaults as { templates: Record<string, unknown> }).templates;
};

describe("文字模板只存改过的", () => {
	it("全新安装首启落下的 core.json 里没有任何文字格", async () => {
		const templates = await templatesOnDisk();
		for (const key of TEXT_KEYS) expect(key in templates).toBe(false);
		expect(templates.membership).toEqual({});
	});

	it("写别的格之后盘上仍然没有文字格", async () => {
		await store.patchGlobals({ mutedUntil: 1_786_500_000_000 });
		const templates = await templatesOnDisk();
		for (const key of TEXT_KEYS) expect(key in templates).toBe(false);
	});

	it("改了才有;发 null 删键后盘上又没了", async () => {
		await store.patchGlobals({ defaults: { templates: { liveStart: "我自己写的" } } } as never);
		expect((await templatesOnDisk()).liveStart).toBe("我自己写的");

		await store.patchGlobals({ defaults: { templates: { liveStart: null } } } as never);
		expect("liveStart" in (await templatesOnDisk())).toBe(false);
		expect(store.getGlobals().defaults.templates.liveStart).toBeUndefined();
	});
});
