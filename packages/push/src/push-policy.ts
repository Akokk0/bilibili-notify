import {
	featureTargets,
	inQuietHours,
	resolve,
	subscriptionIdentityOf,
	type ExtraKey,
	type FeatureKey,
	type SilenceReason,
} from "@bilibili-notify/internal";
import { packageText } from "@bilibili-notify/internal/texts";
import type { PushRouterOptions, SendMeta } from "./push-router";

type PolicyOptions = Pick<
	PushRouterOptions,
	"store" | "defaults" | "logger" | "muted" | "quietHoursNow" | "timezone" | "dispatcher"
>;

interface PushDecision {
	signal: AbortSignal;
	independentOnly: boolean;
	silenceReason?: SilenceReason;
}

export interface AnchorOptions {
	extra?: ExtraKey;
	allowAtAll: boolean;
	independentOnly: boolean;
	silenceReason?: SilenceReason;
}

type AnchorPlan =
	| { kind: "no-targets" }
	| { kind: "silenced"; reason: SilenceReason; targetIds: string[] }
	| { kind: "deliver"; plainTargets: string[]; atAllTargets: string[] };

export function createPushPolicy({
	store,
	defaults,
	logger,
	muted,
	quietHoursNow = () => new Date(),
	timezone,
	dispatcher,
}: PolicyOptions) {
	/** 只在收到推送时判断。延迟完成的附加项沿用本次的静音原因。 */
	function decidePush(subscriptionId: string, feature: FeatureKey): PushDecision | undefined {
		const sub = store.findById(subscriptionId);
		if (!sub) {
			logger.debug(packageText("push.log.subscriptionMissing"), {
				event: "push.subscription_missing",
				subscriptionId,
				feature,
			});
			return;
		}
		const context = { subscriptionId, identity: subscriptionIdentityOf(sub), feature };
		const base = defaults();
		const eff = resolve(sub, base);
		// 默认开关和免扰一样整次只判一次。后续锚点仍要现查目标有没有改回跟随。
		const independentOnly = !(sub.overrides.features?.[feature] ?? base.features[feature]);
		if (!eff.features[feature]) {
			logger.debug(packageText("push.log.featureOff"), {
				event: "push.feature_disabled",
				...context,
			});
			return;
		}
		const signal = store.activeSignal(subscriptionId);
		if (!signal) return;
		if (muted()) {
			logger.debug(packageText("push.log.muted"), { event: "push.globally_muted", ...context });
			return { signal, independentOnly, silenceReason: "globalMute" };
		}
		if (inQuietHours(eff.schedule.quietHours, quietHoursNow(), timezone())) {
			// 订阅显式填写的时间表整份覆盖全局，即便时段恰好相同。
			const silenceReason =
				sub.overrides.schedule?.quietHours === undefined
					? "globalQuietHours"
					: "subscriptionQuietHours";
			logger.debug(packageText("push.log.quietHours"), {
				event: "push.quiet_hours",
				...context,
				silenceReason,
			});
			return { signal, independentOnly, silenceReason };
		}
		return { signal, independentOnly };
	}

	/** 每个锚点按当前路由算目标。没有任何可用目标时留一行，没人订阅的附加项则跳过。 */
	function planAnchor(
		{ subscriptionId, feature }: SendMeta,
		{ extra, allowAtAll, silenceReason, independentOnly }: AnchorOptions,
	): AnchorPlan | undefined {
		const sub = store.findById(subscriptionId);
		if (!sub?.enabled) {
			logger.debug(packageText("push.log.subscriptionRemoved"), {
				event: "push.subscription_removed",
				subscriptionId,
				feature,
			});
			return;
		}
		const context = { subscriptionId, identity: subscriptionIdentityOf(sub), feature };
		const routed = featureTargets(sub, feature, independentOnly).filter((id) =>
			dispatcher.isEnabled(id),
		);
		if (routed.length === 0) {
			logger.debug(packageText("push.log.noTargets"), {
				event: "push.no_enabled_targets",
				...context,
			});
			return { kind: "no-targets" };
		}

		// 附加项和 @全体都先看目标显式设置，再继承订阅与全局的合并值。
		const extras = resolve(sub, defaults()).features.extras;
		const subscribed = (id: string, key: ExtraKey) => sub.extraTargets[key][id] ?? extras[key];
		const targetIds = extra ? routed.filter((id) => subscribed(id, extra)) : routed;
		if (targetIds.length === 0) {
			logger.debug(packageText("push.log.extraNoTargets"), {
				event: "push.extra_has_no_targets",
				...context,
				extra,
			});
			return;
		}
		const targetCount = targetIds.length;
		if (silenceReason) {
			logger.debug(packageText("push.log.silenced"), {
				event: "push.silenced_targets",
				...context,
				targetCount,
				silenceReason,
			});
			return { kind: "silenced", reason: silenceReason, targetIds };
		}

		logger.info(packageText("push.log.dispatching"), {
			event: "push.delivery_started",
			...context,
			targetCount,
		});
		// 补报同样走 liveStart，由调用方用 allowAtAll 区分真正开播。
		const atAllKey = !allowAtAll
			? undefined
			: feature === "post"
				? "atAllPost"
				: feature === "liveStart"
					? "atAllLiveStart"
					: undefined;
		if (!atAllKey) return { kind: "deliver", plainTargets: targetIds, atAllTargets: [] };
		const atAllTargets: string[] = [];
		const plainTargets: string[] = [];
		for (const id of targetIds) {
			const shouldAtAll = dispatcher.supportsAtAll(id) && subscribed(id, atAllKey);
			(shouldAtAll ? atAllTargets : plainTargets).push(id);
		}
		return { kind: "deliver", plainTargets, atAllTargets };
	}

	return { decidePush, planAnchor };
}
