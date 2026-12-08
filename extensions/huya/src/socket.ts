import type { Disposable, ExtensionContext } from "@bilibili-notify/extension";
import tars from "@tars/stream";

const { BinBuffer, List, TarsInputStream, TarsOutputStream, String: TarsString } = tars;

export type RoomNotice =
	| { kind: "live" | "offline"; sessionId?: string }
	| { kind: "change" }
	| { kind: "heatScore" | "vipViewers"; value: number }
	| { kind: "viewerChat"; id?: string; viewer: { id: string; name: string }; text: string }
	| { kind: "viewerEnter"; viewer: { id: string; name: string } };

function register(uid: string) {
	const groups = new List(TarsString);
	groups.push(`live:${uid}`);
	groups.push(`chat:${uid}`);
	const join = new TarsOutputStream();
	join.writeList(0, groups);
	join.writeString(1, "");
	const packet = new TarsOutputStream();
	packet.writeInt32(0, 16);
	packet.writeBytes(1, join.getBinBuffer());
	return packet.getBinBuffer().toNodeBuffer();
}

class PushItem {
	constructor(
		readonly uri: number,
		readonly payload: tars.BinBuffer,
	) {}
	static _read(input: tars.TarsInputStream, tag: number) {
		return input.readStruct(tag, true, PushItem);
	}
	static _readFrom(input: tars.TarsInputStream) {
		return new PushItem(input.readInt64(0, true), input.readBytes(1, true, BinBuffer));
	}
}

class SenderInfo {
	constructor(
		readonly uid: string,
		readonly name: string,
	) {}
	static _readFrom(input: tars.TarsInputStream) {
		return new SenderInfo(
			String(input.readInt64(0, false, "0", true)),
			input.readString(2, false, ""),
		);
	}
}

function roomNotice(uid: string, group: string, item: PushItem): RoomNotice | undefined {
	const data = new TarsInputStream(item.payload);
	if (item.uri === 1400) {
		if (group !== `chat:${uid}`) return;
		const sender = data.readStruct(0, false, SenderInfo);
		const tid = String(data.readInt64(1, false, "0", true));
		const text = data.readString(3, false, "").trim();
		const pid = String(data.readInt64(11, false, "0", true));
		const msgId = data.readString(20, false, "").trim();
		const owner = pid !== "0" ? pid : tid;
		if (owner !== uid) return;
		const viewerId = sender?.uid.trim();
		const viewerName = sender?.name.trim();
		if (!viewerId || viewerId === "0" || !viewerName || !text) return;
		return {
			kind: "viewerChat",
			...(msgId && msgId !== "0" ? { id: msgId } : {}),
			viewer: { id: viewerId, name: viewerName },
			text,
		};
	}
	if (item.uri === 6110 || item.uri === 6111) {
		const expectedGroup = item.uri === 6110 ? `chat:${uid}` : `live:${uid}`;
		if (group !== expectedGroup) return;
		const viewerId = String(data.readInt64(0, false, "0", true)).trim();
		const viewerName = data.readString(1, false, "").trim();
		const pid = String(data.readInt64(item.uri === 6110 ? 2 : 5, false, "0", true));
		if (pid !== uid || !viewerId || viewerId === "0" || !viewerName) return;
		return { kind: "viewerEnter", viewer: { id: viewerId, name: viewerName } };
	}
	if (item.uri === 8006) {
		const value = data.readInt32(0, true);
		if (value >= 0) return { kind: "heatScore", value };
		return;
	}
	if (
		![8000, 8001, 8004, 6211].includes(item.uri) ||
		String(data.readInt64(0, true, undefined, true)) !== uid
	)
		return;
	switch (item.uri) {
		case 8000: {
			const sessionId = String(data.readInt64(7, false, "0", true));
			return {
				kind: data.readInt32(39, false, 0) === 0 ? "live" : "offline",
				sessionId: sessionId === "0" ? undefined : sessionId,
			};
		}
		case 8001:
			return { kind: "offline" };
		case 8004:
			return { kind: "change" };
		case 6211: {
			const value = data.readInt32(1, true);
			if (value >= 0) return { kind: "vipViewers", value };
		}
	}
}

// 7 是单条推送，22 是同一房间组的批量推送。
function decode(bytes: Uint8Array, uid: string) {
	const input = new TarsInputStream(
		new BinBuffer(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)),
	);
	const cmd = input.readInt32(0, true);
	if (cmd === 21) return "heartbeat";
	if (cmd !== 17 && cmd !== 7 && cmd !== 22) return;
	const data = new TarsInputStream(input.readBytes(1, true, BinBuffer));
	if (cmd === 17) return data.readInt32(0, true) === 0 ? "joined" : "rejected";
	let group: string;
	let items: PushItem[];
	const matches = (name: string) => name === `live:${uid}` || name === `chat:${uid}`;
	if (cmd === 7) {
		const item = new PushItem(data.readInt64(1, true), data.readBytes(2, true, BinBuffer));
		group = data.readString(4, false, "");
		if (!matches(group)) return;
		items = [item];
	} else {
		group = data.readString(0, true);
		if (!matches(group)) return;
		items = data.readList(1, true, List(PushItem)).value;
	}
	const notices: RoomNotice[] = [];
	for (const item of items) {
		try {
			const notice = roomNotice(uid, group, item);
			if (notice) notices.push(notice);
		} catch {
			// 单条消息解码失败时跳过，不影响同批其余消息。
		}
	}
	return notices;
}

export function listen(
	ctx: ExtensionContext,
	uid: string,
	signal: AbortSignal,
	callbacks: {
		ready(): void;
		heartbeat(): void;
		notice(event: RoomNotice): void;
		disconnected(): void;
	},
): Disposable | undefined {
	const result = ctx.http.websocket("wss://cdnws.api.huya.com/", {
		bare: true,
		headers: { Origin: "https://www.huya.com" },
		signal,
	});
	if (!result.ok) return;
	const { socket } = result;
	let alive = true,
		joined = false,
		awaitingHeartbeat = false;
	let timer: Disposable;
	function dispose() {
		if (!alive) return;
		alive = false;
		timer.dispose();
		signal.removeEventListener("abort", dispose);
		if (socket.readyState < 2) socket.close();
	}
	function disconnect() {
		if (!alive) return;
		dispose();
		if (!signal.aborted) callbacks.disconnected();
	}
	function sendHeartbeat() {
		if (awaitingHeartbeat) return disconnect();
		awaitingHeartbeat = true;
		try {
			socket.send(Buffer.from("ABQdAAwsNgBM", "base64"));
		} catch {
			return disconnect();
		}
		timer = ctx.setTimeout(sendHeartbeat, 45000);
	}
	timer = ctx.setTimeout(disconnect, 15000);
	signal.addEventListener("abort", dispose, { once: true });
	socket.binaryType = "nodebuffer";
	socket.on("error", disconnect);
	socket.on("close", disconnect);
	socket.on("open", () => {
		if (!alive) return;
		try {
			socket.send(register(uid));
		} catch {
			disconnect();
		}
	});
	socket.on("message", (bytes) => {
		if (!alive || !(bytes instanceof Uint8Array) || bytes.byteLength > 2 * 1024 * 1024) return;
		let message: ReturnType<typeof decode>;
		try {
			message = decode(bytes, uid);
		} catch {
			return;
		}
		if (message === "heartbeat") {
			if (awaitingHeartbeat) callbacks.heartbeat();
			awaitingHeartbeat = false;
		} else if (message === "rejected") {
			disconnect();
		} else if (message === "joined" && !joined) {
			joined = true;
			timer.dispose();
			timer = ctx.setTimeout(sendHeartbeat, 45000);
			callbacks.ready();
		} else if (joined && Array.isArray(message)) {
			for (const event of message) callbacks.notice(event);
		}
	});
	return { dispose };
}
