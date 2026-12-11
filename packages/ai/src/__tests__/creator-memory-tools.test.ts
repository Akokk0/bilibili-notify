import { ok } from "@bilibili-notify/internal";
import { describe, expect, it, vi } from "vite-plus/test";
import { executeCommentMemoryTool } from "../creator-memory-tools";

describe.each(["remember_creator_fact", "update_creator_memory"])("%s persona guard", (name) => {
	it.each([
		["persona name", "Nova", "NOVA 觉得这位创作者擅长配乐"],
		["self nickname", "  小助手  ", "小助手记得这位创作者每周更新"],
		["user nickname", "Boss", "bOSS 喜欢看这个系列"],
	])("rejects the %s without spending the operation budget", async (_, term, content) => {
		const executor = vi.fn(async () => ok({ message: "saved" }));
		const budget = { ops: 2 };

		const result = await executeCommentMemoryTool(name, { id: "m1", content }, executor, budget, {
			personaTerms: [term],
		});

		expect(result).toMatchObject({
			ok: false,
			code: "invalid",
			message: expect.stringContaining("客观事实"),
		});
		expect(executor).not.toHaveBeenCalled();
		expect(budget.ops).toBe(2);
	});

	it.each([
		[{ personaTerms: [" 我 ", "你", "  "] }, "她每周更新《我猜你不知道》"],
		[{ personaTerms: ["nova"], creatorName: "The NOVA Studio" }, "The Nova Studio 每周更新"],
	])("accepts objective content with guard %j", async (guard, content) => {
		const executor = vi.fn(async () => ok({ message: "saved" }));
		const budget = { ops: 0 };

		expect(
			await executeCommentMemoryTool(name, { id: "m1", content }, executor, budget, guard),
		).toEqual(ok({ text: "saved" }));
		expect(executor).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ content }));
		expect(budget.ops).toBe(1);
	});
});
