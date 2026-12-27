import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
	DEFAULT_ROAST_SCHEDULE,
	makeEmptySubscription,
	type Subscription,
} from "@bilibili-notify/internal";
import { beforeEach, describe, expect, it } from "vite-plus/test";
import { BACKUP_FORMAT, validateBackup } from "../backup/envelope.js";
import { createBackupService } from "../backup/service.js";
import { CONFIG_DIR } from "../config/store.js";
import { fakeIntegrationSecrets } from "./support/backup-integration-secrets.js";
import { createTestConfigStore } from "./support/config-store.js";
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

let dataDir: string;
beforeEach(async () => {
	dataDir = await testDataDir("bn-backup-groups-");
});
async function open() {
	const store = createTestConfigStore(dataDir);
	await store.load();
	return store;
}
describe("聚合订阅", () => {
	it.each([23, 24])(
		"格式 %i 备份恢复后只为跟随目标补齐变更提醒，重新导出保留明确选择",
		async (schemaVersion) => {
			const store = await open();
			const svc = createBackupService({
				configStore: store,
				integrationSecrets: fakeIntegrationSecrets(),
			});
			const account = sub("998");
			const follow = randomUUID();
			const custom = randomUUID();
			const targets = [follow, custom];
			const routing = {
				post: targets,
				liveStart: targets,
				liveStreaming: targets,
				liveEnd: targets,
				membership: targets,
				superchat: targets,
				viewerChat: targets,
				viewerEnter: targets,
			};
			account.extraTargets.atAllPost[custom] = false;
			const envelope = validateBackup({
				format: BACKUP_FORMAT,
				schemaVersion,
				kind: "sanitized",
				createdAt: "2026-12-21T00:00:00Z",
				sections: {
					subscriptions: [{ ...account, routing }],
					subscriptionTags: [],
					...(schemaVersion === 24 && { subscriptionGroups: [] }),
				},
			});
			await expect(
				svc.importBackup({ envelope: { ...envelope, schemaVersion: 25 }, mode: "merge" }),
			).rejects.toMatchObject({ code: "invalid" });
			expect(store.getSubscriptions()).toEqual([]);
			await svc.importBackup({ envelope, mode: "merge" });
			expect(store.getSubscription(account.id)?.routing.liveTitle).toEqual([follow]);
			await store.patchSubscription(account.id, {
				routing: { liveTitle: [] },
				overrides: { features: { liveTitle: true } },
			});
			const exported = await svc.exportBackup({
				kind: "sanitized",
				sections: { subscriptions: true },
			});
			expect(exported.schemaVersion).toBe(25);
			await store.deleteSubscription(account.id);
			await svc.importBackup({ envelope: validateBackup(exported), mode: "overwrite" });
			expect((await open()).getSubscription(account.id)).toMatchObject({
				routing: { liveTitle: [], profileName: [follow] },
				extraTargets: { atAllPost: { [custom]: false } },
				overrides: { features: { liveTitle: true } },
			});
		},
	);

	it.each(["full", "sanitized"] as const)(
		"%s 导出只选用可恢复的头像成员，略过全部成员被隔离的聚合",
		async (kind) => {
			const dir = join(dataDir, ...CONFIG_DIR);
			await mkdir(dir, { recursive: true });
			const bad = sub("1"),
				other = sub("2"),
				good = sub("3");
			const group = {
				id: randomUUID(),
				name: "楚河",
				enabled: false,
				avatarSubscriptionId: bad.id,
				tagIds: [],
				overrides: {},
			};
			const empty = { ...group, id: randomUUID(), avatarSubscriptionId: other.id };
			await writeFile(
				join(dir, "subscriptions.json"),
				JSON.stringify({
					tags: [],
					groups: [group, empty],
					subscriptions: [
						{ ...bad, subscriptionGroupId: group.id, enabled: "bad" },
						{ ...other, subscriptionGroupId: empty.id, enabled: "bad" },
						{ ...good, subscriptionGroupId: group.id },
					],
				}),
			);
			const store = await open();
			const svc = createBackupService({
				configStore: store,
				integrationSecrets: fakeIntegrationSecrets(),
			});
			const pin = "123456";
			const envelope = validateBackup(
				await svc.exportBackup({ kind, pin, sections: { subscriptions: true } }),
			);
			expect(envelope.sections.subscriptionGroups).toEqual([
				{ ...group, avatarSubscriptionId: good.id, roastSchedule: DEFAULT_ROAST_SCHEDULE },
			]);
			expect(store.getSubscriptionGroups()).toEqual([
				{ ...group, roastSchedule: DEFAULT_ROAST_SCHEDULE },
				{ ...empty, roastSchedule: DEFAULT_ROAST_SCHEDULE },
			]);
		},
	);
	it("旧档缺订阅分区不改变聚合，也不能借既有 ID 把历史和归属交给另一账号", async () => {
		const store = await open();
		const label = { id: randomUUID(), name: "直播" };
		await store.replaceSubscriptionTags([label]);
		const a = sub("998", [label.id]);
		await store.upsertSubscription(a);
		const group = {
			id: randomUUID(),
			name: "楚河",
			avatarSubscriptionId: a.id,
			enabled: false,
			overrides: {},
			tagIds: [label.id],
		};
		await store.createSubscriptionGroup(group, [a.id]);
		const svc = createBackupService({
			configStore: store,
			integrationSecrets: fakeIntegrationSecrets(),
		});
		const backup = await svc.exportBackup({
			kind: "sanitized",
			sections: { subscriptions: false },
		});
		backup.schemaVersion = 23;
		backup.sections.subscriptionTags = [];
		for (const mode of ["merge", "overwrite"] as const) {
			await svc.importBackup({ envelope: validateBackup(backup), mode });
			expect(store.getSubscriptionTags()).toEqual([label]);
			expect(store.getSubscription(a.id)?.tagIds).toEqual([label.id]);
			expect(store.getSubscriptionGroups()).toEqual([
				{ ...group, roastSchedule: DEFAULT_ROAST_SCHEDULE },
			]);
			expect(store.getSubscription(a.id)?.subscriptionGroupId).toBe(group.id);
		}
		const forged = { ...backup, sections: { subscriptions: [{ ...sub("123"), id: a.id }] } };
		await expect(
			svc.importBackup({ envelope: validateBackup(forged), mode: "merge", dryRun: true }),
		).rejects.toMatchObject({ code: "invalid" });
		expect(store.getSubscription(a.id)?.identity).toEqual(a.identity);
		expect(() =>
			validateBackup({
				...backup,
				sections: {
					subscriptions: [{ ...a, subscriptionGroupId: group.id }],
					subscriptionGroups: [group],
				},
			}),
		).toThrow();
	});

	it("归属不变但成员的独立规则会被覆盖时也要求确认", async () => {
		const store = await open();
		const account = sub("998");
		await store.upsertSubscription(account);
		await store.createSubscriptionGroup(
			{
				id: randomUUID(),
				name: "楚河",
				enabled: true,
				avatarSubscriptionId: account.id,
				tagIds: [],
				overrides: {},
			},
			[account.id],
		);
		const svc = createBackupService({
			configStore: store,
			integrationSecrets: fakeIntegrationSecrets(),
		});
		const envelope = await svc.exportBackup({
			kind: "sanitized",
			sections: { subscriptions: true },
		});
		const req = { envelope, mode: "merge" as const };
		await store.patchSubscription(account.id, { overrides: { features: { post: false } } });
		const preview = await svc.importBackup({ ...req, dryRun: true });
		expect(preview.groupImpact?.rulesChanged).toEqual([account.identity]);
		await expect(svc.importBackup(req)).rejects.toMatchObject({ code: "conflict" });
		expect((await svc.importBackup({ ...req, dryRun: true })).groupImpact).toEqual(
			preview.groupImpact,
		);
		await svc.importBackup({ ...req, confirmImpact: preview.groupImpact?.revision });
		expect((await svc.importBackup({ ...req, dryRun: true })).groupImpact).toBeUndefined();
	});
	it("新版备份明确记录独立订阅，合并时可选拆出，预览提示恢复推送", async () => {
		const store = await open();
		const account = { ...sub("998"), enabled: true };
		await store.upsertSubscription(account);
		const svc = createBackupService({
			configStore: store,
			integrationSecrets: fakeIntegrationSecrets(),
		});
		const envelope = await svc.exportBackup({
			kind: "sanitized",
			sections: { subscriptions: true },
		});
		const group = {
			id: randomUUID(),
			name: "楚河",
			enabled: false,
			avatarSubscriptionId: account.id,
			tagIds: [],
			overrides: {},
		};
		await store.createSubscriptionGroup(group, [account.id]);
		const req = { envelope, mode: "merge" as const };
		const plan = await svc.importBackup({ ...req, dryRun: true });
		expect(plan.groupImpact?.conflicts).toEqual([
			{ id: account.id, identity: account.identity, local: group.name },
		]);
		expect(plan.groupImpact?.changed).toEqual([]);
		const take = { ...req, useBackupGroupFor: [account.id] };
		const preview = await svc.importBackup({ ...take, dryRun: true });
		expect(preview.groupImpact?.removed).toEqual([group.name]);
		expect(preview.groupImpact?.resumed).toEqual([account.identity]);
		await svc.importBackup({ ...take, confirmImpact: preview.groupImpact?.revision });
		expect(store.getSubscription(account.id)?.subscriptionGroupId).toBeUndefined();
		expect(store.getSubscriptionGroups()).toEqual([]);
	});

	it("合并冲突默认保留本机，用户改选备份后须按最新影响确认", async () => {
		const store = await open();
		const a = sub("1"),
			b = sub("2");
		for (const s of [a, b]) await store.upsertSubscription(s);
		const incoming = {
			id: randomUUID(),
			name: "备份",
			avatarSubscriptionId: a.id,
			enabled: true,
			tagIds: [],
			overrides: {},
		};
		const local = { ...incoming, id: randomUUID(), name: "本机", enabled: false };
		const svc = createBackupService({
			configStore: store,
			integrationSecrets: fakeIntegrationSecrets(),
		});
		await store.createSubscriptionGroup(incoming, [a.id, b.id]);
		const envelope = await svc.exportBackup({
			kind: "sanitized",
			sections: { subscriptions: true },
		});
		await store.dissolveSubscriptionGroup(incoming.id);
		// b 仅存在于备份，默认应随备份聚合一起新增。
		await store.deleteSubscription(b.id);
		await store.createSubscriptionGroup(local, [a.id]);
		const req = { envelope, mode: "merge" as const };
		const preview = await svc.importBackup({ ...req, dryRun: true });
		expect(preview.groupImpact?.conflicts).toMatchObject([
			{ id: a.id, local: "本机", incoming: "备份" },
		]);
		await svc.importBackup({ ...req, confirmImpact: preview.groupImpact?.revision });
		expect(store.getSubscription(a.id)?.subscriptionGroupId).toBe(local.id);
		expect(
			store.getSubscriptionGroups().find((g) => g.id === incoming.id)?.avatarSubscriptionId,
		).toBe(b.id);
		const take = { ...req, useBackupGroupFor: [a.id] };
		const updated = await svc.importBackup({ ...take, dryRun: true });
		await store.patchSubscription(a.id, { notes: "changed" });
		await expect(
			svc.importBackup({ ...take, confirmImpact: updated.groupImpact?.revision }),
		).rejects.toMatchObject({ code: "conflict" });
		const fresh = await svc.importBackup({ ...take, dryRun: true });
		await svc.importBackup({ ...take, confirmImpact: fresh.groupImpact?.revision });
		expect(store.getSubscription(a.id)?.subscriptionGroupId).toBe(incoming.id);
		expect(store.getSubscriptionGroups().map((g) => g.id)).toEqual([incoming.id]);
	});

	it.each(["sanitized", "full"] as const)(
		"格式 23 的 %s 档可直接合并，保留本机聚合，覆盖须确认解除暂停",
		async (kind) => {
			const store = await open();
			const account = { ...sub("998"), enabled: true };
			await store.upsertSubscription(account);
			const svc = createBackupService({
				configStore: store,
				integrationSecrets: fakeIntegrationSecrets(),
			});
			const pin = "123456";
			const original = await svc.exportBackup({ kind, pin, sections: { subscriptions: true } });
			delete original.sections.subscriptionGroups;
			original.schemaVersion = 23;
			const raw = JSON.stringify(original);
			const group = {
				id: randomUUID(),
				name: "楚河",
				avatarSubscriptionId: account.id,
				enabled: false,
				tagIds: [],
				overrides: {},
			};
			await store.createSubscriptionGroup(group, [account.id]);
			await store.patchSubscription(account.id, { enabled: false });
			const envelope = validateBackup(JSON.parse(raw));
			await svc.importBackup({ envelope, pin, mode: "merge" });
			expect(store.getSubscription(account.id)).toMatchObject({
				enabled: true,
				subscriptionGroupId: group.id,
			});
			expect(store.getSubscription(account.id, "effective")?.enabled).toBe(false);
			const req = { envelope, pin, mode: "overwrite" as const };
			const preview = await svc.importBackup({ ...req, dryRun: true });
			expect(preview.subscriptions.deleted).toBe(0);
			expect(preview.groupImpact).toMatchObject({ removed: ["楚河"], resumed: [account.identity] });
			await expect(svc.importBackup(req)).rejects.toMatchObject({ code: "conflict" });
			expect(store.getSubscriptionGroups()).toEqual([
				{ ...group, roastSchedule: DEFAULT_ROAST_SCHEDULE },
			]);
			await svc.importBackup({ ...req, confirmImpact: preview.groupImpact?.revision });
			expect(store.getSubscriptionGroups()).toEqual([]);
			expect(store.getSubscription(account.id, "effective")?.enabled).toBe(true);
			expect(JSON.stringify(envelope)).toBe(raw);
		},
	);

	it.each(["full", "sanitized"] as const)(
		"%s 备份恢复聚合并把头像映射到本机订阅 ID",
		async (kind) => {
			const store = await open();
			const account = sub("998");
			await store.upsertSubscription(account);
			const group = {
				id: randomUUID(),
				name: "楚河",
				avatarSubscriptionId: account.id,
				enabled: false,
				tagIds: [],
				overrides: {},
			};
			await store.createSubscriptionGroup(group, [account.id]);
			const svc = createBackupService({
				configStore: store,
				integrationSecrets: fakeIntegrationSecrets(),
			});
			const pin = "123456";
			const envelope = validateBackup(
				JSON.parse(
					JSON.stringify(await svc.exportBackup({ kind, pin, sections: { subscriptions: true } })),
				),
			);
			expect(envelope.schemaVersion).toBe(25);
			expect(envelope.sections.subscriptionGroups).toEqual([
				{ ...group, roastSchedule: DEFAULT_ROAST_SCHEDULE },
			]);
			await store.deleteSubscription(account.id, group.id);
			const local = sub("998");
			await store.upsertSubscription(local);
			const plan = await svc.importBackup({ envelope, mode: "merge", pin, dryRun: true });
			expect(plan.groupImpact?.conflicts).toEqual([
				{ id: local.id, identity: local.identity, incoming: group.name },
			]);
			expect(plan.groupImpact?.changed).toEqual([]);
			const take = { envelope, mode: "merge" as const, pin, useBackupGroupFor: [local.id] };
			const chosen = await svc.importBackup({ ...take, dryRun: true });
			expect(chosen.groupImpact?.changed).toMatchObject([
				{ identity: local.identity, to: group.name },
			]);
			await svc.importBackup({
				...take,
				confirmImpact: chosen.groupImpact?.revision,
			});
			const reopened = await open();
			expect(reopened.getSubscriptionGroups()).toEqual([
				{ ...group, avatarSubscriptionId: local.id, roastSchedule: DEFAULT_ROAST_SCHEDULE },
			]);
			expect(reopened.getSubscription(local.id)?.subscriptionGroupId).toEqual(group.id);
		},
	);

	it.each(["full", "sanitized"] as const)(
		"版本 24 的 %s 备份导入自动补齐 roastSchedule，且未改动的聚合不误报 replaced",
		async (kind) => {
			const store = await open();
			const account = sub("998");
			await store.upsertSubscription(account);
			const group = {
				id: randomUUID(),
				name: "楚河",
				avatarSubscriptionId: account.id,
				enabled: true,
				tagIds: [],
				overrides: {},
			};
			await store.createSubscriptionGroup(group, [account.id]);
			const svc = createBackupService({
				configStore: store,
				integrationSecrets: fakeIntegrationSecrets(),
			});
			const pin = "123456";
			const exported = await svc.exportBackup({ kind, pin, sections: { subscriptions: true } });
			const v24 = {
				...exported,
				schemaVersion: 24,
				sections: {
					...exported.sections,
					subscriptionGroups: exported.sections.subscriptionGroups?.map(
						({ roastSchedule: _drop, ...rest }) => rest,
					),
				},
			};
			const raw = JSON.stringify(v24);
			const envelope = validateBackup(JSON.parse(raw));
			const dryMerge = await svc.importBackup({ envelope, pin, mode: "merge", dryRun: true });
			expect(dryMerge.groupImpact).toBeUndefined();
			const dryOverwrite = await svc.importBackup({
				envelope,
				pin,
				mode: "overwrite",
				dryRun: true,
			});
			expect(dryOverwrite.groupImpact).toBeUndefined();
			await svc.importBackup({ envelope, pin, mode: "overwrite" });
			expect(store.getSubscriptionGroups()).toEqual([
				{ ...group, roastSchedule: DEFAULT_ROAST_SCHEDULE },
			]);
			expect(JSON.stringify(envelope)).toBe(raw);
		},
	);
});
