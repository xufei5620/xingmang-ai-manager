#!/usr/bin/env bash
# 0.2.28 是 1.0 的回退目标。版本化对象只可首次创建，重跑必须与已存对象逐字节一致。
set -euo pipefail
file=$1
key=$2
type=$3
upload=(--body "$file" --content-type "$type")
case "$key" in
  xingmang-manager/*|xingmang-manager-api/*) ;;
  *) exit 1 ;;
esac
case "${key#*/}" in
  manifests/0.2.28/latest.yml|manifests/0.2.28/latest-mac.yml) upload+=(--cache-control no-cache) ;;
  *-0.2.28-*.zip|*-0.2.28-*.zip.blockmap|*-0.2.28-*.dmg|*-0.2.28-*.dmg.blockmap|*-0.2.28-Setup.exe|*-0.2.28-Setup.exe.blockmap) ;;
  *) echo "::error::不是已批准的回退对象"; exit 1 ;;
esac
args=(--bucket "$R2_BUCKET" --key "$key" --endpoint-url "https://$R2_ACCOUNT_ID.r2.cloudflarestorage.com")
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
