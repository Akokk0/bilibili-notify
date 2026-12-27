import {
	type Disposable,
	fail,
	type Identity,
	type ImageRef,
	type LiveDetails,
	type LiveRoomProfile,
	type LiveStatusResult,
	ok,
	type PreviewReport,
	type Result,
	type ServiceContext,
	type SourceAuth,
	type SourceContext,
	type BuiltinSourceSubscriptionView,
} from "@bilibili-notify/internal";
import { LOOKUP_TIMEOUT_MS } from "../../../integrations/lookup-timeout.js";
import { errorMessageOf } from "../../../util/error-message.js";
import type { Api } from "../../api/index.js";
import { RiskControlError } from "../../api/risk-control.js";
import { waitForResponse } from "../../api/wait-for-response.js";
import { liveResponseFailure } from "../../error-codes.js";
import { logText, t } from "../../i18n.js";
import { fetchRef, imageRevisionOf } from "../../images.js";
import { isLoginLost, watchLoginEdges } from "../../login-edges.js";
import { PROBLEM_TEXTS } from "../../problem-texts.js";
import { liveDetailsFromRoomInfo, liveTimeToIso } from "../live-card-input.js";
import type { RoomIds } from "../room-ids.js";
import { type LiveProblems, RoomContext } from "./room-context.js";
import { fetchRoomCover } from "./room-helpers.js";
import { RoomSessionCoordinator } from "./room-session-coordinator.js";

const LIVE_STATUS_UNAVAILABLE = "live_status_unavailable";

export class BiliLiveRooms implements Disposable {
	private roomContext: RoomContext | undefined;
	private listener: RoomSessionCoordinator | undefined;
	private sourceCtx: SourceContext | undefined;
	private readonly handles: Disposable[] = [];
	// 仅在监听固定封面期间复用图库引用。关掉或停来源后，图库不再保证保留这张图。
	private readonly covers = new Map<
		string,
		{
			revision: string;
			result: Promise<ImageRef | undefined>;
			controller: AbortController;
			readers: number;
		}
	>();

	constructor(
		private readonly opts: {
			api: Api;
			auth: Pick<SourceAuth, "state" | "onChange">;
			liveContext: ServiceContext;
			roomIds: RoomIds;
			rememberFanClubName(externalId: string, name: string): void;
			problems: LiveProblems;
			rememberSuperchatAvatar?(viewerId: string, url: string): void;
		},
	) {}

	start(ctx: SourceContext, subscriptions: readonly BuiltinSourceSubscriptionView[]): void {
		if (this.listener) throw new Error("bilibili live rooms are already started");
		this.sourceCtx = ctx;
		ctx.logger.info(logText("log.bilibili.live.started"));
		this.roomContext = new RoomContext({
			api: this.opts.api,
			liveContext: this.opts.liveContext,
			source: ctx,
			problems: this.opts.problems,
			roomIds: this.opts.roomIds,
			rememberFanClubName: this.opts.rememberFanClubName,
			rememberSuperchatAvatar: this.opts.rememberSuperchatAvatar ?? (() => {}),
		});
		this.listener = new RoomSessionCoordinator(this.roomContext);
		this.syncSessions(subscriptions);
		this.handles.push(
			ctx.onSubscriptionsChanged(() => {
				this.syncSessions(this.sourceCtx?.subscriptions() ?? []);
			}),
		);
		this.handles.push(
			watchLoginEdges(this.opts.auth, {
				onLost: () => {
					ctx.logger.warn(logText("log.bilibili.live.authLost"));
					this.listener?.teardown();
				},
				onRestored: () => {
					ctx.logger.info(logText("log.bilibili.live.authRestored"));
					// 恢复 = 整批重建:先静默清掉旧会话(连同压着的停止监听问题),再按当前名单重开。
					this.listener?.teardown();
					this.syncSessions(this.sourceCtx?.subscriptions() ?? []);
				},
			}),
		);
	}

	/**
	 * 登录可用才起会话。开机就是 `expired` / `logged-out`、或者掉线期间改订阅,都等恢复时整批重建 ——
	 * 不在未登录时起一堆注定死掉、又留在 `active` 里被增量 `sync` 过滤掉的会话。
	 */
	private syncSessions(subscriptions: readonly BuiltinSourceSubscriptionView[]): void {
		const watched = new Set(
			subscriptions.filter((view) => view.features.has("liveCover")).map((view) => view.externalId),
		);
		for (const id of this.covers.keys()) if (!watched.has(id)) this.dropCover(id);
		if (isLoginLost(this.opts.auth.state().status)) return;
		void this.listener?.sync(subscriptions);
	}

	stop(): void {
		for (const handle of this.handles.splice(0)) handle.dispose();
		for (const id of this.covers.keys()) this.dropCover(id);
		this.listener?.dispose();
		this.listener = undefined;
		this.roomContext?.dispose();
		this.roomContext = undefined;
		this.sourceCtx = undefined;
	}

	dispose(): void {
		this.stop();
	}

	private dropCover(externalId: string): void {
		this.covers.get(externalId)?.controller.abort();
		this.covers.delete(externalId);
	}

	private async fixedCover(
		ctx: SourceContext,
		externalId: string,
		url: string,
		signal: AbortSignal,
	): Promise<LiveRoomProfile> {
		const revision = imageRevisionOf(url);
		if (
			!revision ||
			!ctx
				.subscriptions()
				.some((view) => view.externalId === externalId && view.features.has("liveCover"))
		)
			return {};
		let entry = this.covers.get(externalId);
		if (entry?.revision !== revision) {
			this.dropCover(externalId);
			const controller = new AbortController();
			const result = fetchRef(url, {
				images: {
					fetchImage: (path, options) =>
						ctx.fetchImage(path, { ...options, signal: controller.signal }),
				},
				logger: ctx.logger,
			});
			entry = { revision, result, controller, readers: 0 };
			this.covers.set(externalId, entry);
		}
		// 遗留重复订阅可能共用同一次下载。只在最后一个等待者放弃时中止。
		entry.readers++;
		const ref = await waitForResponse(entry.result, signal);
		entry.readers--;
		if (entry !== this.covers.get(externalId)) return {};
		if (!ref && entry.readers === 0) this.dropCover(externalId);
		return { coverRevision: revision, ...(ref && { cover: { ref } }) };
	}

	async refreshRoomProfile(
		externalId: string,
		signal: AbortSignal,
		caller: AbortSignal = signal,
	): Promise<Result> {
		const ctx = this.sourceCtx;
		const listener = this.listener;
		const expired = () => fail("indeterminate", "room profile request expired");
		if (!ctx || !listener || signal.aborted) return expired();
		const resolved = await this.opts.roomIds.resolve(externalId, signal);
		if (signal.aborted || listener !== this.listener) return expired();
		if (!resolved.ok) return resolved;
		const session = listener.sessionFor(externalId);
		const before = session?.roomRevision;
		let response: Awaited<ReturnType<Api["fetchLiveRoomInfo"]>>;
		try {
			response = await this.opts.api.fetchLiveRoomInfo(resolved.roomId, signal);
		} catch (error) {
			if (signal.aborted || listener !== this.listener) return expired();
			if (error instanceof RiskControlError) return error.toFailure();
			ctx.logger.warn(logText("log.bilibili.live.roomInfoThrew"), { externalId, error });
			return fail("unavailable", errorMessageOf(error));
		}
		if (signal.aborted || listener !== this.listener) return expired();
		if (response.code !== 0) return liveResponseFailure(response);
		if (session !== listener.sessionFor(externalId)) return expired();
		const data = response.data;
		if (!data) return fail("unavailable", t("bilibili.response.malformed"));
		const url = typeof data.user_cover === "string" ? data.user_cover.trim() : "";
		const cover = await this.fixedCover(ctx, externalId, url, signal);
		// 房间已读到。只耗尽附加查询的时间时仍交已有资料，整次刷新被取消才丢弃。
		if (caller.aborted || listener !== this.listener || session !== listener.sessionFor(externalId))
			return expired();
		// 在读取期间收到 ROOM_CHANGE 时，只舍弃被新消息覆盖的字段。
		const after = session?.roomRevision;
		const title =
			typeof data.title === "string" && before?.title === after?.title
				? data.title.trim()
				: undefined;
		const category =
			typeof data.area_name === "string" && before?.category === after?.category
				? data.area_name.trim()
				: undefined;
		ctx.reportLive(externalId, {
			kind: "room",
			details: {
				...(title && { title }),
				...(category && { category }),
				...cover,
			},
		});
		return ok();
	}

	async fetchLiveStatus(identity: Identity, signal: AbortSignal): Promise<LiveStatusResult> {
		if (signal.aborted || !this.sourceCtx) {
			return fail("unavailable", "bilibili live rooms are not running");
		}
		const accessDeadline = Date.now() + LOOKUP_TIMEOUT_MS;
		const externalId = identity.externalId;
		const listener = this.listener;
		const session = listener?.sessionFor(externalId);
		const endMarker = session?.endMarker;
		const recordStatus = session?.captureStatusRecorder();
		// 启动核对可能早于弹幕连接。即使发起时还没有会话，也要检查后来收到的下播帧。
		const expired = () => {
			const current = this.listener?.sessionFor(externalId);
			return (
				signal.aborted ||
				listener !== this.listener ||
				(session && current !== session) ||
				current?.endMarker !== endMarker
			);
		};
		const resolved = await this.opts.roomIds.resolve(externalId);
		if (!resolved.ok) {
			return resolved;
		}
		const roomId = resolved.roomId;
		try {
			const response = await this.opts.api.fetchLiveRoomInfo(roomId);
			if (expired()) return fail("indeterminate", "live status request expired");
			const data = response.data;
			if (!data) {
				this.reportStatusUnavailable(externalId, roomId);
				return fail("unavailable", "live room info is unavailable");
			}
			const status = Number(data.live_status);
			if (status !== 1 && status !== 0 && status !== 2) {
				this.reportStatusUnavailable(externalId, roomId);
				return fail("unavailable", `unknown live status ${String(data.live_status)}`);
			}
			this.opts.problems.resolveFailure({ externalId, code: LIVE_STATUS_UNAVAILABLE });
			if (status !== 1) {
				recordStatus?.(false);
				const offline: LiveStatusResult = ok<{ kind: "offline" }>({ kind: "offline" });
				return offline;
			}
			const startedAt = liveTimeToIso(data.live_time);
			const access = this.listener?.accessFor(externalId);
			const details = await this.details(
				data,
				externalId,
				startedAt,
				access?.(roomId, startedAt, signal, accessDeadline),
			);
			if (expired()) return fail("indeterminate", "live status request expired");
			recordStatus?.(true, startedAt);
			const live: LiveStatusResult = ok<{
				kind: "live";
				startedAt?: string;
				details: LiveDetails;
			}>({
				kind: "live",
				...(startedAt === undefined ? {} : { startedAt }),
				details,
			});
			return live;
		} catch (error) {
			if (expired()) return fail("indeterminate", "live status request expired");
			this.sourceCtx.logger.warn(logText("log.bilibili.live.statusThrew"), { roomId, error });
			this.reportStatusUnavailable(externalId, roomId);
			return fail("unavailable", "live status is unavailable");
		}
	}

	/**
	 * 卡片页预览要的直播详情(`Source.fetchPreview` 的直播那一支):与 {@link fetchLiveStatus} 同一份翻译,但在不在播
	 * 都给(卡上照「正在直播」画),也不报问题、不记在播状态 —— 预览没有副作用。失败的原话会显示在面板上。
	 */
	async fetchPreview(identity: Identity, signal: AbortSignal): Promise<Result<PreviewReport>> {
		if (signal.aborted || !this.sourceCtx) {
			return fail("unavailable", t("bilibili.preview.notRunning"));
		}
		const resolved = await this.opts.roomIds.resolve(identity.externalId);
		if (!resolved.ok) {
			return resolved.code === "not_found"
				? fail("not_found", t("bilibili.preview.noLiveRoom"))
				: resolved;
		}
		try {
			const response = await this.opts.api.fetchLiveRoomInfo(resolved.roomId);
			if (signal.aborted) return fail("indeterminate", "live preview request was aborted");
			if (response.code !== 0) return liveResponseFailure(response);
			const data = response.data;
			if (!data) return fail("unavailable", t("bilibili.preview.roomInfoMissing"));
			const startedAt = liveTimeToIso(data.live_time);
			// 预览不参与推送判定，不额外请求房间权限。
			const details = await this.details(data, identity.externalId, startedAt);
			return ok<PreviewReport>({
				kind: "live",
				...(startedAt === undefined ? {} : { startedAt }),
				details,
			});
		} catch (error) {
			return fail("unavailable", errorMessageOf(error));
		}
	}

	private reportStatusUnavailable(externalId: string, roomId: string): void {
		this.opts.problems.reportFailure({
			externalId,
			code: LIVE_STATUS_UNAVAILABLE,
			message: () => PROBLEM_TEXTS.liveStatusUnavailable.text(roomId),
			notify: PROBLEM_TEXTS.liveStatusUnavailable.notify,
			lasting: false,
		});
	}

	private async details(
		data: Record<string, unknown>,
		externalId: string,
		startedAt: string | undefined,
		restriction?: Promise<boolean | undefined>,
	): Promise<LiveDetails> {
		const [coverRef, isRestricted] = await Promise.all([
			fetchRoomCover(this.sourceCtx, data, "streaming"),
			restriction,
		]);
		return liveDetailsFromRoomInfo(data, {
			...(coverRef === undefined ? {} : { coverRef }),
			...(isRestricted === undefined ? {} : { isRestricted }),
			totalViewers:
				Number(data.live_status) === 1
					? this.listener?.sessionFor(externalId)?.watchedAt(startedAt)
					: undefined,
			status: "streaming",
		});
	}
}
