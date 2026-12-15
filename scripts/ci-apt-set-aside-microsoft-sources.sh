#!/bin/bash
# Linux CI 用：apt 刷新索引之前，把只指向 packages.microsoft.com 的那几份软件源挪出
# /etc/apt/sources.list.d。
#
# GitHub 的 Ubuntu 镜像自带微软的软件源（microsoft-prod.list，装 PowerShell、.NET
# 那些用的），我们装 Chromium 的系统库、像客户那样装 deb 都只用 Ubuntu 自己的源。
# 可 `apt-get update` 只要有一个源的 InRelease 取不下来就以 100 退出，Playwright 的
# install-deps 和工作流里的 `apt-get update && apt-get install` 跟着整步失败：
# 2026-12-11（#2354 run 48810085600）和 2026-12-15（#2472 run 49558631745）都是
# `https://packages.microsoft.com/ubuntu/26.04/prod resolute InRelease  403  Forbidden`、
# `The repository … is no longer signed`，三次尝试一样，一条测试没跑。同一天别的
# runner 从同一个地址取得好好的，403 只出在部分出口（这两次回 403 的是 13.107.213.70、
# 13.107.246.70），重试赶不走，所以不让这一步再依赖它。客户电脑上也没有这个源，
# 挪开以后 deb 的依赖只能从 Ubuntu 的源里找齐，跟客户装的时候一样。
#
# 只挪「每个源地址都在 packages.microsoft.com」的文件：同一份文件里要是还写着别的源
# （比如 Ubuntu 自己的），整份挪开会把 Ubuntu 的源一起拿走，装什么都找不到包，这种
# 只报出来、不动它。挪到 apt 不读的目录里，不删，要查的时候还在。
#
# 下面几个环境变量只给 scripts/ci-apt-set-aside-microsoft-sources.test.cjs 和
# scripts/ci-install-chromium-deps.test.cjs 用临时目录演练，不碰本机的 /etc/apt。
set -uo pipefail
shopt -s nullglob

sources_dir="${CI_APT_SOURCES_DIR:-/etc/apt/sources.list.d}"
set_aside_dir="${CI_APT_SET_ASIDE_DIR:-/etc/apt/ci-set-aside-sources}"
read -r -a sudo_prefix <<< "${CI_APT_SUDO-sudo}"

# apt 读的那些行里的源地址：一行式的 `deb [选项] 地址 套件 …` 和 deb822 的
# `URIs: 地址 …`。注释行不算；选项里的 signed-by=/路径 没有冒号，不会被当成地址。
function active_uris() {
  grep -v '^[[:space:]]*#' -- "$1" | grep -oE '[a-z][a-z0-9+.-]*:(//)?[^][:space:]]+'
}

moved=()
for file in "$sources_dir"/*.list "$sources_dir"/*.sources; do
  uris="$(active_uris "$file")"
  [[ -n "$uris" ]] || continue
  grep -qE '^[a-z]+://packages\.microsoft\.com(/|$)' <<< "$uris" || continue
  if grep -vqE '^[a-z]+://packages\.microsoft\.com(/|$)' <<< "$uris"; then
    echo "::warning::${file} lists packages.microsoft.com next to other apt sources, left in place"
    continue
  fi
  moved+=("$file")
done

if (( ${#moved[@]} == 0 )); then
  echo "No apt source file points only at packages.microsoft.com"
  exit 0
fi

"${sudo_prefix[@]}" mkdir -p -- "$set_aside_dir" || exit 1
"${sudo_prefix[@]}" mv -f -- "${moved[@]}" "$set_aside_dir"/ || exit 1
names=("${moved[@]##*/}")
echo "Set aside ${#moved[@]} apt source file(s) apt does not need here, into ${set_aside_dir}: ${names[*]}"
