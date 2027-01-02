import {
	type Disposable,
	type Failure,
	fail,
	type Identity,
	type Json,
	type KeyValueStore,
	type Logger,
	ok,
	type Result,
	type SourceContext,
	type SourceProfileReport,
	type SourceSubscriptionView,
	LIVE_CHANGE_KEYS,
} from "@bilibili-notify/internal";
import { LOOKUP_TIMEOUT_MS } from "../integrations/lookup-timeout.js";
import { errorMessageOf } from "../util/error-message.js";
import type { Api } from "./api/index.js";
import { RiskControlError } from "./api/risk-control.js";
import { waitForResponse } from "./api/wait-for-response.js";
import { liveResponseFailure } from "./error-codes.js";
import { logText, t } from "./i18n.js";
import { imageRevisionOf, type ProfileAvatarFields, syncProfileAvatar } from "./images.js";
import type { RoomIds } from "./live/room-ids.js";
import { PROBLEM_TEXTS } from "./problem-texts.js";

/**
 * B 站来源的 `fetchProfile`(`docs/1.0/subscription-sources.md`):核心按资料刷新 cron 一条一条地问,按 id 取人
 * (女仆查没订阅的人)也是它。WBI 空间资料提供名字、头像地址和签名，粉丝数另查关系统计,
 * 粉丝牌按 UID 查主播资料，标题、分区和封面共用一次房间查询。两者都按需请求，未开播时也能取到。
 *
 * - **整轮刹车归来源**:撞上 `rate_limited` 就进 B 站风控层(路名 `profile`,只进表不私聊,3b-18 的口径),
 *   之后 {@link RISK_BACKOFF_MS} 里每一条都直接回同一个失败、不出网,核心那头不用懂 B 站的风控;
 * - **出网间隔**留在这里({@link REQUEST_INTERVAL_MS}):核心串行地一条接一条问,B 站不喜欢贴着发;
 * - **头像**先抓进图库再交引用。B 站这头在自己的 `ctx.state` 里每人记一个 `profile:<uid>`:头像来源地址与
 *   引用(地址没变且有引用就不重抓,见 `syncProfileAvatar`)、最近一次取到的粉丝牌名;
 * - **只记名单里的人**:不在订阅名单里的(女仆查的陌生人)照交名字粉丝简介,不抓头像、不写 state;
 *   名单变了删掉不在名单里的键。
 */

/** 撞风控之后整轮刹车多久(与从前粉丝轮询的退避同一个数)。 */
const RISK_BACKOFF_MS = 5 * 60_000;
/** 两次出网之间至少隔多久。 */
const REQUEST_INTERVAL_MS = 200;
/** 附加查询各等至多 1.5 秒，最后半秒留给写状态和交回资料。 */
const OPTIONAL_TIMEOUT_MS = 1_500;
const REPORT_RESERVE_MS = 500;

export interface ProfileFetcherDeps {
	signal: AbortSignal;
	rememberRoomId: RoomIds["remember"];
	refreshRoomProfile: (
		externalId: string,
		signal: AbortSignal,
		caller: AbortSignal,
	) => Promise<Result>;
	api: Pick<Api, "fetchUserInfo" | "fetchRelationStat" | "fetchUpDetails">;
	problems: {
		reportRisk(path: string, options: { notify: boolean }): void;
		resolveRisk(path: string): void;
	};
	state: Pick<KeyValueStore, "get" | "set" | "delete">;
	subscriptions: () => readonly Pick<SourceSubscriptionView, "externalId" | "features">[];
	images: Pick<SourceContext, "fetchImage">;
	logger: Logger;
	now: () => number;
	setTimeout: (fn: () => void, ms: number) => Disposable;
}

/** `ctx.state` 里 `profile:<uid>` 那一份:头像两格同 `syncProfileAvatar` 的规矩,粉丝牌名由资料刷新与直播共用。 */
interface ProfileState extends ProfileAvatarFields {
	fanClubName?: string;
}

export function createProfileFetcher(deps: ProfileFetcherDeps): {
	fetchProfile(identity: Identity, signal: AbortSignal): Promise<Result<SourceProfileReport>>;
	rememberFanClubName(externalId: string, name: string): void;
	syncSubscriptions(): void;
} {
	let backoff: { failure: Failure; until: number } | undefined;
	let lastNetworkAt: number | undefined;
	let knownExternalIds = new Set(deps.subscriptions().map((view) => view.externalId));
	let stateWrites = Promise.resolve();

	function reportRisk(failure: Failure): void {
		backoff = { failure, until: deps.now() + RISK_BACKOFF_MS };
		deps.problems.reportRisk("profile", { notify: PROBLEM_TEXTS.riskControlled.notify.profile });
	}

	/**
	 * 读改写 `profile:<uid>` 排成一条队:拉资料写头像与直播那头写粉丝牌名交错着来时,后落地的那条会把先落地
	 * 那条改的格冲回去。一条抛了不卡住后面的。
	 */
	function stateTask<T>(task: () => Promise<T>): Promise<T> {
		const made = stateWrites.then(task, task);
		stateWrites = made.then(
			() => undefined,
			() => undefined,
		);
		return made;
	}

	function stateOf(externalId: string): ProfileState {
		const raw = deps.state.get(`profile:${externalId}`);
		if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {};
		const fields = raw as Record<string, Json>;
		return {
			...(typeof fields.avatarUrl === "string" ? { avatarUrl: fields.avatarUrl } : {}),
			...(typeof fields.avatar === "string" ? { avatar: fields.avatar } : {}),
			...(typeof fields.fanClubName === "string" ? { fanClubName: fields.fanClubName } : {}),
		};
	}

	/**
	 * state 写不进去只丢这一次的记忆(下一轮重抓头像、粉丝牌名等下次刷新):记一句、不拖累交资料。
	 * 那一句由调用处写在 `logger.warn` 里,这里只递标准码与原话。
	 */
	function logStateFailure(result: Result, warn: (failure: Failure) => void): void {
		if (!result.ok) warn(result);
	}

	/** 离上一次出网不足间隔就先等;等的时候宿主不等了(`signal` 中止)回 `false`,这一发不出网。 */
	function waitForInterval(signal: AbortSignal): Promise<boolean> {
		const elapsed = lastNetworkAt === undefined ? REQUEST_INTERVAL_MS : deps.now() - lastNetworkAt;
		const waitMs = Math.max(0, REQUEST_INTERVAL_MS - elapsed);
		if (waitMs === 0 && !signal.aborted) return Promise.resolve(true);
		return new Promise((resolve) => {
			let timer: Disposable | undefined;
			let settled = false;
			const finish = (ready: boolean): void => {
				if (settled) return;
				settled = true;
				timer?.dispose();
				signal.removeEventListener("abort", onAbort);
				resolve(ready);
			};
			const onAbort = (): void => finish(false);
			signal.addEventListener("abort", onAbort, { once: true });
			if (signal.aborted) {
				finish(false);
				return;
			}
			timer = deps.setTimeout(() => finish(true), waitMs);
		});
	}

	/** 附加接口与空间资料共用宿主预算。房号可能还在共用的解析队列里，不能只依赖底层响应中止。 */
	async function withDeadline<T>(
		signal: AbortSignal,
		deadline: number,
		request: (signal: AbortSignal) => Promise<T>,
	): Promise<T | undefined> {
		const remaining = deadline - deps.now();
		if (remaining <= 0 || signal.aborted) return;
		const controller = new AbortController();
		const child = AbortSignal.any([signal, controller.signal]);
		const timer = deps.setTimeout(() => controller.abort(), remaining);
		try {
			return await waitForResponse(request(child), child);
		} finally {
			timer.dispose();
		}
	}

	async function optionalLookup<T>(
		signal: AbortSignal,
		deadline: number,
		request: (signal: AbortSignal) => Promise<T>,
	): Promise<T | undefined> {
		if (deps.now() + OPTIONAL_TIMEOUT_MS + REQUEST_INTERVAL_MS > deadline) return;
		if (!(await waitForInterval(signal)) || signal.aborted) return;
		lastNetworkAt = deps.now();
		return withDeadline(signal, Math.min(deadline, lastNetworkAt + OPTIONAL_TIMEOUT_MS), request);
	}

	// 房间资料不依赖空间资料的内容。接口暂时不可用时仍查房间，风控退避期间不追加请求。
	async function refreshRoom(
		externalId: string,
		signal: AbortSignal,
		deadline: number,
	): Promise<void> {
		const view = deps.subscriptions().find((entry) => entry.externalId === externalId);
		if (!view || !LIVE_CHANGE_KEYS.some((key) => view.features.has(key))) return;
		try {
			const result = await optionalLookup(signal, deadline, (child) =>
				deps.refreshRoomProfile(externalId, child, signal),
			);
			if (result && !result.ok && result.code === "rate_limited") reportRisk(result);
		} catch (error) {
			if (error instanceof RiskControlError) reportRisk(error.toFailure());
			else deps.logger.warn(logText("log.bilibili.live.roomInfoThrew"), { externalId, error });
		}
	}

	// 粉丝数缺失时不写样本，保留上次计数。超时或风控都不能丢掉已取得的空间资料。
	async function fetchFollowers(externalId: string, signal: AbortSignal, deadline: number) {
		try {
			const result = await optionalLookup(signal, deadline, (child) =>
				deps.api.fetchRelationStat(externalId, child),
			);
			if (!result) return;
			if (!result.ok) {
				if (result.code === "rate_limited") reportRisk(result);
				return;
			}
			const stat = result.data;
			if (
				stat &&
				String(stat.mid) === externalId &&
				Number.isSafeInteger(stat.follower) &&
				stat.follower >= 0
			)
				return stat.follower;
		} catch (error) {
			if (error instanceof RiskControlError) reportRisk(error.toFailure());
			else deps.logger.warn(logText("log.bilibili.profile.fetchFailed"), { externalId, error });
		}
	}

	// 主播的粉丝牌与用户当前佩戴的勋章是两回事。查询失败时保留上次的名称。
	async function fetchFanClubName(
		externalId: string,
		signal: AbortSignal,
		deadline: number,
	): Promise<string | undefined> {
		const view = deps.subscriptions().find((entry) => entry.externalId === externalId);
		if (!view?.features.has("fanClubName")) return;
		try {
			const response = await optionalLookup(signal, deadline, (child) =>
				deps.api.fetchUpDetails(externalId, child),
			);
			if (!response) return;
			if (response.code !== 0) {
				const failure = liveResponseFailure(response);
				if (failure.code === "rate_limited") reportRisk(failure);
				return;
			}
			const name = response.data?.medal_name;
			if (typeof name === "string") return name.trim() || undefined;
		} catch (error) {
			if (error instanceof RiskControlError) reportRisk(error.toFailure());
			else deps.logger.warn(logText("log.bilibili.live.fanClubThrew"), { externalId, error });
		}
	}

	return {
		async fetchProfile(identity, caller) {
			const signal = AbortSignal.any([caller, deps.signal]);
			const deadline = deps.now() + LOOKUP_TIMEOUT_MS - REPORT_RESERVE_MS;
			if (backoff && deps.now() < backoff.until) return backoff.failure;
			backoff = undefined;
			// 宿主那头(`callSource`)中止时自己收尾、不看这里回什么;这句只为类型完整。
			if (!(await waitForInterval(signal)) || signal.aborted) {
				return fail("unavailable", "the call was cancelled by the host");
			}
			lastNetworkAt = deps.now();
			let result: Awaited<ReturnType<ProfileFetcherDeps["api"]["fetchUserInfo"]>>;
			try {
				const response = await waitForResponse(
					deps.api.fetchUserInfo(identity.externalId, undefined, signal),
					signal,
				);
				if (!response) return fail("unavailable", "the call was cancelled by the host");
				result = response;
			} catch (error) {
				if (signal.aborted) return fail("unavailable", "the call was cancelled by the host");
				// 连不上、超时、非 2xx:请求层抛的。收成一时失败交给核心(下一轮照问),原话进日志。
				const message = errorMessageOf(error);
				deps.logger.warn(logText("log.bilibili.profile.fetchFailed"), {
					externalId: identity.externalId,
					error,
				});
				result = fail("unavailable", message);
			}
			if (signal.aborted) return fail("unavailable", "the call was cancelled by the host");
			if (!result.ok) {
				if (result.code === "rate_limited") reportRisk(result);
				if (result.code === "unavailable") await refreshRoom(identity.externalId, signal, deadline);
				return result;
			}
			const info = result.data;
			if (
				!info ||
				String(info.mid) !== identity.externalId ||
				typeof info.name !== "string" ||
				info.name.trim() === "" ||
				typeof info.face !== "string"
			) {
				await refreshRoom(identity.externalId, signal, deadline);
				return fail("unavailable", t("bilibili.response.malformed"));
			}

			const roomId = info.live_room?.roomid;
			if (roomId !== undefined) await deps.rememberRoomId(identity.externalId, roomId, signal);
			const room = refreshRoom(identity.externalId, signal, deadline);
			// 抓头像与平台接口并行，房间、粉丝牌和粉丝数按间隔串行，以便遇到风控立即刹车。
			const view = () =>
				deps.subscriptions().find((entry) => entry.externalId === identity.externalId);
			const { face } = info;
			const [avatarFields, { fanClubName, followers }] = await Promise.all([
				view() &&
					withDeadline(signal, deadline, (child) =>
						syncProfileAvatar(stateOf(identity.externalId), face, {
							images: {
								fetchImage: (url, opts) => deps.images.fetchImage(url, { ...opts, signal: child }),
							},
							logger: deps.logger,
						}),
					),
				room.then(async () => {
					const fanClubName = backoff
						? undefined
						: await fetchFanClubName(identity.externalId, signal, deadline);
					const followers = backoff
						? undefined
						: await fetchFollowers(identity.externalId, signal, deadline);
					return { fanClubName, followers };
				}),
			]);
			if (signal.aborted) return fail("unavailable", "the call was cancelled by the host");
			if (!backoff) deps.problems.resolveRisk("profile");
			const next = await stateTask(async () => {
				if (!view() || signal.aborted) return {};
				const current = stateOf(identity.externalId);
				const merged = { ...current, ...avatarFields, ...(fanClubName ? { fanClubName } : {}) };
				const written = await deps.state.set(`profile:${identity.externalId}`, merged);
				logStateFailure(written, (reason) =>
					deps.logger.warn(logText("log.bilibili.profile.avatarWriteFailed"), {
						externalId: identity.externalId,
						code: reason.code,
						message: reason.message,
					}),
				);
				return merged;
			});
			if (signal.aborted) return fail("unavailable", "the call was cancelled by the host");
			const features = view()?.features;
			const watchAvatar = features?.has("profileAvatar");
			const avatarRevision = watchAvatar ? imageRevisionOf(face) : undefined;
			// 下载失败时缓存里仍是旧图，不能把它当成本次新版本的配图。
			const avatar = watchAvatar && next.avatarUrl !== face ? undefined : next.avatar;
			return ok({
				name: info.name,
				...(avatar === undefined ? {} : { avatar }),
				...(avatarRevision === undefined ? {} : { avatarRevision }),
				...(typeof info.sign === "string" ? { bio: info.sign } : {}),
				...(followers === undefined ? {} : { followers }),
				...(next.fanClubName === undefined ? {} : { fanClubName: next.fanClubName }),
				...(features?.has("fanClubName") &&
					!fanClubName &&
					next.fanClubName && { fanClubNameFromCache: true as const }),
			});
		},
		/** 直播那头取到主播信息时记下粉丝牌名,下一次 `fetchProfile` 交资料时带上。 */
		rememberFanClubName(externalId, name) {
			const subscribed = deps.subscriptions().some((view) => view.externalId === externalId);
			if (!subscribed) return;
			void stateTask(async () => {
				const current = stateOf(externalId);
				if (current.fanClubName === name) return;
				const written = await deps.state.set(`profile:${externalId}`, {
					...current,
					fanClubName: name,
				});
				logStateFailure(written, (reason) =>
					deps.logger.warn(logText("log.bilibili.profile.fanClubWriteFailed"), {
						externalId: externalId,
						code: reason.code,
						message: reason.message,
					}),
				);
			});
		},
		/**
		 * 名单变了:删掉不在名单里的 `profile:*`。state 不能列键,只能比这个进程里见过的上一份名单 ——
		 * 停机期间被删的订阅留下的键清不掉(只是几十字节的孤儿,订阅加回来时会被覆盖)。
		 */
		syncSubscriptions() {
			const current = new Set(deps.subscriptions().map((view) => view.externalId));
			for (const externalId of knownExternalIds) {
				if (current.has(externalId)) continue;
				void stateTask(async () => {
					const removed = await deps.state.delete(`profile:${externalId}`);
					logStateFailure(removed, (reason) =>
						deps.logger.warn(logText("log.bilibili.profile.deleteFailed"), {
							externalId: externalId,
							code: reason.code,
							message: reason.message,
						}),
					);
				});
			}
			knownExternalIds = current;
		},
	};
}
