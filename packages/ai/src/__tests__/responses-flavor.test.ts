/**
 * responses 风味经 callAPI 的整条链路 —— 经 `chatStateless(Stream)` 公共接口,
 * `openai` SDK 整体 mock(`responses.create` 返回手搓的语义事件流)。
 *
 * 钉住的契约(2026-08 按官方文档核实):
 *   - 流式事件按 `type` 字符串消费:`response.output_text.delta` 是正文、
 *     `response.reasoning_text.delta` 是思考,终态在 `response.completed`
 *     的 `response.output` items 里;
 *   - 工具环:`function_call` item(`call_id`/`name`/`arguments`)→ 执行 →
 *     `function_call_output` 回填,且上一轮的**全部** output items(含
 *     reasoning)原样回传 —— 思考回传是协议契约,丢了 DeepSeek 直接 400;
 *   - 失败**不回落** chat completions:两套协议的 404 语义完全不同,静默
 *     换协议只会把「没配对」演成「有时灵有时不灵」。
 */

import { ok } from "@bilibili-notify/internal";
import { createI18n, type Locale } from "@bilibili-notify/internal/i18n";
import {
	bindPackageText,
	PACKAGE_DICTS,
	type PackageTextKey,
} from "@bilibili-notify/internal/texts";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type {
	CommentaryGenerator,
	CommentaryGeneratorSettings,
	ToolTraceEvent,
} from "../commentary-generator";
import type { WebSearchResult } from "../web-search";
import { aiConfig, makeGen as baseGen, streamOf, untilAborted } from "./harness";

// ---------------------------------------------------------------------------
// mocks
// ---------------------------------------------------------------------------

const oai = vi.hoisted(() => {
	const chatCreate = vi.fn();
	// 显式标注参数,否则 vi.fn 推出空参元组,.mock.calls[0][0] 触发 TS2493。
	const responsesCreate = vi.fn(async (_params: Record<string, unknown>): Promise<unknown> => {
		throw new Error("unmocked responses.create");
	});
	class FakeOpenAI {
		chat = { completions: { create: chatCreate } };
		responses = { create: responsesCreate };
	}
	return { chatCreate, responsesCreate, FakeOpenAI };
});
vi.mock("openai", () => ({ default: oai.FakeOpenAI }));

const toolsMock = vi.hoisted(() => ({
	executeTool: vi.fn(
		async (_name: string, _args: Record<string, string>): Promise<{ ok: true; text: string }> => ({
			ok: true,
			text: "tool-result",
		}),
	),
}));
vi.mock("../tools", () => ({
	// 标签这两样不是这条测试要验的,替身里让它们什么都不带(真实现见 tool-labels.test.ts)
	coreToolLabelOf: () => undefined,
	describeToolCall: () => ({}),
	TOOL_DEFINITIONS: [
		{ type: "function", function: { name: "fake_tool", description: "假工具", parameters: {} } },
	],
	renderToolDefinitions: () => [
		{ type: "function", function: { name: "fake_tool", description: "假工具", parameters: {} } },
	],
	executeTool: toolsMock.executeTool,
}));

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

/**
 * 这个文件专测 responses 风味,所以那几项**必须**是自己的:方言走 deepseek、
 * apiFlavor 钉死 responses。其余全吃公共底。
 */
function makeGen(over: Partial<CommentaryGeneratorSettings> = {}): CommentaryGenerator {
	return baseGen({
		baseURL: "https://api.test",
		model: "ds-test",
		provider: "deepseek",
		thinkingLevel: "medium",
		apiFlavor: "responses",
		...over,
	});
}

const textDelta = (t: string) => ({ type: "response.output_text.delta", delta: t });
const thinkDelta = (t: string) => ({ type: "response.reasoning_text.delta", delta: t });
const completed = (items: unknown[]) => ({
	type: "response.completed",
	response: { output: items },
});
const msgItem = (text: string) => ({
	type: "message",
	role: "assistant",
	content: [{ type: "output_text", text }],
});
const fnCallItem = (name: string, args: object, callId: string) => ({
	type: "function_call",
	call_id: callId,
	name,
	arguments: JSON.stringify(args),
});

/** 第 n 次 responses.create 的请求体。 */
function params(n: number): Record<string, unknown> {
	return oai.responsesCreate.mock.calls[n][0];
}

beforeEach(() => {
	oai.chatCreate.mockReset();
	oai.responsesCreate.mockReset();
	toolsMock.executeTool.mockClear();
});

// ---------------------------------------------------------------------------
// tests
// ---------------------------------------------------------------------------

describe("responses 风味:路由与请求形状", () => {
	it("keeps the originating account's chat protocol and safety settings while a turn starts", async () => {
		const gen = makeGen({
			model: "deepseek-flash",
			apiFlavor: "responses",
			nativeWeb: true,
			safetyCheck: true,
		});
		oai.responsesCreate.mockResolvedValue({ output: [msgItem("ok")] });
		oai.chatCreate.mockResolvedValue({
			choices: [{ message: { role: "assistant", content: "ok" } }],
		});
		const answer = gen.chatStateless([{ role: "user", content: "hi" }], { webSearch: true });
		gen.updateConfig(aiConfig({ provider: "custom", model: "other" }));
		await answer;
		expect(oai.chatCreate).not.toHaveBeenCalled();
		expect(oai.responsesCreate.mock.calls[0]?.[0]).toMatchObject({
			safety_check: { level: "high" },
			tools: expect.arrayContaining([{ type: "deepseek_web_search" }]),
		});
	});
	it("applies the profile's safety setting to conversation titles", async () => {
		const gen = makeGen({ model: "deepseek-flash", safetyCheck: true });
		oai.chatCreate.mockResolvedValue({
			choices: [{ finish_reason: "content_filter", message: { content: "hidden title" } }],
		});
		await expect(gen.summarizeTitle([{ role: "user", content: "hi" }])).rejects.toThrow(
			/安全|safety/i,
		);
		expect(oai.chatCreate.mock.calls[0][0].safety_check).toEqual({ level: "high" });
	});

	it("uses the lightweight profile's Responses API for titles", async () => {
		const gen = makeGen({
			lightConnection: aiConfig({ model: "light-title", apiFlavor: "responses" }),
		});
		oai.responsesCreate.mockResolvedValueOnce({ output: [msgItem("Short title")] });
		await expect(gen.summarizeTitle([{ role: "user", content: "Subject" }])).resolves.toBe(
			"Short title",
		);
		expect(params(0)).toMatchObject({ model: "light-title", max_output_tokens: 256 });
		expect(oai.chatCreate).not.toHaveBeenCalled();
	});

	it("continues a tool turn on a chat fallback without executing the tool twice", async () => {
		const gen = makeGen({
			fallbackConnection: aiConfig({ model: "backup-model" }),
		});
		oai.responsesCreate
			.mockResolvedValueOnce({ output: [fnCallItem("fake_tool", {}, "call_1")] })
			.mockRejectedValueOnce(Object.assign(new Error("Unavailable"), { status: 503 }));
		oai.chatCreate.mockResolvedValueOnce({
			choices: [{ message: { role: "assistant", content: "Fallback answer" } }],
		});
		await expect(gen.chatStateless([{ role: "user", content: "Subject" }])).resolves.toBe(
			"Fallback answer",
		);
		expect(toolsMock.executeTool).toHaveBeenCalledOnce();
		expect(oai.chatCreate).toHaveBeenCalledWith(
			expect.objectContaining({
				model: "backup-model",
				messages: expect.arrayContaining([
					expect.objectContaining({
						role: "assistant",
						tool_calls: [
							{ id: "call_1", type: "function", function: { name: "fake_tool", arguments: "{}" } },
						],
					}),
					{ role: "tool", tool_call_id: "call_1", content: "tool-result" },
				]),
			}),
			expect.anything(),
		);
	});

	it.each(["chat", "responses"] as const)(
		"recognizes a streamed terminal refusal via %s",
		async (apiFlavor) => {
			const gen = makeGen({ model: "deepseek-flash", apiFlavor });
			const create = apiFlavor === "chat" ? oai.chatCreate : oai.responsesCreate;
			create.mockResolvedValue(
				streamOf([
					apiFlavor === "chat"
						? { choices: [{ finish_reason: "content_filter", delta: {} }] }
						: {
								type: "response.incomplete",
								response: { incomplete_details: { reason: "content_filter" }, output: [] },
							},
				]),
			);
			const onDelta = vi.fn();
			await expect(
				gen.chatStatelessStream([{ role: "user", content: "hi" }], { onDelta }),
			).rejects.toThrow(/安全|safety/i);
			expect(create).toHaveBeenCalledOnce();
			expect(onDelta).not.toHaveBeenCalled();
		},
	);

	it.each(["chat", "responses"] as const)(
		"restricts hosted tools individually in %s",
		async (apiFlavor) => {
			const gen = makeGen({ model: "deepseek-flash", apiFlavor, nativeWeb: true });
			const create = apiFlavor === "chat" ? oai.chatCreate : oai.responsesCreate;
			const reply =
				apiFlavor === "chat"
					? { choices: [{ message: { role: "assistant", content: "ok" } }] }
					: { output: [msgItem("ok")] };
			create.mockResolvedValue(reply);
			for (const tool of ["web_search", "read_url"]) {
				await gen.chatStatelessStream([{ role: "user", content: "hi" }], {
					onDelta: vi.fn(),
					webSearch: true,
					restrictTools: [tool],
				});
				expect(create.mock.lastCall?.[0].tools).toEqual([{ type: `deepseek_${tool}` }]);
			}
		},
	);
	it.each(["chat", "responses"] as const)(
		"sends the document and exposes cited sources via %s",
		async (apiFlavor) => {
			const gen = makeGen({ model: "deepseek-flash", apiFlavor, nativeWeb: true });
			const create = apiFlavor === "chat" ? oai.chatCreate : oai.responsesCreate;
			const source = { url: "https://example.org/reference", title: "Reference" };
			const annotations = [source, source, { url: "javascript:void(0)", title: "invalid" }].map(
				(s) =>
					apiFlavor === "chat"
						? { type: "url_citation", url_citation: s }
						: { type: "url_citation", ...s },
			);
			create.mockResolvedValue(
				apiFlavor === "chat"
					? {
							choices: [
								{
									message: { role: "assistant", content: "ok", annotations },
									finish_reason: "stop",
								},
							],
						}
					: {
							output: [
								{
									type: "message",
									role: "assistant",
									content: [{ type: "output_text", text: "ok", annotations }],
								},
							],
						},
			);
			const onToolEvent = vi.fn();
			await gen.chatStatelessStream([{ role: "user", content: "read" }], {
				webSearch: true,
				documentId: "file_1",
				onDelta: vi.fn(),
				onToolEvent,
			});
			const body = create.mock.calls[0][0];
			expect(
				(body.input ?? body.messages).find((item: { role: string }) => item.role === "user")
					.content,
			).toContainEqual({
				type: apiFlavor === "chat" ? "file" : "input_file",
				file_id: "file_1",
			});
			expect(onToolEvent).toHaveBeenCalledWith(
				expect.objectContaining({ phase: "end", ok: true, sources: [source] }),
			);
		},
	);
	it.each(["chat", "responses"] as const)(
		"gates hosted search and checks moderation via %s",
		async (apiFlavor) => {
			const gen = makeGen({
				model: "deepseek-flash",
				apiFlavor,
				nativeWeb: true,
				safetyCheck: true,
			});
			const create = apiFlavor === "chat" ? oai.chatCreate : oai.responsesCreate;
			const reply =
				apiFlavor === "chat"
					? { choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] }
					: { output: [msgItem("ok")] };
			const history = [{ role: "user" as const, content: "hi" }];
			create.mockResolvedValue(reply);
			await gen.chatStateless(history, { webSearch: true });
			expect(create.mock.calls[0][0]).toMatchObject({
				safety_check: { level: "high" },
				tools: expect.arrayContaining([
					{ type: "deepseek_web_search" },
					{ type: "deepseek_read_url" },
				]),
			});
			await gen.chatStateless(history);
			expect(create.mock.calls[1][0].tools).not.toContainEqual({ type: "deepseek_web_search" });
			create.mockResolvedValue(
				apiFlavor === "chat"
					? { choices: [{ finish_reason: "content_filter", message: { content: "blocked" } }] }
					: {
							status: "incomplete",
							incomplete_details: { reason: "content_filter" },
							output: [msgItem("blocked")],
						},
			);
			await expect(gen.chatStateless(history)).rejects.toThrow(/安全|safety/i);
			expect(create).toHaveBeenCalledTimes(3);
		},
	);
	it.each([
		["zh-CN", "简体中文"],
		["en", "英文，使用英文标点"],
		["ja", "日文，使用日文标点"],
		["zh-TW", "台湾繁体中文，使用台湾惯用词"],
	] as const)("%s：两种返回方式均传输出语言约束，输入和返回原样保留", async (locale, language) => {
		const texts = createI18n<PackageTextKey, Locale>({
			dicts: PACKAGE_DICTS,
			fallback: "zh-CN",
			locale: "zh-CN",
			voice: "maid",
		});
		const binding = bindPackageText(texts.t, () => texts.state().locale);
		try {
			const gen = makeGen();
			texts.set({ locale });
			for (const streaming of [false, true]) {
				oai.responsesCreate.mockClear();
				oai.responsesCreate.mockResolvedValueOnce(
					streaming
						? streamOf([textDelta("Original、reply。"), completed([msgItem("Original、reply。")])])
						: { output: [msgItem("Original、reply。")] },
				);
				const history = [{ role: "user" as const, content: "Original input {id}" }];
				const deltas: string[] = [];
				const result = streaming
					? await gen.chatStatelessStream(history, {
							onDelta: (text) => deltas.push(text),
							systemPrompt: "Custom system",
						})
					: await gen.chatStateless(history);
				expect(result).toBe("Original、reply。");
				if (streaming) expect(deltas.join("")).toBe("Original、reply。");
				const input = params(0).input as Array<Record<string, unknown>>;
				expect(input[0]?.content).toContain(`【输出语言】面向用户的自然语言内容使用${language}。`);
				expect(input.find((item) => item.role === "user")).toEqual({
					role: "user",
					content: "Original input {id}",
				});
				expect(oai.responsesCreate).toHaveBeenCalledTimes(1);
			}
			expect(oai.chatCreate).not.toHaveBeenCalled();
		} finally {
			binding.dispose();
		}
	});

	it("走 responses.create 而非 chat.completions;input/扁平工具/tool_choice 齐备", async () => {
		oai.responsesCreate.mockResolvedValueOnce(
			streamOf([textDelta("好"), completed([msgItem("好")])]),
		);
		const gen = makeGen();
		const out = await gen.chatStatelessStream([{ role: "user", content: "早" }], {
			onDelta: () => {},
		});
		expect(out).toBe("好");
		expect(oai.chatCreate).not.toHaveBeenCalled();

		const p = params(0);
		expect(p.model).toBe("ds-test");
		expect(p.stream).toBe(true);
		expect(p.messages).toBeUndefined();
		// mock 存的是 input 数组的**引用**,取轮后环会往里 push 本轮产物 ——
		// 所以不按「最后一条」断言,按角色找。
		const input = p.input as Array<Record<string, unknown>>;
		expect(input[0]?.role).toBe("system");
		expect(input.find((it) => it.role === "user")).toMatchObject({ role: "user", content: "早" });
		const tools = p.tools as Array<Record<string, unknown>>;
		expect(tools[0]).toMatchObject({ type: "function", name: "fake_tool", strict: false });
		expect(p.tool_choice).toBe("auto");
	});

	it("非流式(chatStateless):不带 stream,从 output items 取正文", async () => {
		oai.responsesCreate.mockResolvedValueOnce({ output: [msgItem("纯文本答案")] });
		const gen = makeGen({ extraParams: '{"max_output_tokens":100}' });
		const out = await gen.chatStateless([{ role: "user", content: "hi" }]);
		expect(out).toBe("纯文本答案");
		expect(params(0).stream).toBeUndefined();
		// 主人手写的额外参数照常摊进请求体顶层
		expect(params(0).max_output_tokens).toBe(100);
	});

	it.each(["{不是 JSON}", "[]"])("坏额外参数 %s 不拖垮 responses 请求", async (extraParams) => {
		oai.responsesCreate.mockResolvedValueOnce({ output: [msgItem("照常回答")] });
		const gen = makeGen({ extraParams });
		await expect(gen.chatStateless([{ role: "user", content: "hi" }])).resolves.toBe("照常回答");
		expect(oai.chatCreate).not.toHaveBeenCalled();
		expect(oai.responsesCreate).toHaveBeenCalledTimes(1);
		expect(params(0).model).toBe("ds-test");
		expect(params(0).input).toEqual(
			expect.arrayContaining([expect.objectContaining({ role: "user", content: "hi" })]),
		);
	});
});

describe("responses 风味:流式分流与思考参数", () => {
	it("正文走 onDelta、思考走 onReasoning,互不混淆", async () => {
		oai.responsesCreate.mockResolvedValueOnce(
			streamOf([
				thinkDelta("先想"),
				thinkDelta("再想"),
				textDelta("答"),
				completed([msgItem("答")]),
			]),
		);
		const gen = makeGen();
		const deltas: string[] = [];
		const thinks: string[] = [];
		const out = await gen.chatStatelessStream([{ role: "user", content: "问" }], {
			onDelta: (t) => deltas.push(t),
			onReasoning: (t) => thinks.push(t),
		});
		expect(out).toBe("答");
		expect(deltas).toEqual(["答"]);
		expect(thinks).toEqual(["先想", "再想"]);
	});

	it("per-message 思考开 → 标准 reasoning.effort;关(deepseek)→ 显式 effort:none(实测不发=默认思考)", async () => {
		oai.responsesCreate.mockResolvedValueOnce(streamOf([completed([msgItem("a")])]));
		const gen = makeGen();
		await gen.chatStatelessStream([{ role: "user", content: "1" }], {
			onDelta: () => {},
			thinking: { enableThinking: true, thinkingLevel: "high" },
		});
		expect(params(0).reasoning).toEqual({ effort: "max" });

		oai.responsesCreate.mockResolvedValueOnce(streamOf([completed([msgItem("b")])]));
		await gen.chatStatelessStream([{ role: "user", content: "2" }], { onDelta: () => {} });
		expect(params(1).reasoning).toEqual({ effort: "none" });
	});

	it("流式不可用且没吐过字 → 回落非流式,正文补喂回调", async () => {
		oai.responsesCreate
			.mockRejectedValueOnce(new Error("stream unsupported"))
			.mockResolvedValueOnce({ output: [msgItem("回落成功")] });
		const gen = makeGen();
		const deltas: string[] = [];
		const out = await gen.chatStatelessStream([{ role: "user", content: "hi" }], {
			onDelta: (t) => deltas.push(t),
		});
		expect(out).toBe("回落成功");
		expect(deltas).toEqual(["回落成功"]);
		expect(params(0).stream).toBe(true);
		expect(params(1).stream).toBeUndefined();
	});

	it("还没吐字就被取消 → 两条回落(非流式、摘掉 reasoning)都不再发", async () => {
		const ctl = new AbortController();
		const hang = (_p: Record<string, unknown>, opts?: { signal?: AbortSignal }) => {
			queueMicrotask(() => ctl.abort());
			return untilAborted(opts?.signal);
		};
		(oai.responsesCreate as ReturnType<typeof vi.fn>).mockImplementationOnce(hang);
		oai.responsesCreate.mockResolvedValue({ output: [msgItem("不该有这一次")] });
		const gen = makeGen({ enableThinking: true });
		await expect(
			gen.generateRaw("S", "U", undefined, { onText: () => {}, signal: ctl.signal }),
		).rejects.toMatchObject({ cancelled: true });
		expect(oai.responsesCreate).toHaveBeenCalledTimes(1);
	});

	it("reasoning 参数被拒且没吐过字 → 摘掉 reasoning 重试(额外参数保留)", async () => {
		// chatStateless 没有 onDelta → 不会先试流式,第一发即非流式:一共两发。
		oai.responsesCreate
			.mockRejectedValueOnce(new Error("reasoning not supported"))
			.mockResolvedValueOnce({ output: [msgItem("ok")] });
		const gen = makeGen({
			enableThinking: true,
			thinkingLevel: "low",
			extraParams: '{"top_k":5}',
		});
		const out = await gen.chatStateless([{ role: "user", content: "hi" }]);
		expect(out).toBe("ok");
		// 第一发带 reasoning,重试那发不带;两发都带主人的额外参数
		expect(params(0).reasoning).toEqual({ effort: "low" });
		expect(params(0).top_k).toBe(5);
		const last = oai.responsesCreate.mock.calls.length - 1;
		expect(params(last).reasoning).toBeUndefined();
		expect(params(last).top_k).toBe(5);
	});
});

/**
 * temperature 一律不发(退役原因见 commentary-generator.test.ts 的同名块)。o 系推理
 * 模型正是走这套协议接进来的,它们收到 temperature 直接 400 —— 这条路尤其不能带。
 */
describe("responses 风味:temperature 一律不发", () => {
	const sent = (n: number) => "temperature" in params(n);

	it("流式、回落非流式:两发都没有", async () => {
		oai.responsesCreate
			.mockRejectedValueOnce(new Error("stream unsupported"))
			.mockResolvedValueOnce({ output: [msgItem("回落成功")] });
		const gen = makeGen();
		await gen.chatStatelessStream([{ role: "user", content: "hi" }], { onDelta: () => {} });
		expect(params(0).stream).toBe(true);
		expect(params(1).stream).toBeUndefined();
		expect(sent(0)).toBe(false);
		expect(sent(1)).toBe(false);
	});

	it("摘掉 reasoning 重试的那一发同样没有", async () => {
		oai.responsesCreate
			.mockRejectedValueOnce(new Error("reasoning not supported"))
			.mockResolvedValueOnce({ output: [msgItem("ok")] });
		const gen = makeGen({ enableThinking: true });
		await gen.chatStateless([{ role: "user", content: "hi" }]);
		expect(params(1).reasoning).toBeUndefined();
		expect(sent(0)).toBe(false);
		expect(sent(1)).toBe(false);
	});

	it("额外请求参数里写了 temperature → 原样带着 —— 想调它只剩这一个口子", async () => {
		oai.responsesCreate.mockResolvedValueOnce({ output: [msgItem("ok")] });
		const gen = makeGen({ extraParams: '{"temperature": 1.3}' });
		await gen.chatStateless([{ role: "user", content: "hi" }]);
		expect(params(0).temperature).toBe(1.3);
	});
});

describe("responses 风味:工具环", () => {
	it.each(["Final answer", " "])("保留最后一条工具结果，无工具收尾（%j）", async (text) => {
		oai.responsesCreate
			.mockResolvedValueOnce(streamOf([completed([fnCallItem("fake_tool", {}, "fc_last")])]))
			.mockResolvedValueOnce(streamOf([textDelta(text), completed([msgItem(text)])]));

		const result = await makeGen().chatStatelessStream([{ role: "user", content: "Hi" }], {
			onDelta: () => {},
			maxToolRounds: 1,
		});

		expect(result).toBe(text.trim() ? text : "（工具调用轮次已达上限）");
		expect(oai.responsesCreate).toHaveBeenCalledTimes(2);
		expect(params(1)).not.toHaveProperty("tools");
		expect(params(1)).not.toHaveProperty("tool_choice");
		expect(params(1).input).toEqual(
			expect.arrayContaining([
				{ type: "function_call_output", call_id: "fc_last", output: "tool-result" },
			]),
		);
	});

	it("function_call → 执行 → function_call_output 回填;上一轮 output(含 reasoning)原样回传", async () => {
		oai.responsesCreate
			.mockResolvedValueOnce(
				streamOf([
					completed([
						{ type: "reasoning", summary: [] },
						fnCallItem("web_search", { query: "天气" }, "fc_9"),
						fnCallItem("fake_tool", { uid: 123 }, "fc_10"),
					]),
				]),
			)
			.mockResolvedValueOnce(streamOf([textDelta("答案"), completed([msgItem("答案")])]));

		const gen = makeGen();
		const found: WebSearchResult[] = [
			{ title: "T", url: "https://x.example", snippet: "s", siteName: "X 站" },
		];
		gen.setWebSearchSource(() => ({
			backend: "bocha",
			search: async () => found,
			// 找图那条路(皮肤工坊专用)与生成器无关,这里给个空实现占位。
		}));

		const events: ToolTraceEvent[] = [];
		const out = await gen.chatStatelessStream([{ role: "user", content: "查天气" }], {
			onDelta: () => {},
			onToolEvent: (ev) => events.push(ev),
			webSearch: true,
		});
		expect(out).toBe("答案");

		// 第二轮请求体:上一轮全部 output items + 两条 function_call_output
		const input2 = params(1).input as Array<Record<string, unknown>>;
		expect(input2.some((it) => it.type === "reasoning")).toBe(true);
		expect(input2.some((it) => it.type === "function_call")).toBe(true);
		const outputs = input2.filter((it) => it.type === "function_call_output");
		expect(outputs).toHaveLength(2);
		expect(outputs[0]).toMatchObject({ call_id: "fc_9" });
		expect(String(outputs[0]?.output)).toContain("T");
		expect(outputs[1]).toEqual({
			type: "function_call_output",
			call_id: "fc_10",
			output: "tool-result",
		});
		// fake_tool 的数字参数被归一成字符串(与 chat 风味同一课)
		expect(toolsMock.executeTool.mock.calls[0]?.[1]).toEqual({ uid: "123" });

		// 痕迹两拍,web_search 的 end 带结构化来源
		expect(events.filter((e) => e.phase === "start")).toHaveLength(2);
		const ends = events.filter((e) => e.phase === "end");
		expect(ends[0]).toMatchObject({
			ok: true,
			sources: [{ title: "T", url: "https://x.example", siteName: "X 站" }],
		});
	});

	it("工具按结果形状报失败 → 痕迹 end 为失败并带那句话,同一句话作为 function_call_output 喂回,对话继续", async () => {
		oai.responsesCreate
			.mockResolvedValueOnce(streamOf([completed([fnCallItem("fake_tool", { uid: 1 }, "fc_20")])]))
			.mockResolvedValueOnce(streamOf([textDelta("没查到哦"), completed([msgItem("没查到哦")])]));
		toolsMock.executeTool.mockResolvedValueOnce({
			ok: false,
			code: "unavailable",
			message: "获取用户信息失败: 请求被拦截",
		} as never);

		const events: ToolTraceEvent[] = [];
		const out = await makeGen().chatStatelessStream([{ role: "user", content: "查一下" }], {
			onDelta: () => {},
			onToolEvent: (ev) => events.push(ev),
		});

		expect(out).toBe("没查到哦");
		expect(events.find((e) => e.phase === "end")).toMatchObject({
			ok: false,
			message: "获取用户信息失败: 请求被拦截",
		});
		const input2 = params(1).input as Array<Record<string, unknown>>;
		expect(input2.find((it) => it.type === "function_call_output")).toEqual({
			type: "function_call_output",
			call_id: "fc_20",
			output: "获取用户信息失败: 请求被拦截",
		});
	});
});

describe("responses 风味:失败语义", () => {
	it.each([false, true])("429 Retry-After 重试一次，保留请求方式 (stream=%s)", async (stream) => {
		oai.responsesCreate
			.mockRejectedValueOnce(
				Object.assign(new Error("429 Too Many Requests"), {
					status: 429,
					headers: new Headers({ "retry-after": "0" }),
				}),
			)
			.mockResolvedValueOnce(
				stream
					? streamOf([textDelta("OK"), completed([msgItem("OK")])])
					: { output: [msgItem("OK")] },
			);
		const gen = makeGen();
		const messages = [{ role: "user", content: "Hi" }] as const;
		const result = stream
			? gen.chatStatelessStream(messages, { onDelta: () => {} })
			: gen.chatStateless(messages);
		await expect(result).resolves.toBe("OK");
		expect(oai.responsesCreate).toHaveBeenCalledTimes(2);
		expect(params(1)).toEqual(params(0));
	});

	it("请求失败不回落 chat completions —— 静默换协议只会把配置错演成玄学", async () => {
		oai.responsesCreate.mockRejectedValueOnce(Object.assign(new Error("404"), { status: 404 }));
		const gen = makeGen();
		await expect(gen.chatStateless([{ role: "user", content: "hi" }])).rejects.toThrow();
		expect(oai.chatCreate).not.toHaveBeenCalled();
	});
});

describe("responses 风味:卡片工坊的管道", () => {
	const SHOT = "data:image/jpeg;base64,U0hPVA==";
	const look = {
		label: "看一眼",
		definition: {
			type: "function" as const,
			function: { name: "look_card", description: "看一眼", parameters: { type: "object" } },
		},
		execute: async () => ok({ text: "直播卡的截图", images: [SHOT] }),
	};

	it("工具交回图 + 主模型看得见 → function_call_output 之后补一条带 input_image 的 user 项", async () => {
		oai.responsesCreate
			.mockResolvedValueOnce(streamOf([completed([fnCallItem("look_card", {}, "fc_1")])]))
			.mockResolvedValueOnce(streamOf([textDelta("看过了"), completed([msgItem("看过了")])]));
		// custom 兜底档当作看得见图。
		await makeGen({ provider: "custom", enableVision: true }).chatStatelessStream(
			[{ role: "user", content: "看看" }],
			{ onDelta: () => {}, extraTools: [look] },
		);

		const input = params(1).input as Array<Record<string, unknown>>;
		const outAt = input.findIndex((it) => it.type === "function_call_output");
		const imageAt = input.findIndex(
			(it) =>
				it.role === "user" &&
				Array.isArray(it.content) &&
				(it.content as Array<Record<string, unknown>>).some(
					(p) => p.type === "input_image" && p.image_url === SHOT,
				),
		);
		expect(input[outAt]?.output).toBe("直播卡的截图");
		expect(imageAt).toBeGreaterThan(outAt);
	});

	it("maxToolRounds 在这条路上同样生效", async () => {
		for (let i = 0; i < 9; i++) {
			oai.responsesCreate.mockResolvedValueOnce(
				streamOf([completed([fnCallItem("look_card", {}, `fc_${i}`)])]),
			);
		}
		oai.responsesCreate.mockResolvedValueOnce(
			streamOf([textDelta("做完了"), completed([msgItem("做完了")])]),
		);
		const out = await makeGen().chatStatelessStream([{ role: "user", content: "做一整套" }], {
			onDelta: () => {},
			extraTools: [look],
			maxToolRounds: 24,
		});
		expect(out).toBe("做完了");
	});
});
