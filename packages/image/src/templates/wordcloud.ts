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
	top: ["#5b4cdb", "#0d74ce", "#e5484d"],
	mid: ["#3e63dd", "#12a594", "#d6409f", "#7c66dc"],
	tail: ["#6f6e77", "#64748b", "#7e868c", "#8b8d98"],
};

const DARK_PALETTE = {
	top: ["#a599ff", "#5eb1ef", "#ff8b94"],
	mid: ["#849dff", "#53d6c4", "#f08ec5", "#b197fc"],
	tail: ["#9ba1a6", "#94a3b8", "#a1a1aa", "#8e949f"],
};

/**
 * 词云画布的**零依赖内联脚本**—— 确定性阿基米德螺旋 + Canvas 精确包围盒碰撞布局。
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
				const maxW = sorted[0][1];
				const minW = sorted[sorted.length - 1][1];
				const denom = Math.log1p(Math.max(1, maxW - minW));
				const areaScale = Math.min(1, Math.max(0.55, Math.sqrt((cssWidth * cssHeight * 0.34) / sorted.length) / 24));
				const minFont = 13;
				const maxFont = 56;

				const placed = [];
				const pad = 4;
				const cx = cssWidth / 2;
				const cy = cssHeight / 2;
				const aspect = cssWidth / cssHeight;

				function overlaps(box) {
					for (let i = 0; i < placed.length; i += 1) {
						const p = placed[i];
						if (box.x1 < p.x2 && box.x2 > p.x1 && box.y1 < p.y2 && box.y2 > p.y1) {
							return true;
						}
					}
					return false;
				}

				function tryPlace(text, fontSize, fontWeight, color, vertical) {
					ctx.font = fontWeight + ' ' + fontSize + 'px ' + fontFamily;
					const textW = Math.ceil(ctx.measureText(text).width);
					const boxW = (vertical ? fontSize * 1.15 : textW) + pad * 2;
					const boxH = (vertical ? textW : fontSize * 1.15) + pad * 2;

					const maxSteps = 520;
					for (let step = 0; step < maxSteps; step += 1) {
						const angle = step * 0.38;
						const radius = 2.6 * angle;
						const px = cx + Math.cos(angle) * radius * aspect;
						const py = cy + Math.sin(angle) * radius;
						const x1 = px - boxW / 2;
						const y1 = py - boxH / 2;
						const x2 = px + boxW / 2;
						const y2 = py + boxH / 2;
						if (x1 < 4 || y1 < 4 || x2 > cssWidth - 4 || y2 > cssHeight - 4) continue;
						const box = { x1, y1, x2, y2 };
						if (overlaps(box)) continue;

						placed.push(box);
						ctx.save();
						ctx.translate(px, py);
						if (vertical) ctx.rotate(-Math.PI / 2);
						ctx.fillStyle = color;
						ctx.textAlign = 'center';
						ctx.textBaseline = 'middle';
						ctx.fillText(text, 0, 0);
						ctx.restore();
						return true;
					}
					return false;
				}

				for (let idx = 0; idx < sorted.length; idx += 1) {
					const text = sorted[idx][0];
					const weight = sorted[idx][1];
					const norm = maxW === minW ? 0.65 : Math.log1p(weight - minW) / denom;
					const fontSize = Math.round(minFont + (maxFont - minFont) * norm * areaScale);
					const tier = idx < 3 ? 'top' : idx < Math.max(8, Math.floor(sorted.length * 0.35)) ? 'mid' : 'tail';
					const pool = palette[tier];
					const color = pool[idx % pool.length];
					const fontWeight = tier === 'top' ? 700 : tier === 'mid' ? 600 : 500;
					const vertical = idx >= 5 && idx % 7 === 0 && text.length <= 4;

					if (!tryPlace(text, fontSize, fontWeight, color, vertical) && fontSize > minFont) {
						tryPlace(text, Math.max(minFont, Math.round(fontSize * 0.78)), fontWeight, color, false);
					}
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
