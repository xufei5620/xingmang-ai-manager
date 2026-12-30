#!/usr/bin/env bash
# 0.2.28 是 1.0 的回退目标。版本化对象只可首次创建，重跑必须与已存对象逐字节一致。
set -euo pipefail
file=$1
key=$2
type=$3
upload=(--body "$file" --content-type "$type")

reject_object() {
  echo "::error::不是已批准的回退对象"
  exit 1
}

# Bash case 的 * 也匹配 /。这里锁定 0.2.28 已批准的整段文件名，避免正式包
# 落进历史站或自签目录。两条线路的 DMG 同名，ZIP 与差分文件分开。
product='XingMang-AI-Manager-0[.]2[.]28'
chip='(Apple-Silicon-arm64|Intel-x64)'
classic="^${product}-(Setup[.]exe|${chip}[.](zip|dmg))([.]blockmap)?$"
official="^${product}-(${chip}[.]dmg|Developer-ID-${chip}[.]zip([.]blockmap)?)$"
case "$key" in
  xingmang-manager/developer-id/manifests/0.2.28/latest-mac.yml) upload+=(--cache-control no-cache) ;;
  xingmang-manager/developer-id/*) [[ "${key#xingmang-manager/developer-id/}" =~ $official ]] || reject_object ;;
  xingmang-manager/*|xingmang-manager-api/*)
    case "${key#*/}" in
      manifests/0.2.28/latest.yml|manifests/0.2.28/latest-mac.yml) upload+=(--cache-control no-cache) ;;
      *) [[ "${key#*/}" =~ $classic ]] || reject_object ;;
    esac ;;
  *) reject_object ;;
esac
args=(--bucket "$R2_BUCKET" --key "$key" --endpoint-url "https://$R2_ACCOUNT_ID.r2.cloudflarestorage.com")
if [[ "$key" == */manifests/* ]] && [ "${4:-}" != existing ]; then
  object_id=$(node -p 'require("node:crypto").randomUUID()')
  upload+=(--metadata "object-id=$object_id")
fi
# 不把读到的线上清单当作新归档。后续发布只检查已经冻结的副本。
if [ "${4:-}" != existing ] && aws s3api put-object "${args[@]}" --if-none-match '*' \
    "${upload[@]}" > /dev/null; then
  exit 0
fi
# 条件写冲突或结果未知时只读回原件，绝不退回普通覆盖写。
stored=$(mktemp "$RUNNER_TEMP/rollback-object.XXXXXXXX")
aws s3api get-object "${args[@]}" "$stored" > /dev/null
if ! cmp -s "$file" "$stored"; then
  echo "::error::$key 与冻结的 0.2.28 回退档案不同，已停止发布"
  exit 1
fi
