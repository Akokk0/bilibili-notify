/**
 * 接线守卫:`/api/subscriptions/tags` 真的挂在 app 上了吗(ADR-0034)。
 *
 * 路由自己那几条测试全绿,证明不了它被挂进来。少这一行的症状是面板上标签永远读不出来、新建不了(404),
 * 而订阅照常能存 —— 不报错。
 */

import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_ROAST_SCHEDULE, makeEmptySubscription } from "@bilibili-notify/internal";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { createApp, createCardSkinStore } from "../app.js";
import { settingsSegment } from "../bilibili/settings.js";
import { createAppRuntime } from "../runtime/bootstrap.js";

let dataDir: string;

beforeEach(async () => {
	dataDir = await mkdtemp(join(tmpdir(), "bn-subscription-tags-mount-"));
});

afterEach(async () => {
	await rm(dataDir, { recursive: true, force: true });
});

async function setup() {
	const runtime = createAppRuntime(
		{ server: { host: "127.0.0.1", port: 8787 }, dataDir, logLevel: "silent" },
		{ dataRoot: dataDir },
		{ integrationSettings: [settingsSegment] },
	);
	await runtime.configStore.load();
	const app = createApp(runtime, { cardSkins: { store: createCardSkinStore(runtime.dataRoot) } });
	return { app, runtime };
}

describe("/api/subscriptions", () => {
	it("创建聚合、单独暂停、编辑成员、移出、解散以及确认退订最后一人", async () => {
		const { app, runtime } = await setup();
		try {
			const base = "/api/subscriptions/groups";
			const write = (url: string, method: string, body?: unknown) =>
				app.request(url, {
					method,
					headers: { "content-type": "application/json" },
					body: JSON.stringify(body),
				});
			const a = makeEmptySubscription({
				id: randomUUID(),
				identity: { sourceKey: "huya", externalId: "998" },
			});
			const b = makeEmptySubscription({
				id: randomUUID(),
				identity: { sourceKey: "weibo", externalId: "5710620661" },
			});
			for (const sub of [a, b]) await runtime.configStore.upsertSubscription(sub);
			const group = {
				id: randomUUID(),
				name: "楚河",
				enabled: true,
				avatarSubscriptionId: a.id,
				tagIds: [],
				overrides: {},
			};
			const url = base + "/" + group.id;
			const create = { ...group, memberIds: [a.id, b.id] };
			expect((await write(base, "POST", create)).status).toBe(201);
			expect((await write(base, "POST", create)).status).toBe(409);
			expect(await (await app.request(base)).json()).toEqual([
				{ ...group, roastSchedule: DEFAULT_ROAST_SCHEDULE },
			]);
			expect((await write(url, "PATCH", { memberIds: [] })).status).toBe(400);
			expect((await write(url, "PATCH", { enabled: false })).status).toBe(200);
			expect((await write(url, "PATCH", { name: "楚河直播" })).status).toBe(200);
			expect(runtime.configStore.getSubscriptionGroups()[0]).toMatchObject({
				enabled: false,
				name: "楚河直播",
			});
			expect(
				(await write(url, "PATCH", { memberIds: [b.id], avatarSubscriptionId: b.id })).status,
			).toBe(200);
			expect(runtime.configStore.getSubscription(a.id)).toMatchObject({ enabled: false });
			expect((await write(url, "DELETE")).status).toBe(204);
			expect(runtime.configStore.getSubscriptions().map((s) => s.subscriptionGroupId)).toEqual([
				undefined,
				undefined,
			]);
			await write(base, "POST", { ...group, memberIds: [a.id] });
			const unsub = "/api/subscriptions/" + a.id;
			expect((await write(unsub, "DELETE")).status).toBe(409);
			expect(
				(await write(unsub + "?confirmSubscriptionGroupId=" + group.id, "DELETE")).status,
			).toBe(204);
			expect(runtime.configStore.getSubscriptionGroups()).toEqual([]);
		} finally {
			await runtime.dispose();
		}
	});

	it("聚合 roastSchedule PATCH 不覆盖既有设置，开启 approval 时执行主人目标可达校验", async () => {
		const { app, runtime } = await setup();
		try {
			const base = "/api/subscriptions/groups";
			const write = (url: string, method: string, body?: unknown) =>
				app.request(url, {
					method,
					headers: { "content-type": "application/json" },
					body: JSON.stringify(body),
				});
			const a = makeEmptySubscription({
				id: randomUUID(),
				identity: { sourceKey: "bilibili", externalId: "12345" },
			});
			await runtime.configStore.upsertSubscription(a);
			const groupId = randomUUID();
			const url = `${base}/${groupId}`;

			// 创建时直接开 approval 但未配主人目标 -> 拦下
			const badCreate = await write(base, "POST", {
				id: groupId,
				name: "楚河",
				enabled: true,
				avatarSubscriptionId: a.id,
				tagIds: [],
				overrides: {},
				memberIds: [a.id],
				roastSchedule: { approval: true },
			});
			expect(badCreate.status).toBe(409);

			// 正常创建并设置定时锐评
			const targetId = randomUUID();
			const schedule = {
				enabled: true,
				cron: "0 21 * * 0",
				days: 3,
				targets: [targetId],
				approval: false,
				notifyOnError: false,
			};
			const createdRes = await write(base, "POST", {
				id: groupId,
				name: "楚河",
				enabled: true,
				avatarSubscriptionId: a.id,
				tagIds: [],
				overrides: {},
				memberIds: [a.id],
				roastSchedule: schedule,
			});
			expect(createdRes.status).toBe(201);

			// 仅改名不带 roastSchedule -> 不重置
			expect((await write(url, "PATCH", { name: "楚河直播" })).status).toBe(200);
			expect(runtime.configStore.getSubscriptionGroups()[0]?.roastSchedule).toEqual(schedule);

			// 只暂停定时吐槽，保留周期、统计窗口、目标和错误通知偏好。
			const paused = await write(url, "PATCH", { roastSchedule: { enabled: false } });
			expect(paused.status).toBe(200);
			const pausedSchedule = { ...schedule, enabled: false };
			expect(await paused.json()).toMatchObject({ roastSchedule: pausedSchedule });
			expect(await (await app.request(base)).json()).toMatchObject([
				{ roastSchedule: pausedSchedule },
			]);

			// 已开启审批但私聊目标失效时，只改周期也要检查现有审批设置。
			await runtime.configStore.patchSubscriptionGroup(groupId, {
				roastSchedule: { approval: true },
			});
			const blocked = await write(url, "PATCH", { roastSchedule: { cron: "0 8 * * *" } });
			expect(blocked.status).toBe(409);
			expect(runtime.configStore.getSubscriptionGroups()[0]?.roastSchedule).toEqual({
				...pausedSchedule,
				approval: true,
			});

			// 显式关闭审批、清空目标仍然有效。
			const cleared = await write(url, "PATCH", {
				roastSchedule: { approval: false, targets: [] },
			});
			expect(cleared.status).toBe(200);
			expect(await cleared.json()).toMatchObject({
				roastSchedule: { ...pausedSchedule, targets: [] },
			});

			// PATCH 开 approval 但未配主人目标 -> 拦下
			const badPatch = await write(url, "PATCH", { roastSchedule: { approval: true } });
			expect(badPatch.status).toBe(409);
			expect(runtime.configStore.getSubscriptionGroups()[0]?.roastSchedule.approval).toBe(false);
		} finally {
			await runtime.dispose();
		}
	});

	it("聚合一次保存成员路由和附加项，目标失效、跨组或路由已变时全部拒绝", async () => {
		const { app, runtime } = await setup();
		try {
			const store = runtime.configStore;
			const a = makeEmptySubscription({
				id: randomUUID(),
				identity: { sourceKey: "huya", externalId: "998" },
			});
			const b = makeEmptySubscription({
				id: randomUUID(),
				identity: { sourceKey: "weibo", externalId: "998" },
			});
			const target = randomUUID();
			a.routing.liveStart = [target];
			for (const sub of [a, b]) await store.upsertSubscription(sub);
			const group = {
				id: randomUUID(),
				name: "楚河",
				enabled: true,
				avatarSubscriptionId: a.id,
				tagIds: [],
				overrides: {},
			};
			await store.createSubscriptionGroup(group, [a.id]);
			const send = (deliveries: unknown[]) =>
				app.request("/api/subscriptions/groups/" + group.id, {
					method: "PATCH",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ deliveries, name: "主播" }),
				});
			const before = { routing: a.routing, extraTargets: a.extraTargets };
			const change = {
				id: a.id,
				before,
				after: {
					...before,
					extraTargets: { ...a.extraTargets, atAllLiveStart: { [target]: true } },
				},
			};
			expect((await send([change, { ...change, id: b.id }])).status).toBe(409);
			expect(
				(
					await send([
						{ ...change, after: { ...before, routing: { ...a.routing, post: [randomUUID()] } } },
					])
				).status,
			).toBe(409);
			expect(store.getSubscriptionGroups()[0]?.name).toBe("楚河");
			await store.patchSubscription(a.id, { notes: "keep" });
			expect((await send([change])).status).toBe(200);
			expect(store.getSubscription(a.id)).toMatchObject({ ...change.after, notes: "keep" });
			expect((await send([change])).status).toBe(409);
		} finally {
			await runtime.dispose();
		}
	});

	it("PUT 存下、GET 读回,走的是配置仓里那张表", async () => {
		const { app, runtime } = await setup();
		const tag = { id: "11111111-1111-4111-8111-111111111111", name: "游戏" };

		const put = await app.request("/api/subscriptions/tags", {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify([tag]),
		});
		expect(put.status).toBe(200);
		const get = await app.request("/api/subscriptions/tags");
		expect(get.status).toBe(200);
		expect(await get.json()).toEqual([tag]);
		expect(runtime.configStore.getSubscriptionTags()).toEqual([tag]);
		await runtime.dispose();
	});
});
