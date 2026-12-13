import type { Server as HttpServer, IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import type { ResourceSample, ResourcesHydrate } from "@bilibili-notify/contract";
import type { SourceAuth } from "@bilibili-notify/internal";
import { type Disposable, issuesFromZod, type MessageBus } from "@bilibili-notify/internal";
import { type RawData, WebSocket, WebSocketServer } from "ws";
import { isDesktopWsTokenAllowed } from "../auth/desktop-token.js";
import { isOriginAllowed, normalizeAllowedOrigins } from "../auth/origin.js";
import type { WsTicketStore } from "../auth/ws-ticket.js";
import { logText, t as serverText } from "../i18n/index.js";
import type { NodeServiceContext } from "../runtime/service-context.js";
import { handleLoginConnection } from "./browser-login.js";
import { attachChannelWiring, buildStateHydrate } from "./channels.js";
import { createLogChannel, type LogChannel } from "./log-channel.js";
import {
	CHANNELS,
	type ChannelName,
	type ClientControl,
	ClientControlSchema,
	DEFAULT_HEARTBEAT_INTERVAL_MS,
	DEFAULT_HEARTBEAT_TIMEOUT_MS,
	MAX_CONTROL_MESSAGE_BYTES,
	SEND_BACKPRESSURE_THRESHOLD_BYTES,
	type WsEnvelope,
	type WsEventEnvelope,
} from "./types.js";

/**
 * `resources` 频道要的那点能力 —— 结构性口,WS 这层不认识采样器本体。
 * 生产实现是 `runtime/resource-monitor.ts` 的 `ResourceMonitor`。
 */
interface ResourceMonitorSource {
	hydrate(): ResourcesHydrate;
	subscribe(listener: (sample: ResourceSample) => void): Disposable;
}

/** Public options accepted by `createWsServer`. */
export interface CreateWsServerOptions {
	httpServer: HttpServer;
	loginSource?: (key: string) => SourceAuth | undefined;
	bus: MessageBus;
	serviceCtx: NodeServiceContext;
	/** Path the upgrade handler matches. Defaults to '/ws'. */
	path?: string;
	/** Server-issued ping interval, ms. Defaults to 30s. Tests may override. */
	heartbeatIntervalMs?: number;
	/** Pong timeout, ms. Defaults to 60s. Tests may override. */
	heartbeatTimeoutMs?: number;
	/** Optional pre-built log channel. We create one if not provided. */
	logChannel?: LogChannel;
	/**
	 * 资源采样器 —— `resources` 频道的数据源。订阅那一刻交出 hydrate,之后每个样本推一帧。
	 * 省掉不传就是这台没接采样器:订阅照常 ACK,只是没有帧。
	 */
	resources?: ResourceMonitorSource;
	/**
	 * Whether dashboard auth is enabled. When true the WS upgrade handshake
	 * requires a valid one-shot `?ticket=` (issued by the cookie-authed
	 * `POST /api/ws/ticket`). Cookie-only model (Q4/Q7d): the legacy
	 * `Authorization: Basic` and `?token=<b64(user:pass)>` upgrade paths were
	 * removed — no Basic anywhere, raw credentials never appear in a URL.
	 * When false, no auth check is performed (matches the HTTP layer + the
	 * bootstrap-layer warn log).
	 */
	authRequired?: boolean;
	/**
	 * WS upgrade ticket store。前端 WebSocket 不能附带 Authorization 头,改用
	 * `?ticket=<xxx>` 完成 upgrade。`POST /api/ws/ticket` 签发的 ticket
	 * 在这里通过 consume() 验证(一次性、短时)。null = basicAuth 未启用。
	 */
	wsTicketStore?: WsTicketStore | null;
	/**
	 * Origin whitelist. When provided + non-empty, the upgrade request's
	 * `Origin` header must be in the list or the socket is destroyed before the
	 * WS handshake completes. When unset/empty, the gate is disabled.
	 */
	allowedOrigins?: readonly string[];
	/** Desktop launcher local token gate. When set, /ws requires ?desktopToken=. */
	desktopToken?: string;
}

/** Public surface returned by `createWsServer`. */
export interface WsServer extends Disposable {
	/** Number of currently connected clients. Useful in tests. */
	readonly clientCount: number;
	/** Underlying ws.WebSocketServer (for advanced inspection). */
	readonly wss: WebSocketServer;
	/** Direct access to the log channel — bootstrap installs it as serviceCtx.onLog. */
	readonly logChannel: LogChannel;
	/**
	 * `dispose()` 只发关闭帧;关停排空到点还没关掉的连接用它直接断开,回断了几个。
	 * 不回关闭帧的对端会一直占着 HTTP server,关停就关不下去。
	 */
	terminate(): number;
}

interface WsClient {
	socket: WebSocket;
	subscriptions: Set<ChannelName>;
	/** True iff the most recent server ping has been answered. */
	alive: boolean;
	/** True iff we've already logged a backpressure-drop warning for this client. */
	backpressureWarned: boolean;
	id: number;
}

let clientSeq = 0;

/**
 * Spin up the WS layer. Mounts a single endpoint (`/ws` by default) on the
 * provided HTTP server, multiplexes 4 logical channels onto it, and bridges
 * each channel back to its source events on the MessageBus.
 *
 * Bus subscriptions are taken once for the whole process; per-client work is
 * just maintaining a `Set<ChannelName>` and writing envelopes when the client
 * is subscribed.
 */
export function createWsServer(opts: CreateWsServerOptions): WsServer {
	const path = opts.path ?? "/ws";
	const heartbeatInterval = opts.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
	const heartbeatTimeout = opts.heartbeatTimeoutMs ?? DEFAULT_HEARTBEAT_TIMEOUT_MS;
	const log = opts.serviceCtx.logger;
	const logChannel = opts.logChannel ?? createLogChannel();

	const wss = new WebSocketServer({ noServer: true });
	const loginSockets = new WebSocketServer({ noServer: true, maxPayload: 1024 });
	const clients = new Set<WsClient>();
	// roster[channel] = clients subscribed to that channel — O(1) fan-out.
	const roster: Record<ChannelName, Set<WsClient>> = {
		auth: new Set(),
		"push-events": new Set(),
		log: new Set(),
		state: new Set(),
		resources: new Set(),
	};

	// ---------------- HTTP upgrade ---------------------------------------------
	// Shared with the session-route Origin gate (auth/origin.ts) — one source
	// of truth so HTTP and WS agree on what "allowed origin" means.
	const allowedOrigins = normalizeAllowedOrigins(opts.allowedOrigins);
	const authRequired = opts.authRequired ?? false;
	const desktopToken = opts.desktopToken;

	const rejectUnauthorized = (socket: Duplex): void => {
		try {
			socket.write(
				"HTTP/1.1 401 Unauthorized\r\n" +
					// No WWW-Authenticate: cookie-only model, no Basic challenge.
					"Connection: close\r\n" +
					"Content-Length: 0\r\n" +
					"\r\n",
			);
		} catch {
			// best-effort; we destroy regardless.
		}
		try {
			socket.destroy();
		} catch {
			// already gone
		}
	};

	const checkAuth = (req: IncomingMessage): boolean => {
		if (!authRequired) return true;
		// Cookie-only (Q7d): the sole accepted upgrade credential is a one-shot
		// `?ticket=` issued by the cookie-authed `POST /api/ws/ticket`,
		// consumed (and invalidated) here. The browser can't set custom headers
		// on `new WebSocket()`, and raw credentials must never land in a URL
		// (reverse-proxy access logs) — so the Basic header and `?token=` paths
		// were deliberately removed.
		const url = req.url ?? "";
		const q = url.indexOf("?");
		if (q >= 0) {
			const params = new URLSearchParams(url.slice(q + 1));
			const ticket = params.get("ticket");
			if (ticket && opts.wsTicketStore?.consume(ticket)) return true;
		}
		return false;
	};

	const checkOrigin = (req: IncomingMessage): boolean =>
		isOriginAllowed(req.headers.origin, allowedOrigins);

	const onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer): void => {
		// We only handle our own path; anything else is rejected so that other
		// modules (or future routes) can claim their own paths via `server.on('upgrade')`.
		const url = req.url ?? "";
		if (!url.startsWith(path)) {
			// Another upgrade handler may want this; do nothing instead of destroying.
			return;
		}
		// Origin gate first — if a request is not from a trusted origin we don't
		// even tell it auth is required, just terminate.
		const login = url.split("?")[0] === `${path}/login`;
		const origin = URL.parse(req.headers.origin ?? "");
		if (
			!checkOrigin(req) ||
			(login &&
				!allowedOrigins.length &&
				!desktopToken &&
				(!origin ||
					!["http:", "https:"].includes(origin.protocol) ||
					origin.host !== req.headers.host))
		) {
			log.warn(logText("log.ws.originRejected"), { origin: req.headers.origin });
			try {
				socket.destroy();
			} catch {
				// already gone
			}
			return;
		}
		if (desktopToken && !isDesktopWsTokenAllowed(req.url, desktopToken)) {
			log.warn(logText("log.ws.desktopRejected"));
			rejectUnauthorized(socket);
			return;
		}
		// Auth gate — emit a real 401 so curl/clients see the right code.
		if (!checkAuth(req)) {
			log.warn(logText("log.ws.authRejected"));
			rejectUnauthorized(socket);
			return;
		}
		if (login) {
			const lookup = opts.loginSource;
			if (!lookup) {
				rejectUnauthorized(socket);
				return;
			}
			loginSockets.handleUpgrade(req, socket, head, (ws) => handleLoginConnection(ws, lookup));
			return;
		}
		wss.handleUpgrade(req, socket, head, (socket) => {
			wss.emit("connection", socket, req);
		});
	};
	opts.httpServer.on("upgrade", onUpgrade);

	// ---------------- Send helpers ---------------------------------------------
	function sendRaw(client: WsClient, envelope: WsEnvelope): void {
		if (client.socket.readyState !== WebSocket.OPEN) return;
		// Backpressure: if the kernel send buffer is over threshold, drop and warn once.
		if (client.socket.bufferedAmount > SEND_BACKPRESSURE_THRESHOLD_BYTES) {
			if (!client.backpressureWarned) {
				client.backpressureWarned = true;
				log.warn(logText("log.ws.backpressure"), {
					clientId: client.id,
					thresholdBytes: SEND_BACKPRESSURE_THRESHOLD_BYTES,
				});
			}
			return;
		}
		// Reset the warn flag when buffer drains below threshold.
		if (client.backpressureWarned && client.socket.bufferedAmount === 0) {
			client.backpressureWarned = false;
		}
		try {
			client.socket.send(JSON.stringify(envelope));
		} catch (err) {
			log.warn(logText("log.ws.sendFailed"), { clientId: client.id, error: err });
		}
	}

	/**
	 * 采样监听的**惰性挂载**:只在有人订着 `resources` 时挂,最后一个走了就摘。
	 *
	 * 面板不在这一页时没人要这些数字,挂着只是白算 —— 而且浏览器子树那一项要起子进程,
	 * 空转的代价不是零。订阅者数是唯一的开关,显式 unsubscribe 与断线走的是同一条路。
	 */
	let resourceHandle: Disposable | null = null;

	function syncResourceListener(): void {
		const wanted = roster.resources.size > 0;
		if (wanted && !resourceHandle && opts.resources) {
			resourceHandle = opts.resources.subscribe((sample) => {
				broadcast({
					type: "resources",
					event: "sample",
					ts: new Date().toISOString(),
					data: sample,
				});
			});
			return;
		}
		if (!wanted && resourceHandle) {
			resourceHandle.dispose();
			resourceHandle = null;
		}
	}

	function broadcast(envelope: WsEventEnvelope): void {
		const channelClients = roster[envelope.type];
		if (!channelClients || channelClients.size === 0) return;
		// Snapshot to avoid mutation-during-iteration if a send triggers a close.
		for (const c of [...channelClients]) sendRaw(c, envelope);
	}

	// ---------------- Channel wiring (single bus subscription set) -------------
	const wiring = attachChannelWiring({
		bus: opts.bus,
		log: logChannel,
		publish: broadcast,
	});

	// ---------------- Heartbeat ------------------------------------------------
	let heartbeatHandle: NodeJS.Timeout | undefined;
	const heartbeat = (): void => {
		const now = Date.now();
		for (const client of [...clients]) {
			if (!client.alive) {
				log.warn(logText("log.ws.pongTimeout"), { clientId: client.id });
				try {
					client.socket.terminate();
				} catch {
					// already gone
				}
				continue;
			}
			client.alive = false;
			sendRaw(client, { type: "ping", ts: new Date(now).toISOString() });
		}
	};
	if (heartbeatInterval > 0) {
		heartbeatHandle = setInterval(heartbeat, heartbeatInterval);
		// Also stash a hard timeout: a client whose pong never lands by
		// `heartbeatTimeout` ms after a ping is terminated. We use the heartbeat
		// loop itself for this — `client.alive` is reset on pong; flipped to
		// false by ping; if still false at the next tick, we kill it. The user
		// can tune intervals for their environment.
		// Choose loop frequency to honour the timeout precisely.
	}
	// In addition, set a slow watchdog at the timeout cadence to handle the case
	// where the heartbeatInterval is much larger than the timeout (we still want
	// to evict stale clients within the timeout window after issuing a ping).
	let watchdogHandle: NodeJS.Timeout | undefined;
	if (heartbeatTimeout > 0) {
		watchdogHandle = setInterval(
			() => {
				const cutoff = Date.now() - heartbeatTimeout;
				for (const client of [...clients]) {
					// `lastPongAt` is updated on every pong/control msg; if absent (never replied)
					// we use connection time.
					const last = (client as WsClient & { lastPongAt?: number }).lastPongAt ?? 0;
					if (last > 0 && last < cutoff) {
						log.warn(logText("log.ws.pongTimeout"), { clientId: client.id });
						try {
							client.socket.terminate();
						} catch {
							// already gone
						}
					}
				}
			},
			Math.max(50, Math.floor(heartbeatTimeout / 2)),
		);
	}

	// ---------------- Connection handler ---------------------------------------
	wss.on("connection", (socket: WebSocket) => {
		const client: WsClient & { lastPongAt: number } = {
			socket,
			subscriptions: new Set<ChannelName>(),
			alive: true,
			backpressureWarned: false,
			id: ++clientSeq,
			lastPongAt: Date.now(),
		};
		clients.add(client);
		log.debug(logText("log.ws.connected"), { clientId: client.id, total: clients.size });

		const cleanup = (): void => {
			if (!clients.delete(client)) return;
			for (const ch of client.subscriptions) roster[ch].delete(client);
			client.subscriptions.clear();
			// 关掉页面走的是这条路,不是显式 unsubscribe —— 摘监听两边都得管。
			syncResourceListener();
			log.debug(logText("log.ws.disconnected"), { clientId: client.id, total: clients.size });
		};

		socket.on("close", cleanup);
		socket.on("error", (err) => {
			log.warn(logText("log.ws.socketError"), { clientId: client.id, error: err });
			cleanup();
		});

		socket.on("message", (raw: RawData) => {
			// Reject oversized control messages with close 1009.
			const size = byteLength(raw);
			if (size > MAX_CONTROL_MESSAGE_BYTES) {
				try {
					socket.close(1009, "control message too large");
				} catch {
					// ignore
				}
				return;
			}
			let parsed: unknown;
			try {
				parsed = JSON.parse(raw.toString("utf8"));
			} catch (_err) {
				sendRaw(client, {
					type: "error",
					code: "invalid",
					message: serverText("service.ws.server.text.1"),
					ts: new Date().toISOString(),
				});
				return;
			}
			const result = ClientControlSchema.safeParse(parsed);
			if (!result.success) {
				sendRaw(client, {
					type: "error",
					code: "invalid",
					message: serverText("service.ws.server.text.2"),
					// 只留路径与原话:zod 自己的字段(code / expected / received …)不往外甩。
					issues: issuesFromZod(result.error),
					ts: new Date().toISOString(),
				});
				return;
			}
			handleControl(client, result.data);
		});
	});

	function handleControl(client: WsClient & { lastPongAt: number }, msg: ClientControl): void {
		// Any control frame counts as liveness — refresh tracking.
		client.alive = true;
		client.lastPongAt = Date.now();

		switch (msg.type) {
			case "subscribe": {
				const added: ChannelName[] = [];
				for (const ch of msg.channels) {
					if (!client.subscriptions.has(ch)) {
						client.subscriptions.add(ch);
						roster[ch].add(client);
						added.push(ch);
					}
				}
				sendRaw(client, {
					type: "subscribed",
					channels: [...client.subscriptions],
					ts: new Date().toISOString(),
				});
				// Hydrate `state` immediately so the dashboard can render.
				if (added.includes("state")) {
					sendRaw(client, buildStateHydrate());
				}
				// 资源卡挂上就要有静态量与近 5 分钟那段,否则 sparkline 得从零长 5 分钟。
				if (added.includes("resources") && opts.resources) {
					sendRaw(client, {
						type: "resources",
						event: "hydrate",
						ts: new Date().toISOString(),
						data: opts.resources.hydrate(),
					});
				}
				syncResourceListener();
				break;
			}
			case "unsubscribe": {
				for (const ch of msg.channels) {
					if (client.subscriptions.delete(ch)) roster[ch].delete(client);
				}
				sendRaw(client, {
					type: "unsubscribed",
					channels: msg.channels,
					ts: new Date().toISOString(),
				});
				syncResourceListener();
				break;
			}
			case "ping": {
				sendRaw(client, { type: "pong", ts: new Date().toISOString() });
				break;
			}
			case "pong": {
				// Heartbeat ack — already updated `alive` and `lastPongAt` above.
				break;
			}
		}
	}

	// ---------------- Disposal -------------------------------------------------
	const dispose = (): void => {
		if (heartbeatHandle) clearInterval(heartbeatHandle);
		if (watchdogHandle) clearInterval(watchdogHandle);
		opts.httpServer.off("upgrade", onUpgrade);
		wiring.dispose();
		for (const ws of loginSockets.clients) ws.close(1001, "server shutting down");
		loginSockets.close();
		for (const client of [...clients]) {
			try {
				client.socket.close(1001, "server shutting down");
			} catch {
				// ignore
			}
		}
		clients.clear();
		for (const k of CHANNELS) roster[k].clear();
		syncResourceListener();
		try {
			wss.close();
		} catch {
			// ignore
		}
	};

	const terminate = (): number => {
		let dropped = 0;
		for (const socket of [...wss.clients, ...loginSockets.clients]) {
			socket.terminate();
			dropped += 1;
		}
		return dropped;
	};

	return {
		dispose,
		terminate,
		get clientCount() {
			return clients.size;
		},
		wss,
		logChannel,
	};
}

function byteLength(raw: RawData): number {
	if (Buffer.isBuffer(raw)) return raw.byteLength;
	if (raw instanceof ArrayBuffer) return raw.byteLength;
	if (Array.isArray(raw)) return raw.reduce((acc, b) => acc + b.byteLength, 0);
	return 0;
}
