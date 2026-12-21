# 星芒工作台开发版

本地基线为 Orca `2c4d6387ff75d332e5c5189f6b1e575cd877dfef` 和 Infinite Canvas `8f53e3604398534558bf799d9eeb67c7b6e80e0e`（v1.1.0）。星芒服务与工具面板位于本目录上一级。修改星芒工作台使用独立工作副本，保留已安装的 Orca、旧版星芒和用户数据。

## 从基线还原

在星芒仓库根目录执行下列命令。将 `$workbench` 设为干净的 Orca 工作副本的本机绝对路径，已合入的工作副本直接从构建开始。

```powershell
$patches = (Resolve-Path -LiteralPath 'integrations/orca/patches').Path
if ((git -C $workbench rev-parse HEAD) -ne '2c4d6387ff75d332e5c5189f6b1e575cd877dfef') {
  throw '请先核对工作台基线'
}
if (git -C $workbench status --porcelain) { throw '请使用干净的独立工作副本' }
$parts = @(
  'rail', 'startup-services', 'workbench', 'rail-local-state', 'identity',
  'branding', 'account-nav', 'onboarding-brand', 'login-first',
  'onboarding-install', 'integrated-settings'
)
foreach ($name in $parts) {
  $file = Join-Path $patches "$name.patch"
  git -C $workbench apply --check --ignore-space-change -- $file
  if ($LASTEXITCODE) { throw "无法应用 $name，请核对基线" }
  git -C $workbench apply --ignore-space-change -- $file
  if ($LASTEXITCODE) { throw "应用 $name 失败" }
}
```

应用后用 `node integrations/orca/stage-brand.mjs "$workbench"` 生成应用图标。保留上游许可文件。

## 构建与启动

1. 从星芒源码根目录运行 `node integrations/orca/build.mjs --services`，星芒账号的真实服务和面板在 `.cache/orca-xm/xingmang`。可在构建时将 `XM_ORCA_PROBE` 指向已核对的 `xm-msix-probe.exe`，详见 [Rust 版本检测](../native/README.md)。
2. 在 Orca 工作副本用 Node 24 和项目指定的 pnpm 安装锁定依赖。在 PowerShell 中设置 `$env:RENDERER_VITE_XINGMANG_PACKAGE_SITE = 'xm'`，然后依次运行 `pnpm run typecheck:node`、`pnpm run typecheck:web`、`pnpm run build:electron-vite` 和 `pnpm run ensure:electron-runtime`。如果另行构建历史账号包，工作台使用 `api`，星芒服务同时使用 `--services --history` 与 `.cache/orca-api/xingmang`，确保反馈二维码和登录欢迎页一致。
3. 在独立构建目录运行工作台的 `config/scripts/xingmang/package-infinite-canvas.mjs`，用安装好依赖的 Infinite Canvas 源码目录作为参数。脚本在当前工作目录下生成 `out/infinite-canvas`。将画布产物和对应站点的 `xingmang` 目录与工作台的 `main`、`preload`、`renderer` 一起置于同一份 `out`。核对 `xingmang/mode.json`、真实服务、面板及画布资源后再切换开发副本。测试桩和测试配置不能带入。
4. Windows 星芒账号版在星芒源码根目录执行 `node integrations/orca/start-real.cjs "$workbench"`。启动器使用第一步在 `.cache/orca-xm` 生成的 `launcher-helpers.cjs`，该文件留在星芒构建目录。使用独立的本机 Orca 源码绝对路径，核实站点和版本再启动。此入口不支持历史账号包。

开发版确认系统用户目录和隔离工作台目录后，只读检查常见路径和持久 PATH 下的独立 CLI。管理页将本机安装、默认目录的登录记录与工作台配置分开显示。仅检测到聊天组件、桌面内置程序或自定义命令时，不视为独立安装。其他启动环境沿用原来的检测范围。

“配置星芒”复用已有命令行程序，仅写工作台的工具目录。本机登录记录不代表订阅仍然有效，也不导入登录信息。钥匙串登录、自定义目录及其他无法确认的登录方式可能无法识别。使用默认环境新建会话时读取工作台配置，自定义环境、指定账号和旧会话可能继续使用原设置。

## 验收重点

- 登录欢迎页与入门流程保持分开。只补装缺少的部分，Grok Build 只管理 CLI。已登录的其他账号或自定义配置应保留。
- 在「设置 → 智能体」的已安装列表切换启动偏好，重新进入后应保留选择。本机的「聊天与语音」保留聊天总开关、外观等设置，不再重复列出各工具。搜索和旧锚点应能转到智能体列表。远程主机保留原有操作。
- 展开管理行，确认安装进度、重试、取消和刷新，切换工具时不应残留上一行。用独立 Codex CLI 和本机官方登录的测试样本，验证只在点击后写入隔离配置，不执行安装，不更改本机登录。工作台已有登录或自定义配置时保留它们。
- 「用量与账户」查看余额和明细，账户区、头像菜单与底栏余额分别进入独立充值页。账单对比按[待办](../TODO.md)单独验收。
- 「发送反馈」仅显示当前站点客服二维码和链接。开发版只读本地版本，尚无独立更新源。无限画布当前支持本机编辑，跨账号共用本机画布，未启用云端生成。
