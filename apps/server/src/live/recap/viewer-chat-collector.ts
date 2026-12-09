import { normalizeDanmakuToken, SINGLE_HAN_STOP } from "./stop-words.js";

export interface LiveRecapPeak {
	offsetMinutes: number;
	multiplier: number;
	messageCount: number;
	topWords: string[];
	sampleMessages: string[];
}

export interface LiveRecapSuperchatHighlight {
	viewer: string;
	text: string;
	amount: number;
}

export interface LiveRecapSnapshot {
	sortedWords: Array<[string, number]>;
	topSenders: Array<[string, number]>;
	/** Number of tracked senders, up to MAX_SENDERS_PER_SUB. */
	senderCount: number;
	viewerChatCount: number;
	peaks: LiveRecapPeak[];
	superchats: {
		count: number;
		highlights: LiveRecapSuperchatHighlight[];
	};
	memberships: {
		count: number;
		byTier: Record<string, number>;
	};
}

interface TermEntry {
	cappedCount: number;
	userHits: Map<string, number>;
}

interface TimelineBucket {
	idx: number;
	count: number;
	wordCounts: Map<string, number>;
	samples: string[];
}

interface SubscriptionBuffer {
	words: Map<string, TermEntry>;
	senders: Map<string, number>;
	totalMessages: number;
	bigrams: Map<string, TermEntry>;
	buckets: Map<number, TimelineBucket>;
	originMs?: number;
	superchatCount: number;
	superchatHighlights: LiveRecapSuperchatHighlight[];
	membershipCount: number;
	membershipsByTier: Map<string, number>;
}

const ZH_SEGMENTER = new Intl.Segmenter("zh-CN", { granularity: "word" });

const MAX_WORDS_PER_SUB = 8000;
const MAX_BIGRAMS_PER_SUB = 4000;
const MAX_SENDERS_PER_SUB = 10_000;
const MAX_BUCKETS_PER_SUB = 360;
const BUCKET_MS = 120_000;
const MAX_BUCKET_WORDS = 80;
const MAX_BUCKET_SAMPLES = 6;
const MAX_USER_WORD_HITS = 3;
const MAX_USER_HITS_PER_TERM = 256;
const MAX_SUPERCHAT_HIGHLIGHTS = 5;

function recordTermHit(
	terms: Map<string, TermEntry>,
	maxTerms: number,
	term: string,
	username: string,
): void {
	let entry = terms.get(term);
	if (!entry) {
		if (terms.size >= maxTerms) return;
		entry = { cappedCount: 0, userHits: new Map() };
		terms.set(term, entry);
	}
	const prev = entry.userHits.get(username);
	if (prev === undefined && entry.userHits.size >= MAX_USER_HITS_PER_TERM) return;
	const hits = prev ?? 0;
	if (hits >= MAX_USER_WORD_HITS) return;
	entry.userHits.set(username, hits + 1);
	entry.cappedCount += 1;
}

function termScore(entry: TermEntry): number {
	return entry.userHits.size * 7 + entry.cappedCount * 3;
}

function clipSample(text: string, max = 80): string {
	const chars = [...text.trim()];
	return chars.length <= max ? text.trim() : `${chars.slice(0, max - 1).join("")}…`;
}

function stripNoise(raw: string): string {
	return raw
		.replace(/https?:\/\/\S+/gi, " ")
		.replace(/\[[^\]]{1,32}\]/g, " ")
		.replace(/\s+/g, " ")
		.trim();
}

function extractShortPhrase(cleaned: string): string | undefined {
	const hanOnly = cleaned.replace(/[\p{P}\p{S}\s]/gu, "");
	if (!/^[\p{Script=Han}]{2,6}$/u.test(hanOnly)) return undefined;
	const stripped = hanOnly.replace(/[了啊吧呀呢吗哦嘛哈]+$/u, "");
	if (stripped.length < 2 || stripped.length > 5) return undefined;
	return stripped;
}

/**
 * 零依赖直播弹幕收集与分析器：
 * - 使用 Node 原生 `Intl.Segmenter("zh-CN")` + 短弹幕整词保留 + 多人高频 2-gram 聚合；
 * - 自动清洗 `[xxx]` 表情占位符与 URL、归并拉长词、放行单字神梗、按人限频防刷屏；
 * - 按 2 分钟时间桶采集有界代表弹幕并检出高能波峰，同时统计 SC 与会员亮点。
 */
export class ViewerChatCollector {
	private readonly buffers = new Map<string, SubscriptionBuffer>();
	private readonly stopwords: Set<string>;

	constructor(stopwords: Iterable<string>) {
		this.stopwords = new Set([...stopwords].map((w) => w.trim().toLowerCase()).filter(Boolean));
	}

	setStopwords(stopwords: Iterable<string>): void {
		this.stopwords.clear();
		for (const w of stopwords) {
			const normalized = w.trim().toLowerCase();
			if (normalized) this.stopwords.add(normalized);
		}
	}

	private ensureBuffer(subscriptionId: string, startedAtMs?: number): SubscriptionBuffer {
		let buf = this.buffers.get(subscriptionId);
		if (!buf) {
			buf = {
				words: new Map(),
				senders: new Map(),
				totalMessages: 0,
				bigrams: new Map(),
				buckets: new Map(),
				...(startedAtMs === undefined ? {} : { originMs: startedAtMs }),
				superchatCount: 0,
				superchatHighlights: [],
				membershipCount: 0,
				membershipsByTier: new Map(),
			};
			this.buffers.set(subscriptionId, buf);
		} else if (buf.originMs === undefined && startedAtMs !== undefined) {
			buf.originMs = startedAtMs;
		}
		return buf;
	}

	register(subscriptionId: string, startedAtMs?: number): void {
		this.ensureBuffer(subscriptionId, startedAtMs);
	}

	recordViewerChat(
		subscriptionId: string,
		content: string,
		username: string,
		timestampMs = Date.now(),
	): void {
		const buf = this.ensureBuffer(subscriptionId, timestampMs);
		buf.totalMessages += 1;
		const senderHits = buf.senders.get(username);
		if (senderHits !== undefined || buf.senders.size < MAX_SENDERS_PER_SUB) {
			buf.senders.set(username, (senderHits ?? 0) + 1);
		}

		const cleaned = stripNoise(content);
		const perMessageWords = new Set<string>();
		const segments: string[] = [];

		if (cleaned) {
			const shortPhrase = extractShortPhrase(cleaned);
			if (shortPhrase && !this.stopwords.has(shortPhrase)) {
				perMessageWords.add(shortPhrase);
			}
			for (const seg of ZH_SEGMENTER.segment(cleaned)) {
				if (!seg.isWordLike) continue;
				segments.push(seg.segment);
				const normalized = normalizeDanmakuToken(seg.segment);
				if (normalized && !this.stopwords.has(normalized)) {
					perMessageWords.add(normalized);
				}
			}

			// 连续单汉字 2-gram 聚合（抓出大飞/红温/逆风等新梗）
			for (let i = 0; i + 1 < segments.length; i += 1) {
				const a = segments[i] as string;
				const b = segments[i + 1] as string;
				if (
					/^\p{Script=Han}$/u.test(a) &&
					/^\p{Script=Han}$/u.test(b) &&
					!SINGLE_HAN_STOP.has(a) &&
					!SINGLE_HAN_STOP.has(b)
				) {
					const bigram = `${a}${b}`;
					if (!this.stopwords.has(bigram) && !perMessageWords.has(bigram)) {
						recordTermHit(buf.bigrams, MAX_BIGRAMS_PER_SUB, bigram, username);
					}
				}
			}

			for (const word of perMessageWords) {
				recordTermHit(buf.words, MAX_WORDS_PER_SUB, word, username);
			}
		}

		// 2 分钟时间桶采样
		const origin = buf.originMs ?? timestampMs;
		const idx = Math.max(0, Math.floor((timestampMs - origin) / BUCKET_MS));
		if (idx < MAX_BUCKETS_PER_SUB) {
			let bucket = buf.buckets.get(idx);
			if (!bucket) {
				bucket = { idx, count: 0, wordCounts: new Map(), samples: [] };
				buf.buckets.set(idx, bucket);
			}
			bucket.count += 1;
			for (const word of perMessageWords) {
				if (bucket.wordCounts.has(word) || bucket.wordCounts.size < MAX_BUCKET_WORDS) {
					bucket.wordCounts.set(word, (bucket.wordCounts.get(word) ?? 0) + 1);
				}
			}
			if (cleaned.length >= 4 && bucket.samples.length < MAX_BUCKET_SAMPLES) {
				const sample = clipSample(cleaned);
				if (!bucket.samples.includes(sample)) bucket.samples.push(sample);
			}
		}
	}

	recordSuperchat(
		subscriptionId: string,
		input: { viewer: string; text: string; amount: number; timestampMs?: number },
	): void {
		const buf = this.ensureBuffer(subscriptionId, input.timestampMs);
		buf.superchatCount += 1;
		const text = input.text.trim();
		if (text) {
			buf.superchatHighlights.push({
				viewer: input.viewer,
				text: clipSample(text, 120),
				amount: input.amount,
			});
			buf.superchatHighlights.sort((a, b) => b.amount - a.amount);
			if (buf.superchatHighlights.length > MAX_SUPERCHAT_HIGHLIGHTS) {
				buf.superchatHighlights.length = MAX_SUPERCHAT_HIGHLIGHTS;
			}
			this.recordViewerChat(subscriptionId, text, input.viewer, input.timestampMs);
		}
	}

	recordMembership(subscriptionId: string, input: { tierName: string; count?: number }): void {
		const buf = this.ensureBuffer(subscriptionId);
		const delta = input.count ?? 1;
		buf.membershipCount += delta;
		const tier = input.tierName.trim() || "member";
		buf.membershipsByTier.set(tier, (buf.membershipsByTier.get(tier) ?? 0) + delta);
	}

	private computePeaks(buf: SubscriptionBuffer): LiveRecapPeak[] {
		const list = [...buf.buckets.values()].filter((b) => b.count > 0);
		if (list.length < 3) return [];
		const counts = list.map((b) => b.count).sort((a, b) => a - b);
		const baseline = Math.max(2, counts[Math.floor(counts.length / 2)] ?? 2);
		const candidates = list
			.filter((b) => b.count >= 5 && b.count / baseline >= 1.6)
			.sort((a, b) => b.count - a.count);

		const selected: TimelineBucket[] = [];
		for (const candidate of candidates) {
			if (selected.length >= 3) break;
			if (selected.some((picked) => Math.abs(picked.idx - candidate.idx) < 3)) continue;
			selected.push(candidate);
		}
		return selected
			.sort((a, b) => a.idx - b.idx)
			.map((b) => ({
				offsetMinutes: b.idx * 2,
				multiplier: Math.round((b.count / baseline) * 10) / 10,
				messageCount: b.count,
				topWords: [...b.wordCounts.entries()]
					.sort((a, b) => b[1] - a[1])
					.slice(0, 4)
					.map(([w]) => w),
				sampleMessages: [...b.samples],
			}));
	}

	snapshot(subscriptionId: string): LiveRecapSnapshot {
		const buf = this.buffers.get(subscriptionId);
		if (!buf) {
			return {
				sortedWords: [],
				topSenders: [],
				senderCount: 0,
				viewerChatCount: 0,
				peaks: [],
				superchats: { count: 0, highlights: [] },
				memberships: { count: 0, byTier: {} },
			};
		}

		const mergedScores = new Map<string, number>();
		for (const [word, entry] of buf.words) {
			mergedScores.set(word, termScore(entry));
		}
		for (const [bigram, entry] of buf.bigrams) {
			if (entry.userHits.size < 3 || this.stopwords.has(bigram)) continue;
			const score = termScore(entry);
			const prev = mergedScores.get(bigram) ?? 0;
			if (score > prev) mergedScores.set(bigram, score);
		}

		const sortedWords = [...mergedScores.entries()].sort((a, b) => b[1] - a[1]);
		const topSenders = [...buf.senders.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5);

		return {
			sortedWords,
			topSenders,
			senderCount: buf.senders.size,
			viewerChatCount: buf.totalMessages,
			peaks: this.computePeaks(buf),
			superchats: {
				count: buf.superchatCount,
				highlights: [...buf.superchatHighlights],
			},
			memberships: {
				count: buf.membershipCount,
				byTier: Object.fromEntries(buf.membershipsByTier.entries()),
			},
		};
	}

	stats(): { subscriptions: number; words: number; senders: number } {
		let words = 0;
		let senders = 0;
		for (const buf of this.buffers.values()) {
			words += buf.words.size;
			senders += buf.senders.size;
		}
		return { subscriptions: this.buffers.size, words, senders };
	}

	clear(subscriptionId: string): void {
		this.buffers.delete(subscriptionId);
	}

	clearAll(): void {
		this.buffers.clear();
	}
}
