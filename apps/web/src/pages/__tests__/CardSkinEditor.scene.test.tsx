// @vitest-environment jsdom

/** 场景、样式、源码和预览共享同一份编辑草稿。 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

vi.mock("../../services/api", () => ({
	api: { get: vi.fn(), post: vi.fn(), put: vi.fn() },
	ApiError: class extends Error {},
}));

import { i18n } from "../../i18n";
import { api } from "../../services/api";
import { useAiChatStore } from "../../store/aiChat";
import CardSkinEditor from "../CardSkinEditor";

// This scenario uses Chinese UI; it must not depend on untranslated fallbacks.
beforeEach(() => {
	i18n.set({ locale: "zh-CN", voice: "plain" });
});

/** 动态卡摆三块:头像共有,图廊只属图文,视频封面只属视频投稿。 */
const MANIFEST = {
	schemaVersion: 2,
	name: "霓虹",
	cards: {
		post: {
			width: 600,
			css: "",
			blocks: [
				{
					id: "avatar",
					kind: "builtin",
					builtin: "creatorAvatar",
					grid: { row: 1, column: 1, span: 3 },
				},
				{ id: "pics", kind: "builtin", builtin: "images", grid: { row: 2, column: 1, span: 12 } },
				{
					id: "video-cover",
					kind: "builtin",
					builtin: "videoCover",
					grid: { row: 2, column: 1, span: 12, rowSpan: 3 },
				},
			],
		},
	},
};

function mockApi(manifest: unknown = MANIFEST, builtin = false, beforeWorkshop?: unknown): void {
	vi.mocked(api.get).mockImplementation((url: string) => {
		if (url === "/api/settings")
			return Promise.resolve({
				core: {
					ai: {
						activeProfile: "p",
						providers: {
							p: { provider: "custom", apiKey: "***", baseUrl: "https://example.test", model: "m" },
						},
					},
				},
			});
		if (url === "/api/sources")
			return Promise.resolve({
				sources: ["alpha", "beta", "paused"].map((key) => ({
					key,
					status: key === "paused" ? "stopped" : "running",
					descriptor: {
						label: key,
						supportedFeatures: ["post", "liveEnd"],
						supportedExtras: key === "alpha" ? [] : ["wordcloud"],
					},
				})),
			});
		if (url === "/api/cards/skins") {
			return Promise.resolve({
				skins: [{ id: "neon", name: "霓虹", builtin, updatedAt: 0, knobs: [] }],
				active: "neon",
				fallbacks: [],
			});
		}
		if (url === "/api/cards/skins/neon")
			return Promise.resolve({ manifest: structuredClone(manifest), beforeWorkshop });
		return Promise.resolve({});
	});
	vi.mocked(api.post).mockResolvedValue({
		html: "<html><body>卡</body></html>",
		width: 600,
		warnings: [],
		scene: "text",
	});
}

function renderEditor(initial = "/cards/skins/neon") {
	const qc = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	return render(
		<QueryClientProvider client={qc}>
			<MemoryRouter initialEntries={[initial]}>
				<Routes>
					<Route path="/chat" element={<p>工坊</p>} />
					<Route path="/cards/skins/:id" element={<CardSkinEditor />} />
				</Routes>
			</MemoryRouter>
		</QueryClientProvider>,
	);
}

const blockEl = (id: string) =>
	document.querySelector(`[data-block-id="${id}"]`) as HTMLElement | null;

/** 切到动态卡,等内容列表画出共有的那块。 */
async function openDynamic() {
	mockApi();
	renderEditor();
	await waitFor(() => expect(screen.getByRole("button", { name: /作品/ })).toBeTruthy());
	fireEvent.click(screen.getByRole("button", { name: /作品/ }));
	await waitFor(() => expect(blockEl("avatar")).toBeTruthy());
}

beforeEach(() => {
	vi.clearAllMocks();
});
afterEach(() => cleanup());

describe("编辑器 · 内容列表跟着场景的接线", () => {
	it("默认在纯文字那场:两块独有的都不露面;切到图文只见图廊,切到视频投稿只见封面", async () => {
		await openDynamic();
		expect(blockEl("pics")).toBeNull();
		expect(blockEl("video-cover")).toBeNull();

		fireEvent.click(screen.getByRole("button", { name: "图文" }));
		expect(blockEl("pics")).toBeTruthy();
		expect(blockEl("video-cover")).toBeNull();

		fireEvent.click(screen.getByRole("button", { name: "视频投稿" }));
		expect(blockEl("video-cover")).toBeTruthy();
		expect(blockEl("pics")).toBeNull();
	});

	it("选中的块在新的那一场不露面 → 放掉选中;共有块的选中跟着走", async () => {
		await openDynamic();
		fireEvent.click(screen.getByRole("button", { name: "图文" }));
		fireEvent.click(blockEl("pics") as HTMLElement);
		expect(blockEl("pics")?.getAttribute("aria-pressed")).toBe("true");

		fireEvent.click(screen.getByRole("button", { name: "视频投稿" }));
		// 图廊没了,选中也放掉:检查器回到「点一个块」那句空态,而不是对着一个内容列表上
		// 找不到的块。(只查内容列表上「没有选中的块」是空断言 —— 块都不在了,当然没有。)
		expect(screen.getByText(/在预览或列表中选择一个块/)).toBeTruthy();

		fireEvent.click(blockEl("avatar") as HTMLElement);
		fireEvent.click(screen.getByRole("button", { name: "转发" }));
		expect(blockEl("avatar")?.getAttribute("aria-pressed")).toBe("true");
	});
});

it("updates editor card labels after locale changes without switching the card or saving", async () => {
	await openDynamic();
	const selected = screen.getByRole("button", { name: "作品" });
	const previous = i18n.state();
	try {
		for (const [locale, name] of [
			["en", "Post"],
			["ja", "投稿"],
			["zh-TW", "作品"],
		] as const) {
			await act(async () => {
				i18n.set({ locale, voice: "plain" });
			});
			expect(screen.getByRole("button", { name })).toBe(selected);
			expect(selected.getAttribute("aria-pressed")).toBe("true");
			expect(blockEl("avatar")).toBeTruthy();
		}
		expect(api.put).not.toHaveBeenCalled();
	} finally {
		await act(async () => {
			i18n.set(previous);
		});
	}
});

it("词云卡能切换直播来源，切到跨平台榜单时不沿用词云来源", async () => {
	mockApi({ ...MANIFEST, schemaVersion: 3 });
	renderEditor();
	fireEvent.click(await screen.findByRole("button", { name: /词云/ }));
	fireEvent.click(await screen.findByText("beta"));
	expect(screen.queryByText("alpha")).toBeNull();
	expect(screen.queryByText("paused")).toBeNull();
	await waitFor(() =>
		expect(vi.mocked(api.post)).toHaveBeenCalledWith(
			"/api/cards/skins/neon/preview",
			expect.objectContaining({ sourceKey: "beta", kind: "wordcloud" }),
		),
	);
	expect(screen.queryByRole("button", { name: /锐评榜单|单人锐评/ })).toBeNull();
	fireEvent.click(screen.getByRole("button", { name: "锐评" }));
	expect(screen.getByRole("button", { name: "锐评", pressed: true })).toBeTruthy();
	expect(screen.getByRole("button", { name: "锐评榜单", pressed: true })).toBeTruthy();
	expect(screen.getByRole("button", { name: "单人锐评", pressed: false })).toBeTruthy();
	await waitFor(() =>
		expect(vi.mocked(api.post)).toHaveBeenCalledWith(
			"/api/cards/skins/neon/preview",
			expect.objectContaining({ sourceKey: undefined, kind: "roastBoard" }),
		),
	);
});

it("从单人锐评直达链接切换场景，保留源码模式和两个独立模板", async () => {
	const board = { width: 600, blocks: [], css: "", template: "<p>{report.days}</p>" };
	const solo = { ...board, template: "<p>{report.verdict}</p>" };
	const manifest = { ...MANIFEST, schemaVersion: 3, cards: { roastBoard: board, roastSolo: solo } };
	mockApi(manifest);
	renderEditor("/cards/skins/neon?kind=roastSolo");
	fireEvent.click(await screen.findByText("内容与源码"));
	fireEvent.click(screen.getByRole("button", { name: "锐评", pressed: true }));
	expect(screen.getByRole("button", { name: "单人锐评", pressed: true })).toBeTruthy();
	await waitFor(() =>
		expect(api.post).toHaveBeenCalledWith(
			"/api/cards/skins/neon/preview",
			expect.objectContaining({ kind: "roastSolo", scene: "default" }),
		),
	);
	const template = "<h2>{report.verdict}</h2>";
	fireEvent.change(screen.getByRole("textbox", { name: "roastSolo.html" }), {
		target: { value: template },
	});
	fireEvent.click(screen.getByRole("button", { name: "锐评榜单" }));
	expect(screen.getByRole<HTMLTextAreaElement>("textbox", { name: "roastBoard.html" }).value).toBe(
		board.template,
	);
	await waitFor(() =>
		expect(api.post).toHaveBeenCalledWith(
			"/api/cards/skins/neon/preview",
			expect.objectContaining({ kind: "roastBoard", scene: "default" }),
		),
	);
	fireEvent.click(screen.getByRole("button", { name: "单人锐评" }));
	expect(screen.getByRole<HTMLTextAreaElement>("textbox", { name: "roastSolo.html" }).value).toBe(
		template,
	);
	fireEvent.click(screen.getByRole("button", { name: "保存" }));
	await waitFor(() =>
		expect(api.put).toHaveBeenCalledWith("/api/cards/skins/neon", {
			...manifest,
			cards: { roastBoard: board, roastSolo: { ...solo, template } },
		}),
	);
});

it("只提供单人锐评的皮肤打开锐评时直接选中已有的场景", async () => {
	mockApi({
		...MANIFEST,
		schemaVersion: 3,
		cards: { roastSolo: { width: 500, blocks: [], css: "", template: "<p>{report.verdict}</p>" } },
	});
	renderEditor("/cards/skins/neon?kind=change");
	fireEvent.click(await screen.findByRole("button", { name: "直播封面变更" }));
	expect(screen.getAllByRole("button", { name: /变更$/ })).toHaveLength(7);
	await waitFor(() =>
		expect(api.post).toHaveBeenCalledWith(
			"/api/cards/skins/neon/preview",
			expect.objectContaining({ kind: "change", scene: "live-cover" }),
		),
	);
	fireEvent.click(screen.getByRole("button", { name: "锐评" }));
	expect(screen.getByRole("button", { name: "单人锐评", pressed: true })).toBeTruthy();
	expect(screen.queryByRole("button", { name: "直播封面变更" })).toBeNull();
	fireEvent.click(screen.getByRole("button", { name: "锐评榜单" }));
	expect(screen.getByRole("button", { name: "锐评榜单", pressed: true })).toBeTruthy();
	expect(screen.getByRole("button", { name: "内容与源码", pressed: true })).toBeTruthy();
});

it("新版工作台按属性继承，来源与对照不进入撤销记录和保存内容", async () => {
	mockApi({ ...MANIFEST, schemaVersion: 3 });
	renderEditor();
	fireEvent.click(await screen.findByRole("button", { name: /作品/ }));
	fireEvent.click(await screen.findByRole("button", { name: "头像" }));
	const radius = () => screen.getByRole("spinbutton", { name: "圆角" }) as HTMLInputElement;
	fireEvent.change(radius(), { target: { value: "18" } });
	fireEvent.click(screen.getByText("仅作品卡"));
	expect(radius().value).toBe("18");
	fireEvent.change(radius(), { target: { value: "6" } });
	fireEvent.click(screen.getByText("beta"));
	expect(screen.queryByText("paused")).toBeNull();
	fireEvent.click(screen.getByRole("button", { name: "撤销" }));
	expect(radius().value).toBe("18");
	await waitFor(() =>
		expect(vi.mocked(api.post)).toHaveBeenCalledWith(
			"/api/cards/skins/neon/preview",
			expect.objectContaining({ sourceKey: "beta", kind: "post" }),
		),
	);
	fireEvent.click(screen.getByRole("button", { name: "重做" }));
	expect(radius().value).toBe("6");
	fireEvent.click(screen.getByText("多来源对照"));
	await waitFor(() =>
		expect(vi.mocked(api.post)).toHaveBeenCalledWith(
			"/api/cards/skins/neon/preview",
			expect.objectContaining({ sourceKey: "alpha", sample: "full" }),
		),
	);
	fireEvent.click(screen.getByText("调样式"));
	fireEvent.click(screen.getByRole("button", { name: "恢复圆角" }));
	expect(radius().value).toBe("18");
	fireEvent.click(screen.getByRole("button", { name: "保存" }));
	await waitFor(() =>
		expect(api.put).toHaveBeenCalledWith("/api/cards/skins/neon", {
			...MANIFEST,
			schemaVersion: 3,
			styles: { all: { avatar: { radius: 18 } } },
		}),
	);
});
it.each([false, true])("从预览点选图标不会拖动或改变既有分组 %s", async (grouped) => {
	const populate = (e: Event) => {
		if (!(e.target instanceof HTMLIFrameElement) || !e.target.contentDocument) return;
		const doc = e.target.contentDocument;
		// jsdom 不加载 srcdoc。用渲染器的格子结构和预设尺寸模拟一次取到的预览。
		doc.body.innerHTML = `<div data-bn="frame"><div data-bn="glass" style="display:grid;grid-template-columns:${"40px ".repeat(12)};grid-template-rows:50px">
 <div data-cell="likes"><div data-block="likeCount"><div data-bn="text"><svg data-bn="icon"><path/></svg><span>0</span></div></div></div></div></div>`;
	};
	document.addEventListener("load", populate, true);
	const count = {
		id: "likes",
		kind: "builtin",
		builtin: "likeCount",
		grid: { row: 4, column: 1, span: 3 },
	};
	mockApi({
		...MANIFEST,
		schemaVersion: 3,
		cards: {
			post: {
				...MANIFEST.cards.post,
				blocks: [
					...MANIFEST.cards.post.blocks,
					count,
					{
						...count,
						id: "saved",
						builtin: "saveCount",
						grid: { row: 4, column: 9, span: 3 },
					},
				],
				...(grouped ? { groups: [{ members: ["likes", "saved"], layout: "even" }] } : {}),
			},
		},
	});
	renderEditor();
	fireEvent.click(await screen.findByRole("button", { name: /作品/ }));
	await waitFor(() => expect(document.querySelector("iframe")).toBeTruthy());
	const frame = document.querySelector("iframe") as HTMLIFrameElement;
	const doc = frame.contentDocument as Document;
	if (!doc.querySelector("path")) fireEvent.load(frame);
	document.removeEventListener("load", populate, true);
	const path = doc.querySelector("path") as Element;
	fireEvent.click(path);
	expect(doc.querySelector("[data-studio-picked]")?.getAttribute("data-bn")).toBe("icon");
	expect(doc.querySelector("[data-studio-handle]")).toBeNull();
	fireEvent.pointerDown(path);
	fireEvent.pointerMove(doc, { clientX: 145 });
	fireEvent.pointerUp(doc);
	expect(screen.getByRole("button", { name: "撤销" }).matches(":disabled")).toBe(true);
	fireEvent.click(screen.getByLabelText("净图"));
	expect(doc.querySelector("[data-studio-picked]")).toBeNull();
	expect(screen.getByRole("button", { name: "保存" }).matches(":disabled")).toBe(true);
});

it("只请求创建新版副本，原件未保存时禁用升级", async () => {
	await openDynamic();
	const button = screen.getByRole("button", { name: "复制为新版" });
	fireEvent.click(screen.getByText("卡片外框"));
	const field = screen.getByLabelText(/卡宽/);
	fireEvent.change(field, { target: { value: 4 } });
	expect(button.hasAttribute("disabled")).toBe(true);
	fireEvent.click(screen.getByRole("button", { name: "撤销" }));
	vi.mocked(api.post).mockResolvedValue({ id: "new-skin" });
	fireEvent.click(button);
	await waitFor(() =>
		expect(api.post).toHaveBeenCalledWith("/api/cards/skins/neon/duplicate", { upgrade: true }),
	);
	expect(api.put).not.toHaveBeenCalled();
});

it("切到没有对应挂点的卡种后选中底板", async () => {
	mockApi({ ...MANIFEST, schemaVersion: 3 });
	renderEditor();
	fireEvent.click(await screen.findByRole("button", { name: /作品/ }));
	fireEvent.click(await screen.findByRole("button", { name: "头像" }));
	fireEvent.click(screen.getByRole("button", { name: /^直播/ }));
	expect(screen.getByRole("button", { name: "内容底板" }).getAttribute("aria-pressed")).toBe(
		"true",
	);
});

it("内置新版皮肤可以直接复制，检查器只读，不能误改后禁用复制", async () => {
	mockApi({ ...MANIFEST, schemaVersion: 3 }, true);
	renderEditor();
	fireEvent.click(await screen.findByRole("button", { name: /作品/ }));
	fireEvent.click(await screen.findByRole("button", { name: "头像" }));
	fireEvent.click(screen.getByText("内容与源码"));
	fireEvent.click(screen.getByText("卡片外框"));
	const positions = screen.getAllByRole("spinbutton");
	expect(positions.every((el) => el.matches(":disabled"))).toBe(true);
	expect(screen.queryByText(/请先回资源库/)).toBeNull();
	expect(screen.getByRole("button", { name: "创建可编辑副本" }).matches(":disabled")).toBe(false);
});

it("只改选中块的样式，切回全局或撤销时不串改", async () => {
	mockApi({
		...MANIFEST,
		schemaVersion: 3,
		styles: { all: { avatar: { radius: 18 } }, post: { avatar: { radius: 15 } } },
	});
	renderEditor();
	fireEvent.click(await screen.findByRole("button", { name: /作品/ }));
	fireEvent.click(await screen.findByRole("button", { name: "头像" }));
	fireEvent.click(screen.getByText("仅此块"));
	const radius = () => screen.getByRole("spinbutton", { name: "圆角" }) as HTMLInputElement;
	expect(radius().value).toBe("15");
	fireEvent.change(radius(), { target: { value: "7" } });
	fireEvent.click(screen.getByText("仅作品卡"));
	expect(radius().value).toBe("15");
	fireEvent.click(screen.getByText("仅此块"));
	expect(radius().value).toBe("7");
	fireEvent.click(screen.getByRole("button", { name: "恢复圆角" }));
	expect(radius().value).toBe("15");
	fireEvent.click(screen.getByRole("button", { name: "撤销" }));
	fireEvent.click(screen.getByRole("button", { name: "保存" }));
	await waitFor(() =>
		expect(api.put).toHaveBeenCalledWith(
			"/api/cards/skins/neon",
			expect.objectContaining({
				cards: {
					post: {
						...MANIFEST.cards.post,
						blocks: [
							{ ...MANIFEST.cards.post.blocks[0], styles: { avatar: { radius: 7 } } },
							...MANIFEST.cards.post.blocks.slice(1),
						],
					},
				},
			}),
		),
	);
});

it("已有自由排版只在预览显示，编辑圆角、间距、撤销都不改变图层几何", async () => {
	const layers = [
		{ id: "hero", layout: { mode: "free" }, height: 280 },
		{ id: "avatar", parent: "hero", pin: { x: 10, y: 20 }, width: 44, height: 44 },
		{ id: "pics" },
		{ id: "video-cover" },
	];
	const canvas = { layout: { mode: "column", gap: 6 }, layers };
	const post = { ...MANIFEST.cards.post, canvas };
	mockApi({ ...MANIFEST, schemaVersion: 3, cards: { post } });
	renderEditor();
	fireEvent.click(await screen.findByRole("button", { name: /作品/ }));
	expect(screen.queryByText("调布局")).toBeNull();
	fireEvent.click(await screen.findByRole("button", { name: "头像" }));
	fireEvent.change(screen.getByRole("spinbutton", { name: "圆角" }), { target: { value: "12" } });
	fireEvent.click(screen.getByText("内容与源码"));
	fireEvent.click(screen.getByText("卡片外框"));
	fireEvent.change(screen.getByRole("spinbutton", { name: /^间距/ }), { target: { value: "16" } });
	fireEvent.click(screen.getByRole("button", { name: "撤销" }));
	expect(screen.getByRole<HTMLInputElement>("spinbutton", { name: /^间距/ }).value).toBe("6");
	fireEvent.click(screen.getByRole("button", { name: "重做" }));
	fireEvent.click(screen.getByRole("button", { name: "保存" }));
	await waitFor(() =>
		expect(api.put).toHaveBeenCalledWith(
			"/api/cards/skins/neon",
			expect.objectContaining({
				cards: { post: { ...post, canvas: { ...canvas, layout: { mode: "column", gap: 16 } } } },
				styles: { all: { avatar: { radius: 12 } } },
			}),
		),
	);
});

it("从工坊打开作品卡，撤销未保存的微调后才能交给 AI 改副本", async () => {
	mockApi({ ...MANIFEST, schemaVersion: 3 });
	renderEditor("/cards/skins/neon?kind=post");
	fireEvent.click(await screen.findByRole("button", { name: "头像" }));
	const open = () => screen.getByRole("button", { name: "在工坊改副本" });
	fireEvent.change(screen.getByRole("spinbutton", { name: "圆角" }), { target: { value: "12" } });
	expect(open().matches(":disabled")).toBe(true);
	fireEvent.click(screen.getByRole("button", { name: "撤销" }));
	fireEvent.click(open());
	await screen.findByText("工坊");
	expect(useAiChatStore.getState().workshopDraft).toEqual({
		skinTarget: "card",
		brief: expect.stringMatching(/neon.*post.*副本/),
	});
	expect(api.put).not.toHaveBeenCalled();
});

it("长文预览保留来源与场景，也不产生需要保存或撤销的修改", async () => {
	mockApi({ ...MANIFEST, schemaVersion: 3 });
	renderEditor("/cards/skins/neon?kind=post");
	fireEvent.click(await screen.findByText("beta"));
	fireEvent.click(screen.getByText("长文"));
	await waitFor(() =>
		expect(api.post).toHaveBeenCalledWith(
			"/api/cards/skins/neon/preview",
			expect.objectContaining({ kind: "post", scene: "text", sourceKey: "beta", sample: "long" }),
		),
	);
	expect(screen.getByRole("button", { name: "撤销" }).matches(":disabled")).toBe(true);
	expect(screen.getByRole("button", { name: "保存" }).matches(":disabled")).toBe(true);
});

it("一次撤销整轮 AI 改动只回到本地草稿，可以重做或手动保存", async () => {
	const original = { ...MANIFEST, schemaVersion: 3, styles: { all: { avatar: { radius: 8 } } } };
	mockApi({ ...original, styles: { all: { avatar: { radius: 24 } } } }, false, original);
	renderEditor("/cards/skins/neon?kind=post");
	fireEvent.click(await screen.findByRole("button", { name: "头像" }));
	const radius = () => (screen.getByRole("spinbutton", { name: "圆角" }) as HTMLInputElement).value;
	expect(radius()).toBe("24");
	fireEvent.click(screen.getByRole("button", { name: "撤销上轮 AI 修改" }));
	expect(radius()).toBe("8");
	expect(api.put).not.toHaveBeenCalled();
	fireEvent.click(screen.getByRole("button", { name: "重做" }));
	expect(radius()).toBe("24");
	fireEvent.click(screen.getByRole("button", { name: "撤销上轮 AI 修改" }));
	fireEvent.click(screen.getByRole("button", { name: "保存" }));
	await waitFor(() => expect(api.put).toHaveBeenCalledWith("/api/cards/skins/neon", original));
});

it("整卡模板展示自己的挂点，点内层只改开放的属性，保存保留源码", async () => {
	const template =
		'<article bn-hook="封套" bn-edit="radius background opacity blur"><h2 bn-hook="小标题" bn-edit="size color"><span>{creator.name}</span></h2></article>';
	const post = { width: 600, blocks: [], template, css: ".hero{padding:8px}" };
	const original = {
		...MANIFEST,
		schemaVersion: 3,
		sharedCss: "article{color:#123456}",
		cards: { post },
	};
	const populate = (e: Event) => {
		if (!(e.target instanceof HTMLIFrameElement) || !e.target.contentDocument) return;
		e.target.contentDocument.body.innerHTML = `<div data-bn="frame" data-template>${template}</div>`;
	};
	document.addEventListener("load", populate, true);
	try {
		mockApi(original);
		renderEditor("/cards/skins/neon?kind=post");
		await waitFor(() => expect(document.querySelector("iframe")).toBeTruthy());
		const frame = document.querySelector("iframe") as HTMLIFrameElement;
		const doc = frame.contentDocument as Document;
		if (!doc.querySelector("article")) fireEvent.load(frame);
		await screen.findByRole("button", { name: "封套" });
		fireEvent.change(screen.getByRole("spinbutton", { name: "背景模糊" }), {
			target: { value: "18" },
		});
		fireEvent.change(screen.getByRole("spinbutton", { name: "不透明度" }), {
			target: { value: "60" },
		});
		expect(screen.queryByRole("button", { name: "内容底板" })).toBeNull();
		expect(screen.queryByRole("button", { name: "卡片外框" })).toBeNull();
		fireEvent.click(doc.querySelector("h2 span") as Element);
		expect(doc.querySelector("[data-studio-picked]")?.getAttribute("bn-hook")).toBe("小标题");
		expect(screen.queryByRole("spinbutton", { name: "圆角" })).toBeNull();
		const size = screen.getByRole("spinbutton", { name: "字号" }) as HTMLInputElement;
		expect(size.value).not.toBe("31");
		fireEvent.change(size, { target: { value: "31" } });
		expect(screen.getByRole("button", { name: "恢复字号" }).matches(":disabled")).toBe(false);
		fireEvent.click(screen.getByText("内容与源码"));
		// 此处展示的是阅读排版，下方的保存断言仍要求提交原始模板。
		expect(screen.getByLabelText<HTMLTextAreaElement>("post.html").value).toBe(
			'<article bn-hook="封套" bn-edit="radius background opacity blur">\n  <h2 bn-hook="小标题" bn-edit="size color"><span>{creator.name}</span></h2>\n</article>',
		);
		fireEvent.change(screen.getByLabelText("post.css"), { target: { value: "h2{padding:0}" } });
		fireEvent.change(screen.getByLabelText("shared.css"), { target: { value: "p{color:red}" } });
		fireEvent.click(screen.getByRole("button", { name: "撤销" }));
		fireEvent.click(screen.getByRole("button", { name: "保存" }));
		await waitFor(() =>
			expect(api.put).toHaveBeenCalledWith("/api/cards/skins/neon", {
				...original,
				cards: {
					post: {
						...post,
						css: "h2{padding:0}",
						templateStyles: { 封套: { blur: 18, opacity: 60 }, 小标题: { size: 31 } },
					},
				},
			}),
		);
	} finally {
		document.removeEventListener("load", populate, true);
	}
});
it("手动从旧布局开始一张整卡模板只改当前草稿，清空源码仍可输入，撤销能还原", async () => {
	mockApi({ ...MANIFEST, schemaVersion: 3 });
	renderEditor("/cards/skins/neon?kind=post");
	fireEvent.click(await screen.findByText("内容与源码"));
	fireEvent.click(screen.getByRole("button", { name: "使用整卡模板" }));
	fireEvent.click(await screen.findByRole("button", { name: "替换当前布局" }));
	const source = screen.getByLabelText("post.html") as HTMLTextAreaElement;
	expect(source.value).toContain("bn-hook");
	expect(source.value).toContain('bn-rich="post.text"');
	expect(source.value).not.toContain("bn-block");
	expect(screen.getByText("attachment.goods")).toBeTruthy();
	fireEvent.change(screen.getByLabelText("片段名称"), { target: { value: "badge" } });
	fireEvent.click(screen.getByRole("button", { name: "新建并插入" }));
	expect(source.value).toContain('bn-include="badge"');
	expect(screen.getByLabelText("partials/badge.html")).toBeTruthy();
	fireEvent.click(screen.getByRole("button", { name: "撤销" }));
	expect(source.value).not.toContain("badge");
	fireEvent.change(source, { target: { value: "" } });
	expect(screen.getByLabelText("post.html")).toBeTruthy();
	fireEvent.click(screen.getByRole("button", { name: "撤销" }));
	fireEvent.click(screen.getByRole("button", { name: "撤销" }));
	expect(screen.getByRole("button", { name: "使用整卡模板" })).toBeTruthy();
	expect(api.put).not.toHaveBeenCalled();
});

describe("编辑器 AI Chat", () => {
	const card = { width: 600, template: "<h2>{post.title}</h2>", blocks: [], css: "h2{color:blue}" };
	const open = () => {
		mockApi({
			...MANIFEST,
			schemaVersion: 3,
			cards: { post: card, live: { width: 520, template: "<p>Live</p>", blocks: [] } },
		});
		renderEditor("/cards/skins/neon?kind=post");
	};
	function send(value: string) {
		fireEvent.change(screen.getByLabelText("修改要求"), { target: { value } });
		fireEvent.click(screen.getByRole("button", { name: "发送" }));
	}
	const event = (name: string, data: unknown) =>
		new TextEncoder().encode(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
	afterEach(() => vi.unstubAllGlobals());
	it("未保存的源码可以直接交给 AI，对话进行中预览草图，完整一轮只撤销一次", async () => {
		let stream!: ReadableStreamDefaultController<Uint8Array>;
		const fetcher = vi.fn(
			async (_url: string, _init: RequestInit) =>
				new Response(
					new ReadableStream<Uint8Array>({
						start(c) {
							stream = c;
						},
					}),
				),
		);
		vi.stubGlobal("fetch", fetcher);
		open();
		fireEvent.click(await screen.findByText("内容与源码"));
		const mine = "<h2>My draft</h2>";
		fireEvent.change(screen.getByLabelText("post.html"), { target: { value: mine } });
		fireEvent.click(screen.getByRole("button", { name: "AI Chat" }));
		send("改为粉色");
		await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
		const body = (i: number) => JSON.parse(String(fetcher.mock.calls[i]?.[1].body));
		expect(body(0)).toMatchObject({
			mode: "chat",
			kind: "post",
			manifest: { cards: { post: { template: mine } } },
			history: [],
		});
		const temp = { ...card, template: mine, css: "h2{color:pink}" };
		stream.enqueue(event("preview", { card: temp }));
		await waitFor(() =>
			expect(api.post).toHaveBeenCalledWith(
				"/api/cards/skins/neon/preview",
				expect.objectContaining({
					manifest: expect.objectContaining({ cards: expect.objectContaining({ post: temp }) }),
				}),
			),
		);
		const result = { ...temp, width: 540 };
		stream.enqueue(event("done", { reply: "粉色已应用", card: result, warnings: [] }));
		stream.close();
		await screen.findByText("粉色已应用");
		fireEvent.click(screen.getByText("内容与源码"));
		expect(screen.getByLabelText<HTMLTextAreaElement>("post.css").value).toBe(result.css);
		fireEvent.click(screen.getByRole("button", { name: "撤销" }));
		expect(screen.getByLabelText<HTMLTextAreaElement>("post.html").value).toBe(mine);
		expect(screen.getByLabelText<HTMLTextAreaElement>("post.css").value).toBe(card.css);
		fireEvent.click(screen.getByRole("button", { name: "AI Chat" }));
		send("换个配色");
		await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
		expect(body(1)).toMatchObject({
			history: [{ instruction: "改为粉色", reply: "粉色已应用" }],
			manifest: { cards: { post: { css: card.css, template: mine } } },
		});
		stream.enqueue(event("done", { reply: "试试紫色", warnings: [] }));
		stream.close();
		await screen.findByText("试试紫色");
		expect(api.put).not.toHaveBeenCalled();
	});
	it("停止生成时还原草稿并丢弃迟到的结果，保留修改要求供重试", async () => {
		let stream!: ReadableStreamDefaultController<Uint8Array>;
		let signal: AbortSignal | undefined;
		vi.stubGlobal(
			"fetch",
			vi.fn(async (_url: string, init: RequestInit) => {
				signal = init.signal ?? undefined;
				return new Response(
					new ReadableStream<Uint8Array>({
						start(c) {
							stream = c;
						},
					}),
				);
			}),
		);
		open();
		fireEvent.click(await screen.findByRole("button", { name: "AI Chat" }));
		send("改成红色");
		await waitFor(() => expect(signal).toBeTruthy());
		fireEvent.click(screen.getByRole("button", { name: "停止生成" }));
		expect(signal?.aborted).toBe(true);
		await act(async () => {
			stream.enqueue(
				event("done", { reply: "已变红", card: { ...card, css: "h2{color:red}" }, warnings: [] }),
			);
			stream.close();
		});
		expect(screen.queryByText("已变红")).toBeNull();
		expect(screen.getByLabelText<HTMLTextAreaElement>("修改要求").value).toBe("改成红色");
		fireEvent.click(screen.getByText("内容与源码"));
		expect(screen.getByLabelText<HTMLTextAreaElement>("post.css").value).toBe(card.css);
		expect(api.put).not.toHaveBeenCalled();
	});
});

describe("轻量源码编辑器", () => {
	const template = "<p>name</p>\n<p>{post.title}</p>";
	const css = "p {\n  color: red;\n}";
	async function openSource(builtin = false) {
		mockApi(
			{
				...MANIFEST,
				schemaVersion: 3,
				cards: { post: { width: 600, blocks: [], template, css } },
				sharedCss: "p {margin:0}",
			},
			builtin,
		);
		renderEditor("/cards/skins/neon?kind=post");
		fireEvent.click(await screen.findByText("内容与源码"));
	}
	const file = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
	const code = (name: string) => screen.getByRole<HTMLTextAreaElement>("textbox", { name });
	it("切换文件只显示当前源码，保留输入内容、行号与高亮，不把 HTML 当页面执行", async () => {
		await openSource();
		const html = code("post.html");
		expect(screen.queryByRole("textbox", { name: "post.css" })).toBeNull();
		const text = "<p>hello</p>\n\n<div>{creator.name}</div>\n<img src='unsafe' onerror='bad()'>";
		fireEvent.change(html, { target: { value: text } });
		expect(screen.getByText("1 2 3 4", { selector: "pre" })).toBeTruthy();
		expect(screen.getByText("{creator.name}", { selector: "pre span" })).toBeTruthy();
		expect(document.querySelector("img[src='unsafe']")).toBeNull();
		file("post.css");
		expect(code("post.css").value).toBe(css);
		expect(screen.getByText("color", { selector: "pre span" })).toBeTruthy();
		file("shared.css");
		expect(code("shared.css").value).toBe("p {margin:0}");
		file("post.html");
		expect(code("post.html").value).toBe(text);
		expect(api.put).not.toHaveBeenCalled();
	});

	it("字段和共享片段替换光标选区，创建片段和插入引用可以一起撤销", async () => {
		await openSource();
		const html = code("post.html");
		html.focus();
		html.setSelectionRange(3, 7);
		fireEvent.click(screen.getByTitle(/^\{creator\.name\}/));
		expect(html.value).toBe("<p>{creator.name}</p>\n<p>{post.title}</p>");
		expect(html.selectionStart).toBe("<p>{creator.name}".length);
		expect(document.activeElement).toBe(html);
		const before = html.value;
		html.setSelectionRange(0, before.indexOf("\n"));
		fireEvent.change(screen.getByLabelText("片段名称"), { target: { value: "badge" } });
		file("新建并插入");
		expect(html.value).toBe('<div bn-include="badge"></div>\n<p>{post.title}</p>');
		file("撤销");
		expect(html.value).toBe(before);
		expect(screen.queryByLabelText("partials/badge.html")).toBeNull();
	});
	it("Tab 和 Shift+Tab 成组调整缩进，换行延续缩进，组合输入和 Esc 后的 Tab 保留原生行为", async () => {
		await openSource();
		file("post.css");
		const input = code("post.css");
		input.focus();
		input.setSelectionRange(0, css.indexOf("}"));
		fireEvent.keyDown(input, { key: "Tab" });
		expect(input.value).toBe("  p {\n    color: red;\n}");
		fireEvent.keyDown(input, { key: "Tab", shiftKey: true });
		expect(input.value).toBe(css);
		input.setSelectionRange(3, 3);
		fireEvent.keyDown(input, { key: "Enter", isComposing: true });
		expect(input.value).toBe(css);
		fireEvent.keyDown(input, { key: "Enter" });
		expect(input.value).toBe("p {\n  \n  color: red;\n}");
		expect(input.selectionStart).toBe(6);
		fireEvent.keyDown(input, { key: "Tab" });
		expect(input.value).toBe("p {\n    \n  color: red;\n}");
		fireEvent.keyDown(input, { key: "Escape" });
		expect(fireEvent.keyDown(input, { key: "Tab" })).toBe(true);
		expect(input.value).toBe("p {\n    \n  color: red;\n}");
	});
	it("内置模板仍可切换文件和复制，快捷键与插入操作不会写草稿", async () => {
		await openSource(true);
		expect(screen.getByTitle(/^\{creator\.name\}/).matches(":disabled")).toBe(true);
		file("post.css");
		const input = code("post.css");
		expect(input.readOnly).toBe(true);
		expect(screen.getByRole("button", { name: "格式化" }).matches(":disabled")).toBe(true);
		expect(input.matches(":disabled")).toBe(false);
		expect(fireEvent.keyDown(input, { key: "Tab" })).toBe(true);
		expect(input.value).toBe(css);
		file("shared.css");
		expect(code("shared.css").readOnly).toBe(true);
		expect(api.put).not.toHaveBeenCalled();
	});

	it("光标在源码中时撤销和重做也包括程序插入的缩进，普通输入框保留原生撤销", async () => {
		await openSource();
		const html = code("post.html");
		html.focus();
		html.setSelectionRange(0, 0);
		fireEvent.keyDown(html, { key: "Tab" });
		expect(html.value).toBe(`  ${template}`);
		const name = screen.getByLabelText("片段名称");
		expect(fireEvent.keyDown(name, { key: "z", ctrlKey: true })).toBe(true);
		expect(html.value).toBe(`  ${template}`);
		fireEvent.keyDown(html, { key: "z", metaKey: true });
		expect(html.value).toBe(template);
		fireEvent.keyDown(html, { key: "z", ctrlKey: true, shiftKey: true });
		expect(html.value).toBe(`  ${template}`);
	});

	it("导入后压成一行的卡片与共享 CSS 可分行阅读，单纯查看不改动草稿", async () => {
		const live =
			'[data-bn="frame"] .air-top{display:grid;grid-template-columns:44% minmax(0,1fr);isolation:isolate}';
		const sharedCss =
			'@media (width<580px){[data-bn="frame"] .air-top::after{content:"A;{B}:C";color:var(--ink,#333)}}';
		const original = {
			...MANIFEST,
			schemaVersion: 3,
			cards: {
				live: { width: 600, blocks: [], template: '<div class="air-top"></div>', css: live },
			},
			sharedCss,
		};
		mockApi(original);
		renderEditor("/cards/skins/neon?kind=live");
		fireEvent.click(await screen.findByText("内容与源码"));
		file("live.css");
		const input = code("live.css");
		const expanded =
			'[data-bn="frame"] .air-top {\n  display: grid;\n  grid-template-columns: 44% minmax(0,1fr);\n  isolation: isolate;\n}';
		expect(input.value).toBe(expanded);
		file("shared.css");
		expect(code("shared.css").value).toBe(
			'@media (width<580px) {\n  [data-bn="frame"] .air-top::after {\n    content: "A;{B}:C";\n    color: var(--ink,#333);\n  }\n}',
		);
		expect(screen.getByRole("button", { name: "保存" }).matches(":disabled")).toBe(true);
		file("live.css");
		fireEvent.change(input, { target: { value: expanded.replace("44%", "50%") } });
		expect(input.value).toContain("50% minmax");
		file("撤销");
		expect(input.value).toBe(expanded);
		expect(screen.getByRole("button", { name: "保存" }).matches(":disabled")).toBe(true);
		expect(api.put).not.toHaveBeenCalled();
	});

	it("文件末尾的换行和 CSS 末尾的分号不妨碍自动展开", async () => {
		mockApi({
			...MANIFEST,
			schemaVersion: 3,
			cards: {
				post: {
					width: 600,
					blocks: [],
					template: "<article><p>{post.title}</p></article>\n",
					css: ".title{margin:0;padding:0;}\r\n",
				},
			},
		});
		renderEditor("/cards/skins/neon?kind=post");
		fireEvent.click(await screen.findByText("内容与源码"));
		expect(code("post.html").value).toBe("<article>\n  <p>{post.title}</p>\n</article>");
		file("post.css");
		expect(code("post.css").value).toBe(".title {\n  margin: 0;\n  padding: 0;\n}");
		expect(screen.getByRole("button", { name: "保存" }).matches(":disabled")).toBe(true);
	});

	it("压缩的整卡 HTML 自动分行，格式化才写入当前草稿，保留行内文字并能撤销", async () => {
		const title = '<h2 bn-if="post.title" title="a > b">{post.title} <em>!</em></h2>';
		const compact = `<article bn-hook="sheet">${title}<div bn-rich="post.text"></div></article>`;
		const formatted = `<article bn-hook="sheet">\n  ${title}\n  <div bn-rich="post.text"></div>\n</article>`;
		mockApi({
			...MANIFEST,
			schemaVersion: 3,
			cards: { post: { width: 600, blocks: [], template: compact, css } },
		});
		renderEditor("/cards/skins/neon?kind=post");
		fireEvent.click(await screen.findByText("内容与源码"));
		const html = code("post.html");
		const saved = () => screen.getByRole("button", { name: "保存" }).matches(":disabled");
		expect(html.value).toBe(formatted);
		expect(saved()).toBe(true);
		file("格式化");
		expect(html.value).toBe(formatted);
		expect(saved()).toBe(false);
		file("撤销");
		expect(saved()).toBe(true);
		expect(html.value).toBe(formatted);
		expect(api.put).not.toHaveBeenCalled();
	});

	it("粘贴 CSS 不会边打字边重排，格式化仅修改当前文件并保留注释、字符串和媒体查询", async () => {
		await openSource();
		file("post.css");
		const input = code("post.css");
		const pasted =
			'/* badge */\n@media (width<400px){.tag::after{content:"a;b}";color:var(--ink,#123)}}';
		fireEvent.change(input, { target: { value: pasted } });
		expect(input.value).toBe(pasted);
		file("格式化");
		expect(input.value).toBe(
			'/* badge */\n@media (width<400px) {\n  .tag::after {\n    content: "a;b}";\n    color: var(--ink,#123);\n  }\n}',
		);
		file("格式化");
		file("撤销");
		expect(input.value).toBe(pasted);
		file("shared.css");
		const shared = code("shared.css");
		expect(shared.value).toBe("p {margin:0}");
		file("格式化");
		expect(shared.value).toBe("p {\n  margin: 0;\n}");
		file("post.html");
		expect(code("post.html").value).toBe(template);
		expect(api.put).not.toHaveBeenCalled();
	});

	it("共享片段可以单独格式化，保留行内空格和预排版代码，不影响整卡", async () => {
		const content = "<span>甲</span><strong>乙</strong> <i>丙</i>";
		const pre = "<pre>   example\n    1 &lt; 2</pre>";
		const source = `<section>\n<div>${content}</div>${pre}</section>`;
		mockApi({
			...MANIFEST,
			schemaVersion: 3,
			cards: { post: { width: 600, blocks: [], template: '<div bn-include="info"></div>' } },
			partials: { info: source },
		});
		renderEditor("/cards/skins/neon?kind=post");
		fireEvent.click(await screen.findByText("内容与源码"));
		fireEvent.click(screen.getByText("partials/info.html"));
		const fragment = code("partials/info.html");
		const area = screen.getByText("partials/info.html").closest("details");
		if (!area) throw new Error("missing partial");
		fireEvent.click(within(area).getByRole("button", { name: "格式化" }));
		expect(fragment.value).toBe(
			`<section>\n  <div>\n    ${content}\n  </div>\n  ${pre}\n</section>`,
		);
		expect(code("post.html").value).toBe('<div bn-include="info"></div>');
		file("撤销");
		expect(fragment.value).toBe(source);
	});
	it("缺少结束标签或媒体查询右括号时保留原文和撤销历史", async () => {
		await openSource();
		for (const [name, bad] of [
			["post.html", "<article><div>test</div>"],
			["post.css", "@media (width<500px){.tag{color:red;opacity:.5}"],
		] as const) {
			file(name);
			const input = code(name);
			fireEvent.change(input, { target: { value: bad } });
			file("格式化");
			expect(input.value).toBe(bad);
			expect(screen.getByText("请先检查源码语法，已保留原文。")).toBeTruthy();
			file("撤销");
			expect(screen.queryByText("请先检查源码语法，已保留原文。")).toBeNull();
			expect(screen.getByRole("button", { name: "保存" }).matches(":disabled")).toBe(true);
		}
	});

	it("整卡容器里的行内元素整体缩进，保留相邻标签和正文之间的空格", async () => {
		const inline = "<span>{creator.name}</span><b>!</b> <em>new</em>";
		const whole = `<article>${inline}</article>`;
		mockApi({
			...MANIFEST,
			schemaVersion: 3,
			cards: { post: { width: 600, blocks: [], template: whole } },
		});
		renderEditor("/cards/skins/neon?kind=post");
		fireEvent.click(await screen.findByText("内容与源码"));
		expect(code("post.html").value).toBe(`<article>\n  ${inline}\n</article>`);
		expect(screen.getByText("已自动展开")).toBeTruthy();
	});
});
