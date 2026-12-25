import type { CardSkinChoice, ChangeCardInput, ImageRenderer } from "@bilibili-notify/image";
import {
	CHANGE_LABELS,
	LIVE_CHANGE_KEYS,
	type SubscriptionFieldChange,
	type ImageRef,
	type Disposable,
	type NotificationPayload,
	resolve,
	subscriptionIdentityOf,
} from "@bilibili-notify/internal";
import { packageText } from "@bilibili-notify/internal/texts";
import type { PushRouter } from "@bilibili-notify/push";
import { DateTime } from "luxon";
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
	| "resolveImageRef"
>;

type Renderer = Pick<ImageRenderer, "generateChangeCard">;

// 每个字段独立路由。渲染失败沿用文字或图文消息，历史与重推复用同一份载荷。
async function messages(
	opts: Options,
	change: SubscriptionFieldChange,
	creator: { name: string; avatar?: ImageRef },
	renderer: Renderer | null,
	skin: CardSkinChoice,
	timezone: string,
): Promise<NotificationPayload[]> {
	const label = CHANGE_LABELS[change.feature]();
	const header = `${creator.name} · ${label}`;
	const time = DateTime.now().setZone(timezone).toFormat("MM-dd HH:mm");
	const optionalImage = async (ref?: ImageRef) =>
		ref && opts.resolveImageRef ? opts.resolveImageRef(ref).catch(() => undefined) : undefined;
	let fallback: NotificationPayload = { kind: "text", text: header };
	try {
		let values: Partial<ChangeCardInput>;
		if ("before" in change) {
			const before = change.before || packageText("internal.change.empty");
			const after = change.after || t("change.cleared");
			fallback = { kind: "text", text: `${header}\n${before} → ${after}` };
			values = {
				before,
				after,
				long:
					change.feature === "profileBio" ||
					change.feature === "liveTitle" ||
					Math.max(before.length, after.length) > 18,
			};
		} else {
			const image = change.image.ref && (await opts.readImage(change.image.ref));
			if (!image) return [fallback];
			const buffer = Buffer.from(image.bytes);
			fallback = {
				kind: "composite",
				segments: [
					{ kind: "text", text: header },
					{ kind: "image", buffer, mime: image.mime },
				],
			};
			if (!renderer) return [fallback];
			values = {
				avatar: change.feature === "profileAvatar",
				beforeImage: await optionalImage(change.previousImage),
				afterImage: `data:${image.mime};base64,${buffer.toString("base64")}`,
			};
		}
		if (renderer) {
			const avatar = values.avatar ? values.afterImage : await optionalImage(creator.avatar);
			const buffer = await renderer.generateChangeCard(
				{ creator: { name: creator.name, avatar }, label, time, ...values },
				skin,
			);
			return [{ kind: "image", image: { buffer, mime: "image/jpeg" } }];
		}
	} catch (error) {
		opts.serviceCtx.logger.warn(t("change.imageFailed"), { feature: change.feature, error });
	}
	return [fallback];
}

export function bindChangePush(
	opts: Options,
	push: Pick<PushRouter, "push">,
	getRenderer: () => Renderer | null,
): Disposable {
	return opts.bus.on("subscription-field-changed", (change) => {
		const { subscriptionId: id, feature } = change;
		const sub = opts.subscriptionStore.findById(id);
		const signal = opts.subscriptionStore.activeSignal(id);
		if (!sub || !signal || signal.aborted) return;
		const identity = subscriptionIdentityOf(sub);
		const source = opts.sources.get(identity.sourceKey);
		if (!source?.descriptor.supportedFeatures.includes(feature)) return;
		const { defaults, timezone } = opts.configStore.getGlobals();
		const eff = resolve(sub, defaults);
		if (!eff.features[feature]) return;
		if (
			LIVE_CHANGE_KEYS.some((k) => k === feature) &&
			eff.liveStart.isRestrictedLiveFilterEnabled &&
			opts.liveTable?.get(id)?.details.isRestricted
		)
			return;
		const profile = opts.subscriptionStateStore.get(id)?.cachedProfile;
		const creator = { name: profile?.name || identity.externalId, avatar: profile?.avatar };
		const skin = { cardSkin: eff.cardSkin, cardSkinKnobs: sub.overrides.cardSkinKnobs };
		opts.serviceCtx.track(
			push
				.push({
					subscriptionId: id,
					feature,
					allowAtAll: false,
					anchors: [
						{
							role: "main",
							messages: messages(
								opts,
								change,
								creator,
								defaults.cards.enabled ? getRenderer() : null,
								skin,
								timezone,
							),
						},
					],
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
