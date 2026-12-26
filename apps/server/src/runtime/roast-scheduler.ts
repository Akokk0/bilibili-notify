import {
	type FailureCode,
	isTargetPaused,
	type Logger,
	type NotificationPayload,
	type RoastSchedule,
	type Subscription,
	type SubscriptionGroup,
	timezoneOffsetMinutes,
} from "@bilibili-notify/internal";
/**
 * 定时锐评调度器 —— 两条线:全局一条榜单周报,每位 UP 各一条单人锐评(B 站与拓展订阅都有,按订阅 id
 * 排、跑、发 —— ADR-0020 决策 14 / 18)。
 *
 * 与手动推送最大的差别是**没人在场**。手动推送失败了主人当场就看见了;定时这条路
 * 上,生成不出来、群把机器人踢了、审批没人理,全都发生在没人看着的时候。所以每条
 * 不顺的路都得有个交代 —— 要么私聊说清原因,要么至少落一条日志,绝不能只是安静地
 * 什么都没发生(主人只会以为这周的周报又没来)。
 *
 * 周期与数据范围是解耦的两个配置:`cron` 定何时发,`days` 定统计多少天。不预设
 * 周报 / 月报 / 季报这类组合。
 */
import { CronJob } from "cron";
import { logText, t } from "../i18n/index.js";
import {
	type BoardLike,
	buildRoastPayload,
	deliverRoast,
	type RoastDeliverDeps,
	type SoloLike,
} from "../stats/roast-deliver.js";
import {
	generateBoardRoast,
	generateSoloRoast,
	type OverviewFetcher,
	type RoastGenDeps,
} from "../stats/roast-generate.js";
import { roastSubjectName } from "../stats/roast-subject.js";
import type { RoastDraftStore } from "./roast-draft-store.js";

export interface CreateRoastSchedulerOptions {
	deps: RoastGenDeps & RoastDeliverDeps;
	drafts: RoastDraftStore;
	logger: Logger;
	fetchOverview: OverviewFetcher;
	/**
	 * 私聊主人。**失败只该被吞掉** —— 通知是锦上添花,发不出去不能把这一轮的
	 * 生成结果或后续步骤一起带走(通知失败不能中断业务本身)。
	 */
	tellMaster: (text: string) => Promise<void>;
	/**
	 * 私聊主人一条**完整消息**(可能带图)。审批预览走它 —— 要主人过目的东西必须
	 * 是将来真发出去的那一份,只私聊一段文字、群里却收到一张信息更多的卡片,那个
	 * 「过目」就是假的。同样,发不出去只该被吞掉。
	 */
	tellMasterPayload: (payload: NotificationPayload) => Promise<void>;
}

/**
 * 一轮跑完的结论。
 *
 * cron 那条路**不看**它(到点自动跑,结论落日志与私聊就够了),它是给面板上的
 * 「试一次」按钮用的 —— 点了之后总得回答「成了没、发给了谁、还是在等我批」,
 * 而落进日志的结论对着浏览器的人是看不见的。
 */
export type RoastRunResult =
	/** 一个推送目标都没配,连模型都没调。 */
	| { kind: "no-targets" }
	/** 生成这一步就没过去(AI 没开、数据不够、模型报错…)。 */
	| { kind: "gen-failed"; code: FailureCode; message: string }
	/** 审批开着:已经生成并私聊给主人了,群里还没发。 */
	| { kind: "pending-approval"; draftId: string }
	/** 发了。`failed` 非空表示部分目标没成 —— 那也算发过了,不是整轮失败。 */
	| {
			kind: "sent";
			mode: "text" | "image";
			sent: number;
			/** 因停用而跳过的目标 —— 不算失败,面板上单独说一句。 */
			skipped: string[];
			failed: Array<{ targetId: string; message: string }>;
	  };

export interface RoastScheduler {
	start(): void;
	stop(): void;
	/** 重读配置,增删改各条 job。config-changed / subscription-changed 后调。 */
	reconcile(): void;
	/**
	 * 立刻跑一次榜单周报。cron 到点调它,面板的「试一次」和测试也直接调它。
	 *
	 * `days` 只覆盖统计天数(私聊里 `/report 14` 用),其余照配置走;不传 = 全按配置。
	 */
	runBoardOnce(days?: number): Promise<RoastRunResult>;
	/** 立刻跑一次某条订阅的单人锐评(两支订阅都行)。 */
	runSoloOnce(subscriptionId: string): Promise<RoastRunResult>;
	/**
	 * 把一份**已经获批**的草稿发出去。审批指令链路调它。
	 *
	 * 目标取草稿里那份快照而不是重读配置 —— 主人点头的是「这份内容发给这些人」。
	 */
	deliverApproved(draft: {
		kind: "board" | "solo";
		subscriptionId?: string;
		days: number;
		targets: string[];
		result: unknown;
	}): Promise<void>;
}

/**
 * 统计窗口的日界按设置里的全局时区切 —— 服务端没有浏览器可问(面板与统计读口那边由请求带
 * `tzOffset`)。偏移取「此刻」那一个,窗口里跨夏令时的那一天会差一小时,与浏览器同一口径。
 */
function reportDayOffset(deps: Pick<RoastGenDeps, "store">): number {
	return timezoneOffsetMinutes(deps.store.getGlobals().timezone, new Date());
}

export function createRoastScheduler(opts: CreateRoastSchedulerOptions): RoastScheduler {
	const { deps, drafts, logger, fetchOverview } = opts;
	/** 榜单那条。key 恒为 BOARD_KEY,与 per-UP 的订阅 id 同居一张表便于统一 reconcile。 */
	const BOARD_KEY = "@board";
	const jobs = new Map<string, { cron: string; timezone: string; job: CronJob }>();
	let stopped = false;

	/** 通知主人,发不出去只记一句 —— 见 tellMaster 的说明。 */
	async function tell(text: string): Promise<void> {
		try {
			await opts.tellMaster(text);
		} catch (err) {
			logger.warn(logText("log.roast.notifyFailed"), { error: err });
		}
	}

	/** 同上,但发的是完整消息(审批预览)。 */
	async function tellPayload(payload: NotificationPayload): Promise<void> {
		try {
			await opts.tellMasterPayload(payload);
		} catch (err) {
			logger.warn(logText("log.roast.previewFailed"), { error: err });
		}
	}

	/**
	 * 一条流水线跑一趟。
	 *
	 * `label` 只进私聊,用来区分是榜单还是哪位 UP —— 主人收到「这周没发」时
	 * 得知道说的是哪一条。
	 */
	async function runOnce(
		kind: "board" | "solo",
		cfg: RoastSchedule,
		label: string,
		subscriptionId?: string,
	): Promise<RoastRunResult> {
		if (stopped)
			return { kind: "gen-failed", code: "unavailable", message: t("roastScheduler.stopped") };

		// 一个目标都没配、或配的全都停用了 —— 先拦住,别白调一次模型再把结果扔掉。
		// 两句话分开说:「没配」和「都停用了」对主人是两件事,后者他明明配过。
		if (cfg.targets.length === 0) {
			logger.warn(logText("log.roast.noTargets"), { kind, subscriptionId });
			if (cfg.notifyOnError) await tell(t("roastScheduler.noTargets", { label }));
			return { kind: "no-targets" };
		}
		if (allTargetsPaused(cfg.targets)) {
			logger.warn(logText("log.roast.targetsPaused"), { kind, subscriptionId });
			if (cfg.notifyOnError) await tell(t("roastScheduler.allTargetsPaused", { label }));
			return { kind: "no-targets" };
		}

		const signal = subscriptionId
			? deps.runtime.pipeline?.push.groupSignal(subscriptionId)
			: undefined;
		if (signal?.aborted) return paused();
		const gen =
			kind === "board"
				? await generateBoardRoast(deps, {
						days: cfg.days,
						tz: reportDayOffset(deps),
						fetchOverview,
					})
				: await generateSoloRoast(deps, {
						subscriptionId: subscriptionId ?? "",
						days: cfg.days,
						tz: reportDayOffset(deps),
						fetchOverview,
					});

		const isPausedNow =
			subscriptionId !== undefined &&
			(isPausedGroup(findGroup(subscriptionId)) ||
				Boolean(findSub(subscriptionId)?.subscriptionGroupId));
		if (signal?.aborted || isPausedNow) return paused();
		if (!gen.ok) {
			// 失败自带给人看的话(码与话在 roast-generate.ts 产生的地方定好);这里只取话。
			logger.warn(logText("log.roast.generationFailed"), {
				kind,
				subscriptionId,
				code: gen.code,
				message: gen.message,
			});
			// 「这周没发」后面必须跟得上原因,否则主人对着沉默猜。
			if (cfg.notifyOnError)
				await tell(t("roastScheduler.generationFailed", { label, message: gen.message }));
			return { kind: "gen-failed", code: gen.code, message: gen.message };
		}

		// 审批开着:先落草稿,等主人点头。**目标是此刻的快照** —— 他点头的是
		// 「这份内容发给这些人」,审批期间改了配置也该按当初那几个群发。
		if (cfg.approval) {
			const draft = await drafts.add({
				kind,
				subscriptionId,
				days: cfg.days,
				targets: cfg.targets,
				result: gen.result,
			});
			if (signal?.aborted) {
				await drafts.take(draft.id);
				return paused();
			}
			logger.info(logText("log.roast.awaitingApproval"), {
				kind,
				subscriptionId,
				draftId: draft.id,
			});

			// 私聊里**必须带上正文** —— 曾经这条消息只有「已经生成好了」加一个编号,
			// 主人对着它只能盲批,审批这功能整个是假的。而且发的是渲染好的那一份
			// (出图就发图),不是文字复述:批的和发的得是同一个东西。
			const preview = await buildRoastPayload(deps, {
				kind,
				result: gen.result as BoardLike | SoloLike,
				days: cfg.days,
			});
			if (signal?.aborted) return paused();
			const guide = t("roastScheduler.approvalGuide", { label, draftId: draft.id });
			await tellPayload(
				preview.payload.kind === "image"
					? { ...preview.payload, caption: `${preview.text}\n\n${guide}` }
					: { kind: "text", text: `${preview.text}\n\n${guide}` },
			);
			return { kind: "pending-approval", draftId: draft.id };
		}

		return await deliverAndReport(
			kind,
			gen.result as BoardLike | SoloLike,
			cfg,
			label,
			subscriptionId,
		);
	}

	/** 发送 + 善后(部分失败汇总、抄送)。审批通过后也走这里,所以单独成函数。 */
	async function deliverAndReport(
		kind: "board" | "solo",
		result: BoardLike | SoloLike,
		cfg: Pick<RoastSchedule, "days" | "targets" | "notifyOnError">,
		label: string,
		subscriptionId?: string,
	): Promise<RoastRunResult> {
		const out = await deliverRoast(deps, {
			scheduled: true,
			scheduledSubscriptionId: subscriptionId,
			kind,
			result,
			days: cfg.days,
			targetIds: cfg.targets,
		});

		// 跳过的(停用)只进日志,不进通知:停用是主人自己按的,不是「没发出去」。
		const skipped = out.skipped.length;
		if (out.failed.length > 0) {
			const detail = out.failed
				.map((f) =>
					t("roastScheduler.deliveryFailure", { targetId: f.targetId, message: f.failure.message }),
				)
				.join("\n");
			logger.warn(logText("log.roast.deliveryFailed"), {
				kind,
				subscriptionId,
				skipped,
				failures: out.failed.map((f) => ({
					targetId: f.targetId,
					code: f.failure.code,
					message: f.failure.message,
				})),
			});
			// 管线自己已经退避重试过了,到这儿就是终局 —— 说清哪些没成即可。
			if (cfg.notifyOnError) {
				await tell(
					t("roastScheduler.delivered", {
						label,
						sent: out.sent.length,
						failed: out.failed.length,
						detail,
					}),
				);
			}
		} else {
			logger.info(logText("log.roast.delivered"), {
				kind,
				subscriptionId,
				sent: out.sent.length,
				mode: out.mode,
				skipped,
			});
		}

		return {
			kind: "sent",
			mode: out.mode,
			sent: out.sent.length,
			skipped: out.skipped,
			// 这一轮的结局里每个没成的目标只带原话(contract 的 `RoastRunResult`);码留在投递那层。
			failed: out.failed.map((f) => ({ targetId: f.targetId, message: f.failure.message })),
		};
	}

	/**
	 * 配置的目标是不是**全都**停用了。悬空的 id(目标已删)不算停用 —— 它会走到投递层按
	 * 老样子报失败,这里只管「主人把勾着的群都关了」这一种情况。
	 */
	function allTargetsPaused(ids: readonly string[]): boolean {
		const byId = new Map(deps.store.getTargets().map((target) => [target.id, target]));
		const connections = deps.store.getConnections();
		return ids.every((id) => {
			const target = byId.get(id);
			return target !== undefined && isTargetPaused(target, connections);
		});
	}

	/** 审批通过后把这份草稿发出去。指令链路调它。 */
	async function deliverApproved(draft: {
		kind: "board" | "solo";
		subscriptionId?: string;
		days: number;
		targets: string[];
		result: unknown;
	}): Promise<void> {
		let cfg: RoastSchedule | undefined;
		let label: string;
		if (draft.kind === "board") {
			cfg = boardConfig();
			label = t("roastScheduler.boardLabel");
		} else {
			const group = findGroup(draft.subscriptionId ?? "");
			if (group) {
				if (!group.enabled) return;
				cfg = group.roastSchedule;
				label = soloGroupLabel(group);
			} else {
				const sub = findSub(draft.subscriptionId ?? "");
				if (sub?.subscriptionGroupId) return;
				cfg = sub?.roastSchedule;
				// 批下来之前订阅被删了:名字对不上,只好写「这份锐评」。
				label = sub ? soloLabel(sub) : t("roastScheduler.approvedLabel");
			}
		}
		await deliverAndReport(
			draft.kind,
			draft.result as BoardLike | SoloLike,
			{
				days: draft.days,
				// 草稿里记的是生成那一刻的目标,不重读配置。
				targets: draft.targets,
				notifyOnError: cfg?.notifyOnError ?? true,
			},
			label,
			draft.subscriptionId,
		);
	}

	function boardConfig(): RoastSchedule {
		return deps.store.getGlobals().roastSchedule;
	}

	function readGroups(): SubscriptionGroup[] {
		return typeof deps.store.getSubscriptionGroups === "function"
			? deps.store.getSubscriptionGroups()
			: [];
	}

	function findGroup(id: string): SubscriptionGroup | undefined {
		return readGroups().find((g) => g.id === id);
	}

	function isPausedGroup(group: SubscriptionGroup | undefined): boolean {
		return Boolean(group && !group.enabled);
	}

	function soloGroupLabel(group: SubscriptionGroup): string {
		return t("roastScheduler.soloLabel", { name: group.name });
	}

	/** 单人锐评两支订阅都有(ADR-0020 决策 14),按订阅 id 认。 */
	function findSub(subscriptionId: string): Subscription | undefined {
		return deps.store.getSubscriptions("effective").find((s) => s.id === subscriptionId);
	}

	/**
	 * 日志与私聊里这条单人锐评叫什么:与生成、投递同一条名字链(`roast-subject.ts`)。从前 B 站这里读别名,
	 * 别名退役(ADR-0021 决策 16)后统一走资料名。
	 */
	function soloLabel(sub: Subscription): string {
		return t("roastScheduler.soloLabel", { name: roastSubjectName(deps, sub) });
	}

	/**
	 * 建一条 cron。
	 *
	 * `new CronJob` 对无法解析的表达式**同步抛错**,而 cron 是配置页上的自由文本框
	 * —— 不 catch 的话一个手滑的表达式能让整个独立端在启动 / reconcile 期崩掉
	 * (profile-refresh 与 dynamic-poller 都为同一件事留过注释)。
	 */
	function arm(key: string, cron: string, onTick: () => void): void {
		try {
			const timezone = deps.store.getGlobals().timezone;
			const job = new CronJob(cron, onTick, null, false, timezone);
			job.start();
			jobs.set(key, { cron, timezone, job });
			logger.info(logText("log.roast.scheduled"), { key, cron });
		} catch (err) {
			logger.error(logText("log.roast.cronInvalid"), { key, cron, error: err });
		}
	}

	/**
	 * 期望的排程表:key → { cron, 触发时干什么, 日志用的名字 }。
	 *
	 * `run` 的返回值这里**故意丢掉**(`Promise<unknown>`)—— 结论是给「试一次」按钮
	 * 看的,cron 到点自动跑时没人在场,该说的话已经落进日志与私聊了。
	 */
	function desired(
		subscriptions: readonly Subscription[],
		groups: readonly SubscriptionGroup[],
	): Map<string, { cron: string; run: () => Promise<unknown> }> {
		const out = new Map<string, { cron: string; run: () => Promise<unknown> }>();
		const board = deps.store.getGlobals().roastSchedule;
		if (board?.enabled) {
			out.set(BOARD_KEY, {
				cron: board.cron,
				run: runBoardOnce,
			});
		}
		for (const sub of subscriptions) {
			// 入组期间暂停成员自己的单人定时锐评；移出/解散后自动恢复。
			if (sub.subscriptionGroupId) continue;
			const s = sub.roastSchedule;
			if (!s?.enabled) continue;
			out.set(sub.id, {
				cron: s.cron,
				run: () => runSoloOnce(sub.id),
			});
		}
		for (const group of groups) {
			if (!group.enabled || !group.roastSchedule?.enabled) continue;
			out.set(group.id, {
				cron: group.roastSchedule.cron,
				run: () => runSoloOnce(group.id),
			});
		}
		return out;
	}

	async function runBoardOnce(days?: number): Promise<RoastRunResult> {
		const cfg = boardConfig();
		// 只覆盖 days,目标与出错通知照旧走配置 —— 主人在私聊里说的是「统计多少天」,
		// 不是「这次发给谁」。cron 那条调用不传,行为逐字不变。
		return await runOnce(
			"board",
			days === undefined ? cfg : { ...cfg, days },
			t("roastScheduler.boardLabel"),
		);
	}

	function paused(): RoastRunResult {
		return { kind: "gen-failed", code: "unavailable", message: t("roastScheduler.groupPaused") };
	}

	async function runSoloOnce(subscriptionId: string): Promise<RoastRunResult> {
		const group = findGroup(subscriptionId);
		if (group) {
			if (!group.enabled) return paused();
			return await runOnce("solo", group.roastSchedule, soloGroupLabel(group), group.id);
		}
		const sub = findSub(subscriptionId);
		if (!sub) {
			// 订阅在这一轮之间被删掉了。reconcile 会撤掉这条 job,这里只是兜底。
			logger.debug(logText("log.roast.subscriptionMissing"), { subscriptionId });
			return {
				kind: "gen-failed",
				code: "not_found",
				message: t("roastScheduler.subscriptionMissing"),
			};
		}
		if (sub.subscriptionGroupId) return paused();
		return await runOnce("solo", sub.roastSchedule, soloLabel(sub), sub.id);
	}

	function reconcile(): void {
		if (stopped) return;
		const subscriptions = deps.store.getSubscriptions("effective");
		const groups = readGroups();
		const want = desired(subscriptions, groups);
		// 审批草稿会跨重启保留:入组成员的旧单人草稿、以及已暂停聚合的待审草稿一并撤销。
		const revokeIds = new Set<string>([
			...subscriptions.filter((s) => Boolean(s.subscriptionGroupId)).map((s) => s.id),
			...groups.filter((g) => !g.enabled).map((g) => g.id),
		]);
		if (revokeIds.size) {
			for (const draft of drafts.list()) {
				if (draft.kind !== "solo" || !draft.subscriptionId || !revokeIds.has(draft.subscriptionId))
					continue;
				deps.runtime.serviceCtx.track(
					drafts
						.take(draft.id)
						.then(() => undefined)
						.catch((error) => {
							logger.warn(logText("log.host.draftSweepFailed"), { error });
						}),
				);
			}
		}
		// 撤掉已经不该存在的,以及 cron 变了的(变了的下面会重建)。
		for (const [key, cur] of jobs) {
			const next = want.get(key);
			if (!next || next.cron !== cur.cron || deps.store.getGlobals().timezone !== cur.timezone) {
				cur.job.stop();
				jobs.delete(key);
				if (!next) logger.info(logText("log.roast.unscheduled"), { key });
			}
		}
		for (const [key, w] of want) {
			if (jobs.has(key)) continue;
			// **catch 不能省**。cron 的回调是同步签名,裸 `void w.run()` 把一个
			// rejected promise 扔进了空气里 —— 而独立端装了 unhandledRejection
			// 处理器,它会**直接关掉整个进程**。也就是说草稿落盘失败、私聊通道抛错
			// 这类小事,会让整个服务停摆。
			//
			// 一轮要生成、落草稿、发群:登记进 track,关停等这一轮收尾(草稿库才能安心关门)。
			arm(key, w.cron, () => {
				deps.runtime.serviceCtx.track(
					w.run().then(
						() => undefined,
						(err) => {
							logger.error(logText("log.roast.runFailed"), { key, error: err });
						},
					),
				);
			});
		}
	}

	return {
		start() {
			stopped = false;
			reconcile();
		},
		stop() {
			stopped = true;
			for (const { job } of jobs.values()) job.stop();
			jobs.clear();
		},
		reconcile,
		runBoardOnce,
		runSoloOnce,
		deliverApproved,
	};
}
