#!/usr/bin/env bash
# 手动补发只认已经上架的应用内更新。dev 入口只负责选标签，实际构建在标签上运行。
set -euo pipefail
script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=.github/scripts/shared/app-version-lib.sh
source "$script_dir/../shared/app-version-lib.sh"

if [[ "$GITHUB_REF" != refs/heads/dev && ( "${DRY_RUN:-false}" == true || "$GITHUB_REF" != refs/tags/v* ) ]]; then
	echo "::error::请在 Run workflow 中选择 dev 分支，填写本体版本。"
	exit 1
fi
if [[ "$DOCKER" != true && "$DESKTOP" != true && "$NPM" != true ]]; then
	echo "::error::请至少选择 Docker、桌面端或 npm 中的一项。载荷由推送版本标签发布。"
	exit 1
fi
resolve_app_version
tag="v$app_version"
if [[ "$GITHUB_REF" == refs/heads/dev ]]; then
	if [[ "${DRY_RUN:-false}" == true ]]; then
		exit 0
	fi
	if git show-ref --verify --quiet "refs/remotes/origin/$tag"; then
		echo "::error::$tag 同时是分支名，无法安全选择发行标签。"
		exit 1
	fi
	if ! commit=$(git rev-parse --verify --quiet "refs/tags/$tag^{commit}") ||
		! git merge-base --is-ancestor "$commit" HEAD; then
		echo "::error::请填写已经从 dev 发布的版本，找不到 $tag 或其提交不在 dev 上。"
		exit 1
	fi
elif [[ "$GITHUB_REF" == "refs/tags/$tag" ]]; then
	commit=$(git rev-parse HEAD)
	bash "$script_dir/../shared/assert-release-ref-on-dev.sh"
else
	echo "::error::补发版本 $tag 与运行来源 $GITHUB_REF 不一致。"
	exit 1
fi

VERSION="$app_version" EXPECTED_COMMIT_SHA="$commit" REQUIRE_GITHUB_RELEASE=1 \
	bash "$script_dir/../shared/assert-version-tag-compatible.sh"
echo "tag=$tag" >>"$GITHUB_OUTPUT"
