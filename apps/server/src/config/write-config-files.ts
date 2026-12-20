import { readFile, rm, stat } from "node:fs/promises";
import { atomicWriteFile, atomicWriteJson } from "@bilibili-notify/storage";

/** 一个文件落盘前的样子(字节与权限),写失败时按它原样推回去。 */
interface FileSnapshot {
	bytes: Buffer;
	mode: number;
}

/** 记下文件此刻的字节与权限;文件不在回 `undefined`(推回去 = 删掉)。其余读盘错误原样抛。 */
async function snapshotFile(path: string): Promise<FileSnapshot | undefined> {
	try {
		const [bytes, info] = await Promise.all([readFile(path), stat(path)]);
		return { bytes, mode: info.mode & 0o777 };
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw err;
	}
}

/** 把 {@link snapshotFile} 记下的样子原样写回去;当时不存在就删掉。 */
async function restoreFile(path: string, before: FileSnapshot | undefined): Promise<void> {
	if (before === undefined) await rm(path, { force: true });
	else await atomicWriteFile(path, before.bytes, { mode: before.mode });
}

/**
 * 调用方持有所涉及的分区锁。保留已有文件的字节与权限，后续写失败时逆序恢复。
 * 最后一步自行保证原子性（如带密钥的核心设置）。单文件写无需额外读盘。
 */
export async function writeConfigFiles(
	writes: readonly [path: string, value: unknown][],
	finish?: () => Promise<void>,
): Promise<void> {
	const written: Array<{ path: string; before: FileSnapshot | undefined }> = [];
	try {
		for (const [path, value] of writes) {
			// rename 后的目录同步也可能失败，因此连正在写的文件一起保留。
			if (finish || writes.length > 1) written.push({ path, before: await snapshotFile(path) });
			await atomicWriteJson(path, value);
		}
		await finish?.();
	} catch (error) {
		const failures: unknown[] = [];
		for (const { path, before } of written.reverse()) {
			try {
				await restoreFile(path, before);
			} catch (rollbackError) {
				failures.push(rollbackError);
			}
		}
		if (failures.length)
			throw new AggregateError([error, ...failures], "Config rollback failed", { cause: error });
		throw error;
	}
}
