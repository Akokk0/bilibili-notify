/**
 * 单元测试 — stats 聚合层(纯函数,无 IO)。
 *
 * 这层只认中立的种类(带不带视频)与数字峰值(ADR-0020 决策 5 / 7 的 🔗)。
 * 0.x 的 B 站类型串怎么归类,钉在 migration/__tests__/bili-dynamic-type.test.ts、「1.2万」怎么解析(只给迁移用,㉒d 起)钉在 migration/__tests__/bili-viewers.test.ts;0.x 的老 B 站行改写成中立形状之后
 * 算出与改之前同样的数,钉在 migration/__tests__/zero-generation-stats.test.ts。
 */

import { describe, expect, it } from "vite-plus/test";
import {
	countPosts,
	dailyActivityCounts,
	dailyFansSeries,
	localDayKey,
	mergeCarryForwardValues,
	mergeGroupStatsRow,
	recordingDays,
	summarizeLiveSessions,
	summarizeLiveSessionsWithSamples,
	windowSinceIso,
} from "../aggregate.js";
import type { RecordingKind } from "../store.js";

/** UTC+8 的 getTimezoneOffset() 口径。 */
const TZ_CN = -480;
/** 北京时间 2026-05-16 h 时的 UTC ISO。 */
const CN = (day: number, h: number) => new Date(Date.UTC(2026, 4, day, h - 8, 0, 0)).toISOString();

describe("countPosts", () => {
	it("带视频的单独计一格,全部作品另计一格(带视频的也算在内)", () => {
		const got = countPosts([
			{ id: "1", hasVideo: true, publishedAt: CN(16, 10) },
			{ id: "2", hasVideo: true, publishedAt: CN(16, 11) },
			{ id: "3", hasVideo: false, publishedAt: CN(16, 12) },
		]);
		expect(got).toEqual({ videoPosts: 2, posts: 3 });
	});

	it("空输入 → 全 0", () => {
		expect(countPosts([])).toEqual({ videoPosts: 0, posts: 0 });
	});
});

describe("dailyFansSeries — 按本地日归并的每日净增", () => {
	const now = new Date(CN(16, 23));

	it("每日净增 = 当日末值 − 前一日末值", () => {
		const samples = [
			{ sampledAt: CN(14, 23), followers: 1000 },
			{ sampledAt: CN(15, 10), followers: 1050 },
			{ sampledAt: CN(15, 23), followers: 1100 },
			{ sampledAt: CN(16, 22), followers: 1180 },
		];
		const got = dailyFansSeries(samples, { days: 2, tzOffsetMin: TZ_CN, now });
		expect(got).toEqual([
			{ d: "2026-05-15", net: 100, value: 1100 },
			{ d: "2026-05-16", net: 80, value: 1180 },
		]);
	});

	it("按本地日切分 —— UTC+8 的当日 07:00 属于当天,不能落到前一天", () => {
		const samples = [
			{ sampledAt: CN(15, 23), followers: 500 },
			{ sampledAt: CN(16, 7), followers: 560 },
		];
		const got = dailyFansSeries(samples, { days: 1, tzOffsetMin: TZ_CN, now });
		expect(got).toEqual([{ d: "2026-05-16", net: 60, value: 560 }]);
	});

	it("某日无样本 → net 为 null,不拿 0 冒充「当天没涨粉」", () => {
		const samples = [
			{ sampledAt: CN(14, 23), followers: 1000 },
			{ sampledAt: CN(16, 12), followers: 1200 },
		];
		const got = dailyFansSeries(samples, { days: 2, tzOffsetMin: TZ_CN, now });
		expect(got[0]).toEqual({ d: "2026-05-15", net: null, value: null });
		// 15 号没数据,16 号的基线要回退到 14 号的末值
		expect(got[1]).toEqual({ d: "2026-05-16", net: 200, value: 1200 });
	});

	it("窗口内最早一天没有前一日基线 → net 为 null", () => {
		const samples = [{ sampledAt: CN(16, 12), followers: 300 }];
		const got = dailyFansSeries(samples, { days: 1, tzOffsetMin: TZ_CN, now });
		expect(got).toEqual([{ d: "2026-05-16", net: null, value: 300 }]);
	});

	it("掉粉 → 负数净增", () => {
		const samples = [
			{ sampledAt: CN(15, 23), followers: 900 },
			{ sampledAt: CN(16, 23), followers: 850 },
		];
		const got = dailyFansSeries(samples, { days: 1, tzOffsetMin: TZ_CN, now });
		expect(got[0]?.net).toBe(-50);
	});

	it("空样本 → 每天都是 null,长度仍等于 days", () => {
		const got = dailyFansSeries([], { days: 3, tzOffsetMin: TZ_CN, now });
		expect(got).toHaveLength(3);
		expect(got.every((p) => p.net === null)).toBe(true);
	});
});

describe("summarizeLiveSessions", () => {
	it("统计场次与总时长(只算已闭合的场)", () => {
		const got = summarizeLiveSessions([
			{ startedAt: CN(15, 10), endedAt: CN(15, 13) },
			{ startedAt: CN(16, 20), endedAt: CN(16, 22) },
		]);
		expect(got.sessions).toBe(2);
		expect(got.hours).toBeCloseTo(5, 5);
	});

	it("未闭合的场按「到现在为止」算时长 —— 服务器在 UP 开播中途启动时,这一场不能算 0", () => {
		const now = new Date(Date.parse(CN(16, 22)));
		const got = summarizeLiveSessions([{ startedAt: CN(16, 20), current: true }], {
			now,
			isLive: true,
		});
		expect(got.sessions).toBe(1);
		expect(got.hours).toBeCloseTo(2, 5);
	});

	it("直播中重启:盘上留着关服截断的 end,引擎说在播 → 按到现在算,不冻结在截断点", () => {
		// 20:00 开播 → 22:00 关服(closeOpenSessions 补一帧 end)→ 重启后 bootstrap
		// 又观测到同一场,store 据此打上 current。此刻 23:00 看统计页,这一场已经播了
		// 3 小时,不是被截断的 2 小时 —— 曾经带 endedAt 的场次一律按 endedAt 算,
		// 于是「正在直播时看」这个最常用的时刻恰恰是错的。
		const got = summarizeLiveSessions(
			[{ startedAt: CN(16, 20), endedAt: CN(16, 22), current: true }],
			{ now: new Date(Date.parse(CN(16, 23))), isLive: true },
		);
		expect(got.hours).toBeCloseTo(3, 5);
	});

	it("同一条记录,引擎说不在播 → 照旧按盘上的 end 算,不拿 now 硬凑", () => {
		// 另一种可能的来源:真下播之后又写了一帧同时刻的 start。store 分不出这两者,
		// 所以 `current` 只说「最后一次观测时敞着」,拍板的是 isLive。
		const got = summarizeLiveSessions(
			[{ startedAt: CN(16, 20), endedAt: CN(16, 22), current: true }],
			{ now: new Date(Date.parse(CN(16, 23))), isLive: false },
		);
		expect(got.hours).toBeCloseTo(2, 5);
	});

	it("在播时长会随时间增长 —— 这个数按定义就是时点相关的", () => {
		const s = [{ startedAt: CN(16, 20), current: true }];
		const a = summarizeLiveSessions(s, { now: new Date(Date.parse(CN(16, 21))), isLive: true });
		const b = summarizeLiveSessions(s, { now: new Date(Date.parse(CN(16, 23))), isLive: true });
		expect(b.hours).toBeGreaterThan(a.hours);
	});

	it("崩溃遗留的未闭合 start 不计时长 —— 只有最后一场才可能是真·在播", () => {
		// 5/15 开播后进程被杀,end 帧永远没写;5/16 正常播了一场 2 小时。
		// 若把那条悬空的 start 也按「到现在」算,它会一直涨到滑出时间窗为止。
		const got = summarizeLiveSessions(
			[{ startedAt: CN(15, 10) }, { startedAt: CN(16, 20), endedAt: CN(16, 22) }],
			{ now: new Date(Date.parse(CN(16, 23))), isLive: false },
		);
		expect(got.hours).toBeCloseTo(2, 5);
	});

	it("最后一场未闭合但 UP 此刻并不在播(丢了 end 帧)→ 不计时长", () => {
		// 在播状态由调用方从引擎拿,是唯一权威。没有它就无法区分「正在播」
		// 和「播完了但 end 帧丢了」,后者按到现在算会无限增长。
		const got = summarizeLiveSessions([{ startedAt: CN(16, 20) }], {
			now: new Date(Date.parse(CN(16, 23))),
			isLive: false,
		});
		expect(got.sessions).toBe(1);
		expect(got.hours).toBe(0);
	});

	it("已闭合的场不受 now 影响 —— 历史数据保持幂等", () => {
		const s = [{ startedAt: CN(15, 10), endedAt: CN(15, 13) }];
		const a = summarizeLiveSessions(s, { now: new Date(Date.parse(CN(16, 21))) });
		const b = summarizeLiveSessions(s, { now: new Date(Date.parse(CN(20, 21))) });
		expect(a.hours).toBe(b.hours);
	});

	it("开播时间晚于 now(时钟漂移)时夹成 0,不出负时长", () => {
		const got = summarizeLiveSessions([{ startedAt: CN(16, 22), current: true }], {
			now: new Date(Date.parse(CN(16, 20))),
			isLive: true,
		});
		expect(got.hours).toBe(0);
	});

	it("已闭合与在播混合时两者相加", () => {
		const got = summarizeLiveSessions(
			[
				{ startedAt: CN(15, 10), endedAt: CN(15, 12) },
				{ startedAt: CN(16, 20), current: true },
			],
			{ now: new Date(Date.parse(CN(16, 23))), isLive: true },
		);
		expect(got.sessions).toBe(2);
		// 已闭合的 2h + 在播的 3h
		expect(got.hours).toBeCloseTo(5, 5);
	});

	it("峰值取全窗口最大,场均取各场峰值的平均", () => {
		const got = summarizeLiveSessions([
			{ startedAt: CN(15, 10), endedAt: CN(15, 12), peakTotalViewers: 10_000 },
			{ startedAt: CN(16, 10), endedAt: CN(16, 12), peakTotalViewers: 30_000 },
		]);
		expect(got.maxViewers).toBe(30000);
		expect(got.avgViewers).toBe(20000);
	});

	it("没有任何峰值样本 → 峰值/场均为 null,不返回 0", () => {
		const got = summarizeLiveSessions([{ startedAt: CN(15, 10), endedAt: CN(15, 12) }]);
		expect(got.maxViewers).toBeNull();
		expect(got.avgViewers).toBeNull();
	});

	it("空输入 → 全零场次、零时长、null 峰值", () => {
		expect(summarizeLiveSessions([])).toEqual({
			sessions: 0,
			hours: 0,
			timedSessions: 0,
			maxViewers: null,
			avgViewers: null,
		});
	});
});

describe("坏时间戳守卫 —— 一行脏数据不能掀翻整个接口", () => {
	// fans jsonl 只校验 `typeof parsed.ts === "string"`,不校验可解析性,所以坏 ts
	// 确实到得了这里。守卫被拆掉的话 `new Date(NaN).toISOString()` 抛 RangeError,
	// /api/stats/overview 整个 500 —— 而这两处此前从没有测试让守卫取到 true。
	it("localDayKey 解析不出时返回 null,不抛", () => {
		expect(localDayKey("不是时间")).toBeNull();
		expect(localDayKey("")).toBeNull();
	});

	it("dailyFansSeries 跳过坏采样,其余照常出数", () => {
		const got = dailyFansSeries(
			[
				{ sampledAt: CN(15, 10), followers: 100 },
				{ sampledAt: "坏行", followers: 999 },
				{ sampledAt: CN(16, 10), followers: 150 },
			],
			{ days: 2, tzOffsetMin: -480, now: new Date(Date.parse(CN(16, 12))) },
		);
		expect(got.map((p) => p.value)).toEqual([100, 150]);
		expect(got[1]?.net).toBe(50);
	});

	it("dailyActivityCounts 跳过坏事件,不整段崩掉", () => {
		const counts = dailyActivityCounts(
			[
				{ id: "a", hasVideo: true, publishedAt: "坏行" },
				{ id: "b", hasVideo: true, publishedAt: CN(16, 10) },
			],
			[],
			{ days: 2, tzOffsetMin: -480, now: new Date(Date.parse(CN(16, 12))) },
		);
		expect(counts).toEqual({ posts: [0, 1], live: [0, 0] });
	});
});

describe("dailyActivityCounts — 逐日活动次数(热力图数据源)", () => {
	it("通宵直播只在**开播**那天记一次活动,不摊到第二天", () => {
		// 源码注释写着「按开播那天记一次」,但全仓没有一场跨零点的 session,
		// 把 bump(s.startedAt) 换成 bump(s.endedAt ?? s.startedAt) 照样全绿。
		const counts = dailyActivityCounts(
			[],
			[{ startedAt: CN(16, 23), endedAt: CN(17, 2) }], // 23:00 开播,次日 02:00 下播
			{ days: 3, tzOffsetMin: -480, now: new Date(Date.parse(CN(17, 12))) },
		);
		// 轴是 [15日, 16日, 17日];这一场只该记在 16 日那格。
		expect(counts).toEqual({ posts: [0, 0, 0], live: [0, 1, 0] });
	});

	const now = new Date(CN(16, 23));
	const opts = { days: 3, tzOffsetMin: TZ_CN, now };

	it("动态 / 投稿 / 开播都算一次活动,按本地日归并;作品与直播分开数", () => {
		const got = dailyActivityCounts(
			[
				{ id: "a", hasVideo: true, publishedAt: CN(15, 10) },
				{ id: "b", hasVideo: false, publishedAt: CN(15, 20) },
				{ id: "c", hasVideo: false, publishedAt: CN(16, 9) },
			],
			[{ startedAt: CN(16, 21), endedAt: CN(16, 22) }],
			opts,
		);
		// 14 号无活动、15 号两条动态、16 号一条动态 + 一场直播
		expect(got).toEqual({ posts: [0, 2, 1], live: [0, 0, 1] });
	});

	it("长度恒等于 days,无活动的日子是 0", () => {
		expect(dailyActivityCounts([], [], opts)).toEqual({ posts: [0, 0, 0], live: [0, 0, 0] });
	});

	it("窗口外的事件不计入", () => {
		const got = dailyActivityCounts(
			[{ id: "old", hasVideo: false, publishedAt: CN(1, 10) }],
			[],
			opts,
		);
		expect(got).toEqual({ posts: [0, 0, 0], live: [0, 0, 0] });
	});
});

describe("recordingDays —— 「在记」账 → 窗口里每天在不在记", () => {
	const now = new Date(CN(16, 23));
	const entry = (kind: RecordingKind, fromIso: string, toIso: string) => ({
		kind,
		startedAt: fromIso,
		endedAt: toIso,
	});

	it("与某一天有交集就算在记,按请求的时区切天", () => {
		// 北京时间 15 日 23:00 - 16 日 01:00:跨北京零点的两个小时。
		const rows = [entry("posts", CN(15, 23), CN(16, 1))];
		expect(recordingDays(rows, "posts", { days: 3, tzOffsetMin: TZ_CN, now })).toEqual([
			false,
			true,
			true,
		]);
		// 同一份账换成 UTC:这两个小时是 UTC 的 15 日 15:00 - 17:00,只落在一天。
		expect(recordingDays(rows, "posts", { days: 3, tzOffsetMin: 0, now })).toEqual([
			false,
			true,
			false,
		]);
	});

	it("区间左闭右开:恰好在零点结束的区间不算占了下一天", () => {
		const rows = [entry("posts", CN(15, 22), CN(16, 0))];
		expect(recordingDays(rows, "posts", { days: 2, tzOffsetMin: TZ_CN, now })).toEqual([
			true,
			false,
		]);
	});

	it("只看这一项;重复、重叠、坏区间都不影响", () => {
		const rows = [
			entry("live", CN(16, 10), CN(16, 11)),
			entry("posts", CN(15, 3), CN(15, 3 + 1)),
			entry("posts", CN(15, 3), CN(15, 3 + 1)),
			entry("posts", CN(15, 3), CN(15, 20)),
			entry("posts", "坏", "坏"),
			entry("posts", CN(15, 10), CN(15, 9)),
		];
		expect(recordingDays(rows, "posts", { days: 3, tzOffsetMin: TZ_CN, now })).toEqual([
			false,
			true,
			false,
		]);
		expect(recordingDays(rows, "live", { days: 3, tzOffsetMin: TZ_CN, now })).toEqual([
			false,
			false,
			true,
		]);
	});

	it("长度恒等于 days,没有账就全是 false", () => {
		expect(recordingDays([], "followers", { days: 4, tzOffsetMin: 0, now })).toEqual([
			false,
			false,
			false,
			false,
		]);
	});
});

describe("summarizeLiveSessions — 时长已知的场次数", () => {
	it("时长未知的场次不进 timedSessions,免得把场均时长稀释掉", () => {
		// 场均时长 = 总时长 ÷ 场次。悬空那场时长未知、按 0 计,若它也进分母,
		// 「一场 4 小时 + 一场未知」会算成场均 2 小时 —— 两场里没有任何一场是 2 小时。
		const got = summarizeLiveSessions(
			[{ startedAt: CN(15, 10), endedAt: CN(15, 14) }, { startedAt: CN(16, 20) }],
			{ now: new Date(Date.parse(CN(16, 23))), isLive: false },
		);
		expect(got.sessions).toBe(2);
		expect(got.hours).toBeCloseTo(4, 5);
		expect(got.timedSessions).toBe(1);
	});

	it("在播那场算「时长已知」—— 它的时长是有意义的进行时数字", () => {
		const got = summarizeLiveSessions([{ startedAt: CN(16, 20), current: true }], {
			now: new Date(Date.parse(CN(16, 22))),
			isLive: true,
		});
		expect(got.timedSessions).toBe(1);
	});

	it("全部闭合时与场次数一致", () => {
		const got = summarizeLiveSessions([
			{ startedAt: CN(15, 10), endedAt: CN(15, 13) },
			{ startedAt: CN(16, 20), endedAt: CN(16, 22) },
		]);
		expect(got.timedSessions).toBe(2);
	});

	it("闭合但时长为负(时钟回拨)的场次同样不进分母", () => {
		// 回归:`timedSessions++` 曾在 `ms > 0` 判断之外无条件执行,于是这一场
		// **不计时长却计分母** —— 一场 4 小时 + 一场坏数据 = 场均 2 小时,
		// 又回到了这组测试开头要杜绝的那个数。end 早于 start 只可能是坏数据,
		// 与「悬空未闭合」一样属于时长未知,不是时长为零。
		const got = summarizeLiveSessions([
			{ startedAt: CN(15, 10), endedAt: CN(15, 14) },
			{ startedAt: CN(16, 20), endedAt: CN(16, 19) },
		]);
		expect(got.sessions).toBe(2);
		expect(got.hours).toBeCloseTo(4, 5);
		expect(got.timedSessions).toBe(1);
	});

	it("end 时刻解析不出来的场次不进分母", () => {
		const got = summarizeLiveSessions([
			{ startedAt: CN(15, 10), endedAt: CN(15, 14) },
			{ startedAt: CN(16, 20), endedAt: "不是时间" },
		]);
		expect(got.hours).toBeCloseTo(4, 5);
		expect(got.timedSessions).toBe(1);
	});
});

describe("summarizeLiveSessions — 在播那场靠标记认,不靠数组位置", () => {
	it("被标记 current 的场次即使不在末尾,也按「到现在」计时长", () => {
		// listLiveSessions 按 startedAt 认场次,早先的场次可能被重新打开 ——
		// 于是「敞开的那场」不再必然排在数组末尾。靠位置猜会记到错的那场头上。
		const got = summarizeLiveSessions(
			[{ startedAt: CN(16, 1), current: true }, { startedAt: CN(16, 2) }],
			{ now: new Date(Date.parse(CN(16, 5))), isLive: true },
		);
		// 在播的是 01:00 那场 → 4h;末尾那场是悬空记录,不计时长。
		expect(got.hours).toBeCloseTo(4, 5);
	});

	it("没有任何场次被标记 current → 都是悬空记录,一律不计时长", () => {
		const got = summarizeLiveSessions([{ startedAt: CN(16, 1) }, { startedAt: CN(16, 2) }], {
			now: new Date(Date.parse(CN(16, 5))),
			isLive: true,
		});
		expect(got.hours).toBe(0);
	});
});

describe("summarizeLiveSessions — isLive 是悬空记录的止损闸门", () => {
	// 覆盖缺口回归:所有 `current: true` 的用例此前都配 `isLive: true`,所有
	// `isLive: false` 的用例都用不带 `current` 的场次 —— 两个守卫只在对角线上
	// 被验过,于是把 `&& opts.isLive === true` 整条删掉,全仓测试照样全绿。
	//
	// 这个守卫拦的是:进程被杀 → 场次留着 `current` 标记 → 重启回来时 UP 早已
	// 下播。若只认 `current`,这条悬空记录会一路涨到滑出时间窗为止(90 天窗口
	// ≈ 2160 小时),把「直播时长 Top」彻底冲垮。
	it("标了 current 但 UP 此刻并不在播 → 不计时长,也不进分母", () => {
		const got = summarizeLiveSessions([{ startedAt: CN(16, 20), current: true }], {
			now: new Date(Date.parse(CN(18, 20))), // 两天后才重启回来
			isLive: false,
		});
		expect(got.sessions).toBe(1);
		expect(got.hours).toBe(0);
		expect(got.timedSessions).toBe(0);
	});

	it("缺省不传 isLive 时按「不在播」处理 —— 拿不到权威状态宁可少算", () => {
		const got = summarizeLiveSessions([{ startedAt: CN(16, 20), current: true }], {
			now: new Date(Date.parse(CN(18, 20))),
		});
		expect(got.hours).toBe(0);
		expect(got.timedSessions).toBe(0);
	});
});

describe("summarizeLiveSessions — 没采到峰值的场次", () => {
	// 「1.2万 / 亿 / 解析不出」的换算㉒d 起只留在迁移(`migration/stats.ts` 的 `parseBiliViewers`);
	// 这里只剩数字,守的是同一条口径:没采到的场不是 0,不进平均。
	it("没有峰值的场整场跳过,不是当成 0 混进平均值", () => {
		// 「未知不是零」——一个静默的 0 会把场均峰值拖下水,而且看不出来。
		const got = summarizeLiveSessions([
			{ startedAt: CN(15, 10), endedAt: CN(15, 12), peakTotalViewers: 10_000 },
			{ startedAt: CN(16, 20), endedAt: CN(16, 22) },
		]);
		expect(got.maxViewers).toBe(10_000);
		expect(got.avgViewers).toBe(10_000);
	});
});

describe("windowSinceIso — 窗口起点对齐本地日边界", () => {
	// 页面上每条序列都按本地日分桶,而窗口合计数(投稿/动态/场次/时长)是拿这个
	// 起点直接去筛原始记录的。两把尺子不一致,合计数就会多吃进热力图和净增柱状图
	// 从未展示过的那小半天。
	it("起点落在窗口首日的本地 00:00,而不是此刻往前推 N×24 小时", () => {
		// UTC+8 的客户端在本地 2026-07-21 10:00(= 02:00Z)打开近 30 日。
		const now = new Date("2026-07-21T02:00:00.000Z");
		expect(windowSinceIso(30, TZ_CN, now)).toBe("2026-06-21T16:00:00.000Z"); // 本地 06-22 00:00
	});

	it("与前端日轴的首日严格同一天 —— 这就是「同一把尺子」的定义", () => {
		const now = new Date("2026-07-21T02:00:00.000Z");
		const since = windowSinceIso(30, TZ_CN, now);
		const firstAxisDay = localDayKey(
			new Date(now.getTime() - 29 * 86_400_000).toISOString(),
			TZ_CN,
		);
		expect(localDayKey(since, TZ_CN)).toBe(firstAxisDay);
	});

	it("UTC 客户端(tz=0)退化成整日边界", () => {
		const now = new Date("2026-07-21T10:30:00.000Z");
		expect(windowSinceIso(7, 0, now)).toBe("2026-07-15T00:00:00.000Z");
	});

	it("近 1 日 = 今天本地 00:00 起,不是过去 24 小时", () => {
		const now = new Date("2026-07-21T02:00:00.000Z");
		expect(windowSinceIso(1, TZ_CN, now)).toBe("2026-07-20T16:00:00.000Z");
	});
});

describe("summarizeLiveSessions — 跨窗口起始的在播场次", () => {
	const NOW = new Date("2026-07-21T02:00:00.000Z");
	/** 30 小时前开播、此刻仍在播的挂机直播。 */
	const marathon = [{ startedAt: "2026-07-19T20:00:00.000Z", current: true }];

	it("时长只算窗口内那一段,不把窗口之前的小时数一起报出来", () => {
		// 近 1 日:窗口起点是本地 07-21 00:00(= 07-20T16:00Z),到此刻 10 小时。
		const since = windowSinceIso(1, TZ_CN, NOW);
		const got = summarizeLiveSessions(marathon, {
			now: NOW,
			isLive: true,
			sinceMs: Date.parse(since),
		});
		expect(got.hours).toBeCloseTo(10, 5);
		expect(got.sessions).toBe(1);
	});

	it("不给 sinceMs 时照旧算整场 —— 既有调用方语义不变", () => {
		const got = summarizeLiveSessions(marathon, { now: NOW, isLive: true });
		expect(got.hours).toBeCloseTo(30, 5);
	});
});

describe("mergeCarryForwardValues & mergeGroupStatsRow", () => {
	it("carry-forward: 窗口中断档沿用前值，全员缺失保持 null，首次采样前不虚构", () => {
		const merged = mergeCarryForwardValues([
			{ values: [100, null, 130, null] },
			{ baseline: 50, values: [null, null, 60, null] },
		]);
		expect(merged).toEqual([150, null, 190, null]);

		const lateJoin = mergeCarryForwardValues([
			{ values: [100, 110, 120] },
			{ values: [null, 50, null] },
		]);
		expect(lateJoin).toEqual([100, 160, 170]);
	});

	it("mergeGroupStatsRow: 合计粉丝与净增、热力图并集求和、观看数按样本场次加权平均", () => {
		const m1 = summarizeLiveSessionsWithSamples(
			[
				{ startedAt: CN(15, 10), endedAt: CN(15, 12), peakTotalViewers: 100 },
				{ startedAt: CN(15, 14), endedAt: CN(15, 16), peakTotalViewers: 100 },
				{ startedAt: CN(15, 18), endedAt: CN(15, 20), peakTotalViewers: 100 },
			],
			{ now: new Date(CN(16, 20)) },
		);
		const m2 = summarizeLiveSessionsWithSamples(
			[{ startedAt: CN(16, 10), endedAt: CN(16, 12), peakTotalViewers: 500 }],
			{ now: new Date(CN(16, 20)) },
		);
		const row1 = {
			subscriptionId: "s1",
			identity: { sourceKey: "bilibili", externalId: "1" },
			followers: 1000,
			net1d: 10,
			net7d: 50,
			netWindow: 100,
			series: [null, 10],
			cumulative: [1000, 1010],
			activity: [1, null],
			recording: { posts: [true, false], live: [true, false], followers: [true, true] },
			videoPosts: 2,
			posts: 5,
			liveSessions: m1.sessions,
			liveHours: m1.hours,
			liveTimedSessions: m1.timedSessions,
			maxViewers: m1.maxViewers,
			avgViewers: m1.avgViewers,
			lastActivityAt: "2026-05-15T10:00:00.000Z",
			live: false,
		};
		const row2 = {
			subscriptionId: "s2",
			identity: { sourceKey: "douyin", externalId: "d1" },
			followers: null,
			net1d: null,
			net7d: null,
			netWindow: null,
			series: [null, null],
			cumulative: [null, null],
			activity: [null, 2],
			recording: { posts: [false, true], live: [false, true], followers: [false, false] },
			videoPosts: 1,
			posts: 2,
			liveSessions: m2.sessions,
			liveHours: m2.hours,
			liveTimedSessions: m2.timedSessions,
			maxViewers: m2.maxViewers,
			avgViewers: m2.avgViewers,
			lastActivityAt: "2026-05-16T10:00:00.000Z",
			live: true,
		};
		const grouped = mergeGroupStatsRow({ id: "g1", avatarSubscriptionId: "s2" }, [
			{
				row: row1,
				liveRecorded: true,
				viewerSampleCount: m1.viewerSampleCount,
				viewerSum: m1.viewerSum,
			},
			{
				row: row2,
				liveRecorded: true,
				viewerSampleCount: m2.viewerSampleCount,
				viewerSum: m2.viewerSum,
			},
		]);
		expect(grouped.subscriptionId).toBe("g1");
		expect(grouped.subscriptionGroupId).toBe("g1");
		expect(grouped.identity).toEqual(row2.identity);
		expect(grouped.followers).toBe(1000);
		expect(grouped.net1d).toBe(10);
		expect(grouped.activity).toEqual([1, 2]);
		expect(grouped.recording).toEqual({
			posts: [true, true],
			live: [true, true],
			followers: [true, true],
		});
		expect(grouped.posts).toBe(7);
		expect(grouped.videoPosts).toBe(3);
		expect(grouped.liveSessions).toBe(4);
		expect(grouped.liveHours).toBe(8);
		expect(grouped.maxViewers).toBe(500);
		// True weighted mean: (3*100 + 1*500) / 4 = 200 (not (100+500)/2 = 300)
		expect(grouped.avgViewers).toBe(200);
		expect(grouped.lastActivityAt).toBe("2026-05-16T10:00:00.000Z");
		expect(grouped.live).toBe(true);
		expect(grouped.members).toEqual([row1, row2]);
	});
});
