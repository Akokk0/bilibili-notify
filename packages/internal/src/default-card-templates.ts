import type { CardSkinCard, CardSkinManifest } from "./schema/card-skin";
import { packageText as t } from "./texts";

/**
 * 出厂皮肤与用户包共用同一套模板语言。构造时展开公用片段，每个卡种可单独复制。
 * 来源标识跟随作者行字号，略微上移以对齐文字的视觉中心，尤其是小字号的会员名牌。
 */
const paper = `
.paper{display:flex;flex-direction:column;gap:12px;min-width:0;padding:14px 16px 12px;color:#19191f;font-size:16px;line-height:1.5;overflow-wrap:anywhere;background:rgba(255,255,255,var(--bn-knob-glass-opacity,.82));backdrop-filter:blur(var(--bn-knob-glass-blur,10px));border-radius:12px;box-shadow:0 4px 14px rgba(24,55,93,.09)}
.paper img{object-fit:cover;max-width:100%}
.paper small{font-size:12px;color:#8a8a94}
.paper h2{font-size:17px;line-height:1.45}
.person{display:flex;align-items:center;gap:10px}
.person>img{width:44px;height:44px;flex:none;border-radius:50%}
.person strong{display:block;line-height:1.4}
.person small{display:block}
.person>div{min-width:0}
.byline{display:flex;align-items:center;gap:5px}
.byline strong{min-width:0}
.source{display:flex;align-items:center;flex:none}
.paper .source img{display:block;width:1.1em;height:1.1em;object-fit:contain;transform:translateY(-.06em)}
.source span{max-width:7em;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px;font-weight:600;color:#61666d}
.meta{display:flex;gap:12px;align-items:center;color:#73737c;font-size:13px}
`;

const sourceMark = `<span class="source" bn-if="source.label">
  <img bn-if="source.icon" src="{source.icon}" alt="{source.label}" bn-hook="source-icon" bn-edit="diameter radius opacity">
  <span bn-else="" bn-hook="source-label" bn-edit="size color weight">{source.label}</span>
</span>`;

const creatorLine = `<div class="byline">${sourceMark}<strong bn-hook="name" bn-edit="size color weight font">{creator.name}</strong></div>`;

function card(width: number, frame: string, content: string, styles: string): CardSkinCard {
	const scoped = (paper + styles)
		.trim()
		.split("\n")
		.filter(Boolean)
		.map((line) => `[data-bn="frame"] ${line.trim()}`)
		.join("");
	return {
		width,
		blocks: [],
		template: `<article class="paper" bn-hook="surface" bn-edit="background radius shadow">\n${content.trim()}\n</article>`,
		css: frame + scoped,
	};
}
function person(subtitle: string, alt: string) {
	return `<header class="person">
  <img src="{creator.avatar}" alt="${alt}" bn-hook="avatar" bn-edit="diameter radius stroke">
  <div>${creatorLine}${subtitle}</div>
</header>`;
}
function live(frame: string) {
	// 每个左栏只放一个指标，按直播状态选择优先值。空字符串收起，数字 0 仍要保留。
	const priority = (first: string, firstText: string, second: string, secondText: string) =>
		`<span bn-if="stats.${first}">${firstText}</span><div bn-else=""><span bn-if="stats.${second}">${secondText}</span></div>`;
	const total = t("image.blocks.live.9", { value0: "{stats.totalViewers}" });
	return card(
		600,
		frame,
		`
<figure class="cover">
  <img src="{live.cover}" alt="${t("image.blocks.live.10")}" bn-hook="cover" bn-edit="radius opacity">
  <b bn-state="live.state" bn-hook="status" bn-edit="color background size radius"><span bn-if="live.isStreaming">${t("image.blocks.live.1")}</span><span bn-if="live.isEnded">${t("image.blocks.live.2")}</span><span bn-if="live.isOffline">${t("image.blocks.live.3")}</span></b>
</figure>
${person('<small bn-if="live.time" bn-hook="time" bn-edit="size color">{live.time}</small>', t("image.blocks.live.4"))}
<h2 bn-if="live.title" bn-hook="title" bn-edit="size color weight font">{live.title}</h2>
<section class="counts" bn-hook="stats" bn-edit="size color weight">
  <div>
    <div>
      <div bn-if="live.isEnded">${priority("likes", t("image.blocks.live.6", { value0: "{stats.likes}" }), "heatScore", t("image.live.lastHeatScore", { value: "{stats.heatScore}" }))}</div>
      <div bn-else="">${priority("heatScore", t("image.live.heatScore", { value: "{stats.heatScore}" }), "currentViewers", t("image.blocks.live.5", { value0: "{stats.currentViewers}" }))}</div>
    </div>
    <span bn-if="live.category">${t("image.blocks.live.7", { value0: "{live.category}" })}</span>
  </div>
  <div>
    <div>
      <div bn-if="live.isEnded">${priority("totalViewers", total, "vipViewers", t("image.live.lastVipViewers", { value: "{stats.vipViewers}" }))}</div>
      <div bn-else="">${priority("vipViewers", t("image.live.vipViewers", { value: "{stats.vipViewers}" }), "totalViewers", total)}</div>
    </div>
    <span bn-if="stats.followers">${t("image.blocks.live.8", { value0: "{stats.followers}" })}</span>
  </div>
</section>
<p class="intro" bn-hook="intro" bn-edit="size color weight"><span bn-if="live.description">{live.description}</span><span bn-else="">${t("image.blocks.live.11")}</span></p>`,
		`
.paper{padding-bottom:10px;gap:10px;color:#18191c;box-shadow:0 4px 16px rgba(0,0,0,.12)}
.cover{position:relative}
.cover img{display:block;width:100%;height:336px;border-radius:8px}
.cover b{display:flex;align-items:center;position:absolute;right:12px;top:12px;padding:1px 10px 0;height:24px;line-height:1;background:#aaa;color:#fff;border-radius:12px;font-size:12px}
.cover [data-state="streaming"]{background:#ff6699}
.person{margin-top:4px}
.person strong{line-height:1}
.person small{margin-top:2px;color:#999}
.paper h2{line-height:1.375}
.counts{display:flex;flex-direction:column;gap:4px;font-size:13px;color:#666;border-top:1px solid rgba(0,0,0,.06);padding-top:10px}
.counts:not(:has(span)){display:none}
.counts>div{display:grid;grid-template-columns:1fr 1fr;gap:12px}
.counts>div:not(:has(span)){display:none}
.counts>div>span{text-align:right}
.intro{margin-top:6px;font-size:13px;color:#999;white-space:pre-wrap}
`,
	);
}
/** 图标是模板本身的一部分，数字仍是可独立排版的文字。 */
function metric(field: string, label: string, path: string, size = 15) {
	return `<span bn-if="${field}"><svg width="${size}" height="${size}" viewBox="0 0 20 20" fill="currentColor"><title>${label} {${field}}</title><path fill-rule="evenodd" d="${path}"></path></svg>{${field}}</span>`;
}

const authorStyles = `.paper{gap:0;color:#18191c;box-shadow:0 4px 16px rgba(0,0,0,.12)}
.person{gap:12px;padding-bottom:12px;margin-bottom:12px;border-bottom:1px solid rgba(0,0,0,.06)}
.person>div{min-width:0}
.person>img{width:52px;height:52px}
.byline{font-size:17px}
.person strong{font-weight:700;line-height:1}
.person .premium{color:#fb7299}
.person small{margin-top:3px;color:#999}
`;

function post(frame: string) {
	const author = `{creator.name}<span bn-if="post.isReposted"><span bn-if="post.label"> {post.label}</span></span>`;
	return card(
		600,
		frame,
		`
<header class="person">
  <img src="{creator.avatar}" alt="${t("image.blocks.post.1")}" bn-hook="avatar" bn-edit="diameter radius stroke">
  <div>
    <div class="byline">
      ${sourceMark}
      <strong class="premium" bn-if="creator.isPremium" bn-hook="name" bn-edit="size color weight font">${author}</strong>
      <strong bn-else="" bn-hook="name" bn-edit="size color weight font">${author}</strong>
    </div>
    <small bn-hook="time" bn-edit="size color"><span bn-if="post.isReposted">{post.time}</span><span bn-else="">{post.time}<span bn-if="post.label"> · {post.label}</span></span></small>
  </div>
</header>
<b class="topic" bn-if="post.topic" bn-hook="topic" bn-edit="color size weight"><svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><title>${t("image.icons.topic")}</title><path d="M6 2 4 14M12 2l-2 12M2 6h12M2 10h12"></path></svg>{post.topic}</b>
<section class="exclusive" bn-if="post.isLocked" bn-hook="exclusive" bn-edit="background color radius">
  <img src="{locked.icon}" alt=""><strong>{locked.title}</strong><small>{locked.hint}</small>
</section>
<h2 bn-if="post.title" bn-hook="title" bn-edit="size color weight font">{post.title}</h2>
<div class="copy" bn-rich="post.text" bn-hook="body" bn-edit="color size font weight"></div>
<small bn-if="post.notice">{post.notice}</small>
<div class="gallery" bn-if="post.hasImages">
  <figure bn-for="post.images" bn-limit="9">
    <img src="{item.src}" alt="" bn-hook="photo" bn-edit="radius stroke">
    <b bn-if="item.animated">${t("image.templates.post-content.1")}</b><b bn-else=""><span bn-if="item.tall">${t("image.templates.post-content.2")}</span></b>
    <strong bn-if="item.remaining">+{item.remaining}</strong>
  </figure>
</div>
<section class="movie" bn-if="post.hasVideo" bn-hook="video" bn-edit="background radius">
  <figure><img src="{video.cover}" alt="" bn-hook="cover" bn-edit="opacity radius"><b bn-if="video.duration">{video.duration}</b></figure>
  <div><h2 bn-hook="video-title" bn-edit="size weight color">{video.title}</h2>
    <small bn-if="video.description">{video.description}</small>
    <div class="meta">
      ${metric("video.views", t("image.icons.view"), "M5 3h10q4 0 4 4v6q0 4-4 4H5q-4 0-4-4V7q0-4 4-4Zm0 1.6q-2.4 0-2.4 2.4v6q0 2.4 2.4 2.4h10q2.4 0 2.4-2.4V7q0-2.4-2.4-2.4ZM8 7l5 3-5 3Z", 14)}
      ${metric("video.danmaku", t("image.icons.danmaku"), "M5 3h10q4 0 4 4v6q0 4-4 4H5q-4 0-4-4V7q0-4 4-4Zm0 1.6q-2.4 0-2.4 2.4v6q0 2.4 2.4 2.4h10q2.4 0 2.4-2.4V7q0-2.4-2.4-2.4ZM5 7.5h2V9H5Zm3 0h6V9H8ZM6 11h2v1.5H6Zm3 0h6v1.5H9Z", 14)}
    </div>
  </div>
</section>
<div class="quote" bn-repost="" bn-hook="quote" bn-edit="background radius"></div>
<small class="eyebrow" bn-if="attachment.eyebrow">{attachment.eyebrow}</small>
<section class="extra" bn-if="post.hasAttachment" bn-state="attachment.kind" bn-hook="attachment" bn-edit="background radius shadow">
  <figure bn-if="attachment.cover"><img src="{attachment.cover}" alt=""><b bn-if="attachment.duration">{attachment.duration}</b></figure>
  <div>
    <strong bn-if="attachment.title" bn-hook="attachment-title" bn-edit="size color weight">{attachment.title}</strong>
    <p bn-for="attachment.lines" bn-hook="attachment-line" bn-edit="size color"><img src="{item.icon}" alt="">{item.text}</p>
    <small bn-if="attachment.subtitle">{attachment.subtitle}</small>
    <div class="goods" bn-if="attachment.goods"><div bn-for="attachment.goods"><img src="{item.cover}" alt="">{item.title}<b>{item.price}</b></div></div>
  </div>
  <span bn-state="attachment.state" bn-if="attachment.button" bn-hook="attachment-button" bn-edit="background color radius size">{attachment.button}</span>
</section>
<footer bn-if="post.hasStats" class="meta" bn-hook="stats" bn-edit="color size weight">
  ${metric("stats.shares", t("internal.card-skin.62"), "M9 3a1.4 1.4 0 0 1 2-1l7.6 7a1.4 1.4 0 0 1 0 2L11 18a1.4 1.4 0 0 1-2-1v-3q-4 0-7 3-1 1-1-1 0-9 8-10Z")}
  ${metric("stats.comments", t("internal.card-skin.63"), "M8 2h4a6.6 6.6 0 0 1 0 13.2L7 19q-1 .6-1-.6v-3.5A6.6 6.6 0 0 1 8 2Z")}
  ${metric("stats.likes", t("internal.card-skin.64"), "M2 8h3v10H2a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1Zm5 0q3-2 4-6c1-2 4 1 2 5h4q2 0 2 2l-2 7q-.5 2-3 2H7Z")}
  ${metric("stats.saves", t("internal.card-skin.saveCount"), "M5 2h10a1 1 0 0 1 1 1v15l-6-3.5L4 18V3a1 1 0 0 1 1-1Z")}
</footer>`,
		`
${authorStyles}.paper figure{position:relative}
.paper figure img{display:block;width:100%}
.paper figure b{position:absolute;bottom:6px;right:6px;padding:2px 6px;color:white;background:#0009;border-radius:4px;font-size:12px}
.paper figure b:empty{display:none}
.paper svg{flex:none}
.paper footer{gap:0;color:#999;padding-top:12px;margin-top:12px;border-top:1px solid rgba(0,0,0,.06)}
.paper footer>span{display:flex;align-items:center;justify-content:center;flex:1;gap:6px}
.topic{display:flex;align-items:center;gap:5px;color:#00aeec;margin-bottom:8px;font-size:13px}
.paper>h2{font-size:18px;line-height:1.6;margin-bottom:8px}
.copy{white-space:pre-wrap;line-height:1.6}
.copy span{color:#00aeec}
.copy [data-part="topic"]{color:#ff6699}
.copy [data-part="truncated"]{color:#999}
.copy img{display:inline;vertical-align:middle;height:17px;width:17px}
.copy [data-part="link-icon"]{width:1em;height:1em;vertical-align:-.15em;margin-right:2px}
.gallery{margin-top:8px;display:grid;grid-template-columns:repeat(3,1fr);gap:8px}
.gallery img{aspect-ratio:1;border-radius:5px}
.gallery:has(figure:nth-child(2):last-child){grid-template-columns:repeat(2,1fr)}
.gallery:has(figure:nth-child(4):last-child){grid-template-columns:repeat(2,1fr)}
.gallery figure:only-child{grid-column:1/-1}
.gallery figure:only-child img{aspect-ratio:auto;max-height:400px;object-position:top;border-radius:8px}
.gallery figure:has(b>span) img{object-position:top}
.gallery figure b{bottom:4px;right:4px;padding:2px 5px;line-height:1;font-size:10px}
.gallery figure:only-child b{bottom:8px;right:8px;padding:4px 8px;font-size:13px}
.gallery strong{position:absolute;inset:0;display:grid;place-items:center;background:#0008;color:white;font-size:28px;border-radius:5px}
.exclusive{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:8px;padding:20px 0;text-align:center;font-size:14px;color:#fb7299}
.exclusive img{width:28px;height:28px}
.movie{margin-top:4px;background:rgba(0,0,0,.04);border-radius:8px;overflow:hidden}
.movie figure img{height:336px}
.movie figure b{bottom:8px;right:8px;line-height:1.4}
.movie>div{padding:12px}
.movie h2{font-size:16px}
.movie small{display:block;margin-top:6px;color:#999}
.movie .meta{font-size:12px;color:#999;margin-top:10px}
.movie .meta:not(:has(span)){display:none}
.movie .meta>span{display:flex;align-items:center;gap:4px}
.eyebrow{margin-top:12px}
.eyebrow+.extra{margin-top:6px}
.extra{margin-top:12px;display:flex;align-items:center;gap:10px;background:rgba(0,0,0,.04);padding:10px;border-radius:8px;font-size:14px}
.extra>figure{width:72px;flex:none}
.extra>figure img{height:72px;border-radius:6px}
.extra[data-state="video"]>figure{width:140px}
.extra[data-state="video"]>figure img{height:80px}
.extra>div{flex:1;min-width:0}
.extra strong{display:block;margin-bottom:4px}
.extra figure+div strong{font-size:13px}
.extra p{font-size:12px;color:#999}
.extra p+p{margin-top:2px}
.extra p img{display:inline;height:1em;margin-right:4px;vertical-align:middle}
.extra>span{padding:6px 12px;background:#fb7299;color:#fff;flex:none;border-radius:6px;font-size:12px;font-weight:700;line-height:1}
.extra [data-state="disabled"]{background:#f5f5f5;color:#999}
.goods{display:grid;grid-template-columns:repeat(3,1fr);gap:8px}
.goods b{display:block;color:#ff6699}
.quote{margin-top:8px;background:rgba(0,0,0,.04);border-radius:8px;border-left:5px solid #00aeec;zoom:.85}
.quote .paper{padding:12px 16px;background:transparent;box-shadow:none;backdrop-filter:none}
`,
	);
}

const hostTag = `<div class="host">
  <img src="{creator.avatar}" alt="" bn-hook="creator-avatar" bn-edit="diameter radius">
  ${sourceMark}
  <span bn-hook="creator-name" bn-edit="size color weight">{creator.name}</span>
</div>`;
const viewerAvatar = () =>
	`<img class="viewer" src="{viewer.avatar}" alt="${t("image.blocks.superchat.1")}" bn-hook="avatar" bn-edit="diameter radius stroke">`;
const viewerName =
	'<strong class="viewer-name" bn-hook="name" bn-edit="size color weight font">{viewer.name}</strong>';
const tier = `
.paper{background:rgba(255,255,255,var(--bn-knob-glass-opacity,.75));border-radius:10px;box-shadow:0 4px 8px 0 rgba(0,0,0,.2)}
.viewer{flex:none;border-radius:50%}
.viewer-name{max-width:100%;background:var(--bn-card-tier-color);color:#fff;border-radius:15px}
.host{display:flex;align-items:center;min-width:0;max-width:100%}
.host .source span{max-width:4em;color:inherit}
.host>img{flex:none;border-radius:50%}
`;
function superchat(frame: string) {
	return card(
		290,
		frame,
		`
<strong class="amount" bn-hook="amount" bn-edit="size color weight">{superchat.amount}</strong>
<div class="duration" bn-if="superchat.duration" bn-hook="duration" bn-edit="background color size radius">
  <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><title>${t("image.icons.duration")}</title><circle cx="8" cy="8" r="7"></circle><path d="M8 4v4l3 2"></path></svg>
  {superchat.duration}
</div>
<hr>
${viewerAvatar()}
${viewerName}
<div class="recipient"><span>SC to</span>${hostTag}</div>
<p bn-if="superchat.text" bn-hook="message" bn-edit="size color font weight background radius">{superchat.text}</p>`,
		tier +
			`
.paper{align-items:center;gap:0;padding:20px 16px;text-align:center}
.amount{width:100%;font-size:36px;font-weight:700;color:transparent;-webkit-background-clip:text;background-clip:text;background-image:linear-gradient(135deg,var(--bn-card-tier-color),var(--bn-card-tier-color-end))}
.duration{display:flex;align-items:center;gap:4px;margin-top:5px;padding:4px 10px;border-radius:12px;background:var(--bn-card-tier-color);color:#fff;font-size:12px;font-weight:700}
.paper hr{width:100%;height:1px;margin:15px 0 12px;border:0;background:linear-gradient(to right,transparent,var(--bn-card-tier-color),transparent)}
.viewer{width:70px;height:70px}
.viewer-name{margin-top:8px;padding:5px 14px;font-size:14px}
.recipient{display:flex;align-items:center;justify-content:center;gap:8px;max-width:100%;font-size:12px;color:#666;margin-top:8px}
.recipient>span{flex:none}
.host{gap:2px}
.host>img{width:18px;height:18px;border:1px solid rgba(0,0,0,.1)}
.paper p{margin-top:12px;padding:10px 12px;max-width:100%;border-radius:8px;background:rgba(255,255,255,.5);color:#333;white-space:pre-wrap;font-size:13px;line-height:1.6}
`,
	);
}
function membership(frame: string) {
	return card(
		430,
		frame,
		`
<section class="member">
  <div class="pair">${viewerAvatar()}<div>${viewerName}${hostTag}</div></div>
  <p bn-if="membership.announcement" bn-hook="announcement" bn-edit="size color weight font">{membership.announcement}</p>
  <p bn-else="" bn-hook="tier" bn-edit="size color weight">{membership.tierName}</p>
</section>
<img class="badge" src="{membership.icon}" alt="" bn-hook="icon" bn-edit="opacity radius">`,
		tier +
			`
.paper{flex-direction:row;align-items:center;min-height:190px;padding:0;gap:0}
.member{display:flex;align-self:stretch;flex:1;flex-direction:column;justify-content:space-between;gap:10px;padding:12px 0 12px 16px;min-width:0}
.pair{display:flex;align-items:center;gap:6px;min-height:90px}
.viewer{width:90px;height:90px}
.pair>div{display:flex;flex-direction:column;align-items:flex-start;gap:7px;min-width:0}
.viewer-name{padding:6px 10px;font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.host{gap:5px;height:25px;border-radius:25px;background:var(--bn-card-tier-color);color:#fff;font-size:10px;font-weight:700}
.host>img{width:25px;height:25px}
.host>span:last-child{padding:0 6px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.host>img~span:last-child{padding-left:0}
.member p{margin-right:16px;font-size:16px;font-weight:700;font-style:italic;white-space:pre-line;color:var(--bn-card-tier-color)}
.paper .badge{width:175px;height:175px;flex:none;object-fit:contain}
`,
	);
}

function period() {
	return t("image.roast.period", { days: "{report.days}" });
}
const report = `
.paper{background:rgba(255,255,255,var(--bn-knob-glass-opacity,.86));color:#18191c;box-shadow:0 4px 16px rgba(0,0,0,.12);gap:0;padding-bottom:14px}
.paper>section{border-top:1px solid rgba(0,0,0,.07);padding-top:12px;margin-top:12px}
.paper h3{font-size:11px;color:#61666d;margin-bottom:8px}
.paper small{color:#61666d}
.score-row{display:flex;align-items:center;gap:8px;font-size:12px}
.score-row+.score-row{margin-top:7px}
.score-row span{flex:none;max-width:46%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:600}
.card-score{height:10px;flex:1;border-radius:10px;background:linear-gradient(to right,var(--bn-row-color,#fb7299) var(--bn-value),rgba(0,0,0,.06) var(--bn-value))}
.score-row b{width:26px;text-align:right;color:#61666d}
.initial{display:grid;place-items:center;border-radius:50%;background:var(--bn-row-color,#fb7299);font-weight:700;color:#fff;flex:none}
.person>div{min-width:0}
.person strong{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;line-height:1.2}
`;
function change(frame: string) {
	const arrow = lineIcon(22, "M4 12h16m-7-7 7 7-7 7");
	return card(
		600,
		frame,
		`
<header class="person">
  <img bn-if="creator.avatar" src="{creator.avatar}" alt="${t("image.blocks.post.1")}" bn-hook="avatar" bn-edit="diameter radius stroke">
  <div>
    ${creatorLine}
    <small bn-hook="time" bn-edit="size color">{change.time}</small>
  </div>
  <span class="kind" bn-hook="label" bn-edit="color background size weight radius">${lineIcon(15, "M14 5l5 5M3 21l5-1L21 7l-4-4L4 16z")}{change.label}</span>
</header>
<section class="compare">
  <div class="value old" bn-if="change.before"><small class="stack" bn-if="change.long">${t("internal.change.before")}</small><p bn-hook="before" bn-edit="size weight color">{change.before}</p></div>
  <div class="value old" bn-if="change.beforeImage"><small>${t("internal.change.before")}</small><img src="{change.beforeImage}" alt="" bn-hook="beforeImage" bn-edit="radius opacity"></div>
  <span bn-if="change.before" class="arrow">${arrow}</span>
  <span bn-if="change.beforeImage" class="arrow">${arrow}</span>
  <div class="value new" bn-if="change.after"><small bn-if="change.long">${t("internal.change.after")}</small><p bn-hook="after" bn-edit="size weight color">{change.after}</p></div>
  <div class="value new" bn-if="change.afterImage"><small>${t("internal.change.after")}</small><img src="{change.afterImage}" alt="" bn-hook="afterImage" bn-edit="radius opacity"></div>
  <span bn-if="change.avatar" class="portrait"></span>
</section>`,
		`
${authorStyles}.person strong{line-height:1.35}
.person small{color:#747983}
.kind{display:flex;align-items:center;gap:5px;flex:none;max-width:48%;margin-left:auto;padding:5px 11px;border-radius:16px;background:#ffe5ef;color:#bd285c;font-size:13px;font-weight:600}
.kind svg{flex:none}
.compare{display:flex;gap:12px;align-items:center;padding:4px 0}
.value{display:flex;flex-direction:column;gap:6px;min-width:0;flex:1;align-items:center}
.value p{white-space:pre-wrap;line-height:1.6;overflow-wrap:anywhere;font-size:17px;text-align:center}
.old{color:#61666d}
.new p{font-weight:600;color:#bd285c}
.arrow{display:flex;flex:none;color:#e34d80}
.value small{flex:none;font-weight:600;color:#61666d}
.new small{color:#bd285c}
.compare:has(img) .arrow{margin-top:24px}
.value img{width:100%;aspect-ratio:16/9;border-radius:8px;object-fit:contain}
.compare:has(.portrait){justify-content:center;gap:32px}
.compare:has(.portrait) .value{flex:0 1 112px}
.compare:has(.portrait) img{width:112px;height:112px;border-radius:50%;object-fit:cover}
.portrait{display:none}
.compare:has(.stack) .arrow{display:none}
.compare:has(.stack){flex-direction:column;align-items:stretch;gap:8px;padding-top:0}
.compare:has(.stack) .value{flex:none;flex-direction:row;align-items:baseline;gap:14px;padding:10px 14px;border-radius:8px;background:#e8ebf3}
.compare:has(.stack) .new{background:#ffedf3}
.compare:has(.stack) p{min-width:0;font-size:16px;text-align:left}
.compare:has(.stack) .new p{color:#18191c}
`,
	);
}

function roastSolo(frame: string) {
	return card(
		430,
		frame,
		`
<header class="person">
  <img bn-if="creator.avatar" src="{creator.avatar}" alt="${t("image.roast.avatar")}" bn-hook="avatar" bn-edit="diameter radius stroke">
  <span bn-else="" class="initial">{creator.initial}</span>
  <div>${creatorLine}<small>${period()}</small></div>
</header>
<section class="verdict" bn-hook="verdict" bn-edit="size color weight">{report.verdict}</section>
<section>
  <h3>${t("image.roast.soloScore")}</h3>
  <div class="score-row"><span>{creator.name}</span><div class="card-score" bn-meter="report.score"></div><b bn-hook="score" bn-edit="size color">{report.score}</b></div>
</section>
<section bn-if="report.highlights">
  <div class="highlight" bn-for="report.highlights" bn-hook="highlight" bn-edit="background color radius"><b>{item.label}</b><span>{item.comment}</span></div>
</section>`,
		report +
			`
.person{gap:14px}
.person>img{width:40px;height:40px}
.initial{width:40px;height:40px;font-size:18px}
.person small{margin-top:4px;font-size:11.5px}
.verdict{font-size:13.5px;line-height:1.65;font-weight:600}
.highlight{display:flex;align-items:flex-start;gap:8px;line-height:1.6;font-size:12px;color:#61666d}
.highlight+.highlight{margin-top:7px}
.highlight b{margin-top:1px;flex:none;max-width:45%;padding:2px 7px;border-radius:5px;color:white;font-size:11px;background:var(--bn-row-color,#fb7299)}
`,
	);
}
function lineIcon(size: number, path: string) {
	return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="${path}"></path></svg>`;
}
function roastBoard(frame: string) {
	return card(
		600,
		frame,
		`
<header><h2 bn-hook="title" bn-edit="size color font weight">${lineIcon(16, "M4 20V13m8 7V8m8 12V3")}${t("image.roast.boardTitle", { creatorNoun: "{report.creatorNoun}" })}</h2><small>${period()}</small>${sourceMark}</header>
<section class="winners">
  <div bn-for="board.awards" bn-state="item.award" bn-hook="award" bn-edit="background radius color">
    <h3 bn-if="item.isPigeon">${lineIcon(14, "M20.24 12.24a6 6 0 0 0-8.49-8.49L5 10.5V19h8.5zM16 8 2 22m9-9h8")}${t("image.roast.pigeon")}</h3>
    <h3 bn-else="">${lineIcon(14, "M6 9H4.5a2.5 2.5 0 0 1 0-5H6m12 5h1.5a2.5 2.5 0 0 0 0-5H18M6 2h12v7a6 6 0 0 1-12 0ZM12 15v6m-4 0h8")}${t("image.roast.diligent", { creatorNoun: "{report.creatorNoun}" })}</h3>
    <div class="person">
      <img bn-if="item.avatar" src="{item.avatar}" alt="" bn-hook="avatar" bn-edit="diameter radius">
      <span bn-else="" class="initial" bn-hook="initial" bn-edit="color background radius">{item.initial}</span>
      <strong>{item.name}</strong>
    </div>
    <p>{item.reason}</p>
  </div>
</section>
<section bn-if="board.rows">
  <h3>${t("image.roast.comments")}</h3>
  <p class="row" bn-for="board.rows"><b>{item.name}</b> <span bn-hook="comment" bn-edit="color size weight">{item.comment}</span></p>
</section>
<section bn-if="board.scores">
  <h3>${t("image.roast.boardScore")}</h3>
  <div class="score-row" bn-for="board.scores"><span>{item.name}</span><div class="card-score" bn-meter="item.score"></div><b bn-hook="score" bn-edit="size color">{item.score}</b></div>
</section>`,
		report +
			`
.paper header{display:flex;align-items:center;justify-content:space-between;gap:8px}
.paper header small{margin-left:auto}
.paper h2{display:flex;align-items:center;gap:7px;line-height:1;font-weight:700}
.paper svg{flex:none}
.winners{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}
.winners>div{min-width:0;border-radius:10px;padding:10px;background:rgba(0,0,0,.035)}
.winners h3{display:flex;align-items:center;gap:5px;color:#2ac864;margin-bottom:7px}
.winners [data-state="pigeon"] h3{color:#f85a54}
.person{margin-bottom:6px;gap:8px;font-size:14px}
.person>img{width:26px;height:26px}
.initial{width:26px;height:26px;font-size:11px}
.winners p{font-size:11.5px;line-height:1.55;color:#61666d}
.row{position:relative;padding-left:13px;font-size:12px;line-height:1.6;color:#61666d}
.row+.row{margin-top:6px}
.row b{color:#18191c}
.row:before{content:"";position:absolute;top:6px;left:0;width:6px;height:6px;border-radius:50%;background:var(--bn-row-color,#fb7299)}
.score-row span{width:120px}
`,
	);
}
function wordcloud(frame: string) {
	const sparkles =
		'<svg viewBox="0 0 70 46"><path fill="#9483ea" d="M18 3Q19 16 31 17Q19 18 18 31Q17 18 5 17Q17 16 18 3"></path><path fill="#ed97bb" d="M42 21Q43 28 50 29Q43 30 42 37Q41 30 34 29Q41 28 42 21"></path><circle cx="58" cy="7" r="3" fill="#88b9ef"></circle></svg>';
	return card(
		720,
		frame,
		`
<header>
  <div class="person">
    <img bn-if="creator.avatar" src="{creator.avatar}" alt="${t("image.blocks.wordcloud.1")}" bn-hook="avatar" bn-edit="diameter radius stroke">
    <div>${creatorLine}<small bn-if="cloud.title">{cloud.title}</small></div>
  </div>
  <div class="session">
    <h2 bn-hook="title" bn-edit="size color weight font">${lineIcon(21, "M7 18H6a4 4 0 0 1-4-4V7a4 4 0 0 1 4-4h12a4 4 0 0 1 4 4v7a4 4 0 0 1-4 4h-6l-5 4zM8 10v1m4-4v7m4-5v3")}<span bn-if="cloud.title">${t("image.image-renderer.9")}</span><span bn-else="">${t("image.blocks.wordcloud.2")}</span></h2>
    <small><span bn-if="cloud.duration">{cloud.duration}<span bn-if="cloud.date"> · </span></span>{cloud.date}</small>
  </div>
</header>
<figure>${sparkles}<div class="map" bn-cloud="" bn-hook="cloud" bn-edit="font background radius"></div>${sparkles}</figure>
<footer>
  <div class="totals" bn-hook="summary" bn-edit="color size weight">
    <span bn-if="cloud.senders">${lineIcon(18, "M2 20a7 6 0 0 1 14 0m0-16a4 4 0 0 1 0 8m2 2a6 6 0 0 1 4 6M13 8a4 4 0 1 1-8 0 4 4 0 1 1 8 0")}${t("image.blocks.wordcloud.senders", { count: "{cloud.senders}" })}</span>
    <span bn-if="cloud.messages">${lineIcon(18, "M6 4h12q4 0 4 4v8q0 4-4 4H6q-4 0-4-4V8q0-4 4-4ZM7 10h5m4 0h1M7 14h1m4 0h5")}${t("image.blocks.wordcloud.messages", { count: "{cloud.messages}" })}</span>
  </div>
  <div class="tags" bn-if="cloud.words"><span>${t("image.blocks.wordcloud.topWords")}</span><b bn-for="cloud.words" bn-limit="3" bn-hook="word" bn-edit="color size background radius">{item.word}</b></div>
</footer>`,
		`
.paper{padding:20px min(4%,24px) 18px;gap:0;box-shadow:0 4px 16px rgba(0,0,0,.12)}
.paper header{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:12px}
.person{flex:1 1 200px;min-width:0;gap:12px}
.person>img{width:48px;height:48px;box-shadow:0 0 0 2px #fff9,0 3px 10px #4b44841a}
.person div{min-width:0}
.byline{font-size:18px}
.person strong{color:#23243f;overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
.person small{font-size:14px;color:#646b84;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;margin-top:3px}
.session{display:flex;flex-direction:column;align-items:flex-end;min-width:0;margin-left:auto;gap:4px}
.session h2{display:flex;align-items:center;gap:7px;font-size:16px;color:#6553cb}
.session small{font-size:13px;text-align:right;color:#646b84}
.session small:empty{display:none}
.paper figure{position:relative;margin:16px 0}
.paper figure>svg{position:absolute;width:min(10%,66px)}
.paper figure>svg:first-child{left:3%;top:7%}
.paper figure>svg:last-child{right:3%;bottom:7%;transform:rotate(180deg)}
.map canvas{width:100%;aspect-ratio:1.64;min-height:280px;max-height:440px;display:block}
.paper footer{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:12px;padding-top:16px;border-top:1px solid #8085ad33;font-size:14px;color:#57617d}
.paper footer:not(:has(span)){display:none}
.totals{display:flex;align-items:center;flex-wrap:wrap;gap:14px}
.totals:not(:has(span)){display:none}
.totals span{display:flex;align-items:center;gap:6px}
.tags{display:flex;align-items:center;flex-wrap:wrap;gap:7px}
.tags b{border-radius:8px;padding:4px 10px;background:#9062ed1c;color:#6244d9}
.tags b:nth-of-type(2){background:#499fec1c;color:#1475bd}
.tags b:nth-of-type(3){background:#ed6c9b1c;color:#c03c71}
`,
	);
}

export function defaultTemplates(frame: string, paid: string): CardSkinManifest["cards"] {
	return {
		get live() {
			return live(frame);
		},
		get post() {
			return post(frame);
		},
		get superchat() {
			return superchat(paid);
		},
		get membership() {
			return membership(paid);
		},
		get change() {
			return change(frame);
		},
		get roastSolo() {
			return roastSolo(frame);
		},
		get roastBoard() {
			return roastBoard(frame);
		},
		get wordcloud() {
			return wordcloud(frame);
		},
	};
}
