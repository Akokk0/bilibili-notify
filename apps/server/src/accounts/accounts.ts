import type { AccountView } from "@bilibili-notify/contract";
import {
	listLoginSources,
	type SourceLoginView,
	type SourceView,
} from "../subscriptions/registry.js";

/** 顶栏和卡片预览共用顺序。先选来源，再读登录资料。 */
export function orderedLoginSources(
	sources: readonly SourceView[],
	order: readonly string[] = [],
): SourceLoginView[] {
	const remaining = new Map(listLoginSources(sources).map((source) => [source.sourceKey, source]));
	const sorted: SourceLoginView[] = [];
	for (const key of order) {
		const account = remaining.get(key);
		if (!account) continue;
		sorted.push(account);
		remaining.delete(key);
	}
	return [...sorted, ...remaining.values()];
}

/** A fresh projection of registered login sources; never reads subscription profiles. */
export function accountViews(
	sources: readonly SourceView[],
	order: readonly string[] = [],
): AccountView[] {
	return orderedLoginSources(sources, order).map(({ sourceKey, auth }) => {
		const state = auth.state();
		const account = auth.account?.();
		return {
			sourceKey,
			state,
			...(auth.browserLogin
				? {
						browserLogin: {
							origin: auth.browserLogin.origin,
							preferred: auth.browserLogin.preferred === true,
						},
					}
				: {}),
			...(account
				? {
						account: {
							name: account.name,
							...(account.avatar === undefined ? {} : { avatar: account.avatar }),
						},
					}
				: {}),
		};
	});
}
