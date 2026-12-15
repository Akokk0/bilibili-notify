import { packageText } from "@bilibili-notify/internal/texts";
/**
 * **出厂示例卡片数据** —— 卡片皮肤编辑器实时预览用的那一套 props(ADR-0014)。用户在面板上
 * 改皮肤 JSON,服务端拿这里的示例数据走 `renderCardWithSkin` 画一张给他看。
 *
 * ⛔ **与 `__tests__/fixtures/card-fixtures.ts` 刻意各存一份,两边谁也不许 import 谁**。那份
 * 夹具钉着 23 张逐字节的基准快照,它的全部价值就是**冻住不动**;示例数据反过来要随产品的
 * 观感一起动(换文案、加场景、换占位图)。共用一份的话,以后调一句示例文案就会把那 23 张
 * 快照整片打红,而那片红没有任何含义 —— 所以「像但不是同一份」在这儿是刻意的。
 *
 * 三条硬约束:
 * - **确定性**:同样入参每次产出同一份 HTML。不读时钟、不摇随机数,时间一律写死字符串 ——
 *   预览是要拿去和上一版对着看的,自己会飘的话看不出是皮肤改动还是数据变了。
 * - **不联网**:头像 / 封面 / 徽章全是内联 SVG 的 `data:` URI(与 `routes/cards.ts` 的预览
 *   占位同款)。预览随手就会被连按十几次,每次都去 B 站取图既慢又会在无网环境下开天窗。
 * - **口吻统一**:一律「示例 xxx」,不编真实 UP 名、不编真实链接。
 *
 * 场景表(`CARD_PREVIEW_SCENES`)不在这儿,住在 `@bilibili-notify/internal` —— 面板也要读它
 * 画那排场景按钮,理由见那边的注释。
 */

import {
	type Attachment,
	type CardKind,
	formatCount,
	type MembershipTier,
	type Post,
	type PostImage,
	resolvePreviewScene,
} from "@bilibili-notify/internal";
import type { CardPropsByKind } from "../blocks/frames";
import { escapeHtml } from "../html-escape";
import { buildMembershipCardView } from "../membership-view";
import { buildSuperchatCardView } from "../superchat-view";
import type { LiveCardView } from "../templates/live-card";
import { nodeFromPost } from "../templates/post-node";

/** 一份示例 props 就是该卡种的真 props。 */
type SampleProps<K extends CardKind> = CardPropsByKind[K];

export const SAMPLE_AVATAR_REF = `${"0".repeat(63)}1.png`;
export interface SampleCardOptions {
	/** 仅使用本地构造的数据，样例不代表来源实际提供了哪些字段。 */
	sample?: "standard" | "full" | "sparse" | "long" | "locked";
	creator?: { creatorName: string; creatorAvatarUrl?: string };
	/** 上会员卡示例用的那一档(取自在册来源声明的会员体系);画 `membership` 卡时必给,没给就抛。 */
	membershipTier?: MembershipTier;
	/** 作品卡片正文最大行数：`0` = 不限制，正整数 = 自定义上限，缺省 = 出厂默认。 */
	postMaxLines?: number;
}

function createSamples() {
	// ── 占位图 ────────────────────────────────────────────────────────────────────
	//
	// 与 `apps/server/src/routes/cards.ts` 里那四个同款(那边是路由的私有常量,跨包 import 一个
	// 路由文件的私有常量不成立,所以这里照抄一份)。第五个是舰长徽章:真卡上那是 B 站的徽章图
	// (远端 URL),预览不许联网,拿一块同尺寸的色块顶上。

	const SVG_COVER =
		"data:image/svg+xml;utf8,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 600 338'%3E%3Crect width='600' height='338' fill='%23FB7299'/%3E%3Ctext x='50%25' y='50%25' fill='white' font-size='32' text-anchor='middle' dominant-baseline='middle'%3ECover%3C/text%3E%3C/svg%3E";

	const SVG_AVATAR_PINK =
		"data:image/svg+xml;utf8,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'%3E%3Ccircle cx='32' cy='32' r='32' fill='%23FB7299'/%3E%3Ctext x='50%25' y='52%25' fill='white' font-size='28' text-anchor='middle' dominant-baseline='middle'%3EC%3C/text%3E%3C/svg%3E";

	const SVG_AVATAR_BLUE =
		"data:image/svg+xml;utf8,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'%3E%3Ccircle cx='32' cy='32' r='32' fill='%2300AEEC'/%3E%3Ctext x='50%25' y='52%25' fill='white' font-size='30' text-anchor='middle' dominant-baseline='middle'%3EC%3C/text%3E%3C/svg%3E";

	const SVG_AVATAR_FAN = `data:image/svg+xml;utf8,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'%3E%3Ccircle cx='32' cy='32' r='32' fill='%23fdcb6e'/%3E%3Ctext x='50%25' y='52%25' fill='white' font-size='28' text-anchor='middle' dominant-baseline='middle'%3E${encodeURIComponent(escapeHtml(packageText("image.preview.sample-cards.1")))}%3C/text%3E%3C/svg%3E`;

	/** 上舰卡的徽章位(真卡上是 B 站的舰长图,175×175 当背景铺)。 */
	const SVG_GUARD_BADGE = `data:image/svg+xml;utf8,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 175 175'%3E%3Ccircle cx='87' cy='87' r='72' fill='%234ebcec' opacity='0.85'/%3E%3Ctext x='50%25' y='52%25' fill='white' font-size='42' font-weight='bold' text-anchor='middle' dominant-baseline='middle'%3E${encodeURIComponent(escapeHtml(packageText("image.preview.sample-cards.2")))}%3C/text%3E%3C/svg%3E`;

	/** 示例主播 / 示例作者的公共身份,四种卡上是同一个人。 */
	const MASTER = {
		name: packageText("image.preview.sample-cards.3"),
		face: SVG_AVATAR_BLUE,
	} as const;

	// ── 直播卡 ────────────────────────────────────────────────────────────────────

	/**
	 * 两个场景的差异全在这几项里(其余字段共用)。
	 *
	 * 示例直接写块吃的那一份({@link LiveCardView}):卡上那句时间写死,不读时钟。数据区跟着
	 * 直播中报人气、粉丝数和本场累计观看，下播报点赞与累计观看。
	 */
	type LiveSceneOverlay = Pick<LiveCardView, "status" | "time"> &
		Partial<Pick<LiveCardView, "currentViewers" | "likes" | "totalViewers" | "followers">>;

	const LIVE_SCENES: Record<string, LiveSceneOverlay> = {
		streaming: {
			status: "streaming",
			time: packageText("image.preview.sample-cards.4"),
			currentViewers: formatCount(123_456),
			totalViewers: formatCount(31_200),
			followers: formatCount(88_800),
		},
		ended: {
			status: "end",
			time: packageText("image.preview.sample-cards.5"),
			likes: formatCount(20_133),
			totalViewers: formatCount(31_200),
		},
	};

	function liveSample(scene: string, { sample, creator }: SampleCardOptions): LiveCardView {
		return {
			creatorName: MASTER.name,
			creatorAvatarUrl: MASTER.face,
			title:
				sample === "long"
					? packageText("image.preview.longLiveTitle")
					: packageText("image.preview.sample-cards.6"),
			category: packageText("image.preview.sample-cards.7"),
			description:
				sample === "long"
					? packageText("image.preview.longLiveDescription")
					: packageText("image.preview.sample-cards.8"),
			// 「正在直播」那一档真机上铺的是实时关键帧;示例里两个场景是同一块占位图。
			cover: SVG_COVER,
			hasCover: true,
			currentViewers: "",
			heatScore: "",
			vipViewers: "",
			likes: "",
			totalViewers: "",
			followers: "",
			followersDelta: "",
			...LIVE_SCENES[scene],
			...creator,
			...(sample === "sparse"
				? { category: "", currentViewers: "", totalViewers: "", likes: "", followers: "0" }
				: {}),
			...(sample === "full"
				? {
						currentViewers: "",
						totalViewers: "",
						heatScore: formatCount(276000),
						vipViewers: "682",
					}
				: {}),
		};
	}

	// ── 动态卡 ────────────────────────────────────────────────────────────────────

	/**
	 * 动态卡的示例**直接写成 `Post`**(㉑c 第 5 步):出图器只认中立的作品,示例就是它吃的那份输入,经
	 * `nodeFromPost` 造成块吃的节点 —— 与真出卡(`ImageRenderer.generatePostCard`)同一条路,预览与真出图只要
	 * 各拼各的,迟早长成两副样子。
	 *
	 * 时间真机上由渲染器按时钟算,示例里写死「刚刚」—— 预览要的是稳定;数字走卡片同款的万 / 亿写法
	 * (`formatCount`,在 `nodeFromPost` 里),免得示例上的数字和真卡长得不是一回事。
	 *
	 * 头像与真出卡走同一条路:`Creator.avatar` 是图库引用,示例放一个**内置的示例引用**({@link SAMPLE_AVATAR_REF}),
	 * 解析口(这里就是一张写死的表)把它认成内置头像图 —— 示例要保持确定性、不联网、不依赖盘上有什么,所以认得它的
	 * 是示例自己的解析口,不是服务端的图库(那里没有这张图)。
	 */
	const FMT = {
		time: () => packageText("image.preview.sample-cards.9"),
		imageUrl: (ref: string): string | undefined => SAMPLE_IMAGES[ref],
	};

	/** 内置的示例头像引用:形状合规(`<sha256>.<扩展名>`)、不会与任何真图撞名;只有示例的解析口认得它。 */

	/**
	 * 醒目留言卡 / 会员卡示例里观众的头像引用。与真出卡同一条路(输入里的头像是图库引用,经示例的解析口认成内置图):
	 * 示例里画出头像格,皮肤作者好对着看;真机上拿不到头像时那一格整块收起。
	 */
	const SAMPLE_FAN_AVATAR_REF = `${"0".repeat(63)}2.png`;
	const SAMPLE_NEW_MEMBER_AVATAR_REF = `${"0".repeat(63)}3.png`;
	/** 示例视频的封面、会员卡的档位徽章:同样是引用(出图只认引用,只有地址的图画占位)。 */
	const SAMPLE_COVER_REF = `${"0".repeat(63)}4.png`;
	const SAMPLE_BADGE_REF = `${"0".repeat(63)}5.png`;

	/** 图文场面一共几张图(图廊最满的样子)。 */
	const SAMPLE_PIC_COUNT = 9;
	/** 图文场面第 `n` 张图(从 1 数)的引用,排在上面那几个内置引用之后。 */
	const samplePicRef = (n: number): string => `${(5 + n).toString(16).padStart(64, "0")}.png`;

	/**
	 * 图文场面的占位图:编了号、两色相间,一眼看得出排列顺序。现画的内联 SVG,不带任何外部素材。
	 */
	function samplePicImage(n: number, width: number, height: number): string {
		const fill = n % 2 === 1 ? "%23FB7299" : "%2300AEEC";
		return `data:image/svg+xml;utf8,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 ${width} ${height}'%3E%3Crect width='${width}' height='${height}' fill='${fill}'/%3E%3Ctext x='50%25' y='50%25' fill='white' font-size='96' text-anchor='middle' dominant-baseline='middle'%3E${n}%3C/text%3E%3C/svg%3E`;
	}

	/** 图文场面每张图的尺寸:第 5 张是**长图**(高超过宽的两倍),好让九宫格里那个「长图」角标也有地方露面。 */
	const samplePicSize = (n: number): { width: number; height: number } => ({
		width: 400,
		height: n === 5 ? 1000 : 400,
	});

	/** 示例里用到的内置图:引用 → 图(与 `routes/cards.ts` 的预览占位同款 SVG,外加图文场面现画的九张)。 */
	const SAMPLE_IMAGES: Readonly<Record<string, string>> = {
		[SAMPLE_AVATAR_REF]: SVG_AVATAR_BLUE,
		[SAMPLE_FAN_AVATAR_REF]: SVG_AVATAR_FAN,
		[SAMPLE_NEW_MEMBER_AVATAR_REF]: SVG_AVATAR_PINK,
		[SAMPLE_COVER_REF]: SVG_COVER,
		[SAMPLE_BADGE_REF]: SVG_GUARD_BADGE,
		...Object.fromEntries(
			Array.from({ length: SAMPLE_PIC_COUNT }, (_, i) => {
				const { width, height } = samplePicSize(i + 1);
				return [samplePicRef(i + 1), samplePicImage(i + 1, width, height)];
			}),
		),
	};

	/** 示例视频本身。「视频投稿」与转发场面框里那条用的是同一个视频,只是外面那条动态不同。 */
	const SAMPLE_VIDEO: NonNullable<Post["video"]> = {
		cover: { ref: SAMPLE_COVER_REF },
		title: packageText("image.preview.sample-cards.10"),
		description: packageText("image.preview.sample-cards.11"),
		durationSec: 967,
		views: 18_000,
		danmaku: 129,
	};

	/** 示例作者:大会员,名字走粉色那一支,皮肤里这条最容易被写死的前景色吃掉。 */
	const SAMPLE_CREATOR = { name: MASTER.name, isPremium: true, avatar: SAMPLE_AVATAR_REF } as const;
	const SAMPLE_PUBLISHED_AT = "2027-01-15T08:00:00.000Z";

	const SAMPLE_TOPIC = packageText("image.preview.sample-cards.12");
	const SAMPLE_TEXT = packageText("image.preview.sample-cards.13");

	/**
	 * 附加内容块在默认皮肤里是独立一块,不给的话预览里整块是空的 —— 皮肤作者就看不到自己给它写的样式。
	 */
	const SAMPLE_ATTACHMENT: Attachment = {
		kind: "card",
		title: packageText("image.preview.sample-cards.14"),
		lines: [
			{ text: packageText("image.preview.sample-cards.15") },
			{ text: packageText("image.preview.sample-cards.16") },
		],
		button: { text: packageText("image.preview.sample-cards.17"), enabled: true },
	};

	/**
	 * 字段最全的那条动态:正文 + 视频卡 + 话题 + 附加内容 + 互动数。
	 *
	 * **它自己不再是一个场面**(2026-09-19 拍板):四场按主媒体分,而它在出图端与「视频投稿」
	 * 是同一种卡。留着是因为另外两处照它长:**转发场面框里那条原动态**就是它(内层那张卡
	 * 一次把各块都占上,转发那一层才看得出内外同源),以及下面的 `SAMPLE_TEXT_POST` ——
	 * 纯文字那条 = 它去掉视频。
	 */
	const SAMPLE_AV_POST: Post = {
		creator: SAMPLE_CREATOR,
		publishedAt: SAMPLE_PUBLISHED_AT,
		label: packageText("image.preview.sample-cards.18"),
		topic: SAMPLE_TOPIC,
		text: SAMPLE_TEXT,
		richText: [{ kind: "text", text: SAMPLE_TEXT }],
		video: SAMPLE_VIDEO,
		attachment: SAMPLE_ATTACHMENT,
		stats: { shares: 128, comments: 456, likes: 7890 },
	};

	/**
	 * 「纯文字」场面(**默认**)—— 没有主媒体的那一条:正文 + 话题 + 附加内容 + 互动数。
	 * 它是底档 —— 正文、话题、附加内容这三块只有在这一场才一次看得全(视频那场三样都没有)。
	 *
	 * 除了视频,每一样都照 `SAMPLE_AV_POST` 取:各写一份的话两条示例迟早会漂,而「同一段正文在两种卡上
	 * 长什么样」正是写皮肤的人要对着看的。
	 */
	const SAMPLE_TEXT_POST: Post = {
		creator: SAMPLE_CREATOR,
		publishedAt: SAMPLE_PUBLISHED_AT,
		topic: SAMPLE_TOPIC,
		text: SAMPLE_TEXT,
		richText: [{ kind: "text", text: SAMPLE_TEXT }],
		attachment: SAMPLE_ATTACHMENT,
		stats: { shares: 128, comments: 456, likes: 7890 },
	};

	/**
	 * 「视频投稿」场面 —— 真机上 UP 发视频推过来的那张:B 站给的这类动态通常**没有**动态正文、
	 * 话题与附加内容(视频的简介在视频卡里),只有作者、视频卡、互动数。与 `apps/server/src/bilibili/video-card.ts`
	 * 为链接解析造出来的那条同一个形状。
	 */
	const SAMPLE_VIDEO_POST: Post = {
		creator: SAMPLE_CREATOR,
		publishedAt: SAMPLE_PUBLISHED_AT,
		label: packageText("image.preview.sample-cards.19"),
		text: "",
		video: SAMPLE_VIDEO,
		stats: { shares: 32, comments: 214, likes: 3456 },
	};

	/** 图文场面的第 `n` 张图:引用(图在 {@link SAMPLE_IMAGES})加宽高 —— 皮肤作者要给长图角标写样式。 */
	function samplePic(n: number): PostImage {
		return { ref: samplePicRef(n), ...samplePicSize(n) };
	}

	/**
	 * 「图文」场面(场景 id 为 `pics`)—— 一段正文 + 九张图(图廊最满的样子)。图在 `images`,
	 * 渲染器与契约的 `pics.*` 都从这里取。
	 */
	const SAMPLE_PICS_TEXT = packageText("image.preview.sample-cards.20");
	const SAMPLE_DRAW_POST: Post = {
		creator: SAMPLE_CREATOR,
		publishedAt: SAMPLE_PUBLISHED_AT,
		text: SAMPLE_PICS_TEXT,
		richText: [{ kind: "text", text: SAMPLE_PICS_TEXT }],
		images: Array.from({ length: SAMPLE_PIC_COUNT }, (_, i) => samplePic(i + 1)),
		stats: { shares: 64, comments: 128, likes: 2048 },
	};

	/**
	 * 转发场面的那条动态 —— 示例转发者转了上面那条投稿。
	 *
	 * 转发框里是**另一整张卡**(同一批块、同一份皮肤),而它在编辑器里原本一眼都看不到:
	 * 动态卡从前只有一个场面,示例数据里没有转发。`repost` 直接指字段最全那条
	 * (`SAMPLE_AV_POST`),不另写一份 —— 两份示例迟早会漂,而「内层画的和外层是同一套
	 * 东西」正是这个场面要给人看的,内层块占得越满越看得出来。
	 */
	const SAMPLE_FORWARD_TEXT = packageText("image.preview.sample-cards.21");
	const SAMPLE_FORWARD_POST: Post = {
		creator: {
			name: packageText("image.preview.sample-cards.22"),
			isPremium: false,
			avatar: SAMPLE_AVATAR_REF,
		},
		publishedAt: SAMPLE_PUBLISHED_AT,
		text: SAMPLE_FORWARD_TEXT,
		richText: [{ kind: "text", text: SAMPLE_FORWARD_TEXT }],
		repost: SAMPLE_AV_POST,
		stats: { shares: 12, comments: 34, likes: 567 },
	};

	const DYNAMIC_SCENES: Record<string, Post> = {
		text: SAMPLE_TEXT_POST,
		video: SAMPLE_VIDEO_POST,
		pics: SAMPLE_DRAW_POST,
		forward: SAMPLE_FORWARD_POST,
	};

	function dynamicSample(scene: string, options: SampleCardOptions): SampleProps<"post"> {
		const post = { ...(DYNAMIC_SCENES[scene] ?? SAMPLE_TEXT_POST) };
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
		const node = nodeFromPost(view, { ...FMT, postMaxLines: options.postMaxLines });
		return {
			node: options.creator ? { ...node, ...options.creator, creatorIsPremium: false } : node,
		};
	}

	// ── 醒目留言卡 ────────────────────────────────────────────────────────────────

	function scSample(): SampleProps<"superchat"> {
		// 档由来源按平台规矩算好、随输入带来(B 站那头在 `superchatEventFromLiveEvent`:100 元落第 3 档、挂 300 秒);
		// 示例直接写算好的档,颜色与时长的排版走真出卡同一条路(`buildSuperchatCardView`),不手抄一份。
		return buildSuperchatCardView(
			{
				viewer: {
					name: packageText("image.preview.sample-cards.23"),
					avatar: SAMPLE_FAN_AVATAR_REF,
				},
				creator: SAMPLE_CREATOR,
				text: packageText("image.preview.sample-cards.24"),
				amount: 100,
				currency: "CNY",
				tier: { rank: 3, durationSec: 300 },
			},
			{ imageUrl: FMT.imageUrl },
		);
	}

	// ── 上舰卡 ────────────────────────────────────────────────────────────────────

	function membershipSample(captain: MembershipTier | undefined): SampleProps<"membership"> {
		// 档的各项取自调用方递进来的那一档(档色与宣告语哪天调了,预览不会还停在老样子;出图器自己不认识任何平台的
		// 档位表);徽章换成内联的色块(引用,经示例的解析口认成内置图)—— 真卡上那是开机抓进图库的官方图标,
		// 示例里不带任何平台的美术素材。
		if (!captain) throw new Error(packageText("image.preview.sample-cards.25"));
		return buildMembershipCardView(
			{
				viewer: {
					name: packageText("image.preview.sample-cards.26"),
					avatar: SAMPLE_NEW_MEMBER_AVATAR_REF,
				},
				creator: SAMPLE_CREATOR,
				tier: {
					name: captain.name,
					rank: captain.rank,
					color: captain.color,
					colorEnd: captain.colorEnd,
					announcement: captain.announcement,
					icon: { ref: SAMPLE_BADGE_REF },
				},
			},
			{ imageUrl: FMT.imageUrl },
		);
	}

	// ── 锐评卡 ────────────────────────────────────────────────────────────────────

	/**
	 * 真机上每位 UP 的强调色由 `identityColor` 按人算(B 站按 uid、拓展按「拓展 id:外部 id」,与面板上同一位 UP
	 * 同色);示例里没有真人,直接写死三个分得开的色。
	 */
	const SAMPLE_UPS = {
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

	function roastBoardSample(): SampleProps<"roastBoard"> {
		return {
			days: 30,
			pigeon: { ...SAMPLE_UPS.first, reason: packageText("image.preview.sample-cards.30") },
			// 不给头像那一位是**故意**的:卡片会退成首字母圆牌,皮肤得连那一支一起看过。
			diligent: { ...SAMPLE_UPS.second, reason: packageText("image.preview.sample-cards.31") },
			roast: [
				{ ...SAMPLE_UPS.first, comment: packageText("image.preview.sample-cards.32") },
				{ ...SAMPLE_UPS.second, comment: packageText("image.preview.sample-cards.33") },
			],
			// 刻意不按分数排 —— 卡片自己会排,顺带证明预览走的是真排版。
			scores: [
				{ ...SAMPLE_UPS.first, score: 41 },
				{ ...SAMPLE_UPS.second, score: 96 },
				{ ...SAMPLE_UPS.third, score: 12 },
			],
		};
	}

	function roastSoloSample(): SampleProps<"roastSolo"> {
		return {
			days: 7,
			creator: SAMPLE_UPS.first,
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

	// ── 词云卡 ────────────────────────────────────────────────────────────────────

	function wordCloudSample(): SampleProps<"wordcloud"> {
		// 画布上的词由 `wordCloudInitScript` 另行追加(几百 KB 的脚本),卡壳这一半不带词 ——
		// 预览里那块画布是空的,皮肤能改的也正是卡壳这一半。
		return { creatorName: MASTER.name, creatorAvatarUrl: MASTER.face };
	}

	// ── 出口 ──────────────────────────────────────────────────────────────────────

	/** 示例卡的调用方递进来的东西(出图器不认识任何平台,平台相关的数据由调用方给)。 */

	/** 动态那份要 await(正文由真正的构建器造),别的都是同步 —— 出口那头统一 await 一次。 */
	const SAMPLES: {
		[K in CardKind]: (
			scene: string,
			options: SampleCardOptions,
		) => SampleProps<K> | Promise<SampleProps<K>>;
	} = {
		live: liveSample,
		post: dynamicSample,
		superchat: scSample,
		membership: (_scene, options) => membershipSample(options.membershipTier),
		roastBoard: roastBoardSample,
		roastSolo: roastSoloSample,
		wordcloud: wordCloudSample,
	};

	return SAMPLES;
}

/**
 * 某种卡 + 某个场景的示例数据。`scene` 缺省或不认识 → 用该卡种的**第一个**场景
 * (不报错:场景名是从 URL / 请求体来的,面板换了一版、链接被人存过书签都会送来旧名字,
 * 为这个给用户一张错误页不值)。
 *
 * 签名保持 **async**:唯一的消费方(预览路由)本来就在 async 里,别的卡种的示例也可能需要异步取东西。
 *
 * 喂 `renderCardWithSkin(kind, props, manifest)`。契约里视频 / 图廊那两组字段、动态类型都
 * 跟着 `node` 走(ADR-0019 决策 68),不再另交原始动态。
 */
export async function sampleCard<K extends CardKind>(
	kind: K,
	scene?: string,
	options: SampleCardOptions = {},
): Promise<{ props: SampleProps<K> }> {
	const picked = resolvePreviewScene(kind, scene);
	const props = await createSamples()[kind](picked.id, options);
	return { props };
}
