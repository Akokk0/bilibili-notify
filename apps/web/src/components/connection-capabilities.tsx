import type {
	CapabilitySupport,
	ConnectionCapabilities,
	ConnectionCapabilitiesMap,
	ConnectionView,
} from "@bilibili-notify/contract";
import { Btn, HintNote, TriStateChip, TriStateMark, useTriStateTexts } from "@bilibili-notify/ui";
import { useQuery } from "@tanstack/react-query";
import { useT } from "../i18n";
import { api } from "../services/api";

export function ConnectionCapabilitiesPanel({ connection }: { connection: ConnectionView }) {
	const t = useT();
	const texts = useTriStateTexts();
	const query = useQuery({
		queryKey: ["connection-capabilities", connection.id, connection.settings, connection.enabled],
		queryFn: () => api.get<ConnectionCapabilitiesMap>("/api/connections/capabilities"),
		staleTime: 30_000,
		retry: false,
	});
	const caps = query.data?.[connection.id];
	const items: Array<[keyof ConnectionCapabilities, string]> = [
		["atAll", t("targets.capabilities.atAll")],
		["nativeShare", t("targets.capabilities.nativeShare")],
		["image", t("targets.capabilities.image")],
		["imageGroup", t("targets.capabilities.imageGroup")],
		["forward", t("targets.capabilities.forward")],
		["audio", t("targets.capabilities.audio")],
		["markdown", t("targets.capabilities.markdown")],
		["inbound", t("targets.capabilities.inbound")],
	];
	return (
		<div className="mt-4 border-t border-bn-border-subtle pt-3.5">
			<div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
				<h3 className="text-bn-xs font-semibold tracking-tight text-bn-text-secondary">
					{t("targets.capabilities.title")}
				</h3>
				<div
					className="flex flex-wrap items-center gap-3 text-bn-2xs text-bn-text-tertiary"
					aria-hidden="true"
				>
					{(["supported", "unsupported", "unknown"] as const).map((state) => (
						<span key={state} className="inline-flex items-center gap-1">
							<TriStateMark state={state} size={11} />
							<span>{texts[state]}</span>
						</span>
					))}
				</div>
			</div>
			<ul
				aria-label={t("targets.capabilities.title")}
				aria-busy={query.isFetching}
				className="m-0 flex list-none flex-wrap items-center gap-x-5 gap-y-2.5 p-0"
			>
				{items.map(([key, label]) => {
					const support: CapabilitySupport | undefined = caps?.[key];
					const state =
						support?.state === "supported" || support?.state === "unsupported"
							? support.state
							: "unknown";
					const reason = support && "reason" in support ? support.reason : undefined;
					return (
						<li
							key={key}
							className={
								reason ? "inline-flex cursor-help items-center" : "inline-flex items-center"
							}
							aria-label={`${label}：${texts[state]}`}
							// oxlint-disable-next-line jsx-a11y/role-supports-aria-props -- aria-description 是全局属性，为状态补充不可用的原因。
							aria-description={reason}
						>
							<TriStateChip label={label} state={state} description={reason} />
						</li>
					);
				})}
			</ul>
			{query.isError ? (
				<HintNote className="mt-3">
					{t("targets.capabilities.readFailed")}{" "}
					<Btn
						size="sm"
						variant="ghost"
						onClick={() => void query.refetch()}
						disabled={query.isFetching}
					>
						{t("targets.status.refresh")}
					</Btn>
				</HintNote>
			) : null}
		</div>
	);
}
