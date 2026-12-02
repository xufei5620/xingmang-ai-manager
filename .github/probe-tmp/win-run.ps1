# 临时探测：在干净的 Windows 机器上装官方 Codex 桌面端，按星芒的样子写好配置（可选加一行只许密钥登录），数打开设置后云端对话重连次数。核完就删。
param([string]$Net = 'open', [string]$Launch = 'plain', [int]$Rounds = 2, [string]$Variant = 'baseline')
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$probe = Join-Path $env:GITHUB_WORKSPACE '.github\probe-tmp'
$work = 'C:\probe'
New-Item -ItemType Directory -Force -Path $work | Out-Null
Set-Location $work

Write-Host "== OS"; (Get-CimInstance Win32_OperatingSystem | Select-Object Caption, Version, BuildNumber | Format-List | Out-String).Trim()
Write-Host "== session"; try { [System.Diagnostics.Process]::GetCurrentProcess().SessionId } catch { "n/a" }

Write-Host "== download"
Invoke-WebRequest -UseBasicParsing -Uri 'https://persistent.oaistatic.com/codex-app-prod/ChatGPT-x64.msix' -OutFile "$work\pkg.msix"
(Get-Item "$work\pkg.msix").Length
Write-Host "== install"
Add-AppxPackage -Path "$work\pkg.msix"
$pkg = Get-AppxPackage -Name 'OpenAI.Codex*' | Select-Object -First 1
$pkg | Select-Object Name, Version, PackageFamilyName, InstallLocation | Format-List | Out-String
$appId = ((Get-AppxPackageManifest $pkg).Package.Applications.Application | Select-Object -First 1).Id
$aumid = "$($pkg.PackageFamilyName)!$appId"
Write-Host "AUMID $aumid"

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
$extraTop = ""
if ($Variant -eq 'forcedapi') { $extraTop = 'forced_login_method = "api"' }
# patchfastfail: 星芒不接通界面开关（让它立刻失败），中文改用星芒自己的中文补丁；dropdurable: 界面开关照通，打开设置前在界面里拦掉发往云端对话主机的消息
Write-Host "== variant $Variant"
$toml = @"
model_provider = "xingmang"
model = "gpt-5.5"
review_model = "gpt-5.5"
model_reasoning_effort = "xhigh"
approval_policy = "on-request"
sandbox_mode = "workspace-write"
check_for_update_on_startup = false
suppress_unstable_features_warning = true
$extraTop

[model_providers.xingmang]
name = "Xingmang"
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
Get-Content "$codexHome\config.toml"

$blockNames = @('chatgpt.com','www.chatgpt.com','api.openai.com','auth.openai.com','openai.com','cdn.openai.com','cdn.oaistatic.com','github.com','raw.githubusercontent.com','objects.githubusercontent.com','codeload.github.com','release-assets.githubusercontent.com','registry.npmjs.org','sentry.io')
$statsigNames = @('ab.chatgpt.com','statsigcdn.openai.com','api.oaistatsig.com','featureassets.org','prodregistryv2.org','api.statsig.com','events.statsigapi.net','statsigapi.net','featuregates.org')
if ($Net -eq 'blocked' -or $Net -eq 'slow') {
  $names = $blockNames
  if ($Net -eq 'blocked') { $names = $names + $statsigNames + @('persistent.oaistatic.com') }
  Write-Host "== blackhole hosts: $($names -join ', ')"
  if ($Net -eq 'slow') {
    $real = ([System.Net.Dns]::GetHostAddresses('persistent.oaistatic.com') | Where-Object { $_.AddressFamily -eq 'InterNetwork' } | Select-Object -First 1).IPAddressToString
    "persistent.oaistatic.com real address $real, throttled to 40 KB/s"
    $slow = Start-Process -FilePath node -ArgumentList "`"$probe\slow-relay.mjs`" $real 40000" -PassThru -NoNewWindow -RedirectStandardOutput "$work\slow.out" -RedirectStandardError "$work\slow.err"
    Start-Sleep -Seconds 2
    Add-Content -Path "$env:SystemRoot\System32\drivers\etc\hosts" -Value '127.0.0.1 persistent.oaistatic.com'
  }
  $lines = $names | ForEach-Object { "192.0.2.1 $_" }
  Add-Content -Path "$env:SystemRoot\System32\drivers\etc\hosts" -Value $lines
  ipconfig /flushdns | Out-Null
  try { Invoke-WebRequest -UseBasicParsing -TimeoutSec 8 -Uri 'https://chatgpt.com/' | Out-Null; 'chatgpt.com still reachable?!' } catch { "chatgpt.com blocked: $($_.Exception.Message)" }
  if ($Net -eq 'slow') { $sw = [Diagnostics.Stopwatch]::StartNew(); try { Invoke-WebRequest -UseBasicParsing -TimeoutSec 20 -Uri 'https://persistent.oaistatic.com/codex-primary-runtime/latest/win32-x64/LATEST.json' | Select-Object -ExpandProperty Content } catch { "slow check failed: $($_.Exception.Message)" }; "slow check took $($sw.ElapsedMilliseconds) ms" }
}

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class ProbeActivation {
  [ComImport, Guid("45BA127D-10A8-46EA-8AB7-56EA9078943C")]
  private class ApplicationActivationManager {}
  [ComImport, Guid("2e941141-7f97-4756-ba1d-9decde894a3d"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  private interface IApplicationActivationManager {
    [PreserveSig]
    int ActivateApplication([MarshalAs(UnmanagedType.LPWStr)] string appUserModelId,
      [MarshalAs(UnmanagedType.LPWStr)] string arguments, uint options, out uint processId);
  }
  public static uint Activate(string appUserModelId, string arguments) {
    var manager = (IApplicationActivationManager)Activator.CreateInstance(typeof(ApplicationActivationManager));
    uint processId;
    var result = manager.ActivateApplication(appUserModelId, arguments, 0, out processId);
    if (result < 0) Marshal.ThrowExceptionForHR(result);
    return processId;
  }
}
'@

function Show-CodexLogs([string]$label) {
  Write-Host "== codex logs ($label)"
  $roots = @("$env:LOCALAPPDATA\Codex\Logs") + (Get-ChildItem "$env:LOCALAPPDATA\Packages" -Directory -Filter 'OpenAI.Codex*' -ErrorAction SilentlyContinue | ForEach-Object { Join-Path $_.FullName 'LocalCache\Local\Codex\Logs' })
  foreach ($r in $roots) {
    if (-not (Test-Path $r)) { "missing $r"; continue }
    Get-ChildItem $r -Recurse -File | Sort-Object LastWriteTime | ForEach-Object {
      "--- $($_.FullName) ($($_.Length) bytes)"
      Get-Content $_.FullName -Tail 400 | ForEach-Object { if ($_.Length -gt 700) { $_.Substring(0, 700) } else { $_ } }
    }
  }
}
function Stop-Codex {
  Get-Process | Where-Object { $_.Path -and $_.Path.StartsWith($pkg.InstallLocation, [StringComparison]::OrdinalIgnoreCase) } | ForEach-Object { "stop $($_.Name) $($_.Id)"; Stop-Process -Id $_.Id -Force -ErrorAction SilentlyContinue }
  Start-Sleep -Seconds 3
}

foreach ($round in 1..$Rounds) {
  Write-Host "== round $round launch"
  $port = 9229 + $round
  $launchArgs = "--remote-debugging-port=$port --remote-debugging-address=127.0.0.1 --remote-allow-origins=http://127.0.0.1:$port --lang=zh-CN"
  if ($Launch -eq 'fastfail' -or $Variant -eq 'patchfastfail') { $launchArgs = "$launchArgs --host-resolver-rules=`"MAP ab.chatgpt.com 127.0.0.1:1`"" }
  if ($Variant -eq 'dropdurable') { $env:PROBE_DROP_DURABLE = '1' }
  "args $launchArgs"
  $launchedPid = [ProbeActivation]::Activate($aumid, $launchArgs)
  "pid $launchedPid"
  $inject = $null
  if ($Variant -eq 'patchfastfail') {
    $inject = Start-Process -FilePath node -ArgumentList "`"$probe\inject.mjs`" $port $launchedPid" -PassThru -NoNewWindow -RedirectStandardOutput "$work\inject.out" -RedirectStandardError "$work\inject.err"
  }
  cmd /c "node --max-old-space-size=6144 `"$probe\win-driver.mjs`" $round $port 2>&1"
  if ($inject) { Write-Host "== inject output"; Get-Content "$work\inject.out","$work\inject.err" -ErrorAction SilentlyContinue }
  Write-Host "== processes"
  Get-Process | Where-Object { $_.Path -and $_.Path.StartsWith($pkg.InstallLocation, [StringComparison]::OrdinalIgnoreCase) } | Select-Object Name, Id, StartTime | Format-Table -AutoSize | Out-String
  Write-Host "== runtime cache"
  Get-ChildItem "$env:USERPROFILE\.cache" -Recurse -Depth 2 -ErrorAction SilentlyContinue | Select-Object -First 30 FullName | Format-Table -HideTableHeaders | Out-String
  Show-CodexLogs "after round $round"
  Stop-Codex
}
Write-Host "== relay log"; Get-Content "$work\relay.out" -ErrorAction SilentlyContinue | Select-Object -First 60
Stop-Process -Id $relay.Id -Force -ErrorAction SilentlyContinue
