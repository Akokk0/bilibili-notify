import { type CSSProperties, type ReactNode, useEffect, useId, useRef, useState } from "react";
/**
 * ModalShell — overlay + centered card + ESC + click-outside.
 *
 * Renders into a portal at `document.body` so the `fixed` overlay is
 * positioned against the viewport, not whatever ancestor happens to have
 * a `transform` (e.g. page-level `bn-anim-fade-in` holds a transform while
 * its entrance animation runs, which would otherwise make the overlay a
 * child of that page-sized containing block and clip the backdrop to the
 * page width).
 *
 * Body padding is left to the caller so dialogs that need flush headers
 * (e.g. cover gradients) can opt out.
 */
import { createPortal } from "react-dom";
import { Btn } from "./atoms";
import { useUiText } from "./texts";

/**
 * 弹窗本体的皮肤挂点值,以及按它取元素的 selector。
 *
 * 它不只是皮肤钩子 —— 站里有别的东西靠「这块在不在弹窗里」做行为判断(导览的
 * 聚光灯:目标全在弹窗里就整个让位,弹窗内的按下不算退散)。那些判断原先是把
 * 字符串手抄过去的,改个挂点名不会有任何编译错误,只会让行为在真机上悄悄变样。
 */
export const MODAL_HOOK = "modal";
export const MODAL_SELECTOR = `[data-bn="${MODAL_HOOK}"]`;

let openModalCount = 0;
let savedBodyOverflow: string | null = null;
let savedRootOverscrollY: string | null = null;

function acquireScrollLock(): () => void {
	if (typeof document === "undefined") return () => {};
	if (openModalCount === 0) {
		savedBodyOverflow = document.body.style.overflow;
		savedRootOverscrollY = document.documentElement.style.overscrollBehaviorY;
		document.body.style.overflow = "hidden";
		document.documentElement.style.overscrollBehaviorY = "none";
	}
	openModalCount += 1;
	let released = false;
	return () => {
		if (released) return;
		released = true;
		openModalCount = Math.max(0, openModalCount - 1);
		if (openModalCount === 0) {
			document.body.style.overflow = savedBodyOverflow ?? "";
			document.documentElement.style.overscrollBehaviorY = savedRootOverscrollY ?? "";
			savedBodyOverflow = null;
			savedRootOverscrollY = null;
		}
	};
}

export interface ModalShellProps {
	children: ReactNode;
	onCancel: () => void;
	width: number;
	/**
	 * 弹窗标题。**间距与字号一律由壳子出,不给调用方留口子** —— 全站 11 个弹窗
	 * 各写各的标题行,漂成 14 / 15 / 16px 三种字号、mb-1 / 1.5 / 2 / 3 四种下边距,
	 * 而它们本来是同一件东西。要自绘表头(如 SubscriptionDialog 的封面渐变)就不传 title,
	 * 连同 `bodyClassName=""` 一起走完全自定义那条路。
	 */
	title?: ReactNode;
	/** 标题下那行说明。可以单独给(ConfirmDialog 省标题时就只有它)。 */
	description?: ReactNode;
	/** Body className override; defaults to `"p-6"`. Pass `""` to opt out. */
	bodyClassName?: string;
	/** Supply the body and actions directly, e.g. a scrollable section between two fixed rows. */
	customSections?: boolean;
}

export function ModalShell({
	children,
	onCancel,
	width,
	title,
	description,
	bodyClassName = "p-6",
	customSections = false,
}: ModalShellProps) {
	const tx = useUiText();
	const overflowCls = /\boverflow(?:-[xy])?-\S+/.test(bodyClassName)
		? ""
		: "overflow-y-auto overscroll-y-contain";

	useEffect(() => acquireScrollLock(), []);

	useEffect(() => {
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape") onCancel();
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [onCancel]);
	if (typeof document === "undefined") return null;
	return createPortal(
		<div
			className="fixed inset-0 z-bn-modal flex h-dvh items-end justify-center overscroll-contain pt-6 sm:items-center sm:px-4 sm:pb-4 sm:pt-22"
			role="presentation"
		>
			<button
				type="button"
				aria-label={tx("ui.dialog.1")}
				onClick={onCancel}
				// 独立背景层不包裹卡片，目录内容的尺寸变化不牵动磨砂层。
				className="absolute inset-0 cursor-default border-0 bg-bn-overlay backdrop-blur-xs"
			/>
			<div
				role="dialog"
				aria-modal="true"
				data-bn={MODAL_HOOK}
				// 这个元素就是 `modal` 挂点本身。曾经有个 `bodyStyle` prop 往这儿灌
				// inline style,唯一的调用方(SubscriptionDialog)传的还全是编译期常量 —— 而
				// inline 压过一切 author 样式,等于皮肤给弹窗写的 max-height / overflow
				// 永远失效。改成让调用方走 bodyClassName,这里只留必需的 width(运行时值)。
				// 磨砂遮罩保持静止；只移动卡片，避免透明度动画使背景采样层反复切换。
				className={`bn-anim-page-in relative max-h-[calc(100dvh-1.5rem)] w-full max-w-full ${overflowCls} rounded-t-bn-card rounded-b-none bg-bn-surface-strong text-bn-text-primary shadow-bn-elev sm:max-h-[calc(100dvh-6.5rem)] sm:w-[var(--bn-modal-w)] sm:rounded-bn-card ${bodyClassName}`}
				style={{ "--bn-modal-w": `${width}px` } as CSSProperties}
			>
				{title || description ? (
					// 有说明时整块留 mb-4、标题与说明之间只留 mt-1.5:说明是标题的下半句,
					// 该贴着它,而不是与下面的正文等距。
					<div data-bn="modal-header" className={description ? "mb-4" : "mb-3"}>
						{title ? (
							<div data-bn="modal-title" className="text-bn-md font-bold text-bn-text-primary">
								{title}
							</div>
						) : null}
						{description ? (
							<div
								data-bn={customSections ? "modal-body" : undefined}
								className={`text-bn-base leading-relaxed text-bn-text-secondary ${title ? "mt-1.5" : ""}`}
							>
								{description}
							</div>
						) : null}
					</div>
				) : null}
				{customSections ? children : <div data-bn="modal-body">{children}</div>}
				<div aria-hidden="true" className="h-[env(safe-area-inset-bottom)] shrink-0 sm:hidden" />
			</div>
		</div>,
		document.body,
	);
}

export interface ConfirmDialogProps {
	/** 标题行(粗体)。省略则只显示 message。 */
	title?: string;
	message: ReactNode;
	/** 确认按钮文案,默认「确认」。 */
	confirmLabel?: string;
	/** 取消按钮文案,默认「取消」。 */
	cancelLabel?: string;
	/** confirm 按钮用 danger 红色样式 —— 销毁性操作(如丢弃修改)。 */
	danger?: boolean;
	/** 传入正数毫秒时要求按住满时长才触发 onConfirm（线性扫过填充 + 长按提示），供不可逆破坏性操作使用。 */
	holdMs?: number;
	onConfirm: () => void;
	onCancel: () => void;
}

function HoldConfirmButton({
	label,
	danger,
	holdMs,
	hintId,
	onConfirm,
}: {
	label: string;
	danger: boolean;
	holdMs: number;
	hintId: string;
	onConfirm: () => void;
}) {
	const [holding, setHolding] = useState(false);
	const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const firedRef = useRef(false);
	const onConfirmRef = useRef(onConfirm);
	onConfirmRef.current = onConfirm;

	const cancelHold = () => {
		if (timerRef.current !== null) {
			clearTimeout(timerRef.current);
			timerRef.current = null;
		}
		setHolding(false);
	};

	const startHold = () => {
		if (timerRef.current !== null) return;
		firedRef.current = false;
		setHolding(true);
		timerRef.current = setTimeout(() => {
			timerRef.current = null;
			setHolding(false);
			if (!firedRef.current) {
				firedRef.current = true;
				onConfirmRef.current();
			}
		}, holdMs);
	};

	useEffect(
		() => () => {
			if (timerRef.current !== null) {
				clearTimeout(timerRef.current);
				timerRef.current = null;
			}
		},
		[],
	);

	return (
		<button
			type="button"
			aria-describedby={hintId}
			data-bn={danger ? "btn btn-danger" : "btn"}
			data-holding={holding ? "true" : undefined}
			style={{ "--bn-hold-ms": `${holdMs}ms` } as CSSProperties}
			className={`bn-press bn-hold-btn relative inline-flex h-[26px] select-none touch-none items-center justify-center overflow-hidden whitespace-nowrap rounded-md border px-2.5 text-bn-sm font-bold transition ${
				danger
					? "border-bn-danger-border bg-transparent text-bn-danger-text hover:bg-bn-danger-soft"
					: "border-bn-pink bg-transparent text-bn-pink hover:bg-bn-pink/10"
			}`}
			onPointerDown={(e) => {
				if (e.pointerType === "mouse" && e.button !== 0) return;
				startHold();
			}}
			onPointerUp={cancelHold}
			onPointerLeave={cancelHold}
			onPointerCancel={cancelHold}
			onBlur={cancelHold}
			onContextMenu={(e) => e.preventDefault()}
			onKeyDown={(e) => {
				if (e.key === " " || e.key === "Enter") {
					e.preventDefault();
					if (!e.repeat) startHold();
				}
			}}
			onKeyUp={(e) => {
				if (e.key === " " || e.key === "Enter") cancelHold();
			}}
		>
			<span>{label}</span>
			<span
				aria-hidden="true"
				data-label={label}
				className={`bn-hold-fill pointer-events-none absolute inset-0 inline-flex items-center justify-center ${
					danger ? "bg-bn-danger text-bn-on-solid" : "bg-bn-pink text-bn-on-solid"
				}`}
			/>
		</button>
	);
}

/**
 * ConfirmDialog — ModalShell 之上的轻量「确认 / 取消」对话框,替代浏览器原生
 * `window.confirm`,与应用 UI 风格一致。ESC / 点击遮罩 = onCancel。
 */
export function ConfirmDialog({
	title,
	message,
	confirmLabel,
	cancelLabel,
	danger = false,
	holdMs,
	onConfirm,
	onCancel,
}: ConfirmDialogProps) {
	const tx = useUiText();
	const hintId = useId();
	confirmLabel ??= tx("ui.dialog.2");
	cancelLabel ??= tx("ui.dialog.3");
	const isHold = typeof holdMs === "number" && holdMs > 0;

	return (
		<ModalShell
			onCancel={onCancel}
			width={340}
			bodyClassName="p-5"
			customSections
			title={title}
			description={message}
		>
			<div data-bn="confirm-actions modal-footer" className="flex justify-end gap-2">
				<Btn variant="outline" size="sm" onClick={onCancel}>
					{cancelLabel}
				</Btn>
				{isHold ? (
					<HoldConfirmButton
						label={confirmLabel}
						danger={danger}
						holdMs={holdMs}
						hintId={hintId}
						onConfirm={onConfirm}
					/>
				) : (
					<Btn variant={danger ? "danger" : "primary"} size="sm" onClick={onConfirm}>
						{confirmLabel}
					</Btn>
				)}
			</div>
			{isHold ? (
				<div id={hintId} className="mt-2 text-right text-bn-xs text-bn-text-tertiary">
					{tx("ui.dialog.holdHint")}
				</div>
			) : null}
		</ModalShell>
	);
}
