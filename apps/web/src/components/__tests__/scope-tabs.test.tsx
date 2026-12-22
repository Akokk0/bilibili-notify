// @vitest-environment jsdom

/**
 * ScopeTabs —— 同一条 tab 条上,「全局」TabButton 与 per-UP 复合 tab 的**选中态
 * 必须说同一句话**(TAB_ACTIVE_LANGUAGE:粉实心块 + on-solid 字)。
 *
 * 收编前 per-UP 自配「白卡 + 粉描边 + shadow-bn-card」,与紧挨着的「全局」实心块
 * 并排摆着两种选中态 —— 2026-08-30 审计点名的「另一条账」。per-UP 做不成
 * TabButton(结构上是「主钮 + 移除钮」的复合体),所以靠共用导出的语汇常量钉齐。
 */

import { TAB_ACTIVE_LANGUAGE, TAB_IDLE_LANGUAGE } from "@bilibili-notify/ui";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { i18n } from "../../i18n";
import { makeSource } from "../../pages/rules/__tests__/fixtures";
import { subscriptionPlatformOf } from "../../pages/subscriptions/subscription-source";
import { makeEmptySubscription, type Subscription } from "../../types/domain";
import { ScopeTabs } from "../scope-tabs";

beforeEach(() => {
	i18n.set({ locale: "zh-CN", voice: "plain" });
});
afterEach(cleanup);

function makeSub(uid: string, name: string): Subscription {
	return {
		...makeEmptySubscription({ sourceKey: "bilibili", externalId: uid }),
		cachedProfile: {
			name,
			followers: 0,
			refreshedAt: "1970-01-01T00:00:00.000Z",
		},
	};
}

const SUB = makeSub("111", "UP甲");

it.each([
	[
		"ja",
		"ご主人様、すべての購読を追加済みですよ。",
		"ご主人様、ここではすべての購読の既定値を設定しますよ。",
		"。個別に有効にしていない項目は、全体設定を引き継ぎますよ。",
	],
	[
		"zh-TW",
		"主人，所有訂閱都已新增，沒有遺漏囉。",
		"主人，這裡設定的是全部訂閱的預設值喔。",
		"；未啟用個別設定的項目，仍會沿用全域設定喔。",
	],
] as const)(
	"%s maid scope guidance preserves subscription tabs and does not edit the scope",
	(locale, empty, global, inherited) => {
		const onChange = vi.fn(),
			onAdd = vi.fn(),
			onRemove = vi.fn();
		const tabs = (scope: string) => (
			<ScopeTabs
				scope={scope}
				onChange={onChange}
				tabSubs={[SUB]}
				availableSubs={[]}
				onAddSub={onAdd}
				onRemoveSub={onRemove}
				overridesCountFor={() => 2}
				platformOf={(identity) => subscriptionPlatformOf(identity, undefined)}
			/>
		);
		const view = render(tabs(SUB.id));
		const selected = perUpTab();
		act(() => i18n.set({ locale, voice: "maid" }));
		expect(screen.getByText(inherited, { exact: false })).toBeTruthy();
		expect(perUpTab()).toBe(selected);
		expect(selected.getAttribute("data-bn")).toBe("tab tab-active");
		view.rerender(tabs("__global"));
		expect(screen.getByText(global)).toBeTruthy();
		act(() => i18n.set({ locale: "zh-CN", voice: "plain" }));
		fireEvent.click(screen.getByTitle("从订阅列表添加个性化配置"));
		act(() => i18n.set({ locale, voice: "maid" }));
		expect(screen.getByText(empty)).toBeTruthy();
		expect(onChange).not.toHaveBeenCalled();
		expect(onAdd).not.toHaveBeenCalled();
		expect(onRemove).not.toHaveBeenCalled();
	},
);

function renderTabs(scope: string) {
	return render(
		<ScopeTabs
			platformOf={(identity) => subscriptionPlatformOf(identity, undefined)}
			scope={scope}
			onChange={vi.fn()}
			tabSubs={[SUB]}
			availableSubs={[]}
			onAddSub={vi.fn()}
			onRemoveSub={vi.fn()}
			overridesCountFor={() => 2}
		/>,
	);
}

/** 语汇常量的每个词都得在这颗元素身上。 */
function expectSpeaks(el: Element, language: string) {
	const cls = (el as HTMLElement).className.split(/\s+/);
	for (const word of language.split(/\s+/)) {
		expect([word, cls.includes(word)]).toEqual([word, true]);
	}
}

const perUpTab = () => {
	const el = screen.getByText("UP甲").closest('[data-bn^="tab"]');
	if (!el) throw new Error("没找到 per-UP tab");
	return el;
};

describe("ScopeTabs 的两种 tab 说同一句选中语汇", () => {
	it("per-UP 选中 = TAB_ACTIVE_LANGUAGE,旧的白卡方言一个词都不许剩", () => {
		renderTabs(SUB.id);
		const tab = perUpTab();
		expect(tab.getAttribute("data-bn")).toBe("tab tab-active");
		expectSpeaks(tab, TAB_ACTIVE_LANGUAGE);
		for (const old of ["bg-bn-surface", "border-bn-pink/25", "shadow-bn-card", "text-bn-pink"]) {
			expect((tab as HTMLElement).className).not.toContain(old);
		}
	});

	it("per-UP 闲置 = TAB_IDLE_LANGUAGE,与 TabButton 的闲置一字不差", () => {
		renderTabs("__global");
		const tab = perUpTab();
		expect(tab.getAttribute("data-bn")).toBe("tab");
		expectSpeaks(tab, TAB_IDLE_LANGUAGE);
	});

	it("「全局」TabButton 选中时说的也是同一句 —— 语汇只有一处定义", () => {
		renderTabs("__global");
		const globalBtn = screen.getByText("全局 / 全部订阅").closest("button");
		if (!globalBtn) throw new Error("没找到全局 tab");
		expectSpeaks(globalBtn, TAB_ACTIVE_LANGUAGE);
	});

	it("选中 tab 里的移除 × 走 scrim 档(实心粉底上 tertiary 灰读不出来),闲置回常规档", () => {
		const { unmount } = renderTabs(SUB.id);
		const closeActive = screen.getByLabelText(/移除 UP甲/);
		// scrim 档刻意不挂 btn(皮肤的按钮实底会盖掉纱,见 IconButton 那段),字走 on-solid。
		expect(closeActive.getAttribute("data-bn")).toBe(null);
		expect(closeActive.className).toContain("text-bn-on-solid");
		unmount();
		renderTabs("__global");
		const closeIdle = screen.getByLabelText(/移除 UP甲/);
		expect(closeIdle.getAttribute("data-bn")).toBe("btn btn-icon");
	});
});

/**
 * 「是谁」那一行读订阅的身份(来源 + 来源那头的 id):B 站只写那串 uid;拓展订阅写「平台名 · 外部 id」,
 * 平台名由调用方按来源键(拓展 id)去取,取不到就写来源键本身。
 */
describe("ScopeTabs 的「是谁」那一行", () => {
	const EXT: Subscription = {
		...makeEmptySubscription({ sourceKey: "douyin", externalId: "sec-2" }),
		cachedProfile: { name: "抖音乙", followers: 0, refreshedAt: "t" },
	};

	function renderWith(
		scope: string,
		platformLabelOf?: (extensionId: string) => string | undefined,
	) {
		const label = platformLabelOf?.("douyin");
		return render(
			<ScopeTabs
				scope={scope}
				onChange={vi.fn()}
				tabSubs={[SUB, EXT]}
				availableSubs={[SUB, EXT]}
				onAddSub={vi.fn()}
				onRemoveSub={vi.fn()}
				overridesCountFor={() => 0}
				platformOf={(identity) =>
					subscriptionPlatformOf(identity, [
						makeSource(),
						...(label
							? [
									makeSource({
										key: "douyin",
										descriptor: { label, supportedFeatures: ["post"] },
									}),
								]
							: []),
					])
				}
			/>,
		);
	}

	it("右侧提示使用来源的身份叫法", () => {
		renderWith(SUB.id);
		expect(screen.getByText("UID 111", { selector: "b" })).toBeTruthy();
	});

	it("右侧提示:拓展写「平台名 · 外部 id」;平台名取不到 → 写拓展 id", () => {
		const { unmount } = renderWith(EXT.id, (extensionId) =>
			extensionId === "douyin" ? "抖音" : undefined,
		);
		expect(screen.getByText("抖音 · sec-2", { selector: "b" })).toBeTruthy();
		unmount();
		renderWith(EXT.id, () => undefined);
		expect(screen.getByText("douyin · sec-2", { selector: "b" })).toBeTruthy();
	});

	it("「添加 UP」下拉:B 站「UID xxx」,拓展「平台名 · 外部 id」", () => {
		renderWith("__global", () => "抖音");
		fireEvent.click(screen.getByTitle("从订阅列表添加个性化配置"));
		expect(screen.getByText("UID 111")).toBeTruthy();
		expect(screen.getByText("抖音 · sec-2")).toBeTruthy();
	});

	it("拓展带有 displayId 且声明 displayIdNoun 时，右侧提示与下拉均优先展示「抖音号 xxx」", () => {
		const extWithHandle: Subscription = {
			...makeEmptySubscription({ sourceKey: "douyin", externalId: "sec-2" }),
			cachedProfile: { name: "陈泽", followers: 0, refreshedAt: "t", displayId: "chenze_42" },
		};
		const renderDouyin = (scope: string, subToUse: Subscription) =>
			render(
				<ScopeTabs
					scope={scope}
					onChange={vi.fn()}
					tabSubs={[SUB, subToUse]}
					availableSubs={[SUB, subToUse]}
					onAddSub={vi.fn()}
					onRemoveSub={vi.fn()}
					overridesCountFor={() => 0}
					platformOf={(identity) =>
						subscriptionPlatformOf(identity, [
							makeSource(),
							makeSource({
								key: "douyin",
								descriptor: {
									label: "抖音",
									externalIdNoun: "作者 ID",
									displayIdNoun: "抖音号",
									supportedFeatures: ["post"],
								},
							}),
						])
					}
				/>,
			);

		const { unmount } = renderDouyin(extWithHandle.id, extWithHandle);
		expect(screen.getByText("抖音号 chenze_42", { selector: "b" })).toBeTruthy();
		unmount();

		const view = renderDouyin("__global", extWithHandle);
		fireEvent.click(screen.getByTitle("从订阅列表添加个性化配置"));
		expect(screen.getByText("抖音号 chenze_42")).toBeTruthy();
		view.unmount();

		renderDouyin(EXT.id, EXT);
		expect(screen.getByText("作者 ID sec-2", { selector: "b" })).toBeTruthy();
	});
});

it("scope labels translate while keeping the selected subscription and open add menu", () => {
	const candidate = makeSub("222", "UP乙");
	const onAdd = vi.fn();
	const onChange = vi.fn();
	const onRemove = vi.fn();
	render(
		<ScopeTabs
			scope={SUB.id}
			onChange={onChange}
			tabSubs={[SUB]}
			availableSubs={[candidate]}
			onAddSub={onAdd}
			onRemoveSub={onRemove}
			overridesCountFor={() => 2}
			platformOf={(identity) => subscriptionPlatformOf(identity, undefined)}
		/>,
	);
	const selected = perUpTab();
	fireEvent.click(screen.getByRole("button", { name: "添加订阅" }));
	const option = screen.getByRole("button", { name: /UP乙/ });
	for (const [locale, global, add, remove] of [
		["en", "Global / All subscriptions", "Add subscription", "Remove custom settings for UP甲"],
		["ja", "全体 / すべての購読", "購読を追加", "UP甲 の個別設定を削除"],
		["zh-TW", "全域／全部訂閱", "新增訂閱", "移除 UP甲 的個別設定"],
	] as const) {
		act(() => i18n.set({ locale, voice: "plain" }));
		expect(screen.getByText(global)).toBeTruthy();
		expect(screen.getByRole("button", { name: add })).toBeTruthy();
		expect(screen.getByLabelText(remove)).toBeTruthy();
		expect(perUpTab()).toBe(selected);
		expect(selected.getAttribute("data-bn")).toBe("tab tab-active");
		expect(screen.getByRole("button", { name: /UP乙/ })).toBe(option);
		expect(onAdd).not.toHaveBeenCalled();
		expect(onChange).not.toHaveBeenCalled();
		expect(onRemove).not.toHaveBeenCalled();
	}
	fireEvent.click(option);
	expect(onAdd).toHaveBeenCalledExactlyOnceWith(candidate.id);
});

it("supports group tabs, add-group menu section, and group scope hint", () => {
	const onAddGroup = vi.fn();
	const onRemoveGroup = vi.fn();
	const group = {
		id: "group:g1",
		name: "楚河",
		subtitle: "涉及 2 个账号",
		color: "#fb7299",
		overridesCount: 1,
	};
	const view = render(
		<ScopeTabs
			scope="__global"
			onChange={vi.fn()}
			tabSubs={[]}
			availableSubs={[]}
			tabGroups={[]}
			availableGroups={[group]}
			onAddSub={vi.fn()}
			onRemoveSub={vi.fn()}
			onAddGroup={onAddGroup}
			onRemoveGroup={onRemoveGroup}
			overridesCountFor={() => 0}
			platformOf={(identity) => subscriptionPlatformOf(identity, undefined)}
		/>,
	);
	fireEvent.click(screen.getByRole("button", { name: "添加订阅" }));
	expect(screen.getByText("聚合订阅")).toBeTruthy();
	fireEvent.click(screen.getByRole("button", { name: /楚河/ }));
	expect(onAddGroup).toHaveBeenCalledExactlyOnceWith("group:g1");

	view.rerender(
		<ScopeTabs
			scope="group:g1"
			onChange={vi.fn()}
			tabSubs={[]}
			availableSubs={[]}
			tabGroups={[group]}
			availableGroups={[]}
			onAddSub={vi.fn()}
			onRemoveSub={vi.fn()}
			onAddGroup={onAddGroup}
			onRemoveGroup={onRemoveGroup}
			overridesCountFor={() => 0}
			platformOf={(identity) => subscriptionPlatformOf(identity, undefined)}
		/>,
	);
	expect(
		screen.getByText("仅作用于聚合「楚河」，未开启的项跟随全局，成员自己的设置优先。"),
	).toBeTruthy();
	fireEvent.click(screen.getByLabelText("移除 楚河 的个性化配置"));
	expect(onRemoveGroup).toHaveBeenCalledExactlyOnceWith("group:g1");
});
