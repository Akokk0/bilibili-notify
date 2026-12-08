// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { CollapseBlock } from "../glass-box";

afterEach(cleanup);

describe("CollapseBlock", () => {
	it("lazy-mounts on open and unmounts after collapse transition ends", () => {
		const { container, rerender } = render(
			<CollapseBlock label="词云开关" enabled={false} onToggle={() => {}}>
				<div>子表单内容</div>
			</CollapseBlock>,
		);

		const box = container.firstElementChild as HTMLElement;
		expect(box.className).toContain("bn-collapse-box");
		expect(screen.queryByText("子表单内容")).toBeNull();

		rerender(
			<CollapseBlock label="词云开关" enabled={true} onToggle={() => {}}>
				<div>子表单内容</div>
			</CollapseBlock>,
		);
		const panel = container.querySelector(".bn-collapse-panel") as HTMLElement | null;
		expect(panel).toBeTruthy();
		if (!panel) return;
		expect(panel.getAttribute("data-open")).toBe("true");
		expect(panel.getAttribute("aria-hidden")).toBe("false");
		expect(panel.hasAttribute("inert")).toBe(false);
		expect(screen.getByText("子表单内容")).toBeTruthy();

		rerender(
			<CollapseBlock label="词云开关" enabled={false} onToggle={() => {}}>
				<div>子表单内容</div>
			</CollapseBlock>,
		);
		expect(panel.getAttribute("data-open")).toBe("false");
		expect(panel.getAttribute("aria-hidden")).toBe("true");
		expect(panel.hasAttribute("inert")).toBe(true);

		const ev = new Event("transitionend", { bubbles: true });
		Object.defineProperty(ev, "propertyName", { value: "grid-template-rows" });
		fireEvent(panel, ev);
		expect(screen.queryByText("子表单内容")).toBeNull();
	});
});
