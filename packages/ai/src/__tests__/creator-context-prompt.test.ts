import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { CommentaryGenerator } from "../commentary-generator";
import { formatLiveSummaryInput, formatPostCommentInput } from "../tool-texts";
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
	it("orders post system prompt sections from shared guidance to recent comments", async () => {
		const gen = new CommentaryGenerator({
			serviceCtx: fakeServiceCtx(),
			config: aiConfig(),
			nouns: testNouns,
		});
		gen.setWebSearchSource(() => ({ backend: "bocha", search: async () => [] }));

		await gen.comment("UP 主发了第二期", "post", undefined, {
			webSearch: true,
			onCreatorMemoryOp: async () => ({ ok: true, message: "saved" }),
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
		const sections = [
			"【作品点评体裁】",
			"【联网搜索】",
			"【边点评边维护创作者长期记忆】",
			"【输出语言】",
			"【该创作者补充提示词】",
			"【关于该创作者的长期记忆】",
			"记忆容量上限",
			"【近期点评参考】",
		];
		let previous = -1;
		for (const section of sections) {
			const position = system.indexOf(section);
			expect(position, section).toBeGreaterThan(previous);
			previous = position;
		}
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

	it("guards memory tool calls with the active persona and still executes valid add/update/delete calls", async () => {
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
									id: "persona-leak",
									type: "function",
									function: {
										name: "remember_creator_fact",
										arguments: JSON.stringify({ content: "小助手记得《夜航》每周五更新" }),
									},
								},
								{
									id: "call-1",
									type: "function",
									function: {
										name: "remember_creator_fact",
										arguments: JSON.stringify({ content: "Nova 每周五更新《夜航》" }),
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
			persona: { name: "NOVA", addressSelf: "小助手" },
			creatorContext: {
				creatorName: "Nova Studio",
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
			{ action: "add", content: "Nova 每周五更新《夜航》" },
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
		const secondCall = oai.create.mock.calls[1]?.[0] as {
			messages: Array<{ role: string; content: string; tool_call_id?: string }>;
		};
		expect(secondCall.messages.find((m) => m.tool_call_id === "persona-leak")?.content).toContain(
			"客观事实",
		);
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
			creatorContext: { prompt: "关注她的配乐细节", memories: [] },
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
		expect(secondSystem).toMatch(/【输出语言】[\s\S]*【该创作者补充提示词】/);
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

	it("includes post scene guidance before dynamicPrompt so user prompt can override", () => {
		const gen = new CommentaryGenerator({
			serviceCtx: fakeServiceCtx(),
			config: { ...aiConfig(), dynamicPrompt: "CUSTOM_DYNAMIC_PROMPT" },
			nouns: testNouns,
		});
		const sys = gen.getSystemPrompt({ scene: "post" });
		const guidanceIdx = sys.indexOf("【作品点评体裁】");
		const userIdx = sys.indexOf("CUSTOM_DYNAMIC_PROMPT");
		expect(guidanceIdx).toBeGreaterThan(-1);
		expect(userIdx).toBeGreaterThan(guidanceIdx);
		expect(sys).toContain("60–120 字");
	});

	it("includes liveSummary scene guidance before liveSummaryPrompt", () => {
		const gen = new CommentaryGenerator({
			serviceCtx: fakeServiceCtx(),
			config: { ...aiConfig(), liveSummaryPrompt: "CUSTOM_LIVE_PROMPT" },
			nouns: testNouns,
		});
		const sys = gen.getSystemPrompt({ scene: "liveSummary" });
		const guidanceIdx = sys.indexOf("【直播总结体裁】");
		const userIdx = sys.indexOf("CUSTOM_LIVE_PROMPT");
		expect(guidanceIdx).toBeGreaterThan(-1);
		expect(userIdx).toBeGreaterThan(guidanceIdx);
		expect(sys).toContain("100–160 字");
	});

	it("injects creator prompt & memories read-only in liveSummary without recentComments or memory tools", async () => {
		const gen = new CommentaryGenerator({
			serviceCtx: fakeServiceCtx(),
			config: aiConfig(),
			nouns: testNouns,
		});

		await gen.comment("直播结束了", "liveSummary", undefined, {
			creatorContext: {
				prompt: "只叫对方大飞",
				memories: [{ id: "m1", content: "常驻栏目：星布谷地", source: "manual" }],
				recentComments: [
					{
						postSummary: "近期动态",
						comment: "近期点评不应注入直播总结",
						createdAt: "2026-12-09T00:00:00Z",
					},
				],
			},
			onCreatorMemoryOp: async () => ({ ok: true, message: "saved" }),
		});

		const call = oai.create.mock.calls[0]?.[0] as {
			messages: Array<{ role: string; content: string }>;
			tools?: unknown[];
		};
		const system = call.messages.find((m) => m.role === "system")?.content ?? "";
		expect(call.tools).toBeUndefined();
		expect(system).toContain("【该创作者补充提示词】\n只叫对方大飞");
		expect(system).toContain("常驻栏目：星布谷地");
		expect(system).not.toContain("近期点评参考");
		expect(system).not.toContain("近期点评不应注入直播总结");
		expect(system).not.toContain("【边点评边维护创作者长期记忆】");
		expect(system).not.toContain("(暂无)");
	});

	it("formatPostCommentInput formats explicit creator, body, repost, and image guidance", () => {
		const out = formatPostCommentInput({
			creatorName: "籽岷",
			postNoun: "作品",
			isVideo: true,
			title: "逆风翻盘",
			body: "正文内容",
			imageCount: 2,
		});
		expect(out).toContain("【当前创作者】籽岷");
		expect(out).toContain("【作品类型】视频作品");
		expect(out).toContain("【标题】逆风翻盘");
		expect(out).toContain("【正文】\n正文内容");
		expect(out).toContain("【配图】共附带 2 张图片");
	});

	it("formatLiveSummaryInput formats metadata, peaks, SC highlights without amounts, and top words", () => {
		const out = formatLiveSummaryInput({
			creatorName: "兔月眠子",
			title: "深夜杂谈",
			category: "虚拟主播",
			duration: "2小时",
			fanClubName: "小趴兔",
			followersDelta: 45,
			senderCount: 320,
			viewerChatCount: 2100,
			topWords: [["逆风", 30]],
			topSenders: [["甲", 20]],
			peaks: [
				{
					offsetMinutes: 42,
					multiplier: 3.2,
					messageCount: 150,
					topWords: ["逆风", "翻盘"],
					sampleMessages: ["太帅了"],
				},
			],
			superchatCount: 2,
			superchatHighlights: [{ viewer: "老板", text: "加油" }],
			membershipCount: 3,
			membershipsByTier: { 舰长: 3 },
		});
		expect(out).toContain("主播：兔月眠子");
		expect(out).toContain("标题：深夜杂谈");
		expect(out).toContain("开播 00:42（弹幕飙升 3.2x，150 条）");
		expect(out).toContain("老板：加油");
		expect(out).toContain("新增会员 3 人（舰长×3）");
	});
});
