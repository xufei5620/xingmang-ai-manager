#!/usr/bin/env bash
# 用发布作业核准的原始字节摘要读回清单。镜像作业下载的构建产物还没有签名。
set -euo pipefail
site=$1
channel=$1
source_kind=$2
expected=$3
case "$site" in
  xm) destination=release-artifacts ;;
  developer-id) site=xm; destination=release-artifacts ;;
  api) destination=release-artifacts-api ;;
  *) echo "::error::未知的站点"; exit 1 ;;
esac
[[ "$expected" =~ ^[0-9a-f]{64}$ ]] || { echo "::error::$site 缺少已验证的 Mac 清单摘要"; exit 1; }
version=$(node -p "require('./package.json').version")
[ "$version" = "$PACKAGE_VERSION" ] || { echo "::error::发布版本与检出版本不一致"; exit 1; }
base=$(node -p "require('./scripts/update-release-utils.cjs').resolveUpdateUrlForVersion(process.env.PACKAGE_VERSION, process.argv[1])" "$site")
if [ "$channel" = developer-id ]; then base="${base%/}/developer-id/"; fi
case "$source_kind" in
  archive) url="${base%/}/manifests/$version/latest-mac.yml" ;;
  live) url="${base%/}/latest-mac.yml" ;;
  *) exit 1 ;;
esac
directory=$(mktemp -d "$RUNNER_TEMP/mac-$site-$source_kind.XXXXXXXX")
file="$directory/latest-mac.yml"
code=$(curl --fail --silent --show-error --proto '=https' --max-time 60 --max-filesize 1048576 \
  --output "$file" --write-out '%{http_code}' "$url")
actual=$(node -p 'require("node:crypto").createHash("sha256").update(require("node:fs").readFileSync(process.argv[1])).digest("hex")' "$file")
if [ "$code" != 200 ] || [ "$actual" != "$expected" ]; then
  echo "::error::$site 的 $source_kind Mac 清单与发布时核准的版本不一致"
  exit 1
fi
node scripts/update-manifest-signature.cjs verify --manifest "$file" --site "$site"
if [ "${4:-}" = sync ]; then
  [ "$source_kind" = archive ]
  cp "$file" "$destination/latest-mac.yml"
fi
