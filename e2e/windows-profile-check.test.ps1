# No account, package or machine changes. The real entry point must refuse this run.
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$entry = Join-Path $PSScriptRoot 'windows-profile-check.ps1'
if (-not (Test-Path -LiteralPath $entry)) { throw 'Missing Windows profile check entry point' }
. $entry

function Assert-ProfileTest($Condition, $Message) {
  if (-not $Condition) { throw $Message }
}

$cases = @(Get-ProfileCases)
Assert-ProfileTest ($cases.Count -eq 3) 'Expected three different Windows accounts'
Assert-ProfileTest ($cases[0] -match '[\u4e00-\u9fff]') 'Missing Chinese profile'
Assert-ProfileTest ($cases[1] -match '\S \S') 'Missing profile with a space'
Assert-ProfileTest ($cases[2] -cmatch '^[A-Za-z0-9]+$') 'Missing ordinary profile'
Assert-ProfileTest (@($cases | Where-Object { $_.Length -gt 20 }).Count -eq 0) 'Account name too long'
Assert-ProfileTest ((Get-ProfileCases)[0] -ne $cases[0]) 'Two runs reused a name'

$runner = Join-Path $PSHOME 'pwsh.exe'
$info = New-ProfileStartInfo $runner @('-NoProfile', '-NonInteractive', '-Command', 'exit 17')
$caught = $false
try { Invoke-ProfileProcess $info 15 } catch { $caught = $_.Exception.Message -match '17$' }
Assert-ProfileTest $caught 'Failed child process was reported as successful'
$info = New-ProfileStartInfo $runner @('-NoProfile', '-NonInteractive', '-Command', 'Start-Sleep -Seconds 8')
$caught = $false
try { Invoke-ProfileProcess $info 1 } catch { $caught = $_.Exception.Message -match '超时' }
Assert-ProfileTest $caught 'Hung child process was reported as successful'

# Even a direct call of the worker must not start anything on a developer PC.
$caught = $false
try { Invoke-ProfileSession } catch { $caught = $_.Exception.Message -match '测试机' }
Assert-ProfileTest $caught 'Worker ran outside its private staging directory'

function Test-ProfileRemoval {
  $sid = 'S-1-5-21-123-456-789-5555'
  $user = [pscustomobject]@{ Name = $cases[0]; SID = [pscustomobject]@{ Value = $sid } }
  $parent = Split-Path -LiteralPath ([Environment]::GetFolderPath('UserProfile'))
  $record = [pscustomobject]@{
    SID = $sid
    Loaded = $false
    Special = $false
    LocalPath = Join-Path $parent $user.Name
  }
  $log = [Collections.Generic.List[string]]::new()
  function Get-CimInstance($ClassName, $Filter) {
    Assert-ProfileTest ($ClassName -eq 'Win32_UserProfile' -and $Filter -eq "SID='$sid'") 'Unscoped profile query'
    if ($log.Count -eq 0) { return $record }
    return $null
  }
  function Remove-CimInstance($InputObject) { $log.Add($InputObject.LocalPath) }
  function Remove-LocalUser($SID) { $log.Add($SID.Value) }
  Remove-ProfileAccount $user
  Assert-ProfileTest (($log -join '|') -eq ($record.LocalPath + '|' + $sid)) 'Expected profile then SID cleanup'
  $log.Clear()
  $record.LocalPath = Join-Path $parent 'unrelated'
  $caught = $false
  try { Remove-ProfileAccount $user } catch { $caught = $_.Exception.Message -match '目录无法确认' }
  Assert-ProfileTest ($caught -and ($log -join '|') -eq $sid) 'Touched an unrelated profile or forgot to remove the test account'
}
Test-ProfileRemoval

function Test-ProfileLogon {
  $user = [pscustomobject]@{ Name = $cases[1]; SID = [pscustomobject]@{ Value = 'S-1-5-21-1000' } }
  $script:NodePath = 'C:\test tools\node.exe'
  function Invoke-ProfileProcess($Info, $Seconds) {
    Assert-ProfileTest ($Info.LoadUserProfile -and $Info.UserName -eq $cases[1]) 'Must actually log on as the standard user'
    Assert-ProfileTest (-not $Info.UseShellExecute -and $Info.Domain -eq [Environment]::MachineName) 'Expected direct local process start'
    Assert-ProfileTest ($Info.ArgumentList.Contains($script:NodePath)) 'Lost a path with spaces'
    Assert-ProfileTest ($Info.ArgumentList.Contains($user.SID.Value)) 'Worker should verify its own identity'
    Assert-ProfileTest ($Info.ArgumentList.Contains('C:\星芒 目录\windows-profile-check.ps1')) 'Lost the script path'
  }
  $secret = [securestring]::new()
  try { Invoke-ProfileWorker $user $secret 'C:\星芒 目录' 'check' } finally { $secret.Dispose() }
}
Test-ProfileLogon

function Test-ProfileElevation {
  function Invoke-ProfileProcess($Info, $Seconds) {
    Assert-ProfileTest (-not $Info.UseShellExecute -and $Info.ArgumentList[0] -eq '/S') 'An interactive installer could prompt the runner'
    if ($code) { throw [ComponentModel.Win32Exception]::new($code) }
  }
  foreach ($code in 740, 5, 2, 0) {
    $approved = $false
    try { Request-ProfileInstallation; $approved = $true } catch {
      if ($code -eq 740) { throw }
    }
    Assert-ProfileTest ($approved -eq ($code -eq 740)) "Unexpected fallback for $code"
  }
}
Test-ProfileElevation

# Replace OS operations before exercising any of the orchestration.
$script:events = [Collections.Generic.List[string]]::new()
$script:failAt = ''
function Record-Step($Step) {
  $script:events.Add($Step)
  if ($script:failAt -eq $Step) { throw "failure in $Step" }
}
function New-LocalUser($Name, $Password, $AccountExpires) {
  Record-Step 'create'
  Assert-ProfileTest ($Password -is [securestring]) 'Password should stay in memory'
  Assert-ProfileTest ($AccountExpires -gt (Get-Date)) 'Expected a finite account lifetime'
  [pscustomobject]@{ Name = $Name; SID = 'S-1-5-21-1000' }
}
function Add-ProfileToUsers($User) { Record-Step 'users' }
function Invoke-ProfileWorker($User, $Password, $Stage, $Phase) {
  Assert-ProfileTest ($User.Name -eq $cases[1]) 'Lost the account name'
  Record-Step $Phase
}
function Install-ProfileApp($Installer, $Version) { Record-Step 'install' }
function Uninstall-ProfileApp { Record-Step 'uninstall' }
function Remove-ProfileAccount($User) {
  Assert-ProfileTest ($User.SID -eq 'S-1-5-21-1000') 'Removing a different user'
  Record-Step 'remove'
}

$scenarios = @{
  '' = 'create users prepare install check uninstall remove'
  create = 'create'
  users = 'create users remove'
  prepare = 'create users prepare uninstall remove'
  install = 'create users prepare install uninstall remove'
  check = 'create users prepare install check uninstall remove'
  uninstall = 'create users prepare install check uninstall remove'
  remove = 'create users prepare install check uninstall remove'
}
foreach ($step in $scenarios.Keys) {
  $script:failAt = $step
  $script:events.Clear()
  $failed = $false
  try {
    Invoke-ProfileCase -Name $cases[1] -Stage 'test stage' -Installer 'setup.exe' -Version '0.9.1'
  } catch {
    if ($_.Exception.Message -ne "failure in $step") { throw }
    $failed = $true
  }
  Assert-ProfileTest ($failed -eq [bool]$step) "Wrong outcome for $step"
  Assert-ProfileTest (($script:events -join ' ') -eq $scenarios[$step]) "Wrong cleanup after '$step': $script:events"
}
Write-Output 'Profile cases and all eight cleanup paths passed'
