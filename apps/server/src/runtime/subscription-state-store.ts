import { readFile } from "node:fs/promises";
import {
	type ChangeKey,
	type CreatorProfile,
	createSerialQueue,
	type ImageRef,
	type LiveRoomProfile,
	type Logger,
} from "@bilibili-notify/internal";
import { atomicWriteJson } from "@bilibili-notify/storage";
import type { ConfigStore } from "../config/store.js";
import { logText } from "../i18n/index.js";
import { dataPath } from "./roots.js";

/**
 * SubscriptionStateStore — per-subscription cached profile data, externalized out of the
 * persisted `Subscription` config.
 *
 * Why this exists: `cachedProfile.followers` / `refreshedAt` get rewritten by
 * `ProfileRefresh` every dynamicCron tick (~2min). When that lived inside
 * `Subscription` and went through `ConfigStore.patchSubscription`, every tick
 * emitted `config-changed:subscriptions` → SubscriptionStore reseed → whole-
 * array diff → spurious `subscription-changed{update}` → DynamicPoller re-
 * subscribe + `[ops]` info-log spam (the Logs-Tab flooding bug). Moving the
 * high-churn display cache here — a pure apps/server artifact
 * with its own write path that emits **no** config/subscription events —
 * breaks that chain entirely.
 *
 * Topology: single JSON file `<dataRoot>/runtime/subscription-state.json` keyed by
 * `Subscription.id`, atomic tmpfile+rename writes, all mutations serialized
 * through one private write queue (mirrors `ConfigStore.runScoped`).
 *
 * Record shape: `/api/subscriptions` joins `cachedProfile` back as a zero-logic
 * passthrough.
 */
export interface SubscriptionState {
	/** 只记录本次连续启用期间已取到值的字段。资料和房间各随自己的缓存原子更新。 */
	profileBaselines?: ChangeKey[];
	roomBaselines?: ChangeKey[];
	/**
	 * Cached B-station public profile mirror for UI display. ProfileRefresh-owned.
	 * 拓展订阅那一支由来源上下文的 `reportProfile` 写(`reported-profiles.ts`,ADR-0019 决策 7 / 62),头像存进图库、
	 * 这里只放引用(`avatar`);所以这座仓是图库的一家引用方,见 {@link SubscriptionStateStore.listImageRefs}。
	 */
	cachedProfile?: CreatorProfile;
	/** 来源最近观察到的头像版本，取图失败时仍用它去重。 */
	avatarRevision?: string;
	/** 面板展示的图片对应的版本。取图失败时保留旧图，但不能拿它参与下一次变更对比。 */
	avatarImageRevision?: string;
	/** 只有来源本次确认的粉丝团名才参与变更比较，展示缓存可能来自其他请求。 */
	confirmedFanClubName?: string;
	/** 房间资料跨场次保留。固定封面只存来源提供的版本和图库引用。 */
	cachedLiveRoom?: Pick<LiveRoomProfile, "title" | "category"> & {
		coverRevision?: string;
		cover?: ImageRef;
	};
	/** 资料缓存不保留空签名。记录来源明确给过空串，重启后仍能区分首次取得与重新填写。 */
	bioCleared?: true;
}

export interface SubscriptionStateStore {
	/**
	 * One sub's runtime record (clone), or undefined if never seeded.
	 * Treat as read-only — it's a defensive copy, mutating it does nothing.
	 */
	get(id: string): SubscriptionState | undefined;
	/** Whole map snapshot (clone). Consumed by the `/api/subscriptions` join. */
	getAll(): Record<string, SubscriptionState>;
	/**
	 * Replace the given top-level keys of `records[id]` (creating the entry on
	 * demand) and atomically persist. Callers always pass complete
	 * `cachedProfile` objects, so this is a per-key replace, not a deep merge.
	 * A callback reads the last committed state inside the write queue.
	 * Returning undefined skips the write. Serialized against other patch/prune calls.
	 */
	patch(
		id: string,
		partial:
			| SubscriptionState
			| ((current: Readonly<SubscriptionState>) => SubscriptionState | undefined),
	): Promise<void>;
	/** Drop any entry whose id is not in `keepIds` (orphan cleanup). */
	prune(keepIds: readonly string[]): Promise<void>;
	/** Load `<dataRoot>/runtime/subscription-state.json` (absent / malformed → empty). Idempotent. */
	load(): Promise<void>;
	/**
	 * 所有订阅资料里存进图库的头像(去重)—— 图库清扫要的「这一家引用着谁」,装配时登记成引用方交出去。
	 * 资料头像和直播间固定封面都算;B 站头像的来源网址不在核心资料缓存里,不算。
	 *
	 * 读取最近一次成功落盘的状态。还没载入就被问,先把盘上的载进来再答 ——
	 * 清扫要是赶在开机载入之前,拿一份空名单去删图,所有拓展订阅的头像过了宽限期就没了。
	 */
	listImageRefs(): Promise<ImageRef[]>;
	/**
	 * 关停:先等在途与已排队的写全部落盘,再关门 —— 此后的 patch / prune 一律以
	 * `SerialQueueClosedError` 拒绝、不碰盘。关停的 `flush` 段调它。
	 */
	close(): Promise<void>;
}

/** Retain the complete config id set, including isolated subscriptions, across cache sweeps. */
export function pruneOrphanSubscriptionState(
	runtime: SubscriptionStateStore,
	configStore: Pick<ConfigStore, "getSubscriptionIds">,
): Promise<void> {
	return runtime.prune(configStore.getSubscriptionIds());
}

export interface CreateSubscriptionStateStoreOptions {
	dataRoot: string;
	logger: Logger;
}

/** 写道的唯一一个键:整份只有一个文件。 */
const WRITE_KEY = "subscription-state";

function cloneRuntime(r: SubscriptionState): SubscriptionState {
	return structuredClone(r);
}

/** 订阅运行态在代里的位置。 */
export const SUBSCRIPTION_STATE_FILE = ["runtime", "subscription-state.json"] as const;

export function createSubscriptionStateStore(
	opts: CreateSubscriptionStateStoreOptions,
): SubscriptionStateStore {
	const file = dataPath(opts.dataRoot, ...SUBSCRIPTION_STATE_FILE);
	let records: Record<string, SubscriptionState> = {};
	/** 载入只做一次;`listImageRefs` 等的就是这一次(没载完时被问的人和第一个调 `load` 的等同一件事)。 */
	let loading: Promise<void> | undefined;
	// Single private write queue (one key — there is only one file) so concurrent patch/prune
	// (a ProfileRefresh tick vs. a POST self-seed) never interleave their read-modify-write of the
	// whole-file JSON. Errors propagate to the caller without poisoning the queue.
	const writes = createSerialQueue();

	function runSerial<T>(task: () => Promise<T>): Promise<T> {
		return writes.run(WRITE_KEY, task);
	}

	// 变更提醒以 get() 的结果为比较依据。写失败时保留上次成功提交的值，供下次刷新重试。
	async function persist(next: Record<string, SubscriptionState>): Promise<void> {
		try {
			await atomicWriteJson(file, next);
			records = next;
		} catch (err) {
			opts.logger.warn(logText("log.state.persistFailed"), { error: err });
			throw err;
		}
	}

	function load(): Promise<void> {
		loading ??= (async () => {
			try {
				const raw = await readFile(file, "utf8");
				const parsed = JSON.parse(raw);
				if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
					records = parsed as Record<string, SubscriptionState>;
				} else {
					opts.logger.warn(logText("log.state.invalid"));
				}
			} catch (err) {
				if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
					opts.logger.warn(logText("log.state.loadFailed"), { error: err });
				}
			}
		})();
		return loading;
	}

	return {
		get(id) {
			const r = records[id];
			return r ? cloneRuntime(r) : undefined;
		},

		getAll() {
			const out: Record<string, SubscriptionState> = {};
			for (const [id, r] of Object.entries(records)) out[id] = cloneRuntime(r);
			return out;
		},

		patch(id, update) {
			return runSerial(async () => {
				const partial =
					typeof update === "function" ? update(cloneRuntime(records[id] ?? {})) : update;
				if (!partial) return;
				// Per-key replace: callers pass complete cachedProfile objects rather
				// than deep-merge fragments.
				//
				// 🔴 判据是**键在不在**,不是值等不等于 `undefined`,而且**逐键遍历、不点名**:
				//   - 点名的话(原先那张三键清单)往 `SubscriptionState` 加一个字段而忘了补一行,
				//     那个键就静默不落盘 —— 类型、门禁、运行期都不会说一个字。
				//   - 按值判的话,显式传 `undefined`(意思是「把上次那个值清掉」)永远清不掉。
				// 「不带这个键」仍然是「别动它」—— 空 patch 不冲掉 cachedProfile。
				const next: Record<string, unknown> = { ...(records[id] ?? {}) };
				for (const [key, value] of Object.entries(partial)) {
					if (value === undefined) delete next[key];
					else next[key] = value;
				}
				await persist({ ...records, [id]: next as SubscriptionState });
			});
		},

		prune(keepIds) {
			return runSerial(async () => {
				const keep = new Set(keepIds);
				const next: Record<string, SubscriptionState> = {};
				let dropped = 0;
				for (const [id, r] of Object.entries(records)) {
					if (keep.has(id)) next[id] = r;
					else dropped++;
				}
				if (dropped === 0) return;
				await persist(next);
				opts.logger.debug(logText("log.state.pruned"), { dropped });
			});
		},

		close: () => writes.close(),

		load,

		async listImageRefs() {
			await load();
			const refs = new Set<ImageRef>();
			for (const record of Object.values(records)) {
				const avatar = record.cachedProfile?.avatar;
				// 盘上是裸 JSON.parse 读出来的,不是字符串的不当引用。
				if (typeof avatar === "string") refs.add(avatar);
				const cover = record.cachedLiveRoom?.cover;
				if (typeof cover === "string") refs.add(cover);
			}
			return [...refs];
		},
	};
}
