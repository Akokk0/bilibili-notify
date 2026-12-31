import {
	type SourceProfileReport,
	createSerialQueue,
	type Disposable,
	type FollowersRefreshEntry,
	type Identity,
	type Logger,
	type MessageBus,
	type Result,
	type ServiceContext,
	type Subscription,
	subscriptionIdentityOf,
} from "@bilibili-notify/internal";
import type { SubscriptionStore } from "@bilibili-notify/subscription";
import { CronJob } from "cron";
import type { ConfigStore } from "../config/store.js";
import { HOUR_MS } from "../followers/cutoff.js";
import type { FollowersStore } from "../followers/store.js";
import { logText, t } from "../i18n/index.js";
import type { ProblemTable } from "../problems/problem-table.js";
import { statsFileKey } from "../stats/file-key.js";
import { followersSampleGapMs } from "../stats/followers-sample-gap.js";
import type { StatsRecorderCore } from "../stats/recorder.js";
import type { SourceRegistry } from "../subscriptions/registry.js";
import type { ProfileCacheWriter } from "./profile-cache.js";
import { createProfileSchedule, type ScheduledProfileRequest } from "./profile-schedule.js";
import {
	pruneOrphanSubscriptionState,
	type SubscriptionStateStore,
} from "./subscription-state-store.js";

type RefreshTrigger = "manual" | "startup" | "cron";
const START_DELAY_MS = 3_000;
const TWENTY_FOUR_HOURS_MS = 24 * HOUR_MS;
const SEVEN_DAYS_MS = 7 * 24 * HOUR_MS;
/** 一个「远未来」时间戳:拿它去 `findNearestBefore` 就退化成「取最近一条」。 */
const FUTURE_ISO = "9999-12-31T00:00:00.000Z";

export interface ProfileRefreshOptions {
	bus: MessageBus;
	logger: Logger;
	configStore: Pick<ConfigStore, "getGlobals" | "getSubscriptionIds">;
	subscriptionStore: SubscriptionStore;
	subscriptionStateStore: SubscriptionStateStore;
	fansStore: Pick<FollowersStore, "findEarliest" | "findNearestBefore">;
	recorder: Pick<StatsRecorderCore, "recordActive" | "recordFollowers" | "drop">;
	profileCache: ProfileCacheWriter;
	problems: Pick<ProblemTable, "report" | "resolve">;
	sources: Pick<SourceRegistry, "get" | "list">;
	/**
	 * 与女仆回落共用同一个来源闸的 `fetchProfile`:超时、抛错收口、同一来源串行都在这里。
	 */
	fetchProfile(
		identity: Identity,
		signal: AbortSignal,
		onStart?: () => void,
	): Promise<Result<SourceProfileReport>>;
	serviceCtx: ServiceContext;
	isStatsEnabled(): boolean;
}

export interface ProfileRefreshHandle extends Disposable {
	getLastEntries(): FollowersRefreshEntry[];
	pollNow(): Promise<boolean>;
	refreshSubscription(id: string): Promise<void>;
	/**
	 * 来源经 `ctx.reportProfile` 报的资料写完之后,当场重算面板上这几行并叫一次面板(没变就不叫)。
	 * 与 `refreshSubscription` 的差别:不拉取,资料缓存已经由收口写好了。
	 */
	refreshReportedEntries(ids: readonly string[]): Promise<void>;
	reset(): Promise<void>;
}

export function startProfileRefresh(opts: ProfileRefreshOptions): ProfileRefreshHandle {
	const { bus, logger, configStore, subscriptionStore, subscriptionStateStore, fansStore } = opts;
	let currentCron = configStore.getGlobals().profileRefreshCron;
	let currentTimezone = configStore.getGlobals().timezone;
	let job: CronJob | undefined;
	let manualRunning = false;
	let ready = false;
	let disposed = false;
	let generation = 0;
	/** 订阅 id → 首页粉丝面板的一行。启用中的两种来源都在这里,停用或删掉的立即撤下。 */
	const lastBySubscription = new Map<string, FollowersRefreshEntry>();
	const schedule = createProfileSchedule(
		opts.serviceCtx,
		(key, id, request) => refreshAndPublish(key, id, generation, request),
		(error) => {
			logger.warn(logText("log.profile.tickFailed"), { error });
		},
	);

	/**
	 * 重算面板快照只有一条队:整轮、只重算几行、以及 `reset()` 的整轮都排在这里,一次只让一轮算完并提交。
	 * 否则两轮交错时,后提交的那轮会拿自己算的旧结果盖掉前一轮刚撤掉的行。
	 */
	const recompute = createSerialQueue();
	/** 重算只有这一种任务,所以队列只有这一个键。 */
	const SNAPSHOT_KEY = "profile-snapshot";

	const enabledSubscriptions = (): Subscription[] =>
		subscriptionStore.list().filter((subscription) => subscription.enabled);
	const subscriptionNow = (id: string): Subscription | undefined => subscriptionStore.findById(id);

	/**
	 * 一条订阅在面板上的行:当前数与时刻取资料缓存,起点与窗口涨跌取粉丝时序。两种来源走同一份算法。
	 **/
	async function entryOf(
		subscription: Subscription,
		nowMs: number,
		allowReportedWithoutSample = false,
		includeWindows = true,
	): Promise<FollowersRefreshEntry | undefined> {
		const key = statsFileKey(subscription);
		const statsOn = opts.isStatsEnabled();
		const reportedBefore = subscriptionStateStore.get(subscription.id)?.cachedProfile?.followers;
		const needsLatest = reportedBefore === undefined || statsOn;
		const [latest, first, near24h, near7d] = await Promise.all([
			needsLatest ? fansStore.findNearestBefore(key, FUTURE_ISO) : undefined,
			fansStore.findEarliest(key),
			statsOn && includeWindows
				? fansStore.findNearestBefore(key, new Date(nowMs - TWENTY_FOUR_HOURS_MS).toISOString())
				: undefined,
			statsOn && includeWindows
				? fansStore.findNearestBefore(key, new Date(nowMs - SEVEN_DAYS_MS).toISOString())
				: undefined,
		]);
		const profile = subscriptionStateStore.get(subscription.id)?.cachedProfile;
		const reported = profile?.followers;
		if (!latest && reported === undefined) return undefined;
		if (!latest && statsOn && !allowReportedWithoutSample) return undefined;
		const current = reported ?? latest?.followers;
		if (current === undefined) return undefined;
		return {
			subscriptionId: subscription.id,
			identity: subscriptionIdentityOf(subscription),
			current,
			refreshedAt:
				reported !== undefined && profile
					? profile.refreshedAt
					: (latest?.sampledAt ?? new Date(nowMs).toISOString()),
			deltaSubscribed: first ? current - first.followers : null,
			delta24h: near24h ? current - near24h.followers : null,
			delta7d: near7d ? current - near7d.followers : null,
		};
	}

	/**
	 * 重算整份快照,或只重算指定订阅。分两步:
	 *
	 * - **计算阶段**只把这次算出来的行攒进局部 Map,不碰 `lastBySubscription` —— 算的途中删订阅,监听器撤行不受影响。
	 * - **提交阶段**从第一行起不跨 `await`:逐行现查订阅还在不在、还启不启用,在的才并进 `lastBySubscription`,
	 *   不在的当场撤下;整轮再把此刻不在启用列表里的行扫掉(现查,不用开头那份列表)。
	 *
	 * 算到一半发现代数变了就不提交。整轮、只算几行与 `reset()` 都排在 {@link recompute} 上,一次只算一轮。
	 */
	async function refreshEntries(
		startedGeneration: number,
		only?: ReadonlySet<string>,
		allowReportedWithoutSample = false,
		includeRegisteredWindows = true,
	): Promise<boolean> {
		return recompute.run(SNAPSHOT_KEY, async () => {
			if (disposed || generation !== startedGeneration) return false;
			const nowMs = Date.now();
			/** 这一轮算出来的行;`undefined` = 这条订阅这一轮没有可显示的行。 */
			const computed = new Map<string, FollowersRefreshEntry | undefined>();
			const rows = only ? Array.from(only, subscriptionNow) : enabledSubscriptions();
			for (const subscription of rows) {
				if (!subscription?.enabled) continue;
				const sourceKey = subscriptionIdentityOf(subscription).sourceKey;
				const includeWindows = includeRegisteredWindows || !opts.sources.get(sourceKey);
				const entry = await entryOf(
					subscription,
					nowMs,
					allowReportedWithoutSample && opts.sources.get(sourceKey) !== undefined,
					includeWindows,
				);
				if (disposed || generation !== startedGeneration) return false;
				computed.set(subscription.id, entry);
			}

			// 提交阶段:从这一行往下不跨 await,中途删掉的订阅不会在这里又长回来。
			let changed = only === undefined;
			for (const [id, entry] of computed) {
				const keep = subscriptionNow(id)?.enabled === true;
				if (keep && entry) {
					lastBySubscription.set(id, entry);
					changed = true;
				} else if (lastBySubscription.delete(id)) {
					changed = true;
				}
			}
			if (only === undefined) {
				// 整轮还要扫掉此刻不在启用列表里的行:算的途中停用 / 删掉的,以及别的路留下、现在已经不该在的。
				const enabledNow = new Set(enabledSubscriptions().map((subscription) => subscription.id));
				for (const id of [...lastBySubscription.keys()]) {
					if (enabledNow.has(id)) continue;
					lastBySubscription.delete(id);
					changed = true;
				}
			}
			return changed;
		});
	}

	function emitSnapshot(): void {
		bus.emit("followers-refreshed", { entries: Array.from(lastBySubscription.values()) });
	}

	/** 拉一条在册来源的订阅;失败只跳过这一条,资料缓存保持上一次的数。 */
	async function refreshOne(
		key: string,
		id: string,
		startedGeneration: number,
		request?: ScheduledProfileRequest,
	): Promise<boolean> {
		if (disposed || generation !== startedGeneration || opts.serviceCtx.signal.aborted)
			return false;
		const subscription = subscriptionNow(id);
		if (!subscription?.enabled || !opts.sources.get(key)) return false;
		const identity = subscriptionIdentityOf(subscription);
		if (identity.sourceKey !== key) return false;
		const active = subscriptionStore.activeSignal(id);
		if (!active) return false;
		const signals = [active, opts.serviceCtx.signal];
		if (request) signals.push(request.signal);
		const signal = AbortSignal.any(signals);
		const write = opts.profileCache.prepareWrite(subscription.id);
		let result: Result<SourceProfileReport>;
		try {
			result = await opts.fetchProfile(identity, signal, request?.onStart);
		} catch (err) {
			logger.debug(logText("log.profile.fetchThrew"), { identity, error: err });
			return false;
		}
		if (
			disposed ||
			signal.aborted ||
			generation !== startedGeneration ||
			!subscriptionNow(id)?.enabled
		)
			return false;
		if (!result.ok) {
			if (result.code === "not_found") {
				opts.problems.report({
					reporter: identity.sourceKey,
					about: { subscriptionId: subscription.id },
					code: "creator_not_found",
					message: () =>
						t("problem.creatorNotFound", {
							externalId: identity.externalId,
							reason: result.message,
						}),
					notify: false,
				});
			}
			logger.debug(logText("log.profile.fetchFailed"), {
				identity,
				code: result.code,
				upstreamCode: result.upstreamCode,
				message: result.message,
			});
			return false;
		}
		opts.problems.resolve({
			reporter: identity.sourceKey,
			about: { subscriptionId: subscription.id },
			code: "creator_not_found",
		});
		const profile = result;
		const statsKey = statsFileKey(subscription);
		if (profile.followers !== undefined) {
			opts.recorder.recordActive(statsKey, "followers");
		}
		let changed = false;
		try {
			changed = await write({
				name: profile.name,
				...(profile.displayId === undefined ? {} : { displayId: profile.displayId }),
				...(profile.avatar === undefined ? {} : { avatar: profile.avatar }),
				...(profile.avatarRevision !== undefined && { avatarRevision: profile.avatarRevision }),
				...(profile.bio === undefined ? {} : { bio: profile.bio }),
				...(profile.followers === undefined ? {} : { followers: profile.followers }),
				...(profile.fanClubName === undefined ? {} : { fanClubName: profile.fanClubName }),
				...(profile.fanClubNameFromCache && { fanClubNameFromCache: true }),
			});
		} catch (err) {
			logger.warn(logText("log.profile.writeFailed"), { identity, error: err });
			return false;
		}
		if (changed) opts.profileCache.announce([subscription.id]);
		// 写完再看一眼:拉取途中删掉的订阅不能因为资料晚到而多记一条样本。
		const current = subscriptionNow(subscription.id);
		if (
			profile.followers !== undefined &&
			!disposed &&
			!signal.aborted &&
			generation === startedGeneration &&
			current?.enabled
		) {
			await opts.recorder.recordFollowers(statsKey, profile.followers);
		}
		return true;
	}

	/** 显式刷新单条订阅时，接管定时计划中尚未执行的同一条。 */
	async function refreshSubscription(id: string): Promise<void> {
		if (disposed) return;
		const subscription = subscriptionNow(id);
		if (!subscription?.enabled) return;
		const key = subscriptionIdentityOf(subscription).sourceKey;
		schedule.cancel(key, id);
		const startedGeneration = generation;
		await schedule.run(key, async () => {
			try {
				await refreshAndPublish(key, id, startedGeneration);
			} finally {
				// 单条刷新期间可能又到了整点。在放开同来源队列前撤销重复安排。
				schedule.cancel(key, id);
			}
		});
	}

	async function refreshAndPublish(
		key: string,
		id: string,
		startedGeneration: number,
		request?: ScheduledProfileRequest,
	): Promise<void> {
		if (!(await refreshOne(key, id, startedGeneration, request))) return;
		const changed = await refreshEntries(startedGeneration, new Set([id]));
		if (!changed || disposed || generation !== startedGeneration) return;
		if (!request) return emitSnapshot();
		const entry = lastBySubscription.get(id);
		if (entry) bus.emit("followers-entry-updated", { entry });
	}

	/** 收口写完一份报来的资料后调:只重算这几行(仍启用着的),变了才叫面板。 */
	async function refreshReportedEntries(ids: readonly string[]): Promise<void> {
		if (disposed) return;
		const startedGeneration = generation;
		// 第三个参数 `true`:刚报来的粉丝数样本是排队异步记的,这一刻未必已落盘;统计开着时不能因此把这一行撤掉。
		const changed = await refreshEntries(startedGeneration, new Set(ids), true);
		if (changed && !disposed && generation === startedGeneration) emitSnapshot();
	}

	/** 启动可能贴着整点，用后面两个触发点算完整周期，不能把整轮挤进剩余的几秒。 */
	function periodMs(trigger: RefreshTrigger): number {
		if (trigger === "manual") return 0;
		if (!job) return followersSampleGapMs(currentCron);
		if (trigger === "cron") return job.nextDate().toMillis() - Date.now();
		const [first, second] = job.nextDates(2);
		return first && second
			? second.toMillis() - first.toMillis()
			: followersSampleGapMs(currentCron);
	}

	async function runTick(trigger: RefreshTrigger): Promise<void> {
		const startedGeneration = generation;
		const bySource = new Map<string, string[]>();
		const subscriptions = enabledSubscriptions();
		if (trigger === "startup") {
			const times = new Map(
				subscriptions.map(({ id }) => {
					const time = subscriptionStateStore.get(id)?.cachedProfile?.refreshedAt;
					return [id, time ? Date.parse(time) || 0 : 0];
				}),
			);
			subscriptions.sort((a, b) => (times.get(a.id) ?? 0) - (times.get(b.id) ?? 0));
		}
		for (const subscription of subscriptions) {
			const sourceKey = subscriptionIdentityOf(subscription).sourceKey;
			if (!opts.sources.get(sourceKey)) continue;
			const group = bySource.get(sourceKey) ?? [];
			group.push(subscription.id);
			bySource.set(sourceKey, group);
		}
		const period = periodMs(trigger);
		await Promise.all(
			Array.from(bySource, async ([key, ids]) => {
				if (trigger !== "manual") {
					await schedule.spread(key, ids, period);
					return;
				}
				for (const id of ids) {
					if (disposed || generation !== startedGeneration) return;
					await schedule.run(key, async () => {
						await refreshOne(key, id, startedGeneration);
					});
				}
			}),
		);
		if (disposed || generation !== startedGeneration) return;
		await refreshEntries(startedGeneration);
		if (disposed || generation !== startedGeneration) return;
		emitSnapshot();
	}

	/** 手动整轮可以接管尚在等候的定时计划，但不打断在途请求。 */
	function tickOnce(trigger: RefreshTrigger = "manual"): Promise<boolean> {
		if (disposed) return Promise.resolve(false);
		if (manualRunning || (trigger === "manual" && schedule.busy)) {
			logger.debug(logText("log.profile.busy"));
			return Promise.resolve(false);
		}
		if (trigger === "manual") {
			schedule.clear();
			manualRunning = true;
		}
		return runTick(trigger)
			.then(() => true)
			.catch((err) => {
				logger.warn(logText("log.profile.tickFailed"), { error: err });
				return true;
			})
			.finally(() => {
				if (trigger === "manual") manualRunning = false;
			});
	}

	// profileRefreshCron 是面板上的自由文本框:读不懂时只让这次轮询不启动,不能把整个进程带崩。
	function startJob(): void {
		try {
			job = new CronJob(
				currentCron,
				() => {
					opts.serviceCtx.track(tickOnce("cron"));
				},
				null,
				false,
				currentTimezone,
			);
		} catch (err) {
			logger.error(logText("log.profile.cronInvalid"), { cron: currentCron, error: err });
			job = undefined;
			return;
		}
		if (ready) job.start();
		logger.info(logText("log.profile.scheduled"), { cron: currentCron });
	}

	function reconcileCron(): void {
		const globals = configStore.getGlobals();
		const next = globals.profileRefreshCron;
		if (next === currentCron && globals.timezone === currentTimezone) return;
		logger.info(logText("log.profile.scheduleChanged"), {
			previous: { cron: currentCron, timezone: currentTimezone },
			next: { cron: next, timezone: globals.timezone },
		});
		schedule.clear();
		job?.stop();
		currentCron = next;
		currentTimezone = globals.timezone;
		startJob();
	}

	/**
	 * 等 3 秒让登录流程起来再发首轮。关停时会叫醒等待,避免一个被清掉的定时器让首轮任务永远不落定。
	 */
	function sleepUnlessShutdown(ms: number): Promise<void> {
		return new Promise<void>((resolve) => {
			if (opts.serviceCtx.signal.aborted) {
				resolve();
				return;
			}
			let timer: Disposable | undefined;
			const onShutdown = (): void => {
				timer?.dispose();
				resolve();
			};
			opts.serviceCtx.signal.addEventListener("abort", onShutdown, { once: true });
			timer = opts.serviceCtx.setTimeout(() => {
				opts.serviceCtx.signal.removeEventListener("abort", onShutdown);
				resolve();
			}, ms);
		});
	}

	startJob();
	// 先从盘上恢复首页首屏,再等认证窗口过去;3 秒常量照旧轮询器搬来。
	opts.serviceCtx.track(
		(async () => {
			// 统计目录暂时不可读时也要继续启动资料刷新，下一轮会重新计算快照。
			try {
				await refreshEntries(generation, undefined, false, false);
			} catch (error) {
				logger.warn(logText("log.profile.startFailed"), { error });
			}
			if (disposed) return;
			if (lastBySubscription.size > 0) {
				emitSnapshot();
				logger.info(logText("log.profile.restored"), { count: lastBySubscription.size });
			}
			await sleepUnlessShutdown(START_DELAY_MS);
			if (disposed || opts.serviceCtx.signal.aborted) return;
			ready = true;
			job?.start();
			await tickOnce("startup");
		})().catch((err) => {
			logger.warn(logText("log.profile.startFailed"), { error: err });
		}),
	);

	const offConfig = bus.on("config-changed", ({ scope }) => {
		if (scope === "globals") reconcileCron();
	});

	/** 删订阅:立即撤行、清孤儿资料;粉丝文件由统计记录器排在写队后面删,不会再长回来。 */
	const offSubscriptions = bus.on("subscription-changed", ({ ops }) => {
		let removedAny = false;
		let removed = false;
		for (const op of ops) {
			if (op.kind === "remove" || !op.sub.enabled) {
				schedule.cancel(subscriptionIdentityOf(op.sub).sourceKey, op.sub.id);
				if (lastBySubscription.delete(op.sub.id)) removedAny = true;
			}
			if (op.kind === "update" && !op.sub.enabled) {
				opts.problems.resolve(
					{
						reporter: subscriptionIdentityOf(op.sub).sourceKey,
						about: { subscriptionId: op.sub.id },
						code: "creator_not_found",
					},
					{ notify: false },
				);
			}
			if (op.kind !== "remove") continue;
			opts.recorder.drop(statsFileKey(op.sub));
			removed = true;
		}
		if (removed) {
			opts.serviceCtx.track(
				pruneOrphanSubscriptionState(subscriptionStateStore, configStore).catch((err) => {
					logger.warn(logText("log.profile.pruneFailed"), { error: err });
				}),
			);
		}
		if (removedAny) emitSnapshot();
	});

	return {
		getLastEntries: () => Array.from(lastBySubscription.values()),
		pollNow: tickOnce,
		refreshSubscription,
		refreshReportedEntries,
		async reset() {
			if (disposed) return;
			schedule.clear();
			generation += 1;
			await refreshEntries(generation, undefined, true);
			if (!disposed) emitSnapshot();
		},
		dispose() {
			disposed = true;
			schedule.clear();
			job?.stop();
			offConfig.dispose();
			offSubscriptions.dispose();
		},
	};
}
