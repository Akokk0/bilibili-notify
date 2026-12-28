import {
	type ChangeKey,
	type FeatureFlagValues,
	LIVE_CHANGE_KEYS,
	type Logger,
	type MessageBus,
	PROFILE_CHANGE_KEYS,
	type Subscription,
} from "@bilibili-notify/internal";
import { logText } from "../i18n/index.js";
import type { SubscriptionState, SubscriptionStateStore } from "./subscription-state-store.js";

/** 每个开关连续开启期间共用一个对象。关掉再打开时，排队中的旧上报不能替新一轮建立基线。 */
type Enabled = Map<ChangeKey, { ready: boolean }>;

export type RecordChangeBaselines = (observed: Partial<Record<ChangeKey, boolean>>) => {
	added: boolean;
	save(snapshot: SubscriptionState): Promise<void>;
	compare(key: ChangeKey): boolean;
	/** 旧请求落后于新一轮的首次有效值时，不能覆盖新值。 */
	superseded(key: ChangeKey): boolean;
};

function readyKeys(enabled: Enabled, added?: ReadonlySet<ChangeKey>): ChangeKey[] {
	return [...enabled.keys()].filter((key) => enabled.get(key)?.ready || added?.has(key));
}

export function createChangeBaselines(opts: {
	field: "profileBaselines" | "roomBaselines";
	store: Pick<SubscriptionStateStore, "get" | "patch">;
	bus: MessageBus;
	logger: Logger;
	defaults: () => FeatureFlagValues;
	subscription: (id: string) => Subscription | undefined;
	listSubscriptions: () => readonly Subscription[];
}) {
	const { field, store } = opts;
	const keys = field === "profileBaselines" ? PROFILE_CHANGE_KEYS : LIVE_CHANGE_KEYS;
	const entries = new Map<string, Enabled>();
	let lastDefaults: FeatureFlagValues | undefined;

	function refresh(sub: Subscription, defaults: FeatureFlagValues) {
		const { id } = sub;
		const previous = entries.get(id);
		const saved = previous ? undefined : store.get(id)?.[field];
		const enabled: Enabled = new Map();
		let removed = false;
		for (const key of keys) {
			const current = previous?.get(key) ?? { ready: Array.isArray(saved) && saved.includes(key) };
			if (sub.enabled && (sub.overrides?.features?.[key] ?? defaults[key]))
				enabled.set(key, current);
			else if (current.ready) removed = true;
		}
		entries.set(id, enabled);
		// 即使暂停期间没有任何上报、恢复后立刻重启，也不能沿用停用前的基线。
		if (removed) syncReadyKeys(id, enabled);
	}

	function syncReadyKeys(id: string, enabled: Enabled) {
		void store.patch(id, { [field]: readyKeys(enabled) }).catch((error: unknown) => {
			opts.logger.warn(logText("log.profile.writeFailed"), { subscriptionId: id, error });
		});
	}

	const subscriptions = opts.bus.on("subscription-changed", ({ ops }) => {
		const defaults = opts.defaults();
		for (const { kind, sub } of ops) {
			if (kind === "remove") entries.delete(sub.id);
			else refresh(sub, defaults);
		}
	});
	const globals = opts.bus.on("config-changed", ({ scope }) => {
		if (scope !== "globals") return;
		const defaults = opts.defaults();
		if (keys.every((key) => defaults[key] === lastDefaults?.[key])) return;
		lastDefaults = { ...defaults };
		// 重启后可能还没刷新过资料，盘上有基线的订阅未必都在 entries 中。
		for (const sub of opts.listSubscriptions()) refresh(sub, defaults);
	});

	return {
		refresh,
		/** 开始拉取或收到上报时记下启用周期，和缓存一起提交时只认这次实际取得的字段。 */
		capture(id: string): RecordChangeBaselines {
			if (!entries.has(id)) {
				const sub = opts.subscription(id);
				if (sub) refresh(sub, opts.defaults());
			}
			const started = entries.get(id);
			return (observed) => {
				const enabled = entries.get(id);
				const comparable = new Set<ChangeKey>();
				const added = new Set<ChangeKey>();
				for (const [key, current] of started ?? []) {
					if (!observed[key] || enabled?.get(key) !== current) continue;
					if (current.ready) comparable.add(key);
					else added.add(key);
				}
				return {
					added: added.size > 0,
					async save(snapshot) {
						if (!enabled || !added.size) return store.patch(id, snapshot);
						// 同一订阅的同类上报串行提交。先随快照写入新增基线，成功后才允许下一次比较。
						await store.patch(id, { ...snapshot, [field]: readyKeys(enabled, added) });
						for (const [key, state] of enabled) {
							if (added.has(key)) state.ready = true;
						}
						// 落盘期间可能切换了开关。只保留仍在原启用周期的基线。
						const current = entries.get(id);
						if (current && current !== enabled) syncReadyKeys(id, current);
					},
					superseded: (key) => {
						const current = enabled?.get(key);
						return !!current?.ready && current !== started?.get(key);
					},
					compare: (key: ChangeKey) =>
						comparable.has(key) && entries.get(id)?.get(key) === started?.get(key),
				};
			};
		},
		dispose() {
			subscriptions.dispose();
			globals.dispose();
			entries.clear();
		},
	};
}
