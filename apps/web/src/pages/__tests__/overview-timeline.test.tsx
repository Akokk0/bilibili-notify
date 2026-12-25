// @vitest-environment jsdom
/**
 * 概览页「最近推送活动」的行是谁(ADR-0019 决策 73)。
 *
 * 行先认订阅、再认人(与历史页、服务端重推同一条规矩);名字依次取写入期快照 → 对到的订阅 → 身份:
 * B 站行「UID xxx」,拓展行「平台名 · 外部 id」—— 平台名照已装拓展的清单,拓展卸载了取不到就写拓展 id。
 */

import type { ExtensionEntryView, SourceEntry, SubscriptionGroup } from "@bilibili-notify/contract";
import { DEFAULT_ROAST_SCHEDULE } from "@bilibili-notify/internal/ai";
import { act, cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { i18n } from "../../i18n";
import type { HistoryEntryView } from "../../services/overview";
import { makeEmptySubscription, type Subscription } from "../../types/domain";
import { TimelinePanel } from "../Overview";
import { makeSource } from "../rules/__tests__/fixtures";

// This scenario uses Chinese UI; it must not depend on untranslated fallbacks.
beforeEach(() => {
	i18n.set({ locale: "zh-CN", voice: "plain" });
});

afterEach(cleanup);

it.each([
	["ja", "ご主人様、「送信先」で接続を設定して購読を追加すると、ここに通知の履歴を表示しますよ。"],
	["zh-TW", "主人，先到「推播目標」設定好通道，再新增訂閱，女僕就會把推播活動記在這裡喔。"],
] as const)("%s maid timeline empty guidance preserves its navigation links", (locale, hint) => {
	const view = renderPanel([]);
	const links = Array.from(view.container.querySelectorAll("a"), (link) =>
		link.getAttribute("href"),
	);
	act(() => i18n.set({ locale, voice: "maid" }));
	expect(screen.getByText(hint)).toBeTruthy();
	expect(
		Array.from(view.container.querySelectorAll("a"), (link) => link.getAttribute("href")),
	).toEqual(links);
});

function row(over: Partial<HistoryEntryView> = {}): HistoryEntryView {
	return {
		id: "h1",
		pushId: "p1",
		createdAt: new Date().toISOString(),
		feature: "post",
		status: "delivered",
		identity: { sourceKey: "bilibili", externalId: "u1" },
		subscriptionId: "s-gone",
		targetId: null,
		messages: [{ text: "一条推送", kind: "text", role: "main", ok: true }],
		...over,
	};
}

function extRow(over: Partial<HistoryEntryView> = {}): HistoryEntryView {
	return row({ identity: { sourceKey: "douyin", externalId: "sec-1" }, ...over });
}

/** 装着的抖音订阅源。 */
const DOUYIN: ExtensionEntryView = {
	id: "douyin",
	name: "抖音订阅",
	dir: "/data/extensions/douyin",
	enabled: true,
	state: "running",
	apiVersion: 1,
	provides: ["subscription"],
};

/** 来源表里抖音那一行:平台名照它(取自清单)。 */
const DOUYIN_SOURCE: SourceEntry = {
	status: "running",
	key: "douyin",
	descriptor: {
		label: "抖音",
		shortLabel: "抖",
		color: "#161823",
		icon: "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciLz4=",
		supportedFeatures: ["post", "liveStart", "liveStreaming", "liveEnd"],
	},
};

function renderPanel(
	entries: HistoryEntryView[],
	subs: Subscription[] = [],
	extensions?: readonly ExtensionEntryView[],
	groups?: ReadonlyMap<string, SubscriptionGroup>,
) {
	return render(
		<MemoryRouter initialEntries={["/"]}>
			<TimelinePanel
				entries={entries}
				subs={subs}
				targets={[]}
				groups={groups}
				sources={[
					makeSource(),
					...(extensions?.flatMap((one) => (one.id === DOUYIN.id ? [DOUYIN_SOURCE] : [])) ?? []),
				]}
				extensions={extensions}
			/>
		</MemoryRouter>,
	);
}

describe("最近推送活动 · 行是谁", () => {
	it("空白名字快照回退当前资料，合法名字保留原文", () => {
		const sub = {
			...makeEmptySubscription({ sourceKey: "douyin", externalId: "sec-1" }),
			cachedProfile: { name: "  当前名字  ", refreshedAt: "t" },
		};
		renderPanel([extRow({ nameSnapshot: " \t " })], [sub], [DOUYIN]);
		expect(screen.getByText("当前名字").textContent).toBe("  当前名字  ");
	});
	it("B 站行:没有快照、订阅也对不上 → 「UID xxx」(照旧)", () => {
		renderPanel([row()]);
		expect(screen.getByText("UID u1")).toBeTruthy();
	});

	it("拓展行:没有快照、订阅也对不上 → 「平台名 · 外部 id」", () => {
		renderPanel([extRow()], [], [DOUYIN]);
		expect(screen.getByText("抖音 · sec-1")).toBeTruthy();
		expect(screen.queryByText(/UID/)).toBeNull();
	});

	it("拓展卸载了(清单里没有它)→ 平台名写拓展 id", () => {
		renderPanel([extRow()], [], []);
		expect(screen.getByText("douyin · sec-1")).toBeTruthy();
	});

	it("拓展行有名字快照 → 写快照", () => {
		renderPanel([extRow({ nameSnapshot: "某抖音号" })], [], [DOUYIN]);
		expect(screen.getByText("某抖音号")).toBeTruthy();
		expect(screen.queryByText("抖音 · sec-1")).toBeNull();
	});

	it("拓展行的订阅删了、同一个人又加了一条 → 写现在那条的名字", () => {
		const readded: Subscription = {
			...makeEmptySubscription({ sourceKey: "douyin", externalId: "sec-1" }),
			cachedProfile: {
				name: "现在的抖音号",
				refreshedAt: "2026-09-24T00:00:00Z",
			},
		};
		renderPanel([extRow()], [readded], [DOUYIN]);
		expect(screen.getByText("现在的抖音号")).toBeTruthy();
	});

	it("拓展行的外部 id 恰好等于某个 B 站 uid → 不认成那位 B 站 UP", () => {
		const bili: Subscription = {
			...makeEmptySubscription({ sourceKey: "bilibili", externalId: "u1" }),
			cachedProfile: {
				name: "某B站UP",
				refreshedAt: "2026-09-24T00:00:00Z",
			},
		};
		renderPanel(
			[extRow({ identity: { sourceKey: "douyin", externalId: "u1" } })],
			[bili],
			[DOUYIN],
		);
		expect(screen.queryByText("某B站UP")).toBeNull();
		expect(screen.getByText("抖音 · u1")).toBeTruthy();
	});
});

/**
 * 平台徽章与其他面板读者共用投影：已知单来源且命中当前项时隐藏，否则显示。
 * 短名照描述符，来源缺失时用来源键，不因订阅被删除而丢失归属。
 */
describe("最近推送活动 · 平台徽章", () => {
	/**
	 * 行上各枚徽章的字。按 `data-bn="badge"` 取而不是 `getByText`:头像画的是名字的首字,
	 * 「抖音 · sec-1」的头像恰好也是一个「抖」,按字找会把头像当成徽章。
	 */
	function badgeTexts(container: HTMLElement): (string | null)[] {
		return [...container.querySelectorAll('[data-bn="badge"]')].map((b) => b.textContent);
	}

	it.each([
		{ name: "已知唯一来源命中B站行", sources: [makeSource()], key: "bilibili", badge: null },
		{ name: "已知唯一来源命中拓展行", sources: [DOUYIN_SOURCE], key: "douyin", badge: null },
		{ name: "来源表尚未知", sources: undefined, key: "douyin", badge: "douyin" },
		{ name: "来源表为空", sources: [], key: "douyin", badge: "douyin" },
		{ name: "唯一来源不含当前行", sources: [makeSource()], key: "douyin", badge: "douyin" },
	])("$name：仅隐藏确定多余的平台徽章", ({ sources, key, badge }) => {
		const { container } = render(
			<MemoryRouter>
				<TimelinePanel
					entries={[row({ identity: { sourceKey: key, externalId: "u1" } })]}
					subs={[]}
					targets={[]}
					sources={sources}
				/>
			</MemoryRouter>,
		);
		expect(badgeTexts(container)).toEqual(["作品", "已送达"]);
		if (badge === null) expect(screen.queryByRole("img", { name: key })).toBeNull();
		else expect(screen.getByRole("img", { name: badge })).toBeTruthy();
	});

	it("快照名字旁展示来源图标，完整平台名用于读屏与提示", () => {
		const { container } = renderPanel([extRow({ nameSnapshot: "某抖音号" })], [], [DOUYIN]);
		const platformIcon = screen.getByRole("img", { name: "抖音" });
		expect(platformIcon.getAttribute("title")).toBe("抖音");
		expect(platformIcon.querySelector("img")?.getAttribute("src")).toBe(
			DOUYIN_SOURCE.descriptor.icon,
		);
		expect(badgeTexts(container)).not.toContain("抖");
		expect(screen.getByText("某抖音号")).toBeTruthy();
	});

	it("名字是身份兜底的拓展行也带徽章", () => {
		const { container } = renderPanel([extRow()], [], [DOUYIN]);
		expect(screen.getByRole("img", { name: "抖音" })).toBeTruthy();
		expect(badgeTexts(container)).not.toContain("抖");
		expect(screen.getByText("抖音 · sec-1")).toBeTruthy();
	});

	it("拓展卸载后使用图形兜底，完整平台键仍可读屏", () => {
		const { container } = renderPanel([extRow({ nameSnapshot: "某抖音号" })], [], []);
		expect(screen.getByRole("img", { name: "douyin" }).querySelector("svg")).not.toBeNull();
		expect(badgeTexts(container)).not.toContain("douyin");
	});

	it("多来源时 B 站行也按描述符画徽章", () => {
		const { container } = renderPanel([row({ nameSnapshot: "某UP" })], [], [DOUYIN]);
		expect(screen.getByRole("img", { name: "B 站" })).toBeTruthy();
		expect(badgeTexts(container)).toEqual(["作品", "已送达"]);
	});
});

describe("最近推送活动 · 左列时间", () => {
	const agoIso = (ms: number) => new Date(Date.now() - ms).toISOString();

	it("写「N 分钟前」(数字和单位之间带空格);解析不了的时刻写「—」", () => {
		renderPanel([
			row({ id: "h1", createdAt: agoIso(59 * 60_000 + 5_000) }),
			row({ id: "h2", createdAt: agoIso(3 * 3_600_000 + 5_000) }),
			row({ id: "h3", createdAt: agoIso(10_000) }),
			row({ id: "h4", createdAt: "不是时刻" }),
		]);
		expect(screen.getByText("59 分钟前")).toBeTruthy();
		expect(screen.getByText("3 小时前")).toBeTruthy();
		expect(screen.getByText("刚刚")).toBeTruthy();
		expect(screen.getByText("—")).toBeTruthy();
	});

	it("左列不换行,竖线的横位置跟着左列宽度走(宽 N → 线在 N+4)", () => {
		// 带空格的「59 分钟前」比不带空格时更宽,窄槽里会折行;所以这一列不许换行。
		// 竖线 `left-M` 要压在圆点那一列的起点上:列宽 N + 行间距 gap-3(3) + 容器 pl-1(1) = N + 4。
		// 单测里没有布局,只能钉这条换算 —— 改了一边忘了另一边,线就偏出圆点。
		const { container } = renderPanel([row({ createdAt: agoIso(59 * 60_000 + 5_000) })]);
		const col = screen.getByText("59 分钟前");
		expect(col.className).toContain("whitespace-nowrap");
		const width = Number(/(?:^|\s)w-(\d+)(?:\s|$)/.exec(col.className)?.[1]);
		const rail = container.querySelector(".absolute.w-0\\.5");
		const left = Number(/(?:^|\s)left-(\d+)(?:\s|$)/.exec(rail?.className ?? "")?.[1]);
		expect(Number.isFinite(width)).toBe(true);
		expect(left).toBe(width + 4);
	});
});

/**
 * 被静音 / 免扰挡下的行不算推送:首页这一栏说的是「发出去的推送」,不列它(历史页照列)。
 */
describe("最近推送活动 · 不列被挡下的行", () => {
	const silenced = (id: string, name: string) =>
		row({
			id,
			status: "silenced",
			targetId: "22222222-2222-4222-8222-222222222222",
			nameSnapshot: name,
			messages: [{ text: "被挡的", kind: "text", role: "main", isSilenced: true }],
		});

	it("混在一起:只列发出去过的", () => {
		renderPanel([
			silenced("s1", "静音甲"),
			row({ id: "d1", nameSnapshot: "发出去的" }),
			silenced("s2", "静音乙"),
		]);
		expect(screen.getByText("发出去的")).toBeTruthy();
		expect(screen.queryByText("静音甲")).toBeNull();
		expect(screen.queryByText("静音乙")).toBeNull();
		expect(screen.queryByText("已静音")).toBeNull();
	});

	it("被挡的行不占那六个位子:前面全是被挡的,后面发出去的照样列得出来", () => {
		renderPanel([
			...Array.from({ length: 8 }, (_, i) => silenced(`s${i}`, `静音${i}`)),
			row({ id: "d1", nameSnapshot: "第九条" }),
		]);
		expect(screen.getByText("第九条")).toBeTruthy();
	});

	it("全是被挡的 → 空态", () => {
		renderPanel([silenced("s1", "静音甲")]);
		expect(screen.getByText("还没有推送活动")).toBeTruthy();
	});

	// 被过滤的作品留的那一行同理:它压根不是推送。它的目标那一格也空着,但不当无目标行列出来。
	it("被过滤的行也不列、不占位子", () => {
		const filtered = (id: string, name: string) =>
			row({
				id,
				status: "filtered",
				filteredBy: "blocked-keyword",
				targetId: null,
				nameSnapshot: name,
				messages: [{ text: "摘要", kind: "text", role: "main" }],
			});
		renderPanel([
			...Array.from({ length: 8 }, (_, i) => filtered(`f${i}`, `过滤${i}`)),
			row({ id: "d1", nameSnapshot: "第九条" }),
		]);
		expect(screen.getByText("第九条")).toBeTruthy();
		expect(screen.queryByText("过滤0")).toBeNull();
		expect(screen.queryByText("已过滤")).toBeNull();
	});
});

describe("最近推送活动 · 聚合订阅", () => {
	it("成员当前在聚合内时显示当前聚合名（包括加入前没有 groupSnapshot 的记录）", () => {
		const member: Subscription = {
			...makeEmptySubscription({ sourceKey: "bilibili", externalId: "u1" }),
			id: "s1",
			subscriptionGroupId: "g1",
			cachedProfile: { name: "成员A", refreshedAt: "t" },
		};
		const group: SubscriptionGroup = {
			id: "g1",
			name: "当前聚合名",
			avatarSubscriptionId: "s1",
			enabled: true,
			tagIds: [],
			overrides: {},
			roastSchedule: structuredClone(DEFAULT_ROAST_SCHEDULE),
		};
		renderPanel(
			[row({ subscriptionId: "s1", nameSnapshot: "旧成员名" })],
			[member],
			undefined,
			new Map([[group.id, group]]),
		);
		expect(screen.getByText("当前聚合名")).toBeTruthy();
		expect(screen.queryByText("旧成员名")).toBeNull();
	});

	it("聚合解散或成员删除后回退到 groupSnapshot", () => {
		renderPanel([
			row({
				subscriptionId: "s-deleted",
				nameSnapshot: "旧成员名",
				groupSnapshot: {
					subscriptionGroupId: "g-old",
					name: "快照聚合名",
				},
			}),
		]);
		expect(screen.getByText("快照聚合名")).toBeTruthy();
		expect(screen.queryByText("旧成员名")).toBeNull();
	});
});
