// @vitest-environment jsdom

/**
 * ModalShell 的标题槽。
 *
 * 收编前全站 11 个弹窗各写各的标题行:字号 14 / 15 / 16px 三种、下边距
 * mb-1 / mb-1.5 / mb-2 / mb-3 四种,而它们本来是同一件东西。壳子既然拥有这张
 * 卡,标题就该由壳子出。间距**不给调用方留口子** —— 那正是当初漂开的原因。
 */

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { ConfirmDialog, ModalShell } from "../dialog";

afterEach(() => {
	vi.useRealTimers();
	cleanup();
});

const shell = (props: Partial<Parameters<typeof ModalShell>[0]> = {}) =>
	render(
		<ModalShell onCancel={() => {}} width={400} {...props}>
			<div data-testid="body">正文</div>
		</ModalShell>,
	);

/** 标题/说明所在的那层包裹 —— 下边距挂在它身上。 */
const header = () => screen.getByRole("dialog").querySelector('[data-bn~="modal-header"]');

describe("ModalShell 的标题槽", () => {
	it("背景磨砂层保持静止，入场动画只作用于弹窗本体", () => {
		shell({ title: "选择目录" });
		const dialog = screen.getByRole("dialog");
		const backdrop = screen.getByRole("button", { name: "关闭弹窗" });
		const backdropClasses = dialog.parentElement?.className.split(/\s+/) ?? [];
		expect(backdropClasses.filter((name) => name.startsWith("bn-anim-"))).toEqual([]);
		expect(backdrop.className.split(/\s+/)).toContain("backdrop-blur-xs");
		expect(backdrop.parentElement).toBe(dialog.parentElement);
		expect(dialog.className.split(/\s+/)).toContain("bn-anim-page-in");
		expect(header()?.textContent).toBe("选择目录");
		expect(dialog.querySelector('[data-bn~="modal-body"]')?.textContent).toBe("正文");
	});
	it("只有标题:15px 粗体正文色,块下 mb-3", () => {
		shell({ title: "新建连接" });
		const t = screen.getByText("新建连接");
		const cls = t.className.split(/\s+/);
		for (const c of ["text-bn-md", "font-bold", "text-bn-text-primary"]) {
			expect([c, cls.includes(c)]).toEqual([c, true]);
		}
		expect(header()?.className).toContain("mb-3");
	});

	it("标题 + 说明:说明贴在标题下,整块下 mb-4", () => {
		shell({ title: "删除皮肤", description: "删除后不可恢复。" });
		const d = screen.getByText("删除后不可恢复。");
		const cls = d.className.split(/\s+/);
		for (const c of ["mt-1.5", "text-bn-base", "leading-relaxed", "text-bn-text-secondary"]) {
			expect([c, cls.includes(c)]).toEqual([c, true]);
		}
		expect(header()?.className).toContain("mb-4");
		expect(header()?.className).not.toContain("mb-3");
	});

	it("只有说明(ConfirmDialog 省标题那条路):不留标题的上边距", () => {
		shell({ description: "确定要移除吗?" });
		expect(screen.getByText("确定要移除吗?").className).not.toContain("mt-1.5");
		expect(header()?.className).toContain("mb-4");
	});

	it("两个都不给:整块不渲染,正文贴着卡片顶", () => {
		shell();
		expect(screen.getByTestId("body").previousElementSibling).toBeNull();
	});

	it("标题收 ReactNode,不只是字符串", () => {
		shell({ title: <span data-testid="rich">把浅色套到深色</span> });
		expect(screen.getByTestId("rich")).toBeTruthy();
	});

	it("bodyClassName 自带 overflow-* 时不再叠加 overflow-y-auto，默认仍保留", () => {
		shell({ bodyClassName: "flex flex-col overflow-hidden" });
		const customClasses = screen.getByRole("dialog").className.split(/\s+/);
		expect(customClasses).toContain("overflow-hidden");
		expect(customClasses).not.toContain("overflow-y-auto");
		cleanup();
		shell();
		const defaultClasses = screen.getByRole("dialog").className.split(/\s+/);
		expect(defaultClasses).toContain("overflow-y-auto");
		expect(defaultClasses).toContain("overscroll-y-contain");
		expect(customClasses).not.toContain("overscroll-y-contain");
	});

	it("挂载时锁定页面滚动并阻止下拉穿透，卸载时恢复原有样式", () => {
		document.body.style.overflow = "clip";
		document.documentElement.style.overscrollBehaviorY = "auto";
		const { unmount } = shell();
		expect(document.body.style.overflow).toBe("hidden");
		expect(document.documentElement.style.overscrollBehaviorY).toBe("none");
		unmount();
		expect(document.body.style.overflow).toBe("clip");
		expect(document.documentElement.style.overscrollBehaviorY).toBe("auto");
		document.body.style.overflow = "";
		document.documentElement.style.overscrollBehaviorY = "";
	});

	it("多层弹窗叠加时按引用计数锁滚动，只关内层不提前解锁", () => {
		document.body.style.overflow = "";
		document.documentElement.style.overscrollBehaviorY = "";
		const outer = shell({ title: "外层" });
		const inner = shell({ title: "内层" });
		expect(document.body.style.overflow).toBe("hidden");
		expect(document.documentElement.style.overscrollBehaviorY).toBe("none");

		inner.unmount();
		expect(document.body.style.overflow).toBe("hidden");
		expect(document.documentElement.style.overscrollBehaviorY).toBe("none");

		outer.unmount();
		expect(document.body.style.overflow).toBe("");
		expect(document.documentElement.style.overscrollBehaviorY).toBe("");
	});

	it("手机端使用贴底动态视口抽屉并限制宽高，桌面端恢复居中定宽卡片", () => {
		shell({ width: 400 });
		const dialog = screen.getByRole("dialog");
		const overlayClasses = dialog.parentElement?.className.split(/\s+/) ?? [];
		for (const cls of [
			"h-dvh",
			"overscroll-contain",
			"items-end",
			"pt-6",
			"sm:items-center",
			"sm:px-4",
			"sm:pb-4",
			"sm:pt-22",
		]) {
			expect([cls, overlayClasses.includes(cls)]).toEqual([cls, true]);
		}
		const dialogClasses = dialog.className.split(/\s+/);
		for (const cls of [
			"max-h-[calc(100dvh-1.5rem)]",
			"sm:max-h-[calc(100dvh-6.5rem)]",
			"w-full",
			"max-w-full",
			"sm:w-[var(--bn-modal-w)]",
			"rounded-t-bn-card",
			"rounded-b-none",
			"sm:rounded-bn-card",
		]) {
			expect([cls, dialogClasses.includes(cls)]).toEqual([cls, true]);
		}
		expect(dialog.style.getPropertyValue("--bn-modal-w")).toBe("400px");
	});
});

/**
 * ConfirmDialog 是这套标题槽的第 12 个调用点,而且是唯一会「只有说明没有标题」
 * 的那个。它自己也曾手写一份 14px 标题 + 说明 + `mt-4` 动作行。
 */
describe("ConfirmDialog 走同一套标题槽", () => {
	it("title/message 分别落到标题与说明上", () => {
		render(
			<ConfirmDialog
				title="丢弃修改"
				message="改动还没保存,确定要离开吗?"
				onConfirm={() => {}}
				onCancel={() => {}}
			/>,
		);
		expect(screen.getByText("丢弃修改").className).toContain("text-bn-md");
		const desc = screen.getByText("改动还没保存,确定要离开吗?");
		expect(desc.className).toContain("text-bn-base");
		expect(desc.className).toContain("text-bn-text-secondary");
		const body = desc.closest('[data-bn~="modal-body"]');
		expect(body?.textContent).toBe("改动还没保存,确定要离开吗?");
		const footer = document.querySelector('[data-bn~="confirm-actions"][data-bn~="modal-footer"]');
		expect(footer?.contains(screen.getByRole("button", { name: "确认" }))).toBe(true);
	});

	it("省掉 title 时只剩说明,动作行不另加上边距", () => {
		render(<ConfirmDialog message="确定?" onConfirm={() => {}} onCancel={() => {}} />);
		const desc = screen.getByText("确定?");
		expect(desc.className).not.toContain("mt-1.5");
		// 说明所在的块自带 mb-4,动作行贴着它,不该再挂 mt-4(那会变成双倍间距)。
		const actions = screen.getByRole("button", { name: "确认" }).parentElement;
		expect(actions?.className).not.toContain("mt-4");
		expect(desc.parentElement?.className).toContain("mb-4");
	});
});

describe("ConfirmDialog 长按确认 (holdMs)", () => {
	it("单击或提前松手不会触发 onConfirm，按住满 1500ms 才触发一次", () => {
		vi.useFakeTimers();
		const onConfirm = vi.fn();
		render(
			<ConfirmDialog
				danger
				holdMs={1500}
				title="覆盖确认"
				message="将删除现有配置"
				confirmLabel="确认覆盖"
				onConfirm={onConfirm}
				onCancel={() => {}}
			/>,
		);

		expect(screen.getByText("按住确认")).toBeTruthy();
		const btn = screen.getByRole("button", { name: "确认覆盖" });
		expect(btn.getAttribute("data-bn")).toBe("btn btn-danger");

		// 单击不触发
		fireEvent.click(btn);
		expect(onConfirm).not.toHaveBeenCalled();

		// 按下后 1000ms 松开不触发，且清除 data-holding
		fireEvent.pointerDown(btn, { pointerType: "mouse", button: 0 });
		expect(btn.getAttribute("data-holding")).toBe("true");
		act(() => {
			vi.advanceTimersByTime(1000);
		});
		fireEvent.pointerUp(btn);
		expect(btn.getAttribute("data-holding")).toBeNull();
		act(() => {
			vi.advanceTimersByTime(1000);
		});
		expect(onConfirm).not.toHaveBeenCalled();

		// 移出 / 取消 / 失焦都会中断长按
		for (const cancelEvent of ["pointerLeave", "pointerCancel", "blur"] as const) {
			fireEvent.pointerDown(btn, { pointerType: "mouse", button: 0 });
			expect(btn.getAttribute("data-holding")).toBe("true");
			act(() => {
				vi.advanceTimersByTime(500);
			});
			fireEvent[cancelEvent](btn);
			expect(btn.getAttribute("data-holding")).toBeNull();
			act(() => {
				vi.advanceTimersByTime(1500);
			});
			expect(onConfirm).not.toHaveBeenCalled();
		}

		// 按住满 1500ms 触发一次
		fireEvent.pointerDown(btn, { pointerType: "mouse", button: 0 });
		expect(btn.getAttribute("data-holding")).toBe("true");
		act(() => {
			vi.advanceTimersByTime(1500);
		});
		expect(onConfirm).toHaveBeenCalledTimes(1);
		expect(btn.getAttribute("data-holding")).toBeNull();
	});

	it("支持 Space 与 Enter 长按确认，忽略重复 keyDown", () => {
		vi.useFakeTimers();
		const onConfirm = vi.fn();
		render(
			<ConfirmDialog
				danger
				holdMs={1500}
				message="将删除现有配置"
				confirmLabel="确认覆盖"
				onConfirm={onConfirm}
				onCancel={() => {}}
			/>,
		);
		const btn = screen.getByRole("button", { name: "确认覆盖" });

		// Space 提前松开取消
		fireEvent.keyDown(btn, { key: " ", repeat: false });
		fireEvent.keyDown(btn, { key: " ", repeat: true });
		expect(btn.getAttribute("data-holding")).toBe("true");
		act(() => {
			vi.advanceTimersByTime(800);
		});
		fireEvent.keyUp(btn, { key: " " });
		expect(btn.getAttribute("data-holding")).toBeNull();
		act(() => {
			vi.advanceTimersByTime(1000);
		});
		expect(onConfirm).not.toHaveBeenCalled();

		// Enter 按住满 1500ms 触发一次
		fireEvent.keyDown(btn, { key: "Enter", repeat: false });
		expect(btn.getAttribute("data-holding")).toBe("true");
		act(() => {
			vi.advanceTimersByTime(1500);
		});
		expect(onConfirm).toHaveBeenCalledTimes(1);
	});

	it("未传 holdMs 时保持原有单击立即确认，不显示长按提示", () => {
		const onConfirm = vi.fn();
		render(
			<ConfirmDialog
				danger
				message="确定删除？"
				confirmLabel="删除"
				onConfirm={onConfirm}
				onCancel={() => {}}
			/>,
		);
		expect(screen.queryByText("按住确认")).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: "删除" }));
		expect(onConfirm).toHaveBeenCalledTimes(1);
	});

	it("长按途中卸载组件会清理定时器，不再触发 onConfirm", () => {
		vi.useFakeTimers();
		const onConfirm = vi.fn();
		const { unmount } = render(
			<ConfirmDialog
				danger
				holdMs={1500}
				message="将删除现有配置"
				confirmLabel="确认覆盖"
				onConfirm={onConfirm}
				onCancel={() => {}}
			/>,
		);
		const btn = screen.getByRole("button", { name: "确认覆盖" });
		fireEvent.pointerDown(btn, { pointerType: "mouse", button: 0 });
		act(() => {
			vi.advanceTimersByTime(700);
		});
		unmount();
		act(() => {
			vi.advanceTimersByTime(1500);
		});
		expect(onConfirm).not.toHaveBeenCalled();
	});
});
