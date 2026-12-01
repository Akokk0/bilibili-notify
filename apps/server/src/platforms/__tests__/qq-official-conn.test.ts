import { once } from "node:events";
import type { IncomingHttpHeaders } from "node:http";
import { type AddressInfo, createServer } from "node:net";
import type {
	Disposable,
	InboundGroupMessage,
	InboundPrivateMessage,
	Logger,
	ServiceContext,
} from "@bilibili-notify/internal";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { type WebSocket, WebSocketServer } from "ws";
import { integrationIo } from "../../__tests__/support/integration-io.js";
import { logMessage } from "../../__tests__/support/log-message.js";
import { i18n } from "../../i18n/index.js";
import { createQQGatewayConn, QQ_OPCODE, type QQDiscoveredSession } from "../qq-official";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
async function waitFor(cond: () => boolean, timeoutMs = 3000): Promise<void> {
	const start = Date.now();
	for (;;) {
		if (cond()) return;
		if (Date.now() - start > timeoutMs) throw new Error("waitFor: 超时");
		await sleep(10);
	}
}

function makeLogger(): Logger {
	return { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
}

/** 真实定时器的 ServiceContext(WS 是真异步,需要真 setInterval/setTimeout)。 */
function makeServiceCtx(): ServiceContext {
	return {
		logger: makeLogger(),
		setTimeout(fn, ms): Disposable {
			const h = setTimeout(fn, ms);
			return { dispose: () => clearTimeout(h) };
		},
		setInterval(fn, ms): Disposable {
			const h = setInterval(fn, ms);
			return { dispose: () => clearInterval(h) };
		},
		onDispose() {},
		signal: new AbortController().signal,
		track: () => {},
	};
}

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
	i18n.set({ locale: "zh-CN", voice: "maid" });
	for (const c of cleanups.splice(0)) {
		try {
			await c();
		} catch {
			/* ignore */
		}
	}
});

interface FakeGateway {
	url: string;
	/** 客户端发来的所有帧(跨重连累计)。 */
	received: Array<Record<string, unknown>>;
	conns: WebSocket[];
	/** 每次连入的握手请求头(线上到底带了什么)。 */
	handshakes: IncomingHttpHeaders[];
	/** 向最近一条连接推一条 DISPATCH(自增 seq)。 */
	dispatch(t: string, d: unknown): void;
	/** 向最近一条连接回 HEARTBEAT_ACK。 */
	ack(): void;
}

/**
 * 假 QQ 网关:每条连接一上来就下发 HELLO,收集客户端帧。
 *
 * **只绑 127.0.0.1**,客户端连的也是它。不给 host 会绑通配地址(`::`),macOS 上那挡不住并行跑的
 * 别的测试进程再在 127.0.0.1 上绑同号端口,而连 127.0.0.1 落到更具体的那个绑定上 —— 连接全打到
 * 别人的 HTTP 服务、一路 404,退避越涨越长,等到超时(全量跑时撞过)。
 */
async function startFakeGateway(opts?: { heartbeatInterval?: number }): Promise<FakeGateway> {
	const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
	await once(wss, "listening");
	const received: Array<Record<string, unknown>> = [];
	const conns: WebSocket[] = [];
	const handshakes: IncomingHttpHeaders[] = [];
	let seq = 0;
	wss.on("connection", (ws, req) => {
		conns.push(ws);
		handshakes.push(req.headers);
		ws.send(
			JSON.stringify({ op: 10, d: { heartbeat_interval: opts?.heartbeatInterval ?? 45000 } }),
		);
		ws.on("message", (raw) => {
			received.push(JSON.parse(raw.toString()) as Record<string, unknown>);
		});
	});
	const port = (wss.address() as AddressInfo).port;
	cleanups.push(
		() =>
			new Promise<void>((resolve) => {
				for (const c of conns) c.terminate();
				wss.close(() => resolve());
			}),
	);
	return {
		url: `ws://127.0.0.1:${port}`,
		received,
		conns,
		handshakes,
		dispatch(t, d) {
			seq += 1;
			conns.at(-1)?.send(JSON.stringify({ op: 0, s: seq, t, d }));
		},
		ack() {
			conns.at(-1)?.send(JSON.stringify({ op: 11 }));
		},
	};
}

function connOpts(gw: FakeGateway, over: Partial<Parameters<typeof createQQGatewayConn>[0]> = {}) {
	return {
		http: integrationIo().http,
		connectionId: "a1",
		resolveGatewayUrl: async () => gw.url,
		getToken: async () => "ACCESS",
		onDiscovered: vi.fn(),
		serviceCtx: makeServiceCtx(),
		logger: makeLogger(),
		reconnectBaseMs: 10,
		...over,
	};
}

const lastIdentify = (gw: FakeGateway) => gw.received.find((f) => f.op === QQ_OPCODE.IDENTIFY);

describe("假网关(测试脚手架)", () => {
	it("独占它的回环端口:别人再在 127.0.0.1 上绑同号端口会撞 EADDRINUSE", async () => {
		const gw = await startFakeGateway();
		const squatter = createServer();
		const outcome = await new Promise<string>((resolve) => {
			squatter.once("error", (e: NodeJS.ErrnoException) => resolve(e.code ?? "error"));
			squatter.listen(Number(new URL(gw.url).port), "127.0.0.1", () => resolve("listening"));
		});
		if (squatter.listening) squatter.close();
		expect(outcome).toBe("EADDRINUSE");
	});
});

describe("createQQGatewayConn — 握手", () => {
	it("收到 HELLO → 回 IDENTIFY(QQBot token + intents + shard[0,1])", async () => {
		const gw = await startFakeGateway();
		const conn = createQQGatewayConn(connOpts(gw));
		cleanups.push(() => conn.close());
		await waitFor(() => lastIdentify(gw) !== undefined);
		const idf = lastIdentify(gw) as { d: { token: string; intents: number; shard: number[] } };
		expect(idf.d.token).toBe("QQBot ACCESS");
		expect(idf.d.shard).toEqual([0, 1]);
		expect(idf.d.intents & (1 << 25)).toBeTruthy();
	});

	it("握手不带浏览器身份与 Cookie:线上没有 user-agent / cookie 头", async () => {
		const gw = await startFakeGateway();
		const conn = createQQGatewayConn(connOpts(gw));
		cleanups.push(() => conn.close());
		await waitFor(() => lastIdentify(gw) !== undefined);
		expect(gw.handshakes).toHaveLength(1);
		expect(gw.handshakes[0]?.cookie).toBeUndefined();
		expect(String(gw.handshakes[0]?.["user-agent"] ?? "")).not.toMatch(/Mozilla/);
	});

	it("网关地址不合法(不是 ws/wss):记 lastError,退避后换个地址仍能连上", async () => {
		const gw = await startFakeGateway();
		let attempt = 0;
		// 第二次取地址那一刻读 lastError:第一次的失败还记着,第二条连接还没 open(open 会清掉它)。
		// 别轮询 lastError —— 它只亮一个退避的工夫(约 10 毫秒),满载下轮询会整段错过。
		let errorBeforeRetry: string | null = null;
		const conn = createQQGatewayConn(
			connOpts(gw, {
				resolveGatewayUrl: async () => {
					attempt += 1;
					if (attempt === 1) return "ftp://nope";
					if (attempt === 2) errorBeforeRetry = conn.lastError;
					return gw.url;
				},
			}),
		);
		cleanups.push(() => conn.close());
		await waitFor(() => lastIdentify(gw) !== undefined);
		expect(attempt).toBeGreaterThanOrEqual(2);
		expect(errorBeforeRetry).toMatch(/ftp:\/\/nope/);
	});

	it("DISPATCH READY → isOnline() 变 true", async () => {
		const gw = await startFakeGateway();
		const conn = createQQGatewayConn(connOpts(gw));
		cleanups.push(() => conn.close());
		await waitFor(() => lastIdentify(gw) !== undefined);
		gw.dispatch("READY", { session_id: "SID", user: { id: "bot" } });
		await waitFor(() => conn.isOnline());
		expect(conn.isOnline()).toBe(true);
	});
});

describe("createQQGatewayConn — openid 捞取", () => {
	it("GROUP_AT_MESSAGE_CREATE → onDiscovered(group 会话)", async () => {
		const gw = await startFakeGateway();
		const onDiscovered = vi.fn();
		const conn = createQQGatewayConn(connOpts(gw, { onDiscovered }));
		cleanups.push(() => conn.close());
		await waitFor(() => lastIdentify(gw) !== undefined);
		gw.dispatch("READY", { session_id: "SID" });
		gw.dispatch("GROUP_AT_MESSAGE_CREATE", {
			group_openid: "G_OPENID",
			author: { member_openid: "M", username: "阿绫" },
		});
		await waitFor(() => onDiscovered.mock.calls.length > 0);
		expect(onDiscovered).toHaveBeenCalledWith({
			scope: "group",
			openid: "G_OPENID",
			displayHint: "阿绫",
		} satisfies QQDiscoveredSession);
	});

	it("C2C_MESSAGE_CREATE → onDiscovered(private 会话)", async () => {
		const gw = await startFakeGateway();
		const onDiscovered = vi.fn();
		const conn = createQQGatewayConn(connOpts(gw, { onDiscovered }));
		cleanups.push(() => conn.close());
		await waitFor(() => lastIdentify(gw) !== undefined);
		gw.dispatch("C2C_MESSAGE_CREATE", { author: { user_openid: "U_OPENID" } });
		await waitFor(() => onDiscovered.mock.calls.length > 0);
		expect(onDiscovered).toHaveBeenCalledWith({ scope: "private", openid: "U_OPENID" });
	});
});

describe("createQQGatewayConn — C2C 私聊正文(审批指令的入口)", () => {
	it("C2C_MESSAGE_CREATE → onInboundPrivate(openid 当 address + 正文)", async () => {
		const gw = await startFakeGateway();
		const onInboundPrivate = vi.fn();
		const conn = createQQGatewayConn(connOpts(gw, { onInboundPrivate }));
		cleanups.push(() => conn.close());
		await waitFor(() => lastIdentify(gw) !== undefined);
		gw.dispatch("C2C_MESSAGE_CREATE", {
			author: { user_openid: "U_OPENID" },
			content: "y",
			id: "M1",
		});
		await waitFor(() => onInboundPrivate.mock.calls.length > 0);
		expect(onInboundPrivate).toHaveBeenCalledWith({ address: "U_OPENID", text: "y" });
	});

	it("群消息不进 onInboundPrivate —— 群里打个 y 不该发出待审的周报", async () => {
		const gw = await startFakeGateway();
		const onInboundPrivate = vi.fn();
		const onDiscovered = vi.fn();
		const conn = createQQGatewayConn(connOpts(gw, { onInboundPrivate, onDiscovered }));
		cleanups.push(() => conn.close());
		await waitFor(() => lastIdentify(gw) !== undefined);
		gw.dispatch("GROUP_AT_MESSAGE_CREATE", { group_openid: "G1", content: "y" });
		// 用 onDiscovered 当节拍器:它一定会被这帧触发,到了就说明这帧处理完了。
		await waitFor(() => onDiscovered.mock.calls.length > 0);
		expect(onInboundPrivate).not.toHaveBeenCalled();
	});

	it("onInboundPrivate 抛错不能带崩连接 —— 它还担着推送", async () => {
		const gw = await startFakeGateway();
		const onInboundPrivate = vi.fn((_msg: InboundPrivateMessage) => {
			throw new Error("指令处理炸了");
		});
		const conn = createQQGatewayConn(connOpts(gw, { onInboundPrivate }));
		cleanups.push(() => conn.close());
		await waitFor(() => lastIdentify(gw) !== undefined);
		gw.dispatch("C2C_MESSAGE_CREATE", { author: { user_openid: "U1" }, content: "y" });
		await waitFor(() => onInboundPrivate.mock.calls.length > 0);
		// 还活着的直接证据:再来一帧照样派发到。
		gw.dispatch("C2C_MESSAGE_CREATE", { author: { user_openid: "U1" }, content: "n" });
		await waitFor(() => onInboundPrivate.mock.calls.length > 1);
		expect(onInboundPrivate.mock.calls[1]?.[0]).toEqual({ address: "U1", text: "n" });
	});
});

describe("createQQGatewayConn — 群消息正文(链接解析的入口)", () => {
	// 群主把机器人的消息范围放到「获取群内全部消息」后,不 @ 的群消息以 GROUP_MESSAGE_CREATE
	// 下发;@ 了机器人的照旧是 GROUP_AT_MESSAGE_CREATE。两种都得交出去 —— 三档范围是 QQ 那边
	// 的设置,我们这边收到什么解析什么。
	it("GROUP_MESSAGE_CREATE → onInboundGroup(群 openid + 发言者 + 正文)", async () => {
		const gw = await startFakeGateway();
		const onInboundGroup = vi.fn();
		const conn = createQQGatewayConn(connOpts(gw, { onInboundGroup }));
		cleanups.push(() => conn.close());
		await waitFor(() => lastIdentify(gw) !== undefined);
		gw.dispatch("GROUP_MESSAGE_CREATE", {
			group_openid: "G1",
			author: { member_openid: "M1", id: "M1" },
			content: "看这个 https://www.bilibili.com/video/BV1zMtU6uEEb/",
			id: "MSG1",
			timestamp: "2026-09-02T12:00:00+08:00",
		});
		await waitFor(() => onInboundGroup.mock.calls.length > 0);
		expect(onInboundGroup).toHaveBeenCalledWith({
			address: "G1",
			senderId: "M1",
			text: "看这个 https://www.bilibili.com/video/BV1zMtU6uEEb/",
			sharedLinks: [],
		} satisfies InboundGroupMessage);
	});

	it("GROUP_AT_MESSAGE_CREATE 同样进 onInboundGroup;C2C 不进", async () => {
		const gw = await startFakeGateway();
		const onInboundGroup = vi.fn();
		const onDiscovered = vi.fn();
		const conn = createQQGatewayConn(connOpts(gw, { onInboundGroup, onDiscovered }));
		cleanups.push(() => conn.close());
		await waitFor(() => lastIdentify(gw) !== undefined);
		gw.dispatch("GROUP_AT_MESSAGE_CREATE", {
			group_openid: "G1",
			author: { member_openid: "M1" },
			content: " https://b23.tv/abc",
		});
		await waitFor(() => onInboundGroup.mock.calls.length > 0);
		expect(onInboundGroup).toHaveBeenCalledWith({
			address: "G1",
			senderId: "M1",
			text: " https://b23.tv/abc",
			sharedLinks: [],
		});
		gw.dispatch("C2C_MESSAGE_CREATE", {
			author: { user_openid: "U1" },
			content: "https://b23.tv/x",
		});
		await waitFor(() => onDiscovered.mock.calls.length > 1);
		expect(onInboundGroup).toHaveBeenCalledTimes(1);
	});

	it("群里艾特机器人回传测试码，平台的前导 mention 不混进正文", async () => {
		const gw = await startFakeGateway();
		const onInboundGroup = vi.fn();
		const conn = createQQGatewayConn(connOpts(gw, { onInboundGroup }));
		cleanups.push(() => conn.close());
		await waitFor(() => lastIdentify(gw) !== undefined);
		gw.dispatch("GROUP_AT_MESSAGE_CREATE", {
			group_openid: "G1",
			author: { member_openid: "U1" },
			content: "<@!12345> BN-abc123",
		});
		await waitFor(() => onInboundGroup.mock.calls.length > 0);
		expect(onInboundGroup).toHaveBeenCalledWith(expect.objectContaining({ text: "BN-abc123" }));
	});

	it("GROUP_MESSAGE_CREATE 不进发现表 —— 普通群聊不该搅动面板的会话列表", async () => {
		const gw = await startFakeGateway();
		const onDiscovered = vi.fn();
		const onInboundGroup = vi.fn();
		const conn = createQQGatewayConn(connOpts(gw, { onDiscovered, onInboundGroup }));
		cleanups.push(() => conn.close());
		await waitFor(() => lastIdentify(gw) !== undefined);
		gw.dispatch("GROUP_MESSAGE_CREATE", {
			group_openid: "G2",
			author: { member_openid: "M" },
			content: "hi",
		});
		// 用 onInboundGroup 当节拍器:这帧一定会到它那儿,到了就说明发现表那步也过去了。
		await waitFor(() => onInboundGroup.mock.calls.length > 0);
		expect(onDiscovered).not.toHaveBeenCalled();
		// 被 @ 的那条照旧进发现表。
		gw.dispatch("GROUP_AT_MESSAGE_CREATE", { group_openid: "G2", content: "@bot hi" });
		await waitFor(() => onDiscovered.mock.calls.length > 0);
		expect(onDiscovered).toHaveBeenCalledWith({ scope: "group", openid: "G2" });
	});

	it("onInboundGroup 抛错不能带崩连接", async () => {
		const gw = await startFakeGateway();
		const onInboundGroup = vi.fn((_msg: InboundGroupMessage) => {
			throw new Error("解析炸了");
		});
		const conn = createQQGatewayConn(connOpts(gw, { onInboundGroup }));
		cleanups.push(() => conn.close());
		await waitFor(() => lastIdentify(gw) !== undefined);
		gw.dispatch("GROUP_MESSAGE_CREATE", {
			group_openid: "G1",
			author: { member_openid: "M" },
			content: "a",
		});
		await waitFor(() => onInboundGroup.mock.calls.length > 0);
		gw.dispatch("GROUP_MESSAGE_CREATE", {
			group_openid: "G1",
			author: { member_openid: "M" },
			content: "b",
		});
		await waitFor(() => onInboundGroup.mock.calls.length > 1);
		expect(onInboundGroup.mock.calls[1]?.[0]).toEqual({
			address: "G1",
			senderId: "M",
			text: "b",
			sharedLinks: [],
		});
	});
});

describe("createQQGatewayConn — 心跳与重连", () => {
	it("按 heartbeat_interval 发 op1 心跳帧", async () => {
		const gw = await startFakeGateway({ heartbeatInterval: 30 });
		const conn = createQQGatewayConn(connOpts(gw));
		cleanups.push(() => conn.close());
		await waitFor(() => gw.received.some((f) => f.op === QQ_OPCODE.HEARTBEAT));
		expect(gw.received.some((f) => f.op === QQ_OPCODE.HEARTBEAT)).toBe(true);
	});

	it("僵尸连接(无 ACK)→ 关闭并重连(出现第二条连接)", async () => {
		const gw = await startFakeGateway({ heartbeatInterval: 25 });
		const conn = createQQGatewayConn(connOpts(gw));
		cleanups.push(() => conn.close());
		// 从不回 ACK:第一次心跳后 acked=false,第二次心跳判定僵尸 → close → 重连。
		await waitFor(() => gw.conns.length >= 2, 5000);
		expect(gw.conns.length).toBeGreaterThanOrEqual(2);
	});

	it("断线重连且会话未失效 → 发 RESUME(op6) 而非重新 IDENTIFY", async () => {
		const gw = await startFakeGateway();
		const conn = createQQGatewayConn(connOpts(gw));
		cleanups.push(() => conn.close());
		await waitFor(() => lastIdentify(gw) !== undefined);
		gw.dispatch("READY", { session_id: "SID42" });
		await waitFor(() => conn.isOnline());
		// 普通断开(code 1006 < 4000)→ 不清会话 → 重连后 RESUME。
		gw.conns.at(-1)?.close();
		await waitFor(() => gw.received.some((f) => f.op === QQ_OPCODE.RESUME), 5000);
		const resume = gw.received.find((f) => f.op === QQ_OPCODE.RESUME) as {
			d: { session_id: string; seq: number };
		};
		expect(resume.d.session_id).toBe("SID42");
	});

	it("close() → 离线且不再重连", async () => {
		const gw = await startFakeGateway();
		const conn = createQQGatewayConn(connOpts(gw));
		await waitFor(() => lastIdentify(gw) !== undefined);
		conn.close();
		expect(conn.isOnline()).toBe(false);
		const before = gw.conns.length;
		await sleep(80);
		expect(gw.conns.length).toBe(before); // 没有新连接
	});
});

/**
 * 网关连不上的上报:从开机或掉线起连续不在线满窗口(缺省 60 秒,测试注入小值)才叫 `onOffline`,
 * READY / RESUMED 之后叫 `onOnline`。QQ 约每 30 分钟主动要求重连一次,几秒内就回来,不该算故障。
 */
describe("createQQGatewayConn — 网关连不上的上报", () => {
	const WINDOW = 120;

	it("开机后一直连不上:满窗口才报一次,带最近一次的原因;之前不报", async () => {
		const onOffline = vi.fn();
		const conn = createQQGatewayConn(
			connOpts({ url: "" } as FakeGateway, {
				resolveGatewayUrl: async () => {
					throw new Error("getGateway 响应无 url");
				},
				reconnectBaseMs: 20,
				offlineReportMs: WINDOW,
				onOffline,
			}),
		);
		cleanups.push(() => conn.close());
		await sleep(WINDOW / 2);
		expect(onOffline).not.toHaveBeenCalled();
		await waitFor(() => onOffline.mock.calls.length > 0);
		expect(onOffline).toHaveBeenCalledTimes(1);
		expect(onOffline.mock.calls[0]?.[0]).toMatch(/getGateway 响应无 url/);
		// 此后继续连不上也不重复报。
		await sleep(WINDOW);
		expect(onOffline).toHaveBeenCalledTimes(1);
	});

	it("窗口内连上(READY)就不报,也不叫 onOnline", async () => {
		const gw = await startFakeGateway();
		const onOffline = vi.fn();
		const onOnline = vi.fn();
		const conn = createQQGatewayConn(
			connOpts(gw, { offlineReportMs: WINDOW, onOffline, onOnline }),
		);
		cleanups.push(() => conn.close());
		await waitFor(() => lastIdentify(gw) !== undefined);
		gw.dispatch("READY", { session_id: "SID" });
		await waitFor(() => conn.isOnline());
		await sleep(WINDOW * 2);
		expect(onOffline).not.toHaveBeenCalled();
		expect(onOnline).not.toHaveBeenCalled();
	});

	it("在线后掉线、窗口内重连回来:不报(服务端定期要求重连就是这样)", async () => {
		const gw = await startFakeGateway();
		const onOffline = vi.fn();
		const conn = createQQGatewayConn(connOpts(gw, { offlineReportMs: WINDOW, onOffline }));
		cleanups.push(() => conn.close());
		await waitFor(() => lastIdentify(gw) !== undefined);
		gw.dispatch("READY", { session_id: "SID" });
		await waitFor(() => conn.isOnline());
		gw.conns.at(-1)?.close();
		await waitFor(() => gw.received.some((f) => f.op === QQ_OPCODE.RESUME), 5000);
		gw.dispatch("RESUMED", {});
		await waitFor(() => conn.isOnline());
		await sleep(WINDOW * 2);
		expect(onOffline).not.toHaveBeenCalled();
	});

	it("报过之后连上(READY):叫一次 onOnline", async () => {
		const gw = await startFakeGateway();
		const onOffline = vi.fn();
		const onOnline = vi.fn();
		let reachable = false;
		const conn = createQQGatewayConn(
			connOpts(gw, {
				resolveGatewayUrl: async () => {
					if (!reachable) throw new Error("连不上");
					return gw.url;
				},
				reconnectBaseMs: 20,
				// 退避上限压小:不压的话,放行时排着的那次重连要等的差不多是已经过去的时长(每失败一次翻一倍),
				// 放行前慢多少、放行后就再慢多少。
				reconnectMaxMs: 50,
				offlineReportMs: WINDOW,
				onOffline,
				onOnline,
			}),
		);
		cleanups.push(() => conn.close());
		await waitFor(() => onOffline.mock.calls.length > 0);
		expect(onOnline).not.toHaveBeenCalled();
		reachable = true;
		await waitFor(() => lastIdentify(gw) !== undefined);
		gw.dispatch("READY", { session_id: "SID" });
		await waitFor(() => onOnline.mock.calls.length > 0);
		expect(onOnline).toHaveBeenCalledTimes(1);
	});

	it("连不上期间连接反复建立又被掐断、过了好几个窗口:只报一次;连上清掉后再掉线,满窗口才再报", async () => {
		const gw = await startFakeGateway();
		const onOffline = vi.fn();
		const onOnline = vi.fn();
		const conn = createQQGatewayConn(
			// 退避上限压小:每 10 毫秒掐一次,握手常常赶不及 open、退避的次数会一直涨,
			// 缺省的 30 秒上限会让「放它连上」之后好几秒等不到重连。
			connOpts(gw, {
				reconnectBaseMs: 10,
				reconnectMaxMs: 50,
				offlineReportMs: WINDOW,
				onOffline,
				onOnline,
			}),
		);
		cleanups.push(() => conn.close());
		// 网关接得上 WS、却从不 READY,握手一次次被掐断(每次 close 都是一次「再计时」的机会)。
		let killing = true;
		const killer = setInterval(() => {
			if (killing) for (const c of gw.conns) c.terminate();
		}, 10);
		cleanups.push(() => clearInterval(killer));

		await waitFor(() => onOffline.mock.calls.length > 0);
		await sleep(WINDOW * 3);
		expect(onOffline).toHaveBeenCalledTimes(1);

		// 放它连上:READY 之后清一次。
		killing = false;
		// 等最近一条连接是开着的就行:不能等「又收到一帧」—— 停掐的那一刻若正好有条连接已经发过
		// IDENTIFY,之后再没有新帧,会一直等到超时。READY 客户端收到就认,不看它发没发过 IDENTIFY。
		await waitFor(() => gw.conns.at(-1)?.readyState === 1, 5000);
		gw.dispatch("READY", { session_id: "SID" });
		await waitFor(() => onOnline.mock.calls.length > 0);
		expect(onOnline).toHaveBeenCalledTimes(1);

		// 再掉线:从这一刻起满一个窗口才再报,窗口前不报。
		killing = true;
		await sleep(WINDOW / 3);
		expect(onOffline).toHaveBeenCalledTimes(1);
		await waitFor(() => onOffline.mock.calls.length > 1);
		await sleep(WINDOW * 3);
		expect(onOffline).toHaveBeenCalledTimes(2);
	}, 15000);

	it("close() 之后不再报", async () => {
		const onOffline = vi.fn();
		const conn = createQQGatewayConn(
			connOpts({ url: "" } as FakeGateway, {
				resolveGatewayUrl: async () => {
					throw new Error("连不上");
				},
				reconnectBaseMs: 20,
				offlineReportMs: WINDOW,
				onOffline,
			}),
		);
		conn.close();
		await sleep(WINDOW * 2);
		expect(onOffline).not.toHaveBeenCalled();
	});
});

describe("createQQGatewayConn — RECONNECT/RESUMED 日志开关", () => {
	// QQ 官方网关约每 30 分钟主动要求重连一次,属正常协议行为;默认(缺省
	// shouldLogReconnects)不应刷屏打印。
	it("缺省 shouldLogReconnects → 服务端 RECONNECT(op7)+续连 RESUMED 都不打日志", async () => {
		const gw = await startFakeGateway();
		const logger = makeLogger();
		const conn = createQQGatewayConn(connOpts(gw, { logger }));
		cleanups.push(() => conn.close());
		await waitFor(() => lastIdentify(gw) !== undefined);
		gw.dispatch("READY", { session_id: "SID" });
		await waitFor(() => conn.isOnline());

		gw.conns.at(-1)?.send(JSON.stringify({ op: QQ_OPCODE.RECONNECT }));
		await waitFor(() => gw.received.some((f) => f.op === QQ_OPCODE.RESUME), 5000);
		gw.dispatch("RESUMED", {});
		await sleep(30);

		const warned = (logger.warn as ReturnType<typeof vi.fn>).mock.calls
			.map(([message, ...args]) => logMessage(String(message), args))
			.join(" ");
		const infoed = (logger.info as ReturnType<typeof vi.fn>).mock.calls
			.map(([message, ...args]) => logMessage(String(message), args))
			.join(" ");
		expect(warned).not.toContain("RECONNECT");
		expect(infoed).not.toContain("RESUMED");
	});

	it("shouldLogReconnects() 返回 true → 打印 RECONNECT 与 RESUMED", async () => {
		const gw = await startFakeGateway();
		const logger = makeLogger();
		const conn = createQQGatewayConn(connOpts(gw, { logger, shouldLogReconnects: () => true }));
		cleanups.push(() => conn.close());
		await waitFor(() => lastIdentify(gw) !== undefined);
		gw.dispatch("READY", { session_id: "SID" });
		await waitFor(() => conn.isOnline());

		gw.conns.at(-1)?.send(JSON.stringify({ op: QQ_OPCODE.RECONNECT }));
		await waitFor(() => gw.received.some((f) => f.op === QQ_OPCODE.RESUME), 5000);
		gw.dispatch("RESUMED", {});
		await waitFor(
			() =>
				(logger.info as ReturnType<typeof vi.fn>).mock.calls.some((c) =>
					logMessage(String(c[0]), c.slice(1)).includes("RESUMED"),
				),
			5000,
		);

		const warned = (logger.warn as ReturnType<typeof vi.fn>).mock.calls
			.map(([message, ...args]) => logMessage(String(message), args))
			.join(" ");
		const infoed = (logger.info as ReturnType<typeof vi.fn>).mock.calls
			.map(([message, ...args]) => logMessage(String(message), args))
			.join(" ");
		expect(warned).toContain("RECONNECT");
		expect(infoed).toContain("RESUMED");
	});
});

describe("QQ 网关诊断", () => {
	it("取凭据失败按输出时四语给平实说明，保留原错误和cause，不记录凭据", async () => {
		const gw = await startFakeGateway();
		const error = new Error("raw token failure", { cause: new Error("network") });
		const logger = makeLogger();
		for (const [locale, text] of [
			["zh-CN", "QQ 网关获取访问凭据失败，关闭当前连接"],
			["en", "QQ gateway access token retrieval failed; closing the current connection"],
			["ja", "QQゲートウェイのアクセストークン取得に失敗したため、現在の接続を閉じます"],
			["zh-TW", "QQ 閘道取得存取憑據失敗，關閉目前連線"],
		] as const) {
			i18n.set({ locale, voice: "maid" });
			const conn = createQQGatewayConn(
				connOpts(gw, {
					logger,
					reconnectBaseMs: 1000,
					getToken: async () => {
						throw error;
					},
				}),
			);
			cleanups.push(() => conn.close());
			await waitFor(() => vi.mocked(logger.warn).mock.calls.length > 0);
			expect(logger.warn).toHaveBeenLastCalledWith(text, { connectionId: "a1", error });
			expect(
				(vi.mocked(logger.warn).mock.calls.at(-1)?.[1] as { error: unknown } | undefined)?.error,
			).toBe(error);
			conn.close();
			vi.mocked(logger.warn).mockClear();
		}
	});

	it("网关地址获取失败时打 warn 日志并带原错误", async () => {
		const error = new Error("gateway 502");
		const logger = makeLogger();
		const conn = createQQGatewayConn(
			connOpts({ url: "" } as FakeGateway, {
				logger,
				reconnectBaseMs: 1000,
				resolveGatewayUrl: async () => {
					throw error;
				},
			}),
		);
		cleanups.push(() => conn.close());
		await waitFor(() => vi.mocked(logger.warn).mock.calls.length > 0);
		expect(logger.warn).toHaveBeenCalledWith("QQ 网关地址获取失败，稍后重试", {
			connectionId: "a1",
			error,
		});
	});

	it("网关地址协议不合法时打 warn 日志并带原因", async () => {
		const logger = makeLogger();
		const conn = createQQGatewayConn(
			connOpts({ url: "" } as FakeGateway, {
				logger,
				reconnectBaseMs: 1000,
				resolveGatewayUrl: async () => "ftp://nope",
			}),
		);
		cleanups.push(() => conn.close());
		await waitFor(() => vi.mocked(logger.warn).mock.calls.length > 0);
		expect(logger.warn).toHaveBeenCalledWith(
			"QQ 网关连接建立失败，稍后重试",
			expect.objectContaining({
				connectionId: "a1",
				message: expect.stringContaining("ftp://nope"),
			}),
		);
	});

	it("网关带 4006 关闭时记 warn 日志与 lastError，并重新 IDENTIFY", async () => {
		const gw = await startFakeGateway();
		const logger = makeLogger();
		let allowReconnect!: () => void;
		const reconnectGate = new Promise<void>((resolve) => {
			allowReconnect = resolve;
		});
		let resolveCalls = 0;
		const conn = createQQGatewayConn(
			connOpts(gw, {
				logger,
				resolveGatewayUrl: async () => {
					resolveCalls += 1;
					if (resolveCalls > 1) await reconnectGate;
					return gw.url;
				},
			}),
		);
		cleanups.push(() => {
			allowReconnect();
			conn.close();
		});
		await waitFor(() => lastIdentify(gw) !== undefined);
		gw.dispatch("READY", { session_id: "SID" });
		await waitFor(() => conn.isOnline());

		gw.conns.at(-1)?.close(4006, "invalid session");
		await waitFor(() => vi.mocked(logger.warn).mock.calls.length > 0);
		expect(logger.warn).toHaveBeenCalledWith("QQ 网关连接已关闭，准备重连", {
			connectionId: "a1",
			code: 4006,
			reason: "invalid session",
		});
		expect(conn.lastError).toBe("code 4006: invalid session");
		allowReconnect();
		await waitFor(() => gw.received.filter((f) => f.op === QQ_OPCODE.IDENTIFY).length >= 2, 5000);
	});

	it("4014 无权限关闭时降级为群聊与单聊事件(1<<25)重试，并打 warn 日志", async () => {
		const gw = await startFakeGateway();
		const logger = makeLogger();
		const conn = createQQGatewayConn(connOpts(gw, { logger }));
		cleanups.push(() => conn.close());
		await waitFor(() => lastIdentify(gw) !== undefined);

		gw.conns.at(-1)?.close(4014, "disallowed intents");
		await waitFor(() => gw.received.filter((f) => f.op === QQ_OPCODE.IDENTIFY).length >= 2, 5000);
		const secondIdentify = gw.received.filter((f) => f.op === QQ_OPCODE.IDENTIFY)[1] as {
			d: { intents: number };
		};
		expect(secondIdentify.d.intents).toBe((1 << 25) >>> 0);
		expect(logger.warn).toHaveBeenCalledWith(
			"QQ 网关拒绝当前事件订阅权限，降级为仅订阅群聊与单聊事件后重试",
			expect.objectContaining({
				connectionId: "a1",
				code: 4014,
				reason: "disallowed intents",
				fallbackIntents: (1 << 25) >>> 0,
			}),
		);

		gw.dispatch("READY", { session_id: "SID_FALLBACK" });
		await waitFor(() => conn.isOnline());
		expect(conn.isOnline()).toBe(true);
	});

	it("已降级到 1<<25 后仍收 4014 时记 error 并停止重连，且满窗口触发 onOffline", async () => {
		const gw = await startFakeGateway();
		const logger = makeLogger();
		const onOffline = vi.fn();
		const conn = createQQGatewayConn(
			connOpts(gw, {
				logger,
				intents: (1 << 25) >>> 0,
				reconnectBaseMs: 10,
				reconnectMaxMs: 20,
				offlineReportMs: 80,
				onOffline,
			}),
		);
		cleanups.push(() => conn.close());
		await waitFor(() => lastIdentify(gw) !== undefined);

		gw.conns.at(-1)?.close(4014, "disallowed intents");
		await waitFor(() => vi.mocked(logger.error).mock.calls.length > 0);
		expect(logger.error).toHaveBeenCalledWith("QQ 网关返回不可自动重连的关闭码，停止重连", {
			connectionId: "a1",
			code: 4014,
			reason: "disallowed intents",
		});
		expect(conn.lastError).toBe("code 4014: disallowed intents");
		const connCountAfterClose = gw.conns.length;
		await waitFor(() => onOffline.mock.calls.length > 0);
		expect(onOffline.mock.calls[0]?.[0]).toContain("4014");
		expect(gw.conns.length).toBe(connCountAfterClose);
	});

	it.each([
		[4914, "bot offline"],
		[4915, "bot banned"],
	] as const)("网关返回 %i 时记 error 并停止重连", async (code, reason) => {
		const gw = await startFakeGateway();
		const logger = makeLogger();
		const conn = createQQGatewayConn(
			connOpts(gw, { logger, reconnectBaseMs: 10, reconnectMaxMs: 20 }),
		);
		cleanups.push(() => conn.close());
		await waitFor(() => lastIdentify(gw) !== undefined);

		gw.conns.at(-1)?.close(code, reason);
		await waitFor(() => vi.mocked(logger.error).mock.calls.length > 0);
		expect(logger.error).toHaveBeenCalledWith("QQ 网关返回不可自动重连的关闭码，停止重连", {
			connectionId: "a1",
			code,
			reason,
		});
		expect(conn.lastError).toBe(`code ${code}: ${reason}`);
		const connCountAfterClose = gw.conns.length;
		await sleep(60);
		expect(gw.conns.length).toBe(connCountAfterClose);
	});
});
