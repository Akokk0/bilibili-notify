import {
	createSerialGate,
	createSerialQueue,
	type ExtensionReportKind,
	type ExtensionReportValue,
	type Logger,
	type PostImage,
	type SerialGate,
	type SourceContext,
	SUBSCRIPTION_POST_IMAGES_MAX,
} from "@bilibili-notify/internal";
import { logText } from "../i18n/index.js";

// 图库按整份文件读取。创作者并行后，单个来源同时读取的作品图片仍以一份图集为限。
// 只约束上报，群聊链接解析不排在作品后面。
function limitReportImages(read: (ref: string) => Promise<PostImage>, signal: AbortSignal) {
	let available = SUBSCRIPTION_POST_IMAGES_MAX;
	const waiting: Array<() => void> = [];
	signal.addEventListener(
		"abort",
		() => {
			for (const wake of waiting.splice(0)) wake();
		},
		{ once: true },
	);
	return async (ref: string, current: () => boolean): Promise<PostImage> => {
		if (!current()) return { ref };
		if (available > 0) available--;
		else await new Promise<void>((resolve) => waiting.push(resolve));
		if (signal.aborted) return { ref };
		try {
			// 排队期间作品可能已失效。即使跳过读取也要把刚拿到的名额交给下一张。
			if (!current()) return { ref };
			return await read(ref);
		} finally {
			const next = waiting.shift();
			if (next) next();
			else available++;
		}
	};
}

/** 一个来源一份。校验在适配层，队列只负责交付顺序、失效和读图并发。 */
export function createExtensionReportQueue({
	logger,
	signal,
	admit,
	readImage,
}: {
	logger: Logger;
	signal: AbortSignal;
	admit: <K extends ExtensionReportKind>(
		kind: K,
		externalId: string,
		report: unknown,
	) => { externalId: string; value: ExtensionReportValue<K> } | undefined;
	readImage: (ref: string) => Promise<PostImage>;
}) {
	// 两条队都按创作者串行。直播、互动和资料保持相对顺序，作品读图不挡它们。
	const posts = new Map<string, { gate: SerialGate; pending: number }>();
	let subscriptions: SourceContext["subscriptions"] = () => [];
	const realtime = createSerialQueue();
	const pendingLiveReports = new Map<string, { tail: Promise<void> }>();

	function watchSubscriptions(ctx: SourceContext) {
		subscriptions = () => ctx.subscriptions();
		const watch = ctx.onSubscriptionsChanged(() => {
			if (!posts.size) return;
			const active = new Set(
				ctx
					.subscriptions()
					.filter((s) => s.features.has("post"))
					.map((s) => s.externalId),
			);
			for (const id of posts.keys()) if (!active.has(id)) posts.delete(id);
		});
		signal.addEventListener(
			"abort",
			() => {
				watch.dispose();
				subscriptions = () => [];
				posts.clear();
			},
			{ once: true },
		);
	}

	function claimPostLane(externalId: string) {
		let lane = posts.get(externalId);
		if (!lane) {
			if (!subscriptions().some((s) => s.externalId === externalId && s.features.has("post")))
				return;
			lane = { gate: createSerialGate(), pending: 0 };
			posts.set(externalId, lane);
		}
		lane.pending++;
		return lane;
	}

	/**
	 * 交给核心之前再看一眼置停标记:队里排着(或正在读图)时来源停了,核心那一份 ctx 在登记表撤登记后紧接着就收,
	 * 交过去只会冒一条 error,所以丢、记 debug。
	 */
	function stillOpen(kind: ExtensionReportKind): boolean {
		if (!signal.aborted) return true;
		logger.debug(logText("log.extension.queuedReportDropped"), { kind });
		return false;
	}

	// 先按来源的到达顺序核验、记出入，再按通过核验的身份排队。
	// 两步都不跑在拓展的调用栈上；一条坏上报不能挡住后面的上报。
	function enqueue<K extends ExtensionReportKind>(
		kind: K,
		externalId: string,
		report: unknown,
		deliver: (value: ExtensionReportValue<K>, current: () => boolean) => void | Promise<void>,
	) {
		if (signal.aborted) {
			logger.warn(logText("log.extension.stoppedReportDropped"), { kind });
			return;
		}
		// 同步认领当前作品队，关掉再开时重新排队，不接收上一轮的作品。
		const lane = kind === "post" ? claimPostLane(externalId) : undefined;
		const current = () => stillOpen(kind) && (!lane || posts.get(externalId) === lane);
		const task = Promise.resolve()
			.then(() => {
				const admitted = admit(kind, externalId, report);
				if (!admitted || (kind === "post" && !lane)) return;
				const run = () => {
					if (current()) return deliver(admitted.value, current);
				};
				return lane ? lane.gate.run(async () => run()) : realtime.run(admitted.externalId, run);
			})
			.catch((err: unknown) => {
				logger.error(logText("log.extension.reportFailed"), { kind, error: err });
			});
		if (lane)
			void task.then(() => {
				lane.pending--;
				if (lane.pending === 0 && posts.get(externalId) === lane) posts.delete(externalId);
			});
		if (kind === "live") {
			// 拒收的上报不进实时队，可能先于有效的换场信号结束，不能让查询提前返回。
			const pending = pendingLiveReports.get(externalId);
			const tail = pending ? Promise.all([pending.tail, task]).then(() => {}) : task;
			if (pending) pending.tail = tail;
			else pendingLiveReports.set(externalId, { tail });
			void tail.then(() => {
				if (pendingLiveReports.get(externalId)?.tail === tail)
					pendingLiveReports.delete(externalId);
			});
		}
	}

	async function settleLiveReports(pending: { tail: Promise<void> }, query: AbortSignal) {
		const initial = pending.tail;
		let cancel!: () => void;
		const aborted = new Promise<void>((resolve) => {
			cancel = resolve;
		});
		query.addEventListener("abort", cancel, { once: true });
		try {
			let tail = initial;
			while (!query.aborted) {
				await Promise.race([tail, aborted]);
				if (tail === pending.tail) return tail === initial;
				tail = pending.tail;
			}
			return false;
		} finally {
			query.removeEventListener("abort", cancel);
		}
	}

	return {
		watchSubscriptions,
		enqueue,
		readImage: limitReportImages(readImage, signal),
		/** 只等这个人已上报的直播信号交付。等待期间又收到新信号，原查询作废。 */
		pendingLive(externalId: string, query: AbortSignal) {
			const pending = pendingLiveReports.get(externalId);
			if (pending) return settleLiveReports(pending, query);
		},
	};
}
