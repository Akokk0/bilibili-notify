// @vitest-environment jsdom
import { chooseSelect, selectOptionsOf } from "../../../__tests__/select-controls";

/**
 * 皮肤旋钮区(ADR-0014 决策 16 的 🔗)。
 *
 * 钉的五条各对应一个静默失败:① 皮肤没声明旋钮时整块不渲染(摆个空壳等于告诉主人这里
 * 本该有东西);② 四种类型各画各的控件(画错一种,那枚旋钮就永远拧不到自己的取值域);
 * ③ **没拧过的键不落盘** —— 这条是「存覆盖不存值」的判据,一旦把 `default` 一并写进去,
 * 默认皮肤那三档玻璃兜底会被注出来的同一个数当场塌成一档;④ 「还原」删的是键,不是写回
 * default(界面上两者长得一模一样);⑤ 只改当前这套皮肤那一层,别套皮肤的覆盖原样带走。
 */

import type { CardSkinKnob } from "@bilibili-notify/contract";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { i18n } from "../../../i18n";
import { CardSkinKnobsSection } from "../CardSkinKnobs";
import type { CardSkinKnobsBySkin } from "../knob-ops";

vi.mock("../../../services/api", () => ({
	ApiError: class extends Error {},
	api: { get: vi.fn() },
}));

import { api } from "../../../services/api";

const KNOBS: CardSkinKnob[] = [
	{ key: "gradient-start", label: "背景渐变起色", type: "color", default: "#e0c3fc" },
	{
		key: "glass-opacity",
		label: "玻璃白纱",
		type: "number",
		default: 0.82,
		min: 0,
		max: 1,
		step: 0.01,
	},
	{
		key: "corner",
		label: "圆角风格",
		type: "select",
		default: "12px",
		options: [
			{ value: "12px", label: "圆润" },
			{ value: "0px", label: "硬直角" },
		],
	},
	{ key: "show-badge", label: "显示徽章", type: "switch", default: true, on: "block", off: "none" },
];

/** 2026-09-14 主人拍板加的两档:字体与图从全局设置退成皮肤自己的旋钮。 */
const ASSET_KNOBS: CardSkinKnob[] = [
	{ key: "font", label: "字体", type: "font", default: "" },
	{ key: "wallpaper", label: "壁纸", type: "image" },
];

function listWith(knobs?: CardSkinKnob[]) {
	return {
		skins: [
			{
				id: "neon",
				name: "霓虹夜",
				builtin: false,
				updatedAt: 1,
				knobs: [KNOBS[0] as CardSkinKnob],
			},
			{ id: "default", name: "默认", builtin: true, updatedAt: 0, ...(knobs ? { knobs } : {}) },
		],
		active: "default",
		fallbacks: [],
	};
}

function renderKnobs(
	value: CardSkinKnobsBySkin,
	onChange = vi.fn(),
	perUp?: Parameters<typeof CardSkinKnobsSection>[0]["perUp"],
) {
	const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const view = render(
		<QueryClientProvider client={qc}>
			<CardSkinKnobsSection value={value} onChange={onChange} perUp={perUp} />
		</QueryClientProvider>,
	);
	return { ...view, onChange, qc };
}

/** 某一枚旋钮那一行(控件都从行里面找,免得撞上别行的同名控件)。 */
function rowOf(container: HTMLElement, key: string): HTMLElement {
	const row = container.querySelector(`[data-knob="${key}"]`);
	if (!row) throw new Error(`旋钮 ${key} 那一行没渲染出来`);
	return row as HTMLElement;
}

beforeEach(() => {
	i18n.set({ locale: "zh-CN", voice: "plain" });
	vi.mocked(api.get).mockResolvedValue(listWith(KNOBS));
});
afterEach(() => cleanup());

describe("CardSkinKnobsSection", () => {
	it.each([
		[
			"en",
			"None",
			"This skin has no adjustable options.",
			"Not selected (use the skin’s default)",
			"Skin defaults",
		],
		[
			"ja",
			"なし",
			"このスキンには調整項目がありません。",
			"未選択（スキンの既定値を使用）",
			"スキンの既定値",
		],
		["zh-TW", "無", "此外觀沒有提供可調項目。", "未選擇（使用外觀預設值）", "外觀預設值"],
	] as const)(
		"%s empty and image fallback hints follow refreshed skin metadata without creating overrides",
		async (locale, none, empty, imageEmpty, defaults) => {
			vi.mocked(api.get).mockImplementation(async (url: string) =>
				url.startsWith("/api/library/") ? { fonts: [], ids: [] } : listWith(undefined),
			);
			const { container, onChange, qc } = renderKnobs({});
			await screen.findByText(/这套皮肤没有提供可调项/);
			act(() => i18n.set({ locale, voice: "plain" }));
			expect(screen.getByText(none)).toBeTruthy();
			expect(screen.getByText(empty, { exact: false })).toBeTruthy();
			expect(container.querySelector("[data-knob]")).toBeNull();
			await waitFor(() => expect(qc.isFetching({ queryKey: ["cards", "skins"] })).toBe(0));
			act(() => qc.setQueriesData({ queryKey: ["cards", "skins"] }, listWith(ASSET_KNOBS)));
			expect(await screen.findByText(imageEmpty)).toBeTruthy();
			expect(screen.getByText(defaults)).toBeTruthy();
			expect(within(rowOf(container, "wallpaper")).getByText("壁纸")).toBeTruthy();
			expect(onChange).not.toHaveBeenCalled();
		},
	);
	it.each([
		[
			"en",
			"Skin controls",
			"1 adjustment",
			"Reset",
			"Remove this override and use the skin’s default",
		],
		["ja", "スキンの調整", "1項目を調整", "リセット", "この個別設定を削除してスキンの既定値に戻す"],
		["zh-TW", "外觀調整", "已調整 1 項", "還原", "移除此個別設定，恢復外觀預設值"],
	] as const)(
		"%s global controls localize without translating skin author labels or writing defaults on reset",
		async (locale, title, badge, reset, resetHint) => {
			const { container, onChange } = renderKnobs({
				default: { "glass-opacity": 0.4 },
				neon: { accent: "#ff0000" },
			});
			await screen.findByText("皮肤旋钮");
			act(() => i18n.set({ locale, voice: "plain" }));
			expect(screen.getByText(title)).toBeTruthy();
			expect(screen.getByText(badge)).toBeTruthy();
			const row = rowOf(container, "glass-opacity");
			expect(within(row).getByText("玻璃白纱")).toBeTruthy();
			expect(row.querySelector('input[data-bn~="slider"]')).toBeTruthy();
			expect((row.querySelector('input[type="range"]') as HTMLInputElement).value).toBe("0.4");
			expect(onChange).not.toHaveBeenCalled();
			const button = within(row).getByRole("button", { name: reset });
			expect(button.title).toBe(resetHint);
			fireEvent.click(button);
			expect(onChange).toHaveBeenCalledWith({ neon: { accent: "#ff0000" } });
		},
	);
	it("字体 / 图两档沿用字段选择器，上传与图廊从共用弹窗打开", async () => {
		vi.mocked(api.get).mockImplementation((url: string) => {
			// 图廊 / 字体库那两口(`/api/library/images`、`/api/library/fonts`);别写成 `/api/cards/` 前缀 ——
			// 皮肤库列表如今也在这个前缀底下(`/api/cards/skins`)。
			if (/\/api\/library\/(images|fonts)/.test(url)) {
				return Promise.resolve({ fonts: [], ids: [] });
			}
			return Promise.resolve(listWith(ASSET_KNOBS));
		});
		const { container } = renderKnobs({});
		await screen.findByText("字体");

		// 原字段保留模式与选择入口，素材浏览进入共用弹窗。
		// 画错一种,主人就只能对着一个文本框手敲资产 id。
		expect(within(rowOf(container, "font")).getByText(/默认/)).toBeTruthy();
		expect(
			within(rowOf(container, "wallpaper")).getByRole("button", { name: "选择图片" }),
		).toBeTruthy();
	});

	it("当前皮肤没声明旋钮 → 不画控件,但明说一句这套皮肤没有可调项", async () => {
		vi.mocked(api.get).mockResolvedValue(listWith(undefined));
		const { container } = renderKnobs({});
		// 主人 2026-09-14 真机上就栽在这里:从前整块不渲染,看上去和「面板是旧的」一模一样。
		expect(await screen.findByText(/这套皮肤没有提供可调项/)).toBeTruthy();
		expect(container.querySelector("[data-knob]")).toBeNull();
	});

	it("皮肤列表还没到 → 什么都不画(别先闪一句「没有可调项」)", async () => {
		let resolve: ((v: unknown) => void) | undefined;
		vi.mocked(api.get).mockReturnValue(
			new Promise((r) => {
				resolve = r;
			}),
		);
		const { container } = renderKnobs({});
		await waitFor(() => expect(vi.mocked(api.get)).toHaveBeenCalled());
		expect(container.textContent).toBe("");
		resolve?.(listWith(KNOBS));
	});

	it("按声明顺序逐枚生成控件,四种类型各画各的", async () => {
		const { container } = renderKnobs({});
		await screen.findByText("皮肤旋钮");

		// 顺序照声明,不按 key 排序也不按类型分组。
		expect(
			[...container.querySelectorAll("[data-knob]")].map((n) => n.getAttribute("data-knob")),
		).toEqual(["gradient-start", "glass-opacity", "corner", "show-badge"]);

		// color → 颜色选择器
		expect(rowOf(container, "gradient-start").querySelector('input[type="color"]')).not.toBeNull();

		// number → 滑杆,取值域照声明夹死
		const range = rowOf(container, "glass-opacity").querySelector(
			'input[type="range"]',
		) as HTMLInputElement;
		expect([range.min, range.max, range.step, range.value]).toEqual(["0", "1", "0.01", "0.82"]);

		// select → 下拉,候选照声明
		const select = rowOf(container, "corner").querySelector(
			'[role="combobox"]',
		) as HTMLButtonElement;
		expect(selectOptionsOf(select).map((o) => o.textContent)).toEqual(["圆润", "硬直角"]);
		expect(select.textContent).toBe("圆润");

		// switch → 开关(Toggle 是个按钮,不是 input)
		const toggle = rowOf(container, "show-badge").querySelector("button[aria-label]");
		expect(toggle?.getAttribute("aria-label")).toBe("显示徽章");
	});

	it("没拧过的键不落盘 —— 拧一枚只写这一枚,别的键一个都不带上", async () => {
		const { container, onChange } = renderKnobs({});
		await screen.findByText("皮肤旋钮");

		const range = rowOf(container, "glass-opacity").querySelector(
			'input[type="range"]',
		) as HTMLInputElement;
		fireEvent.change(range, { target: { value: "0.4" } });

		// 只有被拧的那一个键。gradient-start / corner / show-badge 虽然控件上摆着 default,
		// 但它们是「起始位置」不是「值」—— 一并写进去就会被注成 CSS,把各卡各自的兜底盖平。
		expect(onChange).toHaveBeenCalledWith({ default: { "glass-opacity": 0.4 } });
	});

	it("拧过的才有「还原」,点它是把键删掉而不是写回 default", async () => {
		const { container, onChange } = renderKnobs({ default: { "glass-opacity": 0.4 } });
		await screen.findByText("皮肤旋钮");

		// 没拧过的那三行不该有还原钮 —— 那是一颗点了什么都不会发生的钮。
		expect(rowOf(container, "corner").textContent).not.toContain("还原");

		const row = rowOf(container, "glass-opacity");
		expect(row.textContent).toContain("还原");
		expect((row.querySelector('input[type="range"]') as HTMLInputElement).value).toBe("0.4");

		fireEvent.click(screen.getByText("还原"));
		// 键没了(而不是 `{ "glass-opacity": 0.82 }`),这套皮肤空了连层一起摘掉。
		expect(onChange).toHaveBeenCalledWith({});
	});

	it("只改当前启用那套皮肤那一层,别套皮肤的覆盖原样带走", async () => {
		const { container, onChange } = renderKnobs({ neon: { accent: "#ff0000" } });
		await screen.findByText("皮肤旋钮");

		chooseSelect(
			rowOf(container, "corner").querySelector('[role="combobox"]') as HTMLElement,
			"硬直角",
		);
		expect(onChange).toHaveBeenCalledWith({
			neon: { accent: "#ff0000" },
			default: { corner: "0px" },
		});
	});
});

for (const perUp of [false, true]) {
	it.each([
		[
			"ja",
			"ご主人様、このスキンが用意した調整項目ですよ。変更した項目だけを保存し、触っていない項目はスキンの既定値を使います。",
			"ご主人様、調整内容はスキンごとに残るので、切り替えて戻してもそのままですよ。「リセット」は既定値を書き込むのではなく、そのキーを削除します。",
			"ご主人様、ここで変えた調整項目は、この購読だけに適用しますよ。変えていない項目は全体設定に従います。",
			"ご主人様、この購読の調整内容はスキンごとに残りますよ。「リセット」すると、その項目は全体設定に従う状態に戻り、以後の全体設定の変更も反映されます。",
			"リセット",
		],
		[
			"zh-TW",
			"主人，這些是這套外觀自己提供的可調項目喔。調過的才會儲存，沒調過的就用外觀自帶的預設值。",
			"主人，調整會依外觀分開保留，換走再換回來也還在喔。「還原」會刪除這個鍵，不是把預設值寫回去。",
			"主人，這裡單獨調過的項目只對目前訂閱生效，沒調過的仍跟隨全域設定喔。",
			"主人，單獨調整的內容會依外觀分開保留喔。「還原」會讓這個項目恢復跟隨全域設定，之後全域怎麼改，它就跟著變。",
			"還原",
		],
	] as const)(
		`%s 女仆旋钮说明保留作用域和原值，重置只删除本皮肤覆盖（逐订阅=${perUp}）`,
		async (locale, globalIntro, globalHint, ownIntro, ownHint, reset) => {
			const value = { default: { "glass-opacity": 0.4 }, neon: { accent: "#ff0000" } };
			const onChange = vi.fn();
			const { container } = renderKnobs(
				value,
				onChange,
				perUp ? { skinId: "default", inherit: { default: { "glass-opacity": 0.8 } } } : undefined,
			);
			await screen.findByText("玻璃白纱");
			act(() => i18n.set({ locale, voice: "maid" }));
			expect(screen.getByText(perUp ? ownIntro : globalIntro)).toBeTruthy();
			expect(screen.getByText(perUp ? ownHint : globalHint)).toBeTruthy();
			const row = rowOf(container, "glass-opacity");
			expect(within(row).getByText("玻璃白纱")).toBeTruthy();
			expect((row.querySelector('input[type="range"]') as HTMLInputElement).value).toBe("0.4");
			expect(onChange).not.toHaveBeenCalled();
			fireEvent.click(within(row).getByRole("button", { name: reset }));
			expect(onChange).toHaveBeenCalledExactlyOnceWith({ neon: { accent: "#ff0000" } });
		},
	);
}

it.each([
	[
		"ja",
		"ご主人様、このスキンには調整項目がありませんよ。調整項目はスキンの作者が用意するもので、旧版のパッケージには入っていないことがあります。別のスキンを選ぶか、作者に再エクスポートをお願いしてみてくださいね。",
	],
	[
		"zh-TW",
		"主人，這套外觀沒有提供可調項目喔。可調項目是由外觀自己宣告的，舊版匯出的套件可能沒有這一段。可以換一套外觀，或請作者重新匯出，再回來看看。",
	],
] as const)("%s 女仆空态不创建默认覆盖或假旋钮", async (locale, hint) => {
	vi.mocked(api.get).mockResolvedValue(listWith(undefined));
	const { container, onChange } = renderKnobs({});
	await screen.findByText(/这套皮肤没有提供可调项/);
	act(() => i18n.set({ locale, voice: "maid" }));
	expect(screen.getByText(hint)).toBeTruthy();
	expect(container.querySelector("[data-knob]")).toBeNull();
	expect(onChange).not.toHaveBeenCalled();
});
