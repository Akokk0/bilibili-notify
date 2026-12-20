/**
 * 单元测试 — `createSubscriptionStore` CRUD + diff 行为。
 *
 * 业务核心:store 是 SubscriptionStore 接口的唯一实现,宿主
 * adapter 都消费。CRUD 操作和 subscription-changed 事件 ops 是双端 engine 增量
 * apply 的唯一数据来源。
 *
 * 锁住:
 *   - upsert 区分 add / update
 *   - removeById 不存在时不发事件
 *   - replaceAll 计算 diff(add / update / remove 三类 op),没变化不发空事件
 *   - findByIdentity / findById 查询正常
 */

import {
	type BusEvents,
	type Disposable,
	type MessageBus,
	makeEmptySubscription,
	type Subscription,
	type SubscriptionOp,
} from "@bilibili-notify/internal";
import { describe, expect, it } from "vite-plus/test";
import { createSubscriptionStore, diff } from "../index";

function makeFakeBus(): MessageBus & { events: Array<[keyof BusEvents, unknown]> } {
	const events: Array<[keyof BusEvents, unknown]> = [];
	const listeners = new Map<keyof BusEvents, Set<(payload?: unknown) => void>>();
	return {
		events,
		emit(event, payload?: unknown) {
			events.push([event, payload]);
			const set = listeners.get(event);
			if (!set) return;
			for (const h of [...set]) h(payload);
		},
		on(event, handler): Disposable {
			let set = listeners.get(event);
			if (!set) {
				set = new Set();
				listeners.set(event, set);
			}
			const wrapped = (payload?: unknown) => (handler as (payload?: unknown) => void)(payload);
			set.add(wrapped);
			return { dispose: () => set?.delete(wrapped) };
		},
	};
}

function makeSub(uid: string, id = `sub-${uid}`): Subscription {
	return makeEmptySubscription({
		id,
		identity: { sourceKey: "bilibili", externalId: uid },
	});
}

/** 一条拓展来源的订阅(ADR-0021 决策 14):身份是 (拓展 id, 外部 id)。 */
function makeExtSub(externalId: string, id = `ext-${externalId}`): Subscription {
	return makeEmptySubscription({ id, identity: { sourceKey: "douyin", externalId } });
}

function lastOps(bus: ReturnType<typeof makeFakeBus>): SubscriptionOp[] | undefined {
	const last = bus.events.at(-1);
	if (last?.[0] !== "subscription-changed") return undefined;
	return (last[1] as { ops: SubscriptionOp[] }).ops;
}

describe("SubscriptionStore — CRUD + diff", () => {
	it("普通编辑保留发送资格，同一订阅换来源后旧信号作废", () => {
		const store = createSubscriptionStore(makeFakeBus());
		const subscription = makeSub("123");
		store.upsert(subscription);
		const initial = store.activeSignal(subscription.id);
		store.upsert({ ...subscription, notes: "备注" });
		expect(store.activeSignal(subscription.id)).toBe(initial);
		store.replaceAll([makeExtSub("123", subscription.id)]);
		expect(initial?.aborted).toBe(true);
		expect(store.activeSignal(subscription.id)?.aborted).toBe(false);
	});

	it("upsert 新订阅 → 触发 add op", () => {
		const bus = makeFakeBus();
		const store = createSubscriptionStore(bus);

		const sub = makeSub("u1");
		store.upsert(sub);

		expect(store.list()).toHaveLength(1);
		expect(store.findByIdentity({ sourceKey: "bilibili", externalId: "u1" })?.id).toBe("sub-u1");
		expect(store.findById("sub-u1")?.id).toBe("sub-u1");
		expect(lastOps(bus)).toEqual([{ kind: "add", sub }]);
	});

	it("upsert 同 id → 触发 update op,不重复出现", () => {
		const bus = makeFakeBus();
		const store = createSubscriptionStore(bus);
		const sub = makeSub("u1");
		store.upsert(sub);

		const sub2 = { ...sub, notes: "改了" };
		store.upsert(sub2);

		expect(store.list()).toHaveLength(1);
		expect(store.findById("sub-u1")?.notes).toBe("改了");
		expect(lastOps(bus)).toEqual([{ kind: "update", sub: sub2 }]);
	});

	it("removeById 存在 → 触发 remove op + 返回被删项", () => {
		const bus = makeFakeBus();
		const store = createSubscriptionStore(bus);
		const sub = makeSub("u1");
		store.upsert(sub);

		const removed = store.removeById("sub-u1");
		expect(removed?.id).toBe("sub-u1");
		expect(store.list()).toHaveLength(0);
		expect(lastOps(bus)).toEqual([{ kind: "remove", sub }]);
	});

	it("findByIdentity 两格都相等才算 —— 同一个外部 id 在 B 站与某个拓展下各有一条,按身份各找各的", () => {
		const bus = makeFakeBus();
		const store = createSubscriptionStore(bus);
		const bili = (externalId: string) => ({ sourceKey: "bilibili", externalId });
		const douyin = (externalId: string) => ({ sourceKey: "douyin", externalId });
		store.upsert(makeExtSub("123"));
		// 只有拓展那条在册时,B 站的 123 找不到(拓展的外部 id 恰好也是这串数字,不算)。
		expect(store.findByIdentity(bili("123"))).toBeUndefined();
		store.upsert(makeSub("123"));
		expect(store.findByIdentity(bili("123"))?.id).toBe("sub-123");
		expect(store.findByIdentity(douyin("123"))?.id).toBe("ext-123");
		// 来源对、外部 id 不对,或外部 id 对、来源不对,都不算。
		expect(store.findByIdentity(douyin("124"))).toBeUndefined();
		expect(store.findByIdentity({ sourceKey: "kuaishou", externalId: "123" })).toBeUndefined();
	});

	it("findByIdentity 同一身份订了几条时取第一条(服务端不判重,先出现的说了算)", () => {
		const bus = makeFakeBus();
		const store = createSubscriptionStore(bus);
		store.upsert(makeSub("123", "first"));
		store.upsert(makeSub("123", "second"));
		store.upsert(makeExtSub("sec-1", "ext-first"));
		store.upsert(makeExtSub("sec-1", "ext-second"));
		expect(store.findByIdentity({ sourceKey: "bilibili", externalId: "123" })?.id).toBe("first");
		expect(store.findByIdentity({ sourceKey: "douyin", externalId: "sec-1" })?.id).toBe(
			"ext-first",
		);
	});

	it("listByIdentity 回这个身份底下的全部订阅(按列表先后),没有就是空数组;来源、外部 id 两格都相等才算", () => {
		const bus = makeFakeBus();
		const store = createSubscriptionStore(bus);
		const bili = { sourceKey: "bilibili", externalId: "123" };
		expect(store.listByIdentity(bili)).toEqual([]);
		store.upsert(makeSub("123", "first"));
		store.upsert(makeSub("124", "other"));
		store.upsert(makeExtSub("123", "ext-same-number"));
		store.upsert(makeSub("123", "second"));
		expect(store.listByIdentity(bili).map((s) => s.id)).toEqual(["first", "second"]);
		expect(
			store.listByIdentity({ sourceKey: "douyin", externalId: "123" }).map((s) => s.id),
		).toEqual(["ext-same-number"]);
		expect(store.listByIdentity({ sourceKey: "kuaishou", externalId: "123" })).toEqual([]);
	});

	it("删掉拓展订阅 → remove op 带着整条,消费方按身份认来源", () => {
		const bus = makeFakeBus();
		const store = createSubscriptionStore(bus);
		const ext = makeExtSub("sec-1");
		store.upsert(ext);
		store.removeById(ext.id);
		expect(lastOps(bus)).toEqual([{ kind: "remove", sub: ext }]);
		expect(diff([ext], [])).toEqual([{ kind: "remove", sub: ext }]);
	});

	it("removeById 不存在 → 返回 undefined,不发事件", () => {
		const bus = makeFakeBus();
		const store = createSubscriptionStore(bus);
		const evCountBefore = bus.events.length;

		expect(store.removeById("nope")).toBeUndefined();
		expect(bus.events.length).toBe(evCountBefore);
	});

	it("replaceAll 计算 diff:add + update + remove 三类 op", () => {
		const bus = makeFakeBus();
		const store = createSubscriptionStore(bus);
		const a = makeSub("u1", "sub-a");
		const b = makeSub("u2", "sub-b");
		store.replaceAll([a, b]);

		const a2 = { ...a, notes: "改" };
		const c = makeSub("u3", "sub-c");
		store.replaceAll([a2, c]); // a 更新 / b 删 / c 新增

		const ops = lastOps(bus);
		expect(ops).toBeDefined();
		const byType = new Map<string, SubscriptionOp>();
		for (const op of ops ?? []) byType.set(op.kind, op);
		expect(byType.has("update")).toBe(true);
		expect(byType.has("remove")).toBe(true);
		expect(byType.has("add")).toBe(true);
	});

	it("replaceAll 内容完全不变 → 不发 subscription-changed", () => {
		const bus = makeFakeBus();
		const store = createSubscriptionStore(bus);
		const a = makeSub("u1");
		store.replaceAll([a]);
		const evCountBefore = bus.events.length;

		store.replaceAll([a]); // 同一对象引用,无任何变化
		expect(bus.events.length).toBe(evCountBefore);
	});

	it("list 返回快照(外部修改不影响 store 内部状态)", () => {
		const bus = makeFakeBus();
		const store = createSubscriptionStore(bus);
		store.upsert(makeSub("u1"));
		const snapshot = store.list();
		snapshot.pop();
		expect(store.list()).toHaveLength(1);
	});

	it("纯函数 diff:add / update / remove / 无变化 四类输出", () => {
		const a = makeSub("u1", "sub-a");
		const b = makeSub("u2", "sub-b");
		const a2 = { ...a, notes: "改" };

		expect(diff([], [a])).toEqual([{ kind: "add", sub: a }]);
		expect(diff([a], [])).toEqual([{ kind: "remove", sub: a }]);
		expect(diff([a], [a2])).toEqual([{ kind: "update", sub: a2 }]);
		expect(diff([a, b], [a, b])).toEqual([]);
	});

	// 回归守护 — P2:stableStringify 消伪 update op。
	// 不变量:仅 key 插入序不同(内容等价)不得产 update op / 不得发事件;
	// 真实内容变更仍照常。复发点:diff()/upsert 改回裸 JSON.stringify。
	describe("stableStringify 消伪 update op (P2)", () => {
		// 同内容但顶层 key 插入序反转 —— 裸 JSON.stringify 会判不等(伪 update),
		// stableStringify 递归排序后相等。
		function reorderKeys(s: Subscription): Subscription {
			return Object.fromEntries(
				Object.keys(s)
					.reverse()
					.map((k) => [k, (s as Record<string, unknown>)[k]]),
			) as unknown as Subscription;
		}

		it("diff:仅 key 序不同 → 无伪 update op", () => {
			const a = makeSub("u1", "sub-a");
			expect(diff([a], [reorderKeys(a)])).toEqual([]);
		});

		it("upsert:内容等价(key 序不同)→ 不发 subscription-changed", () => {
			const bus = makeFakeBus();
			const store = createSubscriptionStore(bus);
			const a = makeSub("u1");
			store.upsert(a);
			const before = bus.events.length;
			store.upsert(reorderKeys(a));
			expect(bus.events.length).toBe(before);
		});

		it("真实内容变更仍照常 update(不被误吞)", () => {
			const a = makeSub("u1", "sub-a");
			const a2 = { ...a, notes: "真改了" };
			expect(diff([a], [a2])).toEqual([{ kind: "update", sub: a2 }]);
		});
	});
});
