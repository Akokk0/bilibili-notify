# @bilibili-notify/bn

BN 的 npm 安装包自带日常使用和拓展开发所需的宿主及面板。需要 Node.js 24.15.0 或更高版本。1.0 预览版通过 `@alpha` 安装，当前 `latest` 仍指向发行占位包。

```sh
npx @bilibili-notify/bn@alpha web
# 拓展开发专用宿主；拓展工程继续使用vp
vp dlx @bilibili-notify/bn@alpha dev
```

`web` 用于日常使用，支持应用内更新。`dev` 用于拓展开发，能直接挂载和热重载源码。用 `create-bn-ext@alpha` 建立工程后，到 BN 的拓展页选择源码目录并启用。使用同一数据目录重启开发宿主时，仍指向原工程的挂载会自动恢复。开发 BN 本体使用主仓的 `vp run dev:apps`。

新建数据目录时默认仅监听127.0.0.1:8787，终端显示面板地址。首次创建两个宿主实例时，用`--port`指定不同端口。配置、凭据和其他持久数据位于数据目录，启动配置文件为`bn.config.yaml`；已有文件沿宿主的配置模型读取，修改监听地址或端口需编辑其中的`server.host` / `server.port`。设置、迁移和备份沿现有宿主流程。

| 选项 | 行为 |
| --- | --- |
| `--data-dir <目录>` | 指定持久数据；也读取显式BN_DATA_DIR。默认web为`~/.bilibili-notify/data`，dev为`~/.bilibili-notify/dev-data` |
| `--port <端口>` | 首次创建启动配置时指定端口，也读取BN_PORT；当前实现不会覆盖已有`bn.config.yaml`中的`server.port` |
| `--cache-dir <目录>` | 覆盖`~/.bilibili-notify/cache/runtimes`；数据必须在缓存外 |

npm包版本与主程序版本一致，包内固定两种宿主的版本、用途、大小和SHA256。首次从包内解包，复用缓存时仍核对内容；校验或解包失败不替换完整缓存。删除缓存后可直接从包内重建，持久数据不会删除。其他实例的数据需要用`--data-dir`明确指定。`web`保留原应用内更新机制；`dev`升级时安装新版本npm包。

npm包不含Node或浏览器；公开依赖随npm正常安装，浏览器使用宿主既有配置。npm registry使用环境自己的配置，启动器无需另设GitHub下载镜像。

## 本仓构建与发行

全部操作经vp，真实发布另行确认：

- `vp run build:bn-package`构建CLI、两种宿主并生成`dist/bn-npm/bilibili-notify-bn-<版本>.tgz`和校验清单。两种宿主沿原装配与载荷格式，保持用途隔离。完整tgz可直接在仓外安装，不需要额外载荷参数。
- 普通workspace build只生成CLI编译壳，避免每次开发构建重复打宿主；它不能当成完整发行包。发布守卫拒绝占位版本、载荷缺失、版本不一致及大小/摘要错误。
- 主程序标签默认只发布应用内更新。要发布 npm 包，在 `npm-release.yml` 手动选择已发布的本体版本并勾选 `npm`。预发布走 `alpha`，正式版走 `latest`。源文件保持 `0.0.0-dev`，CI 从相应标签同步版本并复用同一提交的门禁。只有标签上的发布作业持有可信发布权限，`dev` 预演只生成候选。
- `vp run release:bn-package --directory <候选目录> --tag v<VERSION> --dry-run`核对完整tgz且不写registry；同版本重跑先核对内容，旧tag不回退渠道。实际上传、首发及npm组织的可信发布配置见主仓`docs/agents/build-release.md`。
- 首次建包经主人确认后，Actions 可对精确指定的 tag 使用暂存；npm 网页批准后重跑原作业，核对同一归档再推进渠道。常规版本仍使用可信发布，首发凭据不用于其他 tag。

业务核心仍为私有workspace包，不成为启动器的npm依赖。源码加载器作为公开依赖安装，保留自己的原生组件与运行资源；正式宿主仍自包含。具体定案见主仓ADR-0045、ADR-0046。
