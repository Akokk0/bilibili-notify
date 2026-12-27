import { lstat, readFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { DEFAULT_ROAST_SCHEDULE, SubscriptionTagListSchema } from "@bilibili-notify/internal";
import { atomicWriteJson, copyDirectoryToStaging } from "@bilibili-notify/storage";
import { z } from "zod";
import { t } from "../i18n/index.js";
import { upgradeChangeRouting } from "../migration/change-routing.js";
import { GENERATION_FILE } from "./generations.js";
import { dataPath } from "./roots.js";

// 信封与标签必须合法。订阅逐行迁移，保留配置仓隔离的原始行。
const formatOne = z.looseObject({
	tags: SubscriptionTagListSchema,
	subscriptions: z.array(z.unknown()),
	groups: z.never().optional(),
});

const formatTwo = z.looseObject({
	tags: SubscriptionTagListSchema,
	subscriptions: z.array(z.unknown()),
	groups: z.array(z.record(z.string(), z.unknown())),
});

/** 0.x 冻结迁移的产物先到格式 1，再经 1 → 2 → 3 走同一条转换路径。 */
export async function upgradeSubscriptionFile(
	partialDir: string,
	fromFormatVersion = 1,
): Promise<void> {
	const path = dataPath(partialDir, "config", "subscriptions.json");
	const raw = await readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return undefined;
		throw error;
	});
	if (raw === undefined) return;
	const file = upgradeGroups(JSON.parse(raw), fromFormatVersion);
	await atomicWriteJson(path, {
		...file,
		subscriptions: file.subscriptions.map(upgradeChangeRouting),
	});
}

function upgradeGroups(data: unknown, fromFormatVersion: number) {
	if (fromFormatVersion === 1) {
		const file = formatOne.parse(data);
		// 旧版没有归属。不能把之前保留的同名扩展字段当成聚合引用。
		for (const row of file.subscriptions) {
			if (row && typeof row === "object" && "subscriptionGroupId" in row)
				delete row.subscriptionGroupId;
		}
		return { ...file, groups: [] };
	}
	if (fromFormatVersion === 2) {
		const file = formatTwo.parse(data);
		const groups = file.groups.map((group) => {
			if ("roastSchedule" in group) {
				throw new Error("Format 2 subscription group must not contain roastSchedule");
			}
			return { ...group, roastSchedule: structuredClone(DEFAULT_ROAST_SCHEDULE) };
		});
		return { ...file, groups };
	}
	throw new Error(`Unsupported subscription format upgrade from version ${fromFormatVersion}`);
}

/** 在 createGeneration 的暂存目录内构建，复制或转换失败时不发布新代。 */
export async function upgradeGeneration(
	from: string,
	partialDir: string,
	fromFormatVersion = 1,
): Promise<void> {
	const extensions = dataPath(from, "extensions") + sep;
	await copyDirectoryToStaging(from, partialDir, async (path) => {
		if (path === join(from, GENERATION_FILE)) return false;
		// 保留手动挂载的拓展。可写数据不能跟着链接写回旧代。
		if (!path.startsWith(extensions) && (await lstat(path)).isSymbolicLink())
			throw new Error(t("generations.linkedData", { path: relative(from, path) }));
		return true;
	});
	await upgradeSubscriptionFile(partialDir, fromFormatVersion);
}
