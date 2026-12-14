import type { FailureCode } from "@bilibili-notify/internal";

/** Per-socket messages. Never part of the dashboard's shared channel cache. */
export type LoginPanelInput =
	| { type: "send"; view: number; phone?: string }
	| { type: "code"; view: number; code: string }
	| {
			type: "pointer";
			view: number;
			phase: "down" | "move" | "up" | "cancel";
			x: number;
			y: number;
	  };
export type LoginPanelEvent =
	| {
			type: "sms";
			view: number;
			canSend: boolean;
			/** A local click never proves that the website dispatched an SMS. */
			sendState?: "waiting" | "unconfirmed";
			phoneRequired?: boolean;
			canVerify?: boolean;
			error?: boolean;
	  }
	| { type: "frame"; view: number; image: string }
	| { type: "qr"; image: string; expiresAt: string }
	| { type: "waiting" }
	| { type: "complete" }
	| { type: "error"; code: FailureCode; message: string };
