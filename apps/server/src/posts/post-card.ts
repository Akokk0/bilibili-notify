import type { ImageRenderer } from "@bilibili-notify/image";
import { type ImageRef, isBlockVisible, type Logger, type Post } from "@bilibili-notify/internal";
import { logText, t as serverText } from "../i18n/index.js";
import { errorMessageOf } from "../util/error-message.js";
import type { PostDelivery } from "./deliver-post.js";

export interface PostCardDeps {
	logger: Logger;
	/** 渲染器会被热换:**每次现取**(读外层变量的闭包),别按值传。 */
	image(): ImageRenderer | undefined;
	/** 出图连续失败的计数;两条路传同一份。 */
	cardFailures: CardFailureTracker;
	/** 订阅资料里的头像引用,出卡那一刻现读(作品自己没带头像时用它)。 */
	avatar(subscriptionId: string): ImageRef | undefined;
	/**
	 * 出图失败、这一串还没提醒过时发一次推送链路错误(`pipeline-error`):经主人私聊的限流通知器私聊一条,
	 * 同时点亮告警面板。同步;抛错 = 没发出去,下次失败再提醒。
	 */
	emitPipelineError(message: string): void;
}

/** B 站与拓展共用渲染器。连续失败只发一次同步告警，发送抛错则下次再试。 */
export function createCardFailureTracker() {
	let streak = 0;
	let notified = false;
	return {
		recordFailure: () => ++streak,
		notifyOnce(notify: () => void) {
			if (notified) return;
			notify();
			notified = true;
		},
		recordSuccess() {
			const before = streak;
			streak = 0;
			notified = false;
			return before;
		},
	};
}
export type CardFailureTracker = ReturnType<typeof createCardFailureTracker>;

export async function renderPostCard(
	{ event, settings, logContext, isActive }: PostDelivery,
	deps: PostCardDeps,
): Promise<Buffer | undefined> {
	if (!settings.cardEnabled || !isBlockVisible(settings.messageLayout, "card")) return;
	const image = deps.image();
	if (!image) return;
	const { post, subscriptionId } = event;
	let card: Buffer;
	try {
		// 外层作者头像:作品自己没带才用订阅资料里的(出卡这一刻现读、零网络);不改入参。
		const avatar = post.creator.avatar ?? deps.avatar(subscriptionId);
		const forCard: Post =
			avatar === undefined || avatar === post.creator.avatar
				? post
				: { ...post, creator: { ...post.creator, avatar } };
		// 皮肤 id 与这条订阅的旋钮覆盖恒要带上。
		card = await image.generatePostCard(forCard, {
			sourceKey: event.identity.sourceKey,
			cardSkin: settings.cardSkin,
			cardSkinKnobs: settings.cardSkinKnobs,
			...(settings.postMaxLines === undefined ? {} : { postMaxLines: settings.postMaxLines }),
		});
	} catch (e) {
		if (isActive()) noteCardFailure(e, deps, logContext);
		return;
	}
	// 过期作品的迟到结果不能重置其他订阅共用的失败计数。
	if (!isActive()) return;
	if (card) {
		const before = deps.cardFailures.recordSuccess();
		if (before > 0)
			deps.logger.info(logText("log.posts.cardRecovered"), {
				event: "post.card_recovered",
				...logContext,
				previousFailures: before,
			});
	}
	return card;
}

function noteCardFailure(
	err: unknown,
	deps: PostCardDeps,
	logContext: PostDelivery["logContext"],
): void {
	const streak = deps.cardFailures.recordFailure();
	const reason = errorMessageOf(err);
	deps.logger.error(
		logText("log.posts.cardFailed"),
		{ event: "post.card_render_failed", ...logContext, streak },
		err,
	);
	try {
		deps.cardFailures.notifyOnce(() =>
			deps.emitPipelineError(serverText("service.posts.deliver-post.text.2", { value0: reason })),
		);
	} catch (notifyErr) {
		deps.logger.warn(
			logText("log.posts.cardNoticeFailed"),
			{ event: "post.card_notice_failed", ...logContext, streak },
			notifyErr,
		);
	}
}
