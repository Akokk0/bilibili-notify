import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
	DEFAULT_ROAST_SCHEDULE,
	type MessageBus,
	makeEmptySubscription,
	type ServiceContext,
	type Subscription,
	type SubscriptionTag,
} from "@bilibili-notify/internal";
import { beforeEach, describe, expect, it } from "vite-plus/test";
import { CONFIG_DIR, type ConfigStore } from "../config/store.js";
import { createNodeMessageBus } from "../runtime/message-bus.js";
import { bindSubscriptionStore } from "../runtime/subscription-store.js";
import { createTestConfigStore, makeServiceCtx } from "./support/config-store.js";
import { testDataDir } from "./support/test-data-dir.js";

function sub(uid: string, tagIds: string[] = []): Subscription {
	return {
		...makeEmptySubscription({
			id: randomUUID(),
			identity: { sourceKey: "bilibili", externalId: uid },
		}),
		tagIds,
	};
}

function tag(name: string): SubscriptionTag {
	return { id: randomUUID(), name };
}

let dataDir: string;
let subsFile: string;
let bus: MessageBus;
let ctx: ServiceContext;

beforeEach(async () => {
	dataDir = await testDataDir("bn-config-subscription-groups-");
	await mkdir(join(dataDir, ...CONFIG_DIR), { recursive: true });
	subsFile = join(dataDir, ...CONFIG_DIR, "subscriptions.json");
	bus = createNodeMessageBus();
	ctx = makeServiceCtx();
});

async function open(): Promise<ConfigStore> {
	const store = createTestConfigStore(dataDir, { bus, serviceCtx: ctx });
	await store.load();
	return store;
}

describe("聚合订阅", () => {
	it("会员文案按体系继承，成员自定时清空的档位不会在解散后回来", async () => {
		const store = await open(),
			a = sub("A"),
			b = sub("B");
		const custom = { enabled: true, default: { template: "成员", imageUrl: "" }, tiers: {} };
		a.overrides = { templates: { membership: { guard: custom } } };
		b.overrides = { templates: { membership: { guard: { ...custom, enabled: false } } } };
		for (const row of [a, b]) await store.upsertSubscription(row);
		const shared = {
			enabled: true,
			default: { template: "聚合", imageUrl: "" },
			tiers: { captain: { template: "舰长" } },
		};
		const group = {
			id: randomUUID(),
			name: "主播",
			enabled: true,
			avatarSubscriptionId: a.id,
			tagIds: [],
			overrides: { templates: { membership: { guard: shared } } },
		};
		await store.createSubscriptionGroup(group, [a.id, b.id]);
		const templates = () =>
			store.getSubscriptions("effective").map((s) => s.overrides.templates?.membership?.guard);
		expect(templates()).toEqual([custom, shared]);
		await store.dissolveSubscriptionGroup(group.id);
		expect(templates()).toEqual([custom, shared]);
	});
	it("聚合编辑期间成员推送目标发生变化，拒绝旧草稿并明确提示重新加载目标", async () => {
		const store = await open(),
			account = sub("1");
		await store.upsertSubscription(account);
		const group = {
			id: randomUUID(),
			name: "主播",
			enabled: true,
			avatarSubscriptionId: account.id,
			overrides: {},
			tagIds: [],
		};
		await store.createSubscriptionGroup(group, [account.id]);
		const after = { routing: account.routing, extraTargets: account.extraTargets };
		await expect(
			store.patchSubscriptionGroup(group.id, {}, undefined, {
				deliveries: [
					{
						id: account.id,
						before: { ...after, routing: { ...account.routing, post: [randomUUID()] } },
						after,
					},
				],
			}),
		).rejects.toMatchObject({ code: "conflict", message: expect.stringContaining("推送目标") });
	});
	it("更新或解散已不存在的聚合返回未找到", async () => {
		const store = await open(),
			id = randomUUID();
		await expect(store.patchSubscriptionGroup(id, { enabled: false })).rejects.toMatchObject({
			code: "not_found",
		});
		await expect(store.dissolveSubscriptionGroup(id)).rejects.toMatchObject({ code: "not_found" });
	});
	it("头像账号暂被隔离时仍可暂停整组，其他账号不会继续监听", async () => {
		const bad = sub("9"),
			live = sub("10");
		const group = {
			id: randomUUID(),
			name: "主播",
			enabled: true,
			avatarSubscriptionId: bad.id,
			overrides: {},
			tagIds: [],
		};
		await writeFile(
			subsFile,
			JSON.stringify({
				tags: [],
				groups: [group],
				subscriptions: [
					{ ...bad, subscriptionGroupId: group.id, enabled: "bad" },
					{ ...live, subscriptionGroupId: group.id, enabled: true },
				],
			}),
		);
		const store = await open();
		await store.patchSubscriptionGroup(group.id, { enabled: false });
		const reopened = await open();
		expect(reopened.getSubscription(live.id, "effective")?.enabled).toBe(false);
		expect(reopened.getSubscriptionGroups()).toEqual([
			{ ...group, enabled: false, roastSchedule: DEFAULT_ROAST_SCHEDULE },
		]);
		await expect(
			store.patchSubscriptionGroup(group.id, { avatarSubscriptionId: randomUUID() }),
		).rejects.toMatchObject({ code: "invalid" });
	});
	it("聚合 ID 重复时拒绝读取，避免后一个开关悄悄取代暂停设置", async () => {
		const account = sub("1");
		const group = {
			id: randomUUID(),
			name: "楚河",
			avatarSubscriptionId: account.id,
			enabled: false,
			overrides: {},
			tagIds: [],
		};
		await writeFile(
			subsFile,
			JSON.stringify({
				tags: [],
				groups: [group, { ...group, enabled: true }],
				subscriptions: [{ ...account, subscriptionGroupId: group.id }],
			}),
		);
		await expect(open()).rejects.toMatchObject({ code: "invalid" });
	});

	it("移出和解散保留继承值、成员例外及暂停状态", async () => {
		const store = await open();
		const a = { ...sub("1"), enabled: true, overrides: { features: { liveStart: false } } };
		const b = { ...sub("2"), enabled: true };
		await store.upsertSubscription(a);
		await store.upsertSubscription(b);
		const group = {
			id: randomUUID(),
			name: "组",
			avatarSubscriptionId: b.id,
			enabled: false,
			tagIds: [],
			overrides: { features: { liveStart: true, liveEnd: false } },
		};
		await store.createSubscriptionGroup(group, [a.id, b.id]);
		const expected = [
			{ liveStart: false, liveEnd: false },
			{ liveStart: true, liveEnd: false },
		];
		expect(store.getSubscriptions("effective").map((s) => s.overrides.features)).toEqual(expected);
		await store.patchSubscriptionGroup(group.id, {}, [b.id]);
		expect(store.getSubscription(a.id)).toMatchObject({
			enabled: false,
			overrides: { features: expected[0] },
		});
		expect(store.getSubscription(a.id)?.subscriptionGroupId).toBeUndefined();
		await store.dissolveSubscriptionGroup(group.id);
		const reopened = await open();
		expect(reopened.getSubscriptionGroups()).toEqual([]);
		expect(reopened.getSubscriptions().map((s) => s.overrides.features)).toEqual(expected);
		expect(reopened.getSubscription(b.id)?.enabled).toBe(false);
	});

	it("同一账号不能加入两个聚合，普通编辑不能绕过归属校验，删除标签也清掉聚合上的引用", async () => {
		const store = await open();
		const label = tag("直播");
		const a = sub("1");
		await store.replaceSubscriptionTags([label]);
		await store.upsertSubscription(a);
		const group = {
			id: randomUUID(),
			name: "创作者",
			avatarSubscriptionId: a.id,
			tagIds: [label.id],
			enabled: true,
			overrides: {},
		};
		await store.createSubscriptionGroup(group, [a.id]);
		const other = { ...group, id: randomUUID() };
		await expect(store.createSubscriptionGroup(other, [a.id])).rejects.toMatchObject({
			code: "conflict",
		});
		await expect(
			store.patchSubscription(a.id, { subscriptionGroupId: other.id }),
		).rejects.toMatchObject({
			code: "conflict",
		});
		await expect(store.upsertSubscription(a)).rejects.toMatchObject({ code: "conflict" });
		await expect(
			store.patchSubscriptionGroup(group.id, {}, [a.id, randomUUID()]),
		).rejects.toMatchObject({ code: "invalid" });
		await expect(store.deleteSubscription(a.id)).rejects.toMatchObject({ code: "conflict" });
		await store.replaceSubscriptionTags([]);
		const restored = await open();
		expect(restored.getSubscriptionGroups()).toEqual([
			{ ...group, tagIds: [], roastSchedule: DEFAULT_ROAST_SCHEDULE },
		]);
		expect(restored.getSubscription(a.id)?.subscriptionGroupId).toBe(group.id);
	});

	it("总开关影响监听但不改写成员选择，重启和重新启用仍保留各自的身份、标签和开关", async () => {
		const store = await open();
		const marker = tag("直播");
		await store.replaceSubscriptionTags([marker]);
		const live = { ...sub("998", [marker.id]), enabled: true };
		const posts = {
			...sub("5710620661"),
			identity: { sourceKey: "posts", externalId: "5710620661" },
			enabled: false,
		};
		await store.upsertSubscription(live);
		await store.upsertSubscription(posts);
		const binding = bindSubscriptionStore({ configStore: store, bus });
		const group = {
			id: randomUUID(),
			name: "楚河",
			avatarSubscriptionId: live.id,
			tagIds: [marker.id],
			enabled: false,
			overrides: {},
		};
		const ids = [live.id, posts.id];
		const signal = binding.store.activeSignal(live.id);
		await store.createSubscriptionGroup(group, ids);
		expect(signal?.aborted).toBe(true);
		expect(store.getSubscriptions()).toEqual(
			[live, posts].map((s) => ({ ...s, subscriptionGroupId: group.id })),
		);
		expect(binding.store.findById(live.id)?.enabled).toBe(false);
		binding.dispose();
		const reopened = await open();
		expect(reopened.getSubscriptionGroups()).toEqual([
			{ ...group, roastSchedule: DEFAULT_ROAST_SCHEDULE },
		]);
		await reopened.patchSubscriptionGroup(group.id, { enabled: true });
		expect(reopened.getSubscriptions("effective").map((s) => s.enabled)).toEqual([true, false]);
	});

	it("聚合可保存和清除成员暂停前的变更项，拒绝覆盖并发编辑", async () => {
		const store = await open();
		const account = sub("1");
		await store.upsertSubscription(account);
		const group = {
			id: randomUUID(),
			name: "主播",
			enabled: true,
			avatarSubscriptionId: account.id,
			overrides: {},
			tagIds: [],
		};
		const base = { routing: account.routing, extraTargets: account.extraTargets };
		const pausedChanges: Subscription["pausedChanges"] = { defaults: ["profileBio", "liveArea"] };
		const paused = { ...base, pausedChanges };
		await store.createSubscriptionGroup(group, [account.id], {
			deliveries: [{ id: account.id, before: base, after: paused }],
		});
		expect(store.getSubscription(account.id)?.pausedChanges).toEqual(pausedChanges);

		// 旧调用只改路由，不带记忆字段。
		await store.patchSubscriptionGroup(group.id, {}, undefined, {
			deliveries: [{ id: account.id, before: base, after: base }],
		});
		expect(store.getSubscription(account.id)?.pausedChanges).toEqual(pausedChanges);

		await expect(
			store.patchSubscriptionGroup(group.id, { enabled: false }, undefined, {
				deliveries: [
					{
						id: account.id,
						before: { ...base, pausedChanges: { defaults: ["profileName"] } },
						after: base,
					},
				],
			}),
		).rejects.toMatchObject({ code: "conflict" });
		expect(store.getSubscriptionGroups()[0]?.enabled).toBe(true);
		await store.patchSubscriptionGroup(group.id, {}, undefined, {
			deliveries: [{ id: account.id, before: paused, after: base }],
		});
		expect(store.getSubscription(account.id)?.pausedChanges).toBeUndefined();
	});

	it("deliveries 可原子更新成员 features 与受限直播过滤并保留其他 liveStart 覆盖", async () => {
		const store = await open();
		const account = {
			...sub("1"),
			overrides: {
				features: { liveStart: false },
				liveStart: { catchUpOnBoot: false, isRestrictedLiveFilterEnabled: true },
				schedule: { quietHours: [{ start: 1, end: 5 }] },
			},
		};
		await store.upsertSubscription(account);
		const group = {
			id: randomUUID(),
			name: "主播",
			enabled: true,
			avatarSubscriptionId: account.id,
			overrides: {},
			tagIds: [],
		};
		await store.createSubscriptionGroup(group, [account.id]);
		const baseDelivery = { routing: account.routing, extraTargets: account.extraTargets };

		// 不带 features / isRestrictedLiveFilterEnabled 的旧调用不冲突也不改动 overrides
		await store.patchSubscriptionGroup(group.id, {}, undefined, {
			deliveries: [{ id: account.id, before: baseDelivery, after: baseDelivery }],
		});
		expect(store.getSubscription(account.id)?.overrides).toEqual(account.overrides);

		// 更新 features 与 isRestrictedLiveFilterEnabled，保留 catchUpOnBoot 与 schedule
		await store.patchSubscriptionGroup(group.id, {}, undefined, {
			deliveries: [
				{
					id: account.id,
					before: {
						...baseDelivery,
						features: { liveStart: false },
						isRestrictedLiveFilterEnabled: true,
					},
					after: {
						...baseDelivery,
						features: { post: false, extras: { wordcloud: false } },
						isRestrictedLiveFilterEnabled: false,
					},
				},
			],
		});
		expect(store.getSubscription(account.id)?.overrides).toEqual({
			features: { post: false, extras: { wordcloud: false } },
			liveStart: { catchUpOnBoot: false, isRestrictedLiveFilterEnabled: false },
			schedule: { quietHours: [{ start: 1, end: 5 }] },
		});

		// 并发改动 features 或 isRestrictedLiveFilterEnabled 触发 conflict
		await expect(
			store.patchSubscriptionGroup(group.id, {}, undefined, {
				deliveries: [
					{
						id: account.id,
						before: { ...baseDelivery, features: { liveStart: false } },
						after: { ...baseDelivery, features: { liveEnd: false } },
					},
				],
			}),
		).rejects.toMatchObject({ code: "conflict", message: expect.stringContaining("推送目标") });
		await expect(
			store.patchSubscriptionGroup(group.id, {}, undefined, {
				deliveries: [
					{
						id: account.id,
						before: { ...baseDelivery, isRestrictedLiveFilterEnabled: true },
						after: { ...baseDelivery, isRestrictedLiveFilterEnabled: false },
					},
				],
			}),
		).rejects.toMatchObject({ code: "conflict", message: expect.stringContaining("推送目标") });

		// 清回 undefined 时干净删掉覆盖
		await store.patchSubscriptionGroup(group.id, {}, undefined, {
			deliveries: [
				{
					id: account.id,
					before: {
						...baseDelivery,
						features: { post: false, extras: { wordcloud: false } },
						isRestrictedLiveFilterEnabled: false,
					},
					after: baseDelivery,
				},
			],
		});
		expect(store.getSubscription(account.id)?.overrides).toEqual({
			liveStart: { catchUpOnBoot: false },
			schedule: { quietHours: [{ start: 1, end: 5 }] },
		});
	});

	it("聚合支持独立 roastSchedule：创建默认、局部合并、无关更新不重置，解散保留成员原配置", async () => {
		const store = await open();
		const targetId = randomUUID();
		const memberRoast = {
			enabled: true,
			cron: "0 12 * * 1",
			days: 7,
			targets: [randomUUID()],
			approval: false,
			notifyOnError: false,
		};
		const a = { ...sub("1"), roastSchedule: memberRoast };
		const b = sub("2");
		await store.upsertSubscription(a);
		await store.upsertSubscription(b);

		const group = {
			id: randomUUID(),
			name: "主播",
			enabled: true,
			avatarSubscriptionId: a.id,
			tagIds: [],
			overrides: {},
		};
		const created = await store.createSubscriptionGroup(group, [a.id, b.id]);
		expect(created.roastSchedule).toEqual(DEFAULT_ROAST_SCHEDULE);

		const updated = await store.patchSubscriptionGroup(group.id, {
			roastSchedule: { enabled: true, cron: "0 20 * * 5", days: 14, targets: [targetId] },
		});
		expect(updated.roastSchedule).toEqual({
			...DEFAULT_ROAST_SCHEDULE,
			enabled: true,
			cron: "0 20 * * 5",
			days: 14,
			targets: [targetId],
		});

		const toggled = await store.patchSubscriptionGroup(group.id, { enabled: false });
		expect(toggled.roastSchedule).toEqual(updated.roastSchedule);

		const partial = await store.patchSubscriptionGroup(group.id, {
			roastSchedule: { enabled: false },
		});
		expect(partial.roastSchedule).toEqual({
			...updated.roastSchedule,
			enabled: false,
		});

		await store.dissolveSubscriptionGroup(group.id);
		expect(store.getSubscription(a.id)?.roastSchedule).toEqual(memberRoast);
		expect(store.getSubscription(b.id)?.roastSchedule).toEqual(DEFAULT_ROAST_SCHEDULE);
	});
});
