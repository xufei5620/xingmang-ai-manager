param(
  [Parameter(Mandatory = $true)][string]$Installer,
  # The installer customers have now. Installed first, so the upgrades below run
  # its uninstaller, the way they do on a customer's machine. Without it the
  # freshly built installer stands in for the old version as well.
  [string]$ReleasedInstaller = ''
)

# Every upgrade runs the installed version's uninstaller with --updated before
# the new files go in. That uninstaller moves each entry of the install
# manifest aside (build/installer.nsh, un.xingmangRemoveInstalledFiles) and, as
# soon as one cannot be moved, puts back what it moved and gives up with exit
# code 2. The template's installer then showed "Failed to uninstall old
# application files. Please try running the installer again.: 2" and quit:
# English, no way forward, and on an updater-run (silent) upgrade the only
# thing the customer sees.
#
# The smoke drives the two ways an entry cannot be moved:
#   1. the manifest names a file that is no longer there. The uninstallers up
#      to 0.2.22 count that as "cannot move" every time, so the machine could
#      never upgrade again; the installer now drops such entries from the
#      manifest before it runs the old uninstaller, and the new uninstaller
#      skips them by itself;
#   2. another program holds a file open. Silent updates must exit 2 without
#      a dialog. Interactive updates offer a Chinese retry dialog. Cancelling
#      keeps the old version, retrying after the file is free upgrades it.
#
# The dialogs are found and answered through the Win32 API, so a regression
# shows up as a failed check instead of an installer waiting for a click until
# the step times out. CI only; the finally block removes what it made.

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

function Check([bool]$condition, [string]$message) {
  if (-not $condition) { throw "CHECK FAILED: $message" }
  Write-Output "ok - $message"
}

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class XingmangInstallerDialog {
  delegate bool EnumWindowsProc(IntPtr hwnd, IntPtr lParam);

  [DllImport("user32.dll")]
  static extern bool EnumWindows(EnumWindowsProc callback, IntPtr lParam);
  [DllImport("user32.dll")]
  static extern bool EnumChildWindows(IntPtr parent, EnumWindowsProc callback, IntPtr lParam);
  [DllImport("user32.dll")]
  static extern int GetWindowLongW(IntPtr hwnd, int index);
  [DllImport("user32.dll")]
  static extern bool IsWindowEnabled(IntPtr hwnd);
  [DllImport("user32.dll", EntryPoint = "SendMessageW")]
  static extern IntPtr ButtonMessage(IntPtr hwnd, uint message, IntPtr wParam, IntPtr lParam);
  [DllImport("user32.dll")]
  static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint processId);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  static extern int GetClassName(IntPtr hwnd, StringBuilder name, int capacity);
  [DllImport("user32.dll")]
  static extern bool IsWindowVisible(IntPtr hwnd);
  [DllImport("user32.dll")]
  static extern IntPtr GetDlgItem(IntPtr dialog, int id);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  static extern IntPtr SendMessage(IntPtr hwnd, uint message, IntPtr wParam, StringBuilder lParam);
  [DllImport("user32.dll")]
  static extern bool PostMessage(IntPtr hwnd, uint message, IntPtr wParam, IntPtr lParam);
  [DllImport("user32.dll")]
  static extern bool IsWindow(IntPtr hwnd);

  // A message box is a #32770 dialog owned by the thread that called it.
  public static IntPtr Find(int processId, bool interactive, bool finish) {
    IntPtr found = IntPtr.Zero;
    EnumWindows((hwnd, unused) => {
      uint owner;
      GetWindowThreadProcessId(hwnd, out owner);
      if (owner != (uint)processId || !IsWindowVisible(hwnd)) return true;
      StringBuilder name = new StringBuilder(64);
      GetClassName(hwnd, name, name.Capacity);
      if (name.ToString() != "#32770") return true;
      // The assisted installer itself is also a dialog. Only its outer
      // window has MUI's Back control (3), even when Back is disabled.
      if (interactive && GetDlgItem(hwnd, 3) != IntPtr.Zero) {
        if (finish) FinishWithoutLaunching(hwnd);
        return true;
      }
      found = hwnd;
      return false;
    }, IntPtr.Zero);
    return found;
  }

  // --updated skips the directory page. Only the finish page has a checked
  // Run box. Never advance until we have verified it is clear.
  static void FinishWithoutLaunching(IntPtr wizard) {
    IntPtr next = GetDlgItem(wizard, 1);
    if (!IsWindowEnabled(wizard) || !IsWindowEnabled(next)) return;
    IntPtr run = IntPtr.Zero;
    EnumChildWindows(wizard, (hwnd, unused) => {
      if (!IsWindowVisible(hwnd) || (GetWindowLongW(hwnd, -16) & 15) != 3) return true;
      StringBuilder name = new StringBuilder(32);
      GetClassName(hwnd, name, name.Capacity);
      if (name.ToString() != "Button") return true;
      run = hwnd;
      return false;
    }, IntPtr.Zero);
    // A failed cross-process message can also return zero. Require the
    // checked-to-unchecked transition before telling the wizard to finish.
    if (run == IntPtr.Zero || ButtonMessage(run, 0x00F0, IntPtr.Zero, IntPtr.Zero) != (IntPtr)1) return;
    ButtonMessage(run, 0x00F1, IntPtr.Zero, IntPtr.Zero); // BM_SETCHECK
    if (ButtonMessage(run, 0x00F0, IntPtr.Zero, IntPtr.Zero) == IntPtr.Zero) // BM_GETCHECK
      PostMessage(wizard, 0x0111, (IntPtr)1, next);
  }

  // The message text sits in the static control with id 0xFFFF. WM_GETTEXT,
  // unlike GetWindowText, is marshalled for a control in another process.
  public static string Text(IntPtr dialog) {
    IntPtr label = GetDlgItem(dialog, 0xFFFF);
    if (label == IntPtr.Zero) return "";
    StringBuilder text = new StringBuilder(4096);
    SendMessage(label, 0x000D, (IntPtr)text.Capacity, text);
    return text.ToString();
  }

  // WM_COMMAND with a button id ends a message box with that answer.
  public static void Answer(IntPtr dialog, int buttonId) {
    PostMessage(dialog, 0x0111, (IntPtr)buttonId, IntPtr.Zero);
  }

  public static bool Closed(IntPtr dialog) {
    return !IsWindow(dialog) || !IsWindowVisible(dialog);
  }
}
'@

$IDOK = 1
$IDCANCEL = 2
$IDRETRY = 4
# "Retry" as the dialog spells it, written as code points so the script stays
# ASCII whatever encoding the shell assumes.
$retryWord = [string][char]0x91CD + [char]0x8BD5

function Get-AppExe([string]$dir) {
  return Get-ChildItem -LiteralPath $dir -Filter '*.exe' | Where-Object { $_.Name -notlike 'Uninstall *' } | Select-Object -First 1
}

function Start-Installer([string]$path, [string[]]$switches, [string]$dir, [switch]$Interactive) {
  # /D= has to come last: NSIS takes the rest of the command line as the path.
  if (-not $Interactive) { $switches = @('/S') + $switches }
  $process = Start-Process -FilePath $path -ArgumentList ($switches + "/D=$dir") -PassThru
  # Without touching the handle before the process ends, ExitCode stays empty.
  $null = $process.Handle
  return $process
}

# Waits until the installer either exits ($null) or puts up a message box.
function Wait-ForDialog($process, [int]$seconds, [switch]$Retry, [switch]$Finish) {
  $deadline = (Get-Date).AddSeconds($seconds)
  $declineTemplate = $Retry.IsPresent
  while ((Get-Date) -lt $deadline) {
    if ($process.HasExited) { return $null }
    $dialog = [XingmangInstallerDialog]::Find($process.Id, ($Retry -or $Finish), $Finish.IsPresent)
    if ($dialog -ne [IntPtr]::Zero) {
      if (-not $declineTemplate) { return $dialog }
      # installUtil.nsh offers one more attempt before returning to our
      # handler. Decline that prompt, still within the same deadline.
      [XingmangInstallerDialog]::Answer($dialog, $IDCANCEL)
      Wait-ForClosed $dialog 'returning to the custom handler'
      $declineTemplate = $false
    }
    Start-Sleep -Milliseconds 500
  }
  Stop-Process -Id $process.Id -Force -ErrorAction SilentlyContinue
  throw "the installer neither finished nor asked anything within $seconds seconds"
}

# The answer is posted, not sent: until the box has handled it, looking for
# the next dialog finds this one again.
function Wait-ForClosed($dialog, [string]$stage) {
  $deadline = (Get-Date).AddSeconds(30)
  while (-not [XingmangInstallerDialog]::Closed($dialog)) {
    if ((Get-Date) -ge $deadline) { throw "$stage did not close the dialog it answered" }
    Start-Sleep -Milliseconds 100
  }
}

function Wait-ForExit($process, [string]$stage) {
  if (-not $process.WaitForExit(120000)) {
    Stop-Process -Id $process.Id -Force -ErrorAction SilentlyContinue
    throw "$stage did not exit after the dialog was answered"
  }
  return $process.ExitCode
}

# Upgrades the way the updater does and expects it to finish without asking.
function Update-Quietly([string]$stage, [string]$dir) {
  $process = Start-Installer $Installer @('--updated') $dir
  $dialog = Wait-ForDialog $process 900
  if ($null -ne $dialog) {
    $text = [XingmangInstallerDialog]::Text($dialog)
    [XingmangInstallerDialog]::Answer($dialog, $IDCANCEL)
    [XingmangInstallerDialog]::Answer($dialog, $IDOK)
    $null = Wait-ForExit $process $stage
    Check $false "$stage finishes without a dialog (it showed: $text)"
  }
  Check ($process.ExitCode -eq 0) "$stage exits 0 (got $($process.ExitCode))"
  Check ($null -ne (Get-AppExe $dir)) "$stage left the app in place"
}

function Install-Fresh([string]$stage, [string]$path, [string]$dir) {
  $process = Start-Installer $path @() $dir
  $dialog = Wait-ForDialog $process 900
  Check ($null -eq $dialog) "$stage finishes without a dialog"
  Check ($process.ExitCode -eq 0) "$stage exits 0 (got $($process.ExitCode))"
  Check ($null -ne (Get-AppExe $dir)) "$stage put the app in place"
}

# The manifest the installer leaves under HKLM\Software\<app guid>, found by
# the install location so the guid does not have to be spelled out here.
function Get-ManifestKey([string]$dir) {
  foreach ($key in Get-ChildItem -LiteralPath 'HKLM:\SOFTWARE') {
    $location = $key.GetValue('InstallLocation', $null)
    if ($location -ne $dir) { continue }
    $entries = Join-Path $key.PSPath 'InstalledEntries'
    if (Test-Path -LiteralPath $entries) { return $entries }
  }
  return $null
}

function Get-ManifestEntries([string]$dir) {
  $key = Get-ManifestKey $dir
  # throw rather than Check: whatever Check prints would land in the result.
  if ($null -eq $key) { throw "CHECK FAILED: the install of $dir left no manifest" }
  $item = Get-Item -LiteralPath $key
  $names = @()
  for ($i = 0; $i -lt [int]$item.GetValue('Count'); $i++) {
    $name = $item.GetValue("$i", $null)
    if ($name) { $names += $name }
  }
  return $names
}

function Remove-Install([string]$dir) {
  # A real uninstall (no --updated) skips whatever is already gone, and it
  # clears the registry, so the next scenario starts from a machine without
  # the app instead of upgrading whatever this one left behind.
  $uninstaller = if (Test-Path -LiteralPath $dir) { Get-ChildItem -LiteralPath $dir -Filter 'Uninstall *.exe' | Select-Object -First 1 } else { $null }
  if ($null -ne $uninstaller) {
    $run = Start-Process -FilePath $uninstaller.FullName -ArgumentList @('/S', "_?=$dir") -Wait -PassThru
    if ($run.ExitCode -ne 0) { Write-Output "cleanup: uninstalling $dir exited $($run.ExitCode)" }
  }
  if (Test-Path -LiteralPath $dir) { Remove-Item -LiteralPath $dir -Recurse -Force -ErrorAction SilentlyContinue }
}

$suffix = [Guid]::NewGuid().ToString('N').Substring(0, 8)
# Not under the temp folder: the runner spells that one with an 8.3 name.
$root = $env:SystemDrive + '\'
$failures = @()
$scenarioCount = 0
$script:process = $null
$script:lock = $null

# Each scenario starts from a clean machine and cleans up after itself, so one
# that fails does not leave the next one upgrading a broken install.
function Invoke-Scenario([string]$name, [scriptblock]$body) {
  $script:scenarioCount++
  # instFilesPre would append the product folder on the interactive pass.
  $dir = Join-Path $root "xingmang-ai-manager-upgrade-smoke-$suffix-$($script:scenarioCount)"
  Write-Output "--- $name"
  try {
    & $body $dir
  } catch {
    Write-Output $_.ScriptStackTrace
    Write-Output "FAILED: $name - $_"
    $script:failures += "$name - $_"
  } finally {
    # A failure here must not hide the one that brought us here.
    if ($null -ne $script:process -and -not $script:process.HasExited) { Stop-Process -Id $script:process.Id -Force -ErrorAction SilentlyContinue }
    $script:process = $null
    if ($null -ne $script:lock) { $script:lock.Dispose() }
    $script:lock = $null
    try { Remove-Install $dir } catch { Write-Output "cleanup of ${dir}: $_" }
  }
}

Invoke-Scenario 'a recorded file has gone, upgrading from the released version' {
  param($dir)
  if ($ReleasedInstaller) {
    Install-Fresh 'installing the released version' $ReleasedInstaller $dir
  } else {
    Install-Fresh 'first install' $Installer $dir
  }
  # The installed uninstaller is the released one, which gives up on a missing
  # entry: only the new installer can keep this upgrade going.
  $entries = Get-ManifestEntries $dir
  $gone = $entries | Where-Object { $_ -like 'LICENSE*' } | Select-Object -First 1
  Check ($null -ne $gone) "the manifest records a license file to take away (entries: $($entries -join ', '))"
  Remove-Item -LiteralPath (Join-Path $dir $gone) -Force
  Update-Quietly "upgrading after $gone went missing" $dir
}

Invoke-Scenario 'a recorded file has gone, the new uninstaller on its own' {
  param($dir)
  # What the next installer runs, and what an installer from before this fix
  # would run without first tidying the manifest.
  Install-Fresh 'first install' $Installer $dir
  $gone = Get-ManifestEntries $dir | Where-Object { $_ -like 'LICENSE*' } | Select-Object -First 1
  Check ($null -ne $gone) 'the manifest records a license file to take away'
  Remove-Item -LiteralPath (Join-Path $dir $gone) -Force
  $uninstaller = Get-ChildItem -LiteralPath $dir -Filter 'Uninstall *.exe' | Select-Object -First 1
  # _?= keeps the uninstaller in place so -Wait covers the whole run.
  $run = Start-Process -FilePath $uninstaller.FullName -ArgumentList @('/S', '--updated', "_?=$dir") -Wait -PassThru
  Check ($run.ExitCode -eq 0) "the uninstaller moves an install with $gone missing aside (got $($run.ExitCode))"
}

Invoke-Scenario 'another program holds a file open' {
  param($dir)
  Install-Fresh 'first install' $Installer $dir
  $held = Join-Path $dir 'resources\app.asar'
  $before = Get-ManifestEntries $dir
  $script:lock = [IO.File]::Open($held, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)

  $script:process = Start-Installer $Installer @('--updated') $dir
  $dialog = Wait-ForDialog $script:process 900
  Check ($null -eq $dialog) 'silent upgrade over a held file needs no answer'
  Check ($script:process.ExitCode -eq 2) 'silent upgrade reports the failed uninstall'
  $missing = @($before | Where-Object { -not (Test-Path -LiteralPath (Join-Path $dir $_)) })
  Check ($missing.Count -eq 0) "silent failure leaves the old version in place (missing: $($missing -join ', '))"

  $script:process = Start-Installer $Installer @('--updated') $dir -Interactive
  $dialog = Wait-ForDialog $script:process 900 -Retry
  Check ($null -ne $dialog) 'an upgrade over a held file stops and asks'
  $text = [XingmangInstallerDialog]::Text($dialog)
  Write-Output "the dialog says: $text"
  $missing = @($before | Where-Object { -not (Test-Path -LiteralPath (Join-Path $dir $_)) })
  Check ($missing.Count -eq 0) "the old version is still all there while it asks (missing: $($missing -join ', '))"
  Check ($text -notmatch 'Failed to uninstall') 'the dialog is not the English one from the template'
  Check ($text.Contains($retryWord)) 'the dialog offers to retry'
  [XingmangInstallerDialog]::Answer($dialog, $IDCANCEL)
  $code = Wait-ForExit $script:process 'cancelling'
  Check ($code -eq 2) "cancelling exits 2 like the template did (got $code)"
  $missing = @($before | Where-Object { -not (Test-Path -LiteralPath (Join-Path $dir $_)) })
  Check ($missing.Count -eq 0) "cancelling leaves the old version as it was (missing: $($missing -join ', '))"

  $script:process = Start-Installer $Installer @('--updated') $dir -Interactive
  $dialog = Wait-ForDialog $script:process 900 -Retry
  Check ($null -ne $dialog) 'the next upgrade over the held file asks again'
  $script:lock.Dispose()
  $script:lock = $null
  [XingmangInstallerDialog]::Answer($dialog, $IDRETRY)
  Wait-ForClosed $dialog 'retrying'
  # A second dialog here would mean the retry did not get through.
  $again = Wait-ForDialog $script:process 900 -Finish
  if ($null -ne $again) {
    $text = [XingmangInstallerDialog]::Text($again)
    [XingmangInstallerDialog]::Answer($again, $IDCANCEL)
    $code = Wait-ForExit $script:process 'retrying'
    Check $false "retrying once the file is free finishes the upgrade (it asked again and exited $code after a cancel: $text)"
  }
  Check ($script:process.ExitCode -eq 0) "retrying once the file is free finishes the upgrade (got $($script:process.ExitCode))"
  Check (Test-Path -LiteralPath $held) 'the upgrade put the app back in place'
}

if ($failures.Count -gt 0) {
  throw "CHECK FAILED in $($failures.Count) scenario(s):`n$($failures -join "`n")"
}
