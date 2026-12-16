/**
 * `POST /api/cards/skins/:id/ai` —— CSS 框旁那颗「请女仆帮忙写」的 wire(ADR-0015 决策 3–10)。
 *
 * 提示词怎么拼、一轮怎么跑归 `card-skins/ai-css.ts`(那边有自己的测试);这一层钉的是:
 * - 开流**之前**把能拒的都拒掉(没配模型、默认皮肤、草稿不合法、块不存在),回普通 JSON 的错误体
 *   (`{ code, message, issues? }`);
 * - 流上的事件顺序与载荷 —— `error` 帧与非 2xx 的错误体同形(`{ code, message, issues? }`);
 * - 客户端断开 = 用户点了「停」,到模型的请求跟着被掐。
 */

/* oxlint-disable typescript/no-explicit-any -- 断言 JSON / SSE 载荷,不为测试再造一遍 wire 类型 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CARD_SKIN_AI_INSTRUCTION_MAX } from "@bilibili-notify/contract";
import { DEFAULT_CARD_SKIN_ID } from "@bilibili-notify/internal";
import { strToU8, zipSync } from "fflate";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { CARD_SKIN_MANIFEST_FILE } from "../../card-skins/package.js";
import { CardSkinStore } from "../../card-skins/store.js";
import type { ConfigStore } from "../../config/store.js";
import { i18n } from "../../i18n/index.js";
import { createCardsSkinsRoute } from "../cards-skins.js";

function manifest(): Record<string, any> {
	return {
		schemaVersion: 2,
		dataVersion: 2,
		name: "测试卡片皮肤",
		cards: {
			live: {
				width: 600,
				css: '[data-bn="frame"]{padding:3px}',
				blocks: [
					{ id: "cover", kind: "builtin", builtin: "cover", grid: { row: 1, column: 1, span: 12 } },
				],
			},
		},
	};
}

type Stream = { onText: (t: string) => void; signal?: AbortSignal };
type GenerateRaw = (
	system: string,
	user: string,
	onProgress: undefined,
	stream: Stream,
) => Promise<string>;

let dir: string;
let store: CardSkinStore;
let generateRaw: ReturnType<typeof vi.fn<GenerateRaw>>;
/** `null` = 没配模型。 */
let engine: { generateRaw: GenerateRaw } | null;
let app: ReturnType<typeof createCardsSkinsRoute>;
let skinId: string;

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "bn-card-skin-ai-"));
	store = new CardSkinStore({ dir });
	generateRaw = vi.fn<GenerateRaw>(async (_s, _u, _p, stream) => {
		stream.onText('[data-bn="self"]{border-radius:16px}');
		return '[data-bn="self"]{border-radius:16px}';
	});
	engine = { generateRaw: (...args) => generateRaw(...args) };
	const config = {
		getGlobals: () => ({ defaults: { cardSkin: DEFAULT_CARD_SKIN_ID, cardSkinKnobs: {} } }),
		getSubscriptions: () => [],
		patchGlobals: vi.fn(),
	} as unknown as ConfigStore;
	app = createCardsSkinsRoute({
		store,
		config,
		commentary: () => engine,
		membershipTier: () => undefined,
	});

	const form = new FormData();
	const zip = zipSync({ [CARD_SKIN_MANIFEST_FILE]: strToU8(JSON.stringify(manifest())) });
	form.append("file", new File([zip], "skin.zip", { type: "application/zip" }));
	const res = await app.request("/", { method: "POST", body: form });
	expect(res.status).toBe(201);
	skinId = ((await res.json()) as any).id;
});

afterEach(async () => {
	i18n.set({ locale: "zh-CN", voice: "maid" });
	await rm(dir, { recursive: true, force: true });
});

function post(body: unknown, id = skinId, init: RequestInit = {}): Promise<Response> {
	return Promise.resolve(
		app.request(`/${id}/ai`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
			...init,
		}),
	);
}

const BLOCK = () => ({
	kind: "live",
	blockId: "cover",
	instruction: "圆角大一点",
	manifest: manifest(),
});

interface SseEvent {
	event: string;
	data: any;
}

/** 线格式就是「空行分帧、event: / data: 两个字段」—— 手解,盯住的正是它。 */
function parseSse(text: string): SseEvent[] {
	const out: SseEvent[] = [];
	for (const frame of text.split("\n\n")) {
		let event = "message";
		const data: string[] = [];
		for (const line of frame.split("\n")) {
			if (line.startsWith("event:")) event = line.slice(6).trim();
			else if (line.startsWith("data:")) data.push(line.slice(5).trim());
		}
		if (data.length > 0) out.push({ event, data: JSON.parse(data.join("\n")) });
	}
	return out;
}

it.each([
	[
		"en",
		{
			builtin:
				"The built-in default skin cannot be modified. Use Duplicate before using AI editing.",
			model: "No model is configured. Configure a model on the AI page first.",
			failed: "AI could not generate the style: Original upstream diagnostic 原文",
		},
	],
	[
		"ja",
		{
			builtin: "内蔵の既定スキンは変更できません。AIで編集する前に「複製」を使用してください。",
			model: "モデルが設定されていません。まずAIページでモデルを設定してください。",
			failed: "AIによるスタイルの生成に失敗しました：Original upstream diagnostic 原文",
		},
	],
	[
		"zh-TW",
		{
			builtin: "無法修改內建預設外觀；使用 AI 編寫前，請先使用「複製一份」。",
			model: "尚未設定模型，請先到「智慧女僕」頁設定模型。",
			failed: "AI 無法產生樣式：Original upstream diagnostic 原文",
		},
	],
] as const)("%s:开流前错误与SSE失败本地化,原始诊断保留且不保存草稿", async (locale, text) => {
	i18n.set({ locale, voice: "plain" });
	const original = structuredClone(store.get(skinId));
	const builtin = await post(BLOCK(), DEFAULT_CARD_SKIN_ID);
	expect(builtin.status).toBe(409);
	expect(await builtin.json()).toEqual({ code: "conflict", message: text.builtin });
	engine = null;
	const unconfigured = await post(BLOCK());
	expect(unconfigured.status).toBe(409);
	expect(await unconfigured.json()).toEqual({ code: "not_configured", message: text.model });
	expect(generateRaw).not.toHaveBeenCalled();
	engine = { generateRaw };
	generateRaw.mockRejectedValue(new Error("Original upstream diagnostic 原文"));
	const response = await post(BLOCK());
	expect(response.status).toBe(200);
	expect(response.headers.get("content-type")).toContain("text/event-stream");
	expect(parseSse(await response.text())).toEqual([
		{ event: "error", data: { code: "unavailable", message: text.failed } },
	]);
	expect(generateRaw).toHaveBeenCalledTimes(1);
	expect(store.get(skinId)).toEqual(original);
});

describe("开流之前的拒绝", () => {
	it("没配模型 → not_configured(409),按钮那头本该先禁用,这是兜底", async () => {
		engine = null;
		const res = await post(BLOCK());
		expect(res.status).toBe(409);
		const body = (await res.json()) as any;
		expect(body.code).toBe("not_configured");
		expect(body.message).toMatch(/模型/);
		expect(generateRaw).not.toHaveBeenCalled();
	});

	it("默认皮肤 → conflict(409):它的草稿存不下来,写了白烧 key", async () => {
		const res = await post(BLOCK(), DEFAULT_CARD_SKIN_ID);
		expect(res.status).toBe(409);
		expect(((await res.json()) as any).code).toBe("conflict");
		expect(generateRaw).not.toHaveBeenCalled();
	});

	it("没这套皮肤 → not_found(404);id 不合形 → invalid(400)", async () => {
		const missing = await post(BLOCK(), "nope");
		expect(missing.status).toBe(404);
		expect(((await missing.json()) as any).code).toBe("not_found");
		const badId = await post(BLOCK(), "Bad.Id");
		expect(badId.status).toBe(400);
		expect(((await badId.json()) as any).code).toBe("invalid");
	});

	it("那句话是空的或太长 → invalid(400),zod 的逐格原因进 issues", async () => {
		const empty = await post({ ...BLOCK(), instruction: "   " });
		expect(empty.status).toBe(400);
		const body = (await empty.json()) as any;
		expect(body.code).toBe("invalid");
		expect(body.issues.length).toBeGreaterThan(0);
		const long = "字".repeat(CARD_SKIN_AI_INSTRUCTION_MAX + 1);
		expect((await post({ ...BLOCK(), instruction: long })).status).toBe(400);
		expect(generateRaw).not.toHaveBeenCalled();
	});

	it("草稿过不了形状门 → invalid(400),原因进 issues", async () => {
		const bad = manifest();
		bad.cards.live.width = "宽";
		const res = await post({ ...BLOCK(), manifest: bad });
		expect(res.status).toBe(400);
		const body = (await res.json()) as any;
		expect(body.code).toBe("invalid");
		// 一句话的原因只在 message;一串则 issues 逐条 —— 原因一条也不丢。
		const reasons = body.issues?.map((i: any) => i.message) ?? [body.message];
		expect(reasons.join()).toContain("width");
	});

	it("块不存在 → invalid(400) 说清楚", async () => {
		const res = await post({ ...BLOCK(), blockId: "ghost" });
		expect(res.status).toBe(400);
		const body = (await res.json()) as any;
		expect(body.code).toBe("invalid");
		expect(body.message).toContain("ghost");
		expect(generateRaw).not.toHaveBeenCalled();
	});
});

describe("流", () => {
	it("规则逐条到,最后 done 带框里该留的内容;模型看到的是草稿与那句话", async () => {
		const res = await post(BLOCK());
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toContain("text/event-stream");
		const events = parseSse(await res.text());
		expect(events).toEqual([
			{ event: "rule", data: { text: '[data-bn="self"]{border-radius:16px}' } },
			{ event: "done", data: { css: '[data-bn="self"]{border-radius:16px}', warnings: [] } },
		]);
		const [system, user, progress, stream] = generateRaw.mock.calls[0] ?? [];
		expect(system).toMatch(/只输出 CSS/);
		expect(user).toContain("圆角大一点");
		expect(user).toContain('[data-bn="frame"]{padding:3px}');
		expect(progress).toBeUndefined();
		expect(stream?.signal).toBeInstanceOf(AbortSignal);
	});

	it("外框也写得了:不给 blockId 就是外框", async () => {
		generateRaw.mockImplementation(async (_s, _u, _p, stream) => {
			stream.onText('[data-bn="glass"]{border-radius:20px}');
			return '[data-bn="glass"]{border-radius:20px}';
		});
		const { blockId: _, ...frame } = BLOCK();
		const events = parseSse(await (await post(frame)).text());
		expect(events.at(-1)).toEqual({
			event: "done",
			data: { css: '[data-bn="glass"]{border-radius:20px}', warnings: [] },
		});
	});

	it("清洗器削掉的照说", async () => {
		generateRaw.mockImplementation(async (_s, _u, _p, stream) => {
			stream.onText('[data-bn="self"]{behavior:x;color:red}');
			return '[data-bn="self"]{behavior:x;color:red}';
		});
		const done = parseSse(await (await post(BLOCK())).text()).at(-1);
		expect(done?.event).toBe("done");
		expect(done?.data.warnings.length).toBeGreaterThan(0);
	});

	it("两趟都被整份拒收 → retry 再 error", async () => {
		const huge = `[data-bn="self"]{content:"${"x".repeat(20_000)}"}`;
		generateRaw.mockImplementation(async (_s, _u, _p, stream) => {
			stream.onText(huge);
			return huge;
		});
		const events = parseSse(await (await post(BLOCK())).text());
		expect(events.map((e) => e.event)).toEqual(["rule", "retry", "rule", "error"]);
		// `retry` 帧里的逐条意见也按词表叫 `issues`(`{ message }`),不再是 `errors: string[]`。
		const retry = events[1]?.data;
		expect(retry.issues.length).toBeGreaterThan(0);
		expect(typeof retry.issues[0].message).toBe("string");
		expect(retry).not.toHaveProperty("errors");
		// `error` 帧与非 2xx 的错误体同形:`invalid`,一句话概括 + 清洗器逐条的意见进 `issues`。
		const frame = events.at(-1)?.data;
		expect(frame.code).toBe("invalid");
		expect(frame.message).toContain("女仆写的样式没通过检查");
		expect(frame.issues.length).toBeGreaterThan(0);
		expect(frame).not.toHaveProperty("errors");
		expect(generateRaw).toHaveBeenCalledTimes(2);
	});

	it("生成本身失败 → error 帧:unavailable,对端给的原因原样写进 message", async () => {
		generateRaw.mockRejectedValue(new Error("AI 网关超时"));
		const events = parseSse(await (await post(BLOCK())).text());
		expect(events).toEqual([
			{ event: "error", data: { code: "unavailable", message: "女仆那边没写成：AI 网关超时" } },
		]);
	});

	it("客户端断开 → 到模型的请求被掐", async () => {
		let seen: AbortSignal | undefined;
		generateRaw.mockImplementation(async (_s, _u, _p, stream) => {
			seen = stream.signal;
			stream.onText('[data-bn="self"]{color:red}');
			return new Promise<string>((_, reject) => {
				stream.signal?.addEventListener("abort", () =>
					reject(Object.assign(new Error("已取消"), { cancelled: true })),
				);
			});
		});
		const res = await post(BLOCK());
		const reader = res.body?.getReader();
		const first = await reader?.read();
		expect(new TextDecoder().decode(first?.value)).toContain("event: rule");
		await reader?.cancel();
		await vi.waitFor(() => expect(seen?.aborted).toBe(true));
	});
});

describe("编辑器 AI Chat", () => {
	const chatDraft = () => ({
		...manifest(),
		schemaVersion: 3,
		cards: {
			live: { width: 600, blocks: [], template: "<h2>{live.title}</h2>", css: "h2{color:navy}" },
			post: { width: 600, blocks: [], template: "<p>not-in-context</p>" },
		},
	});
	it("基于本地草稿和上轮对话预览本卡的完整改动，结束前后都不写盘", async () => {
		const before = store.get(skinId);
		const lines = [
			{ reply: "已调整标题和配色" },
			{ template: '<h2 class="name">{live.title}</h2>' },
			{ css: "h2{color:red}" },
		]
			.map((row) => JSON.stringify(row))
			.join("\n");
		generateRaw.mockImplementation(async (_s, _u, _p, stream) => {
			for (const char of lines) stream.onText(char);
			return lines;
		});
		const response = await post({
			mode: "chat",
			kind: "live",
			manifest: chatDraft(),
			instruction: "再改成红色",
			history: [{ instruction: "保留原始标题", reply: "已保留" }],
		});
		const frames = parseSse(await response.text());
		const prompt = generateRaw.mock.calls[0]?.[1];
		expect(prompt).toContain("保留原始标题");
		expect(prompt).toContain("h2{color:navy}");
		expect(prompt).not.toContain("not-in-context");
		expect(frames.find((e) => e.event === "preview")?.data.card.template).toContain('class="name"');
		expect(frames.at(-1)).toMatchObject({
			event: "done",
			data: {
				reply: "已调整标题和配色",
				card: { width: 600, template: '<h2 class="name">{live.title}</h2>', css: "h2{color:red}" },
			},
		});
		expect(store.get(skinId)).toEqual(before);
	});

	it("上一条预览有效但后续修改越界时，从原稿重试一次；重试只回答也不沿用失败改动", async () => {
		generateRaw
			.mockImplementationOnce(async (_s, _u, _p, stream) => {
				const s = '{"css":"h2{color:green}"}\n{"sharedCss":"p{color:orange}"}';
				stream.onText(s);
				return s;
			})
			.mockResolvedValueOnce('{"reply":"保留原样"}');
		const frames = parseSse(
			await (
				await post({
					mode: "chat",
					kind: "live",
					manifest: chatDraft(),
					instruction: "只修改这张卡",
					history: [],
				})
			).text(),
		);
		expect(frames.map((e) => e.event)).toEqual(["preview", "retry", "reply", "done"]);
		expect(frames.at(-1)?.data).toEqual({ reply: "保留原样", warnings: [] });
	});

	it("取消时连到上游的请求也终止，已发的预览不写盘且不发起重试", async () => {
		const before = store.get(skinId);
		let seen: AbortSignal | undefined;
		generateRaw.mockImplementation(async (_s, _u, _p, stream) => {
			seen = stream.signal;
			stream.onText('{"css":"h2{color:red}"}\n');
			return new Promise<string>((_, reject) =>
				stream.signal?.addEventListener("abort", () => reject(new Error("abort"))),
			);
		});
		const response = await post({
			mode: "chat",
			kind: "live",
			manifest: chatDraft(),
			instruction: "红色标题",
			history: [],
		});
		const reader = response.body?.getReader();
		expect(new TextDecoder().decode((await reader?.read())?.value)).toContain("event: preview");
		await reader?.cancel();
		await vi.waitFor(() => expect(seen?.aborted).toBe(true));
		expect(generateRaw).toHaveBeenCalledTimes(1);
		expect(store.get(skinId)).toEqual(before);
	});
});
