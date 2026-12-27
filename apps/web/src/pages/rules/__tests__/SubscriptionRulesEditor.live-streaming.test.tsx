import { templateDefaultsFor } from "@bilibili-notify/internal/texts/builtin";
import { cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
// @vitest-environment jsdom
/**
 * per-UP 编辑器里直播拆键(⑬d)的那几格:周期间隔落在 `overrides.liveStreaming`、启动补报落在
 * `overrides.liveStart`,不再往 `overrides.schedule` 里写。
 *
 * - B 站「直播阈值覆盖」:打开 = 把阈值、断流接续、周期间隔、补报都钉成当前全局值(一份快照),关掉 = 全部清掉;
 *   只覆盖了周期间隔或补报的订阅,这一节也算「覆盖中」;
 * - 间隔输入的上下限是 1 与 24;
 * - 拓展订阅的直播设置按事件声明显示，免扰在「推送时段」独立设置。
 */
import { resetDraftStore } from "../../../__tests__/draft-store";
import { renderWithQueryClient } from "../../../__tests__/test-query";
import { i18n } from "../../../i18n";
import { api } from "../../../services/api";
import { useDraftStore } from "../../../store/draft";
import { makeEmptySubscription, type Subscription } from "../../../types/domain";
import type { SubscriptionPlatform } from "../../subscriptions/subscription-source";
import { subscriptionPlatformOf } from "../../subscriptions/subscription-source";
import type { SectionId } from "../sections";
import { SubscriptionRulesEditor } from "../SubscriptionRulesEditor";
import { makeAi, makeDefaults, makeSource } from "./fixtures";

vi.mock("../../../services/api", () => ({
	api: { patch: vi.fn() },
	ApiError: class extends Error {},
}));

const biliSub = (overrides: Subscription["overrides"] = {}): Subscription => ({
	...makeEmptySubscription({ sourceKey: "bilibili", externalId: "123456" }),
	overrides,
});

const extSub = (overrides: Subscription["overrides"] = {}): Subscription => ({
	...makeEmptySubscription({ sourceKey: "douyin", externalId: "MS4wLjAB-sec" }),
	overrides,
});

const platformOf = (features: SubscriptionPlatform["features"]): SubscriptionPlatform => ({
	label: "抖音",
	features,
	absent: false,
	supportedExtras: [],
	status: "running",
	showBadge: true,
});

function renderEditor(sub: Subscription, section: SectionId, platform?: SubscriptionPlatform) {
	const view = renderWithQueryClient(
		<SubscriptionRulesEditor
			sub={sub}
			platform={platform ?? subscriptionPlatformOf(sub.identity, [makeSource()])}
			defaults={makeDefaults()}
			factory={templateDefaultsFor("zh-CN")}
			presets={makeAi().presets}
			section={section}
		/>,
	);
	const field = (code: string) => view.container.querySelector(`[data-code="${code}"]`);
	return { field, ...view };
}

const diffCodes = (): string[] => useDraftStore.getState().current?.diff.map((d) => d.code) ?? [];

beforeEach(() => {
	i18n.set({ locale: "zh-CN", voice: "plain" });
	resetDraftStore();
	Element.prototype.scrollIntoView = vi.fn();
	vi.mocked(api.patch).mockResolvedValue({});
});

afterEach(() => {
	cleanup();
	resetDraftStore();
	vi.clearAllMocks();
});

describe("B 站「直播阈值覆盖」× 周期间隔与启动补报", () => {
	it("打开覆盖 → 阈值、断流接续、周期间隔、补报各段一并钉成全局值(整段从无到有,diff 按段报)", async () => {
		const { container } = renderEditor(biliSub(), "live");
		fireEvent.click(container.querySelector("button") as Element);
		await waitFor(() => expect(diffCodes()).toContain("liveStreaming"));
		for (const slice of ["liveStart", "schedule", "superchat", "membership"]) {
			expect(diffCodes(), slice).toContain(slice);
		}
		// 钉下的值就是全局那份(fixtures 里的出厂值)。
		const diff = useDraftStore.getState().current?.diff ?? [];
		expect(diff.find((d) => d.code === "liveStreaming")?.newValue).toEqual({
			streamingIntervalHours: 1,
		});
		expect(diff.find((d) => d.code === "liveStart")?.newValue).toEqual({
			catchUpOnBoot: false,
			isRestrictedLiveFilterEnabled: false,
		});
		// 两个门槛(㉓d)钉成全局值:没配 → 金额 0、上舰 rank 1(全推)。
		expect(diff.find((d) => d.code === "superchat")?.newValue).toEqual({ minAmount: 0 });
		expect(diff.find((d) => d.code === "membership")?.newValue).toEqual({
			minRank: { guard: 1 },
		});
	});

	it("「不推送受限直播」:点开关 → diff 带 liveStart.isRestrictedLiveFilterEnabled,保存落在 overrides.liveStart", async () => {
		const sub = biliSub({ liveStart: { catchUpOnBoot: false } });
		const { field } = renderEditor(sub, "live");
		const toggle = field("liveStart.isRestrictedLiveFilterEnabled")?.querySelector("button");
		expect(toggle).not.toBeNull();
		fireEvent.click(toggle as HTMLButtonElement);
		await waitFor(() => expect(diffCodes()).toContain("liveStart.isRestrictedLiveFilterEnabled"));
		await useDraftStore.getState().current?.onSave();
		expect(api.patch).toHaveBeenCalledWith(
			`/api/subscriptions/${sub.id}`,
			expect.objectContaining({
				overrides: expect.objectContaining({
					liveStart: expect.objectContaining({ isRestrictedLiveFilterEnabled: true }),
				}),
			}),
		);
	});

	it("覆盖里只写了周期间隔(没碰阈值与 schedule)→ 这一节算「覆盖中」,输入显示这条的值,上下限 1–24", () => {
		const { container, field } = renderEditor(
			biliSub({ liveStreaming: { streamingIntervalHours: 3 } }),
			"live",
		);
		expect(within(container).getByText("覆盖中")).toBeTruthy();
		const input = field("liveStreaming.streamingIntervalHours")?.querySelector(
			"input",
		) as HTMLInputElement;
		expect(input.value).toBe("3");
		expect(input.getAttribute("min")).toBe("1");
		expect(input.getAttribute("max")).toBe("24");
	});

	it("覆盖里只写了启动补报 → 同样算「覆盖中」", () => {
		const { container } = renderEditor(biliSub({ liveStart: { catchUpOnBoot: true } }), "live");
		expect(within(container).getByText("覆盖中")).toBeTruthy();
	});

	it("改间隔 → diff 里是 liveStreaming.streamingIntervalHours;保存 → 补丁落在 overrides.liveStreaming", async () => {
		const sub = biliSub({ liveStreaming: { streamingIntervalHours: 3 } });
		const { field } = renderEditor(sub, "live");
		const input = field("liveStreaming.streamingIntervalHours")?.querySelector(
			"input",
		) as HTMLInputElement;
		fireEvent.change(input, { target: { value: "6" } });
		await waitFor(() => expect(diffCodes()).toContain("liveStreaming.streamingIntervalHours"));
		expect(
			useDraftStore
				.getState()
				.current?.diff.find((d) => d.code === "liveStreaming.streamingIntervalHours"),
		).toMatchObject({ oldValue: 3, newValue: 6 });

		await useDraftStore.getState().current?.onSave();
		expect(api.patch).toHaveBeenCalledWith(
			`/api/subscriptions/${sub.id}`,
			expect.objectContaining({
				overrides: expect.objectContaining({ liveStreaming: { streamingIntervalHours: 6 } }),
			}),
		);
	});

	it("关掉覆盖 → 周期间隔与补报两段都清掉(发 null),不只清 schedule", async () => {
		const sub = biliSub({
			liveStreaming: { streamingIntervalHours: 3 },
			liveStart: { catchUpOnBoot: true },
		});
		const { container } = renderEditor(sub, "live");
		fireEvent.click(container.querySelector("button") as Element);
		await waitFor(() => expect(diffCodes()).toContain("liveStreaming"));

		await useDraftStore.getState().current?.onSave();
		expect(api.patch).toHaveBeenCalledWith(
			`/api/subscriptions/${sub.id}`,
			expect.objectContaining({
				overrides: expect.objectContaining({ liveStreaming: null, liveStart: null }),
			}),
		);
	});
});

describe("拓展订阅「直播设置覆盖」× 周期间隔与启动补报", () => {
	// 免扰和直播设置各有独立的覆盖开关。
	const enabledExt = (): Subscription => extSub({ liveStart: { catchUpOnBoot: true } });

	it("声明了开播、直播中与下播的源:有周期间隔与补报两格;间隔上下限 1–24", () => {
		const { field } = renderEditor(
			enabledExt(),
			"live",
			platformOf(["post", "liveStart", "liveStreaming", "liveEnd"]),
		);
		const input = field("liveStreaming.streamingIntervalHours")?.querySelector("input");
		expect(input?.getAttribute("min")).toBe("1");
		expect(input?.getAttribute("max")).toBe("24");
		expect(field("liveStart.catchUpOnBoot")).not.toBeNull();
	});

	it("只报作品的源:只有免扰时段,没有这两格", () => {
		const { field } = renderEditor(
			extSub({ schedule: { quietHours: [] } }),
			"schedule",
			platformOf(["post"]),
		);
		expect(field("schedule.quietHours")).not.toBeNull();
		expect(field("liveStreaming.streamingIntervalHours")).toBeNull();
		expect(field("liveStart.catchUpOnBoot")).toBeNull();
		expect(field("liveStart.isRestrictedLiveFilterEnabled")).toBeNull();
	});

	it("不支持直播访问检查时，恢复继承只清除补报，保留隐藏的受限直播配置", async () => {
		const sub = extSub({ liveStart: { catchUpOnBoot: true, isRestrictedLiveFilterEnabled: true } });
		const { container, field } = renderEditor(sub, "live", {
			...platformOf(["liveStart"]),
			supportsLiveAccessCheck: false,
		});
		expect(field("liveStart.catchUpOnBoot")).not.toBeNull();
		expect(field("liveStart.isRestrictedLiveFilterEnabled")).toBeNull();
		fireEvent.click(within(container).getByLabelText("覆盖:直播设置覆盖"));
		await waitFor(() => expect(diffCodes()).toContain("liveStart.catchUpOnBoot"));
		await useDraftStore.getState().current?.onSave();
		expect(api.patch).toHaveBeenCalledWith(`/api/subscriptions/${sub.id}`, {
			overrides: { liveStart: { catchUpOnBoot: null } },
		});
	});

	it("只报下播且支持直播访问检查时可单独覆盖受限直播，快照不包含开播补报", async () => {
		const { container, field } = renderEditor(extSub(), "live", {
			...platformOf(["liveEnd"]),
			supportsLiveAccessCheck: true,
		});
		fireEvent.click(container.querySelector("button") as Element);
		await waitFor(() => expect(diffCodes()).toContain("schedule"));
		expect(field("liveStart.catchUpOnBoot")).toBeNull();
		expect(field("liveStart.isRestrictedLiveFilterEnabled")).not.toBeNull();
		const diff = useDraftStore.getState().current?.diff;
		expect(diff?.find((d) => d.code === "liveStart")?.newValue).toEqual({
			isRestrictedLiveFilterEnabled: false,
		});
	});

	it("只报开播、没有下播的源:有补报、没有周期;开覆盖只钉画出来的那几段", async () => {
		const { container } = renderEditor(extSub(), "live", platformOf(["post", "liveStart"]));
		fireEvent.click(container.querySelector("button") as Element);
		await waitFor(() => expect(diffCodes()).toContain("liveStart"));
		expect(diffCodes()).not.toContain("schedule");
		expect(diffCodes()).not.toContain("liveStreaming");
	});

	it("只有周期间隔覆盖的拓展订阅,直播设置也算开着", () => {
		const { field } = renderEditor(
			extSub({ liveStreaming: { streamingIntervalHours: 5 } }),
			"live",
			platformOf(["post", "liveStart", "liveStreaming", "liveEnd"]),
		);
		const input = field("liveStreaming.streamingIntervalHours")?.querySelector(
			"input",
		) as HTMLInputElement;
		expect(input.value).toBe("5");
	});
});

it.each([
	[
		"en",
		"Live threshold override",
		"Overriding",
		"Inherited",
		"Override: Live threshold override",
		"No override · This subscription inherits global live thresholds and scheduling.",
	],
	[
		"ja",
		"配信通知条件の個別設定",
		"上書き中",
		"継承",
		"配信通知条件の個別設定を上書き",
		"上書きなし · この購読は全体の配信通知条件とスケジュールを引き継ぎます。",
	],
	[
		"zh-TW",
		"直播門檻覆寫",
		"覆寫中",
		"沿用",
		"覆寫：直播門檻覆寫",
		"未覆寫 · 此訂閱會沿用全域直播門檻與排程。",
	],
] as const)(
	"%s localizes override states and controls while retaining explicit clearing of subscription settings",
	async (locale, title, on, off, action, note) => {
		i18n.set({ locale, voice: "plain" });
		const { container } = renderEditor(
			biliSub({ liveStreaming: { streamingIntervalHours: 3 } }),
			"live",
		);
		expect(within(container).getByText(title)).toBeTruthy();
		expect(within(container).getByText(on)).toBeTruthy();
		fireEvent.click(within(container).getByRole("button", { name: action }));
		expect(within(container).getByText(off)).toBeTruthy();
		expect(container.textContent).toContain(note);
		expect(api.patch).not.toHaveBeenCalled();
		await useDraftStore.getState().current?.onSave();
		await waitFor(() =>
			expect(api.patch).toHaveBeenCalledWith(
				expect.any(String),
				expect.objectContaining({ overrides: expect.objectContaining({ liveStreaming: null }) }),
			),
		);
	},
);
