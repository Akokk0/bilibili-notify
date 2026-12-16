// @vitest-environment jsdom

/**
 * 装完 / 更新完那一刻,说明就该在手边。
 *
 * 这是 AstrBot 那套里唯一真正被用到的一半(它装完自动弹 README、更新完自动弹 CHANGELOG,
 * 读的都是本地文件)。我们不弹模态框 —— 从市场装完紧接着有一段「传送」动画,糊一层遮罩
 * 上去会把收尾打断 —— 改成在那句话后面挂一颗钮,点进详情页。
 *
 * 🔴 **有没有那份文档是服务端拆包时就答好的**(`done.docs`),界面不猜:挂一颗「看看说明」
 * 结果点进去什么都没有,比不挂更糟。
 */

import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { createTestQueryClient } from "../../../__tests__/test-query";
import { i18n } from "../../../i18n";
import { api } from "../../../services/api";
import { ExtensionInstallOutcome } from "../install-outcome";

vi.mock("../../../services/api", () => ({ api: { post: vi.fn() } }));

beforeEach(() => {
	i18n.set({ locale: "zh-CN", voice: "plain" });
	vi.mocked(api.post).mockReset();
});

const BASE = {
	id: "bridge",
	name: "机器人框架桥接",
	version: "0.0.1",
	enabled: false,
	restart: { can: true, how: "container" } as const,
};

function ExtensionDestination() {
	const { pathname, search } = useLocation();
	return <output>{pathname + search}</output>;
}

function show(over: Record<string, unknown>) {
	const qc = createTestQueryClient();
	return render(
		<MemoryRouter initialEntries={["/extensions"]}>
			<QueryClientProvider client={qc}>
				<Routes>
					<Route
						path="/extensions"
						element={<ExtensionInstallOutcome done={{ ...BASE, ...over } as never} />}
					/>
					<Route path="/extensions/:id" element={<ExtensionDestination />} />
				</Routes>
			</QueryClientProvider>
		</MemoryRouter>,
	);
}

/**
 * 盖掉了一份这个进程跑过的(ADR-0012 决策 47):装完那句话换成「新版等着换上」那一块 —— 与
 * 详情页头卡同一块,两个出口并排、代价写明。
 */
describe("装完、新版等着换上", () => {
	it.each([
		[
			"ja",
			true,
			false,
			"ご主人様、インストールはできましたが、まだ無効ですよ。このプロセスには別のコードが読み込まれているので、有効にするだけでは置き換わりません。詳細ページで「BNを再起動」を選ぶか、有効にしてから「この拡張機能だけ再読み込み」を選んでくださいね。",
		],
		[
			"ja",
			false,
			true,
			"ご主人様、インストールが完了して、もう動いていますよ。スイッチは拡張機能のカードにあります。",
		],
		[
			"ja",
			false,
			false,
			"ご主人様、インストールはできましたが、まだ無効ですよ。拡張機能のカードでスイッチをオンにすると動き始めます。",
		],
		[
			"zh-TW",
			true,
			false,
			"主人，已安裝，但還沒啟用喔。此程序先前已載入另一份程式碼，只打開開關也無法替換；請到它的頁面選擇「重新啟動 BN」，或啟用後選擇「只重新載入此拓展」。",
		],
		["zh-TW", false, true, "主人，安裝完成，已經在執行囉，開關在拓展自己的卡片上。"],
		["zh-TW", false, false, "主人，安裝完成，但還沒啟用喔。到拓展的卡片打開開關後才會執行。"],
	] as const)(
		"%s staged=%s enabled=%s 女仆安装结果不代替用户启动或重载",
		(locale, staged, enabled, hint) => {
			const view = show({ name: "Original extension 原文", version: "2.0.0", staged, enabled });
			act(() => i18n.set({ locale, voice: "maid" }));
			expect(view.container.textContent).toContain(hint);
			expect(screen.getByText("Original extension 原文")).toBeTruthy();
			expect(view.container.textContent).toContain("2.0.0");
			expect(screen.queryByRole("button")).toBeNull();
			expect(api.post).not.toHaveBeenCalled();
		},
	);

	afterEach(cleanup);

	it.each(["running", "disabled", "staged-disabled"] as const)(
		"%s install outcome translates without enabling the extension and keeps the correct documentation destination",
		(kind) => {
			show({
				staged: kind === "staged-disabled",
				enabled: kind === "running",
				docs:
					kind === "disabled"
						? { readme: false, changelog: true }
						: { readme: true, changelog: true },
				skippedLocales: ["locales/xx-ZZ.json"],
			});
			for (const [
				locale,
				running,
				disabled,
				stagedDisabled,
				readme,
				changelog,
				changes,
				skipped,
			] of [
				[
					"en",
					"Installed and running. Use the switch on its extension card to enable or disable it.",
					"Installed but disabled. Enable it on its extension card to start it.",
					"Installed but disabled. This process has already loaded another copy of the extension, so enabling it cannot replace the code. Open its page and choose “Restart BN”, or enable it first and choose “Reload only this extension”.",
					"Read instructions",
					"Read changelog",
					"See what changed",
					"These language files are not supported by BN and were not written. The rest of the package was installed.",
				],
				[
					"ja",
					"インストールが完了し、稼働しています。有効・無効は拡張機能のカードのスイッチで切り替えます。",
					"インストール済みですが無効になっています。拡張機能のカードで有効にすると起動します。",
					"インストール済みですが無効になっています。このプロセスではすでに別のコードを読み込んでいるため、有効にしても置き換えられません。拡張機能のページで「BNを再起動」を選ぶか、有効にしてから「この拡張機能だけ再読み込み」を選んでください。",
					"説明を読む",
					"変更履歴を読む",
					"変更内容を見る",
					"これらの言語ファイルはBNが対応していないため、保存されませんでした。パッケージのほかの部分はインストール済みです。",
				],
				[
					"zh-TW",
					"已安裝並執行，可在拓展卡片上切換開關。",
					"已安裝但尚未啟用，請到拓展卡片開啟開關。",
					"已安裝但尚未啟用。此程序先前已載入另一份程式碼，開啟開關也無法替換；請到該拓展頁選擇「重新啟動 BN」，或先啟用再選擇「只重新載入此拓展」。",
					"查看說明",
					"查看更新紀錄",
					"查看變更",
					"這些語言檔案尚不受 BN 支援，因此未寫入；套件其餘部分已正常安裝。",
				],
			] as const) {
				act(() => i18n.set({ locale }));
				expect(
					screen.getByText(
						kind === "running" ? running : kind === "disabled" ? disabled : stagedDisabled,
						{ exact: false },
					),
				).toBeTruthy();
				expect(screen.getByText("机器人框架桥接")).toBeTruthy();
				expect(screen.getByText(skipped)).toBeTruthy();
				expect(screen.getByText("locales/xx-ZZ.json")).toBeTruthy();
				expect(
					screen.getByRole("button", {
						name: kind === "running" ? readme : kind === "disabled" ? changelog : changes,
					}),
				).toBeTruthy();
				expect(screen.queryByRole("button", { name: "重启 BN" })).toBeNull();
				expect(api.post).not.toHaveBeenCalled();
			}
		},
	);

	it("名字打头,说清装好了但换不上;「重启 BN」与「只重载这个拓展」并排", () => {
		show({ staged: true, enabled: true, docs: undefined });
		expect(screen.getByText("机器人框架桥接")).toBeTruthy();
		expect(screen.getByText(/v0\.0\.1 装好了,但这个进程早就认下了它的另一份代码/)).toBeTruthy();
		expect(screen.getByRole("button", { name: "重启 BN" })).toBeTruthy();
		expect(screen.getByRole("button", { name: "只重载这个拓展" })).toBeTruthy();
		// 「装好了,已经在跑」那句不能同时出现 —— 跑的还是旧的。
		expect(screen.queryByText(/已经在跑/)).toBeNull();
	});

	/**
	 * 关着装进去的,而这个进程跑过它别的代码:拨开开关也只会停在「新版等着换上」。现在就得说,
	 * 但**不给两颗钮** —— 它关着,「只重载」按下去等于替主人把开关拨开。
	 */
	it("关着、拨开也换不上 → 说清楚,指去它那一页;这里不给按钮", () => {
		show({ staged: true, enabled: false, docs: undefined });
		expect(screen.getByText("机器人框架桥接")).toBeTruthy();
		expect(screen.getByText(/装好了,还关着/)).toBeTruthy();
		expect(screen.getByText(/拨开开关也换不上/)).toBeTruthy();
		expect(screen.queryByRole("button", { name: "重启 BN" })).toBeNull();
		expect(screen.queryByRole("button", { name: "只重载这个拓展" })).toBeNull();
	});

	it("没等着换上 → 没有这块,也没有「只重载」", () => {
		show({ staged: false, enabled: true, docs: undefined });
		expect(screen.getByText(/已经在跑/)).toBeTruthy();
		expect(screen.queryByRole("button", { name: "只重载这个拓展" })).toBeNull();
		expect(screen.queryByRole("button", { name: "重启 BN" })).toBeNull();
	});
});

describe("装完那句话后面的文档入口", () => {
	afterEach(cleanup);

	it("新装 + 包里有 README → 点「看看说明」在本页打开说明", async () => {
		show({ staged: false, docs: { readme: true, changelog: false } });
		await userEvent.click(screen.getByRole("button", { name: /看看说明/ }));
		expect(await screen.findByText("/extensions/bridge?tab=readme")).toBeTruthy();
	});

	/** 更新完最想知道的是「这次改了啥」—— 那是 CHANGELOG,不是 README。 */
	it("新版等着换上 + 包里有 CHANGELOG → 给的是「看看更新了什么」", () => {
		show({ staged: true, enabled: true, docs: { readme: true, changelog: true } });
		expect(screen.getByRole("button", { name: /看看更新了什么/ })).toBeTruthy();
	});

	/**
	 * 🔴 应用内自更新那几秒里,面板可能比服务端新一版 —— 回应里压根没有 `docs` 这一格。
	 * 少一颗钮是小事,把整块「装好了」炸掉是大事。
	 */
	it("服务端老得没有这一格 → 当没有,别炸掉整块提示", () => {
		show({ staged: false, docs: undefined });
		expect(screen.getByText(/装好了/)).toBeTruthy();
		expect(screen.queryByRole("button")).toBeNull();
	});

	it("重载完成后，点「看看更新了什么」在本页打开拓展的更新日志", async () => {
		vi.mocked(api.post).mockResolvedValue({ ok: true });
		show({ staged: true, enabled: true, docs: { readme: true, changelog: true } });
		await userEvent.click(screen.getByRole("button", { name: "只重载这个拓展" }));
		expect(await screen.findByText(/重载完了/)).toBeTruthy();
		await userEvent.click(screen.getByRole("button", { name: /看看更新了什么/ }));
		expect(await screen.findByText("/extensions/bridge?tab=changelog")).toBeTruthy();
	});

	/** 主次不能颠倒:先看见要做的那件事,再看见可以顺便读的那份。 */
	it("新版等着换上时,两颗钮都排在文档链接前面", () => {
		show({ staged: true, enabled: true, docs: { readme: false, changelog: true } });
		const btn = screen.getByRole("button", { name: "只重载这个拓展" });
		const docs = screen.getByRole("button", { name: /看看更新了什么/ });
		expect(btn.compareDocumentPosition(docs) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
	});

	it("包里两份都没有 → 一颗钮都不挂", () => {
		show({ staged: false, docs: { readme: false, changelog: false } });
		expect(screen.queryByRole("button")).toBeNull();
	});
});
