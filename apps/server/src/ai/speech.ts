import {
	type AiSettings,
	fail,
	isDeepSeekSpeechEndpoint,
	type NotificationPayload,
	type Failure,
	ok,
	type Result,
	VOLCENGINE_ARK_SPEECH_RESOURCE_ID,
	VOLCENGINE_ARK_SPEECH_URL,
} from "@bilibili-notify/internal";
import { encode } from "silk-wasm";
import { t } from "../i18n/index.js";

type Speech = Pick<AiSettings["speech"], "provider" | "baseUrl" | "model" | "apiKey" | "voice">;
const MAX_BYTES = 16 * 1024 * 1024;
const MAX_SECONDS = 60;
const ARK_SAMPLE_RATE = 24000;
const ARK_BYTES_PER_SECOND = ARK_SAMPLE_RATE * 2;
const MAX_ARK_STREAM_BYTES = MAX_BYTES * 2;
const MAX_ARK_ERROR_BYTES = 64 * 1024;

// A streaming writer may send an empty RIFF header before appending the actual PCM frames.
function readSpeechWav(wav: Buffer, contentType: string | null): Result<{ wav: Buffer }> {
	if (wav.toString("latin1", 0, 4) !== "RIFF" || wav.toString("latin1", 8, 12) !== "WAVE") {
		const type = contentType?.split(";", 1)[0]?.trim().toLowerCase() || "—";
		return fail("invalid", t("speech.notWav", { type }));
	}
	let bytesPerSecond = 0;
	let frameBytes = 0;
	for (let pos = 12; pos + 8 <= wav.length;) {
		const tag = wav.toString("latin1", pos, pos + 4);
		const size = wav.readUInt32LE(pos + 4);
		const start = pos + 8;
		if (tag === "data") {
			const riffSize = wav.readUInt32LE(4);
			const emptyHeader =
				size === 0 && (riffSize === start - 8 || riffSize === 0 || riffSize === 0xffffffff);
			// Some encoders reserve 0xffffff00 bytes for data and include that placeholder in RIFF size.
			const reservedLength = size === 0xffffff00 && riffSize === (size + start - 8) >>> 0;
			const length =
				size === 0xffffffff || emptyHeader || reservedLength ? wav.length - start : size;
			if (!frameBytes || !length || length % frameBytes !== 0 || length > wav.length - start) break;
			if (length > bytesPerSecond * MAX_SECONDS) return fail("invalid", t("speech.duration"));
			const audio = wav.subarray(0, start + length + (length % 2));
			audio.writeUInt32LE(length, pos + 4);
			audio.writeUInt32LE(audio.length - 8, 4);
			return ok({ wav: audio });
		}
		if (size > wav.length - start) break;
		if (tag === "fmt " && size >= 16) {
			const channels = wav.readUInt16LE(start + 2);
			const rate = wav.readUInt32LE(start + 4);
			const format = wav.readUInt16LE(start);
			const bits = wav.readUInt16LE(start + 14);
			const supportedPcm =
				(format === 1 && [8, 16, 24].includes(bits)) || (format === 3 && bits === 32);
			if (
				!supportedPcm ||
				(channels !== 1 && channels !== 2) ||
				![8000, 12000, 16000, 24000, 32000, 44100, 48000].includes(rate)
			)
				return fail("invalid", t("speech.format", { format, bits, rate, channels }));
			frameBytes = channels * (bits / 8);
			if (wav.readUInt16LE(start + 12) !== frameBytes) break;
			bytesPerSecond = frameBytes * rate;
		}
		pos = start + size + (size % 2);
	}
	return fail("invalid", t("speech.audio"));
}

function arkErrorMessage(value: unknown, apiKey: string): string {
	if (typeof value !== "string") return "—";
	let sanitized = "";
	for (const char of value.replaceAll(apiKey, "[redacted]")) {
		const code = char.codePointAt(0) ?? 0;
		sanitized += code < 32 || code === 127 ? " " : char;
	}
	const message = [...sanitized.trim()].slice(0, 240).join("");
	return message || "—";
}

function decodeArkAudio(value: string): Buffer | null {
	const encoded = value.trim();
	if (
		!encoded ||
		!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded) ||
		encoded.length % 4 === 1 ||
		(encoded.includes("=") && encoded.length % 4 !== 0)
	)
		return null;
	return Buffer.from(encoded, "base64");
}

function arkPcmWav(pcm: Buffer): Buffer | null {
	if (!pcm.length || pcm.length % 2 !== 0) return null;
	const wav = Buffer.alloc(44 + pcm.length);
	wav.write("RIFF", 0, "latin1");
	wav.writeUInt32LE(wav.length - 8, 4);
	wav.write("WAVEfmt ", 8, "latin1");
	wav.writeUInt32LE(16, 16);
	wav.writeUInt16LE(1, 20);
	wav.writeUInt16LE(1, 22);
	wav.writeUInt32LE(ARK_SAMPLE_RATE, 24);
	wav.writeUInt32LE(ARK_BYTES_PER_SECOND, 28);
	wav.writeUInt16LE(2, 32);
	wav.writeUInt16LE(16, 34);
	wav.write("data", 36, "latin1");
	wav.writeUInt32LE(pcm.length, 40);
	pcm.copy(wav, 44);
	return wav;
}

function arkUpstreamFailure(code: number, message: unknown, apiKey: string): Failure {
	return fail(
		"unavailable",
		t("speech.arkUpstream", {
			code,
			message: arkErrorMessage(message, apiKey),
		}),
		{ upstreamCode: code },
	);
}

function parseArkErrorPayload(text: string, apiKey: string): Failure | null {
	const parse = (candidate: string): Failure | null => {
		if (!candidate.trim()) return null;
		let value: unknown;
		try {
			value = JSON.parse(candidate);
		} catch {
			return null;
		}
		if (!value || typeof value !== "object" || Array.isArray(value)) return null;
		const record = value as Record<string, unknown>;
		const code = record.code;
		if (typeof code !== "number" || !Number.isInteger(code) || code === 0 || code === 20000000) {
			return null;
		}
		return arkUpstreamFailure(code, record.message, apiKey);
	};
	const whole = parse(text);
	if (whole) return whole;
	for (const line of text.split("\n")) {
		const parsed = parse(line);
		if (parsed) return parsed;
	}
	return null;
}

async function readArkHttpError(
	body: ReadableStream<Uint8Array>,
	apiKey: string,
): Promise<Failure | null> {
	const reader = body.getReader();
	const chunks: Uint8Array[] = [];
	let bytes = 0;
	try {
		for (;;) {
			const chunk = await reader.read();
			if (chunk.done) break;
			bytes += chunk.value.length;
			if (bytes > MAX_ARK_ERROR_BYTES) {
				await reader.cancel().catch(() => {});
				return null;
			}
			chunks.push(chunk.value);
		}
	} finally {
		reader.releaseLock();
	}
	let text: string;
	try {
		text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, bytes));
	} catch {
		return null;
	}
	return parseArkErrorPayload(text, apiKey);
}

async function fetchArkSpeech(
	settings: Speech,
	input: string,
	request: typeof fetch,
): Promise<Result<{ wav: Buffer }>> {
	const { apiKey, voice } = settings;
	const signal = AbortSignal.timeout(30_000);
	try {
		const response = await request(VOLCENGINE_ARK_SPEECH_URL, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"X-Api-Key": apiKey.trim(),
				"X-Api-Resource-Id": VOLCENGINE_ARK_SPEECH_RESOURCE_ID,
			},
			body: JSON.stringify({
				req_params: {
					text: input,
					speaker: voice.trim(),
					audio_params: { format: "pcm", sample_rate: ARK_SAMPLE_RATE },
				},
			}),
			redirect: "error",
			signal,
		});
		if (!response.ok) {
			const upstream = response.body ? await readArkHttpError(response.body, apiKey.trim()) : null;
			return (
				upstream ??
				fail("unavailable", t("speech.http", { status: response.status }), {
					upstreamCode: response.status,
				})
			);
		}
		if (!response.body) {
			return fail("unavailable", t("speech.http", { status: response.status }), {
				upstreamCode: response.status,
			});
		}

		const reader = response.body.getReader();
		const decoder = new TextDecoder("utf-8", { fatal: true });
		const audio: Buffer[] = [];
		let pending = "";
		let audioBytes = 0;
		let responseBytes = 0;
		let completed = false;
		const invalidResponse = () => fail("invalid", t("speech.arkResponse"));
		const consume = (line: string): Failure | null => {
			if (!line.trim()) return null;
			let value: unknown;
			try {
				value = JSON.parse(line);
			} catch {
				return invalidResponse();
			}
			if (!value || typeof value !== "object" || Array.isArray(value)) return invalidResponse();
			const record = value as Record<string, unknown>;
			const code = record.code;
			if (typeof code !== "number" || !Number.isInteger(code)) return invalidResponse();
			if (code === 20000000) {
				completed = true;
				return null;
			}
			if (code !== 0) {
				return arkUpstreamFailure(code, record.message, apiKey.trim());
			}
			const data = record.data;
			if (data === undefined || data === null || data === "") return null;
			if (typeof data !== "string") return invalidResponse();
			const chunk = decodeArkAudio(data);
			if (!chunk) return invalidResponse();
			if (audioBytes + chunk.length > MAX_BYTES) return fail("invalid", t("speech.size"));
			audio.push(chunk);
			audioBytes += chunk.length;
			return null;
		};
		const cancel = () => reader.cancel().catch(() => {});

		try {
			read: for (;;) {
				const chunk = await reader.read();
				if (chunk.done) break;
				responseBytes += chunk.value.length;
				if (responseBytes > MAX_ARK_STREAM_BYTES) {
					await cancel();
					return fail("invalid", t("speech.size"));
				}
				let decoded: string;
				try {
					decoded = decoder.decode(chunk.value, { stream: true });
				} catch {
					await cancel();
					return invalidResponse();
				}
				pending += decoded;
				for (let end = pending.indexOf("\n"); end >= 0; end = pending.indexOf("\n")) {
					const failed = consume(pending.slice(0, end));
					pending = pending.slice(end + 1);
					if (failed) {
						await cancel();
						return failed;
					}
					if (completed) {
						await cancel();
						break read;
					}
				}
			}
			if (!completed) {
				let decoded: string;
				try {
					decoded = decoder.decode();
				} catch {
					return invalidResponse();
				}
				const failed = consume(pending + decoded);
				if (failed) return failed;
			}
		} finally {
			reader.releaseLock();
		}

		if (!completed) return fail("unavailable", t("speech.arkIncomplete"));
		if (!audioBytes) return fail("invalid", t("speech.audio"));
		const wav = arkPcmWav(Buffer.concat(audio, audioBytes));
		if (!wav) return fail("invalid", t("speech.audio"));
		return readSpeechWav(wav, "audio/wav");
	} catch {
		return fail(signal.aborted ? "timeout" : "unavailable", t("speech.network"));
	}
}

export async function fetchSpeech(
	settings: Speech,
	input: string,
	request = fetch,
): Promise<Result<{ wav: Buffer }>> {
	if (settings.provider === "volcengine-ark") {
		if (!settings.apiKey.trim() || !settings.voice.trim())
			return fail("not_configured", t("speech.arkConfig"));
		if (!input.trim() || [...input].length > 4096) return fail("invalid", t("speech.length"));
		return fetchArkSpeech(settings, input, request);
	}
	const { baseUrl, model, voice, apiKey } = settings;
	const native = isDeepSeekSpeechEndpoint(baseUrl);
	if (native && (!apiKey.trim() || !["stella", "tide"].includes(voice)))
		return fail("not_configured", t("speech.nativeConfig"));
	if (!baseUrl || (!native && !model) || !voice) return fail("not_configured", t("speech.config"));
	if (!input.trim() || [...input].length > 4096) return fail("invalid", t("speech.length"));
	const signal = AbortSignal.timeout(30_000);
	try {
		const endpoint = native
			? "https://api.deepseek.com/v1/tools/tts"
			: `${baseUrl.replace(/\/+$/, "")}/audio/speech`;
		const response = await request(endpoint, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
			},
			body: JSON.stringify(
				native
					? { text: input, voice_id: voice, format: "wav" }
					: { model, voice, input, response_format: "wav" },
			),
			redirect: "error",
			signal,
		});
		if (!response.ok || !response.body) {
			await response.body?.cancel();
			return fail("unavailable", t("speech.http", { status: response.status }), {
				upstreamCode: response.status,
			});
		}
		const reader = response.body.getReader();
		const chunks: Uint8Array[] = [];
		let bytes = 0;
		try {
			for (;;) {
				const chunk = await reader.read();
				if (chunk.done) break;
				bytes += chunk.value.length;
				if (bytes > MAX_BYTES) {
					await reader.cancel();
					return fail("invalid", t("speech.size"));
				}
				chunks.push(chunk.value);
			}
		} finally {
			reader.releaseLock();
		}
		return readSpeechWav(Buffer.concat(chunks, bytes), response.headers.get("content-type"));
	} catch {
		return fail(signal.aborted ? "timeout" : "unavailable", t("speech.network"));
	}
}

export async function speechPayload(
	settings: Speech,
	input: string,
	request = fetch,
): Promise<Result<{ payload: Extract<NotificationPayload, { kind: "audio" }> }>> {
	const speech = await fetchSpeech(settings, input, request);
	if (!speech.ok) return speech;
	try {
		const { data, duration } = await encode(speech.wav, 0);
		if (duration > MAX_SECONDS * 1000) return fail("invalid", t("speech.duration"));
		if (!data.length || duration <= 0) return fail("invalid", t("speech.encode"));
		return ok({
			payload: { kind: "audio", audio: { buffer: Buffer.from(data), mime: "audio/silk" } } as const,
		});
	} catch {
		return fail("invalid", t("speech.encode"));
	}
}
