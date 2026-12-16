import type { CreatorCommentFields } from "@bilibili-notify/ai";
import { type CreatorMemoryItemView, displayNameOf } from "@bilibili-notify/contract";
import type { ImageRenderer, LiveCardInput } from "@bilibili-notify/image";
import type {
	Disposable,
	Identity,
	ImageRef,
	LiveDetails,
	LiveSession,
	LiveSessionChange,
	Logger,
	MessageBus,
	ServiceContext,
	Subscription,
} from "@bilibili-notify/internal";
import {
	createSerialGate,
	formatDuration,
	type SerialGate,
	subscriptionIdentityOf,
} from "@bilibili-notify/internal";
import { logText } from "../i18n/index.js";
import type { SourceStatusReader } from "../subscriptions/source-status.js";
import { liveCardInputFromDetails } from "./live-card-input.js";
import { type LiveNotifyPushKind, type LiveNotifySend, pushLiveNotify } from "./live-notify.js";
import { type LiveSessionEngine, liveSubscriptionPushable } from "./live-sessions.js";
import type { LiveSettings } from "./live-settings.js";
import type { LiveTable } from "./live-table.js";
import { type LiveTextKind, renderLiveText } from "./live-text.js";
import { type LivePushAnchor, LivePushKind } from "./live-types.js";
import type { LiveSummaryRequester } from "./recap/live-summary-requester.js";
import { recapAnchors } from "./recap/recap-anchors.js";
import type { ViewerChatCollector } from "./recap/viewer-chat-collector.js";
import type { WordcloudGenerator } from "./recap/wordcloud-generator.js";

/**
 * **直播接进推送链**(ADR-0019 决策 53 / 56–58 / 61 / 67):照场次(`live-sessions.ts`)
 * 的变化逐条订阅推开播 / 正在直播 / 下播卡,周期「正在直播」的计时不在这里(核心按每一场的开播时刻计时、调来源的 `fetchLiveStatus`,场次发 `tick`)。
 *
 * **三把开关各管各的**(⑬d 直播拆键):`liveStart` 管开播卡与重启补报,`liveStreaming` 管周期「正在直播」(核心按每一场的开播时刻计时,
 * 开着时间隔 `streamingIntervalHours`,到点只在它开着时才推),`liveEnd` 管下播卡。补报画的是「正在直播」那张卡,推送类型却是
 * `CatchUp`(走开播的目标、历史记成开播、不 @全体);周期那一档是 `Live`(走 `liveStreaming` 的目标)。
 *
 * **推什么、怎么推由各来源共用**:直播装配(`pushLiveNotify`)、中立的文案渲染(`renderLiveText`)、按 UP
 * 折好的直播设置(`liveSettingsOf`)、特性键与推送类型的映射(`boundLivePush`)。**什么时候推是这里自己的**
 * (决策 67):来源交来什么事件与状态,这里据此决定补报、周期推送和收尾。
 *
 * **场次不在这里**(ADR-0020 决策 6):这一场从哪开始、到哪结束、断流接续等不等,由场次那一份算,推送与统计
 * 共用;这里只管推送自己的几样 —— 挂在哪一场上、重启补报要的「见过」、每条订阅的串行闸。
 *
 * - **开播 / 下播卡只由事件触发**(决策 53):BN 不拿直播状态的翻转自己猜开播 / 下播。
 * - **开播**:场次开了一场 → 推开播卡(开播时刻取事件的、粉丝数取这一场开播时记下的),。
 *   断流等待里又开播(场次说「接着播」)→ 两张卡都不发(决策 58)。
 * - **直播状态**:最新一份住在播表里(`live-table.ts`)。BN 开始看
 *   这条订阅之后**收到的第一份状态**就是在播、又没见过这一场的开播事件 → 重启补报(`catchUpOnBoot`)与开播推送都开着就补报一张「正在直播」
 *   卡(决策 57 的 09-24 🔗)。报「不在播」也算见过:契约不规定状态与事件谁先报,一场刚开
 *   的直播不能先补报一张「正在直播」、紧跟着又推开播卡。拓展停了「见过」一并作废,它重新跑起来收到的第一
 *   份状态照开机那样判 —— 它停着的时候开的播照样补报。
 * - **周期「正在直播」**:只经核心的 `tick`(ADR-0021 决策 27、38)。核心按这一场的开播时刻到点,调来源的
 *   `fetchLiveStatus`,问到还在播(在播表里已是刚问到的那一份)、`liveStreaming` 开着才推;来源答不在播不在这里
 *   处理(也不替来源判下播,决策 53)。推送这头不再有自己的周期计时,也没有「这一轮没推」的上报(R3)。
 * - 排着队的「正在直播」卡(补报或周期)**这一场已经不是当前那场**就不发:开始跑时认一次,出完卡发送前
 *   再认一次 —— 出卡的那几秒里开播事件到了,也不会在开播卡前面多一张。
 * - **下播**:场次说这一场因为下播结束了(断流接续开着的,等满了才算)才推下播卡。时长从这一场的开播时刻算到
 *   下播事件到达那一刻(等的那几分钟不算);BN 中途重启过、手里没有这一场时用事件带的开播时刻。粉丝数变化 =
 *   推的那一刻资料里的粉丝数 − 这一场开播时记下的(决策 56),哪头没有就空着;默认卡不画它,文案与皮肤契约有
 *   (决策 76)。
 * - **作废**(决策 61):场次因为拓展停了(停用、卸载、换代码、崩了)、订阅删了 / 停用了、关机而结束 → 等着的下播卡**不补推**。直播三把开关(开播 / 正在直播 / 下播)都关了 → 推送这头放下这一场。停用的订阅事件收下不推(决策 62)。
 * - **同一条订阅的推送按发起顺序送到**(每条订阅一道串行闸):秒级断流重开时,前一场的下播卡还在出卡,
 *   新一场的开播卡不会抢先送到(同 B 站的 `enqueuePush`)。
 *
 * 只在内存:BN 重启之后靠来源开机第一轮报的直播状态接上(决策 57 / 8)。
 */

/**
 * 推送这头挂在一场上的那几样。开播时刻、粉丝基线、最后一份状态、断流等待都是这一场的(`session`),不在这里。
 */
interface LiveRun {
	session: LiveSession;
}

export interface BindLivePushOptions {
	bus: MessageBus;
	logger: Logger;
	/** 场次 —— 这一场从哪开始、到哪结束、断流接续等不等,都听它的。 */
	sessions: Pick<LiveSessionEngine, "onChange">;
	/** 在播表 —— 「最新状态」只从这里取(来源报的直播状态合并好的那一份)。 */
	table: Pick<LiveTable, "get">;
	/** 此刻的这条订阅(现取)。 */
	subscription(id: string): Subscription | undefined;
	/** 订阅资料里的名字、粉丝数与粉丝团名(资料缓存,现取)。 */
	profile(id: string): { name?: string; followers?: number; fanClubName?: string } | undefined;
	/** 订阅身份标签:事件名与资料名都没有时,卡上与文案里的名字是这个。 */
	identityLabel(identity: Identity): string;
	/** 这条订阅折好的直播设置(现折,与 B 站那头同一份,见 `liveSettingsOf`)。 */
	settings(sub: Subscription): LiveSettings;
	/** 这一张直播卡用哪张自定义封面(订阅的 ?? 全局的,再轮一张)。每推一张调一次。 */
	liveCover(sub: Subscription, settings: LiveSettings): string | undefined;
	/** 来源在不在跑(现取;头像不在这里:直播卡用图库引用,见 `avatarRef`)。 */
	sourceStatus: Pick<SourceStatusReader, "running">;
	/** 订阅资料里存进图库的头像引用(资料缓存的 `cachedProfile.avatar`,现取);详情没带头像时卡上用它。 */
	avatarRef(subscriptionId: string): ImageRef | undefined;
	/** 下播回顾要的收集器、词云与总结。 */
	recap: {
		collector: Pick<ViewerChatCollector, "snapshot">;
		wordcloud: Pick<WordcloudGenerator, "generate">;
		summary: Pick<LiveSummaryRequester, "generate">;
	};
	/** 绑到这条订阅上的直播发送(`boundLivePush(push, id)`)。 */
	sendFor(subscriptionId: string): LiveNotifySend;
	/** 出卡的渲染器 —— 会被热换、关了出图时是 null,现取。 */
	renderer(): Pick<ImageRenderer, "generateLiveCard"> | null | undefined;
	/**
	 * 宿主的 ServiceContext。每张卡的出卡与推送是
	 * 发出去不等的后台活，登记进 `track`,关停等它推完 —— 推送落历史的那一笔得赶在各写道关门之前交进去。
	 */
	serviceCtx: Pick<ServiceContext, "track">;
	readCreatorMemory?: (
		identity: Identity,
	) => Promise<{ memories: readonly CreatorMemoryItemView[] } | undefined>;
	aiMemoryEnabled?: (sub: Subscription) => boolean;
	/** 只有测试会换。 */
	now?: () => number;
}

/** 值是 `undefined` 的键去掉 —— 合并时「没报」不盖掉已有的。 */
function defined<T extends object>(value: T | undefined): Partial<T> {
	if (!value) return {};
	return Object.fromEntries(
		Object.entries(value).filter(([, cell]) => cell !== undefined),
	) as Partial<T>;
}

function millisOf(time: string | undefined): number | undefined {
	return time === undefined ? undefined : Date.parse(time);
}

/** 三句文案各自的模板(按 UP 折好的)。 */
function templateOf(settings: LiveSettings, kind: LiveTextKind): string {
	const msg = settings.customLiveMsg;
	switch (kind) {
		case "liveStart":
			return msg.customLiveStart;
		case "liveStreaming":
			return msg.customLiveStreaming;
		case "liveEnd":
			return msg.customLiveEnd;
	}
}

/** 三把直播开关里有一把开着:这一场才值得推送这头挂着(全关着就放下)。 */
function anyLiveSwitchOn(settings: LiveSettings): boolean {
	return settings.liveStart || settings.liveStreaming || settings.liveEnd;
}

/** 一张要推的卡。 */
interface CardJob {
	status: LiveCardInput["status"];
	pushKind: LiveNotifyPushKind;
	textKind: LiveTextKind;
	/** 卡上与文案要的直播那几格(图是图库引用,含直播间链接)。 */
	facts: LiveDetails;
	startedAt?: number;
	endedAt?: number;
	/** `{time}`:已经算好的时长(没有开播时刻就空着)。 */
	time: string;
	/** 卡上的「当前粉丝数」与开播文案的 `{follower}`。 */
	fans?: number;
	/** 本场粉丝数变化(下播)。 */
	fansChanged?: number;
	/** 「正在直播」卡属于哪一场:发送前推送这头已经不挂在它上面了(开播 / 下播事件到了)就不发。 */
	run?: LiveRun;
	/** 下播卡后面的回顾锚点;其它卡没有。 */
	extras?: readonly LivePushAnchor[];
}

export function bindLivePush(opts: BindLivePushOptions): Disposable {
	const log = opts.logger;
	const now = opts.now ?? Date.now;
	/** 推送这头挂着的那一场,按订阅。与场次那边此刻那一场是同一场,或者没挂(推送都关着时)。 */
	const runs = new Map<string, LiveRun>();
	/** 每条订阅一道闸。订阅删了就扔掉(还排着的照跑完,跑到时发现订阅不在了就不推)。 */
	const gates = new Map<string, SerialGate>();
	/**
	 * BN 开始看之后见过状态的订阅(在播、不在播、开播事件都算)→ 它的来源键。重启补报只给「收到的第一份
	 * 就是在播」(决策 57);拓展停了,它名下的一并作废。
	 */
	const seen = new Map<string, string>();
	let disposed = false;

	/** 这条订阅现在还该推吗:还在、启用着、来源在跑。关机之后一律不推。 */
	const pushable = (id: string): Subscription | undefined => {
		if (disposed) return undefined;
		const sub = opts.subscription(id);
		return liveSubscriptionPushable(sub, opts.sourceStatus) ? sub : undefined;
	};

	/** 推送这头放下这一场。这一场本身在场次那边,不归这里收。 */
	function dropRun(id: string, why: string): void {
		const run = runs.get(id);
		if (!run) return;
		runs.delete(id);
		log.debug(logText("log.live.pushRunDropped"), {
			event: "live.push_run_dropped",
			subscriptionId: id,
			reason: why,
		});
	}

	/** 设置可能变了(订阅改了、全局改了):对着现折的设置看这一场还该不该挂着(三把直播开关全关了就放下)。 */
	function reconcile(id: string): void {
		const run = runs.get(id);
		if (!run) return;
		const sub = pushable(id);
		if (!sub) {
			dropRun(id, "not-pushable");
			return;
		}
		const settings = opts.settings(sub);
		if (!anyLiveSwitchOn(settings)) {
			dropRun(id, "all-features-off");
		}
	}

	function enqueue(id: string, pushKind: LiveNotifyPushKind, job: () => Promise<void>): void {
		let gate = gates.get(id);
		if (!gate) {
			gate = createSerialGate();
			gates.set(id, gate);
		}
		opts.serviceCtx.track(
			gate.run(job).catch((err) => {
				// 与作品上报同一条规矩(决策 77):不重试,记错误日志;发不出去的目标推送层自己接住、落历史「失败」。
				log.error(
					logText("log.live.pushFailed"),
					{ event: "live.push_failed", subscriptionId: id, pushKind },
					err,
				);
			}),
		);
	}

	function skipRestricted(
		id: string,
		settings: LiveSettings,
		facts: LiveDetails,
		kind: LiveNotifyPushKind,
	): boolean {
		if (!settings.isRestrictedLiveFilterEnabled || facts.isRestricted !== true) return false;
		log.debug(logText("log.live.pushSkippedRestricted"), {
			event: "live.push_skipped_restricted",
			subscriptionId: id,
			kind,
		});
		return true;
	}

	/** 下播的附加项:此刻同步取收集器快照,内容随后各自完成；关停后才完成的那份不再发。 */
	function recapFor(
		sub: Subscription,
		settings: LiveSettings,
		facts: LiveDetails,
		meta: { duration?: string; dateLabel?: string; followersDelta?: number } = {},
	): LivePushAnchor[] {
		const profile = opts.profile(sub.id);
		const identity = subscriptionIdentityOf(sub);
		const creatorName = displayNameOf(
			{ eventName: facts.creator?.name, profileName: profile?.name },
			opts.identityLabel(identity),
		);
		const creatorAvatar = settings.extras.wordcloud ? opts.avatarRef(sub.id) : undefined;
		const memoryEnabled = opts.aiMemoryEnabled ? opts.aiMemoryEnabled(sub) : false;
		const loadCreatorContext: (() => Promise<CreatorCommentFields | undefined>) | undefined =
			opts.readCreatorMemory &&
			(memoryEnabled || Boolean(settings.aiOverride?.creatorContext?.prompt?.trim()))
				? async () => {
						const mem = memoryEnabled ? await opts.readCreatorMemory?.(identity) : undefined;
						if (!mem) return undefined;
						return {
							memories: mem.memories.map((m) => ({
								id: m.id,
								content: m.content,
								source: m.source,
								updatedAt: m.updatedAt,
							})),
						};
					}
				: undefined;
		const anchors = recapAnchors(
			{
				subscriptionId: sub.id,
				sourceKey: identity.sourceKey,
				extras: {
					wordcloud: settings.extras.wordcloud,
					liveSummary: settings.extras.liveSummary,
				},
				wordcloudStopWords: settings.wordcloudStopWords,
				summaryTemplate: settings.customLiveSummary.liveSummary,
				aiOverride: settings.aiOverride,
				creator: {
					name: creatorName,
					...(creatorAvatar === undefined ? {} : { avatar: creatorAvatar }),
				},
				...(profile?.fanClubName ? { fanClubName: profile.fanClubName } : {}),
				...(facts.title ? { liveTitle: facts.title } : {}),
				...(facts.category ? { category: facts.category } : {}),
				...(meta.duration === undefined ? {} : { duration: meta.duration }),
				...(meta.dateLabel === undefined ? {} : { dateLabel: meta.dateLabel }),
				...(meta.followersDelta === undefined ? {} : { followersDelta: meta.followersDelta }),
				...(loadCreatorContext === undefined ? {} : { loadCreatorContext }),
				cardSkin: settings.cardSkin,
				cardSkinKnobs: settings.cardSkinKnobs,
			},
			{
				collector: opts.recap.collector,
				wordcloud: opts.recap.wordcloud,
				summary: opts.recap.summary,
				logger: log,
			},
		);
		const unlessDisposed = (made: LivePushAnchor["messages"]) =>
			Promise.resolve(made).then((messages) => (disposed ? undefined : messages));
		return anchors.map((anchor) => ({
			...anchor,
			messages: unlessDisposed(anchor.messages),
			...(anchor.aiMessages ? { aiMessages: unlessDisposed(anchor.aiMessages) } : {}),
		}));
	}

	/** 出卡 → 套文案 → 按版式分组 → 发送。发送那一刻再核一次还该推(出卡要几秒,期间可能停了来源)。 */
	async function pushCard(id: string, job: CardJob): Promise<void> {
		const sub = pushable(id);
		if (!sub) return;
		const settings = opts.settings(sub);
		const profile = opts.profile(id);
		const { facts } = job;
		if (skipRestricted(id, settings, facts, job.pushKind)) return;
		// 作者名按决策 54 取好(事件名 → 资料名 → 身份标签),卡上与文案里的 `{name}` 同一条链(决策 77)。
		const authorName = displayNameOf(
			{ eventName: facts.creator?.name, profileName: profile?.name },
			opts.identityLabel(subscriptionIdentityOf(sub)),
		);
		// 翻成中立的输入:封面与头像本来就是图库引用(来源交信号之前存好的);订阅资料里的头像也在图库里。
		const input: LiveCardInput = liveCardInputFromDetails(facts, {
			status: job.status,
			startedAt: job.startedAt,
			endedAt: job.endedAt,
			followers: job.fans,
			followersDelta: job.fansChanged,
			authorName,
			profileAvatar: opts.avatarRef(id),
		});
		const text = renderLiveText(job.textKind, templateOf(settings, job.textKind), {
			// `{name}` 与卡上的作者名同一条链(决策 77)。
			name: authorName,
			time: job.time,
			follower: job.fans,
			watched: facts.totalViewers,
			vipViewers: facts.vipViewers,
			followerChange: job.fansChanged,
		});
		const send = opts.sendFor(id);
		await pushLiveNotify(
			{
				input,
				text,
				link: facts.url ?? "",
				layout: settings.messageLayout,
				liveCover: opts.liveCover(sub, settings),
				cardSkin: settings.cardSkin,
				cardSkinKnobs: settings.cardSkinKnobs,
				pushKind: job.pushKind,
				extras: job.extras,
				label: `sub=${id}`,
			},
			{
				renderer: opts.renderer() ?? null,
				send: async (groups, type, extras) => {
					if (!pushable(id)) {
						log.debug(logText("log.live.pushIneligible"), {
							event: "live.push_ineligible",
							subscriptionId: id,
						});
						return;
					}
					if (job.run && runs.get(id) !== job.run) {
						log.debug(logText("log.live.pushSessionChanged"), {
							event: "live.push_session_changed",
							subscriptionId: id,
							phase: "rendering",
						});
						return;
					}
					await send(groups, type, extras);
				},
				logger: log,
			},
		);
	}

	/**
	 * 「正在直播」卡:在播表里最新那一份(跑到时现取),时长算到此刻,粉丝数是资料里现在的。排队期间这一场
	 * 已经不是当前那场(开播事件把它换掉了、下播收掉了)就不推。`pushKind`:周期那一档 `Live`,或者重启补报的
	 * `CatchUp` —— 两者画的卡、用的文案一样,走的目标与历史不一样。
	 */
	function pushStreaming(
		id: string,
		run: LiveRun,
		pushKind: typeof LivePushKind.LiveStreaming | typeof LivePushKind.CatchUp,
	): Promise<void> {
		if (runs.get(id) !== run) {
			log.debug(logText("log.live.pushSessionChanged"), {
				event: "live.push_session_changed",
				subscriptionId: id,
				phase: "queued",
			});
			return Promise.resolve();
		}
		const row = opts.table.get(id);
		const details = row?.details ?? run.session.lastDetails;
		if (!details) {
			log.debug(logText("log.live.pushDetailsMissing"), {
				event: "live.push_details_missing",
				subscriptionId: id,
			});
			return Promise.resolve();
		}
		const startedAt = millisOf(run.session.startedAt) ?? row?.startedAt;
		return pushCard(id, {
			status: "streaming",
			pushKind,
			textKind: "liveStreaming",
			facts: details,
			startedAt,
			time: startedAt === undefined ? "" : formatDuration(startedAt, now()),
			fans: opts.profile(id)?.followers,
			run,
		});
	}

	/** 这一场该推送了吗:订阅还该推、开播 / 正在直播 / 下播推送没全关。全关着的放下这一场。 */
	function pushSettings(id: string): { sub: Subscription; settings: LiveSettings } | undefined {
		const sub = pushable(id);
		if (!sub) return undefined;
		const settings = opts.settings(sub);
		if (!anyLiveSwitchOn(settings)) {
			dropRun(id, "all-features-off");
			return undefined;
		}
		return { sub, settings };
	}

	/** 开播事件开了新的一场:推开播卡,挂上周期推送。 */
	function onStart(session: LiveSession, details: LiveDetails): void {
		const id = session.subscriptionId;
		const ready = pushSettings(id);
		if (!ready) return;
		const { sub, settings } = ready;
		seen.set(id, subscriptionIdentityOf(sub).sourceKey);
		dropRun(id, "new-session");
		const startedAt = millisOf(session.startedAt);
		const at = Date.parse(session.detectedAt);
		const run: LiveRun = { session };
		runs.set(id, run);
		if (settings.liveStart) {
			enqueue(id, LivePushKind.LiveStart, () =>
				pushCard(id, {
					status: "start",
					pushKind: LivePushKind.LiveStart,
					textKind: "liveStart",
					facts: details,
					startedAt,
					time: startedAt === undefined ? "" : formatDuration(startedAt, at),
					fans: session.followersAtStart,
				}),
			);
		}
	}

	/** 断流等待里又开播(决策 58):同一场,两张卡都不发。 */
	function onResume(session: LiveSession): void {
		const id = session.subscriptionId;
		const ready = pushSettings(id);
		if (!ready) return;
		const { sub } = ready;
		seen.set(id, subscriptionIdentityOf(sub).sourceKey);
		const run = runs.get(id) ?? { session };
		run.session = session;
		runs.set(id, run);
		log.info(logText("log.live.pushResumed"), { event: "live.push_resumed", subscriptionId: id });
	}

	/** 一份直播状态(认出一场的那一份也是):记「见过」、「收到过新状态」,必要时补报。 */
	function onStatus(id: string, isLive: boolean, session: LiveSession | undefined): void {
		const sub = pushable(id);
		if (!sub) return;
		const settings = opts.settings(sub);
		if (!anyLiveSwitchOn(settings)) return;
		// 在播、不在播都算见过(决策 57 的 09-24 🔗):之后再报在播就不是「BN 看到的第一份」了。
		const first = !seen.has(id);
		seen.set(id, subscriptionIdentityOf(sub).sourceKey);
		// 报了不在播:BN 不拿它猜下播(决策 53),在播表自己出表;这一场的计时器等下播事件来收。
		if (!isLive || !session) return;
		const current = runs.get(id);
		if (current) {
			current.session = session;
			return;
		}
		// 推送这头没挂着这一场:BN 起来之前就开播了、来源停过又跑起来了,或者推送关过又打开了。
		const run: LiveRun = { session };
		runs.set(id, run);
		if (first && settings.catchUpOnBoot && settings.liveStart) {
			log.info(logText("log.live.catchUp"), { event: "live.catch_up", subscriptionId: id });
			enqueue(id, LivePushKind.CatchUp, () => pushStreaming(id, run, LivePushKind.CatchUp));
		} else {
			log.debug(logText("log.live.pushAttached"), {
				event: "live.push_attached",
				subscriptionId: id,
			});
		}
	}

	/**
	 * 核心按这一场自己的时钟问过来源、还在播(`fetchLiveStatus`):周期「正在直播」开着就推一张(在播表里已经是
	 * 刚问到的那一份);关着只核不推。周期「正在直播」只经这一条,推送这头没有自己的计时器。
	 */
	function onTick(session: LiveSession): void {
		const id = session.subscriptionId;
		const ready = pushSettings(id);
		if (!ready) return;
		const run = runs.get(id) ?? { session };
		run.session = session;
		runs.set(id, run);
		if (!ready.settings.liveStreaming) return;
		const current = run;
		enqueue(id, LivePushKind.LiveStreaming, () =>
			pushStreaming(id, current, LivePushKind.LiveStreaming),
		);
	}

	/** 下播进了断流等待:换上带着等待的那份场次(周期推送的停由核心的计时管)。 */
	function onEnding(session: LiveSession): void {
		const id = session.subscriptionId;
		const ready = pushSettings(id);
		if (!ready) return;
		const run = runs.get(id);
		if (!run) return;
		run.session = session;
	}

	/**
	 * 推下播卡。`session` 没有 = BN 手里没有这一场(中途重启过、来源没报过状态):时长用信号带的开播时刻。
	 */
	function finishEnd(
		id: string,
		session: LiveSession | undefined,
		endedAtIso: string,
		reported: { details?: LiveDetails; startedAt?: string },
	): void {
		const sub = pushable(id);
		if (!sub) return;
		const settings = opts.settings(sub);
		if (!settings.liveEnd) {
			log.debug(logText("log.live.endPushDisabled"), {
				event: "live.end_push_disabled",
				subscriptionId: id,
			});
			return;
		}
		// 信号没带的格用这一场最后一份状态补;开播时刻先认 BN 自己记着的(决策 56)。
		const facts: LiveDetails = { ...defined(session?.lastDetails), ...defined(reported.details) };
		// 回顾会同步读取弹幕并启动总结，必须在排队出卡之前就检查限制。
		if (skipRestricted(id, settings, facts, LivePushKind.LiveEnd)) return;
		const startedAt = millisOf(session?.startedAt) ?? millisOf(reported.startedAt);
		const endedAt = Date.parse(endedAtIso);
		const duration = startedAt === undefined ? undefined : formatDuration(startedAt, endedAt);
		const dateLabel = endedAtIso.slice(0, 10);
		const fansNow = opts.profile(id)?.followers;
		const fansChanged =
			fansNow !== undefined && session?.followersAtStart !== undefined
				? fansNow - session.followersAtStart
				: undefined;
		// 收集器在另一个场次监听者里清空；这里先在结束那一刻同步取快照。
		const extras = recapFor(sub, settings, facts, {
			duration,
			dateLabel,
			followersDelta: fansChanged,
		});
		enqueue(id, LivePushKind.LiveEnd, () => {
			return pushCard(id, {
				status: "end",
				pushKind: LivePushKind.LiveEnd,
				textKind: "liveEnd",
				facts,
				startedAt,
				endedAt,
				time: startedAt === undefined ? "" : formatDuration(startedAt, endedAt),
				fansChanged,
				extras,
			});
		});
	}

	function onChange(change: LiveSessionChange): void {
		switch (change.kind) {
			case "start":
				if (change.trigger === "start-signal") onStart(change.session, change.details);
				else onStatus(change.subscriptionId, true, change.session);
				return;
			case "resume":
				onResume(change.session);
				return;
			case "tick":
				onTick(change.session);
				return;
			case "status":
				onStatus(change.subscriptionId, change.isLive, change.session);
				return;
			case "ending":
				onEnding(change.session);
				return;
			case "end":
				// 为什么结束场次那边的日志写了。
				dropRun(change.subscriptionId, "session-ended");
				// 只有来源报的下播、断流等待到期,或核对发现的漏收下播推下播卡;来源停了、订阅停用 /
				// 删了、关机的,等着的下播卡不补推(决策 61)。
				if (
					change.reason === "signal" ||
					change.reason === "grace-expired" ||
					change.reason === "poll"
				) {
					finishEnd(change.subscriptionId, change.session, change.endedAt, {
						details: change.details,
						startedAt: change.reportedStartedAt,
					});
				}
				return;
			case "unmatched-end":
				finishEnd(change.subscriptionId, undefined, change.endedAt, {
					details: change.details,
					startedAt: change.reportedStartedAt,
				});
				return;
		}
	}

	const watches: Disposable[] = [
		opts.sessions.onChange(onChange),
		// 拓展停了(决策 61):「见过」一并作废 —— 重新跑起来后靠直播状态接上,收到的第一份就是在播的照开机那样
		// 补报(它停着的时候开的播)。它名下的场次由场次那边收掉,推送这头跟着放下。
		opts.bus.on("extension-stopped", ({ extensionId }) => {
			for (const [id, owner] of [...seen]) {
				if (owner === extensionId) seen.delete(id);
			}
		}),
		opts.bus.on("subscription-changed", ({ ops }) => {
			for (const op of ops) {
				if (op.kind === "remove") {
					dropRun(op.sub.id, "subscription-removed");
					gates.delete(op.sub.id);
					seen.delete(op.sub.id);
				} else if (op.kind === "update") {
					if (op.sub.enabled) reconcile(op.sub.id);
					else dropRun(op.sub.id, "subscription-disabled");
				}
			}
		}),
		// 全局设置改了(推送频率、特性开关……):每一场对着现折的设置理一遍。
		opts.bus.on("config-changed", ({ scope }) => {
			if (scope !== "globals") return;
			for (const id of [...runs.keys()]) reconcile(id);
		}),
	];

	return {
		dispose() {
			disposed = true;
			for (const watch of watches) watch.dispose();
			for (const id of [...runs.keys()]) dropRun(id, "shutdown");
			gates.clear();
		},
	};
}
