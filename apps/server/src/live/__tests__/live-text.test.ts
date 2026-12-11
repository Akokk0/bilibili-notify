/**
 * 单元测试 — 三句直播文案的中立渲染:单遍替换与 `renderLiveText`。
 * (从 `bilibili/live/__tests__/template-renderer.test.ts` 跟着源文件搬来。)
 */

import { templateDefaultsFor } from "@bilibili-notify/internal/texts/builtin";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { i18n } from "../../i18n/index.js";
import {
	renderLiveSummary,
	renderLiveText,
	renderViewerChat,
	renderViewerEnter,
} from "../live-text";

afterEach(() => i18n.set({ locale: "zh-CN", voice: "maid" }));

it.each([
	["zh-CN", "甲 正在直播"],
	["zh-TW", "甲 正在直播"],
	["en", "甲 is live"],
	["ja", "甲が配信中です"],
] as const)(
	"%s omits unavailable duration from the default streaming message",
	(locale, expected) => {
		i18n.set({ locale, voice: "plain" });
		const input = { name: "甲", time: "" };
		expect(renderLiveText("liveStreaming", templateDefaultsFor(locale).liveStreaming, input)).toBe(
			expected,
		);
		expect(renderLiveText("liveStreaming", "{name} [{time}]", input)).toBe("甲 []");
	},
);

it.each([
	["en", "Not available yet"],
	["ja", "未取得"],
	["zh-TW", "尚未取得"],
] as const)("%s:缺观看数提示本地化,零值和来源成品文字照常", (locale, missing) => {
	i18n.set({ locale, voice: "plain" });
	const input = { name: "Original {time}", time: "Original duration" };
	expect(renderLiveText("liveStreaming", "{name}|{watched}|{time}", input)).toBe(
		`Original {time}|${missing}|Original duration`,
	);
	expect(renderLiveText("liveStreaming", "{watched}", { ...input, watched: 0 })).toBe("0");
	expect(
		renderLiveText("liveStart", "{follower}", { ...input, follower: "Original count 原文" }),
	).toBe("Original count 原文");
	expect(renderLiveText("liveStart", "{watched}", input)).toBe("{watched}");
});

/**
 * 三句直播文案的**中立渲染**(ADR-0019 决策 65 / 67):吃中立的值,B 站与拓展订阅的直播共用。数字排成
 * 「1.2万」、粉丝数变化带正负号,平台给的成品文字原样;没有的格子空着(决策 56:拓展没报过资料,粉丝那格
 * 就空着)。模板由调用方显式给出。
 */
describe("renderLiveText — 中立的三句直播文案", () => {
	it("数字排成卡片同款的写法", () => {
		expect(
			renderLiveText("liveStart", "{name} 开播啦，当前粉丝数：{follower}", {
				name: "甲",
				time: "5秒",
				follower: 12_345,
			}),
		).toBe("甲 开播啦，当前粉丝数：1.2万");
		expect(
			renderLiveText("liveStreaming", "{name} 正在直播，已播 {time}，累计观看：{watched}", {
				name: "甲",
				time: "2小时",
				watched: 23_456,
			}),
		).toBe("甲 正在直播，已播 2小时，累计观看：2.3万");
		const liveEnd = "{name} 下播啦，本次直播了 {time}，粉丝变化 {follower_change}";
		expect(
			renderLiveText("liveEnd", liveEnd, { name: "甲", time: "3小时", followerChange: 128 }),
		).toBe("甲 下播啦，本次直播了 3小时，粉丝变化 +128");
		expect(
			renderLiveText("liveEnd", liveEnd, { name: "甲", time: "3小时", followerChange: -12_000 }),
		).toBe("甲 下播啦，本次直播了 3小时，粉丝变化 -1.2万");
	});

	it("没有的格子空着,不写 undefined / 0", () => {
		expect(
			renderLiveText("liveStart", "{name} 开播啦，当前粉丝数：{follower}", {
				name: "甲",
				time: "5秒",
			}),
		).toBe("甲 开播啦，当前粉丝数：");
		expect(renderLiveText("liveEnd", "[{follower_change}]", { name: "甲", time: "1分" })).toBe(
			"[]",
		);
	});

	/**
	 * ㉒d:「正在直播」文案的 `{watched}` 缺数(一帧观看人数都没收到过、拓展没报累计观看)时,**由文字渲染器在出口印
	 * 「暂未获取到」**。从前是直播数据里被写进这句占位、B 站这头原样带来,缺了到这里只印空串。别的两句没有这个变量;
	 * 有数就走 `formatCount`,0 是真数(印「0」,不是占位)。
	 * 验红:把 `renderLiveText` 里缺数时的兜底去掉(印空串),前两条红;让 0 也当缺数,第三条红。
	 */
	it("{watched} 缺数:出口印「暂未获取到」", () => {
		expect(renderLiveText("liveStreaming", "{watched}|{time}", { name: "甲", time: "" })).toBe(
			"暂未获取到|",
		);
	});

	it("{watched} 有数走 formatCount;0 是真数,印「0」", () => {
		expect(renderLiveText("liveStreaming", "{watched}", { name: "甲", time: "", watched: 0 })).toBe(
			"0",
		);
		expect(
			renderLiveText("liveStreaming", "{watched}", { name: "甲", time: "", watched: 87_334 }),
		).toBe("8.7万");
	});

	it("别的两句没有 {watched} 这个变量:缺数不印占位,有 {watched} 的模板原样留着", () => {
		expect(renderLiveText("liveStart", "{watched}", { name: "甲", time: "" })).toBe("{watched}");
		expect(renderLiveText("liveEnd", "{watched}", { name: "甲", time: "" })).toBe("{watched}");
	});

	it("文字原样;每一种只认自己那几个变量", () => {
		expect(
			renderLiveText("liveStart", "{name}|{follower}|{watched}|{follower_change}", {
				name: "甲",
				time: "1分",
				follower: "12万",
				watched: 1,
				followerChange: 1,
			}),
		).toBe("甲|12万|{watched}|{follower_change}");
		expect(
			renderLiveText("liveStreaming", "{watched}|{follower}", {
				name: "甲",
				time: "1分",
				watched: 12_345,
				follower: 1,
			}),
		).toBe("1.2万|{follower}");
		expect(
			renderLiveText("liveEnd", "{follower_change}|{follower}", {
				name: "甲",
				time: "1分",
				followerChange: "+5",
				follower: 1,
			}),
		).toBe("+5|{follower}");
	});

	it("值里带 token 不被二次替换", () => {
		expect(
			renderLiveText("liveStart", "{name}|{time}", {
				name: "{follower}",
				time: "1分",
				follower: 5,
			}),
		).toBe("{follower}|1分");
	});

	it("`\\n` 展开为真换行;未知 token 原样保留", () => {
		expect(renderLiveText("liveStart", "{name}\\n{x}", { name: "A", time: "" })).toBe("A\n{x}");
	});
});

describe("renderViewerChat / renderViewerEnter — 占位符 name / viewer / msg", () => {
	it("特别弹幕:三个占位符", () => {
		expect(
			renderViewerChat({
				template: "{name}|{viewer}|{msg}|{msg}",
				viewerName: "小明",
				creatorName: "主播A",
				text: "你好",
			}),
		).toBe("主播A|小明|你好|你好");
	});

	it("特别进场:name / viewer;msg 不是它的变量,原样留着", () => {
		expect(
			renderViewerEnter({
				template: "{viewer} 进了 {name} {msg}",
				viewerName: "小明",
				creatorName: "主播A",
			}),
		).toBe("小明 进了 主播A {msg}");
	});

	it("观众名里带 token 不被二次替换", () => {
		expect(
			renderViewerEnter({
				template: "{viewer}|{name}",
				viewerName: "{name}",
				creatorName: "主播A",
			}),
		).toBe("{name}|主播A");
	});
});

/**
 * `renderLiveSummary` 的越界守卫(P2-D):此前无条件索引 topSenders[0..4],直播弹幕发送者不足 5 人时(很常见)
 * `undefined[0]` 直接抛 TypeError,整条直播总结推送失败。修复后缺位安全降级为空名 / 0 条。
 * (从 `bilibili/live/__tests__/template-renderer.test.ts` 搬来。)
 */
const SUMMARY_TPL =
	"发言{dmc}人 弹幕{dca}条 | 1:{un1}={dc1} 2:{un2}={dc2} 3:{un3}={dc3} 4:{un4}={dc4} 5:{un5}={dc5}";

describe("renderLiveSummary — topSenders <5 守卫", () => {
	it("topSenders 仅 2 人 → 不抛,缺位渲染为空名/0", () => {
		const out = renderLiveSummary({
			template: SUMMARY_TPL,
			senderCount: 2,
			fanClubName: "",
			viewerChatCount: 15,
			topSenders: [
				["alice", 10],
				["bob", 5],
			],
		});
		expect(out).toContain("1:alice=10");
		expect(out).toContain("2:bob=5");
		expect(out).toContain("3:=0");
		expect(out).toContain("5:=0");
		expect(out).toContain("发言2人 弹幕15条");
	});

	it("topSenders 为空 → 不抛,全部空名/0", () => {
		expect(() =>
			renderLiveSummary({
				template: SUMMARY_TPL,
				senderCount: 0,
				fanClubName: "",
				viewerChatCount: 0,
				topSenders: [],
			}),
		).not.toThrow();
	});

	it("topSenders 恰 5 人 → 全部正常填充(回归)", () => {
		const out = renderLiveSummary({
			template: SUMMARY_TPL,
			senderCount: 5,
			fanClubName: "",
			viewerChatCount: 99,
			topSenders: [
				["u1", 9],
				["u2", 8],
				["u3", 7],
				["u4", 6],
				["u5", 5],
			],
		});
		expect(out).toContain("1:u1=9");
		expect(out).toContain("5:u5=5");
	});

	it("粉丝团名字填进 {fanclub}", () => {
		expect(
			renderLiveSummary({
				template: "牌:{fanclub}",
				senderCount: 1,
				fanClubName: "小晨",
				viewerChatCount: 1,
				topSenders: [],
			}),
		).toBe("牌:小晨");
	});

	it("总结缺粉丝团名:{fanclub} 填空串", () => {
		expect(
			renderLiveSummary({
				template: "牌:{fanclub}|",
				senderCount: 1,
				viewerChatCount: 1,
				topSenders: [],
			}),
		).toBe("牌:|");
	});
});

describe("renderLiveSummary — 新版语义占位符与可选段", () => {
	it("完整渲染所有 11 个变量并支持出厂默认模板", () => {
		const out = renderLiveSummary({
			template: templateDefaultsFor("zh-CN").liveSummary,
			creatorName: "兔月眠子",
			title: "今晚打游戏",
			time: "2小时15分",
			fanClubName: "小趴兔",
			senderCount: 320,
			viewerChatCount: 2100,
			topWords: ["逆风", "翻盘", "笑死"],
			topSenders: [
				["甲", 18],
				["乙", 12],
			],
			peakSummary: "00:42 弹幕飙升 3.2x（逆风、翻盘）",
			superchatCount: 4,
			membershipCount: 2,
		});
		expect(out).toBe(
			[
				"兔月眠子 直播复盘《今晚打游戏》",
				"时长 2小时15分 · 320 位小趴兔观众发出 2100 条弹幕 · 4 条醒目留言 · 2 位新会员",
				"本场热词：逆风、翻盘、笑死",
				"最高能时刻：00:42 弹幕飙升 3.2x（逆风、翻盘）",
				"活跃观众：",
				"1. 甲 (18)",
				"2. 乙 (12)",
			].join("\n"),
		);
	});

	it("缺省可选字段与 0 条 SC/会员时，对应 [[...]] 可选段整段消隐不留空行", () => {
		const out = renderLiveSummary({
			template: templateDefaultsFor("zh-CN").liveSummary,
			creatorName: "兔月眠子",
			senderCount: 12,
			viewerChatCount: 45,
			topWords: [],
			topSenders: [],
			superchatCount: 0,
			membershipCount: 0,
		});
		expect(out).toBe("兔月眠子 直播复盘\n12 位观众发出 45 条弹幕");
	});
});

describe("`-key` 老写法不再认", () => {
	it("renderLiveText:`-name` 原样留着,`{name}` 照常填值", () => {
		expect(renderLiveText("liveStart", "-name {name}", { name: "绫", time: "1分" })).toBe(
			"-name 绫",
		);
	});

	it("特别弹幕:`-name` 原样留着,`{viewer}` 照常填值", () => {
		expect(
			renderViewerChat({
				template: "-name {viewer}",
				viewerName: "小明",
				creatorName: "主播A",
				text: "你好",
			}),
		).toBe("-name 小明");
	});

	it("特别进场:`-name` 原样留着,`{viewer}` 照常填值", () => {
		expect(
			renderViewerEnter({
				template: "-name {viewer}",
				viewerName: "小明",
				creatorName: "主播A",
			}),
		).toBe("-name 小明");
	});

	it("弹幕总结:`-fanclub` 原样留着,`{fanclub}` 照常填值", () => {
		expect(
			renderLiveSummary({
				template: "-fanclub {fanclub}",
				senderCount: 1,
				fanClubName: "小晨",
				viewerChatCount: 1,
				topSenders: [],
			}),
		).toBe("-fanclub 小晨");
	});
});

it("来源模板按可用字段组句，贵宾零值保留，主播名里的占位符原样发送", () => {
	const template = "{name} 正在直播[[，已播 {time}]][[，当前贵宾人数：{vipViewers}]]";
	expect(
		renderLiveText("liveStreaming", template, { name: "甲{time}", time: "", vipViewers: 0 }),
	).toBe("甲{time} 正在直播，当前贵宾人数：0");
	expect(renderLiveText("liveStreaming", template, { name: "甲", time: "1小时" })).toBe(
		"甲 正在直播，已播 1小时",
	);
});
