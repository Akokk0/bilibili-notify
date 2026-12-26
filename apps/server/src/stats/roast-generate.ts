import { CommentaryGenerator } from "@bilibili-notify/ai";
/**
 * 服务端自主生成锐评 —— 取数 → 调 AI → 解析,一条不依赖前端的路。
 *
 * 在这之前,锐评只能由页面发起:`POST /roast` 生成、前端拿到结果、再原样回传给
 * `/roast/push` 推出去。那条链路的地基是「主人看过卡片才决定推」,服务端从不自己
 * 生成。定时推送没有前端也没有人在场,于是把生成部分抽到这里,让路由和调度器共用
 * 同一份实现 —— 否则两条路会各自演化,页面上看到的和定时发出去的迟早不是一回事。
 *
 * **取数用注入的回调**,不在这里自己实现:`/overview` 的取数背着 TTL 缓存、跨 UP 的热力图遮罩和
 * 时区对齐。路由与调度器传进来的都是 `createStatsOverview` 那个函数(经 `roastOverviewFetcher` 收成失败为
 * `null` 的形状),直接调用,不再绕一圈进程内 HTTP。
 */
import type {
	StatsOverviewResponse,
	StatsRoastResult,
	StatsSoloRoastResult,
	UpStatsRow,
} from "@bilibili-notify/contract";
import {
	type Failure,
	fail,
	ok,
	type Result,
	type Subscription,
	type SubscriptionGroup,
} from "@bilibili-notify/internal";
import { promptNounsOf } from "../ai/prompt-nouns.js";
import { t } from "../i18n/index.js";
import type { RouteDeps } from "../routes/types.js";
import {
	builtinPersonasOf,
	resolveAiOverride,
	toGeneratorConfig,
	webSearchExecutorForAi,
} from "../runtime/ai-config.js";
import { roastPlatformLabel, roastRowName } from "./roast-subject.js";
import {
	buildRoastPrompt,
	buildSoloRoastPrompt,
	parseRoastReply,
	parseSoloRoastReply,
	type RoastInput,
} from "./roast.js";

/** 生成只用得到这两样,不牵整份 RouteDeps —— 调度器不该为了生成一份周报去凑 puppeteer。 */
export type RoastGenDeps = Pick<RouteDeps, "runtime" | "store">;

/** 取数回调。路由与调度器各自提供,内部都是直接调 `/overview` 的那个取数函数;取不到是 `null`。 */
export type OverviewFetcher = (days: number, tz: number) => Promise<StatsOverviewResponse | null>;

/**
 * 生成的结果:`{ ok: true, result }` 或一个失败(`code` + `message`,ADR-0026)。
 *
 * 失败在**产生的地方**就带上码与给人看的话,路由直接 `respondFailure`、调度器直接拿 `message` 私聊
 * —— 从前这里只留一个分类 `kind`,路由与调度器再各拿它去翻文案与状态码,措辞改一处忘一处。
 */
export type RoastGenResult<T> = Result<{ result: T }>;

/**
 * 每种失败的码与话。话是路由的错误体、调度器私聊的那一句共用的一套措辞。
 *
 * - 「没配 / 没开」是 `not_configured`(要主人去配,等是等不好的):智能女仆没开,以及榜单要至少 2 位
 *   订阅才评得出鸽王(先去订阅够);
 * - 服务没起、取数失败、模型出错、回复读不懂是 `unavailable`(稍后重试);
 * - 订阅 id 对不上、该 UP 这个窗口没数据是 `not_found`。
 */
const GEN_FAILURE = {
	notReady: () => fail("unavailable", t("roast.generate.notReady")),
	aiDisabled: () => fail("not_configured", t("roast.generate.aiDisabled")),
	/** 数据统计总开关关着:锐评只读统计,数据停更还去评旧数据没有意义(ADR-0027 决策 9)。 */
	statsDisabled: () => fail("not_configured", t("roast.generate.statsDisabled")),
	overviewFailed: () => fail("unavailable", t("roast.generate.overviewFailed")),
	tooFewUps: () => fail("not_configured", t("roast.generate.tooFewCreators")),
	notSubscribed: () => fail("not_found", t("roast.generate.notSubscribed")),
	noData: () => fail("not_found", t("roast.generate.noData")),
	parseFailed: () => fail("unavailable", t("roast.generate.parseFailed")),
	/** 模型那头的错(密钥不对、余额不足、网络):对端给的原因就是主人要看的,原话进 `message`。 */
	aiError: (err: unknown): Failure => {
		const reason = err instanceof Error ? err.message : String(err);
		return fail("unavailable", reason.trim() === "" ? t("roast.generate.aiErrorNoReason") : reason);
	},
} as const;

function readGroups(store: RoastGenDeps["store"]): SubscriptionGroup[] {
	return typeof store.getSubscriptionGroups === "function" ? store.getSubscriptionGroups() : [];
}

function rowSourceKeys(row: UpStatsRow): string[] {
	return row.members && row.members.length > 0
		? row.members.map((m) => m.identity.sourceKey)
		: [row.identity.sourceKey];
}

/**
 * overview 的一行 → 喂给 prompt 的输入。两处生成同一套字段。
 *
 * 两支订阅的行都收(ADR-0020 决策 12:一张榜混着比):回指的键是行的键 —— 订阅 id(决策 18);名字走
 * `roast-subject.ts` 那两条链(决策 3),平台一列 B 站写「B 站」、拓展写清单里的平台名。聚合行用聚合名
 * 与去重拼接的成员平台名。`sub` 对不上(取完数这一刻订阅被删了)时名字按行上带的身份兜底。
 */
function toRoastInput(
	deps: RoastGenDeps,
	row: UpStatsRow,
	sub: Subscription | undefined,
	group?: SubscriptionGroup,
): RoastInput {
	const platform =
		row.members && row.members.length > 0
			? [...new Set(row.members.map((m) => roastPlatformLabel(deps, m.identity)))].join(" / ")
			: roastPlatformLabel(deps, row.identity);
	return {
		subscriptionId: row.subscriptionId,
		platform,
		name: group ? group.name : roastRowName(deps, row, sub),
		net7d: row.net7d,
		netWindow: row.netWindow,
		videoPosts: row.videoPosts,
		posts: row.posts,
		liveSessions: row.liveSessions,
		liveHours: row.liveHours,
		lastActivityAt: row.lastActivityAt,
	};
}

/** 这两个函数只读 `ai` 的这个投影,不为它们抄一遍完整类型。 */
type RoastAiSettings = ReturnType<RoastGenDeps["store"]["getGlobals"]>["ai"];

/**
 * 锐评的一次性生成器。pipeline.commentary 那台是常驻的,这里刻意自建(见调用点
 * 注释),所以搜索源也得自己接 —— 常驻那台的接线惠及不到它。
 */
function makeRoastGenerator(
	deps: RoastGenDeps,
	aiSettings: RoastAiSettings,
	builtins: ReturnType<typeof builtinPersonasOf>,
): CommentaryGenerator {
	const generator = new CommentaryGenerator({
		serviceCtx: deps.runtime.serviceCtx,
		config: toGeneratorConfig(aiSettings, builtins),
		nouns: promptNounsOf(deps),
	});
	generator.setWebSearchSource(() => webSearchExecutorForAi(aiSettings));
	return generator;
}

/**
 * `scenes.roast` 开着才给 override 盖 webSearch 章。关着时**原样递回 base**
 * (可能是 undefined)—— 「没覆盖递 undefined 而不是空对象」是被测试钉住的契约,
 * 空对象会让「有没有 override」这个判断失真。
 */
function roastSearchOverride(
	aiSettings: RoastAiSettings,
	base?: Parameters<CommentaryGenerator["comment"]>[3],
): Parameters<CommentaryGenerator["comment"]>[3] {
	return aiSettings.search.scenes.roast ? { ...base, webSearch: true } : base;
}

/** 榜单锐评:全体订阅(两支混着)一起评,需要至少 2 位做对照 —— 两支加起来数人头。 */
export async function generateBoardRoast(
	deps: RoastGenDeps,
	opts: { days: number; tz: number; fetchOverview: OverviewFetcher },
): Promise<RoastGenResult<StatsRoastResult>> {
	const pipeline = deps.runtime.pipeline;
	if (!pipeline) return GEN_FAILURE.notReady();

	const globals = deps.store.getGlobals();
	const aiSettings = globals.ai;
	if (!aiSettings.enabled) return GEN_FAILURE.aiDisabled();
	if (!globals.stats.enabled) return GEN_FAILURE.statsDisabled();

	const overview = await opts.fetchOverview(opts.days, opts.tz);
	if (!overview) return GEN_FAILURE.overviewFailed();

	// 行与订阅都以订阅 id 为键(ADR-0020 决策 1 的 🔗):按它对,外部 id 恰好等于某个 uid 也不串。
	const subById = new Map(deps.store.getSubscriptions().map((s) => [s.id, s]));
	const groupById = new Map(readGroups(deps.store).map((g) => [g.id, g]));
	const activeRows = overview.rows.filter((r) => {
		if (!r.subscriptionGroupId) return true;
		const group = groupById.get(r.subscriptionGroupId);
		return group ? group.enabled : true;
	});
	const ups = activeRows.map((r) =>
		toRoastInput(
			deps,
			r,
			subById.get(r.subscriptionId),
			r.subscriptionGroupId ? groupById.get(r.subscriptionGroupId) : undefined,
		),
	);
	if (ups.length < 2) return GEN_FAILURE.tooFewUps();
	const sourceKeys = [...new Set(activeRows.flatMap(rowSourceKeys))];
	const nouns = promptNounsOf(deps)(sourceKeys);

	const generator = makeRoastGenerator(deps, aiSettings, builtinPersonasOf(globals));
	let reply: string;
	try {
		// `comment()` 而不是 `chat()` —— 工具默认不挂,只有 scenes.roast 开着时才
		// 带上 web_search(见 roastSearchOverride)。chat() 会挂上整套 B 站工具与工具
		// 铁律,模型可能中途发起 tool call 而不是回 JSON(详见 stats-roast-call.test.ts)。
		reply = await generator.comment(
			buildRoastPrompt(ups, opts.days, nouns),
			undefined,
			undefined,
			roastSearchOverride(aiSettings),
			sourceKeys,
		);
	} catch (err) {
		return GEN_FAILURE.aiError(err);
	}

	const result = parseRoastReply(reply, ups);
	// 解析不出来就直说,不把半截结构渲染成一张看着像模像样的卡。
	if (!result) return GEN_FAILURE.parseFailed();
	return ok({ result });
}

/**
 * 单人锐评:只就这一位说话,没有「至少 2 位」那道闸门,但带上他自己的人格。两支订阅都行,按订阅 id 认
 * (ADR-0020 决策 18)。
 */
export async function generateSoloRoast(
	deps: RoastGenDeps,
	opts: { subscriptionId: string; days: number; tz: number; fetchOverview: OverviewFetcher },
): Promise<RoastGenResult<StatsSoloRoastResult>> {
	const pipeline = deps.runtime.pipeline;
	if (!pipeline) return GEN_FAILURE.notReady();

	// 先确认这条聚合或订阅真的在。不校验的话,任何人构造一个 id 就能让我们拿着
	// 一份空数据去请求模型 —— 白烧 token,还会渲染出一张查无此人的卡。
	const group = readGroups(deps.store).find((g) => g.id === opts.subscriptionId);
	const sub = group
		? undefined
		: deps.store.getSubscriptions("effective").find((s) => s.id === opts.subscriptionId);
	if (!group && !sub) return GEN_FAILURE.notSubscribed();

	const globals = deps.store.getGlobals();
	const aiSettings = globals.ai;
	if (!aiSettings.enabled) return GEN_FAILURE.aiDisabled();
	if (!globals.stats.enabled) return GEN_FAILURE.statsDisabled();

	const overview = await opts.fetchOverview(opts.days, opts.tz);
	if (!overview) return GEN_FAILURE.overviewFailed();
	const targetId = group ? group.id : (sub as Subscription).id;
	const row = overview.rows.find((r) => r.subscriptionId === targetId);
	if (!row) return GEN_FAILURE.noData();

	const up = toRoastInput(deps, row, sub, group);
	const sourceKeys = [...new Set(rowSourceKeys(row))];
	const nouns = promptNounsOf(deps)(sourceKeys);

	const generator = makeRoastGenerator(deps, aiSettings, builtinPersonasOf(globals));
	// per-UP / 聚合人格:与动态点评 / 下播总结同源。评的就是这一位创作者(或聚合),
	// 主人单配的人格没有理由不算数。
	const aiOverride = resolveAiOverride(
		group ?? (sub as Subscription),
		aiSettings,
		builtinPersonasOf(globals),
	);
	let reply: string;
	try {
		// scene / imageUrls 留空:锐评既不属于 dynamic 也不属于 liveSummary,更没有图。
		reply = await generator.comment(
			buildSoloRoastPrompt(up, opts.days, nouns),
			undefined,
			undefined,
			roastSearchOverride(aiSettings, aiOverride),
			sourceKeys,
		);
	} catch (err) {
		return GEN_FAILURE.aiError(err);
	}

	const result = parseSoloRoastReply(reply, up);
	if (!result) return GEN_FAILURE.parseFailed();
	return ok({ result });
}
