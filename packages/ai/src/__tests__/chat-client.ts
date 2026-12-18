import { type Mock, vi } from "vite-plus/test";

// 与生成器分开加载，避免 mock 工厂循环导入 harness。每个套件自行设置回复和复位。
export const oai: { create: Mock } = { create: vi.fn() };

export default class FakeOpenAI {
	chat: { completions: typeof oai } = { completions: oai };
}
