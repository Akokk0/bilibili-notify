import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { CommentaryGenerator } from "../commentary-generator";
import { aiConfig, fakeServiceCtx, testNouns } from "./harness";

const oai = vi.hoisted(() => {
	const create = vi.fn();
	class FakeOpenAI {
		chat = { completions: { create } };
	}
	return { create, FakeOpenAI };
});
vi.mock("openai", () => ({ default: oai.FakeOpenAI }));

beforeEach(() => {
	oai.create.mockReset();
	oai.create.mockImplementation(async () => ({
		choices: [{ message: { role: "assistant", content: "好耶，写好点评啦" } }],
	}));
});

describe("CommentaryGenerator — creatorContext injection", () => {
	it("injects handwritten prompt, memories, and recent comments into post system prompt", async () => {
		const gen = new CommentaryGenerator({
			serviceCtx: fakeServiceCtx(),
			config: aiConfig(),
			nouns: testNouns,
		});

		await gen.comment("UP 主发了第二期", "post", undefined, {
			creatorContext: {
				prompt: "平时叫她阿绫，主打轻松吐槽风格",
				memories: [{ content: "《夜航》是每周五更新的固定系列", source: "chat" }],
				recentComments: [
					{
						postSummary: "第一期终于剪完了",
						comment: "第一期质感太棒了！",
						createdAt: "2026-11-30T10:00:00.000Z",
					},
				],
			},
		});

		const call = oai.create.mock.calls[0]?.[0] as {
			messages: Array<{ role: string; content: string }>;
		};
		const system = call.messages.find((m) => m.role === "system")?.content ?? "";
		expect(system).toContain("平时叫她阿绫，主打轻松吐槽风格");
		expect(system).toContain("《夜航》是每周五更新的固定系列");
		expect(system).toContain("第一期终于剪完了");
		expect(system).toContain("避免重复用梗");
		expect(system).toContain("事实仍以当前");
	});

	it("supports handwritten prompt alone without overriding persona", async () => {
		const gen = new CommentaryGenerator({
			serviceCtx: fakeServiceCtx(),
			config: aiConfig({ persona: { name: "全局女仆", traits: "温柔" } }),
			nouns: testNouns,
		});

		await gen.comment("一条日常", "post", undefined, {
			creatorContext: { prompt: "关注她的配乐细节" },
		});

		const call = oai.create.mock.calls[0]?.[0] as {
			messages: Array<{ role: string; content: string }>;
		};
		const system = call.messages.find((m) => m.role === "system")?.content ?? "";
		expect(system).toContain("全局女仆");
		expect(system).toContain("关注她的配乐细节");
	});

	it("does NOT inject creatorContext into liveSummary scene in v1", async () => {
		const gen = new CommentaryGenerator({
			serviceCtx: fakeServiceCtx(),
			config: aiConfig(),
			nouns: testNouns,
		});

		await gen.comment("今天直播聊了两小时", "liveSummary", undefined, {
			creatorContext: {
				prompt: "创作者提示词",
				memories: [{ content: "长期记忆条目", source: "chat" }],
			},
		});

		const call = oai.create.mock.calls[0]?.[0] as {
			messages: Array<{ role: string; content: string }>;
		};
		const system = call.messages.find((m) => m.role === "system")?.content ?? "";
		expect(system).not.toContain("创作者提示词");
		expect(system).not.toContain("长期记忆条目");
	});
});
