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
interface ChatMsg {
	role: string;
	content: unknown;
}
interface Params {
	model: string;
	messages: ChatMsg[];
}

function msgResp(content: string) {
	return { choices: [{ message: { role: "assistant", content } }] };
}

function makeGen(over: Partial<CommentaryGeneratorSettings> = {}): CommentaryGenerator {
	return baseGen({
		apiKey: "sk-main",
		baseURL: "https://main.test/v1",
		model: "deepseek-v4",
		thinkingLevel: "medium",
		...over,
	});
}

describe("enableVision 必须过服务商能力位这一关", () => {
	beforeEach(() => {
		oai.create.mockReset();
		oai.create.mockResolvedValue(msgResp("点评"));
	});

	it("uses the model selected for this notification when deciding whether to attach images", async () => {
		const gen = makeGen({ provider: "deepseek", model: "deepseek-flash", enableVision: true });
		await gen.comment("看图", "post", ["http://img/1.jpg"], { model: "deepseek-v4-pro" });
		const request = oai.create.mock.calls[0][0] as Params;
		expect(request.messages.find((message) => message.role === "user")?.content).toBe("看图");
	});

	it("DeepSeek 文本模型即使保留旧配置的看图开关，也只收文本", async () => {
		const gen = makeGen({ provider: "deepseek", enableVision: true });
		await gen.comment("看图", "post", ["http://img/1.jpg"]);

		const user = (oai.create.mock.calls[0][0] as Params).messages.find((m) => m.role === "user");
		expect(typeof user?.content).toBe("string");
	});

	it("这家支持视觉时照旧下挂 —— 不许顺手把能用的人也一起关掉", async () => {
		const gen = makeGen({ provider: "openrouter", enableVision: true });
		await gen.comment("看图", "post", ["http://img/1.jpg"]);

		const user = (oai.create.mock.calls[0][0] as Params).messages.find((m) => m.role === "user");
		expect(Array.isArray(user?.content)).toBe(true);
	});

	it("兜底档(自定义)当作支持 —— 主人自己接的网关,女仆无从判断,按他说的办", async () => {
		const gen = makeGen({ provider: "custom", enableVision: true });
		await gen.comment("看图", "post", ["http://img/1.jpg"]);

		const user = (oai.create.mock.calls[0][0] as Params).messages.find((m) => m.role === "user");
		expect(Array.isArray(user?.content)).toBe(true);
	});
});
