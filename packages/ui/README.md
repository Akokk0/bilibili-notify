# @bilibili-notify/ui

纯展示 React 基础件 + design tokens。**写任何 UI 之前先扫一遍下面的清单** —— 这里有的不许重写。

- **收录判据**:零业务依赖(不碰 api / store / react-query / 业务 schema)。缠业务的组件住 `apps/web/src/components`。
- **消费方式**:源码直出(`exports` 指 `src/index.ts`),消费方必须是 vite 系构建。入口 CSS 三件套:

  ```css
  @import "tailwindcss";
  @import "@bilibili-notify/ui/theme.css";
  @source "<相对入口 CSS 的 ../…/packages/ui/src>"; /* 让 Tailwind 扫到库组件里的 class */
  ```

- **消费者**:`apps/web`(Dashboard)、`apps/desktop`(启动页)。

## tokens(src/theme.css)

`@theme` 品牌调色板(`--color-bn-*` → `bg-bn-pink` 等 utilities)、明暗双套玻璃/页面变量(`--bn-glass-*` / `--bn-page-bg`,暗色走 `[data-theme="dark"]`)、`html/body` 基础皮肤、`.bn-glass` / `.bn-glass-strong` 玻璃面、`bn-pulse|spin|fade-in|page-in|drawer-in|dock-in` 动效(页面根一律 `page-in`、抽屉用 `drawer-in`、底边 dock 用 `dock-in`——都是纯位移;`fade-in` 这类 opacity 动画挂在玻璃卡祖先上会瞬时杀掉磨砂)、`.bn-no-scrollbar`。品牌色的正本就是 theme.css 自己的 `@theme`;`packages/image/src/styles.ts`(SSR 渲染器)现在只放守卫 / SC 档位色,不再持有品牌色。

## 组件清单

Dashboard 皮肤按词匹配 `data-bn`。普通按钮保留基础词，`blue`、`ghost`、图标按钮分别追加 `btn-accent`、`btn-ghost`、`btn-icon`。图片上的遮罩按钮不继承普通按钮底色。

段选使用 `picker` → `picker-item` / `picker-active`，原有 `chip` 词继续生效。多行输入与下拉框分别追加 `textarea`、`select`，展开时另挂 `select-open`。多选行的可见方块挂 `checkbox` / `checkbox-checked`，数值滑杆挂 `slider`。

弹窗分区使用 `modal-header`、`modal-body`、`modal-footer`。使用 `customSections` 时由调用方标记自绘区域；封面关闭键用 `IconButton modalClose`，遮罩档仅挂 `modal-close`。浮层面板挂 `popover`，下拉列表另挂 `dropdown`，抽屉与瞬时提示分别挂 `drawer`、`toast`。

分区与历史列表使用 `list`、`list-header`、`list-row`。展开推送明细或补发栏时，行追加 `list-row-active`；消息明细挂 `list-detail`。订阅卡的批量选中、来源暂停和订阅停用独立追加 `subscription-selected`、`subscription-paused`、`subscription-disabled`。

### 皮肤控件参数

每套明暗模式可单独指定，字段省略时沿用组件样式。编辑器的「只套版式」会复制圆角、排版与动效，颜色留在各自模式。

- `radius.button`、`radius.input`、`radius.popup` 分别控制按钮和段选项、输入框和弹层的圆角，单位为 px，范围为 0 到 24。图标按钮保留自身形状。
- `controls.titleWeight`、`titleSpacing`、`descriptionLineHeight` 分别控制标题字重、字距（em）和说明行高。`pressScale` 控制按下时的缩放，`pressMs`、`popupMs` 控制按压和弹层入场时长（毫秒）。数值范围见 `SKIN_CONTROL_RANGES`，缓动曲线 `easing` 见 `SKIN_EASINGS`。减少动态效果时跳过这些动效覆盖。
- `colors.sliderTrack`、`colors.sliderThumb` 让宿主绘制滑杆。强制颜色模式保留原生控件。遮罩不透明度存入 `colors.overlay` 的 alpha 通道。
- `cursors` 可按 `default`、`pointer`、`text`、`disabled`、`wait`、`grab` 分别指定指针。例如把 `modes.light.cursors.pointer` 设为 `{ "image": "assets/hand.png", "x": 6, "y": 2 }`。仅支持包内 PNG，宽高各不超过 128 像素。热点从原图左上角的 (0, 0) 算起，必须在图内。多个状态和明暗模式可复用同一张图。「只套版式」保留目标模式的指针。用户可在本机关闭皮肤指针。
- 编辑器的「上传指针」也接受 Windows CUR 和 ANI。导入时优先选接近 32 × 32 的尺寸并读取对应热点，ANI 只取播放首帧。转换后的 PNG 会随皮肤导出，即使取消选用也会保留，分享前请确认素材授权。皮肤 ZIP 里仍只用 PNG 作指针。
- 宿主先应用控件参数，再应用包内 CSS。皮肤 CSS 仍按公开挂点和属性白名单校验。

### atoms

| 组件 | 干什么 / 长什么样 |
| --- | --- |
| `Avatar` | 圆头像:有 `url` 显图,没有或图裂了显 `fallbackIcon` 或首字母渐变底(图裂时 `console.warn` 使用当前语言平实说明，地址去凭据与查询参数,地址变了重试);`status` 加 LIVE 角标或呼吸点 |
| `AudioPlayer` | 紧凑胶囊形声波试听播放器(`bg-bn-surface-muted` + `border-bn-border` + `rounded-bn-pill` 默认主题 token，24 根可点/拖/键盘调进度的声波条 + `tabular-nums` 时长读数 + 静音钮与行内音量滑杆，默认音量 50%)。支持 `accent` / `autoPlay` / `caption`；内部隐藏 `<audio>` 无原生 `controls` 并保留字幕轨；播放/暂停与静音钮复用 `IconButton` 的 `btn btn-icon` 挂点，音量滑杆复用 `data-bn="slider"` 挂点（基础样式置于 `@layer components`，皮肤设置滑杆色时可自然覆盖），未播波形读 `var(--bn-slider-track, var(--color-bn-text-disabled))`，不新开 `SKIN_CSS_HOOKS` |
| `Btn` | 按钮,7 变体(`primary` 粉实底 / `blue` 蓝实底 / `ghost` / `outline` 中性描边，额外挂 `btn-secondary` / `danger` 纯红字 / `danger-outline` 红描边 / `danger-solid` 红实底)× 3 尺寸。**`danger` 与 `danger-outline` 的区别只在那圈边**(纯红字钮夹在说明文字里认不出可点),行内小钮的底保持透明;`danger-solid` 是确认弹窗「确认销毁」那一档,分量与 `primary` 对等。**实心底档(primary/blue/danger-solid)一律挂 `btn btn-primary` 双挂点、前景走 `on-solid` token** —— 单挂 `btn` 会被皮肤刷成中性底,实底前景浮上去就隐形(爱发电按钮的车;守卫在 web 的 skin-hook-coverage 测试) |
| `Pill` | 圆角小徽章(**不可点**的 `<span>`);`subtle` = 12% 底色染色字,否则实底白字 |
| `MonoChip` | 等宽小字的浅灰底胶囊(`<span>`,只收字符串):地址、token、遮住的密钥这种「一串要照抄的东西」装在它里面。宽度 / 截断 / 内边距走 `className`(遮住的密钥那一格是 `min-w-0 flex-1 truncate`) |
| `SecretChip` / `SavedSecretControl` / `DraftSecretInput` / `maskedOf` | 一格密钥在面板上的样子(`secret-cell.tsx`),拓展设置页、连接表单、AI 设置页共用。`SecretChip`:装遮挡串的等宽胶囊(`MonoChip` 定好了宽度与截断)。`SavedSecretControl`:已存着 → 胶囊 +「换一份」,在换 → 输入框(`children`)+「不换了」,没存着 → 直接输入框;「在不在换」与撤回归摆放处。`DraftSecretInput`:草稿里直接带密钥格的表单用,草稿格是下发的遮挡或字符串。`maskedOf(value)`:把下发的值变成屏幕上那一串,不是遮挡的形状一律画一串点、**不自己截头尾**。遮挡的形状(`MaskedSecretShape`)是库里自己写的一份,不引 wire 契约 |
| `IconButton` | 只装一枚图标的方钮/圆钮(关闭 / 移除 / 箭头)。五档 `size`(xs 16 → xl 36)、三档 `tone`(**只管 hover 语义**,静态字色一律 tertiary)、`shape=pill`、`surface` 两档:`filled` 描边面底(要从背景里浮出来),`scrim` 遮罩 + 磨砂 + on-solid 字色(**压在图片 / 渐变上**的那种,底下是任意内容,tertiary 灰不可读 —— 这一档连静态字色一起换,不能只叠一层)。`label` 必填(图标没文字)，tooltip 默认跟随 label，可用 `title` 覆盖；支持键盘、指针按下及右键事件，用于嵌在可交互卡片时隔离操作。`className` **只收定位这类不冲突的**工具类(`absolute`/`opacity-0 group-hover:*`),覆盖本体是覆盖不住的 —— 要改本体就加档 |
| `AddButton` / `AddCard` / `AddFileButton` | 「这里还能再加一个」的虚线语汇(虚线=空位;hover 三件套=粉描边+粉字+粉纱底,整族统一)。`AddButton` 行内走药丸、`block` 占整行走卡片圆角;`AddCard` 是网格里的一格,＋/标题/副标题**由组件出**,调用方只给文字;`AddFileButton` 是 file-input 变体(`<label>` 裹隐藏 input,上传中换句提示并禁用),形状/字号走 `className`;**`onFile` 交出去之后它自己把 `value` 清空** —— 浏览器只在「挑的文件变了」时才发 change,不清的话同一份文件挑第二次点了没反应(传上去被拒、删了再传回来都是真实路径),所以别再为这条手搭一个。三者共用一份 `ADD_LANGUAGE`(**已导出**,库外家族成员如 scope-tabs「添加 UP」chip 也说这句话,别手抄),边色与空态框同档 `bn-inactive/50`(通用 `bn-border` 在默认亮色下几乎隐形)。自带 `data-bn="add-slot"`(专词,**btn 仍禁挂** —— 皮肤按钮实底会把空位画成真按钮;表单里的「+ 添加一行」与 Rules 的「添加 UP」chip 也挂它) |
| `SELECTED_LANGUAGE` / `SELECTED_TINT_BG` | (导出的**语汇常量**,不是组件)「这一项当前被选中 / 激活」的全站统一说法:全浓粉描边 + 粉字 + **不透明**粉调底(`color-mix` 落在 surface 上出,混 transparent 的纱在壁纸皮肤下隐形 —— Subscriptions 分组胶囊踩过的雷)。真·选中态(Subscriptions 分组胶囊、FontPicker 候选行、`OptionCard`、scope-tabs「添加 UP」展开态)整句吃 `SELECTED_LANGUAGE`,别手抄;只要那块粉底、不是选中语义的(状态条 / 装饰徽章 / 粉药丸钮)单独吃 `SELECTED_TINT_BG`。圆角 / padding / 字号由摆放处给,不算漂移 |
| `MenuItem` | 弹层(下拉 / 右键菜单 / 附件菜单)里的一整行:图标槽 + 内容,`active` 染粉加粗、`danger` 整行连图标转红。行内有副标题时**必须给 `ariaLabel`**,否则读屏器把标题和小字连起来念。挂 `option` / `option-active`,不挂 `btn`;浮层挂 `glass-strong`。`role="option"` 时可给 `id` / `tabIndex` / `ariaSelected`,供 TSelect 的 active-descendant 接线;默认菜单行为不变 |
| `DisclosurePill` | 「点它展开 / 收起下面那块」的胶囊钮(历史行的「N 条 ▾」、逐群例外表的「展开」)。借 `Pill` 的形制,但它是**开合**不是选项 —— 有 `aria-expanded`,别拿 `ToneChip` 顶替。挂点沿用 `chip` / `chip-active`(展开时按选中那档画),`color` 同 `Pill`;`className` 只收定位类 |
| `ToneChip` | 「一排里选一个/开一个」的**可点**选项:默认胶囊，`shape="rect"` 为圆角矩形（跟随卡片圆角轴，目标多选使用此档）。选中 = 12% `tone` 底(**混 surface 出的不透明底**,不是混 transparent 的纱 —— 纱在壁纸皮肤下隐形)+ **实色 `tone` 边** + 正文色字,未选中退中性描边 + 悬停变正文色。**`tone` 不承担可读性**(当字色时字底同色相,亮色下 warn 只有 1.90:1),色彩识别交给实色边框。自带 `data-bn="chip"`，选中另挂 `chip-active`;`tone` 收 hex **或** `var()`(内部 `color-mix`),纯操作钮可不填。别拿 `Pill` 套 `onClick` 顶替它 |
| `Toast` | 一句话瞬时提示(「已复制」「已保存失败」)。自己**不计时**,挂上撤下由调用方管 —— 但「停多久」走同包导出的 `TOAST_DURATION_MS`,别各拍各的(收编前三个调用方是 2000 / 2000 / 2400)。三条取值不许改:① 字色恒 `text-bn-text-primary`,**不写死白字** —— 底能被皮肤重绘、写死的字色不能,两者一起就是白底白字;② 语义走**描边**不走实心底(同 `ToneChip` 的道理);③ 钉**底部居中**,右下角是推送 toast 那一摞的地盘。底材质吃 `.bn-glass-strong`(与导览庆祝胶囊同一块玻璃,边由玻璃类出、不叠 `border-bn-border`),另挂 `data-bn="glass-strong"`。通知中心那种带图标/时间的富卡片不归它管 |
| `StatusDot` | 语义色状态点(`live/living` 粉+呼吸、`ok` 绿、`warn` 橙、`err` 红、`off`/`pending` 两档灰)。七档**全走 token**,跟皮肤换装;两档灰不许并成一个(`off` 走 textDisabled 浅、`pending` 走 textTertiary 深,靠深浅分「关着的」与「等着的」)。`size`:`md`(默认)8px 状态点、`sm` 6px 行内图例;逐项动态的图例色(模块 tone / 版式 accent)走 `color` 口盖档位色,与 `kind` 二选一 —— **能用语义档就别用 color** |
| `TriStateMark` / `TriStateChip` / `TRISTATE_TEXT` / `TriState` | 三态记号:支持 / 不支持 / 还不知道(拓展视图 tristate 列那种)。三档靠**形状**分 —— 实心打勾 / 空心圈里一横 / 虚线空圈,颜色只是第二条通道;🔴 **「不支持」与「还不知道」不许并成一档**(前者是结论,后者是「试试看」),也**不许拿删除线画「不支持」**(删除线在这套界面里读作「坏了」,主人真这么读错过一张正常的能力表)。`TriStateMark` 是记号本身,**图例与正文共用这一颗**;`TriStateChip` = 记号 + 名字，可选 `description` 将具体原因追加到悬停说明,悬停说明与图例共用 `useTriStateTexts` 随 Provider 更新，非组件消费者读惰性的 `TRISTATE_TEXT`。图例(`TriStateLegend`)住 web 的 `pages/extensions/declarative/parts.tsx` |
| `Toggle` | 开关(粉=开),`sm`/`md`;`ariaLabel` 给读屏器命名 |
| `Input` | 带可选前置 icon 的单行输入框 |
| `CheckRow` | 多选列表的选项行:粉勾选方块 + 文本,checkbox 本体 sr-only;可选 `aside` 放行尾操作钮（置于 `<label>` 外，点击不误触勾选；窄屏自动纵向堆叠到内容下方并右对齐，宽屏恢复行尾横向排列） |
| `ErrorNote` | 「XX 失败:…」红字提示盒的唯一写法。恒 `role="alert"`(21 个调用点无一例外都是「出错了才渲染」)。可选 `icon` 左槽;`size` 三档**是三种位置**不是口味:`sm` 密集卡片内(SubscriptionCard 整卡只有 10~11px)、`md` 默认给表单面板、`lg` 给消息流里的横幅(AI 聊天正文 13px)。外边距走 `className`。自带 `data-bn="note note-danger"` |
| `WarnNote` | 「做完了但有几处没照办」黄字提示盒的唯一写法;`size` 两档与 `ErrorNote` 对齐(有了它「红/黄双色同形」的一对才写得出来);可选 `icon` 左槽**与 `ErrorNote` 同一份**(排布、对齐量、正文槽占满余宽都共用 —— 往正文里放「一句话 + 贴右的按钮」那一行,按钮才贴得到右边),**别再手摆「图标 + 正文」**;**行高与外边距走 `className`**。自带 `data-bn="note note-warn"` |
| `EmptyNote` | 「这里还什么都没有」中性虚线框的唯一写法;`md`(默认)给整块面板的空态、`sm` 给表单小节里内嵌的一行。**只此两档** —— 收编前站内九份手写在四种圆角三种字号之间漂。自带 `data-bn="note note-empty"`(**虚线是它的语义**,皮肤那头的 NOTES 也这么嘱咐) |
| `HintNote` | 「顺带说一句」低调旁注盒:虚线 + 软底 + 小字,不打断主流程(实线红盒是「出事了」,虚线是「旁白 / 引用落了空」)。三档 `tone`:`neutral` 中性说明 / `success` 报喜旁注(预览用的是真实数据)/ `danger` 警示旁注(引用的字体 / 推送目标已失效)。形状钉死家族 `sm` 档不设尺寸;底走**实色** soft token(`/60` 纱在壁纸皮肤下隐形);布局(flex 行)与外边距走 `className`。danger 档自带 `data-bn="note note-danger"`(对皮肤与红盒同档),其余只挂 `note` |
| `Spinner` | 品牌色圆环加载指示(淡粉底环 + 粉顶弧) |
| `QrPanel` | 扫码那一块:224px 见方的二维码(白底留边 + 浮起)+ 底下的说明(`children`,一个子节点一行)。系统页的 B 站登录、拓展的 `qr` 积木、QQ 扫码绑定共用 —— **任何扫码都该长一个样**,收编前是三份复制粘贴。`src` 没有时给了 `loading` 就占一个与图同尺寸的方块、里面转圈说那句话,不给就不占位。`variant`:`framed`(默认)自带描边浅底的卡;`bare` 除了图本身什么底和边都不画,给**已经在弹窗里**的位置(卡里套卡、占位再垫底都多余)。外层属性透传(导览锚点 `data-tour` 挂这儿)。web 的 `library-reuse-conformance` 拦手摆的那一方 |
| `PlatformIcon` / `usePlatformLabel` / `usePlatformTint` / `PlatformMetaProvider` | 推送平台的图标、短名与**标识色**。**表由消费方注入**(`PlatformMetaProvider`,web 那份接服务端适配器描述与连接快照)—— 库只管怎么画:有图标名画图标表里那枚、有整段 `svg`(拓展随清单交上来、**消费方保证过过白名单**)就画那一段、都没有画首字方章、`tone` 盖得掉色。品牌图形的来源见 `THIRD_PARTY_ICONS.md`。没 Provider 或表里没有的平台一律退「认不出」:色 `--color-bn-inactive`、短名就是平台名本身。色也导出(hook 形式)是因为不导出就只能在页面里照抄一份(Targets 就抄过,连兜底的灰都一字不差) |
| `KindMark` | 「哪一种」那枚方块:中性灰 12% 底 + 同色字,里面是 `logo`(图片 data URL,走 `<img>`)或 `text` 的头两个字母。三档 `size` 是三个位置:26 表格 icon 格 / 28 选项卡片 / 32 列表卡左上。**走中性灰不走语义色** —— 种类不是状态,给了语义色就跟卡上真正的状态抢注意力;选中要换色的(选项卡片)走 `style` 整个盖掉。给 `label` 是一枚有名字的图(`role="img"`),不给是旁边那行字的装饰(`aria-hidden`)。与 `PlatformIcon` 的分工:那个查注入的平台表,这个不查表,只画拿到的 logo 或字母 |
| `OptionCard` | 一张可选的卡(不是按钮):带 `aria-pressed`,挂 `option` / `option-active`,选中整句吃 `SELECTED_LANGUAGE`。**方块与说明各自可选**,用到的是两种形态 —— **有方块**(给 `mark`,可带 `logo`):左边一枚 `KindMark`(28)+ 右边加粗的 `label`,两张一排摆(声明式 `enum` 选项带图标时,桥的「哪一种桥」就是);**没方块**:加粗标题 + `description` 一行小字(备份弹窗的完整/脱敏、覆盖/合并)。🔴 **选中的粉只落一处**:有方块 → 方块换 16% 粉底粉字、`label` 转正文色;没方块 → 标题自己转粉 —— 两处都粉就是一张卡把「选中」说了两遍。字号跟行数走:带 `description` 的两行卡标题 `base`,单行 `sm`。未选中中性描边,悬停描边转淡粉(`bn-pink/40`,两形态统一)。两形态的内边距与未选中字色是合并前各自的原样,别顺手拉平。备份那件原是 web 里的 `ChoiceCard`,已并进来 —— 再要「可选的卡」就用它,别另抄 |
| `Donut` | 环形占比图:灰轨道 + 按比例排布的彩弧,`label` 摆环心。单段给 `value`+`color`;**多段给 `segments`** —— 各段顺时针首尾相接,用来说「这部分 + 那部分 = 总占用」(概览页资源卡的 CPU / 内存两个环就是「本体 + 其他」)。负值当 0、0 长的段不画(圆头线帽会把它画成一个点)、各段之和越过一圈时整体按比例压回一圈;多段自动换平头线帽,圆头会让相邻两段互相盖住、读出来的比例不对。`title` 是念给读屏器的那句话 —— 同页两个环讲的不是同一件事,都念「占比」听不出区别,所以它有默认值但该逐个给 |
| `StatsBar` | 迷你堆叠柱状图(live/dyn/sc/guard 四段,由高到低堆)。**`colors` 必填,库里不留默认值** —— 那四段是推送家族色,唯一出处 `push-features.ts` 在业务侧,平台中立的库取不到;给默认值等于把此前那份写死的副本原样留下 |
| `Section` / `Row` | 抽屉与面板里的「小节标题 + 行列表」骨架 |
| `NoticeStack` / `NoticeCard` | 角落通知栈(portal + fixed 角落 + aria-live)与富通知卡(图标片 + 标题/时间行 + 正文 + 关闭钮,挂 `glass-strong`)。推送 toast(右下 polite)与组件告警(右上 assertive)共用;**颜色语义全留调用方** —— 逐 kind 染色走 `tileStyle`、静态语义配色走 `tileClassName`/`titleClassName`/`style`。`time` 收**预格式化**字符串(toast 到分、告警到秒,精度是语义)。一句话瞬时提示别用它,那是 `Toast` 的活 |

**提示盒一家(`ErrorNote` / `WarnNote` / `EmptyNote` / `HintNote`)共用一套尺寸阶梯** —— `sm` = `rounded-md` 11px、`md` = `rounded-lg` 12px、`lg` = `rounded-xl` 13px。它们说的是同一类话,只该差颜色不该差形状;此前三个各写各的,同一个弹窗里「保存失败」与「有几处没照办」长成两种控件。阶梯**只管圆角与字号**,内边距各归各的(空态盒撑满面板留白、红盒挤在字段之间,那是位置不是漂移)。`packages/ui/src/__tests__/note-family.test.tsx` 钉着这条。

### 表单受控件(form-controls)

| 组件 | 干什么 / 长什么样 |
| --- | --- |
| `SourceEditor` | 轻量 HTML / CSS 源码输入框，带行号、语法高亮、选区插入、自动缩进和只读模式。Tab 缩进，Shift+Tab 减少缩进，Esc 后按 Tab 离开。受控值只存源码文本，文件切换由调用方管理。 |
| `TInput` / `TArea` / `TNum` / `TSelect` / `TColor` | 设置表单的 T 系列受控件:全部自带 `data-bn="input"` 挂点与 `bg-bn-field` 底;`secret` 走 password 型防明文，TInput可传`id`关联label、`autoComplete`区分当前/新密码（未传时secret仍用new-password）;`ariaLabel` **不是装饰**(label 包裹场景读屏器会念整段提示);定宽走 `width` 数字(没装 tailwind-merge,`w-*` 类压不掉基线;`TSelect` 给了 `width` 就不再垫 160px 的最小宽,单位选择器那种窄的用它;`TSelect` 的选项可带 `icon` / `description`，触发钮与菜单都显示图标和第二行小字（触发钮随两行内容增高，纯文字仍为单行高度），菜单无障碍名包含标题与小字；也可带 `disabled`,拿来如实显示「当前值已失效」那种不可选的一行)。与 `Input` 的分工:`Input` 是带图标槽的搜索框原语,T 系列是设置表单家族 |
| `UiTextProvider` / `UiText` | `UiTextProvider({t, children})` 让基础件在渲染时读当前 `ui.*` 包字典;没有 Provider 时用 `packageText`。App 在 AuthedApp 内交真实 `useT()` 结果,不新建 store。内部 hook `useUiText` 不从包根导出;消费者包括表单、弹窗、通知、密钥控制、导航、三态标记及 dock 的默认文字。只依赖 internal 的 texts 子路径(参数类型用 type import) |
| `Picker` | 通用段选钮组。**选项个数固定(写死的一组)就用它,哪怕超过 5 个;选项来自数据、个数不定才用 `TSelect`**(2026-10-04 主人定,取代「≤ ~5」的旧说法;容器会折行,项多了窄屏自己换行):挂 chip/chip-active、带 `aria-pressed`;`color` 是逐项语义色 |
| `ArrayEditor` / `QuietHoursEditor` | 「一列可增删的行」的两个特化:字符串行 / 免扰时段(0-23 整点对,跨午夜 start>end)。行号徽标 / 移除钮 / 虚线添加钮是**不导出**的实现细节 |

缠业务字典的两件**刻意不在库里**:`Field`(FIELD_LABELS code 体系 + data-code 灵动岛锚点)与 `LogLevelPicker`(LOG_LEVEL_TONE 色表)住 `apps/web/src/components/forms.tsx`,那边同时转口本节全部导出。

`TSelect` 保留受控字符串 props、合法空值与定宽能力,内部是 button combobox + body portal listbox/MenuItem,所有选择器保持平铺且不加搜索。当前值未知时原样显示不可用,不暗选也不回写;空列表显示暂无选项且不开。上下/Home/End 只移动、Enter/空格提交,Esc 取消并隔离父层,前缀及重复字符跳转会跳过 disabled,IME 组合不取字。菜单内部只取消鼠标 mousedown 默认聚焦,不阻止 pointerdown/touch/wheel;拖动、滚动、cancel、异项结束不提交。Tab、外点、窗口失焦自然移焦;有效提交或 Esc 才回焦。

面板与 UI 库不再写原生 select: `scripts/__tests__/native-select.test.mjs` 扫 JSX 与真实 React createElement(具名别名、namespace/default 导入及字面量属性访问),不设白名单。动态标签/工厂经变量转交、跨文件包装不建调用图,仍需审查。

### 玻璃卡

| 组件 | 干什么 / 长什么样 |
| --- | --- |
| `GlassPanel` | 轻玻璃面板，标题挂 `panel-title`，与副标题、右槽、accent 渐变角光和 icon 方块分开。`accent` 收十六进制**或** `var(--color-bn-*)`(内部用 `color-mix()` 造透明度);**缺省 = 不传就既不画角光也不画图标块**(想要粉色得显式传 `var(--color-bn-pink)`,这样才跟皮肤换装) |
| `GlassStatCard` | 数字大卡，卡面、标签、数值行、单位分别挂 `stat-card`、`stat-label`、`stat-value`、`stat-unit`。`--bn-stat-value-order` 为 -1 时数值在上方，呼吸点跟随标签，趋势留在底部。`color` 同 `GlassPanel.accent`,hex 与 `var()` 都收 |
| `GlassBox` | 重玻璃分区卡(Rules/Cards/AI 页那种)，标题挂 `panel-title`。icon 芯片 + badge + 右侧动作槽 + 分隔线。`mark` 是**自绘**的图标位(不套 accent 芯片 —— 桥接入卡的角光跟连接状态走、方块却印「哪一种桥」,两者不该同色);`aside` 摆在 badge 之后同一行,给不是 accent 色的东西(状态点 + 「已连接」)。`responsiveHeader` 可选启用卡内自适应:窄于 480px 时动作另起一行,标题/状态可换行;默认调用保持原有单行排列。可选 `footer` 固定贴合卡片底边 |
| `CollapseBlock` | GlassBox 内的「开关折叠块」:关=灰、开=accent 染色并展开 children |
| `LoadingBlock` | 等待占位:Spinner + 提示语(可选第二行小字),`role=status`。提示语已有 `…` / `...` 结尾时保留，没有时补一个省略号。`variant="card"`(默认)自带玻璃底,给直接坐在页面背景上的等待态;`variant="inset"` 去掉玻璃底,给**已经在别人卡里**的位置(否则玻璃叠玻璃)。「正在读取…」一律用它,别再裸写一行字 |

### 弹窗

| 组件 | 干什么 / 长什么样 |
| --- | --- |
| `PopoverShell` | 贴着触发器弹出的**浮层面板** —— 装 `MenuItem` 的那个壳。圆角/阴影/挂点由壳子定死;开口每样都对应真实的调用方分歧:`align`(贴左/贴右/`stretch` 两边都贴,输入框上方那种同宽浮层)、`side`(`bottom` 默认 / `top` 朝上开 —— 聊天输入区那两个就是,收编第一轮正是因为这个被漏掉)、`variant`(`inset` 默认给 MenuItem 留呼吸位 / `flush` 内容贴边 / `panel` 自定义面板)、`layer`(走分层表,该不该统一没查清)、`surface`(`solid` 菜单实底 / `solid-strong` 压在消息流之上那档 / `glass` 强玻璃 —— 顶栏那个标签面板挑强档是有实测理由的,见组件注释)、`role` + `ariaLabel`(**不是外观档**:菜单是 `menu`、候选列表是 `listbox`,读屏器靠它判断里面装的是什么)。默认 absolute 模式仍由调用方给 relative 包裹。给 `anchorRef` 时可用 `preferredWidth` / `maxPanelHeight` 指定阅读面板宽高上限（默认跟触发器宽、最高288px），仍受视口边界限制；body portal + fixed 测量定位、自动上下避让、限宽限高,监听滚动/resize/锚点可见性;`onAnchorHidden` 通知收起、`id` 接 aria-controls,可用既有 `modal` 层;`ref` 收着,「点外面关掉」几乎人人要。收编前六处各写各的:四种圆角、三种底、三种边、两种阴影、两种挂点写法,连里面装的全是 `MenuItem` 的两处都一个有内边距一个没有 |
| `ModalShell` | 弹窗骨架:portal 到 body、遮罩 + 引用计数锁底页滚动（含 `overscroll-y: none` 防穿透）、`100dvh` 高度边界、ESC/点遮罩关闭;窄屏切贴底全宽抽屉（底部独立安全区垫片），宽屏(`sm:`)居中定宽卡(`--bn-modal-w`);body padding 可覆盖，未自带 `overflow-*` 时默认 `overflow-y-auto overscroll-y-contain`。磨砂遮罩保持静止，入场只移动卡片；多步骤切换持续复用同一个Shell。**标题走 `title`(+可选 `description`),别自己写标题行** —— 字号与间距由壳子出、不留口子,此前 11 个弹窗各写各的,漂成 14/15/16px 三种字号与四种下边距。自绘表头(封面渐变那种)才两个都不传 |
| `ConfirmDialog` | ModalShell 之上的「确认/取消」轻对话框,`danger` 换红确认钮;可选 `holdMs` 开启长按确认（线性进度扫过填充 + 提示，供不可逆破坏性操作使用） |
| `DrawerShell` | 右侧滑出的**非模态**玻璃抽屉:portal 到 body、全高内滚、ESC 关闭、无遮罩(页面保持可见可交互,实时调参工作台用) |
| `DockPill` / `DockPanel` | 底边工作台(Vue DevTools 7 / Nuxt 那种 dock,devtools 用)。`DockPill` 是左下角常驻的玻璃药丸:主钮开合(`aria-expanded`,挂 `chip`/`chip-active`,同 DisclosurePill)+ 右侧图标快捷位(`actions`,`busy` 禁用)+ `active` 时的呼吸点(`activeTitle` 念给读屏器);与右下 AI 胶囊同基线(`bottom-5` / `h-12`),底部居中让给灵动岛;面板升起时传 `offsetBottom`(面板高 + 间隔)让它骑在面板顶边上。`DockPanel` 是底边升起的整宽玻璃面板(portal、`role=dialog`):顶边拖柄改高(**受控** `height`/`onHeightChange`,夹在 `minHeight` 与视口九成之间;方向键也能调;记不记住归调用方)、ESC 收、左栏分组(`rail`,挂 `nav`/`nav-item`,吃 `RAIL_ITEM_LANGUAGE`;`count` 走 `Pill subtle`)、顶部 `header` 插槽(「当前生效」+ 收摊)。两件都走 `z-bn-dock`(45)。贴边拖到任意边 / 左右停靠**刻意没做** |

### 导航

| 组件 | 干什么 / 长什么样 |
| --- | --- |
| `SectionNav` / `RailDot` | 页面分区导航,双形态:xl+ 左侧竖栏,窄视口顶部横向 chip 条(sticky) |
| `BELOW_HEADER_TOP` | (导出的**位置常量**,不是组件)顶栏底下那条线 = `--bn-header-h` 实测高 + 1.5rem。SectionNav 双形态拿它当 sticky `top`;页内锚点(系统页「去更新」跳过来的那一节)拿它当 `scrollMarginTop` —— 写死一个小 margin 会把目标塞到吸顶顶栏底下 |
| `RAIL_ITEM_LANGUAGE` | (导出的**语汇常量**,不是组件)SectionNav 竖栏项的三句话 `base` / `active` / `idle`。做不成 SectionNav 的竖栏(DockPanel 的分组栏:住在底边面板里,不吸顶、不双形态)也说这三句,别手抄 |
| `TabBarShell` / `TabButton` | 页面级 tab 条的外壳与单钮(选中=粉实心块);要逐项自定义内容时用这对原语。两态语汇 `TAB_ACTIVE_LANGUAGE` / `TAB_IDLE_LANGUAGE` **已导出** —— 做不成 TabButton 的复合 tab(ScopeTabs 的 per-UP tab:主钮+移除钮)也说这两句,别手抄 |
| `TabBar` | 一条普通的 N 项 tab(内部就是上面两件拼的),带右侧 hint 槽 |

### 其他

| 导出 | 干什么 |
| --- | --- |
| `useTriStateTexts` / `TRISTATE_TEXT` | 三态默认文字；组件与图例用 hook 跟随 `UiTextProvider`，非组件消费者读惰性的 `TRISTATE_TEXT` |
| `Icon` / `IconName` | 内联 SVG 图标注册表(currentColor 染色),几十枚；`folder` 是通用文件夹轮廓图标；`library` 为三本书带搁板的素材库图标，与 `image` 图片图标区分；`neuralNetwork`、`waveform`、`brain` 分别表示模型、声线与记忆；`play` / `pause` / `volume` / `volumeMute` 供音频播放器控制；`database` 为存储相关界面统一图标，`users` / `send` / `aiOutline` 与顶栏导航、概览系统状态核心行共用；加新图标进这里，别散落内联 |
| `accentRadial` | 右上角强调色径向角光样式工具（收十六进制或 `--color-bn-*` 变量，内部走 `color-mix()`），`GlassPanel` / `GlassBox` / 推送目标卡 / 集成节点卡共用 |
| `FieldUpdatesProvider` / `useFieldUpdate` / `useFieldReset` | 「字段默认值有更新/可还原」的广播 context;无 Provider 时恒 null |
| `useDismiss` | 「点外面关掉」的唯一写法(住 popover.tsx)。`enabled` 只在浮层开着时挂监听、`escape` 连 Esc 一起关、`event` 选 mousedown/pointerdown,`insideRefs` 把 portal 菜单等 DOM 也算内部 —— 收编前五份手写行为各漂各的,差异现在是调用点上显式的选项 |

## 维护约定

- **别把皮肤挡在门外**(同一个模式已复发三回:tab 条那排、Subscriptions/History 的筛选胶囊、Toggle):
  - **圆角走轴**。可点控件用 `rounded-bn-pill`(或 `rounded-bn-card`),**不写死 `rounded-full`** —— 写死的话皮肤把 `radius.pill` 调到 0 求一身硬直角也掰不直它。真正必须是**正圆**的(头像、状态点、光斑)照写 `rounded-full`,那是设计要求不是疏忽。
  - **颜色走 token**,`#d8d8d8` 这种字面值皮肤搬不动。**属性也一样** —— `accent="#FB7299"` 与 `accent="var(--color-bn-pink)"` 在默认装下像素级一致,差别只在装了皮肤之后:前者永远钉在 B 站粉。`color-token-conformance.test.ts` 拦「颜色属性写了与 token 同值的 hex」,带写明理由的豁免表。判据是**同值**而不是**是个 hex**:站里有一批刻意不跟皮肤的产品语言色(`config/push-features.ts`,「直播是粉的、动态是蓝的」,重上色会让两种推送撞成一色)住在常量色表里,那种写法(`tone: "#…"`)天然不在网内,引用它就写 `color={PUSH_TONE.live}`。同一份守卫另拦**原生 Tailwind 调色板类与任意值 hex 类**(`text-gray-500` / `bg-white` / `bg-[#0f1115]`)—— 那三种写法编译成固定色值,`--color-bn-*` 那一层根本不经过,三个端全扫且不留白名单。真的该恒定的东西也走 token:日志控制台与代码块那块暗面是 `--color-bn-console-*`,值固定、不进皮肤词表,但集中在一处 —— 收编前两处各写死一份,圆角与正文色都飘成了两副样子。
  - **透明度走 `color-mix()`,不许拼 hex alpha 后缀**。`` `${accent}44` `` 有两个静默死法:传 `var()` 拼出 `var(--color-bn-pink)44`、传 3 位 hex 拼出 `#8881f`,都是非法值、都被浏览器直接丢弃、都不会红。而且它反过来逼所有调用方只能传十六进制 —— 颜色也就跟不了皮肤。写 `color-mix(in srgb, X N%, transparent)`,三种入参都收。同一份守卫拦这条。
  - **圆角一律不许落在 `style={{…}}`**;颜色只有**逐项动态**的那一种可以(每个选项各异的语义色,如 `ToneChip` 的 `tone`、`GlassPanel` 的 `accent`、`Pill` 的 `color`)。**静态的、可换肤的颜色必须走 class** —— inline 压过一切 author 样式,皮肤连覆盖的机会都没有,而且 inline **没有 `:hover`**(`ToneChip` 初版把未选中态三色写进 inline,四颗胶囊当场集体丢了悬停反馈)。写死的动态值放 CSS 变量,`style` 里只留真正的运行时几何量(宽高、位移)。
  - **页面里手写的 `<button>` 记得挂 `data-bn`**。`skin-hooks.test.tsx` 只管库里那几个组件;两边全部手写按钮的覆盖由 `apps/web/src/__tests__/skin-hook-coverage.test.ts` 兜底 —— 它扫 `apps/web/src` 与 `packages/ui/src` 全 .tsx,不挂点就得进那份**写明理由**的豁免名单(透明覆盖层、纯文字链接、虚线「空位」钮、以及勾选方块那种**指示物**,才是合理的不挂)。「挂上会毁掉语义」曾是下拉菜单行与开关的理由,而那两族现在各自有了词(`option` / `switch`)—— 撞上这条理由先问一句:是真的毁语义,还是只是**词表里缺一档**。
  - **手写的输入框同理**,由 `apps/web/src/__tests__/input-hook-coverage.test.ts` 兜底:除挂点外它还钉住**底色 token** —— 输入面走 `bg-bn-field`,不走 `bg-bn-surface`。这条只能静态扫:亮色下两个 token 都是 `#ffffff`,肉眼与截图都验不出来,暗色下才分开(`theme.css` 的 elevation 阶梯是 muted < **field(输入)** < surface(卡片) < strong(弹窗)),而且 `field` 在皮肤契约里是独立一键,写错 token 等于那一键够不着它。能直接用 `apps/web` 的 T 系列(`TInput` / `TArea` / `TNum` / `TSelect`)就别手写,它们四件都自带挂点与正确底色。
  - **两栏骨架走 `xl:grid-bn-rail`**,不手写 `xl:grid-cols-[220px_1fr]`。`SectionNav` 那五页共用这个骨架,收编前六处逐字节相同 —— `section-nav.tsx` 的注释里还得三次把类名抄出来解释自己跟谁配对。栏宽在 `--bn-rail-width`,**皮肤能调**(`SKIN_LIMITS.railWidth`,160~320);`grid` 与 `gap-4` 留在调用方(各页真的可能不同)。
  - **字号走阶梯**。九档在 `theme.css` 的 `--text-bn-*`(micro 9 → 2xs 10 → xs 11 → sm 12 → base 13 → md 15 → lg 17 → xl 20 → hero 28),写 `text-bn-xs` 而不是 `text-[11px]`。收编前 454 处写死的字号漂成 21 个值,半档遍地 —— 同样是配 `text-bn-text-tertiary` 的小字注脚,10 / 10.5 / 11 / 11.5 四个档都有人用。**不像圆角那样接成派生轴**:字号派生出小数会糊,而且九档下半段是 +1 密排、上半段越拉越开,一根系数表达不了。相对单位(`text-[0.88em]`,markdown 行内 code 比父级小一点)不在网内。**九档刻意不进皮肤词表** —— 开了就是大字模式,而阶梯不是等比的(下半段 +1 密排、上半段越拉越开),没法像圆角那样一根系数整体缩放;逐档开九个键则挡不住有人把 `xs` 调得比 `sm` 大,版式主次当场反过来。栏宽是反例,它开了:单个数字、两头夹死、调坏了最多是左栏胖瘦。注意 `text-` 横跨两个 namespace —— `text-bn-xs` 是字号、`text-bn-text-primary` 是颜色,守卫按 `--text-*` / `--color-*` 分开查。
  - **叠放层级走分层表**。`theme.css` 里一张 `--z-bn-*` 定死谁盖谁(raised 10 卡内抬升 → local 20 局部弹层 → nav 30 页面导航 → header 35 吸顶栏 → scrim 40 整页遮罩 → dock 45 devtools 底边 dock → overlay 50 → menu 60 → toast-base 80 → island 100 → notify 200 → modal 300 → preview 500),写 `z-bn-modal` 而不是 `z-300`。收编前这 12 档散在十来个文件里,加一层浮层只能翻别处的 className 猜个不撞的数字 —— `header.tsx` 与 `draft-island.tsx` 的注释里各存了半张手写对照表就是这么来的。z-index 没有 Tailwind theme namespace,那一族和 shadow 一样手写 `@utility`。`color-token-conformance.test.ts` 拦裸数字,并钉住用到的每个 `z-bn-*` 在表里真有定义。
  - **开关不许挂 `btn`,走 `switch` / `switch-on` / `switch-dot`**。挂 `btn` 的后果是皮肤给按钮写的实底盖掉轨道背景,开着的粉轨道和关着的灰轨道变成同一个色 —— 一屏设置里读不出哪些是开的。给它自己的词、并把「开」单分一档之后这个死法就不成立了:皮肤要重画轨道得在两档里分别写。轨道的**宽高留在行内**(行内压过一切 author 样式,皮肤掰不坏尺寸),底色则**必须走 class** —— 写在 `style` 里的话 `switch-on` 那一档只剩描边加影可写,等于摆设。滑块单独挂 `switch-dot`:只掰直轨道的话,方轨道里滚着个圆球。
- **文字挑档按名字语义,别按当下看到的深浅**:`text-primary`(标题/人名)> `text-secondary`(正文、说明、区块标签)> `text-tertiary`(UID、时间戳、协议行、图标字形)> `text-disabled`(禁用/轨道底),四档在亮暗两套里**同向**。亮色默认装曾从设计稿原样抄来一份**反的**(secondary #999 比 tertiary #666 还淡),于是同一个 className 在亮色下是最淡一档、在暗色和每一套皮肤里都是较重一档,`hover:text-bn-text-secondary` 这种「悬停变亮」的写法当场变淡。`apps/web/src/__tests__/theme-conformance.test.ts` 现在按对比度拦单调性、档距(≥1.25×)与 AA 底线。
- **`data-bn` 皮肤挂点是公开 API**:皮肤自定义 CSS 只能瞄准 `SKIN_CSS_HOOK_MAP`(contract skin-hooks.ts)里的挂点。映射到 `[data-bn~=…]` 的 hook 由组件真实背着属性(Btn=`btn`/`btn-primary`、Input 外框=`input`、Avatar 根=`avatar`、ModalShell 卡=`modal`、TabBarShell 与 SectionNav 双形态=`nav`、web 顶栏=`header`),`packages/ui/src/__tests__/skin-hooks.test.tsx` 拦挂点脱落。重构组件**不许丢属性**;换真实选择器改映射表,hook 名只增不改。

- **页级卡片容器一律玻璃底**:直接坐在页面背景上的卡片/容器,必须用玻璃件(`GlassPanel`/`GlassBox`/`GlassStatCard`)或裸 `.bn-glass` 类,**禁止**写实底(`bg-bn-surface`、`bg-white`)或「只有边框全透明」的容器——皮肤壁纸一开就穿帮。实底(`bg-bn-surface` 系)只许出现在玻璃容器**内部**的行/芯片上。自绘染色渐变要**叠**在玻璃底上(`background: <渐变>, var(--bn-glass-bg)`),别让渐变「渐到」玻璃底。
- **默认装玻璃卡无描边(卡片风)**:`.bn-glass`/`.bn-glass-strong` 的描边位默认透明(`var(--bn-glass-border, transparent)`),立体感靠阴影——玻璃件(`GlassPanel`/`GlassBox`/`GlassStatCard`)自带 `shadow-bn-card`,裸用 `.bn-glass` 类要自配 `shadow-bn-card`/`shadow-bn-elev`。别在默认装给玻璃卡手画边框;阴影写工具类不写进 `.bn-glass`(无层 CSS 会压死 utilities 层的阴影梯度,如 SubscriptionCard 的 hover 加深)。描边变量只由皮肤注入——皮肤 `glass.border`/`strongBorder` 是刻意描边风格(如霓虹边)的口子,这条路保留。
- 新组件先问一句:**它零业务依赖吗?** 不是就放 `apps/web`,别为了「进库」把 api/store 拖进来。
- 组件里的颜色类必须是已定义 token(`apps/web/src/__tests__/color-token-conformance.test.ts` 会拦未定义的);theme.css 里不许写无层 `position`(`css-layer-conformance.test.ts` 拦)。
- 加了组件**同步更新本清单** —— 清单失真,「先查清单」就废了。
