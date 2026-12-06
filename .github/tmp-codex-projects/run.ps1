# 临时：在干净 Windows 上真装官方 Codex，复现「登过 ChatGPT 后改用密钥，重开项目没了」，核完就删
param([string]$Msix, [string]$Scenario)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$here = $PSScriptRoot
Add-AppxPackage -Path $Msix
$app = (Get-StartApps | Where-Object { $_.AppID -like 'OpenAI.Codex*!App' } | Select-Object -First 1).AppID
Write-Host "APPID $app"
$codexHome = Join-Path $env:USERPROFILE '.codex'
New-Item -ItemType Directory -Force -Path $codexHome, 'C:\work\XmProjAlpha', 'C:\work\XmProjBeta', 'C:\work\XmProjGamma' | Out-Null
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class ProbeActivation {
  [ComImport, Guid("45BA127D-10A8-46EA-8AB7-56EA9078943C")] private class ApplicationActivationManager {}
  [ComImport, Guid("2e941141-7f97-4756-ba1d-9decde894a3d"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  private interface IApplicationActivationManager {
    [PreserveSig] int ActivateApplication([MarshalAs(UnmanagedType.LPWStr)] string appUserModelId, [MarshalAs(UnmanagedType.LPWStr)] string arguments, uint options, out uint processId);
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
$port = 9333
function Start-Codex([string]$Workspace) {
  $cdpArgs = "--remote-debugging-port=$port --remote-debugging-address=127.0.0.1 --remote-allow-origins=http://127.0.0.1:$port"
  $codexPid = [ProbeActivation]::Activate($app, $cdpArgs)
  Write-Host "LAUNCH pid=$codexPid"
  Start-Sleep -Seconds 25
  if ($Workspace) {
    $url = 'codex://threads/new?path=' + [Uri]::EscapeDataString($Workspace)
    [ProbeActivation]::Activate($app, $url) | Out-Null
    Write-Host "DEEPLINK $Workspace"
    Start-Sleep -Seconds 20
  }
}
function Stop-Codex {
  $procs = @(Get-Process | Where-Object { $_.Path -and $_.Path -like '*WindowsApps*OpenAI.Codex*' })
  foreach ($p in $procs) { if ($p.MainWindowHandle -ne 0) { [void]$p.CloseMainWindow() } }
  Start-Sleep -Seconds 12
  $left = @(Get-Process | Where-Object { $_.Path -and $_.Path -like '*WindowsApps*OpenAI.Codex*' })
  Write-Host "STOP closed=$($procs.Count) leftover=$($left.Count)"
  $left | Stop-Process -Force -ErrorAction SilentlyContinue
  Start-Sleep -Seconds 3
}
function Snap([string]$Label, [switch]$Shot) {
  if ($Shot) { node "$here\cdp.mjs" $port $Label shot } else { node "$here\cdp.mjs" $port $Label }
}
function Dump([string]$Label) { node "$here\state.mjs" $codexHome $Label }
function Phase([string]$Label, [string]$Workspace, [string]$Second) {
  Start-Codex $Workspace
  Snap "$Label-a" -Shot
  if ($Second) {
    $url = 'codex://threads/new?path=' + [Uri]::EscapeDataString($Second)
    [ProbeActivation]::Activate($app, $url) | Out-Null
    Write-Host "DEEPLINK $Second"
    Start-Sleep -Seconds 20
    Snap "$Label-b" -Shot
  }
  Stop-Codex
  Dump $Label
}

if ($Scenario -eq 'chatgpt') {
  node "$here\fakeauth.mjs" $codexHome
  Phase 'c1-chatgpt' 'C:\work\XmProjAlpha' ''
  node "$here\keyauth.mjs" $codexHome
  Phase 'c2-key-first' '' 'C:\work\XmProjBeta'
  Phase 'c3-key-restart' '' ''
  Phase 'c4-key-restart-again' '' ''
} else {
  node "$here\keyauth.mjs" $codexHome
  Phase 'k1-key' 'C:\work\XmProjAlpha' ''
  Phase 'k2-key-restart' '' ''
  node "$here\legacy.mjs" $codexHome
  Dump 'l0-legacy-seeded'
  Phase 'l1-legacy-first' '' 'C:\work\XmProjGamma'
  Phase 'l2-legacy-restart' '' ''
}
Get-ChildItem -Recurse "$env:LOCALAPPDATA\Packages\OpenAI.Codex_*\LocalCache\Local\Codex\Logs" -Filter *.log -ErrorAction SilentlyContinue | ForEach-Object {
  Write-Host "LOG $($_.Name) $($_.Length)"
  Select-String -Path $_.FullName -Pattern 'owner|account|signed|project' -SimpleMatch:$false | Select-Object -First 40 | ForEach-Object { Write-Host ("  " + $_.Line.Substring(0, [Math]::Min(300, $_.Line.Length))) }
}
