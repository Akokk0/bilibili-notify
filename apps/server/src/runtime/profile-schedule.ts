import { createSerialQueue, type Disposable, type ServiceContext } from "@bilibili-notify/internal";

interface SourcePlan {
	ids: Set<string>;
	served: Set<string>;
	stepMs: number;
	nextAt: number;
	timer?: Disposable;
	current?: string;
}

/** 按来源串行。只给下一次出发设闹钟，慢请求跨过几个时隙也不会积压几份任务。 */
export function createProfileSchedule(
	ctx: ServiceContext,
	refresh: (key: string, id: string) => Promise<void>,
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
		if (plans.get(key) !== plan || plan.current || plan.timer || ctx.signal.aborted) return;
		const id = plan.ids.values().next().value;
		if (id === undefined) return;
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

		plan.current = id;
		try {
			await run(key, async () => {
				// 同来源的单条刷新可能占着队列，出队时再认领这条任务。
				if (plans.get(key) !== plan || ctx.signal.aborted || !plan.ids.delete(id)) return;
				plan.served.add(id);
				plan.nextAt = Date.now() + plan.stepMs;
				await refresh(key, id);
			});
		} finally {
			delete plan.current;
			if (plan.ids.size) ctx.track(advance(key, plan).catch(onError));
		}
	}

	return {
		run,
		get busy() {
			return active > 0;
		},
		spread(key: string, ids: string[], periodMs: number) {
			const plan: SourcePlan = plans.get(key) ?? {
				ids: new Set(),
				served: new Set(),
				stepMs: 0,
				nextAt: 0,
			};
			plans.set(key, plan);
			plan.stepMs = Math.max(1, Math.floor(periodMs / ids.length));
			// 上轮未完成的仍在队首，已拉过的按实际出发顺序接回队尾，新订阅最后加入。
			const enabled = new Set(ids);
			// 已出发的不重复加入；仍在等来源串行队列的保留在原位置。
			if (plan.current) enabled.delete(plan.current);
			for (const id of plan.served) {
				if (enabled.has(id)) plan.ids.add(id);
			}
			plan.served.clear();
			for (const id of enabled) plan.ids.add(id);
			return advance(key, plan);
		},
		cancel(key: string, id: string) {
			const plan = plans.get(key);
			if (!plan) return;
			plan.served.delete(id);
			if (!plan.ids.delete(id) || plan.ids.size) return;
			plan.timer?.dispose();
			delete plan.timer;
		},
		clear() {
			for (const plan of plans.values()) plan.timer?.dispose();
			plans.clear();
		},
	};
}
