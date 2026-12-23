// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { AudioPlayer } from "../audio-player";

function setMediaDuration(audio: HTMLAudioElement, duration: number) {
	Object.defineProperty(audio, "duration", {
		value: duration,
		configurable: true,
	});
}

describe("AudioPlayer", () => {
	let playSpy: ReturnType<typeof vi.spyOn>;
	let pauseSpy: ReturnType<typeof vi.spyOn>;

	beforeEach(() => {
		playSpy = vi
			.spyOn(HTMLMediaElement.prototype, "play")
			.mockImplementation(() => Promise.resolve());
		pauseSpy = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined);
	});

	afterEach(() => {
		cleanup();
		vi.restoreAllMocks();
	});

	it("renders hidden audio without controls, keeps captions track, and reuses btn-icon hooks", () => {
		const { container } = render(
			<AudioPlayer src="blob:demo" label="试听" caption="你好，这是试听。" />,
		);

		expect(screen.getByRole("group", { name: "试听" })).toBeTruthy();

		const audio = container.querySelector("audio");
		expect(audio).toBeTruthy();
		expect(audio?.hasAttribute("controls")).toBe(false);
		expect(audio?.className).toContain("hidden");
		expect(audio?.querySelector('track[kind="captions"]')).toBeTruthy();

		const playBtn = screen.getByRole("button", { name: "播放" });
		const muteBtn = screen.getByRole("button", { name: "静音" });
		expect(playBtn.getAttribute("data-bn")).toBe("btn btn-icon");
		expect(muteBtn.getAttribute("data-bn")).toBe("btn btn-icon");
	});

	it("toggles play/pause and restarts from 0 after ending", () => {
		const { container } = render(<AudioPlayer src="blob:demo" label="试听" />);
		const audio = container.querySelector("audio") as HTMLAudioElement;
		setMediaDuration(audio, 3);
		fireEvent.loadedMetadata(audio);

		fireEvent.click(screen.getByRole("button", { name: "播放" }));
		expect(playSpy).toHaveBeenCalledTimes(1);

		fireEvent.play(audio);
		fireEvent.click(screen.getByRole("button", { name: "暂停" }));
		expect(pauseSpy).toHaveBeenCalledTimes(1);

		fireEvent.pause(audio);
		expect(screen.getByRole("button", { name: "播放" })).toBeTruthy();

		audio.currentTime = 3;
		fireEvent.timeUpdate(audio);
		fireEvent.ended(audio);
		fireEvent.click(screen.getByRole("button", { name: "播放" }));
		expect(audio.currentTime).toBe(0);
		expect(playSpy).toHaveBeenCalledTimes(2);
	});

	it("shows duration, highlights played waveform bars, and supports pointer and keyboard seeking", () => {
		const { container } = render(<AudioPlayer src="blob:demo" label="试听" />);
		const audio = container.querySelector("audio") as HTMLAudioElement;
		const slider = screen.getByRole("slider", { name: "播放进度" });

		expect(screen.getByText("0:00")).toBeTruthy();
		expect(slider.getAttribute("aria-disabled")).toBe("true");

		setMediaDuration(audio, 12);
		fireEvent.loadedMetadata(audio);

		expect(screen.getByText("0:00 / 0:12")).toBeTruthy();
		expect(slider.getAttribute("aria-disabled")).toBeNull();
		expect(slider.getAttribute("aria-valuemax")).toBe("12");

		audio.currentTime = 6;
		fireEvent.timeUpdate(audio);
		expect(screen.getByText("0:06 / 0:12")).toBeTruthy();
		expect(slider.querySelectorAll('[data-played="true"]')).toHaveLength(12);

		vi.spyOn(slider, "getBoundingClientRect").mockReturnValue({
			left: 0,
			top: 0,
			right: 120,
			bottom: 20,
			width: 120,
			height: 20,
			x: 0,
			y: 0,
			toJSON: () => ({}),
		});

		fireEvent.pointerDown(slider, { clientX: 30, pointerId: 1 });
		expect(audio.currentTime).toBeCloseTo(3, 4);
		fireEvent.pointerMove(slider, { clientX: 90, pointerId: 1 });
		expect(audio.currentTime).toBeCloseTo(9, 4);
		fireEvent.pointerUp(slider, { clientX: 90, pointerId: 1 });

		const rightEvent = fireEvent.keyDown(slider, { key: "ArrowRight" });
		expect(rightEvent).toBe(false);
		expect(audio.currentTime).toBeCloseTo(10, 4);

		const leftEvent = fireEvent.keyDown(slider, { key: "ArrowLeft" });
		expect(leftEvent).toBe(false);
		expect(audio.currentTime).toBeCloseTo(9, 4);

		const homeEvent = fireEvent.keyDown(slider, { key: "Home" });
		expect(homeEvent).toBe(false);
		expect(audio.currentTime).toBe(0);

		const endEvent = fireEvent.keyDown(slider, { key: "End" });
		expect(endEvent).toBe(false);
		expect(audio.currentTime).toBe(12);
	});

	it("toggles mute state and keeps label synced with volumechange", () => {
		const { container } = render(<AudioPlayer src="blob:demo" label="试听" />);
		const audio = container.querySelector("audio") as HTMLAudioElement;

		fireEvent.click(screen.getByRole("button", { name: "静音" }));
		expect(audio.muted).toBe(true);
		expect(screen.getByRole("button", { name: "取消静音" })).toBeTruthy();

		fireEvent.click(screen.getByRole("button", { name: "取消静音" }));
		expect(audio.muted).toBe(false);
		expect(screen.getByRole("button", { name: "静音" })).toBeTruthy();
	});

	it("adjusts volume, coordinates mute/restore, and preserves volume across src changes", () => {
		const { container, rerender } = render(<AudioPlayer src="blob:first" label="试听" />);
		const audio = container.querySelector("audio") as HTMLAudioElement;
		const volume = screen.getByRole<HTMLInputElement>("slider", { name: "音量" });

		expect(volume.getAttribute("data-bn")).toBe("slider");
		expect(audio.volume).toBeCloseTo(0.5, 4);
		expect(volume.value).toBe("0.5");
		expect(volume.getAttribute("aria-valuetext")).toBe("50%");

		fireEvent.change(volume, { target: { value: "0.4" } });
		expect(audio.volume).toBeCloseTo(0.4, 4);
		expect(audio.muted).toBe(false);
		expect(volume.getAttribute("aria-valuetext")).toBe("40%");

		fireEvent.change(volume, { target: { value: "0" } });
		expect(audio.volume).toBe(0);
		expect(audio.muted).toBe(true);
		expect(screen.getByRole("button", { name: "取消静音" })).toBeTruthy();

		fireEvent.click(screen.getByRole("button", { name: "取消静音" }));
		expect(audio.volume).toBeCloseTo(0.4, 4);
		expect(audio.muted).toBe(false);
		expect(volume.value).toBe("0.4");

		fireEvent.click(screen.getByRole("button", { name: "静音" }));
		expect(volume.value).toBe("0");
		expect(volume.getAttribute("aria-valuetext")).toBe("0%");

		fireEvent.change(volume, { target: { value: "0.6" } });
		expect(audio.muted).toBe(false);
		expect(audio.volume).toBeCloseTo(0.6, 4);
		expect(screen.getByRole("button", { name: "静音" })).toBeTruthy();

		rerender(<AudioPlayer src="blob:second" label="试听" />);
		expect(volume.value).toBe("0.6");
		expect(volume.getAttribute("aria-valuetext")).toBe("60%");
		expect(audio.volume).toBeCloseTo(0.6, 4);
		expect(audio.muted).toBe(false);
	});

	it("resets playback state on src change and safely handles rejected autoPlay", async () => {
		const { container, rerender } = render(<AudioPlayer src="blob:first" label="试听" />);
		const audio = container.querySelector("audio") as HTMLAudioElement;
		setMediaDuration(audio, 10);
		fireEvent.loadedMetadata(audio);
		audio.currentTime = 4;
		fireEvent.timeUpdate(audio);
		fireEvent.play(audio);
		expect(screen.getByText("0:04 / 0:10")).toBeTruthy();
		expect(screen.getByRole("button", { name: "暂停" })).toBeTruthy();

		rerender(<AudioPlayer src="blob:second" label="试听" />);
		expect(screen.getByText("0:00")).toBeTruthy();
		expect(screen.getByRole("button", { name: "播放" })).toBeTruthy();

		playSpy.mockRejectedValueOnce(new DOMException("Blocked", "NotAllowedError"));
		rerender(<AudioPlayer src="blob:third" label="试听" autoPlay />);
		expect(playSpy).toHaveBeenCalledTimes(1);
		await Promise.resolve();
		expect(screen.getByRole("button", { name: "播放" })).toBeTruthy();
	});

	it("applies default 50% volume before autoPlay invokes play()", () => {
		let volumeAtPlay: number | undefined;
		playSpy.mockImplementationOnce(function (this: HTMLMediaElement) {
			volumeAtPlay = this.volume;
			return Promise.resolve();
		});
		render(<AudioPlayer src="blob:auto" label="试听" autoPlay />);
		expect(playSpy).toHaveBeenCalledTimes(1);
		expect(volumeAtPlay).toBeCloseTo(0.5, 4);
	});
});
