import { makeEmptySubscription } from "@bilibili-notify/internal";
import { describe, expect, it } from "vite-plus/test";
import { PushRouter } from "../push-router";
import { makeStore, pushBase, silentLogger } from "./helpers";

function makeRouter(store: ReturnType<typeof makeStore>) {
	return new PushRouter({
		...pushBase(),
		store,
		logger: silentLogger,
		dispatcher: {
			isAvailable: () => true,
			isEnabled: () => true,
			supportsAtAll: () => false,
			resolve: () => undefined,
			send: async () => ({ ok: true, latencyMs: 1 }),
		},
	});
}

describe("PushRouter.groupSignal", () => {
	it("returns undefined for standalone subscriptions and unknown ids", () => {
		const solo = makeEmptySubscription({
			id: "solo",
			identity: { sourceKey: "bilibili", externalId: "1" },
		});
		const router = makeRouter(makeStore([solo]));
		expect(router.groupSignal("solo")).toBeUndefined();
		expect(router.groupSignal("missing")).toBeUndefined();
	});

	it("aborts a group signal only after all enabled members are paused", () => {
		const m1 = {
			...makeEmptySubscription({ id: "m1", identity: { sourceKey: "bilibili", externalId: "1" } }),
			subscriptionGroupId: "grp-1",
		};
		const m2 = {
			...makeEmptySubscription({ id: "m2", identity: { sourceKey: "douyin", externalId: "2" } }),
			subscriptionGroupId: "grp-1",
		};
		const store = makeStore([m1, m2]);
		const router = makeRouter(store);

		const signal = router.groupSignal("grp-1");
		expect(signal).toBeDefined();
		expect(signal?.aborted).toBe(false);

		store.upsert({ ...m1, enabled: false });
		expect(signal?.aborted).toBe(false);

		store.upsert({ ...m2, enabled: false });
		expect(signal?.aborted).toBe(true);
	});

	it("returns an already-aborted signal when all members of a group are paused", () => {
		const m1 = {
			...makeEmptySubscription({ id: "m1", identity: { sourceKey: "bilibili", externalId: "1" } }),
			subscriptionGroupId: "grp-2",
			enabled: false,
		};
		const m2 = {
			...makeEmptySubscription({ id: "m2", identity: { sourceKey: "douyin", externalId: "2" } }),
			subscriptionGroupId: "grp-2",
			enabled: false,
		};
		const router = makeRouter(makeStore([m1, m2]));
		const signal = router.groupSignal("grp-2");
		expect(signal?.aborted).toBe(true);
	});

	it("returns the single active signal when only one member in a group is enabled", () => {
		const m1 = {
			...makeEmptySubscription({ id: "m1", identity: { sourceKey: "bilibili", externalId: "1" } }),
			subscriptionGroupId: "grp-3",
			enabled: true,
		};
		const m2 = {
			...makeEmptySubscription({ id: "m2", identity: { sourceKey: "douyin", externalId: "2" } }),
			subscriptionGroupId: "grp-3",
			enabled: false,
		};
		const store = makeStore([m1, m2]);
		const router = makeRouter(store);
		const signal = router.groupSignal("grp-3");
		expect(signal?.aborted).toBe(false);

		store.upsert({ ...m1, enabled: false });
		expect(signal?.aborted).toBe(true);
	});
});
