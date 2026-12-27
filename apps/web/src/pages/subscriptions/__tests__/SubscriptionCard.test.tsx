// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { i18n } from "../../../i18n";
import {
	DEFAULT_FEATURE_FLAGS,
	FEATURE_KEYS,
	makeEmptySubscription,
	type Subscription,
} from "../../../types/domain";
import { type SubscriptionPlatform, subscriptionPlatformOf } from "../subscription-source";
import {
	SUBSCRIPTION_CARD_MIN_HEIGHT,
	SubscriptionCard,
	type SubscriptionCardProps,
} from "../SubscriptionCard";

/**
 * 卡片的菜单触发接线:桌面右键(onContextMenu,阻止浏览器原生菜单)、触屏长按,都
 * 转成 onRequestMenu(坐标),由父层据此在该坐标弹 SubscriptionCardMenu。
 */
beforeEach(() => i18n.set({ locale: "zh-CN", voice: "plain" }));
afterEach(cleanup);

function props(overrides: Partial<SubscriptionCardProps> = {}): SubscriptionCardProps {
	return {
		sub: makeEmptySubscription({ sourceKey: "bilibili", externalId: "100" }),
		selected: false,
		onClick: vi.fn(),
		onToggleSelect: vi.fn(),
		onToggleEnabled: vi.fn(),
		togglePending: false,
		onRequestMenu: vi.fn(),
		platform: subscriptionPlatformOf({ sourceKey: "bilibili" }, [
			{
				key: "bilibili",
				status: "running",
				descriptor: { label: "B 站", externalIdNoun: "UID", supportedFeatures: FEATURE_KEYS },
			},
		]),
		...overrides,
	};
}

it("只选一种资料变更时直接显示名称，多项合并显示数量并保留具体项目", () => {
	const settings = props();
	settings.sub.overrides.features = { profileBio: true };
	const view = render(<SubscriptionCard {...settings} />);
	expect(view.getByText("签名变更")).toBeTruthy();
	const sub = { ...settings.sub, overrides: { features: { profileBio: true, liveCover: true } } };
	view.rerender(<SubscriptionCard {...settings} sub={sub} />);
	expect(view.getByText("资料变更提醒 · 2")).toBeTruthy();
	expect(view.getByTitle("签名变更 · 直播封面变更")).toBeTruthy();
	expect(view.queryByText("签名变更")).toBeNull();
});

it("选中、来源暂停与手动停用可叠加，恢复后保留原订阅卡挂点", () => {
	const base = props();
	const active = { ...base, sub: { ...base.sub, enabled: true } };
	const view = render(<SubscriptionCard {...active} />);
	const hooks = () =>
		view.container
			.querySelector('[data-bn~="subscription-card"]')
			?.getAttribute("data-bn")
			?.split(" ");
	expect(hooks()).toEqual(["subscription-card"]);
	view.rerender(
		<SubscriptionCard {...active} selected platform={{ ...base.platform, absent: true }} />,
	);
	expect(hooks()).toEqual(["subscription-card", "subscription-selected", "subscription-paused"]);
	view.rerender(<SubscriptionCard {...active} selected sub={{ ...base.sub, enabled: false }} />);
	expect(hooks()).toEqual(["subscription-card", "subscription-selected", "subscription-disabled"]);
	view.rerender(<SubscriptionCard {...active} />);
	expect(hooks()).toEqual(["subscription-card"]);
});

it.each([
	[
		"ja",
		"ご主人様、Original source 原文は稼働していませんよ。",
		"ご主人様、Original source 原文はインストールされていませんよ。",
	],
	[
		"zh-TW",
		"主人，Original source 原文來源還沒執行喔。",
		"主人，Original source 原文來源還沒安裝喔。",
	],
] as const)(
	"%s maid source status keeps the creator and never toggles the subscription",
	(locale, stopped, absent) => {
		const sub = {
			...makeEmptySubscription({ sourceKey: "original", externalId: "0012" }),
			cachedProfile: {
				name: "Original creator 原文",
				followers: 0,
				refreshedAt: "2026-11-01T00:00:00Z",
			},
		};
		const platform = subscriptionPlatformOf(sub.identity, [
			{
				key: "original",
				status: "disabled",
				descriptor: {
					label: "Original source 原文",
					externalIdNoun: "Original ID",
					supportedFeatures: [],
				},
			},
		]);
		const base = props({ sub, platform });
		const view = render(<SubscriptionCard {...base} />);
		act(() => i18n.set({ locale, voice: "maid" }));
		expect(view.getByText(stopped)).toBeTruthy();
		expect(view.getByText("Original creator 原文")).toBeTruthy();
		expect(view.getAllByText("Original ID 0012").length).toBeGreaterThan(0);
		view.rerender(<SubscriptionCard {...base} platform={{ ...platform, absent: true }} />);
		expect(view.getByText(absent)).toBeTruthy();
		expect(base.onToggleEnabled).not.toHaveBeenCalled();
		expect(base.onClick).not.toHaveBeenCalled();
		expect(base.onToggleSelect).not.toHaveBeenCalled();
	},
);

describe("SubscriptionCard 描述符身份", () => {
	it("显示独立账号及完整提示，资料没有账号时回落到原身份", () => {
		const identity = { sourceKey: "example", externalId: "opaque-stable-id" };
		const sub = {
			...makeEmptySubscription(identity),
			cachedProfile: { name: "测试作者", displayId: "public_42", refreshedAt: "t" },
		};
		const platform = subscriptionPlatformOf(identity, [
			{
				key: "example",
				status: "running",
				descriptor: {
					label: "来源",
					externalIdNoun: "作者 ID",
					displayIdNoun: "账号",
					supportedFeatures: [],
				},
			},
		]);
		const base = props({ sub, platform });
		const view = render(<SubscriptionCard {...base} />);
		expect(view.getByTitle("账号 public_42").textContent).toBe("账号 public_42");
		expect(view.queryByText("·", { exact: true })).toBeNull();
		expect(view.getByText("测试作者")).toBeTruthy();
		view.rerender(
			<SubscriptionCard
				{...base}
				sub={{ ...sub, cachedProfile: { ...sub.cachedProfile, displayId: undefined } }}
			/>,
		);
		expect(view.getByText("作者 ID opaque-stable-id")).toBeTruthy();
	});
	it("feature labels follow the locale while source-provided post nouns keep their original wording", () => {
		const sub = makeEmptySubscription({ sourceKey: "original", externalId: "0012" });
		sub.overrides.features = {
			post: true,
			liveStart: true,
			liveStreaming: true,
			liveEnd: true,
			membership: true,
			superchat: true,
			viewerChat: true,
			viewerEnter: true,
		};
		const platform = subscriptionPlatformOf(sub.identity, [
			{
				key: "original",
				status: "running",
				descriptor: { label: "Original source", supportedFeatures: [...FEATURE_KEYS] },
			},
		]);
		const view = render(<SubscriptionCard {...props({ sub, platform })} />);
		for (const [locale, labels] of [
			[
				"en",
				[
					"Content",
					"Live start",
					"Live",
					"Live end",
					"SC",
					"Membership",
					"Special viewer messages",
					"Special viewer joins",
				],
			],
			[
				"ja",
				[
					"投稿",
					"配信開始",
					"配信中",
					"配信終了",
					"SC",
					"メンバーシップ",
					"特別ユーザーのコメント",
					"特別ユーザーの入室",
				],
			],
			["zh-TW", ["作品", "開播", "直播中", "下播", "SC", "會員", "特別關注彈幕", "進入直播間"]],
		] as const) {
			act(() => i18n.set({ locale, voice: "plain" }));
			view.rerender(<SubscriptionCard {...props({ sub, platform })} />);
			for (const label of labels) expect(view.getByText(label, { exact: true })).toBeTruthy();
			view.rerender(
				<SubscriptionCard
					{...props({ sub, platform: { ...platform, postNoun: "Original post noun" } })}
				/>,
			);
			expect(view.getByText("Original post noun", { exact: true })).toBeTruthy();
			expect(view.queryByText(labels[0], { exact: true })).toBeNull();
		}
	});

	it("card status and selection translate without replacing source labels, names, IDs or zero followers", () => {
		const sub = {
			...makeEmptySubscription({ sourceKey: "original", externalId: "0012" }),
			cachedProfile: {
				name: "Original creator",
				followers: 0,
				refreshedAt: "2026-11-01T00:00:00Z",
			},
		};
		const platform = subscriptionPlatformOf(sub.identity, [
			{
				key: "original",
				status: "disabled",
				descriptor: {
					label: "Original source",
					externalIdNoun: "Original ID",
					supportedFeatures: [],
				},
			},
		]);
		const view = render(<SubscriptionCard {...props({ sub, platform })} />);
		for (const [locale, words] of [
			[
				"en",
				{
					select: "Select",
					selected: "Selected",
					zero: "Followers: 0",
					unknown: "Follower count not refreshed",
					paused: "Original source is not running",
					absent: "Original source is not installed",
					empty: "No push features configured",
					updated: /^Updated /,
				},
			],
			[
				"ja",
				{
					select: "選択",
					selected: "選択済み",
					zero: "フォロワー 0",
					unknown: "フォロワー数は未更新です",
					paused: "Original sourceは稼働していません",
					absent: "Original sourceはインストールされていません",
					empty: "通知機能が設定されていません",
					updated: /^更新：/,
				},
			],
			[
				"zh-TW",
				{
					select: "選取",
					selected: "已選取",
					zero: "追蹤人數：0",
					unknown: "追蹤人數尚未更新",
					paused: "Original source未執行",
					absent: "Original source未安裝",
					empty: "尚未設定推送功能",
					updated: /^更新於 /,
				},
			],
		] as const) {
			act(() => i18n.set({ locale, voice: "plain" }));
			view.rerender(<SubscriptionCard {...props({ sub, platform })} />);
			expect(view.getByRole("button", { name: words.select })).toBeTruthy();
			expect(view.getByText(words.zero)).toBeTruthy();
			expect(view.getByText(words.paused)).toBeTruthy();
			expect(view.getByText(words.empty)).toBeTruthy();
			expect(view.getByText(words.updated)).toBeTruthy();
			expect(view.getByText("Original creator")).toBeTruthy();
			expect(view.getAllByText("Original ID 0012").length).toBeGreaterThan(0);
			view.rerender(
				<SubscriptionCard
					{...props({
						sub: {
							...sub,
							cachedProfile: { name: "Original creator", refreshedAt: "2026-11-01T00:00:00Z" },
						},
						platform: { ...platform, absent: true },
						selected: true,
					})}
				/>,
			);
			expect(view.getByRole("button", { name: words.selected })).toBeTruthy();
			expect(view.getByText(words.unknown)).toBeTruthy();
			expect(view.getByText(words.absent)).toBeTruthy();
		}
	});

	it("非B来源显示声明身份标签并保留外部ID原文", () => {
		const sub = makeEmptySubscription({ sourceKey: "library", externalId: "0012" });
		const platform = subscriptionPlatformOf(sub.identity, [
			{
				key: "library",
				status: "running",
				descriptor: { label: "Library", externalIdNoun: "Account", supportedFeatures: [] },
			},
		]);
		const { getAllByText } = render(<SubscriptionCard {...props({ sub, platform })} />);
		expect(getAllByText("Account 0012").length).toBeGreaterThanOrEqual(1);
	});
});

describe("SubscriptionCard 菜单触发", () => {
	it.each(["Enter", " "])("opens details when the card itself receives %s", (key) => {
		const onClick = vi.fn();
		const view = render(<SubscriptionCard {...props({ onClick })} />);
		const card = view.getByRole("button", { name: /UID 100/ });
		expect(fireEvent.keyDown(card, { key })).toBe(false);
		expect(onClick).toHaveBeenCalledTimes(1);
	});

	it.each(["Enter", " "])(
		"leaves %s activation to the focused inner control without opening details",
		(key) => {
			const onClick = vi.fn();
			const onToggleSelect = vi.fn();
			const onToggleEnabled = vi.fn();
			const view = render(
				<SubscriptionCard {...props({ onClick, onToggleSelect, onToggleEnabled })} />,
			);
			const select = view.getByRole("button", { name: "选择" });
			expect(fireEvent.keyDown(select, { key })).toBe(true);
			expect(onClick).not.toHaveBeenCalled();
			fireEvent.click(select);
			expect(onToggleSelect).toHaveBeenCalledTimes(1);
			expect(onClick).not.toHaveBeenCalled();
			const toggle = view.getByRole("button", { name: "" });
			expect(fireEvent.keyDown(toggle, { key })).toBe(true);
			expect(onClick).not.toHaveBeenCalled();
			fireEvent.click(toggle);
			expect(onToggleEnabled).toHaveBeenCalledWith(false);
			expect(onClick).not.toHaveBeenCalled();
		},
	);

	it("右键卡片 → onRequestMenu(带触发点坐标)", () => {
		const onRequestMenu = vi.fn();
		const { container } = render(<SubscriptionCard {...props({ onRequestMenu })} />);

		fireEvent.contextMenu(container.firstChild as Element, { clientX: 111, clientY: 222 });

		expect(onRequestMenu).toHaveBeenCalledWith({ x: 111, y: 222 });
	});

	it("长按卡片满 500ms → onRequestMenu(带触发点坐标)", () => {
		vi.useFakeTimers();
		try {
			const onRequestMenu = vi.fn();
			const { container } = render(<SubscriptionCard {...props({ onRequestMenu })} />);

			// jsdom 的 PointerEvent 不透传 clientX/clientY,手动构造事件注入坐标。
			fireEvent(
				container.firstChild as Element,
				Object.assign(new Event("pointerdown", { bubbles: true }), { clientX: 50, clientY: 60 }),
			);
			act(() => vi.advanceTimersByTime(500));

			expect(onRequestMenu).toHaveBeenCalledWith({ x: 50, y: 60 });
		} finally {
			vi.useRealTimers();
		}
	});
});

/**
 * 挂在订阅上的问题按上报的标记显示提示，正文取问题的 message。
 */
describe("SubscriptionCard 订阅上的问题", () => {
	const PROBLEM = {
		reporter: "douyin",
		about: { subscriptionId: "s" },
		code: "anything_at_all",
		message: "这位主播的直播间读不到",
		since: "2026-10-01T00:00:00.000Z",
	};

	it("拓展订阅带一条问题 → 出红字,正文是 message", () => {
		const sub = {
			...makeEmptySubscription({ sourceKey: "douyin", externalId: "MS4wLjAB-sec" }),
			problems: [PROBLEM],
		};
		const { getByText } = render(<SubscriptionCard {...props({ sub })} />);

		expect(getByText(/直播间读不到/).closest("[data-bn~='note-danger']")).not.toBeNull();
	});

	it("shows the warning between the subscription metadata and the update time", () => {
		const sub = {
			...makeEmptySubscription({ sourceKey: "douyin", externalId: "MS4wLjAB-sec" }),
			notes: "订阅备注",
			problems: [{ ...PROBLEM, warning: true }],
		};
		const { getByText } = render(<SubscriptionCard {...props({ sub })} />);

		const notice = getByText(PROBLEM.message);
		expect(notice.closest("[data-bn~='note-warn']")).not.toBeNull();
		expect(getByText("订阅备注").compareDocumentPosition(notice)).toBe(
			Node.DOCUMENT_POSITION_FOLLOWING,
		);
		expect(notice.compareDocumentPosition(getByText(/更新于/))).toBe(
			Node.DOCUMENT_POSITION_FOLLOWING,
		);
	});

	it("每条问题各出一个", () => {
		const sub = {
			...makeEmptySubscription({ sourceKey: "bilibili", externalId: "100" }),
			problems: [PROBLEM, { ...PROBLEM, code: "second", message: "第二件事" }],
		};
		const { getByText } = render(<SubscriptionCard {...props({ sub })} />);

		expect(getByText(/直播间读不到/)).toBeTruthy();
		expect(getByText(/第二件事/)).toBeTruthy();
	});

	it("关注失败(follow_failed)也走通用问题:出红字,正文是 message", () => {
		const sub = {
			...makeEmptySubscription({ sourceKey: "bilibili", externalId: "100" }),
			problems: [
				{
					...PROBLEM,
					reporter: "bilibili",
					code: "follow_failed",
					message: "未关注该 UP —— 收不到动态（对方已将你拉黑）",
				},
			],
		};
		const { getByText } = render(<SubscriptionCard {...props({ sub })} />);

		expect(getByText("未关注该 UP —— 收不到动态（对方已将你拉黑）")).toBeTruthy();
	});

	it("没有问题 → 不出", () => {
		const sub = makeEmptySubscription({ sourceKey: "douyin", externalId: "MS4wLjAB-sec" });
		const { queryByText } = render(<SubscriptionCard {...props({ sub })} />);

		expect(queryByText(/直播间读不到/)).toBeNull();
	});
});

/**
 * 卡片标签(ADR-0034):按登记表顺序显示全部已知标签;没挂标签就什么都不写。
 * 订阅上只记 id,所以显示名称不会因为标签改名而过期。
 */
const GAME = { id: "11111111-1111-4111-8111-111111111111", name: "游戏" };
const CHAT = { id: "22222222-2222-4222-8222-222222222222", name: "杂谈" };

describe("SubscriptionCard 标签角标", () => {
	it("shows all known tags in registry order without changing subscription tagIds", () => {
		const sub = {
			...makeEmptySubscription({ sourceKey: "bilibili", externalId: "100" }),
			tagIds: [CHAT.id, GAME.id],
		};
		const { getByRole } = render(<SubscriptionCard {...props({ sub, tags: [GAME, CHAT] })} />);
		expect(
			within(getByRole("list", { name: "订阅标签" }))
				.getAllByRole("listitem")
				.map((n) => n.textContent),
		).toEqual(["游戏", "杂谈"]);
		expect(sub.tagIds).toEqual([CHAT.id, GAME.id]);
	});

	it("没挂标签 → 什么都不写:没有「标签:」,更没有「默认」", () => {
		const { queryByText, container } = render(
			<SubscriptionCard {...props({ tags: [GAME, CHAT] })} />,
		);

		expect(queryByText(/标签：/)).toBeNull();
		expect(container.textContent).not.toContain("默认");
		// 旧文案不许残留。
		expect(container.textContent).not.toContain("分组");
	});

	it("没挂标签时「更新于」不带悬空的分隔点", () => {
		const { container } = render(<SubscriptionCard {...props({ tags: [GAME] })} />);

		expect(container.textContent).toContain("更新于");
		expect(container.textContent).not.toContain("· 更新于");
	});

	it("shows the update time below the subscription labels", () => {
		const sub = {
			...makeEmptySubscription({ sourceKey: "bilibili", externalId: "100" }),
			tagIds: [GAME.id],
		};
		const { getByText, getByRole } = render(
			<SubscriptionCard
				{...props({ sub, tags: [GAME], platform: { ...props().platform, postNoun: "作品" } })}
			/>,
		);

		const updated = getByText(/更新于/);
		expect(getByText("作品").compareDocumentPosition(updated)).toBe(
			Node.DOCUMENT_POSITION_FOLLOWING,
		);
		expect(getByRole("list", { name: "订阅标签" }).compareDocumentPosition(updated)).toBe(
			Node.DOCUMENT_POSITION_FOLLOWING,
		);
	});

	it("标签表没读到 / 表里查不到那个 id → 当没挂,什么都不写(两张表各自重取,一时对不上不许崩)", () => {
		const sub = {
			...makeEmptySubscription({ sourceKey: "bilibili", externalId: "100" }),
			tagIds: [GAME.id],
		};

		const noTable = render(<SubscriptionCard {...props({ sub })} />);
		expect(noTable.queryByText(/标签：/)).toBeNull();
		noTable.unmount();

		const stale = render(<SubscriptionCard {...props({ sub, tags: [CHAT] })} />);
		expect(stale.queryByText(/标签：/)).toBeNull();
	});
});

/**
 * grid 同一行的高度由**最高的那张卡**决定。UP 卡从前没有自己的最小高度,一直是
 * 末尾那张「添加 UP 主」卡(min-h-55)在替整行撑着 —— 于是一切到标签筛选(添加卡
 * 按设计不出现),整排 UP 卡当场矮 21px。真机实测 220 → 199(2026-08-21 主人指出)。
 */
describe("SubscriptionCard 的高度不靠邻居撑着", () => {
	it("根节点自带最小高度,且与「添加 UP 主」卡是同一个常量", () => {
		const { container } = render(<SubscriptionCard {...props()} />);
		expect((container.firstElementChild as HTMLElement).className).toContain(
			SUBSCRIPTION_CARD_MIN_HEIGHT,
		);
	});
});

/**
 * 拓展订阅(ADR-0019 决策 9)那一行:没有 uid —— 不出「UID …」、不出「未关注」(关注是 B 站
 * 的事);名字按「资料缓存 → 主人起的名字 → 外部 id」取,总得认得出是哪一个。
 */
function makeExtSub(over: Partial<Subscription> = {}): Subscription {
	return {
		...makeEmptySubscription({ sourceKey: "douyin", externalId: "MS4wLjAB-sec" }),
		...over,
	};
}

describe("SubscriptionCard × 拓展订阅", () => {
	it("没有 uid 那一行,名字回落到外部 id", () => {
		const { queryByText, getAllByText } = render(
			<SubscriptionCard
				{...props({
					sub: makeExtSub(),
					platform: subscriptionPlatformOf({ sourceKey: "douyin" }, undefined),
				})}
			/>,
		);
		expect(queryByText(/UID/)).toBeNull();
		expect(getAllByText("douyin · MS4wLjAB-sec").length).toBeGreaterThan(0);
	});

	it("有资料缓存用资料缓存里的名字", () => {
		const cached = makeExtSub({
			cachedProfile: { name: "资料里的名字", followers: 1, refreshedAt: "t" },
		});
		const { getAllByText } = render(<SubscriptionCard {...props({ sub: cached })} />);
		expect(getAllByText("资料里的名字").length).toBeGreaterThan(0);
	});
});

/**
 * 拓展订阅那张卡的平台(ADR-0019 决策 5 / 10 / 41):徽章说是哪个平台的;特性胶囊只列那个源报得
 * 出的,「动态」按平台的叫法走;拓展没在场时整张置灰、写明「××拓展没在跑」。
 */
const DOUYIN: SubscriptionPlatform = {
	label: "抖音",
	shortLabel: "抖音",
	color: "#161823",
	postNoun: "作品",
	features: ["post", "liveStart"],
	supportedExtras: [],
	status: "running",
	showBadge: true,
	absent: false,
};

describe("SubscriptionCard × 订阅源的平台", () => {
	it("平台徽章 + 只列这个源报得出的特性,「动态」叫「作品」", () => {
		// 连 B 站独有的 SC 也显式开着 —— 照样不许露面,那是一个永远不会响的开关。
		const sub = makeExtSub({ overrides: { features: { superchat: true } } });
		sub.cachedProfile = { name: "抖音创作者", refreshedAt: "t" };
		const { getByText, getByRole, queryByText } = render(
			<SubscriptionCard {...props({ sub, platform: DOUYIN })} />,
		);
		expect(
			getByRole("img", { name: "抖音" }).compareDocumentPosition(getByText("抖音创作者")) &
				Node.DOCUMENT_POSITION_FOLLOWING,
		).not.toBe(0);
		expect(getByText("作品")).toBeTruthy();
		expect(getByText("开播")).toBeTruthy();
		expect(queryByText("动态")).toBeNull();
		expect(queryByText("下播")).toBeNull();
		expect(queryByText("SC")).toBeNull();
	});

	it("拓展不在场 → 置灰并写明「抖音来源未安装」", () => {
		const { getByText, container } = render(
			<SubscriptionCard {...props({ sub: makeExtSub(), platform: { ...DOUYIN, absent: true } })} />,
		);
		expect(getByText("抖音来源未安装")).toBeTruthy();
		expect((container.firstElementChild as HTMLElement).className).toContain("grayscale");
	});

	it("拓展列表没回来(absent 不知道)→ 不下结论", () => {
		const { queryByText, container } = render(
			<SubscriptionCard
				{...props({ sub: makeExtSub(), platform: { ...DOUYIN, absent: undefined } })}
			/>,
		);
		expect(queryByText(/拓展没在跑/)).toBeNull();
		expect((container.firstElementChild as HTMLElement).className).not.toContain("grayscale");
	});

	it("没给平台 → 也不列 B 站独有的特性", () => {
		const sub = makeExtSub({ overrides: { features: { membership: true } } });
		const { queryByText } = render(
			<SubscriptionCard
				{...props({ sub, platform: subscriptionPlatformOf(sub.identity, undefined) })}
			/>,
		);
		expect(queryByText("动态")).toBeNull();
		expect(queryByText("上舰")).toBeNull();
	});
});

/** B 站订阅的身份行:「UID xxx」读的是订阅的身份(外部 id 就是 uid)。 */
describe("SubscriptionCard × B 站订阅的身份行", () => {
	it("写「UID xxx」", () => {
		const sub = {
			...makeEmptySubscription({ sourceKey: "bilibili", externalId: "100" }),
			cachedProfile: { name: "UP甲", followers: 1, refreshedAt: "t" },
		};
		const { getByText } = render(<SubscriptionCard {...props({ sub })} />);
		expect(getByText("UID 100")).toBeTruthy();
	});
});

/**
 * 订阅功能开关的胶囊。⑬d 起周期「正在直播」是自己的特性(`liveStreaming`),开着时卡片上多一枚「直播中」。
 * 基线是真正的全局特性(调用方给),缺省才是出厂值 —— 全局「周期开」的订阅卡片上也要看得到。
 */
describe("SubscriptionCard 特性胶囊 · 直播中", () => {
	it("出厂关着 → 没有「直播中」胶囊;订阅自己打开 → 有", () => {
		const base = makeEmptySubscription({ sourceKey: "bilibili", externalId: "100" });
		expect(render(<SubscriptionCard {...props({ sub: base })} />).queryByText("直播中")).toBeNull();
		cleanup();
		const on = { ...base, overrides: { features: { liveStreaming: true } } };
		expect(render(<SubscriptionCard {...props({ sub: on })} />).getByText("直播中")).toBeTruthy();
	});

	it("全局基线是开的 → 继承的订阅也有;订阅自己关了就没有", () => {
		const globalFeatures = { ...DEFAULT_FEATURE_FLAGS, liveStreaming: true };
		const base = makeEmptySubscription({ sourceKey: "bilibili", externalId: "100" });
		expect(
			render(<SubscriptionCard {...props({ sub: base, globalFeatures })} />).getByText("直播中"),
		).toBeTruthy();
		cleanup();
		const off = { ...base, overrides: { features: { liveStreaming: false } } };
		expect(
			render(<SubscriptionCard {...props({ sub: off, globalFeatures })} />).queryByText("直播中"),
		).toBeNull();
	});
});
