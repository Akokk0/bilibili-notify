import type { AiUsageSceneRowView, AiUsageSummaryView } from "@bilibili-notify/contract";
import {
	Btn,
	ConfirmDialog,
	EmptyNote,
	ErrorNote,
	GlassBox,
	Icon,
	LoadingBlock,
} from "@bilibili-notify/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { AI_PURPLE } from "../../config/colors";
import { useT, useTextOptions } from "../../i18n";
import { clearAiUsage, getAiUsage } from "../../services/api";
import { errorTextOf } from "../../services/error-text";

const QUERY_KEY = ["ai-usage"] as const;
const RANGES = [7, 30] as const;
const tokensOf = (row: AiUsageSummaryView) => row.inputTokens + row.outputTokens;

export function UsagePanel() {
	const tx = useT();
	const { locale } = useTextOptions();
	const [days, setDays] = useState<(typeof RANGES)[number]>(7);
	const [confirmClear, setConfirmClear] = useState(false);
	const client = useQueryClient();
	const usage = useQuery({ queryKey: [...QUERY_KEY, days], queryFn: () => getAiUsage(days) });
	const clear = useMutation({
		mutationFn: () => clearAiUsage(),
		onSuccess: () => client.resetQueries({ queryKey: QUERY_KEY }),
	});
	const numbers = new Intl.NumberFormat(locale);
	const percentages = new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 1 });
	const dates = new Intl.DateTimeFormat(locale, {
		month: "short",
		day: "numeric",
		timeZone: "UTC",
	});
	const cacheRate = (row: AiUsageSummaryView) =>
		row.cacheHitRate === null
			? tx("aiSettings.usage.cacheUnknown")
			: percentages.format(row.cacheHitRate);
	const sceneLabels: Record<AiUsageSceneRowView["scene"], string> = {
		post: tx("aiSettings.usage.scene.post"),
		liveSummary: tx("aiSettings.usage.scene.liveSummary"),
		chat: tx("aiSettings.usage.scene.chat"),
		testPush: tx("aiSettings.usage.scene.testPush"),
		title: tx("aiSettings.usage.scene.title"),
		other: tx("aiSettings.usage.scene.other"),
	};
	const { data } = usage;
	const maximum = Math.max(1, ...(data?.daily.map(tokensOf) ?? []));
	const stats = data && [
		[tx("aiSettings.usage.calls"), numbers.format(data.summary.calls)],
		[tx("aiSettings.usage.totalTokens"), numbers.format(tokensOf(data.summary))],
		[tx("aiSettings.usage.cacheRate"), cacheRate(data.summary)],
		[tx("aiSettings.usage.reasoning"), numbers.format(data.summary.reasoningTokens)],
	];
	const title = tx("aiSettings.usage.title");

	return (
		<section aria-label={title}>
			<GlassBox
				title={title}
				subtitle={tx("aiSettings.usage.subtitle")}
				accent={AI_PURPLE}
				icon={<Icon.database size={14} />}
				responsiveHeader
				right={
					<fieldset className="flex flex-wrap items-center gap-1.5">
						<legend className="sr-only">{tx("aiSettings.usage.rangeLabel")}</legend>
						{RANGES.map((range) => (
							<Btn
								key={range}
								size="sm"
								variant={days === range ? "primary" : "outline"}
								aria-pressed={days === range}
								onClick={() => setDays(range)}
							>
								{tx("aiSettings.usage.range", { count: range })}
							</Btn>
						))}
					</fieldset>
				}
			>
				{clear.isError && <ErrorNote>{errorTextOf(clear.error)}</ErrorNote>}
				{usage.isPending ? (
					<LoadingBlock variant="inset" label={tx("aiSettings.usage.loading")} />
				) : usage.isError ? (
					<ErrorNote>{errorTextOf(usage.error)}</ErrorNote>
				) : data && data.summary.calls > 0 && stats ? (
					<div className="space-y-5">
						<dl className="grid grid-cols-2 gap-x-6 gap-y-4 border-b border-bn-border-subtle pb-4 sm:grid-cols-4">
							{stats.map(([label, value]) => (
								<div key={label} className="min-w-0">
									<dt className="text-bn-xs text-bn-text-secondary">{label}</dt>
									<dd className="mt-1 break-words text-bn-xl font-semibold tabular-nums text-bn-text-primary">
										{value}
									</dd>
								</div>
							))}
						</dl>
						<div className="grid gap-5 lg:grid-cols-2">
							<table className="w-full self-start text-start text-bn-sm">
								<caption className="pb-2 text-start text-bn-base font-semibold text-bn-text-primary">
									{tx("aiSettings.usage.byScene")}
								</caption>
								<thead className="text-bn-xs text-bn-text-secondary">
									<tr>
										<th scope="col" className="text-start">
											{tx("aiSettings.usage.sceneLabel")}
										</th>
										<th scope="col" className="px-1 text-end">
											{tx("aiSettings.usage.calls")}
										</th>
										<th scope="col" className="px-1 text-end">
											{tx("aiSettings.usage.tokens")}
										</th>
										<th scope="col" className="text-end">
											{tx("aiSettings.usage.cacheRateShort")}
										</th>
									</tr>
								</thead>
								<tbody className="tabular-nums text-bn-text-primary">
									{data.scenes.map((row) => (
										<tr key={row.scene} className="border-b border-bn-border-subtle">
											<th scope="row" className="py-1.5 text-start font-medium">
												{sceneLabels[row.scene]}
											</th>
											<td className="px-1 text-end">{numbers.format(row.calls)}</td>
											<td className="px-1 text-end">{numbers.format(tokensOf(row))}</td>
											<td className="text-end">{cacheRate(row)}</td>
										</tr>
									))}
								</tbody>
							</table>
							<div className="min-w-0">
								<h3 className="pb-2 text-bn-base font-semibold text-bn-text-primary">
									{tx("aiSettings.usage.daily")}
								</h3>
								<ul className="max-h-52 overflow-y-auto text-bn-sm tabular-nums">
									{[...data.daily].reverse().map((row) => (
										<li
											key={row.date}
											className="grid grid-cols-[5.5rem_minmax(0,1fr)_minmax(4rem,auto)] items-center gap-2 py-1"
										>
											<time dateTime={row.date} className="text-bn-text-secondary">
												{dates.format(new Date(row.date))}
											</time>
											<div
												aria-hidden="true"
												className="h-2 overflow-hidden rounded-bn-pill bg-bn-surface-muted"
											>
												<div
													className="h-full rounded-bn-pill bg-bn-purple"
													style={{ width: `${(tokensOf(row) / maximum) * 100}%` }}
												/>
											</div>
											<span className="text-end text-bn-text-primary">
												{numbers.format(tokensOf(row))}
											</span>
										</li>
									))}
								</ul>
							</div>
						</div>
						<div className="flex justify-end">
							<Btn
								size="sm"
								variant="danger-outline"
								disabled={clear.isPending}
								onClick={() => setConfirmClear(true)}
							>
								{tx("aiSettings.usage.clear")}
							</Btn>
						</div>
					</div>
				) : (
					<EmptyNote>{tx("aiSettings.usage.empty")}</EmptyNote>
				)}
			</GlassBox>
			{confirmClear && (
				<ConfirmDialog
					title={tx("aiSettings.usage.clear")}
					message={tx("aiSettings.usage.clearMessage")}
					confirmLabel={tx("aiSettings.usage.clearConfirm")}
					danger
					onCancel={() => setConfirmClear(false)}
					onConfirm={() => {
						setConfirmClear(false);
						clear.mutate();
					}}
				/>
			)}
		</section>
	);
}
