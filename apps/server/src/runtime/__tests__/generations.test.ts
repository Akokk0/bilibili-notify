/**
 * 选代与开代(ADR-0022 决策 1–3 与它们下面的 🔗)。
 *
 * 代目录按递增序号放在 `<dataDir>/generations/<序号>/`,写到一半的叫 `<序号>.partial/`。开新代一律拿
 * 下一个号,旧代原地不动;选代在「格式版本 ≤ 我」的代里取序号最大的。开发期还有一条:当前代的迁移
 * 修订号和代码对不上,就照它当初的来源重开一代(第 0 代迁来的从第 0 代重迁,空代就再开空代)。
 *
 * 主人要求开新代(全新开始 / 从旧代重新迁移,ADR-0022 决策 3 下 10-01 的 🔗):面板写一个一次性的标记
 * `generations/pending.json` 再重启,开机取出它交给选代。选代照要求开下一个号,带上当前那一代 —— 开新代失败时
 * 退回去用它。要求从第 0 代迁而第 0 代已经不在了,就当没要求。
 *
 * 全部对真目录测:摆好几代,看选中谁、开出来的长什么样。
 */

import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { i18n } from "../../i18n/index.js";
import {
	createGeneration,
	GENERATION_FILE,
	type GenerationFile,
	type GenerationSource,
	selectGeneration,
	takePendingGeneration,
	writePendingGeneration,
} from "../generations.js";
import { upgradeGeneration } from "../upgrade-generation.js";

let hostRoot: string;
let generations: string;

beforeEach(async () => {
	i18n.set({ locale: "zh-CN", voice: "maid" });
	hostRoot = await mkdtemp(join(tmpdir(), "bn-generations-"));
	generations = join(hostRoot, "generations");
});

afterEach(async () => {
	await rm(hostRoot, { recursive: true, force: true });
});

/** 摆一代完整的:目录 + generation.json。 */
async function placeGeneration(
	seq: number,
	over: { formatVersion?: number; migrationRevision?: number; source?: GenerationSource } = {},
) {
	const dir = join(generations, String(seq));
	await mkdir(dir, { recursive: true });
	const file: GenerationFile = {
		formatVersion: over.formatVersion ?? 1,
		migrationRevision: over.migrationRevision ?? 7,
		createdAt: "2026-10-01T00:00:00.000Z",
		createdBy: "1.0.0-dev",
		lastActiveAt: "2026-10-01T00:00:00.000Z",
		source: over.source ?? { kind: "zero" },
	};
	await writeFile(join(dir, GENERATION_FILE), JSON.stringify(file));
	return dir;
}

const select = (zeroGenerationExists: boolean) =>
	selectGeneration({ hostRoot, formatVersion: 1, migrationRevision: 7, zeroGenerationExists });

it("升级不能沿软链改写旧配置，纠正后可重试，旧行默认独立且不抹掉隔离数据", async () => {
	const from = await placeGeneration(1);
	const oldConfig = join(hostRoot, "legacy");
	await mkdir(oldConfig);
	const raw = JSON.stringify({
		tags: [],
		subscriptions: [{ notes: "保留", subscriptionGroupId: "之前的未知字段" }, null],
	});
	await writeFile(join(oldConfig, "subscriptions.json"), raw);
	const config = join(from, "config");
	await symlink(oldConfig, config, "dir");
	const options = { hostRoot, formatVersion: 2, migrationRevision: 7, zeroGenerationExists: true };
	const start = async () => {
		const selection = await selectGeneration(options);
		if (selection.kind !== "create" || !selection.upgradeFrom) throw new Error("未选中升级");
		const source = selection.upgradeFrom;
		await createGeneration(selection, {
			...options,
			createdBy: "test",
			fill: (dir) => upgradeGeneration(source.dir, dir),
		});
	};
	await expect(start()).rejects.toThrow();
	expect(await readFile(join(oldConfig, "subscriptions.json"), "utf8")).toBe(raw);
	expect(await readdir(generations)).toEqual(["1"]);
	await rm(config);
	await mkdir(config);
	await writeFile(join(config, "subscriptions.json"), "{");
	await expect(start()).rejects.toThrow();
	expect(await readdir(generations)).toEqual(["1"]);
	await writeFile(join(config, "subscriptions.json"), raw);
	await start();
	expect(
		JSON.parse(await readFile(join(generations, "2", "config", "subscriptions.json"), "utf8")),
	).toEqual({ tags: [], groups: [], subscriptions: [{ notes: "保留" }, null] });
	expect(await readFile(join(config, "subscriptions.json"), "utf8")).toBe(raw);
	await placeGeneration(3);
	expect(await selectGeneration(options)).toMatchObject({ kind: "use", seq: 2 });
});

it.each([1, 2])("格式 %i 升级时仅给原本跟随的目标写入七种变更路由", async (formatVersion) => {
	const from = await placeGeneration(1, { formatVersion });
	const path = join("config", "subscriptions.json");
	await mkdir(join(from, "config"));
	const follow = "10000000-0000-4000-8000-000000000001";
	const customOff = "10000000-0000-4000-8000-000000000002";
	const customOn = "10000000-0000-4000-8000-000000000003";
	const postOnly = "10000000-0000-4000-8000-000000000004";
	const all = [follow, customOff, customOn];
	const row = {
		id: "10000000-0000-4000-8000-000000000005",
		identity: { sourceKey: "demo", externalId: "123" },
		enabled: true,
		routing: {
			post: [...all, postOnly],
			liveStart: all,
			liveStreaming: all,
			liveEnd: all,
			membership: all,
			superchat: all,
			viewerChat: all,
			viewerEnter: all,
		},
		extraTargets: { atAllPost: { [customOff]: false }, liveSummary: { [customOn]: true } },
		overrides: {},
	};
	const bad = { ...row, id: "invalid" };
	const data = { tags: [], ...(formatVersion === 2 && { groups: [] }), subscriptions: [row, bad] };
	const raw = JSON.stringify(data);
	await writeFile(join(from, path), raw);
	const partial = join(generations, "2.partial");
	await mkdir(partial);
	await upgradeGeneration(from, partial, formatVersion);
	const upgraded = JSON.parse(await readFile(join(partial, path), "utf8"));
	expect(upgraded.subscriptions).toEqual([
		{
			...row,
			routing: {
				...row.routing,
				profileName: [follow],
				profileAvatar: [follow],
				profileBio: [follow],
				fanClubName: [follow],
				liveTitle: [follow],
				liveArea: [follow],
				liveCover: [follow],
			},
		},
		bad,
	]);
	expect(await readFile(join(from, path), "utf8")).toBe(raw);
});

it("升级格式 2 时保留聚合与隔离订阅并补齐默认 roastSchedule，拒绝已含 roastSchedule 的格式 2 聚合", async () => {
	const from = await placeGeneration(1, { formatVersion: 2 });
	const config = join(from, "config");
	await mkdir(config, { recursive: true });
	const group = {
		id: "00000000-0000-4000-8000-000000000010",
		name: "楚河",
		avatarSubscriptionId: "00000000-0000-4000-8000-000000000011",
		enabled: true,
		tagIds: [],
		overrides: {},
	};
	const rawSub = { notes: "保留" };
	const rawV2 = JSON.stringify({
		tags: [],
		groups: [group],
		subscriptions: [rawSub, null],
	});
	await writeFile(join(config, "subscriptions.json"), rawV2);

	const options = { hostRoot, formatVersion: 3, migrationRevision: 7, zeroGenerationExists: true };
	const selection = await selectGeneration(options);
	expect(selection).toMatchObject({
		kind: "create",
		seq: 2,
		upgradeFrom: { seq: 1, fromFormatVersion: 2 },
	});
	if (selection.kind !== "create" || !selection.upgradeFrom) throw new Error("未选中升级");
	const source = selection.upgradeFrom;
	await createGeneration(selection, {
		...options,
		createdBy: "test",
		fill: (dir) => upgradeGeneration(source.dir, dir, source.fromFormatVersion),
	});

	const upgraded = JSON.parse(
		await readFile(join(generations, "2", "config", "subscriptions.json"), "utf8"),
	);
	expect(upgraded.groups).toHaveLength(1);
	expect(upgraded.groups[0]).toMatchObject({
		...group,
		roastSchedule: { enabled: false, cron: "0 9 * * 1", days: 7, targets: [] },
	});
	expect(upgraded.subscriptions).toEqual([rawSub, null]);
	expect(await readFile(join(config, "subscriptions.json"), "utf8")).toBe(rawV2);

	// 已含 roastSchedule 的格式 2 聚合必须拒收
	const bad = await placeGeneration(3, { formatVersion: 2 });
	await mkdir(join(bad, "config"), { recursive: true });
	await writeFile(
		join(bad, "config", "subscriptions.json"),
		JSON.stringify({
			tags: [],
			groups: [{ ...group, roastSchedule: { enabled: true } }],
			subscriptions: [],
		}),
	);
	const badPartial = join(generations, "4.partial");
	await mkdir(badPartial, { recursive: true });
	await expect(upgradeGeneration(bad, badPartial, 2)).rejects.toThrow(/roastSchedule/);
});

it("formatVersion 3 同时支持从格式 1 连续升级到格式 3", async () => {
	const from = await placeGeneration(1, { formatVersion: 1 });
	await mkdir(join(from, "config"), { recursive: true });
	await writeFile(
		join(from, "config", "subscriptions.json"),
		JSON.stringify({
			tags: [],
			subscriptions: [{ notes: "旧", subscriptionGroupId: "bad" }],
		}),
	);
	const options = { hostRoot, formatVersion: 3, migrationRevision: 7, zeroGenerationExists: true };
	const selection = await selectGeneration(options);
	expect(selection).toMatchObject({
		kind: "create",
		seq: 2,
		upgradeFrom: { seq: 1, fromFormatVersion: 1 },
	});
	if (selection.kind !== "create" || !selection.upgradeFrom) throw new Error("未选中升级");
	const source = selection.upgradeFrom;
	await createGeneration(selection, {
		...options,
		createdBy: "test",
		fill: (dir) => upgradeGeneration(source.dir, dir, source.fromFormatVersion),
	});
	expect(
		JSON.parse(await readFile(join(generations, "2", "config", "subscriptions.json"), "utf8")),
	).toEqual({ tags: [], groups: [], subscriptions: [{ notes: "旧" }] });
});

describe("selectGeneration", () => {
	it.each([
		[
			"en",
			"Generation 1 uses data format version 1, which is older than this version’s 4. Migration between generations is not implemented.",
			"Generation 1 already exists and cannot be created again: ",
		],
		[
			"ja",
			"第1世代のデータ形式バージョンは1で、このバージョンの4より古くなっています。世代間の移行は未実装です。",
			"第1世代はすでに存在するため、再作成できません：",
		],
		[
			"zh-TW",
			"第 1 代的資料格式版本為 1，比目前版本的 4 舊，尚未實作資料代之間的遷移。",
			"第 1 代已存在，無法再次建立：",
		],
	] as const)(
		"%s explains unsupported format upgrades and occupied destinations without modifying the generation",
		async (locale, oldFormat, occupied) => {
			const selection = await select(false);
			if (selection.kind !== "create") throw new Error("expected create");
			const existing = await placeGeneration(1);
			const before = await readFile(join(existing, GENERATION_FILE), "utf8");
			i18n.set({ locale, voice: "plain" });
			await expect(
				selectGeneration({
					hostRoot,
					formatVersion: 4,
					migrationRevision: 7,
					zeroGenerationExists: false,
				}),
			).rejects.toThrow(oldFormat);
			let filled = false;
			await expect(
				createGeneration(selection, {
					formatVersion: 1,
					migrationRevision: 7,
					createdBy: "Original version",
					fill: async () => {
						filled = true;
					},
				}),
			).rejects.toThrow(`${occupied}${existing}`);
			expect(filled).toBe(false);
			expect(await readFile(join(existing, GENERATION_FILE), "utf8")).toBe(before);
			expect(await readdir(generations)).toEqual(["1"]);
			expect(await select(false)).toEqual({ kind: "use", seq: 1, dir: existing });
		},
	);
	it("一代都没有、也没有 0.x 的数据 → 开第 1 代,空的", async () => {
		expect(await select(false)).toEqual({
			kind: "create",
			seq: 1,
			dir: join(generations, "1"),
			partialDir: join(generations, "1.partial"),
			source: { kind: "empty" },
		});
	});

	it("一代都没有、宿主根上有 0.x 的数据 → 开第 1 代,从第 0 代迁", async () => {
		expect(await select(true)).toMatchObject({ kind: "create", seq: 1, source: { kind: "zero" } });
	});

	it("有合用的代 → 用序号最大的那一代", async () => {
		await placeGeneration(1);
		await placeGeneration(2);

		expect(await select(true)).toEqual({ kind: "use", seq: 2, dir: join(generations, "2") });
	});

	it("格式版本比我新的代不选(回退到旧版时)", async () => {
		await placeGeneration(1);
		await placeGeneration(2, { formatVersion: 2 });

		expect(await select(true)).toEqual({ kind: "use", seq: 1, dir: join(generations, "1") });
	});

	it("回退期间产生较高序号的旧格式代，再升级仍使用本格式最新完整代", async () => {
		await placeGeneration(1);
		await placeGeneration(2, { formatVersion: 2 });
		await placeGeneration(3, { formatVersion: 2 });
		await placeGeneration(4);
		await mkdir(join(generations, "5.partial"));
		expect(
			await selectGeneration({
				hostRoot,
				formatVersion: 2,
				migrationRevision: 7,
				zeroGenerationExists: true,
			}),
		).toEqual({ kind: "use", seq: 3, dir: join(generations, "3") });
		expect(await select(true)).toEqual({ kind: "use", seq: 4, dir: join(generations, "4") });
	});

	it("只有格式比我新的代 → 开新的一代,号接着往后排", async () => {
		await placeGeneration(1, { formatVersion: 2 });

		expect(await select(true)).toMatchObject({ kind: "create", seq: 2, source: { kind: "zero" } });
	});

	it("修订号对不上、它是从第 0 代迁来的 → 从第 0 代重迁,开下一个号,旧的原地不动", async () => {
		const old = await placeGeneration(1, { migrationRevision: 6 });

		expect(await select(true)).toMatchObject({ kind: "create", seq: 2, source: { kind: "zero" } });
		expect(existsSync(old)).toBe(true);
	});

	it("修订号对不上、它当初是空代 → 再开一代空的", async () => {
		await placeGeneration(1, { migrationRevision: 6, source: { kind: "empty" } });

		expect(await select(true)).toMatchObject({ kind: "create", seq: 2, source: { kind: "empty" } });
	});

	it("写到一半的 .partial 不算一代,它还在的时候号也不重用", async () => {
		await placeGeneration(1, { migrationRevision: 6 });
		await mkdir(join(generations, "2.partial"), { recursive: true });

		expect(await select(true)).toMatchObject({ kind: "create", seq: 3 });
	});

	it("没有 generation.json 或读不懂的目录不算一代,号也不重用", async () => {
		await mkdir(join(generations, "1"), { recursive: true });
		await mkdir(join(generations, "2"), { recursive: true });
		await writeFile(join(generations, "2", GENERATION_FILE), "{ not json");

		expect(await select(true)).toMatchObject({ kind: "create", seq: 3 });
	});

	it("generations/ 里别的名字不理", async () => {
		await placeGeneration(1);
		await mkdir(join(generations, "notes"), { recursive: true });
		await writeFile(join(generations, ".DS_Store"), "");

		expect(await select(true)).toEqual({ kind: "use", seq: 1, dir: join(generations, "1") });
	});
});

describe("selectGeneration — 主人要求开新代", () => {
	const selectWith = (pending: GenerationSource, zeroGenerationExists = true) =>
		selectGeneration({
			hostRoot,
			formatVersion: 1,
			migrationRevision: 7,
			zeroGenerationExists,
			pending,
		});

	it("要求开空代 → 开下一个号、空的,带上当前那一代(失败时退回它)", async () => {
		await placeGeneration(1);
		const current = await placeGeneration(2);

		expect(await selectWith({ kind: "empty" })).toEqual({
			kind: "create",
			seq: 3,
			dir: join(generations, "3"),
			partialDir: join(generations, "3.partial"),
			source: { kind: "empty" },
			current: { seq: 2, dir: current },
		});
	});

	it("要求从第 0 代迁 → 照要求开,当前那一代哪怕是空代、修订号也对得上", async () => {
		const current = await placeGeneration(1, { source: { kind: "empty" } });

		expect(await selectWith({ kind: "zero" })).toMatchObject({
			kind: "create",
			seq: 2,
			source: { kind: "zero" },
			current: { seq: 1, dir: current },
		});
	});

	it("要求从第 0 代迁、第 0 代已经不在了 → 当没要求,照常用当前那一代", async () => {
		await placeGeneration(1, { source: { kind: "empty" } });

		expect(await selectWith({ kind: "zero" }, false)).toEqual({
			kind: "use",
			seq: 1,
			dir: join(generations, "1"),
		});
	});

	it("一代都没有时也照要求开,没有可退回的", async () => {
		const selection = await selectWith({ kind: "empty" });

		expect(selection).toMatchObject({ kind: "create", seq: 1, source: { kind: "empty" } });
		expect(selection).not.toHaveProperty("current");
	});
});

describe("开代标记 generations/pending.json", () => {
	it("写下的要求取一次就没了:先取出来源,再取是 undefined", async () => {
		await placeGeneration(1);
		await writePendingGeneration(hostRoot, { kind: "zero" });

		expect(await takePendingGeneration(hostRoot)).toEqual({ kind: "zero" });
		expect(existsSync(join(generations, "pending.json"))).toBe(false);
		expect(await takePendingGeneration(hostRoot)).toBeUndefined();
	});

	it("标记里记下要求的时刻", async () => {
		await placeGeneration(1);
		await writePendingGeneration(hostRoot, { kind: "empty" });

		const raw = JSON.parse(await readFile(join(generations, "pending.json"), "utf8"));
		expect(raw.source).toEqual({ kind: "empty" });
		expect(Number.isNaN(Date.parse(raw.requestedAt))).toBe(false);
	});

	it("标记读不懂 → 当没要求,标记照样删掉(不然每次开机都撞上它)", async () => {
		await placeGeneration(1);
		await writeFile(join(generations, "pending.json"), "{ not json");

		expect(await takePendingGeneration(hostRoot)).toBeUndefined();
		expect(existsSync(join(generations, "pending.json"))).toBe(false);
	});

	it("标记不在 → undefined,连 generations/ 都还没有也一样", async () => {
		expect(await takePendingGeneration(hostRoot)).toBeUndefined();
	});

	it("标记不算一代,选代不理它", async () => {
		await placeGeneration(1);
		await writePendingGeneration(hostRoot, { kind: "empty" });

		expect(await select(true)).toEqual({ kind: "use", seq: 1, dir: join(generations, "1") });
	});
});

describe("createGeneration", () => {
	it("在 .partial 里搭好,写上 generation.json,再改名成正式的一代;搭的时候正式的还不存在", async () => {
		const selection = await select(true);
		if (selection.kind !== "create") throw new Error("expected create");
		let finalExistedDuringFill = true;

		await createGeneration(selection, {
			formatVersion: 1,
			migrationRevision: 7,
			createdBy: "1.0.0-dev",
			fill: async (partialDir) => {
				expect(partialDir).toBe(selection.partialDir);
				finalExistedDuringFill = existsSync(selection.dir);
				await writeFile(join(partialDir, "marker"), "x");
			},
		});

		expect(finalExistedDuringFill).toBe(false);
		expect(existsSync(selection.partialDir)).toBe(false);
		expect(await readFile(join(selection.dir, "marker"), "utf8")).toBe("x");
		const file = JSON.parse(
			await readFile(join(selection.dir, GENERATION_FILE), "utf8"),
		) as GenerationFile;
		expect(file).toMatchObject({
			formatVersion: 1,
			migrationRevision: 7,
			createdBy: "1.0.0-dev",
			source: { kind: "zero" },
		});
		expect(file.lastActiveAt).toBe(file.createdAt);
		expect(Number.isNaN(Date.parse(file.createdAt))).toBe(false);
		expect(await select(true)).toEqual({ kind: "use", seq: 1, dir: selection.dir });
	});

	it("搭的时候抛了 → 没有新的一代,.partial 也不留", async () => {
		const selection = await select(true);
		if (selection.kind !== "create") throw new Error("expected create");

		await expect(
			createGeneration(selection, {
				formatVersion: 1,
				migrationRevision: 7,
				createdBy: "1.0.0-dev",
				fill: async () => {
					throw new Error("disk full");
				},
			}),
		).rejects.toThrow("disk full");

		expect(await readdir(generations).catch(() => [])).toEqual([]);
	});
});

it("development revision 52/53 changes recreate from zero while repeated 53 reuses the generation", async () => {
	const old = await placeGeneration(1, { migrationRevision: 52 });
	const before = await readFile(join(old, GENERATION_FILE), "utf8");
	const pick = (migrationRevision: number) =>
		selectGeneration({ hostRoot, formatVersion: 1, migrationRevision, zeroGenerationExists: true });
	expect(await pick(53)).toMatchObject({ kind: "create", seq: 2, source: { kind: "zero" } });
	await placeGeneration(2, { migrationRevision: 53 });
	expect(await pick(53)).toMatchObject({ kind: "use", seq: 2 });
	expect(await pick(52)).toMatchObject({ kind: "create", seq: 3, source: { kind: "zero" } });
	await placeGeneration(3, { migrationRevision: 52 });
	expect(await pick(53)).toMatchObject({ kind: "create", seq: 4, source: { kind: "zero" } });
	expect(await readFile(join(old, GENERATION_FILE), "utf8")).toBe(before);
});
