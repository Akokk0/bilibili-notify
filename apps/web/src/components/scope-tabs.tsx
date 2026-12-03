import { useT } from "../i18n";

/**
 * 作用域切换条 —— 「全局 / 全部 UP」+ 已定制 UP 的 tab + 「添加 UP」下拉。
 *
 * 纯展示组件,全 prop 驱动(scope / onChange / tabSubs / availableSubs /
 * onAddSub / onRemoveSub / overridesCountFor),不绑定任何具体的覆盖语义 ——
 * 由调用方(Rules 全量 overrides / Cards 仅卡片 overrides)各自计算 tab 列表与
 * 计数,从而在同一 Subscription.overrides 上各管各的切片。
 */

import { creatorAccountLabel } from "@bilibili-notify/contract";
import {
	ADD_LANGUAGE,
	Avatar,
	EmptyNote,
	Icon,
	IconButton,
	MenuItem,
	Pill,
	PopoverShell,
	SELECTED_LANGUAGE,
	TAB_ACTIVE_LANGUAGE,
	TAB_IDLE_LANGUAGE,
	TabBarShell,
	TabButton,
	useDismiss,
} from "@bilibili-notify/ui";
import { useRef, useState } from "react";
import { type Identity, type Subscription, subscriptionIdentityOf } from "../types/domain";
// 不走 pages/subscriptions/helpers —— 组件层反向 import 页面层是圈套。
import { displayName, profileAvatarUrl, subscriptionColor } from "../utils/creator-display";

/** "__global" = 全局默认;其余 = subscription.id。 */
export type Scope = "__global" | string;

/**
 * 收哪些订阅由调用方定:高级规则页全收(ADR-0019 决策 64),卡片页第一版只收 B 站订阅(卡片页的
 * 按 UP 预览放到 ⑤ 再定),调用方先筛过。泛型让回调拿到调用方传进来的那个类型。
 */
export interface ScopeTabsProps<S extends Subscription = Subscription> {
	scope: Scope;
	onChange: (next: Scope) => void;
	tabSubs: S[];
	availableSubs: S[]; // candidates for "添加 UP" dropdown
	onAddSub: (id: string) => void;
	onRemoveSub: (id: string) => void;
	overridesCountFor: (sub: S) => number;
	/**
	 * 拓展订阅的平台名(清单里的叫法)。拓展订阅没有 uid,「是谁」那一小行写「平台名 · 外部 id」
	 * (ADR-0019 决策 73 的口径);调用方在取不到来源时回退到来源键(同决策 10)。
	 */
	platformOf: (identity: Identity) => {
		label: string;
		externalIdNoun?: string;
		displayIdNoun?: string;
		colorByExternalId?: boolean;
	};
	/** 自定义提示语(右侧)。默认走 Rules 文案;Cards 传卡片专属文案。 */
	globalHint?: string;
	perUpHint?: (sub: S | undefined) => React.ReactNode;
}

export function ScopeTabs<S extends Subscription>({
	scope,
	onChange,
	tabSubs,
	availableSubs,
	onAddSub,
	onRemoveSub,
	overridesCountFor,
	platformOf,
	globalHint,
	perUpHint,
}: ScopeTabsProps<S>) {
	const tx = useT();
	const [adding, setAdding] = useState(false);
	const dropdownRef = useRef<HTMLDivElement | null>(null);

	useDismiss(dropdownRef, () => setAdding(false), { enabled: adding });

	const isGlobal = scope === "__global";
	const platformFor = (identity: Identity) => platformOf(identity);
	const focused = tabSubs.find((s) => s.id === scope);
	const focusedIdentity = focused === undefined ? undefined : subscriptionIdentityOf(focused);
	const focusedIdLabel = focusedIdentity
		? creatorAccountLabel(
				focusedIdentity,
				platformFor(focusedIdentity),
				focused?.cachedProfile?.displayId,
			)
		: undefined;

	return (
		<TabBarShell>
			{/* 全局。与 AI 页那条 tab 用的是同一个按钮原语 —— 观感只有一处定义,改不散。 */}
			<TabButton
				active={isGlobal}
				onClick={() => onChange("__global")}
				icon={<Icon.bell size={14} />}
				code="default"
			>
				{tx("sourceUi.components.scope.tabs.ScopeTabs.1")}
			</TabButton>

			{tabSubs.length > 0 ? <span className="mx-0.5 h-5.5 w-px bg-bn-border" /> : null}

			{/* per-UP tabs (仅显示已定制 + 客户端临时添加的) */}
			{tabSubs.map((sub) => {
				const active = scope === sub.id;
				const color = subscriptionColor(sub, platformFor(sub.identity));
				const count = overridesCountFor(sub);
				return (
					<div
						key={sub.id}
						// 挂点与同条 tab 条上的 TabButton 同口径(tab 家族,曾是 btn)——此前
						// 「全局 / 全部 UP」有挂点、紧挨着的 per-UP tab 一个都没有,皮肤改样式
						// 时一条 tab 里第一颗变了、后面几颗没变,并排摆着。观感也整句吃
						// TAB_*_LANGUAGE —— 曾自配「白卡 + 粉描边」,与「全局」的实心块在同
						// 一条 tab 上摆着两种选中态(左右内距不对称留着:右侧装移除钮)。
						data-bn={active ? "tab tab-active" : "tab"}
						className={`flex items-center gap-1.5 rounded-lg py-1.5 pl-3 pr-1.5 text-bn-sm font-bold transition ${
							active ? TAB_ACTIVE_LANGUAGE : TAB_IDLE_LANGUAGE
						}`}
					>
						<button
							type="button"
							onClick={() => onChange(sub.id)}
							className="flex items-center gap-1.5"
						>
							<Avatar
								name={displayName(sub, platformFor(sub.identity))}
								color={color}
								size={18}
								url={profileAvatarUrl(sub.cachedProfile)}
							/>
							<span
								className="max-w-35 truncate"
								title={displayName(sub, platformFor(sub.identity))}
							>
								{displayName(sub, platformFor(sub.identity))}
							</span>
							{count > 0 ? (
								// 选中态换 on-solid:实心粉底上的粉徽章读不出来;白纱 + 白字与
								// 旁边标签同等可读(同 TabButton 小码那段对比度账的结论)。
								<Pill
									color={active ? "var(--color-bn-on-solid)" : "var(--color-bn-inactive)"}
									subtle
									size="sm"
								>
									{count}
								</Pill>
							) : null}
						</button>
						{/* 曾是站里最后一颗手写的图标钮(收编 23 处后的漏网)。选中 tab 是实心
						    粉块 —— 常规 tone 的 tertiary 灰字压上去读不出来,走 scrim 档(压在
						    强底/图片上的那一档,连静态字色一起换 on-solid);闲置 tab 回常规
						    neutral:平时安静、hover 才出反馈,IconButton 的既定哲学。 */}
						<IconButton
							icon={<Icon.close size={11} />}
							label={tx("sourceUi.components.scope.tabs.label.2", {
								value1: displayName(sub, platformFor(sub.identity)),
							})}
							size="xs"
							tone="neutral"
							surface={active ? "scrim" : undefined}
							onClick={(e) => {
								e.stopPropagation();
								onRemoveSub(sub.id);
							}}
						/>
					</div>
				);
			})}

			{/* 添加 UP 按钮 + 下拉。虚线=空位语汇,挂专词 `add-slot` 而非 `btn`(皮肤的
			    按钮实底会把「还能再加一个」画成真按钮);闲置观感整句吃 ADD_LANGUAGE ——
			    此前 hover 只加深文字,与家族的「粉描边+粉纱」不是一路(2026-08-30 主人
			    点名统一);展开态说全站统一的选中语汇 —— 曾是自配的 pink/40 + /6 纱。 */}
			<div className="relative" ref={dropdownRef}>
				<button
					type="button"
					onClick={() => setAdding((v) => !v)}
					title={tx("sourceUi.components.scope.tabs.title.3")}
					data-bn="add-slot"
					className={`flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-bn-sm font-semibold ${
						adding ? `${SELECTED_LANGUAGE} transition` : ADD_LANGUAGE
					}`}
				>
					<Icon.plus size={13} />
					{tx("sourceUi.components.scope.tabs.ScopeTabs.4")}
				</button>
				{adding ? (
					<PopoverShell layer="nav" variant="flush" className="min-w-60">
						<div className="border-b border-bn-border-subtle px-3 pb-1.5 pt-2 text-bn-xs font-bold uppercase tracking-wider text-bn-text-tertiary">
							{tx("sourceUi.components.scope.tabs.ScopeTabs.5")}
						</div>
						{availableSubs.length === 0 ? (
							<EmptyNote size="sm" className="m-2">
								{tx("sourceUi.components.scope.tabs.ScopeTabs.6")}
							</EmptyNote>
						) : (
							<div className="max-h-72 overflow-y-auto py-1">
								{availableSubs.map((sub) => {
									const color = subscriptionColor(sub, platformFor(sub.identity));
									const identity = subscriptionIdentityOf(sub);
									return (
										<MenuItem
											key={sub.id}
											onClick={() => {
												onAddSub(sub.id);
												setAdding(false);
											}}
										>
											<Avatar
												name={displayName(sub, platformFor(sub.identity))}
												color={color}
												size={28}
												url={profileAvatarUrl(sub.cachedProfile)}
											/>
											<div className="min-w-0 flex-1">
												<div className="truncate text-bn-sm font-bold text-bn-text-primary">
													{displayName(sub, platformFor(sub.identity))}
												</div>
												<div className="text-bn-2xs text-bn-text-tertiary tabular-nums">
													{creatorAccountLabel(
														identity,
														platformFor(identity),
														sub.cachedProfile?.displayId,
													)}
												</div>
											</div>
										</MenuItem>
									);
								})}
							</div>
						)}
						<button
							type="button"
							onClick={() => setAdding(false)}
							className="block w-full border-t border-bn-border-subtle py-2 text-center text-bn-xs text-bn-text-tertiary hover:text-bn-text-primary"
						>
							{tx("subs.new.cancel")}
						</button>
					</PopoverShell>
				) : null}
			</div>

			<div className="flex-1" />
			<div className="px-2 text-bn-xs text-bn-text-tertiary">
				{isGlobal ? (
					(globalHint ?? tx("sourceUi.components.scope.tabs.ScopeTabs.7"))
				) : perUpHint ? (
					perUpHint(tabSubs.find((s) => s.id === scope))
				) : (
					<>
						{tx("sourceUi.components.scope.tabs.ScopeTabs.8")}
						<b className="text-bn-pink tabular-nums">{focusedIdLabel}</b>
						{tx("sourceUi.components.scope.tabs.ScopeTabs.9")}
					</>
				)}
			</div>
		</TabBarShell>
	);
}
