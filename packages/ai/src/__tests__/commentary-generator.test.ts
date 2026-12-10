/**
 * 单元测试 — `CommentaryGenerator`(packages/ai 首份测试)。
 *
 * 覆盖:
 *   - callAPI 配置守卫(apiKey / baseURL 缺失即抛)
 *   - comment():engine 直接调用的单次点评 —— scene 提示词叠加、per-call override
 *     (model)、多模态图片仅在 enableVision 时下挂、thinking 不支持时的降级重试
 *   - temperature 一律不发(额外参数里写的除外)
 *   - chat():单发(不带历史)/ tool-calling 循环 + MAX_ROUNDS 上限
 *
 * 策略:`openai` 是 `await import("openai")` 动态导入 → `vi.mock` 注入 FakeOpenAI;
 * `./tools` 整体 mock 以隔离 tool 循环(不牵连真实 executeTool / api / 订阅);
 * `./persona-presets#buildSystemPrompt` 保持真实(纯函数,产物不做精确断言)。
 */

import { createI18n, type Locale } from "@bilibili-notify/internal/i18n";
import {
	bindPackageText,
	PACKAGE_DICTS,
	type PackageTextKey,
} from "@bilibili-notify/internal/texts";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { CommentaryGenerator, type CommentaryGeneratorSettings } from "../commentary-generator";
import { ModelRefusal, sanitizeErr } from "../error-utils";
import {
	aiConfig,
	fakeServiceCtx,
	streamOf,
	streamUntilAborted,
	testNouns,
	textChunk,
	untilAborted,
} from "./harness";

// ---------------------------------------------------------------------------
// mocks
// ---------------------------------------------------------------------------

const oai = vi.hoisted(() => {
	const create = vi.fn();
	const ctorArgs: unknown[] = [];
	class FakeOpenAI {
		chat = { completions: { create } };
		constructor(opts: unknown) {
			ctorArgs.push(opts);
		}
	}
	return { create, ctorArgs, FakeOpenAI };
});
vi.mock("openai", () => ({ default: oai.FakeOpenAI }));

const toolsMock = vi.hoisted(() => ({
	// 显式标注前两参(name/args),否则 vi.fn 推出空参元组,.mock.calls[0][0]
	// 会触发 TS2493(索引长度 0 的元组)。运行时仍记录 SUT 传入的全部 7 个实参。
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
	TOOL_DEFINITIONS: [{ type: "function", function: { name: "fake_tool", parameters: {} } }],
	renderToolDefinitions: () => [
		{ type: "function", function: { name: "fake_tool", parameters: {} } },
	],
	executeTool: toolsMock.executeTool,
}));

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

/** 场景提示词取两个好认的哨兵串 —— 断言靠它们分辨这一段有没有拼进 prompt。 */
function makeConfig(over: Partial<CommentaryGeneratorSettings> = {}): CommentaryGeneratorSettings {
	return aiConfig({
		dynamicPrompt: "DYN_SCENE_PROMPT",
		liveSummaryPrompt: "LIVE_SCENE_PROMPT",
		...over,
	});
}

/** 一台 generator 与公开 logger 上的告警监听;不关心告警的用例只取 gen。 */
function makeGen(over: Partial<CommentaryGeneratorSettings> = {}): {
	gen: CommentaryGenerator;
	warn: ReturnType<typeof vi.fn>;
} {
	const ctx = fakeServiceCtx();
	const warn = vi.fn();
	ctx.logger.warn = warn;
	const gen = new CommentaryGenerator({
		serviceCtx: ctx,
		config: makeConfig(over),
		nouns: testNouns,
	});
	return { gen, warn };
}

interface ChatMsg {
	role: string;
	content: unknown;
}
function msgResp(content: string | null): { choices: Array<{ message: ChatMsg }> } {
	return { choices: [{ message: { role: "assistant", content } }] };
}
function toolCallResp(name: string, args: object, id = "call_1"): unknown {
	return {
		choices: [
			{
				message: {
					role: "assistant",
					content: null,
					tool_calls: [
						{ id, type: "function", function: { name, arguments: JSON.stringify(args) } },
					],
				},
			},
		],
	};
}

/** 读第 n 次 create() 调用的 params。 */
function createParams(n: number): {
	model: string;
	messages: ChatMsg[];
	temperature?: number;
	tools?: unknown;
	stream?: boolean;
	/**
	 * Python SDK 独有的写法,Node 侧发出去谁也不认。留在这里只为断言它**不再出现**
	 * —— 曾经思考参数就是被塞进这个字段里,于是从来没有真正生效过。
	 */
	extra_body?: Record<string, unknown>;
	// provider 方言参数一律落在请求体顶层。
	enable_thinking?: boolean;
	thinking_budget?: number;
	thinking?: unknown;
	reasoning?: unknown;
	reasoning_effort?: string;
	top_k?: number;
	enable_search?: boolean;
} {
	const call = oai.create.mock.calls[n];
	if (!call) throw new Error(`create 未被调用第 ${n} 次`);
	return call[0] as ReturnType<typeof createParams>;
}

beforeEach(() => {
	oai.create.mockReset();
	oai.ctorArgs.length = 0;
	toolsMock.executeTool.mockClear();
	toolsMock.executeTool.mockResolvedValue({ ok: true, text: "tool-result" });
});

const LIGHT_CONNECTION = aiConfig({
	model: "light-model",
	apiKey: "light-secret",
	baseURL: "https://light.test/v1",
});
const FALLBACK_CONNECTION = aiConfig({
	model: "backup-model",
	apiKey: "backup-secret",
	baseURL: "https://backup.test/v1",
});

describe("AI profile routing", () => {
	it("routes commentary to the light profile while chat and model overrides use the primary", async () => {
		const { gen } = makeGen({ lightConnection: LIGHT_CONNECTION, lightForCommentary: true });
		oai.create.mockResolvedValue(msgResp("ok"));
		await gen.comment("post", "post");
		await gen.comment("live", "liveSummary");
		await gen.comment("override", "post", undefined, { model: "explicit-model" });
		await gen.chatStateless([{ role: "user", content: "chat" }]);
		expect(oai.create.mock.calls.map(([params]) => params.model)).toEqual([
			"light-model",
			"light-model",
			"explicit-model",
			"gpt-test",
		]);
	});

	it.each([500, 429])("switches to the fallback profile after HTTP %s", async (status) => {
		const { gen, warn } = makeGen({
			lightConnection: LIGHT_CONNECTION,
			lightForCommentary: true,
			fallbackConnection: FALLBACK_CONNECTION,
		});
		oai.create.mockRejectedValueOnce(
			Object.assign(new Error("light-secret backup-secret sk-test"), { status }),
		);
		oai.create.mockResolvedValueOnce(msgResp("Fallback answer"));
		await expect(gen.comment("post", "post")).resolves.toBe("Fallback answer");
		expect(oai.create.mock.calls.map(([params]) => params.model)).toEqual([
			"light-model",
			"backup-model",
		]);
		expect(oai.ctorArgs.at(-1)).toMatchObject({
			apiKey: "backup-secret",
			baseURL: "https://backup.test/v1",
		});
		expect(warn).toHaveBeenCalledOnce();
		expect(warn.mock.calls.flat(Infinity).join(" ")).not.toMatch(
			/light-secret|backup-secret|sk-test/,
		);
	});

	it("does not switch to a text-only fallback when the request includes an image", async () => {
		const { gen } = makeGen({ enableVision: true, fallbackConnection: FALLBACK_CONNECTION });
		oai.create.mockRejectedValue(Object.assign(new Error("Unavailable"), { status: 503 }));

		await expect(
			gen.chatStateless([{ role: "user", content: "Describe the image" }], {
				imageUrls: ["https://images.test/photo.jpg"],
			}),
		).rejects.toThrow("Unavailable");
		expect(oai.create.mock.calls.map(([params]) => params.model)).toEqual(["gpt-test"]);
	});

	it.each([{ apiKey: "another-key" }, { baseURL: "https://other.test/v1" }])(
		"does not switch a document request to a fallback with %j",
		async (connection) => {
			const { gen } = makeGen({
				fallbackConnection: aiConfig({ model: "backup-model", ...connection }),
			});
			oai.create.mockRejectedValue(Object.assign(new Error("Unavailable"), { status: 503 }));

			await expect(
				gen.chatStatelessStream([{ role: "user", content: "Read the document" }], {
					onDelta: vi.fn(),
					documentId: "file-test",
				}),
			).rejects.toThrow("Unavailable");
			expect(oai.ctorArgs).toHaveLength(1);
		},
	);

	it("sends the original image to a fallback that supports images", async () => {
		const { gen } = makeGen({
			enableVision: true,
			fallbackConnection: { ...FALLBACK_CONNECTION, enableVision: true },
		});
		const url = "https://images.test/photo.jpg";
		oai.create
			.mockRejectedValueOnce(Object.assign(new Error("Unavailable"), { status: 503 }))
			.mockResolvedValueOnce(msgResp("Fallback image description"));

		await expect(
			gen.chatStateless([{ role: "user", content: "Describe the image" }], { imageUrls: [url] }),
		).resolves.toBe("Fallback image description");
		expect(createParams(1)).toMatchObject({ model: "backup-model" });
		expect(createParams(1).messages.find((message) => message.role === "user")?.content).toEqual([
			{ type: "text", text: "Describe the image" },
			{ type: "image_url", image_url: { url } },
		]);
	});

	it("does not fail over a cancelled request or a model refusal", async () => {
		const { gen } = makeGen({ fallbackConnection: FALLBACK_CONNECTION });
		const controller = new AbortController();
		oai.create.mockImplementationOnce(() => {
			controller.abort();
			throw Object.assign(new Error("Unavailable"), { status: 500 });
		});
		await expect(
			gen.comment("abort", "post", undefined, { signal: controller.signal }),
		).rejects.toMatchObject({ cancelled: true });

		oai.create.mockResolvedValueOnce({ choices: [{ finish_reason: "content_filter" }] });
		await expect(gen.comment("refused", "post")).rejects.toBeInstanceOf(ModelRefusal);
		expect(oai.create.mock.calls.map(([params]) => params.model)).toEqual(["gpt-test", "gpt-test"]);
	});

	it.each([
		textChunk("first text"),
		{ choices: [{ delta: { reasoning_content: "first thought" } }] },
	])("does not switch providers once streamed content reaches the caller", async (chunk) => {
		const { gen } = makeGen({ fallbackConnection: FALLBACK_CONNECTION });
		oai.create.mockResolvedValueOnce({
			async *[Symbol.asyncIterator]() {
				yield chunk;
				throw Object.assign(new Error("Connection dropped"), { status: 503 });
			},
		});
		const onDelta = vi.fn();
		const onReasoning = vi.fn();
		await expect(
			gen.chatStatelessStream([{ role: "user", content: "Subject" }], { onDelta, onReasoning }),
		).rejects.toThrow("Connection dropped");
		expect(onDelta.mock.calls.length + onReasoning.mock.calls.length).toBe(1);
		expect(oai.create).toHaveBeenCalledOnce();
	});

	it.each([new Error("Connection timed out"), new TypeError("fetch failed")])(
		"tries a fallback only once after a transport failure",
		async (error) => {
			const { gen } = makeGen({
				lightConnection: LIGHT_CONNECTION,
				fallbackConnection: FALLBACK_CONNECTION,
			});
			oai.create
				.mockRejectedValueOnce(error)
				.mockRejectedValueOnce(
					Object.assign(new Error("backup-secret light-secret sk-test"), { status: 502 }),
				);
			await expect(gen.comment("post", "post")).rejects.toThrow("*** *** ***");
			expect(oai.create.mock.calls.map(([params]) => params.model)).toEqual([
				"gpt-test",
				"backup-model",
			]);
		},
	);

	it("redacts all configured API keys, including plain occurrences", () => {
		const config = aiConfig({
			lightConnection: LIGHT_CONNECTION,
			fallbackConnection: FALLBACK_CONNECTION,
		});
		expect(
			sanitizeErr(new Error("sk-test, light-secret, backup-secret, Bearer token"), config),
		).toBe("***, ***, ***, Bearer ***");
	});
});

// ---------------------------------------------------------------------------
// callAPI 配置守卫
// ---------------------------------------------------------------------------

describe("CommentaryGenerator — 输出语言", () => {
	it.each(["chat", "stateless", "customStream", "raw", "liveSummary"] as const)(
		"%s：共用输出约束覆盖当前语言，正文与结构字段不改写",
		async (method) => {
			const texts = createI18n<PackageTextKey, Locale>({
				dicts: PACKAGE_DICTS,
				fallback: "zh-CN",
				locale: "zh-CN",
				voice: "maid",
			});
			const binding = bindPackageText(texts.t, () => texts.state().locale);
			try {
				const { gen } = makeGen();
				for (const [locale, language] of [
					["en", "英文"],
					["ja", "日文"],
					["zh-TW", "台湾繁体中文"],
					["zh-CN", "简体中文"],
				] as const) {
					texts.set({ locale });
					oai.create.mockClear();
					const answer = '{"id":"keep_enum","label":"原文、Original。{name}"}';
					const streaming = method === "raw" || method === "customStream";
					oai.create.mockResolvedValueOnce(
						streaming ? streamOf([textChunk(answer)]) : msgResp(answer),
					);
					const history = [{ role: "user" as const, content: "Original creator 原文 {name}" }];
					const deltas: string[] = [];
					const result =
						method === "chat"
							? await gen.chat("Original creator 原文 {name}")
							: method === "stateless"
								? await gen.chatStateless(history)
								: method === "customStream"
									? await gen.chatStatelessStream(history, {
											systemPrompt: "Custom system",
											systemSuffix: "Custom suffix",
											persona: false,
											onDelta: (text) => deltas.push(text),
										})
									: method === "raw"
										? await gen.generateRaw(
												"Raw system",
												"Original creator 原文 {name}",
												undefined,
												{
													onText: (text) => deltas.push(text),
												},
											)
										: await gen.comment("Original creator 原文 {name}", "liveSummary");
					expect(result).toBe(answer);
					if (streaming) expect(deltas.join("")).toBe(answer);
					const params = createParams(0);
					const system = params.messages[0]?.content as string;
					expect(system).toContain(`【输出语言】面向用户的自然语言内容使用${language}`);
					expect(system.split("【输出语言】")).toHaveLength(2);
					expect(system).toContain(
						"用户明确要求逐字保留的片段，不论使用哪种语言，都必须完整原样输出，不得翻译、拆分或省略",
					);
					if (method === "customStream")
						expect(system).toMatch(/^Custom system\n\nCustom suffix\n\n/);
					if (method === "raw") expect(system).toMatch(/^Raw system\n\n/);
					expect(params.messages[1]).toEqual({
						role: "user",
						content: "Original creator 原文 {name}",
					});
					expect(oai.create).toHaveBeenCalledTimes(1);
				}
			} finally {
				binding.dispose();
			}
		},
	);

	it("在途工具轮沿用请求开始时的语言，下一次请求才换语言", async () => {
		const texts = createI18n<PackageTextKey, Locale>({
			dicts: PACKAGE_DICTS,
			fallback: "zh-CN",
			locale: "en",
			voice: "plain",
		});
		const binding = bindPackageText(texts.t, () => texts.state().locale);
		try {
			const { gen } = makeGen();
			oai.create
				.mockImplementationOnce(async () => {
					texts.set({ locale: "ja" });
					return toolCallResp("fake_tool", {});
				})
				.mockResolvedValueOnce(msgResp("English reply"));
			expect(await gen.chat("Original input")).toBe("English reply");
			for (const index of [0, 1])
				expect(createParams(index).messages[0]?.content).toContain(
					"【输出语言】面向用户的自然语言内容使用英文，使用英文标点。",
				);
			oai.create.mockResolvedValueOnce(msgResp("日本語"));
			expect(await gen.comment("Next input")).toBe("日本語");
			expect(createParams(2).messages[0]?.content).toContain(
				"【输出语言】面向用户的自然语言内容使用日文，使用日文标点。",
			);
			expect(oai.create).toHaveBeenCalledTimes(3);
		} finally {
			binding.dispose();
		}
	});

	it("提示词预览与当前请求使用同一输出语言，切换不改已取得的预览", () => {
		const texts = createI18n<PackageTextKey, Locale>({
			dicts: PACKAGE_DICTS,
			fallback: "zh-CN",
			locale: "zh-CN",
			voice: "maid",
		});
		const binding = bindPackageText(texts.t, () => texts.state().locale);
		try {
			const { gen } = makeGen();
			texts.set({ locale: "en" });
			const before = gen.getSystemPrompt({ scene: "liveSummary" });
			expect(before).toContain("【输出语言】面向用户的自然语言内容使用英文，使用英文标点。");
			expect(before).toContain("LIVE_SCENE_PROMPT");
			texts.set({ locale: "ja" });
			expect(gen.getSystemPrompt()).toContain(
				"【输出语言】面向用户的自然语言内容使用日文，使用日文标点。",
			);
			expect(before).not.toContain("使用日文");
		} finally {
			binding.dispose();
		}
	});

	it.each([
		["zh-CN", "简体中文"],
		["en", "英文，使用英文标点"],
		["ja", "日文，使用日文标点"],
		["zh-TW", "台湾繁体中文，使用台湾惯用词"],
	] as const)(
		"%s：常驻生成器发请求时取语言，保留场景提示词和输入原文",
		async (locale, language) => {
			const texts = createI18n<PackageTextKey, Locale>({
				dicts: PACKAGE_DICTS,
				fallback: "zh-CN",
				locale: "zh-CN",
				voice: "maid",
			});
			const binding = bindPackageText(texts.t, () => texts.state().locale);
			try {
				const { gen } = makeGen({ dynamicPrompt: "用中文点评{postNoun}，保留{custom}。" });
				texts.set({ locale });
				oai.create.mockResolvedValueOnce(msgResp("Original reply，句号。"));
				expect(await gen.comment("Original input {custom}", "post")).toBe("Original reply，句号。");
				const params = createParams(0);
				const system = params.messages[0]?.content as string;
				expect(system).toContain("用中文点评作品，保留{custom}。");
				expect(system).toContain(`【输出语言】面向用户的自然语言内容使用${language}。`);
				expect(system).toMatch(
					/前文出现其他语言要求时，以本条为准。保留代码、字段名、枚举值、占位符和引用原文；用户明确要求逐字保留的片段，不论使用哪种语言，都必须完整原样输出，不得翻译、拆分或省略；结构化输出仍严格遵守原格式。$/,
				);
				expect(params.messages[1]).toEqual({ role: "user", content: "Original input {custom}" });
				expect(oai.create).toHaveBeenCalledTimes(1);
			} finally {
				binding.dispose();
			}
		},
	);
});

describe("CommentaryGenerator — 配置守卫", () => {
	it("apiKey 缺失 → comment() 抛「AI apiKey 未配置」", async () => {
		const { gen } = makeGen({ apiKey: "" });
		await expect(gen.comment("hi")).rejects.toThrow("AI apiKey 未配置");
	});

	it("baseURL 缺失 → comment() 抛「AI baseURL 未配置」", async () => {
		const { gen } = makeGen({ baseURL: "" });
		await expect(gen.comment("hi")).rejects.toThrow("AI baseURL 未配置");
	});

	it("同一连接与超时的请求复用客户端，更新配置后重建", async () => {
		const config = makeConfig();
		const { gen } = makeGen();
		oai.create.mockResolvedValue(msgResp("OK"));

		await Promise.all([gen.comment("First"), gen.comment("Second")]);
		expect(oai.ctorArgs).toHaveLength(1);
		expect(oai.ctorArgs[0]).toMatchObject({ timeout: 120_000 });

		await gen.comment("Short deadline", undefined, undefined, { timeoutMs: 20_000 });
		await gen.summarizeTitle([{ role: "user", content: "Title subject" }]);
		expect(oai.ctorArgs).toHaveLength(2);
		expect(oai.ctorArgs[1]).toMatchObject({ timeout: 20_000 });

		gen.updateConfig({ ...config, model: "updated-model" });
		await gen.comment("After update");
		expect(oai.ctorArgs).toHaveLength(3);
		expect(createParams(4)).toMatchObject({ model: "updated-model" });
	});
});

// ---------------------------------------------------------------------------
// comment()
// ---------------------------------------------------------------------------

describe("CommentaryGenerator.comment", () => {
	it("正常返回 message.content;OpenAI 用 config 的 apiKey/baseURL 构造", async () => {
		const { gen } = makeGen();
		oai.create.mockResolvedValueOnce(msgResp("点评内容"));
		const out = await gen.comment("某 UP 发了动态");
		expect(out).toBe("点评内容");
		expect(oai.create).toHaveBeenCalledTimes(1);
		expect(oai.ctorArgs[0]).toMatchObject({
			apiKey: "sk-test",
			baseURL: "https://api.test/v1",
		});
	});

	it("content 为 null → 返回空串", async () => {
		const { gen } = makeGen();
		oai.create.mockResolvedValueOnce(msgResp(null));
		expect(await gen.comment("x")).toBe("");
	});

	it("scene=post → system prompt 叠加 dynamicPrompt", async () => {
		const { gen } = makeGen();
		oai.create.mockResolvedValueOnce(msgResp("ok"));
		await gen.comment("内容", "post");
		const sys = createParams(0).messages[0]?.content as string;
		expect(sys).toContain("DYN_SCENE_PROMPT");
	});

	it("override.model 覆盖 config 值", async () => {
		const { gen } = makeGen();
		oai.create.mockResolvedValueOnce(msgResp("ok"));
		await gen.comment("内容", "post", undefined, { model: "override-model" });
		expect(createParams(0).model).toBe("override-model");
	});

	it("enableVision=true + imageUrls → user 消息变多模态(text + image_url)", async () => {
		const { gen } = makeGen({ enableVision: true });
		oai.create.mockResolvedValueOnce(msgResp("ok"));
		await gen.comment("看图", "post", ["http://img/1.jpg"]);
		// 注:round 循环会把 assistant 响应 push 进同一 apiMessages 引用,故定位
		// content 为数组的那条 user 消息,而非取末元素。
		const msgs = createParams(0).messages;
		const visionMsg = msgs.find((m) => m.role === "user" && Array.isArray(m.content));
		expect(visionMsg).toBeDefined();
		const parts = visionMsg?.content as Array<{ type: string }>;
		expect(parts.some((x) => x.type === "image_url")).toBe(true);
	});

	it("enableVision=false + imageUrls → 不下挂图片(user content 仍是纯字符串)", async () => {
		const { gen } = makeGen({ enableVision: false });
		oai.create.mockResolvedValueOnce(msgResp("ok"));
		await gen.comment("看图", "post", ["http://img/1.jpg"]);
		const msgs = createParams(0).messages;
		const userMsg = msgs.find((m) => m.role === "user");
		expect(typeof userMsg?.content).toBe("string");
	});

	it("enableThinking=true 且首请求抛错 → 降级重试(第二次不带思考参数)", async () => {
		const { gen } = makeGen({ provider: "siliconflow", enableThinking: true });
		oai.create
			.mockRejectedValueOnce(new Error("thinking unsupported"))
			.mockResolvedValueOnce(msgResp("降级成功"));
		const out = await gen.comment("x");
		expect(out).toBe("降级成功");
		expect(oai.create).toHaveBeenCalledTimes(2);
		expect(createParams(0).enable_thinking).toBe(true);
		expect(createParams(1).enable_thinking).toBeUndefined();
	});

	it("enableThinking=false 且请求抛错 → 直接抛出,不重试", async () => {
		const { gen } = makeGen({ enableThinking: false });
		oai.create.mockRejectedValueOnce(new Error("boom"));
		await expect(gen.comment("x")).rejects.toThrow("boom");
		expect(oai.create).toHaveBeenCalledTimes(1);
	});

	describe("provider 方言参数上线", () => {
		it("落在请求体顶层,而不是 extra_body", async () => {
			// extra_body 是 Python SDK 的糖(它会摊平);Node 的 openai 包不认识它,
			// 会原样序列化成一个嵌套字段发出去 —— 没有任何服务商读得懂。
			const { gen } = makeGen({
				provider: "siliconflow",
				enableThinking: true,
				thinkingLevel: "medium",
			});
			oai.create.mockResolvedValueOnce(msgResp("ok"));
			await gen.comment("x");
			expect(createParams(0)).toMatchObject({ enable_thinking: true, thinking_budget: 16384 });
			expect(createParams(0).extra_body).toBeUndefined();
		});

		it("换一家就换一套写法", async () => {
			const { gen } = makeGen({
				provider: "deepseek",
				enableThinking: true,
				thinkingLevel: "high",
			});
			oai.create.mockResolvedValueOnce(msgResp("ok"));
			await gen.comment("x");
			expect(createParams(0)).toMatchObject({
				thinking: { type: "enabled" },
				reasoning_effort: "max",
			});
			expect(createParams(0).enable_thinking).toBeUndefined();
		});

		it("兜底档一个方言字段都不发", async () => {
			const { gen } = makeGen({ provider: "custom", enableThinking: true });
			oai.create.mockResolvedValueOnce(msgResp("ok"));
			await gen.comment("x");
			const p = createParams(0);
			expect(p.enable_thinking).toBeUndefined();
			expect(p.thinking).toBeUndefined();
			expect(p.reasoning).toBeUndefined();
		});
	});

	describe("额外请求参数", () => {
		it("摊进请求体顶层", async () => {
			const { gen } = makeGen({ provider: "custom", extraParams: '{"top_k": 40}' });
			oai.create.mockResolvedValueOnce(msgResp("ok"));
			await gen.comment("x");
			expect(createParams(0).top_k).toBe(40);
		});

		it("与内建参数冲突时主人写的赢", async () => {
			const { gen } = makeGen({
				provider: "siliconflow",
				enableThinking: true,
				thinkingLevel: "low",
				extraParams: '{"thinking_budget": 999}',
			});
			oai.create.mockResolvedValueOnce(msgResp("ok"));
			await gen.comment("x");
			expect(createParams(0).thinking_budget).toBe(999);
			// 没被覆盖的那半仍然生效。
			expect(createParams(0).enable_thinking).toBe(true);
		});

		it("覆盖不了 messages —— 覆盖了就是整段对话凭空消失", async () => {
			const { gen, warn } = makeGen({ provider: "custom", extraParams: '{"messages": []}' });
			oai.create.mockResolvedValue(msgResp("ok"));
			await gen.comment("正文在此");
			await gen.comment("还有正文");
			expect(createParams(0).messages.length).toBeGreaterThan(0);
			expect(createParams(1).messages.length).toBeGreaterThan(0);
			expect(warn).toHaveBeenCalledExactlyOnceWith("已忽略会覆盖请求结构的AI额外参数", {
				fields: ["messages"],
			});
		});

		it.each([
			["{不是 JSON}", "额外请求参数不是合法 JSON:"],
			["[]", "额外请求参数必须是一个 JSON 对象"],
		])("坏额外参数 %s 不拖垮请求,同一原因只告警一次", async (extraParams, message) => {
			const { gen, warn } = makeGen({ provider: "custom", extraParams });
			oai.create.mockResolvedValue(msgResp("ok"));
			await expect(gen.comment("x")).resolves.toBe("ok");
			await expect(gen.comment("y")).resolves.toBe("ok");
			expect(oai.create).toHaveBeenCalledTimes(2);
			expect(createParams(0)).toMatchObject({ model: "gpt-test" });
			expect(createParams(0).messages.length).toBeGreaterThan(0);
			expect(warn).toHaveBeenCalledExactlyOnceWith("AI额外请求参数无效，忽略本次额外参数", {
				code: "invalid",
				message: expect.stringContaining(message),
			});
		});

		it("降级重试时额外参数原样带着 —— 摘掉的只该是女仆自己加的思考参数", async () => {
			const { gen } = makeGen({
				provider: "siliconflow",
				enableThinking: true,
				extraParams: '{"top_k": 40}',
			});
			oai.create
				.mockRejectedValueOnce(new Error("thinking unsupported"))
				.mockResolvedValueOnce(msgResp("降级成功"));
			await gen.comment("x");
			expect(createParams(1).enable_thinking).toBeUndefined();
			expect(createParams(1).top_k).toBe(40);
		});
	});

	it("AI1:网关返回空 choices → 抛明确错误(非不可读的 TypeError)", async () => {
		const { gen } = makeGen();
		oai.create.mockResolvedValueOnce({ choices: [] });
		const msg = await gen.comment("x").then(
			() => "<resolved>",
			(e: unknown) => (e as Error).message,
		);
		expect(msg).toMatch(/空 choices/);
		expect(msg).not.toMatch(/Cannot read properties/); // 不再是不可读的 TypeError
	});
});

// ---------------------------------------------------------------------------
// temperature 退役
// ---------------------------------------------------------------------------

/**
 * temperature **一律不发**,走服务商自己的默认值。
 *
 * Claude Opus 4.7 起的模型、OpenAI 的推理模型收到它直接 400;DeepSeek 开思考时
 * 静默忽略它。它曾经每次请求都带着(默认 0.7),方言降级重试也不摘 —— 换上这类
 * 模型整条 AI 链路都会失败,设置页上还关不掉。
 *
 * 真想调的主人从「额外请求参数」写 `{"temperature": 1.3}`:那是唯一的口子,
 * 所以 extra-params 的 BLOCKED_KEYS 刻意不挡它,这里也钉住它原样发得出去。
 */
describe("CommentaryGenerator — temperature 一律不发", () => {
	const sent = (n: number) => "temperature" in createParams(n);

	it("非流式点评:请求体里没有 temperature", async () => {
		const { gen } = makeGen();
		oai.create.mockResolvedValueOnce(msgResp("ok"));
		await gen.comment("x");
		expect(sent(0)).toBe(false);
	});

	it("流式聊天:请求体里没有 temperature", async () => {
		const { gen } = makeGen();
		oai.create.mockResolvedValueOnce(streamOf([textChunk("好")]));
		await gen.chatStatelessStream([{ role: "user", content: "x" }], { onDelta: () => {} });
		expect(createParams(0).stream).toBe(true);
		expect(sent(0)).toBe(false);
	});

	it("流式不可用回落非流式:两发都没有", async () => {
		const { gen } = makeGen();
		oai.create
			.mockRejectedValueOnce(new Error("stream is not supported"))
			.mockResolvedValueOnce(msgResp("整段回复"));
		await gen.chatStatelessStream([{ role: "user", content: "x" }], { onDelta: () => {} });
		expect(oai.create).toHaveBeenCalledTimes(2);
		expect(createParams(1).stream).toBeUndefined();
		expect(sent(0)).toBe(false);
		expect(sent(1)).toBe(false);
	});

	it("方言降级重试:摘掉方言重来的那一发同样没有", async () => {
		const { gen } = makeGen({ provider: "siliconflow", enableThinking: true });
		oai.create
			.mockRejectedValueOnce(new Error("thinking unsupported"))
			.mockResolvedValueOnce(msgResp("降级成功"));
		await gen.comment("x");
		expect(oai.create).toHaveBeenCalledTimes(2);
		// 第二发确实是摘了方言的那一发,不是别的什么重来。
		expect(createParams(1).enable_thinking).toBeUndefined();
		expect(sent(0)).toBe(false);
		expect(sent(1)).toBe(false);
	});

	it("额外请求参数里写了 temperature → 原样带着,降级重试也带着 —— 想调它只剩这一个口子", async () => {
		const { gen } = makeGen({
			provider: "siliconflow",
			enableThinking: true,
			extraParams: '{"temperature": 1.3}',
		});
		oai.create
			.mockRejectedValueOnce(new Error("thinking unsupported"))
			.mockResolvedValueOnce(msgResp("降级成功"));
		await gen.comment("x");
		expect(createParams(0).temperature).toBe(1.3);
		expect(createParams(1).temperature).toBe(1.3);
	});
});

// ---------------------------------------------------------------------------
// chat() — 单发 / 工具循环
// ---------------------------------------------------------------------------

describe("CommentaryGenerator.chat — 单发 + 工具循环", () => {
	it("单发:同一台 generator 连问两次,第二次只带这一条 user 消息", async () => {
		const { gen } = makeGen({ maxHistory: 5 });
		oai.create.mockResolvedValueOnce(msgResp("答1")).mockResolvedValueOnce(msgResp("答2"));
		await gen.chat("问1");
		await gen.chat("问2");

		const msgs2 = createParams(1).messages;
		expect(msgs2[0]?.role).toBe("system");
		expect(msgs2[1]).toEqual({ role: "user", content: "问2" });
		const texts = msgs2.map((m) => m.content);
		expect(texts).not.toContain("问1");
		expect(texts).not.toContain("答1");
	});

	it("tool-calling:首响应带 tool_calls → 执行工具 → 二响应返回内容", async () => {
		const { gen } = makeGen();
		oai.create
			.mockResolvedValueOnce(toolCallResp("fake_tool", { q: "abc" }))
			.mockResolvedValueOnce(msgResp("最终回答"));
		const result = await gen.chat("帮我查");

		expect(result).toBe("最终回答");
		expect(toolsMock.executeTool).toHaveBeenCalledTimes(1);
		expect(toolsMock.executeTool.mock.calls[0]?.[0]).toBe("fake_tool");
		expect(toolsMock.executeTool.mock.calls[0]?.[1]).toEqual({ q: "abc" });
	});

	it("tool-calling 持续返回工具调用 → MAX_ROUNDS(8)后用已有结果生成正文", async () => {
		const { gen } = makeGen();
		for (let round = 0; round < 8; round++) {
			oai.create.mockResolvedValueOnce(toolCallResp("fake_tool", {}, `call_${round}`));
		}
		oai.create.mockResolvedValueOnce(msgResp("最终回答"));
		const result = await gen.chat("死循环工具");
		expect(result).toBe("最终回答");
		expect(oai.create).toHaveBeenCalledTimes(9);
		const wrapUp = oai.create.mock.calls[8]?.[0];
		expect(wrapUp).not.toHaveProperty("tools");
		expect(wrapUp).not.toHaveProperty("tool_choice");
		expect(wrapUp.messages.at(-1)).toEqual({
			role: "tool",
			tool_call_id: "call_7",
			content: "tool-result",
		});
	});

	it.each(["answer", "empty", "failure"])("comment 工具预算用完后收尾 (%s)", async (outcome) => {
		const { gen } = makeGen();
		const save = vi.fn(async () => ({ ok: true as const, message: "Saved" }));
		for (let round = 0; round < 4; round++) {
			oai.create.mockResolvedValueOnce(
				toolCallResp("remember_creator_fact", { content: "A recurring series" }, `call_${round}`),
			);
		}
		if (outcome === "failure") {
			oai.create.mockRejectedValueOnce(new Error("Provider failed during wrap-up"));
		} else {
			oai.create.mockResolvedValueOnce(msgResp(outcome === "answer" ? "A finished comment" : " "));
		}
		const result = gen.comment("New post", "post", undefined, { onCreatorMemoryOp: save });
		if (outcome === "answer") {
			await expect(result).resolves.toBe("A finished comment");
		} else {
			await expect(result).rejects.toThrow(/wrap-up/i);
		}
		expect(oai.create).toHaveBeenCalledTimes(5);
		expect(save).toHaveBeenCalledTimes(3);
		const wrapUp = oai.create.mock.calls[4]?.[0];
		expect(wrapUp).not.toHaveProperty("tools");
		expect(wrapUp).not.toHaveProperty("tool_choice");
		expect(wrapUp.messages.at(-1)).toMatchObject({ role: "tool", tool_call_id: "call_3" });
	});

	it("工具参数 JSON 解析失败 → 不抛,作为工具错误结果继续", async () => {
		const { gen } = makeGen();
		const badArgs = {
			choices: [
				{
					message: {
						role: "assistant",
						content: null,
						tool_calls: [
							{
								id: "c1",
								type: "function",
								function: { name: "fake_tool", arguments: "{不是json" },
							},
						],
					},
				},
			],
		};
		oai.create.mockResolvedValueOnce(badArgs).mockResolvedValueOnce(msgResp("收尾"));
		const result = await gen.chat("x");
		expect(result).toBe("收尾");
		// 解析失败时 executeTool 不会被调用(在 JSON.parse 阶段就 catch)
		expect(toolsMock.executeTool).not.toHaveBeenCalled();
	});

	/**
	 * openai SDK v5 起 `tool_calls` 是**联合类型**(function | custom)。我们从不声明
	 * custom 工具,所以这一帧只可能来自协议跑偏的兼容网关 —— 但它一旦来了,不许把
	 * 整轮对话带走,更不许静默跳过:每个 tool_call 都欠一条 tool 消息,少一条下一轮
	 * 就会被网关判成 tool_call 没有应答而整个请求报错。
	 */
	it("网关回了 custom 类型的 tool_call → 不执行、不抛,但仍补上应答让下一轮成立", async () => {
		const { gen } = makeGen();
		const customCall = {
			choices: [
				{
					message: {
						role: "assistant",
						content: null,
						tool_calls: [{ id: "c9", type: "custom", custom: { name: "weird", input: "x" } }],
					},
				},
			],
		};
		oai.create.mockResolvedValueOnce(customCall).mockResolvedValueOnce(msgResp("收尾"));

		const result = await gen.chat("x");

		expect(result).toBe("收尾");
		expect(toolsMock.executeTool).not.toHaveBeenCalled();
		// 第二轮必须带着那条 id 对得上的 tool 应答,否则网关会拒掉整个请求。
		const reply = createParams(1).messages.find(
			(m) => (m as { tool_call_id?: string }).tool_call_id === "c9",
		);
		expect(reply).toBeDefined();
		expect(reply?.role).toBe("tool");
	});
});

// ---------------------------------------------------------------------------
// chatStateless()
// ---------------------------------------------------------------------------

/**
 * 多轮对话只有 `chatStateless` 这一条路:生成器自己不存历史,dashboard 的聊天记录
 * 落在磁盘上(ConversationStore),每一轮由调用方整段交进来,引擎一次性用完。
 */
describe("CommentaryGenerator.chatStateless — 调用方自带历史", () => {
	it("整段历史原样送进模型,顺序不变", async () => {
		const { gen } = makeGen({ maxHistory: 5 });
		oai.create.mockResolvedValueOnce(msgResp("答2"));
		const result = await gen.chatStateless([
			{ role: "user", content: "问1" },
			{ role: "assistant", content: "答1" },
			{ role: "user", content: "问2" },
		]);

		expect(result).toBe("答2");
		// [0] 是 system prompt,其后是调用方给的三条。只断言这段前缀:callAPI 的
		// 工具循环会**就地**往同一个数组里 push 助手回复,而 mock 记的是引用,
		// 读到的是调用结束后的样子 —— 整段相等会被那条追加的记账消息带偏。
		const msgs = createParams(0).messages;
		expect(msgs[0]?.role).toBe("system");
		expect(msgs.slice(1, 4).map((m) => m.content)).toEqual(["问1", "答1", "问2"]);
	});

	it("不改调用方交出来的数组 —— callAPI 的就地追加不许漏回去", async () => {
		// 上一条测试暴露的:callAPI 拿到 messages 会往里 push。调用方(会话存储)
		// 把持久化的消息数组直接递进来,漏回去就是往磁盘记录里掺记账消息。
		const { gen } = makeGen();
		const history = [{ role: "user" as const, content: "问" }];
		oai.create.mockResolvedValueOnce(msgResp("答"));
		await gen.chatStateless(history);
		expect(history).toEqual([{ role: "user", content: "问" }]);
	});

	it("历史超过 maxHistory*2 条 → 只送最近的那些", async () => {
		const { gen } = makeGen({ maxHistory: 1 }); // 上限 2 条
		oai.create.mockResolvedValueOnce(msgResp("答"));
		await gen.chatStateless([
			{ role: "user", content: "很久以前" },
			{ role: "assistant", content: "旧答" },
			{ role: "user", content: "最新问题" },
		]);

		const texts = createParams(0).messages.map((m) => m.content);
		expect(texts).not.toContain("很久以前");
		expect(texts).toContain("旧答");
		expect(texts).toContain("最新问题");
	});

	it("截断不会触发压缩 —— 只发一次请求,不额外调模型写摘要", async () => {
		// 截断就是截断:历史存在调用方那里,生成器没有「存回摘要」这一步,再调一次
		// 模型去压缩就是白白多花一次 token。
		const { gen } = makeGen({ maxHistory: 1 });
		oai.create.mockResolvedValueOnce(msgResp("答"));
		await gen.chatStateless([
			{ role: "user", content: "问1" },
			{ role: "assistant", content: "答1" },
			{ role: "user", content: "问2" },
		]);
		expect(oai.create).toHaveBeenCalledTimes(1);
	});

	it("带工具能力:首响应 tool_calls → 执行工具 → 二响应返回内容", async () => {
		const { gen } = makeGen();
		oai.create
			.mockResolvedValueOnce(toolCallResp("fake_tool", { q: "abc" }))
			.mockResolvedValueOnce(msgResp("最终回答"));
		const result = await gen.chatStateless([{ role: "user", content: "帮我查" }]);

		expect(result).toBe("最终回答");
		expect(toolsMock.executeTool).toHaveBeenCalledTimes(1);
		expect(toolsMock.executeTool.mock.calls[0]?.[0]).toBe("fake_tool");
	});

	it("空历史 → 直接抛,不拿一句只有 system prompt 的请求去撞模型", async () => {
		const { gen } = makeGen();
		await expect(gen.chatStateless([])).rejects.toThrow("对话历史为空");
		expect(oai.create).not.toHaveBeenCalled();
	});

	it("带独立思考设置 → 压过引擎配置,只对这一次生效", async () => {
		// 聊天页的思考配置与引擎(点评/总结)分了家:引擎开着 high,聊天自己关了,
		// 这一单就得发「关」位方言 —— 否则聊天页的开关只是个摆设。
		const { gen } = makeGen({ provider: "deepseek", enableThinking: true, thinkingLevel: "high" });
		oai.create.mockResolvedValueOnce(msgResp("回答"));
		await gen.chatStateless([{ role: "user", content: "问" }], {
			thinking: { enableThinking: false, thinkingLevel: "high" },
		});
		const params = createParams(0) as unknown as Record<string, unknown>;
		expect(params.thinking).toEqual({ type: "disabled" });
		expect(params.reasoning_effort).toBeUndefined();
	});

	it("独立设置的等级也翻译成方言 —— 引擎 high、聊天 low 各走各的", async () => {
		const { gen } = makeGen({ provider: "deepseek", enableThinking: false, thinkingLevel: "low" });
		oai.create.mockResolvedValueOnce(msgResp("回答"));
		await gen.chatStateless([{ role: "user", content: "问" }], {
			thinking: { enableThinking: true, thinkingLevel: "high" },
		});
		const params = createParams(0) as unknown as Record<string, unknown>;
		expect(params.thinking).toEqual({ type: "enabled" });
		expect(params.reasoning_effort).toBe("max");
	});

	it("不带独立设置 → 照旧用引擎配置,老调用方零变化", async () => {
		const { gen } = makeGen({ provider: "deepseek", enableThinking: true, thinkingLevel: "high" });
		oai.create.mockResolvedValueOnce(msgResp("回答"));
		await gen.chatStateless([{ role: "user", content: "问" }]);
		const params = createParams(0) as unknown as Record<string, unknown>;
		expect(params.thinking).toEqual({ type: "enabled" });
		expect(params.reasoning_effort).toBe("max");
	});
});

// ---------------------------------------------------------------------------
// chatStatelessStream()
// ---------------------------------------------------------------------------

/** 造一个 SDK 风格的流:async iterable of chunks。 */
/** tool_call 的分片:name / arguments 都是一段段来的,靠 index 归位。 */
const toolChunk = (index: number, part: Record<string, unknown>) => ({
	choices: [{ delta: { tool_calls: [{ index, ...part }] } }],
});

describe("CommentaryGenerator.summarizeTitle", () => {
	it("tries the light profile first and falls back to the primary for titles", async () => {
		const { gen } = makeGen({
			lightConnection: aiConfig({
				model: "light-title",
				apiKey: "light-title-key",
				baseURL: "https://light.test/v1",
			}),
		});
		oai.create.mockRejectedValueOnce(Object.assign(new Error("Unavailable"), { status: 503 }));
		oai.create.mockResolvedValueOnce(msgResp("Primary title"));

		await expect(gen.summarizeTitle([{ role: "user", content: "Subject" }])).resolves.toBe(
			"Primary title",
		);
		expect(oai.create.mock.calls.map(([params]) => params.model)).toEqual([
			"light-title",
			"gpt-test",
		]);
		expect(oai.ctorArgs[0]).toMatchObject({
			apiKey: "light-title-key",
			baseURL: "https://light.test/v1",
		});
	});

	it("多语言标题截断按字符计算，不把emoji截成半个代理对", async () => {
		const { gen } = makeGen();
		oai.create.mockResolvedValueOnce(msgResp("aaaaaaaaaaaaaaa😀"));
		expect(await gen.summarizeTitle([{ role: "user", content: "First" }])).toBe(
			"aaaaaaaaaaaaaaa😀",
		);
		oai.create.mockResolvedValueOnce(msgResp("aaaaaaaaaaaaaaa😀x"));
		expect(await gen.summarizeTitle([{ role: "user", content: "Second" }])).toBe(
			"aaaaaaaaaaaaaaa😀…",
		);
	});

	it.each([
		["en", "Title: “Server status”.", "Server status"],
		["ja", "タイトル：『配信のまとめ。』。", "配信のまとめ"],
		["zh-TW", "標題：「本週回顧」", "本週回顧"],
		["zh-CN", "标题：“本周回顾。”。", "本周回顾"],
		["en", 'Title: "Current status', '"Current status'],
		["en", 'Title: "A: B, C"', "A: B, C"],
	] as const)("%s：清理模型标题装饰 %s，保留内部标点和不成对引号", async (locale, raw, title) => {
		const texts = createI18n<PackageTextKey, Locale>({
			dicts: PACKAGE_DICTS,
			fallback: "zh-CN",
			locale,
			voice: "plain",
		});
		const binding = bindPackageText(texts.t, () => texts.state().locale);
		try {
			const { gen } = makeGen();
			oai.create.mockResolvedValueOnce(msgResp(raw));
			expect(await gen.summarizeTitle([{ role: "user", content: "Original input" }])).toBe(title);
			expect(oai.create).toHaveBeenCalledTimes(1);
		} finally {
			binding.dispose();
		}
	});

	it.each([
		["zh-CN", "简体中文"],
		["en", "英文，使用英文标点"],
		["ja", "日文，使用日文标点"],
		["zh-TW", "台湾繁体中文，使用台湾惯用词"],
	] as const)("%s：标题专用请求同样现取输出语言，原对话不翻译", async (locale, language) => {
		const texts = createI18n<PackageTextKey, Locale>({
			dicts: PACKAGE_DICTS,
			fallback: "zh-CN",
			locale: "zh-CN",
			voice: "plain",
		});
		const binding = bindPackageText(texts.t, () => texts.state().locale);
		try {
			const { gen } = makeGen();
			texts.set({ locale });
			oai.create.mockResolvedValueOnce(msgResp("Title-日本語"));
			expect(await gen.summarizeTitle([{ role: "user", content: "Original 原文" }])).toBe(
				"Title-日本語",
			);
			const params = createParams(0);
			expect(params.messages[0]?.content).toContain(
				`【输出语言】面向用户的自然语言内容使用${language}。`,
			);
			expect(params.messages[0]?.content).toContain("按输出语言要求起一个概括主题的短标题");
			expect(params.messages[0]?.content).not.toContain("用中文");
			expect(params.messages[0]?.content).toContain("标题也必须重新概括成指定的输出语言");
			expect(params.messages[0]?.content).not.toContain("4 到 12 个字");
			expect(params.messages[1]).toEqual({ role: "user", content: "问:Original 原文" });
			expect(params.tools).toBeUndefined();
			expect(oai.create).toHaveBeenCalledTimes(1);
		} finally {
			binding.dispose();
		}
	});

	/**
	 * 侧栏那一行标题原本取首问的前 24 字。主人每次都以「你好」开场,于是每个会话
	 * 都叫「你好」,一行看下来全是同一个词,等于没有标题。改成让模型看完首轮问答
	 * 起一个短标题。
	 */
	const ROUND = [
		{ role: "user" as const, content: "本周谁最勤奋" },
		{ role: "assistant" as const, content: "小绫看了一下,是 A 君。" },
	];

	it("拿首轮问答换一句短标题", async () => {
		const { gen } = makeGen();
		oai.create.mockResolvedValueOnce(msgResp("本周勤奋榜"));
		expect(await gen.summarizeTitle(ROUND)).toBe("本周勤奋榜");
	});

	it("不带工具 —— 起个标题不该顺手去查订阅", async () => {
		// 带上 tools 的话模型可能真去调一轮,白花一次往返还可能改动什么。
		const { gen } = makeGen();
		oai.create.mockResolvedValueOnce(msgResp("标题"));
		await gen.summarizeTitle(ROUND);
		expect(createParams(0).tools).toBeUndefined();
	});

	it("不流式 —— 一个短标题没什么可逐字看的", async () => {
		const { gen } = makeGen();
		oai.create.mockResolvedValueOnce(msgResp("标题"));
		await gen.summarizeTitle(ROUND);
		expect(createParams(0).stream).toBeUndefined();
	});

	it("不带 temperature —— 与主调用同一条:推理模型收到它直接 400,起标题也不例外", async () => {
		const { gen } = makeGen();
		oai.create.mockResolvedValueOnce(msgResp("标题"));
		await gen.summarizeTitle(ROUND);
		expect("temperature" in createParams(0)).toBe(false);
	});

	it("模型爱加的引号 / 前缀 / 句号都洗掉", async () => {
		// 「标题:」这类前缀和成对引号是最常见的两种,不洗就直接进了侧栏。
		for (const [raw, want] of [
			['"本周勤奋榜"', "本周勤奋榜"],
			["「本周勤奋榜」", "本周勤奋榜"],
			["标题：本周勤奋榜", "本周勤奋榜"],
			["本周勤奋榜。", "本周勤奋榜"],
			// 多行一律取最后一行(见「模型先想后答」那条),不是拼起来。
			["  思考中…\n本周勤奋榜  ", "本周勤奋榜"],
		] as const) {
			const { gen } = makeGen();
			oai.create.mockReset();
			oai.create.mockResolvedValueOnce(msgResp(raw));
			expect(await gen.summarizeTitle(ROUND)).toBe(want);
		}
	});

	it("模型先想后答 → 取最后一行,别把思考过程当标题", async () => {
		// 推理模型常常先写一段思考再给结论,而结论在**最后**。整段压成一行再截断
		// 的话,侧栏那行会是「让我想想,这段对话在讲…」这种半截思考。
		const { gen } = makeGen();
		oai.create.mockResolvedValueOnce(msgResp("让我想想,这段对话主要在讲订阅管理。\n\n订阅管理"));
		expect(await gen.summarizeTitle(ROUND)).toBe("订阅管理");
	});

	it("显式关思考 —— 起标题是杂务,思维链只会烧光预算让 content 空手而归", async () => {
		// 现场(2026-08-12):DeepSeek v4 **默认就开思考**,而起标题这一单原本一个
		// 方言字段都不发,于是思维链把 max_tokens 烧光,content 回来是空的 →
		// 「模型没给出标题」,每个会话都失败。起标题永远发「关」位方言,与主人的
		// 思考开关无关 —— 这是一句冷冰冰的概括,不值得烧思考的钱。
		const { gen } = makeGen({ provider: "deepseek", enableThinking: true, thinkingLevel: "high" });
		oai.create.mockResolvedValueOnce(msgResp("标题"));
		await gen.summarizeTitle(ROUND);
		expect((createParams(0) as unknown as Record<string, unknown>).thinking).toEqual({
			type: "disabled",
		});
	});

	it("自定义服务商起标题照旧一个方言字段都不发 —— 方言未知,发了几乎必然被拒", async () => {
		const { gen } = makeGen({ provider: "custom", enableThinking: false });
		oai.create.mockResolvedValueOnce(msgResp("标题"));
		await gen.summarizeTitle(ROUND);
		const params = createParams(0) as unknown as Record<string, unknown>;
		expect(params.thinking).toBeUndefined();
		expect(params.enable_thinking).toBeUndefined();
		expect(params.reasoning).toBeUndefined();
	});

	it("给的 token 预算够模型想一会儿 —— 太抠会让它把额度花在思考上、正文空手而归", async () => {
		// 32 个 token 对推理模型是不够的:思考吃光预算,content 回来是空的,于是
		// 起名永远失败,而主人只看到标题一直是自己那句提问。
		const { gen } = makeGen();
		oai.create.mockResolvedValueOnce(msgResp("标题"));
		await gen.summarizeTitle(ROUND);
		const budget = (createParams(0) as unknown as { max_tokens?: number }).max_tokens;
		expect(budget).toBeGreaterThanOrEqual(100);
	});

	it("模型话痨就截断 —— 侧栏一行放不下", async () => {
		const { gen } = makeGen();
		oai.create.mockResolvedValueOnce(
			msgResp("这是一个非常非常长的标题长到侧栏根本放不下还要继续说"),
		);
		const title = await gen.summarizeTitle(ROUND);
		expect(title.length).toBeLessThanOrEqual(17);
		expect(title.endsWith("…")).toBe(true);
	});

	it("模型回了空 → 抛,让调用方保留原来的标题", async () => {
		// 静默返回空串的话,侧栏那一行会变成一片空白,比「你好」更糟。
		const { gen } = makeGen();
		oai.create.mockResolvedValueOnce(msgResp("   "));
		await expect(gen.summarizeTitle(ROUND)).rejects.toThrow();
	});

	it("空对话 → 直接抛,不拿一句只有 system prompt 的请求去撞模型", async () => {
		const { gen } = makeGen();
		await expect(gen.summarizeTitle([])).rejects.toThrow();
		expect(oai.create).not.toHaveBeenCalled();
	});
});

describe("CommentaryGenerator.chatStatelessStream — 真流式", () => {
	it("逐块回调 onDelta,拼起来等于最终结果", async () => {
		const { gen } = makeGen();
		oai.create.mockResolvedValueOnce(
			streamOf([textChunk("主人"), textChunk("晚上好"), textChunk("~")]),
		);

		const seen: string[] = [];
		const result = await gen.chatStatelessStream([{ role: "user", content: "在吗" }], {
			onDelta: (t) => seen.push(t),
		});

		expect(seen).toEqual(["主人", "晚上好", "~"]);
		expect(result).toBe("主人晚上好~");
	});

	it("确实开了 stream —— 不是拿完整响应再假装逐字吐", async () => {
		const { gen } = makeGen();
		oai.create.mockResolvedValueOnce(streamOf([textChunk("好")]));
		await gen.chatStatelessStream([{ role: "user", content: "在吗" }], { onDelta: () => {} });
		expect(createParams(0)).toMatchObject({ stream: true });
	});

	it("空 delta 块被跳过,不回调空串", async () => {
		// 首块常常只带 role、没有 content;真回调一个空串,前端那边会白闪一下。
		const { gen } = makeGen();
		oai.create.mockResolvedValueOnce(
			streamOf([{ choices: [{ delta: { role: "assistant" } }] }, textChunk("好")]),
		);
		const seen: string[] = [];
		await gen.chatStatelessStream([{ role: "user", content: "x" }], {
			onDelta: (t) => seen.push(t),
		});
		expect(seen).toEqual(["好"]);
	});

	it("工具轮:分片拼出完整的 name/arguments,执行后继续流式吐正文", async () => {
		// 流式下 tool_call 的函数名和参数是**一小段一小段**来的,不按 index 累加
		// 就会拿到半个函数名,工具永远调不起来。
		const { gen } = makeGen();
		oai.create
			.mockResolvedValueOnce(
				streamOf([
					toolChunk(0, { id: "c1", function: { name: "fake_", arguments: '{"q":' } }),
					toolChunk(0, { function: { name: "tool", arguments: '"abc"}' } }),
				]),
			)
			.mockResolvedValueOnce(streamOf([textChunk("查到了")]));

		const result = await gen.chatStatelessStream([{ role: "user", content: "帮我查" }], {
			onDelta: () => {},
		});

		expect(result).toBe("查到了");
		expect(toolsMock.executeTool.mock.calls[0]?.[0]).toBe("fake_tool");
		expect(toolsMock.executeTool.mock.calls[0]?.[1]).toEqual({ q: "abc" });
	});

	it("工具轮本身不吐正文 —— 那一轮没有给人看的内容", async () => {
		const { gen } = makeGen();
		oai.create
			.mockResolvedValueOnce(
				streamOf([toolChunk(0, { id: "c1", function: { name: "fake_tool", arguments: "{}" } })]),
			)
			.mockResolvedValueOnce(streamOf([textChunk("答案")]));
		const seen: string[] = [];
		await gen.chatStatelessStream([{ role: "user", content: "x" }], {
			onDelta: (t) => seen.push(t),
		});
		expect(seen).toEqual(["答案"]);
	});

	/**
	 * 思考流 —— DeepSeek 式「先想后说」的那段草稿。
	 *
	 * 方言两派:DeepSeek / 硅基 / 火山 / 百炼在 delta 上吐 `reasoning_content`,
	 * OpenRouter 吐 `reasoning`。两个都认,但**只认字符串**:有网关会把这些字段
	 * 塞成对象,盲拼会得到一串 [object Object]。
	 */
	describe("思考流(onReasoning)", () => {
		const thinkChunk = (text: string) => ({ choices: [{ delta: { reasoning_content: text } }] });

		it("reasoning_content 分片走 onReasoning,不混进正文", async () => {
			const { gen } = makeGen();
			oai.create.mockResolvedValueOnce(
				streamOf([thinkChunk("主人问的是"), thinkChunk("天气"), textChunk("晚上好")]),
			);
			const think: string[] = [];
			const text: string[] = [];
			const result = await gen.chatStatelessStream([{ role: "user", content: "在吗" }], {
				onDelta: (t) => text.push(t),
				onReasoning: (t) => think.push(t),
			});
			// 思考一个字都不能漏进正文 —— 正文是要落盘、要当上下文回传给模型的。
			expect(result).toBe("晚上好");
			expect(text).toEqual(["晚上好"]);
			expect(think).toEqual(["主人问的是", "天气"]);
		});

		it("OpenRouter 方言(delta.reasoning)同样认", async () => {
			const { gen } = makeGen();
			oai.create.mockResolvedValueOnce(
				streamOf([{ choices: [{ delta: { reasoning: "想想" } }] }, textChunk("好")]),
			);
			const think: string[] = [];
			await gen.chatStatelessStream([{ role: "user", content: "x" }], {
				onDelta: () => {},
				onReasoning: (t) => think.push(t),
			});
			expect(think).toEqual(["想想"]);
		});

		it("字段不是字符串(某些网关塞对象)→ 跳过,不吐 [object Object]", async () => {
			const { gen } = makeGen();
			oai.create.mockResolvedValueOnce(
				streamOf([
					{ choices: [{ delta: { reasoning_content: { detail: "x" } } }] },
					textChunk("好"),
				]),
			);
			const think: string[] = [];
			await gen.chatStatelessStream([{ role: "user", content: "x" }], {
				onDelta: () => {},
				onReasoning: (t) => think.push(t),
			});
			expect(think).toEqual([]);
		});

		// 摘方言重试那一轮曾只喂正文不喂思考 —— 与 fetchRound 的非流式回落(补喂
		// 思考)不一致:兼容网关拒掉方言参数时,模型照想、token 照烧、字段就在
		// message 上,dashboard 的思考块却无声消失。
		it("摘方言重试的那一轮,message 上的思考也要补喂 onReasoning", async () => {
			// 开着思考才有方言参数可摘 —— 默认档的关位一个字段都不发,进不了重试分支。
			const { gen } = makeGen({ provider: "siliconflow", enableThinking: true });
			oai.create
				.mockRejectedValueOnce(new Error("dialect unsupported")) // 流式
				.mockRejectedValueOnce(new Error("dialect unsupported")) // 非流式回落
				.mockResolvedValueOnce({
					choices: [{ message: { role: "assistant", content: "答", reasoning_content: "想了想" } }],
				}); // 摘掉方言的重试
			const think: string[] = [];
			const text: string[] = [];
			const result = await gen.chatStatelessStream([{ role: "user", content: "x" }], {
				onDelta: (t) => text.push(t),
				onReasoning: (t) => think.push(t),
			});
			expect(result).toBe("答");
			expect(text).toEqual(["答"]);
			expect(think).toEqual(["想了想"]);
		});

		it("工具轮的思考同样上报 —— 她决定去查什么的过程也是思考", async () => {
			const { gen } = makeGen();
			oai.create
				.mockResolvedValueOnce(
					streamOf([
						thinkChunk("得查一下订阅"),
						toolChunk(0, { id: "c1", function: { name: "fake_tool", arguments: "{}" } }),
					]),
				)
				.mockResolvedValueOnce(streamOf([thinkChunk("查到了,整理一下"), textChunk("答案")]));
			const think: string[] = [];
			await gen.chatStatelessStream([{ role: "user", content: "x" }], {
				onDelta: () => {},
				onReasoning: (t) => think.push(t),
			});
			expect(think).toEqual(["得查一下订阅", "查到了,整理一下"]);
		});

		it("回落非流式时,message 上的 reasoning_content 一次性交出来", async () => {
			const { gen } = makeGen();
			oai.create.mockRejectedValueOnce(new Error("stream is not supported")).mockResolvedValueOnce({
				choices: [
					{ message: { role: "assistant", content: "整段", reasoning_content: "整段思考" } },
				],
			});
			const think: string[] = [];
			await gen.chatStatelessStream([{ role: "user", content: "x" }], {
				onDelta: () => {},
				onReasoning: (t) => think.push(t),
			});
			expect(think).toEqual(["整段思考"]);
		});

		it("吐过思考再断 → 不再静默回落 —— 屏幕上已经有字了", async () => {
			// emitted 的语义是「主人看见过任何输出没有」。思考也是输出:回落重来
			// 会让同一段思考再播一遍,或者接上一段完全不同的正文。
			const { gen } = makeGen();
			async function* broken() {
				yield thinkChunk("想到一半");
				throw new Error("connection reset");
			}
			oai.create.mockResolvedValueOnce({ [Symbol.asyncIterator]: broken });
			await expect(
				gen.chatStatelessStream([{ role: "user", content: "x" }], {
					onDelta: () => {},
					onReasoning: () => {},
				}),
			).rejects.toThrow(/connection reset/);
			expect(oai.create).toHaveBeenCalledTimes(1);
		});

		it("没人听思考(不传 onReasoning)→ 一切照旧", async () => {
			const { gen } = makeGen();
			oai.create.mockResolvedValueOnce(streamOf([thinkChunk("想想"), textChunk("好")]));
			const result = await gen.chatStatelessStream([{ role: "user", content: "x" }], {
				onDelta: () => {},
			});
			expect(result).toBe("好");
		});

		/**
		 * DeepSeek v4 的硬性契约:思考 + 工具调用时,工具轮的后续请求必须把
		 * `reasoning_content` 原样回传,缺了直接 400(官方 thinking_mode 文档)。
		 * 流式下这条消息是我们自己拼的,漏掉字段就等于每一次「边想边查」都必炸。
		 */
		it("思考 + 工具调用:工具轮把 reasoning_content 原样带回给 API", async () => {
			const { gen } = makeGen();
			oai.create
				.mockResolvedValueOnce(
					streamOf([
						thinkChunk("得查一下订阅"),
						toolChunk(0, { id: "c1", function: { name: "fake_tool", arguments: "{}" } }),
					]),
				)
				.mockResolvedValueOnce(streamOf([textChunk("答案")]));
			await gen.chatStatelessStream([{ role: "user", content: "x" }], {
				onDelta: () => {},
				onReasoning: () => {},
			});
			const echoed = createParams(1).messages.find(
				(m) => (m as { role?: string }).role === "assistant",
			) as unknown as Record<string, unknown>;
			expect(echoed.reasoning_content).toBe("得查一下订阅");
		});

		it("回传不看有没有人听 —— 它是 API 契约,不是显示需求", async () => {
			// koishi 那条路不传 onReasoning,但它同样挂工具;漏了回传,主人在 koishi
			// 群里用思考模型一样会 400。
			const { gen } = makeGen();
			oai.create
				.mockResolvedValueOnce(
					streamOf([
						thinkChunk("想想"),
						toolChunk(0, { id: "c1", function: { name: "fake_tool", arguments: "{}" } }),
					]),
				)
				.mockResolvedValueOnce(streamOf([textChunk("好")]));
			await gen.chatStatelessStream([{ role: "user", content: "x" }], { onDelta: () => {} });
			const echoed = createParams(1).messages.find(
				(m) => (m as { role?: string }).role === "assistant",
			) as unknown as Record<string, unknown>;
			expect(echoed.reasoning_content).toBe("想想");
		});

		it("没思考的工具轮不凭空多一个字段", async () => {
			const { gen } = makeGen();
			oai.create
				.mockResolvedValueOnce(
					streamOf([toolChunk(0, { id: "c1", function: { name: "fake_tool", arguments: "{}" } })]),
				)
				.mockResolvedValueOnce(streamOf([textChunk("好")]));
			await gen.chatStatelessStream([{ role: "user", content: "x" }], { onDelta: () => {} });
			const echoed = createParams(1).messages.find(
				(m) => (m as { role?: string }).role === "assistant",
			) as unknown as Record<string, unknown>;
			expect("reasoning_content" in echoed).toBe(false);
		});
	});

	it("网关不支持流式 → 回落非流式,一次性把整段交出去", async () => {
		// 一个不支持 stream 的兼容网关不该让聊天整个用不了。此时还没吐过任何字,
		// 悄悄重来一次对主人是无感的。
		const { gen } = makeGen();
		oai.create
			.mockRejectedValueOnce(new Error("stream is not supported"))
			.mockResolvedValueOnce(msgResp("整段回复"));

		const seen: string[] = [];
		const result = await gen.chatStatelessStream([{ role: "user", content: "x" }], {
			onDelta: (t) => seen.push(t),
		});
		expect(result).toBe("整段回复");
		expect(seen).toEqual(["整段回复"]);
		expect(createParams(1)).not.toMatchObject({ stream: true });
	});

	/**
	 * 账户层面的拒绝(余额 / 鉴权 / 限流)不该被当成「网关不支持流式」。
	 *
	 * 硅基流动余额用完时回的就是 `402 status code (no body)`。回落非流式一样会被
	 * 拒 —— 拒绝发生在账单那一层,跟请求体里有没有 stream 毫无关系。硬回落只是把
	 * 同一个错误再撞一次,还把真正的原因藏在「流式不可用」这句话后面:主人看着
	 * 日志会以为是流式坏了,去翻代码而不是去充值。
	 */
	const httpErr = (status: number, msg: string) => Object.assign(new Error(msg), { status });

	it("402 余额不足 → 直接说是余额,不回落再撞一次", async () => {
		const { gen } = makeGen();
		oai.create.mockRejectedValueOnce(httpErr(402, "402 status code (no body)"));

		await expect(
			gen.chatStatelessStream([{ role: "user", content: "x" }], { onDelta: () => {} }),
		).rejects.toThrow(/余额|配额/);
		// 只发了一次 —— 没有白撞第二次。
		expect(oai.create).toHaveBeenCalledTimes(1);
	});

	it("401 key 无效 → 同样不回落,而且说的是 key 不是流式", async () => {
		const { gen } = makeGen();
		oai.create.mockRejectedValueOnce(httpErr(401, "401 Unauthorized"));
		await expect(
			gen.chatStatelessStream([{ role: "user", content: "x" }], { onDelta: () => {} }),
		).rejects.toThrow(/API Key/);
		expect(oai.create).toHaveBeenCalledTimes(1);
	});

	it("429 限流 → 不回落,立刻重来只会加剧", async () => {
		const { gen } = makeGen();
		oai.create.mockRejectedValueOnce(httpErr(429, "429 Too Many Requests"));
		await expect(
			gen.chatStatelessStream([{ role: "user", content: "x" }], { onDelta: () => {} }),
		).rejects.toThrow(/频繁|限流/);
		expect(oai.create).toHaveBeenCalledTimes(1);
	});

	it("开着 thinking 时 402 也不再降级重试一次", async () => {
		// thinking 降级那条路同样是「换个参数重来」,对账单问题一样白搭。
		const { gen } = makeGen({ enableThinking: true });
		oai.create.mockRejectedValue(httpErr(402, "402 status code (no body)"));
		await expect(
			gen.chatStatelessStream([{ role: "user", content: "x" }], { onDelta: () => {} }),
		).rejects.toThrow(/余额|配额/);
		expect(oai.create).toHaveBeenCalledTimes(1);
	});

	/**
	 * 超时与账户拒绝同类:**换个参数重来一样会超时**。
	 *
	 * 真机现场(2026-08-19 07:45:20 → 07:57:22):皮肤生成那趟非流式调用超时,先被
	 * 当成「网关不支持流式」回落一次,再被当成「方言参数不受支持」摘掉
	 * enable_thinking 整轮重来 —— 叠上 SDK 默认的 maxRetries=2,一道 120s 的闸硬生生
	 * 等成 12 分 02 秒,主人最后只等来一句 `Request timed out.`。
	 */
	const timeoutErr = () => {
		// SDK 那个类不设 name,认得出它的只有 constructor.name 与那句 message。
		class APIConnectionTimeoutError extends Error {}
		return new APIConnectionTimeoutError("Request timed out.");
	};

	it("超时 → 既不回落非流式也不摘方言参数,只发一次", async () => {
		// siliconflow 连「思考关着」都要发一条 enable_thinking:false,方言降级那条
		// 分支于是必然命中 —— 它不是偶发路径,是这家网关的常态。
		const { gen } = makeGen({ provider: "siliconflow", enableThinking: false });
		oai.create.mockRejectedValue(timeoutErr());
		await expect(
			gen.chatStatelessStream([{ role: "user", content: "x" }], { onDelta: () => {} }),
		).rejects.toThrow(/超时/);
		expect(oai.create).toHaveBeenCalledTimes(1);
	});

	it("504 这类上游超时同样只发一次 —— 重来一趟一样会卡在那儿", async () => {
		const { gen } = makeGen({ provider: "siliconflow", enableThinking: false });
		oai.create.mockRejectedValue(httpErr(504, "504 Gateway Timeout"));
		await expect(
			gen.chatStatelessStream([{ role: "user", content: "x" }], { onDelta: () => {} }),
		).rejects.toThrow(/超时/);
		expect(oai.create).toHaveBeenCalledTimes(1);
	});

	it("500 之类的上游抖动仍然回落 —— 那确实可能换条路就好了", async () => {
		const { gen } = makeGen();
		oai.create
			.mockRejectedValueOnce(httpErr(500, "500 Internal Server Error"))
			.mockResolvedValueOnce(msgResp("整段回复"));
		const result = await gen.chatStatelessStream([{ role: "user", content: "x" }], {
			onDelta: () => {},
		});
		expect(result).toBe("整段回复");
	});

	it("已经吐出字之后再断 → 抛错,不静默吞掉半截回复", async () => {
		// 这时候页面上已经有半句话了,悄悄重来会让那半句凭空变成另一段。
		const { gen } = makeGen();
		oai.create.mockResolvedValueOnce({
			async *[Symbol.asyncIterator]() {
				yield textChunk("前半句");
				throw new Error("connection reset");
			},
		});
		await expect(
			gen.chatStatelessStream([{ role: "user", content: "x" }], { onDelta: () => {} }),
		).rejects.toThrow("connection reset");
	});

	/**
	 * 首字节之后的看门狗。
	 *
	 * SDK 的 `timeout` 靠 `setTimeout(abort)` + fetch resolve 时 `clearTimeout` 实现
	 * (`openai/core.js:386`),而 **fetch 在响应头到达时就 resolve** —— 流式一开,
	 * 那道闸当场失效,后面整段生成没有任何死线,模型 hang 住就是永远转圈。
	 *
	 * 所以死线得换个问法:**慢不算错,卡住才算错**。
	 */
	const hangingStream = (opts?: { signal?: AbortSignal }, lead?: string) => ({
		async *[Symbol.asyncIterator]() {
			if (lead) yield textChunk(lead);
			// 真 SDK 在 signal abort 时就是这么炸的。
			await new Promise((_res, rej) => {
				opts?.signal?.addEventListener("abort", () => rej(new Error("Request was aborted.")));
			});
		},
	});

	it("流开了之后卡住 —— 静默超过看门狗就断,而且只发一次", async () => {
		vi.useFakeTimers();
		try {
			const { gen } = makeGen({ provider: "siliconflow", enableThinking: false });
			oai.create.mockImplementation(async (_p: unknown, opts?: { signal?: AbortSignal }) =>
				hangingStream(opts, "开头"),
			);
			const caught = gen
				.chatStatelessStream([{ role: "user", content: "x" }], {
					onDelta: () => {},
				})
				.then(
					() => null,
					(e: Error) => e,
				);
			await vi.advanceTimersByTimeAsync(70_000);
			expect((await caught)?.message).toMatch(/卡住|超时/);
			// 卡住和超时同类:换个姿势重来一样会卡。
			expect(oai.create).toHaveBeenCalledTimes(1);
		} finally {
			vi.useRealTimers();
		}
	});

	it("第一片的宽限**更长** —— 网关排队、模型先想很久,都不算卡住", async () => {
		// 片与片之间静默一分钟一定是死了;但**第一片**之前静默一分钟很正常 ——
		// 网关在排队,或者推理模型正闷头想。拿片间那一档去卡首片,等于把慢网关
		// 和长思考一律误杀,比原先那道 120s 的闸还严。
		vi.useFakeTimers();
		try {
			const { gen } = makeGen({ provider: "siliconflow", enableThinking: false });
			oai.create.mockImplementation(async (_p: unknown, opts?: { signal?: AbortSignal }) =>
				hangingStream(opts),
			);
			const caught = gen
				.chatStatelessStream([{ role: "user", content: "x" }], {
					onDelta: () => {},
				})
				.then(
					() => null,
					(e: Error) => e,
				);
			// 片间那一档早就过了,首片这一档还没到 —— 不许掐。
			await vi.advanceTimersByTimeAsync(90_000);
			expect(await Promise.race([caught, Promise.resolve("still-running")])).toBe("still-running");
			// 首片这一档也过了 —— 这才是真卡住。
			await vi.advanceTimersByTimeAsync(120_000);
			expect((await caught)?.message).toMatch(/卡住|超时/);
			expect(oai.create).toHaveBeenCalledTimes(1);
		} finally {
			vi.useRealTimers();
		}
	});

	it("每来一片就重新计时 —— 慢不算卡住", async () => {
		// 片与片之间各等 40s,总共 120s 早就超过看门狗那一档,但从没静默满一整档。
		// 皮肤生成正是这个形状:很长,但一直在出字。
		vi.useFakeTimers();
		try {
			const { gen } = makeGen();
			oai.create.mockImplementation(async () => ({
				async *[Symbol.asyncIterator]() {
					for (const t of ["一", "二", "三"]) {
						await new Promise((res) => setTimeout(res, 40_000));
						yield textChunk(t);
					}
				},
			}));
			const done = gen.chatStatelessStream([{ role: "user", content: "x" }], {
				onDelta: () => {},
			});
			await vi.advanceTimersByTimeAsync(200_000);
			expect(await done).toBe("一二三");
			// 收尾要把看门狗撤掉,别把定时器漏在外面。
			expect(vi.getTimerCount()).toBe(0);
		} finally {
			vi.useRealTimers();
		}
	});

	it("空历史 → 直接抛,与 chatStateless 同约定", async () => {
		const { gen } = makeGen();
		await expect(gen.chatStatelessStream([], { onDelta: () => {} })).rejects.toThrow(
			"对话历史为空",
		);
	});
});

// ---------------------------------------------------------------------------
// chatStatelessStream — 工具调用痕迹
// ---------------------------------------------------------------------------

/**
 * 工具轮**不产生正文**,所以在主人那边表现为打字点原地多停几秒 —— 她在查东西,
 * 界面上却和「模型卡住了」长得一模一样。`onToolEvent` 就是把这几秒讲出来。
 *
 * 分 start / end 两拍而不是查完一次性报:查订阅要走一趟 B 站,慢的时候好几秒,
 * 而那正是最需要反馈的一刻 —— 等查完再说,等于什么都没说。
 */
describe("CommentaryGenerator.chatStatelessStream — 工具调用痕迹", () => {
	interface Ev {
		phase: string;
		id: string;
		name?: string;
		args?: Record<string, string>;
		ok?: boolean;
	}

	/** 第一轮调一个工具,第二轮出正文。 */
	function toolThenText(name: string, args: object, text = "查到了") {
		oai.create
			.mockResolvedValueOnce(
				streamOf([toolChunk(0, { id: "c1", function: { name, arguments: JSON.stringify(args) } })]),
			)
			.mockResolvedValueOnce(streamOf([textChunk(text)]));
	}

	it("每个工具调用发一对 start / end", async () => {
		const { gen } = makeGen();
		toolThenText("fake_tool", { uid: "123" });

		const seen: Ev[] = [];
		await gen.chatStatelessStream([{ role: "user", content: "帮我查" }], {
			onDelta: () => {},
			onToolEvent: (e) => seen.push(e as Ev),
		});

		expect(seen.map((e) => e.phase)).toEqual(["start", "end"]);
		expect(seen[0]).toMatchObject({ name: "fake_tool", args: { uid: "123" } });
		expect(seen[1]).toMatchObject({ ok: true });
	});

	it("start 在工具执行**之前**发出 —— 等查完再说等于没说", async () => {
		const { gen } = makeGen();
		toolThenText("fake_tool", {});
		const order: string[] = [];
		toolsMock.executeTool.mockImplementationOnce(async () => {
			order.push("执行");
			return { ok: true as const, text: "r" };
		});

		await gen.chatStatelessStream([{ role: "user", content: "x" }], {
			onDelta: () => {},
			onToolEvent: (e) => order.push(e.phase),
		});

		expect(order).toEqual(["start", "执行", "end"]);
	});

	it("end 用同一个 id 认回它的 start —— 一轮里两个工具不能串台", async () => {
		const { gen } = makeGen();
		oai.create
			.mockResolvedValueOnce(
				streamOf([
					toolChunk(0, { id: "c1", function: { name: "fake_tool", arguments: "{}" } }),
					toolChunk(1, { id: "c2", function: { name: "other_tool", arguments: "{}" } }),
				]),
			)
			.mockResolvedValueOnce(streamOf([textChunk("好了")]));

		const seen: Ev[] = [];
		await gen.chatStatelessStream([{ role: "user", content: "x" }], {
			onDelta: () => {},
			onToolEvent: (e) => seen.push(e as Ev),
		});

		const starts = seen.filter((e) => e.phase === "start");
		expect(starts.map((e) => e.name)).toEqual(["fake_tool", "other_tool"]);
		expect(new Set(starts.map((e) => e.id)).size).toBe(2);
		// 每个 start 都配得上一个同 id 的 end。
		for (const s of starts) {
			expect(seen.some((e) => e.phase === "end" && e.id === s.id)).toBe(true);
		}
	});

	it("跨轮的 id 也不重复 —— 否则第二轮的痕迹会盖掉第一轮的", async () => {
		const { gen } = makeGen();
		oai.create
			.mockResolvedValueOnce(
				streamOf([toolChunk(0, { id: "c1", function: { name: "fake_tool", arguments: "{}" } })]),
			)
			.mockResolvedValueOnce(
				streamOf([toolChunk(0, { id: "c2", function: { name: "fake_tool", arguments: "{}" } })]),
			)
			.mockResolvedValueOnce(streamOf([textChunk("好了")]));

		const seen: Ev[] = [];
		await gen.chatStatelessStream([{ role: "user", content: "x" }], {
			onDelta: () => {},
			onToolEvent: (e) => seen.push(e as Ev),
		});

		const ids = seen.filter((e) => e.phase === "start").map((e) => e.id);
		expect(ids).toHaveLength(2);
		expect(new Set(ids).size).toBe(2);
	});

	it("工具执行失败 → end 的 ok 是假,对话照常继续", async () => {
		const { gen } = makeGen();
		toolThenText("fake_tool", {}, "虽然没查到,但…");
		toolsMock.executeTool.mockRejectedValueOnce(new Error("B 站超时"));

		const seen: Ev[] = [];
		const result = await gen.chatStatelessStream([{ role: "user", content: "x" }], {
			onDelta: () => {},
			onToolEvent: (e) => seen.push(e as Ev),
		});

		expect(result).toBe("虽然没查到,但…");
		expect(seen.find((e) => e.phase === "end")).toMatchObject({ ok: false });
	});

	it("参数没解析出来也要发 start —— 她确实伸手够过这个工具", async () => {
		// 这条路上 executeTool 压根不会被调用(在 JSON.parse 就 catch 了)。若只在
		// 执行前发 start,主人看到的就是一段无缘无故的空白等待。
		const { gen } = makeGen();
		oai.create
			.mockResolvedValueOnce(
				streamOf([
					toolChunk(0, { id: "c1", function: { name: "fake_tool", arguments: "{不是json" } }),
				]),
			)
			.mockResolvedValueOnce(streamOf([textChunk("收尾")]));

		const seen: Ev[] = [];
		await gen.chatStatelessStream([{ role: "user", content: "x" }], {
			onDelta: () => {},
			onToolEvent: (e) => seen.push(e as Ev),
		});

		expect(seen.map((e) => e.phase)).toEqual(["start", "end"]);
		expect(seen[0]).toMatchObject({ name: "fake_tool", args: {} });
		expect(seen[1]).toMatchObject({ ok: false });
		expect(toolsMock.executeTool).not.toHaveBeenCalled();
	});

	it("入参里的数字归一成字符串 —— 与交给工具的那份完全一致", async () => {
		// 模型常把 uid 输出成数字。界面上和工具里拿到的必须是同一个值,否则
		// 「查了 UID 12345」和实际查的对不上号。
		const { gen } = makeGen();
		toolThenText("fake_tool", { uid: 12345 });

		const seen: Ev[] = [];
		await gen.chatStatelessStream([{ role: "user", content: "x" }], {
			onDelta: () => {},
			onToolEvent: (e) => seen.push(e as Ev),
		});

		expect(seen[0]?.args).toEqual({ uid: "12345" });
		expect(toolsMock.executeTool.mock.calls[0]?.[1]).toEqual({ uid: "12345" });
	});

	it("不传 onToolEvent 照常跑 —— 它是可选的旁听席", async () => {
		const { gen } = makeGen();
		toolThenText("fake_tool", {});
		const result = await gen.chatStatelessStream([{ role: "user", content: "x" }], {
			onDelta: () => {},
		});
		expect(result).toBe("查到了");
	});
});

// ---------------------------------------------------------------------------
// 「只用纯文本」按调用方分叉
// ---------------------------------------------------------------------------

/**
 * dashboard 的聊天要渲染 Markdown,推送渠道不渲染。所以那条约束只对**对话**这一路
 * 摘掉,其余全部原样保留。
 *
 * 这一组的重心在推送侧:那才是一旦搞错就会把字面 `**加粗**` 送进主人群里的一侧。
 */
describe("CommentaryGenerator — Markdown 约束的作用域", () => {
	const PLAIN_TEXT_RULE = "只用纯文本";
	/** 取第 n 次调用实际发出去的 system prompt。 */
	const sysPrompt = (n: number) => createParams(n).messages[0]?.content as string;

	it("dashboard 流式聊天:摘掉那条约束", async () => {
		const { gen } = makeGen();
		oai.create.mockResolvedValueOnce(streamOf([textChunk("好")]));
		await gen.chatStatelessStream([{ role: "user", content: "在吗" }], { onDelta: () => {} });
		expect(sysPrompt(0)).not.toContain(PLAIN_TEXT_RULE);
	});

	it("动态点评:约束照旧 —— 这一路直奔 QQ / Telegram", async () => {
		const { gen } = makeGen();
		oai.create.mockResolvedValueOnce(msgResp("点评"));
		await gen.comment("某 UP 发了动态", "post");
		expect(sysPrompt(0)).toContain(PLAIN_TEXT_RULE);
	});

	it("试推送的 chat():约束照旧 —— 回复直奔 QQ / Telegram,不渲染 Markdown", async () => {
		const { gen } = makeGen();
		oai.create.mockResolvedValueOnce(msgResp("答"));
		await gen.chat("问");
		expect(sysPrompt(0)).toContain(PLAIN_TEXT_RULE);
	});

	it("非流式 chatStateless:同样摘掉 —— 它与流式是同一个 dashboard 入口", async () => {
		const { gen } = makeGen();
		oai.create.mockResolvedValueOnce(msgResp("答"));
		await gen.chatStateless([{ role: "user", content: "在吗" }]);
		expect(sysPrompt(0)).not.toContain(PLAIN_TEXT_RULE);
	});

	it("起标题那一跳不吃人格提示词,与这条约束无关", async () => {
		// summarizeTitle 用的是自己的提示词(TITLE_PROMPT),这里只是钉住它没被顺手
		// 接上人格那一段 —— 侧栏标题不该带口头禅。
		const { gen } = makeGen();
		oai.create.mockResolvedValueOnce(msgResp("本周勤奋榜"));
		await gen.summarizeTitle([
			{ role: "user", content: "本周谁最勤奋" },
			{ role: "assistant", content: "让我看看" },
		]);
		expect(sysPrompt(0)).not.toContain(PLAIN_TEXT_RULE);
		expect(sysPrompt(0)).toContain("标题");
	});
});

// ---------------------------------------------------------------------------
// P2: :384 错误脱敏
// ---------------------------------------------------------------------------

describe("CommentaryGenerator — :384 脱敏 (P2)", () => {
	it(":384:OpenAI 错误经 chat 外抛前已抹掉 apiKey / Bearer", async () => {
		const { gen } = makeGen();
		oai.create.mockRejectedValueOnce(
			new Error("401 POST https://api.test/v1 — Authorization: Bearer sk-test-LEAKED"),
		);
		const msg = await gen.chat("x").then(
			() => "NO_THROW",
			(e: Error) => e.message,
		);
		expect(msg).not.toContain("sk-test");
		expect(msg).toContain("Bearer ***");
	});
});

describe("CommentaryGenerator.generateRaw(无人格结构化生成)", () => {
	it("system 保留并仅追加输出语言，不叠人格/场景、不挂工具；返回正文", async () => {
		const { gen } = makeGen();
		oai.create.mockResolvedValueOnce(streamOf([textChunk('{"a":1}')]));
		const out = await gen.generateRaw("RAW_SYSTEM", "RAW_USER");
		expect(out).toBe('{"a":1}');
		const params = oai.create.mock.calls.at(-1)?.[0] as {
			messages: ChatMsg[];
			tools?: unknown;
		};
		expect(params.messages[0]).toEqual({
			role: "system",
			content:
				"RAW_SYSTEM\n\n【输出语言】面向用户的自然语言内容使用简体中文。前文出现其他语言要求时，以本条为准。保留代码、字段名、枚举值、占位符和引用原文；用户明确要求逐字保留的片段，不论使用哪种语言，都必须完整原样输出，不得翻译、拆分或省略；结构化输出仍严格遵守原格式。",
		});
		expect(params.messages[1]).toEqual({ role: "user", content: "RAW_USER" });
		expect(params.tools).toBeUndefined();
	});

	it("走流式 —— 别让整段生成压在一道死线上", async () => {
		// 非流式时网关要整份生成完才回响应头,SDK 那道闸于是压满全程;流式一开,
		// 首字节几秒就到,剩下的交给分片看门狗。
		const { gen } = makeGen();
		oai.create.mockResolvedValueOnce(streamOf([textChunk('{"a"'), textChunk(":1}")]));
		expect(await gen.generateRaw("S", "U")).toBe('{"a":1}');
		expect(createParams(0)).toMatchObject({ stream: true });
	});

	it("按累计字符数报进度 —— 主人能看见她在写", async () => {
		const { gen } = makeGen();
		oai.create.mockResolvedValueOnce(
			streamOf([textChunk("a".repeat(100)), textChunk("b".repeat(100))]),
		);
		const seen: number[] = [];
		await gen.generateRaw("S", "U", (chars) => seen.push(chars));
		expect(seen).toEqual([100, 200]);
	});

	it("不逐片报 —— 一片一帧会一路放大成聊天页的全量重渲", async () => {
		// 界面上那个数字过千之后只显示到 0.1k,每 100 字报一次,主人看到的不变。
		// 收尾那一次补的是零头,短回复也就不至于一次都没报过。
		const { gen } = makeGen();
		oai.create.mockResolvedValueOnce(streamOf([textChunk("12345"), textChunk("678")]));
		const seen: number[] = [];
		await gen.generateRaw("S", "U", (chars) => seen.push(chars));
		expect(seen).toEqual([8]);
	});

	it("兜底死线放到 300s,而且**不**让 SDK 偷偷重试", async () => {
		// 走了流式之后,SDK 这道闸只管到响应头 —— 剩下的交给分片看门狗。留着它是
		// 兜「网关连响应头都不给」那一种死法。maxRetries 归零则是因为重试改不了慢。
		const { gen } = makeGen();
		oai.create.mockResolvedValueOnce(streamOf([textChunk("{}")]));
		await gen.generateRaw("S", "U");
		expect(oai.ctorArgs.at(-1)).toMatchObject({ timeout: 300_000, maxRetries: 0 });
	});

	it("正文分片原样转出 —— 调用方要把字流到界面上", async () => {
		const { gen } = makeGen();
		oai.create.mockResolvedValueOnce(streamOf([textChunk(".a{"), textChunk("color:red}")]));
		const seen: string[] = [];
		const out = await gen.generateRaw("S", "U", undefined, { onText: (t) => seen.push(t) });
		expect(seen).toEqual([".a{", "color:red}"]);
		expect(out).toBe(".a{color:red}");
	});

	describe("取消", () => {
		/** 被取消的那种错:带 `cancelled` 记号,**不是**超时 —— 两者对调用方的意思不同。 */
		const CANCELLED = { cancelled: true };

		it("吐到一半被取消 → 抛取消,上游请求真被掐断", async () => {
			const { gen } = makeGen();
			const ctl = new AbortController();
			let upstream: AbortSignal | undefined;
			oai.create.mockImplementationOnce(async (_p: unknown, opts?: { signal?: AbortSignal }) => {
				upstream = opts?.signal;
				return streamUntilAborted(opts?.signal, [textChunk(".a{")]);
			});
			const run = gen.generateRaw("S", "U", undefined, {
				onText: () => ctl.abort(),
				signal: ctl.signal,
			});
			await expect(run).rejects.toMatchObject(CANCELLED);
			await expect(run).rejects.not.toMatchObject({ timedOut: true });
			expect(upstream?.aborted).toBe(true);
		});

		it("还没吐字就取消 → 不回落非流式再发一次", async () => {
			// 流式没吐过字就失败,平时会悄悄换非流式重来 —— 用户点了「停」之后
			// 再发一个请求,烧的是他自己的 key。
			const { gen } = makeGen();
			const ctl = new AbortController();
			oai.create.mockImplementationOnce((_p: unknown, opts?: { signal?: AbortSignal }) => {
				queueMicrotask(() => ctl.abort());
				return untilAborted(opts?.signal);
			});
			oai.create.mockResolvedValue(msgResp("不该有这一次"));
			await expect(
				gen.generateRaw("S", "U", undefined, { signal: ctl.signal }),
			).rejects.toMatchObject(CANCELLED);
			expect(oai.create).toHaveBeenCalledTimes(1);
		});

		it("方言参数被拒的降级重试也认取消", async () => {
			// deepseek 默认发 thinking 方言,失败且没吐过字时会摘掉方言再发一次。
			const { gen } = makeGen({ provider: "deepseek" });
			const ctl = new AbortController();
			oai.create.mockImplementationOnce((_p: unknown, opts?: { signal?: AbortSignal }) => {
				queueMicrotask(() => ctl.abort());
				return untilAborted(opts?.signal);
			});
			oai.create.mockResolvedValue(msgResp("不该有这一次"));
			await expect(
				gen.generateRaw("S", "U", undefined, { signal: ctl.signal }),
			).rejects.toMatchObject(CANCELLED);
			expect(oai.create).toHaveBeenCalledTimes(1);
		});

		it("信号早就掐了 → 一个请求都不发", async () => {
			const { gen } = makeGen();
			const ctl = new AbortController();
			ctl.abort();
			oai.create.mockResolvedValue(streamOf([textChunk("x")]));
			await expect(
				gen.generateRaw("S", "U", undefined, { signal: ctl.signal }),
			).rejects.toMatchObject(CANCELLED);
			expect(oai.create).not.toHaveBeenCalled();
		});
	});

	it("聊天 / 点评那档照旧 120s —— 放宽只给结构化生成", async () => {
		const { gen } = makeGen();
		oai.create.mockResolvedValueOnce(msgResp("点评"));
		await gen.comment("x");
		expect(oai.ctorArgs.at(-1)).toMatchObject({ timeout: 120_000, maxRetries: 0 });
	});
});

// ---------------------------------------------------------------------------
// 抖一下就好的失败
// ---------------------------------------------------------------------------

describe("CommentaryGenerator — 限流时按网关点名的时间回来", () => {
	/**
	 * `maxRetries: 0` 真正弄丢的只有这一样:SDK 的默认重试**会认 Retry-After**。
	 *
	 * 「429 不重来」本身是 2026-07-25 就立下的决定(见上面那节),理由是**立刻**
	 * 重来只会加剧 —— 那条完全成立,这里不推翻它。只有网关自己回了 Retry-After
	 * 才重来,并严格按它给的时间等:那不是「立刻重来」,是「按它说的点回来」。
	 */
	const limited = (retryAfter?: string) =>
		Object.assign(new Error("429 Too Many Requests"), {
			status: 429,
			...(retryAfter !== undefined ? { headers: { "retry-after": retryAfter } } : {}),
		});

	it("网关给了 Retry-After → 等它说的那么久,重来一次", async () => {
		const { gen } = makeGen();
		oai.create.mockRejectedValueOnce(limited("0")).mockResolvedValueOnce(msgResp("点评"));
		expect(await gen.comment("x")).toBe("点评");
		expect(oai.create).toHaveBeenCalledTimes(2);
	});

	/**
	 * openai SDK v5 起 `APIError.headers` 是 **Web `Headers` 实例**,不再是普通对象
	 * —— 也就是说升到 7 之后,真机上恒定走 `retryAfterMs` 里探 `.get` 的那一支,
	 * 上面几条用字面量 headers 的用例反倒钉的是**再也不会发生**的形状。
	 * 这条补的就是那个缺口:两种形状都得读得出来,否则限流重试会静默失效
	 * (读不到就当网关没说,直接放弃重来,而且没有任何报错)。
	 */
	it("SDK v5 起 headers 是 Headers 实例 → 照样读得出 Retry-After", async () => {
		const { gen } = makeGen();
		const withHeaders = Object.assign(new Error("429 Too Many Requests"), {
			status: 429,
			headers: new Headers({ "retry-after": "0" }),
		});
		oai.create.mockRejectedValueOnce(withHeaders).mockResolvedValueOnce(msgResp("点评"));
		expect(await gen.comment("x")).toBe("点评");
		expect(oai.create).toHaveBeenCalledTimes(2);
	});

	it("没给 Retry-After → 不重来(既有决定:立刻重来只会加剧)", async () => {
		const { gen } = makeGen();
		oai.create.mockRejectedValue(limited());
		await expect(gen.comment("x")).rejects.toThrow(/频繁|限流/);
		expect(oai.create).toHaveBeenCalledTimes(1);
	});

	it("Retry-After 长得离谱 → 干脆不重来,别撞进冷却期再吃一个 429", async () => {
		// 截成 20 秒照样重来是最糟的一种:网关说要冷却十分钟,二十秒后再敲必然
		// 又被拒。要么按它说的等,要么就别等。
		const { gen } = makeGen();
		oai.create.mockRejectedValue(limited("600"));
		await expect(gen.comment("x")).rejects.toThrow(/频繁|限流/);
		expect(oai.create).toHaveBeenCalledTimes(1);
	});

	it("流式那条路同样认 Retry-After —— dashboard 聊天与皮肤生成全走它", async () => {
		// 这一条是审计补的:流式的 429 会先被 fatalOf/rejectionOf **重新造一个错误**
		// 抛出去,原来那个 SDK 错误上的 headers 就此丢失 —— 于是 retryAfterMs 永远
		// 读不到,整个特性只在非流式那条路上活着,而它本来就是为聊天写的。
		const { gen } = makeGen();
		oai.create
			.mockRejectedValueOnce(limited("0"))
			.mockResolvedValueOnce(streamOf([textChunk("好")]));
		const out = await gen.chatStatelessStream([{ role: "user", content: "在吗" }], {
			onDelta: () => {},
		});
		expect(out).toBe("好");
		expect(oai.create).toHaveBeenCalledTimes(2);
	});

	it("401 不重来 —— key 无效,重一万次也是无效", async () => {
		const { gen } = makeGen();
		oai.create.mockRejectedValue(Object.assign(new Error("401"), { status: 401 }));
		await expect(gen.comment("x")).rejects.toThrow(/401|Key/);
		expect(oai.create).toHaveBeenCalledTimes(1);
	});

	it("超时不重来 —— 重一趟同样慢,只是把主人的等待翻倍", async () => {
		const { gen } = makeGen();
		oai.create.mockRejectedValue(new Error("Request timed out."));
		await expect(gen.comment("x")).rejects.toThrow(/超时/);
		expect(oai.create).toHaveBeenCalledTimes(1);
	});

	it("已经吐过字之后再断 → 绝不重来(那半句会凭空变成另一段)", async () => {
		const { gen } = makeGen();
		oai.create.mockResolvedValueOnce({
			async *[Symbol.asyncIterator]() {
				yield textChunk("半句");
				throw limited("0");
			},
		});
		const seen: string[] = [];
		await expect(
			gen.chatStatelessStream([{ role: "user", content: "在吗" }], {
				onDelta: (t) => seen.push(t),
			}),
		).rejects.toThrow();
		expect(seen).toEqual(["半句"]);
		expect(oai.create).toHaveBeenCalledTimes(1);
	});
});

describe("CommentaryGenerator — 标题客户端", () => {
	it("标题客户端 maxRetries 归零", async () => {
		const { gen } = makeGen();
		oai.create.mockResolvedValueOnce(msgResp("标题"));
		await gen.summarizeTitle([
			{ role: "user", content: "本周谁最勤奋" },
			{ role: "assistant", content: "是 A 君。" },
		]);
		expect(oai.ctorArgs.at(-1)).toMatchObject({ maxRetries: 0 });
	});
});

it("AI回退日志随当前语言输出，保留脱敏后的异常链，不改变两次请求回退", async () => {
	const texts = createI18n<PackageTextKey, Locale>({
		dicts: PACKAGE_DICTS,
		fallback: "zh-CN",
		locale: "zh-CN",
		voice: "maid",
	});
	const binding = bindPackageText(texts.t);
	try {
		const { gen, warn } = makeGen({ provider: "custom", apiKey: "main-secret-key" });
		const cause = new Error("Authorization: Bearer unexpected-secret-token");
		const error = Object.assign(new Error("stream unsupported: main-secret-key", { cause }), {
			status: 400,
			code: "stream_not_supported",
		});
		for (const [locale, message] of [
			["zh-CN", "流式请求未产生正文，回退为非流式请求"],
			["en", "Streaming request produced no text; falling back to a non-streaming request"],
			["ja", "ストリーミングで本文が生成されなかったため、非ストリーミングに切り替えます"],
			["zh-TW", "串流請求尚未產生正文，改用非串流請求"],
		] as const) {
			texts.set({ locale, voice: "maid" });
			oai.create.mockRejectedValueOnce(error).mockResolvedValueOnce(msgResp("回答原样"));
			await expect(gen.generateRaw("system", "user")).resolves.toBe("回答原样");
			expect(warn.mock.lastCall?.[0]).toBe(message);
			const fields = warn.mock.lastCall?.[1] as {
				apiFlavor: string;
				error: Error & { code: string; status: number };
			};
			expect(fields.apiFlavor).toBe("chat");
			expect(fields.error).toBeInstanceOf(Error);
			expect(fields.error.message).toBe("stream unsupported: ***");
			expect(fields.error.cause).toMatchObject({ message: "Authorization: Bearer ***" });
			expect(fields.error).toMatchObject({ code: "stream_not_supported", status: 400 });
			expect(fields.error.stack).not.toContain("main-secret-key");
			expect((fields.error.cause as Error).stack).not.toContain("unexpected-secret-token");
		}
		expect(oai.create).toHaveBeenCalledTimes(8);
		expect(warn).toHaveBeenCalledTimes(4);
		expect(error.message).toContain("main-secret-key");
		expect(cause.message).toContain("unexpected-secret-token");
	} finally {
		binding.dispose();
	}
});

it("AI请求日志不写endpoint凭据和查询参数，实际请求配置与素材保持原样", async () => {
	const texts = createI18n<PackageTextKey, Locale>({
		dicts: PACKAGE_DICTS,
		fallback: "zh-CN",
		locale: "en",
		voice: "maid",
	});
	const binding = bindPackageText(texts.t);
	try {
		const ctx = fakeServiceCtx();
		const debug = vi.fn();
		ctx.logger.debug = debug;
		const baseURL = "https://user:password@api.test/v1?token=external-secret#fragment";
		const gen = new CommentaryGenerator({
			serviceCtx: ctx,
			config: makeConfig({ provider: "custom", baseURL }),
			nouns: testNouns,
		});
		oai.create.mockResolvedValueOnce(msgResp("reply"));
		await expect(gen.comment("sensitive material")).resolves.toBe("reply");
		expect(debug).toHaveBeenCalledWith("Starting AI request", {
			apiFlavor: "chat",
			baseURL: "https://api.test/v1",
			model: "gpt-test",
			messages: 1,
			tools: false,
			images: 0,
		});
		expect(JSON.stringify(debug.mock.calls)).not.toContain("external-secret");
		expect(JSON.stringify(debug.mock.calls)).not.toContain("password");
		expect(oai.ctorArgs.at(-1)).toMatchObject({ baseURL });
		expect(JSON.stringify(createParams(0).messages)).toContain("sensitive material");
	} finally {
		binding.dispose();
	}
});

it("额外参数的日志诊断使用平实文字，解析和请求回退保持", async () => {
	const { gen, warn } = makeGen({ provider: "custom", extraParams: "[]" });
	oai.create.mockResolvedValue(msgResp("ok"));
	await gen.comment("one");
	await gen.comment("two");
	expect(warn).toHaveBeenCalledExactlyOnceWith("AI额外请求参数无效，忽略本次额外参数", {
		code: "invalid",
		message: '额外请求参数必须是一个 JSON 对象,比如 {"top_k": 40}',
	});
	expect(oai.create).toHaveBeenCalledTimes(2);
});
