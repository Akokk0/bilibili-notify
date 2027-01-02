# 订阅参考

订阅的形状与身份、两种键、资料与头像、订阅源拓展（清单 / 契约 / 解析门 / 上报）。这份是地图与规矩。

**「为什么这么定」在 [ADR-0019](../adr/0019-subscription-source-opening.md)**（下文括号里的「决策 N」都指它）。推送链本身见 [push.md](./push.md)；总线事件的逐条语义见 [events.md](./events.md)，这里只点名、不重抄。拓展的地基（ctx、装载、一扇门）见 [architecture.md](./architecture.md)「拓展」一节。

## 一句话

**B 站也只是一个来源**（决策 1 / 65）：订阅记录、推不推、推给谁、卡片与历史全归 BN；拓展只管「和那个平台打交道」—— 把主人粘的东西解析成候选、判新、报事件与资料。拓展**写不了订阅**，也不知道推给谁。

## 订阅的形状与身份

schema 在 `packages/internal/src/schema/subscriptions.ts`：**一种形状**，B 站与拓展的订阅都是它（ADR-0021 决策 14、15）。

- **身份** `identity: { sourceKey, externalId }`：`sourceKey` 是 `bilibili` 或拓展 id（不加前缀），`externalId` 是来源那头的 id（B 站就是 uid；BN 不解读，1–256 字）。订的是谁、分派、查找、取色都只看它，一律经 `subscriptionIdentityOf(sub)` 读。通用 ID 校验保留 `core`、`image`、`ai`；宿主再按装配根收齐的 `BUILTIN_INTEGRATION_KEYS` 拒绝占用内置集成的键，手放的拓展也必须通过这道校验，避免身份冲突。
- **展示账号** `cachedProfile.displayId?`：来源交来的可读账号，与身份分开；上报或刷新省略时沿用、空串清除。候选、新建资料种子、刷新与上报共用一格。面板经contract的`creatorAccountLabel`优先显示它及`displayIdNoun`叫法，缺失时用原身份标签；原始ID复制与所有关联仍读`externalId`。拓展使用该能力需要契约1/2，见[ADR-0050](../adr/0050-creator-display-id.md)。
- **其余各格** `id` / `enabled` / `tagIds`（挂的标签，指向 `config/subscriptions.json` 里的标签表，ADR-0034） / `notes` / `routing` / `extraTargets`（附加项的逐目标三态表） / `overrides` / `roastSchedule` / `specialViewers`：两种来源一样。特别关注是公共形状（ADR-0021 决策 17），来源不支持的（今天是拓展）一直是空的；条目是 `{ id, note?, features }`，`features` 只许 `viewerChat` / `viewerEnter` 两把、至少一把，`id` 中立（非空、限长），格式由写名单的路由按这条订阅所属来源的 `externalIdRegex` 核（只核新加的条目，盘上已有的不回头核）。
- 中立的 schema 不认得哪个来源的 id 长什么样：格式由来源在描述符里声明（`externalIdRegex`，整串匹配；B 站声明纯数字，拓展直接写在清单订阅源那段里），新建订阅时 `routes/subscriptions.ts` 在分岔之前调 `subscriptions/external-id.ts` 的 `externalIdRefusal` 照它核；没声明的来源不替它做主。身份建好以后改不动，已有的订阅不回头核。
- 判「是不是 B 站的」写 `subscriptionIdentityOf(sub).sourceKey === BILIBILI_SOURCE_KEY`：这是过渡写法，第 3a 期 B 站搬进 `bilibili/`、核心只问登记表以后就没有了，「B 站替身」棘轮盯着。

### 内存一份，盘上一个文件（ADR-0021 决策 15）

- `SubscriptionStore`（`packages/subscription`）握一份列表，`subscription-changed` 的 diff 照常发。`findById` 按订阅 id 找；`listByIdentity` 按身份列出**全部**（正常一条，老数据遗留的重复是多条，没有就是空数组）、`findByIdentity` 按身份找第一条，来源与外部 id 两格都相等才算（B 站的 uid 与某个拓展的外部 id 恰好是同一串数字，也是两个人）。
- `ConfigStore`（`apps/server/src/config/store.ts`）把订阅、标签和聚合原子写入 `<数据根>/config/subscriptions.json`（`{ tags, groups, subscriptions }`）。删标签时同步移除成员与聚合上的引用。文件结构、标签表或聚合引用无效会阻止加载。单行读不懂与重复 UUID 整组隔离，原始 JSON 值由私有布局账本带回每个写口，有效行才进 `SubscriptionStore`。坏行可识别的身份与合法 UUID 仍占位，不能通过新增或恢复覆盖。`getSubscriptionIds()` 给缓存清扫保留全部可识别 id，隔离不等于删除。
- **身份不许改**（`assertSubscriptionIdentityUnchanged`，ADR-0019 决策 50）：换了来源或外部 id 就是另一个人，而资料缓存（连同它引用的图库头像）、历史都挂在订阅 `id` 上。要换人就删了重加。
- **聚合订阅**见 [ADR-0059](../adr/0059-subscription-groups.md)。在订阅页点「创建聚合」，一步完成名称、头像、成员和标签设置（也可先多选订阅再创建）；若同时从来源搜索添加了新账号，会先留在草稿里进入「下一步：配置目标」，取消不会产生任何新订阅，完成并点「创建聚合」才原子创建聚合、新订阅与其推送目标和默认订阅项。点击聚合卡进入「管理聚合」（卡脚左侧为「推送历史」，右侧为「展开成员 / 收起成员」）。移出成员或解散聚合时保留订阅，退订最后一名成员需确认删除聚合。
- **搜索和统计**可以用名称、备注、公开账号、来源、ID 和标签搜索。命中成员后展示整组，异常和降级提示留在对应成员下。概览中一个聚合计一条订阅，总开关打开且至少一个成员开启才计为已启用。直播和粉丝排行按账号统计，推送量按实际投递统计。
- **推送目标**在「管理聚合 → 推送目标」上方先列出各成员的「订阅项 · 默认推送内容」（显示已开启胶囊，可展开编辑默认开关、附加项与受限直播过滤），下方列出所有已绑定目标卡片，跟随态成员行同步展示各源已开启的订阅项胶囊，标明成员覆盖数并可一键补全其余成员或从全员移除，底部用虚线「添加推送目标」按需添加。新目标默认跟随各成员的推送内容，也可逐个账号调整内容和附加项。已有订阅保留原投递范围，后来加入的账号不会自动获得其他成员的目标。如果编辑期间成员的路由或默认订阅项覆盖已变更，保存该成员时会拒绝整次写入。
- **高级规则**在 `/rules` 页面顶部的 `ScopeTabs` 中按聚合选择编辑，复用左侧分类导航、已定制标记和灵动岛保存。聚合按成员支持的能力列出分类并标注适用账号，同一分类里支持的选项不同，会在各账号旁分别列出。特别关注名单与单人定时锐评仍在账号上设置。成员单独开启覆盖时，以聚合和全局合并后的生效值为基线。
- **生效配置**由 `ConfigStore.getSubscriptions("effective")` 或 `getSubscription(id, "effective")` 读取。总开关和成员开关同时开启才启用成员。规则在全局默认值之上先用聚合覆盖，再用成员覆盖。编辑和导出读原始值。归属仅能通过 `/api/subscriptions/groups` 管理，来源和拓展继续按账号处理。
- **暂停与恢复**关闭总开关时保留成员开关，撤回待审批的单人定时锐评，停止尚未投递的后续目标和分段重推。已送达的消息保留。恢复时不补发暂停期间的内容，首份在播状态也不触发启动补推。
- **聚合历史**从聚合卡的「推送历史」进入，也可在历史页选择聚合。`GET /api/history?subscriptionGroupId=<UUID>` 先按当前成员筛选，再取最近记录。历史页取 200 条，关键词和类型在这批记录内筛选。记录包括成员加入前的推送，保留当时的快照。先匹配订阅 ID，原订阅已删除时才按来源和外部 ID 一起匹配。暂停不隐藏历史，补发仍复核两级开关和原目标。
- **资源引用**删除女仆人格、卡片皮肤、封面、壁纸或字体前，分别检查聚合和成员保存的设置。暂停聚合或为成员单独设置覆盖，都不会解除聚合对资源的引用。
- **备份**（`apps/server/src/backup/`）导出格式 24。导入允许格式 23，在内存中转换后统一预览、确认和恢复。聚合表与标签表跟订阅分区同进同出，恢复时按本机 ID 重映射头像和标签引用。资料缓存（连同它引用的图库头像）不进备份。4-22 起完整与脱敏备份只导出有效订阅。头像成员被隔离时，导出改用有效成员的头像，没有有效成员的聚合不导出。本机配置不受影响。合并与覆盖恢复均保留本机坏行；预览与正式落盘走同一校验，撞坏行身份或 id 整次拒收。坏行修复、删除请停服改文件后重启；坏行显示留 4-45，不新增 HTTP 读口。
- 0.x 的两个文件（`subscriptions.json` 与 `extension-subscriptions.json`）由迁移器合成这一个（`migration/subscriptions.ts`）。

## 两种键（决策 50）

| 键 | 回答 | 用在 |
|---|---|---|
| **身份**：`identity { sourceKey, externalId }`（B 站是 `bilibili` + uid） | 这是谁 | 判重（同一个人只能有一条订阅，见下）、把拓展的上报对到订阅上、历史行找回订阅、颜色 |
| **运行期键**：订阅自己的 `id`（uuid） | 是哪一条 | 推送链（`PushRouter.push`）、历史行的 `subscriptionId`、资料缓存（头像是它里面的图库引用）、拓展在播表、女仆查订阅的视图、增删改接口、备份的合并计划 |

- 🔴 **身份别拼字符串当键。** 外部 id 是拓展给的不透明串，什么字符都可能有：拼就得选分隔符、做转义，当文件名、进 URL 还得再转义一次。按身份查一律**两层 map**（拓展 id → 外部 id），样板是 `runtime/target-scope.ts` 与 `apps/web/src/pages/subscriptions/subscription-lookup.ts`。拼成 `extensionId:externalId` 的只有两处、都只给人看：取色（`packages/internal` 的 `identityColor` / `extensionColorSeed`，面板与服务端出图共用一份，ADR-0020 决策 15）与推送层的日志标签（`subscriptionLabel`）。
- **绝不跨支**：外部 id 恰好等于某个 B 站 uid，也是另一个平台上的另一个人。
- **同一个人只能有一条订阅**（守卫 9）：闸在写盘的 `ConfigStore`（规矩是 `packages/subscription` 的 `findNewIdentityDuplicates`），逐条写与整体替换都过它，新建撞了回 409 `conflict`。判据是这次写入有没有**新增**重复，所以盘上遗留的一对照样能改、能删；开机读到只记一句警告。恢复备份先按 id 对、再按身份并入（id 留本机的、内容用备份的），备份自己里面就有一对的整份拒收、点名是谁（`backup/restore.ts`、`backup/service.ts`）。
- 老版本留下的同一个人两条订阅**各推各的路由**。**作品这一路 3a-28 起每条各一份**：来源上下文的 `reportPost` 按身份取全部订阅（`listByIdentity`）逐条交给作品入口，各推各的、`post-detected` 各发一次（统计各记各的），一条停用或关了作品开关只丢它自己那份。**3b-22 起直播也每条各一份**：`reportLive` 与 `reportLiveInteraction` 同样按身份取全部订阅，再按每条订阅现折的设置判。

### 哪些地方故意只认 B 站

都按身份的来源过滤（`subscriptionIdentityOf(sub).sourceKey === BILIBILI_SOURCE_KEY`），旁边有一句为什么：

- **直播监听视图与 `getModuleState`**：B 站来源的 `RoomSessionCoordinator` 按 `monitorsLive` 决定是否连接直播间，按 `needsLiveAccessCheck` 决定是否额外查询观看限制。`getModuleState` 的「直播监听」那一格（3b-14 起问 internal 的 `needsLiveMonitor`：启用着的订阅里有没有哪条要监听，只看折好的开关与特别关注名单，不看推送目标；3b 起判据收紧：五把直播类开关任一开着，或 `viewerChat` 开着且名单 `specialViewers` 上有人带 `viewerChat`，或 `viewerEnter` 开着且名单上有人带 `viewerEnter`，所以五把直播开关全关、名单上有人而特别关注开关也关着的订阅不再连直播间；判定的入参是 `{ features, specialViewers }`，调用处直接递 `resolve(sub).features` 与 `sub.specialViewers`；特别关注两把特性键由 `specialDanmaku` / `specialUserEnter` 改名 `viewerChat` / `viewerEnter`，见 ADR-0021 决策 17、ADR-0027 决策 1）。这一格还要求该订阅的来源实现了直播：在册来源有 `fetchLiveStatus`，或拓展声明了直播周期。动态那一半 3a-28 起不在这里了：B 站来源吃核心给的名单（见下「来源登记表与名单」），原先的 `buildDynamicSubsView` / `subscriptionOpsToDynamic` 删了。拓展订阅的轮询是拓展自己做的。
- **关注**：`bilibili/follow-sync.ts`。关注只为从关注流里拉到动态，所以**只对「启用中、折好的作品开关开着」的 B 站订阅做**（开关的折法与来源名单是同一份，见下「来源登记表与名单」；BN 只补关注、从不取关），细节见下「来源登记表与名单」里的「关注同步」一条。
- **资料刷新**由 `runtime/profile-refresh.ts` 按 `globals.profileRefreshCron` 对启用中的订阅调用来源登记表的 `fetchProfile`。内置来源和拓展共用这条路径，拓展未实现时宿主返回 `unsupported`，仍可用 `reportProfile` 主动报送。新建订阅只保存随请求提交的候选资料，之后由来源上报或定时刷新。
- **错峰调度**由 `runtime/profile-schedule.ts` 按来源独立执行，同来源串行。启动时尝试恢复面板，恢复失败也会在等待 3 秒后开始刷新。优先刷新缺少缓存和最久未更新的资料。每个来源只给下一条设定时器，按周期和启用数量计算间隔，从共享队列放行、实际调用来源时开始计时。跨轮优先完成上轮待刷的订阅，已出发的保留在队尾。停用、删除会取消相应任务，更改 Cron 或时区会撤销旧计划中尚未交给来源的请求。手动整轮遇到在途任务就跳过，空闲时接管待执行计划。定时刷新写入资料缓存、记录粉丝样本后，使用 `followers-entry-updated` 补行，每轮另发一次 `followers-refreshed` 完整快照。
- **累计视频播放量**（[ADR-0052](../adr/0052-opt-in-video-views-trend.md)）：核心来源可实现 `fetchVideoViews(identity, signal)`，回 `Result<{ views: number }>`。首版只有 B 站实现，SDK 暂不开这格。`runtime/video-views-refresh.ts` 按 `defaults.stats.videoViews` 与 `overrides.stats.videoViews` 的继承值采集，出厂关闭；统计总开关关闭或订阅停用也阻止请求。开启立即采一次，此后每小时一次，与资料等调用共用来源闸。样本存 `stats/video-views/<订阅 id>.jsonl`，删除订阅和整类清空都经采集器收尾。`overview` 显式请求曲线时一并返回 `videoViewsTrend`，只读磁盘与运行态，不向来源发请求；失败与缺测保留空值。面板复用粉丝总量图，提供指标、小时／日和当前／全部范围切换；“全部”包含以后新增，单个覆盖可恢复跟随。
- **统计 / 锐评**：`routes/stats.ts`、`stats/roast-*.ts`、`runtime/roast-scheduler.ts`，面板的 Stats / Cards 页。⚠️ 这是**今天的现状、不是定案**：决策 63 定了统计页 / 粉丝曲线 / 锐评第一版就管拓展订阅（施工在 ④′，[ADR-0020](../adr/0020-stats-cover-extension-subscriptions.md)），卡片页的按 UP 预览放到 ⑤ 定。**采集对所有在册来源同走一支**：`stats/recorder.ts` 的「在记」由 `registry-source.ts` 按登记表记，作品行听 `post-detected`，场次与峰值听 `live-session-changed`，报来的粉丝数由资料收口写时序；拓展订阅同样按订阅 id 落盘。**`GET /api/stats/overview` 也两支都列了**：行以订阅 id 为键、带 `identity`，拓展行「那天有没有记录」只看它自己的「在记」（不借 B 站的粉丝采样），在播取场次引擎的 `liveSession`（场次模块，`live/live-sessions.ts`）、当前粉丝取资料缓存（停用的退回样本末值）。**统计页也两支都画了**（S5）：行按订阅 id 选中 / 聚焦，颜色走 `identityColor`，拓展行带平台徽章；CSV 的身份列是「平台 / 外部 ID」。**锐评也两支都管了**（S6，决策 12 / 14 / 15 / 18）：一张榜混着比（「至少 2 位」数两支加起来的人头），提示词不写死「B 站」、数据表多一列「平台」（平台名由来源描述符给，取不到写来源键）；`stats/roast-subject.ts` 的 `roastSubjectName` 走 contract 的 `displayNameOf`（资料名 → 身份标签），不再按来源分叉。结果、单人锐评、推送请求、路由参数（`/roast/:subscriptionId`、`/roast/run/:subscriptionId`，面板编码进路径）、草稿里的 UP **一律是订阅 id**；0.x 按 uid 记的草稿由迁移器换成订阅 id（`migration/roast-drafts.ts`），对不上的丢掉。单人定时锐评按订阅 id 排、跑、发，`PATCH /api/subscriptions/:id` 的审批闸两支都拦。出卡（`stats/roast-deliver.ts` 的 `makeUpMeta`）：颜色走 `identityColor`（同面板），头像（B 站与拓展）从图库读字节转 data URL（面板用的同源地址 `/api/images/<ref>` 截图加载不到，同 ADR-0019 决策 68 的坑）。
- **新建订阅的路由**（`routes/subscriptions.ts`，`POST` 新建那一支，`createSubscription`）：所有来源同一道门（4-15）。先按来源描述符核外部 id，再核随订阅交来的资料（连头像魔数），来源认不认得问来源登记表 —— 在册就认，不在册的得是装着的订阅源拓展（停着也行，`subscriptionSourceRefusal`），都不是回 404；身份判重在 store。带了候选资料就经资料缓存的单一写者种（头像那时才存进图库），没带就只建订阅、不当场刷（主人 10-28 定只种不刷：等来源自己报或定时刷新）。
- **统计「这个小时在记」**（`stats/registry-source.ts`）：核心对**所有在册来源**记（`attachRegistryStatsSource`：来源在登记表里，且没有登录口或登录口现读是 `logged-in`（`confirming` 不算），就按每条订阅的 `recordsPosts` / `recordsLive` 记当前小时；挂上时、每 `RECORDING_CHECK_MS`（1 分钟）、`subscription-auth-changed` 时各看一眼）。没有登录口的拓展来源按「在册即在记」算，最多等 1 分钟记上。登录丢了（现读到 `expired` / `logged-out`）时同一模块忘掉那个来源名下的在飞场次，统计不再听 `auth-lost` / `auth-restored`。这里的「来源在跑」额外看登录；作品入口的闸与女仆查直播读 `SourceStatusReader`（在册即在跑），两种说法合成一个读口仍归第 4 期。
- **`status` 指令的「登录」行**现读来源登记表：每个带登录口（`Source.auth`）的来源各一行（「<label>登录：<状态>」），其余几行（上次抓取一类）是各来源自己说的；`login [来源]` 同样从登记表挑来源，不带词且只有一个就直接扫，有好几个就列出来（3b-06 已落，对拍 P21，原名单 N17）。
- 按 UID 订阅的 B 站私聊指令、SC、上舰、特别关注弹幕与进入直播间、弹幕词云与总结目前由 B 站实现。群聊作品解析按来源登记，抖音也通过拓展契约注册解析器。[链接解析](./commands.md)

反过来，**遍历所有订阅**的地方所有来源都要处理（订阅只有一份列表，就是为了它们不静默漏掉拓展的订阅）：删推送目标时清引用、目标别名改写、开机清资料缓存（`pruneOrphanSubscriptionState`；它丢掉的条目引用的头像由图库清扫收走，没有单独扫头像的一步）、删皮肤 / 卡片背景前查「还有人在用」、备份、健康页。

## 来源登记表与名单（所有来源，3a-28 起；拓展 3b-42 并入）

**B 站与拓展来源都经来源登记表走**：拓展的 `SourceDef` 由 `extensions/extension-source.ts` 的 `createExtensionSource` 包成核心 `Source`，装载器经 `pipeline.registerSource` 登记；三种上报在拓展适配层收完、翻成核心中立形状后，直接走与 B 站同一个来源上下文。

- **类型**住 `packages/internal/src/source.ts`：`Source { descriptor, searchCreators(…), fetchProfile(identity, signal), fetchVideoViews?(…), fetchLiveStatus?(…), liveInteractions?, health?(), start(ctx), stop(), auth? }`（`health?()` 3a-40 加的，同步、可选、只交一句 `{ summary }`，`status` 指令读它）、`SourceContext`（公共五格 `logger` / `signal` / `onDispose` / `state` / `secrets`，加 `subscriptions()` / `onSubscriptionsChanged(fn)` / `reportPost(externalId, report)` / `reportLive(externalId, report)` / `reportLiveInteraction(externalId, report)` / `reportProblem(…)` / `resolveProblem(…)`（3a-30 加的两个，见下「问题」）/ `registerLinkResolver(resolver)`（3b-27 加的：来源在自己的 `start(ctx)` 里登记链接解析器，键取这个来源的键，停下时宿主自动撤，见 [commands.md](./commands.md) 末尾「链接解析」）/ `registerAiToolProvider(provider)`（3b-34 加的：来源在自己的 `start(ctx)` 里登记只读 AI 工具提供方，键取这个来源的键，停下时宿主自动撤）、`SourceDescriptor { label, externalIdNoun?, postNoun?, externalIdRegex?, membershipPrograms? }`（`label` 必填，平台名，`status` 里冒号前取它，3a-40）、拓展可见的 `SourceSubscriptionView { externalId, features, monitorsLive }`。内置来源使用 `BuiltinSourceSubscriptionView`，可额外收到 `needsLiveAccessCheck`。宿主逐格列出公共五格、不展开集成上下文（B 站交进来的对象运行时带着 `http` 与 `cookies`，展开会原样抄进来）。
- **登记表** `SourceRegistry`（`apps/server/src/subscriptions/registry.ts`，建在 `AppRuntime.sourceRegistry`）：一个来源键一个主人，`register` 认领键后 `await source.start(ctx)`，`start` 抛了就放键、错原样抛；回的把手撤登记时放键，`stopQuietly` 调 `source.stop()` 并等它落定（失败只记 warn；最多等 30 秒，到时也往下走），再收来源上下文。`stopQuietly` 仍与适配器登记表共用，但来源登记表会等它。`get` 问键，`list` 按登记先后列全部（会员档位读口用）；对外的来源视图带 `descriptor`、`searchCreators`、`fetchProfile`、可选的 `fetchVideoViews` / `fetchLiveStatus` / `liveInteractions` / `health` / `auth`，方法逐格转发以保住 `this`。内置来源由 `compose.ts`、拓展来源由装载器经 `pipeline.registerSource` 调同一个登记口（来源上下文由 `createPipelineRuntime` 建，因为作品入口、总线、关停次序都在那里）；`pipeline.dispose()` 改成异步，先停登记过的来源并等在途撤登记落定，再关作品入口。撤销登记时立即取消该来源未送出的作品，退出期间的迟到上报也不能借用重新登记的同名来源。
- **观看限制**由来源通过 `SourceDescriptor.supportsLiveAccessCheck` 声明，拓展从修订 15 起可在清单订阅段设置。面板按声明显示过滤开关，聚合中只要有成员支持就可统一设置。实际过滤读取同场 `details.isRestricted`，缺省保留已知状态，只有明确受限时才跳过推送。
- **名单**是 `sourceSubscriptionViews`（`subscriptions/source-subscriptions.ts`）算出来的，全仓只有这一个算法，每次现算、别缓存：只取身份落在这个来源上、**启用中**的订阅；`features` 是按全局默认折好的开关（聚合覆盖全局，成员再覆盖聚合），不看有没有目标；同一个人遗留的重复订阅合成一条、`features` 取并集，`monitorsLive` 取或。只有同一条订阅需要监听直播且启用了「不推送受限直播」，才为该身份标记 `needsLiveAccessCheck`。拓展适配器只转交公开字段。条目按第一次出现的先后排列。作品开关关着的人**也在名单里**（只是 `features` 里没有 `post`）：名单只按启用与否列，开着哪些由 `features` 说，「查不查」由来源照它自己定 —— B 站动态轮询的 `postAnchors` 只含 `features` 有 `post` 的人，B 站的关注同步也只对这些人做（3a-31，见下「关注同步」）。
- **「名单可能变了」**有两路：`subscription-changed`，与 `config-changed` 里 `globals` 那一档（全局特性开关变了要重算，不去列举哪个输入变了）。两路都无条件叫全部回调，宿主不替来源去重；每个回调单独 `try/catch`，一个抛了不影响排在后面的。来源自己对比新旧名单，没有进出就什么都不做。
- **上报**：`ctx.reportPost(externalId, report)` 按身份 `listByIdentity` 取全部订阅，逐条交一份 `PostEvent`（`postNoun` 取描述符的）给作品入口；没有订阅就记 debug 丢掉，来源已停下还在上报则记 error 丢掉。停用的、作品开关关着的不在这里筛，入口按订阅现折设置再查一次（这就是「核心收到上报后兜底再查一次」）。
- **问题**（3a-30）：来源把「主人该知道的事」报给核心用 `ctx.reportProblem({ externalId?, code, message, notify?, recoveryMessage? })`，好了用 `ctx.resolveProblem({ externalId?, code, notify? })`；都是 `void`。不带 `externalId` 是来源自己的问题（如请求被风控），带了由宿主（`subscriptions/source-context.ts`）按身份取全部订阅、每条各记一条（停用着的也记，一条都没有就记 debug 不收）。同一个 报的人 + 对象 + code 在问题表里只有一条，再报只换文案；`code` 要 snake、`message` / `recoveryMessage` 不能是空白，不合格的、以及来源已停下还在报的，一律丢弃并记 error（内置来源被拒就是 BN 的 bug）。`notify: true` 请核心私聊主人（由 `problems/problem-notifier.ts` 发，细节见 push.md「不走这条链的旁路」）；`recoveryMessage` 是清掉且当初真私聊过时核心发的那句，不给用通用说法；`resolveProblem` 的 `notify: false` 表示这次不是修好了、只是不再适用，不补「已恢复」。来源停下（撤登记、登记失败）时它报的整批由宿主清掉、订阅删了关于它的由宿主清，都不补「已恢复」。B 站这一支由 `bilibili/problem-layers.ts` 的分层上报器代报（风控 → 各项请求失败，同时只留最上面一层；登录掉了时两层先被压下，登录本身归宿主报）：动态轮询与直播监听都不直接碰 `ctx`，往上报器里报，来源 `start(ctx)` 的最后一步才把它接到 ctx 上、整份补报，`stop()` 第一步先摘；换语言时整份重报（只重报，不复位 `muted`，不重跑 `apply*`）。**拓展那一支** 3b-38 起与来源、适配器用同一个签名（`activate(ctx)` 上的 `reportProblem` / `resolveProblem`；来源上下文多 `externalId?`，适配器上下文多 `connectionId?`），`recoveryMessage` 与 `notify: false` 的意思同上。🔗 **现状（3b-51，10-20）：下面两处已落**：① 集成写的 `message` / `recoveryMessage` 一律平实、只写发生了什么与平台这一侧自己会怎么做（如「拉取动态失败（错误码 -352：原话），每 5 分钟会自动重试一次」），不称呼主人、不写面板哪一页、哪条指令之类宿主的界面与操作，平台的数字错误码写进 `message`、不占 `code`；私聊时宿主按口吻补完整，写者名由三个上下文入口盖进问题表的 `writtenBy`（不在 `Problem` 上），宿主直写的整句不盖；② 有登录口的来源不报登录问题，宿主订它的 `auth.onChange` 看 `AuthState` 报与清（`expired` 进表并私聊，`logged-out` 只进表，`logged-in` 清，扫码中 / 确认中 / 出错保持上一次的结论），记在来源名下，整句由宿主写并带指路（面板账号页、`login <来源>` 指令），交的是取字函数、表在换语言或口吻时重跑；报与清住 `subscriptions/login-problems.ts` 的 `watchLoginProblems`，`builtin-sources.ts` 登记来源时接上；B 站不再报 `auth_lost`，「登录掉了时把风控、请求失败压下去」的分层仍在 B 站。拓展的设置读不懂由装载器报 `settings_invalid`（记在拓展 id 名下，不私聊）。
- **「来源在跑吗」**读口 `SourceStatusReader.running(sourceKey)`（`subscriptions/source-status.ts`）只看登记表里有没有这个键，内置与拓展来源同一条。作品这一路的设置读口（`makePostSettingsReader`）用它判「来源没在跑就不推」，在入队、装配开始和异步步骤之间核对。只有「在不在跑」一个取值；3a-39 没造 `failed` / `settings-invalid` 这些取值，也没造内置来源的运行状态读口（今天没有读者，再看的时机是 3a-40 的 `health()`）。**来源在跑不等于它里面每一样都在跑**：B 站设置读不懂时来源照常在册、这个读口读成在跑，停着的那一样（动态，或定时的登录检查）在问题表里（`dynamic_settings_invalid` / `login_check_settings_invalid`）；这时动态轮询没造，`BiliSource.dynamic()` 回 `undefined`，`status` 指令的「上次抓取」写「还没抓过」，开发场景「造一条动态」抛的提示是「没登录，或动态那一格设置读不懂」。
- **会员档位读口** `MembershipTierReader`（`subscriptions/membership-tiers.ts`）：卡片预览路由与皮肤预览按档的 key 找档（`byKey`）、取最低一档（`lowest`），读的是登记表里各来源描述符声明的会员体系；B 站的描述符声明的是舰长体系。⚠️ 档的 key 上不带来源也不带体系 id：`byKey` 跨来源按登记先后取第一个，`lowest()` 只看第一套声明了档的体系，两个来源的档 key 撞名时先登记的赢（3a-42 对拍查出，3b 会员体系中立化时再动，见总计划「以后再说」）。
- **B 站的动态轮询**由 `bilibili/source.ts` 在 `start(ctx)` 中启动。动态设置无效时报 `dynamic_settings_invalid`，改好保存后启动。运行时通过 `updateSettings` 更新轮询间隔和时区。
  - `postAnchors` 是唯一的订阅进度表，按 UID 记录 `ctx.subscriptions()` 中 `features` 含 `post` 的创作者。每人从启用时开始判新，退订、停用或关闭单条或全局作品开关都会删除这份进度，再打开不补推关闭期间的作品。名单重算时保留仍在表中的进度。具体的同秒判新和中断恢复见[推送链路](./push.md)。
  - `syncSubscriptions()` 对齐名单，增删时保留正在运行的定时任务。名单清空则停掉任务、作废在途轮次，保留账号的退避计时。启动、登录恢复和退避到期通过 `restartDetector()` 重读名单。所有自动调度统一由 `reconcileJob()` 检查启停状态、登录、退避和名单。
  - 暂时掉线保留每位创作者的进度，登录恢复后重新读取关注流。来源调用 `stop()` 时清空进度、解除登录监听、取消退避，旧轮次及排队的手动检测随之失效。
- **关注同步**（B 站这一支）：动态走 B 站的关注流，没关注就收不到，所以关注只为动态；直播用不着。**谁要关注**由 `bilibili/follow-sync.ts` 的 `watchFollows` 从 `ctx.subscriptions()` 里定：只取 `features` 含 `post` 的人，与动态轮询的 `postAnchors` 同一个判据；同一个 `externalId` 的遗留重复订阅只发一次请求。只开直播的、停用的订阅既不查关注关系也不补关注；BN 只补关注、从不取关。**什么时候跑**：① 来源开机，已登录才跑全量；② `auth.onChange` 从非登录恢复成 `logged-in` 时跑全量；③ `onSubscriptionsChanged` 到了就重算关注集合，只对相比上一次**新进集合**的 `externalId` 跑一轮。订阅被启用、作品开关打开、全局作品开关打开、订阅覆盖被清掉而全局开着，以及新建订阅，都会经过第 ③ 条；从关注范围离开的人按「不再适用」清掉他的 `follow_failed`。没登录时只更新集合、不发请求，登录恢复那一轮补上。**新建订阅**（`POST /api/subscriptions`）不在路由请求里当场关注，回应也不带关注结果；名单变化后由 B 站来源异步补。整批关系查询先查再只补缺的，稳态下没有写请求；批查回 `unauthorized` 整批跳过、不降级，单个补关注回 `unauthorized` 也停下这一轮，其他批查失败才降级为逐个幂等补关注。失败报 `follow_failed`（带 `externalId`、挂在那个人的订阅上、`lasting: true`、只进表）；补成功或查到已关注就清掉，问题句仍是「未关注该 UP —— 收不到动态（原因）」。`followed` / `followError` 不再存任何地方；订阅列表回应用 `problems` 通用显示挂在每条订阅上的问题，`problems-changed` 到了面板重取订阅列表。

## 资料与头像

**变更提醒**按来源声明的能力展示。个人资料、直播间资料的总开关各自批量切换可用子项，只支持一项时直接显示该项。订阅的 `pausedChanges.defaults` 和 `pausedChanges.targets` 分别记住默认设置和各自定义目标暂停前的选择，聚合编辑同样按成员保存。恢复时只启用来源仍支持的项目。逐项关闭最后一项后，若该目标已无路由且没有暂停前的选择，`pausedChanges.targets[targetId] = []` 保留绑定。再开总开关会全选该组可用子项，显式移除目标才解除绑定。监听和投递仍按七项独立的特性开关和路由判断。旧目标只有在勾选全部旧订阅项且没有附加项覆盖时才跟随新增项目。

个人资料使用 `fetchProfile`，固定房间资料经 `reportLive({ kind: "room" })` 独立上报，不创建直播场次。七项各自记录首次有效值。关闭某项、停用成员或暂停聚合会撤销对应的记录，恢复时不追发。持续启用的项目跨重启继续比较。资料快照和首次比较基线一起落盘，成功后才更新内存并判断是否推送。写入失败时保留上次成功保存的值，等下次取得该项资料再比较。

开始拉取个人资料或收到上报时，按项记下当前启用周期。重新开启后，旧请求的结果不能建立或覆盖新一轮的比较值。来源返回的缓存粉丝团名仅供展示，只有本次查询确认的名称参与比较。头像和固定封面的版本各自与图库引用分开记录，下载失败后补图不重复提醒。

B 站来源只在同一身份至少有一条启用中的订阅开了封面提醒时，经 `ctx.fetchImage` 抓取主播设置的固定封面。来源按身份复用同一版本的下载和图库引用，图床或签名变化不影响版本。上报只带 `coverRevision` 和 `cover.ref`，抓图失败时只带版本，下轮重试。该身份关闭封面提醒或来源停止时，来源清空对应的内存缓存，恢复后首次刷新重新抓图。直播卡的封面和实时截图仍独立选取。

**资料缓存**是 `SubscriptionStateStore`（`apps/server/src/runtime/subscription-state-store.ts`，`<数据根>/runtime/subscription-state.json`，按订阅 id）里的 `cachedProfile: CreatorProfile { name, avatar?, bio?, followers?, fanClubName?, refreshedAt }`。它**不是配置**：写它不发 `config-changed`（那一档会重建路由表、通知拓展、让来源 reconcile），面板看得见的名字 / 头像 / 粉丝变了才经 `runtime/profile-cache.ts` 合并发 `subscription-profiles-changed`。`GET /api/subscriptions` 在 `subscriptionView` 里把它 join 进 视图。

| | B 站 | 拓展 |
|---|---|---|
| 新建时 | 路由调 `ProfileRefresh.refreshSubscription` 立刻经来源 `fetchProfile` 刷这一条，失败不回滚新建 | 面板把解析门里挑中的候选（`{ id, name, avatar?, fans? }`，头像是 data URL）预填成 `SubscriptionCreateRequest` 的 `cachedProfile { name, avatarUrl?, followers? }`，随 `POST /api/subscriptions` 交进来（data URL 是个网址，所以放 `avatarUrl`），`seedExtensionProfile` 经资料缓存写口的 `seed` 种资料：排在同一条队里，轮到时还没有资料才种、头像这时才存进图库；拓展收到新建通知就先报了的不动 |
| 之后 | `ProfileRefresh` 按 `profileRefreshCron` 经登记表调各来源的 `fetchProfile` 刷新启用中的订阅；B 站通过 WBI 空间资料获取名字、头像和签名，用返回的有效房号补齐订阅的房号缓存，另查关系统计获取粉丝数（失败时保留已有数值，不写新样本），开启粉丝团名称提醒时按需查询粉丝牌名，其他时候从来源自己的 `ctx.state` 带入 | 拓展实现 `fetchProfile` 时也走这条定时刷新；没实现就靠 `ctx.reportProfile` 主动报送。两条来路写同一份资料缓存，资料缓存与时序进同一份 `followers-refreshed` 快照。事件里带的作者只上卡、不改资料（决策 54） |
| 头像存的是 | `avatar`：抓进图库的引用；头像来源地址与引用记在 B 站自己的 `ctx.state` 的 `profile:<uid>`（`bilibili/profile.ts` 的 `syncProfileAvatar`：480 宽、第一帧、webp 的缩放版，缩放版抓不到不回退原图）。只给订阅名单里的人抓头像、写状态；地址与引用没变就不重抓。核心资料缓存不存 `avatarUrl` | `avatar`：图库引用 `ImageRef`，面板从 `/api/images/<ref>` 取；没有头像就**缺着 `avatar`**，不写空串。**卡片也读它**：动态与直播出卡时按订阅 id 读 `cachedProfile.avatar`（缺键就是没有），动态外层作者、开播 / 直播中 / 下播、会员、醒目留言卡的主播头像都读这一格，出卡时零网络 |
| `followers` | 资料刷新来的粉丝数 | 可缺 —— 缺了写 0 就是在面板上印一句「0 粉丝」的假话 |

**资料的落盘**：拉来的资料与 `ctx.reportProfile` 报来的资料共用 `runtime/profile-cache.ts`：给了哪格改哪格（简介 `bio` 给的是空串就缺这一格），头像没给就沿用并 `keep` 续期，`refreshedAt` 每次更新。报来的资料由 `runtime/reported-profiles.ts` 接；宿主在来源上下文按身份只交给启用中的订阅，订阅刚删时报上来的不再种，涉及同一订阅的上报按到达顺序写入，不相交的上报并行。新建时种资料（`seed`）与写入共用按订阅 id 排队的缓存。面板看得见的名字 / 头像 / 粉丝**真变了**才发 `subscription-profiles-changed`（250ms 窗口合并）。

**拓展订阅的头像在图库里**（决策 49；进图库见 ADR-0022 决策 9 下 10-04「⑳ 开片」的 🔗）：资料缓存里 `avatar` 是 `ImageRef`（`<sha256>.<ext>`），面板走图库的同源读口 `GET /api/images/<ref>`（`apps/web/src/utils/creator-display.ts` 的 `profileAvatarUrl` 是唯一的取址处：有 `avatar` 走读口，没有退首字）。

- 两条来路最终都引用 `runtime.profileImages`（图库的存图口，资料缓存登记成引用方后才拿得到，装配在 `runtime/bootstrap.ts`）：新建订阅时，面板交的 data URL 在路由层过 `decodeSubscriptionAvatar`（`runtime/subscription-avatar.ts`），128 KiB 封顶、只收 png / jpeg / webp、魔数得对得上声明；`ctx.reportProfile` 交的头像已经是来源先经 `ctx.storeImage` 存好的图库引用，`reported-profiles.ts` 不再收字节。头像不收 gif、不收 SVG；图库自己再按嗅探认格式。
- 图按内容起名：同一张图再报一次引用不变（面板地址不变，浏览器缓存照样命中）。没给头像时沿用旧的引用 —— 沿用也是「抄引用」，先 `keep` 续期；图已经不在了就缺着 `avatar`，不留悬空的引用。
- **没有「删订阅顺手删头像文件」这一步**：订阅被删，资料缓存里没了这一条（`ProfileRefresh` 听 `subscription-changed`、开机 `pruneOrphanSubscriptionState`），头像不再被引用，由图库清扫（每 6 小时加开机，过了 24 小时宽限期）收走；另一条订阅还引用着同一张图时不收。资料缓存仓的 `listImageRefs()` 交名单，没载入就被问会先载入再答。
- 出卡时 `/api/images/<ref>` 截图加载不到：拓展作品卡与拓展直播卡的头像是图库引用，出图器经注入的 `resolveImageRef` 读字节转 data URL（作品与直播都在 `extensions/extension-source.ts` 先翻成核心形状，直播详情再由 `live/live-card-input.ts` 的 `liveCardInputFromDetails` 转成卡输入；事件带了头像引用就优先用它，没带用资料里的引用，哪儿都没有就没有头像、头像块收起，决策 54 / 68，ADR-0021 决策 22 下 10-05 的 🔗）；锐评卡（`stats/roast-deliver.ts`，B 站与拓展同一条路；资料里还没有 `avatar` 就没有头像、画首字母圆牌）图只认字符串地址，用 `images/profile-avatar.ts` 的 `readProfileAvatar` 读字节、`imageDataUrl` 转 data URL。拓展作品与直播卡上作者名和模板 `{name}` 走 contract 的 `displayNameOf`：事件里的作者名 → 资料名 → 身份标签（别名 `name` 已退役）；面板上标「备注」的 `notes` 是自由文字，**不当名字用**（决策 77）。
- 历史行的头像快照 ⑳d 起叫 `avatarSnapshot`、只装图库引用：拓展行写行时抄资料缓存里的 `avatar`（历史仓先续期，续不上不写这一格）；B 站行同样抄资料里的 `avatar`（B 站头像进图库后；资料里还没有 `avatar` 的行缺着，面板退到订阅现在的头像〔`profileAvatarUrl`〕）；过了保留期的行面板也不用快照。

**显示名与颜色**（`apps/web/src/utils/creator-display.ts`）：

- `displayName`：经 contract 的 `displayNameOf` 取非空资料名，否则经 `subscriptionIdentityLabel` 生成身份标签：描述符有 `externalIdNoun` 时用「叫法 + 原始 externalId」，否则用「来源 label · 原始 externalId」。未知来源回退来源键；不把数字字符串转成数值，复制与 CSV 同样保留前导零。
- `subscriptionColor`：**颜色跟着人走**，经公共身份取色函数生成；删了再加颜色不变。历史行 `historyRowColor` 同一条规矩。
- 历史与时间轴：非空事件快照 → 非空资料名 → 公共身份标签；合法名字保留原有空格。
- 平台名与徽章：`apps/web/src/pages/subscriptions/subscription-source.ts` 的 `subscriptionPlatformOf` 统一投影 `GET /api/sources` 的当前描述符与状态。来源表只有一项且包含此来源时不画徽章；多项、表未知或条目缺失时画。缺条目明确显示来源未安装；表尚未知时不猜成未安装。能力只取 `supportedFeatures` / `supportedExtras` 的声明，缺省为空；`has` 缺省不猜可用。
- `GET /api/sources` 的 `SourceEntry.descriptor` 下发完整 `SourceDescriptor`，包括会员体系 `membershipPrograms`（体系 id、档位 key 与实际 rank、图片引用或 URL）和可选附加项 `supportedExtras`。拓展清单仍不接受这两项。宿主按拓展声明的作品和开播能力提供对应的 @全体 开关，投递时读取这条订阅及目标的设置和机器人的发送能力。
- 规则、卡片与订阅弹层按当前描述符露能力。会员以 `program.id` 与 `tier.key` 两层索引，固定档位按实际 rank 排序，最低档无需从 1 开始；`custom` 与空档位只编辑体系默认文案及图片，不造档位门槛。卡片会员预览要求来源运行中且有可枚举档位，全家福跳过不可用的会员卡后继续其他卡种。
- 来源或语言刷新只更新显示与能力，不清未保存草稿；隐藏的未知体系、档位、附加项与路由原样保留。显式删除使用 JSON Merge Patch 的 `null`，省略表示不改。CSV 按实际导出行涉及的来源选叫法：单来源取描述符，混合来源用中性列名。

## 订阅源拓展

### 清单 `contributes.subscription`（决策 5 / 16 / 51）

schema 在 `packages/internal/src/schema/extension-manifest.ts`，接受 1.0 契约的严格清单，使用群聊作品或来源账号的拓展须声明小号 1。样板是 `extensions/fake-source/`（开发用假源：解析门现编候选，页上的动作按钮经 `reportPost` / `reportLive` / `reportProfile` 造五种上报，外加坏图、多一格两种反例；3b-46 起还有五种正文片段的作品、四层问题上报、`fetchProfile` / `health`，并兼一个假平台适配器，按钮与行为见它的 README）。

- 订阅段直接摊平：`label`（全名，平台选择那一排）、`shortLabel?`（≤8 字，卡上的方章）、`color?`（只收 hex）、`icon?`（图片 data URL，判据与设置项选项图标相同，不可译）、`postNoun?`（作品叫法，缺省使用当前界面语言的中性词）、`creatorNoun?`（创作者叫法）、`externalIdNoun?`（外部 id 叫法）、`displayIdNoun?`（展示账号叫法，契约1/2起）、`externalIdRegex?`（外部 id 的正则源码）、`searchAccepts?`（`id` / `link` / `name`，非空且不重复；搜人提示由 contract 的公共函数拼）。公共描述符可带会员与附加项，当前拓展清单仍不接受 `membershipPrograms` / `supportedExtras`。
- `supportedFeatures`：`post` / `liveStart` / `liveStreaming` / `liveEnd` 的非空、不重复子集 —— **这就是能力声明**。声明 `liveStreaming` 必须同时声明 `liveStart` 与 `liveEnd`，且来源要实现 `fetchLiveStatus`；没声明 `liveStreaming` 的不自动获得周期直播。面板与服务端直接读这一格。
- `featureHints?`（4-27）：`Partial<Record<FeatureKey, string>>`，键可用全部 8 个领域特性，但不扩大上述四项能力。清单拒空串、纯空白、未知键与非字符串；非空原文保留首尾空格。`$manifest.contributes.subscription.featureHints` 按键取当前语言 → 简中 → 英文 → 清单原字，坏译文逐条丢弃。公共来源表透传提示，订阅详情总开关与目标自定义矩阵只用它覆盖小字，不生成特性、路由或运行态；未校验来源的空白提示按缺省。缺省时作品 / 醒目留言使用中性提醒，会员串实际 rank 排序的档名，下播串「下播卡片」与已声明附加项；开播与周期直播沿既有说明。B 站两项提示在访问描述符时取当前翻译。两处共用提示行自然换行、无空格长词可断行（`c185aa777` 修复首轮390宽截断）；统筹独审与整轮11组Chrome通过。UpDialog能力 / 运行态为实际真页操作，规则页只作全局页冒烟；按来源规则节显隐由 Rules.extension-subs / section-scope 自动测试负责。HTTP fixture不证明落盘或真实拓展装载，验收边界见 phase-4-plan 的4-27完成记录。
- `cardSkin?`：自带皮肤目录（决策 13 / 14，⑤ 施工）。
- 拓展来源的描述符就是这一段（去掉 `cardSkin`）：`manifestSourceDescriptor`（`apps/server/src/extensions/extension-source.ts`），登记来源与 `GET /api/sources` 共用 —— **只从清单来、不问代码**，所以拓展停着也画得出订阅是哪个平台的（决策 41）。面板读来源表（`hooks/useSources.ts`），不读拓展表；拓展表 `ExtensionEntryView` 上没有订阅那一格。清单与描述符逐格相等由 `packages/internal/src/extension/manifest-shape-pin.ts` 钉着。

### 契约档位与契约小号（决策 18 / 59）

- `EXTENSION_API_RANGE = { min: 1, current: 1, revision: 15 }`。按实际使用的能力声明修订号，省略按 0。安装、发现、装载与市场共享版本判断，包内清单仍需通过 1.0 的严格校验。同号旧格式解析失败记 `unreadable`，旧 2/3 大档记 `incompatible`。[修订号能力表](../../packages/extension/DEVELOPMENT.md#版本与工程)
- 公开 SDK 首版的开发契约为 1/0；同为1/0的开发包无法按数字区分，不保留旧格式兼容。以后正式发布后的契约演进仍须回ADR-0019决策59审议，不能用本片起号规则替未来变更默认豁免。
- 守卫 `packages/internal/src/schema/__tests__/extension-contract-shape.test.ts`：当前清单、译文、视图、当前的三种上报、搜人候选、直播拉取结果与来源健康这几份 zod 转成 JSON Schema 算摘要，与 `PINNED_REVISION` **成对**钉住，形状一动就红，报错里写着该怎么改（发过版 → 抬小号 + 更新摘要与 `PINNED_REVISION`；没发版 → 只更新摘要；新摘要照 Received 填）。以后加一份拓展交给 BN 的 schema，就往它的 `CONTRACT` 表里加一行。
- ⚠️ 守卫**看不见的**：`refine` / `superRefine` 里的规矩、`checkExtensionReport` 的逐格丢弃/截断、ctx 多一个方法（纯 TS）。放宽这些同样要抬小号，自己想。
- 给拓展看的上报类型从核心域模型按白名单推导，与 zod 同在 `packages/internal`；`packages/internal/src/extension/manifest-shape-pin.ts` 会双向严格相等地钉住推导类型与 zod。第 2 版的上报 schema 与对应镜像已删。

### 注册、解析门、新建

- **注册**：`ctx.registerSource(def: SourceDef)` → `SourceHandle { dispose() }`（契约本体在 `packages/internal/src/extension/index.ts`，门逐个转给拓展）。只认当前严格清单、且清单开了订阅源这一口；一个拓展只注册一个平台（决策 9）；收摊时摘掉。登记是异步的，装载器在 `activate` 之后等它落定；`start` 抛了就是这次加载失败。拓展来源由 `createExtensionSource` 包成核心 `Source` 后登记进 `SourceRegistry`；「哪些拓展是订阅源」仍从清单读（`/api/ext` 每行的 `subscription`）。
- **搜人** `GET /api/sources/:sourceKey/creators?q=`（`apps/server/src/routes/sources.ts`，决策 11 / 52；4-15 起所有来源同一口，旧的 `/api/ext/:id/lookup` 与 `/api/subscriptions/search`、`/lookup` 删了）：只在 `/api/*` 下、吃面板鉴权（来源拿主人的登录态去平台查人）。路由经 `PipelineRuntime` 的 `searchCreators` 调登记表里的来源，与取资料、查直播状态共用同一来源的串行闸。来源交候选 `{ externalId, name, avatar?: ImageRef, bio?, followers? }`，最多 10 条（拓展的另过 `ExtensionCreatorCandidatesSchema`：`externalId` 不重复）；B 站把候选头像按头像那一档抓进图库。面板收到 `CreatorCandidateView`，头像由图库引用读回 data URL。失败各有码与原话，来源的码原样回：不在册 `not_found` 404；风控 `rate_limited` 429；没登录 `unauthorized` 403；15 秒超时 `timeout` 504（来源收到的 `signal` 同时中止）；来源抛了 `unavailable` 503；候选不合规矩 `invalid` 502 并点名原因；推送链路还没挂上 `unavailable` 503。
- **新建**：面板只在至少一个订阅源**在跑**时出平台选择（`runningSources`），否则与只有 B 站时一模一样。`POST /api/subscriptions` 带 `kind: "extension"` 且 id 是新的 → `createExtensionSubscription`：`extensionId` 得是**装着的**当前契约订阅源（不要求在跑，`subscriptionSourceRefusal`），同拓展同外部 id 已有就 409，建完拿候选种资料与头像。已有的拓展订阅整份 POST 回来改照常走通用那条路，身份几格改不动。
- **拓展读自己名下的订阅**：`start(ctx)` 拿到的 `ExtensionSourceContext.subscriptions()` 现读，条目是 `SourceSubscriptionView { externalId, features, monitorsLive }`：只列启用中的、不带订阅 id，同一人的重复订阅合成一条、`features` 取并集；`onSubscriptionsChanged` 挂在 `config-changed "subscriptions"` 上（`index.ts`）。别缓存 —— 变更通知是拿来做动作的（补新订阅的基线），不是拿来刷缓存的。

### 拓展停了之后（决策 10 / 61）

订阅**保留**，只有主人手删才删：面板置灰、写「××拓展没在跑」（`pages/subscriptions/SubscriptionCard.tsx`；没装时拿不到名字就写拓展 id），卸载确认框写「有 N 条订阅会保留（暂停）」（`pages/ExtensionDetail.tsx`）。不轮询不推送（轮询本来就是拓展做的）；ctx 收摊那一刻发 `extension-stopped`，之后它的上报一概拒，在播表清掉它名下的；仍在排队或读图、还没交给核心的作品也丢并记 debug，已经进 `PostQueue` 的作品由来源登记表判没在跑后丢弃，出卡、点评之后发送之前仍会回问（决策 61）。等待中的断流接续与下播卡同样作废。开回来自动恢复，在播靠直播状态上报或 `fetchLiveStatus` 接上。

## 上报（决策 4 / 7 / 53–62）

三个方法：`reportPost`、`reportLive`（`start` / `status` / `end` 三种信号）、`reportProfile`。前两者可触发推送，资料只更新缓存。字段表是 `packages/internal/src/schema/extension-report.ts`。

一条上报在 `extensions/extension-source.ts` 的 `createExtensionSource` 里走：核外部 id → 核清单声明的种类（作品要 `post`；直播开播 / 下播要对应事件，状态要声明开播或下播之一；资料总收）→ `checkExtensionReport` 核形状并丢坏的可选格 → 带时区的 ISO 时刻统一成 UTC ISO、图库引用补作品图的宽高与动图标记、作者缺名补资料名或身份标签、下播缺 `endedAt` 取到达时刻 → 交核心 `SourceContext`。宿主按同一来源的到达顺序校验。被拒与丢格走「上报出入」，**不上总线**。

`extensions/extension-report-queue.ts` 按创作者分开交付。每位创作者有两条互不等待的队列。

- 作品按上报到 BN 的顺序读图、交给核心，再按身份展开进 `PostQueue`。每个来源的作品图片并发读取上限与单个图集的图片上限相同（`SUBSCRIPTION_POST_IMAGES_MAX`，当前为 30 张）。创作者不再有启用作品的订阅时，排队和读图中的旧作品失效，重新开启后从新上报开始。
- 直播信号、互动和资料按到达顺序交给核心。直播查询返回前等该创作者已上报的直播信号交付，不等作品读图。直播进 `LiveSessionEngine`，资料交 `runtime/reported-profiles.ts` 异步写入。

| 情况 | 结果 |
|---|---|
| 有 BN 不认识的字段 | **整条拒** —— 只可能是拓展把要的小号写低了 |
| 必填缺了 / 坏了 | **整条拒** |
| 认识的选填格值坏了（图库引用格式不对、数为负、超长） | **只丢那一格**，其余照收 |
| 作品正文（`text`，10000 字）/ 视频标题（`video.title`，256 字）超长 | **截到上限收下**（截在字符边界上，不劈开 emoji），问题框记一句「已截断」—— 屏蔽、出卡、点评看的都是截下来的那段（决策 59 的 09-24 🔗） |
| 报了清单没声明的种类 | 整条拒 |
| 外部 id 不是 1–256 字的字符串 | 整条拒 |
| 外部 id 不在名下（多半是订阅刚删） | 忽略、正常 resolve，只记 debug |
| 名下订阅都停用了 | 事件、直播状态与资料都不往下发，也不进首页在播 |

- 上报一律返回 `void`，被拒也不回话。拒与丢格都从**唯一**的出口 `recordDiscrepancy` 走：日志一行 + `onReportDiscrepancy` → `extensions/report-discrepancies.ts`（每个拓展最近 20 条、只在内存、卸载清空）→ `ExtensionEntryView.reportDiscrepancies` → 拓展详情页「上报出入」框（决策 60）。种类是 `post` / `live` / `profile` / `problem`；问题上报被拒也进这张表。不私聊主人。
- 施工定下的数：上报时刻一律是**带时区的 ISO 8601**（宿主进门统一成 `Z` 结尾的 UTC）；图先由来源经 `ctx.storeImage` 存进图库，上报只交 `ImageRef`，作品图最多 30 张；作品正文 / 视频标题超长时截断收下，认识的可选格坏了只丢那一格（拉取式直播状态、取资料同一套）；话题与富文本按 `extension-report.ts` 的形状核，片段拼起来对不上正文就丢 `richText` 并记进「上报出入」。
- 🔴 **判新归拓展，BN 不兜底**（决策 53）：不判新、不按作品 id 去重、不限流，报什么收什么；开机第一轮只记基线不报是拓展自己的事（假源照这条写）。
- 今天的消费者：
  - 作品推送：`createExtensionSource` 把上报翻成 `PostReport`，再交核心来源上下文的 `reportPost`；后者按身份展开成每条订阅的 `PostEvent` 并交 `PostQueue`（与 B 站动态同一个入口）。入口再判订阅在、启用、作品开关开着、来源在跑，然后跑与 B 站动态同一份 `deliverPost`：`filterPost`（关键词 / 正则 / 白名单加四个类型开关，对拓展作品和 B 站一视同仁）→ 出卡 → 点评 → 按版式组装消息 → 推送。推出去之后落历史的拓展行、可以人工重推；途中意外抛错只记日志不重试（决策 77）。细节见 [push.md](./push.md) ①。
  - 资料落盘（`runtime/reported-profiles.ts`，收 `reportProfile` 校验后的资料）。
  - 直播场次：`createExtensionSource` 把 `reportLive` 的三种信号翻成核心 `LiveSignalReport`，交来源上下文的 `reportLive`；B 站与拓展随后共用 `LiveSessionEngine` 与 `LiveTable`。`live/live-table.ts` 的 `LiveTable` 只记在播行；场次每一次变化由场次引擎发 `live-session-changed`，面板从 `push-events` 收帧后失效重取或在播行就地补格（3b-23）。断流接续由场次引擎管理。`live/live-push.ts` 决定推送时机，`live/live-card-delivery.ts` 按订阅排队发送（决策 57 / 58 / 61 / 67）。周期「正在直播」只经核心的 `tick`（核心按每一场的开播时刻计时、调来源的 `fetchLiveStatus`，还在播且这条订阅开着 `liveStreaming` 才推；推送这头没有自己的计时，也不记「跳过一轮」；声明了开播 + 下播的拓展来源登记时必须交 `fetchLiveStatus`，不交这次加载失败）；重启补报要 `liveStart.catchUpOnBoot` 且开播开着；拓展停了 / 订阅停用 / 三个直播特性（开播、正在直播、下播）都关，周期推送与等待中的下播卡作废、不补推。
- 相关事件 `subscription-profiles-changed` / `live-session-changed` / `live-viewers-changed` / `extension-stopped` / `extension-report-discrepancies-changed` 的语义见 [events.md](./events.md)。B 站与拓展的在播都走同一组中立场次事件；会员与醒目留言走回调、不开总线事件，互动汇总随场次结束帧交统计（3b-23）。资料变了**不发 `config-changed "subscriptions"`**。

## 高级规则与女仆查订阅（决策 64）

- **高级规则「按订阅定制」**由 `apps/web/src/pages/rules/section-scope.ts` 的 `subscriptionRuleScope` 从来源声明推导可编辑字段。`sections.tsx` 生成导航，各业务的 `*Rules.tsx` 处理全局设置和订阅覆盖。分类标记、表单和恢复继承使用同一份字段范围。
  - 全局和每条订阅都有独立的「推送时段」，只读写 `schedule.quietHours`。订阅缺少该字段时继承全局，空数组表示不免扰。编辑直播设置时保留原有的免扰配置和继承关系。
  - 声明作品后可配置过滤、图集和作品消息。直播文案按开播、直播中、下播分别显示。启动补报跟随开播，周期间隔跟随直播中，断流接续跟随下播。
  - SC 金额、会员体系和固定档位各自判断。有直播设置但没有可调门槛时显示「直播设置」。下播词云和总结分别看 `supportedExtras`，特别关注分别看 `viewerChat` 和 `viewerEnter`。
  - 关闭单个分类时保留当前来源不可编辑的历史字段。消息版式按契约整份覆盖，编辑时只显示适用的版式。明确移除整条订阅的个性化配置仍会清除该页拥有的覆盖项。
- **女仆查订阅**：`apps/server/src/ai/read-only-tools.ts` 的 `buildAiSubsView` 按订阅 `id` 为键收两支，停用的不进。B 站条目带 `uid`；拓展条目带平台名（`extensionPlatformLabel`：清单 `label` → 拓展名 → 拓展 id）与外部 id，工具那头据此不拿它去问 B 站。「女仆查直播状态」经 `LiveNowReader`（接线处叫 `liveNow`）对所有订阅都从在播表回答；来源没在跑时答「不知道」。

## 要改的时候

| 想干的事 | 动哪儿 / 注意什么 |
|---|---|
| 加一个平台 | **写一个订阅源拓展，BN 不动**（决策 65）。三条边界：契约只有通用的格（平台多出来的东西由 BN 加格、抬契约小号，拓展不能自己声明字段）；平台专属的玩法第一版不开（决策 5）；决策 64 列的那几样只属于 B 站 |
| 往契约里加东西（事件表一格、ctx 一个方法、一种积木、清单一格） | 改 `packages/internal` 的 zod + 同一包里的推导类型（shape-pin 会逼你两边一起改）；BN 发过版就抬 `EXTENSION_API_RANGE.revision`；更新契约形状守卫的摘要。漏了抬小号，老 BN 会照装新拓展、再把它报的东西整条拒掉 |
| 加一处要遍历所有订阅的地方 | **所有来源都处理**；只该认 B 站的就按 `subscriptionIdentityOf(sub).sourceKey === BILIBILI_SOURCE_KEY` 过滤并写一句为什么；绝不拿外部 id 去问 B 站 |
| 按身份找订阅 | 按 `identity` 两格比（`sameIdentity`），或两层 map、不拼串；「先认订阅 id、再认人、绝不跨来源」（`target-scope.ts` / `subscription-lookup.ts`） |
| 给订阅挂新的运行期数据 | 按订阅 id 存；高频写的别进配置（`config-changed "subscriptions"` 会整条重建），照 `SubscriptionStateStore` 另存；删订阅时的清理听 `subscription-changed` 的 remove |
| 改订阅的 schema | 新格要选填或带默认值；改了盘上的形状就抬迁移修订号（开发期）或在迁移器里加一步（发版后）—— 回退读的是旧的数据代，不再要求新旧载荷读同一个文件（ADR-0022） |
| 改拓展作品怎么推 | 入口在共用的 `PostQueue`（`posts/post-queue.ts`）、步骤在共用的 `deliverPost`、设置在共用的 `postSettingsOf`（都见 [push.md](./push.md)）；拓展这头只有 `extensions/extension-source.ts` 的 `createExtensionSource` 收外来数据并翻成核心形状，`packages/internal/src/schema/extension-report.ts` 与 `packages/internal/src/extension/manifest-shape-pin.ts` 管形状与推导类型 |
| 给来源接口加一个成员，或让核心多给来源一种待遇 | 进程内对拍（守卫 21b，`apps/server/src/__tests__/in-process-source-parity-e2e.test.ts`）会拦：成员表是 `as const satisfies Record<keyof 接口, …>`，加成员类型检查就红，必须来补一行指向管着它的对拍行。**加一行对拍**：在夹具 `apps/server/src/__tests__/support/in-process-source.ts` 的假来源上补这条能力（它只实现中立的 `Source`、键 `acme.inprocess`，夹具不许 import `bilibili/`）→ 在测试文件的 `PARITY_ROWS` 里加 `{ id, title, checked: true }`（id 接着 P20 往后排）→ 写一条按内容断言的用例，结尾调 `drove("Pxx")` → 把成员表里相关成员指向它 → 「清单自己」一组里写死的条数与 id 序列（总 38、对拍 20、不开 18）跟着改 → **验红**：真把核心里这条能力对应的那一处改坏跑一次，用例必须红，用例前写一句改坏的是哪处。**这能力今天拍不了**：在 `PARITY_ROWS` 里加一行 `checked: false`，写清 `waitsFor`（等哪一期）与 `reason`，条数自检跟着改。**把名单里的一行转成对拍**（标 3b 的行 3b 出期时要做）：该行改成 `checked: true`、去掉 `waitsFor` 与 `reason`、补用例。 |
| 让拓展订阅也走某个 B 站功能 | 先看决策 12 / 63 / 64 有没有定过；过滤（关键词 / 正则 / 白名单与四个类型开关）对所有平台一视同仁（ADR-0021 决策 43，取代了决策 70 里「类型开关只对 B 站」那半句） |

🔗现状（4-55，2026-10-31）：IntegrationContext新增timezone():string与onTimezoneChanged(fn:()=>void):Disposable；内置、拓展activate、来源和适配器均经同一宿主读源获得。值真变才通知，订阅不补叫、相同值不叫；回调同步抛错或Promise拒绝都隔离。来源订阅随来源收回，适配器订阅随本次登记收回，父集成停下全部收回；重新启用现读最新值。B站动态cron与工具经共同ctx读取，BiliSourceDeps不再有私有时区参数。当前新契约1/0，旧provides/旧嵌套/混合格式严格拒收，拓展AI/链接/互动登记开放范围不变。
