// @vitest-environment jsdom
/**
 * 聊天页的**面孔**:模式(日常聊天 / 皮肤工坊)与人格开关。
 *
 * 主人拍板改成**开局锁定**:面孔在会话诞生那一刻定死,整场不再改。落到界面上是
 * 三件事 —— 聊天框里不再有模式 picker、模式由侧栏或皮肤创作入口决定、人格那一档
 * 只在还没开口的空态里选一次。
 *
 * 为什么锁死而不是随手切:做皮肤那把**写工具**只在皮肤工坊里存在,日常聊天那个
 * 窗口(上下文里混着 B 站动态正文、图片里的字这些外部可控文本)保持只读。让每条
 * 消息决定模式,等于把开那道口子的钥匙交给每一条消息。服务端那一侧的同款契约在
 * apps/server/src/routes/__tests__/ai-chat-skin-tool.test.ts。
 */

import type { AccountView } from "@bilibili-notify/contract";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { createTestQueryClient } from "../../../__tests__/test-query";
import { i18n } from "../../../i18n";
import Library from "../../../pages/Library";

const H = vi.hoisted(() => ({
	/** 最后一次发送带的 flags。 */
	lastFlags: null as Record<string, unknown> | null,
	accounts: [] as AccountView[],
	/** 最后一次建会话时定下的面孔。 */
	lastInit: undefined as Record<string, unknown> | undefined,
	/** 当前会话读回来的样子 —— 用例按需改它来摆出「这是一场工坊会话」。 */
	conv: { mode: "chat", persona: true, messages: [] } as Record<string, unknown>,
}));

vi.mock("../../../services/aiChat", async (orig) => {
	const actual = (await orig()) as Record<string, unknown>;
	const AT = "2026-08-19T00:00:00.000Z";
	const msg = (role: string, content: string) => ({ id: `${role}1`, role, content, ts: AT });
	return {
		...actual,
		listConversations: vi.fn(async () => ({ conversations: [] })),
		getConversation: vi.fn(async (id: string) => ({
			id,
			title: "t",
			createdAt: AT,
			updatedAt: AT,
			messageCount: 0,
			...H.conv,
		})),
		createConversation: vi.fn(async (init?: Record<string, unknown>) => {
			H.lastInit = init;
			return {
				id: "c1",
				title: "新对话",
				createdAt: AT,
				updatedAt: AT,
				messageCount: 0,
				messages: [],
				mode: init?.mode ?? "chat",
				persona: init?.persona ?? true,
				skinTarget: init?.skinTarget ?? "dashboard",
			};
		}),
		retitleConversation: vi.fn(async (id: string) => ({
			id,
			title: "做皮肤",
			createdAt: AT,
			updatedAt: AT,
			messageCount: 2,
		})),
		sendChatMessage: vi.fn(
			async (
				_id: string,
				message: string,
				h: { onDelta: (t: string) => void },
				_images?: readonly string[],
				flags?: Record<string, unknown>,
			) => {
				H.lastFlags = flags ?? null;
				h.onDelta("好的");
				return {
					user: msg("user", message),
					reply: msg("assistant", "好的"),
					conversation: {
						id: "c1",
						title: message,
						createdAt: AT,
						updatedAt: AT,
						messageCount: 2,
					},
				};
			},
		),
	};
});

vi.mock("../../../services/api", () => ({
	api: {
		get: vi.fn(async (path: string) => {
			if (path === "/api/dashboard/skins") return { list: [], active: { light: null, dark: null } };
			if (path === "/api/cards/skins") return { skins: [], active: "default", fallbacks: [] };
			return path === "/api/accounts"
				? { accounts: H.accounts }
				: {
						core: {
							ai: {
								activeProfile: "deepseek",
								providers: { deepseek: { model: "gpt-test" } },
								persona: { name: "小绫", addressSelf: "小绫", addressUser: "主人" },
								// 搜索后端配好了,那颗胶囊才画得出来 —— 没有它 SearchControl
								// 自己就返回 null,断言「它还在」会假绿。
								search: { backend: "bocha", keys: { bocha: "sk-x" } },
							},
						},
					};
		}),
	},
}));

import { createConversation, sendChatMessage } from "../../../services/aiChat";
import { useAiChatStore } from "../../../store/aiChat";
import { ChatPage } from "../index";

function wrap(node: ReactNode, path = "/chat") {
	const qc = createTestQueryClient();
	return (
		<QueryClientProvider client={qc}>
			<MemoryRouter initialEntries={[path]}>{node}</MemoryRouter>
		</QueryClientProvider>
	);
}

/** 空态 = 还没开口的新对话,面孔这时才选得动。 */
function mountFresh() {
	useAiChatStore.setState({ rail: true, activeId: null });
	render(wrap(<ChatPage />));
}

/** 已经聊过的会话 —— 面孔已锁。 */
function mountOngoing(conv: Record<string, unknown> = {}) {
	H.conv = {
		mode: "chat",
		persona: true,
		messages: [{ id: "u0", role: "user", content: "在吗", ts: "2026-08-19T00:00:00.000Z" }],
		...conv,
	};
	useAiChatStore.setState({ rail: true, activeId: "c1" });
	render(wrap(<ChatPage />));
}

async function send(text: string) {
	const ta = await screen.findByLabelText("聊天输入");
	fireEvent.change(ta, { target: { value: text } });
	fireEvent.keyDown(ta, { key: "Enter" });
}

const tab = (name: string) => screen.queryByRole("tab", { name });

beforeEach(() => {
	i18n.set({ locale: "zh-CN", voice: "maid" });
	H.lastFlags = null;
	H.accounts = [];
	H.lastInit = undefined;
	H.conv = { mode: "chat", persona: true, messages: [] };
});
afterEach(cleanup);

describe("聊天框里不再有模式 picker", () => {
	it("空态没有", async () => {
		mountFresh();
		await screen.findByLabelText("聊天输入");
		expect(tab("皮肤工坊")).toBeNull();
		expect(tab("聊天")).toBeNull();
	});

	it("聊到一半更没有 —— 锁定的意思就是这场改不了", async () => {
		mountOngoing();
		await screen.findByLabelText("聊天输入");
		expect(tab("皮肤工坊")).toBeNull();
	});

	it("这一问不再驮 mode —— 模式归会话所有,请求体说了不算", async () => {
		mountFresh();
		await send("在吗");

		await waitFor(() => expect(H.lastFlags).not.toBeNull());
		expect(H.lastFlags).not.toHaveProperty("mode");
	});
});

describe("人格那一档:空态选一次", () => {
	it("空态摆着两段,默认停在有人格", async () => {
		mountFresh();
		await screen.findByLabelText("聊天输入");

		expect(tab("有人格")?.getAttribute("aria-selected")).toBe("true");
		expect(tab("无人格")?.getAttribute("aria-selected")).toBe("false");
	});

	it("选了无人格 → 会话就以那一档建起来", async () => {
		mountFresh();
		await screen.findByLabelText("聊天输入");
		fireEvent.click(tab("无人格") as HTMLElement);
		await send("查一下咩栗");

		await waitFor(() => expect(H.lastInit).toBeDefined());
		expect(H.lastInit).toMatchObject({ mode: "chat", persona: false });
	});

	it("聊过之后不再出现 —— 开局那一次就是全部机会", async () => {
		mountOngoing();
		// 等历史消息真的上屏:会话详情还在路上时页面仍是空态,这时断言等于什么都没测。
		await screen.findByText("在吗");
		expect(tab("有人格")).toBeNull();
		expect(tab("无人格")).toBeNull();
	});
});

describe("侧栏那两个入口决定模式", () => {
	it("点「新建皮肤工坊」→ 空态换成工坊的样子,人格那一档不再摆(那条路本来就没有人格)", async () => {
		mountFresh();
		await screen.findByLabelText("聊天输入");
		fireEvent.click(screen.getByRole("button", { name: /新建皮肤工坊/ }));

		// 空态副标题换成工坊那句。别拿「界面皮肤」当锚 —— `/皮肤` 那枚技能胶囊上
		// 也有这四个字,查出来是两个元素。
		await waitFor(() => expect(screen.queryByText(/想要什么样的界面皮肤/)).not.toBeNull());
		expect(tab("有人格")).toBeNull();
	});

	it("工坊空态发出的第一句 → 会话以 skin 建起来", async () => {
		mountFresh();
		await screen.findByLabelText("聊天输入");
		fireEvent.click(screen.getByRole("button", { name: /新建皮肤工坊/ }));
		await send("做套暗色的");

		await waitFor(() => expect(H.lastInit).toBeDefined());
		expect(H.lastInit).toMatchObject({ mode: "skin" });
	});
});

describe("两颗胶囊照旧", () => {
	it("工坊里也有联网搜索 —— 做二次元皮肤得先查得到那部作品的配色", async () => {
		mountOngoing({ mode: "skin" });
		expect(await screen.findByLabelText("联网搜索")).toBeTruthy();
	});

	it("开了搜索,这一问就带 search: true", async () => {
		mountOngoing({ mode: "skin" });
		fireEvent.click(await screen.findByLabelText("联网搜索"));
		await send("做套初音未来风格的");

		await waitFor(() => expect(H.lastFlags).not.toBeNull());
		expect(H.lastFlags?.search).toBe(true);
	});
});

/**
 * 皮肤工坊做哪种皮肤(ADR-0015 决策 11 / 12):进了「新建皮肤工坊」之后在空态选一次,
 * 形态照人格那一档 —— 同样开口即锁。
 */
describe("皮肤工坊做哪种:空态选一次", () => {
	async function enterWorkshop() {
		mountFresh();
		await screen.findByLabelText("聊天输入");
		fireEvent.click(screen.getByRole("button", { name: /新建皮肤工坊/ }));
		await waitFor(() => expect(tab("界面皮肤")).not.toBeNull());
	}

	it("工坊空态摆着两段,默认停在界面皮肤", async () => {
		await enterWorkshop();
		expect(tab("界面皮肤")?.getAttribute("aria-selected")).toBe("true");
		expect(tab("推送卡片")?.getAttribute("aria-selected")).toBe("false");
	});

	it("选了推送卡片 → 副标题换成卡片那句,第一句以 card 建起会话", async () => {
		await enterWorkshop();
		fireEvent.click(tab("推送卡片") as HTMLElement);
		expect(await screen.findByText(/推送卡片想换成什么样/)).toBeTruthy();
		await send("做一套樱花粉的");

		await waitFor(() => expect(H.lastInit).toBeDefined());
		expect(H.lastInit).toMatchObject({ mode: "skin", skinTarget: "card" });
	});

	it("不动它 → 仍以界面皮肤建起来", async () => {
		await enterWorkshop();
		await send("做套暗色的");
		await waitFor(() => expect(H.lastInit).toBeDefined());
		expect(H.lastInit).toMatchObject({ mode: "skin", skinTarget: "dashboard" });
	});

	it("日常聊天的空态不摆这一档", async () => {
		mountFresh();
		await screen.findByLabelText("聊天输入");
		expect(tab("推送卡片")).toBeNull();
	});

	it("聊过之后不再出现;卡片工坊会话读回来还是卡片那副样子", async () => {
		mountOngoing({ mode: "skin", persona: false, skinTarget: "card" });
		await screen.findByText("在吗");
		expect(tab("界面皮肤")).toBeNull();
		expect(tab("推送卡片")).toBeNull();
	});
});

it("AI头像使用首位来源账号，首位未登录不借第二位资料", async () => {
	H.accounts = [
		{
			sourceKey: "library",
			state: { status: "logged-in", loggedInAt: "2026-11-05T00:00:00Z" },
			account: { name: "北窗", avatar: "account.webp" },
		},
	];
	mountFresh();
	expect((await screen.findAllByText("北窗")).length).toBeGreaterThan(0);
	expect(
		screen
			.getAllByAltText("北窗")
			.every((image) => image.getAttribute("src") === "/api/images/account.webp"),
	).toBe(true);
	cleanup();
	H.accounts = [
		{
			sourceKey: "library",
			state: { status: "logged-out" },
			account: { name: "旧账号", avatar: "old.webp" },
		},
		{
			sourceKey: "later",
			state: { status: "logged-in", loggedInAt: "2026-11-05T00:00:00Z" },
			account: { name: "后位账号", avatar: "later.webp" },
		},
	];
	mountFresh();
	await screen.findByLabelText("聊天输入");
	expect(screen.queryByText("旧账号")).toBeNull();
	expect(screen.queryByText("后位账号")).toBeNull();
	expect(screen.queryByAltText("旧账号")).toBeNull();
});

it.each([
	[
		"ja",
		"ご主人様、通知カードをどんな見た目にしたいか教えてくださいね。雰囲気や基調色、先に変えたいカードなど、何でもご相談ください。1枚ずつお作りして、お返事の下にプレビューをお見せしますよ。",
	],
	[
		"zh-TW",
		"主人，說說想把推播卡片換成什麼樣子吧。氛圍、主色、先改哪些卡片都可以聊喔；女僕會一張張做好，在回覆下方讓您看預覽。",
	],
] as const)("%s 女仆卡片工坊说明保留草稿和选定目标，发送前不建会话", async (locale, hint) => {
	vi.mocked(createConversation).mockClear();
	vi.mocked(sendChatMessage).mockClear();
	mountFresh();
	await screen.findByLabelText("聊天输入");
	fireEvent.click(screen.getByRole("button", { name: /新建皮肤工坊/ }));
	fireEvent.click(await screen.findByRole("tab", { name: "推送卡片" }));
	const input = screen.getByLabelText("聊天输入");
	fireEvent.change(input, { target: { value: "Original draft 原文" } });
	act(() => i18n.set({ locale, voice: "maid" }));
	expect(screen.getByText(hint)).toBeTruthy();
	expect(screen.getByDisplayValue("Original draft 原文")).toBe(input);
	expect(createConversation).not.toHaveBeenCalled();
	expect(sendChatMessage).not.toHaveBeenCalled();
	fireEvent.keyDown(input, { key: "Enter" });
	await waitFor(() => expect(sendChatMessage).toHaveBeenCalledTimes(1));
	expect(createConversation).toHaveBeenCalledTimes(1);
	expect(H.lastInit).toMatchObject({ mode: "skin", skinTarget: "card" });
	expect(vi.mocked(sendChatMessage).mock.calls[0]?.[1]).toBe("Original draft 原文");
});

it.each([
	["dashboard-skins", "界面皮肤", "dashboard"],
	["card-skins", "推送卡片", "card"],
] as const)(
	"从资源库创作 %s，打开新工坊，修改并发送草稿后才创建会话",
	async (category, label, skinTarget) => {
		vi.mocked(createConversation).mockClear();
		vi.mocked(sendChatMessage).mockClear();
		useAiChatStore.setState({ activeId: "older" });
		render(
			wrap(
				<Routes>
					<Route path="/library" element={<Library />} />
					<Route path="/chat" element={<ChatPage />} />
				</Routes>,
				`/library?category=${category}`,
			),
		);
		fireEvent.click(screen.getByRole("button", { name: "AI 创作" }));
		const input = (await screen.findByLabelText("聊天输入")) as HTMLTextAreaElement;
		expect(tab(label)?.getAttribute("aria-selected")).toBe("true");
		expect(input.value).toContain(label);
		expect(createConversation).not.toHaveBeenCalled();
		expect(sendChatMessage).not.toHaveBeenCalled();

		const request = `${input.value}浅色背景，蓝色按钮`;
		await send(request);
		await waitFor(() => expect(sendChatMessage).toHaveBeenCalledTimes(1));
		expect(H.lastInit).toMatchObject({ mode: "skin", skinTarget, persona: false });
		expect(vi.mocked(sendChatMessage).mock.calls[0]?.[1]).toBe(request);
	},
);

it("卡片工坊接收一次可编辑的需求，只在主人发送时创建卡片会话", async () => {
	const brief = "为 neon 的 post 卡设计一套副本";
	useAiChatStore.getState().startSkinWorkshop("card", brief);
	mountFresh();
	const input = (await screen.findByLabelText("聊天输入")) as HTMLTextAreaElement;
	expect(input.value).toBe(brief);
	expect(tab("推送卡片")?.getAttribute("aria-selected")).toBe("true");
	expect(useAiChatStore.getState().workshopDraft).toBeUndefined();
	expect(H.lastInit).toBeUndefined();
	await send(`${brief}，请保留封面`);
	await waitFor(() => expect(H.lastInit).toMatchObject({ mode: "skin", skinTarget: "card" }));
});
