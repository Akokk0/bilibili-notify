import type { JevModelsResponse, JevTestResponse } from "@bilibili-notify/contract";
import {
	JEV_DEFAULT_BASE_URL,
	JEV_DEFAULT_MODEL,
	JEV_HIGH_CONFIDENCE_THRESHOLD,
} from "@bilibili-notify/internal/ai";
import {
	ArrayEditor,
	Btn,
	DraftSecretInput,
	EmptyNote,
	ErrorNote,
	GlassBox,
	HintNote,
	Icon,
	Pill,
	TArea,
	TInput,
	ToneChip,
} from "@bilibili-notify/ui";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { Field } from "../../components/forms";
import { AI_PURPLE } from "../../config/colors";
import { useT } from "../../i18n";
import { api } from "../../services/api";
import type { AiSettingsDraft } from "../../types/globals";

type JevDraftSettings = AiSettingsDraft["jev"];

function credentialPayload(jev: JevDraftSettings) {
	return {
		...(typeof jev.apiKey === "string" ? { apiKey: jev.apiKey } : {}),
		baseUrl: jev.baseUrl.trim(),
	};
}

export function JevSettings({
	jev,
	saved,
	onChange,
}: {
	jev: JevDraftSettings;
	saved?: JevDraftSettings;
	onChange: (next: JevDraftSettings) => void;
}) {
	const tx = useT();
	const [sampleText, setSampleText] = useState("");
	const [testRules, setTestRules] = useState<string[]>([]);

	const fetchModels = useMutation({
		mutationFn: () => api.post<JevModelsResponse>("/api/ai/jev/models", credentialPayload(jev)),
	});

	const runTest = useMutation({
		mutationFn: () =>
			api.post<JevTestResponse>("/api/ai/jev/test", {
				text: sampleText,
				rules: testRules.map((r) => r.trim()).filter(Boolean),
				...credentialPayload(jev),
				model: jev.model.trim() || JEV_DEFAULT_MODEL,
			}),
	});

	const activeRules = testRules.map((r) => r.trim()).filter(Boolean);
	const canRunTest = sampleText.trim().length > 0 && activeRules.length > 0 && !runTest.isPending;

	return (
		<div className="flex flex-col gap-4">
			<GlassBox
				title={tx("jev.serviceTitle")}
				subtitle={tx("jev.serviceSubtitle")}
				accent={AI_PURPLE}
				icon={<Icon.filter size={14} />}
				badge="jev"
			>
				<HintNote className="mb-3">{tx("jev.serviceNote")}</HintNote>
				<Field code="ai.jev.apiKey" full>
					<DraftSecretInput
						value={jev.apiKey}
						saved={saved?.apiKey}
						onChange={(apiKey) => onChange({ ...jev, apiKey })}
					/>
				</Field>
				<Field code="ai.jev.model" full>
					<div className="flex flex-col gap-2">
						<div className="flex flex-wrap items-center gap-2">
							<div className="min-w-0 flex-1">
								<TInput
									value={jev.model}
									onChange={(model) => onChange({ ...jev, model })}
									placeholder={JEV_DEFAULT_MODEL}
									mono
								/>
							</div>
							<Btn
								size="sm"
								variant="outline"
								disabled={fetchModels.isPending}
								onClick={() => fetchModels.mutate()}
							>
								<Icon.refresh size={13} />
								{fetchModels.isPending ? tx("jev.fetchingModels") : tx("jev.fetchModels")}
							</Btn>
						</div>
						{fetchModels.error ? <ErrorNote>{fetchModels.error.message}</ErrorNote> : null}
						{fetchModels.data ? (
							fetchModels.data.models.length > 0 ? (
								<div className="flex flex-wrap gap-1.5">
									{fetchModels.data.models.map((item) => (
										<ToneChip
											key={item.name}
											tone={AI_PURPLE}
											active={jev.model.trim() === item.name}
											onClick={() => onChange({ ...jev, model: item.name })}
										>
											<span className="font-mono">{item.name}</span>
											{item.description ? (
												<span className="text-bn-text-tertiary"> · {item.description}</span>
											) : null}
										</ToneChip>
									))}
								</div>
							) : (
								<EmptyNote size="sm">{tx("jev.noModels")}</EmptyNote>
							)
						) : null}
					</div>
				</Field>
				<Field code="ai.jev.baseUrl" full>
					<TInput
						value={jev.baseUrl}
						onChange={(baseUrl) => onChange({ ...jev, baseUrl })}
						placeholder={JEV_DEFAULT_BASE_URL}
						mono
					/>
				</Field>
			</GlassBox>

			<div data-testid="jev-test-panel">
				<GlassBox
					title={tx("jev.testTitle")}
					subtitle={tx("jev.testSubtitle")}
					accent={AI_PURPLE}
					icon={<Icon.search size={14} />}
					badge="test"
				>
					<div className="flex flex-col gap-3">
						<div>
							<div className="mb-1 text-bn-sm font-semibold text-bn-text-primary">
								{tx("jev.sampleTextLabel")}
							</div>
							<TArea
								value={sampleText}
								onChange={setSampleText}
								rows={3}
								placeholder={tx("jev.sampleTextPlaceholder")}
							/>
						</div>
						<div>
							<div className="mb-1 text-bn-sm font-semibold text-bn-text-primary">
								{tx("jev.testRulesLabel")}
							</div>
							<ArrayEditor
								value={testRules}
								onChange={setTestRules}
								placeholder={tx("semanticFilter.rulePlaceholder")}
							/>
						</div>
						<div className="flex flex-wrap items-center gap-3">
							<Btn
								size="sm"
								variant="primary"
								disabled={!canRunTest}
								onClick={() => runTest.mutate()}
							>
								{runTest.isPending ? tx("jev.runningTest") : tx("jev.runTest")}
							</Btn>
							<span className="text-bn-xs text-bn-text-secondary">
								{tx("jev.verdictThreshold", {
									threshold: String(JEV_HIGH_CONFIDENCE_THRESHOLD),
								})}
							</span>
						</div>
						{runTest.error ? <ErrorNote>{runTest.error.message}</ErrorNote> : null}
						{runTest.data ? (
							<div className="rounded-lg border border-bn-border-subtle bg-bn-surface-muted p-3">
								<div className="mb-2 flex flex-wrap items-center justify-between gap-2">
									<div className="flex items-center gap-2">
										<Pill
											color={
												runTest.data.blocked ? "var(--color-bn-pink)" : "var(--color-bn-success)"
											}
											subtle
											size="sm"
										>
											{runTest.data.blocked ? tx("jev.verdictBlocked") : tx("jev.verdictPass")}
										</Pill>
										<span className="font-mono text-bn-xs text-bn-text-tertiary">
											{runTest.data.model}
										</span>
									</div>
									{runTest.data.usage ? (
										<span className="text-bn-xs text-bn-text-tertiary tabular-nums">
											{tx("jev.usage", {
												input: String(runTest.data.usage.inputTokens),
												output: String(runTest.data.usage.outputTokens),
											})}
										</span>
									) : null}
								</div>
								<ul className="space-y-1.5">
									{runTest.data.results.map((item, idx) => (
										<li
											// oxlint-disable-next-line react/no-array-index-key -- 试判结果与提交条件数组按序号一一对应
											key={idx}
											className="flex items-center justify-between gap-3 text-bn-xs"
										>
											<span className="min-w-0 flex-1 text-bn-text-primary">{item.rule}</span>
											<Pill
												color={item.matched ? "var(--color-bn-pink)" : "var(--color-bn-inactive)"}
												subtle
												size="sm"
											>
												{item.score.toFixed(2)}
											</Pill>
										</li>
									))}
								</ul>
							</div>
						) : null}
					</div>
				</GlassBox>
			</div>
		</div>
	);
}
