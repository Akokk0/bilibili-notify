import { SKIN_CSS_HOOK_MAP as hook, type SkinMode } from "@bilibili-notify/contract";

// 两种引擎不认识对方的伪元素，合并选择器会让整条规则失效。
// 皮肤只提供颜色，控件的原生键盘操作和高对比度模式交给浏览器。
const track =
	"height:5px;border-radius:5px;background:var(--bn-slider-track,var(--color-bn-border))";
const thumb =
	"width:15px;height:15px;box-sizing:border-box;border-radius:50%;border:1px solid var(--color-bn-surface-strong);background:var(--bn-slider-thumb,var(--color-bn-pink))";
const sliderCss = `@media (forced-colors: none) {
${hook.slider}{appearance:none;background:transparent;min-height:16px}
${hook.slider}::-webkit-slider-runnable-track{${track}}
${hook.slider}::-moz-range-track{${track}}
${hook.slider}::-webkit-slider-thumb{appearance:none;margin-top:-5px;${thumb}}
${hook.slider}::-moz-range-thumb{${thumb}}
}`;

// 只为显式设置的属性生成规则，放在皮肤 CSS 前。值由 composeSkinVars 注入，
// 此处只拼接宿主选择器和声明，皮肤包不能传入选择器或伪元素。
export function composeControlCss({ controls, colors, radius }: SkinMode): string {
	const rules: string[] = [];
	const button = `${hook.btn}:not(${hook["btn-icon"]}),${hook["picker-item"]}`;
	if (radius?.button !== undefined)
		rules.push(`:where(${button}){border-radius:var(--bn-radius-button)}`);
	if (radius?.input !== undefined)
		rules.push(`:where(${hook.input}){border-radius:var(--bn-radius-input)}`);
	if (radius?.popup !== undefined)
		rules.push(
			`:where(${hook.modal},${hook.popover},${hook.toast}){border-radius:var(--bn-radius-popup)}`,
		);
	if (colors?.sliderTrack || colors?.sliderThumb) rules.push(sliderCss);
	if (controls) {
		const title = `:where(${hook["panel-title"]},${hook["hero-title"]},${hook["modal-title"]},${hook["header-title"]},${hook["subscription-title"]},${hook["resource-title"]},${hook["list-header"]})`;
		if (controls.titleWeight !== undefined)
			rules.push(`${title}{font-weight:var(--bn-title-weight)}`);
		if (controls.titleSpacing !== undefined)
			rules.push(`${title}{letter-spacing:var(--bn-title-spacing)}`);
		if (controls.descriptionLineHeight !== undefined)
			rules.push(
				`:where(${hook["field-description"]},${hook["resource-description"]}){line-height:var(--bn-description-leading)}`,
			);

		const motion: string[] = [];
		const press = `:where(.bn-press,${hook["picker-item"]})`;
		const popup = `.bn-anim-page-in:where(${hook.modal}),.bn-anim-drawer-in`;
		if (controls.pressScale !== undefined)
			motion.push(`${press}:active:where(:not(:disabled)){transform:scale(var(--bn-press-scale))}`);
		if (controls.pressMs !== undefined)
			motion.push(`${press}{transition-duration:var(--bn-press-duration)}`);
		if (controls.popupMs !== undefined) {
			motion.push(`${popup}{animation-duration:var(--bn-popup-duration)}`);
			motion.push(".bn-anim-popover{transition-duration:var(--bn-popup-duration)}");
		}
		if (controls.easing) {
			motion.push(`${press},.bn-anim-popover{transition-timing-function:var(--bn-control-easing)}`);
			motion.push(`${popup}{animation-timing-function:var(--bn-control-easing)}`);
		}
		if (motion.length)
			rules.push(`@media (prefers-reduced-motion: no-preference){${motion.join("\n")}}`);
	}
	return rules.join("\n");
}
