# 本体发行与按需补发

源码版本保持 `0.0.0-dev`。推送 `v<VERSION>` 只发布应用内更新载荷和签名清单。主人仅要求发版时，默认按此范围准备、发行和验收。Docker、桌面安装包和 BN 的 npm 包均需主人明确指定。若只补发已有版本，直接进入[按需补发](#按需补发)。

## 步骤

1. **起草 CHANGELOG** — 按 [changelog.md](changelog.md) 起草 `apps/CHANGELOG.md` 的新版本段,版本号先空着。基线 = 最新的 `v*` tag(`git tag -l 'v*' --sort=-creatordate | head -1`)。正式版跟在 alpha 之后、以及本轮新功能的修补要不要写,都按 changelog.md 里的规矩来。⚠️ 这一步含**用户感知判断**:改了 `packages/*` **不代表独立端用户感知得到** —— 得去 `apps/` 里确认用到了被改的那部分(见 changelog.md 的「`packages/*` 改了 ≠ 用户感知得到」)。
2. **核对决定** — 版本与是否运行本地全量门禁由主人拍板，当前对话已明确的版本、渠道、本地全量门禁选择和发行授权直接沿用。预发布更新 `alpha`，正式版更新 `stable` 和 `alpha`。需要确认时给出建议版本、更新渠道、本地全量门禁选项和 CHANGELOG 摘要。
3. **定稿并提交** — 填上版本标题,跑 `vp exec node scripts/changelog-section.mjs --version <VERSION>` 验概述(概述会被签进更新清单、念在通知卡上,找不到 / 为空 / 超 120 字发版时直接红),提交;若主人确认运行本地全量门禁，推送前在该提交上执行一次;用户同意后 push 到 dev(tag 要指向含 CHANGELOG 的那个 commit)。
4. **推送发行 tag** — 在 `dev` HEAD(即含 CHANGELOG 那个 commit)创建并推送 annotated tag `v<VERSION>`。可本地打,或用 `version-tag` workflow dry_run=false。完成:tag 已 push 且可从 `origin/dev` 到达。
5. **验证载荷** — 确认 `npm-release.yml` 的门禁和应用内更新通过。核对发布页的 CHANGELOG 整段、载荷 ZIP 和签名清单，再核对更新渠道的版本、签名、载荷摘要和概述。未选的作业应跳过，不等待它们。主人同时要求其他产物时，按下节补发并验收。
6. 按共享流程[合并发布快照](SKILL.md#合并发布快照)，完成本次发版。

**顺序要紧**:CHANGELOG 先写、先 push,再打 tag:发布页正文和更新清单的 notes 都从 tag 所指 commit 的 CHANGELOG 抽,缺了会红。

## 按需补发

复用已发布的标签，不新建标签、不重发载荷。按[发行入口](../../../docs/agents/build-release.md#四种发行产物的触发)核对版本及其提交。仅传入已指定的选项，可以合并到一次运行。例如只补发桌面端时使用以下命令，`VERSION` 不带 `v`。

```bash
gh workflow run npm-release.yml --ref "v$VERSION" -f version="$VERSION" -f dry_run=false -f desktop=true
```

在对应标签的 `Publish` 运行中验收。若从 `dev` 的表单发起，`Dispatch` 成功仅表示已转交。预发布对应 Docker 和 npm 的 `alpha`，正式版对应 `latest`。

- `docker=true` 核对 Docker Hub 和 GHCR 的版本、提交标签及各自的 slim 变体和双架构。若渠道已指向带版本注解的更新镜像，确认渠道标签保持原版本。
- `desktop=true` 核对同一发布页上的 macOS 与 Windows 安装包及压缩包。
- `npm=true` 核对公开版本、渠道和构建摘要，按仓库的无浏览器测试约定验证 `bn web` 和 `bn dev`。首发与可信发布配置见[构建与发布参考](../../../docs/agents/build-release.md#npm成品包)。

在所有指定对象通过验收后，按[共享流程](SKILL.md#合并发布快照)处理发布快照。

## dry-run 预检(默认跳过)

用户点名预检，或本版改动本体发行工作流、载荷装配、桌面资源准备或 npm 打包时，在 `dev` 运行 `version-tag.yml` 和 `npm-release.yml`，传相同的 `version` 和 `dry_run=true`。默认不勾选其他产物，只预演载荷。若主人明确要求预演其他产物，单独勾选对应项运行。核对预检指向待发提交，并在通过后打 tag。

## 发错了

推`v<VERSION>`tag即触发发行。npm同名同版本一经发布不能复用，即使删除包也不能重发同号；已进入任一不可变渠道时，改发新版本，必要时按现有机制撤回坏更新。只有所有渠道尚未产生不可变产物时，才核对现场后考虑重建tag。

npm中断时先重跑失败的publish作业，复用原Actions候选；同版本内容一致会跳过上传，冲突会拒绝覆盖。不要通过重新构建、改字节再重打同号绕过校验。首次包建立及可信发布的具体准备见[构建发行指引的npm一节](../../../docs/agents/build-release.md#npm成品包)。
