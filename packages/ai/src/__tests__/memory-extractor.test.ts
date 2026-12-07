import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { CommentaryGenerator } from "../commentary-generator";
import {
	buildMemoryExtractUserMessage,
	MEMORY_EXTRACT_SYSTEM_PROMPT,
	parseMemoryExtractResponse,
} from "../memory-extractor";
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
});

describe("parseMemoryExtractResponse", () => {
	it("parses raw JSON, fenced JSON, and JSON with brief surrounding text", () => {
		const raw = JSON.stringify({
			operations: [
				{ action: "add", content: "Weekly series runs every Friday night" },
				{ action: "update", id: "m1", content: "Updated series title to Night Cruise" },
				{ action: "delete", id: "m2" },
			],
		});
		expect(parseMemoryExtractResponse(raw)).toEqual([
			{ action: "add", content: "Weekly series runs every Friday night" },
			{ action: "update", id: "m1", content: "Updated series title to Night Cruise" },
			{ action: "delete", id: "m2" },
		]);

		const fenced = `Here is the result:\n\`\`\`json\n{"operations":[{"action":"add","content":"Streams on weekends"}]}\n\`\`\``;
		expect(parseMemoryExtractResponse(fenced)).toEqual([
			{ action: "add", content: "Streams on weekends" },
		]);
	});

	it("clips content to AI_MEMORY_ITEM_MAX_CHARS, drops invalid ops, caps at 3, and returns [] on garbage", () => {
		const tooLong = "x".repeat(350);
		const parsed = parseMemoryExtractResponse(
			JSON.stringify({
				operations: [
					{ action: "add", content: tooLong },
					{ action: "add", content: "   " },
					{ action: "update", id: "", content: "no id" },
					{ action: "delete", id: "" },
					{ action: "unknown", content: "bad" },
					{ action: "update", id: "m2", content: "Second valid op" },
					{ action: "delete", id: "m3" },
					{ action: "add", content: "Fourth op should be dropped" },
				],
			}),
		);
		expect(parsed).toEqual([
			{ action: "add", content: `${"x".repeat(299)}…` },
			{ action: "update", id: "m2", content: "Second valid op" },
			{ action: "delete", id: "m3" },
		]);

		expect(parseMemoryExtractResponse("")).toEqual([]);
		expect(parseMemoryExtractResponse("not json at all")).toEqual([]);
		expect(parseMemoryExtractResponse('{"operations": "bad"}')).toEqual([]);
	});
});

describe("buildMemoryExtractUserMessage", () => {
	it("includes creator name, capacity count, rolled-off entries to distill, and optional active 2-item window without locked markers", () => {
		const msg = buildMemoryExtractUserMessage({
			creatorName: "Tester",
			existingMemories: [
				{ id: "m1", content: "Uses nickname Tester" },
				{ id: "m2", content: "Produces Night Flight series" },
			],
			rolledOffComments: [
				{ postSummary: "Ep 7", comment: "c7", createdAt: "2026-12-01T10:00:00.000Z" },
				{ postSummary: "Ep 8", comment: "c8", createdAt: "2026-12-02T10:00:00.000Z" },
			],
			activeWindowComments: [
				{ postSummary: "Ep 10", comment: "c10", createdAt: "2026-12-04T10:00:00.000Z" },
				{ postSummary: "Ep 9", comment: "c9", createdAt: "2026-12-03T10:00:00.000Z" },
			],
		});
		expect(msg).toContain("Tester");
		expect(msg).toContain("Existing long-term memories (2/50):");
		expect(msg).toContain("[m1] Uses nickname Tester");
		expect(msg).toContain("[m2] Produces Night Flight series");
		expect(msg).not.toContain("[LOCKED]");
		expect(msg).toContain("Ep 7");
		expect(msg).toContain("Ep 8");
		expect(msg).toContain("Ep 9");
		expect(msg).toContain("Ep 10");
		expect(MEMORY_EXTRACT_SYSTEM_PROMPT).not.toContain("[LOCKED]");
		expect(MEMORY_EXTRACT_SYSTEM_PROMPT).toContain("50");
		expect(MEMORY_EXTRACT_SYSTEM_PROMPT).toContain("merge");
		expect(MEMORY_EXTRACT_SYSTEM_PROMPT).toContain("active");
	});

	it("surfaces approaching-capacity and at-capacity consolidation guidance at 40/50 and 50/50", () => {
		const makeMemories = (count: number) =>
			Array.from({ length: count }, (_, i) => ({ id: `m${i + 1}`, content: `Fact ${i + 1}` }));

		const nearLimit = buildMemoryExtractUserMessage({
			creatorName: "Tester",
			existingMemories: makeMemories(40),
			rolledOffComments: [
				{ postSummary: "Ep 1", comment: "c1", createdAt: "2026-12-01T10:00:00.000Z" },
			],
		});
		expect(nearLimit).toContain("Existing long-term memories (40/50):");
		expect(nearLimit).toContain("Approaching capacity 40/50");

		const atLimit = buildMemoryExtractUserMessage({
			creatorName: "Tester",
			existingMemories: makeMemories(50),
			rolledOffComments: [
				{ postSummary: "Ep 2", comment: "c2", createdAt: "2026-12-02T10:00:00.000Z" },
			],
		});
		expect(atLimit).toContain("Existing long-term memories (50/50):");
		expect(atLimit).toContain("At capacity 50/50");
	});
});

describe("CommentaryGenerator.extractCreatorMemory", () => {
	it("calls OpenAI with overridden/default model, thinking disabled, no temperature, and parses ops", async () => {
		oai.create.mockResolvedValueOnce({
			choices: [
				{
					message: {
						role: "assistant",
						content:
							'{"operations":[{"action":"add","content":"Night Flight is an ongoing series"}]}',
					},
				},
			],
			usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
		});

		const gen = new CommentaryGenerator({
			serviceCtx: fakeServiceCtx(),
			config: aiConfig({ provider: "deepseek", enableThinking: true, model: "deepseek-reasoner" }),
			nouns: testNouns,
		});

		const controller = new AbortController();
		const ops = await gen.extractCreatorMemory({
			creatorName: "Tester",
			existingMemories: [],
			rolledOffComments: [
				{
					postSummary: "Night Flight Ep 8",
					comment: "Great episode!",
					createdAt: "2026-12-01T10:00:00.000Z",
				},
			],
			model: "deepseek-chat",
			signal: controller.signal,
		});

		expect(ops).toEqual([{ action: "add", content: "Night Flight is an ongoing series" }]);
		expect(oai.create).toHaveBeenCalledTimes(1);
		const [payload, reqOpts] = oai.create.mock.calls[0] as [
			Record<string, unknown>,
			{ signal?: AbortSignal },
		];
		expect(payload.model).toBe("deepseek-chat");
		expect(payload.temperature).toBeUndefined();
		expect(payload.thinking).toEqual({ type: "disabled" });
		expect(reqOpts.signal).toBe(controller.signal);
		const messages = payload.messages as Array<{ role: string; content: string }>;
		expect(messages[0]?.content).toContain("【输出语言】");
	});
});
