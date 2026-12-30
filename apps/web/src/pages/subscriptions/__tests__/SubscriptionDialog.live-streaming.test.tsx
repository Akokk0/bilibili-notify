// @vitest-environment jsdom
/**
 * UP 抽屉「订阅项」里的周期「正在直播」(`liveStreaming`,⑬d 直播拆键):
 *
 * - 直播那一组里,开播(`liveStart`)之后多一行「直播中」,小字说它是什么;
 * - 开关与别的特性一样只写 `overrides.features.liveStreaming`,与继承的基线相同就不落 override;
 * - **基线是真正的全局值**:旧的「周期间隔大于 0」迁成全局的 `features.liveStreaming = true`,而面板没有
 *   全局特性开关的界面 —— 弹层得拿调用方给的全局特性当基线,否则继承着全局「开」的订阅显示成关、也关不掉;
 * - 拓展订阅:视图声明了 `liveStreaming` 的源才有这一行(开播 + 下播才声明的规则服务端算一次)。
 */

import type { SourceEntry } from "@bilibili-notify/contract";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { i18n } from "../../../i18n";
import {
	DEFAULT_FEATURE_FLAGS,
	makeEmptySubscription,
	type Subscription,
} from "../../../types/domain";
import { makeSource } from "../../rules/__tests__/fixtures";
import { subscriptionPlatformOf } from "../subscription-source";
import { SubscriptionDialog, type SubscriptionDialogProps } from "../SubscriptionDialog";

beforeEach(() => i18n.set({ locale: "zh-CN", voice: "plain" }));
afterEach(cleanup);

const biliSub = (): Subscription =>
	makeEmptySubscription({ sourceKey: "bilibili", externalId: "100" });

function renderDialog(sub: Subscription, extra: Partial<SubscriptionDialogProps> = {}) {
	const onSave = vi.fn();
	render(
		<SubscriptionDialog
			platform={subscriptionPlatformOf({ sourceKey: "bilibili" }, [makeSource()])}
			sub={sub}
			targets={[]}
			connections={[]}
			onClose={() => {}}
			onSave={onSave}
			onDelete={() => {}}
			saving={false}
			{...extra}
		/>,
	);
	return { onSave };
}

/** 开关开没开:`Toggle` 没挂 aria-label 时不带 aria-pressed,「开」靠 data-bn 里多一档 `switch-on`。 */
const isOn = (toggle: HTMLElement): boolean =>
	(toggle.getAttribute("data-bn") ?? "").split(" ").includes("switch-on");

/** 「直播中」那一行里的开关:行是 `开关 + (标签 / 小字)`,从标签往上两层。 */
function streamingToggle(): HTMLButtonElement {
	const label = screen.getByText("直播中");
	const row = label.parentElement?.parentElement as HTMLElement;
	return within(row).getByRole("button") as HTMLButtonElement;
}

it("只开分区提醒时，关闭直播间资料并保存，重新打开仍只恢复分区", async () => {
	const sub = biliSub();
	sub.overrides.features = { liveArea: true };
	const { onSave } = renderDialog(sub);
	const toggleRoom = async () => {
		await userEvent.click(screen.getByRole("button", { name: "资料变更提醒" }));
		await userEvent.click(screen.getByRole("button", { name: "直播间资料" }));
	};
	await toggleRoom();
	await userEvent.click(screen.getByRole("button", { name: /保存/ }));
	const paused = onSave.mock.calls[0]?.[0] as Subscription;
	expect(paused.overrides.features?.liveArea).toBeFalsy();
	cleanup();
	renderDialog(JSON.parse(JSON.stringify(paused)));
	await toggleRoom();
	expect(isOn(screen.getByRole("button", { name: "直播间资料 · 分区" }))).toBe(true);
	expect(isOn(screen.getByRole("button", { name: "直播间资料 · 标题" }))).toBe(false);
	expect(isOn(screen.getByRole("button", { name: "直播间资料 · 封面" }))).toBe(false);
});

it("来源每组各支持一项时，直接切换单项，不显示重复的总开关", async () => {
	const sub = biliSub();
	const platform = subscriptionPlatformOf(sub.identity, [makeSource()]);
	const { onSave } = renderDialog(sub, {
		platform: { ...platform, features: ["profileName", "liveArea"] },
	});
	const panel = screen.getByRole("button", { name: "资料变更提醒" });
	await userEvent.click(panel);
	expect(screen.queryByRole("button", { name: /^(个人资料|直播间资料)$/ })).toBeNull();
	await userEvent.click(screen.getByRole("button", { name: "昵称变更" }));
	await userEvent.click(screen.getByRole("button", { name: "直播分区变更" }));
	expect(panel.textContent).toContain("2/2");
	await userEvent.click(screen.getByRole("button", { name: /保存/ }));
	expect(onSave.mock.calls[0]?.[0].overrides.features).toEqual({
		profileName: true,
		liveArea: true,
	});
});

it("来源只支持一项，关闭自定义目标的唯一提醒后再编辑，目标仍可恢复", async () => {
	const sub = biliSub();
	sub.independentTargets = ["room"];
	sub.routing.liveArea = ["room"];
	const platform = subscriptionPlatformOf(sub.identity, [makeSource()]);
	const options: Partial<SubscriptionDialogProps> = {
		platform: { ...platform, features: ["liveArea"] },
		targets: [
			{ id: "room", name: "测试群", connectionId: "conn", kind: "endpoint", enabled: true },
		],
	};
	const { onSave } = renderDialog(sub, options);
	const toggle = async () => {
		await userEvent.click(screen.getByRole("button", { name: "资料变更提醒 · 测试群" }));
		await userEvent.click(screen.getByRole("button", { name: "直播分区变更 · 测试群" }));
		await userEvent.click(screen.getByRole("button", { name: /保存/ }));
	};
	await toggle();
	const saved = onSave.mock.calls[0]?.[0];
	expect(saved.routing.liveArea).toEqual([]);
	cleanup();
	const reopened = renderDialog(saved, options);
	await toggle();
	expect(reopened.onSave.mock.calls[0]?.[0]).toEqual(sub);
});

it("个人资料与直播变更各自默认关闭，只保存选中的两项", async () => {
	const { onSave } = renderDialog(biliSub());
	const panel = screen.getByRole("button", { name: "资料变更提醒" });
	expect(panel.getAttribute("aria-expanded")).toBe("false");
	expect(panel.textContent).toContain("0/7");
	expect(screen.queryByRole("button", { name: "个人资料" })).toBeNull();
	await userEvent.click(panel);
	const profile = screen.getByRole("button", { name: "个人资料" });
	const profileItems = ["昵称", "头像", "签名", "粉丝团名称"].map((label) =>
		screen.getByRole("button", { name: `个人资料 · ${label}` }),
	);
	expect(isOn(profile)).toBe(false);
	for (const item of profileItems) expect(item.hasAttribute("disabled")).toBe(true);
	await userEvent.click(profile);
	for (const item of profileItems) expect(isOn(item)).toBe(true);
	for (const item of profileItems) await userEvent.click(item);
	expect(isOn(profile)).toBe(false);
	expect(panel.textContent).toContain("0/7");
	await userEvent.click(profile);
	for (const item of profileItems) {
		if (item.getAttribute("aria-label") !== "个人资料 · 签名") await userEvent.click(item);
	}
	const master = screen.getByRole("button", { name: "直播间资料" });
	const child = (label: string) => screen.getByRole("button", { name: `直播间资料 · ${label}` });
	expect(isOn(master)).toBe(false);
	const controls = ["标题", "分区", "封面"].map(child);
	for (const control of controls) expect(control.hasAttribute("disabled")).toBe(true);
	await userEvent.click(master);
	for (const control of controls) {
		expect(control.hasAttribute("disabled")).toBe(false);
		expect(isOn(control)).toBe(true);
	}
	await userEvent.click(child("标题"));
	await userEvent.click(child("封面"));
	await userEvent.click(master);
	expect(child("分区")).toBe(controls[1]);
	for (const control of controls) expect(control.hasAttribute("disabled")).toBe(true);
	await userEvent.click(master);
	expect(isOn(child("标题"))).toBe(false);
	expect(isOn(child("分区"))).toBe(true);
	expect(isOn(child("封面"))).toBe(false);
	await userEvent.click(panel);
	expect(panel.textContent).toContain("2/7");
	expect(panel.textContent).toContain("签名变更");
	expect(panel.textContent).toContain("直播分区变更");
	expect(screen.queryByRole("button", { name: "直播间资料" })).toBeNull();
	await userEvent.click(screen.getByRole("button", { name: /保存/ }));
	expect(onSave.mock.calls[0]?.[0].overrides.features).toEqual({
		profileBio: true,
		liveArea: true,
	});
});
describe("SubscriptionDialog · B 站订阅的「直播中」", () => {
	it("直播组里开播之后多一行「直播中」,小字写明它是开播后隔几小时再提醒一次;出厂是关的", () => {
		renderDialog(biliSub());
		expect(screen.getByText("直播中")).toBeTruthy();
		expect(screen.getByText("开播后每隔几小时再提醒一次")).toBeTruthy();
		expect(isOn(streamingToggle())).toBe(false);
		// 排在「开播」与「下播」之间。
		const labels = screen.getAllByText(/^(开播|直播中|下播)$/).map((el) => el.textContent);
		expect(labels).toEqual(["开播", "直播中", "下播"]);
	});

	it("打开 → 保存时只写 overrides.features.liveStreaming:true", async () => {
		const { onSave } = renderDialog(biliSub());
		await userEvent.click(streamingToggle());
		await userEvent.click(screen.getByRole("button", { name: /保存/ }));
		const saved = onSave.mock.calls[0]?.[0] as Subscription;
		expect(saved.overrides.features).toEqual({ liveStreaming: true });
	});

	it("再关回去 → 与基线相同,override 清干净", async () => {
		const sub = biliSub();
		sub.overrides = { features: { liveStreaming: true } };
		const { onSave } = renderDialog(sub);
		expect(isOn(streamingToggle())).toBe(true);
		await userEvent.click(streamingToggle());
		await userEvent.click(screen.getByRole("button", { name: /保存/ }));
		const saved = onSave.mock.calls[0]?.[0] as Subscription;
		expect(saved.overrides.features).toBeUndefined();
	});

	it("基线来自全局:全局「周期开」时继承的订阅显示为开,关掉写 liveStreaming:false(不是悄悄不动)", async () => {
		const globalFeatures = { ...DEFAULT_FEATURE_FLAGS, liveStreaming: true };
		const { onSave } = renderDialog(biliSub(), { globalFeatures });
		expect(isOn(streamingToggle())).toBe(true);
		await userEvent.click(streamingToggle());
		await userEvent.click(screen.getByRole("button", { name: /保存/ }));
		const saved = onSave.mock.calls[0]?.[0] as Subscription;
		expect(saved.overrides.features).toEqual({ liveStreaming: false });
	});

	it("基线来自全局:订阅自己写了 false 压过全局的开", () => {
		const sub = biliSub();
		sub.overrides = { features: { liveStreaming: false } };
		renderDialog(sub, { globalFeatures: { ...DEFAULT_FEATURE_FLAGS, liveStreaming: true } });
		expect(isOn(streamingToggle())).toBe(false);
	});
});

describe("SubscriptionDialog · 拓展订阅的「直播中」", () => {
	/** 来源表里抖音那一行(描述符取自清单)。 */
	function source(descriptor: SourceEntry["descriptor"]): SourceEntry {
		return { key: "douyin", status: "running", descriptor };
	}

	function extSub(): Subscription {
		return makeEmptySubscription({ sourceKey: "douyin", externalId: "MS4wLjAB-sec" });
	}

	it("视图声明了 liveStreaming → 露「直播中」(小字照样是那句)", () => {
		const platform = subscriptionPlatformOf({ sourceKey: "douyin" }, [
			source({
				label: "抖音",
				shortLabel: "抖",
				color: "#161823",
				supportedFeatures: ["post", "liveStart", "liveStreaming", "liveEnd"],
			}),
		]);
		renderDialog(extSub(), { platform });
		expect(screen.queryByRole("button", { name: "资料变更提醒" })).toBeNull();
		expect(screen.getByText("直播中")).toBeTruthy();
		expect(screen.getByText("开播后每隔几小时再提醒一次")).toBeTruthy();
	});

	it("只声明了开播、没有 liveStreaming → 不露:没有下播事件收这一场,周期推送一开就没有尽头", () => {
		const platform = subscriptionPlatformOf({ sourceKey: "douyin" }, [
			source({
				label: "抖音",
				shortLabel: "抖",
				color: "#161823",
				supportedFeatures: ["post", "liveStart"],
			}),
		]);
		renderDialog(extSub(), { platform });
		expect(screen.queryByText("直播中")).toBeNull();
	});
});

describe("SubscriptionDialog · 不推送受限直播", () => {
	/** 「不推送受限直播」那一行里的开关:行是 `开关 + (标签 / 小字)`,从标签往上两层。 */
	function restrictedToggle(): HTMLButtonElement {
		const label = screen.getByText("不推送受限直播");
		const row = label.parentElement?.parentElement as HTMLElement;
		return within(row).getByRole("button") as HTMLButtonElement;
	}

	it("来源未声明直播访问检查时隐藏受限直播开关，编辑其他订阅项保留旧值", async () => {
		const sub = makeEmptySubscription({ sourceKey: "example", externalId: "12" });
		sub.overrides.liveStart = { isRestrictedLiveFilterEnabled: true };
		const platform = subscriptionPlatformOf(sub.identity, [
			makeSource({
				key: "example",
				descriptor: { label: "示例", supportedFeatures: ["liveStart", "liveStreaming", "liveEnd"] },
			}),
		]);
		const { onSave } = renderDialog(sub, { platform });
		expect(screen.queryByText("不推送受限直播")).toBeNull();
		await userEvent.click(streamingToggle());
		await userEvent.click(screen.getByRole("button", { name: /保存/ }));
		expect(onSave.mock.calls[0]?.[0].overrides).toEqual({
			features: { liveStreaming: true },
			liveStart: { isRestrictedLiveFilterEnabled: true },
		});
	});

	it("来源支持直播访问检查时，只声明下播也能单独覆盖受限直播开关", async () => {
		const sub = makeEmptySubscription({ sourceKey: "example", externalId: "12" });
		const platform = subscriptionPlatformOf(sub.identity, [
			{
				key: "example",
				status: "running",
				descriptor: {
					label: "示例",
					shortLabel: "示例",
					color: "#161823",
					supportedFeatures: ["liveEnd"],
					supportsLiveAccessCheck: true,
				},
			},
		]);
		const { onSave } = renderDialog(sub, { platform });
		await userEvent.click(restrictedToggle());
		await userEvent.click(screen.getByRole("button", { name: /保存/ }));
		const saved = onSave.mock.calls[0]?.[0] as Subscription;
		expect(saved.overrides.liveStart).toEqual({ isRestrictedLiveFilterEnabled: true });
	});

	it("直播组里多一行「不推送受限直播」,默认关", () => {
		renderDialog(biliSub());
		expect(screen.getByText("不推送受限直播")).toBeTruthy();
		expect(isOn(restrictedToggle())).toBe(false);
	});

	it("打开 → 保存时只写 overrides.liveStart.isRestrictedLiveFilterEnabled:true", async () => {
		const { onSave } = renderDialog(biliSub());
		await userEvent.click(restrictedToggle());
		await userEvent.click(screen.getByRole("button", { name: /保存/ }));
		const saved = onSave.mock.calls[0]?.[0] as Subscription;
		expect(saved.overrides.liveStart).toEqual({ isRestrictedLiveFilterEnabled: true });
	});

	it("基线来自全局:全局开了时继承显示为开,关掉写 false", async () => {
		const { onSave } = renderDialog(biliSub(), {
			globalLiveStart: { catchUpOnBoot: false, isRestrictedLiveFilterEnabled: true },
		});
		expect(isOn(restrictedToggle())).toBe(true);
		await userEvent.click(restrictedToggle());
		await userEvent.click(screen.getByRole("button", { name: /保存/ }));
		const saved = onSave.mock.calls[0]?.[0] as Subscription;
		expect(saved.overrides.liveStart).toEqual({ isRestrictedLiveFilterEnabled: false });
	});

	it("再点回与基线相同 → override 清干净", async () => {
		const sub = biliSub();
		sub.overrides = { liveStart: { isRestrictedLiveFilterEnabled: true } };
		const { onSave } = renderDialog(sub);
		expect(isOn(restrictedToggle())).toBe(true);
		await userEvent.click(restrictedToggle());
		await userEvent.click(screen.getByRole("button", { name: /保存/ }));
		const saved = onSave.mock.calls[0]?.[0] as Subscription;
		expect(saved.overrides.liveStart).toBeUndefined();
	});
});
