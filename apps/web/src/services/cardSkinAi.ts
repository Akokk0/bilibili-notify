import { i18n } from "../i18n";
/**
 * CSS 框旁那颗「请女仆帮忙写」的那条流(`POST /api/cards/skins/:id/ai`,ADR-0015 决策 3–10)。
 *
 * 与聊天那条同一套读法:fetch + 手读 body,帧由 {@link createSseParser} 切。不用
 * `EventSource` 的理由也一样 —— 它只会发 GET。开流之前的拒绝是普通 JSON 的错误体,照常抛
 * {@link ApiError};流上的 `error` 帧与它同形(`{ code, message, issues? }`),也抛成 `ApiError`,
 * 面板按同一套读法读 `code` / `message` / `issues`。取消就是掐断这次 fetch,服务端跟着掐断到模型的请求。
 */

import type {
	CardSkinAiCssEvent,
	CardSkinAiCssRequest,
	CardSkinChatDone,
	CardSkinChatEvent,
	CardSkinChatRequest,
	ErrorResponse,
} from "@bilibili-notify/contract";
import { createSseParser } from "./aiChat";
import { apiErrorOf } from "./api";
import { withDesktopTokenHeader } from "./desktop-token";

export interface CardSkinAiHandlers {
	/** 写完的一整条规则,按到达顺序拼起来就是框里的新内容。 */
	onRule: (text: string) => void;
	/** 第一趟没过清洗器、要重来了:之后的规则从头拼。 */
	onRetry: (errors: string[]) => void;
}

/** 写完了:框里该留的内容,以及清洗器削掉了什么。 */
export interface CardSkinAiDone {
	css: string;
	warnings: string[];
}

export async function streamCardSkinAiCss(
	skinId: string,
	body: CardSkinAiCssRequest,
	handlers: CardSkinAiHandlers,
	signal: AbortSignal | undefined,
): Promise<CardSkinAiDone> {
	let done: CardSkinAiDone | undefined;
	for await (const e of streamCardAi<CardSkinAiCssEvent>(skinId, body, signal)) {
		if (e.event === "rule") handlers.onRule(e.data.text);
		else if (e.event === "retry") handlers.onRetry(e.data.issues.map((i) => i.message));
		else if (e.event === "done") done = e.data;
	}
	if (!done) throw new Error(i18n.t("panelUi.services.cardSkinAi.2"));
	return done;
}

export async function streamCardSkinChat(
	skinId: string,
	body: CardSkinChatRequest,
	progress: (event: Exclude<CardSkinChatEvent, { event: "done" | "error" }>) => void,
	signal: AbortSignal,
): Promise<CardSkinChatDone> {
	let done: CardSkinChatDone | undefined;
	for await (const event of streamCardAi<CardSkinChatEvent>(skinId, body, signal)) {
		if (event.event === "done") done = event.data;
		else if (event.event !== "error") progress(event);
	}
	if (!done) throw new Error(i18n.t("panelUi.services.cardSkinAi.2"));
	return done;
}

async function* streamCardAi<E extends CardSkinAiCssEvent | CardSkinChatEvent>(
	skinId: string,
	body: CardSkinAiCssRequest | CardSkinChatRequest,
	signal?: AbortSignal,
): AsyncGenerator<E> {
	const res = await fetch(`/api/cards/skins/${encodeURIComponent(skinId)}/ai`, {
		method: "POST",
		headers: withDesktopTokenHeader({ "content-type": "application/json" }),
		body: JSON.stringify(body),
		credentials: "include",
		signal,
	});
	if (!res.ok || !res.body) {
		const payload = await res.json().catch(() => undefined);
		throw apiErrorOf(
			res.status,
			payload,
			i18n.t("panelUi.services.cardSkinAi.1", { value0: res.status }),
		);
	}

	const reader = res.body.getReader();
	const decoder = new TextDecoder();
	const parse = createSseParser();
	let failure: ErrorResponse | null = null;

	while (true) {
		const { value, done: finished } = await reader.read();
		if (finished) break;
		// stream:true —— 一个多字节汉字可能横跨两块。
		for (const frame of parse(decoder.decode(value, { stream: true }))) {
			const e = { event: frame.event, data: JSON.parse(frame.data) } as E;
			if (e.event === "error") failure = e.data;
			else if (!failure) yield e;
		}
	}

	if (failure !== null) throw apiErrorOf(res.status, failure, failure.message);
}
