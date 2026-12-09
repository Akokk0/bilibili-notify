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

	it("mounts comment memory tools when onCreatorMemoryOp is provided and executes add/update/delete alongside commentary", async () => {
		const gen = new CommentaryGenerator({
			serviceCtx: fakeServiceCtx(),
			config: aiConfig(),
			nouns: testNouns,
		});
		const ops: unknown[] = [];

		oai.create
			.mockResolvedValueOnce({
				choices: [
					{
						message: {
							role: "assistant",
							content: null,
							tool_calls: [
								{
									id: "call-1",
									type: "function",
									function: {
										name: "remember_creator_fact",
										arguments: JSON.stringify({ content: "每周五更新《夜航》" }),
									},
								},
								{
									id: "call-2",
									type: "function",
									function: {
										name: "update_creator_memory",
										arguments: JSON.stringify({ id: "m1", content: "常在凌晨开播打星布谷地" }),
									},
								},
								{
									id: "call-3",
									type: "function",
									function: {
										name: "forget_creator_memory",
										arguments: JSON.stringify({ id: "m2" }),
									},
								},
							],
						},
					},
				],
			})
			.mockResolvedValueOnce({
				choices: [{ message: { role: "assistant", content: "好耶，这期《夜航》太稳了！" } }],
			});

		const text = await gen.comment("今天周五准时更新《夜航》啦！", "post", undefined, {
			creatorContext: {
				memories: [
					{ id: "m1", content: "喜欢打星布谷地", source: "comment" },
					{ id: "m2", content: "已停更旧栏目", source: "comment" },
				],
			},
			onCreatorMemoryOp: async (op) => {
				ops.push(op);
				return { ok: true, message: `ok:${op.action}` };
			},
		});

		expect(text).toBe("好耶，这期《夜航》太稳了！");
		expect(ops).toEqual([
			{ action: "add", content: "每周五更新《夜航》" },
			{ action: "update", id: "m1", content: "常在凌晨开播打星布谷地" },
			{ action: "delete", id: "m2" },
		]);

		const firstCall = oai.create.mock.calls[0]?.[0] as {
			messages: Array<{ role: string; content: string }>;
			tools?: Array<{ function: { name: string } }>;
		};
		expect(firstCall.tools?.map((t) => t.function.name)).toEqual([
			"remember_creator_fact",
			"update_creator_memory",
			"forget_creator_memory",
		]);
		const system = firstCall.messages.find((m) => m.role === "system")?.content ?? "";
		expect(system).toContain("- [m1] 喜欢打星布谷地");
		expect(system).toContain("严禁");
		expect(system).toContain("人格");
		expect(system).toContain("忽略");
	});

	it("caps memory operations at 3 per commentary and allows web_search to coexist", async () => {
		const gen = new CommentaryGenerator({
			serviceCtx: fakeServiceCtx(),
			config: aiConfig(),
			nouns: testNouns,
		});
		gen.setWebSearchSource(() => ({ backend: "bocha", search: async () => [] }));
		const ops: unknown[] = [];

		oai.create
			.mockResolvedValueOnce({
				choices: [
					{
						message: {
							role: "assistant",
							content: null,
							tool_calls: [
								{
									id: "c1",
									type: "function",
									function: { name: "remember_creator_fact", arguments: '{"content":"事实1"}' },
								},
								{
									id: "c2",
									type: "function",
									function: { name: "remember_creator_fact", arguments: '{"content":"事实2"}' },
								},
								{
									id: "c3",
									type: "function",
									function: { name: "remember_creator_fact", arguments: '{"content":"事实3"}' },
								},
								{
									id: "c4",
									type: "function",
									function: { name: "remember_creator_fact", arguments: '{"content":"事实4"}' },
								},
							],
						},
					},
				],
			})
			.mockResolvedValueOnce({
				choices: [{ message: { role: "assistant", content: "点评完成！" } }],
			});

		const text = await gen.comment("一条动态", "post", undefined, {
			webSearch: true,
			creatorContext: { memories: [] },
			onCreatorMemoryOp: async (op) => {
				ops.push(op);
				return { ok: true, message: "saved" };
			},
		});

		expect(text).toBe("点评完成！");
		expect(ops).toHaveLength(3);
		const firstCall = oai.create.mock.calls[0]?.[0] as {
			tools?: Array<{ function: { name: string } }>;
		};
		expect(firstCall.tools?.map((t) => t.function.name)).toContain("web_search");
		expect(firstCall.tools?.map((t) => t.function.name)).toContain("remember_creator_fact");
	});

	it("falls back without memory tools when provider rejects tool calling", async () => {
		const gen = new CommentaryGenerator({
			serviceCtx: fakeServiceCtx(),
			config: aiConfig(),
			nouns: testNouns,
		});
		oai.create
			.mockRejectedValueOnce(new Error("tools are not supported by this model"))
			.mockResolvedValueOnce({
				choices: [{ message: { role: "assistant", content: "降级后的正常点评" } }],
			});

		const text = await gen.comment("新作发布", "post", undefined, {
			creatorContext: { memories: [] },
			onCreatorMemoryOp: async () => ({ ok: true, message: "saved" }),
		});

		expect(text).toBe("降级后的正常点评");
		expect(oai.create).toHaveBeenCalledTimes(2);
		const secondCall = oai.create.mock.calls[1]?.[0] as {
			messages: Array<{ role: string; content: string }>;
			tools?: unknown[];
		};
		expect(secondCall.tools).toBeUndefined();
		const secondSystem = secondCall.messages.find((m) => m.role === "system")?.content ?? "";
		expect(secondSystem).not.toContain("remember_creator_fact");
	});

	it("does NOT mount memory tools in liveSummary scene even if onCreatorMemoryOp is provided", async () => {
		const gen = new CommentaryGenerator({
			serviceCtx: fakeServiceCtx(),
			config: aiConfig(),
			nouns: testNouns,
		});

		await gen.comment("直播结束了", "liveSummary", undefined, {
			onCreatorMemoryOp: async () => ({ ok: true, message: "saved" }),
		});

		const call = oai.create.mock.calls[0]?.[0] as {
			tools?: unknown[];
		};
		expect(call.tools).toBeUndefined();
	});
});
