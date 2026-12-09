// 停用词
const stopwords = new Set([
	// 标点符号
	"，",
	"。",
	"！",
	"？",
	"：",
	"；",
	"\u201c",
	"\u201d",
	"\u2018",
	"\u2019",
	"（",
	"）",
	"、",
	"……",
	"——",
	"-",
	"_",
	".",
	",",
	"(",
	")",
	"【",
	"】",

	// 常见虚词（助词、连词等）
	"而且",
	"但是",
	"如果",
	"虽然",
	"因为",
	"所以",
	"那么",
	"那么就",

	// 时间词
	"今天",
	"昨天",
	"后天",
	"明天",
	"现在",
	"刚刚",
	"刚才",
	"一直",
	"一直在",
	"目前",
	"以前",
	"以后",
	"以前的",

	// 英文常见
	"the",
	"and",
	"to",
	"of",
	"a",
	"is",
	"in",
	"on",
	"for",
	"with",
	"this",
	"that",
	"you",

	// 动作类词语
	"觉得",
	"表示",
	"发现",
	"认为",
	"看到",
	"听说",
	"了解",
	"知道",
	"说明",
	"指出",
	"讨论",
	"讨论一下",
	"看看",
	"想想",
	"说说",
	"讲讲",

	// 代词和指代
	"一个",
	"一些",
	"这个",
	"那个",
	"每个",
	"什么",
	"东西",
	"事情",
	"这些",
	"那些",
	"这种",
	"那种",

	// 口语化表达
	"怎么说",
	"怎么会",
	"怎么可能",
	"不可能",
	"有点像",
	"真的很",
	"特别是",
	"有时候",
	"每次都",
	"一点点",
	"哪里有",
	"太离谱",
	"太搞笑",
	"太真实",

	// 连词
	"为了",
	"因为",
	"所以",
	"但是",
	"而且",
	"然后",
	"如果",
	"虽然",
	"然而",
	"不过",
	"并且",
	"即使",
	"由于",
	"那么",
	"除非",
	"比如",
	"比如说",

	// 时间副词
	"现在",
	"刚刚",
	"刚才",
	"以前",
	"以后",
	"一直",
	"从来",
	"目前",
	"最近",
	"已经",
	"后来",
	"之前",
	"某天",

	// 直播高频水词与纯笑声词（保留「笑死」「离谱」等情绪梗）
	"哈哈",
	"不是",
	"怎么",
	"真的",
	"感觉",
	"应该",
	"其实",
	"主播",
	"直播间",
	"可以",
	"没有",
	"就是",
	"一下",
	"这么",
	"还是",
	"不会",
	"不能",
	"不要",
	"这里",
	"那里",
	"怎么了",
	"为什么",
	"怎么样",
	"啊啊",
	"呜呜",
	"嗯嗯",
	"确实",
	"好像",
	"以为",
	"出来",
	"进来",
	"回去",
	"过去",
	"过来",
]);

/** 精选单字神梗白名单：避免被 length >= 2 一刀切。 */
export const SINGLE_CHAR_MEME_ALLOWLIST: ReadonlySet<string> = new Set([
	"草",
	"寄",
	"典",
	"孝",
	"绷",
	"赢",
	"急",
	"泪",
	"牛",
	"帅",
	"冲",
	"溜",
	"盒",
	"甜",
	"酸",
	"麻",
	"润",
	"绝",
	"稳",
	"痛",
	"惨",
	"顶",
	"亏",
	"赚",
]);

/** 2-gram 聚合时跳过的单字虚词，不参与拼词。 */
export const SINGLE_HAN_STOP: ReadonlySet<string> = new Set([
	"的",
	"了",
	"是",
	"在",
	"我",
	"你",
	"他",
	"她",
	"它",
	"这",
	"那",
	"吗",
	"呢",
	"吧",
	"啊",
	"呀",
	"就",
	"都",
	"也",
	"还",
	"很",
	"不",
	"要",
	"有",
	"会",
	"能",
	"到",
	"个",
	"人",
	"说",
	"看",
	"去",
	"来",
	"嘛",
	"哦",
]);

const ALLOWED_NUMBER_WORDS = new Set(["666", "233", "999", "520", "1314", "888"]);

/** 归一化单个弹幕分词（归并拉长词、过滤孤立数字与非神梗单字）。 */
export function normalizeDanmakuToken(raw: string): string | undefined {
	let token = raw.trim();
	if (!token) return undefined;
	if (/^[A-Za-z0-9_-]+$/.test(token)) token = token.toLowerCase();

	if (/^6{3,}$/.test(token)) return "666";
	if (/^23{2,}$/.test(token)) return "233";
	if (/^9{3,}$/.test(token)) return "999";
	if (/^哈{2,}$/.test(token)) return "哈哈";
	if (/^w{3,}$/i.test(token)) return "www";

	if (/^\d+$/.test(token)) {
		return ALLOWED_NUMBER_WORDS.has(token) ? token : undefined;
	}
	if (/^[a-z]$/.test(token)) return undefined;
	if (token.length === 1) {
		return SINGLE_CHAR_MEME_ALLOWLIST.has(token) ? token : undefined;
	}
	return token;
}

/**
 * 把英文逗号分隔的停用词串解析成去空白、去空项的词数组。
 * 全局停用词合并(mergeStopWords)与单条订阅下播回顾的过滤共用,保证两处解析口径一致。
 */
export function parseStopWords(csv?: string): string[] {
	if (!csv || csv.trim() === "") return [];
	return csv
		.split(",")
		.map((w) => w.trim())
		.filter((w) => w !== "");
}

/** 内置停用词加上用户逗号分隔的追加(收集器记词时用)。 */
export function mergeStopWords(extra?: string): Set<string> {
	return new Set([...stopwords, ...parseStopWords(extra)]);
}
