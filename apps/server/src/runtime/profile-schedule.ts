import { createSerialQueue, type Disposable, type ServiceContext } from "@bilibili-notify/internal";

interface SourcePlan {
	/** 按出发次序轮转，每个订阅最多占一个位置，值为上次出发的轮次。 */
	order: Map<string, number>;
	round: number;
	stepMs: number;
	lastStartedAt: number;
	nextAt: number;
	timer?: Disposable;
	running: boolean;
	waiting?: { id: string; controller: AbortController };
}

export interface ScheduledProfileRequest {
	signal: AbortSignal;
	/** 共享队列放行，即将调用来源。 */
	onStart(): void;
}

/** 按来源串行。只给下一次出发设闹钟，慢请求跨过几个时隙也不会积压几份任务。 */
export function createProfileSchedule(
	ctx: ServiceContext,
	refresh: (key: string, id: string, request: ScheduledProfileRequest) => Promise<void>,
	onError: (error: unknown) => void,
) {
	const plans = new Map<string, SourcePlan>();
	const pulls = createSerialQueue();
	let active = 0;

	async function run(key: string, task: () => Promise<void>): Promise<void> {
		active++;
		try {
			await pulls.run(key, task);
		} finally {
			active--;
		}
	}

	async function advance(key: string, plan: SourcePlan): Promise<void> {
		if (plans.get(key) !== plan || plan.running || plan.timer || ctx.signal.aborted) return;
		const id = plan.order.keys().next().value;
		if (id === undefined || plan.order.get(id) === plan.round) return;
		const wait = plan.nextAt - Date.now();
		if (wait > 0) {
			// 超长间隔分段等待，避免超过 Node 定时器上限时立即执行。
			plan.timer = ctx.setTimeout(
				() => {
					delete plan.timer;
					ctx.track(advance(key, plan).catch(onError));
				},
				Math.min(wait, 2_147_483_647),
			);
			return;
		}

		plan.running = true;
		try {
			await run(key, async () => {
				// 同来源的单条刷新可能占着队列，出队时再认领这条任务。
				if (plans.get(key) !== plan || ctx.signal.aborted || !plan.order.has(id)) return;
				const controller = new AbortController();
				plan.waiting = { id, controller };
				const onStart = () => {
					// 已交给来源的请求不受排期调整影响。
					delete plan.waiting;
					if (controller.signal.aborted || !plan.order.delete(id)) return;
					plan.order.set(id, plan.round);
					plan.lastStartedAt = Date.now();
					plan.nextAt = plan.lastStartedAt + plan.stepMs;
				};
				try {
					await refresh(key, id, { signal: controller.signal, onStart });
				} finally {
					// 来源已卸载或缺少读取能力时也要轮到下一条。
					if (plan.waiting) onStart();
				}
			});
		} finally {
			plan.running = false;
			ctx.track(advance(key, plan).catch(onError));
		}
	}

	return {
		run,
		get busy() {
			return active > 0;
		},
		spread(key: string, ids: string[], periodMs: number) {
			const plan: SourcePlan = plans.get(key) ?? {
				order: new Map(),
				round: 0,
				running: false,
				stepMs: 0,
				lastStartedAt: 0,
				nextAt: 0,
			};
			plans.set(key, plan);
			plan.stepMs = Math.max(1, Math.floor(periodMs / ids.length));
			// 切回短周期时提前唤醒。切到长周期不推迟已经约好的首条请求。
			const nextAt = plan.lastStartedAt + plan.stepMs;
			if (nextAt < plan.nextAt) {
				plan.timer?.dispose();
				delete plan.timer;
				plan.nextAt = nextAt;
			}
			// 上轮未轮到的仍在队首，已出发的（包括尚未返回的）留在队尾。
			plan.round++;
			const enabled = new Set(ids);
			for (const id of plan.order.keys()) if (!enabled.has(id)) plan.order.delete(id);
			for (const id of ids) if (!plan.order.has(id)) plan.order.set(id, 0);
			return advance(key, plan);
		},
		cancel(key: string, id: string) {
			const plan = plans.get(key);
			if (!plan) return;
			if (plan.waiting?.id === id) plan.waiting.controller.abort();
			if (!plan.order.delete(id) || plan.order.size) return;
			plan.timer?.dispose();
			delete plan.timer;
		},
		clear() {
			for (const plan of plans.values()) {
				plan.timer?.dispose();
				plan.waiting?.controller.abort();
			}
			plans.clear();
		},
	};
}
