/**
 * JSON 嵌入内联 `<script>` 的安全序列化。`JSON.stringify` **不**转义
 * `</script>` / `<!--` / U+2028 / U+2029 —— 弹幕词(`words`,完全攻击者可控)
 * 含 `</script>` 即脚本块 breakout,在 puppeteer 页内注入任意标签/脚本。
 * 中和 `<` 及行分隔符后产物仍是合法 JSON / JS 表达式。
 */
export function safeJsonForScript(value: unknown): string {
	return JSON.stringify(value)
		.replace(/</g, "\\u003c")
		.replace(/[\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

const LIGHT_PALETTE = {
	top: ["#6244d9", "#1475bd", "#d84d80"],
	mid: ["#334b86", "#158794", "#9860b4", "#4c6acb", "#36798d"],
	tail: ["#65769b", "#7873ad", "#4a849d", "#576590", "#97739d", "#5176ac"],
};

const DARK_PALETTE = {
	top: ["#bdadff", "#76c6ff", "#ff95b8"],
	mid: ["#9baeff", "#66d6d6", "#d2a3ff", "#82aaff", "#ffabce"],
	tail: ["#93abce", "#b2a6e8", "#87bfcf", "#a7b5de", "#c8a4c8", "#95b9ec"],
};

/**
 * 词云画布的**零依赖内联脚本**—— 确定性阿基米德螺旋 + Canvas 精确包围盒碰撞布局。
 *
 * 字号先按本场峰值归一化，再按整场热度分配增量，同频词初始字号相同。
 * 由中心沿椭圆螺旋近似等距取点，词框的四角均须落在椭圆内。
 * 竖排只用于短汉字词，逐字正立绘制。拉丁字母与数字始终横排。
 *
 * 彻底移除 `wordcloud2.min.js` 与外置 `static/render.js`,无需运行时读盘,dev 与
 * 自包含 server bundle 完全一致。字体直接继承卡片皮肤设置的 `fontFamily`,色板
 * 根据当前皮肤文字亮度自动适配深浅主题。
 */
export function wordCloudInitScript(words: Array<[string, number]>): string {
	return `
		<script>
			(async function renderZeroDepWordCloud() {
				const canvas = document.getElementById('wordCloudCanvas');
				window.wordcloudDone = false;
				if (!canvas) {
					window.wordcloudDone = true;
					return;
				}
				const ctx = canvas.getContext('2d');
				const style = getComputedStyle(canvas);
				const cssWidth = Math.max(1, parseInt(style.width, 10) || 640);
				const cssHeight = Math.max(1, parseInt(style.height, 10) || 400);
				const ratio = window.devicePixelRatio || 1;
				canvas.width = cssWidth * ratio;
				canvas.height = cssHeight * ratio;
				ctx.scale(ratio, ratio);

				const rawWords = ${safeJsonForScript(words)};
				const sorted = rawWords
					.filter((item) => Array.isArray(item) && typeof item[0] === 'string' && item[0].trim() !== '' && typeof item[1] === 'number' && item[1] > 0)
					.slice()
					.sort((a, b) => b[1] - a[1]);

				if (sorted.length === 0) {
					window.wordcloudDone = true;
					return;
				}

				try {
					await document.fonts?.ready;
				} catch {
					// Continue with the available fonts if readiness fails.
				}

				const cardRoot = canvas.closest('[data-bn="frame"]') || canvas.closest('.bn-card') || document.body;
				const inkSource = (cardRoot && cardRoot.querySelector('[style*="--bn-ink"]')) || document.body;
				const inkColor = getComputedStyle(inkSource).color || 'rgb(24, 25, 28)';
				const rgbMatch = inkColor.match(/\\d+/g);
				const inkLuminance = rgbMatch && rgbMatch.length >= 3
					? (0.299 * Number(rgbMatch[0]) + 0.587 * Number(rgbMatch[1]) + 0.114 * Number(rgbMatch[2])) / 255
					: 0.1;
				const palette = inkLuminance > 0.55
					? ${safeJsonForScript(DARK_PALETTE)}
					: ${safeJsonForScript(LIGHT_PALETTE)};

				const fontFamily = getComputedStyle(canvas).fontFamily || getComputedStyle(cardRoot).fontFamily || 'sans-serif';
				const setting = key => style.getPropertyValue?.('--bn-cloud-' + key)?.trim() || '';
 const box = setting('shape') === 'rect';
 for (const tier of ['top', 'mid', 'tail']) {
  const colors = setting(tier).split(/\\s+/).filter(c => /^#(?:[a-f0-9]{3}|[a-f0-9]{6})$/i.test(c));
  if (colors.length) palette[tier] = colors;
 }
 const cx = cssWidth / 2;
				const cy = cssHeight / 2;
				const minFont = Math.max(14, Math.min(26, Math.sqrt(cssWidth * cssHeight / sorted.length) * 0.285));
				const maxFont = Math.max(minFont, Math.min(82, cssWidth * 0.13, cssHeight * 0.23));
				const strengths = sorted.map(([, count]) => Math.log2(1 + count / sorted[0][1]));
				const total = strengths.reduce((sum, value) => sum + value, 0);
				const range = Math.min(maxFont - minFont, Math.sqrt(cssWidth * cssHeight) / total);

				const points = [];
				for (let angle = 0; angle < cy * 1.6; angle += 5 / (1 + angle * 0.65)) {
					const radius = angle * 0.65;
					points.push([Math.cos(angle) * radius * cx / cy, Math.sin(angle) * radius]);
				}

				const placed = [];
				const { abs } = Math;
				ctx.textAlign = 'center';
				ctx.textBaseline = 'middle';
				function tryPlace(text, size, weight, color, vertical) {
					ctx.font = weight + ' ' + size + 'px ' + fontFamily;
					let width = ctx.measureText(text).width;
					const limit = cssWidth * 0.82;
					if (!vertical && width > limit) {
						size = Math.max(1, Math.floor(size * limit / width));
						ctx.font = weight + ' ' + size + 'px ' + fontFamily;
						width = ctx.measureText(text).width;
					}

					const lines = vertical ? Array.from(text) : [text];
					const lineHeight = size * 1.05;
					const pad = Math.max(2.5, size * 0.095);
					const halfW = (vertical ? Math.max(...lines.map(c => ctx.measureText(c).width)) : width) / 2 + pad;
					const halfH = lines.length * lineHeight / 2 + pad;
					for (const [x, y] of points) {
						const dx = (abs(x) + halfW) / cx, dy = (abs(y) + halfH) / cy;
 if (box ? Math.max(dx, dy) > 1 : dx ** 2 + dy ** 2 > 1) continue;
						if (placed.some(p => abs(x - p.x) < halfW + p.halfW && abs(y - p.y) < halfH + p.halfH)) continue;

						placed.push({x, y, halfW, halfH});
						ctx.save();
						ctx.translate(cx + x, cy + y);
						ctx.fillStyle = color;
						lines.forEach((line, i) => ctx.fillText(line, 0, (i - (lines.length - 1) / 2) * lineHeight));
						ctx.restore();
						return true;
					}
					return false;
				}

				for (const [idx, [text]] of sorted.entries()) {
					const size = Math.round(minFont + range * strengths[idx]);
					const tier = idx < 3 ? 'top' : idx < Math.max(8, sorted.length * 0.25) ? 'mid' : 'tail';
					const pool = palette[tier];
					const color = pool[idx % pool.length];
					const weight = tier === 'top' ? 800 : tier === 'mid' ? 600 : 500;
					const vertical = idx >= 5 && idx % 7 === 0 && /^\\p{Script=Han}{2,3}$/u.test(text);
					if (tryPlace(text, size, weight, color, vertical)) continue;
					const smaller = Math.max(14, Math.round(size * 0.75));
					if (smaller > 14 && tryPlace(text, smaller, weight, color, false)) continue;
					if (size > 14 || vertical) tryPlace(text, 14, weight, color, false);
				}

				window.wordcloudDone = true;
			})();
		</script>
	`;
}

/** 词云的脚本必须塞在这之前。出图与测试共用同一个落点。 */
export function injectWordCloudScript(html: string, script: string): string {
	return html.replace("</body>", `${script}</body>`);
}
