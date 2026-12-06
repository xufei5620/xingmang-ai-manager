#!/usr/bin/env bash
# 临时：把 Codex 主进程里管项目分存的文件打进日志（读完删运行记录），核完就删
set -euo pipefail
label="$1"; dir="$2"
grep -rlE 'electron-account-renderer-state-v1|signed-out|electron-owner-atoms' "$dir/.vite/build" | while read -r f; do
  rel="${f#$dir/}"
  echo "DUMPBEGIN $label $rel $(wc -c < "$f")"
  gzip -9c "$f" | base64 -w 200
  echo "DUMPEND $label $rel"
done
