import { once } from "node:events";
import { vi } from "vite-plus/test";
import { WebSocket } from "ws";

type Frame = Record<string, unknown>;

/** 观察宿主回调或场景状态。回调本身没有可等待的事件。 */
export function eventually(assertion: () => void, timeout = 1000) {
	return vi.waitFor(assertion, { interval: 5, timeout });
}

/** 用本机真连接收发帧。握手被拒和正常关闭都可能早于测试的下一步。 */
export function peer(port: number, token: string | null, path: string) {
	const socket = new WebSocket(`ws://127.0.0.1:${port}${path}`, {
		headers: token === null ? {} : { Authorization: `Bearer ${token}` },
	});
	const frames: Frame[] = [];
	const readers: Array<(frame: Frame) => void> = [];
	socket.on("message", (raw) => {
		const frame = JSON.parse(raw.toString("utf8")) as Frame;
		const read = readers.shift();
		if (read) read(frame);
		else frames.push(frame);
	});
	const closed = new Promise<number>((resolve) => socket.once("close", resolve));
	const rejected = new Promise<number>((resolve) => {
		socket.once("unexpected-response", (_req, res) => {
			resolve(res.statusCode ?? 0);
			socket.terminate();
		});
	});
	// upgrade 被拒时 ws 也会 emit error。
	socket.on("error", () => {});

	return {
		socket,
		async open() {
			if (socket.readyState !== WebSocket.OPEN) await once(socket, "open");
		},
		send(frame: unknown) {
			socket.send(JSON.stringify(frame));
		},
		next(): Promise<Frame> {
			const buffered = frames.shift();
			return buffered ? Promise.resolve(buffered) : new Promise((resolve) => readers.push(resolve));
		},
		// WebSocket 控制帧与之前的消息按序到达。只确认服务端已处理同步消息，
		// 不触发桥协议自己的 JSON 心跳，也不替异步业务判断完成。
		async flush() {
			const pong = once(socket, "pong");
			socket.ping();
			await Promise.race([
				pong,
				closed.then((code) => {
					throw new Error(`等待 pong 时断开 (${code})`);
				}),
			]);
		},
		waitClose: () => closed,
		waitRejected: () => rejected,
		dispose: () => socket.terminate(),
	};
}
