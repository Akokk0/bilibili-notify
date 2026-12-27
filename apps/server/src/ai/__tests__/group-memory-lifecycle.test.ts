import { randomUUID } from "node:crypto";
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

	async function setup(existingRoot?: string) {
		const dataRoot = existingRoot ?? (await mkdtemp(join(tmpdir(), "bn-grp-mem-life-")));
		if (!existingRoot) dirs.push(dataRoot);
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
		return { configStore, memoryStore, dataRoot };
	}

	function member(sourceKey: string) {
		return makeEmptySubscription({ id: randomUUID(), identity: { sourceKey, externalId: "1" } });
	}

	function groupFor(avatarSubscriptionId: string, name: string) {
		return {
			id: randomUUID(),
			name,
			enabled: true,
			avatarSubscriptionId,
			overrides: {},
			tagIds: [],
		};
	}

	it("升级后首次加载既有聚合时按成员并入原来的记忆与最近点评", async () => {
		const { configStore, memoryStore, dataRoot } = await setup();
		const first = member("bilibili");
		const second = member("douyin");
		await configStore.upsertSubscription(first);
		await configStore.upsertSubscription(second);
		const group = await configStore.createSubscriptionGroup(
			{ ...groupFor(first.id, "楚河"), enabled: false },
			[first.id, second.id],
		);
		// 旧版聚合里的各账号仍按自己的身份保存记忆。
		await memoryStore.addMemory(first.identity, { content: "喜欢旅行", source: "manual" });
		await memoryStore.recordComment(second.identity, {
			postId: "p1",
			postSummary: "游记",
			comment: "出发！",
			url: "https://example.com/p1",
		});
		await configStore.close();
		await memoryStore.close();

		const reopened = await setup(dataRoot);
		const shared = await reopened.memoryStore.get(groupMemoryIdentity(group.id));
		expect(shared.memories.map((m) => m.content)).toEqual(["喜欢旅行"]);
		expect(shared.recentComments.map((m) => m.comment)).toEqual(["出发！"]);
		await reopened.configStore.close();
		await reopened.memoryStore.close();
	});

	it("恢复备份时先将旧聚合记忆交还移出或删除的账号，再并入新聚合，预演不变", async () => {
		const { configStore, memoryStore } = await setup();
		const deleted = member("bilibili");
		const moved = member("douyin");
		await configStore.upsertSubscription(deleted);
		await configStore.upsertSubscription(moved);
		const target = await configStore.createSubscriptionGroup(groupFor(deleted.id, "乙"), [
			deleted.id,
		]);
		const source = await configStore.createSubscriptionGroup(groupFor(moved.id, "甲"), [moved.id]);
		const targetKey = groupMemoryIdentity(target.id);
		const sourceKey = groupMemoryIdentity(source.id);
		await memoryStore.addMemory(targetKey, { content: "乙的记忆", source: "manual" });
		await memoryStore.addMemory(sourceKey, { content: "甲的记忆", source: "manual" });

		const replacement = {
			subscriptions: [{ ...moved, subscriptionGroupId: target.id }],
			subscriptionGroups: [{ ...target, avatarSubscriptionId: moved.id }],
		};
		const contents = async (key: typeof moved.identity) =>
			(await memoryStore.get(key)).memories.map((m) => m.content).sort();
		await configStore.replaceSections(replacement, { dryRun: true });
		expect(await contents(deleted.identity)).toEqual([]);
		expect(await contents(targetKey)).toEqual(["乙的记忆"]);
		expect(await contents(sourceKey)).toEqual(["甲的记忆"]);

		await configStore.replaceSections(replacement);
		expect(await contents(deleted.identity)).toEqual(["乙的记忆"]);
		expect(await contents(targetKey)).toEqual(["乙的记忆", "甲的记忆"]);
		expect(await contents(sourceKey)).toEqual([]);
		await configStore.close();
		await memoryStore.close();
	});

	it("同一次编辑换掉聚合成员时，离开的账号只带回更换前的记忆", async () => {
		const { configStore, memoryStore } = await setup();
		const previous = member("bilibili");
		const next = member("douyin");
		await configStore.upsertSubscription(previous);
		await configStore.upsertSubscription(next);
		const group = await configStore.createSubscriptionGroup(groupFor(previous.id, "楚河"), [
			previous.id,
		]);
		const key = groupMemoryIdentity(group.id);
		await memoryStore.addMemory(key, { content: "组内记忆", source: "manual" });
		await memoryStore.addMemory(next.identity, { content: "新账号记忆", source: "manual" });

		await configStore.patchSubscriptionGroup(group.id, { avatarSubscriptionId: next.id }, [
			next.id,
		]);
		expect((await memoryStore.get(previous.identity)).memories.map((m) => m.content)).toEqual([
			"组内记忆",
		]);
		expect((await memoryStore.get(key)).memories.map((m) => m.content)).toContain("新账号记忆");
		await configStore.close();
		await memoryStore.close();
	});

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
