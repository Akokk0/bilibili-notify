import type { StatsSoloRoastResponse, StatsSoloRoastResult } from "@bilibili-notify/contract";
import { Avatar, StatusDot } from "@bilibili-notify/ui";
import { useMutation } from "@tanstack/react-query";
import { useEffect } from "react";
import { useT } from "../../i18n";
import { api } from "../../services/api";
import { localTzOffset } from "../../services/stats";
import { RoastPushBox } from "./RoastPushBox";
import { RoastShell, roastError } from "./RoastShell";

/**
 * 单 UP 的 AI 锐评。
 *
 * 与榜单版是**两张不同的卡**,不是同一张的变体:榜单讲「谁比谁强」,离开对照组
 * 就不成立;这张只就这位 UP 自己的数据说话。所以后端也是两个端点、两套提示词。
 *
 * 两支订阅都行,按订阅 id 请求(ADR-0020 决策 18)。
 */
export function SoloRoastCard({
	subscriptionId,
	name,
	color,
	avatar,
	days,
}: {
	subscriptionId: string;
	name: string;
	color: string;
	avatar?: string;
	days: number;
}) {
	const tx = useT();

	const roast = useMutation<StatsSoloRoastResponse>({
		// tz 同 RoastCard:漏了服务端就按 UTC 重算 overview,模型看到的不是屏幕上那份数。
		// 订阅 id 编码进路径:它是一整段路径参数,原样拼的话里面的字符会改写路径。
		mutationFn: () =>
			api.post<StatsSoloRoastResponse>(
				`/api/stats/roast/${encodeURIComponent(subscriptionId)}?days=${days}&tz=${localTzOffset()}`,
				{},
			),
	});

	// 换时间范围要清掉上一份结论:组件的 key 只含订阅 id,切 days 不会重挂载,
	// 30 日的评分会原样留在写着「近7日」的卡里。
	const reset = roast.reset;
	// biome-ignore lint/correctness/useExhaustiveDependencies: 就是要在 days 变化时清掉
	useEffect(() => {
		reset();
	}, [days, reset]);

	const result: StatsSoloRoastResult | undefined = roast.data?.result;

	return (
		<RoastShell
			title={tx("panelUi.pages.stats.SoloRoastCard.1", { value0: name })}
			subtitle={tx("panelUi.pages.stats.SoloRoastCard.2", { value0: days })}
			pendingText={tx("panelUi.pages.stats.SoloRoastCard.3")}
			isPending={roast.isPending}
			err={roastError(roast)}
			onRun={() => roast.mutate()}
			idle={
				<>
					{tx("panelUi.pages.stats.SoloRoastCard.4")}
					<b className="text-bn-text-primary">{name}</b> {tx("panelUi.pages.stats.SoloRoastCard.5")}
					{days} {tx("panelUi.pages.stats.SoloRoastCard.6")}
				</>
			}
		>
			{result ? (
				<div className="grid gap-4 lg:grid-cols-[1.15fr_1fr]">
					<div className="flex flex-col gap-3">
						<div className="flex items-start gap-3">
							<Avatar name={name} color={color} size={44} url={avatar} />
							<div className="min-w-0 flex-1">
								<div className="truncate text-bn-base font-bold text-bn-text-primary">{name}</div>
								<div className="mt-1 text-bn-sm leading-relaxed text-bn-text-tertiary">
									{result.verdict}
								</div>
							</div>
						</div>
						{result.highlights.length ? (
							<div className="flex flex-col gap-1.5">
								{result.highlights.map((h) => (
									<div key={h.label} className="flex gap-2 text-bn-sm leading-relaxed">
										<StatusDot size="sm" color={color} className="mt-1.5" />
										<div>
											<b className="text-bn-text-primary">{h.label}</b>{" "}
											<span className="text-bn-text-tertiary">{h.comment}</span>
										</div>
									</div>
								))}
							</div>
						) : null}
						{result.pushText ? (
							<RoastPushBox
								days={days}
								label={tx("panelUi.pages.stats.SoloRoastCard.7")}
								text={result.pushText}
								payload={{ kind: "solo", result }}
							/>
						) : null}
					</div>

					<div className="flex flex-col justify-center rounded-bn-card border border-bn-border-subtle p-4">
						<div className="text-bn-sm font-bold text-bn-text-primary">
							{tx("panelUi.pages.stats.SoloRoastCard.8")}
						</div>
						<div className="mb-3 text-bn-2xs text-bn-text-secondary">
							{tx("panelUi.pages.stats.SoloRoastCard.9", { count: days })}
						</div>
						<div className="mb-2 flex items-baseline gap-1.5">
							<span className="tabular-nums text-bn-hero font-bold leading-none" style={{ color }}>
								{result.score}
							</span>
							<span className="text-bn-sm text-bn-text-secondary">/ 100</span>
						</div>
						<div className="h-3 overflow-hidden rounded-full bg-bn-code-bg">
							<div
								className="h-full rounded-full"
								style={{ width: `${result.score}%`, background: color }}
							/>
						</div>
					</div>
				</div>
			) : null}
		</RoastShell>
	);
}
