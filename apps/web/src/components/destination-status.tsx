import type { ConnectionView, DestinationStatusResponse } from "@bilibili-notify/contract";
import { HintNote, Icon, IconButton, StatusDot } from "@bilibili-notify/ui";
import { useQuery } from "@tanstack/react-query";
import { useRef } from "react";
import { useT } from "../i18n";
import { api } from "../services/api";
import { errorTextOf } from "../services/error-text";
import type { PushTarget } from "../types/domain";

export function DestinationStatusPanel({
	target,
	connection,
	canQuery,
}: {
	target: PushTarget;
	connection: ConnectionView | undefined;
	canQuery: boolean;
}) {
	const t = useT();
	const name = target.name || (target.kind === "session" ? target.address : target.id);
	const force = useRef(false);
	const enabled =
		target.enabled && !!connection?.enabled && !connection.settingsIssues?.length && canQuery;
	const query = useQuery({
		queryKey: [
			"target-status",
			target.id,
			target.kind === "session" ? [target.address, target.parentAddress] : null,
			connection?.id,
			connection?.settings,
			enabled,
		],
		queryFn: () => {
			const suffix = force.current ? "?refresh=1" : "";
			force.current = false;
			return api.get<DestinationStatusResponse>(`/api/targets/${target.id}/status${suffix}`);
		},
		enabled,
		retry: false,
		staleTime: 30_000,
		refetchInterval: 60_000,
	});
	const role = query.data?.status?.role;
	const usage = query.data?.status?.atAllUsage;
	const roleLabel =
		role?.state !== "known"
			? t("targets.status.unknown")
			: role.value === "owner"
				? t("targets.status.owner")
				: role.value === "admin"
					? t("targets.status.admin")
					: t("targets.status.member");
	const usageLabel =
		usage?.state === "used"
			? query.isError
				? t("targets.status.recordedUse")
				: t("targets.status.used")
			: usage?.state === "exhausted"
				? t("targets.status.exhausted")
				: usage?.state === "indeterminate"
					? t("targets.status.indeterminate")
					: query.isError
						? t("targets.status.noRecordedUse")
						: t("targets.status.notRecorded");
	const rolePrefix =
		query.isError && role?.state === "known"
			? t("targets.status.lastConfirmed")
			: t("targets.status.role");
	const roleTitle =
		role?.state === "known"
			? `${rolePrefix} · ${role.checkedAt}`
			: role?.reason
				? `${rolePrefix} · ${role.reason}`
				: rolePrefix;
	return (
		<section
			aria-label={t("targets.status.region", { name })}
			aria-busy={query.isFetching}
			className="inline-flex max-w-full flex-wrap items-center gap-1.5"
		>
			<h4 className="sr-only">{t("targets.status.title")}</h4>
			<span
				className="inline-flex items-center gap-1.5 rounded-bn-xs bg-bn-surface-muted/75 px-2 py-0.5 text-bn-xs font-medium text-bn-text-secondary"
				title={roleTitle}
			>
				<StatusDot kind={role?.state === "known" ? "ok" : "pending"} size="sm" />
				<span className="sr-only">{rolePrefix}：</span>
				<span>{roleLabel}</span>
			</span>
			{usage ? (
				<span
					className="inline-flex items-center gap-1.5 rounded-bn-xs bg-bn-surface-muted/75 px-2 py-0.5 text-bn-xs font-medium text-bn-text-secondary"
					title={`${query.isError ? t("targets.status.lastUsage", { date: usage.date }) : t("targets.status.atAllUsage")} · ${t("targets.status.usageHint")}`}
				>
					{query.isError ? (
						<span className="text-bn-text-tertiary">
							{t("targets.status.lastUsage", { date: usage.date })}
						</span>
					) : (
						<span className="sr-only">{t("targets.status.atAllUsage")}：</span>
					)}
					<span>{usageLabel}</span>
				</span>
			) : null}
			<IconButton
				size="sm"
				tone="neutral"
				icon={
					<Icon.refresh
						size={12}
						className={query.isFetching ? "bn-spin motion-reduce:animate-none" : ""}
					/>
				}
				disabled={!enabled || query.isFetching}
				label={t("targets.status.refreshFor", { name })}
				title={query.isFetching ? t("targets.status.refreshing") : t("targets.status.refresh")}
				onClick={() => {
					force.current = true;
					void query.refetch();
				}}
			/>
			{!enabled ? (
				<p className="m-0 basis-full text-bn-2xs leading-snug text-bn-text-tertiary">
					{!target.enabled || !connection?.enabled
						? t("targets.status.disabled")
						: t("targets.status.unavailable")}
				</p>
			) : null}
			{role?.state === "unknown" && role.reason ? (
				<p className="m-0 basis-full text-bn-2xs leading-snug text-bn-text-tertiary">
					{role.reason}
				</p>
			) : null}
			{query.isError ? (
				<HintNote className="mt-1 w-full basis-full">
					{t("targets.status.readFailed")}：{errorTextOf(query.error)}
				</HintNote>
			) : null}
		</section>
	);
}
