# 临时探测：在干净的 Windows 机器上装官方 Codex 桌面端 26.1201，按星芒的样子写好配置，按变体打开：
#   xingmang          星芒 0.2.27 默认那一路（调试口 + 开关请求立刻失败 + 星芒中文补丁）
#   statsig           开关请求照常出得去、不打补丁（点过「暂不使用」的客户、Mac 走通道时就是这样）
#   forcecli-userenv  同 statsig，另在当前用户环境变量里设 CODEX_APP_SERVER_FORCE_CLI=1，照常经激活接口打开
#   forcecli-pkgctx   同 statsig，在包上下文里经 cmd 设好 CODEX_APP_SERVER_FORCE_CLI=1 再起 Codex（Codex++ 的做法）
# 然后打开设置数云端对话重连、计时两页、发一句话。核完就删。
param([string]$Variant = 'xingmang')
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$probe = Join-Path $env:GITHUB_WORKSPACE '.github\probe-tmp'
$work = 'C:\probe'
New-Item -ItemType Directory -Force -Path $work, "$work\ws" | Out-Null
Set-Location $work

Write-Host "== variant $Variant"
Write-Host "== OS"; (Get-CimInstance Win32_OperatingSystem | Select-Object Caption, Version, BuildNumber | Format-List | Out-String).Trim()
Write-Host "== node $(node --version)"
Write-Host "== windows-store-update.json"
try { $c = (Invoke-WebRequest -UseBasicParsing -TimeoutSec 60 -Uri 'https://persistent.oaistatic.com/codex-app-prod/windows-store-update.json').Content; $c.Substring(0, [Math]::Min(600, $c.Length)) } catch { "manifest read failed: $($_.Exception.Message)" }
Write-Host "== download"
Invoke-WebRequest -UseBasicParsing -Uri 'https://persistent.oaistatic.com/codex-app-prod/ChatGPT-x64.msix' -OutFile "$work\pkg.msix"
(Get-Item "$work\pkg.msix").Length
Write-Host "== install"
Add-AppxPackage -Path "$work\pkg.msix"
$pkg = Get-AppxPackage | Where-Object { $_.Name -like 'OpenAI.*' } | Select-Object -First 1
$pkg | Select-Object Name, Version, PackageFamilyName, InstallLocation, Publisher | Format-List | Out-String
$app = (Get-AppxPackageManifest $pkg).Package.Applications.Application | Select-Object -First 1
$appId = $app.Id
$aumid = "$($pkg.PackageFamilyName)!$appId"
Write-Host "AUMID $aumid  Executable $($app.Executable)"
Get-ChildItem $pkg.InstallLocation -Recurse -Filter 'codex.exe' -ErrorAction SilentlyContinue | ForEach-Object { "bundled cli $($_.FullName): $(& $_.FullName --version 2>&1)" }

Write-Host "== fake relay + config"
$relay = Start-Process -FilePath node -ArgumentList "`"$probe\fake-relay.mjs`"" -PassThru -NoNewWindow -RedirectStandardOutput "$work\relay.out" -RedirectStandardError "$work\relay.err"
$codexHome = Join-Path $env:USERPROFILE '.codex'
New-Item -ItemType Directory -Force -Path $codexHome | Out-Null
$skillDir = Join-Path $codexHome 'skills\images'
New-Item -ItemType Directory -Force -Path "$skillDir\scripts" | Out-Null
Copy-Item "$env:GITHUB_WORKSPACE\bundled-skills\xingmang-ai\scripts\*" "$skillDir\scripts\" -Recurse
$nodeExe = (Get-Command node).Source.Replace('\', '/')
$script = "$skillDir\scripts\mcp-server.mjs".Replace('\', '/')
$cfgPath = "$skillDir\config.json".Replace('\', '/')
$imagegen = "$codexHome\skills\.system\imagegen\SKILL.md".Replace('\', '/')
$toml = @"
model_provider = "xingmang"
model = "gpt-5.5"
review_model = "gpt-5.5"
model_reasoning_effort = "xhigh"
approval_policy = "on-request"
sandbox_mode = "workspace-write"
check_for_update_on_startup = false
suppress_unstable_features_warning = true

[model_providers.xingmang]
name = "XingmangAI"
base_url = "http://127.0.0.1:18080/v1"
wire_api = "responses"
requires_openai_auth = true
supports_websockets = false

[features]
goals = true
prevent_idle_sleep = true
daemon_auto_start = false
instant_interrupt = false
defer_mailbox_preemption = true

[windows]
sandbox = "unelevated"

[analytics]
enabled = false

[desktop]
localeOverride = "zh-CN"
conversationDetailMode = "STEPS_COMMANDS"

[[skills.config]]
path = "$imagegen"
enabled = false

[mcp_servers.xingmang-image]
command = "$nodeExe"
args = ["$script"]
enabled = true
tool_timeout_sec = 300

[mcp_servers.xingmang-image.env]
XINGMANG_IMAGE_CONFIG_PATH = "$cfgPath"
"@
[System.IO.File]::WriteAllText("$codexHome\config.toml", $toml, [System.Text.UTF8Encoding]::new($false))
[System.IO.File]::WriteAllText("$codexHome\auth.json", '{"OPENAI_API_KEY":"sk-probe-not-a-real-key"}', [System.Text.UTF8Encoding]::new($false))

Write-Host "== xingmang locale probe (main a2ce2dd inspectCodexDesktopLocale)"
node "$probe\locale-check.cjs" $codexHome $pkg.InstallLocation $pkg.Version win32

$env:PROBE_LOG_ROOTS = ((@("$env:LOCALAPPDATA\Codex") + (Get-ChildItem "$env:LOCALAPPDATA\Packages" -Directory -Filter 'OpenAI.*' -ErrorAction SilentlyContinue | ForEach-Object { Join-Path $_.FullName 'LocalCache' })) -join '|')
"log roots $env:PROBE_LOG_ROOTS"

$inject = $null
$port = 0
if ($Variant -eq 'forcecli-userenv') {
  [Environment]::SetEnvironmentVariable('CODEX_APP_SERVER_FORCE_CLI', '1', 'User')
  "user env set: $([Environment]::GetEnvironmentVariable('CODEX_APP_SERVER_FORCE_CLI', 'User'))"
}
if ($Variant -eq 'forcecli-pkgctx') {
  $port = 9231
  $exe = Join-Path $pkg.InstallLocation $app.Executable
  $cmdFile = "$work\launch.cmd"
  $cmdText = "@echo off`r`nset `"CODEX_APP_SERVER_FORCE_CLI=1`"`r`nstart `"`" `"$exe`" --remote-debugging-port=$port --remote-debugging-address=127.0.0.1 --remote-allow-origins=http://127.0.0.1:$port --lang=zh-CN`r`n"
  [System.IO.File]::WriteAllText($cmdFile, $cmdText, [System.Text.Encoding]::ASCII)
  Get-Content $cmdFile
  Import-Module Appx
  $created = Invoke-CommandInDesktopPackage -PackageFamilyName $pkg.PackageFamilyName -AppId $appId -Command "$env:SystemRoot\System32\cmd.exe" -Args "/d /c `"$cmdFile`"" -PreventBreakaway
  "Invoke-CommandInDesktopPackage -> $created"
} else {
  $mode = if ($Variant -eq 'xingmang') { 'fastfail' } else { 'plain' }
  node "$probe\launch.cjs" $aumid "$work\ws" $mode "$work\launch.json"
  $launch = Get-Content "$work\launch.json" | ConvertFrom-Json
  $port = $launch.port
  if ($Variant -eq 'xingmang') {
    $inject = Start-Process -FilePath node -ArgumentList "`"$probe\inject.cjs`" $($launch.port) $($launch.pid)" -PassThru -NoNewWindow -RedirectStandardOutput "$work\inject.out" -RedirectStandardError "$work\inject.err"
  }
}

cmd /c "node --max-old-space-size=6144 `"$probe\driver.mjs`" $Variant $port 2>&1"
if ($inject) { Start-Sleep -Seconds 2; Write-Host "== inject output"; Get-Content "$work\inject.out","$work\inject.err" -ErrorAction SilentlyContinue }

Write-Host "== processes"
Get-Process | Where-Object { $_.Path -and $_.Path.StartsWith($pkg.InstallLocation, [StringComparison]::OrdinalIgnoreCase) } | Select-Object Name, Id, StartTime | Format-Table -AutoSize | Out-String
Write-Host "== global state"
node "$probe\state-check.cjs" "$codexHome\.codex-global-state.json"
Write-Host "== imagegen system skill at the path Xingmang disables: $(Test-Path "$codexHome\skills\.system\imagegen\SKILL.md")"
Get-ChildItem "$codexHome\skills\.system" -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Name
Write-Host "== config.toml after run (desktop table)"
Select-String -Path "$codexHome\config.toml" -Pattern 'desktop|localeOverride|conversationDetailMode' | ForEach-Object { $_.Line }
Write-Host "== codex logs"
$files = @()
foreach ($r in $env:PROBE_LOG_ROOTS.Split('|')) { if (Test-Path $r) { $files += Get-ChildItem $r -Recurse -File -Filter '*.log' -ErrorAction SilentlyContinue } }
foreach ($f in ($files | Sort-Object LastWriteTime)) {
  $lines = Get-Content $f.FullName
  "--- $($f.FullName) ($($f.Length) bytes, $($lines.Count) lines)"
  "durable starts: $(($lines | Select-String -SimpleMatch 'Starting app-server connection hostId=durable').Count); need-ChatGPT: $(($lines | Select-String -SimpleMatch 'start a durable thread').Count)"
  $lines | Select-String -Pattern 'force|FORCE_CLI|cli|statsig|i18n|locale|config|warn|error' | Where-Object { $_.Line -notmatch 'hostId=durable|manager_state_set' } | Select-Object -Last 60 | ForEach-Object { $l = $_.Line; if ($l.Length -gt 500) { $l.Substring(0, 500) } else { $l } }
  "... tail"
  $lines | Where-Object { $_ -notmatch 'hostId=durable|manager_state_set' } | Select-Object -Last 40 | ForEach-Object { if ($_.Length -gt 500) { $_.Substring(0, 500) } else { $_ } }
}
Write-Host "== relay log"; Get-Content "$work\relay.out" -ErrorAction SilentlyContinue | Select-Object -First 60
Get-Process | Where-Object { $_.Path -and $_.Path.StartsWith($pkg.InstallLocation, [StringComparison]::OrdinalIgnoreCase) } | Stop-Process -Force -ErrorAction SilentlyContinue
Stop-Process -Id $relay.Id -Force -ErrorAction SilentlyContinue
