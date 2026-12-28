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

export type RecordChangeBaselines = (
	stored: SubscriptionState | undefined,
	observed: Partial<Record<ChangeKey, boolean>>,
) => {
	needsSave: boolean;
	save(snapshot: SubscriptionState): Promise<void>;
	compare(key: ChangeKey): boolean;
	/** 旧请求落后于新一轮的首次有效值时，不能覆盖新值。 */
	superseded(key: ChangeKey): boolean;
};

function readyKeys(enabled: Enabled, added: ReadonlySet<ChangeKey>): ChangeKey[] {
	return [...enabled.keys()].filter((key) => enabled.get(key)?.ready || added.has(key));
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
		const invalidated = new Set<ChangeKey>();
		for (const key of keys) {
			const current = previous?.get(key) ?? { ready: Array.isArray(saved) && saved.includes(key) };
			const active = sub.enabled && (sub.overrides?.features?.[key] ?? defaults[key]);
			if (active) enabled.set(key, current);
			// 关闭时立即撤销。重开时再检查一次，覆盖关闭写入失败且期间没有上报的情况。
			if (previous ? previous.has(key) !== active : current.ready && !active) invalidated.add(key);
		}
		entries.set(id, enabled);
		if (!invalidated.size) return;
		// 排在在途快照之后，只撤销已结束周期的记录，保留快照刚建立的其他基线。
		void store
			.patch(id, (current) => {
				const before = current[field];
				if (!Array.isArray(before)) return;
				const kept = before.filter((key) => !invalidated.has(key));
				if (kept.length !== before.length) return { [field]: kept };
			})
			.catch((error: unknown) => {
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
			return (stored, observed) => {
				const enabled = entries.get(id);
				const comparable = new Set<ChangeKey>();
				const added = new Set<ChangeKey>();
				for (const [key, current] of started ?? []) {
					if (!observed[key] || enabled?.get(key) !== current) continue;
					if (current.ready) comparable.add(key);
					else added.add(key);
				}
				// 关闭时清除基线可能写失败。下次刷新即使没有新值，也要把旧记录一起清掉。
				const saved = stored?.[field];
				const needsSave =
					added.size > 0 ||
					(Array.isArray(saved) && saved.some((key) => !enabled?.get(key)?.ready));
				return {
					needsSave,
					async save(snapshot) {
						if (!enabled || !needsSave) return store.patch(id, snapshot);
						// 同一订阅的同类上报串行提交。先随快照写入新增基线，成功后才允许下一次比较。
						await store.patch(id, { ...snapshot, [field]: readyKeys(enabled, added) });
						for (const [key, state] of enabled) {
							if (added.has(key)) state.ready = true;
						}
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
