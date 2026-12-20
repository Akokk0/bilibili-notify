import type { LoginPanelEvent, LoginPanelInput } from "@bilibili-notify/contract";
import type { BrowserLoginOptions } from "@bilibili-notify/internal/extension";
import type { FieldAction, visible } from "./login-page.js";

type SmsEvent = Extract<LoginPanelEvent, { type: "sms" }>;
type Form = Pick<SmsEvent, "view" | "error" | "phoneRequired" | "canVerify"> & {
	sendAvailable: boolean;
};
type Controls = {
	view: number;
	sms: NonNullable<BrowserLoginOptions["sms"]>;
	live: () => boolean;
	active: () => Promise<boolean>;
	field: (selector: string, action?: FieldAction) => ReturnType<typeof visible>;
	click: (x: number, y: number) => Promise<void>;
};

async function locate(
	{ sms, active, field }: Controls,
	event: Extract<LoginPanelInput, { type: "send" | "code" }>,
) {
	if (!(await active())) return;
	if (event.type === "code") {
		if (!/^\d{4,8}$/.test(event.code)) return;
		if (!(await field(sms.input, { digits: event.code })) || !(await active())) return;
		return (await field(sms.submit, "submit"))?.point;
	}
	if (sms.phone && (await field(sms.phone))) {
		if (!event.phone || !/^\d{6,15}$/.test(event.phone)) return;
		if (!(await field(sms.phone, { digits: event.phone })) || !(await active())) return;
	} else if (event.phone !== undefined || !(await field(sms.input))) return;
	return (await field(sms.send, "send"))?.point;
}

const SEND_COOLDOWN_MS = 30_000;
const SEND_RESPONSE_MS = 5_000;

/** 控件属于当前验证页，防重复点击的冷却属于整次扫码。这里不保留号码和验证码。 */
export function createLoginSms(send: (event: LoginPanelEvent) => void, signal: AbortSignal) {
	let form: Form | undefined;
	let feedback: SmsEvent["sendState"] | "submit-missed";
	let lastSend = -Infinity;
	let lastCode = -Infinity;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let published = "";
	const canRequest = () => Date.now() - lastSend >= SEND_COOLDOWN_MS;

	function clearFeedback() {
		clearTimeout(timer);
		timer = undefined;
		feedback = undefined;
	}
	function clear() {
		clearFeedback();
		form = undefined;
		published = "";
	}
	function publish() {
		if (signal.aborted) return;
		if (!form) {
			if (feedback === "waiting" || feedback === "unconfirmed")
				send({ type: "waiting", sendState: feedback });
			else send({ type: "waiting" });
			return;
		}
		const { sendAvailable, ...fields } = form;
		const event: SmsEvent = {
			type: "sms",
			...fields,
			canSend: sendAvailable && canRequest(),
			...(feedback === "submit-missed" ? { submitMissed: true } : { sendState: feedback }),
		};
		const key = JSON.stringify(event);
		if (key === published) return;
		published = key;
		send(event);
	}
	function observe(next?: Form) {
		// 换页使旧控件失效，但官网仍可能在处理刚才的发码请求。
		if (form?.view !== next?.view && (feedback === "not-clicked" || feedback === "submit-missed"))
			clearFeedback();
		form = next;
		if (!next) published = "";
		else if (feedback === "waiting" || feedback === "unconfirmed") {
			if (!next.sendAvailable || next.error || canRequest()) clearFeedback();
			else if (feedback === "waiting" && Date.now() - lastSend >= SEND_RESPONSE_MS)
				feedback = "unconfirmed";
		}
		publish();
	}
	function watchSend() {
		lastSend = Date.now();
		feedback = "waiting";
		// 官网读取也可能卡住，提示超时不能依赖下一次页面轮询。
		timer = setTimeout(() => {
			feedback = "unconfirmed";
			publish();
		}, SEND_RESPONSE_MS);
	}
	function bind(controls: Controls) {
		return async (event: LoginPanelInput) => {
			if (
				(event.type !== "send" && event.type !== "code") ||
				event.view !== controls.view ||
				!controls.live()
			)
				return;
			if (event.type === "send" ? !canRequest() : Date.now() - lastCode < 1200) return;
			clearFeedback();
			let point;
			try {
				point = await locate(controls, event);
			} finally {
				if (!point && controls.live() && form?.view === event.view) {
					if (event.type === "send") form.sendAvailable = false;
					feedback = event.type === "send" ? "not-clicked" : "submit-missed";
					published = "";
					publish();
				}
			}
			if (!point || !controls.live()) return;
			// 一旦交给浏览器，即使回执丢失也不能自动重试。
			if (event.type === "send") watchSend();
			else lastCode = Date.now();
			await controls.click(point.x, point.y);
		};
	}
	return { observe, bind, clear };
}
