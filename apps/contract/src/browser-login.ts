import type { FailureCode } from "@bilibili-notify/internal";

/** Per-socket messages. Never part of the dashboard's shared channel cache. */
export type LoginPanelInput =
	| { type: "check"; view: number }
	| {
			type: "key";
			view: number;
			key: "0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "Backspace";
	  }
	| { type: "send"; view: number; phone?: string }
	| { type: "code"; view: number; code: string }
	| {
			type: "pointer";
			view: number;
			phase: "down" | "move" | "up" | "cancel";
			x: number;
			y: number;
	  };
type LoginCheck = { view: number; status: "ready" | "checking" | "incomplete" | "retry" };
export type LoginPanelEvent =
	| {
			type: "sms";
			view: number;
			canSend: boolean;
			/** A local click never proves that the website dispatched an SMS. */
			sendState?: "not-clicked" | "waiting" | "unconfirmed";
			/** The verification button could not be clicked. This is not a rejected code. */
			submitMissed?: boolean;
			phoneRequired?: boolean;
			canVerify?: boolean;
			error?: boolean;
	  }
	| { type: "frame"; view: number; image: string; interactive?: true; check?: LoginCheck }
	| { type: "qr"; image: string; expiresAt: string }
	| { type: "waiting"; sendState?: "waiting" | "unconfirmed"; check?: LoginCheck }
	| { type: "complete" }
	| { type: "error"; code: FailureCode; message: string };
