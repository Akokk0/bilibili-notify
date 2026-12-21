import {
	type DeliveryResult,
	type Failure,
	type FeatureKey,
	fail,
	type HistoryEntry,
	type HistoryRowIdentity,
	type Logger,
	type NotificationPayload,
	ok,
	type Result,
	type ServiceContext,
} from "@bilibili-notify/internal";
import { logText, t as serverText } from "../i18n/index.js";
import type { RepushMessage, RepushStore } from "./repush-store.js";
import { originalCount, repushDenial, unsentIndices } from "./repush.js";
import type { HistoryStore } from "./store.js";

/**
 * **人工重推的执行器**(ADR-0017)。
 *
 * 🔴 **立刻回,后台跑。** 发送层的 `sendToTarget` 光退避就最长约 190s(3→6→12→24→48→96),
 * 一行补 N 条就是 190s × N —— HTTP 请求绝不能同步等着。按下按钮立刻回一句「收到」,
 * 消息一条条补,每补一条就往历史行里追加、`history-updated` 推到面板,那条路早就通着。
 *
 * **发送口固定注入 `PushRouter.sendToTarget`**,因为它恰好就是定案里那三条闸的交汇点:
 *
 * - 自带退避重试 → 目标不可达不挡(决策 12),那正是重推要解决的东西;
 * - 每次重试前复检 routing → 用户已经取消了就停(决策 10),与入口那道闸同源;
 * - 静音 / 免扰 / 特性总开关三道都在它**上游**的 `PushRouter.push` 里(交进来时判一次)→ 走这条路
 *   它们天然不参与(决策 11:这是主人此刻按下的显式动作,不是推送链路的自动任务)。
 *
 * 进程在补到一半时退出,那几条就停在那儿 —— 行里如实记着补到哪,按钮照样能再按
 * (决策 18)。不做「失败 N 次后禁用」。
 */

/** 补哪些:`all` = 整行从头再发一遍(含已经送达的);`missing` = 只补没到的。 */
type RepushMode = "all" | "missing";

/**
 * 补一行的结果(ADR-0026 的结果形状)。放行回 `count` = 这一趟要补几条;拒了回码与**给人看的**那句:
 * `not_found` = 这一行压根不存在(端点回 404),`conflict` = 有这一行但现在补不了(409)。
 * 契约上的 `HistoryRepushResponse` 是同一个形状。
 */
type RepushStartResult = Result<{ count: number }>;

export interface RepushRunner {
	/**
	 * 开始补一行。**立刻返回** —— 真正的发送在后台跑,进度经 `history-updated` 回面板。
	 */
	start(rowId: string, createdAt: string, mode: RepushMode): Promise<RepushStartResult>;
	/**
	 * 这一行**现在**能不能补 —— 不能就回 `conflict` 和一句拒绝理由,`null` = 能。面板拿它决定
	 * 按钮灰不灰并写上原因(决策 9:灰掉并说明,而不是藏起来 —— 藏掉的话主人要么以为这行没失败过,
	 * 要么以为功能坏了)。
	 *
	 * 与 `start` 同一道闸,只多问一句「原件还在吗」;查的是文件在不在,不读图。
	 */
	canRepush(entry: HistoryEntry): Promise<Failure | null>;
	/** 这一行正在补吗。闸与面板共用这一个答案。 */
	isRunning(rowId: string): boolean;
}

export interface CreateRepushRunnerOptions {
	history: Pick<HistoryStore, "findRow" | "appendToRow">;
	repush: RepushStore;
	/**
	 * 把一条消息发给一个目标。**约定注入 `PushRouter.sendToTarget`**(见文件头:
	 * 那三条闸就是靠选它而自动满足的)。
	 */
	send(
		targetId: string,
		payload: NotificationPayload,
		routing: { subscriptionId: string; feature: FeatureKey },
	): Promise<DeliveryResult>;
	/** 这条订阅(按订阅自己的 id)这把特性键**当前**路由到哪些目标。 */
	routedTargets(subscriptionId: string, feature: FeatureKey): readonly string[];
	/**
	 * 行上记的订阅**现在**是哪一条,回它的 id(ADR-0019 决策 50 / 73):先按 `subscriptionId` 找,
	 * 找不到再按身份找(`identity` 的来源键 + 外部 id 两格一起比,绝不跨来源)—— 删了又重加的 UP,
	 * 旧历史照样能重推。都找不到回 undefined。
	 */
	currentSubscriptionOf(row: HistoryRowIdentity): string | undefined;
	groupSignal(subscriptionId: string): AbortSignal | undefined;
	/** 目标与它所属的连接都还启用着(`dispatcher.isEnabled`)。 */
	targetEnabled(targetId: string): boolean;
	logger: Logger;
	/**
	 * 宿主的关停接线。后台补发登记进 `track`(关停等它把手上这条写回历史行再让写道关门);
	 * `signal` 一中止,补发停在手上这一条 —— 一行补 N 条、每条最长退避约 190s,关停不能靠预算硬等。
	 */
	serviceCtx: Pick<ServiceContext, "track" | "signal">;
}

/** 原件不在了(保留期到了、或者当初就没写成)。两处都说这一句。 */
const snapshotGone = () => serverText("service.history.repush-runner.text.1");

export function createRepushRunner(opts: CreateRepushRunnerOptions): RepushRunner {
	/**
	 * 正在补的行。挡在**服务端**而不是只靠前端的禁用态(决策 13)—— 两个标签页前端
	 * 管不着彼此,而后果是真的往群里多发一条。
	 */
	const running = new Set<string>();

	/** 闸那一半 —— `start` 与 `canRepush` 共用,免得两处各判各的、慢慢漂开。 */
	const groupPaused = () => fail("conflict", serverText("history.groupPaused"));
	function gate(entry: HistoryEntry, busy = running.has(entry.id)): Failure | null {
		const subscriptionId = opts.currentSubscriptionOf(entry);
		if (subscriptionId && opts.groupSignal(subscriptionId)?.aborted) return groupPaused();
		return repushDenial({
			entry,
			// 解析不到当前订阅 = 订阅已经没了,按「路由是空」处理:拒绝理由还是「路由里把它去掉了」那句。
			routedTargets:
				subscriptionId === undefined ? [] : opts.routedTargets(subscriptionId, entry.feature),
			targetEnabled: entry.targetId !== null && opts.targetEnabled(entry.targetId),
			running: busy,
		});
	}

	async function canRepush(entry: HistoryEntry): Promise<Failure | null> {
		const denial = gate(entry);
		if (denial) return denial;
		return (await opts.repush.has(entry.id, entry.createdAt))
			? null
			: fail("conflict", snapshotGone());
	}

	async function start(
		rowId: string,
		createdAt: string,
		mode: RepushMode,
	): Promise<RepushStartResult> {
		if (running.has(rowId)) return fail("conflict", serverText("service.history.repush.text.6"));
		running.add(rowId);
		let sending = false;
		try {
			const entry = await opts.history.findRow(rowId, createdAt);
			if (!entry) return fail("not_found", serverText("service.history.repush-runner.text.2"));

			const denial = gate(entry, false);
			if (denial) return denial;

			// 原件与行**按身份号**对表,不是按 messages.length —— 行会随着每次重推变长。
			const id = opts.currentSubscriptionOf(entry);
			const groupSignal = id ? opts.groupSignal(id) : undefined;
			const signal = groupSignal
				? AbortSignal.any([opts.serviceCtx.signal, groupSignal])
				: opts.serviceCtx.signal;
			const snapshot = await opts.repush.load(rowId, createdAt, originalCount(entry.messages));
			if (groupSignal?.aborted) return groupPaused();
			if (!snapshot) return fail("conflict", snapshotGone());

			const indices =
				mode === "all" ? snapshot.messages.map((_, i) => i) : unsentIndices(entry.messages);

			opts.serviceCtx.track(
				run(entry, createdAt, snapshot.messages, indices, signal)
					.catch((err) => {
						// 追进历史行失败(写道关了、盘满了)—— 以前这条 promise 没人接,是一次 unhandledRejection。
						opts.logger.warn(logText("log.history.repushAborted"), { rowId, error: err });
					})
					.finally(() => running.delete(rowId)),
			);
			sending = true;
			return ok({ count: indices.length });
		} finally {
			if (!sending) running.delete(rowId);
		}
	}

	/**
	 * 一条条补。**一条失败即中止后续条** —— 照搬本来的推送语义:失败后大概率继续失败,
	 * 而且每条还要再等一轮最长 190s 的退避;剩下那几条本来就还在行里躺着,下次按按钮
	 * 照样补得到(决策 18)。
	 *
	 * 每补一条就立刻写回历史,不攒到最后:面板上看得见进度,而且进程半路退出时已经补上
	 * 的那几条不会丢。
	 *
	 * 关停(`signal` 中止)时停在手上这一条:已经发出去的照样写回行里(消息出了网、行里不记的话
	 * 按钮会让它再发一遍),之后的不再发 —— 它们本来就还躺在行里,下次按按钮照样补得到。
	 */
	async function run(
		entry: HistoryEntry,
		createdAt: string,
		messages: readonly RepushMessage[],
		indices: readonly number[],
		signal: AbortSignal,
	): Promise<void> {
		const targetId = entry.targetId;
		if (targetId === null) return;
		let latest: HistoryEntry | null = null;
		for (const i of indices) {
			if (signal.aborted) break;
			const m = messages[i];
			if (!m) continue;
			// 每条都现解析一次「现在是哪条订阅」,闸是在按按钮那一刻判的,补的途中订阅可能又变了。
			// 解析不到就沿用行上记的那个 id —— 它已经不在任何订阅上了,发送层的 routing 复检当场
			// 放弃并说明原因,结果照样追进行里(与闸那边一样落到「路由是空」那一档)。
			const subscriptionId = opts.currentSubscriptionOf(entry) ?? entry.subscriptionId;
			let result: DeliveryResult;
			try {
				result = await opts.send(targetId, m.payload, {
					subscriptionId,
					feature: entry.feature,
				});
			} catch (err) {
				// 发送层自己不抛,但注入进来的东西不是我们能打包票的。吞掉会让这一趟
				// 静默停住、行上什么都不留,主人只看得见「点了没反应」。抛错算 bug(ADR-0026 决策 1):
				// 抛错前可能已经发出:按「结果不明」记进行里,并留一条 error 日志。
				const message = err instanceof Error ? err.message : String(err);
				opts.logger.error(logText("log.history.repushSenderThrew"), {
					rowId: entry.id,
					messageIndex: i,
					error: err,
				});
				result = fail("indeterminate", message);
			}
			// 关停唤醒的确定失败不伪记为目标故障；成功与结果不明必须写回，
			// 后者可能已经发出，漏记会让重启后的人工补发再次发送它。
			if (!result.ok && result.code !== "indeterminate" && signal.aborted) break;
			latest = await opts.history.appendToRow(entry.id, createdAt, [
				{ payload: m.payload, role: m.role, result, repushOf: i },
			]);
			if (!result.ok) {
				opts.logger.info(logText("log.history.repushStopped"), {
					rowId: entry.id,
					messageIndex: i,
					code: result.code,
					message: result.message,
				});
				break;
			}
		}
		// 决策 5、6:行里一条没发的都不剩了才删原件。只补了一部分、又失败了、或者补到一半被关停
		// 打断的留着,按钮还得能再按 —— 与闸同一个判据,不看行的状态(本体补完、附加项还被挡着的
		// 行已经是 delivered)。
		if (latest && unsentIndices(latest.messages).length === 0) {
			await opts.repush.drop(entry.id, createdAt);
		}
	}

	return { start, canRepush, isRunning: (rowId) => running.has(rowId) };
}
