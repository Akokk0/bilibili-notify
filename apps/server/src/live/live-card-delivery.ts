import type { CreatorCommentFields } from "@bilibili-notify/ai";
import { type CreatorMemoryItemView, displayNameOf } from "@bilibili-notify/contract";
import type { ImageRenderer, LiveCardInput } from "@bilibili-notify/image";
import type {
	Identity,
	ImageRef,
	LiveDetails,
	LiveSession,
	LiveSessionChange,
	Logger,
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
import { liveSubscriptionPushable } from "./live-sessions.js";
import type { LiveSettings } from "./live-settings.js";
import type { LiveTable } from "./live-table.js";
import { type LiveTextKind, renderLiveText } from "./live-text.js";
import { type LivePushAnchor, LivePushKind } from "./live-types.js";
import type { LiveSummaryRequester } from "./recap/live-summary-requester.js";
import { recapAnchors } from "./recap/recap-anchors.js";
import type { ViewerChatCollector } from "./recap/viewer-chat-collector.js";
import type { WordcloudGenerator } from "./recap/wordcloud-generator.js";

export interface LiveCardDeliveryOptions {
	logger: Logger;
	/** 在播表 —— 「最新状态」只从这里取(来源报的直播状态合并好的那一份)。 */
	table: Pick<LiveTable, "get">;
	/** 此刻的这条订阅(现取)。 */
	subscription(id: string): Subscription | undefined;
	/** 订阅资料里的名字、粉丝数与粉丝团名(资料缓存,现取)。 */
	profile(id: string): { name?: string; followers?: number; fanClubName?: string } | undefined;
	/** 订阅身份标签:事件名与资料名都没有时,卡上与文案里的名字是这个。 */
	identityLabel(identity: Identity): string;
	/** 这条订阅折好的直播设置(现折,见 `liveSettingsOf`)。 */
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

/** 一张要推的卡。 */
interface CardJob {
	status: LiveCardInput["status"];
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
	/** 只读这次排队时的场次，避免把下一场的限制套到这张卡上。补报和周期卡换场后返回 undefined。 */
	current?: () => LiveSession | undefined;
	/** 下播卡后面的回顾锚点;其它卡没有。 */
	extras?: readonly LivePushAnchor[];
}

type StreamingKind = typeof LivePushKind.LiveStreaming | typeof LivePushKind.CatchUp;
type EndChange = Extract<LiveSessionChange, { kind: "end" | "unmatched-end" }>;

/** 接单时保留下播回顾，按订阅串行出卡。排队和渲染完成后都要确认补报及周期卡仍属于当前场次。 */
export function createLiveCardDelivery(opts: LiveCardDeliveryOptions) {
	const log = opts.logger;
	const now = opts.now ?? Date.now;
	// 正常换场共用同一队列以保持顺序。只有停用、移除或关机才使旧队列失效。
	const queues = new Map<string, { sourceKey: string; gate: SerialGate }>();
	let disposed = false;

	/** 这条订阅现在还该推吗:还在、启用着、来源在跑。关机之后一律不推。 */
	const pushable = (id: string): Subscription | undefined => {
		if (disposed) return undefined;
		const sub = opts.subscription(id);
		return liveSubscriptionPushable(sub, opts.sourceStatus) ? sub : undefined;
	};

	function enqueue(
		id: string,
		pushKind: LiveNotifyPushKind,
		build: () => CardJob | undefined,
	): void {
		let queue = queues.get(id);
		if (!queue) {
			const sub = pushable(id);
			if (!sub) return;
			queue = { sourceKey: subscriptionIdentityOf(sub).sourceKey, gate: createSerialGate() };
			queues.set(id, queue);
		}
		const { gate } = queue;
		opts.serviceCtx.track(
			gate
				.run(async () => {
					if (queues.get(id)?.gate !== gate) return;
					const job = build();
					if (job) await pushCard(id, job, pushKind, gate);
				})
				.catch((err) => {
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
		session?: LiveSession,
	): boolean {
		if (!settings.isRestrictedLiveFilterEnabled) return false;
		if (facts.isRestricted !== true && session?.lastDetails?.isRestricted !== true) return false;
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
	async function pushCard(
		id: string,
		job: CardJob,
		pushKind: LiveNotifyPushKind,
		gate: SerialGate,
	): Promise<void> {
		const sub = pushable(id);
		if (!sub) return;
		const settings = opts.settings(sub);
		const profile = opts.profile(id);
		const { facts } = job;
		if (skipRestricted(id, settings, facts, pushKind, job.current?.())) return;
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
				sourceKey: sub.identity.sourceKey,
				cardSkin: settings.cardSkin,
				cardSkinKnobs: settings.cardSkinKnobs,
				pushKind,
				extras: job.extras,
				label: `sub=${id}`,
			},
			{
				renderer: opts.renderer() ?? null,
				send: async (groups, type, extras) => {
					const target = pushable(id);
					if (!target || queues.get(id)?.gate !== gate) {
						log.debug(logText("log.live.pushIneligible"), {
							event: "live.push_ineligible",
							subscriptionId: id,
						});
						return;
					}
					const current = job.current?.();
					if (job.current && !current) {
						log.debug(logText("log.live.pushSessionChanged"), {
							event: "live.push_session_changed",
							subscriptionId: id,
							phase: "rendering",
						});
						return;
					}
					// 出卡期间可能才收到观看限制，发送前按同一场的最新状态再检查一次。
					if (skipRestricted(id, opts.settings(target), facts, pushKind, current)) return;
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
	function streamingCard(id: string, current: () => LiveSession | undefined): CardJob | undefined {
		const session = current();
		if (!session) {
			log.debug(logText("log.live.pushSessionChanged"), {
				event: "live.push_session_changed",
				subscriptionId: id,
				phase: "queued",
			});
			return undefined;
		}
		const row = opts.table.get(id);
		const details = row?.details ?? session.lastDetails;
		if (!details) {
			log.debug(logText("log.live.pushDetailsMissing"), {
				event: "live.push_details_missing",
				subscriptionId: id,
			});
			return undefined;
		}
		const startedAt = millisOf(session.startedAt) ?? row?.startedAt;
		return {
			status: "streaming",
			textKind: "liveStreaming",
			facts: details,
			startedAt,
			time: startedAt === undefined ? "" : formatDuration(startedAt, now()),
			fans: opts.profile(id)?.followers,
			current,
		};
	}

	function start(current: () => LiveSession, details: LiveDetails): void {
		const session = current();
		const id = session.subscriptionId;
		const startedAt = millisOf(session.startedAt);
		enqueue(id, LivePushKind.LiveStart, () => ({
			status: "start",
			current,
			textKind: "liveStart",
			facts: details,
			startedAt,
			time:
				startedAt === undefined ? "" : formatDuration(startedAt, Date.parse(session.detectedAt)),
			fans: session.followersAtStart,
		}));
	}

	function end(sub: Subscription, settings: LiveSettings, change: EndChange): void {
		const id = change.subscriptionId;
		const session = change.kind === "end" ? change.session : undefined;
		// 信号没带的格用这一场最后一份状态补;开播时刻先认 BN 自己记着的(决策 56)。
		const facts: LiveDetails = { ...defined(session?.lastDetails), ...defined(change.details) };
		// 场次已吸收下播时的权限，断流等待中还可能再次更新。原信号只保留当时的值。
		if (session?.lastDetails?.isRestricted !== undefined)
			facts.isRestricted = session.lastDetails.isRestricted;
		// 回顾会同步读取弹幕并启动总结，必须在排队出卡之前就检查限制。
		if (skipRestricted(id, settings, facts, LivePushKind.LiveEnd)) return;
		const startedAt = millisOf(session?.startedAt) ?? millisOf(change.reportedStartedAt);
		const endedAt = Date.parse(change.endedAt);
		const duration = startedAt === undefined ? undefined : formatDuration(startedAt, endedAt);
		const dateLabel = change.endedAt.slice(0, 10);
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
		enqueue(id, LivePushKind.LiveEnd, () => ({
			status: "end",
			textKind: "liveEnd",
			facts,
			startedAt,
			endedAt,
			time: duration ?? "",
			fansChanged,
			extras,
		}));
	}

	return {
		pushable,
		start,
		streaming(id: string, kind: StreamingKind, current: () => LiveSession | undefined) {
			enqueue(id, kind, () => streamingCard(id, current));
		},
		end,
		stopSource(sourceKey: string) {
			for (const [id, queue] of queues) {
				if (queue.sourceKey === sourceKey) queues.delete(id);
			}
		},
		cancel(id: string) {
			queues.delete(id);
		},
		dispose() {
			disposed = true;
			queues.clear();
		},
	};
}
