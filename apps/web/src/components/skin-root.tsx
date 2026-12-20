import { type ReactNode, useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { skinKillSwitchActive } from "../services/skin";
import { syncActiveSkinToStore } from "../services/skin-active";
import { applyDashboardSkin, composeDashboardSkin } from "../services/skin-render";
import { useDraftStore } from "../store/draft";
import { useSessionStore } from "../store/session";
import { useSkinStore } from "../store/skin";
import { useThemeStore } from "../store/theme";
import {
	onSceneInterrupt,
	SkinClicks,
	SkinMotionContext,
	SkinScene,
	useSkinPlayback,
} from "./skin-motion";

/** 悬浮光斑:大尺寸柔光团慢速漂移;位置按序落在四个角落区。 */
const BOKEH_SPOTS = [
	{ left: "8%", top: "12%" },
	{ left: "72%", top: "18%" },
	{ left: "18%", top: "68%" },
	{ left: "70%", top: "70%" },
] as const;

function BokehField({ colors }: { colors: string[] }) {
	return (
		<>
			{colors.slice(0, BOKEH_SPOTS.length).map((color, i) => {
				const spot = BOKEH_SPOTS[i];
				const size = `${34 + i * 8}vmin`;
				return (
					<div
						// oxlint-disable-next-line react/no-array-index-key -- 光斑按位与颜色一一对应
						key={i}
						data-skin-bokeh
						className="absolute rounded-full"
						style={{
							left: spot.left,
							top: spot.top,
							width: size,
							height: size,
							background: `radial-gradient(circle, ${color}, transparent 70%)`,
							filter: "blur(28px)",
							opacity: 0.32,
							animation: `bn-skin-drift ${18 + i * 6}s ease-in-out ${-i * 5}s infinite`,
						}}
					/>
				);
			})}
		</>
	);
}

/** The CSS layer also accounts for the reduced-motion preference. */
function SkinEffectsLayer({ colors }: { colors?: string[] }) {
	if (!colors) return null;
	return (
		<div
			data-skin-effects
			aria-hidden
			className="pointer-events-none fixed inset-0 z-bn-local overflow-hidden"
		>
			<BokehField colors={colors} />
		</div>
	);
}

/**
 * 皮肤应用层。只写 documentElement 的 CSS 变量与 skin store 的 lockedTheme;
 * `dataset.theme` 的唯一 writer 是 ThemeRoot(它读 lockedTheme)—— 两个 effect
 * 抢同一个属性的竞态从结构上消掉。
 */
export function SkinRoot({ children }: { children: ReactNode }) {
	const active = useSkinStore((s) => s.active);
	const preview = useSkinStore((s) => s.preview);
	const killSwitch = useSkinStore((s) => s.killSwitch);
	const cursorsEnabled = useSkinStore((s) => s.cursorsEnabled);
	const resolved = useThemeStore((s) => s.resolved);

	// /api/dashboard/skins/* 在登录门之内 —— 冷启动未登录时拉必 401,得等 authed 翻 true 再拉,
	// 否则「登录后皮肤不生效,刷新才好」。authRequired=false 的部署首个 effect 就拉。
	const authed = useSessionStore((s) => s.authed);
	const authRequired = useSessionStore((s) => s.authRequired);
	const allowed = !authRequired || authed;
	const [playback, play] = useSkinPlayback();
	const started = useRef(false);

	useLayoutEffect(() => {
		useSkinStore.getState().setKillSwitch(skinKillSwitchActive(window.location.search));
		return () => {
			applyDashboardSkin(null);
			useSkinStore.getState().setLockedTheme(null);
		};
	}, []);

	useEffect(() => {
		if (authRequired && !authed) return;
		let current = true;
		const unsubscribe = started.current
			? undefined
			: onSceneInterrupt(() => {
					started.current = true;
				});
		const atStart = useSkinStore.getState().active;
		void syncActiveSkinToStore(() => current && useSkinStore.getState().active === atStart)
			.then((applied) => {
				if (!applied || !current || started.current) return;
				started.current = true;
				play({ event: "startup" });
			})
			.catch(() => {
				// 网络抖动就先默认装;下次 authed 状态变化会再试。
			})
			.finally(unsubscribe);
		return () => {
			current = false;
			unsubscribe?.();
		};
	}, [authed, authRequired, play]);

	const skin = useMemo(
		() => composeDashboardSkin({ active, preview, killSwitch, cursorsEnabled }, resolved),
		[active, preview, killSwitch, cursorsEnabled, resolved],
	);
	useLayoutEffect(() => {
		applyDashboardSkin(skin);
		useSkinStore.getState().setLockedTheme(skin?.lockedTheme ?? null);
	}, [skin]);

	// A completed save is an edge, not an ongoing status that can replay on theme changes.
	const activeMotion = allowed && !preview && skin?.effects?.success ? skin : null;
	useEffect(() => {
		if (!activeMotion) return;
		return useDraftStore.subscribe((state, previous) => {
			if (previous.uiState === "saving" && state.uiState === "saved") {
				play({ event: "success", id: activeMotion.id, theme: activeMotion.theme });
			}
		});
	}, [activeMotion, play]);

	// An explicit dock tap follows the skin on screen, including a try-on.
	const event = playback.request?.event;
	const canPlay = allowed && (event === "chat" || Boolean(preview) === (event === "preview"));
	return (
		<>
			<SkinMotionContext.Provider value={play}>{children}</SkinMotionContext.Provider>
			{playback.request && (
				<SkinScene
					key={playback.sequence}
					request={playback.request}
					skin={canPlay ? skin : null}
				/>
			)}
			<SkinEffectsLayer colors={skin?.effects?.bokeh?.colors} />
			{skin?.effects?.click && allowed && (
				<SkinClicks key={`${skin.id}:${skin.theme}:${!!preview}`} spec={skin.effects.click} />
			)}
		</>
	);
}
