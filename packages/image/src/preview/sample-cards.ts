import {
	type Attachment,
	type CardKind,
	formatCount,
	type MembershipTier,
	type Post,
	resolvePreviewScene,
} from "@bilibili-notify/internal";
/**
 * **出厂示例卡片数据** —— 设置页、皮肤预览和截图共用。文案在请求时取，只生成选中的卡种和场景。
 *
 * ⛔ **与 `__tests__/fixtures/card-fixtures.ts` 刻意各存一份,两边谁也不许 import 谁**。那份
 * 夹具钉着 23 张逐字节的基准快照,它的全部价值就是**冻住不动**;示例数据反过来要随产品的
 * 观感一起动(换文案、加场景、换占位图)。共用一份的话,以后调一句示例文案就会把那 23 张
 * 快照整片打红,而那片红没有任何含义 —— 所以「像但不是同一份」在这儿是刻意的。
 *
 * 三条硬约束:
 * - **确定性**:同样入参每次产出同一份 HTML。不读时钟、不摇随机数,时间一律写死字符串 ——
 *   预览是要拿去和上一版对着看的,自己会飘的话看不出是皮肤改动还是数据变了。
 * - **不联网**：占位图统一由 `sample-images.ts` 提供。宿主可以传入从本地缓存读取的头像与封面。
 * - **口吻统一**:一律「示例 xxx」,不编真实 UP 名、不编真实链接。
 *
 * 场景表(`CARD_PREVIEW_SCENES`)不在这儿,住在 `@bilibili-notify/internal` —— 面板也要读它
 * 画那排场景按钮,理由见那边的注释。
 */
import { packageText } from "@bilibili-notify/internal/texts";
import { DateTime } from "luxon";
import type { CardPropsByKind } from "../blocks/frames";
import { buildMembershipCardView } from "../membership-view";
import { buildSuperchatCardView } from "../superchat-view";
import type { LiveCardView } from "../templates/live-card";
import { nodeFromPost } from "../templates/post-node";
import {
	OVERVIEW_AVATAR_URL,
	overviewImageUrl,
	SAMPLE_AVATAR_REF,
	SAMPLE_BADGE_REF,
	SAMPLE_COVER_REF,
	SAMPLE_FAN_AVATAR_REF,
	SAMPLE_PINK_AVATAR_REF,
	SAMPLE_PIC_COUNT,
	sampleImageUrl,
	samplePic,
	SVG_AVATAR_BLUE,
	SVG_AVATAR_PINK,
	SVG_COVER,
	SVG_PREVIOUS_COVER,
} from "./sample-images";

/** 一份示例 props 就是该卡种的真 props。 */
type SampleProps<K extends CardKind> = CardPropsByKind[K];

export { SAMPLE_AVATAR_REF } from "./sample-images";
export interface SampleCardOptions {
	/** 设置页的 overview 展示综合样卡，其余样例供场景预览使用。均不代表来源的实际能力。 */
	sample?: "standard" | "full" | "sparse" | "long" | "locked" | "overview";
	/** 设置页可指定已解析的本地直播封面。 */
	coverDataUrl?: string;
	creator?: { creatorName: string; creatorAvatarUrl?: string };
	/** 上会员卡示例用的那一档(取自在册来源声明的会员体系);画 `membership` 卡时必给,没给就抛。 */
	membershipTier?: MembershipTier;
	/** 作品卡片正文最大行数：`0` = 不限制，正整数 = 自定义上限，缺省 = 出厂默认。 */
	postMaxLines?: number;
}

function sampleCreator() {
	return {
		name: packageText("image.preview.sample-cards.3"),
		isPremium: true,
		avatar: SAMPLE_AVATAR_REF,
	};
}

// ── 直播卡 ────────────────────────────────────────────────────────────────────

/**
 * 示例直接写块吃的那一份({@link LiveCardView}):卡上那句时间写死,不读时钟。数据区跟着
 * 直播中报人气、粉丝数和本场累计观看，下播报点赞与累计观看。
 */
function liveSample(
	scene: string,
	{ sample, creator, coverDataUrl }: SampleCardOptions,
): LiveCardView {
	const ended = scene === "ended";
	const overview = !ended && sample === "overview";
	const view: LiveCardView = {
		creatorName: packageText("image.preview.sample-cards.3"),
		creatorAvatarUrl: overview ? OVERVIEW_AVATAR_URL : SVG_AVATAR_BLUE,
		...creator,
		cover: coverDataUrl || SVG_COVER,
		hasCover: true,
		heatScore: "",
		vipViewers: "",
		status: ended ? "end" : "streaming",
		title: packageText("image.preview.sample-cards.6"),
		category: packageText("image.preview.sample-cards.7"),
		description: packageText("image.preview.sample-cards.8"),
		time: ended
			? packageText("image.preview.sample-cards.5")
			: packageText("image.preview.sample-cards.4"),
		currentViewers: ended ? "" : formatCount(123_456),
		totalViewers: formatCount(31_200),
		likes: ended ? formatCount(20_133) : "",
		followers: ended ? "" : formatCount(88_800),
		followersDelta: "",
	};
	if (overview)
		return {
			...view,
			title: packageText("image.preview.overview.live.title"),
			category: packageText("image.preview.overview.live.category"),
			description: packageText("image.preview.overview.live.description"),
			time: "2026-05-09 19:00:00",
			currentViewers: packageText("image.preview.overview.stats.currentViewers"),
			likes: packageText("image.preview.overview.stats.likes"),
			totalViewers: packageText("image.preview.overview.stats.totalViewers"),
			followers: packageText("image.preview.overview.stats.followers"),
			followersDelta: "+128",
		};
	switch (sample) {
		case "long":
			return {
				...view,
				title: packageText("image.preview.longLiveTitle"),
				description: packageText("image.preview.longLiveDescription"),
			};
		case "sparse":
			return {
				...view,
				category: "",
				currentViewers: "",
				totalViewers: "",
				likes: "",
				followers: "0",
			};
		case "full":
			return {
				...view,
				currentViewers: "",
				totalViewers: "",
				heatScore: formatCount(276000),
				vipViewers: "682",
			};
		default:
			return view;
	}
}

// ── 动态卡 ────────────────────────────────────────────────────────────────────

/**
 * 动态卡的示例**直接写成 `Post`**(㉑c 第 5 步):出图器只认中立的作品,示例就是它吃的那份输入,经
 * `nodeFromPost` 造成块吃的节点 —— 与真出卡(`ImageRenderer.generatePostCard`)同一条路,预览与真出图只要
 * 各拼各的,迟早长成两副样子。
 *
 * 时间真机上由渲染器按时钟算,编辑器里写死「刚刚」—— 预览要的是稳定;数字走卡片同款的万 / 亿写法
 * (`formatCount`,在 `nodeFromPost` 里),免得示例上的数字和真卡长得不是一回事。
 *
 * 头像与真出卡走同一条路:`Creator.avatar` 是图库引用,示例放一个**内置的示例引用**({@link SAMPLE_AVATAR_REF}),
 * 解析口(这里就是一张写死的表)把它认成内置头像图 —— 示例要保持确定性、不联网、不依赖盘上有什么,所以认得它的
 * 是示例自己的解析口,不是服务端的图库(那里没有这张图)。
 */
function postForScene(scene: string): Post {
	const creator = sampleCreator();
	const publishedAt = "2027-01-15T08:00:00.000Z";
	if (scene === "pics") {
		const text = packageText("image.preview.sample-cards.20");
		return {
			creator,
			publishedAt,
			text,
			richText: [{ kind: "text", text }],
			images: Array.from({ length: SAMPLE_PIC_COUNT }, (_, i) => samplePic(i + 1)),
			stats: { shares: 64, comments: 128, likes: 2048 },
		};
	}
	if (scene === "video") {
		return {
			creator,
			publishedAt,
			label: packageText("image.preview.sample-cards.19"),
			text: "",
			video: sampleVideo(),
			stats: { shares: 32, comments: 214, likes: 3456 },
		};
	}
	const topic = packageText("image.preview.sample-cards.12");
	const body = packageText("image.preview.sample-cards.13");

	/**
	 * 附加内容块在默认皮肤里是独立一块,不给的话预览里整块是空的 —— 皮肤作者就看不到自己给它写的样式。
	 */
	const attachment: Attachment = {
		kind: "card",
		title: packageText("image.preview.sample-cards.14"),
		lines: [
			{ text: packageText("image.preview.sample-cards.15") },
			{ text: packageText("image.preview.sample-cards.16") },
		],
		button: { text: packageText("image.preview.sample-cards.17"), enabled: true },
	};

	const textPost: Post = {
		creator,
		publishedAt,
		topic,
		text: body,
		richText: [{ kind: "text", text: body }],
		attachment,
		stats: { shares: 128, comments: 456, likes: 7890 },
	};
	if (scene === "forward") {
		const text = packageText("image.preview.sample-cards.21");
		return {
			creator: { ...creator, name: packageText("image.preview.sample-cards.22"), isPremium: false },
			publishedAt,
			text,
			richText: [{ kind: "text", text }],
			repost: {
				...textPost,
				label: packageText("image.preview.sample-cards.18"),
				video: sampleVideo(),
			},
			stats: { shares: 12, comments: 34, likes: 567 },
		};
	}
	return textPost;
}

function sampleVideo(): NonNullable<Post["video"]> {
	return {
		cover: { ref: SAMPLE_COVER_REF },
		title: packageText("image.preview.sample-cards.10"),
		description: packageText("image.preview.sample-cards.11"),
		durationSec: 967,
		views: 18_000,
		danmaku: 129,
	};
}

/** 设置页一张样卡同时展示原帖和预约。编辑器则提供独立场景，便于逐项调样式。 */
function overviewPost(): Post {
	return {
		creator: sampleCreator(),
		publishedAt: "2026-05-09T18:24:00Z",
		text: packageText("image.preview.overview.post.text"),
		topic: packageText("image.preview.overview.post.topic"),
		attachment: {
			kind: "card",
			title: packageText("image.preview.overview.post.attachmentTitle"),
			lines: [{ text: packageText("image.preview.overview.post.attachmentLine") }],
			button: { text: packageText("image.preview.sample-cards.17"), enabled: true },
		},
		repost: {
			creator: {
				name: packageText("image.preview.overview.post.repostCreator"),
				avatar: SAMPLE_PINK_AVATAR_REF,
			},
			publishedAt: "2026-05-08T10:30:00Z",
			label: packageText("image.preview.overview.post.repostLabel"),
			text: packageText("image.preview.overview.post.repostText"),
		},
	};
}

function postSample(scene: string, options: SampleCardOptions): SampleProps<"post"> {
	const overview = options.sample === "overview" && scene === "text";
	const post = overview ? overviewPost() : postForScene(scene);
	if (options.sample === "long") {
		if (scene === "pics") post.title = packageText("image.preview.noteTitle");
		post.text = packageText("image.preview.longPost");
		post.richText = [{ kind: "text", text: post.text }];
	} else if (options.sample === "full") {
		if (scene === "pics") post.title = packageText("image.preview.noteTitle");
		post.stats = { ...post.stats, saves: 0 };
	} else if (options.sample === "sparse") {
		post.stats = { comments: 0, likes: 32 };
		delete post.topic;
		delete post.attachment;
	}
	const view: Post =
		options.sample === "locked"
			? {
					creator: post.creator,
					publishedAt: post.publishedAt,
					text: "",
					locked: {
						title: packageText("image.preview.lockTitle"),
						hint: packageText("image.preview.lockHint"),
					},
				}
			: post;
	const node = nodeFromPost(view, {
		time: overview
			? (seconds) => DateTime.fromSeconds(seconds, { zone: "utc" }).toFormat("yyyy-MM-dd HH:mm:ss")
			: () => packageText("image.preview.sample-cards.9"),
		imageUrl: overview ? overviewImageUrl : sampleImageUrl,
		postMaxLines: options.postMaxLines,
	});
	if (options.creator) {
		node.creatorName = options.creator.creatorName;
		if (options.creator.creatorAvatarUrl) node.creatorAvatarUrl = options.creator.creatorAvatarUrl;
		if (!overview) node.creatorIsPremium = false;
	}
	if (overview)
		node.stats = {
			shares: packageText("image.preview.overview.stats.shares"),
			comments: "5,891",
			likes: packageText("image.preview.overview.stats.likes"),
		};
	return { node };
}

// ── 醒目留言卡 ────────────────────────────────────────────────────────────────

function superchatSample(): SampleProps<"superchat"> {
	// 档由来源按平台规矩算好、随输入带来(B 站那头在 `superchatEventFromLiveEvent`:100 元落第 3 档、挂 300 秒);
	// 示例直接写算好的档,颜色与时长的排版走真出卡同一条路(`buildSuperchatCardView`),不手抄一份。
	return buildSuperchatCardView(
		{
			viewer: {
				name: packageText("image.preview.sample-cards.23"),
				avatar: SAMPLE_FAN_AVATAR_REF,
			},
			creator: sampleCreator(),
			text: packageText("image.preview.sample-cards.24"),
			amount: 100,
			currency: "CNY",
			tier: { rank: 3, durationSec: 300 },
		},
		{ imageUrl: sampleImageUrl },
	);
}

// ── 上舰卡 ────────────────────────────────────────────────────────────────────

function membershipSample(tier: MembershipTier | undefined): SampleProps<"membership"> {
	// 档的各项取自调用方递进来的那一档(档色与宣告语哪天调了,预览不会还停在老样子;出图器自己不认识任何平台的
	// 档位表);徽章换成内联的色块(引用,经示例的解析口认成内置图)—— 真卡上那是开机抓进图库的官方图标,
	// 示例里不带任何平台的美术素材。
	if (!tier) throw new Error(packageText("image.preview.sample-cards.25"));
	return buildMembershipCardView(
		{
			viewer: {
				name: packageText("image.preview.sample-cards.26"),
				avatar: SAMPLE_PINK_AVATAR_REF,
			},
			creator: sampleCreator(),
			tier: {
				name: tier.name,
				rank: tier.rank,
				color: tier.color,
				colorEnd: tier.colorEnd,
				announcement: tier.announcement,
				icon: { ref: SAMPLE_BADGE_REF },
			},
		},
		{ imageUrl: sampleImageUrl },
	);
}

// ── 锐评卡 ────────────────────────────────────────────────────────────────────

/**
 * 真机上每位 UP 的强调色由 `identityColor` 按人算(B 站按 uid、拓展按「拓展 id:外部 id」,与面板上同一位 UP
 * 同色);示例里没有真人,直接写死三个分得开的色。
 */
function sampleCreators() {
	return {
		first: {
			name: packageText("image.preview.sample-cards.27"),
			color: "#fb7299",
			avatar: SVG_AVATAR_PINK,
		},
		second: { name: packageText("image.preview.sample-cards.28"), color: "#2ac864" },
		third: {
			name: packageText("image.preview.sample-cards.29"),
			color: "#0984e3",
			avatar: SVG_AVATAR_BLUE,
		},
	} as const;
}

function roastBoardSample(): SampleProps<"roastBoard"> {
	const creators = sampleCreators();
	return {
		days: 30,
		pigeon: { ...creators.first, reason: packageText("image.preview.sample-cards.30") },
		// 不给头像那一位是**故意**的:卡片会退成首字母圆牌,皮肤得连那一支一起看过。
		diligent: { ...creators.second, reason: packageText("image.preview.sample-cards.31") },
		roast: [
			{ ...creators.first, comment: packageText("image.preview.sample-cards.32") },
			{ ...creators.second, comment: packageText("image.preview.sample-cards.33") },
		],
		// 刻意不按分数排 —— 卡片自己会排,顺带证明预览走的是真排版。
		scores: [
			{ ...creators.first, score: 41 },
			{ ...creators.second, score: 96 },
			{ ...creators.third, score: 12 },
		],
	};
}

function roastSoloSample(): SampleProps<"roastSolo"> {
	return {
		days: 7,
		creator: sampleCreators().first,
		verdict: packageText("image.preview.sample-cards.34"),
		score: 32,
		highlights: [
			{
				label: packageText("image.preview.sample-cards.35"),
				comment: packageText("image.preview.sample-cards.36"),
			},
			{
				label: packageText("image.preview.sample-cards.37"),
				comment: packageText("image.preview.sample-cards.38"),
			},
		],
	};
}

// ── 变更提醒卡 ────────────────────────────────────────────────────────────────────

function changeSample(scene: string, options: SampleCardOptions): SampleProps<"change"> {
	const creator = {
		name: options.creator?.creatorName ?? packageText("image.preview.sample-cards.3"),
		avatar: options.creator?.creatorAvatarUrl ?? SVG_AVATAR_BLUE,
	};
	const base = {
		creator,
		label: resolvePreviewScene("change", scene).label,
		time: "06-01 20:00",
	};
	switch (scene) {
		case "profile-avatar":
			return {
				...base,
				creator: { ...creator, avatar: SVG_AVATAR_PINK },
				avatar: true,
				beforeImage: SVG_AVATAR_BLUE,
				afterImage: SVG_AVATAR_PINK,
			};
		case "live-cover":
			return {
				...base,
				beforeImage: SVG_PREVIOUS_COVER,
				afterImage: SVG_COVER,
			};
		case "profile-bio":
			return {
				...base,
				long: true,
				before: packageText("internal.change.oldBio"),
				after: packageText("internal.change.newBio"),
			};
		case "fan-club-name":
			return {
				...base,
				before: packageText("internal.change.oldClub"),
				after: packageText("internal.change.newClub"),
			};
		case "live-title":
			return {
				...base,
				long: true,
				before: packageText("internal.change.oldTitle"),
				after: packageText("internal.change.newTitle"),
			};
		case "live-area":
			return {
				...base,
				before: packageText("internal.change.oldArea"),
				after: packageText("internal.change.newArea"),
			};
		default:
			return { ...base, before: creator.name + " 01", after: creator.name };
	}
}

// ── 词云卡 ────────────────────────────────────────────────────────────────────
function wordCloudSample(): SampleProps<"wordcloud"> {
	// 画布上的词由 `wordCloudInitScript` 另行追加(几百 KB 的脚本),卡壳这一半不带词 ——
	// 预览里那块画布是空的,皮肤能改的也正是卡壳这一半。
	return {
		creatorName: packageText("image.preview.sample-cards.3"),
		creatorAvatarUrl: SVG_AVATAR_BLUE,
	};
}

// ── 出口 ──────────────────────────────────────────────────────────────────────

const SAMPLES: {
	[K in CardKind]: (scene: string, options: SampleCardOptions) => SampleProps<K>;
} = {
	live: liveSample,
	post: postSample,
	superchat: superchatSample,
	membership: (_scene, options) => membershipSample(options.membershipTier),
	roastBoard: roastBoardSample,
	roastSolo: roastSoloSample,
	change: changeSample,
	wordcloud: wordCloudSample,
};

/**
 * 某种卡 + 某个场景的示例数据。`scene` 缺省或不认识 → 用该卡种的**第一个**场景
 * (不报错:场景名是从 URL / 请求体来的,面板换了一版、链接被人存过书签都会送来旧名字,
 * 为这个给用户一张错误页不值)。
 *
 * 同时返回实际采用的场景，预览回应无需再做一次回退判断。
 *
 * 喂 `renderCardWithSkin(kind, props, manifest)`。契约里视频 / 图廊那两组字段、动态类型都
 * 跟着 `node` 走(ADR-0019 决策 68),不再另交原始动态。
 */
export async function sampleCard<K extends CardKind>(
	kind: K,
	scene?: string,
	options: SampleCardOptions = {},
): Promise<{ scene: string; props: SampleProps<K> }> {
	const picked = resolvePreviewScene(kind, scene);
	return { scene: picked.id, props: SAMPLES[kind](picked.id, options) };
}
