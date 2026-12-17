/**
 * **作品装配入口**(`PostQueue`,ADR-0028):来源(B 站动态轮询、拓展作品上报)把一条作品交进核心就走这一个口。
 * 来源只负责生产 —— 交完就算,不等装配、不看结果;怎么消费(过滤、出卡、点评、推送、图集)是核心的事。
 *
 * `enqueue` 同步返回、没有返回值、永不抛。入口里依次:
 *
 * 1. 订阅不该推(不在 / 停用 / 作品开关关着 / 来源没在跑)→ 丢,不发事件;
 * 2. 同步发 `post-detected`(**旁路通知**,给统计;事件总线不在推送链上)—— 排在串行闸与过滤**之前**,
 *    所以被过滤的、前面还排着慢作品的,同样算 UP 的产出,统计不被拖住;
 * 3. 按订阅排进一道串行闸(同一条订阅的作品按入队次序一条条装配,先交的出卡慢也先送到;不同订阅互不排队),
 *    闸里跑 {@link deliverPost}。
 *
 * - **不判新、不去重、不限流**:来源交什么就接什么;
 * - **意外抛错只记错误日志、不重试**(ADR-0019 决策 77):作品只交一次,核心不替来源重放;发不出去的目标推送层
 *   自己接住、落历史「失败」,可以人工重推;
 * - 每条作品的活登记进 `serviceCtx.track`:发出去不等,关停等它推完 —— 推送落历史的那一笔得赶在各写道关门之前交进去。
 */

import type {
	Disposable,
	Logger,
	MessageBus,
	PostEvent,
	ServiceContext,
} from "@bilibili-notify/internal";
import { createSerialGate, sameIdentity, type SerialGate } from "@bilibili-notify/internal";
import { logText } from "../i18n/index.js";
import { type DeliverPostDeps, deliverPost } from "./deliver-post";

export interface PostQueueOptions {
	logger: Logger;
	bus: Pick<MessageBus, "emit" | "on">;
	serviceCtx: Pick<ServiceContext, "track">;
	deps: DeliverPostDeps;
}

export interface PostQueue extends Disposable {
	/** 把一条作品交进装配。同步返回、没有返回值、永不抛。 */
	enqueue(event: PostEvent): void;
	/** 全局作品开关更新后，按订阅覆盖复核尚未送出的作品。 */
	refreshSubscriptions(): void;
	/** 来源撤销时立即作废该来源的旧作品，不能等异步 stop 完成。 */
	stopSource(sourceKey: string): void;
}

interface PostLane {
	identity: PostEvent["identity"];
	gate: SerialGate;
	pending: number;
}

export function createPostQueue(options: PostQueueOptions): PostQueue {
	const { logger, bus, serviceCtx, deps } = options;
	// 同一订阅只保留有任务的那道闸。停用时摘掉，重新启用后旧任务就算还在等待，也拿不到新闸的发送资格。
	const lanes = new Map<string, PostLane>();
	let disposed = false;

	function laneOf({ subscriptionId, identity }: PostEvent): PostLane {
		const existing = lanes.get(subscriptionId);
		if (existing && sameIdentity(existing.identity, identity)) return existing;
		const lane = { identity, gate: createSerialGate(), pending: 0 };
		lanes.set(subscriptionId, lane);
		return lane;
	}

	const subscriptions = bus.on("subscription-changed", ({ ops }) => {
		for (const { kind, sub } of ops) {
			const lane = lanes.get(sub.id);
			if (!lane) continue;
			if (
				kind === "remove" ||
				!sub.enabled ||
				!sameIdentity(lane.identity, sub.identity) ||
				!deps.isActive(sub.id)
			) {
				lanes.delete(sub.id);
			}
		}
	});
	function stopSource(sourceKey: string) {
		for (const [id, lane] of lanes) {
			if (lane.identity.sourceKey === sourceKey) lanes.delete(id);
		}
	}
	const sources = bus.on("extension-stopped", ({ extensionId }) => stopSource(extensionId));

	return {
		stopSource,
		refreshSubscriptions() {
			for (const id of lanes.keys()) {
				if (!deps.isActive(id)) lanes.delete(id);
			}
		},
		enqueue(event) {
			// 关停后第一步就丢弃。
			const { subscriptionId: id, identity, postId } = event;
			const context = { subscriptionId: id, identity, postId };
			try {
				if (disposed || !deps.isActive(id)) {
					logger.debug(logText("log.posts.queueSkipped"), {
						event: "post.queue_skipped",
						...context,
					});
					return;
				}
				// 监听者可能同步停用订阅或来源，先记住当前闸，通知后才排队。
				const lane = laneOf(event);
				const current = () => lanes.get(id) === lane;
				lane.pending++;
				try {
					bus.emit("post-detected", event);
				} catch (e) {
					logger.error(
						logText("log.posts.listenerFailed"),
						{ event: "post.listener_failed", ...context },
						e,
					);
				}
				const task = lane.gate.run(async () => {
					if (!current()) return;
					await deliverPost(event, { ...deps, isActive: () => current() && deps.isActive(id) });
				});
				serviceCtx.track(
					task
						.catch((err: unknown) => {
							logger.error(
								logText("log.posts.processingFailed"),
								{ event: "post.processing_failed", ...context },
								err,
							);
						})
						.finally(() => {
							lane.pending--;
							if (lane.pending === 0 && current()) lanes.delete(id);
						}),
				);
			} catch (e) {
				// 入口永不抛，连设置读口自己出了意外也只记一笔。
				logger.error(
					logText("log.posts.enqueueFailed"),
					{ event: "post.enqueue_failed", ...context },
					e,
				);
			}
		},
		dispose() {
			disposed = true;
			subscriptions.dispose();
			sources.dispose();
			lanes.clear();
		},
	};
}
