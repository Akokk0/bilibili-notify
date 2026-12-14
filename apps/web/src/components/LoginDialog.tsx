import { Btn, Input, MODAL_HOOK } from "@bilibili-notify/ui";
import { useEffect, useRef, useState } from "react";
import { useT } from "../i18n";
import { submitLogin } from "../services/session";
import { useSessionStore } from "../store/session";

/**
 * Dashboard login card (Q5). Replaces the browser-native HTTP Basic popup.
 *
 * - Cold start (`variant="cold"`): centered card on the app gradient backdrop;
 *   the authed app is not mounted yet (so WS never connects pre-login). The
 *   pink tint must stay translucent — an opaque layer (e.g. `via-white`)
 *   ignores dark mode and washes the whole viewport bright.
 * - Mid-session expiry (`variant="overlay"`): same card floating on a blurred
 *   backdrop over the still-mounted (frozen) app — resume in place after
 *   re-login, with an explicit "session expired" hint.
 *
 * Submit logic lives in `services/session#submitLogin` (unit-tested in node
 * env); this component is the presentational shell + local form state.
 */
export function LoginDialog({ variant }: { variant: "cold" | "overlay" }) {
	const tx = useT();

	const markAuthed = useSessionStore((s) => s.markAuthed);
	const setStatus = useSessionStore((s) => s.setStatus);
	const [username, setUsername] = useState("");
	const [password, setPassword] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [lockSec, setLockSec] = useState(0);
	const lockTimer = useRef<ReturnType<typeof setInterval> | null>(null);

	useEffect(() => {
		return () => {
			if (lockTimer.current) clearInterval(lockTimer.current);
		};
	}, []);

	function startLockCountdown(seconds: number): void {
		setLockSec(seconds);
		if (lockTimer.current) clearInterval(lockTimer.current);
		lockTimer.current = setInterval(() => {
			setLockSec((s) => {
				if (s <= 1) {
					if (lockTimer.current) clearInterval(lockTimer.current);
					lockTimer.current = null;
					return 0;
				}
				return s - 1;
			});
		}, 1000);
	}

	async function doSubmit(): Promise<void> {
		if (busy || lockSec > 0) return;
		setBusy(true);
		setError(null);
		const result = await submitLogin(username, password);
		setBusy(false);
		if (result.ok) {
			setPassword("");
			markAuthed();
			return;
		}
		// 后端权威告知未启用鉴权 —— 同步 store 让 AuthGate 关掉 dialog,
		// 而不是把一条用户无法处理的报错挂在表单上。
		if (result.code === "unsupported") {
			setStatus({ authRequired: false, authed: true });
			return;
		}
		setError(result.message);
		if (result.code === "rate_limited") startLockCountdown(result.retryAfterSec ?? 60);
	}

	const disabled = busy || lockSec > 0;
	const expired = variant === "overlay";

	return (
		<div
			className={`fixed inset-0 z-bn-overlay flex items-center justify-center p-6 ${
				expired
					? "bg-bn-overlay backdrop-blur-sm"
					: "bg-gradient-to-br from-bn-pink/10 via-transparent to-bn-pink/5"
			}`}
		>
			<form
				onSubmit={(e) => {
					e.preventDefault();
					void doSubmit();
				}}
				// 这张卡是弹窗卡片本体,所以 `modal` 挂点跟 ModalShell 那 9 个弹窗一样要挂。
				// 只有 `.bn-glass-strong` 的话,皮肤给弹窗定的圆角 / 描边 / 阴影会落到那 9 个
				// 身上、独独绕过登录卡 —— 而这是主人见到的第一屏。
				//
				// 登录页也吃皮肤(SkinRoot 在 main.tsx,包着 AuthGate),但不必为此留一块不挂当
				// 逃生舱:真的逃生口是 `?skin=off`(services/skin.ts 的 skinKillSwitchActive)。
				data-bn={MODAL_HOOK}
				className="bn-glass-strong w-full max-w-sm rounded-bn-card px-7 py-8 shadow-bn-elev"
			>
				<div data-bn="modal-header" className="mb-1 flex items-center gap-2">
					<img alt="Bilibili Notify" src="/logo.png" className="h-9 w-auto object-contain" />
					<div
						data-bn="modal-title"
						className="text-bn-lg font-bold tracking-tight text-bn-text-primary"
					>
						{tx("panelUi.components.LoginDialog.1")}
					</div>
				</div>
				<div className="mb-6 text-bn-sm text-bn-text-secondary">
					{expired
						? tx("panelUi.components.LoginDialog.2")
						: tx("panelUi.components.LoginDialog.3")}
				</div>

				<div data-bn="modal-body" className="space-y-3">
					<Input
						value={username}
						onChange={setUsername}
						placeholder={tx("panelUi.components.LoginDialog.4")}
						full
					/>
					<Input
						value={password}
						onChange={setPassword}
						placeholder={tx("panelUi.components.LoginDialog.5")}
						type="password"
						full
					/>
				</div>

				{error ? (
					<div className="mt-3 rounded-md bg-bn-danger-soft px-3 py-2 text-bn-sm font-medium text-bn-danger-text">
						{lockSec > 0 ? tx("panelUi.components.LoginDialog.6", { value0: lockSec }) : error}
					</div>
				) : null}

				<div data-bn="modal-footer" className="mt-6">
					<Btn type="submit" variant="primary" full disabled={disabled}>
						{busy
							? tx("panelUi.components.LoginDialog.7")
							: lockSec > 0
								? tx("panelUi.components.LoginDialog.8", { value0: lockSec })
								: tx("panelUi.components.LoginDialog.9")}
					</Btn>
				</div>
			</form>
		</div>
	);
}
