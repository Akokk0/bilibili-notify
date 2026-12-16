import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, vi } from "vite-plus/test";
import { i18n } from "../../i18n";
import { api } from "../../services/api";
import { useDraftStore } from "../../store/draft";
import Cards from "../Cards";

// 每个用例独立缓存。页面卸载后无需等待后台 GC 定时器。
export function setupCards() {
	const scroll = Object.getOwnPropertyDescriptor(Element.prototype, "scrollIntoView");
	beforeEach(() => {
		i18n.set({ locale: "zh-CN", voice: "plain" });
		useDraftStore.setState(useDraftStore.getInitialState());
		Element.prototype.scrollIntoView = vi.fn();
	});
	afterEach(() => {
		cleanup();
		useDraftStore.setState(useDraftStore.getInitialState());
		if (scroll) Object.defineProperty(Element.prototype, "scrollIntoView", scroll);
		else Reflect.deleteProperty(Element.prototype, "scrollIntoView");
		vi.clearAllMocks();
	});
}

export function renderCards() {
	const qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
	const view = render(
		<MemoryRouter>
			<QueryClientProvider client={qc}>
				<Cards />
			</QueryClientProvider>
		</MemoryRouter>,
	);
	return { ...view, qc };
}

interface PreviewBody {
	kind: string;
	cardSkin?: string;
	content?: Record<string, unknown>;
}

export function previewBodies(kind?: string): PreviewBody[] {
	return vi
		.mocked(api.post)
		.mock.calls.filter(([url]) => url === "/api/cards/preview")
		.map(([, body]) => body as PreviewBody)
		.filter((b) => kind === undefined || b.kind === kind);
}

/** 切到某个卡片类型 tab。用 desc 定位:label「直播开播」在全家福里也有一份。 */
export function pickKindTab(desc: string): void {
	const btn = screen.getByText(desc).closest("button");
	if (!btn) throw new Error(`找不到类型 tab「${desc}」`);
	fireEvent.click(btn);
}

/** GlassBox 的开关在标题所在卡片的头部 —— 取该卡片文档序第一个 button。 */
export function toggleOf(title: string): HTMLButtonElement {
	const box = screen.getByText(title).closest(".bn-glass");
	const btn = box?.querySelector("button");
	if (!btn) throw new Error(`找不到「${title}」的开关`);
	return btn as HTMLButtonElement;
}

// 只推进本次同步编辑触发的防抖，真实的 React Query 请求和断言仍由各用例观察。
export async function editPreview(change: () => void) {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	try {
		change();
		await act(async () => {
			await vi.advanceTimersByTimeAsync(500);
		});
		// React 提交后，React Query 会在下一轮通知预览组件。切回真实时钟前先交付该通知。
		await act(async () => {
			await vi.advanceTimersByTimeAsync(0);
		});
	} finally {
		vi.useRealTimers();
	}
}
