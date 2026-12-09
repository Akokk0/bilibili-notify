import { describe, expect, it } from "vite-plus/test";
import { ViewerChatCollector } from "../viewer-chat-collector.js";

/**
 * 收集器的**内存规模**面。
 *
 * 这两张表的 key 空间天然无界 —— 词表随弹幕内容涨、发送者表随观众数涨,
 * 一场大主播的长播能往里塞进几万个 key。`stats()` 存在的唯一理由就是让
 * 内存自检日志(`apps/server/src/runtime/memory-probe.ts`)能把这条曲线
 * 和堆用量画在同一行上,回答「堆在涨的时候是不是它在涨」。
 */
describe("ViewerChatCollector.stats", () => {
	it("报出订阅数,以及所有订阅累计的词 / 发送者 key 数", () => {
		const c = new ViewerChatCollector([]);
		c.recordViewerChat("100", "今天天气不错", "alice");
		c.recordViewerChat("100", "今天天气不错", "bob");
		c.recordViewerChat("200", "主播好厉害", "alice");

		const s = c.stats();
		expect(s.subscriptions).toBe(2);
		// 同一个人在两个订阅各占一个 key —— 报的是**内存里的 key 总数**,
		// 不是去重人头数。占内存的就是 key 本身。
		expect(s.senders).toBe(3);
		expect(s.words).toBeGreaterThan(0);
	});

	it("constructor / toString / __proto__ 当词或观众名:计数仍是数字,__proto__ 的那位不丢", () => {
		const c = new ViewerChatCollector([]);
		c.recordViewerChat("100", "constructor", "toString");
		c.recordViewerChat("100", "constructor", "toString");
		c.recordViewerChat("100", "hello", "__proto__");

		const s = c.snapshot("100");
		// 词表与发送者表的键都是外来字符串:不能因为撞上原型上的函数就把计数算成字符串。
		expect(s.viewerChatCount).toBe(3);
		expect(s.senderCount).toBe(2);
		expect(s.sortedWords.every(([, n]) => typeof n === "number")).toBe(true);
		expect(s.topSenders).toEqual([
			["toString", 2],
			["__proto__", 1],
		]);
	});

	it("发言者表封顶后仍累计所有弹幕，并继续更新已记录的发言者", () => {
		const c = new ViewerChatCollector([]);
		for (let i = 0; i < 10_000; i += 1) {
			c.recordViewerChat("s1", "", `u${i}`);
		}
		c.recordViewerChat("s1", "", "overflow");
		c.recordViewerChat("s1", "", "overflow");
		c.recordViewerChat("s1", "", "u0");

		const s = c.snapshot("s1");
		expect(s.viewerChatCount).toBe(10_003);
		expect(s.senderCount).toBe(10_000);
		expect(s.topSenders[0]).toEqual(["u0", 2]);
		expect(c.stats().senders).toBe(10_000);
	});

	it("clear 掉的订阅不再计入", () => {
		const c = new ViewerChatCollector([]);
		c.recordViewerChat("100", "今天天气不错", "alice");
		c.recordViewerChat("200", "主播好厉害", "bob");

		c.clear("100");

		const s = c.stats();
		expect(s.subscriptions).toBe(1);
		expect(s.senders).toBe(1);
	});
});

describe("ViewerChatCollector — 零依赖分词、提纯与波峰时间轴", () => {
	it("清洗表情占位符与 URL、归并拉长词、过滤默认停用词并放行单字神梗", () => {
		const c = new ViewerChatCollector(["哈哈"]);
		c.recordViewerChat("s1", "[dog] 哈哈哈 https://example.com/a [UPOWER_123_hi]", "u1");
		c.recordViewerChat("s1", "66666 233333 笑死", "u2");
		c.recordViewerChat("s1", "草 寄 啊 的", "u3");
		c.recordViewerChat("s1", "GOOD good", "u4");

		const s = c.snapshot("s1");
		const words = new Set(s.sortedWords.map(([w]) => w));
		expect(words.has("dog")).toBe(false);
		expect(words.has("UPOWER_123_hi")).toBe(false);
		expect(words.has("https")).toBe(false);
		expect(words.has("哈哈")).toBe(false);
		expect(words.has("666")).toBe(true);
		expect(words.has("233")).toBe(true);
		expect(words.has("笑死")).toBe(true);
		expect(words.has("草")).toBe(true);
		expect(words.has("寄")).toBe(true);
		expect(words.has("啊")).toBe(false);
		expect(words.has("的")).toBe(false);
		expect(words.has("good")).toBe(true);
	});

	it("支持短弹幕整词保留与多人高频 2-gram 新梗聚合", () => {
		const c = new ViewerChatCollector([]);
		c.recordViewerChat("s1", "红温了", "u1");
		c.recordViewerChat("s1", "大飞老师", "u2");
		c.recordViewerChat("s1", "大飞今天又逆风了", "u3");
		c.recordViewerChat("s1", "这把真的逆风", "u4");
		c.recordViewerChat("s1", "居然逆风翻盘", "u5");

		const s = c.snapshot("s1");
		const words = new Set(s.sortedWords.map(([w]) => w));
		expect(words.has("红温")).toBe(true);
		expect(words.has("大飞老师")).toBe(true);
		expect(words.has("逆风")).toBe(true);
	});

	it("单观众同一词贡献上限 3 次，结合独立人数防止刷屏霸榜", () => {
		const c = new ViewerChatCollector([]);
		for (let i = 0; i < 50; i += 1) {
			c.recordViewerChat("s1", "刷屏梗", "spammer");
		}
		for (const u of ["u1", "u2", "u3", "u4", "u5"]) {
			c.recordViewerChat("s1", "全场热梗", u);
			c.recordViewerChat("s1", "全场热梗", u);
		}

		const s = c.snapshot("s1");
		expect(s.sortedWords[0]?.[0]).toBe("全场热梗");
	});

	it.each([
		{ term: "replay", message: "replay" },
		{ term: "草寄", message: "草 寄 replay" },
	])("$term 最多计入 256 名观众，达到上限后仍计入已记录观众的有效贡献", ({ term, message }) => {
		const c = new ViewerChatCollector([]);
		for (let i = 0; i < 257; i += 1) {
			c.recordViewerChat("s1", message, `u${i}`);
		}
		for (let i = 0; i < 3; i += 1) {
			c.recordViewerChat("s1", message, "u0");
		}

		expect(new Map(c.snapshot("s1").sortedWords).get(term)).toBe(2566);
	});

	it("生成的 2-gram 至少要有 3 名观众，每名观众最多贡献 3 次", () => {
		const c = new ViewerChatCollector([]);
		const message = "草 寄 replay";
		for (let i = 0; i < 10; i += 1) {
			c.recordViewerChat("s1", message, "spammer");
		}
		c.recordViewerChat("s1", message, "u2");
		expect(new Map(c.snapshot("s1").sortedWords).has("草寄")).toBe(false);

		c.recordViewerChat("s1", message, "u3");
		expect(new Map(c.snapshot("s1").sortedWords).get("草寄")).toBe(36);
	});

	it("按 2 分钟时间桶检出互不重叠的高能波峰与去重代表弹幕", () => {
		const c = new ViewerChatCollector([]);
		const t0 = Date.parse("2026-12-09T12:00:00.000Z");
		c.register("s1", t0);

		// 0..18 分钟共 10 个桶，基础每桶 2 条
		for (let min = 0; min < 20; min += 2) {
			c.recordViewerChat("s1", "日常打卡", "base1", t0 + min * 60_000);
			c.recordViewerChat("s1", "看看直播", "base2", t0 + min * 60_000 + 10_000);
		}
		// 第 8 分钟飙升波峰（间隔 >= 6 分钟）
		for (let i = 0; i < 8; i += 1) {
			c.recordViewerChat("s1", `第${i}个逆风翻盘太帅了`, `p1_${i}`, t0 + 8 * 60_000 + i * 1000);
		}
		// 第 16 分钟第二个飙升波峰
		for (let i = 0; i < 6; i += 1) {
			c.recordViewerChat("s1", `大飞老师这波神操作${i}`, `p2_${i}`, t0 + 16 * 60_000 + i * 1000);
		}

		const s = c.snapshot("s1");
		expect(s.peaks.length).toBe(2);
		expect(s.peaks[0]?.offsetMinutes).toBe(8);
		expect(s.peaks[0]?.sampleMessages.length).toBeGreaterThan(0);
		expect(s.peaks[1]?.offsetMinutes).toBe(16);
	});

	it("峰值样本裁到 80 字后去重，为其他弹幕保留位置", () => {
		const c = new ViewerChatCollector([]);
		const t0 = Date.parse("2026-12-09T12:00:00.000Z");
		c.register("s1", t0);
		c.recordViewerChat("s1", "check in", "u1", t0);
		c.recordViewerChat("s1", "check in", "u1", t0 + 120_000);

		const peak = t0 + 240_000;
		const prefix = "翻".repeat(79);
		for (let i = 0; i < 6; i += 1) {
			c.recordViewerChat("s1", `${prefix}盘了 ${i}`, "u1", peak);
		}
		c.recordViewerChat("s1", "what a comeback", "u2", peak);

		expect(c.snapshot("s1").peaks[0]?.sampleMessages).toEqual([`${prefix}…`, "what a comeback"]);
	});

	it("SC 与会员有界采样：保留金额 Top 5 SC 并累计会员各档人数", () => {
		const c = new ViewerChatCollector([]);
		for (let i = 1; i <= 7; i += 1) {
			c.recordSuperchat("s1", {
				viewer: `sc_${i}`,
				text: `醒目留言${i}太强了`,
				amount: i * 10,
			});
		}
		c.recordMembership("s1", { tierName: "舰长", count: 2 });
		c.recordMembership("s1", { tierName: "提督", count: 1 });

		const s = c.snapshot("s1");
		expect(s.superchats.count).toBe(7);
		expect(s.superchats.highlights.map((h) => h.amount)).toEqual([70, 60, 50, 40, 30]);
		expect(s.memberships.count).toBe(3);
		expect(s.memberships.byTier).toEqual({ 舰长: 2, 提督: 1 });
	});
});
