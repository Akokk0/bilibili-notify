/**
 * 接线守卫:卡片皮肤工坊在 app 里真的接上了吗(ADR-0015 决策 11 / 19)。
 *
 * 🔴 聊天路由自己的测试是直接喂皮肤库与截图口的,证明不了 `app.ts` 那几行真的接上了。
 * 少了皮肤库,工坊一开口就 400;少了截图口,`look_card` 永远说「截不了」,而装着 Chrome
 * 的主人只会觉得女仆看不见图 —— 两样都不报错。另一条要钉的是**同一家店**:工坊做出来的
 * 皮肤得立刻出现在 `/api/cards/skins` 里,各 new 一家的话要等重启才看得见。
 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AiTool, AiToolResult } from "@bilibili-notify/ai";
import { AI_CARD_WORKSHOP_TOOLS as T } from "@bilibili-notify/contract";
import { DEFAULT_CARD_SKIN_ID, type Result, type SourceContext } from "@bilibili-notify/internal";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { createApp, createCardSkinStore } from "../app.js";
import { settingsSegment } from "../bilibili/settings.js";
import type { BootstrapConfig } from "../config/schema.js";
import { createAppRuntime } from "../runtime/bootstrap.js";
import type { PipelineRuntime } from "../runtime/pipeline.js";
import type { PuppeteerAdapter } from "../runtime/puppeteer.js";
import { makeSource } from "../subscriptions/__tests__/fixtures.js";

/** 假 Chrome:截图吐一段固定字节。 */
function fakePuppeteer(captured: string[] = []): PuppeteerAdapter {
	const page = {
		setContent: vi.fn(async (html: string) => {
			captured.push(html);
		}),
		$: vi.fn(async () => ({
			boundingBox: async () => ({ x: 0, y: 0, width: 600, height: 400 }),
			dispose: async () => {},
		})),
		screenshot: vi.fn(async () => Buffer.from("shot")),
		close: vi.fn(async () => {}),
	};
	return { page: vi.fn(async () => page) } as unknown as PuppeteerAdapter;
}

describe("卡片皮肤工坊的装配接线", () => {
	let dataDir: string;
	beforeEach(async () => {
		dataDir = await mkdtemp(join(tmpdir(), "bn-card-workshop-mount-"));
	});
	afterEach(async () => {
		await rm(dataDir, { recursive: true, force: true });
	});

	it("编辑器实时预览和最终效果使用所选来源的图标与名称，来源卸载后收起图标", async () => {
		const runtime = createAppRuntime(
			{ server: { host: "127.0.0.1", port: 8787 }, dataDir, logLevel: "silent" },
			{ dataRoot: dataDir },
			{ integrationSettings: [settingsSegment] },
		);
		try {
			await runtime.configStore.load();
			const captured: string[] = [];
			const app = createApp(runtime, {
				cardSkins: { store: createCardSkinStore(dataDir) },
				puppeteer: fakePuppeteer(captured),
			});
			const register = (key: string, label: string, icon?: string) => {
				const source = makeSource();
				source.descriptor.label = label;
				source.descriptor.icon = icon;
				source.descriptor.supportedFeatures = ["membership"];
				source.descriptor.membershipPrograms = [
					{
						id: key,
						name: label,
						tiers: [
							{ key: "high", rank: 2, name: label + "高档" },
							{ key: "low", rank: 1, name: label + "低档" },
						],
					},
				];
				return runtime.sourceRegistry.register(key, source, {} as SourceContext);
			};
			const icon = "data:image/png;base64,AQID";
			await register("first", "甲站");
			const handle = await register("probe", "乙站", icon);
			const template =
				'<img bn-if="source.icon" src="{source.icon}"><b>{source.label}</b><i>{membership.tierName}</i>';
			const manifest = {
				schemaVersion: 3,
				dataVersion: 2,
				name: "预览",
				cards: { membership: { width: 600, blocks: [], template } },
			};
			const render = async (action: "preview" | "screenshot", sourceKey?: string) => {
				const res = await app.request(`/api/cards/skins/default/${action}`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ kind: "membership", sourceKey, manifest }),
				});
				const body = (await res.json()) as { html?: string; ok?: boolean };
				expect(res.status, JSON.stringify(body)).toBe(200);
				if (action === "preview") return body.html;
				expect(body.ok).toBe(true);
				return captured.at(-1);
			};
			for (const action of ["preview", "screenshot"] as const) {
				const html = await render(action, "probe");
				expect(html).toContain(`src="${icon}"`);
				expect(html).toContain("<b>乙站</b>");
				expect(html).toContain("<i>乙站低档</i>");
			}
			const generic = await render("preview");
			expect(generic).toContain("<i>甲站低档</i>");
			expect(generic).not.toContain("<b>甲站</b>");
			await handle.dispose();
			expect(await render("preview", "probe")).not.toContain(icon);
		} finally {
			await runtime.dispose();
		}
	});

	it("工坊拿得到皮肤库与截图口,做出来的皮肤就在皮肤页那家店里", async () => {
		const bootstrap: BootstrapConfig = {
			server: { host: "127.0.0.1", port: 8787 },
			dataDir,
			logLevel: "silent",
		};
		const runtime = createAppRuntime(
			bootstrap,
			{ dataRoot: bootstrap.dataDir },
			{ integrationSettings: [settingsSegment] },
		);
		await runtime.configStore.load();
		await runtime.configStore.patchGlobals({ ai: { enabled: true } });
		const app = createApp(runtime, {
			cardSkins: { store: createCardSkinStore(runtime.dataRoot) },
			puppeteer: fakePuppeteer(),
		});

		const seen: { look?: Result<AiToolResult>; made?: string } = {};
		const chatStatelessStream = vi.fn(
			async (_messages: unknown, opts: { extraTools?: AiTool[]; onDelta: (t: string) => void }) => {
				const tool = (name: string) =>
					opts.extraTools?.find((t) => t.definition.function.name === name);
				seen.look = await tool(T.lookCard)?.execute({ skin: DEFAULT_CARD_SKIN_ID, kind: "live" });
				const made = await tool(T.setSkinMeta)?.execute({ name: "接线测试" });
				seen.made = made?.ok ? made.text : undefined;
				opts.onDelta("好");
				return "好";
			},
		);
		runtime.attachPipeline({ commentary: { chatStatelessStream } } as unknown as PipelineRuntime);

		const created = await app.request("/api/ai/conversations", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ mode: "skin", skinTarget: "card" }),
		});
		const { conversation } = (await created.json()) as { conversation: { id: string } };
		const res = await app.request(`/api/ai/conversations/${conversation.id}/chat`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ message: "做一套" }),
		});
		expect(res.status).toBe(200);
		await res.text();

		expect(chatStatelessStream).toHaveBeenCalledOnce();
		expect(seen.look?.ok && seen.look.images?.[0]).toMatch(/^data:image\/jpeg;base64,/);

		const list = (await (await app.request("/api/cards/skins")).json()) as {
			skins: Array<{ name: string }>;
		};
		expect(list.skins.map((s) => s.name)).toContain("接线测试");
		await runtime.dispose();
	});
});
