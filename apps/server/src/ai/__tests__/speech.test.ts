import { EMPTY_AI_PROVIDER_PROFILE, resolveSpeechService } from "@bilibili-notify/internal";
import { isSilk } from "silk-wasm";
import { describe, expect, it, vi } from "vite-plus/test";
import { fetchSpeech, speechPayload } from "../speech.js";

const settings = {
	baseUrl: "https://tts.example/v1/",
	apiKey: "test-key",
	model: "m",
	voice: "v",
	mode: "text" as const,
	byTarget: {},
};

function wav(seconds = 1, bits = 16, format = 1, rate = 16000) {
	const frameBytes = bits / 8;
	const length = seconds * rate * frameBytes;
	const data = Buffer.alloc(44 + length);
	data.write("RIFF");
	data.writeUInt32LE(data.length - 8, 4);
	data.write("WAVEfmt ", 8);
	data.writeUInt32LE(16, 16);
	data.writeUInt16LE(format, 20);
	data.writeUInt16LE(1, 22);
	data.writeUInt32LE(rate, 24);
	data.writeUInt32LE(rate * frameBytes, 28);
	data.writeUInt16LE(frameBytes, 32);
	data.writeUInt16LE(bits, 34);
	data.write("data", 36);
	data.writeUInt32LE(length, 40);
	return data;
}

describe("OpenAI-compatible speech", () => {
	it("uses the active official DeepSeek key in preview and delivery, and retains the custom service for gateways", async () => {
		const profile = {
			...EMPTY_AI_PROVIDER_PROFILE,
			provider: "deepseek" as const,
			baseUrl: "https://api.deepseek.com",
			apiKey: "model-key",
		};
		const request = vi.fn(async () => new Response(wav()));
		const official = resolveSpeechService(settings, profile);
		expect((await fetchSpeech(official, "试听", request)).ok).toBe(true);
		expect((await speechPayload(official, "推送", request)).ok).toBe(true);
		expect(request).toHaveBeenLastCalledWith(
			"https://api.deepseek.com/v1/tools/tts",
			expect.objectContaining({
				headers: expect.objectContaining({ Authorization: "Bearer model-key" }),
				body: JSON.stringify({ text: "推送", voice_id: "stella", format: "wav" }),
			}),
		);
		profile.baseUrl = "https://gateway.example/v1";
		await fetchSpeech(resolveSpeechService(settings, profile), "试听", request);
		expect(request).toHaveBeenLastCalledWith(
			"https://tts.example/v1/audio/speech",
			expect.objectContaining({
				headers: expect.objectContaining({ Authorization: "Bearer test-key" }),
			}),
		);
	});

	it("uses native DeepSeek TTS for preview and delivery without a model ID", async () => {
		const speech = {
			...settings,
			baseUrl: "https://api.deepseek.com/v1/",
			model: "",
			voice: "stella",
		};
		const request = vi.fn(async () => new Response(wav(1, 16, 1, 24000)));
		expect((await fetchSpeech(speech, "试听", request)).ok).toBe(true);
		expect(request).toHaveBeenCalledWith(
			"https://api.deepseek.com/v1/tools/tts",
			expect.objectContaining({
				body: JSON.stringify({ text: "试听", voice_id: "stella", format: "wav" }),
			}),
		);
		const result = await speechPayload(speech, "推送", request);
		expect(result.ok && isSilk(result.payload.audio.buffer)).toBe(true);
	});

	it("uses the selected speech service and voice for both preview and delivery", async () => {
		const profile = {
			...EMPTY_AI_PROVIDER_PROFILE,
			provider: "deepseek" as const,
			baseUrl: "https://api.deepseek.com/v1",
			apiKey: "model-key",
		};
		const request = vi.fn(async () => new Response(wav()));
		const speech = { ...settings, deepseekVoice: "tide", deepseekApiKey: "voice-key" } as const;
		const official = resolveSpeechService({ ...speech, provider: "deepseek" }, profile);
		expect((await fetchSpeech(official, "试听", request)).ok).toBe(true);
		expect(request).toHaveBeenLastCalledWith(
			"https://api.deepseek.com/v1/tools/tts",
			expect.objectContaining({
				headers: expect.objectContaining({ Authorization: "Bearer model-key" }),
				body: JSON.stringify({ text: "试听", voice_id: "tide", format: "wav" }),
			}),
		);

		profile.baseUrl = "https://gateway.example/v1";
		const standalone = resolveSpeechService({ ...speech, provider: "deepseek" }, profile);
		expect((await speechPayload(standalone, "推送", request)).ok).toBe(true);
		expect(request).toHaveBeenLastCalledWith(
			"https://api.deepseek.com/v1/tools/tts",
			expect.objectContaining({
				headers: expect.objectContaining({ Authorization: "Bearer voice-key" }),
				body: JSON.stringify({ text: "推送", voice_id: "tide", format: "wav" }),
			}),
		);

		profile.baseUrl = "https://api.deepseek.com/v1";
		const custom = resolveSpeechService({ ...speech, provider: "custom" }, profile);
		expect((await speechPayload(custom, "推送", request)).ok).toBe(true);
		expect(request).toHaveBeenLastCalledWith(
			"https://tts.example/v1/audio/speech",
			expect.objectContaining({
				headers: expect.objectContaining({ Authorization: "Bearer test-key" }),
				body: JSON.stringify({ model: "m", voice: "v", input: "推送", response_format: "wav" }),
			}),
		);
	});

	it("validates native voice and key before requesting synthesis", async () => {
		const request = vi.fn();
		for (const fields of [
			{ apiKey: "", voice: "tide" },
			{ apiKey: "fake", voice: "alloy" },
		]) {
			const res = await fetchSpeech(
				{ ...settings, baseUrl: "https://api.deepseek.com", ...fields },
				"试听",
				request,
			);
			expect(res).toMatchObject({ ok: false, code: "not_configured" });
		}
		expect(request).not.toHaveBeenCalled();
	});
	it("previews and encodes a WAV with the streaming lengths returned by SiliconFlow", async () => {
		const mono = wav(3.44, 16, 1, 24000);
		const info = Buffer.alloc(130);
		info.write("LIST");
		info.writeUInt32LE(122, 4);
		info.write("INFOISFT", 8);
		info.writeUInt32LE(110, 16);
		const streamed = Buffer.concat([mono.subarray(0, 36), info, mono.subarray(36)]);
		streamed.writeUInt32LE(0xffffffa6, 4);
		streamed.writeUInt32LE(0xffffff00, 170);
		const request = async () => new Response(streamed);
		const preview = await fetchSpeech(settings, "试听", request);
		expect(preview.ok && preview.wav.readUInt32LE(4)).toBe(165286);
		expect(preview.ok && preview.wav.readUInt32LE(170)).toBe(165120);
		const sent = await speechPayload(settings, "推送", request);
		expect(sent.ok && isSilk(sent.payload.audio.buffer)).toBe(true);
	});
	it("rejects truncated frames and declared lengths that do not match a streaming header", async () => {
		const complete = wav();
		for (const buffer of [complete.subarray(0, -1), complete.subarray(0, 44)]) {
			const result = await fetchSpeech(settings, "试听", async () => new Response(buffer));
			expect(result.ok).toBe(false);
		}
		complete.writeUInt32LE(0xffffff00, 40);
		const result = await fetchSpeech(settings, "试听", async () => new Response(complete));
		expect(result.ok).toBe(false);
	});
	it("uses the received PCM frames when a streamed WAV starts with an empty WAV header", async () => {
		const complete = wav();
		complete.writeInt16LE(-1234, 44);
		const streamed = Buffer.from(complete);
		streamed.writeUInt32LE(36, 4);
		streamed.writeUInt32LE(0, 40);
		const request = async () => new Response(streamed);
		const preview = await fetchSpeech(settings, "试听", request);
		expect(preview.ok && preview.wav.equals(complete)).toBe(true);
		const sent = await speechPayload(settings, "推送", request);
		expect(sent.ok && isSilk(sent.payload.audio.buffer)).toBe(true);
	});
	it("requests only the supplied speech, previews WAV and encodes a real SILK message", async () => {
		const request = vi.fn(async () => new Response(wav()));
		const preview = await fetchSpeech(settings, "女仆原话", request);
		expect(preview.ok && preview.wav).toEqual(wav());
		expect(request).toHaveBeenCalledWith(
			"https://tts.example/v1/audio/speech",
			expect.objectContaining({
				method: "POST",
				headers: expect.objectContaining({ Authorization: "Bearer test-key" }),
				body: JSON.stringify({ model: "m", voice: "v", input: "女仆原话", response_format: "wav" }),
			}),
		);
		const result = await speechPayload(settings, "女仆原话", request);
		expect(
			result.ok && result.payload.kind === "audio" && isSilk(result.payload.audio.buffer),
		).toBe(true);
	});
	it("rejects overlong text before requesting and rejects invalid or overlong audio", async () => {
		const request = vi.fn(async () => new Response(wav(61)));
		expect((await fetchSpeech(settings, "a".repeat(4097), request)).ok).toBe(false);
		expect(request).not.toHaveBeenCalled();
		expect((await fetchSpeech(settings, "a", request)).ok).toBe(false);
		expect((await fetchSpeech(settings, "a", async () => new Response("bad audio"))).ok).toBe(
			false,
		);
	});
	it("distinguishes long recordings from unreadable responses and unsupported WAV formats", async () => {
		const overlong = wav(61);
		overlong.writeUInt32LE(0xffffffff, 40);
		const duration = await fetchSpeech(settings, "试听", async () => new Response(overlong));
		expect(duration).toMatchObject({ ok: false, message: expect.stringContaining("60") });

		const unreadable = await fetchSpeech(
			settings,
			"试听",
			async () =>
				new Response("not audio", {
					headers: { "Content-Type": "application/json; charset=utf-8" },
				}),
		);
		expect(unreadable).toMatchObject({
			ok: false,
			message: expect.stringContaining("application/json"),
		});

		const unsupported = wav(1, 8, 6); // A-law
		const format = await fetchSpeech(settings, "试听", async () => new Response(unsupported));
		expect(format).toMatchObject({ ok: false, message: expect.stringContaining("16000") });
	});
	it.each([
		[8, 1],
		[24, 1],
		[32, 3],
	])("previews and encodes %i-bit WAV (format %i)", async (bits, format) => {
		const audio = wav(1, bits, format);
		const request = async () => new Response(audio);
		const preview = await fetchSpeech(settings, "试听", request);
		expect(preview.ok && preview.wav.equals(audio)).toBe(true);
		const sent = await speechPayload(settings, "推送", request);
		expect(sent.ok && isSilk(sent.payload.audio.buffer)).toBe(true);
	});
});

describe("Volcengine Ark speech", () => {
	const arkKey = "ark-test-secret";
	const arkVoice = "zh_female_vv_uranus_bigtts";
	const ark = resolveSpeechService(
		{
			...settings,
			provider: "volcengine-ark",
			arkApiKey: arkKey,
			arkVoice,
		},
		EMPTY_AI_PROVIDER_PROFILE,
	);

	function lines(...records: unknown[]): Buffer {
		return Buffer.from(`${records.map((record) => JSON.stringify(record)).join("\n")}\n`);
	}

	function chunked(wire: Buffer, cuts: number[]): Response {
		const points = [
			0,
			...cuts.filter((cut) => cut > 0 && cut < wire.length).sort((a, b) => a - b),
			wire.length,
		];
		return new Response(
			new ReadableStream({
				start(controller) {
					let start = 0;
					for (const end of points.slice(1)) {
						if (end > start) controller.enqueue(wire.subarray(start, end));
						start = end;
					}
					controller.close();
				},
			}),
			{ headers: { "Content-Type": "text/plain" } },
		);
	}

	it("uses the fixed Agent Plan endpoint and turns chunked PCM into WAV and SILK", async () => {
		const pcm = Buffer.alloc(48000);
		pcm.writeInt16LE(-1234, 0);
		pcm.writeInt16LE(2345, 44000);
		const first = pcm.subarray(0, 17);
		const second = pcm.subarray(17);
		const wire = lines(
			{ code: 0, message: "合成成功", data: first.toString("base64") },
			{ code: 0, data: second.toString("base64") },
			{ code: 20000000, message: "", usage: { text_words: 2 } },
		);
		const messageAt = wire.indexOf(Buffer.from("合成成功"));
		const request = vi.fn(async () =>
			chunked(wire, [
				1,
				messageAt + 1,
				messageAt + 4,
				Math.floor(wire.length / 2),
				wire.length - 2,
			]),
		);

		const preview = await fetchSpeech(ark, "女仆原话", request);
		expect(request).toHaveBeenLastCalledWith(
			"https://openspeech.bytedance.com/api/v3/plan/tts/unidirectional",
			expect.objectContaining({
				method: "POST",
				redirect: "error",
				headers: {
					"Content-Type": "application/json",
					"X-Api-Key": arkKey,
					"X-Api-Resource-Id": "seed-tts-2.0",
				},
				body: JSON.stringify({
					req_params: {
						text: "女仆原话",
						speaker: arkVoice,
						audio_params: { format: "pcm", sample_rate: 24000 },
					},
				}),
			}),
		);
		expect(preview.ok).toBe(true);
		if (preview.ok) {
			expect(preview.wav.subarray(0, 4).toString()).toBe("RIFF");
			expect(preview.wav.readUInt16LE(22)).toBe(1);
			expect(preview.wav.readUInt32LE(24)).toBe(24000);
			expect(preview.wav.readUInt16LE(34)).toBe(16);
			expect(preview.wav.subarray(44).equals(pcm)).toBe(true);
		}

		const sent = await speechPayload(ark, "推送", request);
		expect(sent.ok && isSilk(sent.payload.audio.buffer)).toBe(true);
	});

	it("requires the dedicated key and a voice before calling the service", async () => {
		const request = vi.fn();
		for (const overrides of [{ arkApiKey: "" }, { arkVoice: "" }, { arkVoice: "  " }]) {
			const service = resolveSpeechService(
				{ ...settings, provider: "volcengine-ark", arkApiKey: arkKey, arkVoice, ...overrides },
				EMPTY_AI_PROVIDER_PROFILE,
			);
			expect(await fetchSpeech(service, "试听", request)).toMatchObject({
				ok: false,
				code: "not_configured",
			});
		}
		expect(request).not.toHaveBeenCalled();
	});

	it("rejects upstream errors without exposing the key", async () => {
		const result = await fetchSpeech(
			ark,
			"试听",
			async () =>
				new Response(
					lines({
						code: 45000001,
						message: `voice rejected; key=${arkKey}\nretry later`,
					}),
				),
		);
		expect(result).toMatchObject({
			ok: false,
			code: "unavailable",
			upstreamCode: 45000001,
		});
		expect(result.ok ? "" : result.message).toContain("45000001");
		expect(result.ok ? "" : result.message).toContain("[redacted]");
		expect(result.ok ? "" : result.message).not.toContain(arkKey);
	});

	it("parses JSON error bodies on non-2xx HTTP responses and falls back cleanly", async () => {
		const unauthorized = await fetchSpeech(
			ark,
			"试听",
			async () =>
				new Response(
					JSON.stringify({
						code: 45000010,
						message: `Invalid X-Api-Key: ${arkKey}\ncheck plan`,
					}),
					{ status: 401, headers: { "Content-Type": "application/json" } },
				),
		);
		expect(unauthorized).toMatchObject({
			ok: false,
			code: "unavailable",
			upstreamCode: 45000010,
		});
		expect(unauthorized.ok ? "" : unauthorized.message).toContain("45000010");
		expect(unauthorized.ok ? "" : unauthorized.message).toContain("[redacted]");
		expect(unauthorized.ok ? "" : unauthorized.message).not.toContain(arkKey);

		const badRequest = await fetchSpeech(
			ark,
			"试听",
			async () =>
				new Response('{\n  "code": 45000001,\n  "message": "invalid speaker"\n}', {
					status: 400,
					headers: { "Content-Type": "application/json" },
				}),
		);
		expect(badRequest).toMatchObject({
			ok: false,
			code: "unavailable",
			upstreamCode: 45000001,
		});
		expect(badRequest.ok ? "" : badRequest.message).toContain("45000001");
		expect(badRequest.ok ? "" : badRequest.message).toContain("invalid speaker");

		const badGateway = await fetchSpeech(
			ark,
			"试听",
			async () =>
				new Response("<html>Bad Gateway</html>", {
					status: 502,
					headers: { "Content-Type": "text/html" },
				}),
		);
		expect(badGateway).toMatchObject({
			ok: false,
			code: "unavailable",
			upstreamCode: 502,
		});
		expect(badGateway.ok ? "" : badGateway.message).toContain("502");

		const oversizedError = await fetchSpeech(
			ark,
			"试听",
			async () => new Response(Buffer.alloc(64 * 1024 + 1, 0x20), { status: 500 }),
		);
		expect(oversizedError).toMatchObject({
			ok: false,
			code: "unavailable",
			upstreamCode: 500,
		});
		expect(oversizedError.ok ? "" : oversizedError.message).toContain("500");
	});

	it.each([
		["malformed JSON", Buffer.from("{not json}\n"), "invalid"],
		["invalid base64", lines({ code: 0, data: "%%%" }), "invalid"],
		[
			"odd PCM frame",
			lines({ code: 0, data: Buffer.from([1]).toString("base64") }, { code: 20000000 }),
			"invalid",
		],
		[
			"missing terminal marker",
			lines({ code: 0, data: Buffer.alloc(4).toString("base64") }),
			"unavailable",
		],
		["terminal marker without audio", lines({ code: 20000000 }), "invalid"],
	] as const)("rejects %s", async (_name, body, code) => {
		const result = await fetchSpeech(ark, "试听", async () => new Response(body));
		expect(result).toMatchObject({ ok: false, code });
	});

	it("rejects incomplete, oversized and overlong audio", async () => {
		const incomplete = await fetchSpeech(
			ark,
			"试听",
			async () =>
				new Response(
					lines(
						{ code: 0, data: Buffer.alloc(4).toString("base64") },
						{ code: 0, message: "still running" },
					),
				),
		);
		expect(incomplete).toMatchObject({ ok: false, code: "unavailable" });

		const overlongPcm = Buffer.alloc(24000 * 2 * 61);
		const overlong = await fetchSpeech(
			ark,
			"试听",
			async () =>
				new Response(lines({ code: 0, data: overlongPcm.toString("base64") }, { code: 20000000 })),
		);
		expect(overlong).toMatchObject({ ok: false, code: "invalid" });
		expect(overlong.ok ? "" : overlong.message).toContain("60");

		const oversized = await fetchSpeech(
			ark,
			"试听",
			async () => new Response(Buffer.alloc(16 * 1024 * 1024 * 2 + 1, 0x20)),
		);
		expect(oversized).toMatchObject({ ok: false, code: "invalid" });
	});
});
