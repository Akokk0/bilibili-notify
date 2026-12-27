import { displayNameOf } from "@bilibili-notify/contract";
import {
	type ChangeCardInput,
	type LiveCardInput,
	type MembershipCardInput,
	type SuperchatCardInput,
	type LiveCardView,
	type PostCardView,
	sampleCard,
	SAMPLE_AVATAR_REF,
} from "@bilibili-notify/image";
import {
	type Creator,
	fail,
	isLoggedIn,
	type MembershipTier,
	ok,
	type Post,
	PostMaxLinesSchema,
	type PreviewOptions as SourcePreviewOptions,
	type PreviewReport,
	type Result,
	type SourceDescriptor,
	SourceKeySchema,
	type Subscription,
	subscriptionIdentityOf,
} from "@bilibili-notify/internal";
import { z } from "zod";
import { orderedLoginSources } from "../accounts/accounts.js";
import { logText, t } from "../i18n/index.js";
import { imageRefDataUrl } from "../images/image-data-url.js";
import { liveCardInputFromDetails } from "../live/live-card-input.js";
import type { RouteDeps } from "../routes/types.js";
import { firstExistingCardBg, readCardBgDataUrl } from "../runtime/card-assets.js";
import type { MembershipTierReader } from "../subscriptions/membership-tiers.js";
import { creatorAccountLabelOf } from "../subscriptions/platform-label.js";
import { errorMessageOf } from "../util/error-message.js";
import { membershipTierUnavailable, type SkinPreviewBodySchema } from "./preview-html.js";

/** 请求只覆盖封面和正文行数。字体与背景由皮肤旋钮提供。 */
const StyleSchema = z.object({
	/** 预览取首张存在的自定义直播封面。 */
	liveCoverImageIds: z.array(z.string()).optional(),
	/** 作品卡片正文最大行数：`0` = 不限制，`1..1000` = 自定义上限，缺省 = 出厂默认。 */
	postMaxLines: PostMaxLinesSchema.optional(),
});

const ContentSchema = z
	.object({
		// 用哪条订阅的真数据(它的来源实现了 `fetchPreview` 才有);不给就是示例。醒目留言 / 上舰取它的名字。
		subscriptionId: z.string().min(1).optional(),
		sourceKey: SourceKeySchema.optional(),
		// 作品卡取最近的第几条(1 = 最新那条);只对作品卡、且挑了订阅时有用。
		nth: z.number().int().positive().optional(),
		scene: z.string().optional(),
		// 醒目留言正文或新会员昵称。
		text: z.string().optional(),
		// 档位键仅在指定体系中唯一。省略体系时在所选来源按登记顺序查找。
		tierKey: z.string().optional(),
		program: z.string().optional(),
		// sc: 示例金额(CNY)，只决定显示金额，不推导档位或时长。
		amount: z.number().int().min(1).optional(),
		// sc: 皮肤的六档配色与展示时长，由示例输入独立指定。0秒不显示时长。
		rank: z.number().int().min(1).max(6).optional(),
		durationSec: z.number().int().nonnegative().optional(),
	})
	.optional();

/** 设置页预览和测试推送使用相同的内容参数。皮肤选择与旋钮由渲染入口另行处理。 */
export const PreviewDataSchema = z.object({
	kind: z.enum(["live", "post", "superchat", "membership", "change"]),
	style: StyleSchema,
	content: ContentSchema,
});
type PreviewRequest = z.infer<typeof PreviewDataSchema>;

interface PreviewOptions {
	deps: RouteDeps;
	tiers: MembershipTierReader;
	subscription: Subscription | undefined;
	signal: AbortSignal;
}

// 真数据和互动卡走推送渲染器。示例返回和编辑器同源的视图，只有拉取失败才带回退说明。
export type PreviewData = { sourceKey: string | undefined } & (
	| { kind: "change"; input: ChangeCardInput }
	| { kind: "superchat"; input: SuperchatCardInput }
	| { kind: "membership"; input: MembershipCardInput }
	| { kind: "post"; input: Post }
	| { kind: "live"; input: LiveCardInput }
	| {
			kind: "sample";
			cardKind: "live" | "post";
			props: LiveCardView | PostCardView;
			sampleReason?: string;
	  }
);

function previewAccount(deps: RouteDeps, key: string | undefined) {
	const sources = deps.runtime.sourceRegistry;
	const auth =
		key === undefined
			? orderedLoginSources(sources.list(), deps.store.getGlobals().accounts?.order)[0]?.auth
			: sources.get(key)?.auth;
	return auth && isLoggedIn(auth.state()) ? (auth.account?.() ?? undefined) : undefined;
}

async function sampleCreator(deps: RouteDeps, accountKey: string | undefined, label?: string) {
	const account = previewAccount(deps, accountKey);
	const avatar =
		account?.avatar && (await imageRefDataUrl(deps.runtime.imageStore)(account.avatar));
	return {
		creatorName:
			account?.name ||
			(label ? t("cards.sample.sourceCreator", { source: label }) : t("cards.sample.creatorName")),
		...(avatar ? { creatorAvatarUrl: avatar } : {}),
	};
}

/** 编辑器只展示所选来源。来源已卸载时，保留皮肤自己的场景人物。 */
export async function skinPreviewSource(deps: RouteDeps, key: string) {
	const source = deps.runtime.sourceRegistry.get(key)?.descriptor;
	return source ? { source, creator: await sampleCreator(deps, key, source.label) } : undefined;
}

export interface SkinPreviewDeps {
	previewSource?: (key: string) => ReturnType<typeof skinPreviewSource>;
	membershipTier: MembershipTierReader["lowest"];
}

/** 只在所选来源中查档，避免将其他来源的会员体系配上当前平台的图标。通用示例沿用在册来源的顺序。 */
function previewTier(
	source: SourceDescriptor | undefined,
	read: (program?: string) => MembershipTier | undefined,
	program?: string,
) {
	if (!source) return read(program);
	for (const entry of source.membershipPrograms ?? []) {
		if (program !== undefined && entry.id !== program) continue;
		const tier = read(entry.id);
		if (tier) return tier;
	}
}

/** 编辑器和最终截图只在页面底色上有区别，草稿、场景、样例与来源都从这里取。 */
export async function skinPreviewInput(
	{ sourceKey, ...input }: z.infer<typeof SkinPreviewBodySchema>,
	{ previewSource, membershipTier }: SkinPreviewDeps,
) {
	const selected = sourceKey ? await previewSource?.(sourceKey) : undefined;
	return {
		...input,
		...selected,
		membershipTier:
			input.kind === "membership" ? previewTier(selected?.source, membershipTier) : undefined,
	};
}

/** 作者取事件、缓存、展示账号中第一个有效名字。互动卡还需要在没有头像时保留占位。 */
function subscriptionCreator(
	deps: RouteDeps,
	subscription: Subscription,
	eventName?: string,
): Creator {
	const cached = deps.runtime.subscriptionStateStore.get(subscription.id)?.cachedProfile;
	return {
		name: displayNameOf(
			{ eventName, profileName: cached?.name },
			creatorAccountLabelOf(
				subscriptionIdentityOf(subscription),
				{ sources: deps.runtime.sourceRegistry },
				cached?.displayId,
			),
		),
		...(cached?.avatar ? { avatar: cached.avatar } : {}),
	};
}

/**
 * 问那条订阅的来源要一份真数据。没挑订阅、来源不在册、来源没实现 `fetchPreview` 都是 `undefined`(用示例,
 * 不算失败);来源回了失败或交回的不是这一种卡,是失败那一支(原话给面板)。来源「不许抛」,真抛了也按失败收。
 */
async function realPreviewOf(
	deps: RouteDeps,
	subscription: Subscription | undefined,
	options: SourcePreviewOptions,
	signal: AbortSignal,
): Promise<Result<PreviewReport> | undefined> {
	if (!subscription) return undefined;
	const identity = subscriptionIdentityOf(subscription);
	const source = deps.runtime.sourceRegistry.get(identity.sourceKey);
	if (!source?.fetchPreview) return undefined;
	try {
		const got = await source.fetchPreview(identity, options, signal);
		if (got.ok && got.kind !== options.kind) return fail("invalid", t("cards.preview.wrongKind"));
		return got;
	} catch (err) {
		deps.runtime.serviceCtx.logger.error(logText("log.http.previewFetchFailed"), {
			sourceKey: identity.sourceKey,
			error: err,
		});
		return fail("unavailable", errorMessageOf(err));
	}
}

/** 先用来源声明的徽章。缺失时只向声明该档位的来源请求一次，失败时收起徽章。 */
async function membershipIcon(deps: RouteDeps, tier: MembershipTier, signal: AbortSignal) {
	if (tier.icon?.ref !== undefined) return { ref: tier.icon.ref };
	for (const source of deps.runtime.sourceRegistry.list()) {
		const program = source.descriptor.membershipPrograms?.find(
			(p) => Array.isArray(p.tiers) && p.tiers.includes(tier),
		);
		if (!program) continue;
		if (!source.liveInteractions) return undefined;
		const result = await source.liveInteractions.fetchTierIcon(
			{ sourceKey: source.sourceKey, externalId: "" },
			program.id,
			tier.key,
			signal,
		);
		return result.ok ? { ref: result.ref } : undefined;
	}
}

async function interactionPreview(
	{ deps, tiers, subscription, signal }: PreviewOptions,
	kind: "superchat" | "membership",
	content: PreviewRequest["content"],
	sourceKey: string | undefined,
): Promise<Result<PreviewData>> {
	const tierKey = content?.tierKey;
	const tier =
		kind !== "membership"
			? undefined
			: previewTier(
					sourceKey ? deps.runtime.sourceRegistry.get(sourceKey)?.descriptor : undefined,
					tierKey === undefined ? tiers.lowest : (id) => tiers.byKey(id, tierKey),
					content?.program,
				);
	const missing = membershipTierUnavailable(kind, tier);
	if (missing)
		return tierKey === undefined
			? missing
			: fail("unavailable", t("cards.preview.noSuchTier", { tierKey }));
	const account = previewAccount(deps, sourceKey);
	const receiver = subscription ? subscriptionCreator(deps, subscription) : undefined;
	const creator = {
		name: receiver?.name ?? t("cards.sample.creatorName"),
		avatar: receiver?.avatar || SAMPLE_AVATAR_REF,
	};
	const text = content?.text?.trim();
	const avatar = account?.avatar ? { avatar: account.avatar } : {};
	if (!tier)
		return ok({
			kind: "superchat" as const,
			sourceKey,
			input: {
				viewer: { name: account?.name ?? t("cards.sample.viewerName"), ...avatar },
				creator,
				text: text || t("cards.sample.superchatText"),
				amount: content?.amount ?? 30,
				currency: "CNY",
				tier: { rank: content?.rank ?? 1, durationSec: content?.durationSec ?? 60 },
			},
		});
	const icon = await membershipIcon(deps, tier, signal);
	return ok({
		kind: "membership" as const,
		sourceKey,
		input: {
			viewer: { name: text || account?.name || t("cards.sample.memberName"), ...avatar },
			creator,
			tier: {
				name: tier.name,
				rank: tier.rank,
				...(icon ? { icon } : {}),
				color: tier.color,
				colorEnd: tier.colorEnd,
				announcement: tier.announcement,
			},
		},
	});
}

async function samplePreview(
	deps: RouteDeps,
	kind: "post" | "live",
	style: PreviewRequest["style"],
	sourceKey: string | undefined,
	sampleReason?: string,
): Promise<Result<PreviewData>> {
	const { dataRoot, sourceRegistry } = deps.runtime;
	// 设置页默认使用首个来源的登录资料。只有显式选择来源，才在未登录时显示平台名。
	const defaultKey = sourceRegistry.listRunViews()[0]?.sourceKey;
	const key = sourceKey ?? defaultKey;
	const label = sourceKey ? sourceRegistry.get(sourceKey)?.descriptor.label : undefined;
	const [creator, coverDataUrl] = await Promise.all([
		sampleCreator(deps, key, label),
		kind === "live"
			? firstExistingCardBg(dataRoot, style.liveCoverImageIds).then((id) =>
					readCardBgDataUrl(dataRoot, id),
				)
			: undefined,
	]);
	const gallery = kind === "post" && sourceKey !== undefined && sourceKey !== defaultKey;
	const { props } = await sampleCard(kind, gallery ? "pics" : undefined, {
		creator,
		coverDataUrl,
		postMaxLines: style.postMaxLines,
		sample: gallery ? "full" : "overview",
	});
	return ok({ kind: "sample" as const, cardKind: kind, props, sourceKey: key, sampleReason });
}

/** 订阅决定来源。来源未实现预览时直接给示例，拉取失败时附上来源的原话。 */
export async function prepareCardPreview(
	options: PreviewOptions,
	{ kind, content, style }: PreviewRequest,
): Promise<Result<PreviewData>> {
	const { deps, subscription, signal } = options;
	const sourceKey = subscription
		? subscriptionIdentityOf(subscription).sourceKey
		: content?.sourceKey;
	if (kind === "change") {
		// 只借用当前资料展示作者，前后值用示例，不读取历史或触发资料刷新。
		const author = subscription && subscriptionCreator(deps, subscription);
		const creator = author
			? {
					creatorName: author.name,
					creatorAvatarUrl:
						author.avatar && (await imageRefDataUrl(deps.runtime.imageStore)(author.avatar)),
				}
			: sourceKey
				? (await skinPreviewSource(deps, sourceKey))?.creator
				: undefined;
		const { props } = await sampleCard(kind, content?.scene, { creator });
		return ok({ kind, input: props, sourceKey });
	}
	if (kind === "superchat" || kind === "membership")
		return interactionPreview(options, kind, content, sourceKey);
	const real = await realPreviewOf(
		deps,
		subscription,
		kind === "post" ? { kind, nth: content?.nth ?? 1 } : { kind },
		signal,
	);
	if (!subscription || !real?.ok)
		return samplePreview(deps, kind, style, sourceKey, real && !real.ok ? real.message : undefined);
	if (real.kind === "post") {
		const post = real.report.post;
		const avatar =
			post.creator.avatar ??
			deps.runtime.subscriptionStateStore.get(subscription.id)?.cachedProfile?.avatar;
		return ok({
			kind: "post" as const,
			sourceKey,
			input:
				avatar === undefined || avatar === post.creator.avatar
					? post
					: { ...post, creator: { ...post.creator, avatar } },
		});
	}
	const creator = subscriptionCreator(deps, subscription, real.details.creator?.name);
	return ok({
		kind: "live" as const,
		sourceKey,
		input: liveCardInputFromDetails(real.details, {
			status: "streaming",
			startedAt: real.startedAt === undefined ? undefined : Date.parse(real.startedAt),
			authorName: creator.name,
			profileAvatar: creator.avatar,
		}),
	});
}
