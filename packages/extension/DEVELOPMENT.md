# 拓展作者指南

本指南随SDK的npm包分发，安装后可直接读取，不需要访问BN主仓。公开类型的完整字段和注释在`index.d.mts`，构建辅助在`build.d.mts`。

## 版本与工程

宿主契约为 `apiVersion: 1`。按拓展使用的能力声明最低 `apiRevision`，省略时按 0 处理。SDK 的 npm 版本、拓展清单的 `version` 和宿主契约分别管理。

| 修订号 | 新增能力 |
| --- | --- |
| 1 | 群聊作品链接解析、来源扫码登录 |
| 2 | 创作者展示账号 |
| 3 | 作品收藏数 |
| 4 | 适配器单次发送测试 `options.singleAttempt`、纯文本群接收测试码 `groupTestReply: "token"` |
| 5 | 作品卡头说明 `post.label`、主话题 `post.topic`、图文附卡 `post.attachment`、直播热度 `heatScore` 与贵宾人数 `vipViewers` |
| 6 | 来源自带的作品和直播文字模板 |
| 7 | 直播间弹幕与礼物汇总 |
| 8 | 链接预览按需准备卡片图片 |
| 9 | 观众进入直播间 |
| 10 | 作品独立标题 `post.title` |
| 11 | 直播上报与 `fetchLiveStatus` 的观看限制 `details.isRestricted` |
| 12 | 官网实时交互登录 `ctx.beginInteractiveLogin` |
| 13 | 官网实时交互登录支持用户手动检查账号 `checkSession` |
| 14 | 官网扫码不再要求维护资源域名白名单（宿主改为通用公网 HTTPS 安全规则），仍保留字段以兼容旧版宿主 |
| 15 | 订阅源在清单声明可识别观看限制 `contributes.subscription.supportsLiveAccessCheck` |

创建器默认生成独立Git工程、示例来源、完整vp命令、锁文件、提交hooks与GitHub Actions：

```sh
pnpm create bn-ext@alpha
# 也可用 npm create bn-ext@alpha
cd my-extension
vp run verify
git add .
git commit -m "feat: create extension"
```

创建器使用`.node-version`固定Node，`packageManager`固定包管理器，开发依赖也固定版本。后续克隆用`vp install --frozen-lockfile`。若使用`--no-git`，先在工程根初始化自己的Git仓库，再运行`vp hooks enable`；安装过程会避开外层仓库。

终端向导询问工程目录、拓展 ID 和显示名，目录和显示名可按回车使用默认值。尚未创建 GitHub 仓库也可以开发和打包。脚本可用 `vp dlx create-bn-ext@alpha my-extension --id example.demo --name "Example"` 跳过向导。

`example.demo`里的`example`是市场命名空间，与GitHub的`owner`无关。第三方清单id必须包含这个命名空间；无点的id留给官方源。作者可选择自己的命名空间，但同一BN实例不允许两个不同来源占用同一命名空间。

## 源码拓展联调

`create-bn-ext@alpha` 生成独立拓展。用下面的命令启动 npm 发行的开发宿主。

```sh
vp dlx @bilibili-notify/bn@alpha dev
```

日常使用运行 `npx @bilibili-notify/bn@alpha web`。这两个命令都从 npm 的 `alpha` 渠道安装宿主。开发 BN 本体使用主仓的 `vp run dev:apps`。

启动器从npm包内解包宿主，并按版本与用途核对缓存。默认数据分别在`~/.bilibili-notify/dev-data`与`~/.bilibili-notify/data`；配置、凭据和其他持久数据位于该数据目录，启动配置文件为`bn.config.yaml`。可用`--data-dir <绝对目录>`明确指定；缓存删除不影响持久数据，其他实例的数据需要通过`--data-dir`显式指定。端口可用`--port`调整。npm包与依赖装好后，启动宿主不再下载载荷，也不需要额外的离线参数；删除缓存后仍可从包内重建。

拓展工程由创建器安装好依赖；已有工程先运行`vp install --frozen-lockfile`。只需启动BN，打开拓展页，点击“挂载开发拓展”，输入源码工程在BN机器上的绝对路径，再沿原开关启用。BN直接加载`src/index.ts`，负责运行、监听源码与子依赖、局部重载和收尾。工程不需要`dist/`，也没有独立的dev/start命令；`build`与打包用于生产。多个工程可同时挂载，保存一个只重载对应项。

源码及其导入依赖、设置规则与清单预检通过后，BN沿原生命周期停止旧实例、启动新版；预检失败会在卡片显示错误，旧实例继续运行，修正后恢复更新。停用项不会因保存而自动启用。需要开发场景时，在清单声明`contributes.devtools: {}`，具名导出`src/devtools/index.ts`中的`devtools()`。关闭BN时会停止实例与监听。用同一数据目录重启开发宿主时，只要挂载仍指向原工程，BN就会自动恢复挂载，沿用原来的监听设置和启用状态。手动解除挂载会移除挂载记录，保留源工程。

手动挂载存在于源码开发版和`bn dev`专用成品。`bn web`、Docker、桌面及普通生产构建没有此入口；运行期环境变量不能打开它。两个宿主使用相同默认端口时需先停止其中一个；多个拓展应挂到同一台开发BN。

## 订阅来源的账号和扫码

需要登录的来源在清单写 `apiVersion: 1`、`apiRevision: 1`，并在 `ctx.registerSource` 的 `auth` 提供 `SourceAuth`。宿主在「系统 → 账号」列出来源，并通过 `onChange` 重读同步的 `state()`、`account()`。独立来源分别登录和退出。仍在使用契约 1/0 的宿主会要求升级。

`beginLogin()` 生成新二维码。以 `awaiting-scan` 返回 `qr.dataUrl`（PNG data URL）和 ISO 格式的 `qr.expiresAt`。等待手机确认用 `confirming`。已有会话失效用 `expired`，二维码过期或无可用验证途径用 `error` 并给出可公开的原因。仅在上游确认凭据有效后进入 `logged-in`。

需要二次验证时，在 `confirming.verification` 提供以下一种操作。

- 短信验证码使用 `{ kind: "sms", attemptId }`。同一次发码与验码共享内存中的上游会话。每个挑战新建一个 1–128 位的随机公开标识（字母、数字、下划线或连字符），再用 `submitVerification(attemptId, code)` 接收 4–8 位数字。拓展在发请求和采用其结果前都须核对会话。新扫码、退出、停用时取消旧轮询和验码请求，忽略迟到的响应。
- 图形验证使用 `{ kind: "external", url }`。仅接受平台提供的官方 HTTPS 地址，拓展校验来源和跳转，等待用户在官方页面完成后继续向上游确认。

登录凭据按拓展隔离保存在 `ctx.secrets`。启动时读取并重新确认，退出时清除。验证码、上游票据与待扫会话只留内存；只把可公开的字段放进状态、账号、错误和日志。账号切换时中止旧账号的业务请求，使先发出的响应无法覆盖新状态。

### 官网实时交互登录（API 1 修订 12）

需要用户直接在官网完成扫码、点击或短信验证时，声明 `apiRevision: 12` 或更高版本和 `SourceAuth.browserLogin`。只在 `beginLogin(request)` 收到面板发起的请求对象时调用 `ctx.beginInteractiveLogin(options, signal, request)`。普通扫码仍由来源单独处理。

- `url` 使用与 `browserLogin.origin` 同源的固定公网 HTTPS 网址。宿主统一拦截非 HTTPS、IP 字面量、内网/本地后缀、非标准端口和危险内嵌资源，不再按 `resourceDomains` 限制公网 HTTPS 子资源或交互验证子框架；主页面只能同源导航。不要接受用户提供的网址、域名或选择器。
- `openSelector` 可用于打开登录框。用户接手后宿主停止代点。优先显示 `verificationSelector` 指定的验证区，其次是 `dialogSelector` 指定的登录框，找不到时展示本站视口。无需定位二维码、短信按钮和提交按钮。
- 宿主只向发起连接发送画面。用户可点击、拖动，向已聚焦的官网输入框发送数字和退格。画面及输入不交给拓展。首帧成功后返回的结果只含 `completion`，不要向共享账号状态发布画面。
- 必须提供非空的 `sessionCookieNames`。默认使用自动识别，只列登录成功后才签发的本站标记。标记更新后宿主停止投屏。等待 `completion`，用 `ctx.createCookieSession(result.cookieSnapshot)` 恢复会话，经来源账号接口核验通过后再保存。取消、断线或停用时丢弃未完成结果。

### 手动检查官网账号（API 1 修订 13）

如果访客也有会话标记，或需要用户确认已完成官网验证，请声明 `apiRevision: 13` 并提供 `checkSession(cookieSnapshot, signal)`。此时标记变化不会结束投屏。用户点「我已登录，检查账号」后，宿主暂停画面和操作。缺少指定标记时直接提示继续登录，否则把本次快照交给回调。

用 `ctx.createCookieSession(cookieSnapshot)` 恢复临时会话，带上 `signal` 请求本站账号接口。回调只核验，不写凭据，不发布登录成功状态。

- 确认为有效账号时返回 `ok()`。宿主关闭临时浏览器，`completion` 返回核验过的原始快照。确认本次操作仍然有效后再保存会话。核验期间如有会话更新，可复用同一次核验的内存结果。
- 仍是访客时返回 `fail("unauthorized", message)`，网络暂不可用时返回 `unavailable` 或 `timeout`。单次检查限时 20 秒，超时或遇到上述情况时，面板会回到同一个窗口，等待用户再次点击。不要在回调中自动重试。
- 其他失败（包括 `rate_limited`）结束本次登录。不要在错误、日志或共享账号状态中包含凭据、验证码和官网画面。

### 用官网二维码登录（API 1 修订 10）

为 `SourceAuth` 提供 `browserLogin: { origin: "https://www.example.com", preferred: true }` 后，面板会展示两种扫码方式。`preferred` 可省略，默认选中普通扫码。只使用可信的固定 HTTPS 官网地址。不要接受订阅、群聊或面板输入作为登录网址、选择器或域名。

- 普通扫码调用 `beginLogin("http")`，直接获取二维码，沿用 `awaiting-scan` 和 `confirming` 状态。未声明 `browserLogin` 的来源仍用无参入口。
- 官网扫码调用 `beginLogin(request)`。将收到的请求对象原样传给 `ctx.beginBrowserLogin(options, signal, request)`。它仅供这一次调用使用。宿主把二维码和验证画面直接发给原连接，拓展只发布 `confirming` 等公开状态。等待 `completion` 并核验账号，进入 `logged-in` 后再返回成功。响应 `request.signal` 的取消事件，丢弃已结束尝试的结果。
- 官网扫码可用 `openSelector` 指定打开登录框的按钮，`qrSelector` 指向可见的二维码图片或画布。`verificationSelector` 只选需要用户操作的区域。主页面只能同源导航；对旧版自动代填短信模式（`beginBrowserLogin` + `sms`），仍需在 `verificationOrigins` 中列出允许跨源自动填码的精确公网 HTTPS 来源。
- 官网扫码后的短信验证可用 `sms` 指定验证码输入框 `input`、发码按钮 `send`、确认按钮 `submit` 和可选的错误标记 `error`。官网要求补填绑定手机号时，可用 `phone` 指定可编辑的号码输入框。面板只在用户点发送时提交号码。手机号和验证码都不经拓展、共享状态或日志。
- 短信控件只在登录主页面或来源列入 `verificationOrigins` 的可见验证子页面中生效。同页弹窗用 CSS 选择器 `verificationSelector` 标出验证区域，宿主只操作区域内的控件。页面重载后旧操作失效，宿主不会自动重发短信。
- 官网扫码默认等 `successSelector` 指定的元素可见后再核验账号。如果官网只在登录后签发特定 Cookie，可用 `sessionCookieNames` 声明这些名称。列表非空时，宿主会等出码后本站新增或更新其中任意一项，忽略页面标记。即使头像提前出现或页面尚未刷新，核验时机也由会话决定。最终登录结果仍由来源的账号接口确认。

- `url` 是登录页。宿主统一按公网 HTTPS 安全规则放行子资源（拦截非 HTTPS、IP、内网/本地后缀、非标准端口与危险内嵌资源），主页面导航限于登录页同源，并只采集登录页主域 Cookie。`resourceDomains` 字段为兼容旧版宿主而保留。`successSelector` 指向仅登录后出现的可见元素。`qrLifetimeMs` 从出码起计，默认 60 秒，上限 180 秒。
- `errorPaths` 可列出同源的安全检查页路径。如果给了 `errorCodeParam`，宿主只取该参数里的数字错误码。平台拒绝时应提示原因并暂停，不要自动在另一条登录路径上重试。
- 仅展示官网二维码、无需交互时仍可调用两参数的 `ctx.beginBrowserLogin(options, signal)`，此时 `qrSelector` 必须指向可见的 PNG 数据图片，出码后只把 `qr` 交给 `awaiting-scan`。两种调用都需等待 `completion`，成功时用 `ctx.createCookieSession(result.cookieSnapshot)` 恢复仅属于登录站点的内存会话，核验账号后再保存。不要把快照、凭据或登录页面写入日志或公开状态。
- 每个拓展同时只能等待一次扫码。重新登录、退出、来源停止时中止传入的信号。宿主在取消、超时、完成或拓展停用时回收独立浏览器，未配置本机 Chromium 时返回 `not_configured`。不会使用卡片渲染的远程端点。

## 包与入口

根目录保留`extension.json`。新模板将市场名称、命名空间和作者资料放在 `.bn-extension/marketplace.json`。发行ZIP包含构建后的`extension.json`、单文件`index.mjs`，可选`README.md`、`CHANGELOG.md`及`locales/<语言码>.json`；开发入口`devtools.mjs`不进入发行ZIP。

生产拓展运行时没有自己的`node_modules`。生成配置把SDK与第三方依赖内联到入口；增加依赖后仍需保持单入口、自包含构建。源码开发使用工程已安装的依赖，不能据此假定生产也能读取它们；发布前仍需实际构建与装包校验。原生插件和运行时额外读文件的依赖需要另行设计，不能只凭构建成功判断可运行。

SDK有两个入口：

| 入口 | 使用处 |
| --- | --- |
| `@bilibili-notify/extension` | `src/`中的类型、`ok`、`fail`、平台描述辅助 |
| `@bilibili-notify/extension/build` | 根构建配置中的`extensionPackageFiles`、`manifestWithSettingsFields` |

不要从宿主或私有`internal`取模块，也不要把`/build`导入运行源码。模块顶层只定义类型、规则和函数；宿主及构建插件可能多次导入入口，实际副作用在`activate`或来源/适配器的生命周期里开始。

## 先做一个订阅来源

清单的`contributes.subscription`描述外观、接受的搜索输入与支持的推送特性，运行入口通过`ctx.registerSource(def)`交给宿主。一个拓展只能登记一个订阅来源。

```ts
import type { ExtensionContext, SourceDef } from "@bilibili-notify/extension";
import { ok } from "@bilibili-notify/extension";
import { z } from "zod";

export const settingsSchema = z.object({
  greeting: z.string().default("Hello").meta({ label: "Greeting" }),
});

export function activate(ctx: ExtensionContext): void {
  const settings = ctx.settings(settingsSchema);
  const source: SourceDef = {
    start() {},
    stop() {},
    async searchCreators(query) {
      const read = settings.get();
      if (!read.ok) return read;
      const name = query.trim();
      return ok({ candidates: name ? [{ externalId: name, name }] : [] });
    },
  };
  ctx.registerSource(source);
}
```

`searchCreators`最多返回10个候选；查不到是成功的空数组。可选`fetchProfile(identity, signal)`拉取资料，`fetchLiveStatus(identity, signal)`提供在播状态；声明周期直播时必须实现后者。按每次调用的`signal`尽快中止请求。

`start(sourceCtx)`得到运行中的来源上下文：从`subscriptions()`读取自己平台的创作者名单，监听`onSubscriptionsChanged`，以`externalId`上报。`reportProfile`更新资料，`reportPost`交作品，`reportLive`交开播、状态或下播信号；具体载荷使用SDK的`ExtensionPostReport`、`ExtensionLiveSignalReport`等公开类型。直播`status`只更新状态，不触发推送。

声明 `apiRevision: 7` 及 `liveEnd` 后可调用 `reportLiveInteraction(externalId, report)`。弹幕使用 `{ kind: "viewerChat", viewer: { id, name }, text }`，清单须同时声明 `liveStart` 和 `viewerChat`。礼物使用 `{ kind: "gift", count }`，只累计到当前场次，`count` 是本次新增件数。声明 `apiRevision: 9`、`liveStart`、`liveEnd` 和 `viewerEnter` 后可上报观众进场 `{ kind: "viewerEnter", viewer: { id, name } }`。来源负责确认房间归属及消息去重。

当来源可以降级继续工作时，例如实时连接暂不可用但轮询仍在运行，契约修订 7 的来源上下文可在 `reportProblem` 上报中传入 `warning: true`。带 `externalId` 的警示显示在订阅卡底部。私聊仍由 `notify` 控制。

作品上报和群聊链接预览从修订 10 起可用 `post.title` 单独传图文标题，`post.text` 只放正文。过滤与点评会读取标题。视频标题仍放在 `post.video.title`。

作品上报和群聊链接预览可用 `post.stats.saves` 传收藏数。平台未给出数值时省略，明确为零时传 `0`。使用此字段的拓展要求 `apiRevision: 3`。

直播上报与 `fetchLiveStatus` 可以通过 `details.isRestricted` 说明观看限制，使用该字段需声明 `apiRevision: 11` 或更高版本。需要口令或权限时传 `true`，解除限制时传 `false`。查询失败或来源不支持时省略该字段，宿主会保留同场已知状态。推送过滤由宿主处理，来源仍应正常上报场次和互动。

能识别观看限制的直播源请在 `contributes.subscription` 声明 `supportsLiveAccessCheck: true`，并设置 `apiRevision: 15` 或更高。只有支持直播的来源可声明这项能力。订阅和高级规则据此显示「不推送受限直播」。省略该项时面板隐藏来源开关，已有配置和旧版上报仍有效。若同一场直播的权限改变，发送带最新 `details.isRestricted` 的在播 `status`，无需重复上报开播。

直播上报与 `fetchLiveStatus` 可以在 `details` 中提供 `heatScore`（平台直播热度）和 `vipViewers`（贵宾席人数），要求 `apiRevision: 5`。两项都接受非负整数，缺少时省略。开播和正在直播卡在人气位优先显示 `heatScore`，在观众人数位优先显示 `vipViewers`。缺少贵宾数据时，有 `totalViewers` 就按「累计观看人数」展示。全房此刻在线与本场累计观看分别使用 `currentViewers` 和 `totalViewers` 上报。

`post.label` 是作品皮肤已有的卡头说明。拓展把要显示的文字排好再上报，例如「投稿了视频」或「来自 iPhone · 发布于 四川」。默认皮肤把它放在发布时间旁。正文和关键词过滤使用 `post.text`。

有主话题时，`post.topic` 给出名称，图标由皮肤绘制。

`post.attachment` 可附一张 `kind: "card"` 的卡片，必填 `title`。可选的 `cover` 是图库引用，`lines` 最多四行，每行一个 `{ text }`。可用 `button: { text, enabled }` 还原平台按钮的显示状态。推送图片里的按钮只展示文字。卡头说明、附卡标题及每行说明最长 256 字，按钮文字最长 128 字。

### 展示账号（API 1 修订 2）

`externalId`是稳定身份，始终用于候选选择、请求和上报。用户可读但可能改变的公开账号放在`CreatorProfileReport.displayId`，搜索候选和`fetchProfile`也用同一字段。省略时保留旧资料，空串清除，最长256字。界面优先展示该账号，缺失时显示原身份；不会按展示账号合并或迁移订阅。

清单的`contributes.subscription.displayIdNoun`声明该账号的叫法，`$manifest.contributes.subscription.displayIdNoun`提供译文；它只装短名词。使用展示账号时将清单`apiRevision`设为2，旧宿主会在加载前说明契约不兼容。简介`bio`仅保存创作者原文，展示账号独立提供。

拓展不持有BN内部订阅id，也不自己发送通知。宿主处理订阅开关、去重、规则、卡片、推送目标和历史。上报返回`void`，不把它当作发送回执；不合规的上报会留在宿主的上报问题记录里。

## 群聊作品链接

在根清单给订阅源声明可解析的网址。旧宿主看到小号 1 会提示升级。

```json
{
  "apiVersion": 1,
  "apiRevision": 1,
  "contributes": {
    "subscription": { "label": "作品来源", "supportedFeatures": ["post"] },
    "linkResolver": {
      "patterns": [
        { "host": "www.example.com", "pathPrefix": "/video/" },
        { "host": "www.example.com", "pathPrefix": "/note/" },
        { "host": "share.example.com", "pathPrefix": "/" }
      ]
    }
  }
}
```

`host` 填小写完整域名，每个子域分别列出。路径按段匹配，`/video` 匹配该路径和它的子路径，`/video/` 从该目录开始匹配。宿主只分派标准端口的 HTTP(S) 链接，裸域名补 HTTPS。来源在 `SourceDef.resolveLink(url, signal)` 收到命中的单条完整网址。把 `signal` 接到所有请求；短链展开用 `ctx.http.fetch` 的 `beforeHop` 在请求每一跳前检查协议、域名和端口，匿名展开时使用 `bare`。

成功返回 `ok({ postId, url, post })`（`Result<ExtensionLinkPreview>` 或小号 8 起的 `Result<ExtensionResolvedLinkPreview>`）。同一作品的各种链接都返回相同的 `postId`，`url` 填声明范围内的规范网址。即使没有该作者的订阅，`post.creator.name` 也必须有值；作品时刻、正文和图库引用沿用 `ExtensionPostReport`。清单声明 `apiRevision: 8` 或更高修订时，`resolveLink` 可先只返回文字等基础信息并附带 `prepareForCard(signal)` 回调：仅当宿主确认要渲染图片卡时才会调用 `prepareForCard`（返回 `Promise<Result<ExtensionLinkPreview>>`，保留一致的 `postId` 与声明范围内的 `url`），供来源按需将作者头像、封面与配图抓入图库；走文字回复或命中冷却时不触发抓图。获取失败返回 `fail(code, message)`。宿主执行逐群开关、额度与冷却，按配置回图片或文字，选原生分享时这类作品回落图片。停用来源会撤销解析并中止在途请求与补图。

## 设置与副作用

设置规则只维护一份。入口导出`settingsSchema`并在`activate`交给`ctx.settings`；生成的构建配置用`extensionPackageFiles`把字段、默认值和说明写进`dist/extension.json`。推送连接的设置规则同理导出`connectionSettingsSchema`，写入`contributes.push.settingsFields`。

`settings.get()`返回`Result<{ settings }>`。规则不能通过时处理失败分支，不把错误当空对象。没有配置时，可通过默认值的规则仍可读取；需要主人补字段时返回`not_configured`。当前契约在激活期发现坏设置会拒绝启动；不要捕获后继续伪装成正常运行。

| 能力 | 使用方式 |
| --- | --- |
| 网络 | `ctx.http.fetch` / `websocket`，接上传入的中止信号；明确不需要浏览器身份及cookie时才选`bare` |
| 隔离登录会话（API 1 修订 1） | 顶层 `ctx.createCookieSession(saved?)` 创建独立内存罐。每跳用 `ingest(url, line)` 接收 Set-Cookie，`header(url)` 取该 URL 的 Cookie。宿主登记凭据脱敏。需恢复时将 `snapshot()` 字符串显式存入 `ctx.secrets`，坏快照抛出 TypeError。 |
| 状态 | `ctx.state`存公开业务状态，`ctx.secrets`存凭据；`http.`前缀由宿主保留 |
| 图片 | 通过`fetchImage`或`storeImage`得到图库引用，再交给上报载荷；不要把任意远端图地址冒充引用 |
| 定时与收尾 | `ctx.setTimeout` / `setInterval`、`signal`、`onDispose`；保存自己需要等待的任务并收尾 |
| 诊断 | `ctx.logger`、`reportProblem` / `resolveProblem`；日志的拓展id与级别由宿主处理 |
| 设置页 | `publishView`、`onAction`、`statusChanged`；动作名先在根清单声明 |
| 私有服务入口 | `mount` / `onUpgrade`申请宿主分配的入口，使用其实际前缀 |

宿主先调用来源/适配器的`stop`，随后中止上下文信号并执行收尾。`stop`先停止派发新工作，避免等待一个只能靠后续宿主中止信号结束的无限任务。长期请求、连接和循环必须能退出。

推送适配器通过`ctx.registerPlatformAdapter`登记，并在清单声明`contributes.push`。自己的连接及入站能力由适配器`start`收到的上下文提供；适配器键由宿主填成拓展id。它与订阅来源是两套接口，具体使用`PlatformAdapterDef`及其公开注释。

可选实现`createTestPayload(connection, destination, kind, samples)`，让推送目标页测试真实能力。使用宿主提供的图片、SILK语音和文字构造`NotificationPayload`，不在此方法发送；不支持时返回`unsupported`，不能发送纯文本替代品。省略此方法的旧适配器仍可测试普通文本。接收测试由宿主经既有入站入口核对短时测试码，适配器不用另开接口。明确的`audio`和`markdown`载荷不应降级为普通文本。

## 失败与译文

可预期失败返回`fail(code, message)`，成功返回`ok(...)`。`code`使用SDK的标准失败码；上游自己的错误码放`upstreamCode`。超时、限流、凭据失效与确实不存在分别处理；不要把所有错误都变成“找不到”。发送结果不明用`indeterminate`，不能自动重发。

给人看的拓展文字放在`locales/zh-CN.json`、`zh-TW.json`、`en.json`、`ja.json`，使用`ctx.i18n.t(key, values)`现取，不缓存翻译结果。未提供译文的语言按宿主回落规则处理。作者、创作者、输入和上游诊断原文不作为翻译键。

市场卡片复用这些文件里的`$manifest.name`和`$manifest.description`。当前版本的市场说明可写为普通译文键`marketplace.notes`；发布命令从实际构建的`dist/locales/`提取到索引的可选`locales`字段，不另建市场译文文件。缺项按“当前语言 → 简中 → 英文 → 默认文字”逐字段回落，历史CHANGELOG保留原文。

## 检查、安装与发布

```sh
vp run lint
vp run format
vp run format:check
vp run typecheck
vp run test
vp run build
vp run pack:extension
vp run release --tag v0.1.0 --dry-run
```

`verify`串起代码门禁、构建和打包；发布命令还复验Conventional Commits。ZIP与SHA256在`artifacts/`，可在BN拓展页上传安装。SDK版本变化不替你更改清单的宿主契约要求。

市场作者名默认为拓展命名空间，可在市场配置的 `owner.name` 修改。创建时若已确定仓库，可选传 `--repository owner/repo`，以 GitHub 所有者作为作者名初值，并在初始化 Git 时设置 `origin`。

准备发布时，GitHub Actions 从 `GITHUB_REPOSITORY` 取得目标仓库。本地预演和发布使用 `origin` 的推送地址。尚未设置时，先用 `git remote add origin <GitHub 仓库地址>` 添加，再用 `git remote get-url --push origin` 核对。

发布前更新根清单版本，提交修改，再打匹配的 `v<版本>` 标签并推送到自己的 GitHub 仓库。生成的 Release 工作流先以读取权限跑 dry-run，成功后发布作业才取得 `contents: write`。手动触发默认只验证。完整流程和中断重跑方法见生成工程的 README。

用户在BN“拓展 → 市场源”输入`owner/repository`或GitHub仓库网址，即定位到固定`bn-marketplace` Release上的`marketplace.json`。只支持公开可读取的索引和ZIP；第三方来源仍需用户信任，SDK和创建器不会赋予官方身份。


### 作品与直播通知的默认文字

支持作品推送的来源可以在 `contributes.subscription.postTemplates` 提供 `post` 和 `postVideo`，同样要求 `apiRevision: 6`。上报的作品含 `post.video` 时选视频模板，其余选普通作品模板。两项均可单独提供，接受 `{name}`（作者名）和 `{postNoun}`（来源对作品的叫法）。例如微博可将 `postVideo` 写成「{name}发布了一条视频微博」。各语言译文放在 `$manifest.contributes.subscription.postTemplates`。每一项依次取订阅自定义、全局自定义、来源模板、宿主默认。链接由消息版式单独附上。

支持直播的来源可以在 `contributes.subscription.liveTemplates` 分别声明 `liveStart`、`liveStreaming`、`liveEnd`，清单需声明 `apiRevision: 6` 或更高修订。各语言译文写在 `locales/<语言>.json` 的 `$manifest.contributes.subscription.liveTemplates`。订阅自定义文字优先，其次是全局自定义文字，再使用来源声明的模板。旧来源缺少某一条时，宿主使用只包含主播名、状态和可用时长的文字。

例如虎牙在 `liveStreaming` 使用 `{name} 正在直播[[，已播 {time}]][[，当前贵宾人数：{vipViewers}]]`。双层方括号中的变量全部有值时显示该段，零也算有值。开播支持 `{follower}`，直播中支持 `{watched}`（累计观看）及 `{vipViewers}`（当前贵宾人数），下播支持 `{follower_change}`。三种通知均可使用 `{name}` 和 `{time}`。
