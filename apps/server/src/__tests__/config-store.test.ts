import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BILIBILI_SOURCE_KEY } from "@bilibili-notify/contract";
import {
	type BusEvents,
	type ConfigScope,
	type Connection,
	type Disposable,
	deterministicUuid,
	FEATURE_KEYS,
	type MessageBus,
	makeDefaultGlobalSettings,
	makeEmptySubscription,
	type PushTarget,
	type Subscription,
	SubscriptionSchema,
	subscriptionIdentityOf,
} from "@bilibili-notify/internal";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { createBackupService } from "../backup/service.js";
import {
	CONFIG_DIR,
	CORE_SETTINGS_FILE,
	type ConfigStore,
	ConfigValidationError,
} from "../config/store.js";
import { fakeIntegrationSecrets } from "./support/backup-integration-secrets.js";
import { createTestConfigStore } from "./support/config-store.js";
import { snapshotFor } from "./support/connection-snapshot.js";
import { storageWriteGate } from "./support/storage-write-gate.js";
import { subscriptionsFileText } from "./support/subscriptions-file.js";
import { testDataDir } from "./support/test-data-dir.js";

// 落盘函数前的闸默认敞开;只有「close 等在途的写」那组用例才 hold(见 support/storage-write-gate.ts)。
vi.mock("@bilibili-notify/storage", async (importOriginal) => {
	const { gateStorageWrites } = await import("./support/storage-write-gate.js");
	return gateStorageWrites(await importOriginal<typeof import("@bilibili-notify/storage")>());
});

// ---------------------------------------------------------------------------
// Test doubles
// ---------------------------------------------------------------------------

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
			return {
				dispose() {
					listeners.get(event)?.delete(wrapped);
				},
			};
		},
	};
}

function makeSampleSubscription(uid = "12345"): Subscription {
	return makeEmptySubscription({
		id: randomUUID(),
		identity: { sourceKey: "bilibili", externalId: uid },
	});
}

function makeWebhookConnection(overrides: Partial<Connection> = {}): Connection {
	return {
		id: randomUUID(),
		name: "团队 Webhook",
		platform: "feishu",
		enabled: true,
		adapterKey: "webhook",
		settings: { url: "https://example.com/hook", headers: {} },
		platformSnapshot: snapshotFor("feishu"),
		...overrides,
	};
}

function makeOnebotConnection(overrides: Partial<Connection> = {}): Connection {
	return {
		id: randomUUID(),
		name: "NapCat",
		platform: "onebot",
		enabled: true,
		adapterKey: "onebot",
		platformSnapshot: snapshotFor("onebot"),
		settings: {
			transport: "http" as const,
			baseUrl: "http://127.0.0.1:3000",
			protocolVersion: "v11" as const,
			headers: {},
			timeoutMs: 15_000,
			imageMinTimeoutMs: 30_000,
			mergeForwardMinTimeoutMs: 60_000,
			maxRetries: 0,
			retryIntervalMs: 1_000,
		},
		...overrides,
	};
}

function makeWebhookTarget(
	connection: Connection,
	overrides: Partial<Extract<PushTarget, { kind: "endpoint" }>> = {},
) {
	return {
		id: randomUUID(),
		name: "手动 Webhook",
		connectionId: connection.id,
		kind: "endpoint" as const,
		enabled: true,
		session: {},
		...overrides,
	};
}

function managedEndpointTargetId(connectionId: string): string {
	return deterministicUuid(`push-target:webhook-adapter:${connectionId}`);
}

/** 假总线上按序收到的 `config-changed` 的 scope。 */
function configScopes(bus: ReturnType<typeof makeFakeBus>): unknown[] {
	return bus.events
		.filter(([e]) => e === "config-changed")
		.map(([, payload]) => (payload as { scope: ConfigScope }).scope);
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("ConfigStore", () => {
	let dataDir: string;
	let stateDir: string;
	let bus: ReturnType<typeof makeFakeBus>;
	let store: ConfigStore;

	beforeEach(async () => {
		dataDir = await testDataDir("bn-config-test-");
		stateDir = join(dataDir, ...CONFIG_DIR);
		bus = makeFakeBus();
		store = createTestConfigStore(dataDir, { bus });
		await store.load();
		// reset events captured during seed-on-load (load itself does not emit)
		bus.events.length = 0;
	});

	it("seeds default JSON files on first boot", async () => {
		const globalsRaw = await readFile(join(dataDir, ...CORE_SETTINGS_FILE), "utf8");
		const subsRaw = await readFile(join(stateDir, "subscriptions.json"), "utf8");
		const tgtsRaw = await readFile(join(stateDir, "targets.json"), "utf8");
		expect(JSON.parse(globalsRaw)).toEqual(makeDefaultGlobalSettings());
		expect(JSON.parse(subsRaw)).toEqual({ tags: [], groups: [], subscriptions: [] });
		expect(JSON.parse(tgtsRaw)).toEqual([]);
		expect(store.getGlobals()).toEqual(makeDefaultGlobalSettings());
	});

	it("getGlobals/getSubscriptions/getTargets return cloned snapshots", () => {
		const a = store.getGlobals();
		a.profileRefreshCron = "tampered";
		const b = store.getGlobals();
		expect(b.profileRefreshCron).not.toBe("tampered");

		const subs = store.getSubscriptions();
		subs.push(makeSampleSubscription());
		expect(store.getSubscriptions()).toHaveLength(0);
	});

	it("SY1: patchGlobals 收到 null 清除可选字段;undefined 仍是“不改”", async () => {
		// targetId 规范是 z.uuid().optional(),须用结构合法的 UUID(版本/变体
		// nibble 正确),用 crypto.randomUUID() 生成 v4。
		// 主人目标必须指向一个真的私聊目标(ADR-0021 决策 57):先建连接和两个私聊目标。
		const connection = makeOnebotConnection();
		await store.upsertConnection(connection);
		const [T1, T2] = [randomUUID(), randomUUID()];
		for (const id of [T1, T2]) {
			await store.upsertTarget({
				id,
				name: `私聊 ${id.slice(0, 4)}`,
				connectionId: connection.id,
				kind: "session",
				scope: "private",
				address: "10001",
				enabled: true,
			});
		}
		await store.patchGlobals({
			master: { targetId: T1 },
			logging: { levels: { core: "debug" } },
		});
		expect(store.getGlobals().master.targetId).toBe(T1);
		expect(store.getGlobals().logging.levels.core).toBe("debug");

		// null = 显式清除
		await store.patchGlobals({
			master: { targetId: null },
			logging: { levels: { core: null } },
		} as never);
		expect(store.getGlobals().master.targetId).toBeUndefined();
		expect(store.getGlobals().logging.levels.core).toBeUndefined();

		// undefined / 不带该键 ≠ 清除:重配后再发不含 master 的 patch,值保留
		await store.patchGlobals({ master: { targetId: T2 } });
		await store.patchGlobals({ profileRefreshCron: "*/9 * * * *" });
		expect(store.getGlobals().master.targetId).toBe(T2);
	});

	it("消息版式:patchGlobals 持久化的自定义版式在冷重启(新 ConfigStore 读同一 dataDir)后仍生效", async () => {
		const customLive = {
			blocks: [
				{ id: "text", type: "text", visible: true },
				{ id: "card", type: "card", visible: true },
				{ id: "link", type: "link", visible: false },
			],
			separator: " | ",
		};
		await store.patchGlobals({
			defaults: { messageLayout: { live: customLive } },
		} as never);
		expect(store.getGlobals().defaults.messageLayout.live).toEqual(customLive);

		// 冷重启:另开一个 ConfigStore 指向同一 dataDir,模拟进程重启后的 load()。
		const bus2 = makeFakeBus();
		const store2 = createTestConfigStore(dataDir, { bus: bus2 });
		await store2.load();
		expect(store2.getGlobals().defaults.messageLayout.live).toEqual(customLive);
	});

	/**
	 * 换人格只改一个指针字符串,是最容易被中间某层吃掉的那种改动 —— 而症状恰好
	 * 就是主人报的「怎么选都切不过去」。这里把整条落盘链钉住:合并 → schema
	 * (指针必须原样认下,不能有哪一层按 `ai.persona` 的内容把选择拨回去)→ 落盘 →
	 * 冷重启再读。
	 */
	it("换全局人格:activePreset 存得住,冷重启后不被拨回去", async () => {
		// 默认配置的 persona 就是「温柔女仆」那份,指针也指着它 —— 换成傲娇毒舌之后,
		// persona 与指针刻意不一致,正是「按内容匹配指针」最容易判错的形状。
		expect(store.getGlobals().ai.activePreset).toBe("gentle-maid");

		const next = await store.patchGlobals({ ai: { activePreset: "tsundere" } });
		expect(next.ai.activePreset).toBe("tsundere");
		// 指针不改写任何一份 —— 内置不落盘,换指针也不会往 presets 里写东西。
		expect(next.ai.presets).toEqual([]);

		const bus2 = makeFakeBus();
		const store2 = createTestConfigStore(dataDir, { bus: bus2 });
		await store2.load();
		expect(store2.getGlobals().ai.activePreset).toBe("tsundere");
	});

	// ADR-0037 决策 11:内置人格不落盘 —— 新装写出的 `ai` 里没有内置四份、没有顶层人格三格,也没有「删了哪几份」。
	it("新装写一次盘:core.json 的 ai 里 presets 是空的,没有顶层人格三格与 removedBuiltinPresets", async () => {
		await store.patchGlobals({ profileRefreshCron: "*/5 * * * *" });
		const onDisk = JSON.parse(await readFile(join(dataDir, ...CORE_SETTINGS_FILE), "utf8"));
		expect(onDisk.ai.presets).toEqual([]);
		expect(onDisk.ai.activePreset).toBe("gentle-maid");
		for (const key of ["persona", "dynamicPrompt", "liveSummaryPrompt", "removedBuiltinPresets"]) {
			expect(onDisk.ai).not.toHaveProperty(key);
		}
	});

	it("删一份内置只记 id;恢复到一份不剩时,键从盘上消失(PATCH 里 null = 删)", async () => {
		await store.patchGlobals({ ai: { removedBuiltinPresets: ["tsundere"] } });
		let onDisk = JSON.parse(await readFile(join(dataDir, ...CORE_SETTINGS_FILE), "utf8"));
		expect(onDisk.ai.removedBuiltinPresets).toEqual(["tsundere"]);
		expect(onDisk.ai.presets).toEqual([]);

		await store.patchGlobals({ ai: { removedBuiltinPresets: null } } as never);
		onDisk = JSON.parse(await readFile(join(dataDir, ...CORE_SETTINGS_FILE), "utf8"));
		expect(onDisk.ai).not.toHaveProperty("removedBuiltinPresets");
	});

	it("setGlobals rejects malformed input with ConfigValidationError", async () => {
		const bad = { ...store.getGlobals(), profileRefreshCron: 123 as unknown as string };
		await expect(store.setGlobals(bad as never)).rejects.toBeInstanceOf(ConfigValidationError);
	});

	it("patchGlobals rejects malformed input with ConfigValidationError and does not mutate", async () => {
		const before = store.getGlobals();
		await expect(
			store.patchGlobals({ profileRefreshCron: 42 as unknown as string }),
		).rejects.toBeInstanceOf(ConfigValidationError);
		expect(store.getGlobals()).toEqual(before);
	});

	it("patchGlobals atomic write: persisted file matches getGlobals() immediately", async () => {
		const next = await store.patchGlobals({ profileRefreshCron: "*/5 * * * *" });
		expect(next.profileRefreshCron).toBe("*/5 * * * *");
		expect(store.getGlobals().profileRefreshCron).toBe("*/5 * * * *");
		const onDisk = JSON.parse(await readFile(join(dataDir, ...CORE_SETTINGS_FILE), "utf8"));
		expect(onDisk).toEqual(next);
	});

	it("concurrent patchGlobals calls serialize and converge to a consistent state", async () => {
		await Promise.all([
			store.patchGlobals({ profileRefreshCron: "*/3 * * * *" }),
			store.patchGlobals({ history: { retentionDays: 60 } }),
			store.patchGlobals({ master: { targetId: undefined } }),
		]);
		const final = store.getGlobals();
		expect(final.profileRefreshCron).toBe("*/3 * * * *");
		expect(final.history.retentionDays).toBe(60);
		// On-disk matches in-memory
		const onDisk = JSON.parse(await readFile(join(dataDir, ...CORE_SETTINGS_FILE), "utf8"));
		expect(onDisk).toEqual(final);
		// All three writes emitted exactly one 'config-changed' for globals
		const globalEvents = configScopes(bus).filter((scope) => scope === "globals");
		expect(globalEvents).toHaveLength(3);
	});

	it("upsertSubscription adds a new entry; same id updates in place; deleteSubscription removes", async () => {
		const sub = makeSampleSubscription("11111");
		await store.upsertSubscription(sub);
		expect(store.getSubscriptions()).toHaveLength(1);
		const stored = store.getSubscriptions()[0];
		expect(stored && subscriptionIdentityOf(stored)).toEqual({
			sourceKey: BILIBILI_SOURCE_KEY,
			externalId: "11111",
		});

		// Update the same id (the identity cannot change, but we can flip enabled / notes)
		const updated: Subscription = { ...sub, enabled: false, notes: "paused" };
		await store.upsertSubscription(updated);
		expect(store.getSubscriptions()).toHaveLength(1);
		expect(store.getSubscriptions()[0]?.enabled).toBe(false);
		expect(store.getSubscriptions()[0]?.notes).toBe("paused");

		// Delete
		const removed = await store.deleteSubscription(sub.id);
		expect(removed).toBe(true);
		expect(store.getSubscriptions()).toHaveLength(0);

		// Deleting unknown id returns false and does NOT emit
		const beforeEvents = bus.events.length;
		const removedAgain = await store.deleteSubscription(sub.id);
		expect(removedAgain).toBe(false);
		expect(bus.events.length).toBe(beforeEvents);
	});

	it("SY1: patchSubscription 收到 overrides slice = null 时清除整段;缺键仍是“不改”", async () => {
		// 回归:dashboard 关闭某 per-UP 覆盖框后保存不生效。前端 buildOverridesPatch 对被关闭
		// 的 slice 下发显式 null,store 必须真正删除该 slice,否则旧值残留 → 灵动岛 diff 不归零。
		const sub = makeSampleSubscription("99999");
		await store.upsertSubscription(sub);
		await store.patchSubscription(sub.id, {
			overrides: {
				imageGroup: { enabled: true, mergeForward: true },
				superchat: { minAmount: 30 },
			},
		});
		expect(store.getSubscriptions()[0]?.overrides.imageGroup).toEqual({
			enabled: true,
			mergeForward: true,
		});

		// null = 显式清除 imageGroup;同一 patch 里不带 superchat 键 → superchat 保留(“不改”)。
		await store.patchSubscription(sub.id, {
			overrides: { imageGroup: null },
		} as never);
		const after = store.getSubscriptions()[0];
		expect(after?.overrides.imageGroup).toBeUndefined();
		// superchat slice 不被 null patch 波及,先前写入的门槛仍在。
		expect(after?.overrides.superchat?.minAmount).toBe(30);
	});

	it("SY1:图集覆盖里只清合并转发那一格(`mergeForward: null`)—— 那一格回到跟默认,同段的 enabled 留着;反过来只清 `enabled` 也一样", async () => {
		// 3a-16 改名之后的键同样要清得掉:面板对「段还在、这一格删了」下发的是这一格的显式 null。
		const sub = makeSampleSubscription("31415");
		await store.upsertSubscription(sub);
		await store.patchSubscription(sub.id, {
			overrides: { imageGroup: { enabled: false, mergeForward: true } },
		});
		await store.patchSubscription(sub.id, {
			overrides: { imageGroup: { mergeForward: null } },
		} as never);
		expect(store.getSubscriptions()[0]?.overrides.imageGroup).toEqual({ enabled: false });
		// 反过来:只清总开关那一格,合并转发那一格留着。
		await store.patchSubscription(sub.id, {
			overrides: { imageGroup: { enabled: false, mergeForward: true } },
		});
		await store.patchSubscription(sub.id, {
			overrides: { imageGroup: { enabled: null } },
		} as never);
		expect(store.getSubscriptions()[0]?.overrides.imageGroup).toEqual({ mergeForward: true });
		// 再清整段:显式 null 删掉整段。
		await store.patchSubscription(sub.id, { overrides: { imageGroup: null } } as never);
		expect(store.getSubscriptions()[0]?.overrides.imageGroup).toBeUndefined();
	});

	it("SY1:醒目留言 / 会员门槛的覆盖能清掉 —— 整段置 null 删掉整段;minRank 里只清 guard 一个键,别的体系的门槛留着", async () => {
		// 门槛是 `superchat` / `membership` 两个自己的 slice(㉓d,原先在 filters 里)。前端关掉门槛覆盖时下发显式 null;
		// 「不下发键」等于什么都没说,旧值会残留(这个仓里反复栽的「关不掉」)。
		const sub = makeSampleSubscription("27182");
		await store.upsertSubscription(sub);
		await store.patchSubscription(sub.id, {
			overrides: { superchat: { minAmount: 30 }, membership: { minRank: { guard: 2, other: 3 } } },
		});
		expect(store.getSubscriptions()[0]?.overrides.superchat).toEqual({ minAmount: 30 });

		await store.patchSubscription(sub.id, {
			overrides: { membership: { minRank: { guard: null } } },
		} as never);
		expect(store.getSubscriptions()[0]?.overrides.membership).toEqual({ minRank: { other: 3 } });
		expect(store.getSubscriptions()[0]?.overrides.superchat).toEqual({ minAmount: 30 });

		await store.patchSubscription(sub.id, {
			overrides: { superchat: null, membership: null },
		} as never);
		const after = store.getSubscriptions()[0]?.overrides;
		expect(after?.superchat).toBeUndefined();
		expect(after?.membership).toBeUndefined();
	});

	it("patch 仅直播门槛(superchat / membership 两段)不得牵连过滤域:overrides.filters 仍是 undefined,门槛原样存着", async () => {
		// 回归:早先 overrides.filters 被「动态过滤」与「直播阈值」两个 section 分域共写。
		// ContentFiltersPartialSchema = ContentFiltersSchema.partial(),但 blockImages /
		// blockVideos 带 .default(false),partial 不剥默认值 → 只存阈值域也会被 zod 塞进
		// blockImages:false / blockVideos:false。前端据 `字段 !== undefined` 判「动态过滤已覆盖」
		// → toggle / 侧栏小点被动亮起(dashboard「打开直播阈值连带打开动态过滤」)。
		// ㉓d 起门槛是自己的两个 slice,不再和过滤共用 filters;这条钉住两边互不牵连。
		const sub = makeSampleSubscription("31415");
		await store.upsertSubscription(sub);
		await store.patchSubscription(sub.id, {
			overrides: { superchat: { minAmount: 50 }, membership: { minRank: { guard: 2 } } },
		});
		const o = store.getSubscriptions()[0]?.overrides;
		expect(o?.superchat).toEqual({ minAmount: 50 });
		expect(o?.membership).toEqual({ minRank: { guard: 2 } });
		expect(o?.filters).toBeUndefined();
	});

	it("patch 仅过滤域(blockKeywords)不得污染过滤域里带默认值的字段(blockImages/blockVideos),也不牵连两段门槛", async () => {
		const sub = makeSampleSubscription("27183");
		await store.upsertSubscription(sub);
		await store.patchSubscription(sub.id, { overrides: { filters: { blockKeywords: ["广告"] } } });
		const o = store.getSubscriptions()[0]?.overrides;
		expect(Object.keys(o?.filters ?? {})).toEqual(["blockKeywords"]);
		expect(o?.superchat).toBeUndefined();
		expect(o?.membership).toBeUndefined();
	});

	it("upsertSubscription validates: malformed sub throws, file unchanged", async () => {
		const broken = {
			...makeSampleSubscription(),
			identity: { sourceKey: "bilibili", externalId: "" },
		};
		await expect(store.upsertSubscription(broken as never)).rejects.toBeInstanceOf(
			ConfigValidationError,
		);
		const onDisk = JSON.parse(await readFile(join(stateDir, "subscriptions.json"), "utf8"));
		expect(onDisk).toEqual({ tags: [], groups: [], subscriptions: [] });
	});

	it("emits 'config-changed' exactly once per successful write with correct scope", async () => {
		const captured: ConfigScope[] = [];
		const sub = bus.on("config-changed", ({ scope }) => {
			captured.push(scope);
		});

		await store.patchGlobals({ profileRefreshCron: "*/4 * * * *" });
		await store.upsertSubscription(makeSampleSubscription("22222"));

		// Failures must NOT emit
		await store.patchGlobals({ profileRefreshCron: 9 as unknown as string }).catch(() => {});

		expect(captured).toEqual(["globals", "subscriptions"]);
		sub.dispose();
	});

	it("targets CRUD: upsert / patch / delete with proper events", async () => {
		const connection = makeOnebotConnection();
		await store.upsertConnection(connection);
		const target = {
			id: randomUUID(),
			name: "t1",
			connectionId: connection.id,
			kind: "session" as const,
			scope: "group" as const,
			enabled: true,
			address: "10001",
		};
		await store.upsertTarget(target);
		expect(store.getTargets()).toHaveLength(1);
		const events1 = configScopes(bus).filter((scope) => scope === "targets");
		expect(events1).toHaveLength(1);

		const removed = await store.deleteTarget(target.id);
		expect(removed).toBe(true);
		expect(store.getTargets()).toHaveLength(0);
	});

	it("重载后保留默认和单个目标暂停前的变更项，不打开特性或路由", async () => {
		const connection = makeWebhookConnection();
		await store.upsertConnection(connection);
		const id = managedEndpointTargetId(connection.id);
		const sub = makeSampleSubscription();
		sub.pausedChanges = {
			defaults: ["profileAvatar", "liveTitle"],
			targets: { [id]: ["liveCover"] },
		};
		await store.upsertSubscription(sub);

		const reopened = createTestConfigStore(dataDir);
		await reopened.load();
		const saved = reopened.getSubscription(sub.id);
		expect(saved?.pausedChanges).toEqual(sub.pausedChanges);
		expect(saved?.overrides).toEqual({});
		expect(saved?.routing.liveCover).toEqual([]);
	});

	it("删除目标时清掉仅存的暂停记录，保留默认选择与其他目标", async () => {
		const connection = makeWebhookConnection();
		const kept = makeWebhookConnection();
		await store.upsertConnection(connection);
		await store.upsertConnection(kept);
		const removedId = managedEndpointTargetId(connection.id);
		const keptId = managedEndpointTargetId(kept.id);
		const first = makeSampleSubscription("1");
		const second = makeSampleSubscription("2");
		first.pausedChanges = { targets: { [removedId]: ["profileBio"] } };
		second.pausedChanges = {
			defaults: ["profileAvatar"],
			targets: { [removedId]: ["liveCover"], [keptId]: ["liveArea"] },
		};
		await store.upsertSubscription(first);
		await store.upsertSubscription(second);

		await store.deleteConnection(connection.id);
		expect(store.getSubscription(first.id)?.pausedChanges).toBeUndefined();
		expect(store.getSubscription(second.id)?.pausedChanges).toEqual({
			defaults: ["profileAvatar"],
			targets: { [keptId]: ["liveArea"] },
		});
		await store.deleteConnection(kept.id);
		expect(store.getSubscription(second.id)?.pausedChanges).toEqual({
			defaults: ["profileAvatar"],
		});

		// 删除前打开的草稿不能把目标仅通过暂停记录重新挂回来。
		await expect(store.upsertSubscription(first)).rejects.toMatchObject({ code: "conflict" });
	});

	it("deleteTarget 级联清理订阅 routing / extraTargets 并保持 schema 自洽", async () => {
		const connection = makeOnebotConnection();
		await store.upsertConnection(connection);
		const target = {
			id: randomUUID(),
			name: "群聊",
			connectionId: connection.id,
			kind: "session" as const,
			scope: "group" as const,
			enabled: true,
			address: "10001",
		};
		const keptTarget = {
			id: randomUUID(),
			name: "私聊",
			connectionId: connection.id,
			kind: "session" as const,
			scope: "private" as const,
			enabled: true,
			address: "20002",
		};
		await store.upsertTarget(target);
		await store.upsertTarget(keptTarget);
		const sub = makeSampleSubscription("77777");
		for (const k of FEATURE_KEYS) sub.routing[k] = [target.id, keptTarget.id];
		sub.independentTargets = [target.id, keptTarget.id];
		sub.extraTargets.atAllPost[target.id] = true;
		sub.extraTargets.atAllPost[keptTarget.id] = false;
		sub.extraTargets.atAllLiveStart[target.id] = false;
		sub.extraTargets.atAllLiveStart[keptTarget.id] = true;
		await store.upsertSubscription(sub);
		bus.events.length = 0;

		await expect(store.deleteTarget(target.id)).resolves.toBe(true);

		expect(store.getTargets().map((t) => t.id)).toEqual([keptTarget.id]);
		const nextSub = store.getSubscriptions()[0];
		expect(nextSub).toBeDefined();
		for (const k of FEATURE_KEYS) {
			expect(nextSub?.routing[k]).not.toContain(target.id);
			expect(nextSub?.routing[k]).toContain(keptTarget.id);
		}
		expect(nextSub?.independentTargets).toEqual([keptTarget.id]);
		expect(nextSub?.extraTargets.atAllPost).toEqual({ [keptTarget.id]: false });
		expect(nextSub?.extraTargets.atAllLiveStart).toEqual({ [keptTarget.id]: true });
		expect(SubscriptionSchema.safeParse(nextSub).success).toBe(true);
		const scopes = configScopes(bus);
		expect(scopes).toEqual(["targets", "subscriptions"]);
	});

	it.each(["patch", "upsert"])(
		"删除目标时并发保存旧订阅（%s）不能写回已删除的路由和附加项",
		async (mode) => {
			const connection = makeOnebotConnection();
			await store.upsertConnection(connection);
			const id = randomUUID();
			await store.upsertTarget({
				id,
				name: "群聊",
				connectionId: connection.id,
				kind: "session",
				scope: "group",
				enabled: true,
				address: "10001",
			});
			const sub = makeSampleSubscription();
			sub.routing.post = [id];
			sub.extraTargets.atAllPost[id] = true;
			await store.upsertSubscription(sub);

			const removal = store.deleteTarget(id);
			const save =
				mode === "patch"
					? store.patchSubscription(sub.id, {
							routing: sub.routing,
							extraTargets: sub.extraTargets,
						})
					: store.upsertSubscription(sub);
			await Promise.all([
				expect(removal).resolves.toBe(true),
				expect(save).rejects.toMatchObject({ scope: "subscriptions", code: "conflict" }),
			]);
			const fresh = createTestConfigStore(dataDir);
			await fresh.load();
			expect(fresh.getSubscriptions()[0]).toMatchObject({ routing: { post: [] } });
			expect(fresh.getSubscriptions()[0]?.extraTargets.atAllPost).toEqual({});
		},
	);

	it("upsertConnection(webhook) 自动创建系统托管 target", async () => {
		const connection = makeWebhookConnection();
		await store.upsertConnection(connection);

		const targets = store.getTargets();
		expect(targets).toHaveLength(1);
		expect(targets[0]).toMatchObject({
			id: managedEndpointTargetId(connection.id),
			name: connection.name,
			connectionId: connection.id,
			kind: "endpoint",
			enabled: true,
			managedBy: "connection",
		});
		// 托管目标没有自己的平台与 scope:平台在连接上。
		expect(targets[0]).not.toHaveProperty("platform");
		expect(targets[0]).not.toHaveProperty("scope");
		const scopes = configScopes(bus);
		expect(scopes).toEqual(["connections", "targets"]);
	});

	it("connections.json 与 targets.json 都没有 = 全新安装,建空的两份", async () => {
		const dir2 = await mkdtemp(join(tmpdir(), "bn-config-fresh-"));
		const state2 = join(dir2, ...CONFIG_DIR);
		await mkdir(state2, { recursive: true });

		const store2 = createTestConfigStore(dir2, { bus: makeFakeBus() });
		await store2.load();

		expect(store2.getConnections()).toEqual([]);
		expect(JSON.parse(await readFile(join(state2, "connections.json"), "utf8"))).toEqual([]);
		await expect(readFile(join(state2, "adapters.json"), "utf8")).rejects.toThrow();
		await rm(dir2, { recursive: true, force: true });
	});

	it("load() 回填缺失的 webhook 托管 target", async () => {
		const dir2 = await mkdtemp(join(tmpdir(), "bn-config-managed-empty-"));
		const state2 = join(dir2, ...CONFIG_DIR);
		await mkdir(state2, { recursive: true });
		const connection = makeWebhookConnection();
		await writeFile(join(state2, "connections.json"), JSON.stringify([connection]), "utf8");
		await writeFile(join(state2, "targets.json"), JSON.stringify([]), "utf8");

		const store2 = createTestConfigStore(dir2, { bus: makeFakeBus() });
		await store2.load();
		expect(store2.getTargets()).toEqual([
			expect.objectContaining({
				id: managedEndpointTargetId(connection.id),
				connectionId: connection.id,
				managedBy: "connection",
			}),
		]);
		await rm(dir2, { recursive: true, force: true });
	});

	it("load() 标记既有 webhook target 且保留 id", async () => {
		const dir2 = await mkdtemp(join(tmpdir(), "bn-config-managed-existing-"));
		const state2 = join(dir2, ...CONFIG_DIR);
		await mkdir(state2, { recursive: true });
		const connection = makeWebhookConnection();
		const target = makeWebhookTarget(connection, { id: randomUUID(), name: "旧 Webhook" });
		const sub = makeSampleSubscription("44444");
		sub.routing.post = [target.id];
		await writeFile(join(state2, "connections.json"), JSON.stringify([connection]), "utf8");
		await writeFile(join(state2, "targets.json"), JSON.stringify([target]), "utf8");
		await writeFile(join(state2, "subscriptions.json"), subscriptionsFileText([sub]), "utf8");

		const store2 = createTestConfigStore(dir2, { bus: makeFakeBus() });
		await store2.load();
		const managed = store2.getTargets()[0];
		expect(managed).toMatchObject({
			id: target.id,
			name: connection.name,
			connectionId: connection.id,
			managedBy: "connection",
		});
		expect(managed).not.toHaveProperty("scope");
		expect(store2.getSubscriptions()[0]?.routing.post).toEqual([target.id]);
		await rm(dir2, { recursive: true, force: true });
	});

	it("patchConnection(webhook) 同步托管 target 名称与启用状态", async () => {
		const connection = makeWebhookConnection();
		await store.upsertConnection(connection);
		const patched = await store.patchConnection(connection.id, {
			name: "飞书 Webhook",
			enabled: false,
		});
		expect(patched.name).toBe("飞书 Webhook");

		const target = store.getTargets()[0];
		expect(target).toMatchObject({
			id: managedEndpointTargetId(connection.id),
			name: "飞书 Webhook",
			enabled: false,
			managedBy: "connection",
		});
	});

	it("patchConnection / upsertConnection 拒绝变更既有 adapter platform", async () => {
		const connection = makeWebhookConnection();
		await store.upsertConnection(connection);
		const onebot = makeOnebotConnection({ id: connection.id, name: connection.name });

		await expect(
			store.patchConnection(connection.id, {
				platform: "onebot",
				settings: onebot.settings,
			} as never),
		).rejects.toBeInstanceOf(ConfigValidationError);
		await expect(store.upsertConnection(onebot)).rejects.toBeInstanceOf(ConfigValidationError);
		const kept = store.getConnections()[0];
		expect(kept?.platform).toBe(connection.platform);
		expect(store.getTargets()).toHaveLength(1);
	});

	it("删除托管连接时订阅写入失败，连接与目标一起回滚且不广播", async () => {
		const connection = makeWebhookConnection();
		await store.upsertConnection(connection);
		const sub = makeSampleSubscription();
		sub.routing.post = [managedEndpointTargetId(connection.id)];
		await store.upsertSubscription(sub);
		bus.events.length = 0;
		const original = [store.getConnections(), store.getTargets(), store.getSubscriptions()];
		const path = join(stateDir, "subscriptions.json");
		const bytes = await readFile(path);
		await rm(path);
		await mkdir(path);
		await expect(store.deleteConnection(connection.id)).rejects.toThrow();
		expect(configScopes(bus)).toEqual([]);
		await rm(path, { recursive: true });
		await writeFile(path, bytes);
		const reloaded = createTestConfigStore(dataDir);
		await reloaded.load();
		for (const current of [store, reloaded]) {
			expect([current.getConnections(), current.getTargets(), current.getSubscriptions()]).toEqual(
				original,
			);
		}
		await reloaded.close();
	});

	it("deleteConnection(webhook) 级联删除托管 target 并清理订阅 routing / extraTargets", async () => {
		const connection = makeWebhookConnection();
		await store.upsertConnection(connection);
		const targetId = store.getTargets()[0]?.id;
		expect(targetId).toBeDefined();
		const sub = makeSampleSubscription("55555");
		sub.routing.post = [targetId as string];
		sub.routing.liveStart = [targetId as string];
		sub.extraTargets.atAllPost[targetId as string] = true;
		sub.extraTargets.atAllLiveStart[targetId as string] = true;
		await store.upsertSubscription(sub);
		bus.events.length = 0;

		await expect(store.deleteConnection(connection.id)).resolves.toBe(true);
		expect(store.getConnections()).toHaveLength(0);
		expect(store.getTargets()).toHaveLength(0);
		const nextSub = store.getSubscriptions()[0];
		expect(nextSub?.routing.post).toEqual([]);
		expect(nextSub?.routing.liveStart).toEqual([]);
		expect(nextSub?.extraTargets.atAllPost).toEqual({});
		expect(nextSub?.extraTargets.atAllLiveStart).toEqual({});
		const scopes = configScopes(bus);
		expect(scopes).toEqual(["connections", "targets", "subscriptions"]);
	});

	// 目标不再自带平台,「目标和连接对不上」只剩一种:已有的目标被改挂到另一个平台的连接上。
	// 这道守卫在两条路上各写了一份(逐条 upsert / 整体 replaceSections),这里钉住两条路都挡。
	it("upsertTarget 拒绝把已有的目标改挂到另一个平台的连接上", async () => {
		const connection = makeOnebotConnection();
		const feishu = makeWebhookConnection();
		await store.upsertConnection(connection);
		await store.upsertConnection(feishu);
		const target = {
			id: randomUUID(),
			name: "冒充的",
			connectionId: connection.id,
			kind: "session" as const,
			scope: "group" as const,
			enabled: true,
			address: "1",
		};
		await store.upsertTarget(target);
		await expect(store.upsertTarget({ ...target, connectionId: feishu.id })).rejects.toBeInstanceOf(
			ConfigValidationError,
		);
		expect(store.getTargets().find((t) => t.id === target.id)?.connectionId).toBe(connection.id);
	});

	it("replaceSections 也拒绝 —— 恢复备份走的是这一条,不能只挡住手工那条", async () => {
		const connection = makeOnebotConnection();
		const feishu = makeWebhookConnection();
		await store.upsertConnection(connection);
		await store.upsertConnection(feishu);
		const target = {
			id: randomUUID(),
			name: "冒充的",
			connectionId: connection.id,
			kind: "session" as const,
			scope: "group" as const,
			enabled: true,
			address: "1",
		};
		await store.upsertTarget(target);
		await expect(
			store.replaceSections({ targets: [{ ...target, connectionId: feishu.id } as PushTarget] }),
		).rejects.toBeInstanceOf(ConfigValidationError);
		expect(store.getTargets().find((t) => t.id === target.id)?.connectionId).toBe(connection.id);
	});

	it.each(["delete", "create"])(
		"删除连接与添加群目标并发（%s 先提交），重启后仍然一致",
		async (first) => {
			const connection = makeOnebotConnection();
			await store.upsertConnection(connection);
			const add = () =>
				store.upsertTarget({
					id: randomUUID(),
					name: "群聊",
					connectionId: connection.id,
					kind: "session",
					scope: "group",
					enabled: true,
					address: "10001",
				});
			const remove = () => store.deleteConnection(connection.id);
			const results = await Promise.allSettled(
				first === "delete" ? [remove(), add()] : [add(), remove()],
			);
			expect(results).toMatchObject([
				{ status: "fulfilled" },
				{ status: "rejected", reason: { name: "ConfigValidationError" } },
			]);
			const reloaded = createTestConfigStore(dataDir);
			await reloaded.load();
			for (const current of [store, reloaded]) {
				const expected = first === "delete" ? 0 : 1;
				expect(current.getConnections()).toHaveLength(expected);
				expect(current.getTargets()).toHaveLength(expected);
			}
			await reloaded.close();
		},
	);

	it("新建连接后立即写回探测结果，仍按提交顺序生效", async () => {
		const connection = makeOnebotConnection();
		const state = { status: "reachable" as const, lastCheckedAt: "2026-06-06T00:00:00.000Z" };
		await Promise.all([
			store.upsertConnection(connection),
			store.recordConnectionProbeState(connection.id, state),
		]);
		expect(store.getConnections()[0]?.probeState).toEqual(state);
	});

	it("deleteConnection(onebot) 仍在被 target 引用时拒绝", async () => {
		const connection = makeOnebotConnection();
		await store.upsertConnection(connection);
		await store.upsertTarget({
			id: randomUUID(),
			name: "群聊",
			connectionId: connection.id,
			kind: "session",
			scope: "group",
			enabled: true,
			address: "10001",
		});

		// 「还被用着」是与当前状态冲突(conflict),话里说清该怎么办。
		await expect(store.deleteConnection(connection.id)).rejects.toMatchObject({
			name: "ConfigValidationError",
			code: "conflict",
			message: expect.stringContaining("先解除引用"),
		});
		expect(store.getConnections()).toHaveLength(1);
		expect(store.getTargets()).toHaveLength(1);
	});

	it("改 / 补丁一条不存在的订阅、连接、推送目标 → not_found,话里点名是哪一种", async () => {
		const ghost = randomUUID();
		await expect(store.patchSubscription(ghost, { enabled: false })).rejects.toMatchObject({
			name: "ConfigValidationError",
			code: "not_found",
			scope: "subscriptions",
			message: expect.stringContaining("订阅"),
		});
		await expect(store.patchConnection(ghost, { name: "x" })).rejects.toMatchObject({
			code: "not_found",
			scope: "connections",
			message: expect.stringContaining("连接"),
		});
		await expect(store.patchTarget(ghost, { name: "x" })).rejects.toMatchObject({
			code: "not_found",
			scope: "targets",
			message: expect.stringContaining("推送目标"),
		});
		await expect(
			store.recordTargetReachability(ghost, {
				status: "reachable",
				changedAt: "2026-06-06T00:00:00.000Z",
			}),
		).rejects.toMatchObject({
			code: "not_found",
		});
	});

	it("目标挂着不存在的连接 / 改挂到另一个平台的连接 → invalid,issues 点名那一格", async () => {
		const connection = makeOnebotConnection();
		await store.upsertConnection(connection);
		const target = {
			id: randomUUID(),
			name: "群聊",
			connectionId: connection.id,
			kind: "session" as const,
			scope: "group" as const,
			enabled: true,
			address: "10001",
		};
		await expect(
			store.upsertTarget({ ...target, connectionId: randomUUID() } as PushTarget),
		).rejects.toMatchObject({
			code: "invalid",
			scope: "targets",
			issues: [{ path: ["connectionId"], message: "没有这条连接" }],
		});
		// 目标不再自带平台:同一个目标改挂到另一个平台的连接才是「对不上」(守卫 1)。
		await store.upsertTarget(target as PushTarget);
		const feishu = makeWebhookConnection();
		await store.upsertConnection(feishu);
		await expect(
			store.upsertTarget({ ...target, connectionId: feishu.id } as PushTarget),
		).rejects.toMatchObject({
			code: "invalid",
			issues: [{ path: ["connectionId"], message: "建好之后不能换连接" }],
		});
	});

	it("schema 校验不过 → invalid,逐格原因进 issues,顶上一句中文", async () => {
		await expect(
			store.patchGlobals({ profileRefreshCron: 42 as unknown as string }),
		).rejects.toMatchObject({
			name: "ConfigValidationError",
			code: "invalid",
			scope: "globals",
			message: expect.stringMatching(/^全局设置有 \d+ 格不合法：profileRefreshCron：/),
			issues: [expect.objectContaining({ path: ["profileRefreshCron"] })],
		});
	});

	it("deleteTarget(managed) 拒绝直接删除托管 target", async () => {
		const connection = makeWebhookConnection();
		await store.upsertConnection(connection);
		const targetId = store.getTargets()[0]?.id;
		expect(targetId).toBeDefined();

		await expect(store.deleteTarget(targetId as string)).rejects.toMatchObject({
			name: "ConfigValidationError",
			code: "conflict",
		});
		expect(store.getTargets()).toHaveLength(1);
	});

	it("upsertTarget(webhook) 拒绝外部手动创建 webhook target", async () => {
		const connection = makeWebhookConnection();
		await store.upsertConnection(connection);
		const manual = makeWebhookTarget(connection, { id: randomUUID(), name: "额外 Webhook" });

		await expect(store.upsertTarget(manual)).rejects.toMatchObject({
			name: "ConfigValidationError",
			code: "invalid",
			message: "主人，端点目标由它的连接自动创建，不能手动新建",
		});
		expect(store.getTargets()).toHaveLength(1);
	});

	it("备份往返:getTargets() 吐得出来的,upsertTarget() 就必须吃得下", async () => {
		// 备份导出走 getTargets()(必然含托管 target),恢复走 upsertTarget() —— 两头对不上
		// 的话,**任何含 webhook 连接的备份都恢复不了**。而恢复是逐条 await、没有事务也
		// 没有回滚的:炸在 targets 这步时 globals / 订阅 / adapters 已经落盘,配置变成半新
		// 半旧,订阅里还引用着从未创建的 target id,而原状态已被覆盖。
		//
		// 托管 target 的 id 不能靠「导出时丢掉、恢复时重建」绕过去:makeManagedEndpointTarget
		// 取的是 `existing?.id ?? 确定性id`,老记录会永远保留自己那个非确定性 id,重建就换了
		// 身份,订阅 routing 当场断。
		const connection = makeWebhookConnection();
		await store.upsertConnection(connection);
		const managed = store.getTargets().find((t) => t.managedBy === "connection");
		expect(managed).toBeDefined();

		await expect(store.upsertTarget(managed as PushTarget)).resolves.toBeUndefined();
		expect(store.getTargets()).toHaveLength(1);
		expect(store.getTargets()[0]?.id).toBe(managed?.id);
	});

	it("备份往返:恢复回来的老 id 与当前托管 target 并存 → 合并,订阅引用迁过去", async () => {
		// 恢复的顺序是 订阅 → adapters → targets:adapter 一落盘就先生成了确定性 id 的托管
		// target,随后送回来的那条却带着备份里的**老 id**(老记录会一直保留自己的 id)。两条
		// 同主并存时必须合并成一条,并把订阅里的老 id 改写过去 —— 否则用户恢复完会看到两个
		// 一模一样的 webhook 目标,而订阅指着那个被吞掉的。
		const connection = makeWebhookConnection();
		const legacyId = randomUUID();
		const sub = makeSampleSubscription("77777");
		sub.routing.post = [legacyId];
		sub.extraTargets.atAllPost[legacyId] = true;
		sub.pausedChanges = { targets: { [legacyId]: ["liveArea"] } };
		await store.upsertSubscription(sub);
		await store.upsertConnection(connection);

		const managedId = store.getTargets()[0]?.id;
		expect(managedId).toBe(managedEndpointTargetId(connection.id));

		await store.upsertTarget(
			makeWebhookTarget(connection, { id: legacyId, managedBy: "connection" }) as PushTarget,
		);

		expect(store.getTargets()).toHaveLength(1);
		expect(store.getTargets()[0]?.id).toBe(managedId);
		const nextSub = store.getSubscriptions().find((s) => s.id === sub.id);
		expect(nextSub?.routing.post).toEqual([managedId]);
		expect(nextSub?.extraTargets.atAllPost).toEqual({ [managedId as string]: true });
		expect(nextSub?.pausedChanges?.targets).toEqual({ [managedId as string]: ["liveArea"] });
	});

	it("patchTarget(managed) 拒绝外部修改，recordTargetReachability 允许内部状态写回", async () => {
		const connection = makeWebhookConnection();
		await store.upsertConnection(connection);
		const target = store.getTargets()[0];
		expect(target).toBeDefined();

		await expect(
			store.patchTarget(target?.id as string, { name: "用户改名" }),
		).rejects.toMatchObject({ name: "ConfigValidationError", code: "conflict" });
		await expect(
			store.patchTarget(target?.id as string, {
				reachability: { status: "reachable", changedAt: "2026-06-06T00:00:00.000Z", latencyMs: 12 },
			}),
		).rejects.toMatchObject({ name: "ConfigValidationError", code: "conflict" });
		const patched = await store.recordTargetReachability(target?.id as string, {
			status: "reachable",
			changedAt: "2026-06-06T00:00:00.000Z",
			latencyMs: 12,
		});
		expect(patched.reachability).toMatchObject({ status: "reachable", latencyMs: 12 });
	});

	it("端到端:含 webhook 连接的备份,导出后能在一台干净机器上恢复回来", async () => {
		// 这条住在这里,是因为真 ConfigStore 的夹具只有这个文件有 —— 而 backup-service
		// 那边用的是替身,替身把 upsertTarget 打成空函数,正是它把这个 bug 整个盖住了。
		// 源机器刻意造成「老装机」:托管 target 带的是**非确定性 id**(makeManagedEndpointTarget
		// 取 `existing?.id ?? 确定性id`,老记录会一直保留自己的)。这一步是承重的 —— 否则
		// 「把备份里的 target 恢复回来」和「照 adapter 重新生成一个」会得到同一个 id,测试
		// 分不出这两件事,也就钉不住任何东西。
		const connection = makeWebhookConnection();
		const legacyId = randomUUID();
		const sub = makeSampleSubscription("22222");
		sub.routing.post = [legacyId];
		const dirA = await mkdtemp(join(tmpdir(), "bn-config-backup-src-"));
		const stateA = join(dirA, ...CONFIG_DIR);
		await mkdir(stateA, { recursive: true });
		await writeFile(join(stateA, "connections.json"), JSON.stringify([connection]), "utf8");
		await writeFile(
			join(stateA, "targets.json"),
			JSON.stringify([makeWebhookTarget(connection, { id: legacyId, managedBy: "connection" })]),
			"utf8",
		);
		await writeFile(join(stateA, "subscriptions.json"), subscriptionsFileText([sub]), "utf8");
		const source = createTestConfigStore(dirA, { bus: makeFakeBus() });
		await source.load();
		const managedId = source.getTargets()[0]?.id;
		expect(managedId).toBe(legacyId);
		expect(managedId).not.toBe(managedEndpointTargetId(connection.id));

		const noSecrets = fakeIntegrationSecrets();
		const env = await createBackupService({
			configStore: source,
			integrationSecrets: noSecrets,
		}).exportBackup({ kind: "sanitized" });
		// 导出必然带着托管 target —— 正是老写法恢复不回去的那一条
		expect(env.sections.targets?.some((t) => t.managedBy === "connection")).toBe(true);

		const dir2 = await mkdtemp(join(tmpdir(), "bn-config-restore-"));
		const fresh = createTestConfigStore(dir2, { bus: makeFakeBus() });
		await fresh.load();
		await createBackupService({ configStore: fresh, integrationSecrets: noSecrets }).importBackup({
			envelope: env,
			mode: "overwrite",
		});

		expect(fresh.getConnections()).toHaveLength(1);
		expect(fresh.getTargets()).toHaveLength(1);
		// 恢复回来的是**备份里那一条**,不是照 adapter 重新生成的 —— 订阅还指着这个 id
		expect(fresh.getTargets()[0]?.id).toBe(legacyId);
		expect(fresh.getSubscriptions()[0]?.routing.post).toEqual([legacyId]);
		await rm(dir2, { recursive: true, force: true });
		await rm(dirA, { recursive: true, force: true });
	});

	/**
	 * 🔴 只勾了 targets 那一段导出的老备份:v1 的 `platform: "webhook"` 得跟着**它那条
	 * 连接**降格成飞书 / 钉钉,而连接不在这份备份里 —— 迁移那一步于是查不到表,整份目标
	 * 落成 `generic`,落地时被 `assertTargetOwner` 判「平台对不上」**整份拒掉**
	 * (`syncManagedEndpointTargets` 救不回来:它排在那道校验之后)。
	 *
	 * 备份没有的那一段,拿**现在盘上那份**补位。
	 */
	/**
	 * 🔴 **拓展连接的 platform 同样是身份轴。**
	 *
	 * 「一条连接 = 一个借来的 bot」(ADR-0012 决策 45)之后,拓展连接**有** `platform`,
	 * 目标的平台正是从它抄的。而两道校验(改连接时的身份轴、目标↔连接的平台一致)都还停在
	 * 「桥接入没有 platform」那一版,对拓展连接一律早退 —— 于是把一条桥连接从 QQ bot 换成
	 * telegram bot 能保存成功,底下的 QQ 群目标平台原地不动,投递却跑去了 telegram。
	 */
	const bridgeConnection = (platform: string) => ({
		id: "11111111-1111-4111-8111-111111111111",
		name: "阿库娅",
		enabled: true,
		adapterKey: "bridge",
		platform,
		settings: { botId: `${platform}:42` },
		platformSnapshot: snapshotFor(platform),
	});

	it("拓展连接也不许换 platform —— 底下的目标还挂在原来那个平台上", async () => {
		await store.upsertConnection(bridgeConnection("onebot") as never);
		await expect(
			store.upsertConnection(bridgeConnection("telegram") as never),
		).rejects.toMatchObject({
			name: "ConfigValidationError",
			code: "invalid",
			issues: [{ path: ["platform"], message: "身份格不许改" }],
		});
		expect(store.getConnections()[0]?.platform).toBe("onebot");
	});

	it("拓展连接底下的目标不能改挂到另一个平台的连接上", async () => {
		const connection = bridgeConnection("telegram");
		const onebot = makeOnebotConnection();
		await store.upsertConnection(connection as never);
		await store.upsertConnection(onebot);
		const target = {
			id: randomUUID(),
			name: "对不上的群",
			connectionId: connection.id,
			kind: "session",
			scope: "group",
			enabled: true,
			address: "123",
		};
		await store.upsertTarget(target as never);
		await expect(
			store.upsertTarget({ ...target, connectionId: onebot.id } as never),
		).rejects.toBeInstanceOf(ConfigValidationError);
	});

	it("replaceSections:任一分区校验不过 → 一个字节都不写", async () => {
		// 这是这个方法存在的理由。老写法逐条 upsert,炸在 targets 那步时 globals / 订阅 /
		// adapters 已经落盘,配置只剩半新半旧且原状态已被覆盖。
		const connection = makeOnebotConnection();
		await store.upsertConnection(connection);
		await store.upsertSubscription(makeSampleSubscription("88888"));
		const before = {
			subs: store.getSubscriptions(),
			connections: store.getConnections(),
			targets: store.getTargets(),
			cron: store.getGlobals().profileRefreshCron,
		};

		await expect(
			store.replaceSections({
				globals: {
					...store.getGlobals(),
					profileRefreshCron: "*/9 * * * *",
				},
				subscriptions: [],
				connections: [connection],
				// scope 不在词表里 → schema 当场拒绝
				targets: [
					{
						id: randomUUID(),
						name: "坏目标",
						connectionId: connection.id,
						platform: "onebot",
						scope: "nope",
						enabled: true,
						session: { groupId: "1" },
					} as unknown as PushTarget,
				],
			}),
		).rejects.toBeInstanceOf(ConfigValidationError);

		expect(store.getSubscriptions()).toEqual(before.subs);
		expect(store.getConnections()).toEqual(before.connections);
		expect(store.getTargets()).toEqual(before.targets);
		expect(store.getGlobals().profileRefreshCron).toBe(before.cron);
	});

	it("replaceSections:target 指向不存在的 adapter → 拒绝,且不写", async () => {
		const connection = makeOnebotConnection();
		await store.upsertConnection(connection);
		const before = store.getConnections();

		await expect(
			store.replaceSections({
				connections: [connection],
				targets: [
					{
						id: randomUUID(),
						name: "孤儿目标",
						connectionId: randomUUID(),
						kind: "session",
						scope: "group",
						enabled: true,
						address: "1",
					} as PushTarget,
				],
			}),
		).rejects.toBeInstanceOf(ConfigValidationError);
		expect(store.getTargets()).toHaveLength(0);
		expect(store.getConnections()).toEqual(before);
	});

	it("replaceSections:缺席的分区保持不动,给空数组才是真清空", async () => {
		const connection = makeOnebotConnection();
		await store.upsertConnection(connection);
		await store.upsertSubscription(makeSampleSubscription("99999"));

		// 只给 targets:订阅与 adapters 不该被碰
		await store.replaceSections({ targets: [] });
		expect(store.getSubscriptions()).toHaveLength(1);
		expect(store.getConnections()).toHaveLength(1);

		// 给空数组 → 真清空
		await store.replaceSections({ subscriptions: [] });
		expect(store.getSubscriptions()).toHaveLength(0);
	});

	it("replaceSections:webhook 托管目标照样归一化,订阅引用跟着迁", async () => {
		const connection = makeWebhookConnection();
		const legacyId = randomUUID();
		const sub = makeSampleSubscription("11111");
		sub.routing.liveStart = [legacyId];
		await store.upsertSubscription(sub);

		await store.replaceSections({
			connections: [connection],
			targets: [
				makeWebhookTarget(connection, { id: legacyId, managedBy: "connection" }) as PushTarget,
			],
		});

		expect(store.getTargets()).toHaveLength(1);
		// 只有一条时它就是留下的那条 —— 老 id 保住,不会被换成确定性 id
		expect(store.getTargets()[0]?.id).toBe(legacyId);
		expect(store.getTargets()[0]?.managedBy).toBe("connection");
		expect(store.getSubscriptions()[0]?.routing.liveStart).toEqual([legacyId]);
	});

	it("load() 合并同一 webhook adapter 下多余 targets 并把订阅引用迁到托管 id", async () => {
		const dir2 = await mkdtemp(join(tmpdir(), "bn-config-managed-duplicates-"));
		const state2 = join(dir2, ...CONFIG_DIR);
		await mkdir(state2, { recursive: true });
		const connection = makeWebhookConnection();
		const primary = makeWebhookTarget(connection, { id: randomUUID(), name: "主 Webhook" });
		const extra = makeWebhookTarget(connection, { id: randomUUID(), name: "多余 Webhook" });
		const sub = makeSampleSubscription("66666");
		sub.routing.post = [extra.id, primary.id];
		sub.routing.liveStart = [extra.id];
		sub.extraTargets.atAllPost[extra.id] = true;
		sub.extraTargets.atAllLiveStart[extra.id] = false;
		await writeFile(join(state2, "connections.json"), JSON.stringify([connection]), "utf8");
		await writeFile(join(state2, "targets.json"), JSON.stringify([primary, extra]), "utf8");
		await writeFile(join(state2, "subscriptions.json"), subscriptionsFileText([sub]), "utf8");

		const store2 = createTestConfigStore(dir2, { bus: makeFakeBus() });
		await store2.load();

		expect(store2.getTargets()).toEqual([
			expect.objectContaining({ id: primary.id, managedBy: "connection", name: connection.name }),
		]);
		const nextSub = store2.getSubscriptions()[0];
		expect(nextSub?.routing.post).toEqual([primary.id]);
		expect(nextSub?.routing.liveStart).toEqual([primary.id]);
		expect(nextSub?.extraTargets.atAllPost).toEqual({ [primary.id]: true });
		expect(nextSub?.extraTargets.atAllLiveStart).toEqual({ [primary.id]: false });
		await rm(dir2, { recursive: true, force: true });
	});

	it("a fresh store re-loads existing JSON on disk", async () => {
		const sub = makeSampleSubscription("33333");
		await store.upsertSubscription(sub);
		await store.patchGlobals({ profileRefreshCron: "*/7 * * * *" });

		// Build a second store pointing at the same dataDir
		const bus2 = makeFakeBus();
		const store2 = createTestConfigStore(dataDir, { bus: bus2 });
		await store2.load();
		expect(store2.getGlobals().profileRefreshCron).toBe("*/7 * * * *");
		expect(store2.getSubscriptions()).toHaveLength(1);
		expect(store2.getSubscriptions()[0]?.id).toBe(sub.id);
	});
});

describe("ConfigStore.close", () => {
	let dataDir: string;
	let stateDir: string;
	let store: ConfigStore;

	beforeEach(async () => {
		storageWriteGate.reset();
		dataDir = await testDataDir("bn-config-close-");
		stateDir = join(dataDir, ...CONFIG_DIR);
		store = createTestConfigStore(dataDir, { bus: makeFakeBus() });
		await store.load();
	});

	afterEach(async () => {
		storageWriteGate.reset();
		await rm(dataDir, { recursive: true, force: true });
	});

	/** 挂起 `promise` 之后过一小会儿它还没落定 —— 用来断言「close 还在等」。 */
	async function stillPending(promise: Promise<unknown>): Promise<boolean> {
		let settled = false;
		void promise.then(
			() => {
				settled = true;
			},
			() => {
				settled = true;
			},
		);
		await new Promise((resolve) => setTimeout(resolve, 30));
		return !settled;
	}

	it("close 等在途的写落盘", async () => {
		await store.upsertConnection(makeWebhookConnection());
		const target = store.getTargets()[0] as PushTarget;
		storageWriteGate.hold();
		const writing = store.recordTargetReachability(target.id, {
			status: "reachable",
			changedAt: "2026-06-06T00:00:00.000Z",
			latencyMs: 12,
		});
		await storageWriteGate.arrived();

		const closing = store.close();
		expect(await stillPending(closing)).toBe(true);

		storageWriteGate.release();
		await closing;
		await writing;
		const onDisk = JSON.parse(
			await readFile(join(stateDir, "targets.json"), "utf8"),
		) as PushTarget[];
		expect(onDisk.find((t) => t.id === target.id)?.reachability).toMatchObject({
			status: "reachable",
			latencyMs: 12,
		});
	});

	it("close 等待排在 globals 写入后的跨分区恢复", async () => {
		const sub = makeSampleSubscription("33333");
		storageWriteGate.hold();
		const patching = store.patchGlobals({ profileRefreshCron: "*/3 * * * *" });
		await storageWriteGate.arrived();
		const replacing = store.replaceSections({ subscriptions: [sub] });

		const closing = store.close();
		expect(await stillPending(closing)).toBe(true);

		storageWriteGate.release();
		await closing;
		await patching;
		await expect(replacing).resolves.toEqual(["subscriptions"]);
		const onDisk = JSON.parse(await readFile(join(stateDir, "subscriptions.json"), "utf8")) as {
			subscriptions: Array<{ id: string }>;
		};
		expect(onDisk.subscriptions.map((s) => s.id)).toEqual([sub.id]);
	});

	it("close 之后的写被拒且不碰盘", async () => {
		await store.upsertConnection(makeWebhookConnection());
		const before = await readFile(join(stateDir, "targets.json"), "utf8");
		await store.close();
		const writesAtClose = storageWriteGate.writes;

		await expect(store.upsertConnection(makeWebhookConnection())).rejects.toMatchObject({
			code: "queue_closed",
		});
		await expect(store.patchGlobals({ profileRefreshCron: "*/2 * * * *" })).rejects.toMatchObject({
			code: "queue_closed",
		});

		expect(storageWriteGate.writes).toBe(writesAtClose);
		expect(await readFile(join(stateDir, "targets.json"), "utf8")).toBe(before);
		expect(store.getConnections()).toHaveLength(1);
	});
});
