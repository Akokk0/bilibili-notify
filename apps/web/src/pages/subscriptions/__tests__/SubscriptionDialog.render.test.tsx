// @vitest-environment jsdom

/**
 * SubscriptionDialog 渲染回归:QQ 官方群聊 / 频道支持 @全体；私聊没有全体成员，不能启用。
 */

import type { ConnectionCapabilitiesMap } from "@bilibili-notify/contract";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { i18n } from "../../../i18n";
import {
	DEFAULT_FEATURE_FLAGS,
	FEATURE_KEYS,
	type Connection,
	makeEmptySubscription,
	type PushTarget,
	type Subscription,
} from "../../../types/domain";
import { makeSource } from "../../rules/__tests__/fixtures";
import { subscriptionPlatformOf } from "../subscription-source";
import { SubscriptionDialog, inferCustomSet, setMemberMode } from "../SubscriptionDialog";

const UNSUPPORTED_NOTE = /QQ 官方.*@全体.*发送时会自动跳过/;

const noop = () => {};

function targetFor(platform: string): PushTarget {
	const base = {
		id: `${platform}-1`,
		name: `${platform} 目标`,
		connectionId: "a-1",
		enabled: true,
	};
	if (platform === "onebot") return { ...base, kind: "session", scope: "group", address: "" };
	if (platform === "qq-official") return { ...base, kind: "session", scope: "group", address: "" };
	return { ...base, kind: "endpoint" };
}

/**
 * routing 仅含 dynamic → 该 target「routing 不完整」= 自定义模式,矩阵直接展开(无需
 * 点击),dynamic 行下方挂出 per-target「+ @全体」开关。per-UP 的 atAllPost=true 让
 * 「若平台支持则默认会 @全体」。
 */
function customSubFor(targetId: string): Subscription {
	const sub = makeEmptySubscription({ sourceKey: "bilibili", externalId: "100" });
	sub.routing.post = [targetId];
	sub.overrides = { features: { extras: { atAllPost: true } } };
	return sub;
}

/** 照真适配器的回答:QQ 官方、OneBot 和 webhook 均支持 @全体。 */
function capabilitiesFor(_platform: string): ConnectionCapabilitiesMap {
	const unknown = { state: "unknown" } as const;
	const atAll = { state: "supported", checkedAt: "2026-10-26T00:00:00.000Z" } as const;
	return { "a-1": { atAll, inbound: unknown, nativeShare: unknown } };
}

function renderDialog(platform: string, scope?: "group" | "private", sub?: Subscription) {
	// 平台只在连接上:目标自己不带,按 platform 造目标,再造一条同平台的连接挂着它。
	const original = targetFor(platform);
	const target = original.kind === "session" && scope ? { ...original, scope } : original;
	const onSave = vi.fn();
	render(
		<SubscriptionDialog
			platform={subscriptionPlatformOf({ sourceKey: "bilibili" }, [makeSource()])}
			sub={sub ?? customSubFor(target.id)}
			targets={[target]}
			connections={[
				{
					id: target.connectionId,
					adapterKey: platform,
					platform,
					enabled: true,
				} as Connection,
			]}
			capabilities={capabilitiesFor(platform)}
			onClose={noop}
			onSave={onSave}
			onDelete={noop}
			saving={false}
		/>,
	);
	return { onSave };
}

beforeEach(() => i18n.set({ locale: "zh-CN", voice: "plain" }));
afterEach(cleanup);

it("定制目标全选保存后仍是定制，切回跟随才清掉标记", () => {
	const target = targetFor("onebot");
	const sub = customSubFor(target.id);
	const custom = setMemberMode(sub, target.id, true, DEFAULT_FEATURE_FLAGS);
	for (const key of FEATURE_KEYS) custom.routing[key] = [target.id];
	const saved = JSON.parse(JSON.stringify(custom));
	expect(inferCustomSet(saved, [target]).has(target.id)).toBe(true);
	const follow = setMemberMode(saved, target.id, false, DEFAULT_FEATURE_FLAGS);
	expect(inferCustomSet(follow, [target]).size).toBe(0);
});

it("旧版保存的关停项目不会在编辑其他提醒时一起开启", async () => {
	const sub = customSubFor("onebot-1");
	sub.routing.liveCover = ["onebot-1"];
	sub.overrides.features = { liveCover: false };
	const { onSave } = renderDialog("onebot", "private", sub);
	const toggle = (label: string) => screen.getByRole("button", { name: label + " · onebot 目标" });
	fireEvent.click(toggle("资料变更提醒"));
	fireEvent.click(toggle("个人资料"));
	await act(async () => fireEvent.click(screen.getByRole("button", { name: "保存配置" })));
	const saved = onSave.mock.calls[0]?.[0] as Subscription;
	expect(saved.independentTargets).toEqual(["onebot-1"]);
	expect(saved.routing.liveCover).toEqual([]);
	expect(saved.routing.profileAvatar).toEqual(["onebot-1"]);
});

it("自定义目标仅收头像变更，暂停并重开后仍可单独恢复，不影响订阅默认选择", async () => {
	const sub = makeEmptySubscription({ sourceKey: "bilibili", externalId: "100" });
	sub.independentTargets = ["onebot-1"];
	sub.routing.profileAvatar = ["onebot-1"];
	sub.overrides.features = { profileName: true, profileAvatar: true };
	const { onSave } = renderDialog("onebot", "group", sub);
	const toggle = (label: string) => screen.getByRole("button", { name: `${label} · onebot 目标` });
	fireEvent.click(toggle("资料变更提醒"));
	fireEvent.click(toggle("个人资料"));
	expect(toggle("资料变更提醒").textContent).toContain("0/7");
	await act(async () => fireEvent.click(screen.getByRole("button", { name: "保存配置" })));
	const paused = onSave.mock.calls[0]?.[0] as Subscription;
	expect(paused.routing.profileAvatar).toEqual([]);
	expect(paused.overrides).toEqual(sub.overrides);
	cleanup();
	const reopened = renderDialog("onebot", "group", JSON.parse(JSON.stringify(paused)));
	fireEvent.click(toggle("资料变更提醒"));
	fireEvent.click(toggle("个人资料"));
	expect(toggle("资料变更提醒").textContent).toContain("1/7");
	await act(async () => fireEvent.click(screen.getByRole("button", { name: "保存配置" })));
	expect(reopened.onSave.mock.calls[0]?.[0]).toEqual(sub);
});

it("逐项关闭自定义目标的最后一个提醒，重开仍保留目标，开启直播间资料会全选", async () => {
	const sub = makeEmptySubscription({ sourceKey: "bilibili", externalId: "100" });
	sub.independentTargets = ["onebot-1"];
	sub.routing.liveArea = ["onebot-1"];
	const { onSave } = renderDialog("onebot", "group", sub);
	const toggle = (label: string) => screen.getByRole("button", { name: `${label} · onebot 目标` });
	fireEvent.click(toggle("资料变更提醒"));
	fireEvent.click(toggle("直播间资料 · 分区"));
	await act(async () => fireEvent.click(screen.getByRole("button", { name: "保存配置" })));
	const saved = onSave.mock.calls[0]?.[0] as Subscription;
	expect(saved.routing).toEqual({ ...sub.routing, liveArea: [] });
	cleanup();
	const reopened = renderDialog("onebot", "group", JSON.parse(JSON.stringify(saved)));
	expect(toggle("资料变更提醒").textContent).toContain("0/7");
	fireEvent.click(toggle("资料变更提醒"));
	fireEvent.click(toggle("直播间资料"));
	await act(async () => fireEvent.click(screen.getByRole("button", { name: "保存配置" })));
	expect(reopened.onSave.mock.calls[0]?.[0]).toEqual({
		...sub,
		routing: { ...sub.routing, liveTitle: ["onebot-1"], liveCover: ["onebot-1"] },
	});
});

it("自定义目标的直播间资料独立选择，不修改订阅项或其他路由", async () => {
	const { onSave } = renderDialog("onebot");
	const panel = screen.getByRole("button", { name: "资料变更提醒 · onebot 目标" });
	fireEvent.click(panel);
	expect(screen.getByRole("button", { name: "资料变更提醒" }).getAttribute("aria-expanded")).toBe(
		"false",
	);
	const area = screen.getByRole("button", { name: "直播间资料 · 分区 · onebot 目标" });
	expect(area.hasAttribute("disabled")).toBe(true);
	fireEvent.click(screen.getByRole("button", { name: "直播间资料 · onebot 目标" }));
	expect(area.hasAttribute("disabled")).toBe(false);
	fireEvent.click(area);
	await act(async () => fireEvent.click(screen.getByRole("button", { name: "保存配置" })));
	const saved = onSave.mock.calls[0]?.[0];
	expect(saved.independentTargets).toEqual(["onebot-1"]);
	expect(saved.routing).toMatchObject({
		post: ["onebot-1"],
		liveTitle: ["onebot-1"],
		liveArea: [],
		liveCover: ["onebot-1"],
	});
	expect(saved.overrides.features).toEqual({ extras: { atAllPost: true } });
});

it.each([
	["ja", "ご主人様、削除された送信先への参照が残っています。参照を選ぶと外せますよ。"],
	["zh-TW", "主人，下列目標已刪除，但還留有參照，點選就能移除參照喔。"],
] as const)(
	"%s maid routing guidance keeps selected and retired targets without saving",
	(locale, stale) => {
		const sub = customSubFor("target-a");
		sub.routing.post.push("retired-target");
		const target = { ...targetFor("onebot"), id: "target-a", name: "Original target 原文" };
		const onSave = vi.fn(),
			onDelete = vi.fn(),
			onClose = vi.fn();
		render(
			<SubscriptionDialog
				sub={sub}
				platform={subscriptionPlatformOf(sub.identity, [makeSource()])}
				targets={[target]}
				connections={[]}
				onClose={onClose}
				onSave={onSave}
				onDelete={onDelete}
				saving={false}
			/>,
		);
		const retired = screen.getByRole("button", { name: "retired- ×" });
		for (const voice of ["maid", "plain"] as const) {
			act(() => i18n.set({ locale, voice }));
			if (voice === "maid") expect(screen.getByText(stale)).toBeTruthy();
			expect(screen.getByText("Original target 原文")).toBeTruthy();
			expect(screen.getByRole("button", { name: "retired- ×" })).toBe(retired);
			expect(onSave).not.toHaveBeenCalled();
			expect(onDelete).not.toHaveBeenCalled();
			expect(onClose).not.toHaveBeenCalled();
		}
	},
);

it("target selection and stale-reference guidance translate without changing names or deleting subscriptions", () => {
	const sub = makeEmptySubscription({ sourceKey: "bilibili", externalId: "0012" });
	sub.routing.post = ["retired-target"];
	const targetA = { ...targetFor("onebot"), id: "target-a", name: "Original target A" };
	const targetB = { ...targetFor("onebot"), id: "target-b", name: "Original target B" };
	const onSave = vi.fn();
	const onDelete = vi.fn();
	render(
		<SubscriptionDialog
			sub={sub}
			platform={subscriptionPlatformOf(sub.identity, [makeSource()])}
			targets={[targetA, targetB]}
			connections={[
				{ id: "a-1", adapterKey: "onebot", platform: "onebot", enabled: true } as Connection,
			]}
			onClose={noop}
			onSave={onSave}
			onDelete={onDelete}
			saving={false}
		/>,
	);
	for (const [locale, words] of [
		[
			"en",
			{
				unassigned:
					"No targets are assigned to this subscription. Use Add push target below to choose one.",
				add: "Add push target · 2 remaining",
				stale: "Stale references",
				explanation:
					"These targets have been deleted, but routing still references them. Select a reference to remove it.",
				warning:
					"No push target is selected. Saving will leave this subscription with nowhere to send messages.",
			},
		],
		[
			"ja",
			{
				unassigned:
					"この購読には送信先が設定されていません。下の「送信先を追加」から選択してください。",
				add: "送信先を追加・残り2件",
				stale: "無効な参照",
				explanation:
					"削除された送信先への参照がルーティングに残っています。参照を選択すると削除できます。",
				warning:
					"送信先が選択されていません。このまま保存すると、この購読の通知はどこにも送信されません。",
			},
		],
		[
			"zh-TW",
			{
				unassigned: "此訂閱尚未指定推播目標，請點擊下方「新增推播目標」選擇。",
				add: "新增推播目標 · 尚有 2 項可新增",
				stale: "已失效的參照",
				explanation: "下列推播目標已刪除，但路由仍有參照；點擊即可移除參照。",
				warning: "尚未選取任何推播目標，儲存後此訂閱將無處推播訊息。",
			},
		],
	] as const) {
		act(() => i18n.set({ locale, voice: "plain" }));
		expect(screen.getByText(words.unassigned)).toBeTruthy();
		expect(screen.getByRole("button", { name: words.add })).toBeTruthy();
		expect(screen.getByText(words.stale)).toBeTruthy();
		expect(screen.getByText(words.explanation)).toBeTruthy();
		expect(screen.getByText(words.warning)).toBeTruthy();
	}
	fireEvent.click(screen.getByRole("button", { name: "新增推播目標 · 尚有 2 項可新增" }));
	expect(screen.getByText("選擇要新增的推播目標")).toBeTruthy();
	fireEvent.click(screen.getByRole("button", { name: /Original target A/ }));
	expect(screen.getByText("Original target A")).toBeTruthy();
	const pickerHeader = screen.getByText("選擇要新增的推播目標").parentElement as HTMLElement;
	fireEvent.click(within(pickerHeader).getByRole("button", { name: "取消" }));
	expect(screen.getByRole("button", { name: "新增推播目標 · 尚有 1 項可新增" })).toBeTruthy();
	fireEvent.click(screen.getByRole("button", { name: "移除此推播目標" }));
	expect(screen.queryByText("Original target A")).toBeNull();
	fireEvent.click(screen.getByRole("button", { name: "retired- ×" }));
	expect(screen.queryByText("已失效的參照")).toBeNull();
	expect(onSave).not.toHaveBeenCalled();
	expect(onDelete).not.toHaveBeenCalled();
	fireEvent.click(screen.getByRole("button", { name: "儲存設定" }));
	expect(onSave).toHaveBeenCalledWith(
		expect.objectContaining({ id: sub.id, routing: expect.objectContaining({ post: [] }) }),
	);
});

describe("SubscriptionDialog · QQ 官方 @全体 提示", () => {
	it("私聊 @全体开关禁用并说明原因", () => {
		renderDialog("onebot", "private");
		const note = screen.getByText("私聊不支持 @全体。");
		const toggle = within(note.parentElement as HTMLElement).getAllByRole("button")[0];
		expect((toggle as HTMLButtonElement).disabled).toBe(true);
	});

	it("QQ 官方群聊的 @全体 开关可操作并保存覆写", async () => {
		const { onSave } = renderDialog("qq-official");
		expect(screen.queryByText(UNSUPPORTED_NOTE)).toBeNull();
		const enabled = screen
			.getAllByRole("button", { name: "@全体 · qq-official 目标" })
			.filter((button) => !(button as HTMLButtonElement).disabled);
		expect(enabled).toHaveLength(1);
		const toggle = enabled[0] as HTMLButtonElement;
		expect(toggle.getAttribute("aria-pressed")).toBe("true");
		fireEvent.click(toggle);
		expect(toggle.getAttribute("aria-pressed")).toBe("false");
		await act(async () => fireEvent.click(screen.getByRole("button", { name: "保存配置" })));
		expect(onSave).toHaveBeenCalledWith(
			expect.objectContaining({
				extraTargets: expect.objectContaining({ atAllPost: { "qq-official-1": false } }),
			}),
		);
	});

	it("onebot target 不显示不支持说明", () => {
		renderDialog("onebot");
		expect(screen.queryByText(UNSUPPORTED_NOTE)).toBeNull();
	});

	it("webhook 那一族的 target 不显示不支持说明", () => {
		renderDialog("feishu");
		expect(screen.queryByText(UNSUPPORTED_NOTE)).toBeNull();
	});
});

/** B 站订阅的头部:「UID xxx」读的是订阅的身份(外部 id 就是 uid)。 */
describe("SubscriptionDialog · B 站订阅的头部", () => {
	it("写「UID xxx」", () => {
		const sub = {
			...makeEmptySubscription({ sourceKey: "bilibili", externalId: "100" }),
			cachedProfile: { name: "UP甲", followers: 1, refreshedAt: "t" },
		};
		render(
			<SubscriptionDialog
				platform={subscriptionPlatformOf({ sourceKey: "bilibili" }, [makeSource()])}
				sub={sub}
				targets={[]}
				connections={[]}
				onClose={noop}
				onSave={noop}
				onDelete={noop}
				saving={false}
			/>,
		);
		expect(screen.getByText("UID 100")).toBeTruthy();
	});
});
