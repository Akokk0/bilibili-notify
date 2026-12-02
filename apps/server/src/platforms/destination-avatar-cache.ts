import type { ImageRef, PlatformAdapterContext } from "@bilibili-notify/internal";

export interface AvatarCacheOutcome {
	avatar?: ImageRef;
	cacheable: boolean;
}

export interface DestinationAvatarCacheOptions {
	hitTtlMs?: number;
	missTtlMs?: number;
	maxEntries?: number;
}

/** 缓存已抓进图库的目标头像引用（及可缓存的无头像结果），合并并发请求。 */
export function createDestinationAvatarCache({
	hitTtlMs = 30 * 60_000,
	missTtlMs = 5 * 60_000,
	maxEntries = 256,
}: DestinationAvatarCacheOptions = {}) {
	const entries = new Map<
		string,
		{ until: number; pending: boolean; result: Promise<ImageRef | undefined> }
	>();
	return {
		clear() {
			entries.clear();
		},
		read(key: string, load: () => Promise<AvatarCacheOutcome>): Promise<ImageRef | undefined> {
			const now = Date.now();
			const old = entries.get(key);
			if (old && (old.pending || old.until > now)) return old.result;
			const entry = {
				until: now + hitTtlMs,
				pending: true,
				result: Promise.resolve<ImageRef | undefined>(undefined),
			};
			entry.result = Promise.resolve()
				.then(load)
				.then(
					(outcome) => {
						entry.until = Date.now() + (outcome.avatar ? hitTtlMs : missTtlMs);
						if (!outcome.cacheable && entries.get(key) === entry) {
							entries.delete(key);
						}
						return outcome.avatar;
					},
					(error) => {
						if (entries.get(key) === entry) {
							entries.delete(key);
						}
						throw error;
					},
				)
				.finally(() => {
					entry.pending = false;
				});
			entries.delete(key);
			entries.set(key, entry);
			while (entries.size > maxEntries) entries.delete(entries.keys().next().value as string);
			return entry.result;
		},
	};
}

/** 抓一张远端头像进图库并翻成缓存结果；中止或被打断时不写入负缓存。 */
export async function fetchAvatarIntoCache(
	context: Pick<PlatformAdapterContext, "fetchImage" | "signal">,
	url: string,
): Promise<AvatarCacheOutcome> {
	try {
		const res = await context.fetchImage(url, { signal: context.signal });
		if (res.ok) return { avatar: res.ref, cacheable: true };
		if (res.code === "indeterminate" || context.signal.aborted) return { cacheable: false };
		return { cacheable: true };
	} catch {
		return { cacheable: !context.signal.aborted };
	}
}
