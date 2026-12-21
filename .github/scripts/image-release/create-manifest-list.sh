#!/usr/bin/env bash
#
# 拼 multi-arch manifest list 推到指定 registry。从 DIGESTS_DIR 收 build matrix
# 各 arch 的 push-by-digest 输出，组合成带版本与提交标签的 manifest list。
# 仅在不会回退版本时更新渠道标签。
#
# 必需 env:
#   IMAGE        镜像 repo(如 docker.io/akokk0/bilibili-notify)
#   VERSION      版本标签去掉 v 的部分
#   TAGS         换行分隔的 tag 列表(直接传 docker/metadata-action 的 outputs.tags)
# 可选 env:
#   DIGESTS_DIR  digest 文件目录,默认 /tmp/digests
#
# 必需文件:
#   ${DIGESTS_DIR}/<arch>  build matrix 各 arch 写入的 digest(单行 sha256:...)

set -euo pipefail
script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=.github/scripts/shared/app-version-lib.sh
source "$script_dir/../shared/app-version-lib.sh"

: "${IMAGE:?IMAGE env 必填}"
: "${VERSION:?VERSION env 必填}"
: "${TAGS:?TAGS env 必填(metadata-action 输出的 tag 列表)}"

digest_dir="${DIGESTS_DIR:-/tmp/digests}"
shopt -s nullglob
digest_files=("$digest_dir"/*)
if [ "${#digest_files[@]}" -eq 0 ]; then
	echo "::error::digest directory is empty: $digest_dir"
	exit 1
fi

digests=()
for f in "${digest_files[@]}"; do
	digests+=("${IMAGE}@$(cat "$f")")
done

echo "digests:"
printf '  %s\n' "${digests[@]}"

inspect_error=$(mktemp)
trap 'rm -f -- "$inspect_error"' EXIT
# 只在仓库确认标签不存在，或旧镜像尚未带版本注解时，按首次发布处理。
read_channel_version() {
	local manifest
	if manifest=$(docker buildx imagetools inspect --raw "$1" 2>"$inspect_error"); then
		jq -er '.annotations["org.opencontainers.image.version"] // ""' <<<"$manifest"
	elif ! grep -Eiq 'manifest[ _]unknown|: not found$|404 Not Found' "$inspect_error"; then
		echo "::error::无法确认 $1 的当前版本，停止发布" >&2
		cat "$inspect_error" >&2
		return 1
	fi
}

tag_flags=()
while IFS= read -r tag; do
	[ -z "$tag" ] && continue
	# 每个仓库和变体各自推进。补发较早的版本仍会写入版本和提交标签。
	case "${tag##*:}" in
	latest | slim | alpha | alpha-slim)
		current=$(read_channel_version "$tag")
		if [[ -n "$current" ]]; then
			if ! is_valid_app_version "$current"; then
				echo "::error::$tag 的镜像版本注解无效"
				exit 1
			fi
			decision=$(node --input-type=module - "$current" "$VERSION" <<'NODE'
import { compareVersions } from "./apps/server/src/update/version-order.ts";
const [current, candidate] = process.argv.slice(2);
console.log(compareVersions(current, candidate) > 0 ? "keep" : "publish");
NODE
)
			if [[ "$decision" == keep ]]; then
				echo "Keeping $tag at $current (newer than $VERSION)"
				continue
			fi
		fi
		;;
	esac
	tag_flags+=(-t "$tag")
done <<<"$TAGS"

echo "tags:"
printf '  %s\n' "${tag_flags[@]}"

docker buildx imagetools create --annotation "index:org.opencontainers.image.version=$VERSION" \
	"${tag_flags[@]}" "${digests[@]}"
