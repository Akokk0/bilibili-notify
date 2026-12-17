/**
 * per-UP 灵动岛草稿投影 —— 把 Subscription 的 `overrides` + `specialViewers`
 * 映射成「扁平 code 结构」,使 walkTreeDiff 产出的 dot-path 与 FIELD_LABELS 的
 * code 对齐(section 分组 / 值格式化 / `[data-code]` 跳转锚点全部命中)。
 *
 * 对齐规则与全局灵动岛(Rules.tsx 的 islandDraft/islandBaseline)一致:
 * - **code 无前缀的 slice 打平**(filters):字段直接作为顶层 key(blockKeywords …)。
 * - cardStyle / cardSkin 不在此投影 —— 卡片覆盖已迁到 /cards 页,由 Cards 的
 *   灵动岛(pageKey "cards")独立跟踪。
 * - **code 带前缀的 slice 保 nested**(imageGroup / schedule / liveStart / liveStreaming / superchat / membership / templates / ai):
 *   整段挂在对应 key 下,walkTreeDiff 递归出 `schedule.X` / `liveStart.X` / `liveStreaming.X` / `superchat.minAmount` /
 *   `membership.minRank.guard` / `templates.X` / `ai.X`。
 * - `specialViewers` 作为整数组叶子(walkTreeDiff 把数组当叶子整体比较)。
 *
 * `overrides.features` 不在此页编辑(由 UP 对话框管理),刻意排除。
 */

import type { OverridesShape, SpecialViewer } from "../../types/domain";
import { ruleOverrides } from "./rule-fields";

export function projectPerUpIsland(
	overrides: OverridesShape,
	specialViewers: SpecialViewer[],
): Record<string, unknown> {
	const { filters, imageGroup, ...rules } = ruleOverrides(overrides);
	// 空对象让开关整段图集时仍按每一格报告差异。
	return { ...filters, ...rules, imageGroup: imageGroup ?? {}, specialViewers };
}
