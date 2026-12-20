export * from "./skin-assets";
export * from "./skin-hooks";
/**
 * 皮肤包 wire 契约 —— `skin.json` 的形状(schemaVersion 1)与语义字段清单。
 *
 * 皮肤只写**语义化字段**(colors.accent / wallpaper.image / …),不暴露内部
 * `--bn-*` 令牌名:内部令牌改名/拆分不破坏存量皮肤,能力清单永远由这里定义。
 * 语义字段 → CSS 变量的映射表也在本文件(纯常量,web 合成层消费);
 * 校验逻辑(zod)按包纪律留在 apps/server/src/skins/schema.ts。
 */

export const SKIN_SCHEMA_VERSION = 1;

/**
 * 颜色语义键 → 内部 CSS 变量。键名是对外承诺的公开 API,只增不改;
 * 右侧变量名是实现细节,重构时改这张表即可。
 */
export const SKIN_COLOR_TOKEN_MAP = {
	accent: "--color-bn-pink",
	accentAlt: "--color-bn-blue",
	highlight: "--color-bn-purple",
	textPrimary: "--color-bn-text-primary",
	textSecondary: "--color-bn-text-secondary",
	textTertiary: "--color-bn-text-tertiary",
	textDisabled: "--color-bn-text-disabled",
	/** 「关着的 / 未选中」那一档灰,用在强调色位上(未选中胶囊、未启用分区的角光)。 */
	inactive: "--color-bn-inactive",
	surface: "--color-bn-surface",
	surfaceStrong: "--color-bn-surface-strong",
	surfaceMuted: "--color-bn-surface-muted",
	field: "--color-bn-field",
	border: "--color-bn-border",
	borderSubtle: "--color-bn-border-subtle",
	hoverMuted: "--color-bn-hover-muted",
	/** 玻璃卡内数据列表行的底色/描边(默认:行底、描边均为 transparent)——治「玻璃叠玻璃」的口子。 */
	listRow: "--color-bn-list-row",
	listRowBorder: "--color-bn-list-row-border",
	codeBg: "--color-bn-code-bg",
	overlay: "--color-bn-overlay",
	sliderTrack: "--bn-slider-track",
	sliderThumb: "--bn-slider-thumb",
	/**
	 * 压在饱和实底 / 渐变上的前景色(主按钮的字、徽章数字、hero 图标)。底是
	 * accent / danger / success 这些**皮肤改得动**的色,所以字也必须能改 ——
	 * 底调浅一档而字还写死是白的,那片字就没了。
	 */
	onSolid: "--color-bn-on-solid",
	danger: "--color-bn-danger",
	dangerSoft: "--color-bn-danger-soft",
	dangerText: "--color-bn-danger-text",
	dangerBorder: "--color-bn-danger-border",
	success: "--color-bn-success",
	successSoft: "--color-bn-success-soft",
	successText: "--color-bn-success-text",
	successBorder: "--color-bn-success-border",
	warning: "--color-bn-warning",
	warningSoft: "--color-bn-warning-soft",
	warningText: "--color-bn-warning-text",
	warningBorder: "--color-bn-warning-border",
} as const;

export type SkinColorKey = keyof typeof SKIN_COLOR_TOKEN_MAP;

/**
 * 皮肤各数值字段的取值域,**唯一事实源**。
 *
 * 服务端校验、编辑器滑杆、两份 AI 提示词读的都是这张表。分散着写的时候,放宽
 * 任何一档都要同时改五处 —— 漏掉编辑器,滑杆拉不到合法值;漏掉提示词,AI 会
 * 稳定产出被校验拒收的皮肤,而那是一趟两分半的调用。
 */
export const SKIN_LIMITS = {
	/** 指针图的最大边长，热点按原图像素从左上角起算。 */
	cursorSize: 128,
	/** 壁纸遮罩纱的不透明度。 */
	wallpaperOverlay: { min: 0, max: 0.8 },
	/** 壁纸自身的高斯模糊(px)。 */
	wallpaperBlur: { min: 0, max: 40 },
	/** 玻璃模糊(px);blur 与 strongBlur 同域。 */
	glassBlur: { min: 0, max: 40 },
	/** 卡片圆角(px)。 */
	radiusCard: { min: 0, max: 32 },
	/** 胶囊圆角(px);999 就是两端画圆。 */
	radiusPill: { min: 0, max: 999 },
	/** 独立控件圆角。缺省时继续使用由卡片圆角派生的档位。 */
	radiusControl: { min: 0, max: 24 },
	/**
	 * `SectionNav` 五页左栏的宽度(px)。默认装 220。
	 *
	 * 两头都收得比「技术上能填的」窄:低于 160 放不下分区名(「弹幕词云停用词」这种),
	 * 高于 320 内容区被挤成一条缝 —— 两头都是坏掉的版式,不是风格选择。
	 */
	railWidth: { min: 160, max: 320 },
	/** 字体栈最多收几个名字,超出截断(不拒包)。 */
	maxFonts: 8,
	/** 光斑最多几色。 */
	maxBokehColors: 4,
	/** 文案槽位每条最多几个字。 */
	maxTextChars: 60,
	/** 自定义 CSS 上限,**按 UTF-8 字节算**(不是 UTF-16 单元数)。 */
	maxCssBytes: 64 * 1024,
} as const;

/** Shared by the validator, the editor and the skin authoring instructions. */
export const SKIN_CONTROL_RANGES = {
	titleWeight: { min: 400, max: 900, step: 50, unit: "", fallback: 700 },
	titleSpacing: { min: -0.05, max: 0.12, step: 0.005, unit: "em", fallback: 0 },
	descriptionLineHeight: { min: 1.2, max: 2, step: 0.025, unit: "", fallback: 1.375 },
	pressScale: { min: 0.9, max: 1, step: 0.005, unit: "", fallback: 0.97 },
	pressMs: { min: 0, max: 400, step: 1, unit: "ms", fallback: 150 },
	popupMs: { min: 0, max: 600, step: 1, unit: "ms", fallback: 300 },
} as const;
export type SkinControlKey = keyof typeof SKIN_CONTROL_RANGES;
export const SKIN_CONTROL_KEYS = Object.keys(SKIN_CONTROL_RANGES) as readonly SkinControlKey[];
export const SKIN_EASINGS = ["linear", "ease", "ease-out", "ease-in-out"] as const;
export type SkinControls = Partial<Record<SkinControlKey, number>> & {
	easing?: (typeof SKIN_EASINGS)[number];
};

export type SkinWallpaperFit = "cover" | "contain" | "tile";

/**
 * 皮肤自带字体在 CSS 里的家族名。
 *
 * 固定一个内部名字,而不是去解析字体文件里的真名:解析 ttf/otf 要拖一个字体解析库
 * 进浏览器,而这里唯一需要的就是「@font-face 声明的名字」和 `--font-cjk` 引用的名字
 * 对得上。与卡片出图那边的 `USER_FONT_FAMILY`(bn-user-font)刻意不同名 —— 两条路
 * 的字体来源不同,撞名的话谁先声明谁说了算,而那正是最难查的一类。
 */
export const SKIN_FONT_FAMILY = "bn-skin-font";

/**
 * 皮肤里能写的颜色函数,**两端共用这一份名单**。
 *
 * 服务端拿它拼「收不收这个值」的正则,web 的玻璃透明度滑杆拿它拼「认不认得这个
 * 色」的正则 —— 两处的括号内容判据本就不同(一个验合法性、一个要拆出 alpha),
 * 共享的只是函数名。
 *
 * 分着写的代价不对称:服务端哪天放行 `lab()`,web 认不出就不是「滑杆变灰」,而是
 * 换 alpha 时落到兜底色相上 —— 主人拖一下透明度,整块玻璃的颜色被换掉,而
 * 「保色相只换 alpha」正是那对控件立项时写下要保住的东西。
 */
export const SKIN_COLOR_FUNCTIONS = ["rgb", "rgba", "hsl", "hsla", "oklch", "oklab"] as const;

/** 主题文案槽位白名单;加新槽位只增不改。 */
export const SKIN_TEXT_SLOTS = ["headerTitle", "chatPlaceholder"] as const;
export type SkinTextSlot = (typeof SKIN_TEXT_SLOTS)[number];

/**
 * 官方皮肤库的统一手感,原样拼进 AI 提示词。
 *
 * 这几条是**与受众无关的硬事实**(哪些字段该配什么值),不是语气 —— 而它曾在
 * 服务端与 web 各存一份措辞不同的副本。git 记录里 77201cc / acdf5a5 / 2af2191
 * 每次都同时改两边,付过三次双份账;真正的代价是漏改一边之后,两条造皮肤的
 * 路会教出两套不同规格的 AI,而构建全绿,只有真机上看得出来。下面这一组提示词
 * 常量都是因此搬进契约的。
 *
 * web 那份(复制给外部 AI 的提示词)已随 ADR-0015 决策 27 删掉,现在只剩服务端
 * `buildSkinAiSystemPrompt` 一处在拼(一键改写与皮肤工坊共用)。常量仍留在契约,
 * 不为一次删除再搬一回家。
 */
export const SKIN_BEST_PRACTICES = `- **亮色皮肤**:glass 统一 { background: "rgba(255, 255, 255, 0.85)", strongBackground: "rgba(255, 255, 255, 0.88)", blur: 12 },不配描边;**不写 shadows**(默认装的双层影就是亮色标准);**不写 effects.glassShine 和 effects.bokeh**(流光/光斑这类特效全属暗色 —— 亮底上流光吃层次、光斑发灰),亮色的表现力靠渐变结界底 + 配色 + CSS
- **暗色皮肤**:glass 统一透明度 —— background 取皮肤深底色相 alpha 0.55、strongBackground 取更深一档 alpha 0.85,blur: 18、strongBlur: 26;描边配霓虹细边(border alpha 0.22~0.28 / strongBorder 0.3~0.35);shadows 统一双层结构:card "0 10px 36px rgba(<深底>, 0.65), 0 0 18px rgba(<主强调>, 0.12)"、elev "0 18px 56px rgba(<深底>, 0.75), 0 0 30px rgba(<主强调>, 0.2)";**开 glassShine**(color 取主强调 alpha 0.32)+ bokeh(2~3 团霓虹色,alpha 0.4~0.75)—— 流光与光斑是暗色的专属语汇
- **文字四档必须同向**:textPrimary(标题/人名)最重 > textSecondary(正文、说明、区块标签)更重于 textTertiary(ID、时间戳、协议行) > textDisabled 最轻。亮色越往下越浅、暗色越往下越深,两套一个方向。别照「次要=更淡」的直觉把 textSecondary 配得比 textTertiary 还淡 —— 站内正文走 secondary,配反了正文就成全页最淡的字,而且「tertiary → 悬停变 secondary」的控件会**越悬停越淡**。secondary 对底色至少 4.5:1(正文),且比 tertiary 再重 1.25 倍以上
- **texts 写沉浸式世界观文案**:chatPlaceholder 用「状态确认 + 引导输入」句式(如「神经链路已接入,输入指令开始同步…」「39 频道已连线,和 Miku 酱开始今天的演出吧♪」),别写说明书腔`;

/**
 * 皮肤 CSS 的**属性白名单**(视觉层)。清洗层照这份放行,提示词照这份讲。
 *
 * 从前它只住在服务端的清洗层里,提示词那句「属性走视觉白名单:background/border/…
 * 等」是手抄的一小半,靠一个「等」字兜住剩下的 —— 于是 transform-origin、rotate、
 * top/left、content 这些**收得进去的**属性,当时两条造皮肤的路都没教过 AI。数据搬
 * 上来之后,加一个属性只改这一处,提示词跟着变。
 */
export const SKIN_CSS_EXACT_PROPS = [
	"background",
	"color",
	"opacity",
	"box-shadow",
	"text-shadow",
	"filter",
	"backdrop-filter",
	"-webkit-backdrop-filter",
	"mix-blend-mode",
	// 像素风皮肤的必需件:关掉浏览器对壁纸/头像的平滑插值,低分辨率点阵才有硬边。
	// 是白名单里**唯一继承的**属性 —— 写在 `page`(=body)上会传给整棵子树,而那
	// 正是它的正经用法(整站一起像素化)。不取网、不吃点击、不动布局,无安全面。
	"image-rendering",
	"clip-path",
	"transform",
	"transform-origin",
	"rotate",
	"scale",
	"translate",
	"inset",
	"top",
	"right",
	"bottom",
	"left",
	"width",
	"height",
	"min-width",
	"min-height",
	"max-width",
	"max-height",
	"position",
	"z-index",
	"content",
	"transition",
	"animation",
	"border",
	"outline",
	"border-radius",
] as const;

/** 家族前缀白名单(border-* / background-* / …),与 {@link SKIN_CSS_EXACT_PROPS} 同源。 */
export const SKIN_CSS_PROP_PREFIXES = [
	"background-",
	"border-",
	"outline-",
	"transition-",
	"animation-",
] as const;

/**
 * CSS 属性白名单在提示词里的说法 —— 与 {@link SKIN_BEST_PRACTICES} 同一个理由:
 * 服务端与 web 的两份提示词曾各存一份,措辞已经漂开(一份列了 outline/text-shadow,
 * 另一份没有)。漏改一边不会红,只会让两条造皮肤的路教出两套规格的 AI —— 白名单
 * 加一个属性时尤其明显,那正是当初收口的由头。
 *
 * 清单**从白名单本身生成**:誊抄的那半份连「哪些能用」都说不全,而这一条正是
 * AI 唯一能据以判断「这句写了会不会被丢掉」的依据。
 */
export const SKIN_CSS_PROP_NOTES = `- 属性走视觉白名单,收得进去的就这些:${[
	...SKIN_CSS_EXACT_PROPS,
	...SKIN_CSS_PROP_PREFIXES.map((p) => `${p}*`),
].join(" / ")};**其余一律丢弃**(display、pointer-events、visibility 都在此列)
- 做**像素风**就在 page 挂点写 image-rendering:pixelated —— 白名单里唯一继承的属性,写一处整站关掉平滑插值,壁纸与头像才有硬点阵边`;

/**
 * 圆角的挂点分寸 —— 同上一条的理由,两份提示词里此前逐字节各存一份。
 *
 * 这条是**真机验收得来的**(2026-08-18 首次实测:nav 挂点写 999px,那条竖栏鼓成
 * 一个大椭圆),不是审美偏好 —— 所以它属于「硬事实」那一类,每条造皮肤的路都得教。
 */
export const SKIN_RADIUS_NOTES = `- **胶囊/正圆圆角(border-radius 999px、50%)只准给按钮、头像这类矮元素**;容器类挂点(page / glass / glass-strong / nav / header / modal)圆角别超过 24px —— 容器有高瘦形态,套上 999px 会鼓成一个大椭圆`;

/**
 * 宿主与伪元素的分工 —— 同上一条的理由,而这一条**已经漂坏过**:服务端讲的是
 * 「position 只准写在伪元素上」,web 那份还停在更早的「只准 static/relative/absolute」,
 * 于是从「粘贴到任意 AI」那条路(已删)造出来的皮肤理直气壮地给宿主写 position,
 * 而清洗层一句不留地剔掉它(顶栏靠 sticky 吸顶,被顶掉就散架 —— 那正是这道闸的由来)。
 * 「伪元素三件事不用操心」那段当时更是只有服务端有,web 那条路的 AI 一直在浪费声明。
 *
 * 两处的差别不会让任何测试变红,只会让主人拿到一套「写了却不生效」的皮肤。
 */
/**
 * 「选中的那一档」怎么写 —— 两条都是真机上翻过的车。
 *
 * 挂点是**多挂点**模式:选中那颗身上同时挂着基础词与 -active 词。于是给基础词写
 * `:hover` 会**连选中那颗一起打**,而 `:not()` 在清洗层是丢弃的,写不出「除了选中
 * 那颗」。2026-08-24 主人真机指出:鼠标一指上去,推送历史那排选中的段就塌回轨道
 * 里 —— 皮肤的 `chip:hover` 背景盖掉了站内给它的那层抬起底色。
 *
 * 叠两个挂点是唯一的出路,而且它比「靠书写顺序压过去」稳:皮肤 CSS 每次保存都会
 * 重新序列化,顺序会漂,特异性不会。
 */
export const SKIN_STATE_NOTES = `- **\`:hover\` 写在基础词上会连选中那颗一起打** —— 选中的元素身上同时挂着两个词(chip + chip-active、tab + tab-active、option + option-active、nav-item + nav-item-active)。而 \`:not()\` 会被丢弃,写不出「除了选中那颗」
- 要让选中那颗不吃这个 hover,把两个词**叠在同一段选择器里**:\`[data-bn="chip"][data-bn="chip-active"]:hover{...}\` —— 它的特异性压得过 \`[data-bn="chip"]:hover\`,与写在前写在后无关(存盘会重新序列化,顺序靠不住)
- 顺带记住**选中态本来就到站了**:给它写悬停预览没有意义,而一旦盖了 background,站内标记「这颗是选中的」那层底色就没了`;

export const SKIN_PSEUDO_NOTES = `- position **只准写在伪元素上**(值限 static/relative/absolute)—— 宿主本身的 position 归站内布局管,写了会被剔除(站内顶栏靠 sticky 吸顶,被顶掉就散架);伪元素 content 只准 "" 或 none
- 伪元素只管装饰,三件事**不用你操心**:pointer-events、z-index、宿主的定位与层叠上下文。注入时系统一律替你补 pointer-events:none + z-index:-1 —— 装饰永远在宿主内容**之下**:压在上面会吃掉点击(整页按钮点不动)、也会把文字按钮糊成一片发虚。宿主那边该有的 position:relative 也自动给。别浪费声明去写它们`;

/** Short, host-rendered effects. The package cannot install handlers or supply markup. */
export const SKIN_MOTION = {
	click: { kinds: ["ripple", "shards"], min: 100, max: 280, durationMs: 160 },
	startup: { kinds: ["sweep", "flight"], min: 250, max: 1000, durationMs: 700 },
	chat: { kinds: ["sweep", "flight"], min: 200, max: 500, durationMs: 280 },
	success: { kinds: ["check", "burst"], min: 200, max: 800, durationMs: 500 },
} as const;

export type SkinMotionKey = keyof typeof SKIN_MOTION;
export type SkinMotionSpec<K extends SkinMotionKey = SkinMotionKey> = {
	kind: (typeof SKIN_MOTION)[K]["kinds"][number];
	/** Defaults to the theme accent. */
	color?: string;
	durationMs?: number;
};

/**
 * 动效预设(每套 mode 独立;全部自动尊重 prefers-reduced-motion)。
 * 有对象即开启;字段缺省走各自默认。
 * 注:曾有 backgroundFlow(页面背景流动,整页重绘卡顿)与 particles(粒子飘落,
 * 主人真机验收后砍掉),均已移除 —— 存量字段走未知字段告警 + 忽略降级。
 */
export type SkinEffects = {
	[K in SkinMotionKey]?: SkinMotionSpec<K>;
} & {
	/** 玻璃卡辉光呼吸/游走(box-shadow 动画,不动布局)。color 默认主强调色。 */
	glassShine?: { color?: string };
	/** 悬浮大光斑(bokeh),1~4 团颜色。 */
	bokeh?: { colors: string[] };
};

/** 壁纸定义 —— 整页 wallpaper 与 chat.wallpaper 同构共用。 */
export interface SkinWallpaper {
	/** 只允许引用包内资源:`assets/<文件名>`。 */
	image?: string;
	fit?: SkinWallpaperFit;
	/** CSS background-position 语法的受限子集(关键词/百分比)。 */
	position?: string;
	/** 遮罩纱不透明度 0~0.8,保文字可读性;纱色跟模式走(亮=白纱,暗=黑纱)。 */
	overlay?: number;
	/** 壁纸自身高斯模糊 0~40px(静态一次成像):高饱和壁纸退成柔和色底。 */
	blur?: number;
}

export const SKIN_CURSOR_KEYS = ["default", "pointer", "text", "disabled", "wait", "grab"] as const;
export type SkinCursorKey = (typeof SKIN_CURSOR_KEYS)[number];
export interface SkinCursor {
	/** 包内 PNG 文件。 */
	image: string;
	/** 热点坐标，省略时为 0。 */
	x?: number;
	y?: number;
}

/** 一套模式(light 或 dark)下的皮肤定义,所有字段可选 —— 没给的回默认装。 */
export interface SkinMode {
	cursors?: Partial<Record<SkinCursorKey, SkinCursor>>;
	colors?: Partial<Record<SkinColorKey, string>>;
	/** 整页背景(颜色或渐变);wallpaper.image 存在时被壁纸合成覆盖。 */
	page?: { background?: string };
	wallpaper?: SkinWallpaper;
	/**
	 * AI 聊天页专属外观。皮肤生效时 chat 观感整体由皮肤接管(四色预设隐藏):
	 * 强调色从 colors.accent 派生、玻璃件直接用 glass 段参数 —— chat 段**只管
	 * 背景**(底色/壁纸),不另设一套颜色或玻璃参数。
	 */
	chat?: {
		/** chat 整页底(纯色或渐变);缺省引用皮肤整页背景。 */
		background?: string;
		/** chat 专属壁纸(独立于整页壁纸),字段同构。 */
		wallpaper?: SkinWallpaper;
	};
	/** 默认装玻璃卡无描边(卡片风,层次靠阴影);border 对是皮肤刻意要描边风格的口子。 */
	glass?: {
		background?: string;
		border?: string;
		strongBackground?: string;
		strongBorder?: string;
		/** backdrop blur,单位 px,0~40。 */
		blur?: number;
		strongBlur?: number;
	};
	fonts?: {
		/** 正文字体栈,按序拼接;字体名做字符白名单校验。 */
		body?: string[];
		/**
		 * 主人上传的字体文件,只允许引用包内资源:`assets/<文件名>.woff2|woff|ttf|otf`。
		 *
		 * **设了就排在 {@link body} 前面**,而不是顶掉它 —— 字体文件加载失败(网断、
		 * 文件被删)时还有字体栈接着兜,不至于一路掉到系统兜底链。
		 *
		 * 与壁纸同构:字段里只存包内名字,拼成 `@font-face` 的 url 是注入层的事。
		 * 皮肤自定义 CSS 的白名单**直接拒收 `url()`**,所以这是自带字体唯一的入口。
		 */
		asset?: string;
	};
	radius?: {
		/** 卡片圆角 px,0~32。 */
		card?: number;
		/** 胶囊圆角 px,0~999。 */
		pill?: number;
		button?: number;
		input?: number;
		popup?: number;
	};
	controls?: SkinControls;
	/**
	 * `SectionNav` 五页左栏的宽度 px,160~320。
	 *
	 * 只在 xl(1280) 以上生效 —— 窄屏那条栏会变成顶部横向 chip 条,宽度没有意义。
	 */
	railWidth?: number;
	/** 概览与统计页的数字卡先显示数值，再显示标签。省略时沿用标签在上的布局。 */
	statValueFirst?: boolean;
	/** 卡片/悬浮两档阴影 —— 有色 glow 即霓虹感。 */
	shadows?: { card?: string; elev?: string };
	/**
	 * 本模式追加的自定义 CSS(叠在顶层 css 之后)。选择器只准引用
	 * SKIN_CSS_HOOK_MAP 的 hook,属性走视觉白名单 —— 服务端清洗后按 hook
	 * 形式存盘,注入时才翻译成真实选择器。单段 ≤64KB。
	 */
	css?: string;
	/** 动效预设(点击、启动、完成、玻璃流光和光斑),见 SkinEffects。 */
	effects?: SkinEffects;
}

export interface SkinManifest {
	schemaVersion: typeof SKIN_SCHEMA_VERSION;
	name: string;
	author?: string;
	description?: string;
	/** 至少给一套;深浅色槽各自换装,单套皮肤只装扮它有的那个模式(锁模式只发生在试穿)。 */
	modes: { light?: SkinMode; dark?: SkinMode };
	/** 主题文案槽(跨明暗共用),槽位白名单见 SKIN_TEXT_SLOTS。 */
	texts?: Partial<Record<SkinTextSlot, string>>;
	/** 明暗共用的自定义 CSS;语法与约束同 SkinMode.css,mode 级的追加在它之后。 */
	css?: string;
}

// ---- wire 形状(皮肤库 API) ----------------------------------------------

export interface SkinListEntry {
	id: string;
	name: string;
	author?: string;
	description?: string;
	/** 提供了哪几套模式;决定能占哪个启用槽(试穿单套皮肤时前端锁到该模式看效果)。 */
	modes: Array<"light" | "dark">;
	hasWallpaper: boolean;
}

/** 深浅色各一个启用槽:浅色模式渲染 light 槽,暗色渲染 dark 槽;槽空 = 默认装。 */
export interface SkinActiveIds {
	light: string | null;
	dark: string | null;
}

/** GET /api/dashboard/skins */
export interface SkinsListResponse {
	list: SkinListEntry[];
	active: SkinActiveIds;
}

/** GET /api/dashboard/skins/active —— 双槽,槽里带完整 manifest,空槽为 null。 */
export interface ActiveSkinResponse {
	active: {
		light: { id: string; manifest: SkinManifest } | null;
		dark: { id: string; manifest: SkinManifest } | null;
	};
}

/** POST /api/dashboard/skins/:id/assets，导入 Windows 指针时返回 PNG 路径和原图热点。 */
export interface SkinAssetUploadResponse {
	ok: true;
	name: string;
	hotspot?: { x: number; y: number };
}

/** GET /api/dashboard/skins/:id/manifest —— assets 是包内资产清单(`assets/<名>`),编辑器图片字段的可选项。 */
export interface SkinManifestResponse {
	manifest: SkinManifest;
	assets: string[];
	/**
	 * `assets/<生成名>` → 主人上传时那个文件叫什么。**只做显示** —— 盘上、URL 里、
	 * CSS 的 `url()` 里用的永远是生成名,原名唯一的去处是界面上的一段文本。
	 *
	 * 清单里没有的资产回落成生成名,所以这张表可以是空的、也可以只覆盖一部分。
	 */
	assetNames: Record<string, string>;
}

/**
 * PUT /api/dashboard/skins/:id/manifest(编辑器就地保存,资产不变)。存不下去(不是合法 JSON / 没过校验 /
 * 引用了包里没有的文件)是 400 的错误体(`ErrorResponse`,`issues` 是逐条原因),不在这里。
 */
export interface SkinManifestUpdateResponse {
	ok: true;
	warnings: string[];
}

/**
 * GET /api/dashboard/skins/:id/default —— 出厂快照(「恢复默认值」的基准)。
 * 上传时快照自动 = 上传内容;PUT 同路径把当前 manifest 钉成新基准(「设为默认值」)。
 */
export interface SkinDefaultResponse {
	manifest: SkinManifest;
}

/**
 * POST /api/dashboard/skins/:id/ai(「让女仆改」)。产物只回编辑器 draft,不落盘。女仆改出来的没过检查
 * 是 400 的错误体(`ErrorResponse`,`issues` 是逐条意见),没配模型是 `not_configured`,都不在这里。
 */
export interface SkinAiEditResponse {
	ok: true;
	manifest: SkinManifest;
	warnings: string[];
}
