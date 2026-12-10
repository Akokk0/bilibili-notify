import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { CommentaryGenerator, CommentaryGeneratorSettings } from "../commentary-generator";
import { makeGen as baseGen } from "./harness";

const oai = vi.hoisted(() => {
	const create = vi.fn();
	class FakeOpenAI {
		chat = { completions: { create } };
	}
	return { create, FakeOpenAI };
});
vi.mock("openai", () => ({ default: oai.FakeOpenAI }));
vi.mock("../tools", () => ({
	// 标签这两样不是这条测试要验的,替身里让它们什么都不带(真实现见 tool-labels.test.ts)
	coreToolLabelOf: () => undefined,
	describeToolCall: () => ({}),
	TOOL_DEFINITIONS: [{ type: "function", function: { name: "get_subs", parameters: {} } }],
	renderToolDefinitions: () => [
		{ type: "function", function: { name: "get_subs", parameters: {} } },
	],
	executeTool: vi.fn(async () => ({ ok: true, text: "tool-result" })),
}));

interface ChatMsg {
	role: string;
	content: unknown;
}
interface Params {
	model: string;
	messages: ChatMsg[];
	tools?: Array<{ function: { name: string } }>;
	stream?: boolean;
}

const IMG = "data:image/png;base64,AAAA";
/** 流式那一支要的是 async iterable,不是一个整包响应。 */
async function* streamOf(text: string) {
	yield { choices: [{ delta: { role: "assistant" } }] };
	yield { choices: [{ delta: { content: text } }] };
}

function makeGen(over: Partial<CommentaryGeneratorSettings> = {}): CommentaryGenerator {
	return baseGen({
		apiKey: "sk-main",
		baseURL: "https://main.test/v1",
		model: "deepseek-v4",
		maxHistory: 6,
		thinkingLevel: "medium",
		...over,
	});
}

/** 发给主模型的请求。 */
function mainCall(): Params {
	const c = oai.create.mock.calls.find((c) => (c[0] as Params).model === "deepseek-v4");
	if (!c) throw new Error("主模型没有被调用");
	return c[0] as Params;
}
/**
 * 主模型收到的最后一条 **user** 消息 —— 图片应落在这儿。
 *
 * 必须按 role 挑,不能取数组末尾:`callAPI` 的工具循环会**就地**往同一个数组里
 * push 助手回复,断言时末尾早已是模型说的那句话(于是「content 是字符串」这类
 * 断言会一路假绿)。
 */
function lastUserMsg(): ChatMsg {
	const users = mainCall().messages.filter((m) => m.role === "user");
	if (users.length === 0) throw new Error("主模型没收到任何 user 消息");
	return users[users.length - 1];
}

beforeEach(() => {
	oai.create.mockReset();
	oai.create.mockImplementation(async (p: Params) =>
		p.stream
			? streamOf("好的")
			: { choices: [{ message: { role: "assistant", content: "好的" } }] },
	);
});

async function ask(gen: CommentaryGenerator, imageUrls?: string[]) {
	return gen.chatStatelessStream([{ role: "user", content: "这张图是什么" }], {
		onDelta: () => {},
		imageUrls,
	});
}

describe("独立端聊天发图 — 主模型自己看得见", () => {
	it("图以 image_url 下挂在最后一条 user 消息上", async () => {
		await ask(makeGen({ enableVision: true }), [IMG]);
		const content = lastUserMsg().content;
		expect(Array.isArray(content)).toBe(true);
		expect(content).toContainEqual({ type: "image_url", image_url: { url: IMG } });
	});

	it("正文照样在,不该被图挤掉", async () => {
		await ask(makeGen({ enableVision: true }), [IMG]);
		expect(lastUserMsg().content).toContainEqual({ type: "text", text: "这张图是什么" });
	});

	it("DeepSeek 文本模型开着看图开关也不下挂图片", async () => {
		await ask(makeGen({ enableVision: true, provider: "deepseek" }), [IMG]);
		expect(lastUserMsg().content).toBe("这张图是什么");
	});

	it("未启用图片理解时只发送正文", async () => {
		await ask(makeGen(), [IMG]);
		expect(lastUserMsg().content).toBe("这张图是什么");
	});
});
