/**
 * 单元测试 — CSV 导出。
 *
 * 核心守的是**表头与数据同源**:曾经是两份手写平行名单,靠位置对齐。屏幕上那张
 * 表因为同样的写法整体错位过一次(见 columns.ts),CSV 这边零覆盖,错了也没人知道。
 *
 * 所以下面用**哨兵值**:每个数值字段给一个互不相同的数,一旦某列取错字段,
 * 断言立刻能指出错到哪一列 —— 而不是「长度对得上就算过」。
 *
 * 两支订阅都导(ADR-0020):身份那几列是「平台 / UID / 外部 ID」—— 「UID」照旧只放 B 站的 uid(老的导出拿它
 * 对账的照样对得上),拓展行的外部 id 另起一列,不塞进 UID(另一个平台上的另一个人,ADR-0019 决策 73)。
 */

import { beforeEach, describe, expect, it } from "vite-plus/test";
import { i18n } from "../../../i18n";

// These fixtures explicitly describe Chinese exports.
beforeEach(() => i18n.set({ locale: "zh-CN", voice: "plain" }));

import type { UpStatsRow } from "../../../services/stats.js";
import { buildCsv, type CsvWho, csvColumns } from "../csv.js";

/** 每个字段一个独一无二的哨兵值,任何一列取错都会露馅。 */
function sentinel(over: Partial<UpStatsRow> & { uid?: string } = {}): UpStatsRow {
	const { uid = "777", ...rest } = over;
	return {
		subscriptionId: "s777",
		identity: { sourceKey: "bilibili", externalId: uid },
		followers: 1,
		net1d: 2,
		net7d: 3,
		netWindow: 4,
		series: [],
		cumulative: [],
		activity: [],
		recording: { posts: [], live: [], followers: [] },
		// 投稿 5、动态 6:行上存的是带视频的 5 条与全部作品 11 条,「动态」是相减出来的。
		videoPosts: 5,
		posts: 11,
		liveSessions: 7,
		liveHours: 8,
		liveTimedSessions: 9,
		maxViewers: 10,
		avgViewers: 11,
		lastActivityAt: "2026-05-16T00:00:00.000Z",
		live: false,
		...rest,
	};
}

/** 拓展行:身份的来源键是拓展 id。 */
function extSentinel(over: Partial<UpStatsRow> = {}): UpStatsRow {
	return {
		...sentinel(over),
		subscriptionId: "s-dy",
		identity: { sourceKey: "douyin", externalId: "sec-1" },
	};
}

const who: CsvWho = {
	nameOf: (r) => `名字-${r.identity.externalId}`,
	platformOf: (r) => (r.identity.sourceKey === "douyin" ? "抖音" : "B 站"),
};

describe("csvColumns", () => {
	it("窗口天数进表头", () => {
		expect(csvColumns(7).map((c) => c.header)).toContain("近7日粉丝");
		expect(csvColumns(90).map((c) => c.header)).toContain("近90日粉丝");
	});

	it("每一列都取到它自己那个字段 —— 哨兵值逐列对位", () => {
		const cols = csvColumns(30);
		const got = Object.fromEntries(cols.map((c) => [c.header, c.value(sentinel(), who)]));
		expect(got).toEqual({
			创作者: "名字-777",
			平台: "B 站",
			ID: "777",
			粉丝数: "1",
			近7日粉丝: "3",
			近30日粉丝: "4",
			投稿: "5",
			动态: "6",
			直播场次: "7",
			"直播时长(h)": "8.0",
			单场最高观看: "10",
			最后活动: "2026-05-16T00:00:00.000Z",
		});
	});

	it("拓展行:平台写平台名、外部 id 进自己那一列,UID 空着 —— 外部 id 不塞进 UID", () => {
		const cols = csvColumns(30);
		const got = Object.fromEntries(cols.map((c) => [c.header, c.value(extSentinel(), who)]));
		expect(got).toMatchObject({
			创作者: "名字-sec-1",
			平台: "抖音",
			ID: "sec-1",
			粉丝数: "1",
			单场最高观看: "10",
		});
	});

	it("列序跟屏幕上那张表一致 —— 上面那条是对象比较,钉不住顺序", () => {
		// 导出的就是屏幕上那张表,两边列序必须同步(见 columns.ts 的分组说明):
		// 「投稿」与「动态」相邻,直播三列成组。只改一边的话这条会红。
		expect(csvColumns(30).map((c) => c.header)).toEqual([
			"创作者",
			"平台",
			"ID",
			"粉丝数",
			"近7日粉丝",
			"近30日粉丝",
			"投稿",
			"动态",
			"直播场次",
			"直播时长(h)",
			"单场最高观看",
			"最后活动",
		]);
	});

	it("支持自定义 identityOf 导出聚合的多账号拼接 ID", () => {
		const row = sentinel({ subscriptionGroupId: "g1" });
		const out = buildCsv([row], 30, {
			nameOf: () => "楚河",
			platformOf: () => "B 站 / 抖音",
			identityOf: () => "111 / d222",
		});
		expect(out.split("\n")[1]).toContain("楚河,B 站 / 抖音,111 / d222,1,");
	});
});

describe("buildCsv", () => {
	it("表头列数与数据列数恒等 —— 这是同源写法要保证的第一件事", () => {
		const lines = buildCsv([sentinel(), extSentinel(), sentinel({ uid: "888" })], 30, who).split(
			"\n",
		);
		const width = lines[0]?.split(",").length;
		expect(width).toBe(csvColumns(30).length);
		for (const line of lines.slice(1)) expect(line.split(",")).toHaveLength(width);
	});

	it("无记录写空单元格,不写 0 —— 导出的表要能直接拿去算", () => {
		const csv = buildCsv(
			[sentinel({ followers: null, videoPosts: null, posts: null, liveHours: null })],
			30,
			who,
		);
		const cells = csv.split("\n")[1]?.split(",") ?? [];
		expect(cells[3]).toBe(""); // 粉丝数
		expect(cells[6]).toBe(""); // 投稿
		expect(cells[9]).toBe(""); // 直播时长
	});

	it("0 照常写 0,不与无记录混为一谈", () => {
		const csv = buildCsv([sentinel({ videoPosts: 0, posts: 0, liveHours: 0 })], 30, who);
		const cells = csv.split("\n")[1]?.split(",") ?? [];
		expect(cells[6]).toBe("0");
		expect(cells[9]).toBe("0.0");
	});

	it("昵称里的逗号 / 引号按 RFC4180 转义,不撕裂列", () => {
		const csv = buildCsv([sentinel()], 30, { ...who, nameOf: () => 'A,B"C' });
		const line = csv.split("\n")[1] ?? "";
		expect(line.startsWith('"A,B""C",')).toBe(true);
		// 转义之后列数仍然对得上 —— 撕裂的话这里会多出一列。
		expect(line.split(",").length).toBeGreaterThanOrEqual(csvColumns(30).length);
	});

	it("空行集也产出表头,导出的文件不会是空的", () => {
		expect(buildCsv([], 30, who)).toBe(
			csvColumns(30)
				.map((c) => c.header)
				.join(","),
		);
	});
});

it("translated CSV headers leave original identities, raw names, numeric cells and missing values unchanged", () => {
	for (const [locale, header] of [
		[
			"en",
			"creator,Platform,ID,Followers,7-day follower change,30-day follower change,Video posts,Posts,Live streams,Live duration (h),Highest viewers per stream,Last activity",
		],
		[
			"ja",
			"クリエイター,プラットフォーム,ID,フォロワー数,過去7日のフォロワー増減,過去30日のフォロワー増減,動画投稿,投稿,配信回数,配信時間（h）,1配信の最多視聴者数,最終活動日時",
		],
		[
			"zh-TW",
			"創作者,平台,ID,粉絲數,近7日粉絲增減,近30日粉絲增減,影片投稿,動態,直播場次,直播時長（h）,單場最高觀看人數,最後活動時間",
		],
	] as const) {
		i18n.set({ locale, voice: "plain" });
		const csv = buildCsv([extSentinel({ followers: null, videoPosts: 0, posts: 0 })], 30, {
			...who,
			nameOf: () => "原作者甲",
			platformOf: () => "原平台",
		});
		expect(csv.split("\n")).toEqual([
			header,
			"原作者甲,原平台,sec-1,,3,4,0,0,7,8.0,10,2026-05-16T00:00:00.000Z",
		]);
	}
});
