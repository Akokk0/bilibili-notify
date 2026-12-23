// @vitest-environment jsdom

import { EMPTY_AI_PROVIDER_PROFILE, makeDefaultGlobalSettings } from "@bilibili-notify/internal";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { adapterKeyFor, snapshotFor } from "../../__tests__/platform-snapshot";
import { createTestQueryClient } from "../../__tests__/test-query";
import { i18n } from "../../i18n";
import { useDraftStore } from "../../store/draft";
import type { Connection, PushTarget } from "../../types/domain";
import Ai from "../Ai";

vi.mock("../../services/api", () => ({
	api: { get: vi.fn(), patch: vi.fn(), post: vi.fn(), blob: vi.fn() },
	ApiError: class extends Error {},
}));

import { api } from "../../services/api";

const GROUP = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const PRIVATE = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const ENDPOINT = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const DELETED = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const CONNECTION = "11111111-1111-4111-8111-111111111111";
const connections: Connection[] = [
	{
		id: CONNECTION,
		name: "家庭机器人",
		adapterKey: adapterKeyFor("onebot"),
		platform: "onebot",
		enabled: true,
		settings: {},
		platformSnapshot: snapshotFor("onebot"),
	},
];
const targets: PushTarget[] = [
	{
		id: GROUP,
		name: "读书会",
		connectionId: CONNECTION,
		kind: "session",
		scope: "group",
		address: "1",
		enabled: true,
	},
	{
		id: PRIVATE,
		name: "主人私聊",
		connectionId: CONNECTION,
		kind: "session",
		scope: "private",
		address: "2",
		enabled: true,
	},
	{ id: ENDPOINT, name: "工作室通知", connectionId: CONNECTION, kind: "endpoint", enabled: false },
];
function mount(config = makeDefaultGlobalSettings()) {
	vi.mocked(api.get).mockImplementation(async (path) => {
		if (path === "/api/targets") return targets;
		if (path === "/api/connections") return connections;
		return { core: structuredClone(config) };
	});
	vi.mocked(api.patch).mockResolvedValue({ core: structuredClone(config) });
	const client = createTestQueryClient();
	render(
		<MemoryRouter>
			<QueryClientProvider client={client}>
				<Ai />
			</QueryClientProvider>
		</MemoryRouter>,
	);
	return config;
}
const card = () => within(screen.getByRole("region", { name: "女仆写正文" }));
const defaultRow = () => within(card().getByRole("group", { name: "默认正文" }));
const row = (name: string) =>
	within(card().getByRole("group", { name: new RegExp(`^${name} · `) }));
const open = async () => fireEvent.click(await card().findByRole("button", { name: "展开例外" }));
const save = () =>
	act(async () => {
		await useDraftStore.getState().current?.onSave();
	});
beforeEach(() => {
	vi.clearAllMocks();
	i18n.set({ locale: "zh-CN", voice: "plain" });
	useDraftStore.setState({ current: null, uiState: "idle", errorMessage: null });
});
afterEach(cleanup);

it.each([
	[
		"ja",
		"AI による本文",
		"配信要約",
		"テンプレート",
		"ご主人様、AIはいま無効なので、通知にはテンプレートを使いますね。ここでの設定は編集でき、AIを再び有効にすると適用しますよ。",
		"ご主人様、1件の個別設定は送信先が見つからないため適用しません。設定は残しておきますね。",
	],
	[
		"zh-TW",
		"女僕撰寫內文",
		"直播摘要",
		"範本",
		"主人，AI 目前停用，推播會使用範本；這裡仍能修改偏好，重新啟用後就會套用喔。",
		"主人，有 1 筆例外找不到對應目標，目前不會套用，設定會先保留喔。",
	],
] as const)(
	"%s maid writing guidance keeps the staged scene and target exception",
	async (locale, title, scene, template, off, orphan) => {
		const config = makeDefaultGlobalSettings();
		config.ai.writing.liveSummary.byTarget = { [DELETED]: true };
		mount(config);
		await screen.findByRole("region", { name: "女仆写正文" });
		fireEvent.click(card().getByRole("button", { name: "直播总结" }));
		await open();
		fireEvent.click(row("读书会").getByRole("button", { name: "模板" }));
		for (const voice of ["maid", "plain"] as const) {
			act(() => i18n.set({ locale, voice }));
			const region = within(screen.getByRole("region", { name: title }));
			if (voice === "maid") {
				expect(region.getByText(off)).toBeTruthy();
				expect(region.getByText(orphan)).toBeTruthy();
			}
			expect(region.getByRole("button", { name: scene }).getAttribute("aria-pressed")).toBe("true");
			expect(
				within(region.getByRole("group", { name: /^读书会 · / }))
					.getByRole("button", { name: template })
					.getAttribute("aria-pressed"),
			).toBe("true");
			expect(api.patch).not.toHaveBeenCalled();
			expect(api.post).not.toHaveBeenCalled();
		}
	},
);

it("localized writing controls keep the selected scene and staged target override", async () => {
	const config = makeDefaultGlobalSettings();
	config.ai.writing.liveSummary.byTarget = { [DELETED]: true };
	mount(config);
	await screen.findByRole("region", { name: "女仆写正文" });
	fireEvent.click(card().getByRole("button", { name: "直播总结" }));
	await open();
	fireEvent.click(row("读书会").getByRole("button", { name: "模板" }));
	for (const [locale, title, scene, template, counts] of [
		["en", "AI-written body", "Live summary", "Template", "3 targets · 1 explicit override"],
		["ja", "AI による本文", "配信要約", "テンプレート", "送信先 3 件 · 個別設定 1 件"],
		["zh-TW", "女僕撰寫內文", "直播摘要", "範本", "3 個目標 · 1 筆明確例外"],
	] as const) {
		act(() => i18n.set({ locale }));
		const region = within(screen.getByRole("region", { name: title }));
		expect(region.getByText(counts)).toBeTruthy();
		expect(region.getByRole("button", { name: scene }).getAttribute("aria-pressed")).toBe("true");
		expect(
			within(region.getByRole("group", { name: /^读书会 · / }))
				.getByRole("button", { name: template })
				.getAttribute("aria-pressed"),
		).toBe("true");
		expect(api.patch).not.toHaveBeenCalled();
		expect(api.post).not.toHaveBeenCalled();
	}
	expect(screen.getByText("有 1 筆例外的目標已不存在，目前不會套用；設定仍會保留。")).toBeTruthy();
	await save();
	expect(api.patch).toHaveBeenCalledOnce();
	expect(vi.mocked(api.patch).mock.calls[0]?.[1]).toMatchObject({
		core: {
			ai: { writing: { liveSummary: { byTarget: { [GROUP]: false, [DELETED]: true } } } },
		},
	});
});

it("edits the default body through the existing AI draft and settings request", async () => {
	mount();
	await screen.findByRole("region", { name: "女仆写正文" });
	expect(defaultRow().getByRole("button", { name: "AI 写" }).getAttribute("aria-pressed")).toBe(
		"true",
	);
	fireEvent.click(defaultRow().getByRole("button", { name: "模板" }));
	await waitFor(() =>
		expect(useDraftStore.getState().current?.diff).toContainEqual({
			code: "ai.writing.post.isOnByDefault",
			oldValue: true,
			newValue: false,
		}),
	);
	await save();
	expect(api.patch).toHaveBeenCalledWith(
		"/api/settings",
		expect.objectContaining({
			core: expect.objectContaining({
				ai: expect.objectContaining({
					writing: {
						post: { isOnByDefault: false, byTarget: {} },
						liveSummary: { isOnByDefault: true, byTarget: {} },
					},
				}),
			}),
		}),
	);
});

it("keeps scenes and explicit same-default choices independent across AI tabs; discard restores both", async () => {
	const config = makeDefaultGlobalSettings();
	config.ai.enabled = true;
	config.ai.writing.post.byTarget = { [PRIVATE]: false, [DELETED]: true };
	mount(config);
	await screen.findByRole("region", { name: "女仆写正文" });
	await open();
	expect(row("主人私聊").getByRole("button", { name: "模板" }).getAttribute("aria-pressed")).toBe(
		"true",
	);
	expect(row("工作室通知").getByText("已停用")).toBeTruthy();
	fireEvent.click(row("读书会").getByRole("button", { name: "AI 写" }));
	fireEvent.click(defaultRow().getByRole("button", { name: "模板" }));
	expect(row("读书会").getByRole("button", { name: "AI 写" }).getAttribute("aria-pressed")).toBe(
		"true",
	);
	expect(
		row("工作室通知")
			.getByRole("button", { name: "跟随默认（模板）" })
			.getAttribute("aria-pressed"),
	).toBe("true");
	fireEvent.click(card().getByRole("button", { name: "直播总结" }));
	expect(defaultRow().getByRole("button", { name: "AI 写" }).getAttribute("aria-pressed")).toBe(
		"true",
	);
	fireEvent.click(defaultRow().getByRole("button", { name: "模板" }));
	fireEvent.click(screen.getByRole("tab", { name: /模型配置/ }));
	fireEvent.click(screen.getByRole("tab", { name: /全局配置/ }));
	expect(defaultRow().getByRole("button", { name: "模板" }).getAttribute("aria-pressed")).toBe(
		"true",
	);
	await waitFor(() => expect(useDraftStore.getState().current?.diff.length).toBeGreaterThan(0));
	act(() => useDraftStore.getState().current?.onDiscard());
	expect(defaultRow().getByRole("button", { name: "AI 写" }).getAttribute("aria-pressed")).toBe(
		"true",
	);
	await waitFor(() => expect(useDraftStore.getState().current?.diff).toHaveLength(0));
	expect(api.patch).not.toHaveBeenCalled();
});

it("inherit sends null, false survives, deleted target preferences survive unrelated saves", async () => {
	const config = makeDefaultGlobalSettings();
	config.ai.writing.post.byTarget = { [PRIVATE]: false, [DELETED]: true };
	mount(config);
	await screen.findByRole("region", { name: "女仆写正文" });
	await open();
	fireEvent.click(row("主人私聊").getByRole("button", { name: "跟随默认（AI 写）" }));
	fireEvent.click(row("工作室通知").getByRole("button", { name: "模板" }));
	await waitFor(() => expect(useDraftStore.getState().current?.diff.length).toBeGreaterThan(0));
	await save();
	const body = vi.mocked(api.patch).mock.calls.at(-1)?.[1];
	expect(body).toMatchObject({
		core: {
			ai: {
				writing: { post: { byTarget: { [PRIVATE]: null, [ENDPOINT]: false, [DELETED]: true } } },
			},
		},
	});
});

it("failed save keeps edits for retry, successful response becomes the saved baseline", async () => {
	const config = makeDefaultGlobalSettings();
	mount(config);
	await screen.findByRole("region", { name: "女仆写正文" });
	fireEvent.click(defaultRow().getByRole("button", { name: "模板" }));
	await waitFor(() => expect(useDraftStore.getState().current?.diff.length).toBeGreaterThan(0));
	vi.mocked(api.patch).mockRejectedValueOnce(new Error("保存失败"));
	await save();
	expect(useDraftStore.getState().uiState).toBe("error");
	expect(defaultRow().getByRole("button", { name: "模板" }).getAttribute("aria-pressed")).toBe(
		"true",
	);
	config.ai.writing.post.isOnByDefault = false;
	vi.mocked(api.patch).mockResolvedValueOnce({ core: structuredClone(config) });
	await save();
	await waitFor(() => expect(useDraftStore.getState().current?.diff).toHaveLength(0));
});

it("reads failures honestly and retries without dropping the default or touching hidden exceptions", async () => {
	const config = makeDefaultGlobalSettings();
	config.ai.writing.post.byTarget = { [DELETED]: true };
	mount(config);
	vi.mocked(api.get).mockImplementation(async (path) => {
		if (path === "/api/targets") throw new Error("offline");
		return path === "/api/connections" ? connections : { core: structuredClone(config) };
	});
	await screen.findByText("推送目标或连接未能读出，暂时不显示例外表。");
	expect(card().queryByRole("button", { name: "展开例外" })).toBeNull();
	fireEvent.click(defaultRow().getByRole("button", { name: "模板" }));
	vi.mocked(api.get).mockImplementation(async (path) =>
		path === "/api/targets"
			? targets
			: path === "/api/connections"
				? connections
				: { core: structuredClone(config) },
	);
	fireEvent.click(card().getByRole("button", { name: "重试" }));
	await card().findByRole("button", { name: "展开例外" });
	await open();
	expect(
		row("读书会").getByRole("button", { name: "跟随默认（模板）" }).getAttribute("aria-pressed"),
	).toBe("true");
});

it("has an editable default without targets; changing voice preserves draft and controls", async () => {
	mount();
	vi.mocked(api.get).mockImplementation(async (path) =>
		path === "/api/targets" || path === "/api/connections"
			? []
			: { core: makeDefaultGlobalSettings() },
	);
	await screen.findByText("还没有推送目标。默认正文可以先设置，添加目标后再单独指定例外。");
	fireEvent.click(defaultRow().getByRole("button", { name: "模板" }));
	act(() => i18n.set({ voice: "maid" }));
	expect(screen.getByText(/主人，还没有推送目标/)).toBeTruthy();
	expect(defaultRow().getByRole("button", { name: "模板" }).getAttribute("aria-pressed")).toBe(
		"true",
	);
});

it("voice delivery defaults to text and saves an independent target exception", async () => {
	mount(makeDefaultGlobalSettings());
	fireEvent.click(await screen.findByRole("tab", { name: /女仆声线/ }));
	const global = within(screen.getByRole("group", { name: "默认发送方式" }));
	expect(global.getByRole("button", { name: "仅文本" }).getAttribute("aria-pressed")).toBe("true");
	fireEvent.click(global.getByRole("button", { name: "语音＋文本" }));
	fireEvent.click(await screen.findByRole("button", { name: "展开例外" }));
	const group = within(screen.getByRole("group", { name: /^读书会 ·/ }));
	fireEvent.click(group.getByRole("button", { name: "仅语音" }));
	await save();
	expect(api.patch).toHaveBeenCalledWith("/api/settings", {
		core: {
			ai: expect.objectContaining({
				speech: expect.objectContaining({ mode: "both", byTarget: { [GROUP]: "voice" } }),
			}),
		},
	});
});

it("切换到 DeepSeek 语音后单独配置密钥与声线", async () => {
	const config = makeDefaultGlobalSettings();
	config.ai.speech = {
		...config.ai.speech,
		baseUrl: "https://tts.example/v1",
		model: "old",
		voice: "alloy",
		apiKey: { masked: "••••" } as unknown as string,
	};
	mount(config);
	fireEvent.click(await screen.findByRole("tab", { name: /女仆声线/ }));
	fireEvent.change(screen.getByPlaceholderText("https://api.openai.com/v1"), {
		target: { value: "https://api.deepseek.com" },
	});
	expect(screen.queryByPlaceholderText("gpt-4o-mini-tts")).toBeNull();
	fireEvent.click(screen.getByRole("button", { name: /tide/i }));
	await save();
	expect(api.patch).toHaveBeenCalledWith(
		"/api/settings",
		expect.objectContaining({
			core: expect.objectContaining({
				ai: expect.objectContaining({
					speech: expect.objectContaining({
						baseUrl: "https://api.deepseek.com",
						voice: "tide",
						apiKey: "",
					}),
				}),
			}),
		}),
	);
});

it("当前使用官方 DeepSeek 时，可以改默认音色或切回自定义语音", async () => {
	const config = makeDefaultGlobalSettings();
	config.ai.activeProfile = "official";
	config.ai.providers.official = {
		...EMPTY_AI_PROVIDER_PROFILE,
		provider: "deepseek",
		baseUrl: "https://api.deepseek.com/v1",
		model: "deepseek-flash",
		apiKey: "fixture",
	};
	config.ai.speech.baseUrl = "https://speech.example/v1";
	config.ai.speech.model = "custom-tts";
	config.ai.speech.voice = "alloy";
	mount(config);
	fireEvent.click(await screen.findByRole("tab", { name: /女仆声线/ }));
	const service = within(screen.getByRole("region", { name: "语音合成服务" }));
	const preview = service.getByRole<HTMLButtonElement>("button", { name: "试听" });
	expect(service.getByRole("button", { name: "DeepSeek" }).getAttribute("aria-pressed")).toBe(
		"true",
	);
	expect(service.getByRole("button", { name: /stella/i }).getAttribute("aria-pressed")).toBe(
		"true",
	);
	expect(screen.queryByPlaceholderText("https://api.openai.com/v1")).toBeNull();
	expect(screen.getByRole("group", { name: "默认发送方式" })).toBeTruthy();
	expect(preview.disabled).toBe(false);
	fireEvent.click(service.getByRole("button", { name: /tide/i }));
	expect(preview.disabled).toBe(true);
	fireEvent.click(service.getByRole("button", { name: "自定义" }));
	expect(service.getByPlaceholderText<HTMLInputElement>("https://api.openai.com/v1").value).toBe(
		"https://speech.example/v1",
	);
	expect(service.getByPlaceholderText<HTMLInputElement>("alloy").value).toBe("alloy");
	await save();
	expect(vi.mocked(api.patch).mock.calls.at(-1)?.[1]).toMatchObject({
		core: { ai: { speech: { provider: "custom", deepseekVoice: "tide", voice: "alloy" } } },
	});
});

it("火山方舟只用专属密钥与任意音色 ID，并保留其他服务商配置", async () => {
	const config = makeDefaultGlobalSettings();
	config.ai.speech = {
		...config.ai.speech,
		baseUrl: "https://tts.example/v1",
		model: "custom-model",
		voice: "alloy",
		apiKey: { masked: "custom-key-mask" } as unknown as string,
		deepseekVoice: "tide",
	};
	mount(config);
	fireEvent.click(await screen.findByRole("tab", { name: /女仆声线/ }));
	const service = within(screen.getByRole("region", { name: "语音合成服务" }));
	const preview = service.getByRole<HTMLButtonElement>("button", { name: "试听" });
	fireEvent.click(service.getByRole("button", { name: "火山方舟" }));

	expect(service.getByText("seed-tts-2.0")).toBeTruthy();
	expect(
		service.getByText("https://openspeech.bytedance.com/api/v3/plan/tts/unidirectional"),
	).toBeTruthy();
	const voiceLink = service.getByRole<HTMLAnchorElement>("link", { name: "查看 2.0 音色列表" });
	expect(voiceLink.href).toContain("docs.volcengine.com/docs/doubao-voice/tone-list-3");
	expect(voiceLink.target).toBe("_blank");
	expect(service.getByRole<HTMLAnchorElement>("link", { name: "获取专属 API Key" }).href).toContain(
		"subscription/agent-plan",
	);
	expect(preview.disabled).toBe(true);

	fireEvent.change(service.getByPlaceholderText("ark-…"), {
		target: { value: "ark-user-key" },
	});
	fireEvent.change(service.getByPlaceholderText("zh_female_vv_uranus_bigtts"), {
		target: { value: "zh_future_voice_not_in_a_local_list" },
	});
	expect(preview.disabled).toBe(true);
	await save();
	expect(vi.mocked(api.patch).mock.calls.at(-1)?.[1]).toMatchObject({
		core: {
			ai: {
				speech: {
					provider: "volcengine-ark",
					arkApiKey: "ark-user-key",
					arkVoice: "zh_future_voice_not_in_a_local_list",
					baseUrl: "https://tts.example/v1",
					model: "custom-model",
					voice: "alloy",
					deepseekVoice: "tide",
				},
			},
		},
	});
});

it("火山方舟保存后可以试听，改动或切走服务时会重新要求保存", async () => {
	const config = makeDefaultGlobalSettings();
	config.ai.speech = {
		...config.ai.speech,
		provider: "volcengine-ark",
		baseUrl: "https://tts.example/v1",
		model: "custom-model",
		voice: "alloy",
		arkApiKey: { masked: "ark-key-mask" } as unknown as string,
		arkVoice: "zh_female_vv_uranus_bigtts",
	};
	mount(config);
	fireEvent.click(await screen.findByRole("tab", { name: /女仆声线/ }));
	const service = within(screen.getByRole("region", { name: "语音合成服务" }));
	const preview = service.getByRole<HTMLButtonElement>("button", { name: "试听" });
	expect(service.getByRole("button", { name: "火山方舟" }).getAttribute("aria-pressed")).toBe(
		"true",
	);
	expect(preview.disabled).toBe(false);
	fireEvent.change(service.getByPlaceholderText("zh_female_vv_uranus_bigtts"), {
		target: { value: "zh_female_vv_uranus_bigtts_2" },
	});
	expect(preview.disabled).toBe(true);
	fireEvent.click(service.getByRole("button", { name: "自定义" }));
	expect(service.getByPlaceholderText<HTMLInputElement>("alloy").value).toBe("alloy");
	fireEvent.click(service.getByRole("button", { name: "火山方舟" }));
	expect(service.getByPlaceholderText<HTMLInputElement>("zh_female_vv_uranus_bigtts").value).toBe(
		"zh_female_vv_uranus_bigtts_2",
	);
});

it("试听渲染自定义声波播放器并自动开播，改动配置后收起", async () => {
	const originalCreate = URL.createObjectURL;
	const originalRevoke = URL.revokeObjectURL;
	const createObjectURL = vi.fn(() => "blob:speech-preview");
	const revokeObjectURL = vi.fn();
	Object.defineProperty(URL, "createObjectURL", { value: createObjectURL, configurable: true });
	Object.defineProperty(URL, "revokeObjectURL", { value: revokeObjectURL, configurable: true });
	const playSpy = vi
		.spyOn(HTMLMediaElement.prototype, "play")
		.mockImplementation(() => Promise.resolve());
	let resolveBlob: ((value: Blob) => void) | undefined;
	vi.mocked(api.blob).mockImplementation(
		() =>
			new Promise<Blob>((resolve) => {
				resolveBlob = resolve;
			}),
	);

	try {
		const config = makeDefaultGlobalSettings();
		config.ai.activeProfile = "official";
		config.ai.providers.official = {
			...EMPTY_AI_PROVIDER_PROFILE,
			provider: "deepseek",
			baseUrl: "https://api.deepseek.com/v1",
			model: "deepseek-flash",
			apiKey: "fixture",
		};
		mount(config);
		fireEvent.click(await screen.findByRole("tab", { name: /女仆声线/ }));
		const service = within(screen.getByRole("region", { name: "语音合成服务" }));
		const preview = service.getByRole<HTMLButtonElement>("button", { name: "试听" });

		fireEvent.click(preview);
		await waitFor(() => expect(preview.disabled).toBe(true));
		expect(
			screen.getByRole("region", { name: "语音合成服务" }).querySelector("audio[controls]"),
		).toBeNull();
		expect(api.blob).toHaveBeenCalledWith("/api/ai/speech/preview", "POST");

		await act(async () => {
			resolveBlob?.(new Blob(["audio"], { type: "audio/mpeg" }));
		});

		const player = await service.findByRole("group", { name: "试听" });
		expect(within(player).getByRole("slider", { name: "播放进度" })).toBeTruthy();
		expect(within(player).getByRole("slider", { name: "音量" })).toBeTruthy();
		expect(within(player).getByRole("button", { name: "播放" })).toBeTruthy();
		expect(within(player).getByRole("button", { name: "静音" })).toBeTruthy();
		const audio = player.querySelector("audio");
		expect(audio).toBeTruthy();
		expect(audio?.hasAttribute("controls")).toBe(false);
		expect(audio?.getAttribute("src")).toBe("blob:speech-preview");
		expect(playSpy).toHaveBeenCalledTimes(1);

		fireEvent.click(service.getByRole("button", { name: /tide/i }));
		expect(service.queryByRole("group", { name: "试听" })).toBeNull();
	} finally {
		playSpy.mockRestore();
		if (originalCreate) {
			Object.defineProperty(URL, "createObjectURL", { value: originalCreate, configurable: true });
		} else {
			Reflect.deleteProperty(URL, "createObjectURL");
		}
		if (originalRevoke) {
			Object.defineProperty(URL, "revokeObjectURL", { value: originalRevoke, configurable: true });
		} else {
			Reflect.deleteProperty(URL, "revokeObjectURL");
		}
	}
});
