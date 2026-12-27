import {
	type ExtensionContext,
	type ExtensionLiveDetails,
	type ExtensionLiveSignalReport,
	type ExtensionLiveStatusResult,
	fail,
	ok,
	type Result,
} from "@bilibili-notify/extension";
import { count, image, object, text } from "./media";
import type { DouyinSourceClient } from "./source";

export type LiveObservation = { kind: "offline" } | LiveRoom;

export interface LiveRoom {
	kind: "live";
	roomId: string;
	viewerId?: string;
	startedAt?: string;
	details: ExtensionLiveDetails;
}

export function sameRoom(first: LiveRoom, second: Pick<LiveRoom, "roomId" | "startedAt">): boolean {
	return (
		first.roomId === second.roomId &&
		(!first.startedAt || !second.startedAt || first.startedAt === second.startedAt)
	);
}

/** 直播间有些数字只给字符串，像「5万+」的展示值没有精确读数。 */
function exactCount(value: unknown): number | undefined {
	return count(typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value);
}

// 房间号可能超过 JS 的安全整数范围。长 ID 只接受原始十进制字符串。
function roomIdentifier(value: unknown): string | undefined {
	if (typeof value === "string" && /^[1-9]\d*$/.test(value)) return value;
	if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return String(value);
}

type RoomData = Record<string, unknown>;

function startTime(room: RoomData) {
	const raw = exactCount(room.start_time);
	if (!raw) return;
	const seconds = raw >= 1_000_000_000_000 ? Math.floor(raw / 1000) : raw;
	if (seconds <= 253402300799) return new Date(seconds * 1000).toISOString();
}

// 只认当前房间的观看条件。view_right 是当前观众的权限，普通房间也会返回 0。
function restrictedAccess(room: RoomData): boolean | undefined {
	const paid = object(room.paid_live_data);
	const type = exactCount(paid.paid_type);
	if (type === 1) return true;
	const privileges = paid.privilege_info_map;
	if (!privileges || typeof privileges !== "object" || Array.isArray(privileges)) return;
	if (exactCount(object(object(privileges)["101"]).paid_live_type) === 101) return true;
	// 字段缺失或出现不认识的档位时，保留本场上次确认的状态。
	if (
		type === 0 &&
		!Object.keys(privileges).length &&
		exactCount(object(room.basis).secret_room) === 0
	)
		return false;
}

function gameName(room: RoomData) {
	const game = object(object(room.game_data).game_tag_info);
	if (exactCount(game.is_game) !== 0) return text(game.game_tag_name);
}

function categoryOf(value: unknown) {
	const partitions = object(value);
	return (
		text(object(object(partitions.sub_partition).partition).title) ??
		text(object(partitions.partition).title)
	);
}

function onlineViewers(room: RoomData) {
	const view = object(room.room_view_stats);
	const visible =
		view.display_type === 1 && view.is_hidden === false
			? exactCount(view.display_value)
			: undefined;
	return (
		exactCount(room.user_count) ??
		exactCount(object(room.stats).user_count_str) ??
		exactCount(room.user_count_str) ??
		visible
	);
}

function cumulativeViewers(room: RoomData) {
	const stats = object(room.stats);
	// 网页会把数字填 0，另给「1万+」。只有纯数字展示值能还原精确人数。
	const raw = exactCount(stats.total_user);
	return raw || (text(stats.total_user_str) ? exactCount(stats.total_user_str) : raw);
}

function largest(values: (number | undefined)[]) {
	const exact = values.filter((value) => value !== undefined);
	return exact.length ? Math.max(...exact) : undefined;
}

// 抖音截图字段原名是 screenshot_sover，部分场次只有动态封面。
const frameFields = ["screenshot_sover", "screenshot_cover"];

function imageUrls(rooms: RoomData[], fields: string[]) {
	const urls = new Set<string>();
	for (const field of fields) {
		for (const room of rooms) {
			const list = object(room[field]).url_list;
			if (!Array.isArray(list)) continue;
			for (const url of list) {
				if (typeof url === "string" && url.startsWith("https://")) urls.add(url);
			}
		}
	}
	return [...urls];
}

async function cardSources(
	ctx: ExtensionContext,
	client: DouyinSourceClient,
	current: {
		room: RoomData;
		embedded: RoomData;
		roomId: string;
		authorId: unknown;
		partitions: unknown;
		previous?: LiveObservation;
	},
	signal: AbortSignal,
	deadline: number,
) {
	const { room, embedded, roomId, authorId, previous } = current;
	const sources = [room];
	let startedAt = startTime(room);
	// 主页和分享页可能还缓存着上一场。状态和连接身份始终以 web/enter 为准。
	function include(other: RoomData) {
		const start = startTime(other);
		const owner = object(other.owner);
		if (
			roomIdentifier(other.id_str ?? other.id) !== roomId ||
			(other.status != null && exactCount(other.status) !== 2) ||
			other.is_replay ||
			(owner.sec_uid && owner.sec_uid !== authorId) ||
			(startedAt && start && startedAt !== start)
		)
			return false;
		sources.push(other);
		startedAt ??= start;
		return true;
	}
	include(embedded);

	// 同一张截图的地址可能不变，每轮重新取，单轮内不重复尝试同一地址。
	const tried = new Set<string>();
	async function download(rooms: RoomData[], fields: string[]) {
		const urls = imageUrls(rooms, fields).filter((url) => !tried.has(url));
		const remaining = Math.min(1500, deadline - Date.now());
		if (!urls.length || signal.aborted || remaining <= 0) return;
		for (const url of urls) tried.add(url);
		const limit = new AbortController();
		const timer = ctx.setTimeout(() => limit.abort(), remaining);
		try {
			return await image(ctx, { url_list: urls }, AbortSignal.any([signal, limit.signal]));
		} finally {
			timer.dispose();
		}
	}

	const category = () =>
		sources.map(gameName).find(Boolean) ??
		categoryOf(current.partitions) ??
		sources.map((entry) => categoryOf(entry.partition_road_map)).find(Boolean);
	const isRestricted = restrictedAccess(room);
	// 观看限制已确认，或同场暂时缺少标记时，只用房间公开海报。
	const known =
		previous?.kind === "live" && sameRoom(previous, { roomId, startedAt })
			? previous.details.isRestricted
			: undefined;
	if (isRestricted ?? known) {
		const cover = await download(sources, ["cover"]);
		return { sources, cover, startedAt, category: category(), isRestricted };
	}
	let cover = await download(sources, frameFields);
	if ((!cover || !startedAt || !category()) && !signal.aborted && deadline - Date.now() >= 2000) {
		const preview = await client.roomPreview(roomId, signal);
		if (preview.ok) {
			const data = object(object(preview.data).data);
			const extra = object(data.room ?? data);
			if (exactCount(extra.status) === 2 && include(extra))
				cover ??= await download([extra], frameFields);
		}
	}
	cover ??= await download(sources, ["dynamic_cover", "dynamic_cover_low", "cover"]);
	return { sources, cover, startedAt, category: category(), isRestricted };
}

export async function observeLive(
	ctx: ExtensionContext,
	client: DouyinSourceClient,
	user: Record<string, unknown>,
	signal: AbortSignal,
	previous: LiveObservation | undefined,
	deadline = Number.POSITIVE_INFINITY,
): Promise<Result<{ observation: LiveObservation }>> {
	const unknown = (reason: string) => fail("unavailable", ctx.i18n.t(reason));
	const liveStatus = exactCount(user.live_status);
	if (liveStatus === 0) return ok({ observation: { kind: "offline" as const } });
	if (liveStatus !== 1) return unknown("error.live");
	let data = user.room_data;
	if (typeof data === "string") {
		try {
			data = JSON.parse(data);
		} catch {
			return unknown("error.liveReference");
		}
	}
	const embedded = object(data);
	const owner = object(embedded.owner);
	const webRid = roomIdentifier(owner.web_rid);
	const roomId = roomIdentifier(user.room_id_str) ?? roomIdentifier(embedded.id_str);
	if (!webRid || !roomId) return unknown("error.liveReference");
	if (owner.sec_uid && owner.sec_uid !== user.sec_uid) return unknown("error.liveMismatch");
	const result = await client.room(webRid, roomId, signal);
	if (!result.ok) return result;
	const payload = object(object(result.data).data);
	const viewer = object(payload.user);
	const rawViewerId = exactCount(viewer.id);
	const viewerId = text(viewer.id_str) ?? (rawViewerId ? String(rawViewerId) : undefined);
	const rooms = payload.data;
	if (!Array.isArray(rooms) || !rooms.length) return unknown("error.liveRoomMissing");
	const room = rooms.map(object).find((room) => roomIdentifier(room.id_str) === roomId);
	if (!room || (object(room.owner).sec_uid && object(room.owner).sec_uid !== user.sec_uid))
		return unknown("error.liveMismatch");
	const status = exactCount(room.status);
	if (status === 3 || status === 4) return ok({ observation: { kind: "offline" as const } });
	if (status !== 2) return unknown("error.liveRoomStatus");
	const { sources, cover, startedAt, category, isRestricted } = await cardSources(
		ctx,
		client,
		{
			room,
			embedded,
			roomId,
			authorId: user.sec_uid,
			partitions: payload.partition_road_map,
			previous,
		},
		signal,
		Math.min(deadline, Date.now() + 5000),
	);
	if (signal.aborted) return fail("indeterminate", ctx.i18n.t("error.stopped"));
	const title = sources.map((entry) => text(entry.title)).find(Boolean);
	const description = sources.map((entry) => text(entry.introduction)).find(Boolean);
	const currentViewers = sources.map(onlineViewers).find((value) => value !== undefined);
	const totalViewers = largest(sources.map(cumulativeViewers));
	const likes = largest(
		sources.flatMap((entry) => [
			exactCount(entry.like_count),
			exactCount(object(entry.stats).like_count),
		]),
	);
	const details: ExtensionLiveDetails = {
		...(isRestricted !== undefined && { isRestricted }),
		url: `https://live.douyin.com/${webRid}`,
		...(title && { title }),
		...(cover && { cover }),
		...(category && { category }),
		...(description && { description }),
		...(likes && { likes }),
		...(currentViewers !== undefined && { currentViewers }),
		...(totalViewers !== undefined && { totalViewers }),
	};
	return ok({
		observation: {
			kind: "live" as const,
			roomId,
			details,
			...(startedAt && { startedAt }),
			...(viewerId && /^[1-9]\d{0,19}$/.test(viewerId) && { viewerId }),
		},
	});
}

export function liveStatus(observation: LiveObservation): ExtensionLiveStatusResult {
	if (observation.kind === "offline") return ok({ kind: "offline" as const });
	const { roomId: _, viewerId: _viewer, ...status } = observation;
	return ok(status);
}

export function liveChanges(
	previous: LiveObservation | undefined,
	next: LiveObservation,
): ExtensionLiveSignalReport[] {
	if (!previous)
		return [
			next.kind === "offline"
				? { kind: "status", isLive: false, details: {} }
				: { kind: "status", isLive: true, startedAt: next.startedAt, details: next.details },
		];
	if (previous.kind === "live" && next.kind === "live" && sameRoom(previous, next)) {
		// 同场改为付费或恢复公开时，宿主还需要更新后续互动的过滤状态。
		const restricted = next.details.isRestricted;
		if (restricted === undefined || restricted === previous.details.isRestricted) return [];
		return [{ kind: "status", isLive: true, startedAt: next.startedAt, details: next.details }];
	}
	const changes: ExtensionLiveSignalReport[] = [];
	if (previous.kind === "live")
		changes.push({ kind: "end", startedAt: previous.startedAt, details: previous.details });
	if (next.kind === "live")
		changes.push({ kind: "start", startedAt: next.startedAt, details: next.details });
	return changes;
}
