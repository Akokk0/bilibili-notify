import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	DEFAULT_ROAST_SCHEDULE,
	makeEmptySubscription,
	type SubscriptionGroup,
} from "@bilibili-notify/internal";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { makeTrackingContext } from "../../__tests__/support/track-context.js";
import { createConfigStore } from "../../config/store.js";
import { createNodeMessageBus } from "../../runtime/message-bus.js";
import { createCreatorMemoryStore, groupMemoryIdentity } from "../creator-memory-store.js";

const silentLogger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

describe("group memory lifecycle synced via ConfigStore hook", () => {
	const dirs: string[] = [];

	afterEach(async () => {
		while (dirs.length) {
			const dir = dirs.pop();
			if (dir) await rm(dir, { recursive: true, force: true });
		}
	});

	async function setup() {
		const dataRoot = await mkdtemp(join(tmpdir(), "bn-grp-mem-life-"));
		dirs.push(dataRoot);
		const bus = createNodeMessageBus();
		const ctx = makeTrackingContext();
		const serviceCtx = {
			logger: silentLogger,
			signal: ctx.signal,
			setInterval: () => ({ dispose() {} }),
			setTimeout: () => ({ dispose() {} }),
			onDispose() {},
			track: ctx.track,
		};
		const memoryStore = createCreatorMemoryStore({ dataRoot, logger: silentLogger });
		const configStore = createConfigStore({
			bootstrap: {
				server: { host: "127.0.0.1", port: 8787 },
				dataDir: dataRoot,
				logLevel: "silent",
			},
			dataRoot,
			bus,
			serviceCtx,
			onSubscriptionGroupMembershipChanged: async (change) => {
				if (change.added.length > 0) {
					await memoryStore.mergeIntoGroup(change.subscriptionGroupId, change.added);
				}
				if (change.removed.length > 0 || change.groupRemoved) {
					await memoryStore.copyGroupToMembers(change.subscriptionGroupId, change.removed, {
						removeGroupFile: change.groupRemoved,
					});
				}
			},
		});
		await configStore.load();
		return { configStore, memoryStore };
	}

	it("merges on create/add, copies back on detach, and cleans up on dissolve/delete-last", async () => {
		const { configStore, memoryStore } = await setup();
		const m1 = makeEmptySubscription({
			id: "11111111-1111-4111-8111-111111111111",
			identity: { sourceKey: "bilibili", externalId: "1" },
		});
		const m2 = makeEmptySubscription({
			id: "22222222-2222-4222-8222-222222222222",
			identity: { sourceKey: "douyin", externalId: "2" },
		});
		const m3 = makeEmptySubscription({
			id: "33333333-3333-4333-8333-333333333333",
			identity: { sourceKey: "youtube", externalId: "3" },
		});
		await configStore.upsertSubscription(m1);
		await configStore.upsertSubscription(m2);
		await configStore.upsertSubscription(m3);

		await memoryStore.addMemory(m1.identity, { content: "来自B站", source: "manual" });
		await memoryStore.addMemory(m2.identity, { content: "来自抖音", source: "chat" });
		await memoryStore.addMemory(m3.identity, { content: "来自油管", source: "comment" });

		const group: SubscriptionGroup = {
			id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
			name: "楚河",
			avatarSubscriptionId: m1.id,
			tagIds: [],
			enabled: true,
			overrides: {},
			roastSchedule: structuredClone(DEFAULT_ROAST_SCHEDULE),
		};
		await configStore.createSubscriptionGroup(group, [m1.id, m2.id]);
		const groupKey = groupMemoryIdentity(group.id);
		expect((await memoryStore.get(groupKey)).memories.map((m) => m.content)).toEqual(
			expect.arrayContaining(["来自B站", "来自抖音"]),
		);

		// Add m3 → merged into group
		await configStore.patchSubscriptionGroup(group.id, {}, [m1.id, m2.id, m3.id]);
		expect((await memoryStore.get(groupKey)).memories.map((m) => m.content)).toEqual(
			expect.arrayContaining(["来自B站", "来自抖音", "来自油管"]),
		);

		// Add shared memory and detach m2 → m2 gets shared memory back, group keeps it
		await memoryStore.addMemory(groupKey, { content: "聚合期间新增", source: "manual" });
		await configStore.patchSubscriptionGroup(group.id, {}, [m1.id, m3.id]);
		expect((await memoryStore.get(m2.identity)).memories.map((m) => m.content)).toContain(
			"聚合期间新增",
		);
		expect((await memoryStore.get(groupKey)).memories.map((m) => m.content)).toContain(
			"聚合期间新增",
		);

		// Dissolve → remaining members receive shared memory and group file is removed
		await configStore.dissolveSubscriptionGroup(group.id);
		expect((await memoryStore.get(m1.identity)).memories.map((m) => m.content)).toContain(
			"聚合期间新增",
		);
		expect((await memoryStore.get(m3.identity)).memories.map((m) => m.content)).toContain(
			"聚合期间新增",
		);
		expect((await memoryStore.get(groupKey)).memories).toEqual([]);

		// Single-member group deleteSubscription copies back and removes group file
		const group2: SubscriptionGroup = { ...group, id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" };
		const group2Key = groupMemoryIdentity(group2.id);
		await configStore.createSubscriptionGroup(group2, [m1.id]);
		await memoryStore.addMemory(group2Key, { content: "删前记忆", source: "manual" });
		await configStore.deleteSubscription(m1.id, group2.id);
		expect((await memoryStore.get(m1.identity)).memories.map((m) => m.content)).toContain(
			"删前记忆",
		);
		expect((await memoryStore.get(group2Key)).memories).toEqual([]);

		await configStore.close();
		await memoryStore.close();
	});
});
