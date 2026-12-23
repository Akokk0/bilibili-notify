// @vitest-environment jsdom

import type { LoginPanelEvent, LoginPanelInput } from "@bilibili-notify/contract";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { renderWithQueryClient } from "../../../__tests__/test-query";
import { i18n } from "../../../i18n";
import { BrowserLoginDialog } from "../browser-login-dialog";

class FakeLoginSocket extends EventTarget {
	static OPEN = 1;
	readyState = FakeLoginSocket.OPEN;
	bufferedAmount = 0;
	sent: Array<Record<string, unknown>> = [];
	close = vi.fn();

	send(payload: string) {
		this.sent.push(JSON.parse(payload) as Record<string, unknown>);
	}

	emitEvent(event: LoginPanelEvent) {
		this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(event) }));
	}
}

let activeSocket: FakeLoginSocket | undefined;

vi.mock("../../../services/ws", () => ({
	openLoginSocket: vi.fn(async () => {
		const socket = new FakeLoginSocket();
		activeSocket = socket;
		return socket as unknown as WebSocket;
	}),
}));

function pointerEvent(type: "pointerdown" | "pointerup", pointerId: number, x: number, y: number) {
	return Object.assign(
		new MouseEvent(type, {
			bubbles: true,
			cancelable: true,
			button: 0,
			clientX: x,
			clientY: y,
		}),
		{ pointerId },
	);
}

beforeEach(() => {
	i18n.set({ locale: "zh-CN", voice: "plain" });
	activeSocket = undefined;
});

afterEach(() => {
	cleanup();
});

describe("BrowserLoginDialog Challenge", () => {
	it("view 平滑切换时复用同一个 img 节点，且不会把旧拖拽的抬起误发到新 view", async () => {
		renderWithQueryClient(
			<BrowserLoginDialog
				sourceKey="douyin"
				label="抖音"
				website={{ origin: "https://www.douyin.com", preferred: true }}
				retry={false}
				onCancel={vi.fn()}
				startStandard={vi.fn()}
				tour={false}
			/>,
		);

		fireEvent.click(screen.getByRole("button", { name: "开始扫码" }));
		await waitFor(() => expect(activeSocket).toBeDefined());
		const socket = activeSocket;
		if (!socket) throw new Error("expected activeSocket to be defined");
		act(() => {
			socket.dispatchEvent(new Event("open"));
			socket.emitEvent({
				type: "frame",
				interactive: true,
				view: 1,
				image: "data:image/jpeg;base64,AAAA",
				check: { view: 1, status: "ready" },
			});
		});

		const firstImg = screen.getByRole("img", { name: "官网登录画面" }) as HTMLImageElement;
		expect(firstImg.src).toBe("data:image/jpeg;base64,AAAA");
		firstImg.getBoundingClientRect = () => ({
			left: 0,
			top: 0,
			width: 200,
			height: 100,
			right: 200,
			bottom: 100,
			x: 0,
			y: 0,
			toJSON: () => ({}),
		});

		fireEvent(firstImg, pointerEvent("pointerdown", 1, 100, 50));
		const inputs = () => socket.sent.filter((m) => m.type !== "start") as LoginPanelInput[];
		expect(inputs()).toEqual([{ type: "pointer", view: 1, phase: "down", x: 0.5, y: 0.5 }]);

		act(() => {
			socket.emitEvent({
				type: "frame",
				interactive: true,
				view: 2,
				image: "data:image/jpeg;base64,BBBB",
				check: { view: 2, status: "ready" },
			});
		});

		const nextImg = screen.getByRole("img", { name: "官网登录画面" }) as HTMLImageElement;
		expect(nextImg).toBe(firstImg);
		expect(nextImg.src).toBe("data:image/jpeg;base64,BBBB");

		// Stale release for pointerId 1 from view 1 must be discarded.
		fireEvent(nextImg, pointerEvent("pointerup", 1, 100, 50));
		expect(inputs()).toHaveLength(1);

		// A fresh click on view 2 works immediately.
		fireEvent(nextImg, pointerEvent("pointerdown", 2, 40, 20));
		fireEvent(nextImg, pointerEvent("pointerup", 2, 40, 20));
		expect(inputs()).toEqual([
			{ type: "pointer", view: 1, phase: "down", x: 0.5, y: 0.5 },
			{ type: "pointer", view: 2, phase: "down", x: 0.2, y: 0.2 },
			{ type: "pointer", view: 2, phase: "up", x: 0.2, y: 0.2 },
		]);
	});
});
