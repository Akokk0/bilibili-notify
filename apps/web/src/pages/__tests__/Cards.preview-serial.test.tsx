// @vitest-environment jsdom

/**
 * 回归测试 —— 全家福的五张卡不许一起打出去。
 *
 * 用户报告(0.5.1 升级后):卡片页四格里第一张出图正常,另外三张全是「渲染失败 ·
 * Failed to fetch」,而服务端日志一路「渲染完成」,没有任何错误。
 *
 * 根因不在渲染。服务端所有 puppeteer 渲染本来就串行(runtime/serial-gate.ts,治的是
 * 冷启动时 CDP 竞态把一张卡平铺成 2×2),而前端把四个预览请求**同时**发出去 —— 后三
 * 个只是挂在闸门口空等。最后一张要等前三张全渲完,Docker 里 chromium 还得冷启动,
 * 累计几十秒轻而易举,反向代理的读超时(nginx 默认 60s)一到就把连接切了。
 *
 * 所以排队要排在浏览器这边:轮到了才发请求,每条 HTTP 连接的存活时间就只剩自己那张
 * 卡的渲染时间。
 */

import { waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { GlobalSettings } from "../../types/globals";
import { makeDefaults, makeSource } from "../rules/__tests__/fixtures";
import { previewBodies, renderCards, setupCards } from "./cards-fixture";

vi.mock("../../services/api", () => ({
	api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), upload: vi.fn() },
	ApiError: class extends Error {},
	OFFLINE_STATUS: 0,
}));

import { api } from "../../services/api";

setupCards();

const GLOBALS = {
	logging: {},
	master: {},
	defaults: makeDefaults(),
} as unknown as GlobalSettings;

/** 卡住不 resolve 的预览请求 —— 用它观察「下一个有没有抢跑」。 */
function gate() {
	let open!: () => void;
	const opened = new Promise<void>((res) => {
		open = res;
	});
	return { opened, open };
}

beforeEach(() => {
	vi.mocked(api.get).mockImplementation((url: string) => {
		if (url.includes("/api/subscriptions")) return Promise.resolve([]);
		if (url.includes("/api/targets")) return Promise.resolve([]);
		if (url === "/api/sources") return Promise.resolve({ sources: [makeSource()] });
		return Promise.resolve({ core: GLOBALS });
	});
});

describe("全家福预览的请求节奏", () => {
	it("同一时刻只有一个预览请求在飞 —— 第一个没回来,第二个不发", async ({ onTestFinished }) => {
		const held = gate();
		onTestFinished(held.open);
		let active = 0;
		let peak = 0;
		vi.mocked(api.post).mockImplementation(async (url: string) => {
			if (url !== "/api/cards/preview") return {};
			active++;
			peak = Math.max(peak, active);
			await held.opened;
			active--;
			return { ok: true, dataUrl: "data:image/png;base64,xx" };
		});

		renderCards();

		// 第一张未返回时只能有一个请求。继续记录到整组都已发出，防止后面四张并发。
		await waitFor(() => expect(previewBodies()).toHaveLength(1), { timeout: 3000 });
		held.open();
		await waitFor(() => expect(previewBodies()).toHaveLength(5), { timeout: 3000 });
		expect(peak).toBe(1);
	});

	it("全部放行后五种卡片一个不落", async () => {
		vi.mocked(api.post).mockResolvedValue({ ok: true, dataUrl: "data:image/png;base64,xx" });

		renderCards();

		await waitFor(
			() => {
				const kinds = new Set(previewBodies().map(({ kind }) => kind));
				expect(kinds).toEqual(new Set(["live", "post", "superchat", "membership", "change"]));
			},
			{ timeout: 5000 },
		);
	});
});
