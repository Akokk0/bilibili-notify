# 架构参考

仓库结构、包清单、各端模块图。CLAUDE.md 的渐进式披露目标之一。

## 顶层布局

```
packages/     平台中立业务核心(@bilibili-notify/*)
apps/         Hono 服务端 + React Dashboard + Tauri 桌面壳 + wire 契约
extensions/   拓展 —— 经窄面 ctx 挂进宿主,不编在主程序里
tools/        独立开发工具(不在宿主运行图里)
```

`pnpm-workspace.yaml`包含`packages/*`、`apps/*`、`extensions/*`及独立开发工具`tools/*`。单workspace、单lockfile，pnpm默认isolated布局；`apps/server`经`workspace:*`消费业务核心，创建器/发布器不进入宿主运行图。Koishi与AstrBot插件不在dev上（维护线见build-release.md）。

## 源码守卫工具

`scripts/source-scan.mjs`提供目录遍历、`parseSource`原文快照、`importsOf`引用清单与`findNodes`节点查询。5-69将引用读者的缓存收窄为元数据：临时使用无父指针/JSDoc的语法树，扫描后不持有节点；真正访问`Source.ast`时才构建完整树，节点读者的父指针和JSDoc保持。引用结果逐次隔离，完整树已被读取时沿该树重新取引用。读盘快照、TSX及转义/模板内真实引用、扫描范围和守卫判据保持。

## 包清单

### 业务核心(`packages/`,零宿主框架依赖)

| 包 | npm 名 | 角色 |
|---|---|---|
| `packages/internal` | `@bilibili-notify/internal` | Zod schema(Subscription —— 一种形状、带 identity,见 subscriptions.md —— / PushTarget / GlobalSettings / HistoryEntry)+ 平台接口(ServiceContext / MessageBus / TargetDispatcher / NotificationPayload)+ 工具(withLock / retry / interpolate / **串行闸 `createSerialGate`**:全仓唯一一把,`run` 按发起次序跑异步活、带低优先级车道,直播房间推送、作品入口、拓展作品与拓展直播、渲染都用它)+ 作品模型与信封(`Post` / `PostReport` / `PostEvent`;取段函数 `postText` 在服务端 `posts/`)+ 按版式装配消息组 `assembleMessageGroups`(动态与直播共用)+ 链接预览的跨平台接口 `LinkResolver` / `LinkPreview`(`link-preview.ts`,3b-27)+ AI 工具的跨包类型 `AiTool` / `AiToolProvider`(`ai-tool.ts`,3b-34) |
| `apps/server/src/bilibili/api` | 不是包(3a-24 搬进服务端) | `Api`(HTTP + WBI 签名);wbi 签名请求一族的熔断 `WbiBreaker`(`wbi-breaker.ts`);风控错误 `RiskControlError` 与风控退避表 `riskBackoffStepMs`(`risk-control.ts`,直播长尾也用);扫码 + cookie 的状态机 `LoginFlow` 在 `apps/server/src/bilibili/auth/`(3a-29 B 站半从这里搬过去) |
| `packages/storage` | `@bilibili-notify/storage` | 持久化底层与密钥:原子写 / 追加 / 隔离 / 清扫等文件原语、`MasterKeyStore` 与 `KeyProvider`(主密钥或口令派生)、GCM 加解密。没有 `StorageManager` / `CookieStore` 了(3a-26):B 站的 cookie 与令牌住在它这个集成自己的 `secrets` 里,由服务端的 `integration-store/` 管 |
| `packages/http` | `@bilibili-notify/http` | 集成的请求底座,通用、不带任何平台的默认值:`HttpClient`(`fetch` 回 `Result<HttpResponse>`:手动逐跳跟重定向并收 Set-Cookie、每跳之前可否决,非 2xx 不抛,网络断 / 超时 / 被中止 / 被否决回失败结果;`websocket` 回 `Result<{ socket }>`,错地址 `invalid`;`WebSocketLike` 能发文本帧、读 `readyState`(WHATWG 0–3);`bare: true` 不带身份四件、默认头与 Cookie、不收 Set-Cookie;请求体收 `FormData`;跨源重定向剥 `authorization` / `proxy-authorization` / `cookie`;`HttpResponse` 没有 `statusText`)、`CookieJar`(RFC 6265 子集,`load` / `clear` 原地换、`onChange` 通知、`epoch` 挡迟到响应;按 `tldts` 公共后缀表拒 `Domain=com` 这类,私有段也算)、浏览器身份(`generateBrowserIdentity` / `upgradeBrowserIdentity`)。每个集成经 `ctx.http` 拿自己的客户端(共用的开集成函数是 `integrations/open.ts` 的 `openIntegration`;集成上下文把 `ctx.signal` 并进 websocket 的 `signal`,集成停下时自动关);B 站经 `bilibili/api` 里的 `ApiClient` 薄包用它,保住「非 2xx 抛错、JSON 自动解析、-101 探测」。出网点名表的白名单是它的 `http-client.ts` 与 `websocket.ts` |
| `packages/push` | `@bilibili-notify/push` | `PushRouter` —— 经 `PushLike` 适配器做推送路由;一次推送整个交给 `push(push)`(按顺序排好的锚点,订阅 / 总开关 / 静音 / 免扰在交进来时判一次);只把**启用的**目标当候选,每个锚点对每个目标收完一段序列回调一次 `onSend`(带 `pushId` / `feature` / 逐条结果,被静音 / 免扰挡下的消息带 `isSilenced`),一个可用目标都没有时以 `target: null` 回调一次(见 events.md「推送历史的行模型」) |
| `packages/subscription` | `@bilibili-notify/subscription` | `SubscriptionStore` —— `Subscription[]` 内存 CRUD + `subscription-changed` diff。B 站与拓展的订阅同一份列表;`findById` 按订阅 id 找,`listByIdentity` 按身份(来源 + 外部 id)列出全部(遗留重复订阅是多条;作品、直播信号与互动都用它) |
| `apps/server/src/bilibili/dynamic` | 不是包(3a-24 搬进服务端) | `DynamicPoller` —— 动态轮询 cron + 时间线闸 + 翻译(`postFromDynamic`)+ 抓图,**只生产**:作品经来源上下文的 `reportPost` 交给核心入口,过滤 / 出卡 / 点评 / 推送都不在这里。**由 B 站来源(`bilibili/source.ts`)在 `start(ctx)` 里造并起、`stop()` 里停**,不再由 `createPipelineRuntime` 造;吃名单(`subscriptions()` 与 `syncSubscriptions()`),不再有 `getSubs` / `applyOps` 那套订阅操作。作品装配与过滤住 `apps/server/src/posts/`(见下)。见 push.md ① |
| `apps/server/src/bilibili/follow-sync.ts` | 不是包 | `syncFollows` / `watchFollows`：从来源名单里挑作品开着的外部 id，批量查关系后只补缺的；开机已登录、登录恢复、名单变化三处由 B 站来源触发，失败报第三层 `follow_failed`。不再有 `runtime/follow-sync.ts` |
| `apps/server/src/bilibili/live/session` | 不是包(3a-24 搬进服务端) | `BiliLiveRooms` / `RoomSessionCoordinator` / `RoomSession` 在 B 站来源里管理监听名单与房态。[连接恢复、权限查询和互动处理](./push.md)分属 `RoomConnection`、`RoomAccessChecks` 和 `RoomInteractions`，帧翻成 `reportLive` / `reportLiveInteraction`。观众发言收集器 `ViewerChatCollector`、词云、AI 总结的请求器仍住 `apps/server/src/live/recap/`。中立直播装配 `pushLiveNotify` 住核心的 `apps/server/src/live/`(见下);这里另有 B 站房间数据 → `LiveDetails` 的翻译 `liveDetailsFromRoomInfo` |
| `apps/server/src/bilibili/live/room-ids.ts` | 不是包 | `createRoomIds`：房号唯一的解析与缓存口，缓存键是 `ctx.state` 的 `room:<uid>`；只留下名单内的人，合并同一人的在途请求并按 300ms 间隔出网。`RoomSessionCoordinator` 解房号撞风控时走 `live:<uid>` 的长尾重试 |
| `apps/server/src/posts` | 服务端模块 | B 站与拓展共用的作品推送流程。`PostQueue` 负责入队、统计通知、保序和取消，`deliverPost` 依次执行过滤、出卡、点评和推送。分工见 [推送链路](./push.md)。 |
| `apps/server/src/bilibili/live/protocol`(`client.ts` / `codec.ts` / `events.ts` / `parser.ts`,原 blive 包) | 不是包(3a-24 平铺并进 `live/`) | 自实现的 B 站直播信息流 WSS 客户端(协议编解码 + 命令解析 + 哑管道 `connectLiveRoom`,连接参数全注入、无内部 HTTP/重连;建连口 `createSocket` 必填、只收地址,握手头由 `packages/http` 的 `websocket()` 出,blive 不依赖 `ws`;替代 blive-message-listener / tiny-bilibili-ws)。scripts/ 下有真机录帧 / 冒烟 / 登录态探针三个工具(**只读铁律:loadCookies 绝不传 refreshToken**) |
| `packages/image` | `@bilibili-notify/image` | `ImageRenderer` —— Vue/UnoCSS SSR + 经 `PuppeteerLike` 接口包 puppeteer。作品卡的出卡入口是 `generatePostCard(post)`(吃中立的 `Post`,B 站动态由 `bilibili/dynamic` 的 `postFromDynamic` 先翻成 `Post`;拓展作品由服务端 `extensions/extension-source.ts` 的 `createExtensionSource` 翻成 `Post`、图先由拓展存进图库,出图器按引用取图(注入的 `resolveImageRef`));直播卡的出卡入口是 `generateLiveCard(input)`(吃中立的 `LiveCardInput`,图是图库引用、开播时刻是 ISO、人数只收精确数;B 站与拓展的 `LiveDetails` 都由 `live/live-card-input.ts` 的 `liveCardInputFromDetails` 翻,出图器不再认 B 站原始数据) |
| `packages/ai` | `@bilibili-notify/ai` | `CommentaryGenerator` —— OpenAI 兼容的 chat / summary / commentary |
| `packages/ui` | `@bilibili-notify/ui` | 纯展示 React 基础件 + design tokens(theme.css)。**源码直出**(exports 指 src,无构建步),仅 vite 系消费者(web / desktop 启动页)。组件清单在包内 README。TSelect/HourSelect 用 portal listbox;UiTextProvider 注入真实 useT,内部 useUiText 在渲染取 ui.* 包字典,仅依赖 internal/texts 运行时入口,不拥有 store |

### 拓展开发工具（npm分发，业务核心仍私有）

| 包 | npm名 | 角色 |
| --- | --- | --- |
| `packages/extension` | `@bilibili-notify/extension` | 拓展唯一契约入口，源码逐个转出internal的定义，发行物内联私有实现和声明；`/build`仅给构建配置使用。见ADR-0040 |
| `tools/bn-cli` | `@bilibili-notify/bn` | npm宿主启动器；web/dev分别选择正式与开发成品，校验与缓存载荷，数据独立保存。开发源码加载器作为公开npm依赖提供；不依赖私有核心包，不检出主仓 |
| `tools/create-extension` | `create-bn-ext` | 独立开发CLI，创建完整仓外vp工程，带源码示例、锁文件、Git hooks和Actions；`bn-extension`复用ZIP/选版实现并执行提交校验与先包后索引发布。源码模板以`.tmpl`存放；归档不依赖私有包或主仓脚本路径。只在作者工程中执行，不属于服务进程的出网点 |

### 宿主适配

核心的 `live` / `push` / `image` 通过 `ServiceContext` / `MessageBus` / `PushLike` / 各自的注入钩子与宿主对接;动态轮询不直接拿 `ServiceContext`,只收 `logger` 与 `setTimeout`(加 `MessageBus` / `PushLike` / `reportPost` / 名单等注入钩子),由 B 站来源在 `start(ctx)` 里递给它;独立端 `apps/server/src/runtime/` 是唯一宿主,这些钩子一律必填、不留「宿主不注入就走旧路径」的分支。薄适配插件把 Koishi / AstrBot 桥接进来时,接的是**跑着的独立端**,走的是**拓展**那条路(见下面「拓展」一节),不再各自内嵌一份运行时。

## 模块字典归属

5-18起，服务端`bilibili/locales/`和`migration/locales/`分别持有集成原文与旧数据迁移原文；模块`i18n.ts`在实际取字时读取宿主当前语言/口吻，共用键委托宿主`i18n`。宿主根字典只拥有通用文字，包字典仍由`withPackageDicts`垫底。键/占位符、调用点、叫法与精确原文守卫覆盖这两份真实归属，不将整个模块加入忽略名单。翻译时分别更新所有归属，稳定键ID不随文件改名。

宿主日志（5-39）用`i18n/index.ts`的`logText`取`log.*`键：只合平实层与简中回落，每次输出读当前语言；不受女仆层影响，历史行保持原文。普通交互仍用`t`。当前覆盖入口生命周期、开机清扫、关停预算、拓展装卸与相关回调，5-40补配置、密钥及集成存储日志，5-41补推送路由与宿主推送链路日志，5-42补作品装配与来源上报/调用/停止诊断，5-43补直播场次/卡片/互动/回顾日志，5-44补历史/重推/保留期、问题表和两类通知器日志，5-46补OneBot/QQ官方/扫码绑定/Webhook内置适配器日志，其他日志按第5期计划推进。事件名/版本/指纹/路径等放`Logger`后续参数，Error原对象交统一脱敏入口；日志器、归档/WS与等级过滤沿既有链路。取字守卫对`logText`沿用键、占位符、遮蔽与使用时机检查。存储包与推送包经既有`packageText`分别取`storage.log.*`和`push.log.*`；这些键只有平实层，字典守卫拒绝`log.*`及包名下`log.*`的女仆覆盖。5-53补AI用量行与调用标签的包自有平实文字；标签在用量实际写出时现取，保留一调用一行、多轮合计与缺格未知语义，不影响模型输入或回答。5-54补AI请求/工具/配置诊断；错误仅复制名称/栈/原因链及原码/状态，经包内密钥/Bearer遮盖后交原日志器，不带SDK请求体/headers；endpoint仅在日志中去凭据/query，真实请求配置与回退/取消不改。额外参数解析的诊断模式只选平实文字，默认交互原文保持；5-55补视觉管线间接诊断：图片序号/去query地址和原错误分开交出，内联图只记大小；超时诊断标识稳定，去重等价关系、时长与逐图null回退保持，生成器统一遮盖视觉密钥/Bearer及异常链。5-56补图片渲染诊断：卡种/耗时/实际变更字段与原Error独立，旋钮超限返回诊断数据由渲染器及卡片预览在输出时取字；皮肤回落回调原因及HTML保持。5-57补统计/粉丝/运行态/会话/运行时间及日志归档诊断，Error与标识/计数独立，原目录失败去重、写入顺序及保留策略保持。5-58补集成上下文与拓展边界日志，原Error及验证原因/操作/字段分离；停止预算/回收顺序、Cookie保存时机、上报校验和失败返回保持。5-59补资料刷新/缓存/上报和投递边界诊断，原异常/身份/码/操作分离；投递异常日志参数结构化，发送结果不明和不自动重试、探测分类、调度与去重保持。5-60补命令/锐评调度与链接回复及AI装配日志，任务种类/订阅/草稿/去向和原异常分离；只供日志的标签回调撤去，私聊名称/正文、模型输入、审批/调度/额度和回落策略保持。5-61补HTTP与WebSocket诊断，原异常/操作/原码/客户端ID分离，附件预期拒绝记原结果而不制造Error；客户端错误响应、认证/心跳/背压策略保持。5-62补浏览器/资源监测与皮肤库等诊断，内存及业务规模返回数值字段，URL只在日志里去凭据/query而实际连接不变；皮肤回落直接使用logger保留参数，台账与原校验原因、内存阈值/节流和生命周期保持。5-63补启动和异步事件收尾日志，原Error/事件和失败结果分离；boot单行回退输出及选版计数/启动凭据提示保持，控制台兜底仍经既有脱敏口。5-64补前端运行期控制台诊断，头像用包自有平实键、Markdown用面板自有logText；均在输出时取语言，原头像回落/Markdown懒加载保持。头像只在日志中去地址凭据/query。5-65补累计日志整理的端到端观察断言，日志说明与args分开核对，54条对拍、次数/状态和关停顺序保持；只改测试，不新增生产出口。5-66补字段元数据缺显示说明的开发诊断，使用面板平实键和独立字段码；仍只在DEV分支触发，不改变字段返回或界面。5-67补服务端与面板日志范围审计，裸输出/间接转发、原诊断与6处开发工具入口另行核对；全量门禁通过，桌面启动器12处等待新测试入口确认，详见docs/1.0/logging-audit.md。5-68补桌面原生12处日志：launcher_log.rs承接具名事件与桌面自有简中启动字典，说明/原诊断分离并遮盖desktopToken；沿原launcher.log路径、时间戳追加和写入失败容忍，不旁读宿主语言或改变服务生命周期。日志整理本轮范围收齐，主程序界面译文仍待实施。启动配置加载器仍只经原有单字符串启动出口，首次生成凭据的提示不转写到运行期日志。

5-48起，B站模块的`bilibili/i18n.ts`另有本地`logText`，只读该模块平实字典并在输出时跟随宿主语言，不借宿主根字典持有B站原文，也不改变普通`t`的口吻行为。当前接线范围为`auth`登录流程、账号/头像与登录装配日志；请求异常在登录检查处只记一次，阶段/上游码/原Error作为参数。5-49补齐API请求/重试、每日票据、Cookie续期各阶段与WBI熔断；阶段/码/等待时间和原错误独立记录，已记过的续期失败在触发器不重复告警，会话与存盘语义保留。日志正文不再重复平台前缀，由原模块标签标明来源；删去3条无读者旧日志键，对外错误文字保持。5-50补齐作品轮询日志，恢复/退避按原码、状态布尔与等待时间记参数，不将日志翻译混入订阅状态；时间输入协议保持。5-51补关注同步、作者资料/图片、问题层与来源设置日志，动作/设置键/图片用途用诊断标识，图片地址继续去query，原错误交统一脱敏；关注回退、欠账/退避、问题压制/补报与资料写回语义保留。5-52补齐直播连接/会话、房号与观众头像日志，重连详情用原因标识、原异常/原码和等待时间记录，协议close reason与卡片/问题文字不动；既有重连/长尾、冷却与停止条件保留。B站模块直接日志调用均接本地logText，其余宿主/业务包/启动桌面余项继续按第5期计划推进。取字守卫同样对本地logText核对真实读者、键与输出时机。

## 工作区依赖卫生

每个 workspace `src/` import 若解析到**运行时值**(常量 / 类 / 函数),**必须**声明进该包 `package.json` 的 `dependencies`。`import type` 不进产物,无需声明;但 `declare module "x"` 这种类型增强要能从本包解析到 `x`,否则静默变成孤立声明(isolated 布局下 `packages/image` 的 Vue JSX 增强就这样断过)。

漏声明的后果:install 期当消费者版本范围解析到一个不再导出该值的版本时直接断裂。

## 服务依赖图(独立端)

```
ConfigStore        (apps/server/src/config;globals / subscriptions / targets / connections 的文件权威,写入后 emit config-changed;
                    订阅一个文件 subscriptions.json,行行带 identity)
Api        (apps/server/src/bilibili/api)
SubscriptionStore  (@bilibili-notify/subscription;Subscription[] 的内存权威,B 站与拓展同一份)
PushRouter       (@bilibili-notify/push;dispatcher = TargetDispatcher → 各平台 adapter,注入 defaults / muted / serviceCtx)

apps/server/src/runtime/pipeline.ts 依次接好来源读取、投递、常驻 AI、出图、作品队列和直播。队列和直播就绪后，内置来源与拓展来源才通过 pipeline.registerSource 登记并启动。

delivery                         → pipeline-delivery.ts 的 createPipelineDelivery(...)，共用派发器、推送路由、历史和通知器
commentary                       → ai/commentary.ts 的 createCommentary(...)，热重载走 reloadCommentary(...)
cards                            → pipeline-cards.ts 的 createPipelineCards(...)，有 puppeteer 才创建出图器，可在启动后启用或更换
postQueue(恒造)                  → createPostQueue({ deps: { ...makePostSettingsReader(...), image: () => 外层的渲染器, ai: () => 外层的 AI,
                                   cardFailures, avatar, readImage, push: boundPostPush(push, 订阅 id), recordFiltered, ... } })
live   (有 liveTable 才造)        → live/live-runtime.ts 的 createLiveRuntime(...):LiveSessionEngine / LiveTable / bindLivePush / liveInteractions / recap
boundPostPush / boundLivePush     → push/bound-push.ts
拓展来源(装载器 activate 后)       → ctx.registerSource(SourceDef) → createExtensionSource → pipeline.registerSource({ sourceKey, source, integration, logger, ... })
B 站来源(createPipelineRuntime 之后) → compose.ts: createBiliContext(...) 开上下文; createBiliSource({ context, serviceCtx, accountImages, setTimeout, locale(语言读口,与拓展装载器共用), liveContext }) 在来源内造登录系统
                                   → pipeline.registerSource({ sourceKey, source, integration, logger }):建来源上下文、登记表 `await source.start(ctx)`
                                   → B 站来源 start(ctx) 里造 RoomIds、挂 watchFollows，并起 DynamicPoller 与 BiliLiveRooms；start 最后一步 problems.attach(ctx),stop 第一步 problems.detach()
```

`cardFailures`(出图连续失败只提醒一次)全进程一份,在 `postQueue` 的依赖里,B 站动态与拓展作品共用。动态轮询只生产(翻译、抓图),作品经来源上下文的 `reportPost` 交给 `postQueue`(同一身份的遗留重复订阅各发一份,见 subscriptions.md);拓展订阅的作品由 `ctx.registerSource` 登记来源,`createExtensionSource` 在校验并翻译上报后交核心来源上下文,再由它的 `reportPost` 展开成每条订阅的 `PostEvent` 交同一个 `postQueue`(见 push.md、subscriptions.md)。

`config-changed` 之后 pipeline.ts 按 scope 做总热重载;动态的 cron 不在这里,B 站来源 `start` 时经 `ctx.settings(schema)` 拿到读设置的把手、自己挂了 `onChange`(动态那格、登录检查那格各一个),变了动态走动态轮询的 `updateConfig`、登录检查走 `loginCheck.setHealthCheckMs`;「全局特性开关变了」也不在这里列举,来源上下文把 `subscription-changed` 与 `globals` 档的 `config-changed` 都转成一声「名单可能变了」,来源自己对比新旧名单;作品的模板 / 版式 / 皮肤 / 图集 / 过滤不在来源里,`deliverPost` 每条作品现折,改了立即生效;渲染器与 AI 上下线只换外层变量,`deliverPost` 经 `image()` / `ai()` 每次现取(live 走 `setImageRenderer` / `setCommentary`)。

## 独立端模块图(`apps/`)

四个子包共用根 pnpm workspace:`apps/server`(Hono HTTP + WS;`vp pack` 出 `lib/`,`build:bundle` 出自包含的 `dist/`(入口 + hash 分块))、`apps/web`(Vite + React 19 + Tailwind 4 + tanstack-query + zustand + react-router-dom;图表是手绘 SVG,无图表库;prod 由 `apps/server` 当静态资源服务)、`apps/contract`(`@bilibili-notify/contract`,独立端 REST/WS wire 契约)、`apps/desktop`(Tauri 壳 + 启动页,装的是同一份 bundle 载荷)。

### `apps/contract`

独立端两端共同消费的 **wire 契约**:REST 响应 视图(SubscriptionView / history / fans / logs / live / health)+ WS channel 注册表与 envelope。只放纯类型与纯常量、零运行时依赖 —— web 端 `import type` 零成本,server 端可 import 值(CHANNELS / LOG_LEVELS);zod 校验 schema 是服务端职责,留在 apps/server,用契约类型注解防漂移。注意它在 `apps/` 下、不在 `./packages/*` glob 内 —— 根脚本的 packages 预构建过滤器要显式带上 `--filter '@bilibili-notify/contract'`(dev / build:update-payload / dev:desktop / build:desktop 已配)。

### `apps/server`

```
src/
  index.ts              CLI 与 startServer，串起启动各阶段，启动失败与正常退出共用关停流程
  app.ts                Hono app 组装 + 鉴权 + 路由挂载
  compose.ts            组装根(3a-28 提前建,原定 3a-40):整个核心只有它登记内置集成。今天做三件事 —— `registerAdapters` 登记并启动 OneBot / QQ 官方机器人 / webhook 三个内置适配器(一次性:调第二次就抛,登记途中抛了也不复位;适配器在 `composeBuiltinIntegrations` 被调时就造好,3a-40 第一块;入口在 pipeline 之前调它;核心里只有这个文件能 import `platforms/`,`scripts/__tests__/import-boundaries.test.mjs` 钉着)、`registerSources` 开 B 站上下文、造 B 站来源并登记(pipeline 建好之后调;来源自带登录口,不再由入口递 `sourceAuth`)、`provideDevtools` 认领 B 站那组开发场景(过了开发版两道门才会调);另有模块级常量 `BUILTIN_INTEGRATION_SETTINGS`(各内置集成的设置段,入口建运行时时交给 `createAppRuntime`,3a-40)。日志器也在这里开:三个适配器各用按适配器键开的,来源登记项带 `dynamic` 标签、跟 B 站那一格的日志器(见下面 `runtime/log-levels.ts` 一行)。交回入口的 `BuiltinIntegrations` 只有这三个方法,没有给入口用的 B 站句柄。B 站分层上报器改在来源 `start` 里造、`stop` 里收(入口读不到 B 站来源的任何句柄:`status` 读登记表里各来源自己说的那一行,`Source.health()`,3a-40)。登录装配(`createAuthSystem`)已进 `createBiliSource`,登录随来源 `start` / `stop`(3b-47)。只许放登记与开发场景的过渡接线:出口由入口咽喉守卫(`scripts/__tests__/entry-throat.test.mjs`,3a-40)钉着,里面长没长登记以外的逻辑仍靠审查;进程内对拍(守卫 21b,3a-42)在测试里 `vi.mock("../compose.js")` 包一层真的 `compose.ts`(`apps/server/src/__tests__/support/in-process-source.ts` 的 `wrapCompose`):设置段后面追加假来源的一段,`registerSources` 里真的登记完之后对假来源调同一个 `pipeline.registerSource`,不改 `compose.ts` 本身;进 B 站替身守卫的白名单
  subscriptions/        来源这一侧的核心宿主(类型 `Source` / `SourceContext` / `SourceDescriptor` 住 packages/internal/src/source.ts):registry.ts(来源登记表 `SourceRegistry`:认领键 → `start(ctx)` → 回撤销把手;`get` / `list`;对外的视图除 `descriptor` 外带 `searchCreators`、必备的 `fetchProfile` 与来源的 `auth`、`health`、`fetchLiveStatus`、`liveInteractions`(可选项来源交了才有这一格;放进视图时绑着 `this`;`status` 指令读 `health`)、source-context.ts(`createSourceContext`:公共五格逐格列出 + `subscriptions()` / `onSubscriptionsChanged` / `reportPost` / `reportLive` / `reportLiveInteraction` / `reportProblem` / `resolveProblem` / `registerLinkResolver` / `registerAiToolProvider`;上报在这里校形状、按身份展开成每条订阅,3a-30;两个登记口分别把链接解析器与只读 AI 工具提供方按来源键交给对应登记表)、source-subscriptions.ts(名单的唯一算法 `sourceSubscriptionViews`,条目带 `monitorsLive`)、builtin-sources.ts(`registerBuiltinSource`:建上下文 + 登记 + 订阅来源的 `auth.onChange` 并发 `subscription-auth-changed` + 合成撤销把手;撤登记与登记失败时 `clearReporter`,3a-30)、login-problems.ts(`watchLoginProblems`:宿主看有登录口的来源的 `auth.onChange`,在来源键名下报与清 `auth_lost` —— `expired` 进表并私聊、`logged-out` 只进表、`logged-in` 清,中间态保持;整句由宿主写、交取字函数,表在换语言或口吻时重跑;不盖写者名)、source-status.ts(`SourceStatusReader.running` 保留在册业务闸、`status` 给宿主启动结论与拓展八档；登记表另有 `getRunView` / `listRunViews`，内置启动失败释放键后仍保留视图，拓展失败生命周期归装载器)、membership-tiers.ts(`MembershipTierReader`:卡片路由与皮肤预览按来源描述符里的会员体系找档)
  auth/                 只剩面板自己的鉴权(九个文件):bare-auth-policy / cookie / dashboard-auth / desktop-token / ip-rate-limit / origin / safe-equal / session / ws-ticket。B 站的登录系统原来也住这里,3a-29 B 站半起在 `bilibili/auth/`
  config/               loader(bootstrap 配置加载)+ ConfigStore(原子写 <数据根>/config/*.json,emit config-changed)+ schema;3a-39 起读设置逐格:core-settings.ts(核心设置逐格解析 `parseCoreSettings`、落盘前把仍被隔离的格盖回盘上原文 `withRawSettings`,纯函数)、integration-settings.ts(集成段设置逐格解析 `parseIntegrationCells`,复用上一个的 `parseCell` 与 `withRawSettings`)、settings-problems.ts(核心坏格表 → 问题表里报的人 `core`、码 `settings_invalid` 的那一条,几格合成一条、不私聊;由 `runtime/bootstrap.ts` 把仓的 `onInvalidSettingsChanged` 接过来);ai-secrets.ts 多一个 `isSearchSecretKey`(密钥袋的键属于搜索域还是实例域,袋里被隔离的 `ai` 子格名下的旧键重算时留着);核心设置文件只有 `persistGlobals` 一个落盘口(`scripts/__tests__/core-settings-single-writer.test.mjs` 钉着);坏格表住仓里,读口 `getInvalidSettings()` / `readIntegrationSettings(key)` 带盘上原文、不许接到路由、日志或备份上
  migration/            0.x → 数据代的一次性迁移:第 0 代(宿主根上 0.x 的文件)只读,先按代布局搬进 <序号>.partial,再逐族把 0.x 各版本的形状改写成 0.x 最新的形状(connections.ts 连接与目标、settings.ts 设置、subscriptions.ts 订阅,history.ts 推送历史,stats.ts 统计的文件名与行,roast-drafts.ts 锐评草稿,skins.ts 界面皮肤,conversations.ts 女仆对话,secrets.ts 加密袋,bili-login.ts B 站登录(0.x 的 secrets/cookies.json → secrets/bilibili/secrets.enc),features.ts / ai.ts / link-parsing.ts / templates.ts 是各组老形状的变换,files.ts 共用的读写);旧格式的知识只住这里,各个 store 只认最新形状(ADR-0022)
  runtime/
    http-host.ts          先监听端口并提供迁移进度，应用就绪后接管 HTTP 与 WebSocket 请求，关停时限时排空连接
    load-settings.ts      选定数据代后加载设置，绑定日志等级与敏感字段脱敏
    start-integrations.ts 启动内置适配器与推送链路，接入内置来源和拓展，交回拓展路由与升级处理器
    inbound.ts            注册内置指令，分发私聊与群消息，管理定时锐评
    background-services.ts 资源监控、资料刷新与播放量刷新等后台任务
    bootstrap.ts          AppRuntime 容器(api/storage/push/store/pipeline/profileRefresh/profileCache/...,另有 `adapterRegistry`、`sourceRegistry`、`linkResolvers` 与 `aiToolProviders` 等登记表;`createAppRuntime` 的第三个参数 `integrationSettings` 必填 —— 各内置集成的设置段由入口从 `compose.ts` 的 `BUILTIN_INTEGRATION_SETTINGS` 递进来,这里不 import `bilibili/settings`;图库「来源声明的图」名单现读在册来源描述符里的 `membershipPrograms[].tiers[].icon.ref`);宿主根取配置的 dataDir,数据根由开机选代交进来(构造期不碰盘)
    roots.ts              宿主根(versions/ logs/ generations/)与数据根(一代)的目录表 + hostPath / dataPath;本文写的 <数据根>/… 就是选中的那一代 <dataDir>/generations/<序号>/
    generations.ts        数据代:选代(格式版本 ≤ 我里序号最大的)、在 <序号>.partial 里开代再原子改名;迁移修订号对不上就重开(ADR-0022)
    service-context.ts    NodeServiceContext(pino + setInterval/setTimeout + 分段的 onDispose / track / signal,见下「关停」;`forSubsystem(标签, 等级键)` 开子上下文,同一对(标签, 键)交回同一个实例,`applyLogLevels` 把整张等级表推下去,见下「日志等级」)
    log-levels.ts         `bindLogLevels`(3a-40):把核心设置里 `logging.level` 与 `logging.levels` 接到 `NodeServiceContext.applyLogLevels` 上 —— 绑上当场推一次,之后这两格变了再推,别的核心设置变了不推;入口在配置读完之后立刻调、挂在 `stop` 段摘掉
    message-bus.ts        NodeMessageBus(mitt 风格,事件表 BusEvents)
    pipeline.ts           装配作品队列、直播与连接探测，协调配置热更新及关停顺序
    pipeline-sources.ts   搜索、资料和直播核对共用来源调用闸。撤销来源时停止接收旧作品，关停时等来源收尾后再关作品队列
    pipeline-delivery.ts  目标派发、推送路由、静音、推送历史、主人通知与问题通知
    pipeline-cards.ts     出图器热切换与直播封面轮换游标的持久化
    reported-profiles.ts   `ctx.reportProfile` 的资料写口:来源上下文只交启用中的订阅 id,这里按刷新间隔稀释粉丝样本,再交资料缓存;间隔由 `stats/followers-sample-gap.ts` 的 `followersSampleGapMs` 算
    subscription-state-store.ts  资料缓存 <数据根>/runtime/subscription-state.json;拉来的与拓展报的资料共用 profile-cache.ts 落进来,给了哪格改哪格、头像存进图库后这里只放引用(资料缓存是图库的一家引用方,`listImageRefs()` 交名单);锐评卡的头像由 `images/profile-avatar.ts` 的 `readProfileAvatar` 读回
    profile-refresh.ts    ProfileRefresh —— 按 `profileRefreshCron` 经来源 `fetchProfile` 刷新启用中的订阅、记 <数据根>/stats/followers/<订阅 id>.jsonl,emit followers-refreshed;同来源串行、不同来源并行,新建订阅单条刷新,not_found 记 creator_not_found
    profile-cache.ts      拉来的与报来的资料共用的 writer —— 逐格合并、沿用并续期旧头像、250ms 合并发 subscription-profiles-changed
    generation-usage.ts   旧版本数据(代)的列表、两个大小、删除(能不能删在这里判)与开机收残骸;/api/system/generations
    storage-usage.ts      系统页「存储占用」:按类量大小、整类清空、手动图库清扫;/api/system/storage
    master-notifier.ts    pipeline-error 转 master 私聊(推送链路错误,按 `source` 节流 60 秒;3a-30 起**只听 pipeline-error**,不再听 `auth-lost`;问题表里的事归 `problems/` 的通知器,两家各有各的节流表)
    puppeteer.ts          puppeteer-core 适配器(卡片预览)
  problems/             问题表(3a-30):problem-table.ts(`createProblemTable`:各集成报上来的「主人该知道的事」,全在内存;同键只换文案、`since` 不动;上报入参与 `ProblemChange` 的 `writtenBy?` 记「这句话是哪个集成写的」(给人看的名字;不在 `Problem` 上);报的人自己清可补「已恢复」,宿主清 `clearReporter` / `clearSubscription` 不补;按报的人 250ms 尾沿合并后经 `onChanged` 发 `problems-changed`,表不碰总线;宿主的句子交取字函数、表在换语言或口吻时重跑、变化带 `reworded`)+ problem-notifier.ts(`createProblemNotifier`:听表的变化,`notify` 为真的问题私聊主人;交给 `notifyMaster` 的那一刻按当前语言与口吻补完整 —— 带 `writtenBy` 的加「<名字>报告：」/「主人，刚刚<名字>报告：」,宿主直写的整句原样;账上的 `text` / `sentText` / `givenUpText` 存的是集成交上来的原句,「不再说」的比较不受引子影响;带 `reworded` 的换说法先换基线,记成「不再说」的不重发、之后补的「已恢复」用新说法;按节流键(报的人 + code)对账:同键上一句问题私聊送到后 60 秒内不再发,同键每清掉一条后 5 秒沉淀内也不发;`notifyMaster` 回 ok 才算真私聊过;稍后可重试的失败按 10 秒 / 30 秒 / 60 秒 / 5 分钟 / 15 分钟再送五次(档位记在键上,结果不明的不重发);清掉时对真私聊过的发这条问题自带的恢复说法,「已恢复」不受窗口与沉淀管、不限流);`Problem` 类型住 `packages/internal/src/problem.ts`。表建在 `runtime/bootstrap.ts`(`AppRuntime.problems`),通知器在 `runtime/pipeline.ts` 里与 `MasterNotifier` 并排建,写口是来源上下文的 `reportProblem` / `resolveProblem`,读口是 `routes/problems.ts`
  util/keyed-coalescer.ts 按键合并、窗口到了尾沿发一次(`createKeyedCoalescer`):问题表的 `problems-changed`、拓展状态变化、拓展上报出入、拓展报的资料、拓展在播表五处共用一份(3a-30 抽的,窗口长度各自定)
  posts/                作品队列 post-queue.ts、装配 deliver-post.ts、过滤 post-filter.ts、取文 post-text.ts、出卡 post-card.ts、点评和记忆 post-comment.ts、消息组装 post-push.ts、订阅设置 post-settings.ts
  ai/                   女仆 AI 的服务端件:commentary.ts(常驻 AI 实例的 `createCommentary` 与三态热重载 `reloadCommentary`)、conversation-store.ts(会话落盘)、creator-stats.ts(统计读口)、read-only-tools.ts(核心与提供方只读工具的接线)、tool-label-texts.ts(标签字)、creator-reader-texts.ts(回给模型的字);tool-provider-registry.ts(`AiToolProviderRegistry`:来源只读工具的登记表,一个来源键一个主人,按来源登记先后摊平,名称由宿主加命名空间;来源在自己的 `start(ctx)` 里经 `ctx.registerAiToolProvider` 登,停下时随来源上下文自动撤)
  live/                 直播这一段的中立件(3a-40 从 `bilibili/live/` 搬来,B 站的直播间与拓展订阅的直播共用,不认 uid、不认房间数据):live-runtime.ts(`createLiveRuntime(options): LiveRuntime`:场次引擎、观众发言收集器、词云、总结请求器、`bindLivePush` 与互动入口的装配)、live-notify.ts(`pushLiveNotify`:出卡 → 分组 → 发送)、live-text.ts(直播文案的渲染 `renderLiveText`,特别弹幕、特别进场两句的渲染,以及下播总结的 `renderLiveSummary`)、special-viewers.ts(3b-15 从 B 站的直播会话抽来:`pushViewerChat` / `pushViewerEnter`,开关 → 名单按观众 id 判 → 套文案 → 交一句文字给绑到订阅上的发送)、interaction-gates.ts(醒目留言与会员的两条门槛函数)、superchat.ts(3b-17:`pushSuperchat`,过门槛 → 确定要出卡才取观众头像 → 出卡 → 出不了卡发兜底文字)、membership.ts(3b-18:`pushMembership`,过门槛 → 自定义文案 / 出卡 / 兜底三支)、live-interactions.ts(3b-22:四种中立互动按订阅过门槛,懒取头像 / 徽章后出卡)、live-types.ts(推送类型 `LivePushKind`、特性键、订阅上的直播卡样式与「特别用户」两块设置的形状、`PickLiveCover`)、live-settings.ts(一条订阅折好的直播设置 `LiveSettings`,由 `liveSettingsOf` 折出;断流接续等待分钟数与封面轮换 `rotateLiveCover`)、recap/(3b-19:下播后的回顾 —— 按订阅 id 记账的弹幕收集器、词云生成、AI 总结请求器与停用词,以及 recap-anchors.ts 的 `recapAnchors`:下播时取弹幕快照、按订阅额外的停用词再滤、词云与总结各起各的、各交一个附加项锚点)、直播场次与推送的一组:live-table.ts(`LiveTable`:在播表,首页「正在直播」)、live-polling.ts（启动核对、周期计时与查询取消）、live-session-state.ts（单场统计与快照）、live-sessions.ts（`LiveSessionEngine` 管分场、断流接续与结束，同步通知推送并向统计发布 `live-session-changed`）、live-push.ts（`bindLivePush` 决定推送时机）、live-card-delivery.ts（`createLiveCardDelivery` 取回顾快照，按订阅排队出卡和发送）、live-card-input.ts(`liveCardInputFromDetails`:把中立的直播详情翻成 `LiveCardInput`,开播时刻转 ISO、图只带图库引用)
  link-preview/         群里链接自动出卡片的中立门(3b-27 / 3b-28):link-previewer.ts(`createLinkPreviewer`,门,职责是通用的门:通用网址正则挑候选、按登记先后问解析器认不认、取前三个被认领的、两把冷却键、出卡回复)、extract-urls.ts(`extractUrls`,通用网址正则)、registry.ts(`LinkResolverRegistry`:解析器的登记表,一个来源键一个主人;来源在自己的 `start(ctx)` 里经 `ctx.registerLinkResolver` 登,停下时随来源上下文自动撤)、link-scope.ts(逐群答案:默认行加逐群例外对上入站帧里的群)、link-reply.ts(回到来源群的发送口,经 `sendToAddress`)。`LinkResolver` / `LinkPreview` 两个类型住 `packages/internal/src/link-preview.ts`;B 站的解析器在 `bilibili/link-resolver.ts`。说明见 commands.md 末尾「链接解析」
  i18n/                 服务端的字典 store(3b-09,ADR-0037):`index.ts` 导出 `i18n`(`@bilibili-notify/internal/i18n` 的 `createI18n` 建的单例)与 `t`(出字那一刻读当前语言与口吻);译文在 `locales/`(`<语言码>.json` 是平实版打底,`zh-CN.maid.json` 是女仆层,构建时静态内联进 bundle,不在运行时读盘)。指令回话的字(原 `runtime/command-texts.ts`)是第一批键;`bind-settings.ts` 的 `bindTextSettings` 把核心设置顶层的 `locale` / `voice` 接到这个 store(入口在配置读完后绑一次:当场推、`config-changed { scope: "globals" }` 再推;缺的格由核心 `textSettingsOf` 按规则补,默认不落盘);`locale-reader.ts` 的 `LocaleReader` 是当前语言的读口,`localeReaderOf` 把语言 store 接成它(只在语言真变时转,只换口吻不转),拓展装载器与 `ctx.i18n` 经它读语言;核心 `internal/src/i18n.ts` 是零依赖子路径,面板同样各建自己的 store;字典过 `withPackageDicts` 垫着 internal 的包字典(`@bilibili-notify/internal/texts`,各包与 contract 的话),`t` 也取得到包里的句子,`index.ts` 里 `bindPackageText(i18n.t)` 把取字口交给包(4-56)
  followers/store.ts    粉丝时序(<数据根>/stats/followers/<订阅 id>.jsonl):按订阅排队追加,满 8 天的由 stats/compaction.ts 那趟压缩成每小时末值与同值段,读口把段展开回点
  stats/                统计仓(<数据根>/stats/{posts,live,recording}/<订阅 id>.jsonl,行格式中立;recording 是「在记」按小时的账)+ 记录器与各来源适配(registry-source.ts 对所有在册来源记「在记」、忘登录丢了的在飞场次;live-source.ts 记直播;订阅被删时记录器自己清那份统计文件,不分来源)+ 粉丝样本间隔 `followers-sample-gap.ts` + 聚合 + 锐评(ADR-0020 / 0027);enabled.ts 是统计总开关 stats.enabled 的缓存读口;compaction.ts 那趟(开机一次、每 6 小时)压粉丝样本与账;0.x 的文件与老行由迁移器一次改好(migration/stats.ts、recording.ts、followers.ts)
  uptime/               运行记录(<数据根>/uptime/hours.jsonl:每个 UTC 整点小时 BN 跑了多少分钟;不算统计、不受统计总开关管);0.x 的由 migration/uptime.ts 从粉丝样本回填
  history/              HistoryStore(<dataDir>/history/<日期>.jsonl,一行 = 一次推送 × 一个目标,追加写补丁行读时并回;配图与头像快照存的是图库引用)+ retention(文字不删,重推原件按水位线清,图由图库按引用清扫;`listHistoryImageRefs` 是历史这一家的引用方名单)+ repush-store(重推原件,图也在图库)+ view(REST / WS 共用投影)
  logs/                 LogStore + retention + redact(凭据脱敏)+ sink
  skins/                皮肤库(<数据根>/skins/dashboard/<id>/skin.json + assets/)+ CSS 白名单 + 聊天里的 create_skin
  maid-skills/          女仆技能(<dataDir>/maid-skills/<name>/SKILL.md)+ 内置表 + 聊天里的 load_skill
  routes/               REST(ADR-0036:顶层是资源,只属于它的才下沉;文件名跟路径走):health / settings / subscriptions / targets(含 `:id/test`)/ connections(含 `:id/probe`)/ history / live / stats(+ stats-followers)/ cards(+ cards-skins)/ library(`/api/library/images`、`/fonts` 及各自 `:id`,素材上传 / 列举 / 回读 / 删前查引用)/ ai(+ ai-skills)/ dashboard-skins / system(+ system-logs / system-update / system-backup)/ session / ws(`/api/ws/ticket`,无条件挂在登录闸后面)/ sources(`GET /` 来源表:每个来源的描述符与 `has`,登记表与装载器那张表合起来,4-12;来源的登录口:`GET|POST|DELETE /:sourceKey/auth`,直接问来源登记表,3a-29 B 站半;`/api/auth` 已退役)/ adapters(`connectionAuth` 的三个扫码口,3a-29;`/api/qq` 已退役)/ problems(`GET /` 一次给全问题表,3a-30;面板仍不直接读,但 `GET` / `POST` / `PATCH /api/subscriptions` 回应里的每条订阅带关于它的 `problems`)/ commands
                        / ext(拓展清单与每个拓展的面板数据)
  ws/                   server(ws upgrade + 按连接 channel 过滤)+ channels + log-channel
  push/                 `target-dispatcher.ts`:TargetDispatcher 分发(PushTarget.id → 平台适配器)+ `registry.ts` 的**活注册表**(拓展注册的推送源往这里进,按分发键认领,占了就抛)+ `dispatch.ts`(按连接找适配器)+ `bound-push.ts`(`boundPostPush` / `boundLivePush`,把推送钉到一条订阅上)+ `connection-probe-engine.ts`(连接探测:每分钟并行探每条启用的连接、连续两次不通才算断、状态变了才写 `probeState`、断了好了记进问题表、手动「测试」也走它;`pipeline.ts` 只接线)。派发器同时记着每条连接的能力答案并管重探节奏(60 秒)
  platforms/            OneBot v11(HTTP / ws / ws-reverse)+ QQ 官方机器人 + Webhook(飞书 / 钉钉 / 企微 / 未指明,同一个 adapter 的四个方言分支)三个**直连** adapter;推送源契约在 internal/push-source.ts;平台描述与三份连接规则分别住本目录的 platform-descriptors.ts 与 *-settings.ts,中立连接外壳和目标 schema 留 internal/schema/targets.ts
  bilibili/             B 站的代码:settings.ts(B 站设置)+ context.ts(B 站的上下文 `BiliContext`:集成上下文加请求客户端与 cookie 罐的把手,`compose.ts` 在 `registerSources` 里调 `createBiliContext`,设置读法由传给它的 `settingsOf` 挑 `bilibili` 那一段;来源上下文建在它之上,`http` / `cookies` 仍只在这里)+ source.ts(B 站来源 `createBiliSource`:`start(ctx)` 经 `ctx.settings(schema)` 各读各的格(动态那格、登录检查那格)、挂名单回调与两个 `onChange`:动态那格读得懂才造并起动态轮询(读不懂就不造、报 `dynamic_settings_invalid`),登录检查那格读得懂就经登录系统 `setHealthCheckMs` 挂定时的登录检查(读不懂就停、报 `login_check_settings_invalid`);设置读不懂的那一两句记着取字函数,换语言时只重报、不重跑 `apply*`;`stop()` 同步停掉自己的活并交回 Promise,`dynamic()` 交回动态轮询句柄(动态停着时是 `undefined`);`health()` 交 `status` 里 B 站那一行的话(上次抓取 / 还没抓过 / 动态停着设置读不懂,文案在 `health-texts.ts`,3a-40);`start` 里还起 `BiliLiveRooms`,最后一步把分层上报器 `attach` 到来源上下文、`stop` 第一步先 `detach`)+ problem-layers.ts(3a-30,3b-51 去掉登录层:`ProblemLayers`,B 站报错按因果分层,问题表里同时只留最上面一层 —— 风控 `risk_controlled`(按「路」记:`dynamic`、`live:<uid>`)→ 各项请求失败(`dynamic_fetch_failed`、`live_monitor_stopped`、`live_room_restricted`);登录掉了(`expired` / `logged-out`)时这两层被压下,登录本身归宿主报;动态与直播共用一个,改在来源 `start` 里造、`stop` 里收,接上前开着的先记着、`attach` 时整份补报;语言变了 `locale.onChange` 把此刻该在表里的那一份再报一遍(与接上时的补报同一份,不复位 `muted`);方法都不往外抛)+ problem-texts.ts(3a-30,3b-51 起字进字典:`PROBLEM_TEXTS`,每条问题取哪句集中在这里,字在 `bilibili.problem.*`(平实句),每个条目带 `text` / `notify` / `recovery`)+ api/(Api / ApiClient / WBI)+ auth/(登录这一套,3a-29 B 站半从 `api/` 与顶层 `auth/` 搬来:`index.ts` 的 `createAuthSystem` 3b-47 起同步收现成的 `BiliContext`,交回 `{ api, auth, start, stop, healthCheckNow, setHealthCheckMs }`,其中 `auth` 就是 B 站来源挂在 `Source.auth` 上的 `SourceAuth`;来源造一次,`start` 第一步起、`stop` 最后停;`login-flow.ts` 的 `LoginFlow` 是状态机,内部状态是带类型的 `BiliLoginState`;`login-state.ts` 里 `authStateFromLoginState` 把它算成中立的 `AuthState`;登录系统**不再读 B 站设置**(3a-39):`LoginFlow` 以间隔 0 起步、不挂定时的登录检查,间隔由 B 站来源 `start` 读了设置后经 `setHealthCheckMs` 挂上或停下(`<= 0` 是停,之后扫码成功、恢复备份、登录恢复都挂不回来);账号头像由它抓进图库)+ dynamic/(DynamicPoller,只生产 / postFromDynamic,吃名单,登录边听 `watchLoginEdges`)+ live/(根上:翻译函数 membership-event / superchat-event / live-card-input;protocol/ 弹幕连接的协议层 client / codec / events / parser,说明在它的 README.md;session/ BiliLiveRooms / RoomSessionCoordinator(房号解析得到「没开通直播间」而这位 UP 开着直播推送时报问题码 `live_room_not_found`,3b-26)/ RoomSession,登录边听 `watchLoginEdges`;下播后的回顾 `recap/` 已在 3b-19 搬进核心的 `live/recap/`)+ 链接解析这一组(3b-27 / 3b-28):link-resolver.ts(`createBiliLinkResolver`:B 站的链接解析器,由来源 `start(ctx)` 经 `ctx.registerLinkResolver` 登记;认链接、查视频、封面在这里抓进图库、交一份作品与原生分享的中立描述)、video-links.ts(`extractVideoLinks`:视频链接的认法,「同一个视频」的判据 `videoLinkKey`)、video-card.ts(`videoToPost`:视频信息翻成作品)、link-resolver-texts.ts(解析器失败结果的文案)+ AI 工具这一组(3b-34):ai-tools.ts(`createBiliAiToolProvider`:两把只读工具,在 B 站来源 `start(ctx)` 里经 `ctx.registerAiToolProvider` 登记;本名 `get_up_totals` / `get_up_videos`,参数都收 `creator`,来源键或外部 id 不合格式回 `invalid`,失败码走 B 站的翻译表)、ai-tool-texts.ts(回给模型的话,进写死中文白名单;标签进 `bilibili.aiTools.*`)
  integration-store/    集成的 state / secrets 存储宿主本体(`createIntegrationStore`,在 `runtime/bootstrap.ts` 建、挂在 `AppRuntime.integrationStore`,构造期不碰盘):key-value-store(内存里的一袋键值 + 校验:保留前缀、限额、值得是 JSON、`batch` 先验后写)、files(`state.json` / `secrets.enc` 的读写与路径,读盘三态)、store(按集成键开 / 关 / 删、备份的 `exportSecrets` / `restoreSecrets`、写道与关停的 `flush` 段关门)。每个集成拿到的把手有集成一面与宿主一面(宿主一面只许 `http.` 开头的键)。`IntegrationContext` 的 `state` / `secrets` 引用它
  integrations/         集成宿主(内置集成与拓展共用):http(`createIntegrationHttp`:替集成造请求客户端、cookie 罐与浏览器身份,罐子自动存、闸、`commit`;B 站是第一个调用方)、registry(通用登记表 Registry,按键认领、只撤自己那行;`entries()` 按认领先后列,3a-28 补)、stop-quietly(`stopQuietly`:调 `stop()` 并交回永不拒的 Promise;适配器登记表不等待,来源登记表会等它落定)、settings-reader(3a-39:`createSettingsReader`,给一个集成造「读自己设置」的把手 `SettingsReader`:`get()` 每次现读现判、回 `Result`、永不抛;`onChange` 只在这一份真变了、或读得懂与读不懂之间翻了才叫,去重游标只有一个、住在把手里;3b-41 起挂在集成上下文上:`createIntegrationSettings` 由读口与通知口造出 `ctx.settings(schema)`,收摊时一起摘;读口与通知口是 `settingsReaderOptionsOf(configStore)(集成键)` 给的,入口造一次、递给 B 站的上下文与内置适配器各自挑自己的键,`runtime/pipeline.ts` 不再接设置;来源与适配器的上下文只转发)、context(集成上下文的工厂 createIntegrationContext:日志、停止信号、收尾钩子、读自己设置的 `settings`(实现由造上下文的人经 `settings` 选项交进来,一个集成一份,拓展交自己的),外加宿主握着的名册与收尾;类型 IntegrationContext 住 packages/internal;拓展上下文与内置平台适配器的上下文都建在它上面)
  extensions/           拓展宿主:discover(扫多根)/ loader(按开关装载 + 失败记账,语言真变时替在跑的拓展喊 `onStatusChanged`)/ context(窄面 ctx,组装 `ctx.i18n`)/ extension-source(把 `SourceDef` 包成核心 `Source`,收并翻译外来上报)/ locales(读包里 `locales/`、按当前语言盖清单、`runtimeDictOf`)/ mount(`/ext/:id/*` 活路由表)/ upgrade(WS upgrade 分发)
```

#### 开机

开机分两段(ADR-0022 决策 2 与它下面的 🔗),桌面壳 30 秒等的只是健康检查:

1. **先 listen**:读启动配置、选代(只读盘;新装的空代当场开)、开机清扫(只扫 `versions/` 与要用的那一代,第 0 代与旧代是备份不碰)、建运行时(**构造期不碰盘** —— 要开新代时数据根还是一条没改名的路径,构造里一写就撞)、挂日志钩子(从这一刻起进归档与 WS 的环形缓冲)、鉴权策略、会话签名(要迁的话,密钥从第 0 代只读地取),然后 listen。这时由 `createStartupApp` 应答:健康检查(短版四格)照答,`/api/health/details` 回开机阶段与迁移进度;别的 `/api/*` 与拓展挂载点回 503 `unavailable`。它和完整的 app 同出 `createAppShell`,鉴权闸是同一套(`__tests__/boot-listen-first-e2e.test.ts` 钉着)。HTTP 排空紧跟着 listen 登记。
2. **再读数据、起推送链路**:要开新代的话先迁(`migration/zero-generation.ts`,详情口带结构化进度、503 那句话照旧带进度),再统计采集 `start()`、配置、鉴权子系统、推送链路、拓展……建完完整的 app,请求切过去,再挂拓展的 upgrade 分发与 WS。`__tests__/boot-generations-e2e.test.ts` 钉着:迁完之前那一代不存在、第 0 代一个字节不变、迁移期间登录的 cookie 迁完照样有效。

`startServer` 等第 2 段做完才返回。第 2 段抛错就关掉 HTTP 再抛:冻住的 boot.mjs 会在同一进程里起预装的那一版,端口必须已经放掉。往开机里加一步时先想清楚放哪一段:碰数据、会慢、要联网的放第 2 段;和数据无关、又得在 listen 之前定下来的(比如鉴权)才放第 1 段。

#### 关停

`close()` 只给预算(默认 8 秒,每个宿主的硬杀时限都比它长,`scripts/__tests__/shutdown-budget.test.mjs` 钉着)。收尾全靠各部件装配时往 serviceCtx 登记的钩子,按 `DisposePhase` 分段跑,同一段里后登记的先跑;一个钩子抛错只记一条,不连累后面的。

| 段 | 放什么 |
| --- | --- |
| `stop` | 生产者:来源、拓展、推送链路、平台连接、定时任务、鉴权。`serviceCtx.signal` 在这段之前就中止,挂着的 ctx 定时器也清掉 |
| `drain` | HTTP 排空,最多占预算的 30%,到点强断剩下的连接(含不回关闭帧的 WS);B 站请求客户端的连接池也在这段收(`createBiliContext` 登记:`client.dispose()` 会让在途请求失败,所以不放进 B 站上下文自己的收尾,那个收尾整个在 `stop` 段跑);内置适配器与拓展的池子不在这一段,随各自上下文的收摊收(`openIntegration` 把 `http.dispose()` 挂在 `onDispose` 上) |
| (段间) | 等 `track()` 登记的后台活落定 |
| `flush` | 统计补下播帧;各写道(含集成存储宿主 `integrationStore.close()`)落盘并关门,关门后再交进来的写一律 `queue_closed` 拒绝、不碰盘 |
| `dispose` | 其余:浏览器;日志归档排最后,关停期打的日志都赶得上它 |

- 新加一个存盘的仓:写道用 internal 的 `createSerialQueue`,给仓一个 `close()`,在创建它的地方登记进 `flush` 段。它若往别的仓写,它的等待要登记在下游的 close **之后**(同段后登记的先跑),资料处理链与图库 / 资料缓存仓就是这样排的,有接线测试钉着。
- 发出去不管的写入不许裸 `void`:交给 `serviceCtx.track(...)`,交进去的 promise 要把那笔写包在里面、失败自己接住;长跑的(重试退避、下载)接 `serviceCtx.signal` 叫停,别指望预算硬等。
- 守卫 8(`__tests__/data-dir-still-after-close-e2e.test.ts`):关停返回以后数据目录不再变化。它把关停开始时还在路上的写入垫慢,没被等到的写一定落在关停之后;加了新的晚到写入,就在它的场景里补一步。

#### 日志等级

**一行日志是谁的代码打的,就跟谁那一格**(3a-40,主人 10-11 定:一个集成当成一个整体)。等级住设置里的 `logging.level`(总等级)与 `logging.levels`(按键覆盖,开放字符串键):键是核心的三格 `core` / `image` / `ai`,或集成键 —— B 站的 `bilibili`、三个内置适配器各自的适配器键(`onebot` / `qq-official` / `webhook`)、每个拓展的 id;没写的键跟总等级;写了没有对应集成的键不报错、留在盘上、不起作用,那个集成出现时生效。`image`、`ai` 与 `core` 一样是拓展不许用的 id(`RESERVED_EXTENSION_IDS`),免得拓展与核心共用一格。

- **机制**:`createNodeServiceContext` 有一个基础日志器(跟 `core` 那一格),每对(标签, 键)另开一个 pino 实例:`forSubsystem(标签, 键)`,同一对交回同一个。**标签**是日志行的 `name` 字段(日志页「来源」筛选项的出处),**键**只管等级,所以两个同名标签跟不同键是正常用法(`live` 既有跟 `core` 的、也有跟 `bilibili` 的)。等级表只有 `bindLogLevels`(`runtime/log-levels.ts`)一处推、`applyLogLevels` 一处收;全仓没有第二处据 `logging.levels` 定等级的服务端代码。入口在配置读完之后立刻绑,所以登录系统与推送链路装配起步时日志器已经是设置里那一格;热更不重启。表里没有的键、`toString` 这类原型上有的名字一律跟总等级。拓展热装时子上下文按记下的等级表起步,停了再起拿回同一个实例,它停着时改它那一格,再起来已是新值。
- **谁用哪一对**:核心其余一切用基础日志器(`core` / `core`);作品队列、作品装配与拓展作品的接入 `posts` / `core`;替拓展跑的直播场次与推送 `live` / `core`;AI `ai` / `ai`、出图 `image` / `image`;B 站直播监听 `live` / `bilibili`(`compose.ts` 给 B 站来源的 `liveContext`;3b 直播完全并进来源时随之走);B 站来源与动态轮询(来源上下文的 `ctx.logger`)`dynamic` / `bilibili`,由 `compose.ts` 造好随登记项递进去;B 站登录系统、接口客户端与登录流程 `bilibili` / `bilibili`,用来源递进去的 `serviceCtx`;B 站集成上下文由 `compose.ts` 的 `createBiliContext` 开;B 站分层上报器 `bilibili` / `bilibili`,在来源 `start` 里用同一个 `serviceCtx` 开;舰长图标 `bilibili` / `bilibili`(`compose.ts`);三个内置适配器与它们的集成上下文,标签与键都是适配器键(`compose.ts` 的 `loggerOf`);每个拓展,标签与键都是它的 id(入口把 `loggerOf` 递给装载器);宿主在集成的「上下文」层替它写的日志(来源上下文、拓展上下文、集成上下文、来源登记表那几行)跟那个集成那一格;装载器自己的行(`[ext] <id> …`)是核心的代码,跟 `core`。
- **面板**（4-34）:系统页运行区按核心三格、来源/适配器描述与已安装拓展列日志归属；拓展按id去重，停用/失败照列，未知已保存键保留并标记。名单读取失败提示不完整并可重试；改档沿用系统草稿保存/放弃。拓展详情自己的日志行直接保存到宿主设置，PATCH只含 `core.logging.levels.<id>`；成功后采纳服务端快照，保存失败保留原等级，读取失败不显示假继承。“跟随全局”发显式 `null` 清除覆盖；后端继续由既有 `bindLogLevels` 热应用，无新读写口。

### `apps/web`

```
src/
  pages/        Overview / Subscriptions / Targets / History / Rules / Cards / Ai / System / Logs
  components/   共享原子组件 + 图标
  hooks/        useAuthChannel / use-source-auth(登录态的唯一读口:`["source-auth", 来源键]` 查询缓存,读的地方各自点名要哪个来源;`store/auth.ts` 已删)/ usePushEventsChannel / useAlertChannel / useLogChannel / useStateChannel / ...
  services/     HTTP client(api.ts)+ 类型化封装(dashboard.ts,wire 类型 re-export 自 @bilibili-notify/contract)
  i18n/         面板的字典 store(3b-09,ADR-0037):`i18n`(`@bilibili-notify/internal/i18n` 的 `createI18n` 建的单例,不包 zustand)与 `useT()`(`useSyncExternalStore` 订它,切语言或口吻后已画出来的组件自己重画);初值读浏览器(`preference.ts`:`bn.locale` / `bn.voice`,没记过语言按 `navigator.languages` 猜,`guessLocale`),登录后 `use-text-settings.ts` 的 `useTextSettings`(挂在 `AuthedApp`)订 `["settings"]`,把设置里的 `locale` / `voice` 接进 store 并记回浏览器,设置缺语言时把登录页在用的那个 PATCH 进去(只写一次);译文在 `locales/`,简中平实层从 3b-43 起有第一批键(拓展详情页那块译文问题的标题、装包后跳过的语言文件那句),简中女仆层随第4期收字，其余语言与相应女仆层第5期补齐;面板的字随第 4 期重画才收,第 5 期才翻译;字典同服务端一样垫着包字典、把取字口交给包(4-56),组件用 `useT()` 也取得到包里的句子
  store/        zustand 管瞬态 UI 状态;tanstack-query 缓存管服务端状态
  types/domain.ts  域类型门面:类型 `import type` 自 internal/contract(编译期擦除),值级常量走
                   各领域的零依赖子路径(`/identity`、`/features` 等,不含 zod,bundle 零增量);
                   本地只剩 UI 文案 / 工厂函数。手维护镜像与 conformance 护栏测试已随之退役。
```

页面级状态归 tanstack-query;WS push 帧经 `setQueryData` 打补丁,实时更新无需额外 HTTP 往返。

4-47：`core.stats.enabled` 的面板编辑入口只保留在数据统计页，系统页运行区不再重复提供开关。统计页先读设置缓存，只在确认开启后挂载原统计内容；开启/关闭时都保留复用 `HeroStrip` + `Picker` 的页头总开关卡，关闭时只留该卡与说明；读取失败显示未知/重试。页头启用/停用仅PATCH统计块，成功后采纳服务端设置快照；失败保留原选中态与内容。页面关闭不清统计数据，服务端记录闸与资料刷新行为见ADR-0027决策9、16。

4-48：系统外观区的语言/口吻/时区沿用共用设置草稿。`locale`候选取共享LOCALES；`useTextOptions`订阅当前语言和女仆层语言名单，只交元数据，页面不得直取DICTS。无女仆层时收起口吻但保留存值，跟随默认由共享DEFAULT_VOICE显示、恢复默认发null。保存成功由既有useTextSettings更新面板字典与浏览器偏好，草稿或保存失败不改应用状态。时区由原IANA规则校验，卡片与服务端墙钟用核心timezone；浏览器统计图表的本地切天口径不变。

4-49：系统账号区的面板凭据入口只在已加载、要求登录且已登录的非桌面会话显示；通过既有`PUT /api/session/credentials`独立保存，不走设置草稿或查询mutation缓存。有设置草稿时禁开、提交前复核；当前密码/新账号/新密码/确认只在弹窗本地持有。提交中禁用输入和关闭，失败显示原因且不误登出；成功清字段并`markLoggedOut`，由既有AuthGate要求重新登录。`/api/session*`的401不触发全局过期登出。种子凭据日志现指向系统页，后端原子落盘与会话轮换沿4-07。

卡片预览的数据准备集中在 `apps/server/src/card-skins/preview-data.ts`。设置页和测试推送共用 `prepareCardPreview`。选中订阅后，作品和直播优先从对应来源取真实内容。来源未提供预览能力时直接使用示例，取数失败时回退到示例并附上 `sampleReason`。编辑器与最终截图共用 `skinPreviewInput` 和 `renderSkinPreviewHtml`，按同一份草稿和场景渲染。

指定来源时只读取该来源的登录资料。未指定来源和订阅时，设置页的作品和直播样卡默认取首个来源，醒目留言和会员按顶栏顺序取首个登录入口，编辑器保留场景中的示例人物。设置页和编辑器共用 `packages/image/src/preview/sample-cards.ts` 生成作品和直播样卡，新增示例字段时只需修改对应卡种的生成函数。占位图放在 `sample-images.ts`，预览文案按请求从包字典读取。

4-57：醒目留言的卡片示例直接构造中立出卡输入，不调用来源翻译器。预览/测试推送的content可独立带amount（正整数CNY）、rank（1–6整数）、durationSec（非负整数，0隐藏），缺省分别30/1/60；金额不决定另两格。示例表单复用Picker/TNum，真实来源的档位和时长仍由来源提供。卡片路由的集成import与uid历史欠账已清零。

4-53a：卡片/皮肤编辑器的本地文案走面板字典；CSS属性/单位/候选与颜色组在读label时取当前字典，旋钮类型选项在调用时构造，渲染组件用useT订阅。切文字不改写CSS或未提交草稿。AI重试提示与皮肤成功反馈只存状态/参数，显示时再翻译；数量句用count/#other，代码示例作为插值值保留原样。

## 拓展(`extensions/`)

一个拓展有一个工程目录、一份 `extension.json` 清单和一个导出 `activate(ctx)` 的入口。主仓维护[桥接](../../extensions/bridge/README.md)、[抖音](../../extensions/douyin/README.md)、[虎牙](../../extensions/huya/README.md)、[微博](../../extensions/weibo/README.md)和[开发假源](../../extensions/fake-source/README.md)。[拓展定案](../adr/0012-extensions.md) · [桥接协议](../../extensions/bridge/PROTOCOL.md)

- **一切副作用都从 `ctx` 过** —— 定时器、HTTP 挂载点、WS upgrade、推送源、入站、面板数据。
  裸 `setInterval`、裸挂端点是禁止的:那是「停用得干净」的唯一承重条件。
- **一扇门**:拓展只从 `@bilibili-notify/extension` 拿 BN 的东西(见 CLAUDE.md 硬约束),
  反方向核心也不 import 拓展。两条都有可执行守卫。门另有一个构建子路径 `/build`,只给拓展根上的
  `vite.config.ts` 用(`src/` 里 import 它判红)。
- **清单里的设置项由规则导出**(4-11):拓展写 zod 一份,给人看的那几格挂 `.meta()`,入口导出
  `settingsSchema` / `connectionSettingsSchema`;构建插件 `extensionPackageFiles` 照规则写进 `dist/extension.json`,
  并拷 `locales/`。源码根的 `extension.json` 不写设置项,读设置项的测试读 `dist/` 那份。导出(`settingsFieldsFromSchema`)
  与加载时的对表(`assertConfigFieldsMatchSchema`)都住 `packages/internal/src/schema/`,内置集成的设置项也调同一个导出。
- **装载根**位于当前数据代的 `<dataDir>/generations/<序号>/extensions/`。生产从市场、ZIP 或手放目录安装，使用固定入口 `index.mjs`。已安装和已挂载的拓展共享这个目录，每个 ID 只能占一个位置。
- **源码联调**使用拓展页的「挂载开发拓展」，把源码工程链接到同一装载根，由开发宿主加载 `src/index.ts` 和可选的 `src/devtools/index.ts`。保存时可重载；下次启动会恢复仍指向原工程的挂载。[开发者工具](./devtools.md#仓外拓展联调)
- **开箱即有 ≠ 默认开着**:`globals.extensions.<id>.enabled` 缺失就是关着。关着的拓展
  **一行代码都不 import**,但列得出来。
- **两个 URL 前缀,分开它们的是鉴权域**:`/ext/<id>/*`(拓展自己的 HTTP 与 WS,**刻意在
  dashboard 鉴权之外** —— 对家手里只有 URL、没有会话)与 `/api/ext`(清单(含 descriptor 与
  config 字段表)、`/api/ext/<id>/status` 面板数据、(新建连接供挑的候选不在这里:在 `/api/adapters/<adapterKey>/candidates`,内置与拓展同一个口)、
  `POST /api/ext/<id>/swap` 只重载这个拓展,吃 dashboard 会话鉴权;`/api/ext/marketplace` 拓展市场的索引与从市场装,见 `extension-marketplace.md`)。代码与配置面一律写全称(`globals.extensions` / `loadExtensions`)。
- **推送源的分发键由宿主按拓展 id 填**,拓展自报的那份会被覆盖 —— 否则一个拓展声明
  `"onebot"` 就能把内置连接的推送整个截走。描述(`PlatformAdapter.descriptor()`)也由宿主照清单
  `contributes.push` 填、每次读按当前语言盖好译文;全部适配器(内置三个 + 拓展,停着的也在)的描述列在
  `GET /api/adapters`。4-29 起交 `{ key, descriptor, has }`，扫码 / 列地址入口由 `has` 决定；
  内置连接字段由设置规则导出（条件字段、记录表、分支草稿、候选提示），拓展仍只开放原标量字段。
  `ExtensionEntryView.push` 已删，面板连接徽章读描述与已保存快照。新建统一读候选，列候选时宿主按
  `adapterKey + platform` 刷新既有快照，不改设置、不触发重连。平台闭集与三份规则仍留 4-30 搬出。
- **生产打包**将 `dist/` 的 `extension.json`、自包含 `index.mjs` 和可选的说明、更新日志及译文收入 ZIP。运行依赖内联到入口。官方包和第三方包沿同一安装校验。[拓展市场](./extension-marketplace.md)
- **换代码走显式「重载」**:收摊 → 换一个按指纹定的 URL 重新 `import` → 重新 `activate`。
  ESM 的模块缓存删不掉,但**URL 不一样就是一份新模块**;代价是旧模块回收不掉(每重载一次漏
  一份)。开发版的 devtools 随时能按(代码没变 URL 也不变,不白漏);生产上**只在有新版等着
  换上时**给(`swap()`,见下一条),与「重启 BN」并排由主人选(ADR-0012 决策 47)。**刻意不挂在
  开关上** —— 拨开关保持生产语义,否则「拓展模块顶层存了状态」这种 bug 只会在真机上露面。
- **拨开关即热装卸**:`globals.extensions` 一动,装载器 `sync()` 一遍 —— 关掉当场收回它
  注册的一切(定时器 / 挂载点 / upgrade / 推送源,连着的会话跟着断),打开就地 `activate`。
  判据是**开关变没变**,不是「现在跑没跑」:按后者写的话,一个加载失败的拓展会在每次保存
  全局设置时重试一次,几下就把失败记账烧到自动停用。
- **装 / 卸也是热的**:`rescan()` 再扫一遍装载目录 —— 新出现的按开关装上,消失的当场收摊。
  装载器**按入口文件的指纹认代码**(ADR-0012 决策 47):这个进程见过的那一份复用原 URL,
  从没 import 过这个 id 的走文件本身,**见过别的、没见过这一份**(删了再装、覆盖安装)就不跑,
  那一行标上 `staged`(「新版等着换上」)。**跑着的代码不偷偷换**:重扫时旧的照跑、标上等着换。
  触发它的是**显式的动作**,不是 `sync()` —— 扫盘不该挂在「每次保存全局设置」那条高频路径上。
  今天按它的只有 devtools 的装 / 卸,以及**拓展页那个上传口**(`POST /api/ext/install`:白名单
  拆包 → staging 落盘 → `rescan()`)与市场装。装完的回话照重扫之后那一行说 `staged`;有新版
  等着换上时,装完那句话与详情页头卡**并排给两个出口**:「重启 BN」(拉不起自己的机器上换成
  为什么)与「只重载这个拓展」(`swap()`,别的不断,代价写在按钮旁边)。面板上没有常驻的重启
  入口,没有新代码时也不给只重载。主人手放进去的包仍要重启。

## 女仆技能(Agent Skill)

**只在独立端 dashboard 的聊天里存在**,群聊那条路拿不到 —— 群里没有权限门,而技能正文是「从网上抄一份贴进来」的提示词注入面。

一条技能 = 一份 `SKILL.md`(YAML frontmatter + Markdown 正文),住在
`<dataDir>/maid-skills/<name>/`。**单文件、不带附件、不跑脚本**:这台 server 攥着
B站 cookie、推送目标与 AI key,给它开脚本口子等于给面板开 RCE。

- **名字 = 目录名 = 斜杠命令**,kebab-case ASCII。白名单里没有 `.` `/` `\`,`..` 在
  构造上就拼不出来 —— 这条是安全闸,不是口味(皮肤库那次审计的教训)。
- **盘是权威。** 主人可以手放一份进去,`GET /api/ai/skills` 每次现读;读不进来的
  经 `problems` 显示给他看,不静默消失。
- **内置那几条写在 `maid-skills/builtin.ts`**,只读、跟版本走,只写核心中立工具,
  `description` / 正文里的叫法由技能读口按全局叫法渲染,同名一律拒,提供方技能名同样占名。
  `builtin.test.ts` / `reader.test.ts` 钉住它们声明与提到的工具名真的存在。
- **提供方可以带技能**:提供方交本名,宿主按来源键加 `<技能命名空间>-<本名>` 前缀;
  B 站版周报是 `/bilibili-weekly-report`。
- **两条触发路**:模型读目录自选(`load_skill`,经 AiTool 注入,**绝不进
  `TOOL_DEFINITIONS`**),或主人打斜杠(请求带 `skill`,服务端取正文追加进 system
  并当场收窄工具面)。两条路都在消息流里留一枚 `load_skill` 痕迹胶囊。列表路由、
  `load_skill` 目录与斜杠点名都读 `maid-skills/reader.ts` 的读口;缺工具的内置 /
  提供方技能不列、点名拿不到,主人技能照列、照交集收窄、只记一条 warn。
- **内置技能旧斜杠名是别名**(`aliases`,经 视图 下发);面板按正名优先认。
- **`allowed-tools` 只减不加。** 收窄是对现有工具表做交集(`narrowTools`),写一个
  不存在的名字长不出工具来 —— 用户可写的数据永远不能扩大能力面。收窄只活一次请求。
- **正文追加在人格之后**,不顶掉它:主人要的是「按这套步骤做事」,不是换个女仆。

### 聊天里的工具与痕迹(3b-32 起)

- **工具类型叫 `AiTool`**(`packages/internal/src/ai-tool.ts`;`@bilibili-notify/ai` 照旧再导出):`definition`、必填的 `label`(给人看的名字)、可选的 `labelArg`(小条上补哪一格入参:`keys` 是候选参数名、按顺序取第一个有值的,`format` 把那一格的值翻成给人看的样子,如卡种 `live` → 「直播卡」)、`execute`。`execute` 与核心自带那几把的 `executeTool` 都**按结果形状返回**(`Result`):预期内的失败(参数不对、接口回错、未知工具)是失败结果带一句话,不再是一句夹在正文里的字符串。生成器把这句话原样喂回给模型,痕迹里记成失败;`execute` 抛出来的只剩 bug,记一条错误日志,话照旧喂回模型。
- **标签的字**集中放:核心自带工具(含联网搜索、看图)在 `packages/ai/src/tool-label-texts.ts`(`coreToolLabelOf` 取,小条上补的入参 = 文案表里单独写的格接上工具定义里 `required` 的格),服务端注入的几把(读技能、做皮肤、卡片工坊)在 `apps/server/src/ai/tool-label-texts.ts`;认不出的工具(模型编的名字)不带标签。
- **痕迹事件**(生成器的 `onToolEvent`):开始事件带 `label` 与 `argText`(完整文字,截短是界面的事);结束事件带 `ok`,失败时带 `message`(与喂回模型的是同一句);慢工具中途的进度事件不落盘。`label`、`argText`、`message` 都随消息落盘(`ai/conversation-store.ts` 的 `StoredToolTrace`,存下来的字不跟着以后改名),也都经聊天 SSE 的 `tool` 事件过线;主人打斜杠点名技能时服务端手工补的那枚 `load_skill` 痕迹同样带 `label` 与 `argText`。
- **`GET /api/ai/skills`** 在 `tools` 之外多一格 `toolLabels`(工具名 → 标签,`routes/ai-skills.ts`)。技能编辑器的勾选框今天还显示工具名,没用上这一格。
- **面板没有按工具名查的表**:聊天里那一行小条只读痕迹自带的 `label` / `argText`(`apps/web/src/components/ai-chat/tools.ts` 的 `describeTool` 只管拼成「标签「入参」」与截短),没带标签就显示工具原名。失败的 `message` 面板接住了、还没显示。

🔗现状（4-55，2026-10-31）：集成共同时区能力由integrations/timezone-reader.ts的timezoneReaderOf接核心设置读源，createIntegrationContext统一隔离回调异常并管理时区通知；index造同一读源给内置装配与拓展loader。SourceContext白名单跟踪来源订阅，PlatformAdapterContext经适配器登记表按次跟踪，不能只依赖父集成收尾。进程内对拍新增P54，现54条走通/2条不开；拓展对拍新增IntegrationContext第七表14成员，共63行（driven39、elsewhere15、closed8、hostFilled1），activate另有运行时成员穷举。契约为全新1/0，历史设计文字所述v3不代表当前大档号。

🔗现状（4-27，2026-11-01，代码交接待验）：订阅清单新增 featureHints，SubscriptionCell 为12成员；七表共64行（driven39、elsewhere16、closed8、hostFilled1）。新增行指向 sources-list-route 的完整描述符 HTTP 断言；进程内 P50 另核假源 hint 字面量。N09 面板部分由 UpDialog.extension、Rules.extension-subs 与 section-scope 组件测试覆盖，不记作进程内对拍，进程内仍54走通 / 2不开。契约仍全新1/0。

🔗2026-11-14 SDK改进：来源资料增加独立displayId、描述符增加displayIdNoun，契约为1/2，见ADR-0050。SubscriptionCell现13成员，七表共65行（driven39、elsewhere18、closed7、hostFilled1）；新增叫法行由sources-list-route的完整描述符断言覆盖，进程内P50也验证透传。既有身份、复制与关联保持externalId。

🔗2026-11-16 播放量趋势（ADR-0052）：核心Source新增可选fetchVideoViews，现11成员；SDK暂不开放该能力，七表共66行（driven39、elsewhere18、closed8、hostFilled1）。进程内新增P55，经订阅设置开启、来源读数、统计曲线与清理接口验证，P01–P55共55行全部实际驱动。

🔗2026-11-17 推送目标状态（ADR-0054）：PlatformAdapter 新增宿主专用 fetchDestinationStatus，现14成员；SDK类型与运行时同时排除。七表共67行（driven39、elsewhere18、closed9、hostFilled1）；不开入口由对拍与 context-grants 验证。机器人能力展示的五个可选字段缺项保持未知，群内身份和今日使用记录经独立只读请求获取。

🔗现状（4-27，2026-11-01）：待验记录保留为历史。统筹独审及Chrome整轮11组通过，长hint首轮390截断由 `c185aa777` 修复后重跑；来源提示两处覆盖、刷新、默认和能力 / 运行态为真页操作。规则浏览器仅全局页冒烟，按来源节显隐仍由组件自动测试负责；N09不转成进程内渲染，成员表仍64行、进程内54走通 / 2不开。最终仅片级门禁，整期结束另跑全量，HTTP fixture不证明落盘或真实拓展装载；证据与清理见 phase-4-plan 的4-27完成记录。

## 自家下拉与 UI 文案（4-25，2026-11-01）

`packages/ui/src/form-controls.tsx` 的 TSelect 保留既有 props,组合 PopoverShell/MenuItem。PopoverShell 的 anchorRef 模式将菜单 portal 到 body、fixed 跟随锚点并限高避让;useDismiss.insideRefs 统一内部判定。菜单 option 不抢鼠标焦点,触屏滚动/拖动/cancel 不误选;Tab、外点、窗口失焦不抢回焦点,首次 Esc 停在本层。HourSelect 与 Logs/SkinEditor/RoastPushBox 三处原生 select 均走它,业务筛选、排序、默认、payload 保持原义。

UiTextProvider/UiText 从 UI 包根导出,useUiText 仅内部使用,默认 packageText;AuthedApp 在渲染交 useT 结果,设置语言/口吻变更会带动真实 DOM 重画。新键属 internal 的 ui.* 和 web 既有字典,两份简中层在使用时读取,不新增 store 或 bind 协议。

`scripts/__tests__/native-select.test.mjs` 不带白名单,扫 web/ui 的 JSX select 与可识别的真实 React createElement,导入别名/遮蔽有正反例;动态标签、变量转交工厂/跨文件包装需人工审查。`i18n-call-sites.test.mjs` 只认真实 UI 具名 Provider 的 t 注入、本地 useT 结果,以及明确 texts 入口里真实 Provider/hook 共用的 React const context 默认函数;不放行任意 context/工厂/传值。真实 useUiText 导入(含别名)消费者检查 ui.* 键、占位参数及取字时机,遮蔽仍红,ALLOWLIST 仍空。


🔗现状（4-53b，2026-11-03）：面板剩余84文件931处原中文已收字，写死中文余格1802均在服务端/包/contract；web开发面板仍按原规则排除。配置文字元数据在访问时取字，渲染组件订阅当前语言/口吻；Stats的列/雷达与稀疏日期标签不缓存译文，导航状态与统计选中项不会因切换语言重置。备份回执与客户端校验保留结构化状态，服务端原文/用户草稿保持原值。原B站账号/导览文字的精确plain键保留至4-40/41；并不表示这些功能已中立化。4-38继续暂缓，390px既有顶栏挤压仍归4-58。


🔗现状（4-53d，2026-11-03）：出图包中文经包字典，示例和缺封面SVG按当前语言生成并转义，来源内容原样。八段日志诊断按主人批准精确登记（路径、声明、原文、最近语句、恰好一处），不整文件放行。icons七处仍归4-53e。写死中文1711、叫法81、替身25，迁移53/备份23。


🔗4-54出期（2026-11-06）：守卫21b的PARITY_ROWS为P01–P54，54条全部在进程内真实驱动，成员引用只能指向P行。N01/N05/N15分别由P52/P51/P53覆盖；N09服务端描述符在P50，规则显隐/提示与N14四页面在PANEL_COVERAGE逐项登记已启用的面板测试，由面板测试本身验证，不冒称进程内渲染。不存在仍等第4期的未拍项；历史54走通/2不开等数字保留作当时记录。B站替身、守卫11、uid、核心/面板.platform、推送词及import边界余格均0，写死中文放行名单外0，中文叫法70照原计划归第5期。迁移53/备份23不变。

🔗2026-11-17 能力测试（ADR-0055）：PlatformAdapter 新增可选 createTestPayload，现15成员；SDK同步开放，宿主统一发送。七表共68行（driven39、elsewhere19、closed9、hostFilled1），新增成员由 context-grants 的 class 登记用例验证绑定与透传。接收测试会话由宿主管理，复用原入站入口，不建立额外事件通道。

2026-12-27，拓展契约 1/15 新增 `supportsLiveAccessCheck`。订阅清单（SubscriptionCell）有 16 个字段。七张表共 73 行，其中 40 行在契约测试直接验证，22 行引用其他测试，10 行不对拓展开放，1 行由宿主填写。抖音拓展整包测试验证能力传到来源列表，进程内 P50 验证内置来源的声明。
