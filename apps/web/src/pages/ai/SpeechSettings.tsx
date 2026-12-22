import {
	DEEPSEEK_SPEECH_VOICES,
	isDeepSeekSpeechEndpoint,
	resolveAIProfile,
	resolveSpeechService,
	VOLCENGINE_ARK_SPEECH_RESOURCE_ID,
	VOLCENGINE_ARK_SPEECH_URL,
} from "@bilibili-notify/internal/ai";
import {
	Btn,
	DraftSecretInput,
	EmptyNote,
	ErrorNote,
	GlassBox,
	Icon,
	LoadingBlock,
	MonoChip,
	Picker,
	TInput,
} from "@bilibili-notify/ui";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Field } from "../../components/forms";
import { TargetExceptions } from "../../components/target-exceptions";
import { AI_PURPLE } from "../../config/colors";
import { useT } from "../../i18n";
import { api } from "../../services/api";
import { CONNECTIONS_QUERY, TARGETS_QUERY } from "../../services/list-queries";
import type { AiSettingsDraft } from "../../types/globals";
import { externalLinkClick } from "../../utils/externalLink";

const ARK_AGENT_PLAN_URL = "https://ark.volcengine.com/region:cn-beijing/subscription/agent-plan";
const ARK_VOICE_LIST_URL =
	"https://docs.volcengine.com/docs/doubao-voice/tone-list-3?lang=zh#%E8%B1%86%E5%8C%85%E8%AF%AD%E9%9F%B3%E5%90%88%E6%88%90%E6%A8%A1%E5%9E%8B2-0-%E9%9F%B3%E8%89%B2%E5%88%97%E8%A1%A8";

function originOf(value: string | undefined) {
	try {
		return new URL(value ?? "").origin;
	} catch {
		return undefined;
	}
}

type Speech = AiSettingsDraft["speech"];
export function SpeechSettings({
	ai,
	saved,
	onChange,
}: {
	ai: AiSettingsDraft;
	saved?: AiSettingsDraft;
	onChange: (speech: Speech) => void;
}) {
	const tx = useT();
	const { speech } = ai;
	const savedSpeech = saved?.speech;
	const profile = resolveAIProfile(ai);
	const savedProfile = saved ? resolveAIProfile(saved) : undefined;
	const service = resolveSpeechService(speech, profile);
	const savedService =
		savedSpeech && savedProfile && resolveSpeechService(savedSpeech, savedProfile);
	const targets = useQuery(TARGETS_QUERY);
	const connections = useQuery(CONNECTIONS_QUERY);
	const serviceId = JSON.stringify([
		service.provider,
		service.usesModelKey ? ai.activeProfile : null,
		service.baseUrl,
		service.model,
		service.voice,
	]);
	const preview = useMutation({
		mutationFn: (_id: string) => api.blob("/api/ai/speech/preview", "POST"),
	});
	const [audio, setAudio] = useState("");
	useEffect(() => {
		if (!preview.data) return;
		const url = URL.createObjectURL(preview.data);
		setAudio(url);
		return () => URL.revokeObjectURL(url);
	}, [preview.data]);
	const labels = { text: tx("speech.text"), both: tx("speech.both"), voice: tx("speech.voice") };
	const options = (["text", "both", "voice"] as const).map((value) => ({
		value,
		label: labels[value],
		color: AI_PURPLE,
	}));
	const voices = [
		{ value: "stella" as const, label: tx("deepseek.speechStella"), color: AI_PURPLE },
		{ value: "tide" as const, label: tx("deepseek.speechTide"), color: AI_PURPLE },
	];
	const native = isDeepSeekSpeechEndpoint(speech.baseUrl);
	const arkVoiceHint = (
		<>
			{tx("speech.arkVoiceHint")}{" "}
			<a
				href={ARK_VOICE_LIST_URL}
				target="_blank"
				rel="noreferrer"
				onClick={externalLinkClick(ARK_VOICE_LIST_URL)}
				className="text-bn-pink hover:underline"
			>
				{tx("speech.arkVoiceList")}
			</a>
		</>
	);
	const ready =
		savedService &&
		service.provider === savedService.provider &&
		service.usesModelKey === savedService.usesModelKey &&
		(!service.usesModelKey || ai.activeProfile === saved?.activeProfile) &&
		Boolean(
			savedService.baseUrl &&
			savedService.voice &&
			(savedService.provider === "volcengine-ark"
				? savedService.apiKey
				: isDeepSeekSpeechEndpoint(savedService.baseUrl)
					? savedService.apiKey &&
						DEEPSEEK_SPEECH_VOICES.some((voice) => voice === savedService.voice)
					: savedService.model),
		) &&
		(service.apiKey === savedService.apiKey ||
			(typeof service.apiKey === "object" && typeof savedService.apiKey === "object")) &&
		(["baseUrl", "model", "voice"] as const).every((key) => service[key] === savedService[key]);
	const previewControl = (
		<div className="flex flex-wrap items-center gap-3">
			<Btn
				size="sm"
				variant="outline"
				disabled={!ready || preview.isPending}
				onClick={() => preview.mutate(serviceId)}
			>
				{tx("speech.preview")}
			</Btn>
			{!ready ? (
				<span className="text-bn-xs text-bn-text-secondary">{tx("speech.saveFirst")}</span>
			) : null}
			{audio &&
			ready &&
			preview.variables === serviceId &&
			!preview.isPending &&
			!preview.isError ? (
				<audio controls src={audio} aria-label={tx("speech.preview")}>
					<track
						kind="captions"
						label={tx("speech.preview")}
						src={`data:text/vtt;charset=utf-8,${encodeURIComponent(`WEBVTT\n\n00:00:00.000 --> 00:01:00.000\n${tx("speech.sample")}`)}`}
					/>
				</audio>
			) : null}
			{preview.error && ready && preview.variables === serviceId ? (
				<ErrorNote>{preview.error.message}</ErrorNote>
			) : null}
		</div>
	);
	return (
		<div className="flex flex-col gap-4">
			<section aria-label={tx("speech.service")}>
				<GlassBox title={tx("speech.service")} accent={AI_PURPLE} icon={<Icon.link size={14} />}>
					<Field code="ai.speech.provider" full>
						<Picker
							value={service.provider}
							options={[
								{ value: "deepseek", label: "DeepSeek", color: AI_PURPLE },
								{
									value: "volcengine-ark",
									label: tx("speech.volcengineArk"),
									color: AI_PURPLE,
								},
								{ value: "custom", label: tx("speech.custom"), color: AI_PURPLE },
							]}
							onChange={(provider) => onChange({ ...speech, provider })}
						/>
					</Field>
					{service.provider === "deepseek" ? (
						<>
							{service.usesModelKey ? (
								<p className="py-2 text-bn-xs text-bn-text-secondary">
									{tx("deepseek.speechUsesModel")}
								</p>
							) : (
								<Field code="ai.speech.deepseekApiKey" full>
									<DraftSecretInput
										value={speech.deepseekApiKey ?? ""}
										saved={savedSpeech?.deepseekApiKey}
										onChange={(deepseekApiKey) => onChange({ ...speech, deepseekApiKey })}
									/>
								</Field>
							)}
							<Field code="ai.speech.deepseekVoice">
								<Picker
									value={service.voice}
									options={voices}
									onChange={(deepseekVoice) =>
										onChange({ ...speech, provider: "deepseek", deepseekVoice })
									}
								/>
							</Field>
						</>
					) : service.provider === "volcengine-ark" ? (
						<>
							<Field
								code="ai.speech.arkApiKey"
								full
								hint={
									<>
										{tx("speech.arkKeyHint")}{" "}
										<a
											href={ARK_AGENT_PLAN_URL}
											target="_blank"
											rel="noreferrer"
											onClick={externalLinkClick(ARK_AGENT_PLAN_URL)}
											className="text-bn-pink hover:underline"
										>
											{tx("speech.arkGetKey")}
										</a>
									</>
								}
							>
								<DraftSecretInput
									value={speech.arkApiKey ?? ""}
									saved={savedSpeech?.arkApiKey}
									placeholder="ark-…"
									onChange={(arkApiKey) =>
										onChange({ ...speech, provider: "volcengine-ark", arkApiKey })
									}
								/>
							</Field>
							<Field code="ai.speech.arkVoice" hint={arkVoiceHint}>
								<TInput
									value={speech.arkVoice ?? ""}
									onChange={(arkVoice) =>
										onChange({ ...speech, provider: "volcengine-ark", arkVoice })
									}
									placeholder="zh_female_vv_uranus_bigtts"
								/>
							</Field>
							<div className="flex flex-col gap-2 py-2 text-bn-xs text-bn-text-secondary">
								<div className="flex flex-wrap items-center gap-2">
									<span className="font-semibold text-bn-text-primary">{tx("speech.model")}</span>
									<MonoChip>{VOLCENGINE_ARK_SPEECH_RESOURCE_ID}</MonoChip>
								</div>
								<div className="flex flex-wrap items-center gap-2">
									<span className="font-semibold text-bn-text-primary">{tx("speech.baseUrl")}</span>
									<MonoChip className="whitespace-normal break-all">
										{VOLCENGINE_ARK_SPEECH_URL}
									</MonoChip>
								</div>
							</div>
						</>
					) : (
						<>
							<Field code="ai.speech.baseUrl" hint={tx("speech.customEndpoint")} full>
								<TInput
									value={speech.baseUrl}
									onChange={(baseUrl) => {
										const nextOrigin = originOf(baseUrl);
										const previousOrigin =
											originOf(speech.baseUrl) ?? originOf(savedSpeech?.baseUrl);
										const changedService =
											previousOrigin && nextOrigin && previousOrigin !== nextOrigin;
										onChange({
											...speech,
											provider: "custom",
											baseUrl,
											...(changedService ? { apiKey: "" } : {}),
											...(isDeepSeekSpeechEndpoint(baseUrl) &&
											!DEEPSEEK_SPEECH_VOICES.some((voice) => voice === speech.voice)
												? { voice: "stella" }
												: {}),
										});
									}}
									placeholder="https://api.openai.com/v1"
								/>
							</Field>
							<Field code="ai.speech.apiKey" full>
								<DraftSecretInput
									value={speech.apiKey}
									saved={
										originOf(savedSpeech?.baseUrl) === originOf(speech.baseUrl)
											? savedSpeech?.apiKey
											: undefined
									}
									onChange={(apiKey) => onChange({ ...speech, provider: "custom", apiKey })}
								/>
							</Field>
							{!native && (
								<Field code="ai.speech.model">
									<TInput
										value={speech.model}
										onChange={(model) => onChange({ ...speech, provider: "custom", model })}
										placeholder="gpt-4o-mini-tts"
									/>
								</Field>
							)}
							<Field code="ai.speech.voice">
								{native ? (
									<Picker
										value={speech.voice}
										options={voices}
										onChange={(voice) => onChange({ ...speech, provider: "custom", voice })}
									/>
								) : (
									<TInput
										value={speech.voice}
										onChange={(voice) => onChange({ ...speech, provider: "custom", voice })}
										placeholder="alloy"
									/>
								)}
							</Field>
						</>
					)}
					{previewControl}
				</GlassBox>
			</section>
			<GlassBox
				title={tx("speech.delivery")}
				subtitle={tx("speech.detail")}
				accent={AI_PURPLE}
				icon={<Icon.feather size={14} />}
			>
				<fieldset
					aria-label={tx("speech.default")}
					data-code="ai.speech.mode"
					className="mb-4 min-w-0 border-0 p-0"
				>
					<legend className="mb-2 text-bn-sm font-semibold">{tx("speech.default")}</legend>
					<Picker
						value={speech.mode}
						options={options}
						onChange={(mode) => onChange({ ...speech, mode })}
					/>
				</fieldset>
				{targets.isError || connections.isError ? (
					<ErrorNote>
						{tx("aiWriting.failed")}{" "}
						<Btn
							size="sm"
							onClick={() => {
								void targets.refetch();
								void connections.refetch();
							}}
						>
							{tx("aiWriting.retry")}
						</Btn>
					</ErrorNote>
				) : targets.isPending || connections.isPending ? (
					<LoadingBlock variant="inset" label={tx("aiWriting.loading")} />
				) : targets.data.length === 0 ? (
					<EmptyNote size="sm">{tx("speech.empty")}</EmptyNote>
				) : (
					<TargetExceptions
						targets={targets.data}
						connections={connections.data}
						color={AI_PURPLE}
						expandLabel={tx("aiWriting.expand")}
						collapseLabel={tx("aiWriting.collapse")}
						summary={tx("aiWriting.exceptions")}
						renderCells={(target) => (
							<div data-code={`ai.speech.byTarget.${target.id}`}>
								<Picker<Speech["mode"] | "inherit">
									value={speech.byTarget[target.id] ?? "inherit"}
									options={[
										{
											value: "inherit",
											label: tx("aiWriting.inherit", { value: labels[speech.mode] }),
											color: AI_PURPLE,
										},
										...options,
									]}
									onChange={(value) => {
										const byTarget = { ...speech.byTarget };
										if (value === "inherit") delete byTarget[target.id];
										else byTarget[target.id] = value;
										onChange({ ...speech, byTarget });
									}}
								/>
							</div>
						)}
					/>
				)}
			</GlassBox>
		</div>
	);
}
