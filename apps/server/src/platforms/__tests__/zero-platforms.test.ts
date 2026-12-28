import { neutralPlatformSnapshot } from "@bilibili-notify/internal";
import { describe, expect, it } from "vite-plus/test";
import { builtinAdapterStubs } from "../../__tests__/support/builtin-adapter-stubs.js";
import {
	ZERO_PLATFORMS,
	zeroNeutralSnapshot,
	zeroPlatform,
} from "../../migration/zero-platforms.js";

/** 0.x 迁移表保持原样。QQ 更新了名称与图标，连接能力和寻址字段仍须逐项一致。 */
describe("迁移的冻结平台表与内置适配器的模板候选", () => {
	it("拓展借来的 bot 用的中性占位 ≡ internal 的 neutralPlatformSnapshot", () => {
		for (const platform of ["telegram", "onebot", "x"]) {
			expect(zeroNeutralSnapshot(platform)).toEqual(neutralPlatformSnapshot(platform));
		}
	});

	it("内置候选只允许 QQ 的名称、短名和图标与冻结快照不同", async () => {
		const seen: string[] = [];
		for (const adapter of builtinAdapterStubs()) {
			const candidates =
				(await adapter.listConnectionCandidates?.(new AbortController().signal)) ?? [];
			expect(candidates.length, adapter.adapterKey).toBeGreaterThan(0);
			for (const { platform: descriptor } of candidates) {
				const { platform, ...snapshot } = descriptor;
				const frozen = zeroPlatform(platform);
				expect(frozen, `冻结表里没有 ${platform}`).toBeDefined();
				if (platform === "qq-official") {
					expect(frozen?.snapshot).toMatchObject({
						label: "QQ 官方机器人",
						shortLabel: "QQ官方",
						icon: "qq",
					});
					expect(snapshot).toEqual({
						...frozen?.snapshot,
						label: "QQ",
						shortLabel: "QQ",
						icon: expect.stringMatching(/^data:image\/png;base64,iVBORw0KGgo/),
					});
				} else {
					expect(snapshot, platform).toEqual(frozen?.snapshot);
				}
				// 负责它的适配器键也一样
				expect(frozen?.adapterKey, platform).toBe(adapter.adapterKey);
				seen.push(platform);
			}
		}
		// 反过来:冻结表里的每个平台都有且只有一个候选在认领
		expect(seen.sort()).toEqual(Object.keys(ZERO_PLATFORMS).sort());
	});
});
