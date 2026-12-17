import type {
	Disposable,
	Failure,
	Logger,
	Post,
	PostReport,
	ServiceContext,
	SourceAuth,
	SourceSubscriptionView,
} from "@bilibili-notify/internal";
import { CronJob } from "cron";
import { DateTime } from "luxon";
import type { Api } from "../api/index.js";
import { logText } from "../i18n.js";
import { fetchPostImages, type ImagesDeps, runLimited } from "../images";
import { watchLoginEdges } from "../login-edges.js";
import type { ProblemLayers } from "../problem-layers";
import { PROBLEM_TEXTS } from "../problem-texts";
import { type DynamicFeedEntry, readDynamicFeed } from "./dynamic-feed";
import { DynamicCursor, DynamicProgress } from "./dynamic-progress";
import { emojiUrlsOf, postFromDynamic, repostAvatarUrlOf } from "./post-from-dynamic";
import type { Dynamic } from "./types";

/**
 * 风控/瞬时错误停 cron 后的退避重启间隔。原实现:任何非鉴权错误(限流 -509 等
 * 风控类、瞬时 -403、未知码)都永久 stop cron 且登录恢复不会触发重启
 * → 动态轮询永久静默直到重启进程。退避后自动重探,瞬时错误/风控解除
 * 后即自愈,无需人工重启进程。
 */
const DETECTOR_RESTART_BACKOFF_MS = 5 * 60_000;

/** 动态这一路在上报器里的路名(风控按路记)。 */
const RISK_PATH = "dynamic";
/** 拉动态撞上风控以外的错误码时报给问题表的 code。 */
const FETCH_FAILED_CODE = "dynamic_fetch_failed";

/**
 * 一轮里同时在生产的创作者链不超过这么多条。要有上限:每条作品内部已经最多同时抓 3 张图
 * (`FETCH_CONCURRENCY`),链数不设限的话叠起来会把对图床的并发无限放大。
 */
const POST_PRODUCE_CONCURRENCY = 4;

/** B 站的开播伪动态:开播由直播引擎推,动态这边不交作品。 */
const DYNAMIC_TYPE_LIVE_RCMD = "DYNAMIC_TYPE_LIVE_RCMD";

interface CreatorBatch {
	uid: string;
	progress: DynamicProgress;
	entries: Array<{ item: Dynamic; postTime: number }>;
}

function parseUid(raw: unknown): string | undefined {
	if (typeof raw === "number" && Number.isFinite(raw)) return String(Math.trunc(raw));
	if (typeof raw !== "string") return undefined;
	const trimmed = raw.trim();
	return /^\d+$/.test(trimmed) ? trimmed : undefined;
}

/**
 * Runtime configuration for {@link DynamicPoller}. The host runtime fills it
 * from its config store. The `logLevel` field is intentionally dropped — the host
 * sets logger level externally via {@link ServiceContext}.
 *
 * 动态轮询只管生产:轮询节奏与视频链接怎么写是它自己的两样;模板 / 图集 / 出图 / AI / 过滤那些都是核心装配的事
 * (`posts/post-settings.ts` 的 `PostSettings`,每条作品现折),不再经动态轮询。
 */
export interface DynamicPollerSettings {
	timezone: string;
	/** 轮询动态的 cron 表达式。 */
	dynamicCron: string;
	/** 视频动态时是否将 URL 替换为 BV 号。 */
	dynamicVideoUrlToBV: boolean;
}

export interface DynamicPollerOptions {
	logger: Logger;
	/** 可回收的定时器(退避重启用);公共上下文里没有定时器。 */
	setTimeout: ServiceContext["setTimeout"];
	auth: Pick<SourceAuth, "state" | "onChange">;
	api: Api;
	/**
	 * 分层上报器(`bilibili/problem-layers.ts`):拉动态撞风控、别的错误码都经它报给问题表,拉成功与停下时清。
	 * 它的方法都不往外抛,所以调用点不必再包 try。
	 */
	problems: Pick<ProblemLayers, "reportRisk" | "resolveRisk" | "reportFailure" | "resolveFailure">;
	/**
	 * 抓图口(来源上下文给的 `ctx.fetchImage`,走 B 站集成自己的请求客户端):**交出作品之前**把作品里只有地址的图抓进图库
	 * (被过滤的、关了出图的动态也抓,代价主人知情)。必给 —— 漏给是编译不过,不是悄悄不出图。
	 */
	fetchImage: ImagesDeps["images"]["fetchImage"];
	/**
	 * 把一条作品交给核心的作品入口(`PostQueue`)。**没有返回值**:交完就算,不等装配、不看结果,意外抛错由核心入口自己接住;
	 * 动态轮询只负责在交出后把时间线前移。签名就是订阅源上下文里 `ctx.reportPost` 的签名:来源只说「谁(外部 id)发了什么」,
	 * 订阅由宿主按身份查。必给。
	 */
	reportPost: (externalId: string, report: PostReport) => void;
	settings: DynamicPollerSettings;
	/** 名单,现读(签名就是来源上下文的 `ctx.subscriptions`)。 */
	subscriptions: () => readonly SourceSubscriptionView[];
}

/**
 * 链接部件的内容(不含任何前缀文案)。视频给视频页(或按设置换成 BV 号,取不到 BV 就没有链接),
 * 别的给动态页。卡片页预览(`bilibili/preview.ts`)也用它。
 */
export function dynamicLink(item: Dynamic, isVideo: boolean, videoUrlToBV: boolean): string {
	if (!isVideo) return `https://t.bilibili.com/${item.id_str}`;
	const jumpUrl = item.modules.module_dynamic.major?.archive?.jump_url ?? "";
	if (!videoUrlToBV) return `https:${jumpUrl}`;
	const bvMatch = jumpUrl.match(/BV[0-9A-Za-z]+/);
	return bvMatch ? bvMatch[0] : "";
}

/**
 * B 站关注流轮询与作品生产。
 *
 * - 不依赖任何宿主框架;宿主(B 站来源,`bilibili/source.ts`)提供 logger / setTimeout / 登录口 / 分层上报器 /
 *   reportPost / 名单(`subscriptions`)。名单是动态轮询唯一的订阅输入:启停与「名单可能变了」都由来源调进来。
 * - 只管生产:拉 feed、判新、翻成中立作品、抓图、交给核心入口。怎么消费(过滤、出卡、点评、推送、图集)不归它。
 */
export class DynamicPoller {
	private readonly setTimeout: ServiceContext["setTimeout"];
	private readonly auth: Pick<SourceAuth, "state" | "onChange">;
	private readonly api: Api;
	private readonly problems: DynamicPollerOptions["problems"];
	private readonly fetchImage: ImagesDeps["images"]["fetchImage"];
	private readonly reportPost: (externalId: string, report: PostReport) => void;
	private readonly logger: Logger;
	private readonly subscriptions: () => readonly SourceSubscriptionView[];

	private settings: DynamicPollerSettings;
	private dynamicJob?: CronJob;
	/** 风控/瞬时错误后的一次性退避重启句柄;非 undefined 表示已排程,不叠加。 */
	private detectorRestartTimer?: Disposable;
	/**
	 * -352 风控态边沿标记,**只管日志等级**(上报每次撞都叫,幂等)。进入风控记一次 error;退避重探仍
	 * 风控 → debug;成功拉取(code 0)→ info 一次并清除。避免在退避重试热路径反复刷 error(Q1)。
	 */
	private riskControlled = false;
	/**
	 * 瞬时错误(瞬时 -403 / 4101132 之类未知码 / 回应形状不对)的边沿标记,存着当前故障的错误码(字符串),**只管日志等级**
	 * (上报每次失败都叫)。作用与 {@link riskControlled} 对称:同一个码连续失败只记一次 warn,换了码当新故障
	 * 再记;成功拉取时靠它判断「此前真的坏过」,记一行 info。
	 */
	private transientErrorCode: string | null = null;
	/** 只有 ready 且未在退避、名单非空时才能排 cron。 */
	private status: "stopped" | "ready" | "waiting-login" = "stopped";
	/** 换代后，旧轮次和排队的手动检测不能再提交结果。 */
	private detectorGeneration = 0;
	private detectInFlight: Promise<void> | null = null;
	/** 唯一的订阅进度表。关闭作品开关即删除，再开启从现在起算，不补推。 */
	private readonly postAnchors = new Map<string, DynamicProgress>();
	/**
	 * 上次**成功**拉到动态列表的时刻。`undefined` = 起来以后一次都没成功过。
	 *
	 * 只记成功、不记尝试:独立端的 `/status` 拿它回答「还在跑吗」,而连着失败三小时
	 * 的系统若报「1 分钟前抓过」,这一项就从答案变成了骗局 —— 那恰好是主人掏出手机
	 * 问状态的场合。
	 */
	private lastSuccessfulFetchAt?: number;
	private feedThrough?: DynamicCursor;
	private authWatch?: Disposable;

	constructor(opts: DynamicPollerOptions) {
		this.logger = opts.logger;
		this.setTimeout = opts.setTimeout;
		this.auth = opts.auth;
		this.api = opts.api;
		this.problems = opts.problems;
		this.fetchImage = opts.fetchImage;
		this.reportPost = opts.reportPost;
		this.settings = opts.settings;
		this.subscriptions = opts.subscriptions;
	}

	start(): void {
		if (this.status !== "stopped") return;
		this.postAnchors.clear();
		this.feedThrough = undefined;
		this.status = "ready";
		this.logger.info(logText("log.bilibili.poller.started"));
		this.restartDetector();
		this.authWatch = watchLoginEdges(this.auth, {
			onRestored: () => {
				this.status = "ready";
				this.logger.info(logText("log.bilibili.poller.authRestored"));
				this.restartDetector();
			},
			onLost: () => {
				this.suspendDetector();
				this.logger.warn(logText("log.bilibili.poller.authLost"));
			},
		});
	}

	stop(): void {
		this.status = "stopped";
		this.authWatch?.dispose();
		this.authWatch = undefined;
		if (this.dynamicJob) this.logger.info(logText("log.bilibili.poller.stopped"));
		this.invalidateDetector();
		this.postAnchors.clear();
		this.feedThrough = undefined;
		this.riskControlled = false;
		this.transientErrorCode = null;
		this.dropProblems();
	}

	/** 只换节奏，不取消正在处理的动态。修正错误表达式后也从同一个入口尝试启动。 */
	updateSettings(settings: DynamicPollerSettings): void {
		const cronChanged =
			this.settings.dynamicCron !== settings.dynamicCron ||
			this.settings.timezone !== settings.timezone;
		this.settings = settings;
		if (!cronChanged) return;
		if (this.dynamicJob) {
			this.logger.info(logText("log.bilibili.poller.scheduleChanged"), {
				cron: settings.dynamicCron,
				timezone: settings.timezone,
			});
			this.stopJob();
		}
		this.reconcileJob();
	}

	/**
	 * 上次成功拉到动态列表的时刻(epoch ms),`undefined` = 一次都还没成功。
	 * 独立端的 `/status` 用它回答「还在跑吗」。
	 */
	lastFetchAt(): number | undefined {
		return this.lastSuccessfulFetchAt;
	}

	get isActive(): boolean {
		return this.dynamicJob?.isActive ?? false;
	}

	private stopJob(): void {
		this.dynamicJob?.stop();
		this.dynamicJob = undefined;
	}

	/** 丢掉旧轮次的锁，新一代不必等待旧请求完成。 */
	private retireRound(): void {
		this.detectorGeneration++;
		this.detectInFlight = null;
		this.stopJob();
	}

	private invalidateDetector(): void {
		this.retireRound();
		this.detectorRestartTimer?.dispose();
		this.detectorRestartTimer = undefined;
	}

	/** 掉线时保留订阅进度，登录恢复后从新会话的首页重新读。 */
	private suspendDetector(): void {
		this.status = "waiting-login";
		this.invalidateDetector();
		this.feedThrough = undefined;
	}

	/** 启动、恢复登录和退避到期才重新读取完整名单，平时增删订阅不改变定时节奏。 */
	private restartDetector(): void {
		if (this.dynamicJob) this.logger.info(logText("log.bilibili.poller.replacingJob"));
		this.invalidateDetector();
		this.applyRoster();
		if (!this.watching()) this.logger.info(logText("log.bilibili.poller.emptyRoster"));
		this.reconcileJob();
	}

	private applyRoster(): { opened: number; removed: number } {
		const next = new Set<string>();
		for (const sub of this.subscriptions()) {
			if (sub.features.has("post")) next.add(sub.externalId);
		}
		let opened = 0;
		let removed = 0;
		for (const uid of [...this.postAnchors.keys()]) {
			if (next.has(uid)) continue;
			this.postAnchors.delete(uid);
			removed++;
			this.logger.debug(logText("log.bilibili.poller.anchorRemoved"), { externalId: uid });
		}
		for (const uid of next) {
			if (this.postAnchors.has(uid)) continue;
			this.postAnchors.set(uid, new DynamicProgress(Math.floor(DateTime.now().toSeconds())));
			opened++;
			this.logger.debug(logText("log.bilibili.poller.anchorCreated"), { externalId: uid });
		}
		return { opened, removed };
	}

	/**
	 * 名单可能变了(来源收到「名单可能变了」就叫它):重新对一遍,有人进出推送名单才记汇总并校一次 cron,
	 * 没有进出什么都不做。**不重启 cron** —— 只走 `reconcileJob`(尊重退避窗口与登录状态)。
	 */
	syncSubscriptions(): void {
		const { opened, removed } = this.applyRoster();
		if (opened === 0 && removed === 0) return;
		// per-UID 进出不逐条记 info(批量变更不刷屏),这里收口一条汇总。
		this.logger.info(logText("log.bilibili.poller.rosterChanged"), {
			opened,
			removed,
			total: this.postAnchors.size,
		});
		this.reconcileJob();
	}

	/** 所有自动调度都经过这里，改配置、改名单不能绕过登录失效或退避。 */
	private reconcileJob(): void {
		if (!this.watching()) {
			if (this.dynamicJob) this.logger.info(logText("log.bilibili.poller.rosterEmptied"));
			// 新名单不能被旧请求卡住，但清空再添加也不能绕过账号退避。
			this.retireRound();
			this.feedThrough = undefined;
			this.dropProblems();
			return;
		}
		if (this.status !== "ready" || this.detectorRestartTimer || this.dynamicJob) return;
		this.logger.debug(logText("log.bilibili.poller.roster"), {
			externalIds: [...this.postAnchors.keys()],
		});
		try {
			const job = new CronJob(
				this.settings.dynamicCron,
				() => {
					if (this.dynamicJob === job) void this.runDetectLocked();
				},
				null,
				false,
				this.settings.timezone,
			);
			this.dynamicJob = job;
			job.start();
		} catch (error) {
			this.stopJob();
			this.logger.error(logText("log.bilibili.poller.scheduleInvalid"), {
				cron: this.settings.dynamicCron,
				error,
			});
			this.dropProblems();
			return;
		}
		this.logger.info(logText("log.bilibili.poller.jobStarted"));
	}

	/** 这一轮的代已经变了(拆过检测器):结果不算数,记一行 debug 丢掉。 */
	private discardStaleRound(): void {
		this.logger.debug(logText("log.bilibili.poller.roundDiscarded"));
	}

	/**
	 * 带锁跑一轮。同一时刻只有一轮在跑(此前是 `withLock`,换成握着 promise 是为了让
	 * `detectNow` 等得到这一轮结束)。异常记日志、锁必释放 —— 锁卡死的症状是 cron tick
	 * 全部静默丢弃,动态从此不再推。
	 */
	private runDetectLocked(): Promise<void> {
		if (this.detectInFlight) return this.detectInFlight;
		let round: Promise<void>;
		round = this.detectDynamics()
			.catch((err: unknown) => {
				this.logger.error(logText("log.bilibili.poller.roundFailed"), { error: err });
			})
			.finally(() => {
				// 只在锁仍然是这一轮时才清:拆过检测器又起了新一轮的话,旧一轮落定不能把新锁清掉,
				// 否则下一个 tick 就会和在新一轮并跑,可能重复交同一条动态。
				if (this.detectInFlight === round) this.detectInFlight = null;
			});
		this.detectInFlight = round;
		return round;
	}

	/**
	 * 立刻跑一轮(devtools「现在就跑」)。撞上在跑的那轮就**等它跑完再跑一轮**,不是跳过 ——
	 * 调用方多半是刚往 feed 里塞了东西才来的,而在跑的那轮拉 feed 在塞之前,跳过等于白塞。
	 * 回的 promise 在属于这次调用的那一轮结束时落定。
	 */
	async detectNow(): Promise<void> {
		const generation = this.detectorGeneration;
		if (this.detectInFlight) await this.detectInFlight;
		if (generation === this.detectorGeneration) await this.runDetectLocked();
	}

	private async detectDynamics(): Promise<void> {
		const generation = this.detectorGeneration;
		this.logger.debug(logText("log.bilibili.poller.fetching"));

		const isCurrent = () => generation === this.detectorGeneration;
		let content;
		try {
			const since = DynamicProgress.feedStart(this.feedThrough, this.postAnchors.values());
			content = await readDynamicFeed(this.api, since, isCurrent);
		} catch (e) {
			if (!isCurrent()) return this.discardStaleRound();
			// Q3:per-tick 拉取失败,cron 下一 tick 自重试、系统继续 → warn 不冒充事故。
			this.logger.warn(logText("log.bilibili.poller.feedFailed"), { error: e });
			return;
		}

		if (!content || !isCurrent()) return this.discardStaleRound();

		if (!content.ok) {
			this.handleApiError(content);
			return;
		}

		this.noteFetchSucceeded();
		// 记在这里而不是入口:上面那两个 return(网络抛错 / 接口错误码)都不算抓到。
		this.lastSuccessfulFetchAt = Date.now();
		this.logger.debug(logText("log.bilibili.poller.fetched"));

		const batches = this.groupByCreator(content.entries);
		await runLimited(
			batches.map((batch) => () => this.produceBatch(batch, isCurrent)),
			POST_PRODUCE_CONCURRENCY,
		);

		if (!isCurrent()) return this.discardStaleRound();
		// 一轮失效时，只保留实际处理的 ID，绝不让关注流的分页位置跳过未交的作品。
		this.feedThrough ??= new DynamicCursor(0);
		for (const { item, postTime } of content.entries) {
			if (postTime !== undefined) this.feedThrough.advance(postTime, item.id_str);
		}
		let creators = 0;
		for (const [uid, progress] of this.postAnchors) {
			if (!progress.commit()) continue;
			creators++;
			this.logger.debug(logText("log.bilibili.poller.anchorAdvanced"), {
				externalId: uid,
				publishedAt: DateTime.fromSeconds(progress.time).toFormat("yyyy-MM-dd HH:mm:ss"),
			});
		}
		this.logger.debug(logText("log.bilibili.poller.roundCompleted"), { creators });
	}

	private groupByCreator(entries: readonly DynamicFeedEntry[]): CreatorBatch[] {
		const pending = new Map<string, CreatorBatch>();
		for (const { item, postTime } of entries) {
			const author = item.modules?.module_author;
			const uid = parseUid(author?.mid);
			if (!uid) {
				this.logger.debug(logText("log.bilibili.poller.missingAuthor"), {
					postId: item.id_str ?? "unknown",
				});
				continue;
			}

			const progress = this.postAnchors.get(uid);
			if (!progress) continue;

			if (postTime === undefined) {
				const rawPubTs = (author as { pub_ts?: unknown }).pub_ts;
				this.logger.warn(logText("log.bilibili.poller.invalidTime"), {
					externalId: uid,
					postId: item.id_str ?? "unknown",
					type: item.type ?? "unknown",
					timestampType: typeof rawPubTs,
					timestamp: JSON.stringify(rawPubTs),
					time: JSON.stringify(author.pub_time),
				});
				continue;
			}

			const name = author.name;

			this.logger.debug(logText("log.bilibili.poller.checking"), {
				authorName: name,
				externalId: uid,
				publishedAt: DateTime.fromSeconds(postTime).toFormat("yyyy-MM-dd HH:mm:ss"),
			});

			if (!progress.isDue(postTime, item.id_str)) continue;

			// 开播伪动态:开播由直播引擎推,动态这边不交作品(推进锚点就算处理完)。按类型认、放在翻译之前 ——
			// 翻译对它会抛。
			if (item.type === DYNAMIC_TYPE_LIVE_RCMD) {
				progress.record(postTime, item.id_str);
				continue;
			}

			const group = pending.get(uid);
			if (group) group.entries.push({ item, postTime });
			else pending.set(uid, { uid, progress, entries: [{ item, postTime }] });
		}

		return [...pending.values()];
	}

	/** 名单重算保留原进度，退订再订则创建新进度，旧任务不得上报或替新订阅记账。 */
	private async produceBatch(
		{ uid, progress, entries }: CreatorBatch,
		isCurrent: () => boolean,
	): Promise<void> {
		const active = () => isCurrent() && this.postAnchors.get(uid) === progress;
		for (const { item, postTime } of entries) {
			if (!active()) return;
			let report: PostReport | undefined;
			try {
				report = await this.produce(item, uid, postTime);
			} catch (error) {
				this.logger.error(logText("log.bilibili.poller.produceFailed"), {
					externalId: uid,
					postId: item.id_str ?? "?",
					error,
				});
			}
			if (!active()) {
				const message = isCurrent()
					? logText("log.bilibili.poller.replacedPost")
					: logText("log.bilibili.poller.stalePost");
				this.logger.debug(message, { externalId: uid });
				return;
			}
			// 翻译失败、同步入口抛错也不重试。只有失效的任务不记为已处理。
			progress.record(postTime, item.id_str);
			if (!report) continue;
			try {
				this.reportPost(uid, report);
			} catch (error) {
				this.logger.warn(logText("log.bilibili.poller.reportFailed"), {
					externalId: uid,
					postId: item.id_str,
					error,
				});
			}
		}
	}

	private async produce(
		item: Dynamic,
		uid: string,
		postTime: number,
	): Promise<PostReport | undefined> {
		// 翻译只做一次(ADR-0021 决策 43)。翻译是宽容的、不该抛;真抛了(接口出了没见过的残条)是这条动态本身没法判,
		// 重试也是同一个结果 —— 记一笔 warn 跳过,别让它卡住这位 UP、也别每一轮把同批更新的动态再处理一遍。
		let post: Post;
		try {
			post = postFromDynamic(item);
		} catch (e) {
			this.logger.warn(logText("log.bilibili.poller.translationFailed"), {
				externalId: uid,
				postId: item.id_str ?? "?",
				error: e,
			});
			return;
		}
		try {
			// 发布时间用动态轮询自己算的:它有 pub_time 文字兜底(「3分钟前」「昨天 12:00」),翻译里只有 pub_ts,
			// 缺了落在纪元 —— 统计与卡上的时间都吃交出去的这一份(统计取 `post.publishedAt`)。
			post = { ...post, publishedAt: new Date(postTime * 1000).toISOString() };
			// 交出之前先把图抓好:核心出卡零网络。被过滤的、关了出图的动态也抓(代价主人知情)。
			// 转发的原作者头像与正文表情的地址只在原始动态里,与配图一起抓;外层作者的头像由核心出卡时按订阅资料补。
			const withImages = await fetchPostImages(
				post,
				{ images: { fetchImage: this.fetchImage }, logger: this.logger },
				{ repostAvatarUrl: repostAvatarUrlOf(item), emojiUrls: emojiUrlsOf(item) },
			);
			return {
				postId: item.id_str,
				url: dynamicLink(item, item.type === "DYNAMIC_TYPE_AV", this.settings.dynamicVideoUrlToBV),
				post: withImages,
			};
		} catch (e) {
			this.logger.warn(logText("log.bilibili.poller.reportFailed"), {
				externalId: uid,
				postId: item.id_str ?? "?",
				error: e,
			});
		}
	}

	/**
	 * 拉动态失败的善后。请求层已经把 B 站的数字码翻成标准码(`bilibili/error-codes.ts`):
	 * `unauthorized` 是真鉴权失效,`rate_limited`(-352 / -412 / -799 / -509)是风控,其余
	 * (表外码、回应形状不对)当一时的请求失败。
	 */
	private handleApiError(failure: Failure): void {
		const { code, message } = failure;
		// 日志与问题句里给人看的错误码:B 站的数字码;回应形状不对这类没有数字码的,退回标准码。
		const errorCode = failure.upstreamCode ?? code;
		this.stopJob();
		switch (code) {
			case "unauthorized": {
				// 真鉴权失效:停 cron,靠登录恢复重启(不退避盲重试 ——
				// 对死会话每 5 分钟刷一次毫无意义且放大风控)。登录失效由请求层的拦截器
				// 报给登录流。要不要告诉主人登录失效,由宿主看登录状态决定,
				// 这里不再发告警。
				this.logger.error(logText("log.bilibili.poller.unauthorized"), {
					code: failure.code,
					upstreamCode: failure.upstreamCode,
					message,
				});
				// -101 既不是风控拦截、也换了一种性质的失败:这一路之前报过的风控与请求失败不再适用
				// (不是风控解除,不对主人说「风控已解除」)。通常登录一失效未登录层就已经把它们抹了,
				// 这里兜住「-101 到了而登录状态没跟着变」。
				this.dropProblems();
				// 上面只停了 job,挂着的退避重启还得作废 —— 见 suspendDetector。
				this.suspendDetector();
				// 登录失效是与风控不同的独立 episode,会停 cron 待登录恢复。
				// 清掉风控边沿:恢复后若再遇 -352 是全新 episode,必须重新告警
				// (否则跨 auth-loss 的新风控会被陈旧 flag 静默 —— 审计发现的缺口)。
				this.riskControlled = false;
				// 瞬时错误边沿同理清掉。登录恢复后的第一次成功拉取属于登录恢复
				// 那条线(上层自己会通知),不该由这里拿着跨 episode 的陈旧错误码报喜。
				this.transientErrorCode = null;
				break;
			}
			case "rate_limited": {
				// 风控:**非永久**。解除风控不会发任何事件,此前 cron
				// 永久静默直到重启进程。退避后自动重探,解除即自愈。
				// Q7 边沿(只管日志):进入风控记一次 error;退避重探仍风控 → debug;成功拉取 → info 清除。
				// 上报每次撞都叫(幂等):高层清掉后低层不会自己冒回来,要靠下一次撞见再报。
				if (this.watching()) {
					this.problems.reportRisk(RISK_PATH, {
						notify: PROBLEM_TEXTS.riskControlled.notify.dynamic,
					});
				}
				if (!this.riskControlled) {
					this.riskControlled = true;
					this.logger.error(logText("log.bilibili.poller.riskStarted"), {
						code: failure.code,
						upstreamCode: failure.upstreamCode,
						message,
					});
				} else {
					this.logger.debug(logText("log.bilibili.poller.riskContinued"), {
						code: failure.code,
						upstreamCode: failure.upstreamCode,
						message,
					});
				}
				this.scheduleDetectorRestart(failure);
				break;
			}
			default: {
				// 瞬时错误(-403 / 未知码 / 回应形状不对):不可永久停 cron。
				// 退避后自动重试,瞬时抖动自愈,无需人工重启进程 → Q3 warn 不冒充事故。
				// 这一次的结果不是风控拦截:这一路的风控(如果挂着)清掉。但动态其实仍在失败,不是解除,
				// 不对主人说「风控已解除」(`notify: false`)。每次失败都报(幂等),
				// 边沿去重只管日志:同一个码连续失败只记一次 warn,换了码才当新故障再记。
				this.problems.resolveRisk(RISK_PATH, { notify: false });
				if (this.watching()) {
					this.problems.reportFailure({
						code: FETCH_FAILED_CODE,
						message: () => PROBLEM_TEXTS.dynamicFetchFailed.text(errorCode),
						notify: PROBLEM_TEXTS.dynamicFetchFailed.notify,
						// 每个退避周期都会再撞一次、再报一次:高层开着时不必存
						lasting: false,
					});
				}
				const errorKey = String(errorCode);
				if (this.transientErrorCode !== errorKey) {
					this.transientErrorCode = errorKey;
					this.logger.warn(logText("log.bilibili.poller.fetchRejected"), {
						code: failure.code,
						upstreamCode: failure.upstreamCode,
						message,
					});
				} else {
					this.logger.debug(logText("log.bilibili.poller.failureContinued"), {
						code: failure.code,
						upstreamCode: failure.upstreamCode,
						message,
					});
				}
				this.scheduleDetectorRestart(failure);
			}
		}
	}

	/**
	 * 这一路还在跑吗:名单里有人要盯。名单空了(退订光了、停下了)之后才回来的那一轮(在途时名单被清空)
	 * 带回的失败不再上报 —— 该清的已经清过,这时再报就没有「下一次结果」去清它,风控要一直挂到退避到点。
	 */
	private watching(): boolean {
		return this.postAnchors.size > 0;
	}

	/**
	 * 这一路不再跑了(停下、名单空了、起不来、登录失效):它报的风控与拉取失败**不再适用**,不是解除 ——
	 * 都用 `notify: false` 清,不对主人说「风控已解除」「已恢复」。
	 */
	private dropProblems(): void {
		this.problems.resolveRisk(RISK_PATH, { notify: false });
		this.problems.resolveFailure({ code: FETCH_FAILED_CODE }, { notify: false });
	}

	/**
	 * 一次真正拉成功了:这一路的风控与请求失败清掉(问题表据此补「已恢复」),并复位两个日志边沿。
	 *
	 * 时机是**这一次真的拉成功了**,不是「重启了检测任务」—— 重启只是把 cron 挂回去,故障还在的话下一轮
	 * 照样失败,那会儿说"好了"就是骗人。清是幂等的,从没坏过时也叫,什么都不发生。
	 * 此前真的坏过(边沿标记还在)就记一行 info。
	 */
	private noteFetchSucceeded(): void {
		// 真解除:最后一路这样清掉会补「风控已解除」
		this.problems.resolveRisk(RISK_PATH);
		this.problems.resolveFailure({ code: FETCH_FAILED_CODE });
		if (!this.riskControlled && this.transientErrorCode === null) return;
		const riskRecovered = this.riskControlled;
		const previousCode = this.transientErrorCode;
		this.riskControlled = false;
		this.transientErrorCode = null;
		this.logger.info(logText("log.bilibili.poller.recovered"), { riskRecovered, previousCode });
	}

	/**
	 * 风控/瞬时错误后排一次性退避重启。已有待执行的不叠加(`detectorRestartTimer`
	 * 非空即跳过)。到点按最新名单重启检测;`stop()` / 显式 `restartDetector`
	 * 会作废本计时(避免 dispose 后 / 重启后仍触发陈旧重启)。
	 */
	private scheduleDetectorRestart(failure: Failure): void {
		if (this.detectorRestartTimer) return;
		this.logger.info(logText("log.bilibili.poller.backoffScheduled"), {
			code: failure.code,
			upstreamCode: failure.upstreamCode,
			message: failure.message,
			delayMs: DETECTOR_RESTART_BACKOFF_MS,
		});
		const timer = this.setTimeout(() => {
			if (this.detectorRestartTimer !== timer) return;
			this.detectorRestartTimer = undefined;
			this.logger.info(logText("log.bilibili.poller.backoffEnded"));
			this.restartDetector();
		}, DETECTOR_RESTART_BACKOFF_MS);
		this.detectorRestartTimer = timer;
	}
}
