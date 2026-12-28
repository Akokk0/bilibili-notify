import {
	type CardKind,
	CARD_KINDS,
	CARD_PREVIEW_SCENES,
	DEFAULT_CARD_SKIN,
} from "@bilibili-notify/internal";
import { JSDOM } from "jsdom";
import { expect, it } from "vite-plus/test";
import { sampleCard } from "../../preview/sample-cards";
import type { CardSource } from "../../types";
import { renderCardWithSkin } from "../render-skin";

async function preview(kind: CardKind, scene?: string, source?: CardSource) {
	const { props } = await sampleCard(kind, scene, {
		membershipTier: {
			key: "silver",
			name: "银牌",
			rank: 1,
			color: "#257dbc",
			announcement: "{viewer}加入{tier}",
		},
	});
	const { window } = new JSDOM(
		await renderCardWithSkin(kind, props, DEFAULT_CARD_SKIN, { source }),
	);
	const doc = window.document;
	const style = (selector: string) =>
		window.getComputedStyle(doc.querySelector(selector) as Element);
	return { doc, style };
}

it.each(CARD_KINDS)("默认 %s 卡只标一次来源，图标随行内字号缩放并与文字对齐", async (kind) => {
	const source = { label: "示例平台", icon: "data:image/png;base64,AAAA" };
	const { doc, style } = await preview(kind, kind === "post" ? "forward" : undefined, source);
	const icon = `img[src="${source.icon}"]`;
	expect(doc.querySelectorAll(icon)).toHaveLength(1);
	expect(doc.querySelector(icon)?.getAttribute("alt")).toBe(source.label);
	expect(doc.body.textContent).not.toContain(source.label);
	const mark = style(icon);
	expect(mark.objectFit).toBe("contain");
	const hook =
		kind === "membership" || kind === "superchat"
			? "creator-name"
			: kind === "roastBoard"
				? "title"
				: "name";
	const fontSize = Number.parseFloat(style(`[bn-hook="${hook}"]`).fontSize);
	const ratio = Number.parseFloat(mark.width) / fontSize;
	expect(ratio).toBeGreaterThanOrEqual(1);
	expect(ratio).toBeLessThanOrEqual(1.15);
	expect(mark.height).toBe(mark.width);
	expect(mark.transform).toMatch(/^translateY\(-/);
});

it.each(CARD_KINDS)("默认 %s 卡缺图时只显示一次来源名，名称按纯文本处理", async (kind) => {
	const label = "示例<直播>&";
	const { doc, style } = await preview(kind, kind === "post" ? "forward" : undefined, { label });
	expect(doc.querySelector('[bn-hook="source-icon"]')).toBeNull();
	expect(doc.body.textContent?.match(/示例<直播>&/g)).toHaveLength(1);
	expect(style('[bn-hook="source-label"]').textOverflow).toBe("ellipsis");
});

it.each(["live", "post", "change", "roastSolo", "wordcloud", "membership", "superchat"] as const)(
	"默认 %s 卡的平台标识位于主播头像之后、昵称同一行的开头",
	async (kind) => {
		const { doc, style } = await preview(kind, undefined, { label: "示例平台" });
		const host = kind === "membership" || kind === "superchat";
		const avatar = doc.querySelector(host ? '[bn-hook="creator-avatar"]' : '[bn-hook="avatar"]');
		const nameHook = host ? "creator-name" : "name";
		const mark = doc.querySelector('[bn-hook="source-label"]')?.parentElement;
		expect(avatar && mark && avatar.compareDocumentPosition(mark)).toBe(
			doc.defaultView?.Node.DOCUMENT_POSITION_FOLLOWING,
		);
		expect(mark?.nextElementSibling?.getAttribute("bn-hook")).toBe(nameHook);
		expect(mark?.parentElement?.querySelector("small")).toBeNull();
		expect(style(`:has(> .source + [bn-hook="${nameHook}"])`).alignItems).toBe("center");
	},
);

it("无单一来源的周报页眉只显示标题和统计周期，不留来源占位", async () => {
	const { doc } = await preview("roastBoard");
	expect(doc.querySelector('[bn-hook="title"] + small:last-child')).not.toBeNull();
	expect(doc.querySelector('[bn-hook^="source-"]')).toBeNull();
});

it("默认 SC 卡把金额和时长置顶，圆头像与收件人在留言气泡之前", async () => {
	const { doc, style } = await preview("superchat");
	expect(doc.body.textContent).toMatch(/¥100[\s\S]+SC to/);
	expect(style('[bn-hook="amount"]').fontSize).toBe("36px");
	expect(style('[bn-hook="avatar"]').width).toBe("70px");
	expect(doc.querySelector('[bn-hook="duration"] svg')).not.toBeNull();
	expect(doc.querySelector("article")?.lastElementChild?.getAttribute("bn-hook")).toBe("message");
	expect(style('[bn-hook="message"]').fontSize).toBe("13px");
});
it("默认会员卡用左右分栏，观众与主播名牌紧邻大头像，宣告语已有档名时不再重复", async () => {
	const { doc, style } = await preview("membership");
	expect(doc.body.textContent?.match(/银牌/g)).toHaveLength(1);
	expect(style('[bn-hook="avatar"]').width).toBe("90px");
	expect(style('[bn-hook="icon"]').width).toBe("175px");
	expect(style('[bn-hook="announcement"]').fontStyle).toBe("italic");
	expect(style('[bn-hook="creator-name"]').textOverflow).toBe("ellipsis");
	expect(style('[bn-hook="surface"]').minHeight).toBe("190px");
});
it("默认作品卡用会员粉、52px 头像和分隔线，互动栏按图标和数字排成一行", async () => {
	const { doc, style } = await preview("post", "text");
	expect(style('[bn-hook="avatar"]').width).toBe("52px");
	expect(style('[bn-hook="name"]').color).toBe("rgb(251, 114, 153)");
	expect(style("header").borderBottomWidth).toBe("1px");
	expect(doc.querySelector('[bn-hook="topic"] svg')).not.toBeNull();
	expect(doc.querySelector('[bn-hook="attachment-button"]')?.textContent).toBe("预约");
	const counts = [...doc.querySelectorAll("footer>span")];
	expect(counts.map((node) => node.querySelector("svg")?.nextSibling?.textContent?.trim())).toEqual(
		["128", "456", "7890"],
	);
	expect(style("footer").display).toBe("flex");
});
it("转发卡保留原帖蓝色引线、缩小的嵌套卡与视频统计图标，互动栏只画一次", async () => {
	const { doc, style } = await preview("post", "forward");
	expect(style('[bn-hook="quote"]').borderLeftWidth).toBe("5px");
	expect(style('[bn-hook="quote"]').zoom).toBe("0.85");
	expect(doc.querySelectorAll('[bn-hook="video"] svg')).toHaveLength(2);
	expect(doc.querySelectorAll("footer")).toHaveLength(1);
	expect(style('[bn-hook="video"] img').height).toBe("336px");
});
it("默认直播卡分两行放数据，热度和贵宾优先，下播换成点赞和累计观看", async () => {
	const { props } = await sampleCard("live", "streaming");
	const render = async (status: "end" | "streaming") => {
		const { window } = new JSDOM(
			await renderCardWithSkin(
				"live",
				{ ...props, status, heatScore: "512", vipViewers: "0", likes: "912" },
				DEFAULT_CARD_SKIN,
			),
		);
		const counts = window.document.querySelector('[bn-hook="stats"]') as Element;
		return [...counts.children].map((row) => row.textContent?.replace(/\s/g, ""));
	};
	expect(await render("streaming")).toEqual([
		"直播热度：512分区：虚拟主播",
		"贵宾人数：0当前粉丝数：8.9万",
	]);
	expect(await render("end")).toEqual(["点赞：912分区：虚拟主播", "累计观看人数：3.1万"]);
});
it("单人锐评把作者、评分条与得分排成一行，作者色跟着订阅走，点评在评分下方", async () => {
	const { doc, style } = await preview("roastSolo");
	const score = doc.querySelector('[bn-hook="score"]');
	expect(score?.parentElement?.textContent).toContain("32");
	expect(score?.parentElement?.textContent).toContain(
		doc.querySelector('[bn-hook="name"]')?.textContent,
	);
	expect(doc.querySelector('[bn-hook="surface"]')?.getAttribute("style")).toContain(
		"--bn-row-color:#fb7299",
	);
	expect(style('[bn-hook="avatar"]').width).toBe("40px");
	expect(
		doc.querySelector("article")?.lastElementChild?.querySelectorAll('[bn-hook="highlight"]'),
	).toHaveLength(2);
});
it("周报的奖项有图标，无头像时显示首字圆牌；榜单重排后仍使用本人颜色", async () => {
	const { doc } = await preview("roastBoard");
	expect(doc.querySelectorAll('[bn-hook="award"] h3 svg')).toHaveLength(2);
	expect(doc.querySelector('[data-state="diligent"] [bn-hook="initial"]')?.textContent).toBe("示");
	const top = doc.querySelector('[bn-hook="score"]')?.parentElement;
	expect(top?.textContent).toContain("96");
	expect(top?.style.getPropertyValue("--bn-row-color")).toBe("#2ac864");
});

it("作者色仅接收六位十六进制色值，没有头像时首字按完整码点显示", async () => {
	const { props } = await sampleCard("roastSolo");
	const { window } = new JSDOM(
		await renderCardWithSkin(
			"roastSolo",
			{ ...props, creator: { name: "🌊浪花", color: "#abcdef;display:none" } },
			DEFAULT_CARD_SKIN,
		),
	);
	const paper = window.document.querySelector("article");
	expect(paper?.getAttribute("style") ?? "").not.toContain("display:none");
	expect(paper?.querySelector("header span")?.textContent).toBe("🌊");
});
it("词云把主播、直播标题与场次放在页眉，两角保留星花，统计和前三个热词放在画布下方", async () => {
	const html = await renderCardWithSkin(
		"wordcloud",
		{
			creatorName: "晴海",
			liveTitle: "周末",
			dateLabel: "周五",
			duration: "1小时",
			messageCount: 0,
			senderCount: 0,
			topWords: ["钟声", "午后", "春日", "第四"],
		},
		DEFAULT_CARD_SKIN,
	);
	const doc = new JSDOM(html).window.document;
	expect(doc.querySelector("header")?.textContent).toMatch(
		/周末[\s\S]*弹幕词云[\s\S]*1小时 · 周五/,
	);
	expect(doc.querySelectorAll("figure svg")).toHaveLength(2);
	expect(doc.querySelectorAll("canvas#wordCloudCanvas")).toHaveLength(1);
	expect(doc.querySelector("footer")?.textContent).toContain("弹幕 0 条");
	expect(doc.querySelectorAll('footer [bn-hook="word"]')).toHaveLength(3);
	expect((await preview("wordcloud")).style("footer").display).toBe("none");
});

it.each(CARD_PREVIEW_SCENES.change)("变更卡 $id 显示对应字段的前后值", async ({ id, label }) => {
	const { doc, style } = await preview("change", id);
	expect(doc.querySelector('[bn-hook="time"]')?.textContent).toBe("06-01 20:00");
	expect(doc.querySelector('header > [bn-hook="label"]')?.textContent).toBe(label);
	expect(style('[bn-hook="label"]').marginLeft).toBe("auto");
	expect(DEFAULT_CARD_SKIN.cards.change?.width).toBe(DEFAULT_CARD_SKIN.cards.post?.width);
	const image = id === "live-cover" || id === "profile-avatar";
	const labeled = image || id === "profile-bio" || id === "live-title";
	expect([...doc.querySelectorAll(".compare small")].map((item) => item.textContent)).toEqual(
		labeled ? ["修改前", "修改后"] : [],
	);
	const values = doc.querySelectorAll(image ? ".compare img" : ".compare p");
	expect(values).toHaveLength(2);
	const [before, after] = Array.from(values, (v) =>
		image ? v.getAttribute("src") : v.textContent,
	);
	expect(before).toBeTruthy();
	expect(after).toBeTruthy();
	expect(before).not.toEqual(after);
});

it("短文字横排突出新值，长文字保留换行并用两行底色区分前后", async () => {
	const short = await preview("change", "live-area");
	expect(short.style('[bn-hook="after"]').color).toBe("rgb(189, 40, 92)");
	expect(short.doc.querySelector(".compare svg")).not.toBeNull();
	const long = await preview("change", "live-title");
	expect(long.style(".compare").flexDirection).toBe("column");
	expect(long.style('[bn-hook="after"]').whiteSpace).toBe("pre-wrap");
	expect(long.style(".old").backgroundColor).not.toBe(long.style(".new").backgroundColor);
	expect(long.style(".arrow").display).toBe("none");
});

it.each(["profile-avatar", "live-cover"])("%s 仅在有旧图时显示对比箭头", async (scene) => {
	const { doc } = await preview("change", scene);
	expect(doc.querySelector(".old + .arrow + .new img")).not.toBeNull();
	const { props } = await sampleCard("change", scene);
	const html = await renderCardWithSkin(
		"change",
		{ ...props, beforeImage: undefined },
		DEFAULT_CARD_SKIN,
	);
	const single = new JSDOM(html).window.document;
	expect(single.querySelector(".compare .old, .compare .arrow")).toBeNull();
	expect(single.querySelector('[bn-hook="afterImage"]')?.getAttribute("src")).toBe(
		props.afterImage,
	);
});
