import {
	LIVE_CHANGE_KEYS,
	type SubscriptionFieldChange,
	type Source,
	type Disposable,
	type NotificationPayload,
	resolve,
	subscriptionIdentityOf,
} from "@bilibili-notify/internal";
import type { PushRouter } from "@bilibili-notify/push";
import { t } from "../i18n/index.js";
import type { PipelineRuntimeOptions } from "../runtime/pipeline.js";

type Options = Pick<
	PipelineRuntimeOptions,
	| "bus"
	| "sources"
	| "subscriptionStore"
	| "subscriptionStateStore"
	| "serviceCtx"
	| "configStore"
	| "liveTable"
	| "readImage"
>;

const changeLabels = {
	profileName: () => t("change.profileName"),
	profileAvatar: () => t("change.profileAvatar"),
	profileBio: () => t("change.profileBio"),
	fanClubName: () => t("change.fanClubName"),
	liveTitle: () => t("change.liveTitle"),
	liveArea: () => t("change.liveArea"),
	liveCover: () => t("change.liveCover"),
} satisfies Record<SubscriptionFieldChange["feature"], () => string>;

// 每个字段独立路由。图不可用时仍交出文字，历史与重推复用同一份载荷。
async function messages(
	opts: Options,
	change: SubscriptionFieldChange,
	name: string,
	source: Pick<Source, "fetchLiveCover">,
	signal: AbortSignal,
): Promise<NotificationPayload[]> {
	const header = `${name} · ${changeLabels[change.feature]()}`;
	if ("before" in change) {
		const { before, after } = change;
		const text = before ? `${before} → ${after || t("change.cleared")}` : after;
		return [{ kind: "text", text: `${header}\n${text}` }];
	}
	try {
		let ref = change.image.ref;
		if (!ref && change.feature === "liveCover" && change.image.url) {
			const result = await source.fetchLiveCover?.(change.image.url, signal);
			if (result?.ok) ref = result.ref;
		}
		const image = ref && (await opts.readImage(ref));
		if (image)
			return [
				{
					kind: "composite",
					segments: [
						{ kind: "text", text: header },
						{ kind: "image", buffer: Buffer.from(image.bytes), mime: image.mime },
					],
				},
			];
	} catch (error) {
		opts.serviceCtx.logger.warn(t("change.imageFailed"), { feature: change.feature, error });
	}
	return [{ kind: "text", text: header }];
}

export function bindChangePush(opts: Options, push: Pick<PushRouter, "push">): Disposable {
	return opts.bus.on("subscription-field-changed", (change) => {
		const { subscriptionId: id, feature } = change;
		const sub = opts.subscriptionStore.findById(id);
		const signal = opts.subscriptionStore.activeSignal(id);
		if (!sub || !signal || signal.aborted) return;
		const identity = subscriptionIdentityOf(sub);
		const source = opts.sources.get(identity.sourceKey);
		if (!source?.descriptor.supportedFeatures.includes(feature)) return;
		const eff = resolve(sub, opts.configStore.getGlobals().defaults);
		if (!eff.features[feature]) return;
		if (
			LIVE_CHANGE_KEYS.some((k) => k === feature) &&
			eff.liveStart.isRestrictedLiveFilterEnabled &&
			opts.liveTable?.get(id)?.details.isRestricted
		)
			return;
		const name = opts.subscriptionStateStore.get(id)?.cachedProfile?.name || identity.externalId;
		opts.serviceCtx.track(
			push
				.push({
					subscriptionId: id,
					feature,
					allowAtAll: false,
					anchors: [{ role: "main", messages: messages(opts, change, name, source, signal) }],
				})
				.catch((error: unknown) => {
					opts.serviceCtx.logger.error(t("change.pushFailed"), {
						subscriptionId: id,
						feature,
						error,
					});
				}),
		);
	});
}
