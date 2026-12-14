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

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_CARD_SKIN, type MembershipTier } from "@bilibili-notify/internal";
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
		manifest: DEFAULT_CARD_SKIN,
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
		manifest: DEFAULT_CARD_SKIN,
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
