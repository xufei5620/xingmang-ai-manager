#requires -Version 7.2
# Run on a fresh GitHub-hosted Windows x64 machine after compile, packaging
# and ci-block-production-hosts.cjs. See the X-99 handoff for the npm pack step.
# pwsh -File e2e/windows-profile-check.ps1 -Installer <Setup.exe> -Version <0.9.x> -Packages <dir>
[CmdletBinding()]
param(
  [string]$Installer,
  [string]$Version,
  [string]$Packages,
  [string]$ProfileSid,
  [ValidateSet('prepare','check')][string]$Phase,
  [string]$NodePath
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

function Get-ProfileCases {
  $suffix = [guid]::NewGuid().ToString('N').Substring(0, 8)
  "星芒$suffix", "XM Space$suffix", "XMUser$suffix"
}

function Test-ProfileAdmin {
  $principal = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())
  $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

function New-ProfileStartInfo([string]$File, [string[]]$Arguments) {
  $info = [Diagnostics.ProcessStartInfo]::new($File)
  $info.UseShellExecute = $false
  $info.CreateNoWindow = $true
  $info.WindowStyle = 'Hidden'
  $info.WorkingDirectory = Split-Path -LiteralPath $File
  foreach ($arg in $Arguments) { $info.ArgumentList.Add($arg) }
  return $info
}

function Invoke-ProfileProcess($Info, [int]$Seconds) {
  $process = [Diagnostics.Process]::Start($Info)
  try {
    if (-not $process.WaitForExit(1000 * $Seconds)) {
      $process.Kill($true)
      $process.WaitForExit(10000) | Out-Null
      throw "等待 $([IO.Path]::GetFileName($Info.FileName)) 超时"
    }
    if ($process.ExitCode -ne 0) { throw "$([IO.Path]::GetFileName($Info.FileName)) 退出码 $($process.ExitCode)" }
  } finally {
    $process.Dispose()
  }
}

function Invoke-ProfileWorker($User, $Password, $Stage, $Phase) {
  # With a secondary logon let Windows build the environment. Do not copy
  # the runner's HOME, npm config, tokens or writable temp path into it.
  $info = New-ProfileStartInfo (Join-Path $PSHOME 'pwsh.exe') @(
    '-NoProfile', '-NonInteractive', '-File', (Join-Path $Stage 'windows-profile-check.ps1'),
    '-ProfileSid', $User.SID.Value, '-Phase', $Phase, '-NodePath', $script:NodePath
  )
  $info.Domain = [Environment]::MachineName
  $info.UserName = $User.Name
  $info.Password = $Password
  $info.LoadUserProfile = $true
  $info.WorkingDirectory = $Stage
  Invoke-ProfileProcess $info 480
}

function Set-ProfileEnvironment($Sid) {
  $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
  if ($identity.User.Value -ne $Sid -or (Test-ProfileAdmin) -or $identity.Groups.Value -contains 'S-1-5-32-544') {
    throw '临时账号身份或普通权限不符'
  }
  $root = [Environment]::GetFolderPath('UserProfile')
  $roaming = [Environment]::GetFolderPath('ApplicationData', 'Create')
  $local = [Environment]::GetFolderPath('LocalApplicationData', 'Create')
  if ([IO.Path]::GetFileName($root) -ne [Environment]::UserName -or
      $roaming -ne (Join-Path $root 'AppData\Roaming') -or $local -ne (Join-Path $root 'AppData\Local')) {
    throw '当前账号没有使用自己的配置目录'
  }
  $env:USERPROFILE = $env:HOME = $root
  $env:APPDATA = $roaming
  $env:LOCALAPPDATA = $local
  $env:TEMP = $env:TMP = Join-Path $local 'Temp'
  [IO.Directory]::CreateDirectory($env:TEMP) | Out-Null
  $env:CI = $env:GITHUB_ACTIONS = 'true'
  foreach ($key in 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NODE_OPTIONS', 'ELECTRON_RUN_AS_NODE') {
    [Environment]::SetEnvironmentVariable($key, $null, 'Process')
  }
}

function Request-ProfileInstallation {
  # The shipping NSIS package requests admin. Only ERROR_ELEVATION_REQUIRED
  # permits the runner to perform the machine step. No UAC prompts or new admins.
  $setup = New-ProfileStartInfo (Join-Path $PSScriptRoot 'Setup.exe') @('/S')
  try {
    Invoke-ProfileProcess $setup 300
  } catch [System.ComponentModel.Win32Exception] {
    if ($_.Exception.NativeErrorCode -ne 740) { throw }
    return
  }
  throw '全机安装包没有要求管理员权限，请重新核对安装方式'
}

function Invoke-ProfileSession {
  if (-not $Phase -or (Split-Path -LiteralPath $PSScriptRoot) -ne [Environment]::GetFolderPath('ProgramFiles') -or
      [IO.Path]::GetFileName($PSScriptRoot) -notmatch '^xm-profile-[0-9a-f]{32}$') {
    throw '只允许在测试机本轮准备的目录内检查临时账号'
  }
  Set-ProfileEnvironment $ProfileSid
  $data = Join-Path $env:APPDATA 'xingmang-ai-manager'
  if (Test-Path -LiteralPath $data) { throw '账号已有星芒数据，不能用旧日志验收' }
  if ($Phase -eq 'prepare') {
    Request-ProfileInstallation
    return
  }
  $app = [Diagnostics.Process]::Start((New-ProfileStartInfo $script:AppExe @()))
  try {
    $log = Join-Path $data 'logs\runtime.jsonl'
    $check = New-ProfileStartInfo $NodePath @((Join-Path $PSScriptRoot 'windows-profile-check.cjs'), 'check', $log)
    $check.WorkingDirectory = $env:USERPROFILE
    Invoke-ProfileProcess $check 420
    if ($app.HasExited) { throw '星芒打开后提前退出了' }
  } finally {
    if (-not $app.HasExited) {
      $app.Kill($true)
      if (-not $app.WaitForExit(15000)) { throw '星芒未退出' }
    }
    $app.Dispose()
  }
}

function Install-ProfileApp($Installer, $Version) {
  Invoke-ProfileProcess (New-ProfileStartInfo $Installer @('/S')) 900
  if (-not (Test-Path -LiteralPath $script:AppExe -PathType Leaf)) { throw '没有装好星芒' }
  $asar = Join-Path $script:AppDir 'resources\app.asar'
  & $script:NodePath (Join-Path $PSScriptRoot 'windows-profile-check.cjs') version $asar $Version
  if ($LASTEXITCODE -ne 0) { throw '安装版本核对失败' }
}

function Uninstall-ProfileApp {
  if (-not (Test-Path -LiteralPath $script:AppDir)) { return }
  $files = @(Get-ChildItem -LiteralPath $script:AppDir -File -Filter 'Uninstall *.exe')
  if ($files.Count -ne 1) { throw '没有找到唯一的星芒卸载程序' }
  Invoke-ProfileProcess (New-ProfileStartInfo $files[0].FullName @('/S')) 300
  # NSIS relaunches the uninstaller in a temporary folder.
  $deadline = [DateTime]::UtcNow.AddMinutes(2)
  while (Test-Path -LiteralPath $script:AppDir) {
    if ([DateTime]::UtcNow -ge $deadline) { throw '上一轮安装目录未清空' }
    Start-Sleep -Milliseconds 500
  }
}

function Add-ProfileToUsers($User) {
  $group = Get-LocalGroup -SID 'S-1-5-32-545'
  if (-not (Get-LocalGroupMember -Group $group | Where-Object { $_.SID -eq $User.SID })) {
    Add-LocalGroupMember -Group $group -Member $User
  }
}

function Remove-ProfileAccount($User) {
  # Never remove by name or recurse into a user-controlled directory.
  $sid = $User.SID.Value
  try {
    $deadline = [DateTime]::UtcNow.AddSeconds(45)
    do {
      $record = Get-CimInstance -ClassName Win32_UserProfile -Filter "SID='$sid'"
      if (-not $record) { return }
      $profiles = Split-Path -LiteralPath ([Environment]::GetFolderPath('UserProfile'))
      if ($record.Special -or $record.SID -ne $sid -or $record.LocalPath -ne (Join-Path $profiles $User.Name)) {
        throw '临时账号配置目录无法确认'
      }
      if (-not $record.Loaded) {
        Remove-CimInstance -InputObject $record
        return
      }
      Start-Sleep -Milliseconds 500
    } while ([DateTime]::UtcNow -lt $deadline)
    throw '临时账号仍占用配置目录'
  } finally {
    Remove-LocalUser -SID $User.SID
  }
}

function Invoke-ProfileCase($Name, $Stage, $Installer, $Version) {
  $password = [securestring]::new()
  try {
    foreach ($c in ('Xm9!' + [guid]::NewGuid().ToString('N')).ToCharArray()) { $password.AppendChar($c) }
    $password.MakeReadOnly()
    $user = New-LocalUser -Name $Name -Password $password -AccountExpires (Get-Date).AddHours(2)
    try {
      Add-ProfileToUsers $user
      try {
        Invoke-ProfileWorker $user $password $Stage 'prepare'
        Install-ProfileApp $Installer $Version
        Invoke-ProfileWorker $user $password $Stage 'check'
      } finally {
        Uninstall-ProfileApp
      }
    } finally {
      Remove-ProfileAccount $user
    }
  } finally {
    $password.Dispose()
  }
}

function Invoke-ProfileMatrix {
  if (-not $IsWindows -or -not [Environment]::Is64BitProcess -or
      $env:GITHUB_ACTIONS -cne 'true' -or $env:RUNNER_ENVIRONMENT -cne 'github-hosted' -or
      $env:RUNNER_OS -cne 'Windows' -or $env:RUNNER_ARCH -cne 'X64' -or -not (Test-ProfileAdmin)) {
    throw '只在一次性 GitHub 托管的 Windows x64 管理员测试机上运行'
  }
  if ($Version -notmatch '^0\.9\.\d+$' -or -not (Test-Path -LiteralPath $Installer -PathType Leaf) -or
      -not (Test-Path -LiteralPath $Packages -PathType Container)) { throw '需要测试安装包、0.9 测试版本号和本机安装包目录' }
  if (Test-Path -LiteralPath $script:AppDir) { throw '测试机已有星芒，停止安装' }
  $script:NodePath = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
  $stage = Join-Path ([Environment]::GetFolderPath('ProgramFiles')) ('xm-profile-' + [guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Path $stage | Out-Null
  try {
    $helper = Join-Path $PSScriptRoot 'windows-profile-check.cjs'
    & $script:NodePath $helper prepare $Packages $stage
    if ($LASTEXITCODE -ne 0) { throw '正式环境隔离或安装包核对失败' }
    Copy-Item -LiteralPath $PSCommandPath, $helper -Destination $stage
    $setup = Join-Path $stage 'Setup.exe'
    Copy-Item -LiteralPath $Installer -Destination $setup
    foreach ($name in Get-ProfileCases) {
      Write-Host "开始检查临时账号 $name"
      Invoke-ProfileCase -Name $name -Stage $stage -Installer $setup -Version $Version
      Write-Host "$name 安装、启动、运行日志、Node.js 和 Claude Code 版本、清理均通过"
    }
  } finally {
    if ((Resolve-Path -LiteralPath $stage).Path -ne $stage) { throw '临时安装包目录位置不符' }
    Get-ChildItem -LiteralPath $stage -File | ForEach-Object { Remove-Item -LiteralPath $_.FullName -Force }
    Remove-Item -LiteralPath $stage
  }
}

if ($MyInvocation.InvocationName -ne '.') {
  $script:AppDir = Join-Path ([Environment]::GetFolderPath('ProgramFiles')) 'xingmang-ai-manager'
  $script:AppExe = Join-Path $script:AppDir '星芒AI管理工具.exe'
  if ($ProfileSid) { Invoke-ProfileSession } else { Invoke-ProfileMatrix }
}
