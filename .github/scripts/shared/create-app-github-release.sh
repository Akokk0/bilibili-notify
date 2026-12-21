#!/usr/bin/env bash
#
# 给 v<VERSION> tag 创建独立端的 GitHub Release。
#
# update-payload 创建发布页，桌面安装包按需追加。重跑时保留已有正文和资产。
#
# 正文来自 apps/CHANGELOG.md 该版本段全文，附上应用内更新和安装包获取说明。
# CHANGELOG 里没有这一版就红:tag 必须指向已含 CHANGELOG 的 commit,这是发版的规矩。
#
# 必需 env:
#   VERSION     release version without leading 'v'
#   PRERELEASE  "true"|"false" 决定 --prerelease / --latest 标记
#   GH_TOKEN    secrets.RELEASE_PAT
#   REPO        github.repository(如 Akokk0/bilibili-notify),用于 compare 链接
# 可选 env:
#   CHANGELOG_FILE  默认仓库里的 apps/CHANGELOG.md;测试用它指到夹具

set -euo pipefail

: "${VERSION:?VERSION env 必填}"
: "${PRERELEASE:?PRERELEASE env 必填(true|false)}"
: "${GH_TOKEN:?GH_TOKEN env 必填(走 RELEASE_PAT)}"
: "${REPO:?REPO env 必填(github.repository)}"

case "$PRERELEASE" in
true | false) ;;
*)
	echo "::error::PRERELEASE 必须是 'true' 或 'false',got '$PRERELEASE'"
	exit 1
	;;
esac
if [[ "$VERSION" == *-* && "$PRERELEASE" != "true" ]]; then
	echo "::error::VERSION '$VERSION' 含 prerelease 标识但 PRERELEASE='$PRERELEASE'"
	exit 1
fi
if [[ "$VERSION" != *-* && "$PRERELEASE" != "false" ]]; then
	echo "::error::VERSION '$VERSION' 是稳定版但 PRERELEASE='$PRERELEASE'"
	exit 1
fi

tag="v$VERSION"

if gh release view "$tag" >/dev/null 2>&1; then
	echo "release $tag already exists, skip create"
	exit 0
fi

script_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
repo_root=$(cd "$script_dir/../../.." && pwd)
changelog_file="${CHANGELOG_FILE:-$repo_root/apps/CHANGELOG.md}"
if ! section=$(node "$repo_root/scripts/changelog-section.mjs" --version "$VERSION" --part section --file "$changelog_file"); then
	echo "::error::CHANGELOG 里没有 [$VERSION] 这一段,release 正文没法写 —— 先补 CHANGELOG 再打 tag"
	exit 1
fi

git fetch --tags --quiet
prev_tag=$(git tag --sort=-creatordate --list 'v*' | grep -v "^$tag$" | head -1 || true)

notes_file=$(mktemp)
trap 'rm -f "$notes_file"' EXIT
{
	echo "$section"
	echo
	echo "---"
	echo
	echo "## 应用内更新"
	echo
	echo "已安装 BN 的用户可在面板「系统 → 维护」中检查更新，无需手动下载 \`bilibili-notify-payload-${VERSION}.zip\` 和 \`manifest.sig.json\`。"
	echo
	echo "Docker 镜像、npm 包和桌面安装包单独发布。如本页没有安装包，请从[发行列表](https://github.com/$REPO/releases)选择带有对应安装包的正式版。"
	if [ -n "$prev_tag" ]; then
		echo
		echo "## 完整改动"
		echo
		echo "[\`$prev_tag...$tag\`](https://github.com/$REPO/compare/$prev_tag...$tag)"
	fi
} >"$notes_file"

flags=(--title "$tag" --notes-file "$notes_file")
if [ "$PRERELEASE" = "true" ]; then
	flags+=(--prerelease --latest=false)
else
	flags+=(--latest)
fi

if gh release create "$tag" "${flags[@]}"; then
	exit 0
fi

# 另一条 workflow 抢先建了 —— 那就是我们要的状态。真失败的话 view 也过不了。
if gh release view "$tag" >/dev/null 2>&1; then
	echo "release $tag was created concurrently, continue"
	exit 0
fi
echo "::error::gh release create $tag failed and the release does not exist"
exit 1
