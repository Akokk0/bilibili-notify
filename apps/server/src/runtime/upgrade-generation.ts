import { constants } from "node:fs";
import { cp, lstat, readFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { SubscriptionTagListSchema } from "@bilibili-notify/internal";
import { atomicWriteJson } from "@bilibili-notify/storage";
import { z } from "zod";
import { t } from "../i18n/index.js";
import { GENERATION_FILE } from "./generations.js";
import { dataPath } from "./roots.js";

// 只校验信封与标签。保留原始行，防止升级时丢掉配置仓隔离的订阅或写入默认值。
const formatOne = z.looseObject({
	tags: SubscriptionTagListSchema,
	subscriptions: z.array(z.unknown()),
	groups: z.never().optional(),
});

/** 0.x 冻结迁移的产物也先到格式 1，再与已安装的 alpha 走同一条转换路径。 */
export async function upgradeSubscriptionFile(partialDir: string): Promise<void> {
	const path = dataPath(partialDir, "config", "subscriptions.json");
	const raw = await readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return undefined;
		throw error;
	});
	if (raw === undefined) return;
	const data: unknown = JSON.parse(raw);
	const file = formatOne.parse(data);
	// 旧版没有归属。不能把之前保留的同名扩展字段当成聚合引用。
	for (const row of file.subscriptions) {
		if (row && typeof row === "object" && "groupId" in row) delete row.groupId;
	}
	await atomicWriteJson(path, { ...file, groups: [] });
}

/** 在 createGeneration 的暂存目录内构建，复制或转换失败时不发布新代。 */
export async function upgradeGeneration(from: string, partialDir: string): Promise<void> {
	const extensions = dataPath(from, "extensions") + sep;
	await cp(from, partialDir, {
		// 支持写时复制的卷上避免为历史和图库多分配一份磁盘空间。
		mode: constants.COPYFILE_FICLONE,
		preserveTimestamps: true,
		recursive: true,
		verbatimSymlinks: true,
		filter: async (path) => {
			if (path === join(from, GENERATION_FILE)) return false;
			// 保留手动挂载的拓展。可写数据不能跟着链接写回旧代。
			if (!path.startsWith(extensions) && (await lstat(path)).isSymbolicLink())
				throw new Error(t("generations.linkedData", { path: relative(from, path) }));
			return true;
		},
	});
	await upgradeSubscriptionFile(partialDir);
}
