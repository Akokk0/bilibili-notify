/**
 * 编辑器实时预览那条路(`renderSkinPreviewHtml`)。
 *
 * 这份**只钉接线**,不重复钉渲染器与示例数据 —— 那两头各有自己的测试,而它们各自全绿
 * 证明不了这条路把东西递过去了。皮肤这一摊已经栽过两次同族的:`cardSkin` 那个可选参数
 * 从头到尾没人传,两端单测全绿、类型也绿;示例数据从前另递的原始动态(`raw`)同理 —— 不传
 * 的话七种卡照样画得出来,只有皮肤作者写下 `{video.title}` 才发现那儿永远是空的。
 *
 * 契约的视频那一组如今跟着 `node.video` 走(ADR-0019 决策 68),`raw` 那一格已删。
 * 验红方式:让 `renderSkinPreviewHtml` 递给渲染器的 props 丢掉 `node.video`,这里当场红。
 */

import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BLOCK_CARD_SKIN, DEFAULT_CARD_SKIN, type MembershipTier } from "@bilibili-notify/internal";
import { strToU8, zipSync } from "fflate";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { i18n } from "../../i18n/index.js";
import { membershipTierUnavailable, renderSkinPreviewHtml } from "../preview-html.js";
import { CardSkinStore } from "../store.js";

let dir: string;
let store: CardSkinStore;

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "bn-card-preview-"));
	store = new CardSkinStore({ dir });
	await store.init();
});
afterEach(async () => {
	i18n.set({ locale: "zh-CN", voice: "maid" });
	await rm(dir, { recursive: true, force: true });
});

it.each([
	[
		"en",
		"No running source declares membership tiers, so a membership card example cannot be rendered.",
		"Skin preview · post",
	],
	[
		"ja",
		"動作中のソースから会員ランクが提供されていないため、会員カードのサンプルを描画できません。",
		"スキンプレビュー · post",
	],
	["zh-TW", "沒有執行中的來源宣告會員等級，無法產生會員卡片範例。", "外觀預覽 · post"],
] as const)(
	"%s:预览标题与会员档位缺失提示本地化,不改皮肤和示例卡种",
	async (locale, missing, title) => {
		i18n.set({ locale, voice: "plain" });
		expect(membershipTierUnavailable("membership", undefined)).toEqual({
			ok: false,
			code: "unavailable",
			message: missing,
		});
		expect(membershipTierUnavailable("post", undefined)).toBeUndefined();
		const manifest = structuredClone(DEFAULT_CARD_SKIN);
		const out = await renderSkinPreviewHtml({
			store,
			skinId: "default",
			kind: "post",
			manifest,
			membershipTier: undefined,
		});
		expect(out.ok).toBe(true);
		if (!out.ok) throw new Error(out.message);
		expect(out.html).toContain(`<title>${title}</title>`);
		expect(out.scene).toBe("text");
		expect(manifest).toEqual(DEFAULT_CARD_SKIN);
	},
);

/** 转发框:`repost` 原子块自己的根,挂着根挂点 `bubble`。 */
const FORWARD_BUBBLE = 'data-bn="bubble"';

/** 一套动态卡皮肤:一个写着占位符的自定义块 + 正文块(转发框住在正文块里)。 */
function skinWith(html: string): unknown {
	return {
		...DEFAULT_CARD_SKIN,
		cards: {
			...DEFAULT_CARD_SKIN.cards,
			post: {
				width: 600,
				blocks: [
					{ id: "probe", kind: "custom", html, grid: { row: 1, column: 1, span: 12 } },
					// 正文 / 视频标题 / 图廊 / 转发框 —— 从前都画在 `content` 复合块里,
					// 复合块退役后各是一块(ADR-0014 决策 8 的 2026-09-18 🔗)。
					{ id: "text", kind: "builtin", builtin: "text", grid: { row: 2, column: 1, span: 12 } },
					{
						id: "video-title",
						kind: "builtin",
						builtin: "videoTitle",
						grid: { row: 3, column: 1, span: 12 },
					},
					{
						id: "images",
						kind: "builtin",
						builtin: "images",
						grid: { row: 4, column: 1, span: 12 },
					},
					{
						id: "repost",
						kind: "builtin",
						builtin: "repost",
						grid: { row: 5, column: 1, span: 12 },
					},
				],
			},
		},
	};
}

async function preview(manifest: unknown, scene?: string): Promise<string> {
	const out = await renderSkinPreviewHtml({
		store,
		skinId: "default",
		kind: "post",
		manifest,
		membershipTier: undefined,
		...(scene ? { scene } : {}),
	});
	if (!out.ok)
		throw new Error(
			`预览没画出来: ${(out.issues ?? [out]).map((issue) => issue.message).join(" / ")}`,
		);
	return out.html;
}

describe("实时预览 — 示例数据的视频真的递到了契约", () => {
	// ⚠️ 占位符前面那句前缀不是装饰:正文块**自己**也会把视频标题画出来,光断言
	// 「页面里有『示例视频』」的话,把契约那根线剪断照样绿。
	const PROBE = "<div>探针:{video.title}</div>";

	it("{video.title} 在预览里取得到 —— 视频没递进契约的话这儿永远是空的", async () => {
		// 视频那一场才有视频卡(默认那场是纯文字)。
		expect(await preview(skinWith(PROBE), "video")).toContain("探针:【示例视频】");
	});

	it("转发场面:内层那张卡取的是原动态的标题", async () => {
		const html = await preview(skinWith(PROBE), "forward");
		const at = html.indexOf(FORWARD_BUBBLE);
		expect(at, "这张卡上没有转发框").toBeGreaterThan(-1);
		const inset = html.slice(at);
		expect(inset).toContain("探针:【示例视频】");
	});
});

describe("实时预览 — 转发场面", () => {
	it("转发场面有转发框,纯文字场面没有", async () => {
		const [forward, text] = await Promise.all([
			preview(skinWith("<div>x</div>"), "forward"),
			preview(skinWith("<div>x</div>")),
		]);
		// 转发框是 `repost` 原子块自己的根,挂着根挂点 `bubble`。
		expect(forward).toContain(FORWARD_BUBBLE);
		expect(text).not.toContain(FORWARD_BUBBLE);
	});

	it("回报的 scene 是真正用上的那个 —— 名字不认识时回落到第一个", async () => {
		const out = await renderSkinPreviewHtml({
			store,
			skinId: "default",
			kind: "post",
			manifest: skinWith("<div>x</div>"),
			membershipTier: undefined,
			scene: "这个场景不存在",
		});
		expect(out.ok).toBe(true);
		if (!out.ok) return;
		expect(out.scene).toBe("text");
	});
});

describe("实时预览 — 会员卡的档来自入参", () => {
	const tierOf = (name: string): MembershipTier => ({
		key: "probe",
		name,
		rank: 1,
		color: "#123456",
		// 档名只经宣告语里的 `{tier}` 占位符上卡面。
		announcement: "{viewer}驾到{tier}",
	});
	const membership = (membershipTier: MembershipTier | undefined) =>
		renderSkinPreviewHtml({
			store,
			skinId: "default",
			kind: "membership",
			manifest: DEFAULT_CARD_SKIN,
			membershipTier,
		});

	it("传哪一档就画哪一档:换一档,出来的档名跟着换", async () => {
		const [a, b] = await Promise.all([
			membership(tierOf("探针甲档")),
			membership(tierOf("探针乙档")),
		]);
		if (!a.ok || !b.ok) throw new Error("预览没画出来");
		expect(a.html).toContain("探针甲档");
		expect(a.html).not.toContain("探针乙档");
		expect(b.html).toContain("探针乙档");
	});

	it("会员卡没给档就抛(不静默回落到某个平台的档位表;这是漏传的保险,入口先过 membershipTierUnavailable)", async () => {
		await expect(membership(undefined)).rejects.toThrow();
	});

	it("membershipTierUnavailable:只有「画会员卡且没有档」是 unavailable 失败,其余回 undefined", () => {
		expect(membershipTierUnavailable("membership", undefined)).toEqual({
			ok: false,
			code: "unavailable",
			message: "没有在跑的来源声明会员档位，画不了会员卡示例",
		});
		expect(membershipTierUnavailable("membership", tierOf("某档"))).toBeUndefined();
		expect(membershipTierUnavailable("post", undefined)).toBeUndefined();
		expect(membershipTierUnavailable("live", undefined)).toBeUndefined();
	});
});

it("来源示例保留标题和零值，精简模式按实际字段收起空位", async () => {
	const args = {
		store,
		skinId: "default",
		kind: "post" as const,
		scene: "pics",
		manifest: BLOCK_CARD_SKIN,
		membershipTier: undefined,
		creator: { creatorName: "示例甲" },
	};
	const full = await renderSkinPreviewHtml({ ...args, sample: "full" });
	if (!full.ok) throw new Error(full.message);
	expect(full.html).toContain("示例甲");
	expect(full.html).toContain("<h1");
	expect(full.html).toContain('data-cell="save-count"');
	const sparse = await renderSkinPreviewHtml({ ...args, sample: "sparse" });
	if (!sparse.ok) throw new Error(sparse.message);
	expect(sparse.html).not.toContain('data-cell="save-count"');
	expect(sparse.html).not.toContain('data-cell="share-count"');
	expect(sparse.html).toMatch(/data-cell="comment-count"[^>]*width:50%/);
	expect(sparse.html).toContain("</svg><span>0</span>");
});

it("不同来源直播预览分清热度和观看人数，锁定的图文只保留可公开信息", async () => {
	const args = {
		store,
		skinId: "default",
		manifest: BLOCK_CARD_SKIN,
		membershipTier: undefined,
		creator: { creatorName: "示例乙" },
	};
	const full = await renderSkinPreviewHtml({
		...args,
		kind: "live",
		scene: "streaming",
		sample: "full",
	});
	const sparse = await renderSkinPreviewHtml({
		...args,
		kind: "live",
		scene: "streaming",
		sample: "sparse",
	});
	const locked = await renderSkinPreviewHtml({
		...args,
		kind: "post",
		scene: "pics",
		sample: "locked",
	});
	if (!full.ok || !sparse.ok || !locked.ok) throw new Error("preview failed");
	expect(full.html).toContain("直播热度");
	expect(full.html).toContain("贵宾人数：682");
	expect(sparse.html).not.toContain('data-cell="category"');
	expect(sparse.html).toContain('data-cell="followers"');
	expect(sparse.html).toContain("示例乙");
	expect(locked.html).toContain("解锁后可查看完整内容");
	expect(locked.html).not.toContain('data-cell="images"');
	expect(locked.html).not.toContain('data-cell="like-count"');
});

describe("整卡模板", () => {
	const check = (
		kind: "live" | "post",
		scene: string,
		template: string,
		templateStyles?: unknown,
	) =>
		renderSkinPreviewHtml({
			store,
			skinId: "default",
			kind,
			scene,
			creator: { creatorName: "<A&B>{live.title}" },
			membershipTier: undefined,
			manifest: {
				schemaVersion: 3,
				dataVersion: 2,
				name: "Canvas",
				sharedCss: ".hero { color: #222 }",
				cards: {
					[kind]: {
						width: 620,
						blocks: [],
						template,
						css: ".hero { color: #123456 }",
						templateStyles,
					},
				},
			},
		});
	it("结构由模板提供，文本只插值一次，按场景显隐，调色不改变结构", async () => {
		const out = await check(
			"live",
			"streaming",
			'<article class="hero" bn-hook="海报" bn-edit="background radius opacity blur" onclick="alert(1)"><img src="{live.cover}"><h2 bn-if="live.isStreaming">{creator.name}</h2><p bn-if="live.isEnded">END</p></article>',
			{ 海报: { radius: 0, background: "#123abc", opacity: 68, blur: 8, color: "#f1e2d3" } },
		);
		if (!out.ok) throw Error(out.message);
		expect(out.width).toBe(620);
		expect(out.html).toContain("<article");
		expect(out.html).toContain('bn-hook="海报"');
		expect(out.html).toContain("border-radius:0px");
		expect(out.html).toContain("background:#123abc");
		expect(out.html).toContain("opacity:0.68");
		expect(out.html).toContain("backdrop-filter:blur(8px)");
		expect(out.html).not.toContain("#f1e2d3");
		expect(out.html).toContain("&lt;A&amp;B&gt;{live.title}");
		expect(out.html).not.toMatch(/onclick=|>END<|data-bn="glass"|bn-if=|\{live.cover\}/);
		expect(out.html.indexOf("color:#222")).toBeGreaterThan(-1);
		expect(out.html.indexOf("color:#123456")).toBeGreaterThan(out.html.indexOf("color:#222"));
	});
	it("原作品片段可以单独绑定自己的正文，资源随引用预取并可定位", async () => {
		const { id } = await store.install(
			zipSync({
				"manifest.json": strToU8(
					JSON.stringify({
						schemaVersion: 3,
						dataVersion: 2,
						name: "Quote",
						cards: { post: { width: 600 } },
					}),
				),
				"post.html": strToU8(
					'<p class="outer" bn-rich="post.text"></p><div bn-repost="original"></div>',
				),
				"partials/original.html": strToU8(
					'<img src="asset:assets/mark.png"><p class="original" bn-rich="post.text"></p>',
				),
				"assets/mark.png": new Uint8Array([1, 2, 3]),
			}),
		);
		const result = await renderSkinPreviewHtml({
			store,
			skinId: id,
			manifest: store.get(id),
			kind: "post",
			scene: "forward",
			membershipTier: undefined,
		});
		if (!result.ok) throw Error(result.message);
		expect(result.html).toContain('src="data:image/png;base64,AQID"');
		const outer = result.html.match(/<p class="outer">(.+?)<\/p>/s)?.[1];
		const original = result.html.match(/<p class="original">(.+?)<\/p>/s)?.[1];
		expect(outer).toBeTruthy();
		expect(original).toBeTruthy();
		expect(original).not.toEqual(outer);
		await expect(store.removeAsset(id, "assets/mark.png")).rejects.toThrow(
			"partials/original.html",
		);
	});
	it("条件为真时，图片地址为空只移除图片，不命中相邻的备选分支", async () => {
		const r = await check(
			"post",
			"text",
			'<img bn-if="creator.name" src="{video.cover}"><p bn-else>WRONG</p><p bn-if="post.hasVideo">VIDEO</p><p bn-else>TEXT</p>',
		);
		if (!r.ok) throw Error(r.message);
		expect(r.html).toContain("<p>TEXT</p>");
		expect(r.html).not.toContain("<p>WRONG</p>");
	});
	it("图片数量由模板选择，末项给出剩余数量", async () => {
		const gallery = await check(
			"post",
			"pics",
			'<div bn-for="post.images" bn-limit="3"><img src="{item.src}"><span bn-if="item.remaining">+{item.remaining}</span></div>',
		);
		if (!gallery.ok) throw Error(gallery.message);
		expect(gallery.html.match(/<img /g)).toHaveLength(3);
		expect(gallery.html.match(/<span>\+6<\/span>/g)).toHaveLength(1);
		expect(gallery.html).not.toContain("bn-limit");
	});
	it("按图片展开子树，复用富文本、转发和空块收起", async () => {
		const template =
			'<section><div class="prose" bn-rich="post.text"></div><figure bn-for="post.images"><img src="{item.src}" alt="No.{item.index}"></figure><div class="quoted" bn-repost></div></section>';
		const gallery = await check("post", "pics", template);
		if (!gallery.ok) throw Error(gallery.message);
		expect(gallery.html.match(/<figure>/g)).toHaveLength(9);
		expect(gallery.html).toContain('alt="No.9"');
		expect(gallery.html).toContain('class="prose"');
		expect(gallery.html).not.toMatch(/data-bn="body"|class="quoted"/);
		expect(gallery.html).not.toContain(FORWARD_BUBBLE);
		expect(gallery.html).not.toContain("{item.");
		const quote = await check("post", "forward", template);
		if (!quote.ok) throw Error(quote.message);
		expect(quote.html).toContain('class="quoted"');
		expect(quote.html.split("<section>").length).toBe(3);
	});
	it.each([
		'<p bn-if="creator.secret">x</p>',
		'<div bn-limit="2"></div>',
		'<span bn-for="post.images" bn-limit="-3"></span>',
		'<p bn-block="unknown"></p>',
		'<div bn-block="text">显示的正文不能被丢弃</div>',
		'<div bn-block="text"><span></span></div>',
		'<figure bn-for="post.images">{item.src}</figure>',
		'<img src="{creator.avatar}" alt="{creator.avatar}">',
		'<figure bn-for="post.images"><svg><defs><linearGradient id="shade"></linearGradient></defs></svg></figure>',
		'<p bn-hook="!">x</p>',
		'<p bn-edit="width">x</p>',
		'<p bn-for="post.images"><b bn-for="post.images">x</b></p>',
		"<p>{item.index}</p>",
		'<p bn-for="post.images">{creator.name}</p><p>{item.index}</p>',
		`${"<div>".repeat(70)}x${"</div>".repeat(70)}`,
	])("不执行或忽略错误指令 %s", async (html) => {
		expect((await check("post", "pics", html)).ok).toBe(false);
	});
});

it("重启后整卡预览仍内联包内图片，移除外链和事件，不受旧外框样式干扰", async () => {
	const { id } = await store.install(
		zipSync({
			"manifest.json": strToU8(
				JSON.stringify({
					schemaVersion: 3,
					dataVersion: 2,
					name: "图片",
					styles: { all: { frame: { background: "#ff0033" } } },
					cards: { post: { width: 510 } },
				}),
			),
			"post.html": strToU8(
				'<div><img src="asset:assets/a.png" onload="alert(1)"><img src="https://bad.invalid/"></div>',
			),
			"assets/a.png": new Uint8Array([1, 2, 3]),
		}),
	);
	const fresh = new CardSkinStore({ dir });
	await fresh.init();
	const out = await renderSkinPreviewHtml({
		store: fresh,
		skinId: id,
		kind: "post",
		manifest: fresh.get(id),
		membershipTier: undefined,
	});
	if (!out.ok) throw Error(out.message);
	expect(out.html).toContain('src="data:image/png;base64,AQID"');
	expect(out.html).not.toMatch(/onload=|bad.invalid|#ff0033/);
});

describe("整卡设计跨卡种验证", () => {
	it.each([
		["superchat", "{superchat.text}", "主播加油"],
		["membership", "{membership.announcement}", "驾到"],
		["roastSolo", '<b bn-for="report.highlights">{item.label}</b>{report.score}%', "32%"],
		[
			"roastBoard",
			'<p bn-for="board.scores" bn-meter="item.score">{item.index} {item.score}%</p>',
			"--bn-value:96%",
		],
		["wordcloud", "<div bn-cloud></div>", "wordCloudCanvas"],
	] as const)("%s 只输出皮肤要求的结构和字段", async (kind, source, expected) => {
		const out = await renderSkinPreviewHtml({
			kind,
			store,
			skinId: "default",
			membershipTier: {
				key: "probe",
				name: "示例档",
				rank: 1,
				color: "#123456",
				announcement: "{viewer}驾到{tier}",
			},
			manifest: {
				schemaVersion: 3,
				dataVersion: 2,
				name: "One",
				cards: {
					[kind]: {
						width: 600,
						blocks: [],
						template: `<section bn-hook="内容">${source}</section>`,
					},
				},
			},
		});
		if (!out.ok) throw Error(out.message);
		expect(out.html).toContain(expected);
		expect(out.html).not.toMatch(/bn-block=|bn-for=|bn-meter=|bn-cloud=/);
		expect(out.html).not.toContain('data-bn="glass"');
	});
	it("文档配套包按真实导入入口验证，场景切换、可选内容及零值保留", async () => {
		const id = await installExample("skyline");
		const manifest = store.get(id);
		for (const [kind, scene, sample, pattern] of [
			["live", "streaming", "full", /直播中/],
			["live", "ended", "long", /已下播/],
			["live", "streaming", "sparse", /live-poster/],
			["post", "pics", "full", /alt="配图 9"/],
			["post", "text", "sparse", /评论.*>0</],
			["post", "pics", "locked", /解锁后可查看完整内容/],
			["post", "video", "standard", /示例视频/],
			["post", "forward", "standard", /class="sky-quote"/],
		] as const) {
			const out = await renderSkinPreviewHtml({
				kind,
				scene,
				sample,
				store,
				skinId: id,
				manifest,
				membershipTier: undefined,
			});
			if (!out.ok) throw Error(out.message);
			expect(out.warnings).toEqual([]);
			expect(out.html, scene).toMatch(pattern);
			expect(out.html).not.toMatch(
				/data-bn="glass"|bn-block=|bn-if=|bn-for=|\{(?:post|live|creator|item)\./,
			);
			if (sample === "locked") expect(out.html).not.toContain('alt="配图');
		}
	});
});

async function installExample(name: string) {
	const folder = new URL(`../../../../../docs/examples/${name}/`, import.meta.url);
	const files: Record<string, Uint8Array> = {};
	for (const file of await readdir(folder)) {
		if (file.startsWith(".")) continue;
		if (file === "partials") {
			for (const name of await readdir(new URL("partials/", folder)))
				files[`partials/${name}`] = await readFile(new URL(`partials/${name}`, folder));
			continue;
		}
		files[file] = await readFile(new URL(file, folder));
	}
	const { id, warnings } = await store.install(zipSync(files));
	expect(warnings).toEqual([]);
	return id;
}

describe("公开模板的整卡预览", () => {
	type PreviewInput = Parameters<typeof renderSkinPreviewHtml>[0];
	async function preview(
		skinId: string,
		kind: PreviewInput["kind"],
		scene?: string,
		sample?: PreviewInput["sample"],
	) {
		const out = await renderSkinPreviewHtml({
			store,
			skinId,
			kind,
			scene,
			sample,
			manifest: store.get(skinId),
			membershipTier: {
				key: "flight",
				rank: 2,
				color: "#2d4c72",
				name: "领航员",
				announcement: "{viewer}加入{tier}",
			},
		});
		if (!out.ok) throw Error(out.message);
		expect(out.warnings).toEqual([]);
		expect(out.html).not.toMatch(
			/data-bn="glass"|bn-block=|bn-if=|bn-for=|\{(?:post|live|creator|item|viewer|membership|superchat|report|stats|video)\./,
		);
		return out.html.split("<body").at(-1) ?? "";
	}
	it("出厂皮肤的七张卡不经过块渲染，精简作品保留零值和锁定边界", async () => {
		for (const [kind, fragment] of [
			["live", "直播中"],
			["post", "2.3万人预约"],
			["membership", "示例粉丝加入领航员"],
			["superchat", "¥100"],
			["roastBoard", "41%"],
			["roastSolo", "在剪了"],
			["wordcloud", 'id="wordCloudCanvas"'],
		] as const) {
			const body = await preview("default", kind);
			expect(body, kind).toContain(fragment);
			expect(body, kind).not.toContain("data-cell=");
		}
		const sparse = await preview("default", "post", "pics", "sparse");
		expect(sparse).toContain("评论数 0");
		expect(sparse).not.toContain("收藏数");
		const locked = await preview("default", "post", "pics", "locked");
		expect(locked).toContain("解锁后可查看完整内容");
		expect(locked).not.toMatch(/class="gallery"|class="extra"|bn-hook="stats"/);
	});
	it("直播海报按场次选用指标，缺失时保留零值", async () => {
		const id = await installExample("sky-relay");
		const live = await preview(id, "live", "streaming", "full");
		expect(live).toContain("直播中");
		expect(live).toContain("682");
		expect(live).not.toContain("已下播");
		const sparse = await preview(id, "live", "streaming", "sparse");
		expect(sparse).toMatch(/>0</);
		expect(sparse).toContain("粉丝");
		expect(sparse).not.toContain("累计观看");
		const ended = await preview(id, "live", "ended", "long");
		expect(ended).toContain("已下播");
		expect(ended).toContain("累计观看");
		expect(ended).not.toContain("直播中");
	});
	it("文字和转发作品的预约信息可独立调样式，缺少附加内容时收起", async () => {
		const id = await installExample("sky-relay");
		for (const scene of ["text", "forward"]) {
			const body = await preview(id, "post", scene, "standard");
			expect(body).toContain('bn-hook="附加卡片"');
			expect(body).toContain("周年庆典直播");
			expect(body).toContain("2.3万人预约");
			expect(body).toMatch(/class="feed-ticket"[^>]*data-state="enabled"[^>]*>预约</);
			expect(body).not.toMatch(/data-bn="button"|class="flex-1|text-white|data-bn="body"/);
		}
		for (const sample of ["sparse", "locked"] as const) {
			const body = await preview(id, "post", "text", sample);
			expect(body).not.toContain('bn-hook="附加卡片"');
		}
	});
	it("图文手记保留标题、图序和空值语义，锁定时不渲染图廊", async () => {
		const id = await installExample("sky-relay");
		const photos = await preview(id, "post", "pics", "full");
		expect(photos).toContain("配图 9");
		expect(photos).toContain("收藏");
		const sparse = await preview(id, "post", "text", "sparse");
		expect(sparse).toContain("评论");
		expect(sparse).toMatch(/>0</);
		expect(sparse).not.toContain("收藏");
		const locked = await preview(id, "post", "pics", "locked");
		expect(locked).toContain("解锁后可查看完整内容");
		expect(locked).not.toContain("配图 1");
		expect(await preview(id, "post", "video", "standard")).toContain("16:07");
		expect(await preview(id, "post", "forward", "standard")).toContain('class="feed-quote"');
	});
	it("来信和通行证能分辨发送者与主播，并保留金额、时长和会员宣告", async () => {
		const id = await installExample("sky-relay");
		const sc = await preview(id, "superchat");
		for (const s of ["示例粉丝", "示例作者", "主播加油", "¥100", "5分"]) expect(sc).toContain(s);
		const pass = await preview(id, "membership");
		expect(pass).toContain("示例粉丝加入领航员");
		expect(pass).toContain("示例作者");
	});
	it("两种锐评保留分数和点评，词云保留真实绘制入口", async () => {
		const id = await installExample("sky-relay");
		const solo = await preview(id, "roastSolo");
		expect(solo).toContain("在剪了");
		expect(solo).toContain("32%");
		const board = await preview(id, "roastBoard");
		expect(board).toContain("鸽子精");
		expect(board).toContain("41%");
		const cloud = await preview(id, "wordcloud");
		expect(cloud).toContain("示例作者");
		expect(cloud.match(/id="wordCloudCanvas"/g)).toHaveLength(1);
	});
});
