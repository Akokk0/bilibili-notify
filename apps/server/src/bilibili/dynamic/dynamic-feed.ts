import { ok, type Result } from "@bilibili-notify/internal";
import { DateTime } from "luxon";
import type { Api } from "../api/index.js";
import type { DynamicCursor } from "./dynamic-progress";
import type { Dynamic } from "./types";

function normalizeUnixSeconds(raw: unknown): number | undefined {
	if (typeof raw !== "number" && typeof raw !== "string") return undefined;
	if (typeof raw === "string" && !/^\d+(?:\.\d+)?$/.test(raw.trim())) return undefined;
	const n = Number(raw);
	if (!Number.isFinite(n) || n <= 0) return undefined;
	if (n > 10_000_000_000) {
		const seconds = Math.floor(n / 1000);
		return seconds <= 10_000_000_000 ? seconds : undefined;
	}
	return Math.floor(n);
}

/**
 * B 站给的不带时区的发布时间文字(`pub_time`)是北京时间;按进程本地时区读会在海外机器上错位。这里的 `UTC+8` 是 B 站数据格式,不跟全局时区设置。
 */
function parsePubTimeFallback(raw: unknown, now: DateTime): number | undefined {
	if (typeof raw !== "string") return undefined;
	const text = raw.trim();
	if (!text) return undefined;
	if (text === "刚刚") return Math.floor(now.toSeconds());

	const relative = text.match(/^(\d+)(秒|分钟|小时)前$/);
	if (relative) {
		const amount = Number(relative[1]);
		if (!Number.isFinite(amount)) return undefined;
		const unit = relative[2] === "秒" ? "seconds" : relative[2] === "分钟" ? "minutes" : "hours";
		return Math.floor(now.minus({ [unit]: amount }).toSeconds());
	}

	const normalized = text
		.replace(/[年月]/g, "-")
		.replace(/日/g, "")
		.replace(/\//g, "-")
		.replace(/\s+/g, " ");
	const formats = ["yyyy-M-d H:mm:ss", "yyyy-M-d H:mm", "yyyy-M-d", "M-d H:mm:ss", "M-d H:mm"];
	for (const fmt of formats) {
		let dt = DateTime.fromFormat(normalized, fmt, { zone: "UTC+8" });
		if (!dt.isValid) continue;
		if (!fmt.startsWith("yyyy")) {
			dt = dt.set({ year: now.year });
			if (dt > now.plus({ days: 1 })) dt = dt.minus({ years: 1 });
		}
		return Math.floor(dt.toSeconds());
	}

	const yesterday = normalized.match(/^昨天\s*(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
	if (yesterday) {
		const hour = Number(yesterday[1]);
		const minute = Number(yesterday[2]);
		const second = Number(yesterday[3] ?? 0);
		const dt = now.minus({ days: 1 }).set({ hour, minute, second, millisecond: 0 });
		return dt.isValid ? Math.floor(dt.toSeconds()) : undefined;
	}

	return undefined;
}

export interface DynamicFeedEntry {
	item: Dynamic;
	postTime: number | undefined;
}

/**
 * 整批读完才交给生产端。每条动态只解析一次时间，翻页、判新和交出的时间完全一致。
 * 旧轮次在请求返回后立即退出，不再翻页，也不能修改读到的位置。
 */
export async function readDynamicFeed(
	api: Pick<Api, "fetchAllDynamic">,
	since: DynamicCursor,
	isCurrent: () => boolean,
): Promise<Result<{ entries: DynamicFeedEntry[] }> | undefined> {
	const entries: DynamicFeedEntry[] = [];
	const ids = new Set<string>();
	const offsets = new Set<string>();
	let offset: string | undefined;
	const now = DateTime.now().setZone("UTC+8");
	for (;;) {
		const result = await api.fetchAllDynamic(offset);
		if (!isCurrent()) return;
		if (!result.ok) return result;
		const page = result.data;
		let reachedBoundary = false;
		for (const item of page.items) {
			if (!item || ids.has(item.id_str)) continue;
			ids.add(item.id_str);
			const author = item.modules?.module_author;
			const postTime =
				author &&
				(normalizeUnixSeconds(author.pub_ts) ?? parsePubTimeFallback(author.pub_time, now));
			entries.push({ item, postTime });
			if (postTime !== undefined && !since.isUnread(postTime, item.id_str)) reachedBoundary = true;
		}
		if (!page.has_more || reachedBoundary) return ok({ entries });
		offset = page.offset;
		if (!offset || offsets.has(offset)) throw new Error("Dynamic feed cursor did not advance");
		offsets.add(offset);
	}
}
