import { SKIN_MOTION, type SkinMotionSpec } from "@bilibili-notify/contract";
import { createContext, useContext, useEffect, useReducer, useState } from "react";
import type { DashboardSkin } from "../services/skin-render";
import type { ResolvedTheme } from "../store/theme";

const MAX_CLICKS = 4;
const ANGLES = [
	"12deg",
	"52deg",
	"92deg",
	"132deg",
	"172deg",
	"212deg",
	"252deg",
	"292deg",
	"332deg",
];

interface Point {
	id: number;
	x: number;
	y: number;
}

function Shards() {
	return ANGLES.map((angle) => (
		<i key={angle} className="bn-motion-shard" style={{ rotate: angle }} />
	));
}

/** Listen for completed taps, never a touch scrolling past, a right click or keyboard activation. */
export function SkinClicks({ spec }: { spec: SkinMotionSpec<"click"> }) {
	const [points, setPoints] = useState<Point[]>([]);
	const duration = spec.durationMs ?? SKIN_MOTION.click.durationMs;
	useEffect(() => {
		const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)");
		let next = 0;
		const timers = new Map<number, number>();
		function clear() {
			for (const timer of timers.values()) window.clearTimeout(timer);
			timers.clear();
			setPoints([]);
		}
		function click(e: MouseEvent) {
			if (!e.detail || e.button !== 0 || reduce?.matches) return;
			if (
				e.target instanceof Element &&
				e.target.closest("input, textarea, [contenteditable=true], :disabled, [aria-disabled=true]")
			)
				return;
			const point = { id: ++next, x: e.clientX, y: e.clientY };
			const oldest = point.id - MAX_CLICKS;
			window.clearTimeout(timers.get(oldest));
			timers.delete(oldest);
			setPoints((old) => [...old.slice(1 - MAX_CLICKS), point]);
			timers.set(
				point.id,
				window.setTimeout(() => {
					timers.delete(point.id);
					setPoints((old) => old.filter((p) => p.id !== point.id));
				}, duration),
			);
		}
		document.addEventListener("click", click, true);
		reduce?.addEventListener("change", clear);
		return () => {
			document.removeEventListener("click", click, true);
			reduce?.removeEventListener("change", clear);
			clear();
		};
	}, [duration]);

	if (!points.length) return null;
	return (
		<div className="pointer-events-none fixed inset-0 z-bn-preview overflow-hidden" aria-hidden>
			{points.map(({ id, x, y }) => (
				<div
					key={id}
					data-skin-motion="click"
					data-kind={spec.kind}
					style={{ left: x, top: y, color: spec.color, animationDuration: `${duration}ms` }}
				>
					{spec.kind === "shards" && <Shards />}
				</div>
			))}
		</div>
	);
}

type MotionRequest =
	| { event: "startup" | "chat" }
	| { event: "preview"; target: "success" | "startup" | "chat" }
	| { event: "success"; id: string; theme?: ResolvedTheme };
interface PlaybackState {
	sequence: number;
	request: MotionRequest | null;
}

// Only Dashboard code can trigger the one-shot scenes. No skin scripts or global events.
export const SkinMotionContext = createContext<(request: MotionRequest) => void>(() => {});
export function useSkinMotion() {
	return useContext(SkinMotionContext);
}

export function useSkinPlayback() {
	return useReducer(
		(state: PlaybackState, request: MotionRequest) => ({ sequence: state.sequence + 1, request }),
		{ sequence: 0, request: null },
	);
}

/** A decorative transition must yield as soon as the user starts working, even during loading. */
export function onSceneInterrupt(stop: () => void) {
	const events = ["pointerdown", "keydown", "wheel", "visibilitychange"];
	for (const name of events)
		document.addEventListener(name, stop, { capture: true, passive: true });
	return () => {
		for (const name of events) document.removeEventListener(name, stop, true);
	};
}

/** A new request mounts once. Changing skin or theme can interrupt it, never replay it. */
export function SkinScene({
	request,
	skin,
}: {
	request: MotionRequest;
	skin: DashboardSkin | null;
}) {
	const event = request.event === "preview" ? request.target : request.event;
	const eligible =
		request.event !== "success" ||
		(request.id === skin?.id && (!request.theme || request.theme === skin.theme));
	const spec = eligible ? skin?.effects?.[event] : undefined;
	const [initial, setInitial] = useState(() =>
		document.hidden || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches
			? undefined
			: spec,
	);
	const show = !!initial && initial === spec;
	const duration = spec?.durationMs ?? SKIN_MOTION[event].durationMs;
	useEffect(() => {
		if (!show) {
			setInitial(undefined);
			return;
		}
		const stop = () => setInitial(undefined);
		const timer = window.setTimeout(stop, duration);
		const media = window.matchMedia?.("(prefers-reduced-motion: reduce)");
		media?.addEventListener("change", stop);
		const unsubscribe = onSceneInterrupt(stop);
		return () => {
			window.clearTimeout(timer);
			media?.removeEventListener("change", stop);
			unsubscribe();
		};
	}, [duration, show]);
	if (!show || !spec) return null;
	return (
		<div
			className="pointer-events-none fixed inset-0 z-bn-preview grid place-items-center overflow-hidden"
			aria-hidden
			data-skin-motion={event}
			data-kind={spec.kind}
			style={{ color: spec.color, animationDuration: `${duration}ms` }}
		>
			{event === "success" && (
				<div className="bn-motion-seal">
					{spec.kind === "burst" && <Shards />}
					<b />
				</div>
			)}
			{spec.kind === "flight" && (
				<svg
					className="bn-motion-plane"
					viewBox="0 0 320 210"
					fill="none"
					aria-hidden="true"
					focusable="false"
				>
					<g className="bn-flight-sky">
						<g stroke="white">
							<circle cx="160" cy="105" r="91" strokeOpacity=".22" />
							<circle
								cx="160"
								cy="105"
								r="97"
								strokeOpacity=".58"
								strokeWidth="2"
								strokeDasharray="43 180 6 12 73 213 8 75"
							/>
							<path d="M55 105h14m182 0h14M160 1v14m0 180v14" strokeOpacity=".65" />
						</g>
						<path
							fill="var(--flight-sun)"
							d="M86 31l3 10 10 3-10 3-3 10-3-10-10-3 10-3zM257 126l2 7 7 2-7 2-2 7-2-7-7-2 7-2z"
						/>
						<path
							fill="white"
							d="M107 16l1.6 6 6 1.6-6 1.6-1.6 6-1.6-6-6-1.6 6-1.6zM236 149l2 8 8 2-8 2-2 8-2-8-8-2 8-2z"
						/>
					</g>
					<g className="bn-flight-craft">
						<g className="bn-flight-trail" fill="white">
							<path d="M-54 169Q36 173 114 119Q40 181-54 169Z" opacity=".9" />
							<path d="M-1 190Q57 184 120 135Q61 189-1 190Z" opacity=".6" />
							<path d="M32 144L90 120 63 134Z" fill="var(--flight-sun)" />
						</g>
						<g transform="translate(49 34)">
							<path d="M6 58L218 9 151 132 110 97 82 123 78 77Z" fill="white" />
							<path d="M6 58L218 9 78 77Z" fill="var(--flight-ice)" />
							<path d="M6 58L218 9 54 70Z" fill="white" />
							<path d="M78 77L218 9 82 123Z" fill="var(--flight-fold)" />
							<path d="M78 77L218 9 87 81 82 123Z" fill="var(--flight-edge)" />
							<path d="M82 123L94 84 113 95Z" fill="var(--flight-shade)" />
							<path d="M94 84L218 9 151 132Z" fill="white" />
							<path d="M218 9L151 132 130 114Z" fill="var(--flight-ice)" />
							<path d="M105 77.4L115 71.3 162 111.8 156.5 121.9Z" fill="var(--flight-edge)" />
							<path d="M120 68.3L124 65.9 167 102.6 164.7 106.8Z" fill="var(--flight-sun)" />
						</g>
					</g>
				</svg>
			)}
		</div>
	);
}
