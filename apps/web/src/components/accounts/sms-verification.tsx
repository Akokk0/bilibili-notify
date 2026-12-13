import { Btn, ErrorNote, TInput } from "@bilibili-notify/ui";
import { useId, useState } from "react";
import { useT } from "../../i18n";
import { errorTextOf } from "../../services/error-text";
export function SmsVerification({ submit }: { submit: (code: string) => Promise<void> }) {
	const tx = useT();
	const inputId = useId();
	const [code, setCode] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	return (
		<form
			className="grid gap-3"
			onSubmit={async (event) => {
				event.preventDefault();
				if (busy || !/^\d{4,8}$/.test(code)) return;
				setError(undefined);
				setBusy(true);
				setCode("");
				try {
					await submit(code);
				} catch (err) {
					setError(errorTextOf(err));
				} finally {
					setBusy(false);
				}
			}}
		>
			<label htmlFor={inputId} className="grid gap-1 text-bn-sm">
				{tx("accounts.smsCode")}
				<TInput
					id={inputId}
					secret
					autoComplete="one-time-code"
					value={code}
					onChange={setCode}
					disabled={busy}
				/>
			</label>
			{error && <ErrorNote size="sm">{error}</ErrorNote>}
			<Btn type="submit" size="sm" disabled={busy || !/^\d{4,8}$/.test(code)}>
				{tx("accounts.verify")}
			</Btn>
		</form>
	);
}
