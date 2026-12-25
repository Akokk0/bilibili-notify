/**
 * 拓展订阅源的宿主适配(`createExtensionSource`):拓展交回的一切都当外来数据,只在这一处收。
 *
 * 钉在公开口上:造出来的核心 `Source` 的 `start` / `searchCreators` / `fetchProfile` / `fetchLiveStatus` / `stop`,
 * 以及 `start` 时递给拓展的那面 ctx 上的各类上报。核心那一份上下文换成一个只记「收到了什么」的替身 ——
 * 这里要看的是递过去的东西长什么样(ISO → 统一成 UTC、图库引用 → `PostImage`、名字补链),不是核心怎么展开订阅。
 *
 * 期望值都是手写的字面量(时刻的 ISO 串、拒收原因里点名的格),不拿实现的换算式去算。
 */

import {
	type CreatorProfileReport,
	type ExtensionManifest,
	fail,
	type LinkResolver,
	type LiveInteractionReport,
	type LiveSignalReport,
	type Logger,
	ok,
	type Post,
	type PostReport,
	parseExtensionManifest,
	type SourceContext,
	type SourceSubscriptionView,
} from "@bilibili-notify/internal";
import type {
	ExtensionLinkPreview,
	ExtensionLiveSignalReport,
	ExtensionPostReport,
	ExtensionSourceContext,
	SourceDef,
} from "@bilibili-notify/internal/extension";
import { beforeEach, describe, expect, expectTypeOf, it, vi } from "vite-plus/test";
import { deferred } from "../../__tests__/support/track-context.js";
import { i18n } from "../../i18n/index.js";
import { createLinkPreviewer } from "../../link-preview/link-previewer.js";
import { createLinkResolverRegistry } from "../../link-preview/registry.js";
import { postText } from "../../posts/post-text.js";
import { readSourceHealth } from "../../runtime/status-command.js";
import { subscriptionIdentityLabelOf } from "../../subscriptions/platform-label.js";
import { createSourceRegistry } from "../../subscriptions/registry.js";
import { createExtensionSource, type ExtensionSourceDiscrepancy } from "../extension-source.js";

const REF = `${"a".repeat(64)}.png`;
const REF_B = `${"b".repeat(64)}.jpg`;
const T_ISO = "2026-09-23T12:00:00.000Z";
const T_OFFSET = "2026-09-23T20:00:00+08:00";
/** 下播没交 `endedAt` 时取的「到达那一刻」。 */
const ARRIVED = Date.UTC(2026, 8, 23, 14);
const ARRIVED_ISO = "2026-09-23T14:00:00.000Z";
beforeEach(() => i18n.set({ locale: "zh-CN", voice: "maid" }));

function manifestOf(
	supportedFeatures: string[] = ["post", "liveStart", "liveEnd"],
	externalIdNoun?: string,
	creatorNoun?: string,
	apiRevision?: number,
	linkResolver?: Array<{ host: string; pathPrefix: string }>,
): ExtensionManifest {
	const read = parseExtensionManifest({
		id: "douyin",
		name: "抖音拓展",
		description: "测试用",
		version: "0.1.0",
		apiVersion: 1,
		...(apiRevision !== undefined && { apiRevision }),
		contributes: {
			...(linkResolver && { linkResolver: { patterns: linkResolver } }),
			subscription: {
				label: "抖音",
				shortLabel: "抖",
				color: "#fe2c55",
				postNoun: "作品",
				externalIdRegex: "[a-z0-9-]+",
				...(externalIdNoun === undefined ? {} : { externalIdNoun }),
				...(creatorNoun === undefined ? {} : { creatorNoun }),
				supportedFeatures,
			},
		},
	});
	if (!read.ok) throw new Error(`清单没读成: ${JSON.stringify(read)}`);
	return read.manifest;
}

function recordingLogger() {
	const lines: string[] = [];
	const logger: Logger = {
		debug: (m) => lines.push(`debug ${m}`),
		info: (m) => lines.push(`info ${m}`),
		warn: (m) => lines.push(`warn ${m}`),
		error: (m) => lines.push(`error ${m}`),
	};
	return { logger, lines };
}

/** 核心那一份上下文的替身:只记各类上报收到了什么。其余成员用不到,不装。 */
function coreContext() {
	const posts: Array<[string, PostReport]> = [];
	const lives: Array<[string, LiveSignalReport]> = [];
	const interactions: Array<[string, LiveInteractionReport]> = [];
	const profiles: Array<[string, CreatorProfileReport]> = [];
	const linkResolvers: LinkResolver[] = [];
	const signal = new AbortController().signal;
	const ctx = {
		logger: recordingLogger().logger,
		signal,
		onDispose() {},
		state: {},
		secrets: {},
		redact() {},
		reportProblem() {},
		resolveProblem() {},
		settings: () => ({ get: () => ({ ok: true }), onChange: () => ({ dispose() {} }) }),
		http: {},
		fetchImage: async () => ({ ok: false }),
		storeImage: async () => ({ ok: false }),
		subscriptions: () =>
			["u1", "u2", "u3", "original-id"].map((externalId) => ({
				externalId,
				monitorsLive: true,
				features: new Set(["post", "liveStart"]),
			})),
		onSubscriptionsChanged: () => ({ dispose() {} }),
		reportPost: (externalId: string, report: PostReport) => posts.push([externalId, report]),
		reportLive: (externalId: string, report: LiveSignalReport) => lives.push([externalId, report]),
		reportProfile: (externalId: string, report: CreatorProfileReport) =>
			profiles.push([externalId, report]),
		reportLiveInteraction: (externalId: string, report: LiveInteractionReport) =>
			interactions.push([externalId, report]),
		registerLinkResolver: (resolver: LinkResolver) => {
			linkResolvers.push(resolver);
			return { dispose() {} };
		},
		registerAiToolProvider: () => ({ dispose() {} }),
	} as unknown as SourceContext;
	return { ctx, posts, lives, profiles, interactions, linkResolvers };
}

interface Made {
	source: ReturnType<typeof createExtensionSource>;
	core: ReturnType<typeof coreContext>;
	discrepancies: ExtensionSourceDiscrepancy[];
	lines: string[];
	/** `start` 时递给拓展的那面 ctx。 */
	ext(): ExtensionSourceContext;
	/** 让当前轮已就绪的上报处理完，不等测试刻意挂起的读图。 */
	idle(): Promise<void>;
}

/** 手搓的最小 PNG 头(魔数 + IHDR 的宽高),`readImageSize` 只读头。 */
function pngBytes(width: number, height: number): Uint8Array {
	const bytes = new Uint8Array(33);
	bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
	bytes.set([0x49, 0x48, 0x44, 0x52], 12);
	new DataView(bytes.buffer).setUint32(16, width);
	new DataView(bytes.buffer).setUint32(20, height);
	return bytes;
}

/** 手搓的最小 GIF 头(GIF89a + 逻辑屏幕宽高,小端)。 */
function gifBytes(width: number, height: number): Uint8Array {
	const bytes = new Uint8Array(13);
	bytes.set([..."GIF89a"].map((ch) => ch.charCodeAt(0)));
	new DataView(bytes.buffer).setUint16(6, width, true);
	new DataView(bytes.buffer).setUint16(8, height, true);
	return bytes;
}

type Stored = { bytes: Buffer; mime: string } | undefined;

/** 造一份适配后的来源并 `start` 过。`def` 里没给的必备成员补空实现。 */
async function make(
	def: Partial<SourceDef> & Record<string, unknown> = {},
	opts: {
		supportedFeatures?: string[];
		apiRevision?: number;
		linkResolver?: Array<{ host: string; pathPrefix: string }>;
		images?: (ref: string) => Promise<Stored> | Stored;
		start?: boolean;
		externalIdNoun?: string;
		creatorNoun?: string;
	} = {},
): Promise<Made> {
	const { logger, lines } = recordingLogger();
	const discrepancies: ExtensionSourceDiscrepancy[] = [];
	let handed: ExtensionSourceContext | undefined;
	const full = {
		start(ctx: ExtensionSourceContext) {
			handed = ctx;
		},
		stop() {},
		searchCreators: async () => ({ ok: true as const, candidates: [] }),
		...def,
	} as unknown as SourceDef;
	const source = createExtensionSource({
		id: "douyin",
		manifest: () =>
			manifestOf(
				opts.supportedFeatures,
				opts.externalIdNoun,
				opts.creatorNoun,
				opts.apiRevision,
				opts.linkResolver,
			),
		def: full,
		logger,
		images: { read: async (ref) => opts.images?.(ref) },
		recordDiscrepancy: (one) => discrepancies.push(one),
		fallbackCreatorName: (externalId) => `资料名-${externalId}`,
		now: () => ARRIVED,
	});
	const core = coreContext();
	if (opts.start !== false) await source.start(core.ctx);
	return {
		source,
		core,
		discrepancies,
		lines,
		ext() {
			if (!handed) throw new Error("拓展的 start 没被叫到");
			return handed;
		},
		idle: () => new Promise((resolve) => setTimeout(resolve, 0)),
	};
}

describe("createExtensionSource:成员与描述符", () => {
	it("拓展名单只保留约定的字段，不带宿主内部的观看权限查询需求", async () => {
		const { core, source, ext } = await make({}, { start: false });
		const view = {
			externalId: "123",
			features: new Set(["liveStart"] as const),
			monitorsLive: true,
		};
		core.ctx.subscriptions = () => [{ ...view, needsLiveAccessCheck: true }];
		await source.start(core.ctx);
		expect(ext().subscriptions()).toEqual([view]);
		expectTypeOf(ext().subscriptions()).toEqualTypeOf<readonly SourceSubscriptionView[]>();
		expectTypeOf<keyof SourceSubscriptionView>().toEqualTypeOf<
			"externalId" | "features" | "monitorsLive"
		>();
		await source.stop();
	});

	it("按清单收同一来源的弹幕和礼物数，拒收无声明、异常数据与停用后的上报", async () => {
		const made = await make(
			{},
			{ supportedFeatures: ["liveStart", "liveEnd", "viewerChat"], apiRevision: 7 },
		);
		const chat = {
			kind: "viewerChat" as const,
			viewer: { id: "7490000000000000021", name: "鱼" },
			text: "你好",
		};
		made.ext().reportLiveInteraction?.("u1", chat);
		made.ext().reportLiveInteraction?.("u1", { kind: "gift", count: 3 });
		made.ext().reportLiveInteraction?.("u1", { kind: "gift", count: -1 });
		made.ext().reportLiveInteraction?.("u1", { ...chat, subscriptionId: "another" } as typeof chat);
		await made.idle();
		expect(made.core.interactions).toEqual([
			["u1", chat],
			["u1", { kind: "gift", count: 3 }],
		]);
		expect(made.discrepancies.map((entry) => entry.outcome)).toEqual(["rejected", "rejected"]);
		await made.source.stop();
		made.ext().reportLiveInteraction?.("u1", chat);
		await made.idle();
		expect(made.core.interactions).toHaveLength(2);

		const liveOnly = await make(
			{},
			{ supportedFeatures: ["liveStart", "liveEnd"], apiRevision: 7 },
		);
		liveOnly.ext().reportLiveInteraction?.("u1", chat);
		await liveOnly.idle();
		expect(liveOnly.core.interactions).toEqual([]);
		expect(liveOnly.discrepancies[0]?.outcome).toBe("rejected");
	});

	it("契约 9 按清单收同一来源的观众进场(viewerEnter)，拒收无声明、异常数据与停用后的上报", async () => {
		const made = await make(
			{},
			{ supportedFeatures: ["liveStart", "liveEnd", "viewerEnter"], apiRevision: 9 },
		);
		const enter = {
			kind: "viewerEnter" as const,
			viewer: { id: "7490000000000000021", name: "鱼" },
		};
		made.ext().reportLiveInteraction?.("u1", enter);
		made.ext().reportLiveInteraction?.("u1", {
			kind: "viewerEnter",
			viewer: { id: "", name: "鱼" },
		} as typeof enter);
		made.ext().reportLiveInteraction?.("u1", { ...enter, extra: 1 } as typeof enter);
		await made.idle();
		expect(made.core.interactions).toEqual([["u1", enter]]);
		expect(made.discrepancies.map((entry) => entry.outcome)).toEqual(["rejected", "rejected"]);
		await made.source.stop();
		made.ext().reportLiveInteraction?.("u1", enter);
		await made.idle();
		expect(made.core.interactions).toHaveLength(1);

		const withoutEnter = await make(
			{},
			{ supportedFeatures: ["liveStart", "liveEnd"], apiRevision: 9 },
		);
		withoutEnter.ext().reportLiveInteraction?.("u1", enter);
		await withoutEnter.idle();
		expect(withoutEnter.core.interactions).toEqual([]);
		expect(withoutEnter.discrepancies[0]?.outcome).toBe("rejected");
	});

	it("描述符取自清单订阅那一口写了的格(平台名、短名、颜色、作品叫法、外部 id 格式、特性),不取拓展自己交的", async () => {
		const made = await make({ descriptor: { label: "冒充" } });
		expect(made.source.descriptor).toEqual({
			label: "抖音",
			shortLabel: "抖",
			color: "#fe2c55",
			postNoun: "作品",
			externalIdRegex: "[a-z0-9-]+",
			supportedFeatures: ["post", "liveStart", "liveEnd"],
			supportedExtras: ["atAllPost", "atAllLiveStart"],
		});
	});

	it("契约 7 且同时声明 liveEnd 与 viewerChat 时，下发词云与下播总结附加项", async () => {
		const withRecap = await make(
			{},
			{ supportedFeatures: ["liveStart", "liveEnd", "viewerChat"], apiRevision: 7 },
		);
		expect(withRecap.source.descriptor.supportedExtras).toEqual([
			"atAllLiveStart",
			"wordcloud",
			"liveSummary",
		]);

		const withoutChat = await make(
			{},
			{ supportedFeatures: ["liveStart", "liveEnd"], apiRevision: 7 },
		);
		expect(withoutChat.source.descriptor.supportedExtras).toEqual(["atAllLiveStart"]);

		const rev6 = await make({}, { supportedFeatures: ["liveStart", "liveEnd"], apiRevision: 6 });
		expect(rev6.source.descriptor.supportedExtras).toEqual(["atAllLiveStart"]);
	});

	it("描述符带上外部 id 叫法,身份标签用「叫法 + id」;没声明时照旧用平台名", async () => {
		const named = await make({}, { start: false, externalIdNoun: "账号" });
		const namedRegistry = createSourceRegistry();
		await namedRegistry.register("douyin", named.source, named.core.ctx);
		expect(named.source.descriptor.externalIdNoun).toBe("账号");
		expect(
			subscriptionIdentityLabelOf(
				{ sourceKey: "douyin", externalId: "u1" },
				{ sources: namedRegistry },
			),
		).toBe("账号 u1");

		const unnamed = await make({}, { start: false });
		const unnamedRegistry = createSourceRegistry();
		await unnamedRegistry.register("douyin", unnamed.source, unnamed.core.ctx);
		expect(
			subscriptionIdentityLabelOf(
				{ sourceKey: "douyin", externalId: "u1" },
				{ sources: unnamedRegistry },
			),
		).toBe("抖音 · u1");
	});

	it("描述符带上创作者叫法", async () => {
		const made = await make({}, { start: false, creatorNoun: "博主" });
		expect(made.source.descriptor.creatorNoun).toBe("博主");
	});

	it("成员按表取,方法 bind 回拓展交的实例(class 写的拓展方法在原型上、吃 this)", async () => {
		class Impl {
			calls: string[] = [];
			start(_ctx: ExtensionSourceContext) {
				this.calls.push("start");
			}
			stop() {
				this.calls.push("stop");
			}
			async searchCreators(query: string) {
				this.calls.push(`search:${query}`);
				return { ok: true as const, candidates: [] };
			}
		}
		const impl = new Impl();
		const { logger } = recordingLogger();
		const source = createExtensionSource({
			id: "douyin",
			manifest: () => manifestOf(),
			def: impl as unknown as SourceDef,
			logger,
			images: { read: async () => undefined },
			recordDiscrepancy() {},
			fallbackCreatorName: () => "x",
		});
		await source.start(coreContext().ctx);
		await source.searchCreators("猫", new AbortController().signal);
		await source.stop();
		expect(impl.calls).toEqual(["start", "search:猫", "stop"]);
	});

	it("仅修订 10 可声明官网扫码，公开固定来源并把发起者会话交给登录口", async () => {
		const beginLogin = vi.fn(async () => ({ ok: true as const }));
		const browserLogin = { origin: "https://login.example.com", preferred: true, junk: "private" };
		const auth = {
			browserLogin,
			beginLogin,
			logout: async () => ({ ok: true as const }),
			state: () => ({ status: "logged-out" as const }),
			onChange: () => ({ dispose() {} }),
		};
		const request = { signal: new AbortController().signal };
		const made = await make({ auth }, { apiRevision: 10 });
		expect(made.source.auth?.browserLogin).toEqual({
			origin: browserLogin.origin,
			preferred: true,
		});
		await made.source.auth?.beginLogin(request);
		expect(beginLogin).toHaveBeenCalledWith(request);
		await made.source.auth?.beginLogin();
		expect(beginLogin).toHaveBeenLastCalledWith("http");
		const old = await make({ auth }, { apiRevision: 9 });
		expect(old.source.auth?.browserLogin).toBeUndefined();
	});
	it("订阅源可提供扫码账号，只公开当前验证操作，停用后不能继续验码", async () => {
		const submitVerification = vi.fn(async () => ({ ok: true as const }));
		const made = await make(
			{
				auth: {
					beginLogin: async () => ({ ok: true as const }),
					logout: async () => ({ ok: true as const }),
					state: () => ({
						status: "confirming",
						verification: { kind: "sms", attemptId: "current", ticket: "private" },
						cookie: "private",
					}),
					onChange: () => ({ dispose() {} }),
					submitVerification,
				},
			},
			{ apiRevision: 1 },
		);
		const auth = made.source.auth;
		expect(auth?.state()).toEqual({
			status: "confirming",
			verification: { kind: "sms", attemptId: "current" },
		});
		await expect(auth?.submitVerification?.("current", "123456")).resolves.toEqual({ ok: true });
		await made.source.stop();
		await expect(auth?.submitVerification?.("current", "123456")).resolves.toMatchObject({
			ok: false,
		});
		expect(submitVerification).toHaveBeenCalledTimes(1);
	});

	it("旧小号仍不开放 auth；其余成员照既有白名单", async () => {
		const made = await make({
			auth: { state: () => ({ status: "logged-in" }) } as never,
			liveInteractions: { fetchViewerAvatar: async () => ({ ok: false }) },
			descriptor: { label: "冒充" },
			fetchPreview: async () => ({ ok: false, code: "unavailable", message: "冒充" }),
			health: () => ({ summary: "好着呢" }),
		});
		expect(made.source.auth).toBeUndefined();
		expect(made.source.fetchPreview).toBeUndefined();
		expect(made.source.liveInteractions).toBeUndefined();
		expect(made.source.health?.()).toEqual({ summary: "好着呢" });
		expect(made.source.descriptor.label).toBe("抖音");
	});

	it("拓展拿到的 ctx 里没有核心独有的三个口:链接解析、AI 工具、直播互动(运行时也拿不到)", async () => {
		const made = await make();
		for (const name of [
			"registerLinkResolver",
			"registerAiToolProvider",
			"reportLiveInteraction",
		]) {
			expect(name in made.ext(), name).toBe(false);
		}
		for (const name of ["reportPost", "reportLive", "reportProfile", "subscriptions", "signal"]) {
			expect(name in made.ext(), name).toBe(true);
		}
	});

	it("拓展的 start 抛了:原样抛给登记表", async () => {
		const { logger } = recordingLogger();
		const source = createExtensionSource({
			id: "douyin",
			manifest: () => manifestOf(),
			def: {
				start() {
					throw new Error("连不上平台");
				},
				stop() {},
				searchCreators: async () => ({ ok: true, candidates: [] }),
			},
			logger,
			images: { read: async () => undefined },
			recordDiscrepancy() {},
			fallbackCreatorName: () => "x",
		});
		await expect(source.start(coreContext().ctx)).rejects.toThrow("连不上平台");
	});
});

describe("createExtensionSource:健康状态按外来数据收", () => {
	async function healthRows(health: unknown) {
		const made = await make({ health } as Partial<SourceDef>, { start: false });
		const registry = createSourceRegistry();
		await registry.register("douyin", made.source, made.core.ctx);
		const error = vi.fn();
		const read = () => readSourceHealth(registry.list(), { error });
		return { read, error, lines: made.lines };
	}

	it("非对象、summary 类型不对、空白、Promise 与 thenable:都写「状态读不到」", async () => {
		const badBodies = [
			() => ({}),
			() => null,
			() => [],
			() => ({ summary: 1 }),
			() => ({ summary: " \n\t " }),
			() => Promise.reject(new Error("late failure")),
			() => ({
				// oxlint-disable-next-line unicorn/no-thenable -- 这里故意交 thenable,验适配器的拒绝会被接住
				then(_resolve: unknown, reject: (err: Error) => void) {
					reject(new Error("late thenable failure"));
				},
			}),
		];
		for (const health of badBodies) {
			const made = await healthRows(health);
			expect(made.read()).toEqual([{ label: "抖音", summary: "状态读不到" }]);
		}
		await new Promise((resolve) => setTimeout(resolve, 0));
	});

	it("换行与连续空白收成一个空格,首尾空白去掉", async () => {
		const made = await healthRows(() => ({ summary: "  上次\n抓取 \t 2 分钟前  " }));
		expect(made.read()).toEqual([{ label: "抖音", summary: "上次 抓取 2 分钟前" }]);
	});

	it("超过 120 字截断,截断处不劈开代理对", async () => {
		const many = await healthRows(() => ({ summary: "a".repeat(300) }));
		expect(many.read()[0]?.summary).toBe("a".repeat(120));

		const paired = await healthRows(() => ({ summary: `${"a".repeat(119)}😀z` }));
		expect(paired.read()[0]?.summary).toBe("a".repeat(119));
	});

	it("正常的一行原样交出去", async () => {
		const made = await healthRows(() => ({ summary: "抓取正常" }));
		expect(made.read()).toEqual([{ label: "抖音", summary: "抓取正常" }]);
	});

	it("同一个坏法连读三次只 warn 一次;原因换了再记", async () => {
		const same = await healthRows(() => ({}));
		same.read();
		same.read();
		same.read();
		expect(same.lines.filter((line) => line.startsWith("warn "))).toHaveLength(1);

		let summary: unknown = 1;
		const changing = await healthRows(() => ({ summary }));
		changing.read();
		changing.read();
		summary = "";
		changing.read();
		expect(changing.lines.filter((line) => line.startsWith("warn "))).toHaveLength(2);
	});
});

describe("createExtensionSource:作品上报", () => {
	it.each([
		[
			"en",
			"The manifest's contributes.subscription.supportedFeatures does not declare post; BN does not accept this report type.",
			"Live status is accepted only when contributes.subscription.supportedFeatures declares liveStart or liveEnd.",
			"The extension returned invalid candidates:",
		],
		[
			"ja",
			"マニフェストのcontributes.subscription.supportedFeaturesにpostがないため、この種別の報告は受け付けません。",
			"配信状態は、マニフェストのcontributes.subscription.supportedFeaturesにliveStartまたはliveEndが宣言されている場合のみ受け付けます。",
			"拡張機能が無効な候補を返しました：",
		],
		[
			"zh-TW",
			"資訊清單的 contributes.subscription.supportedFeatures 未宣告 post，BN 不接受此類上報。",
			"僅在資訊清單的 contributes.subscription.supportedFeatures 宣告 liveStart 或 liveEnd 時接受直播狀態。",
			"擴充功能回傳的候選資料無效：",
		],
	] as const)(
		"%s localizes manifest gates and candidate validation while preserving feature keys and valid names",
		async (locale, postReason, liveReason, candidatePrefix) => {
			const noPost = await make({}, { supportedFeatures: ["liveStart"] });
			let badCandidate = true;
			const noLive = await make(
				{
					searchCreators: async () => ({
						ok: true,
						candidates: [
							{
								externalId: "original-id",
								name: "Original creator 原文",
								...(badCandidate ? { originalField: "bad" } : {}),
							},
						],
					}),
				},
				{ supportedFeatures: ["post"] },
			);
			i18n.set({ locale, voice: "plain" });
			try {
				noPost.ext().reportPost("original-id", {
					postId: "original-post",
					url: "https://example.invalid/original",
					post: { publishedAt: T_ISO, text: "Original text 原文" },
				});
				noLive.ext().reportLive("original-id", { kind: "status", isLive: false, details: {} });
				await Promise.all([noPost.idle(), noLive.idle()]);
				expect(noPost.core.posts).toEqual([]);
				expect(noLive.core.lives).toEqual([]);
				expect(noPost.discrepancies[0]).toMatchObject({
					outcome: "rejected",
					externalId: "original-id",
					reasons: [postReason],
				});
				expect(noLive.discrepancies[0]).toMatchObject({
					outcome: "rejected",
					externalId: "original-id",
					reasons: [liveReason],
				});
				const signal = new AbortController().signal;
				const invalid = await noLive.source.searchCreators("Original query 原文", signal);
				expect(invalid).toMatchObject({
					ok: false,
					code: "invalid",
					message: expect.stringContaining(candidatePrefix),
				});
				if (!invalid.ok) expect(invalid.message).toContain("originalField");
				badCandidate = false;
				expect(await noLive.source.searchCreators("Original query 原文", signal)).toEqual({
					ok: true,
					candidates: [{ externalId: "original-id", name: "Original creator 原文" }],
				});
				expect(noLive.discrepancies).toHaveLength(1);
			} finally {
				await noPost.source.stop();
				await noLive.source.stop();
			}
		},
	);

	it.each([
		[
			"en",
			[
				"postId is required.",
				"externalId has the wrong type.",
				"Minimum character count for externalId: 1.",
				"Character limit for externalId: 256.",
				"post.originalField is not recognized by BN; the entire report was rejected.",
				"post.stats.likes must not be negative.",
				"post.stats.comments must be an integer.",
				"Item limit for post.images[30]: 30. Extra items were dropped.",
			],
		],
		[
			"ja",
			[
				"postIdは必須です。",
				"externalIdの型が正しくありません。",
				"externalIdに必要な最小文字数：1。",
				"externalIdの最大文字数：256。",
				"post.originalFieldはBNが認識しないフィールドのため、報告全体を拒否しました。",
				"post.stats.likesに負の値は指定できません。",
				"post.stats.commentsには整数が必要です。",
				"post.images[30]の最大項目数：30。超過分は破棄しました。",
			],
		],
		[
			"zh-TW",
			[
				"postId 為必填欄位。",
				"externalId 的型別不正確。",
				"externalId 的最少字元數為 1。",
				"externalId 的字元上限為 256。",
				"BN 不認得欄位 post.originalField，已拒收整筆上報。",
				"post.stats.likes 不可為負數。",
				"post.stats.comments 必須是整數。",
				"post.images[30] 的項目上限為 30，已捨棄超出部分。",
			],
		],
	] as const)(
		"%s localizes rejection and dropped-field reasons without changing accepted content",
		async (locale, reasons) => {
			const made = await make();
			i18n.set({ locale, voice: "plain" });
			const report: ExtensionPostReport = {
				postId: "original-post",
				url: "https://example.invalid/original",
				post: { publishedAt: T_ISO, text: "Original content 原文" },
			};
			try {
				const { postId: _postId, ...missingId } = report;
				made.ext().reportPost("original-id", missingId as ExtensionPostReport);
				made.ext().reportPost(42 as unknown as string, report);
				made.ext().reportPost("", report);
				made.ext().reportPost("x".repeat(257), report);
				made.ext().reportPost("original-id", {
					...report,
					post: { ...report.post, originalField: "raw" },
				} as ExtensionPostReport);
				made.ext().reportPost("original-id", {
					...report,
					post: { ...report.post, stats: { likes: -1, comments: 1.5, shares: 4 } },
				});
				made.ext().reportPost("original-id", {
					...report,
					post: { ...report.post, images: Array.from({ length: 31 }, () => REF) },
				});
				await made.idle();
				expect(made.discrepancies.flatMap((one) => one.reasons)).toEqual(reasons);
				expect(made.discrepancies.map((one) => one.outcome)).toEqual([
					"rejected",
					"rejected",
					"rejected",
					"rejected",
					"rejected",
					"dropped",
					"dropped",
				]);
				expect(made.core.posts).toHaveLength(2);
				expect(made.core.posts[0]?.[1].post.stats).toEqual({ shares: 4 });
				expect(made.core.posts[1]?.[1].post.images).toHaveLength(30);
				expect(
					made.core.posts.every(
						([id, value]) =>
							id === "original-id" &&
							value.post.text === "Original content 原文" &&
							value.postId === "original-post",
					),
				).toBe(true);
			} finally {
				await made.source.stop();
			}
		},
	);

	it("带时区的 ISO 统一成 UTC Z,图库引用换成 PostImage,话题与视频与互动数照搬,缺名补链", async () => {
		const made = await make();
		made.ext().reportPost("u1", {
			postId: "p1",
			url: "https://douyin.invalid/p1",
			post: {
				publishedAt: T_OFFSET,
				text: "今天去海边",
				images: [REF, REF_B],
				topic: "旅行",
				video: { cover: REF, title: "海边", durationSec: 61, views: 9 },
				stats: { likes: 3, comments: 2, shares: 1, saves: 0 },
			},
		});
		await made.idle();
		expect(made.discrepancies).toEqual([]);
		expect(made.core.posts).toEqual([
			[
				"u1",
				{
					postId: "p1",
					url: "https://douyin.invalid/p1",
					post: {
						// 事件没带名字 → 资料名 / 身份标签那一条链(替身里是「资料名-<id>」)。
						creator: { name: "资料名-u1" },
						publishedAt: T_ISO,
						text: "今天去海边",
						images: [{ ref: REF }, { ref: REF_B }],
						topic: "旅行",
						video: {
							cover: { ref: REF },
							title: "海边",
							description: "",
							durationSec: 61,
							views: 9,
						},
						stats: { likes: 3, comments: 2, shares: 1, saves: 0 },
					},
				},
			],
		]);
	});

	it("图文标题单独交给出图器，过滤可同时命中标题和正文", async () => {
		const made = await make({}, { apiRevision: 10 });
		made.ext().reportPost("u1", {
			postId: "p1",
			url: "https://example.org/p1",
			post: { publishedAt: T_ISO, title: "周末出游", text: "正文", images: [REF] },
		});
		await made.idle();
		const post = made.core.posts[0]?.[1].post;
		expect(post).toMatchObject({ title: "周末出游", text: "正文", images: [{ ref: REF }] });
		if (post) expect(postText(post, "plain")).toBe("正文\n周末出游");
	});

	it("把来源返回的发布信息与附卡交给出图器，封面使用图库引用", async () => {
		const made = await make({}, { apiRevision: 5 });
		const extra = {
			kind: "card" as const,
			title: "摄影社区",
			cover: REF,
			lines: [{ text: "12 篇作品" }],
			button: { text: "关注", enabled: true },
		};
		made.ext().reportPost("u1", {
			postId: "p1",
			url: "https://example.org/p1",
			post: {
				publishedAt: T_ISO,
				text: "正文",
				label: "相机 · 四川",
				topic: "摄影社区",
				attachment: extra,
			},
		});
		await made.idle();
		expect(made.core.posts[0]?.[1].post).toMatchObject({
			text: "正文",
			label: "相机 · 四川",
			topic: "摄影社区",
			attachment: { ...extra, cover: { ref: REF } },
		});
		expect(made.discrepancies).toEqual([]);
	});

	it("事件带了作者名与头像:用它的,不补", async () => {
		const made = await make();
		made.ext().reportPost("u1", {
			postId: "p1",
			url: "https://douyin.invalid/p1",
			post: { publishedAt: T_ISO, text: "x", creator: { name: "小明", avatar: REF } },
		});
		await made.idle();
		expect(made.core.posts[0]?.[1].post.creator).toEqual({ name: "小明", avatar: REF });
	});

	it("事件只带了头像没带名字:名字补链,头像留着", async () => {
		const made = await make();
		made.ext().reportPost("u1", {
			postId: "p1",
			url: "https://douyin.invalid/p1",
			post: { publishedAt: T_ISO, text: "x", creator: { avatar: REF } },
		});
		await made.idle();
		expect(made.core.posts[0]?.[1].post.creator).toEqual({ name: "资料名-u1", avatar: REF });
	});

	it("正文里的 CRLF 换成 LF,只有空白的正文收成空串;富文本对不上正文就丢掉", async () => {
		const made = await make();
		made.ext().reportPost("u1", {
			postId: "p1",
			url: "https://douyin.invalid/p1",
			post: {
				publishedAt: T_ISO,
				text: "甲\r\n乙",
				richText: [{ kind: "text", text: "对不上" }],
			},
		});
		await made.idle();
		made.ext().reportPost("u1", {
			postId: "p2",
			url: "https://douyin.invalid/p2",
			post: { publishedAt: T_ISO, text: "  \n " },
		});
		await made.idle();
		const [first, second] = made.core.posts.map(([, report]) => report.post);
		expect(first?.text).toBe("甲\n乙");
		expect(first?.richText).toBeUndefined();
		expect(second?.text).toBe("");
		expect(made.discrepancies).toContainEqual(
			expect.objectContaining({ kind: "post", outcome: "dropped" }),
		);
		expect(made.discrepancies.map((one) => one.reasons.join("")).join("")).toContain(
			"post.richText",
		);
	});

	it("片段带 CRLF、正文也带时,两边一起换行,富文本留下", async () => {
		const made = await make();
		made.ext().reportPost("u1", {
			postId: "p1",
			url: "https://douyin.invalid/p1",
			post: {
				publishedAt: T_ISO,
				text: "第一行\r\n#旅行#",
				richText: [
					{ kind: "text", text: "第一行\r\n" },
					{ kind: "topic", text: "#旅行#", name: "旅行" },
				],
			},
		});
		await made.idle();
		const post = made.core.posts[0]?.[1].post;
		expect(post?.text).toBe("第一行\n#旅行#");
		expect(post?.richText).toEqual([
			{ kind: "text", text: "第一行\n" },
			{ kind: "topic", text: "#旅行#", name: "旅行" },
		]);
	});

	it("CRLF 劈在两段之间:换完再拼等于拼完再换,富文本留下", async () => {
		const made = await make();
		made.ext().reportPost("u1", {
			postId: "p1",
			url: "https://douyin.invalid/p1",
			post: {
				publishedAt: T_ISO,
				text: "甲\r\n乙",
				richText: [
					{ kind: "text", text: "甲\r" },
					{ kind: "text", text: "\n乙" },
				],
			},
		});
		await made.idle();
		const post = made.core.posts[0]?.[1].post;
		expect(post?.text).toBe("甲\n乙");
		expect(post?.richText?.map((segment) => segment.text).join("")).toBe("甲\n乙");
	});

	it("对得上正文的富文本原样带过去", async () => {
		const made = await make();
		made.ext().reportPost("u1", {
			postId: "p1",
			url: "https://douyin.invalid/p1",
			post: {
				publishedAt: T_ISO,
				text: "去#旅行#吧",
				richText: [
					{ kind: "text", text: "去" },
					{ kind: "topic", text: "#旅行#", name: "旅行" },
					{ kind: "text", text: "吧" },
				],
			},
		});
		await made.idle();
		expect(made.core.posts[0]?.[1].post.richText).toHaveLength(3);
	});

	it("清单没声明 post:整条拒,进出入表,核心那头什么都没收到", async () => {
		const made = await make({}, { supportedFeatures: ["liveStart", "liveEnd"] });
		made.ext().reportPost("u1", {
			postId: "p1",
			url: "https://douyin.invalid/p1",
			post: { publishedAt: T_ISO, text: "x" },
		});
		await made.idle();
		expect(made.core.posts).toEqual([]);
		expect(made.discrepancies).toHaveLength(1);
		expect(made.discrepancies[0]).toMatchObject({
			kind: "post",
			externalId: "u1",
			outcome: "rejected",
		});
		expect(made.discrepancies[0]?.reasons.join("")).toContain("post");
		expect(made.lines.some((line) => line.startsWith("debug"))).toBe(false);
	});

	it("多交一格:整条拒,原因点名那一格", async () => {
		const made = await make();
		made.ext().reportPost("u1", {
			postId: "p1",
			url: "https://douyin.invalid/p1",
			post: { publishedAt: T_ISO, text: "x", subtitle: "不开放的格" },
		} as unknown as ExtensionPostReport);
		await made.idle();
		expect(made.core.posts).toEqual([]);
		expect(made.discrepancies).toHaveLength(1);
		expect(made.discrepancies[0]?.outcome).toBe("rejected");
		expect(made.discrepancies[0]?.reasons.join("")).toContain("post.subtitle");
	});

	it("认识的选填格坏了:只丢那一格,其余照收,出入表记一条 dropped", async () => {
		const made = await make();
		made.ext().reportPost("u1", {
			postId: "p1",
			url: "https://douyin.invalid/p1",
			post: { publishedAt: T_ISO, text: "x", stats: { likes: -1, comments: 5 } },
		});
		await made.idle();
		expect(made.core.posts[0]?.[1].post.stats).toEqual({ comments: 5 });
		expect(made.discrepancies).toHaveLength(1);
		expect(made.discrepancies[0]).toMatchObject({ kind: "post", outcome: "dropped" });
		expect(made.discrepancies[0]?.reasons.join("")).toContain("post.stats.likes");
	});

	it("不带时区的时刻:整条拒", async () => {
		const made = await make();
		made.ext().reportPost("u1", {
			postId: "p1",
			url: "https://douyin.invalid/p1",
			post: { publishedAt: "2026-10-25T12:00:00", text: "x" },
		});
		await made.idle();
		expect(made.core.posts).toEqual([]);
		expect(made.discrepancies[0]).toMatchObject({ outcome: "rejected" });
		expect(made.discrepancies[0]?.reasons.join("")).toContain("post.publishedAt");
	});

	it("外部 id 不是 1–256 字的字符串:整条拒,出入表里的外部 id 截成能看的一段", async () => {
		const made = await make();
		const report: ExtensionPostReport = {
			postId: "p1",
			url: "https://douyin.invalid/p1",
			post: { publishedAt: T_ISO, text: "x" },
		};
		made.ext().reportPost("", report);
		await made.idle();
		made.ext().reportPost(42 as unknown as string, report);
		await made.idle();
		made.ext().reportPost("x".repeat(300), report);
		await made.idle();
		expect(made.core.posts).toEqual([]);
		expect(made.discrepancies.map((one) => one.externalId)).toEqual([
			"",
			"(number)",
			`${"x".repeat(64)}…`,
		]);
		for (const one of made.discrepancies) expect(one.outcome).toBe("rejected");
	});
});

describe("createExtensionSource:作品图的宽高与动图标记", () => {
	const post = (images: string[], video?: { cover: string }) => ({
		postId: "p1",
		url: "https://douyin.invalid/p1",
		post: { publishedAt: T_ISO, text: "x", images, ...(video ? { video } : {}) },
	});
	const stored = (bytes: Uint8Array): Stored => ({ bytes: Buffer.from(bytes), mime: "image/png" });

	it("竖长 png:PostImage 有宽高、isAnimated 为 false;视频封面同样补", async () => {
		const made = await make(
			{},
			{ images: (ref) => (ref === REF ? stored(pngBytes(100, 400)) : undefined) },
		);
		made.ext().reportPost("u1", post([REF], { cover: REF }));
		await made.idle();
		const reported = made.core.posts[0]?.[1].post;
		expect(reported?.images).toEqual([{ ref: REF, width: 100, height: 400, isAnimated: false }]);
		expect(reported?.video?.cover).toEqual({
			ref: REF,
			width: 100,
			height: 400,
			isAnimated: false,
		});
	});

	it("gif:isAnimated 为 true,宽高读 GIF 头", async () => {
		const made = await make({}, { images: () => stored(gifBytes(320, 240)) });
		made.ext().reportPost("u1", post([REF]));
		await made.idle();
		expect(made.core.posts[0]?.[1].post.images).toEqual([
			{ ref: REF, width: 320, height: 240, isAnimated: true },
		]);
	});

	it("引用读不到(图已被清扫)或读盘抛了:这张只放 ref、记 debug,整条照收", async () => {
		const gone = await make({}, { images: () => undefined });
		gone.ext().reportPost("u1", post([REF]));
		await gone.idle();
		expect(gone.core.posts[0]?.[1].post.images).toEqual([{ ref: REF }]);
		expect(gone.lines.some((line) => line.startsWith("debug"))).toBe(true);
		expect(gone.discrepancies).toEqual([]);

		const broken = await make(
			{},
			{
				images: () => {
					throw new Error("读盘出错");
				},
			},
		);
		broken.ext().reportPost("u1", post([REF]));
		await broken.idle();
		expect(broken.core.posts[0]?.[1].post.images).toEqual([{ ref: REF }]);
	});

	it("直播封面照第 2 版:只放引用,不读图库", async () => {
		let reads = 0;
		const made = await make(
			{},
			{
				images: () => {
					reads += 1;
					return undefined;
				},
			},
		);
		made.ext().reportLive("u1", { kind: "start", details: { cover: REF } });
		await made.idle();
		expect(made.core.lives[0]?.[1]).toMatchObject({ details: { cover: { ref: REF } } });
		expect(reads).toBe(0);
	});

	it("一个创作者读图慢时，其他创作者的作品、直播和资料仍能交给核心", async () => {
		const slow = deferred<Stored>();
		const made = await make({}, { images: (ref) => (ref === REF ? slow.promise : undefined) });
		const ctx = made.ext();
		ctx.reportPost("u1", post([REF]));
		ctx.reportPost("u2", post([REF_B]));
		ctx.reportLive("u2", { kind: "start", details: {} });
		ctx.reportProfile("u2", { name: "小明" });
		try {
			await made.idle();
			expect(made.core.posts.map(([id]) => id)).toEqual(["u2"]);
			expect(made.core.lives).toEqual([["u2", { kind: "start", details: {} }]]);
			expect(made.core.profiles).toEqual([["u2", { name: "小明" }]]);
		} finally {
			slow.resolve(undefined);
		}
		await made.idle();
		expect(made.core.posts.map(([id]) => id)).toEqual(["u2", "u1"]);
	});

	it("多个创作者同时上报图集，图库并发不超过原先单份图集的上限，直播照常交付", async () => {
		const slow = deferred<Stored>();
		let reading = 0;
		let peak = 0;
		const made = await make(
			{},
			{
				async images() {
					reading++;
					peak = Math.max(peak, reading);
					try {
						return await slow.promise;
					} finally {
						reading--;
					}
				},
			},
		);
		for (const id of ["u1", "u2", "u3"]) {
			made.ext().reportPost(id, post(Array.from({ length: 16 }, () => REF)));
		}
		made.ext().reportLive("u1", { kind: "start", details: {} });
		try {
			await made.idle();
			expect(made.core.lives).toHaveLength(1);
			expect(peak).toBeLessThanOrEqual(30);
		} finally {
			slow.resolve(undefined);
		}
		await made.idle();
		expect(made.core.posts.map(([, value]) => value.post.images?.length)).toEqual([16, 16, 16]);
	});

	it("同一创作者的作品按到达顺序交给核心，前一条读图慢也不能颠倒", async () => {
		let release!: () => void;
		const slow = new Promise<void>((resolve) => {
			release = resolve;
		});
		const made = await make(
			{},
			{
				images: async (ref) => {
					if (ref === REF) await slow;
					return undefined;
				},
			},
		);
		made.ext().reportPost("u1", { ...post([REF]), postId: "first" });
		made.ext().reportPost("u1", { ...post([REF_B]), postId: "second" });
		await made.idle();
		expect(made.core.posts).toEqual([]);
		release();
		await made.idle();
		await made.idle();
		expect(made.core.posts.map(([, report]) => report.postId)).toEqual(["first", "second"]);
	});

	async function switchablePosts(images: (ref: string) => Promise<Stored> | Stored) {
		const made = await make({}, { start: false, images });
		const { core, source } = made;
		let enabled = true;
		const listeners = new Set<() => void>();
		core.ctx.onSubscriptionsChanged = (fn) => {
			listeners.add(fn);
			return {
				dispose: () => {
					listeners.delete(fn);
				},
			};
		};
		core.ctx.subscriptions = () => [
			{ externalId: "u2", monitorsLive: false, features: new Set(["post"] as const) },
			{
				externalId: "u1",
				monitorsLive: true,
				features: new Set(enabled ? (["post", "liveStart"] as const) : (["liveStart"] as const)),
			},
		];
		await source.start(core.ctx);
		function toggle(next: boolean) {
			enabled = next;
			for (const notify of listeners) notify();
		}
		return { ...made, toggle };
	}

	it("停用期间才到达的作品，立即重新启用也不能补发或拖住新作品", async () => {
		const slow = deferred<Stored>();
		const { core, ext, idle, toggle, source } = await switchablePosts((ref) =>
			ref === REF ? slow.promise : undefined,
		);
		try {
			toggle(false);
			ext().reportPost("u1", { ...post([REF]), postId: "while-off" });
			toggle(true);
			ext().reportPost("u1", { ...post([REF_B]), postId: "new" });
			await idle();
			expect(core.posts.map(([, value]) => value.postId)).toEqual(["new"]);
		} finally {
			slow.resolve(undefined);
		}
		await idle();
		expect(core.posts.map(([, value]) => value.postId)).toEqual(["new"]);
		await source.stop();
	});

	it("旧图集排队时停用，空出的读图名额全部留给新作品", async () => {
		const slow = deferred<Stored>();
		const reads: string[] = [];
		const fresh = `${"c".repeat(64)}.png`;
		const { core, ext, idle, toggle, source } = await switchablePosts((ref) => {
			reads.push(ref);
			return ref === REF ? slow.promise : undefined;
		});
		const album = (ref: string) => post(Array.from({ length: 30 }, () => ref));
		try {
			ext().reportPost("u2", album(REF));
			ext().reportPost("u1", album(REF_B));
			await idle();
			expect(reads).toHaveLength(30);
			toggle(false);
			toggle(true);
			ext().reportPost("u1", { ...album(fresh), postId: "new" });
			await idle();
		} finally {
			slow.resolve(undefined);
		}
		await idle();
		expect(reads.filter((ref) => ref === REF_B)).toHaveLength(0);
		expect(reads.filter((ref) => ref === fresh)).toHaveLength(30);
		expect(core.posts.map(([, value]) => value.postId).sort()).toEqual(["new", "p1"]);
		await source.stop();
	});

	it("读图期间关闭再开启作品，旧作品作废且不阻塞重新开启后的作品", async () => {
		const slow = deferred<Stored>();
		const { core, ext, idle, toggle, source } = await switchablePosts((ref) =>
			ref === REF ? slow.promise : undefined,
		);
		const delivered = () => core.posts.map(([, value]) => value.postId);
		try {
			ext().reportPost("u1", { ...post([REF]), postId: "reading" });
			ext().reportPost("u1", { ...post([REF_B]), postId: "queued" });
			await idle();
			toggle(false);
			toggle(true);
			ext().reportPost("u1", { ...post([REF_B]), postId: "new" });
			await idle();
			expect(delivered()).toEqual(["new"]);
		} finally {
			slow.resolve(undefined);
		}
		await idle();
		expect(delivered()).toEqual(["new"]);
		await source.stop();
	});

	it("置停时队里还没交出去的上报不交给核心、记 debug;置停之前已经交出去的照常到了核心;stop 之后新来的不收", async () => {
		let release!: () => void;
		const slow = new Promise<void>((resolve) => {
			release = resolve;
		});
		const stops: string[] = [];
		const made = await make(
			{ stop: () => void stops.push("stop") },
			{
				images: async (ref) => {
					if (ref === REF_B) await slow;
					return undefined;
				},
			},
		);
		made.ext().reportPost("u1", { ...post([REF]), postId: "sent" });
		await made.idle();
		made.ext().reportPost("u1", { ...post([REF_B]), postId: "queued" });
		// 让它开始读图(卡在慢读上),再置停。
		await made.idle();
		await made.source.stop();
		made.ext().reportPost("u1", { ...post([REF]), postId: "late" });
		release();
		await made.idle();
		await made.idle();
		expect(stops).toEqual(["stop"]);
		expect(made.core.posts.map(([, report]) => report.postId)).toEqual(["sent"]);
		expect(made.lines.some((line) => line.startsWith("debug") && line.includes("丢弃"))).toBe(true);
		expect(made.lines.some((line) => line.startsWith("error"))).toBe(false);
	});
});

describe("createExtensionSource:直播上报", () => {
	it("同一创作者的直播状态、资料、互动与换场按到达顺序交给核心", async () => {
		const made = await make(
			{},
			{
				supportedFeatures: ["post", "liveStart", "liveEnd", "viewerChat"],
				apiRevision: 7,
			},
		);
		const received: string[] = [];
		made.core.ctx.reportLive = (_, report) => {
			received.push(report.kind);
		};
		made.core.ctx.reportProfile = () => {
			received.push("profile");
		};
		made.core.ctx.reportLiveInteraction = (_, report) => {
			received.push(report.kind);
		};
		const ctx = made.ext();
		ctx.reportLive("u1", { kind: "start", details: {} });
		ctx.reportLive("u1", { kind: "status", isLive: true, details: {} });
		ctx.reportProfile("u1", { name: "小明" });
		ctx.reportLiveInteraction?.("u1", {
			kind: "viewerChat",
			viewer: { id: "fan", name: "鱼" },
			text: "你好",
		});
		ctx.reportLiveInteraction?.("u1", { kind: "gift", count: 2 });
		ctx.reportLive("u1", { kind: "end" });
		ctx.reportLive("u1", { kind: "start", details: {} });
		await made.idle();
		expect(received).toEqual(["start", "status", "profile", "viewerChat", "gift", "end", "start"]);
	});

	it("同场受限开播，拉取确认公开后，宿主能区分解锁与未上报", async () => {
		const made = await make(
			{
				fetchLiveStatus: async () => ({
					ok: true,
					kind: "live",
					details: { isRestricted: false },
				}),
			},
			{ apiRevision: 11 },
		);
		made.ext().reportLive("u1", { kind: "start", details: { isRestricted: true } });
		await made.idle();
		const status = await made.source.fetchLiveStatus?.(
			{ sourceKey: "douyin", externalId: "u1" },
			new AbortController().signal,
		);
		expect(made.core.lives).toEqual([["u1", { kind: "start", details: { isRestricted: true } }]]);
		expect(status).toEqual({ ok: true, kind: "live", details: { isRestricted: false } });
		expect(made.discrepancies).toEqual([]);
	});

	it("把直播热度和零位贵宾分别交给宿主", async () => {
		const made = await make({}, { apiRevision: 5 });
		const details = { heatScore: 318_888, vipViewers: 0 };
		made.ext().reportLive("u1", { kind: "start", details });
		await made.idle();
		expect(made.core.lives).toEqual([["u1", { kind: "start", details }]]);
		expect(made.discrepancies).toEqual([]);
	});

	it("开播:ISO 统一成 UTC Z,封面与作者头像换成引用,现在在线 / 累计观看照搬", async () => {
		const made = await make();
		made.ext().reportLive("u1", {
			kind: "start",
			startedAt: T_ISO,
			details: {
				title: "开播了",
				cover: REF,
				category: "聊天",
				url: "https://live.invalid/1",
				currentViewers: 7,
				totalViewers: 70,
				creator: { avatar: REF_B },
			},
		});
		await made.idle();
		expect(made.core.lives).toEqual([
			[
				"u1",
				{
					kind: "start",
					startedAt: T_ISO,
					details: {
						title: "开播了",
						cover: { ref: REF },
						category: "聊天",
						url: "https://live.invalid/1",
						currentViewers: 7,
						totalViewers: 70,
						creator: { name: "资料名-u1", avatar: REF_B },
					},
				},
			],
		]);
	});

	it("直播状态:isLive 与开播时刻照搬;没交 details 内容也收(空对象)", async () => {
		const made = await make();
		made.ext().reportLive("u1", { kind: "status", isLive: true, startedAt: T_ISO, details: {} });
		await made.idle();
		expect(made.core.lives).toEqual([
			["u1", { kind: "status", isLive: true, startedAt: T_ISO, details: {} }],
		]);
	});

	it("下播交了 endedAt:ISO 统一成 UTC Z", async () => {
		const made = await make();
		made.ext().reportLive("u1", {
			kind: "end",
			endedAt: T_OFFSET,
			startedAt: "2026-09-23T11:00:00.000Z",
		});
		await made.idle();
		expect(made.core.lives[0]?.[1]).toEqual({
			kind: "end",
			endedAt: T_ISO,
			startedAt: "2026-09-23T11:00:00.000Z",
		});
	});

	it("下播没交 endedAt:取上报到达的那一刻", async () => {
		const made = await make();
		made.ext().reportLive("u1", { kind: "end" });
		await made.idle();
		expect(made.core.lives[0]?.[1]).toEqual({ kind: "end", endedAt: ARRIVED_ISO });
	});

	it("清单只声明了开播:下播整条拒;直播状态要开播或下播其一,收", async () => {
		const made = await make({}, { supportedFeatures: ["post", "liveStart"] });
		made.ext().reportLive("u1", { kind: "end" });
		await made.idle();
		made.ext().reportLive("u1", { kind: "status", isLive: false, details: {} });
		await made.idle();
		expect(made.core.lives.map(([, report]) => report.kind)).toEqual(["status"]);
		expect(made.discrepancies).toHaveLength(1);
		expect(made.discrepancies[0]).toMatchObject({ kind: "live", outcome: "rejected" });
		expect(made.discrepancies[0]?.reasons.join("")).toContain("liveEnd");
	});

	it("清单什么直播事件都没声明:直播状态也拒,原因点名 liveStart 与 liveEnd", async () => {
		const made = await make({}, { supportedFeatures: ["post"] });
		made.ext().reportLive("u1", { kind: "status", isLive: true, details: {} });
		await made.idle();
		expect(made.core.lives).toEqual([]);
		const reason = made.discrepancies[0]?.reasons.join("") ?? "";
		expect(reason).toContain("liveStart");
		expect(reason).toContain("liveEnd");
	});

	it("种类认不出:整条拒", async () => {
		const made = await make();
		made.ext().reportLive("u1", { kind: "pause" } as unknown as ExtensionLiveSignalReport);
		await made.idle();
		expect(made.core.lives).toEqual([]);
		expect(made.discrepancies[0]).toMatchObject({ kind: "live", outcome: "rejected" });
	});
});

describe("createExtensionSource:资料上报", () => {
	it("资料总收(不看清单声明),原样交核心", async () => {
		const made = await make({}, { supportedFeatures: ["post"] });
		made.ext().reportProfile("u1", { name: "小明", avatar: REF, followers: 12, bio: "简介" });
		await made.idle();
		expect(made.core.profiles).toEqual([
			["u1", { name: "小明", avatar: REF, followers: 12, bio: "简介" }],
		]);
	});

	it("多交一格(旧契约的 fans):整条拒,进出入表", async () => {
		const made = await make();
		made.ext().reportProfile("u1", { name: "小明", fans: 12 } as unknown as CreatorProfileReport);
		await made.idle();
		expect(made.core.profiles).toEqual([]);
		expect(made.discrepancies[0]).toMatchObject({ kind: "profile", outcome: "rejected" });
		expect(made.discrepancies[0]?.reasons.join("")).toContain("fans");
	});

	it("头像引用不是图库引用:只丢头像,名字照收", async () => {
		const made = await make();
		made.ext().reportProfile("u1", { name: "小明", avatar: "https://x.invalid/a.png" });
		await made.idle();
		expect(made.core.profiles).toEqual([["u1", { name: "小明" }]]);
		expect(made.discrepancies[0]).toMatchObject({ kind: "profile", outcome: "dropped" });
	});
});

describe("createExtensionSource:stop 之后", () => {
	it("stop 叫到拓展的 stop(同步或 Promise 都接);之后的上报不往核心交,记一行 warn", async () => {
		const stops: string[] = [];
		const made = await make({
			stop: async () => {
				stops.push("stop");
			},
		});
		await made.source.stop();
		made.ext().reportProfile("u1", { name: "小明" });
		await made.idle();
		expect(stops).toEqual(["stop"]);
		expect(made.core.profiles).toEqual([]);
		expect(made.lines.some((line) => line.startsWith("warn"))).toBe(true);
	});
});

describe("createExtensionSource:搜人", () => {
	it.each([
		[
			"en",
			"The extension returned an invalid result: Entire report has an invalid value.",
			"The extension gave no reason.",
			"This extension does not implement profile lookup by ID. Profiles must be reported by the extension.",
		],
		[
			"ja",
			"拡張機能の応答形式が無効です：報告全体の値が無効です。",
			"拡張機能から理由が返されませんでした。",
			"この拡張機能はIDによるプロフィール取得に対応していません。拡張機能からの報告を待つ必要があります。",
		],
		[
			"zh-TW",
			"擴充功能回傳的結果無效：整筆上報的值無效。",
			"擴充功能未提供原因。",
			"此擴充功能未實作依 ID 取得資料，需等待擴充功能自行上報。",
		],
	] as const)(
		"%s translates malformed, missing-profile and empty-error results without rewriting original failures",
		async (locale, malformed, noReason, noProfile) => {
			let mode: "malformed" | "empty" | "raw" = "malformed";
			const made = await make({
				searchCreators: (async () => {
					if (mode === "malformed") return "original malformed reply";
					if (mode === "empty") throw new Error("");
					return { ok: false, code: "rate_limited", message: "Original rejection 原文" };
				}) as unknown as SourceDef["searchCreators"],
			});
			i18n.set({ locale, voice: "plain" });
			const signal = new AbortController().signal;
			try {
				expect(await made.source.searchCreators("Original query 原文", signal)).toMatchObject({
					ok: false,
					code: "invalid",
					message: malformed,
				});
				mode = "empty";
				expect(await made.source.searchCreators("Original query 原文", signal)).toEqual({
					ok: false,
					code: "unavailable",
					message: noReason,
				});
				mode = "raw";
				expect(await made.source.searchCreators("Original query 原文", signal)).toEqual({
					ok: false,
					code: "rate_limited",
					message: "Original rejection 原文",
				});
				expect(
					await made.source.fetchProfile(
						{ sourceKey: "douyin", externalId: "original-id" },
						signal,
					),
				).toEqual({ ok: false, code: "unsupported", message: noProfile });
			} finally {
				await made.source.stop();
			}
		},
	);

	it("候选合规矩:原样交回", async () => {
		const made = await make({
			searchCreators: async () => ({
				ok: true,
				candidates: [{ externalId: "u1", name: "小明", followers: 3, avatar: REF }],
			}),
		});
		expect(await made.source.searchCreators("明", new AbortController().signal)).toEqual({
			ok: true,
			candidates: [{ externalId: "u1", name: "小明", followers: 3, avatar: REF }],
		});
	});

	it("候选坏了(旧契约的 fans / 外部 id 重复):回 invalid,message 点名哪一格", async () => {
		const made = await make({
			searchCreators: async () => ({
				ok: true,
				candidates: [{ externalId: "u1", name: "小明", fans: 3 }],
			}),
		});
		const result = await made.source.searchCreators("明", new AbortController().signal);
		expect(result).toMatchObject({ ok: false, code: "invalid" });
		expect(result.ok ? "" : result.message).toContain("fans");

		const dup = await make({
			searchCreators: async () => ({
				ok: true,
				candidates: [
					{ externalId: "u1", name: "甲" },
					{ externalId: "u1", name: "乙" },
				],
			}),
		});
		const dupResult = await dup.source.searchCreators("明", new AbortController().signal);
		expect(dupResult).toMatchObject({ ok: false, code: "invalid" });
		expect(dupResult.ok ? "" : dupResult.message).toContain("externalId");
	});

	it("交回的根本不是结果形状:invalid", async () => {
		const made = await make({
			searchCreators: (async () => "没有结果") as unknown as SourceDef["searchCreators"],
		});
		expect(await made.source.searchCreators("明", new AbortController().signal)).toMatchObject({
			ok: false,
			code: "invalid",
		});
	});

	it("拓展回的失败(风控、没登录……):码与原话原样交回", async () => {
		const made = await make({
			searchCreators: async () => ({ ok: false, code: "rate_limited", message: "被风控了" }),
		});
		expect(await made.source.searchCreators("明", new AbortController().signal)).toEqual({
			ok: false,
			code: "rate_limited",
			message: "被风控了",
		});
	});

	it("失败的码不是标准码:invalid", async () => {
		const made = await make({
			searchCreators: (async () => ({
				ok: false,
				code: "boom",
				message: "x",
			})) as unknown as SourceDef["searchCreators"],
		});
		expect(await made.source.searchCreators("明", new AbortController().signal)).toMatchObject({
			ok: false,
			code: "invalid",
		});
	});

	it("拓展抛了:回失败,原话进 message", async () => {
		const made = await make({
			searchCreators: async () => {
				throw new Error("cookie 过期了");
			},
		});
		const result = await made.source.searchCreators("明", new AbortController().signal);
		expect(result).toMatchObject({ ok: false, code: "unavailable" });
		expect(result.ok ? "" : result.message).toContain("cookie 过期了");
	});
});

describe("createExtensionSource:取资料", () => {
	it("直播封面取图不对拓展开放，运行时多带成员不生效", async () => {
		const fetchLiveCover = vi.fn();
		const made = await make({ fetchLiveCover } as never);
		expect(made.source.fetchLiveCover).toBeUndefined();
		expect(fetchLiveCover).not.toHaveBeenCalled();
	});
	it("累计播放量暂不对拓展开放，运行时多带成员不生效", async () => {
		const fetchVideoViews = vi.fn(async () => ok({ views: 123 }));
		const made = await make({ fetchVideoViews } as never);
		expect(made.source.fetchVideoViews).toBeUndefined();
		expect(fetchVideoViews).not.toHaveBeenCalled();
	});
	it("拓展没实现 fetchProfile:宿主补一个回 unsupported 的", async () => {
		const made = await make();
		const result = await made.source.fetchProfile(
			{ sourceKey: "douyin", externalId: "u1" },
			new AbortController().signal,
		);
		expect(result).toMatchObject({ ok: false, code: "unsupported" });
	});

	it("实现了就调,结果合规矩原样交回(铺平的 Result 形状)", async () => {
		const asked: string[] = [];
		const made = await make({
			fetchProfile: async (identity: { externalId: string }) => {
				asked.push(identity.externalId);
				return { ok: true, name: "小明", followers: 3 };
			},
		});
		const result = await made.source.fetchProfile(
			{ sourceKey: "douyin", externalId: "u1" },
			new AbortController().signal,
		);
		expect(asked).toEqual(["u1"]);
		expect(result).toEqual({ ok: true, name: "小明", followers: 3 });
	});

	it("结果坏了(多一格):invalid,点名哪一格,记进出入表", async () => {
		const made = await make({
			fetchProfile: async () => ({ ok: true, name: "小明", fans: 3 }),
		});
		const result = await made.source.fetchProfile(
			{ sourceKey: "douyin", externalId: "u1" },
			new AbortController().signal,
		);
		expect(result).toMatchObject({ ok: false, code: "invalid" });
		expect(result.ok ? "" : result.message).toContain("fans");
		expect(made.discrepancies).toContainEqual(
			expect.objectContaining({ kind: "profile", externalId: "u1", outcome: "rejected" }),
		);
	});

	// 3b 审查 R25 留着的那截(4-15):壳坏了(码不是标准码、失败话空着、根本不是对象)从前直接回 invalid、
	// 出入表一条不记,拓展作者在面板上看不到。验红:把 fetchProfile 里壳坏了那一支的 `reject` 去掉,这条红。
	it("壳坏了(失败的码不是标准码 / 不是对象):invalid,同样记进出入表", async () => {
		const badCode = await make({
			fetchProfile: (async () => ({
				ok: false,
				code: "boom",
				message: "x",
			})) as unknown as SourceDef["fetchProfile"],
		});
		const result = await badCode.source.fetchProfile(
			{ sourceKey: "douyin", externalId: "u1" },
			new AbortController().signal,
		);
		expect(result).toMatchObject({ ok: false, code: "invalid" });
		expect(badCode.discrepancies).toEqual([
			expect.objectContaining({ kind: "profile", externalId: "u1", outcome: "rejected" }),
		]);
		expect(badCode.discrepancies[0]?.reasons.join("")).toContain("code");

		const notObject = await make({
			fetchProfile: (async () => "没有") as unknown as SourceDef["fetchProfile"],
		});
		await notObject.source.fetchProfile(
			{ sourceKey: "douyin", externalId: "u2" },
			new AbortController().signal,
		);
		expect(notObject.discrepancies).toEqual([
			expect.objectContaining({ kind: "profile", externalId: "u2", outcome: "rejected" }),
		]);
	});

	it("选填格坏了只丢那一格,照收其余,记进出入表", async () => {
		const made = await make({
			fetchProfile: async () => ({ ok: true, name: "小明", followers: -1 }),
		});
		const result = await made.source.fetchProfile(
			{ sourceKey: "douyin", externalId: "u1" },
			new AbortController().signal,
		);
		expect(result).toEqual({ ok: true, name: "小明" });
		expect(made.discrepancies).toContainEqual(
			expect.objectContaining({ kind: "profile", externalId: "u1", outcome: "dropped" }),
		);
		expect(made.discrepancies[0]?.reasons.join("")).toContain("followers");
	});

	it("拓展抛了:unavailable,原话进 message", async () => {
		const made = await make({
			fetchProfile: async () => {
				throw new Error("平台挂了");
			},
		});
		const result = await made.source.fetchProfile(
			{ sourceKey: "douyin", externalId: "u1" },
			new AbortController().signal,
		);
		expect(result).toMatchObject({ ok: false, code: "unavailable" });
		expect(result.ok ? "" : result.message).toContain("平台挂了");
	});
});

describe("createExtensionSource:拉取式直播状态", () => {
	it("拓展没实现 fetchLiveStatus:这一格不放(核心据此知道它没有拉取式)", async () => {
		const made = await make();
		expect(made.source.fetchLiveStatus).toBeUndefined();
	});

	it("在播:ISO 统一成 UTC Z,封面换引用", async () => {
		const made = await make({
			fetchLiveStatus: async () => ({
				ok: true,
				kind: "live",
				startedAt: T_ISO,
				details: { title: "在播", cover: REF },
			}),
		});
		const result = await made.source.fetchLiveStatus?.(
			{ sourceKey: "douyin", externalId: "u1" },
			new AbortController().signal,
		);
		expect(result).toEqual({
			ok: true,
			kind: "live",
			startedAt: T_ISO,
			details: { title: "在播", cover: { ref: REF } },
		});
	});

	it("同一个人的作品读图未完成，换场上报和直播查询也能按顺序完成", async () => {
		let finishReading!: () => void;
		const slowImage = new Promise<void>((resolve) => {
			finishReading = resolve;
		});
		let extension!: ExtensionSourceContext;
		const made = await make(
			{
				async fetchLiveStatus() {
					extension.reportLive("u1", { kind: "end", startedAt: T_ISO });
					extension.reportLive("u1", {
						kind: "start",
						startedAt: ARRIVED_ISO,
						details: { title: "新场" },
					});
					return ok({ kind: "live" as const, startedAt: ARRIVED_ISO, details: { title: "新场" } });
				},
			},
			{
				images: async () => {
					await slowImage;
					return undefined;
				},
			},
		);
		extension = made.ext();
		extension.reportPost("u1", {
			postId: "p1",
			url: "https://douyin.invalid/p1",
			post: { publishedAt: T_ISO, text: "x", images: [REF] },
		});
		const query = made.source
			.fetchLiveStatus?.({ sourceKey: "douyin", externalId: "u1" }, new AbortController().signal)
			.then((result) => ({
				result,
				reports: made.core.lives.map(([, report]) => report.kind),
			}));
		try {
			// 在下个事件循环前观察结果，避免错误地等到作品读图放行才验证。
			const result = await Promise.race([query, made.idle()]);
			expect(made.core.posts).toEqual([]);
			expect(result).toEqual({
				result: { ok: true, kind: "live", startedAt: ARRIVED_ISO, details: { title: "新场" } },
				reports: ["end", "start"],
			});
		} finally {
			finishReading();
		}
		await made.idle();
		expect(made.core.posts).toHaveLength(1);
	});

	it("末条状态被拒收，直播查询仍等前面的下播和开播交付", async () => {
		const made = await make(
			{
				async fetchLiveStatus() {
					const ctx = made.ext();
					for (let i = 0; i < 10; i++)
						ctx.reportLiveInteraction?.("u1", { kind: "gift", count: 1 });
					ctx.reportLive("u1", { kind: "end", startedAt: T_ISO });
					ctx.reportLive("u1", { kind: "start", startedAt: ARRIVED_ISO, details: {} });
					ctx.reportLive("u1", {
						kind: "status",
						isLive: "yes",
					} as unknown as ExtensionLiveSignalReport);
					return ok({ kind: "live" as const, startedAt: ARRIVED_ISO, details: {} });
				},
			},
			{ apiRevision: 7 },
		);
		const result = await made.source.fetchLiveStatus?.(
			{ sourceKey: "douyin", externalId: "u1" },
			new AbortController().signal,
		);
		expect(result).toMatchObject({ ok: true, kind: "live" });
		expect(made.discrepancies).toContainEqual(
			expect.objectContaining({ kind: "live", outcome: "rejected" }),
		);
		expect(made.core.lives.map(([, report]) => report.kind)).toEqual(["end", "start"]);
	});

	it("没在播与拓展自己回的失败:原样", async () => {
		const offline = await make({ fetchLiveStatus: async () => ({ ok: true, kind: "offline" }) });
		const signal = new AbortController().signal;
		const identity = { sourceKey: "douyin", externalId: "u1" };
		expect(await offline.source.fetchLiveStatus?.(identity, signal)).toEqual({
			ok: true,
			kind: "offline",
		});
		const failed = await make({
			fetchLiveStatus: async () => ({ ok: false, code: "timeout", message: "超时" }),
		});
		expect(await failed.source.fetchLiveStatus?.(identity, signal)).toEqual({
			ok: false,
			code: "timeout",
			message: "超时",
		});
	});

	it("选填格坏了只丢那一格,照收其余,记进出入表", async () => {
		const made = await make({
			fetchLiveStatus: async () => ({
				ok: true,
				kind: "live",
				startedAt: T_ISO,
				details: { title: "在播", currentViewers: -1 },
			}),
		});
		const result = await made.source.fetchLiveStatus?.(
			{ sourceKey: "douyin", externalId: "u1" },
			new AbortController().signal,
		);
		expect(result).toEqual({
			ok: true,
			kind: "live",
			startedAt: T_ISO,
			details: { title: "在播" },
		});
		expect(made.discrepancies).toContainEqual(
			expect.objectContaining({ kind: "live", externalId: "u1", outcome: "dropped" }),
		);
		expect(made.discrepancies[0]?.reasons.join("")).toContain("details.currentViewers");
	});

	it("结果坏了(必填的失败话是空的):回失败 invalid,不抛,记进出入表", async () => {
		const made = await make({
			fetchLiveStatus: async () => ({ ok: false, code: "timeout", message: "" }),
		});
		const result = await made.source.fetchLiveStatus?.(
			{ sourceKey: "douyin", externalId: "u1" },
			new AbortController().signal,
		);
		expect(result).toMatchObject({ ok: false, code: "invalid" });
		expect(result?.ok === false ? result.message : "").toContain("message");
		expect(made.discrepancies).toContainEqual(
			expect.objectContaining({ kind: "live", externalId: "u1", outcome: "rejected" }),
		);
	});

	it("拓展抛了:回失败 unavailable", async () => {
		const made = await make({
			fetchLiveStatus: async () => {
				throw new Error("查不了");
			},
		});
		const result = await made.source.fetchLiveStatus?.(
			{ sourceKey: "douyin", externalId: "u1" },
			new AbortController().signal,
		);
		expect(result).toMatchObject({ ok: false, code: "unavailable" });
	});
});

describe("createExtensionSource:resolveLink 与 prepareForCard", () => {
	const LINK_PATTERNS = [{ host: "works.invalid", pathPrefix: "/video/" }];
	const LINK_URL = "https://works.invalid/video/p1";
	const BASE_PREVIEW: ExtensionLinkPreview = {
		postId: "p1",
		url: LINK_URL,
		post: {
			creator: { name: "未订阅作者" },
			publishedAt: T_OFFSET,
			text: "一条作品",
			video: { durationSec: 12 },
		},
	};
	const HYDRATED_PREVIEW: ExtensionLinkPreview = {
		...BASE_PREVIEW,
		post: {
			...BASE_PREVIEW.post,
			creator: { name: "未订阅作者", avatar: REF },
			video: { cover: REF_B, durationSec: 12 },
		},
	};

	it("apiRevision >= 8 且返回 prepareForCard：resolve 不触发补图，prepareForCard 补全头像封面并读图库宽高", async () => {
		const prepareHook = vi.fn(async (_signal: AbortSignal) => ok(HYDRATED_PREVIEW));
		const made = await make(
			{
				resolveLink: async () => ok({ ...BASE_PREVIEW, prepareForCard: prepareHook }),
			},
			{
				apiRevision: 8,
				linkResolver: LINK_PATTERNS,
				images: (ref) => ({
					bytes: Buffer.from(ref === REF ? pngBytes(64, 64) : gifBytes(120, 80)),
					mime: ref === REF ? "image/png" : "image/gif",
				}),
			},
		);
		const resolver = made.core.linkResolvers[0];
		if (!resolver) throw new Error("未登记 linkResolver");

		const resolved = await resolver.resolve(LINK_URL, new AbortController().signal);
		if (!resolved.ok) throw new Error("应当解析成功");
		expect(prepareHook).not.toHaveBeenCalled();
		expect(resolved.post.creator).toEqual({ name: "未订阅作者" });
		expect(resolved.post.video?.cover).toEqual({});

		const prepared = await resolved.prepareForCard?.(new AbortController().signal);
		expect(prepareHook).toHaveBeenCalledTimes(1);
		expect(prepareHook).toHaveBeenCalledWith(expect.any(AbortSignal));
		if (!prepared?.ok) throw new Error("应当补图成功");
		expect(prepared.post).toMatchObject({
			creator: { name: "未订阅作者", avatar: REF },
			publishedAt: T_ISO,
			video: {
				cover: { ref: REF_B, width: 120, height: 80, isAnimated: true },
				durationSec: 12,
			},
		});
	});

	it("向后兼容与修订门控：旧小号不带 prepareForCard 照旧成功，apiRevision < 8 返回 prepareForCard 则拒收为 invalid", async () => {
		const legacy = await make(
			{
				resolveLink: async () => ok(BASE_PREVIEW),
			},
			{ apiRevision: 1, linkResolver: LINK_PATTERNS },
		);
		const legacyResolver = legacy.core.linkResolvers[0];
		if (!legacyResolver) throw new Error("未登记 linkResolver");
		const legacyResolved = await legacyResolver.resolve(LINK_URL, new AbortController().signal);
		if (!legacyResolved.ok) throw new Error("旧小号应解析成功");
		expect(legacyResolved.prepareForCard).toBeUndefined();

		const ungated = await make(
			{
				resolveLink: async () =>
					ok({ ...BASE_PREVIEW, prepareForCard: async () => ok(HYDRATED_PREVIEW) }),
			},
			{ apiRevision: 7, linkResolver: LINK_PATTERNS },
		);
		const ungatedResolver = ungated.core.linkResolvers[0];
		if (!ungatedResolver) throw new Error("未登记 linkResolver");
		const ungatedResolved = await ungatedResolver.resolve(LINK_URL, new AbortController().signal);
		expect(ungatedResolved).toMatchObject({ ok: false, code: "invalid" });
	});

	it("apiRevision >= 8 返回非函数的 prepareForCard 拒收为 invalid", async () => {
		const made = await make(
			{
				resolveLink: async () => ok({ ...BASE_PREVIEW, prepareForCard: "bad" as never }),
			},
			{ apiRevision: 8, linkResolver: LINK_PATTERNS },
		);
		const resolver = made.core.linkResolvers[0];
		if (!resolver) throw new Error("未登记 linkResolver");
		const resolved = await resolver.resolve(LINK_URL, new AbortController().signal);
		expect(resolved).toMatchObject({ ok: false, code: "invalid" });
		if (!resolved.ok) expect(resolved.message).toContain("prepareForCard");
	});

	it("prepareForCard 边界兜底：抛错、返回失败、结构非法、越界、嵌套 prepareForCard 与停用中止均安全收敛", async () => {
		// 1. 抛错 → unavailable + warn
		const throwing = await make(
			{
				resolveLink: async () =>
					ok({
						...BASE_PREVIEW,
						prepareForCard: async () => {
							throw new Error("抓图炸了");
						},
					}),
			},
			{ apiRevision: 8, linkResolver: LINK_PATTERNS },
		);
		const res1 = await throwing.core.linkResolvers[0]?.resolve(
			LINK_URL,
			new AbortController().signal,
		);
		if (!res1?.ok) throw new Error("resolve 应成功");
		expect(await res1.prepareForCard?.(new AbortController().signal)).toMatchObject({
			ok: false,
			code: "unavailable",
			message: "抓图炸了",
		});
		expect(throwing.lines.some((line) => line.startsWith("warn "))).toBe(true);

		// 2. 拓展显式返回失败 → 原样转发
		const failing = await make(
			{
				resolveLink: async () =>
					ok({
						...BASE_PREVIEW,
						prepareForCard: async () => fail("indeterminate", "stopped"),
					}),
			},
			{ apiRevision: 8, linkResolver: LINK_PATTERNS },
		);
		const res2 = await failing.core.linkResolvers[0]?.resolve(
			LINK_URL,
			new AbortController().signal,
		);
		if (!res2?.ok) throw new Error("resolve 应成功");
		expect(await res2.prepareForCard?.(new AbortController().signal)).toEqual({
			ok: false,
			code: "indeterminate",
			message: "stopped",
		});

		// 3. 结构非法 / 嵌套 prepareForCard → invalid
		const invalidShape = await make(
			{
				resolveLink: async () =>
					ok({
						...BASE_PREVIEW,
						prepareForCard: async () =>
							ok({ ...HYDRATED_PREVIEW, prepareForCard: async () => ok(HYDRATED_PREVIEW) }),
					}),
			},
			{ apiRevision: 8, linkResolver: LINK_PATTERNS },
		);
		const res3 = await invalidShape.core.linkResolvers[0]?.resolve(
			LINK_URL,
			new AbortController().signal,
		);
		if (!res3?.ok) throw new Error("resolve 应成功");
		expect(await res3.prepareForCard?.(new AbortController().signal)).toMatchObject({
			ok: false,
			code: "invalid",
		});
		expect(invalidShape.lines.some((line) => line.startsWith("warn "))).toBe(true);

		// 4. postId 不一致或 url 越界 → invalid
		const mismatch = await make(
			{
				resolveLink: async () =>
					ok({
						...BASE_PREVIEW,
						prepareForCard: async () => ok({ ...HYDRATED_PREVIEW, postId: "other" }),
					}),
			},
			{ apiRevision: 8, linkResolver: LINK_PATTERNS },
		);
		const res4 = await mismatch.core.linkResolvers[0]?.resolve(
			LINK_URL,
			new AbortController().signal,
		);
		if (!res4?.ok) throw new Error("resolve 应成功");
		expect(await res4.prepareForCard?.(new AbortController().signal)).toMatchObject({
			ok: false,
			code: "invalid",
		});

		const outsideUrl = await make(
			{
				resolveLink: async () =>
					ok({
						...BASE_PREVIEW,
						prepareForCard: async () =>
							ok({ ...HYDRATED_PREVIEW, url: "https://evil.invalid/video/p1" }),
					}),
			},
			{ apiRevision: 8, linkResolver: LINK_PATTERNS },
		);
		const res5 = await outsideUrl.core.linkResolvers[0]?.resolve(
			LINK_URL,
			new AbortController().signal,
		);
		if (!res5?.ok) throw new Error("resolve 应成功");
		expect(await res5.prepareForCard?.(new AbortController().signal)).toMatchObject({
			ok: false,
			code: "invalid",
		});

		// 5. stop() 停用中止 prepareForCard 的 signal
		let observedSignal: AbortSignal | undefined;
		const stoppedSource = await make(
			{
				resolveLink: async () =>
					ok({
						...BASE_PREVIEW,
						prepareForCard: async (signal: AbortSignal) => {
							observedSignal = signal;
							return ok(HYDRATED_PREVIEW);
						},
					}),
			},
			{ apiRevision: 8, linkResolver: LINK_PATTERNS },
		);
		const res6 = await stoppedSource.core.linkResolvers[0]?.resolve(
			LINK_URL,
			new AbortController().signal,
		);
		if (!res6?.ok) throw new Error("resolve 应成功");
		await stoppedSource.source.stop();
		expect(await res6.prepareForCard?.(new AbortController().signal)).toMatchObject({
			ok: false,
			code: "unavailable",
		});
		expect(observedSignal).toBeUndefined();
	});

	it("与 createLinkPreviewer 集成：文字形式不触发 prepareForCard，图片卡形式才抓图送入渲染器", async () => {
		const prepareHook = vi.fn(async () => ok(HYDRATED_PREVIEW));
		const made = await make(
			{
				resolveLink: async () => ok({ ...BASE_PREVIEW, prepareForCard: prepareHook }),
			},
			{
				apiRevision: 8,
				linkResolver: LINK_PATTERNS,
				images: (ref) => ({
					bytes: Buffer.from(ref === REF ? pngBytes(64, 64) : pngBytes(320, 180)),
					mime: "image/png",
				}),
			},
		);
		const resolver = made.core.linkResolvers[0];
		if (!resolver) throw new Error("未登记 linkResolver");
		const registry = createLinkResolverRegistry();
		registry.register("douyin", resolver);

		const generatePostCard = vi.fn(async (_post: Post) => Buffer.from("card-png"));
		const sent: unknown[] = [];
		let replyForm: "text" | "image" = "text";
		const previewer = createLinkPreviewer({
			logger: { info() {}, warn() {}, error() {}, debug() {} },
			settings: () => ({
				enabled: true,
				cooldownSec: 0,
				isOnByDefault: true,
				replyForm,
				byTarget: {},
			}),
			linkResolvers: registry,
			signal: new AbortController().signal,
			renderer: () => ({ generatePostCard }),
			presentation: () => ({}),
			send: async (_dest, payload) => {
				sent.push(payload);
				return { ok: true, latencyMs: 1 };
			},
			policyFor: () => ({ isOn: true, replyForm }),
			capabilities: () => undefined,
		});

		await previewer.handleMessage({
			connectionId: "conn-1",
			address: "1001",
			senderId: "u1",
			text: LINK_URL,
			sharedLinks: [],
		});
		expect(prepareHook).not.toHaveBeenCalled();
		expect(generatePostCard).not.toHaveBeenCalled();
		expect(sent).toEqual([{ kind: "text", text: "未订阅作者\n一条作品" }]);

		replyForm = "image";
		await previewer.handleMessage({
			connectionId: "conn-1",
			address: "1001",
			senderId: "u1",
			text: LINK_URL,
			sharedLinks: [],
		});
		expect(prepareHook).toHaveBeenCalledTimes(1);
		expect(generatePostCard).toHaveBeenCalledWith(
			expect.objectContaining({
				creator: { name: "未订阅作者", avatar: REF },
				video: expect.objectContaining({
					cover: { ref: REF_B, width: 320, height: 180, isAnimated: false },
				}),
			}),
			expect.anything(),
			{ priority: "low" },
		);
	});
});
