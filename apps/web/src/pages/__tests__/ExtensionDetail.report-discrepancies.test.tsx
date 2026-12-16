// @vitest-environment jsdom

/**
 * 拓展详情页的「上报出入」框(ADR-0019 决策 60):订阅源拓展报上来、BN 没照单全收的那几条 —— 丢了几格
 * 或整条拒了。**有问题才出现**;每行说清什么时候、哪条订阅、报的哪一种(作品按平台叫法)、丢了还是拒了、
 * 为什么。原因只写进日志的话,主人看见「卡片少了一张图」不会想到去日志里搜。
 */

import type {
	ExtensionEntryView,
	ReportDiscrepancyView,
	SourceEntry,
} from "@bilibili-notify/contract";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { createTestQueryClient } from "../../__tests__/test-query";
import { i18n } from "../../i18n";
import zhCN from "../../i18n/locales/zh-CN.json";
import { api } from "../../services/api";
import { makeEmptySubscription, type Subscription } from "../../types/domain";
import ExtensionDetail from "../ExtensionDetail";

// This scenario uses Chinese UI; it must not depend on untranslated fallbacks.
beforeEach(() => {
	i18n.set({ locale: "zh-CN", voice: "plain" });
});

const { FakeApiError, disk } = vi.hoisted(() => {
	class FakeApiError extends Error {}
	return {
		FakeApiError,
		disk: { subs: [] as unknown[], discrepancies: undefined as unknown[] | undefined },
	};
});

vi.mock("../../services/api", () => ({
	ApiError: FakeApiError,
	api: {
		get: vi.fn(async (url: string) => {
			if (url === "/api/subscriptions") return disk.subs;
			if (url.endsWith("/docs")) return {};
			if (url === "/api/ext") {
				const douyin: ExtensionEntryView = {
					id: "douyin",
					name: "抖音订阅",
					version: "0.1.0",
					apiVersion: 1,
					provides: ["subscription"],
					dir: "/data/extensions/douyin",
					enabled: true,
					state: "running",
					...(disk.discrepancies
						? { reportDiscrepancies: disk.discrepancies as ReportDiscrepancyView[] }
						: {}),
				};
				return { extensions: [douyin] };
			}
			// 作品那一类的叫法取来源表里的描述符。
			if (url === "/api/sources") {
				const douyin: SourceEntry = {
					status: "running",
					key: "douyin",
					descriptor: {
						label: "抖音",
						shortLabel: "抖音",
						color: "#161823",
						postNoun: "作品",
						supportedFeatures: ["post", "liveStart"],
					},
				};
				return { sources: [douyin] };
			}
			return {};
		}),
		patch: vi.fn(async () => ({})),
		delete: vi.fn(async () => ({ ok: true })),
	},
}));

function extSub(id: string, externalId: string, name?: string): Subscription {
	return {
		...makeEmptySubscription({ sourceKey: "douyin", externalId: externalId }),
		id,
		cachedProfile: name ? { name, refreshedAt: "2026-09-23T00:00:00.000Z" } : undefined,
	};
}

function renderDetail() {
	const qc = createTestQueryClient();
	render(
		<MemoryRouter initialEntries={["/extensions/douyin"]}>
			<QueryClientProvider client={qc}>
				<Routes>
					<Route path="/extensions/:id" element={<ExtensionDetail />} />
				</Routes>
			</QueryClientProvider>
		</MemoryRouter>,
	);
}

describe("拓展详情页:上报出入", () => {
	afterEach(() => {
		cleanup();
		vi.clearAllMocks();
		disk.subs = [];
		disk.discrepancies = undefined;
	});
	it.each([
		[
			"ja",
			"ご主人様、拡張機能の報告を受理できなかったり、内容を調整したりした履歴ですよ。直近20件だけを残し、BNを再起動すると消去しますね。",
		],
		[
			"zh-TW",
			"主人，這裡記錄拓展上報後被拒收或調整的內容，只保留最近 20 筆；重新啟動 BN 後就會清除喔。",
		],
	] as const)(
		"%s maid report-retention guidance preserves the report and does not clear it",
		async (locale, hint) => {
			disk.discrepancies = [
				{
					at: Date.now(),
					kind: "profile",
					externalId: "Original ID",
					subscriptionIds: [],
					outcome: "rejected",
					reasons: ["Original reason 原文 {at}"],
				},
			];
			renderDetail();
			const original = await screen.findByText("Original reason 原文 {at}");
			const row = original.closest("li");
			const reads = vi.mocked(api.get).mock.calls.length;
			for (const voice of ["maid", "plain"] as const) {
				act(() => i18n.set({ locale, voice }));
				if (voice === "maid") expect(screen.getByText(hint)).toBeTruthy();
				expect(screen.getByText("Original reason 原文 {at}")).toBe(original);
				expect(original.closest("li")).toBe(row);
				expect(screen.getByText("Original ID")).toBeTruthy();
				expect(vi.mocked(api.get).mock.calls.length).toBe(reads);
				expect(api.patch).not.toHaveBeenCalled();
				expect(api.delete).not.toHaveBeenCalled();
			}
		},
	);

	it.each([
		["zh-CN", "2026/11/2 17:04:05"],
		["en", "11/2/2026, 5:04:05 PM"],
		["ja", "2026/11/2 17:04:05"],
		["zh-TW", "2026/11/2 下午5:04:05"],
	] as const)("%s 上报时间悬停值跟随面板语言，原报告和条目不变", async (locale, expected) => {
		const at = new Date(2026, 10, 2, 17, 4, 5).getTime();
		disk.discrepancies = [
			{
				at,
				kind: "profile",
				externalId: "Original ID",
				subscriptionIds: [],
				outcome: "rejected",
				reasons: ["Original reason 原文 {at}"],
			},
		];
		renderDetail();
		const original = await screen.findByText("Original reason 原文 {at}");
		const row = original.closest("li");
		const time = row?.querySelector<HTMLElement>("[title]");
		for (const voice of ["plain", "maid"] as const) {
			act(() => i18n.set({ locale, voice }));
			expect(screen.getByText("Original reason 原文 {at}")).toBe(original);
			expect(original.closest("li")).toBe(row);
			expect(row?.querySelector("[title]")).toBe(time);
			expect(time?.title.replace(/\s+/g, " ")).toBe(expected);
			expect(screen.getByText("Original ID")).toBeTruthy();
		}
		expect(disk.discrepancies).toEqual([
			{
				at,
				kind: "profile",
				externalId: "Original ID",
				subscriptionIds: [],
				outcome: "rejected",
				reasons: ["Original reason 原文 {at}"],
			},
		]);
		expect(api.patch).not.toHaveBeenCalled();
		expect(api.delete).not.toHaveBeenCalled();
	});

	it("有问题:出一个框,每行说清哪条订阅、报的哪一种、丢了还是拒了、为什么", async () => {
		disk.subs = [extSub("s1", "sec-1", "某位 UP")];
		disk.discrepancies = [
			{
				at: Date.now() - 5 * 60_000,
				kind: "profile",
				externalId: "sec-stranger",
				subscriptionIds: [],
				outcome: "rejected",
				reasons: ["资料更新缺少名字"],
			},
			{
				at: Date.now() - 10 * 60_000,
				kind: "post",
				externalId: "sec-1",
				subscriptionIds: ["s1"],
				outcome: "dropped",
				reasons: [
					"images[0]:只收 png / jpeg / webp / gif(按文件头认),这张都不是",
					"stats.likes:不能是负的",
				],
			},
		];
		renderDetail();

		const box = await screen.findByRole("region", { name: "上报出入" });
		const rows = within(box).getAllByRole("listitem");
		expect(rows).toHaveLength(2);

		// 新的在前:没对上订阅的那条印外部 id。
		expect(within(rows[0] as HTMLElement).getByText("sec-stranger")).toBeTruthy();
		expect(within(rows[0] as HTMLElement).getByText("资料")).toBeTruthy();
		expect(within(rows[0] as HTMLElement).getByText("整条拒了")).toBeTruthy();
		expect(within(rows[0] as HTMLElement).getByText(/缺少名字/)).toBeTruthy();
		expect(within(rows[0] as HTMLElement).getByText("5 分钟前")).toBeTruthy();

		// 对上了订阅的印订阅的名字;作品按平台叫法(抖音叫「作品」);动了几格就列几句。药丸说「动了」不说
		// 「丢了」:截断(决策 59 的 09-24 🔗)也走这一种,丢了还是截了由每一句自己说。
		const second = rows[1] as HTMLElement;
		expect(await within(second).findByText("某位 UP")).toBeTruthy();
		expect(within(second).getByText("作品")).toBeTruthy();
		expect(within(second).getByText("动了 2 格")).toBeTruthy();
		expect(within(second).getByText(/images\[0\]/)).toBeTruthy();
		expect(within(second).getByText(/stats\.likes/)).toBeTruthy();
	});

	// 验红:去掉 `report-discrepancies.tsx` `kindLabel` 里 `live` 那一支(或字典里的键),这条红(药丸旁边没有「报的哪一种」)。
	it("第 3 版的 live 一条(开播 / 直播状态 / 下播不再分开记):标签取面板字典里的字", async () => {
		disk.subs = [extSub("s1", "sec-1", "某位 UP")];
		disk.discrepancies = [
			{
				at: Date.now() - 60_000,
				kind: "live",
				externalId: "sec-1",
				subscriptionIds: ["s1"],
				outcome: "rejected",
				reasons: ["清单 contributes.subscription.supportedFeatures 里没声明 liveEnd,BN 不收这一种"],
			},
		];
		renderDetail();

		const box = await screen.findByRole("region", { name: "上报出入" });
		const [row] = within(box).getAllByRole("listitem");
		expect(await within(row as HTMLElement).findByText("某位 UP")).toBeTruthy();
		expect(
			within(row as HTMLElement).getByText(
				(zhCN as Record<string, string>)["extension.reportDiscrepancies.kindLive"] as string,
			),
		).toBeTruthy();
		expect(within(row as HTMLElement).getByText("整条拒了")).toBeTruthy();
	});

	it("问题上报被拒:画「问题」标签;没有 externalId 就不印人", async () => {
		disk.discrepancies = [
			{
				at: Date.now() - 60_000,
				kind: "problem",
				subscriptionIds: [],
				outcome: "rejected",
				reasons: ["问题「Bad Code」被拒：code 不是 snake 风格"],
			},
		];
		renderDetail();

		const box = await screen.findByRole("region", { name: "上报出入" });
		const [row] = within(box).getAllByRole("listitem");
		expect(
			within(row as HTMLElement).getByText(
				(zhCN as Record<string, string>)["extension.reportDiscrepancies.kindProblem"] as string,
			),
		).toBeTruthy();
		expect(within(row as HTMLElement).getByText("整条拒了")).toBeTruthy();
		// 人那一格整格不画,不是画一个用来占位的空 span。
		expect((row as HTMLElement).querySelector(".text-bn-text-primary")).toBeNull();
	});

	it("report counts keep their own noun after locale changes and preserve the reported reason", async () => {
		disk.discrepancies = [
			{
				at: Date.now(),
				kind: "problem",
				subscriptionIds: [],
				outcome: "rejected",
				reasons: ["原始原因"],
			},
		];
		renderDetail();
		const box = await screen.findByRole("region", { name: "上报出入" });
		const reason = within(box).getByText("原始原因");
		for (const [locale, count] of [
			["en", "1 report"],
			["ja", "1件"],
			["zh-TW", "1 筆"],
		] as const) {
			await act(async () => {
				i18n.set({ locale, voice: "plain" });
			});
			expect(within(box).getByText(count)).toBeTruthy();
			expect(within(box).getByText("原始原因")).toBe(reason);
		}
	});

	it("report explanations translate without changing subscriptions, platform nouns or diagnostic reasons", async () => {
		disk.subs = [extSub("s1", "sec-1", "原始作者")];
		disk.discrepancies = [
			{
				at: Date.now(),
				kind: "problem",
				subscriptionIds: [],
				outcome: "rejected",
				reasons: ["problem 原文 / bad_code"],
			},
			{
				at: Date.now(),
				kind: "profile",
				externalId: "orphan-id",
				subscriptionIds: [],
				outcome: "rejected",
				reasons: ["profile 原文 / EINVAL"],
			},
			{
				at: Date.now(),
				kind: "live",
				subscriptionIds: ["s1"],
				outcome: "dropped",
				reasons: ["live 原文 A", "live 原文 B"],
			},
			{
				at: Date.now(),
				kind: "post",
				subscriptionIds: ["s1"],
				outcome: "dropped",
				reasons: ["post 原文 / images[0]"],
			},
		];
		renderDetail();
		await screen.findByRole("region", { name: "上报出入" });
		for (const [locale, title, subtitle, problem, profile, live, rejected, twoFields, oneField] of [
			[
				"en",
				"Report discrepancies",
				"Reports from this extension that BN did not accept as submitted (latest 20; cleared when BN restarts)",
				"Problem",
				"Profile",
				"Live",
				"Report rejected",
				"Fields adjusted: 2",
				"Fields adjusted: 1",
			],
			[
				"ja",
				"報告内容の調整・拒否",
				"この拡張機能の報告をBNがそのまま受理しなかった履歴です（直近20件。BNの再起動で消去）。",
				"問題",
				"プロフィール",
				"配信",
				"報告を拒否",
				"2項目を調整",
				"1項目を調整",
			],
			[
				"zh-TW",
				"回報差異",
				"此拓展送來、BN 未照單全收的回報（最近 20 筆，重新啟動 BN 後清除）",
				"問題",
				"資料",
				"直播",
				"整筆拒收",
				"調整 2 個欄位",
				"調整 1 個欄位",
			],
		] as const) {
			await act(async () => {
				i18n.set({ locale, voice: "plain" });
			});
			const box = screen.getByRole("region", { name: title });
			expect(within(box).getByText(subtitle)).toBeTruthy();
			const rows = within(box).getAllByRole("listitem");
			expect(rows).toHaveLength(4);
			const first = within(rows[0] as HTMLElement);
			expect(first.getByText(problem)).toBeTruthy();
			expect(first.getByText(rejected)).toBeTruthy();
			expect(first.getByText("problem 原文 / bad_code")).toBeTruthy();
			const second = within(rows[1] as HTMLElement);
			expect(second.getByText(profile)).toBeTruthy();
			expect(second.getByText("orphan-id")).toBeTruthy();
			expect(second.getByText("profile 原文 / EINVAL")).toBeTruthy();
			const third = within(rows[2] as HTMLElement);
			expect(third.getByText(live)).toBeTruthy();
			expect(third.getByText(twoFields)).toBeTruthy();
			expect(third.getByText("原始作者")).toBeTruthy();
			expect(third.getByText("live 原文 A")).toBeTruthy();
			expect(third.getByText("live 原文 B")).toBeTruthy();
			const fourth = within(rows[3] as HTMLElement);
			expect(fourth.getByText("作品")).toBeTruthy();
			expect(fourth.getByText(oneField)).toBeTruthy();
			expect(fourth.getByText("post 原文 / images[0]")).toBeTruthy();
		}
		expect(api.patch).not.toHaveBeenCalled();
		expect(api.delete).not.toHaveBeenCalled();
	});

	it("没有问题:不出这个框", async () => {
		renderDetail();
		await screen.findByRole("button", { name: "删除拓展" });
		expect(screen.queryByRole("region", { name: "上报出入" })).toBeNull();
		expect(screen.queryByText("上报出入")).toBeNull();
	});
});
