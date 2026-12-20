// @vitest-environment jsdom

/**
 * SkinRoot:启动拉双槽启用皮肤 → 按当前主题注入对应槽;preview 优先于 active;
 * ?skin=off 逃生舱;锁模式只属于试穿(启用后的槽皮肤不锁 —— 槽空=默认装;
 * dataset.theme 唯一 writer 是 ThemeRoot,SkinRoot 只写 skin store 的 lockedTheme)。
 */

import type { ActiveSkinResponse, SkinManifest } from "@bilibili-notify/contract";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { api } from "../../services/api";
import { useDraftStore } from "../../store/draft";
import { useSessionStore } from "../../store/session";
import { useSkinStore } from "../../store/skin";
import { useThemeStore } from "../../store/theme";
import { AiChatDock, CHAT_PATH } from "../ai-chat";
import { SkinRoot } from "../skin-root";
import { ThemeRoot } from "../theme-root";

const H = vi.hoisted(() => ({
	activeResponse: { active: { light: null, dark: null } } as {
		active: {
			light: { id: string; manifest: SkinManifest } | null;
			dark: { id: string; manifest: SkinManifest } | null;
		};
	},
}));

vi.mock("../../services/api", () => ({
	api: {
		get: vi.fn(async (path: string) => {
			if (path === "/api/dashboard/skins/active") return H.activeResponse;
			throw new Error(`unexpected GET ${path}`);
		}),
	},
}));

function makeSkin(
	modes: SkinManifest["modes"],
	id = "abc",
): { id: string; manifest: SkinManifest } {
	return { id, manifest: { schemaVersion: 1, name: "测试", modes } };
}

/** 单套皮肤按其具备的模式落槽(与服务端 activate 同语义)。 */
function slotsOf(skin: { id: string; manifest: SkinManifest }): ActiveSkinResponse["active"] {
	return {
		light: skin.manifest.modes.light ? skin : null,
		dark: skin.manifest.modes.dark ? skin : null,
	};
}

function rootVar(name: string): string {
	return document.documentElement.style.getPropertyValue(name);
}

beforeEach(() => {
	vi.stubGlobal("localStorage", {
		getItem: () => null,
		setItem: () => {},
	});
	vi.stubGlobal("matchMedia", () => ({
		matches: false,
		addEventListener: () => {},
		removeEventListener: () => {},
	}));
	window.history.replaceState({}, "", "/");
	H.activeResponse = { active: { light: null, dark: null } };
	useThemeStore.setState({ preference: "system", systemPrefersDark: false, resolved: "light" });
	useSessionStore.setState({ authRequired: false, authed: false, hydrated: false, expired: false });
	useSkinStore.setState({
		active: { light: null, dark: null },
		preview: null,
		killSwitch: false,
		lockedTheme: null,
	});
	document.documentElement.removeAttribute("style");
	delete document.documentElement.dataset.theme;
});

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

function renderRoots() {
	return render(
		<ThemeRoot>
			<SkinRoot>
				<div>ok</div>
			</SkinRoot>
		</ThemeRoot>,
	);
}

describe("SkinRoot", () => {
	it("applies the current mode's cursor to each control and restores system cursors on exit", async () => {
		const cursor = (name: string) => ({ image: `assets/${name}.png`, x: 2, y: 4 });
		H.activeResponse.active = slotsOf(
			makeSkin({
				light: {
					cursors: {
						default: cursor("arrow"),
						pointer: cursor("hand"),
						text: cursor("edit"),
						disabled: cursor("stop"),
						wait: cursor("busy"),
						grab: cursor("drag"),
					},
				},
				dark: { cursors: { default: cursor("night") } },
			}),
		);
		renderRoots();
		const { container } = render(
			<>
				<button type="button">click</button>
				<input />
				<button type="button" disabled>
					disabled
				</button>
				<button type="button" aria-busy="true" disabled>
					loading
				</button>
				<button type="button" className="cursor-grab">
					drag
				</button>
			</>,
		);
		const controls = [document.body, ...container.children];
		const cursors = () => controls.map((el) => getComputedStyle(el).cursor);
		await waitFor(() => expect(cursors()[0]).toContain("arrow.png"));
		for (const [i, name] of ["arrow", "hand", "edit", "stop", "busy", "drag"].entries()) {
			expect(cursors()[i]).toContain(`/api/dashboard/skins/abc/assets/${name}.png`);
			expect(cursors()[i]).toMatch(/\) 2 4,\s*[a-z-]+/);
		}
		act(() => useThemeStore.getState().setPreference("dark"));
		expect(cursors()[0]).toContain("night.png");
		expect(cursors().slice(1).join("")).not.toContain("url(");
		act(() => useSkinStore.getState().setKillSwitch(true));
		expect(cursors().join("")).not.toContain("url(");
		const native = cursors();
		act(() =>
			useSkinStore.getState().setPreview({
				id: "wait-only",
				manifest: {
					schemaVersion: 1,
					name: "Wait",
					modes: { dark: { cursors: { wait: cursor("hourglass") } } },
				},
			}),
		);
		expect(cursors()[4]).toContain("hourglass.png");
		expect(cursors().slice(0, 4)).toEqual(native.slice(0, 4));
	});

	it("启动拉 active 皮肤 → 变量注入 documentElement", async () => {
		H.activeResponse = { active: slotsOf(makeSkin({ light: { colors: { accent: "#123456" } } })) };
		renderRoots();
		await waitFor(() => expect(rootVar("--color-bn-pink")).toBe("#123456"));
	});

	it("?skin=off → active 皮肤不注入(逃生舱)", async () => {
		window.history.replaceState({}, "", "/?skin=off");
		H.activeResponse = { active: slotsOf(makeSkin({ light: { colors: { accent: "#123456" } } })) };
		renderRoots();
		await waitFor(() => expect(useSkinStore.getState().active.light).not.toBeNull());
		expect(rootVar("--color-bn-pink")).toBe("");
	});

	it("暗槽皮肤 + 用户 light → 浅色是默认装,不锁主题(锁只属于试穿)", async () => {
		H.activeResponse = { active: slotsOf(makeSkin({ dark: { colors: { accent: "#bbb222" } } })) };
		renderRoots();
		await waitFor(() => expect(useSkinStore.getState().active.dark).not.toBeNull());
		expect(useSkinStore.getState().lockedTheme).toBeNull();
		expect(document.documentElement.dataset.theme).toBe("light");
		expect(rootVar("--color-bn-pink")).toBe("");
	});

	it("深浅槽各挂一套:切主题就换对应槽的皮肤", async () => {
		H.activeResponse = {
			active: {
				light: makeSkin({ light: { colors: { accent: "#111111" } } }, "skin-l"),
				dark: makeSkin({ dark: { colors: { accent: "#222222" } } }, "skin-d"),
			},
		};
		renderRoots();
		await waitFor(() => expect(rootVar("--color-bn-pink")).toBe("#111111"));
		expect(useSkinStore.getState().lockedTheme).toBeNull();

		useThemeStore.getState().setPreference("dark");
		await waitFor(() => expect(rootVar("--color-bn-pink")).toBe("#222222"));
		expect(document.documentElement.dataset.theme).toBe("dark");
		expect(useSkinStore.getState().lockedTheme).toBeNull();
	});

	it("preview 优先于 active;清 preview 回 active", async () => {
		H.activeResponse = { active: slotsOf(makeSkin({ light: { colors: { accent: "#111111" } } })) };
		renderRoots();
		await waitFor(() => expect(rootVar("--color-bn-pink")).toBe("#111111"));

		useSkinStore.getState().setPreview({
			id: "p1",
			manifest: {
				schemaVersion: 1,
				name: "试穿",
				modes: { light: { colors: { accent: "#222222" } } },
			},
		});
		await waitFor(() => expect(rootVar("--color-bn-pink")).toBe("#222222"));

		useSkinStore.getState().setPreview(null);
		await waitFor(() => expect(rootVar("--color-bn-pink")).toBe("#111111"));
	});

	it("关闭皮肤时也能试穿，撤销后主题、注入样式和光斑一起恢复默认", async () => {
		window.history.replaceState({}, "", "/?skin=off");
		H.activeResponse = { active: slotsOf(makeSkin({ light: { colors: { accent: "#999999" } } })) };
		const { container } = renderRoots();
		await waitFor(() => expect(useSkinStore.getState().active.light).toBeTruthy());
		useSkinStore.getState().setPreview(
			makeSkin(
				{
					dark: {
						colors: { accent: "#1267ab" },
						fonts: { asset: "assets/heading.woff2" },
						chat: { wallpaper: { image: "assets/chat.png", blur: 3 } },
						effects: { bokeh: { colors: ["#2277aa"] } },
					},
				},
				"try-on",
			),
		);
		await waitFor(() => expect(document.documentElement.dataset.theme).toBe("dark"));
		expect(rootVar("--color-bn-pink")).toBe("#1267ab");
		const css = document.getElementById("bn-skin-css")?.textContent;
		expect(css).toContain("/try-on/assets/heading.woff2");
		expect(css).toContain("/try-on/assets/chat.png");
		expect(container.querySelector("[data-skin-bokeh]")).toBeTruthy();
		useSkinStore.getState().setPreview(null);
		await waitFor(() => expect(document.documentElement.dataset.theme).toBe("light"));
		expect(rootVar("--color-bn-pink")).toBe("");
		expect(document.getElementById("bn-skin-css")).toBeNull();
		expect(container.querySelector("[data-skin-effects]")).toBeNull();
	});

	it("试穿纯 dark 皮肤 + 用户 light → 锁到 dark 看效果(lockedTheme=dark)", async () => {
		renderRoots();
		useSkinStore.getState().setPreview(makeSkin({ dark: { colors: { accent: "#bbb222" } } }, "p1"));
		await waitFor(() => expect(document.documentElement.dataset.theme).toBe("dark"));
		expect(useSkinStore.getState().lockedTheme).toBe("dark");
		expect(rootVar("--color-bn-pink")).toBe("#bbb222");

		useSkinStore.getState().setPreview(null);
		await waitFor(() => expect(useSkinStore.getState().lockedTheme).toBeNull());
	});

	it("编辑器点名在编哪一套 → 就渲染哪一套,不跟当前主题走", async () => {
		// 双套皮肤 + 编辑器停在浅色页 + 主人的 dashboard 是暗色:不点名的话预览
		// 按当前主题选到**深色**那套,于是他在浅色页上改的每一笔都石沉大海 ——
		// 真机症状是「壁纸在(那是深色那套的),纱和糊怎么调都不出来」。
		renderRoots();
		// 切主题必须在挂载**之后** —— ThemeRoot 挂载时从 localStorage 水合一次偏好,
		// 会把 render 之前设的那个盖掉(现有「深浅槽各挂一套」那条也是这个顺序)。
		useThemeStore.getState().setPreference("dark");
		await waitFor(() => expect(document.documentElement.dataset.theme).toBe("dark"));
		useSkinStore.getState().setPreview({
			...makeSkin(
				{ light: { colors: { accent: "#111111" } }, dark: { colors: { accent: "#222222" } } },
				"p1",
			),
			mode: "light",
		});
		await waitFor(() => expect(rootVar("--color-bn-pink")).toBe("#111111"));
		// 编哪套就按哪套的主题渲染整页,否则浅色皮肤画在暗色底上,看到的仍不是成品。
		expect(document.documentElement.dataset.theme).toBe("light");
		expect(useSkinStore.getState().lockedTheme).toBe("light");
	});

	it("控件试穿有独立轨道与按压规则，切到旧皮肤不残留，动效遵守减少动态效果", async () => {
		renderRoots();
		const css = () => document.getElementById("bn-skin-css")?.textContent ?? "";
		useSkinStore.getState().setPreview(
			makeSkin({
				light: {
					controls: { pressScale: 0.95, popupMs: 333 },
					radius: { button: 8 },
					colors: { sliderThumb: "#aaa" },
					css: '[data-bn="btn"]{border-radius:2px}',
				},
			}),
		);
		await waitFor(() => expect(rootVar("--bn-press-scale")).toBe("0.95"));
		expect(css()).toContain("::-webkit-slider-thumb");
		expect(css()).toContain("::-moz-range-thumb");
		expect(css()).toContain("prefers-reduced-motion: no-preference");
		expect(css()).toContain("var(--bn-popup-duration)");
		expect(css()).toContain("var(--bn-radius-button)");
		expect(css().indexOf("var(--bn-radius-button)")).toBeLessThan(
			css().indexOf("border-radius:2px"),
		);
		useSkinStore.getState().setPreview(makeSkin({ light: { colors: { accent: "#123456" } } }));
		await waitFor(() => expect(rootVar("--bn-press-scale")).toBe(""));
		expect(css()).not.toContain("slider-thumb");
		expect(rootVar("--bn-slider-thumb")).toBe("");
	});

	it("卸载皮肤根时释放预览锁和样式，保留其他模块写入的属性", async () => {
		const { unmount } = renderRoots();
		const root = document.documentElement;
		root.style.setProperty("--other-module", "10px");
		useSkinStore.getState().setPreview(
			makeSkin({
				dark: { colors: { accent: "#215ada" }, css: '[data-bn="btn"]{color:#215ada}' },
			}),
		);
		await waitFor(() => expect(rootVar("--color-bn-pink")).toBe("#215ada"));
		expect(document.getElementById("bn-skin-css")).not.toBeNull();
		expect(useSkinStore.getState().lockedTheme).toBe("dark");
		unmount();
		expect(rootVar("--color-bn-pink")).toBe("");
		expect(document.getElementById("bn-skin-css")).toBeNull();
		expect(useSkinStore.getState().lockedTheme).toBeNull();
		expect(rootVar("--other-module")).toBe("10px");
	});

	it("双套皮肤占两槽:主题跟随用户,两模式各取所配", async () => {
		H.activeResponse = {
			active: slotsOf(
				makeSkin({
					light: { colors: { accent: "#111111" } },
					dark: { colors: { accent: "#222222" } },
				}),
			),
		};
		renderRoots();
		await waitFor(() => expect(rootVar("--color-bn-pink")).toBe("#111111"));
		expect(useSkinStore.getState().lockedTheme).toBeNull();
		expect(document.documentElement.dataset.theme).toBe("light");

		useThemeStore.getState().setPreference("dark");
		await waitFor(() => expect(rootVar("--color-bn-pink")).toBe("#222222"));
		expect(document.documentElement.dataset.theme).toBe("dark");
	});
});

describe("SkinRoot / 自定义 CSS 注入", () => {
	it("皮肤带 css → <style#bn-skin-css> 注入且 hook 已翻译;清皮肤 → style 移除", async () => {
		H.activeResponse = {
			active: slotsOf({
				id: "abc",
				manifest: {
					schemaVersion: 1,
					name: "测试",
					css: '[data-bn="glass"]{border-width:2px}',
					modes: { light: { css: '[data-bn="btn"]{opacity:0.9}' } },
				},
			}),
		};
		renderRoots();
		await waitFor(() => expect(document.getElementById("bn-skin-css")).not.toBeNull());
		const css = document.getElementById("bn-skin-css")?.textContent ?? "";
		expect(css).toContain(':is(.bn-glass,[data-bn~="glass"]){border-width:2px}');
		expect(css).toContain('[data-bn~="btn"]{opacity:0.9}');

		useSkinStore.getState().setKillSwitch(true);
		await waitFor(() => expect(document.getElementById("bn-skin-css")).toBeNull());
	});
});

describe("SkinRoot / 自带字体", () => {
	it("fonts.asset → @font-face 进同一个 style 标签,--font-cjk 排在最前", async () => {
		// 两半各自能过单测也不够:少接上任何一半都是「选得动、存得住、就是不生效」
		// —— 只有变量没有 @font-face,浏览器认不出这个家族名,静静跳到下一个。
		H.activeResponse = {
			active: slotsOf(
				makeSkin({ light: { fonts: { asset: "assets/font-a1.woff2", body: ["霞鹜文楷"] } } }),
			),
		};
		renderRoots();
		await waitFor(() =>
			expect(document.getElementById("bn-skin-css")?.textContent ?? "").toContain("@font-face"),
		);
		const css = document.getElementById("bn-skin-css")?.textContent ?? "";
		expect(css).toContain('url("/api/dashboard/skins/abc/assets/font-a1.woff2")');
		expect(document.documentElement.style.getPropertyValue("--font-cjk")).toBe(
			'"bn-skin-font", "霞鹜文楷", system-ui, sans-serif',
		);
	});
});

function delayActiveResponse() {
	let complete: (value: ActiveSkinResponse) => void = () => {
		throw new Error("request not started");
	};
	vi.mocked(api.get).mockReturnValueOnce(
		new Promise<ActiveSkinResponse>((resolve) => {
			complete = resolve;
		}),
	);
	return complete;
}

describe("SkinRoot / 动效预设层", () => {
	it("ignores an old startup response after the panel reopens with a different skin", async () => {
		const stale = makeSkin({ light: { effects: { startup: { kind: "sweep" } } } }, "stale");
		const active = makeSkin({ light: { effects: { startup: { kind: "flight" } } } }, "active");
		const complete = delayActiveResponse();
		renderRoots().unmount();
		H.activeResponse = { active: slotsOf(active) };
		const { container } = renderRoots();
		const scene = () => container.querySelector<HTMLElement>('[data-skin-motion="startup"]');
		await waitFor(() => expect(scene()?.dataset.kind).toBe("flight"));
		await act(async () => complete({ active: slotsOf(stale) }));
		expect(useSkinStore.getState().active.light?.id).toBe("active");
		expect(scene()?.dataset.kind).toBe("flight");
	});

	it("keeps a newer selection if it takes effect during startup", async () => {
		const complete = delayActiveResponse();
		const { container } = renderRoots();
		const newer = makeSkin({ light: { effects: { startup: { kind: "sweep" } } } }, "newer");
		act(() => useSkinStore.getState().setActive(slotsOf(newer)));
		await act(async () => complete({ active: { light: null, dark: null } }));
		expect(useSkinStore.getState().active.light?.id).toBe("newer");
		expect(container.querySelector("[data-skin-motion]")).toBeNull();
	});

	it("still applies the skin but skips a late startup once the user has begun working", async () => {
		const skin = makeSkin({
			light: { effects: { startup: { kind: "sweep" } }, colors: { accent: "#77bbff" } },
		});
		const complete = delayActiveResponse();
		const { container, getByText } = renderRoots();
		fireEvent.pointerDown(getByText("ok"));
		await act(async () => complete({ active: slotsOf(skin) }));
		expect(rootVar("--color-bn-pink")).toBe("#77bbff");
		expect(container.querySelector("[data-skin-motion]")).toBeNull();
	});

	it("celebrates a completed settings save once, never a pending or failed save", async () => {
		H.activeResponse = {
			active: slotsOf(makeSkin({ light: { effects: { success: { kind: "check" } } } })),
		};
		const { container } = renderRoots();
		await waitFor(() => expect(useSkinStore.getState().active.light).toBeTruthy());
		const scene = () => container.querySelector<HTMLElement>('[data-skin-motion="success"]');
		const draft = useDraftStore.getState();
		try {
			act(() => draft.setUiState("saving"));
			expect(scene()).toBeNull();
			act(() => draft.setUiState("error"));
			expect(scene()).toBeNull();
			act(() => draft.setUiState("saving"));
			act(() => draft.setUiState("saved"));
			expect(scene()?.dataset.kind).toBe("check");
			fireEvent.keyDown(document, { key: "Escape" });
			act(() => draft.setUiState("saved"));
			expect(scene()).toBeNull();
		} finally {
			act(() => draft.unregister());
		}
	});

	it("plays startup after the first authenticated load only, and dismisses it on interaction", async () => {
		const skin = makeSkin({
			light: { effects: { startup: { kind: "flight", durationMs: 800 } } },
			dark: { effects: { startup: { kind: "sweep" } } },
		});
		H.activeResponse = { active: slotsOf(skin) };
		useSessionStore.setState({ authRequired: true, authed: false });
		const { container } = renderRoots();
		const startup = () => container.querySelector<HTMLElement>('[data-skin-motion="startup"]');
		expect(startup()).toBeNull();
		act(() => useSessionStore.getState().markAuthed());
		await waitFor(() => expect(startup()?.dataset.kind).toBe("flight"));
		expect(startup()?.style.animationDuration).toBe("800ms");
		expect(startup()?.querySelector('svg[aria-hidden="true"][focusable="false"]')).toBeTruthy();
		fireEvent.keyDown(document, { key: "Escape" });
		expect(startup()).toBeNull();
		act(() => useThemeStore.getState().setPreference("dark"));
		act(() => useSkinStore.getState().setPreview(skin));
		act(() => useSkinStore.getState().setPreview(null));
		expect(startup()).toBeNull();
	});

	it.each([
		["enabled", true],
		["trying on", true],
		["startup only", false],
		["keyboard", false],
		["reduced motion", false],
	] as const)("opens chat without waiting for its optional transition (%s)", async (mode, show) => {
		const skin = makeSkin({ light: { effects: { chat: { kind: "flight", durationMs: 500 } } } });
		const startup = makeSkin({ light: { effects: { startup: { kind: "flight" } } } }, "other");
		H.activeResponse = {
			active: slotsOf(mode === "startup only" || mode === "trying on" ? startup : skin),
		};
		if (mode === "reduced motion")
			vi.stubGlobal("matchMedia", (q: string) => ({
				matches: q.includes("prefers-reduced-motion"),
			}));
		const { container, getByRole, findByText } = render(
			<SkinRoot>
				<MemoryRouter>
					<AiChatDock />
					<Routes>
						<Route path="/" element={null} />
						<Route path={CHAT_PATH} element={<div>chat page</div>} />
					</Routes>
				</MemoryRouter>
			</SkinRoot>,
		);
		const scene = () => container.querySelector<HTMLElement>('[data-skin-motion="chat"]');
		await waitFor(() => expect(useSkinStore.getState().active.light).toBeTruthy());
		expect(scene()).toBeNull();
		if (mode === "trying on") act(() => useSkinStore.getState().setPreview(skin));
		const dock = getByRole("button");
		fireEvent.pointerDown(dock);
		expect(scene()).toBeNull();
		fireEvent.click(dock, { detail: mode === "keyboard" ? 0 : 1 });
		await findByText("chat page");
		if (!show) {
			expect(container.querySelector("[data-skin-motion]")).toBeNull();
			return;
		}
		expect(scene()?.dataset.kind).toBe("flight");
		expect(scene()?.style.animationDuration).toBe("500ms");
		expect(scene()?.querySelector('svg[aria-hidden="true"][focusable="false"]')).toBeTruthy();
		fireEvent.keyDown(document, { key: "a" });
		expect(scene()).toBeNull();
	});

	it("suppresses click and startup motion for reduced motion", async () => {
		H.activeResponse = {
			active: slotsOf(
				makeSkin({
					light: {
						effects: {
							startup: { kind: "flight" },
							click: { kind: "ripple" },
						},
					},
				}),
			),
		};
		vi.stubGlobal("matchMedia", (q: string) => ({
			matches: q.includes("prefers-reduced-motion"),
			addEventListener: () => {},
			removeEventListener: () => {},
		}));
		const { container, getByText } = renderRoots();
		await waitFor(() => expect(useSkinStore.getState().active.light).toBeTruthy());
		fireEvent.click(getByText("ok"), { detail: 1, clientX: 22 });
		expect(container.querySelector("[data-skin-motion]")).toBeNull();
	});

	it("renders bounded pointer feedback at the click location and cleans it up without animation events", async () => {
		H.activeResponse = {
			active: slotsOf(
				makeSkin({
					light: {
						effects: {
							click: { kind: "shards", color: "#00bbaa", durationMs: 200 },
						},
					},
				}),
			),
		};
		const { getByText, container } = renderRoots();
		await waitFor(() => expect(useSkinStore.getState().active.light).toBeTruthy());
		const clicks = () => container.querySelectorAll<HTMLElement>('[data-skin-motion="click"]');
		const target = getByText("ok");
		fireEvent.click(target, { detail: 0 });
		expect(clicks()).toHaveLength(0);
		vi.useFakeTimers();
		try {
			for (let i = 0; i < 6; i++)
				fireEvent.click(target, { detail: 1, clientX: 40 + i, clientY: 28 });
			expect(clicks()).toHaveLength(4);
			expect(clicks()[3].style.left).toBe("45px");
			expect(clicks()[3].style.top).toBe("28px");
			expect(clicks()[3].dataset.kind).toBe("shards");
			expect(clicks()[3].closest("[aria-hidden=true]")?.className).toContain("pointer-events-none");
			act(() => vi.advanceTimersByTime(300));
			expect(clicks()).toHaveLength(0);
		} finally {
			vi.useRealTimers();
		}
	});

	it("bokeh → 渲染穿透点击的效果层;effects CSS 拼进 style 标签", async () => {
		H.activeResponse = {
			active: slotsOf(
				makeSkin({
					light: {
						effects: {
							bokeh: { colors: ["#fb7299", "#00aeec"] },
						},
					},
				}),
			),
		};
		const { container } = renderRoots();
		await waitFor(() => {
			const layer = container.querySelector("[data-skin-effects]") as HTMLElement | null;
			expect(layer).toBeTruthy();
			expect(layer?.className).toContain("pointer-events-none");
		});
		// 光斑:2 团
		const layer = container.querySelector("[data-skin-effects]") as HTMLElement;
		expect(layer.querySelectorAll("[data-skin-bokeh]")).toHaveLength(2);
		// 动效 CSS 同一拍进了 style 标签
		const css = document.getElementById("bn-skin-css")?.textContent ?? "";
		expect(css).toContain("bn-skin-drift");
	});

	it("只有 glassShine(无光斑)→ 不渲染效果层,但 CSS 在", async () => {
		H.activeResponse = {
			active: slotsOf(makeSkin({ light: { effects: { glassShine: {} } } })),
		};
		const { container } = renderRoots();
		await waitFor(() =>
			expect(document.getElementById("bn-skin-css")?.textContent ?? "").toContain(
				"bn-skin-glass-shine",
			),
		);
		expect(container.querySelector("[data-skin-effects]")).toBeNull();
	});
});

describe("SkinRoot × 登录门", () => {
	it("authRequired 且未 authed → 不拉 active;登录(markAuthed)后才拉并注入", async () => {
		useSessionStore.setState({ authRequired: true, authed: false, hydrated: true });
		H.activeResponse = { active: slotsOf(makeSkin({ light: { colors: { accent: "#654321" } } })) };
		renderRoots();
		// 未登录:不该有任何注入
		await new Promise((r) => setTimeout(r, 20));
		expect(rootVar("--color-bn-pink")).toBe("");

		useSessionStore.getState().markAuthed();
		await waitFor(() => expect(rootVar("--color-bn-pink")).toBe("#654321"));
	});
});
