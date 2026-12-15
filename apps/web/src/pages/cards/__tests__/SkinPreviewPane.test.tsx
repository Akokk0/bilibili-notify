// @vitest-environment jsdom

/**
 * 编辑器的实时预览栏(ADR-0014 决策 22)。
 *
 * 钉五条,各对应一个静默失败:① **iframe 只给同源、不给脚本** —— 皮肤里能写自定义
 * HTML/CSS,给了脚本就是让皮肤作者在主人面板里执行代码,而页面看上去一模一样(同源是为了
 * 量卡高,见 `SkinHtmlFrame`);
 * ② **草稿变了要重画**(接线断了的话预览永远停在第一张,像「拧了没反应」);③ **防抖**
 * (每敲一个字打一趟 SSR,server 当场被打满,而本地开发根本看不出来);④ **重画期间旧图
 * 不撤**(闪白比慢半拍难受);⑤ **装包门拒了要把原因逐条列出来**,不是自编一句「预览失败」。
 */

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const { FakeApiError } = vi.hoisted(() => {
	// 与真 `ApiError` 一样:`code` / `issues` 从错误体里读出来。
	class FakeApiError extends Error {
		readonly code?: string;
		readonly issues?: Array<{ message: string }>;
		constructor(
			readonly status: number,
			readonly body: unknown,
			message: string,
		) {
			super(message);
			const b = body as { code?: string; issues?: Array<{ message: string }> } | undefined;
			this.code = b?.code;
			this.issues = b?.issues;
		}
	}
	return { FakeApiError };
});

vi.mock("../../../services/api", () => ({
	ApiError: FakeApiError,
	api: { post: vi.fn(), get: vi.fn(), put: vi.fn() },
}));

import { i18n } from "../../../i18n";
import { api } from "../../../services/api";
import { SkinPreviewPane } from "../SkinPreviewPane";

const OK = {
	html: '<html><body><div data-bn="frame">画好了</div></body></html>',
	width: 600,
	warnings: [] as string[],
	scene: "streaming",
};

function renderPane(manifest: unknown = { v: 1 }, boxWidth = 600) {
	const qc = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
	return render(
		<QueryClientProvider client={qc}>
			<SkinPreviewPane
				skinId="neon"
				kind="live"
				scene="streaming"
				manifest={manifest}
				boxWidth={boxWidth}
			/>
		</QueryClientProvider>,
	);
}

/**
 * 把防抖窗口推过去,**顺带把挂在上面的 promise 冲干净**。
 *
 * 不用 `waitFor`:它内部自己起定时器,在 `vi.useFakeTimers()` 下永远等不到 —— 四条用例
 * 一起卡死 5 秒超时,而报出来的样子像是组件没渲染。
 */
async function tick(ms = 500): Promise<void> {
	await act(async () => {
		vi.advanceTimersByTime(ms);
	});
	// mutation 的 onSuccess 要再过一轮微任务才落到 state 上。
	await act(async () => {
		await Promise.resolve();
		await Promise.resolve();
	});
}

const frame = (): HTMLIFrameElement | null =>
	document.querySelector("iframe") as HTMLIFrameElement | null;

beforeEach(() => {
	i18n.set({ locale: "zh-CN", voice: "plain" });
	vi.useFakeTimers();
	vi.mocked(api.get).mockResolvedValue({ enabled: false });
	vi.mocked(api.post).mockResolvedValue(OK);
});
afterEach(() => {
	cleanup();
	vi.useRealTimers();
	vi.clearAllMocks();
});

describe("皮肤预览栏", () => {
	it("iframe 的 sandbox 只给同源 —— 不给脚本", async () => {
		renderPane();
		await tick();
		const f = frame();
		expect(f).not.toBeNull();
		// 写死整串:将来有人「顺手」再加一个 allow-* 时这条要红。同源 + 脚本 = 沙箱作废。
		expect(f?.getAttribute("sandbox")).toBe("allow-same-origin");
		expect(f?.getAttribute("sandbox")).not.toContain("allow-scripts");
		expect(f?.getAttribute("srcdoc")).toContain("画好了");
	});

	it("防抖:窗口没到不发请求,到了才发一趟", async () => {
		renderPane();
		await tick(149);
		expect(vi.mocked(api.post)).not.toHaveBeenCalled();
		await tick(1);
		expect(vi.mocked(api.post)).toHaveBeenCalledTimes(1);
		const [url, body] = vi.mocked(api.post).mock.calls[0] as [string, Record<string, unknown>];
		expect(url).toBe("/api/cards/skins/neon/preview");
		expect(body).toMatchObject({ kind: "live", scene: "streaming" });
	});

	it("草稿换了 → 重画(接线断了的话预览永远停在第一张)", async () => {
		const view = renderPane({ v: 1 });
		await tick();
		expect(vi.mocked(api.post)).toHaveBeenCalledTimes(1);

		const qc = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
		view.rerender(
			<QueryClientProvider client={qc}>
				<SkinPreviewPane
					skinId="neon"
					kind="live"
					scene="streaming"
					manifest={{ v: 2 }}
					boxWidth={600}
				/>
			</QueryClientProvider>,
		);
		await tick();
		expect(vi.mocked(api.post).mock.calls.length).toBeGreaterThan(1);
	});

	it("这一栏比卡窄 → 整张按比例缩,iframe 里仍按卡的真实宽度排版", async () => {
		// 出图回的卡宽是 600(见 OK),栏只给 300。
		renderPane({ v: 1 }, 300);
		await tick();

		const el = frame() as HTMLIFrameElement;
		expect(el.style.width).toBe("600px");
		expect(el.style.transform).toBe("scale(0.5)");
		expect(screen.getByText(/50% 缩放/)).toBeTruthy();
	});

	it("栏比卡宽 → 就按卡宽画,不拉伸(拉伸出来的不是那张卡)", async () => {
		renderPane({ v: 1 }, 900);
		await tick();

		const el = frame() as HTMLIFrameElement;
		expect(el.style.width).toBe("600px");
		expect(el.style.transform).toBe("");
	});

	it("装包门拒了 → 原因逐条(issues)列出来,并且上一张图还留着", async () => {
		renderPane();
		await tick();
		expect(frame()).not.toBeNull();

		vi.mocked(api.post).mockRejectedValue(
			new FakeApiError(
				400,
				{
					code: "invalid",
					message: "这版草稿没通过检查（共 2 条）",
					issues: [{ message: "块 id 重了:notice" }, { message: "css 洗完是空的" }],
				},
				"这版草稿没通过检查（共 2 条）",
			),
		);
		const qc = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
		render(
			<QueryClientProvider client={qc}>
				<SkinPreviewPane
					skinId="neon"
					kind="live"
					scene="streaming"
					manifest={{ v: 9 }}
					boxWidth={600}
				/>
			</QueryClientProvider>,
		);
		// 失败那条比成功多绕一轮:react-query 要先把 rejection 记进 mutation 状态。
		await tick();
		await tick(0);
		expect(screen.getByText("块 id 重了:notice")).toBeTruthy();
		expect(screen.getByText("css 洗完是空的")).toBeTruthy();
		// 第一份实例那张图没被撤掉。
		expect(frame()).not.toBeNull();
	});

	it("清洗警告照样列出来 —— 存下去会少点什么,当场就得看得见", async () => {
		vi.mocked(api.post).mockResolvedValue({ ...OK, warnings: ["丢掉了 1 条 url() 声明"] });
		renderPane();
		await tick();
		expect(screen.getByText("丢掉了 1 条 url() 声明")).toBeTruthy();
		// 这些不全是「清洗掉」的(还混着装包时的提醒),标题别说成全删了。
		expect(screen.getByText("存下去时有几处要留意:")).toBeTruthy();
	});
});

/**
 * 「最终效果」(ADR-0014 决策 22 的后半句)。实时预览是**看的人的浏览器**画的,推出去那张
 * 是 **server 上的 Chrome** 画的,字体渲染像素级对不上 —— 这颗按钮是作者唯一能看到真相的
 * 地方。
 *
 * 钉四条:① 没配 Chrome 时**禁掉并说清楚该去配什么**(不说的话主人只会觉得按钮坏了);
 * ② 截完切过去看的是那张图,不是 iframe;③ **草稿改了要说这张过期了** —— 悄悄挂着一张
 * 旧图,作者会拿它当「改完的样子」;④ 超过最大高度要说出来(出图那头会静默回落默认皮肤)。
 */
describe("皮肤预览栏 · 最终效果", () => {
	const SHOT = {
		ok: true,
		dataUrl: "data:image/jpeg;base64,ZmFrZQ==",
		width: 600,
		height: 400,
		overHeight: false,
		warnings: [] as string[],
		scene: "streaming",
	};

	/** 预览走 `/preview`、截图走 `/screenshot` —— 同一个 `api.post`,按 url 分流。 */
	function mockBoth(shot: Record<string, unknown> = SHOT): void {
		vi.mocked(api.post).mockImplementation(async (url: string) =>
			url.endsWith("/screenshot") ? shot : OK,
		);
	}

	const shotBtn = () => screen.getByRole("button", { name: /最终效果/ }) as HTMLButtonElement;

	it.each([
		["en", "Final result", "The rendering browser is not configured."],
		["ja", "最終イメージ", "描画用ブラウザーが設定されていません。"],
		["zh-TW", "最終效果", "尚未設定卡片繪製用瀏覽器。"],
	] as const)(
		"%s missing-renderer guidance keeps live preview usable and does not send a screenshot request",
		async (locale, final, hint) => {
			mockBoth();
			vi.mocked(api.get).mockResolvedValue({ enabled: false });
			renderPane();
			await tick();
			act(() => i18n.set({ locale, voice: "plain" }));
			expect(screen.getByText(hint, { exact: false })).toBeTruthy();
			expect(screen.getByText(/BN_CHROME_PATH \/ BN_CHROME_ENDPOINT/)).toBeTruthy();
			const button = screen.getByRole("button", { name: final }) as HTMLButtonElement;
			expect(button.disabled).toBe(true);
			await act(async () => {
				button.click();
			});
			expect(vi.mocked(api.post).mock.calls.some(([url]) => url.endsWith("/screenshot"))).toBe(
				false,
			);
			expect(frame()?.getAttribute("srcdoc")).toContain("画好了");
		},
	);

	it.each([
		[
			"en",
			"Final result",
			"Back to live preview",
			"Check these warnings before saving:",
			"Preview could not be updated:",
			"Could not capture final result: Original shot 原文",
			"Card height 9999px exceeds the limit. Push rendering will fall back to the default skin; reduce the height first.",
		],
		[
			"ja",
			"最終イメージ",
			"リアルタイムプレビューに戻る",
			"保存前に次の警告を確認してください：",
			"プレビューを更新できません：",
			"最終イメージを作成できません：Original shot 原文",
			"カードの高さ9999pxは上限を超えています。通知用の描画では既定スキンに戻るため、先に高さを調整してください。",
		],
		[
			"zh-TW",
			"最終效果",
			"返回即時預覽",
			"儲存前請留意以下警告：",
			"無法更新預覽：",
			"最終效果截圖失敗：Original shot 原文",
			"這張卡片高 9999px，超過高度上限；推播繪製時會改用預設外觀，請先調整高度。",
		],
	] as const)(
		"%s preview feedback preserves raw warnings, issues and the last successful HTML",
		async (locale, final, back, warnings, rejected, failed, tooTall) => {
			let failPreview = false;
			let failShot = false;
			vi.mocked(api.get).mockResolvedValue({ enabled: true });
			vi.mocked(api.post).mockImplementation(async (url: string) => {
				if (url.endsWith("/screenshot"))
					return failShot
						? { ok: false, code: "unavailable", message: "Original shot 原文" }
						: { ...SHOT, height: 9999, overHeight: true };
				if (failPreview)
					throw new FakeApiError(
						400,
						{
							code: "invalid",
							issues: [{ message: "Original issue A 原文" }, { message: "Original issue B 原文" }],
						},
						"Original summary",
					);
				return { ...OK, warnings: ["Original warning 原文"] };
			});
			const view = renderPane({ v: 1 });
			await tick();
			act(() => i18n.set({ locale, voice: "plain" }));
			expect(screen.getByText(warnings)).toBeTruthy();
			expect(screen.getByText("Original warning 原文")).toBeTruthy();
			await act(async () => {
				screen.getByRole("button", { name: final }).click();
			});
			await tick();
			expect(screen.getByText(tooTall)).toBeTruthy();
			await act(async () => {
				screen.getByRole("button", { name: back }).click();
			});
			failPreview = true;
			view.rerender(
				<QueryClientProvider client={new QueryClient()}>
					<SkinPreviewPane
						skinId="neon"
						kind="live"
						scene="streaming"
						manifest={{ v: 2 }}
						boxWidth={600}
					/>
				</QueryClientProvider>,
			);
			await tick();
			await tick(0);
			expect(screen.getByText(rejected)).toBeTruthy();
			for (const issue of ["Original issue A 原文", "Original issue B 原文"])
				expect(screen.getByText(issue)).toBeTruthy();
			expect(frame()?.getAttribute("srcdoc")).toContain("画好了");
			failShot = true;
			await act(async () => {
				screen.getByRole("button", { name: final }).click();
			});
			await tick();
			expect(screen.getByText(failed)).toBeTruthy();
			expect(frame()).not.toBeNull();
		},
	);

	it.each([
		[
			"en",
			"Live preview",
			"Final result",
			"Back to live preview",
			"Skin preview",
			"Card width 600; displayed at 50% to fit this column.",
			"This draft has changed since the screenshot. It shows the previous version; select Final result again.",
		],
		[
			"ja",
			"リアルタイムプレビュー",
			"最終イメージ",
			"リアルタイムプレビューに戻る",
			"スキンのプレビュー",
			"カード幅 600。この欄に収まるよう50%に縮小して表示しています。",
			"撮影後に下書きが変更されました。この画像は前の版です。「最終イメージ」をもう一度選んでください。",
		],
		[
			"zh-TW",
			"即時預覽",
			"最終效果",
			"返回即時預覽",
			"外觀預覽",
			"卡片寬度 600；以 50% 縮放顯示，以符合此欄寬度。",
			"截圖後草稿已變更，目前圖片為上一版；請再次點選「最終效果」。",
		],
	] as const)(
		"%s preview modes translate without redrawing source HTML on a language-only change",
		async (locale, title, final, back, frameTitle, scaled, stale) => {
			mockBoth();
			vi.mocked(api.get).mockResolvedValue({ enabled: true });
			const view = renderPane({ v: 1 }, 300);
			await tick();
			const original = frame();
			act(() => i18n.set({ locale, voice: "plain" }));
			expect(screen.getByText(title)).toBeTruthy();
			expect(original?.title).toBe(frameTitle);
			expect(original?.getAttribute("srcdoc")).toContain("画好了");
			expect(screen.getByText(scaled)).toBeTruthy();
			expect(api.post).toHaveBeenCalledTimes(1);
			await act(async () => {
				screen.getByRole("button", { name: final }).click();
			});
			await tick();
			expect(screen.getByRole("img", { name: final }).getAttribute("src")).toBe(SHOT.dataUrl);
			expect(frame()).toBeNull();
			view.rerender(
				<QueryClientProvider client={new QueryClient()}>
					<SkinPreviewPane
						skinId="neon"
						kind="live"
						scene="streaming"
						manifest={{ v: 2 }}
						boxWidth={300}
					/>
				</QueryClientProvider>,
			);
			expect(screen.getByText(stale)).toBeTruthy();
			await act(async () => {
				screen.getByRole("button", { name: back }).click();
			});
			expect(frame()).not.toBeNull();
			expect(document.querySelector("img")).toBeNull();
		},
	);

	it("没配 Chrome → 钮禁着,并且说出该去配什么", async () => {
		mockBoth();
		vi.mocked(api.get).mockResolvedValue({ enabled: false, source: null, persistable: false });
		renderPane();
		await tick();

		expect(shotBtn().disabled).toBe(true);
		expect(screen.getByText(/BN_CHROME_PATH/)).toBeTruthy();
	});

	it("配了 Chrome → 按一下截一张,显示的是图不是 iframe", async () => {
		mockBoth();
		vi.mocked(api.get).mockResolvedValue({ enabled: true, source: null, persistable: false });
		renderPane();
		await tick();

		expect(shotBtn().disabled).toBe(false);
		await act(async () => {
			shotBtn().click();
		});
		await tick();

		const img = document.querySelector("img") as HTMLImageElement | null;
		expect(img?.getAttribute("src")).toBe(SHOT.dataUrl);
		expect(frame()).toBeNull();

		const [url, body] = vi.mocked(api.post).mock.calls.at(-1) as [string, Record<string, unknown>];
		// 皮肤 id 在路径里,不在请求体里(ADR-0036)。
		expect(url).toBe("/api/cards/skins/neon/screenshot");
		expect(body).toMatchObject({ kind: "live", scene: "streaming" });
		expect(body).not.toHaveProperty("skinId");
	});

	it("长卡的截图整张摊开 → 不在一个限高的小窗里滚", async () => {
		mockBoth({ ...SHOT, height: 1800 });
		vi.mocked(api.get).mockResolvedValue({ enabled: true, source: null, persistable: false });
		renderPane();
		await tick();
		await act(async () => {
			shotBtn().click();
		});
		await tick();

		const img = document.querySelector("img") as HTMLImageElement;
		expect(img.parentElement?.style.maxHeight).toBe("");
		expect(img.parentElement?.className).not.toMatch(/overflow-(auto|y-)/);
	});

	it("草稿改了 → 那张图当场标成过期,别让人拿它当改完的样子", async () => {
		mockBoth();
		vi.mocked(api.get).mockResolvedValue({ enabled: true, source: null, persistable: false });
		const { rerender } = renderPane({ v: 1 });
		await tick();
		await act(async () => {
			shotBtn().click();
		});
		await tick();
		expect(screen.queryByText(/这张是上一版/)).toBeNull();

		rerender(
			<QueryClientProvider client={new QueryClient()}>
				<SkinPreviewPane
					skinId="neon"
					kind="live"
					scene="streaming"
					manifest={{ v: 2 }}
					boxWidth={600}
				/>
			</QueryClientProvider>,
		);
		await tick();
		expect(screen.getByText(/这张是上一版/)).toBeTruthy();
	});

	it("这一趟渲染没成(200 + 失败那一支)→ 把原话说出来,不是静静弹回按钮", async () => {
		// 从前 `onSuccess: r => r.ok && setSnap(...)`:失败那支落进 onSuccess 被丢掉,主人只看到按钮弹回来。
		mockBoth({ ok: false, code: "unavailable", message: "卡片截图失败：Chrome 崩了" });
		vi.mocked(api.get).mockResolvedValue({ enabled: true, source: null, persistable: false });
		renderPane();
		await tick();
		await act(async () => {
			shotBtn().click();
		});
		await tick();

		expect(screen.getByText(/最终效果没截出来:卡片截图失败：Chrome 崩了/)).toBeTruthy();
		// 没有图可摆,实时预览那张还在。
		expect(document.querySelector("img")).toBeNull();
		expect(frame()).not.toBeNull();
	});

	it("请求被拒(非 2xx,如草稿没过装包门)→ 说出概括与逐条原因", async () => {
		vi.mocked(api.post).mockImplementation(async (url: string) => {
			if (!url.endsWith("/screenshot")) return OK;
			throw new FakeApiError(
				400,
				{
					code: "invalid",
					message: "这版草稿没通过检查（共 2 条）",
					issues: [{ message: "甲不行" }, { message: "乙不行" }],
				},
				"这版草稿没通过检查（共 2 条）",
			);
		});
		vi.mocked(api.get).mockResolvedValue({ enabled: true, source: null, persistable: false });
		renderPane();
		await tick();
		await act(async () => {
			shotBtn().click();
		});
		await tick();

		expect(
			screen.getByText("最终效果没截出来:这版草稿没通过检查（共 2 条）：甲不行；乙不行"),
		).toBeTruthy();
	});

	it("超过最大高度 → 照样给看,但把「出图时会回落默认皮肤」说出来", async () => {
		mockBoth({ ...SHOT, height: 9999, overHeight: true });
		vi.mocked(api.get).mockResolvedValue({ enabled: true, source: null, persistable: false });
		renderPane();
		await tick();
		await act(async () => {
			shotBtn().click();
		});
		await tick();

		expect(screen.getByText(/回落/)).toBeTruthy();
	});
});

it.each([
	[
		"ja",
		"ご主人様、リアルタイムプレビューは、送信画像とフォントなどの細部が違うことがあります。「最終イメージ」で実際の仕上がりをご確認くださいね。",
		"ご主人様、描画用ブラウザーが未設定なので、まだ撮影できませんよ。システム設定でブラウザーを指定するか、環境変数 BN_CHROME_PATH / BN_CHROME_ENDPOINT を設定してくださいね。下のリアルタイムプレビューはそのまま使えます。",
		"ご主人様、選択枠は配信画像には入りませんよ。",
		"最終イメージ",
	],
	[
		"zh-TW",
		"主人，即時預覽的字型等細節可能和推播圖片不同喔，請用「最終效果」核對實際出圖。",
		"主人，還沒設定繪製用瀏覽器，所以目前不能截圖喔。請到系統設定指定瀏覽器，或設定環境變數 BN_CHROME_PATH / BN_CHROME_ENDPOINT；下面的即時預覽仍可使用。",
		"主人，選取框不會出現在推播圖片裡喔。",
		"最終效果",
	],
] as const)(
	"%s 女仆预览说明保留实时画面，未配置浏览器不能截图",
	async (locale, subtitle, noChrome, selection, final) => {
		vi.mocked(api.get).mockResolvedValue({ enabled: false });
		renderPane();
		await tick();
		act(() => i18n.set({ locale, voice: "maid" }));
		for (const hint of [subtitle, noChrome, selection]) expect(screen.getByText(hint)).toBeTruthy();
		expect(frame()?.getAttribute("srcdoc")).toContain("画好了");
		const button = screen.getByRole("button", { name: final }) as HTMLButtonElement;
		expect(button.disabled).toBe(true);
		await act(async () => button.click());
		expect(api.post).toHaveBeenCalledTimes(1);
		expect(vi.mocked(api.post).mock.calls.some(([url]) => url.endsWith("/screenshot"))).toBe(false);
	},
);

it.each([
	[
		"ja",
		"ご主人様、この欄には幅600pxのカードが収まらないので、50%に縮小してお見せしていますよ。",
		"ご主人様、このカードは高さ9999pxで上限を超えています。実際の描画は失敗して既定スキンに戻るので、先に高さを調整してくださいね。",
		"ご主人様、撮影後に下書きが変わりました。この画像は前の版ですよ。「最終イメージ」をもう一度選んでくださいね。",
		"最終イメージ",
	],
	[
		"zh-TW",
		"主人，這欄放不下寬 600px 的卡片，先縮到 50% 給您看喔。",
		"主人，這張卡高 9999 px，超過上限了，實際出圖會失敗並回退至預設外觀，請先調整高度喔。",
		"主人，截圖後草稿又改過了，這張是上一版喔，請再按一次「最終效果」。",
		"最終效果",
	],
] as const)(
	"%s 女仆缩放、超高与过期提示保留上一张截图，不自动重截",
	async (locale, scaled, tooTall, stale, final) => {
		const shot = {
			ok: true,
			dataUrl: "data:image/jpeg;base64,ZmFrZQ==",
			width: 600,
			height: 9999,
			overHeight: true,
			warnings: [],
			scene: "streaming",
		};
		vi.mocked(api.post).mockImplementation(async (url) =>
			url.endsWith("/screenshot") ? shot : OK,
		);
		vi.mocked(api.get).mockResolvedValue({ enabled: true });
		const qc = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
		const view = render(
			<QueryClientProvider client={qc}>
				<SkinPreviewPane
					skinId="neon"
					kind="live"
					scene="streaming"
					manifest={{ v: 1 }}
					boxWidth={300}
				/>
			</QueryClientProvider>,
		);
		await tick();
		act(() => i18n.set({ locale, voice: "maid" }));
		expect(screen.getByText(scaled)).toBeTruthy();
		expect(api.post).toHaveBeenCalledTimes(1);
		await act(async () => screen.getByRole("button", { name: final }).click());
		await tick();
		expect(screen.getByText(tooTall)).toBeTruthy();
		expect(screen.getByRole("img", { name: final }).getAttribute("src")).toBe(shot.dataUrl);
		view.rerender(
			<QueryClientProvider client={qc}>
				<SkinPreviewPane
					skinId="neon"
					kind="live"
					scene="streaming"
					manifest={{ v: 2 }}
					boxWidth={300}
				/>
			</QueryClientProvider>,
		);
		expect(screen.getByText(stale)).toBeTruthy();
		await tick();
		expect(screen.getByRole("img", { name: final }).getAttribute("src")).toBe(shot.dataUrl);
		expect(
			vi.mocked(api.post).mock.calls.filter(([url]) => url.endsWith("/screenshot")),
		).toHaveLength(1);
	},
);
