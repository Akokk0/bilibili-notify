import type { CSSProperties, ReactNode } from "react";

/**
 * 一句话瞬时提示 —— 「已复制」「已保存」「保存失败」这类,自己不管计时,由调用方
 * 挂上 / 撤下。
 *
 * 与 apps/web 的推送 toast(`toast-shell`)分工:那个是通知中心的富卡片(图标 +
 * 事件名 + 时间 + 正文,从 store 里成摞渲染),这个是页面自己弹的一行字。
 *
 * ── 三条不许改的取值 ──────────────────────────────────────────────────
 *
 * **字色恒走 `text-bn-text-primary`,不写死白字。** 底色是可以被皮肤重绘的,写死的
 * 字色不能 —— 两者一起就是「皮肤刷了底,字消失了」。收编前 Targets 那个正是
 * `bg-bn-success` + 写死的 `text-white`,于是它整个挂不上挂点(挂上必白底白字),皮肤永远
 * 够不着它。
 *
 * **语义走描边,不走实心底。** 同 `ToneChip` 的道理:底恒定,tone 只换 borderColor。
 * 实心语义底一来逼出白字,二来在换肤后与页面其余部分格格不入。底材质直接吃
 * `.bn-glass-strong`(与导览庆祝胶囊同一块玻璃 —— 默认态两者材质一致,不是只在
 * 换肤后才被拉到同一档);描边由玻璃类的 border 出,tone 只盖 borderColor,
 * 所以不再叠 `border-bn-border`(同 `PopoverShell` 玻璃档的取舍)。
 *
 * **钉在底部居中,不在右下角。** 右下角是推送 toast 那一摞的位置(`toast-shell` 的
 * `fixed bottom-4 right-4`)。收编前 Targets 那个也钉在 `bottom-4 right-4`,推送
 * 提示正显示时保存一次目标,两者就直接叠上了。
 */

export type ToastTone = "neutral" | "ok" | "err";

const TONE_BORDER: Record<ToastTone, string | undefined> = {
	neutral: undefined,
	ok: "var(--color-bn-success-border)",
	err: "var(--color-bn-danger-border)",
};

/**
 * 一句话提示该停多久(毫秒)。
 *
 * `Toast` **自己不计时**(挂上撤下由调用方管),于是三个调用方各拍了一个数:2000 /
 * 2000 / 2400。2400 那个没有注释也没有专门的改动记录,就是随手写的。计时留在调用方
 * 是既有决定(生命周期归它管),但「停多久」不该跟着一起分家。
 */
export const TOAST_DURATION_MS = 2000;

export interface ToastProps {
	children: ReactNode;
	/** 语义。只换描边色,底与字色不动。 */
	tone?: ToastTone;
}

export function Toast({ children, tone = "neutral" }: ToastProps) {
	// 层级走 `z-bn-toast-base`(压得住页面内容,让开弹窗与皮肤预览条)。此前它是个
	// `z?: number` prop,一个调用方都没有 —— 那只是给了一个绕过分层表的口子。
	const style: CSSProperties = {};
	const border = TONE_BORDER[tone];
	if (border) style.borderColor = border;
	return (
		<div
			role="status"
			// polite:提示该被念出来,但不该打断读屏器当前在念的东西。
			aria-live="polite"
			data-bn="glass-strong toast"
			style={style}
			className="bn-anim-toast bn-glass-strong fixed bottom-5 left-1/2 z-bn-toast-base -translate-x-1/2 rounded-md px-3 py-1.5 text-bn-sm font-medium text-bn-text-primary shadow-bn-elev"
		>
			{children}
		</div>
	);
}
