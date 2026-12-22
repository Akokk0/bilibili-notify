import { EventEmitter } from "node:events";
import type { LoginPanelEvent } from "@bilibili-notify/contract";
import type { SourceAuth } from "@bilibili-notify/internal";
import { describe, expect, it, vi } from "vite-plus/test";
import { WebSocket } from "ws";
import { takeLoginPanel } from "../../extensions/login-panel.js";
import { handleLoginConnection } from "../browser-login.js";

class FakeSocket extends EventEmitter {
	readyState: number = WebSocket.OPEN;
	bufferedAmount = 0;
	sent: LoginPanelEvent[] = [];
	close = vi.fn(() => {
		this.readyState = WebSocket.CLOSED;
		this.emit("close");
	});
	ping = vi.fn();
	send(payload: string) {
		this.sent.push(JSON.parse(payload) as LoginPanelEvent);
	}
}

describe("handleLoginConnection backpressure", () => {
	it("背压时仍放行新 view 的首帧，只丢弃同一 view 的重复帧并如实返回 false", async () => {
		const socket = new FakeSocket();
		let capturedPanel: ReturnType<typeof takeLoginPanel>;
		let finish!: () => void;
		const done = new Promise<void>((resolve) => {
			finish = resolve;
		});
		const auth: SourceAuth = {
			browserLogin: { origin: "https://login.example.com" },
			state: () => ({ status: "logged-out" }),
			async beginLogin(request) {
				if (!request || request === "http") throw new Error("missing owner");
				capturedPanel = takeLoginPanel(request);
				await done;
				return { ok: false, code: "timeout", message: "timeout" };
			},
			logout: async () => ({ ok: true }),
			onChange: () => ({ dispose() {} }),
		};

		handleLoginConnection(socket as unknown as WebSocket, (key) =>
			key === "sample" ? auth : undefined,
		);
		socket.emit(
			"message",
			Buffer.from(JSON.stringify({ type: "start", sourceKey: "sample" })),
			false,
		);
		await vi.waitFor(() => expect(capturedPanel).toBeDefined());
		if (!capturedPanel) throw new Error("missing panel");

		socket.bufferedAmount = 300 * 1024;
		const r1 = capturedPanel.send({
			type: "frame",
			interactive: true,
			view: 1,
			image: "data:image/jpeg;base64,AAAA",
		});
		const r2 = capturedPanel.send({
			type: "frame",
			interactive: true,
			view: 1,
			image: "data:image/jpeg;base64,BBBB",
		});
		const r3 = capturedPanel.send({
			type: "frame",
			interactive: true,
			view: 2,
			image: "data:image/jpeg;base64,CCCC",
		});

		expect(r1).toBe(true);
		expect(r2).toBe(false);
		expect(r3).toBe(true);
		expect(
			socket.sent.filter((event) => event.type === "frame").map((event) => event.image),
		).toEqual(["data:image/jpeg;base64,AAAA", "data:image/jpeg;base64,CCCC"]);

		finish();
		socket.close();
	});
});
