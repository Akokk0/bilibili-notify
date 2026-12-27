import {
	type ExtensionContext,
	type ExtensionLiveDetails,
	type ExtensionLiveSignalReport,
	type ExtensionLiveStatusResult,
	fail,
	type ImageRef,
	ok,
	type Result,
} from "@bilibili-notify/extension";
import { count, decimal, type HuyaClient, record } from "./client";
import type { HuyaRoom } from "./creators";
import { type createImageReader, imageDeadline } from "./images";
import { posterUrl, roomPoster, web } from "./pages";

export type Observation =
	| { kind: "offline" }
	| {
			kind: "live";
			sessionId?: string;
			lastMetrics?: RoomMetrics;
			startCover?: ImageRef;
			startedAt?: string;
			details: ExtensionLiveDetails;
	  };

type LiveObservation = Extract<Observation, { kind: "live" }>;
export type RoomMetrics = Pick<ExtensionLiveDetails, "heatScore" | "vipViewers">;
export type ReadSession = (
	live: LiveObservation,
) => (RoomMetrics & { isRestricted?: boolean }) | undefined;
export function sameSession(previous: LiveObservation, current: LiveObservation): boolean {
	if (previous.sessionId && current.sessionId) return previous.sessionId === current.sessionId;
	return !previous.startedAt || !current.startedAt || previous.startedAt === current.startedAt;
}

function roomRestriction(isRoomPay: unknown, isSecret: unknown): boolean | undefined {
	const flags = [isRoomPay, isSecret];
	if (flags.some((flag) => flag === true || flag === 1 || flag === "1" || flag === "true"))
		return true;
	if (flags.every((flag) => flag === false || flag === 0 || flag === "0" || flag === "false"))
		return false;
}

export async function observe(
	ctx: ExtensionContext,
	room: HuyaRoom,
	signal: AbortSignal,
	readImage: ReturnType<typeof createImageReader>,
	client: HuyaClient,
	started: number,
	previous?: Observation,
	readSession?: ReadSession,
): Promise<Result<{ observation: Observation }>> {
	const { data } = room,
		live = record(data.liveData);
	const { liveStatus, realLiveStatus } = data;
	const isRestricted = roomRestriction(data.isRoomPay, live.isSecret);
	if (isRestricted && (liveStatus !== "ON" || realLiveStatus !== "ON"))
		return fail("unavailable", ctx.i18n.t("live.restricted"));
	if (liveStatus === realLiveStatus) {
		if (liveStatus === "OFF" || liveStatus === "REPLAY")
			return ok({ observation: { kind: "offline" as const } });
		if (liveStatus === "ON") {
			const seconds = Number(decimal(live.startTime));
			const startedAt =
				seconds <= 253402300799 ? new Date(seconds * 1000).toISOString() : undefined;
			const details: ExtensionLiveDetails = { url: `${web}/${room.number}` };
			if (isRestricted !== undefined) details.isRestricted = isRestricted;
			const observation: LiveObservation = {
				kind: "live",
				sessionId: decimal(live.liveId),
				startedAt,
				details,
			};
			const cached = readSession?.(observation);
			const needsStats = previous?.kind !== "live" || !sameSession(previous, observation);
			// 同场已确认受限时，缺少标志也不请求直播画面或额外资料。
			const restricted = isRestricted ?? cached?.isRestricted;
			async function startCover() {
				if (!previous || !needsStats || posterUrl(live.screenshot)) return;
				const deadline = started + 12000;
				const remaining = deadline - Date.now();
				if (remaining <= 0) return;
				const limit = new AbortController();
				const timer = ctx.setTimeout(() => limit.abort(), remaining);
				const scoped = AbortSignal.any([signal, limit.signal]);
				try {
					const url = await roomPoster(client, room.number, scoped);
					return url ? await readImage(url, scoped, deadline) : undefined;
				} catch {
					// 静态封面可选，取图失败仍交付已取得的房间画面。
					return undefined;
				} finally {
					timer.dispose();
				}
			}
			const [cover, vipViewers, poster] = await Promise.all([
				restricted ? undefined : readImage(live.screenshot, signal, imageDeadline(started)),
				cached?.vipViewers ??
					(needsStats && !restricted
						? client.vipViewers(room.uid, signal, started + 12000)
						: undefined),
				restricted ? undefined : startCover(),
			]);
			if (signal.aborted) return fail("indeterminate", ctx.i18n.t("request.cancelled"));
			const heatScore = cached?.heatScore ?? count(live.totalCount);
			if (heatScore !== undefined) details.heatScore = heatScore;
			if (vipViewers !== undefined) details.vipViewers = vipViewers;
			if (typeof live.introduction === "string" && live.introduction.trim())
				details.title = live.introduction;
			if (typeof live.gameFullName === "string" && live.gameFullName.trim())
				details.category = live.gameFullName;
			if (cover) details.cover = cover;
			if (poster) observation.startCover = poster;
			return ok({ observation });
		}
	}
	return fail("unavailable", ctx.i18n.t("live.unknown"));
}

export function liveStatus(value: Observation): ExtensionLiveStatusResult {
	if (value.kind === "offline") return ok({ kind: "offline" as const });
	return ok({
		kind: "live" as const,
		...(value.startedAt && { startedAt: value.startedAt }),
		details: value.details,
	});
}

function status(value: Observation): ExtensionLiveSignalReport {
	return value.kind === "offline"
		? { kind: "status", isLive: false, details: {} }
		: { kind: "status", isLive: true, startedAt: value.startedAt, details: value.details };
}

export function endReport(previous: LiveObservation) {
	return {
		kind: "end" as const,
		startedAt: previous.startedAt,
		details: { ...previous.lastMetrics, ...previous.details },
	};
}

export function transition(
	previous: Observation | undefined,
	current: Observation,
): { latest: Observation; reports: ExtensionLiveSignalReport[] } {
	if (!previous) return { latest: current, reports: [status(current)] };
	if (current.kind === "live" && previous.kind === "live" && sameSession(previous, current)) {
		const { heatScore: _heat, vipViewers: _vips, ...prior } = previous.details;
		const lastMetrics = { ...previous.lastMetrics };
		for (const key of ["heatScore", "vipViewers"] as const) {
			const value = current.details[key] ?? previous.details[key];
			if (value !== undefined) lastMetrics[key] = value;
		}
		const latest: Observation = {
			lastMetrics,
			kind: "live",
			sessionId: current.sessionId ?? previous.sessionId,
			startedAt: current.startedAt ?? previous.startedAt,
			details: { ...prior, ...current.details },
		};
		const changed =
			latest.startedAt !== previous.startedAt ||
			(["title", "category", "url", "cover", "isRestricted"] as const).some(
				(key) => latest.details[key] !== previous.details[key],
			);
		return { latest, reports: changed ? [status(latest)] : [] };
	}
	const reports: ExtensionLiveSignalReport[] = [];
	if (previous.kind === "live") reports.push(endReport(previous));
	if (current.kind === "live")
		reports.push({
			kind: "start",
			startedAt: current.startedAt,
			details: current.startCover
				? { ...current.details, cover: current.startCover }
				: current.details,
		});
	return { latest: current, reports };
}
