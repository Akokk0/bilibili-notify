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
				<div className="bn-motion-plane">
					<i />
					<i />
					<i />
				</div>
			)}
		</div>
	);
}
