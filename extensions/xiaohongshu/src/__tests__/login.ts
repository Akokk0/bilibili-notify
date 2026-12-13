import { vi } from "vite-plus/test";
import type { Handler, host, Reply } from "./host";

export const owner = "593032945e87e77791e03696";
export const avatar = "https://sns-avatar-qc.xhscdn.com/portrait.jpg";
export const ref = `${"ab".repeat(32)}.jpg`;
export const success = (data: unknown): Reply => ({ body: { success: true, code: 0, data } });
export const login: Handler = (url, options) => {
	switch (url.pathname) {
		case "/api/sns/web/v1/login/activate":
			return success({ session: "anonymous" });
		case "/api/sns/web/v1/login/qrcode/create":
			if (options.method !== "POST" || JSON.parse(String(options.body)).qr_type !== 1)
				throw Error("missing QR request");
			return success({
				qr_id: "fixture",
				code: "private-code",
				url: "https://www.xiaohongshu.com/scan/login?fixture=1",
			});
		case "/api/sns/web/v1/login/qrcode/status":
			if (
				url.searchParams.get("code") !== "private-code" ||
				url.searchParams.get("qr_id") !== "fixture"
			)
				throw Error("wrong QR");
			return {
				...success({ code_status: 2 }),
				headers: {
					"set-cookie":
						"web_session=session-fixture; Domain=xiaohongshu.com; Path=/; Secure; HttpOnly",
				},
			};
		case "/api/sns/web/v2/user/me":
			if (!new Headers(options.headers).get("cookie")?.includes("web_session=session-fixture"))
				return success({ guest: true });
			return success({ guest: false, user_id: owner, nickname: "阿青", images: avatar });
		default:
			throw Error(`Unexpected request ${url.pathname}`);
	}
};
export async function signIn(app: ReturnType<typeof host>) {
	await app.auth.beginLogin();
	await vi.advanceTimersByTimeAsync(3000);
	if (app.auth.state().status !== "logged-in") throw Error("login failed");
}
