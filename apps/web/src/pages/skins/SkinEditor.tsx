import {
	SKIN_CONTROL_KEYS,
	SKIN_CONTROL_RANGES,
	SKIN_CSS_HOOK_NOTES,
	SKIN_CSS_HOOKS,
	SKIN_CURSOR_KEYS,
	SKIN_EASINGS,
	SKIN_LIMITS,
	SKIN_MOTION,
	type SkinAiEditResponse,
	type SkinAssetUploadResponse,
	type SkinControlKey,
	type SkinCursor,
	type SkinCursorKey,
	type SkinDefaultResponse,
	type SkinEffects,
	type SkinManifest,
	type SkinManifestUpdateResponse,
	type SkinMode,
	type SkinMotionKey,
	type SkinMotionSpec,
	isSkinCursorImage,
	skinAssetKind,
	splitSkinAssets,
} from "@bilibili-notify/contract";
import {
	Btn,
	ConfirmDialog,
	DrawerShell,
	ErrorNote,
	ModalShell,
	Toggle,
} from "@bilibili-notify/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { Picker, TSelect } from "../../components/forms";
import { useSkinMotion } from "../../components/skin-motion";
import { useT } from "../../i18n";
import { api } from "../../services/api";
import { errorTextOf } from "../../services/error-text";
import { skinAssetUrl } from "../../services/skin-render";
import { useSkinStore } from "../../store/skin";
import { useThemeStore } from "../../store/theme";
import {
	addMissingMode,
	COLOR_GROUPS,
	cleanSection,
	colorAlphaOf,
	fontsToText,
	MODE_LABEL,
	missingModeOf,
	type SyncScope,
	setManifestText,
	setModeSection,
	syncModeTo,
	textToFonts,
	toHex6,
	withColorAlpha,
} from "./skin-edit";

/**
 * 皮肤调整抽屉:manifest 的每个语义字段都给了控件,改一下整页立即生效 ——
 * 借 store 的 preview 通道(与试穿同一条注入路径),editing 标记压住试穿浮条。
 * 「保存」PUT /api/dashboard/skins/:id/manifest 就地落盘(资产不动);「取消」丢弃。
 *
 * **编辑器 = 能力全集(硬性原则,主人拍板)**:contract 的 SkinManifest/SkinMode
 * 有的字段,这里必须有编辑口;给 schema 加字段时同步加控件,砍能力时同步撤。
 */

/**
 * 抽屉紧凑输入的样式。**刻意不并进 components/forms 的 T 系列**(2026-08-23 全仓
 * 组件审计核过):那套是「字典 code 驱动」体系(data-code 灵动岛锚点、code 徽章、
 * 默认值更新账本),而皮肤 manifest 字段不在 FIELD_LABELS 字典里;这边还要
 * 「(默认)」出厂快照标注与滑杆控件。硬并等于把皮肤抽屉耦合进配置字典。
 * token 纪律(bg-bn-field + input 挂点)由 input-hook-coverage 两套一起钉。
 */
const inputCls =
	"w-full rounded-lg border border-bn-border bg-bn-field px-2 py-1 text-bn-sm text-bn-text-primary outline-none focus:border-bn-pink";

/**
 * 值是**对象**的那些段 —— `patchSection` 只对它们成立。
 *
 * `railWidth`、`statValueFirst`、`css` 这些标量整个替换就行,没有「合并几个键」这回事;
 * 靠类型把它们挡在外面,而不是靠调用方记得。
 */
type ObjectSection = {
	[K in keyof SkinMode]-?: NonNullable<SkinMode[K]> extends object ? K : never;
}[keyof SkinMode];

export function SkinEditor(props: {
	id: string;
	manifest: SkinManifest;
	/** 包内资产清单(assets/<名>),图片字段的全部可选项 —— 换图走重新上传组包。 */
	assets: string[];
	/**
	 * `assets/<生成名>` → 主人上传时那个文件叫什么,给两个下拉当标签。
	 *
	 * 盘上的名字是随机 hex(**那是安全边界**:原名不进路径 / URL / CSS 的 url()),
	 * 所以「认得出是哪个文件」这件事只能在界面这一层做。没登记的回落成生成名。
	 */
	assetNames: Record<string, string>;
	onClose: () => void;
}) {
	const { id, manifest, assets, assetNames, onClose } = props;
	const t = useT();
	const controlLabels = {
		titleWeight: t("skins.controls.titleWeight"),
		titleSpacing: t("skins.controls.titleSpacing"),
		descriptionLineHeight: t("skins.controls.descriptionLineHeight"),
		pressScale: t("skins.controls.pressScale"),
		pressMs: t("skins.controls.pressMs"),
		popupMs: t("skins.controls.popupMs"),
	} as const satisfies Record<SkinControlKey, string>;
	const radiusLabels = {
		button: t("skins.controls.button"),
		input: t("skins.controls.input"),
		popup: t("skins.controls.popup"),
	} as const;

	const play = useSkinMotion();
	const qc = useQueryClient();
	const [draft, setDraft] = useState<SkinManifest>(manifest);
	/**
	 * 一进来编哪一套:**主人正看着的那一套**,皮肤有的话。
	 *
	 * 只对两套都有的皮肤有意义 —— 当前主题那套不存在(纯浅色皮肤 × 暗色面板)就回落到
	 * 它有的那套,否则编辑器会停在一套不存在的模式上,那是一整屏空控件。
	 *
	 * 读一次就够,不订阅:抽屉开着时主题被锁在 modeKey 上(见下方 preview 那个 effect),
	 * 主人切不动,再订阅只会绕回自己。
	 */
	const [modeKey, setModeKey] = useState<"light" | "dark">(() => {
		const resolved = useThemeStore.getState().resolved;
		if (manifest.modes[resolved]) return resolved;
		return manifest.modes.light ? "light" : "dark";
	});
	const [confirmDiscard, setConfirmDiscard] = useState(false);
	/** 「同步到另一套」的确认框开着没有 —— 覆盖是破坏性的,不该点一下就发生。 */
	const [syncOpen, setSyncOpen] = useState(false);
	/**
	 * 底栏那一条反馈。**至多一条** —— 红的绿的共用一个 state,互斥由类型管着。
	 *
	 * 分成 error / note 两个的时候,互斥全靠每个写点自己记得清对方:传图失败时
	 * 上一条绿色的成功提示还挂在那儿,「让女仆改」成功了也不清。
	 */
	const [feedback, setFeedback] = useState<
		| { tone: "err"; text: string }
		| { tone: "ok"; kind: "pinned" | "restored" }
		| { tone: "ok"; kind: "synced"; mode: "light" | "dark" }
		| null
	>(null);
	const [aiInstruction, setAiInstruction] = useState("");
	const [aiWarnings, setAiWarnings] = useState<string[]>([]);
	/** 包内资产 —— props 是打开那一刻的快照,传了新图就在这儿接着长。 */
	const [assetList, setAssetList] = useState<string[]>(assets);
	/** 同上,原名表。传完当场记上,不用等重开抽屉才认得出刚传的那个。 */
	const [nameMap, setNameMap] = useState<Record<string, string>>(assetNames);
	const [uploading, setUploading] = useState(false);
	const [cursorKey, setCursorKey] = useState<SkinCursorKey>("default");
	const cursorsEnabled = useSkinStore((s) => s.cursorsEnabled);
	/**
	 * 光斑颜色框里主人正在敲的原文;null = 没在敲,显示值从 draft 派生。
	 *
	 * 不能全程受控地 join 回去 —— 那会吃掉正在输入的逗号。但也别存成一份独立的
	 * 文本 state:那样每一条「整份替换 draft」的路径(AI 改完、恢复默认、切模式)
	 * 都得记得回灌一次,漏一次就是输入框里还挂着上一套皮肤的颜色。派生 + 一句
	 * `setBokehRaw(null)` 就够。
	 */
	const [bokehRaw, setBokehRaw] = useState<string | null>(null);
	const dirty = draft !== manifest;

	// 挂载即接管:试穿浮条让位;卸载时归还通道并清预览(未保存的改动随之还原)。
	useEffect(() => {
		useSkinStore.getState().setEditing(true);
		return () => {
			useSkinStore.getState().setEditing(false);
			useSkinStore.getState().setPreview(null);
		};
	}, []);

	// 实时预览:draft 每变一次就走一遍与试穿完全相同的合成注入路径。
	// **modeKey 一并点名**:双套皮肤不说明在编哪一套,预览就按当前主题选,主人在
	// 浅色页上改的每一笔都进了看不见的那一套(见 PreviewSkin.mode)。
	useEffect(() => {
		useSkinStore.getState().setPreview({ id, manifest: draft, mode: modeKey });
	}, [id, draft, modeKey]);

	const save = useMutation({
		// 要发的东西必须走 variables(react-query 回调时序下闭包靠不住)。
		mutationFn: (m: SkinManifest) =>
			api.put<SkinManifestUpdateResponse>(`/api/dashboard/skins/${id}/manifest`, m),
		onSuccess: (result, m) => {
			const st = useSkinStore.getState();
			// 正被哪个槽启用就同步哪个槽的 manifest,编辑保存立即生效
			if (st.active.light?.id === id || st.active.dark?.id === id) {
				st.setActive({
					light: st.active.light?.id === id ? { id, manifest: m } : st.active.light,
					dark: st.active.dark?.id === id ? { id, manifest: m } : st.active.dark,
				});
			}
			void qc.invalidateQueries({ queryKey: ["dashboard", "skins"] });
			setFeedback(null);
			if (st.editing && st.preview?.id === id) st.setPreview(null);
			onClose();
			if (result.ok) play({ event: "success", id });
		},
		// 校验没过时 `message` 只是一句概括,逐条意见在 `issues` —— 一起给主人。
		onError: (e) => setFeedback({ tone: "err", text: errorTextOf(e) }),
	});

	// 「让女仆改」:AI 产物只进 draft(实时预览),不落盘 —— 保存永远主人点。
	// 要发的东西必须走 variables(react-query 回调时序下闭包靠不住)。
	const aiEdit = useMutation({
		mutationFn: (vars: { instruction: string; draft: SkinManifest }) =>
			api.post<SkinAiEditResponse>(`/api/dashboard/skins/${id}/ai`, vars),
		onSuccess: (res) => {
			// 女仆没改出合格的皮肤是 400(`issues` 逐条),走 onError;这里只剩成功那一支。
			setDraft(res.manifest);
			setBokehRaw(null);
			setAiWarnings(res.warnings);
			setAiInstruction("");
			setFeedback(null);
		},
		onError: (e) => setFeedback({ tone: "err", text: errorTextOf(e) }),
	});

	// 出厂快照:挂载拉一次,既喂「恢复默认值」(点击零请求),也喂字段旁的
	// 「(默认)」标注。404(没钉过)走 error → 恢复按钮禁用、全部不标注。
	const snapshot = useQuery({
		queryKey: ["dashboard", "skins", id, "default"],
		queryFn: () => api.get<SkinDefaultResponse>(`/api/dashboard/skins/${id}/default`),
		retry: false,
	});
	const defaultManifest = snapshot.data?.manifest ?? null;

	// 「设为默认值」:把**已保存**的当前 manifest 钉成出厂快照 —— 有未保存改动时
	// 禁用(先保存),免得钉进去的和眼前预览对不上。
	const setDefault = useMutation({
		mutationFn: () => api.put(`/api/dashboard/skins/${id}/default`),
		onSuccess: () => {
			// 快照变了,重拉喂给「(默认)」标注与恢复按钮
			void qc.invalidateQueries({ queryKey: ["dashboard", "skins", id, "default"] });
			setFeedback({ tone: "ok", kind: "pinned" });
		},
		onError: (e) => setFeedback({ tone: "err", text: String((e as Error).message) }),
	});

	// 「恢复默认值」:快照只回填 draft 实时预览(与「让女仆改」同构),落盘仍走保存。
	function restoreDefault(): void {
		if (!defaultManifest) return;
		setDraft(defaultManifest);
		// 快照可能没有当前正在编辑的那套模式,跟着切到它有的那套
		const nextKey = defaultManifest.modes[modeKey]
			? modeKey
			: defaultManifest.modes.light
				? "light"
				: "dark";
		setModeKey(nextKey);
		setBokehRaw(null);
		setFeedback({ tone: "ok", kind: "restored" });
	}

	function requestClose(): void {
		if (dirty) setConfirmDiscard(true);
		else onClose();
	}

	/** 当前正编的这套之外的那一套;单套皮肤时它不存在(下面那颗钮也就不出现)。 */
	const otherKey: "light" | "dark" = modeKey === "light" ? "dark" : "light";

	/**
	 * 把这一套的调整套到另一套上。**只进 draft**(实时预览),落盘仍是主人点保存
	 * 那一下 —— 与「让女仆改」「恢复默认值」同一条律:抽屉里的一切都能整份丢弃。
	 *
	 * 不必动 bokehRaw:改的是**另一套**,当前这套一个字没变,清了反而会打断主人
	 * 正在光斑框里敲的那串逗号。
	 */
	function applySync(scope: SyncScope): void {
		setDraft((d) => syncModeTo(d, modeKey, otherKey, scope));
		setSyncOpen(false);
		setFeedback({
			tone: "ok",
			kind: "synced",
			mode: otherKey,
		});
	}

	/**
	 * 传一份资产(壁纸图、指针或自带字体)进这套皮肤。**立刻落盘**(POST /assets),不等
	 * 主人点保存 —— 资产与 manifest 是两套东西:manifest 能整份丢弃回滚,盘上的文件
	 * 不能。让传图跟着「保存」走,取消一次就得把图重传一次。
	 *
	 * 传完当场选上:会来传的人正是想换这一样,再点一次下拉是多余的一步。
	 *
	 * **落点看服务端给回的名字,不看上传的是什么** —— 那边才是「这份东西存成了图
	 * 还是字体」的权威(它按 mime / 后缀各判各的)。照本地猜的话,两边一旦不同意,
	 * 症状就是一张图被写进 fonts.asset,保存时才被拒收。
	 */
	async function uploadAsset(file: File, cursor?: SkinCursorKey): Promise<void> {
		setUploading(true);
		setFeedback(null);
		try {
			const form = new FormData();
			form.set("file", file);
			if (cursor) form.set("purpose", "cursor");
			const res = await api.upload<SkinAssetUploadResponse>(
				`/api/dashboard/skins/${id}/assets`,
				form,
			);
			setAssetList((prev) => (prev.includes(res.name) ? prev : [...prev, res.name]));
			// 服务端也记了一份(过了清洗),下次打开抽屉以那份为准;这里是乐观回填。
			setNameMap((prev) => ({ ...prev, [res.name]: file.name }));
			const isFont = skinAssetKind(res.name) === "font";
			if (cursor) {
				if (!isSkinCursorImage(res.name))
					throw new Error(t("skins.cursors.invalid", { size: SKIN_LIMITS.cursorSize }));
				updateSection("cursors", (prev) => ({
					...prev,
					[cursor]: { image: res.name, ...res.hotspot },
				}));
			} else if (isFont) {
				// 字体栈原样留着:自带字体排在它前面,拉不下来时还有家族名兜底。
				updateSection("fonts", (prev) => ({ ...(prev ?? {}), asset: res.name }));
			} else {
				updateSection("wallpaper", (prev) => ({ ...(prev ?? {}), image: res.name }));
			}
		} catch (e) {
			setFeedback({ tone: "err", text: e instanceof Error ? e.message : String(e) });
		} finally {
			setUploading(false);
		}
	}

	const mode: SkinMode = draft.modes[modeKey] ?? {};
	// 两个下拉各取各的:资产清单是图与字体的全集,不分流「壁纸图片」里就会冒出 woff2。
	const { images: imageAssets, fonts: fontAssets } = splitSkinAssets(assetList);
	/** 下拉里显示什么。原名没登记(手工压的包、老皮肤)就回落成生成名,不留空。 */
	const assetLabel = (name: string): string => nameMap[name] ?? name;
	const bokehText = bokehRaw ?? (mode.effects?.bokeh?.colors ?? []).join(", ");
	function setSection<K extends keyof SkinMode>(section: K, value: SkinMode[K] | undefined): void {
		setDraft((d) => setModeSection(d, modeKey, section, value));
	}

	/**
	 * 同上,但那一段的旧值是从**此刻的** draft 里取的。
	 *
	 * `await` 之后再改 draft 的调用方必须走这条。渲染闭包里的 `draft` 是那一帧的
	 * 快照,而传一份 20MB 字体要好几秒 —— 主人当然会一边等一边接着调。拿快照去拼
	 * 整段,他这几秒的调整就被按回了旧值(与 react-query 那条「要发的东西必须走
	 * variables」同源)。`modeKey` 反过来该用闭包里的那个:主人是在**那一套**里点的
	 * 上传,传完就该落在那一套上,哪怕他这会儿已经切去看另一套了。
	 */
	function updateSection<K extends keyof SkinMode>(
		section: K,
		update: (prev: SkinMode[K]) => SkinMode[K] | undefined,
	): void {
		setDraft((d) => setModeSection(d, modeKey, section, update(d.modes[modeKey]?.[section])));
	}

	// 「(默认)」标注的比较基准:出厂快照里同一套模式的对应字段。
	const dm: SkinMode = defaultManifest?.modes[modeKey] ?? {};
	/**
	 * 当前值与出厂快照一致(且确实配了值)→ 值旁标「(默认)」。空串与 undefined
	 * 视为同一种「没配」,没配的不标 —— 那是回落原版的占位「默认」,别撞概念。
	 */
	function isDef(cur: string | number | undefined, def: string | number | undefined): boolean {
		if (defaultManifest === null) return false;
		const c = cur === "" ? undefined : cur;
		const d = def === "" ? undefined : def;
		return c !== undefined && c === d;
	}

	const wp = mode.wallpaper ?? {};
	const glass = mode.glass ?? {};
	// 「完全透明」没有独立字段,从数据推断:透明度与模糊都归零即是 —— 与推送卡片
	// 那边「完全透明就是这些值一起归零」的哲学同构。
	const glassClear = colorAlphaOf(glass.background) === 0 && glass.blur === 0;
	/** 透明度滑杆的兜底色相 = 默认装当前模式的玻璃色相。 */
	const glassBaseRgb = modeKey === "dark" ? "30, 41, 59" : "255, 255, 255";
	const colors = mode.colors ?? {};
	const overlayAlpha = colors.overlay === "transparent" ? 0 : colorAlphaOf(colors.overlay);
	const overlayDefault = modeKey === "dark" ? 0.62 : 0.35;
	const chat = mode.chat ?? {};
	const chatWp = chat.wallpaper ?? {};
	const radius = mode.radius ?? {};
	const shadows = mode.shadows ?? {};
	const effects = mode.effects ?? {};
	const cursor = mode.cursors?.[cursorKey];
	const cursorLabels: Record<SkinCursorKey, string> = {
		default: t("skins.cursors.default"),
		pointer: t("skins.cursors.pointer"),
		text: t("skins.cursors.text"),
		disabled: t("skins.cursors.disabled"),
		wait: t("skins.cursors.wait"),
		grab: t("skins.cursors.grab"),
	};
	const missing = missingModeOf(draft);

	/**
	 * 往一段里合并几个字段:值为 undefined / 空串的键即删,整段空了字段本身消失
	 * (`cleanSection` 的律)。
	 *
	 * 这段话此前只有 effects 与 chat 两段有简写,另外五段把
	 * `setSection(X, cleanSection({ ...X, k: v }))` 原样写了十二遍 —— 同一个动作两种
	 * 写法,而这个抽屉的原则是「编辑器 = 能力全集」,字段只会越加越多。
	 */
	function patchSection<K extends ObjectSection>(
		section: K,
		patch: Partial<NonNullable<SkinMode[K]>>,
	): void {
		const prev = (mode[section] ?? {}) as Record<string, unknown>;
		setSection(section, cleanSection({ ...prev, ...patch }) as SkinMode[K]);
	}

	/** 动效字段。 */
	const setEffects = (patch: Partial<SkinEffects>): void => patchSection("effects", patch);

	/** chat 段。 */
	const setChat = (patch: Partial<NonNullable<SkinMode["chat"]>>): void =>
		patchSection("chat", patch);

	return (
		<DrawerShell onClose={requestClose} width={420} ariaLabel={t("skinUi.SkinEditor.4")}>
			<div className="flex items-center justify-between gap-2 border-b border-bn-border-subtle px-4 py-3">
				<div>
					<div className="text-bn-md font-bold">{t("skinUi.SkinEditor.5")}</div>
					<div className="text-bn-xs text-bn-text-secondary">{t("skinUi.SkinEditor.6")}</div>
				</div>
			</div>

			<div className="space-y-1.5 border-b border-bn-border-subtle px-4 py-3">
				<textarea
					data-bn="input textarea"
					aria-label={t("skinUi.SkinEditor.7")}
					value={aiInstruction}
					onChange={(e) => setAiInstruction(e.target.value)}
					placeholder={t("skinUi.SkinEditor.8")}
					rows={2}
					className={`${inputCls} resize-y`}
				/>
				<div className="flex items-start justify-between gap-2">
					{aiWarnings.length > 0 ? (
						<span className="min-w-0 flex-1 text-bn-xs leading-4 text-bn-warning">
							{aiWarnings.join(";")}
						</span>
					) : (
						<span className="text-bn-xs text-bn-text-tertiary">{t("skinUi.SkinEditor.9")}</span>
					)}
					<Btn
						size="sm"
						disabled={aiEdit.isPending || aiInstruction.trim() === ""}
						onClick={() => aiEdit.mutate({ instruction: aiInstruction.trim(), draft })}
					>
						{aiEdit.isPending ? t("skinUi.SkinEditor.10") : t("skinUi.SkinEditor.11")}
					</Btn>
				</div>
			</div>

			<div className="flex-1 space-y-3 px-4 py-3">
				{/* 模式选择与补套 */}
				<div className="flex flex-wrap items-center gap-1.5">
					{/* 与皮肤库那边的深浅切换是同一个概念,用同一个控件 —— 各画一套的话
					    两处长得不一样,而且少了 Picker 自带的 aria-pressed。 */}
					<Picker
						value={modeKey}
						onChange={(k) => {
							setModeKey(k);
							setBokehRaw(null);
						}}
						options={(["light", "dark"] as const)
							.filter((k) => draft.modes[k])
							.map((k) => ({ value: k, label: MODE_LABEL[k] }))}
					/>
					{missing ? (
						<Btn size="sm" variant="outline" onClick={() => setDraft(addMissingMode(draft))}>
							{t("skinUi.SkinEditor.12")}
							{MODE_LABEL[missing]}
						</Btn>
					) : (
						// 双套时这个位置换成「同步」:一颗是造出另一套,一颗是让另一套跟这套走,
						// 两者天然互斥 —— 缺套时无从同步,双套时无从补。
						<Btn size="sm" variant="outline" onClick={() => setSyncOpen(true)}>
							{t("skinUi.SkinEditor.13")}
							{MODE_LABEL[otherKey]}
						</Btn>
					)}
				</div>
				<p className="text-bn-xs leading-4 text-bn-text-tertiary">{t("skinUi.SkinEditor.14")}</p>

				<Fold title={t("skinUi.SkinEditor.15")} defaultOpen>
					<TextField
						label={t("skinUi.SkinEditor.16")}
						value={draft.name}
						isDefault={isDef(draft.name, defaultManifest?.name)}
						onChange={(v) => setDraft({ ...draft, name: v })}
					/>
					<TextField
						label={t("skinUi.SkinEditor.17")}
						value={draft.author ?? ""}
						isDefault={isDef(draft.author, defaultManifest?.author)}
						onChange={(v) => setDraft(withOptional(draft, "author", v))}
					/>
					<TextField
						label={t("skinUi.SkinEditor.18")}
						value={draft.description ?? ""}
						isDefault={isDef(draft.description, defaultManifest?.description)}
						onChange={(v) => setDraft(withOptional(draft, "description", v))}
					/>
					<TextField
						label={t("skinUi.SkinEditor.19")}
						value={draft.texts?.headerTitle ?? ""}
						placeholder={t("skinUi.SkinEditor.20")}
						isDefault={isDef(draft.texts?.headerTitle, defaultManifest?.texts?.headerTitle)}
						onChange={(v) => setDraft(setManifestText(draft, "headerTitle", v))}
					/>
					<TextField
						label={t("skinUi.SkinEditor.21")}
						value={draft.texts?.chatPlaceholder ?? ""}
						placeholder={t("skinUi.SkinEditor.22")}
						isDefault={isDef(draft.texts?.chatPlaceholder, defaultManifest?.texts?.chatPlaceholder)}
						onChange={(v) => setDraft(setManifestText(draft, "chatPlaceholder", v))}
					/>
				</Fold>

				<Fold title={t("skinUi.SkinEditor.23")} defaultOpen>
					<FieldRow label={t("skinUi.SkinEditor.24")}>
						<textarea
							data-bn="input textarea"
							aria-label={t("skinUi.SkinEditor.25")}
							value={mode.page?.background ?? ""}
							onChange={(e) =>
								setSection("page", e.target.value ? { background: e.target.value } : undefined)
							}
							placeholder={t("skinUi.SkinEditor.26")}
							rows={2}
							className={`${inputCls} resize-y font-mono text-bn-xs`}
						/>
					</FieldRow>
					<WallpaperFields
						imageLabel={t("skins.select.image")}
						prefix={t("skins.select.wallpaper")}
						wp={wp}
						def={dm.wallpaper}
						assets={imageAssets}
						assetLabel={assetLabel}
						isDef={isDef}
						onChange={(next) => setSection("wallpaper", next)}
						afterImage={
							<UploadRow
								label={t("skinUi.SkinEditor.27")}
								accept="image/png,image/jpeg,image/webp"
								uploading={uploading}
								onFile={uploadAsset}
							/>
						}
					/>
				</Fold>

				<Fold title={t("skinUi.SkinEditor.28")} defaultOpen>
					{/* 与推送卡片同名同义的一对(玻璃片透明度 + 完全透明):完全透明 =
					    透明度与模糊一起归零(那边的哲学),关闭清字段回默认装。这里也是
					    AI 聊天玻璃的唯一调节入口 —— 聊天玻璃族直接吃 --bn-glass-* token。 */}
					<RangeField
						label={t("skinUi.SkinEditor.29")}
						min={0}
						max={1}
						step={0.05}
						value={colorAlphaOf(glass.background) ?? undefined}
						fallback={modeKey === "dark" ? 0.72 : 0.7}
						clearable={false}
						disabled={glassClear}
						isDefault={isDef(
							colorAlphaOf(glass.background) ?? undefined,
							colorAlphaOf(dm.glass?.background) ?? undefined,
						)}
						onChange={(v) =>
							setSection(
								"glass",
								cleanSection({
									...glass,
									background: withColorAlpha(glass.background, v ?? 0.7, glassBaseRgb),
								}),
							)
						}
					/>
					<FieldRow label={t("skinUi.SkinEditor.30")}>
						<Toggle
							value={glassClear}
							onChange={(b) =>
								setSection(
									"glass",
									cleanSection(
										b
											? {
													...glass,
													background: withColorAlpha(glass.background, 0, glassBaseRgb),
													blur: 0,
												}
											: { ...glass, background: undefined, blur: undefined },
									),
								)
							}
							ariaLabel={t("skinUi.SkinEditor.31")}
							size="sm"
						/>
					</FieldRow>
					{/* 编辑器 = 能力全集(主人定的原则):透明度对是便利入口,下面是
					    玻璃的全部字段 —— schema 有的这里都要有编辑口。 */}
					<ColorField
						label={t("skinUi.SkinEditor.32")}
						value={glass.background}
						isDefault={isDef(glass.background, dm.glass?.background)}
						onChange={(v) => patchSection("glass", { background: v })}
					/>
					<ColorField
						label={t("skinUi.SkinEditor.33")}
						value={glass.border}
						isDefault={isDef(glass.border, dm.glass?.border)}
						onChange={(v) => patchSection("glass", { border: v })}
					/>
					<ColorField
						label={t("skinUi.SkinEditor.34")}
						value={glass.strongBackground}
						isDefault={isDef(glass.strongBackground, dm.glass?.strongBackground)}
						onChange={(v) => patchSection("glass", { strongBackground: v })}
					/>
					<ColorField
						label={t("skinUi.SkinEditor.35")}
						value={glass.strongBorder}
						isDefault={isDef(glass.strongBorder, dm.glass?.strongBorder)}
						onChange={(v) => patchSection("glass", { strongBorder: v })}
					/>
					<RangeField
						label={t("skinUi.SkinEditor.36")}
						min={SKIN_LIMITS.glassBlur.min}
						max={SKIN_LIMITS.glassBlur.max}
						step={1}
						unit="px"
						value={glass.blur}
						fallback={12}
						isDefault={isDef(glass.blur, dm.glass?.blur)}
						onChange={(v) => patchSection("glass", { blur: v })}
					/>
					<RangeField
						label={t("skinUi.SkinEditor.37")}
						min={SKIN_LIMITS.glassBlur.min}
						max={SKIN_LIMITS.glassBlur.max}
						step={1}
						unit="px"
						value={glass.strongBlur}
						fallback={16}
						isDefault={isDef(glass.strongBlur, dm.glass?.strongBlur)}
						onChange={(v) => patchSection("glass", { strongBlur: v })}
					/>
				</Fold>

				<Fold title={t("skinUi.SkinEditor.38")}>
					{COLOR_GROUPS.map((group) => (
						<div key={group.label} className="space-y-1.5">
							<div className="pt-1 text-bn-xs font-semibold text-bn-text-tertiary">
								{group.label}
							</div>
							{group.keys.map(({ key, label }) => (
								<ColorField
									key={key}
									label={label}
									value={colors[key]}
									isDefault={isDef(colors[key], dm.colors?.[key])}
									onChange={(v) => patchSection("colors", { [key]: v })}
								/>
							))}
						</div>
					))}
					<RangeField
						label={t("skins.controls.overlayAlpha")}
						min={0}
						max={1}
						step={0.01}
						fallback={overlayDefault}
						value={overlayAlpha ?? undefined}
						clearable={false}
						disabled={Boolean(colors.overlay) && overlayAlpha === null}
						isDefault={isDef(colors.overlay, dm.colors?.overlay)}
						onChange={(v) =>
							patchSection("colors", {
								overlay: withColorAlpha(
									colors.overlay,
									v ?? overlayDefault,
									modeKey === "dark" ? "2, 6, 23" : "0, 0, 0",
								),
							})
						}
					/>
				</Fold>

				<Fold title={t("skinUi.SkinEditor.39")}>
					<p className="text-bn-xs leading-4 text-bn-text-tertiary">{t("skinUi.SkinEditor.40")}</p>
					<FieldRow label={t("skinUi.SkinEditor.41")}>
						<textarea
							data-bn="input textarea"
							aria-label={t("skinUi.SkinEditor.42")}
							value={chat.background ?? ""}
							onChange={(e) => setChat({ background: e.target.value || undefined })}
							placeholder={t("skinUi.SkinEditor.43")}
							rows={2}
							className={`${inputCls} resize-y font-mono text-bn-xs`}
						/>
					</FieldRow>
					<WallpaperFields
						imageLabel={t("skins.select.chatImage")}
						prefix={t("skins.select.chatImage")}
						wp={chatWp}
						def={dm.chat?.wallpaper}
						assets={imageAssets}
						assetLabel={assetLabel}
						isDef={isDef}
						onChange={(next) => setChat({ wallpaper: next })}
					/>
				</Fold>

				<Fold title={t("skins.controls.title")}>
					{(["button", "input", "popup"] as const).map((key) => (
						<NumberField
							key={key}
							label={radiusLabels[key]}
							value={radius[key]}
							isDefault={isDef(radius[key], dm.radius?.[key])}
							placeholder={t("skinUi.SkinEditor.47", {
								value0: SKIN_LIMITS.radiusControl.min,
								value1: SKIN_LIMITS.radiusControl.max,
							})}
							{...SKIN_LIMITS.radiusControl}
							onChange={(v) => patchSection("radius", { [key]: v })}
						/>
					))}
					{SKIN_CONTROL_KEYS.map((key) => (
						<RangeField
							key={key}
							label={controlLabels[key]}
							{...SKIN_CONTROL_RANGES[key]}
							value={mode.controls?.[key]}
							isDefault={isDef(mode.controls?.[key], dm.controls?.[key])}
							onChange={(v) => patchSection("controls", { [key]: v })}
						/>
					))}
					<FieldRow label={t("skins.controls.easing")}>
						<Picker<"" | (typeof SKIN_EASINGS)[number]>
							value={mode.controls?.easing ?? ""}
							options={[
								{ value: "", label: t("skins.controls.inherit") },
								...SKIN_EASINGS.map((value) => ({ value, label: value })),
							]}
							onChange={(value) => patchSection("controls", { easing: value || undefined })}
						/>
					</FieldRow>
				</Fold>

				<Fold title={t("skinUi.SkinEditor.44")}>
					<RangeField
						label={t("skinUi.SkinEditor.45")}
						min={SKIN_LIMITS.radiusCard.min}
						max={SKIN_LIMITS.radiusCard.max}
						step={1}
						unit="px"
						value={radius.card}
						fallback={14}
						isDefault={isDef(radius.card, dm.radius?.card)}
						onChange={(v) => patchSection("radius", { card: v })}
					/>
					<NumberField
						label={t("skinUi.SkinEditor.46")}
						value={radius.pill}
						isDefault={isDef(radius.pill, dm.radius?.pill)}
						placeholder={t("skinUi.SkinEditor.47", {
							value0: SKIN_LIMITS.radiusPill.min,
							value1: SKIN_LIMITS.radiusPill.max,
						})}
						min={SKIN_LIMITS.radiusPill.min}
						max={SKIN_LIMITS.radiusPill.max}
						onChange={(v) => patchSection("radius", { pill: v })}
					/>
					<RangeField
						label={t("skinUi.SkinEditor.48")}
						min={SKIN_LIMITS.railWidth.min}
						max={SKIN_LIMITS.railWidth.max}
						step={4}
						unit="px"
						value={mode.railWidth}
						fallback={220}
						isDefault={isDef(mode.railWidth, dm.railWidth)}
						onChange={(v) => setSection("railWidth", v)}
					/>
					<FieldRow label={t("skins.statValueFirst")}>
						<Toggle
							ariaLabel={t("skins.statValueFirst")}
							value={mode.statValueFirst ?? false}
							onChange={(checked) => setSection("statValueFirst", checked || undefined)}
							size="sm"
						/>
					</FieldRow>
					<TextField
						label={t("skinUi.SkinEditor.49")}
						mono
						value={shadows.card ?? ""}
						isDefault={isDef(shadows.card, dm.shadows?.card)}
						placeholder={t("skinUi.SkinEditor.50")}
						onChange={(v) => patchSection("shadows", { card: v })}
					/>
					<TextField
						label={t("skinUi.SkinEditor.51")}
						mono
						value={shadows.elev ?? ""}
						isDefault={isDef(shadows.elev, dm.shadows?.elev)}
						placeholder={t("skinUi.SkinEditor.52")}
						onChange={(v) => patchSection("shadows", { elev: v })}
					/>
				</Fold>

				<Fold title={t("skins.cursors.title")}>
					<p className="text-bn-xs leading-4 text-bn-text-secondary">
						{t("skins.cursors.hint", { size: SKIN_LIMITS.cursorSize })}
					</p>
					{!cursorsEnabled && (
						<p className="text-bn-xs text-bn-text-secondary">{t("skins.cursors.off")}</p>
					)}
					<Picker<SkinCursorKey>
						value={cursorKey}
						onChange={setCursorKey}
						options={SKIN_CURSOR_KEYS.map((key) => ({
							value: key,
							label: cursorLabels[key],
						}))}
					/>
					<SelectField
						label={t("skins.cursors.image")}
						value={cursor?.image ?? ""}
						isDefault={isDef(cursor?.image, dm.cursors?.[cursorKey]?.image)}
						options={[
							{ value: "", label: t("skins.cursors.system") },
							...imageAssets
								.filter(isSkinCursorImage)
								.map((image) => ({ value: image, label: assetLabel(image) })),
						]}
						onChange={(image) => {
							if (image !== cursor?.image)
								patchSection("cursors", { [cursorKey]: image ? { image } : undefined });
						}}
					/>
					<UploadRow
						label={t("skins.cursors.upload")}
						accept="image/png,.cur,.ani"
						uploading={uploading}
						onFile={(file) => uploadAsset(file, cursorKey)}
					/>
					<p className="text-bn-xs leading-4 text-bn-text-secondary">{t("skins.cursors.export")}</p>
					{cursor && (
						<CursorHotspot
							key={cursor.image}
							src={skinAssetUrl(id, cursor.image)}
							cursor={cursor}
							onChange={(next) => patchSection("cursors", { [cursorKey]: next })}
						/>
					)}
				</Fold>

				<Fold title={t("skinUi.SkinEditor.53")}>
					<SelectField
						label={t("skins.select.font")}
						value={mode.fonts?.asset ?? ""}
						isDefault={isDef(mode.fonts?.asset, dm.fonts?.asset)}
						onChange={(v) => patchSection("fonts", { asset: v || undefined })}
						options={[
							{ value: "", label: t("skins.select.noFont") },
							...fontAssets.map((a) => ({ value: a, label: assetLabel(a) })),
						]}
					/>
					<UploadRow
						label={t("skinUi.SkinEditor.54")}
						accept=".woff2,.woff,.ttf,.otf,font/woff2,font/woff,font/ttf,font/otf"
						uploading={uploading}
						onFile={uploadAsset}
					/>
					<TextField
						label={t("skinUi.SkinEditor.55")}
						value={fontsToText(mode.fonts?.body)}
						isDefault={isDef(fontsToText(mode.fonts?.body), fontsToText(dm.fonts?.body))}
						placeholder={t("skinUi.SkinEditor.56")}
						onChange={(v) => {
							// 自带字体那一栏**不能被顺手清掉** —— 两栏是「先用文件、拉不下来
							// 再退到家族名」的一对,改字体栈不该把主人传的那款字弄没。
							const body = textToFonts(v);
							patchSection("fonts", { body });
						}}
					/>
					<p className="text-bn-xs leading-4 text-bn-text-tertiary">{t("skinUi.SkinEditor.57")}</p>
				</Fold>

				<Fold title={t("skinUi.SkinEditor.58")}>
					<FieldRow label={t("skinUi.SkinEditor.59")}>
						<Toggle
							value={Boolean(effects.glassShine)}
							onChange={(b) => setEffects({ glassShine: b ? {} : undefined })}
							ariaLabel={t("skinUi.SkinEditor.60")}
							size="sm"
						/>
					</FieldRow>
					{effects.glassShine ? (
						<ColorField
							label={t("skinUi.SkinEditor.61")}
							value={effects.glassShine.color}
							isDefault={isDef(effects.glassShine.color, dm.effects?.glassShine?.color)}
							onChange={(v) => setEffects({ glassShine: v === "" ? {} : { color: v } })}
						/>
					) : null}
					<TextField
						label={t("skinUi.SkinEditor.62")}
						mono
						value={bokehText}
						isDefault={isDef(bokehText, (dm.effects?.bokeh?.colors ?? []).join(", "))}
						placeholder={t("skinUi.SkinEditor.63")}
						onChange={(v) => {
							setBokehRaw(v);
							const colors = v
								.split(",")
								.map((s) => s.trim())
								.filter(Boolean)
								.slice(0, 4);
							setEffects({ bokeh: colors.length > 0 ? { colors } : undefined });
						}}
					/>
					<MotionFields
						effects={effects}
						defaults={dm.effects}
						isDef={isDef}
						onChange={setEffects}
					/>
					<p className="text-bn-xs leading-4 text-bn-text-tertiary">{t("skinUi.SkinEditor.64")}</p>
				</Fold>

				<Fold title={t("skinUi.SkinEditor.65")}>
					<p className="text-bn-xs leading-4 text-bn-text-tertiary">
						{t("skinUi.SkinEditor.66")}
						<code className="rounded-sm bg-bn-code-bg px-1">{t("skinUi.SkinEditor.67")}</code>
						{t("skinUi.SkinEditor.68")}
					</p>
					<ul aria-label={t("skinUi.SkinEditor.69")} className="flex flex-wrap gap-1">
						{SKIN_CSS_HOOKS.map((hook) => (
							<li key={hook}>
								<code
									title={SKIN_CSS_HOOK_NOTES[hook]}
									className="cursor-help rounded-sm bg-bn-code-bg px-1 font-mono text-bn-2xs text-bn-text-secondary"
								>
									{hook}
								</code>
							</li>
						))}
					</ul>
					<FieldRow label={t("skinUi.SkinEditor.70")}>
						<textarea
							data-bn="input textarea"
							aria-label={t("skinUi.SkinEditor.71")}
							value={draft.css ?? ""}
							onChange={(e) => setDraft(withOptional(draft, "css", e.target.value))}
							placeholder={t("skinUi.SkinEditor.72", {
								example: '[data-bn="glass"]:hover { box-shadow: 0 0 24px rgba(251,114,153,0.4); }',
							})}
							rows={6}
							className={`${inputCls} resize-y font-mono text-bn-xs`}
						/>
					</FieldRow>
					<FieldRow label={t("skinUi.SkinEditor.73")}>
						<textarea
							data-bn="input textarea"
							aria-label={t("skinUi.SkinEditor.74")}
							value={mode.css ?? ""}
							onChange={(e) => setSection("css", e.target.value || undefined)}
							placeholder={t("skinUi.SkinEditor.75")}
							rows={4}
							className={`${inputCls} resize-y font-mono text-bn-xs`}
						/>
					</FieldRow>
				</Fold>
			</div>

			<div className="sticky bottom-0 space-y-2 border-t border-bn-border-subtle bg-bn-surface-strong/80 px-4 py-3 backdrop-blur-sm">
				{feedback?.tone === "err" ? (
					<ErrorNote>
						{t("skinUi.SkinEditor.76")}
						{feedback.text}
					</ErrorNote>
				) : null}
				{feedback?.tone === "ok" ? (
					<p className="text-bn-xs text-bn-success-text">
						{feedback.kind === "pinned"
							? t("skinUi.SkinEditor.1")
							: feedback.kind === "restored"
								? t("skinUi.SkinEditor.2")
								: feedback.kind === "synced"
									? t("skinUi.SkinEditor.3", { value0: MODE_LABEL[feedback.mode] })
									: null}
					</p>
				) : null}
				<div className="flex flex-wrap items-center justify-between gap-2">
					<div className="flex gap-2">
						<Btn
							size="sm"
							variant="outline"
							onClick={() => setDefault.mutate()}
							disabled={dirty || setDefault.isPending}
							title={dirty ? t("skinUi.SkinEditor.77") : t("skinUi.SkinEditor.78")}
						>
							{t("skinUi.SkinEditor.79")}
						</Btn>
						<Btn
							size="sm"
							variant="outline"
							onClick={restoreDefault}
							disabled={!defaultManifest}
							title={defaultManifest ? t("skinUi.SkinEditor.80") : t("skinUi.SkinEditor.81")}
						>
							{t("skinUi.SkinEditor.82")}
						</Btn>
					</div>
					<div className="flex gap-2">
						<Btn variant="outline" onClick={requestClose} disabled={save.isPending}>
							{t("skinUi.SkinEditor.83")}
						</Btn>
						<Btn
							onClick={() => save.mutate(draft)}
							disabled={save.isPending || draft.name.trim().length === 0}
						>
							{save.isPending ? t("skinUi.SkinEditor.84") : t("skinUi.SkinEditor.85")}
						</Btn>
					</div>
				</div>
			</div>

			{syncOpen ? (
				<SyncModeDialog
					from={modeKey}
					to={otherKey}
					onPick={applySync}
					onCancel={() => setSyncOpen(false)}
				/>
			) : null}

			{confirmDiscard ? (
				<ConfirmDialog
					title={t("skinUi.SkinEditor.86")}
					message={t("skinUi.SkinEditor.87")}
					danger
					confirmLabel={t("skinUi.SkinEditor.88")}
					onConfirm={() => {
						setConfirmDiscard(false);
						onClose();
					}}
					onCancel={() => setConfirmDiscard(false)}
				/>
			) : null}
		</DrawerShell>
	);
}

/** manifest 顶层可选字符串字段(author / description / css):空串即删除。 */
function withOptional(
	m: SkinManifest,
	key: "author" | "description" | "css",
	value: string,
): SkinManifest {
	const next = { ...m };
	if (value === "") delete next[key];
	else next[key] = value;
	return next;
}

// ---- 局部小控件 -----------------------------------------------------------

/**
 * 传一份文件进来的那一行。图与字体两处只差三样:标签、`accept`、无障碍名。
 *
 * **不用 `packages/ui` 的 `AddFileButton`**:那件把 input 藏进虚线 `<label>` 里,长的是
 * 「空位卡片」的样子;这两行要的是抽屉里紧挨着下拉的一条窄行 —— 原生 input 连着它自己那颗
 * `file:` 钮,一眼看得出挑没挑过文件。(「它不重置 `value`」曾是第二条理由,已经不成立:
 * 那条现在长在 `AddFileButton` 本体里。)
 */
function UploadRow(props: {
	label: string;
	accept: string;
	uploading: boolean;
	onFile: (file: File) => void;
}) {
	const tx = useT();

	const { label, accept, uploading, onFile } = props;
	return (
		<FieldRow label={label}>
			<div className="flex items-center gap-2">
				<input
					aria-label={label}
					type="file"
					accept={accept}
					disabled={uploading}
					onChange={(e) => {
						const file = e.target.files?.[0];
						// 输入框清空:同一份文件连传两次时 change 不会再触发。
						e.target.value = "";
						if (file) onFile(file);
					}}
					className="w-full text-bn-xs text-bn-text-secondary file:mr-2 file:rounded-md file:border-0 file:bg-bn-surface-muted file:px-2 file:py-1 file:text-bn-xs file:text-bn-text-primary"
				/>
				{uploading ? (
					<span className="shrink-0 text-bn-xs text-bn-text-secondary">
						{tx("skinUi.SkinEditor.89")}
					</span>
				) : null}
			</div>
		</FieldRow>
	);
}

/**
 * 一组壁纸字段:图片 + (选了图才出现的)铺法 / 位置 / 遮罩 / 模糊。
 *
 * 整页壁纸与聊天壁纸吃的是同一个 `SkinWallpaper`,两处只差标签前缀、比较基准与
 * 落点。抄成两份的话,给 schema 加一个壁纸字段就得记得改两处 —— 漏一处的症状是
 * 「整页调得动、聊天调不动」,而这是本仓明令禁止的半吊子(编辑器 = 能力全集)。
 */
function WallpaperFields(props: {
	/** 图片那一行的标签(整页叫「壁纸图片」,聊天叫「聊天壁纸」,不同构)。 */
	imageLabel: string;
	/** 其余各行的标签前缀,如「壁纸」→「壁纸铺法」。 */
	prefix: string;
	wp: NonNullable<SkinMode["wallpaper"]>;
	/** 出厂快照里对应的那段,喂「(默认)」标注。 */
	def: SkinMode["wallpaper"];
	assets: string[];
	isDef: (cur: string | number | undefined, def: string | number | undefined) => boolean;
	/** 改完的整段 wallpaper(已 clean);undefined = 这套不要壁纸。 */
	onChange: (next: SkinMode["wallpaper"]) => void;
	/** 生成名 → 显示名(主人上传时的原文件名);没登记就回落成生成名。 */
	assetLabel: (name: string) => string;
	/** 图片下拉之后插一段 —— 整页那边是「上传图片」那一行。 */
	afterImage?: ReactNode;
}) {
	const { imageLabel, prefix, wp, def, assets, assetLabel, isDef, onChange, afterImage } = props;
	const t = useT();
	return (
		<>
			<SelectField
				label={imageLabel}
				value={wp.image ?? ""}
				isDefault={isDef(wp.image, def?.image)}
				onChange={(v) => onChange(v === "" ? undefined : { ...wp, image: v })}
				options={[
					{ value: "", label: t("skins.select.noWallpaper") },
					...assets.map((a) => ({ value: a, label: assetLabel(a) })),
				]}
			/>
			{afterImage}
			{wp.image ? (
				<>
					<SelectField
						label={t("skins.select.fit", { prefix })}
						value={wp.fit ?? ""}
						isDefault={isDef(wp.fit, def?.fit)}
						onChange={(v) =>
							onChange(cleanSection({ ...wp, fit: (v || undefined) as typeof wp.fit }))
						}
						options={[
							{ value: "", label: t("skins.select.fitDefault") },
							{ value: "cover", label: t("skins.select.fitCover") },
							{ value: "contain", label: t("skins.select.fitContain") },
							{ value: "tile", label: t("skins.select.fitTile") },
						]}
					/>
					<TextField
						label={t("skinUi.SkinEditor.90", { value0: prefix })}
						value={wp.position ?? ""}
						isDefault={isDef(wp.position, def?.position)}
						placeholder={t("skinUi.SkinEditor.91")}
						onChange={(v) => onChange(cleanSection({ ...wp, position: v }))}
					/>
					<RangeField
						label={t("skinUi.SkinEditor.92", { value0: prefix })}
						min={SKIN_LIMITS.wallpaperOverlay.min}
						max={SKIN_LIMITS.wallpaperOverlay.max}
						step={0.05}
						value={wp.overlay}
						fallback={0}
						isDefault={isDef(wp.overlay, def?.overlay)}
						onChange={(v) => onChange(cleanSection({ ...wp, overlay: v }))}
					/>
					<RangeField
						label={t("skinUi.SkinEditor.93", { value0: prefix })}
						min={SKIN_LIMITS.wallpaperBlur.min}
						max={SKIN_LIMITS.wallpaperBlur.max}
						step={1}
						value={wp.blur}
						fallback={0}
						isDefault={isDef(wp.blur, def?.blur)}
						onChange={(v) => onChange(cleanSection({ ...wp, blur: v }))}
					/>
				</>
			) : null}
		</>
	);
}

/**
 * 「同步到另一套」的三选一。ConfirmDialog 只有确认/取消两颗,这里要三颗。
 *
 * 每颗底下带一行小字:两种套法的差别是「配色跟不跟着走」,而这件事点下去之前
 * 看不出来 —— 猜错了另一套的配色当场没了(只是没落盘,取消还能救回来)。
 */
function SyncModeDialog(props: {
	from: "light" | "dark";
	to: "light" | "dark";
	onPick: (scope: SyncScope) => void;
	onCancel: () => void;
}) {
	const tx = useT();

	const { from, to } = props;
	return (
		<ModalShell
			onCancel={props.onCancel}
			width={360}
			bodyClassName="p-5"
			title={tx("skinUi.SkinEditor.94", { value0: MODE_LABEL[from], value1: MODE_LABEL[to] })}
			description={tx("skinUi.SkinEditor.95", { value0: MODE_LABEL[to] })}
		>
			<div className="flex flex-col gap-2">
				<Btn variant="outline" onClick={() => props.onPick("layout")}>
					{tx("skinUi.SkinEditor.96")}
				</Btn>
				<p className="-mt-1 px-0.5 text-bn-xs leading-4 text-bn-text-tertiary">
					{tx("skinUi.SkinEditor.97")}
				</p>
				<Btn variant="outline" onClick={() => props.onPick("all")}>
					{tx("skinUi.SkinEditor.98")}
				</Btn>
				<p className="-mt-1 px-0.5 text-bn-xs leading-4 text-bn-text-tertiary">
					{tx("skinUi.SkinEditor.syncExplanation", { to: MODE_LABEL[to], from: MODE_LABEL[from] })}
				</p>
				<Btn variant="outline" onClick={props.onCancel}>
					{tx("skinUi.SkinEditor.102")}
				</Btn>
			</div>
		</ModalShell>
	);
}

function MotionFields({
	effects,
	defaults,
	isDef,
	onChange,
}: {
	effects: SkinEffects;
	defaults?: SkinEffects;
	isDef: (cur: string | number | undefined, def: string | number | undefined) => boolean;
	onChange: (patch: Partial<SkinEffects>) => void;
}) {
	const t = useT();
	const labels = {
		click: t("skins.motion.click"),
		startup: t("skins.motion.startup"),
		chat: t("skins.motion.chat"),
		success: t("skins.motion.success"),
		ripple: t("skins.motion.ripple"),
		shards: t("skins.motion.shards"),
		sweep: t("skins.motion.sweep"),
		flight: t("skins.motion.flight"),
		check: t("skins.motion.check"),
		burst: t("skins.motion.burst"),
	};
	const play = useSkinMotion();
	return (
		<>
			{(Object.keys(SKIN_MOTION) as SkinMotionKey[]).map((key) => {
				const spec = SKIN_MOTION[key];
				const value = effects[key];
				const label = labels[key];
				const change = (next?: SkinMotionSpec) => onChange({ [key]: next && cleanSection(next) });
				return (
					<fieldset
						key={key}
						aria-label={label}
						className="min-w-0 space-y-2 border-t border-bn-border-subtle pt-2"
					>
						<div className="flex flex-wrap items-center gap-2">
							<span className="w-20 text-bn-sm text-bn-text-secondary">{label}</span>
							<Picker<SkinMotionSpec["kind"] | "off">
								value={value?.kind ?? "off"}
								options={[
									{ value: "off", label: t("skins.motion.off") },
									...spec.kinds.map((kind) => ({ value: kind, label: labels[kind] })),
								]}
								onChange={(kind) => {
									if (kind !== (value?.kind ?? "off"))
										change(kind === "off" ? undefined : { ...value, kind });
								}}
							/>
							{value && key !== "click" && (
								<Btn
									size="sm"
									variant="outline"
									onClick={() => play({ event: "preview", target: key })}
								>
									{t("skins.motion.preview")}
								</Btn>
							)}
						</div>
						{value && (
							<>
								<ColorField
									label={t("skins.motion.color", { label })}
									value={value.color}
									isDefault={isDef(value.color, defaults?.[key]?.color)}
									onChange={(color) => change({ ...value, color })}
								/>
								<RangeField
									label={t("skins.motion.duration", { label })}
									min={spec.min}
									max={spec.max}
									step={1}
									unit="ms"
									value={value.durationMs}
									fallback={spec.durationMs}
									isDefault={isDef(value.durationMs, defaults?.[key]?.durationMs)}
									onChange={(durationMs) => change({ ...value, durationMs })}
								/>
							</>
						)}
					</fieldset>
				);
			})}
			<p className="text-bn-xs leading-4 text-bn-text-tertiary">{t("skins.motion.hint")}</p>
		</>
	);
}

function CursorHotspot({
	src,
	cursor,
	onChange,
}: {
	src: string;
	cursor: SkinCursor;
	onChange: (next: SkinCursor) => void;
}) {
	const t = useT();
	const [size, setSize] = useState<{ x: number; y: number } | null>();
	const sliders = useRef<HTMLDivElement>(null);
	if (size === null)
		return <ErrorNote>{t("skins.cursors.invalid", { size: SKIN_LIMITS.cursorSize })}</ErrorNote>;
	return (
		<div className="flex flex-wrap items-center gap-3">
			<button
				type="button"
				className="relative mx-auto rounded-bn-sm bg-bn-surface-muted outline-1 outline-bn-border"
				style={{ cursor: "crosshair" }}
				onClick={(event) => {
					if (!size) return;
					if (event.detail === 0) {
						sliders.current?.querySelector("input")?.focus();
						return;
					}
					const rect = event.currentTarget.getBoundingClientRect();
					if (!rect.width || !rect.height) return;
					const pixel = (fraction: number, length: number) =>
						Math.max(0, Math.min(length - 1, Math.floor(fraction * length)));
					onChange({
						image: cursor.image,
						x: pixel((event.clientX - rect.left) / rect.width, size.x),
						y: pixel((event.clientY - rect.top) / rect.height, size.y),
					});
				}}
			>
				<img
					src={src}
					alt={t("skins.cursors.preview")}
					draggable={false}
					className="block max-h-24 max-w-24"
					style={{
						width: size ? (96 * size.x) / Math.max(size.x, size.y) : undefined,
						imageRendering: "pixelated",
					}}
					onLoad={({ currentTarget: image }) => {
						const { naturalWidth: x, naturalHeight: y } = image;
						setSize(x && y && Math.max(x, y) <= SKIN_LIMITS.cursorSize ? { x, y } : null);
					}}
					onError={() => setSize(null)}
				/>
				{size && (
					<span
						aria-hidden
						className="pointer-events-none absolute size-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-bn-pink outline-1 outline-bn-on-solid"
						style={{
							left: `${(((cursor.x ?? 0) + 0.5) / size.x) * 100}%`,
							top: `${(((cursor.y ?? 0) + 0.5) / size.y) * 100}%`,
						}}
					/>
				)}
			</button>
			{size && (
				<div ref={sliders} className="min-w-52 flex-1 space-y-2">
					{(["x", "y"] as const).map((axis) => (
						<RangeField
							key={axis}
							label={axis === "x" ? t("skins.cursors.x") : t("skins.cursors.y")}
							min={0}
							max={size[axis] - 1}
							step={1}
							fallback={0}
							value={cursor[axis]}
							onChange={(v) => onChange({ ...cursor, [axis]: v })}
						/>
					))}
				</div>
			)}
		</div>
	);
}

function Fold(props: { title: string; defaultOpen?: boolean; children: ReactNode }) {
	const [open, setOpen] = useState(props.defaultOpen ?? false);
	return (
		<div className="rounded-bn-sm border border-bn-border-subtle">
			<button
				type="button"
				onClick={() => setOpen((o) => !o)}
				className="flex w-full items-center justify-between px-3 py-2 text-bn-sm font-semibold text-bn-text-primary"
			>
				<span>{props.title}</span>
				<span className="text-bn-text-tertiary">{open ? "−" : "+"}</span>
			</button>
			{open ? <div className="space-y-2 px-3 pb-3">{props.children}</div> : null}
		</div>
	);
}

/**
 * 值与出厂快照一致时挂在输入框尾的小标 —— 出现即「处于这个皮肤包的默认基准」。
 * 显示规范(主人拍板):数值类(滑杆)在数值后内嵌「数值(默认)」;字符串类(输入框)
 * 尾标不带括号,直接写「默认」—— 孤立的括号形态看着乱。
 */
function DefaultTag() {
	const t = useT();
	return (
		<span className="shrink-0 text-bn-2xs text-bn-text-tertiary">{t("skins.select.default")}</span>
	);
}

function FieldRow(props: { label: string; children: ReactNode }) {
	return (
		<div className="flex items-center gap-2 text-bn-sm text-bn-text-secondary">
			<span className="w-20 shrink-0">{props.label}</span>
			<div className="min-w-0 flex-1">{props.children}</div>
		</div>
	);
}

function TextField(props: {
	label: string;
	value: string;
	onChange: (v: string) => void;
	placeholder?: string;
	mono?: boolean;
	isDefault?: boolean;
}) {
	return (
		<FieldRow label={props.label}>
			<div className="flex items-center gap-1.5">
				<input
					data-bn="input"
					aria-label={props.label}
					value={props.value}
					onChange={(e) => props.onChange(e.target.value)}
					placeholder={props.placeholder}
					className={`${inputCls}${props.mono ? " font-mono text-bn-xs" : ""}`}
				/>
				{props.isDefault ? <DefaultTag /> : null}
			</div>
		</FieldRow>
	);
}

function NumberField(props: {
	label: string;
	value: number | undefined;
	onChange: (v: number | undefined) => void;
	placeholder?: string;
	min?: number;
	max?: number;
	isDefault?: boolean;
}) {
	return (
		<FieldRow label={props.label}>
			<div className="flex items-center gap-1.5">
				<input
					data-bn="input"
					aria-label={props.label}
					type="number"
					value={props.value ?? ""}
					min={props.min}
					max={props.max}
					onChange={(e) => {
						const n = Number(e.target.value);
						props.onChange(e.target.value === "" || Number.isNaN(n) ? undefined : n);
					}}
					placeholder={props.placeholder}
					className={inputCls}
				/>
				{props.isDefault ? <DefaultTag /> : null}
			</div>
		</FieldRow>
	);
}

function RangeField(props: {
	label: string;
	min: number;
	max: number;
	step: number;
	value: number | undefined;
	/** 未设置时的回落值:滑杆停靠位 + 右侧「数值(默认)」显示,必须=原版实际生效值。 */
	fallback: number;
	unit?: string;
	/** false = 该字段必填,不给「清除回默认」。 */
	clearable?: boolean;
	/** 禁用而不是藏起来(完全透明开着时的透明度滑杆)—— 藏掉会让主人记不得原档位。 */
	disabled?: boolean;
	isDefault?: boolean;
	onChange: (v: number | undefined) => void;
}) {
	const tx = useT();

	const clearable = props.clearable ?? true;
	return (
		<FieldRow label={props.label}>
			<div className="flex items-center gap-2">
				<input
					aria-label={props.label}
					data-bn="slider"
					type="range"
					min={props.min}
					max={props.max}
					step={props.step}
					value={props.value ?? props.fallback}
					disabled={props.disabled}
					onChange={(e) => props.onChange(Number(e.target.value))}
					className="min-w-0 flex-1 accent-bn-pink disabled:opacity-40"
				/>
				<span className="min-w-13 shrink-0 text-right text-bn-xs tabular-nums text-bn-text-tertiary">
					{props.value !== undefined
						? `${props.value}${props.unit ?? ""}${props.isDefault ? tx("skinUi.SkinEditor.103") : ""}`
						: tx("skinUi.SkinEditor.104", { value0: props.fallback, value1: props.unit ?? "" })}
				</span>
				{clearable && props.value !== undefined ? (
					<button
						type="button"
						aria-label={tx("skinUi.SkinEditor.105", { value0: props.label })}
						onClick={() => props.onChange(undefined)}
						className="shrink-0 text-bn-sm text-bn-text-tertiary hover:text-bn-text-primary"
					>
						×
					</button>
				) : null}
			</div>
		</FieldRow>
	);
}

function SelectField(props: {
	label: string;
	value: string;
	onChange: (v: string) => void;
	options: Array<{ value: string; label: string }>;
	isDefault?: boolean;
}) {
	return (
		<FieldRow label={props.label}>
			<div className="flex items-center gap-1.5">
				<TSelect
					full
					ariaLabel={props.label}
					value={props.value}
					onChange={props.onChange}
					options={props.options}
				/>
				{props.isDefault ? <DefaultTag /> : null}
			</div>
		</FieldRow>
	);
}

function ColorField(props: {
	label: string;
	value: string | undefined;
	onChange: (v: string) => void;
	isDefault?: boolean;
}) {
	const tx = useT();

	const hex = toHex6(props.value ?? "");
	return (
		<FieldRow label={props.label}>
			<div className="flex items-center gap-1.5">
				<input
					data-bn="input"
					aria-label={tx("skinUi.SkinEditor.106", { value0: props.label })}
					type="color"
					value={hex ?? "#ffffff"}
					onChange={(e) => props.onChange(e.target.value)}
					className="h-6 w-7 shrink-0 cursor-pointer rounded-sm border border-bn-border bg-transparent p-0"
				/>
				<input
					data-bn="input"
					aria-label={props.label}
					value={props.value ?? ""}
					onChange={(e) => props.onChange(e.target.value)}
					placeholder={tx("skinUi.SkinEditor.107")}
					className={`${inputCls} font-mono text-bn-xs`}
				/>
				{props.isDefault ? <DefaultTag /> : null}
			</div>
		</FieldRow>
	);
}
