#!/usr/bin/env bash
# 临时：打出 Codex 管项目存放（app-server 项目）的主进程文件（读完删运行记录），核完就删
set -euo pipefail
label="$1"; dir="$2"
grep -rlE 'host-app-server-projects|projectsMigrated|confirmRendererAccountChange\(|needsRendererContentOwner' "$dir/.vite/build" | grep -v 'early-bootstrap-404' | while read -r f; do
  rel="${f#$dir/}"
  echo "DUMPBEGIN $label $rel $(wc -c < "$f")"
  gzip -9c "$f" | base64 -w 200
  echo "DUMPEND $label $rel"
done
