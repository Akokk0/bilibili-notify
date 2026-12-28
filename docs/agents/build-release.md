# 构建与发布参考

工具链、分支模型、Docker 镜像与 tag 方案。CLAUDE.md 的渐进式披露目标之一。

## 工具链

Node 版本见 [`.node-version`](../../.node-version)。Vite+ 与 pnpm 分别读取根 `package.json` 的 `devDependencies.vite-plus` 和 `packageManager`。

- **vp pack** —— 每个包只构建成 ESM(`.mjs`)+ 声明文件(`.d.mts`);消费方全是 ESM,CJS 产物随 koishi 插件一起退场
- **Vite+** 用 `vp run check` 运行 Oxfmt（Tab 缩进、100 列）、Oxlint 和 CSS/JSON 检查。配置在根 `vite.config.ts`。用 `vp run check:fix` 自动修复格式和可安全修复的 lint 问题。类型检查单独运行。
- **静态文件** 用 `vp run check:static` 检查 JSON 重复键、CSS 重复声明、未知属性与静态值。同名 CSS 属性用于兼容回退时，在两条声明之间写 `/* fallback */`。带浏览器前缀的回退值自动识别。只查改动时，用 `vp check <文件…>`，再对 CSS 和 JSON 用 `vp run check:static <文件…>`。
- **Lefthook** 随 `vp install` 安装。pre-commit 只对暂存文件运行 `vp check --fix`，另从暂存区读取 CSS 和 JSON 做静态检查，并检查本机绝对路径。commit-msg 继续用 commitlint 校验 conventional-commits。
- **Vitest** —— 单测(`vp test`)
- **发版** —— 无版本编排工具(changesets 已弃用),宿主成品与开发工具分别按发行定案走npm;独立端由 git tag `v<VERSION>` 驱动(见下)

## 共享发行门禁（`gate.yml`）

CI、本体、开发工具和官方拓展发行都调用 `.github/workflows/gate.yml`。同一 SHA 的调用在 GitHub 排队。第一个调用运行静态检查、构建、类型检查和测试，后续调用从 Actions 核实同仓同提交的真实分片汇总。失败、取消、跳过或查不到记录时重新执行门禁。PR 独立验证合并结果。

| workflow | 结构 |
| --- | --- |
| `ci.yml` | 推送到 `dev` 或 PR 指向 `dev`、`main` 时运行 `gate` |
| `npm-release.yml`（本体） | 标签推送走 `gate` → 应用内更新。手动补发按同一标签的门禁结果执行所选产物 |
| `tooling-release.yml`(SDK 与创建器) | 手动触发，`gate` → `build` → 按需 `publish` |
| `extension-release.yml`（官方拓展） | `gate` → 构建 ZIP → 发布版本资产 → 发布签名索引 |
| `revoke-update.yml`(撤回坏版本) | **不过门禁** —— 它一行代码都不发,只把渠道清单指回一个**已经发布过**的载荷(那次发版已经过过门禁)。给一件几十秒的急事加十几分钟没有意义,而且门禁红了也不说明这次撤回有问题。 |

**每条发布路径都过门禁,门禁不绿就不发。** 抽成 reusable workflow 是因为门禁是「这份代码能不能发出去」的判据 —— 各自维护的副本迟早会飘,而飘的方式一定是某条发布路径悄悄少了一项检查,且发布 workflow 还是全绿的。加新检查只改 `gate.yml` 一处。

仓外装包测试从空工程执行离线安装。新机器按主仓锁文件安装后，还需要为这些工程解析公共依赖所用的元数据。CI 在构建后运行 `bash .github/scripts/shared/prepare-package-test-cache.sh`，用本地打出的 SDK 和创建器安装一次临时拓展工程。本地冷缓存可复用这条命令。后续测试仍执行 `--offline`。

CI 完成一次全仓构建后，四个 Vitest 分片从同一归档还原库、面板、拓展和工具。分到仓外离线安装测试的分片会预热依赖缓存。第 1 片运行一次 `vp run check`，执行 `typecheck:after-build` 检查面板以外的包，并运行 Arabic locale 回归。面板已在构建时由 `tsc -b` 检查。四片全部成功才通过统一的 `gate`。本地用 `vp run test` 跑全集，复现某片用 `vp run test --shard=1/4`，分片总数以 `gate.yml` 的矩阵为准。

dev 推送只修改根 `README.md`，且直接父提交已有成功门禁时，类型检查复用父提交的结果。文档守卫、构建、四个测试分片和 Arabic locale 回归仍运行。

本地全量门禁运行 `vp run gate`。它检查格式、lint、构建、类型、全部 JS 测试及 CI 的 Arabic locale 回归。桌面输入与本工作区上次成功门禁一致时跳过原生检查，首次可用 `vp run gate --base <已验证提交>` 指定基线。缺少基线、桌面输入有变化或新增未跟踪桌面文件时运行 Rust 门禁，macOS 同时启用真机生命周期测试。

本地全量门禁和 CI 都跳过 365 天合成数据的迁移耗时测试。需要重新计时时手动运行 `vp run test:migration-timing`。迁移正确性测试照常随全量门禁运行。

一个**别踩**的点:

- `assert-release-ref-on-dev.sh` 检查发行标签指向的提交是否在 `origin/dev` 的历史上，构建与测试由 `gate` 执行。重写提交描述也会生成不同的提交。标签所指的提交若已不在 `dev` 历史里，重跑该标签会停在这道检查。

## workflow 的脚本(`.github/scripts/`)

workflow 与 composite action 里的 `run:` 只留一两行(`\` 折行的一条命令算一行),更长的写成脚本,按「谁在用」分目录:只被一个 workflow 用的放 `.github/scripts/<workflow 文件名>/`(经它的 composite action 调的也算它的),两个及以上 workflow 用的放 `shared/`。`${{ }}` 表达式经 step 的 `env:` 传进脚本,不拼进 shell 文本。`scripts/__tests__/github-scripts-layout.test.mjs` 钉着:没有从 workflow 走不到的孤儿脚本、workflow 只调自己目录和 `shared/` 里的、跨 workflow 目录互调也不行。

## 分支模型

单主干,不按产品形态分叉。

- **`dev`** —— 活跃开发主干(独立端:`packages/` + `apps/`)。
- **`main`** —— GitHub 默认分支和发布快照。通过 `dev` → `main` 的 PR 合并已验证的快照，保留 `dev` 的提交历史。本体和拓展发行由各自标签触发。
- **`koishi-astrbot-maintenance`** —— Koishi 插件(`koishi/`)与 AstrBot 插件(`astrbot/`)的维护线。两端已暂停更新,dev 不再含这两个目录;它们各自的发版 workflow(`publish.yml` 发 npm、`astrbot-release.yml` squash-push 到独立仓)只存在于这条分支、也只认这条分支。要发维护版就在这条分支上改版本号再 push。

业务核心 workspace 包保持 private。`@bilibili-notify/bn` 自带正式与开发宿主，按 [ADR-0046](../adr/0046-bundled-npm-distribution.md) 与主程序同版本发行。

## 独立端版本与 tag

### git tag = 唯一发布事实源

本体发布版本取自 Git 标签 `v<VERSION>`，例如 `v1.0.0-alpha.6`。源码中的版本元数据使用开发占位 `0.0.0-dev`。发布工作流运行 `.github/scripts/shared/sync-app-version.sh`，按标签或手动预检输入同步以下文件。

- `apps/server/package.json#version` —— 后端运行时 `/api/health.version` 与 Docker 镜像内版本。
- `apps/web/package.json#version` —— 前端概览页展示。
- `tools/bn-cli/package.json#version` —— 完整宿主npm包，与两种载荷同版本；SDK与拓展创建器不在这组同步里。
- `apps/desktop/package.json#version`、`apps/desktop/src-tauri/tauri.conf.json#version`、`apps/desktop/src-tauri/Cargo.toml` / `Cargo.lock` —— Desktop/Tauri bundle 与安装器元数据。

这些改动只发生在 CI checkout / Docker build context 里,不需要回写仓库。`apps/server`、`apps/web`、`apps/desktop` 都是 `private`、永不发 npm。

运行时 `resolveAppVersion`(`apps/server/src/routes/health.ts`)读构建时已同步的 `apps/server/package.json#version`;`/api/health` 的 `version` 与概览页「后端 X」据此显示。Desktop workflow 中 web dist 的前端版本由 `BN_APP_VERSION` 注入,因此 apps runtime 可先于版本文件 sync 构建;Tauri/Cargo/server package 元数据仍在 bundle 前 sync。

### Tag 创建(`.github/workflows/version-tag.yml`)

发版方式是创建并推送 `v<VERSION>` tag。可以本地手动打 tag,也可以手动触发 `version-tag` workflow 作为 tag helper:

- `workflow_dispatch` 输入 `version`。
- `dry_run=true`(默认)只校验版本格式与现有 tag 兼容性,打印将创建的 tag。
- `dry_run=false` 时用 `RELEASE_PAT` 在当前 `dev` HEAD 创建或校验 annotated tag `v<VERSION>`。

不再通过 bump `apps/server/package.json#version` 触发发版;该文件只是开发占位,发布时由 CI 从 tag 临时同步。

### 四种发行产物的触发

推送 `v<VERSION>` 后，`npm-release.yml` 通过共享门禁，默认只调用 `update-payload.yml`。它创建 GitHub Release，先上传 `bilibili-notify-payload-<VERSION>.zip` 和 `manifest.sig.json`，再更新 `update-channel`。预发布更新 `alpha`，正式版更新 `stable` 和 `alpha`。载荷正式发行需要 `BN_RELEASE_SIGNING_KEY`。[应用内更新](./self-update.md)

发布页正文以 `apps/CHANGELOG.md` 对应版本的整段内容开头，清单的 `notes` 取该段第一段概述。没有对应版本、概述为空或超过 120 字会在构建前报错。

需要补发时，打开 Actions → **bilibili-notify — app release** → **Run workflow**，选择 `dev`，填写已经发布载荷的版本，取消 `dry_run` 并至少勾选一项。所选产物可并行构建。补发不会重新签名、上传载荷或更新应用内渠道。

| 选项 | 发行内容 |
| --- | --- |
| `docker` | `image-release.yml` 发布 Docker Hub 和 GHCR 的 amd64、arm64 镜像，含 slim 变体 |
| `desktop` | `desktop-release.yml` 向已有版本页追加 macOS 和 Windows 安装包 |
| `npm` | `npm-release.yml` 校验 `@bilibili-notify/bn` 的完整 tgz，再通过可信发布上传并推进 npm 渠道 |

从 `dev` 发起时，`Dispatch` 只核对版本并启动标签上的 `Publish` 运行，**验收看后者**。两次都核对标签提交、公开发布页及载荷文件。只有转交作业需要 `actions: write`，它不检出代码。直接在标签上发起可省去转交。以下命令只补发 Docker 和桌面端，`VERSION` 为不带 `v` 的版本号。

```bash
gh workflow run npm-release.yml --ref "v$VERSION" -f version="$VERSION" \
  -f dry_run=false -f docker=true -f desktop=true
```

构建、共享门禁和发布作业均使用标签指向的提交，提交须可从 `origin/dev` 到达。有同一 SHA 的有效门禁记录时复用。旧标签沿用各自提交中的工作流定义，新增选项从包含这次改动的版本开始可用。

失败时只重跑实际构建运行中的失败作业及其依赖方。`retry-app-release.yml` 在默认分支生效。手动预检或补发时，若首次运行唯一失败是 GitHub 未给 macOS 作业分配构建机，且有对应分配失败注解，它会重跑该作业一次。

拓展与本体分开发布(ADR-0013):

- `.github/workflows/extension-release.yml` —— tag `extension/<id>@<version>` 触发:构建那个拓展、打成拓展包(`scripts/pack-extension.mjs`,必装 `extension.json` + `index.mjs`,另收可选的 `README.md` / `CHANGELOG.md`,打包可复现)、挂到同名的不可变 release 上,再把这一条并进官方索引(`scripts/marketplace-index.mjs`,同一把 `BN_RELEASE_SIGNING_KEY`)、覆盖到滚动 tag `extensions` 上的 `marketplace.json`(旧的 `extension-marketplace` 是 0.12 读的,已冻结)。tag 与 `extensions/<id>/extension.json` 的 `version` 对不上直接红;条目的 `notes` 从 `extensions/<id>/CHANGELOG.md` 抽。详见 [extension-marketplace.md](./extension-marketplace.md)。

撤回已发布的更新也需要手动操作。

- `.github/workflows/revoke-update.yml` —— **撤回一个已经发出去的坏版本**。重签渠道清单把它列进 `revoked`,并把用户指向该在的那一版。与 `update-payload` 共用一个 concurrency 组(两者都在改 `update-channel` 上那两份清单)。默认 dry-run,不跑门禁。用法见 [self-update.md](./self-update.md)。

### 发布前验证

用户点名预检，或本版改动本体发行工作流、载荷装配、桌面资源准备或 npm 打包时，打 tag 前在 `dev` 手动运行两项预检。两项都传 `version=<VERSION>` 和 `dry_run=true`。

- `version-tag.yml` 校验 tag 格式及兼容性。
- `npm-release.yml` 默认只预演载荷。勾选其他产物后，仅预演勾选项。桌面与 npm 生成 Actions 审阅产物，Docker 验证双架构构建。需要同时预演载荷和其他产物时分两次运行，两次复用同一提交的门禁。

预检使用 CHANGELOG 中已有的版本和 120 字以内的概述。

### 桌面版装的是同一份自包含载荷

桌面安装包里的服务端**就是** Docker 镜像与应用内升级载荷用的那份 `apps/server/dist`
(`build:bundle` + `scripts/assemble-server-bundle.mjs`),摆在 `app/apps/server/lib/` 下,
dashboard 是它的同级 `web-dist/`。资源目录里**没有 node_modules**:以前生产端沿 node_modules
逐个搬运行时依赖再裁掉测试与文档,三百行只为拼出一棵能跑的依赖树,而应用内更新一装上,
桌面壳跑的就已经是 bundle 载荷了 —— 安装包自带那份没理由不同源。四种发行形态吃同一份正式产物,
`vp run build:desktop` 也就等于 `build:update-payload` + `tauri:build`。`build:update-payload` 里 web 与 server bundle 互不依赖,由一条 `pnpm --filter web --filter server run build:bundle` 并发跑 —— pnpm 一条命令只认一个 script 名,所以 web 有一条 `build:bundle` 别名指向自己的 `build`。server 的 `build:bundle` 经 `cross-env` 设 `BN_SERVER_BUNDLE=1`:桌面装同一份载荷之后这条脚本第一次在 Windows runner 上跑,pnpm 在那里用 cmd.exe 执行 script,`VAR=1 cmd` 这种 POSIX 前缀会被当成命令名而炸(0.9.1 的 dry-run 抓到的;0.9.0 之前桌面走的是普通 `build`,没碰过它)。

bundle 必须带齐的文件(入口、选版器、词云 static、jieba wasm、
配置样例、package.json、升级之后「本次更新」要念的 `release-notes.json`)**只声明一次**:`scripts/server-bundle-assets.mjs`。装配脚本自检、
升级载荷把关、桌面资源准备三处都读它 —— 这些文件全是运行时按路径读盘的,少一个不会在构建期
报错,只会在用户点到那个功能时炸。

`release-notes.json` 由装配脚本从 `apps/CHANGELOG.md` 抽 1.0 起各版的概述与 ⚠️ 段写出,所以 **CHANGELOG 现在喂三处**:清单 `notes`(概述,纯文字)、发布页正文(整段)、载荷里的发行说明(概述与 ⚠️ 段,markdown 原文)。装配时非开发版而 CHANGELOG 里没有当前版本就抛 —— 四条发版链路(Docker、桌面、npm、应用内更新)都经过装配,缺段在构建那一步就红。数据怎么用见 [self-update.md](./self-update.md)「升级之后的『本次更新』」。

发版 workflow 里**版本同步在构建之前**:装配时写进 `dist/package.json` 的版本就是外壳起来后
`/api/health` 报的那个,顺序反了安装包会永远自报 `0.0.0-dev`。

### 桌面产物的布局只声明一次

`apps/desktop/layout.json` —— 起哪个入口、dashboard 摆哪、闸要查哪些文件,**只写在这里**。

有四个消费者:生产端 `apps/desktop/scripts/prepare-resources.mjs`(摆文件)、两个发版闸
`.github/scripts/desktop-release/assert-{macos,windows}-desktop-artifact.*`(查文件)、以及外壳
`apps/desktop/src-tauri/src/main.rs`(决定起什么)。前三个**运行时读同一份 JSON**;
外壳是 Rust,读不到(为一份三行的声明引 build.rs 不值当),所以那边留字面量,由
`scripts/__tests__/desktop-release-gates.test.mjs` 核对它和声明说的是同一套。

那份守卫还盯着另一件事:**谁都不许把路径抄回自己家里**。抄回去的那份可以静静地落后 ——
macOS 那条闸只查文件存在,落后了照样绿,而用户拿到的是一个起不来的包(2026-09-02 真栽过)。

Desktop dry-run 的 CI smoke 覆盖 artifact 内容、GUI subsystem、packaged Node sidecar、`/api/health` 与 dashboard HTML。它**不是**完整 GUI E2E —— 托盘图标、无控制台窗口、NSIS 安装启动、退出后无残留 sidecar 这些只有 Windows 实机能看。**别每次发版都拿这个去提示用户**(他知道),要提也只在真动了 Desktop 壳 / 托盘 / sidecar 生命周期时提一次。

### Docker tag 方案

渠道按 tag 版本串判定:version 含 prerelease 标识(有 `-`,如 `0.1.0-alpha.0`)走 alpha,纯 semver 走正式。

| Tag | 来源 |
|---|---|
| `:alpha` | git tag version 是 prerelease(`X.Y.Z-alpha.N`)—— 滚动渠道 tag |
| `:latest` | git tag version 是纯 semver(`X.Y.Z`)—— 滚动渠道 tag |
| `:vX.Y.Z[-alpha.N]` | 不可变版本 tag,跟 git tag `v<VERSION>` 走 |
| `:<short-sha>` | 每个构建 —— 不可变,用于回滚 / 精确 pin |

每次手动发布镜像同时产出 **`-slim` 变体**(Dockerfile `--target runtime-slim`,无 chromium,
卡片渲染走 `BN_CHROME_ENDPOINT` 远程浏览器):上表四类 tag 各有对应的 slim 形态
`:slim` / `:alpha-slim` / `:vX.Y.Z[-alpha.N]-slim` / `:<short-sha>-slim`,由同一个
image-release run 在相同 build job 里顺带构建(同 buildx 实例复用 builder 层)。

仅推送版本标签时，Docker Hub 和 GHCR 保持原有镜像。手动补发会写入版本和提交标签。合并多架构清单时串行检查各仓库、各变体的 `org.opencontainers.image.version` 注解，已有更高版本时保留原渠道标签。首次发布或旧镜像没有注解时写入所选版本。读取失败或版本无效时停止发布。

## Docker 镜像(独立端)

镜像仓库:Docker Hub `docker.io/akokk0/bilibili-notify`,GHCR `ghcr.io/akokk0/bilibili-notify`。

### Dockerfile

`apps/Dockerfile` 多阶段:builder 跑 `vp pm ci` + 按需构建(`packages/*` → `apps/web` → `apps/server` 的 `build:bundle` + `scripts/assemble-server-bundle.mjs`);runtime `FROM` 自建 chromium base,只 COPY server 的**自包含 bundle**(`apps/server/dist`,~15MB:入口 + 若干 hash 分块 + wasm / worker / 词云 static / package.json)+ web dist。镜像里**没有 node_modules**。⛔ **镜像一个拓展都不带**:拓展走下载或主人手放进 `<数据根>/extensions/`。

**chromium base 镜像**(`apps/base.Dockerfile` → `akokk0/bilibili-notify-base`):node-slim + chromium + CJK/emoji 字体 + tini,~300MB 冻结在 base、digest 只随显式重建而变 —— 用户拉一次、之后每次升级只下 app 小层。重建走 `base-image.yml`(workflow_dispatch,不可变递增 tag `b1`/`b2`/… + `:latest`,双 arch 经 QEMU),刷新后 bump `apps/Dockerfile` 的 `ARG BN_BASE_IMAGE`。**时序**:新 base tag 必须先推上 registry,image-release(含 dry-run)才构建得动。

builder 基于官方工具链镜像 `ghcr.io/voidzero-dev/vite-plus`(`ARG VP_BUILDER_IMAGE`:发版构建按根 `vite-plus` 的精确版本经 build-arg 传入,升 vite-plus 不用改 Dockerfile;Dockerfile 里的默认值是大版本浮动 tag,只给本地手动构建兜底,跨大版本时才改):镜像自带 vp CLI,按 `.node-version` 供给 Node、按 `package.json#packageManager` 供给 pnpm,`vp pm ci` 即 frozen-lockfile 干净安装,`vp run` 跑 script —— 与本地完全同一套工具链。早年「builder 用 corepack 的 pnpm、不用 vp」的例外已随这个镜像出现而取消。`.dockerignore` 排除了 `.git`,而根 `prepare` 脚本要跑 `lefthook install`,所以 builder 先 `git init` 一个空仓再装(用完即弃,不进 runtime)。

**构建上下文必须是仓库根,不是 `apps/`** —— `apps/server` 经 `workspace:*` 依赖 `packages/*`,单独的 `apps/` 解析不到。手动构建:

```bash
docker build -f apps/Dockerfile -t bilibili-notify:dev .
```

`apps/docker-compose.example.yaml` 是部署模板。

## npm成品包

`@bilibili-notify/bn`、`@bilibili-notify/extension` 和 `create-bn-ext` 已通过 npm 的 `alpha` 渠道发行，请在安装命令里显式选择 `@alpha`。npm 的 `latest` 会在首次正式发行时推进。

`vp run build:bn-package`生成完整tgz，包含正式/开发两种宿主和面板，首次运行直接解包，不访问GitHub。源码构建壳不能代替此包；发布前应核对包版本、两种用途、字节数和SHA256。持久数据位于npm缓存之外；web沿既有应用内更新，dev通过更新npm包升级。使用方式见[启动器README](../../tools/bn-cli/README.md)。

手动勾选 `npm` 后，`npm-release.yml` 从本体标签读版本，沿共享门禁、分支守卫和版本同步构建。构建作业只读，只有标签上的手动发布作业获得 `id-token: write`。版本包先用`bn-release-<VERSION>`标签上传，复验registry摘要后才推进预发布`alpha`或正式`latest`；发布作业跨tag串行，晋升前重读渠道。较旧tag可补齐自己的包，不倒退渠道。

发行命令默认dry-run：`vp run release:bn-package --directory <候选目录> --tag v<VERSION> --dry-run`，会检查实际tgz、宿主用途/版本/入口和校验清单，不写registry。只有明确`--publish`才上传。同版本重跑先比SHA512，一致就复用，冲突拒绝覆盖；请求失败不自动重传。只重跑失败的publish作业可复用原Actions候选；重新构建若字节改变，同号将被拒绝，应使用新版本。

### npm 首次发行与可信发布配置参考

根目录的`npm-registry-client`别名固定npm 11.21.0，仅作为发行客户端，经`vp exec npm`执行；包管理仍由vp调用pnpm。该版本覆盖可信发布的dist-tag支持，需分别允许直接发布和管理标签，见[npm官方说明](https://docs.npmjs.com/trusted-publishers/#managing-dist-tags-with-trusted-publishing)。

实际发行前由主人确认版本、组织权限和账号授权。本机registry夹具不证明真实npm权限。首次包尚未建立时，应在获批的首发中先建立实际包，再配置可信发布；npm的trust管理要求包已存在，见[官方前置条件](https://github.com/npm/cli/blob/latest/docs/lib/content/commands/npm-trust.md#prerequisites)。不能把0.0.0-dev构建壳发布出去。

首发可按主人批准的暂存方式执行：发行前将仓库 Actions 变量 `BN_NPM_BOOTSTRAP_TAG` 精确设为本次 `v<VERSION>`，并核对 `NPM_TOKEN` 具备该包的暂存权限。只有匹配 tag 的发布步骤读取该凭据，沿同一实际 tgz 校验后暂存；其他标签使用可信发布。预演不会上传或暂存。npm 会额外生成公开的 `0.0.0-stage` 占位版，这项额外公开内容须在首发决定中确认。

作业输出 `awaitingApproval: true` 时，下载暂存归档与原 Actions 候选核对，再请主人在 npm 的 **Staged Packages** 批准。重跑原发布作业复用同一归档；待批准时不重复提交，公开摘要匹配后才推进渠道。同号的公开或暂存内容冲突均拒绝覆盖。

可信发布绑定`@bilibili-notify/bn`、GitHub仓库`Akokk0/bilibili-notify`和工作流文件名`npm-release.yml`，允许`npm publish`及`npm dist-tag`两项动作。首发完成后删除 `BN_NPM_BOOTSTRAP_TAG`；常规本体发行使用 OIDC，不读取长期 npm 发布令牌。配置应靠近实际发行时完成，真实OIDC与npm安装、宿主启动仍在获批发布后验收。

npm同名同版本发布后不能复用，即使unpublish也一样；发错后改发新版本，不能照其他渠道的删tag重打方式复用该号，见[npm发布规则](https://docs.npmjs.com/cli/v11/commands/npm-publish/)。

## SDK与创建器npm工具

`tooling-release.yml`是SDK与`create-bn-ext`的独立手动入口，参考base镜像的触发方式；在`dev`运行，默认只预检。包版本分别来自提交里的源码清单，创建器默认SDK版本来自同次构建；本体版本同步脚本不修改它们。

共享全量gate通过后，构建并通过`build:extension-tooling`装配两份tgz与`packages.json`。发布作业下载该次构建的精确归档，核对版本、公开入口、依赖、大小、SHA256/SHA512；所有选中包的已知同号冲突在首笔上传前检查。两包都选时先SDK再创建器，单发创建器要求其默认SDK版本已经存在。发行与本体共用不可变上传/重跑/渠道保护；`alpha`和`latest`由各包版本分别决定。

首次建包选择 `bootstrap-token`。发布步骤从 `NPM_TOKEN` 读取 npm 凭据，将核验过的归档送入 npm 暂存区。npm 会为新包公开 `0.0.0-stage` 占位版。维护者登录 npm，从右上角账户菜单打开 **Staged Packages**。核对包名、版本及本次 Actions 归档后，先对 SDK 点 **Approve**，再批准创建器。[npm 暂存说明](https://docs.npmjs.com/staged-publishing/)

日志中的 `awaitingApproval: true` 表示仍有版本待批准。批准后重跑同一次 Actions 的 `publish` 作业，复用原归档。作业核对公开版本的 SHA512，所有选中版本均匹配后才推进各自的 `alpha` 或 `latest`。已暂存的同号归档会先下载并核对完整性，内容冲突时停止。

后续给两个包分别绑定 `Akokk0/bilibili-notify` 的 `tooling-release.yml`，允许 publish 与 dist-tag，再选择 `trusted` 直接发行。只有发布作业拥有 OIDC 权限。本体使用独立的 `npm-release.yml` 绑定。

本地审阅先`vp run build`，再`vp run build:extension-tooling`和`vp run release:extension-tooling --dry-run`；获批真实发行走Actions。完整操作与完成标准见[工具发行流程](../../.claude/skills/release/release-tooling.md)。GitHub手动按钮要求工作流存在默认分支，参见[官方说明](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/manually-run-a-workflow)；远端源码或默认分支入口未同步时，不能记作已具备远端发行条件。
