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

	it("slims recentComments to newest 2 clipped entries and supports comment memory origin", async () => {
		const gen = new CommentaryGenerator({
			serviceCtx: fakeServiceCtx(),
			config: aiConfig(),
			nouns: testNouns,
		});

		const longSummary = "摘要".repeat(80); // 160 chars (> 120)
		const longComment = "点评".repeat(90); // 180 chars (> 140)
		await gen.comment("新作上线", "post", undefined, {
			creatorContext: {
				memories: [{ content: "每周五更新深夜电台", source: "comment" }],
				recentComments: [
					{ postSummary: longSummary, comment: longComment, createdAt: "2026-12-04T10:00:00.000Z" },
					{
						postSummary: "第二条摘要",
						comment: "第二条点评",
						createdAt: "2026-12-03T10:00:00.000Z",
					},
					{
						postSummary: "第三条旧摘要",
						comment: "第三条旧点评",
						createdAt: "2026-12-02T10:00:00.000Z",
					},
					{
						postSummary: "第四条旧摘要",
						comment: "第四条旧点评",
						createdAt: "2026-12-01T10:00:00.000Z",
					},
				],
			},
		});

		const call = oai.create.mock.calls[0]?.[0] as {
			messages: Array<{ role: string; content: string }>;
		};
		const system = call.messages.find((m) => m.role === "system")?.content ?? "";
		expect(system).toContain("每周五更新深夜电台");
		expect(system).toContain("第二条摘要");
		expect(system).not.toContain("第三条旧摘要");
		expect(system).not.toContain("第四条旧摘要");
		expect(system).not.toContain(longSummary);
		expect(system).not.toContain(longComment);
		expect(system).toContain(`${longSummary.slice(0, 119)}…`);
		expect(system).toContain(`${longComment.slice(0, 139)}…`);
	});
});
