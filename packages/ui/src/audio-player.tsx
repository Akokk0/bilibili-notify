import {
	type CSSProperties,
	type KeyboardEvent,
	type PointerEvent,
	useEffect,
	useRef,
	useState,
} from "react";
import { IconButton } from "./atoms";
import { Icon } from "./icons";
import { useUiText } from "./texts";

const DEFAULT_VOLUME = 0.5;

const BAR_HEIGHTS = [
	28, 44, 68, 52, 84, 96, 62, 40, 74, 90, 58, 34, 66, 88, 72, 46, 92, 64, 50, 78, 56, 38, 48, 28,
] as const;

const WAVEFORM_BARS = BAR_HEIGHTS.map((height, index) => ({
	id: `bar-${index}`,
	height,
}));

export interface AudioPlayerProps {
	src: string;
	label: string;
	caption?: string;
	accent?: string;
	autoPlay?: boolean;
	className?: string;
}

function captionSrc(caption?: string): string {
	const text = caption ? `\n\n00:00:00.000 --> 00:01:00.000\n${caption}` : "";
	return `data:text/vtt;charset=utf-8,${encodeURIComponent(`WEBVTT${text}`)}`;
}

function formatTime(seconds: number): string {
	const safe = Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds + 0.0001) : 0;
	const mins = Math.floor(safe / 60);
	const secs = safe % 60;
	return `${mins}:${String(secs).padStart(2, "0")}`;
}

function finiteDuration(el: HTMLAudioElement | null): number {
	if (!el) return 0;
	return Number.isFinite(el.duration) && el.duration > 0 ? el.duration : 0;
}

export function AudioPlayer({
	src,
	label,
	caption,
	accent = "var(--color-bn-pink)",
	autoPlay = false,
	className,
}: AudioPlayerProps) {
	const tx = useUiText();
	const audioRef = useRef<HTMLAudioElement>(null);
	const trackRef = useRef<HTMLDivElement>(null);
	const scrubbingRef = useRef(false);
	const lastVolumeRef = useRef(DEFAULT_VOLUME);
	const [playing, setPlaying] = useState(false);
	const [muted, setMuted] = useState(false);
	const [volume, setVolume] = useState(DEFAULT_VOLUME);
	const [currentTime, setCurrentTime] = useState(0);
	const [duration, setDuration] = useState(0);

	// 在 autoPlay 触发 play() 前把 DOM 默认音量同步到 50%，避免首帧满音量播放。
	useEffect(() => {
		if (audioRef.current) audioRef.current.volume = DEFAULT_VOLUME;
	}, []);

	useEffect(() => {
		setPlaying(false);
		setCurrentTime(0);
		setDuration(0);
		const el = audioRef.current;
		if (!el || !autoPlay) return;
		const result = el.play();
		if (result && typeof result.catch === "function") {
			result.catch(() => setPlaying(false));
		}
	}, [src, autoPlay]);

	useEffect(() => {
		if (!playing) return;
		let raf = 0;
		const tick = () => {
			const el = audioRef.current;
			if (el) setCurrentTime(el.currentTime);
			raf = requestAnimationFrame(tick);
		};
		raf = requestAnimationFrame(tick);
		return () => cancelAnimationFrame(raf);
	}, [playing]);

	const syncDuration = (el: HTMLAudioElement) => {
		setDuration(finiteDuration(el));
	};

	const seekTo = (nextTime: number) => {
		const el = audioRef.current;
		const max = finiteDuration(el);
		if (!el || max <= 0) return;
		const clamped = Math.max(0, Math.min(max, nextTime));
		el.currentTime = clamped;
		setCurrentTime(clamped);
	};

	const seekFromClientX = (clientX: number) => {
		const track = trackRef.current;
		const max = finiteDuration(audioRef.current);
		if (!track || max <= 0) return;
		const rect = track.getBoundingClientRect();
		if (rect.width <= 0) return;
		const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
		seekTo(ratio * max);
	};

	const startPlayback = (el: HTMLAudioElement) => {
		const result = el.play();
		if (result && typeof result.catch === "function") {
			result.catch(() => setPlaying(false));
		}
	};

	const togglePlay = () => {
		const el = audioRef.current;
		if (!el) return;
		if (playing) {
			el.pause();
			return;
		}
		if (Number.isFinite(el.duration) && el.duration > 0 && el.currentTime >= el.duration) {
			el.currentTime = 0;
			setCurrentTime(0);
		}
		startPlayback(el);
	};

	const applyVolume = (raw: number) => {
		const el = audioRef.current;
		const clamped = Math.max(0, Math.min(1, raw));
		setVolume(clamped);
		if (clamped > 0) {
			lastVolumeRef.current = clamped;
			setMuted(false);
			if (el) {
				el.volume = clamped;
				el.muted = false;
			}
			return;
		}
		setMuted(true);
		if (el) {
			el.volume = 0;
			el.muted = true;
		}
	};

	const toggleMute = () => {
		const el = audioRef.current;
		if (!el) return;
		if (muted || volume === 0) {
			const restored = lastVolumeRef.current > 0 ? lastVolumeRef.current : DEFAULT_VOLUME;
			el.volume = restored;
			el.muted = false;
			setVolume(restored);
			setMuted(false);
			return;
		}
		if (volume > 0) lastVolumeRef.current = volume;
		el.muted = true;
		setMuted(true);
	};

	const seekable = duration > 0;
	const progressRatio = seekable ? Math.max(0, Math.min(1, currentTime / duration)) : 0;
	const activeBars = progressRatio * WAVEFORM_BARS.length;
	const timeLabel = seekable
		? `${formatTime(currentTime)} / ${formatTime(duration)}`
		: formatTime(currentTime);
	const effectiveVolume = muted ? 0 : volume;
	const volumePercent = Math.round(effectiveVolume * 100);

	const handlePointerDown = (event: PointerEvent<HTMLDivElement>) => {
		if (!seekable) return;
		scrubbingRef.current = true;
		event.currentTarget.setPointerCapture?.(event.pointerId);
		seekFromClientX(event.clientX);
	};

	const handlePointerMove = (event: PointerEvent<HTMLDivElement>) => {
		if (!scrubbingRef.current || !seekable) return;
		seekFromClientX(event.clientX);
	};

	const stopScrubbing = () => {
		scrubbingRef.current = false;
	};

	const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
		if (!seekable) return;
		switch (event.key) {
			case "ArrowRight":
			case "ArrowUp":
				event.preventDefault();
				seekTo(currentTime + 1);
				break;
			case "ArrowLeft":
			case "ArrowDown":
				event.preventDefault();
				seekTo(currentTime - 1);
				break;
			case "PageUp":
				event.preventDefault();
				seekTo(currentTime + 5);
				break;
			case "PageDown":
				event.preventDefault();
				seekTo(currentTime - 5);
				break;
			case "Home":
				event.preventDefault();
				seekTo(0);
				break;
			case "End":
				event.preventDefault();
				seekTo(duration);
				break;
			default:
				break;
		}
	};

	return (
		<div
			role="group"
			aria-label={label}
			style={{ "--bn-tint": accent } as CSSProperties}
			className={`inline-flex min-h-[34px] min-w-64 max-w-full flex-1 items-center gap-2 rounded-bn-pill border border-bn-border bg-bn-surface-muted px-1.5 py-1 sm:max-w-104 ${className ?? ""}`}
		>
			<audio
				ref={audioRef}
				src={src}
				preload="metadata"
				aria-label={label}
				className="hidden"
				onLoadedMetadata={(e) => syncDuration(e.currentTarget)}
				onDurationChange={(e) => syncDuration(e.currentTarget)}
				onTimeUpdate={(e) => setCurrentTime(e.currentTarget.currentTime)}
				onVolumeChange={(e) => {
					const nextVolume = Math.max(0, Math.min(1, e.currentTarget.volume));
					setVolume(nextVolume);
					if (nextVolume > 0) lastVolumeRef.current = nextVolume;
					setMuted(e.currentTarget.muted || nextVolume === 0);
				}}
				onPlay={() => setPlaying(true)}
				onPause={() => setPlaying(false)}
				onEnded={(e) => {
					setPlaying(false);
					const max = finiteDuration(e.currentTarget);
					if (max > 0) setCurrentTime(max);
				}}
			>
				<track kind="captions" label={label} src={captionSrc(caption)} />
			</audio>

			<IconButton
				size="md"
				shape="pill"
				surface="filled"
				tone="accent"
				label={playing ? tx("ui.audio.pause") : tx("ui.audio.play")}
				onClick={togglePlay}
				icon={
					<span className="inline-flex" style={{ color: accent }}>
						{playing ? <Icon.pause size={11} /> : <Icon.play size={11} />}
					</span>
				}
			/>

			<div
				ref={trackRef}
				role="slider"
				tabIndex={seekable ? 0 : -1}
				aria-label={tx("ui.audio.seek")}
				aria-valuemin={0}
				aria-valuemax={seekable ? duration : 0}
				aria-valuenow={seekable ? Math.min(currentTime, duration) : 0}
				aria-valuetext={timeLabel}
				aria-disabled={!seekable || undefined}
				onPointerDown={handlePointerDown}
				onPointerMove={handlePointerMove}
				onPointerUp={stopScrubbing}
				onPointerCancel={stopScrubbing}
				onKeyDown={handleKeyDown}
				className={`flex h-5 min-w-0 flex-1 select-none items-center gap-[2px] rounded-bn-xs px-0.5 outline-none focus-visible:ring-1 focus-visible:ring-bn-pink/40 ${
					seekable ? "cursor-pointer" : "cursor-default opacity-60"
				}`}
			>
				{WAVEFORM_BARS.map((bar, index) => {
					const played = index < activeBars;
					return (
						<span
							key={bar.id}
							aria-hidden="true"
							data-played={played ? "true" : "false"}
							className="min-w-[2px] flex-1 rounded-bn-pill transition-colors duration-75"
							style={{
								height: `${bar.height}%`,
								backgroundColor: played
									? accent
									: "var(--bn-slider-track, var(--color-bn-text-disabled))",
							}}
						/>
					);
				})}
			</div>

			<span className="shrink-0 select-none text-bn-xs tabular-nums text-bn-text-secondary">
				{timeLabel}
			</span>

			<div className="flex shrink-0 items-center gap-1 border-l border-bn-border-subtle pl-1.5 pr-1">
				<IconButton
					size="sm"
					shape="pill"
					tone="neutral"
					label={muted ? tx("ui.audio.unmute") : tx("ui.audio.mute")}
					onClick={toggleMute}
					icon={
						<span className="inline-flex" style={muted ? { color: accent } : undefined}>
							{muted ? <Icon.volumeMute size={13} /> : <Icon.volume size={13} />}
						</span>
					}
				/>
				<input
					type="range"
					data-bn="slider"
					min={0}
					max={1}
					step={0.05}
					value={effectiveVolume}
					aria-label={tx("ui.audio.volume")}
					aria-valuetext={`${volumePercent}%`}
					onChange={(e) => applyVolume(Number(e.target.value))}
					style={
						{
							"--bn-volume-pct": `${volumePercent}%`,
							"--bn-audio-accent": accent,
						} as CSSProperties
					}
					className="bn-audio-volume w-14 cursor-pointer rounded-bn-pill outline-none focus-visible:ring-1 focus-visible:ring-bn-pink/40"
				/>
			</div>
		</div>
	);
}
