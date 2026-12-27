import type { AccountView, SourceEntry } from "@bilibili-notify/contract";
import { Avatar, Icon } from "@bilibili-notify/ui";
import { imageUrl } from "../../utils/image-url";
import { SourceIcon } from "../platform-meta";

export function accountSourceLabel(
	key: string,
	sources: readonly SourceEntry[] | undefined,
): string {
	return sources?.find((source) => source.key === key)?.descriptor.label ?? key;
}
export function accountPath(key?: string): string {
	return key === undefined
		? "/system#account"
		: `/system?account=${encodeURIComponent(key)}#account`;
}
export function accountRowId(key: string): string {
	return `source-account-${encodeURIComponent(key)}`;
}

// 从圆的最右点沿外圈绕到最低点，再以两端 2px 的圆角接入右下方 5px 的内凹圆角。
function portraitClip(size: number) {
	const r = size / 2;
	const inset = r + 2;
	return `path("M${size} ${r} A${r} ${r} 0 1 0 ${r} ${size} a2 2 0 0 0 2 -2 V${inset + 5} a5 5 0 0 1 5 -5 H${size - 2} a2 2 0 0 0 2 -2 Z")`;
}

export function AccountFace({
	account,
	source,
	size = 36,
	showBadge = true,
}: {
	account?: AccountView;
	source?: SourceEntry;
	size?: number;
	showBadge?: boolean;
}) {
	const loggedIn = account?.state.status === "logged-in";
	const face = loggedIn ? account.account : undefined;
	const badge = showBadge ? source : undefined;
	const badgeSize = size / 2 - 2;
	const portrait = face?.avatar ? (
		<Avatar
			name={face.name}
			color={source?.descriptor.color ?? "var(--color-bn-blue)"}
			size={size}
			url={imageUrl(face.avatar)}
		/>
	) : (
		<span className="grid h-full w-full place-items-center rounded-full bg-bn-surface-muted text-bn-text-tertiary">
			<Icon.user
				size={badge ? badgeSize : size * 0.48}
				className={badge ? "-translate-x-0.5 -translate-y-0.5" : undefined}
			/>
		</span>
	);
	return (
		<span
			className="relative flex shrink-0 items-center justify-center"
			style={{ width: size, height: size }}
		>
			{badge ? (
				<>
					<span className="flex size-full" style={{ clipPath: portraitClip(size) }}>
						{portrait}
					</span>
					<span className="absolute -right-0.5 -bottom-0.5 inline-flex">
						<SourceIcon source={badge} size={badgeSize} />
					</span>
				</>
			) : (
				portrait
			)}
		</span>
	);
}
