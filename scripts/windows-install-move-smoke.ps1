param(
  [Parameter(Mandatory = $true)][string]$Installer,
  # The installer customers have now. The first move starts from it, so what is
  # left behind is what a real customer's machine has. Without it the freshly
  # built installer stands in.
  [string]$ReleasedInstaller = ''
)

# Reinstalling into another folder (2562-9, 2562-10). Before the app has been
# opened even once:
#
#   - the fallback shortcuts have to open the new copy when the all-users
#     folders refuse writes. Once the public menu works, only it should remain;
#   - a shortcut the customer changed stays exactly as it was;
#   - the old folder is gone when nothing is left in it; what the customer put
#     there stays, with the folders above it.
#
#   1. released version, shortcuts only in the user's own profile, moved while
#      the all-users folders still refuse writes: that pair is all there is.
#   2. moved back with the all-users folders writable again, the app's own
#      start menu entry, a customized desktop one, and customer files around.
#   3. reinstalled in place with a plain duplicate, customized links and a
#      per-user notification registration (which is not a plain duplicate).
#
# The unit tests replace the Win32 and COM calls with fakes; this is the only
# place that runs them. CI only. It changes the ACLs of the two all-users
# folders and writes into the current user's desktop and start menu; the
# finally block undoes all of it.

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;
using System.Text;

namespace XingmangMoveSmoke {
  [ComImport, Guid("00021401-0000-0000-C000-000000000046")]
  class ShellLinkObject { }

  [ComImport, Guid("000214F9-0000-0000-C000-000000000046"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IShellLinkW {
    void GetPath([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder file, int size, IntPtr findData, uint flags);
    void GetIDList(out IntPtr list);
    void SetIDList(IntPtr list);
    void GetDescription([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder text, int size);
    void SetDescription([MarshalAs(UnmanagedType.LPWStr)] string text);
    void GetWorkingDirectory([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder dir, int size);
    void SetWorkingDirectory([MarshalAs(UnmanagedType.LPWStr)] string dir);
    void GetArguments([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder args, int size);
    void SetArguments([MarshalAs(UnmanagedType.LPWStr)] string args);
    void GetHotkey(out short key);
    void SetHotkey(short key);
    void GetShowCmd(out int cmd);
    void SetShowCmd(int cmd);
    void GetIconLocation([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder path, int size, out int index);
    void SetIconLocation([MarshalAs(UnmanagedType.LPWStr)] string path, int index);
    void SetRelativePath([MarshalAs(UnmanagedType.LPWStr)] string path, uint reserved);
    void Resolve(IntPtr window, uint flags);
    void SetPath([MarshalAs(UnmanagedType.LPWStr)] string file);
  }

  [StructLayout(LayoutKind.Sequential, Pack = 4)]
  struct PropertyKey { public Guid Format; public uint Id; }

  [StructLayout(LayoutKind.Sequential)]
  struct PropVariant { public ushort Type; public ushort A, B, C; public IntPtr Value; public IntPtr Rest; }

  [ComImport, Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IPropertyStore {
    void GetCount(out uint count);
    void GetAt(uint index, out PropertyKey key);
    void GetValue(ref PropertyKey key, out PropVariant value);
    void SetValue(ref PropertyKey key, ref PropVariant value);
    void Commit();
  }

  public static class Native {
    [DllImport("user32.dll")] public static extern IntPtr GetShellWindow();
  }

  public static class Link {
    // PKEY_AppUserModel_ID
    static PropertyKey AppIdKey() {
      return new PropertyKey { Format = new Guid("9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3"), Id = 5 };
    }

    public static void Create(string link, string target, string args, string appId) {
      Create(link, target, args, appId, "", false);
    }

    public static void Create(string link, string target, string args, string appId, string description, bool toast) {
      var shell = (IShellLinkW)new ShellLinkObject();
      shell.SetPath(target);
      if (args != "") shell.SetArguments(args);
      if (description != "") shell.SetDescription(description);
      if (toast) shell.SetWorkingDirectory(System.IO.Path.GetDirectoryName(target));
      if (appId != "") {
        var key = AppIdKey();
        var value = new PropVariant { Type = 31, Value = Marshal.StringToCoTaskMemUni(appId) };
        var store = (IPropertyStore)shell;
        try { store.SetValue(ref key, ref value); }
        finally { Marshal.FreeCoTaskMem(value.Value); }
        if (toast) {
          key.Id = 26; // PKEY_AppUserModel_ToastActivatorCLSID, VT_CLSID
          value = new PropVariant { Type = 72, Value = Marshal.AllocCoTaskMem(16) };
          try {
            Marshal.Copy(Guid.NewGuid().ToByteArray(), 0, value.Value, 16);
            store.SetValue(ref key, ref value);
          } finally { Marshal.FreeCoTaskMem(value.Value); }
        }
        store.Commit();
      }
      ((IPersistFile)shell).Save(link, true);
    }

    // The raw recorded target. Resolve would go looking for a moved file and
    // hide the very thing this checks.
    public static string[] Read(string link) {
      var shell = (IShellLinkW)new ShellLinkObject();
      ((IPersistFile)shell).Load(link, 0);
      var target = new StringBuilder(1024);
      var dir = new StringBuilder(1024);
      var icon = new StringBuilder(1024);
      int index;
      shell.GetPath(target, target.Capacity, IntPtr.Zero, 4);
      shell.GetWorkingDirectory(dir, dir.Capacity);
      shell.GetIconLocation(icon, icon.Capacity, out index);
      var key = AppIdKey();
      PropVariant value;
      ((IPropertyStore)shell).GetValue(ref key, out value);
      var appId = value.Type == 31 ? Marshal.PtrToStringUni(value.Value) : "";
      return new[] { target.ToString(), dir.ToString(), icon.ToString(), appId };
    }
  }
}
'@

function Check([bool]$condition, [string]$message) {
  if (-not $condition) { throw "CHECK FAILED: $message" }
  Write-Output "ok - $message"
}

function Get-AppExe([string]$dir) {
  if (-not (Test-Path -LiteralPath $dir)) { return $null }
  return Get-ChildItem -LiteralPath $dir -Filter '*.exe' | Where-Object { $_.Name -notlike 'Uninstall *' } | Select-Object -First 1
}

function Install-App([string]$stage, [string]$path, [string]$dir) {
  # /D= has to come last: NSIS takes the rest of the command line as the path.
  $process = Start-Process -FilePath $path -ArgumentList @('/S', "/D=$dir") -PassThru
  # Without touching the handle before the process ends, ExitCode stays empty.
  $null = $process.Handle
  if (-not $process.WaitForExit(600000)) {
    Stop-Process -Id $process.Id -Force -ErrorAction SilentlyContinue
    throw "CHECK FAILED: $stage did not finish within 10 minutes (a dialog is probably waiting)"
  }
  Check ($process.ExitCode -eq 0) "$stage exits 0 (got $($process.ExitCode))"
  Check ($null -ne (Get-AppExe $dir)) "$stage put the app in place"
}

function Set-AddFileDenied([string]$dir, [bool]$denied) {
  # Same switch as windows-uninstall-shortcuts-smoke.ps1: everyone, by SID.
  $arguments = if ($denied) { @($dir, '/deny', '*S-1-1-0:(WD)') } else { @($dir, '/remove:d', '*S-1-1-0') }
  & (Join-Path $env:SystemRoot 'System32\icacls.exe') @arguments | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "icacls $($arguments -join ' ') exited $LASTEXITCODE" }
}

function Assert-Opens([string]$stage, [string]$link, [string]$exe) {
  Check (Test-Path -LiteralPath $link) "$stage left $link in place"
  $target, $dir, $icon, $null = [XingmangMoveSmoke.Link]::Read($link)
  Check ($target -eq $exe) "$stage, without opening the app, $link opens $exe (got $target)"
  $parent = Split-Path -Parent $exe
  Check ($dir -eq '' -or $dir -eq $parent) "$stage left no old working directory in $link (got $dir)"
  Check ($icon -eq '' -or $icon -eq $exe) "$stage left no old icon in $link (got $icon)"
}

function Assert-Gone([string]$stage, [string]$dir) {
  $left = if (Test-Path -LiteralPath $dir) { @($dir) + @(Get-ChildItem -LiteralPath $dir -Recurse -Force | ForEach-Object { $_.FullName }) } else { @() }
  Check ($left.Count -eq 0) "$stage left nothing at the old place (left: $($left -join ', '))"
}

$suffix = [Guid]::NewGuid().ToString('N').Substring(0, 8)
# Not under the temp folder: the runner spells that one with an 8.3 name. The
# last part is the product folder name; the installer only prunes such folders.
$root = Join-Path ($env:SystemDrive + '\') ('xingmang-move-smoke-' + $suffix)
$firstDir = Join-Path $root 'first\xingmang-ai-manager'
$secondDir = Join-Path $root 'second\xingmang-ai-manager'
$appId = 'com.xingmang.ai.manager'
$publicDirs = @([Environment]::GetFolderPath('CommonDesktopDirectory'), [Environment]::GetFolderPath('CommonPrograms'))
$userDesktop = [Environment]::GetFolderPath('DesktopDirectory')
$userPrograms = [Environment]::GetFolderPath('Programs')
$denied = @()
$leftovers = @()

try {
  # The installer only touches the profile of whoever owns the desktop.
  if ([XingmangMoveSmoke.Native]::GetShellWindow() -eq [IntPtr]::Zero) {
    Start-Process -FilePath (Join-Path $env:SystemRoot 'explorer.exe')
    for ($i = 0; $i -lt 60 -and [XingmangMoveSmoke.Native]::GetShellWindow() -eq [IntPtr]::Zero; $i++) { Start-Sleep -Milliseconds 500 }
  }
  Check ([XingmangMoveSmoke.Native]::GetShellWindow() -ne [IntPtr]::Zero) 'the runner has a desktop shell'

  Write-Output '--- 1. moving the released version, shortcuts only in the user''s own profile'
  foreach ($dir in $publicDirs) {
    Set-AddFileDenied $dir $true
    $denied += $dir
  }
  $oldInstaller = if ($ReleasedInstaller) { $ReleasedInstaller } else { $Installer }
  Install-App 'the first install' $oldInstaller $firstDir
  $firstExe = (Get-AppExe $firstDir).FullName
  # nsis.shortcutName is the product name, which also names the exe.
  $name = [IO.Path]::GetFileNameWithoutExtension($firstExe) + '.lnk'
  $desktopLink = Join-Path $userDesktop $name
  $menuLink = Join-Path $userPrograms $name
  $commonMenu = Join-Path $publicDirs[1] $name
  $leftovers = @($desktopLink, $menuLink)
  foreach ($link in $leftovers) { Assert-Opens 'the first install' $link $firstExe }

  Install-App 'moving to another folder' $Installer $secondDir
  $secondExe = (Get-AppExe $secondDir).FullName
  foreach ($link in $leftovers) { Assert-Opens 'moving' $link $secondExe }
  Check (!(Test-Path -LiteralPath $commonMenu)) 'the fallback is the only menu entry while public writes are denied'
  Assert-Gone 'moving' $firstDir

  Write-Output '--- 2. moving back over customer files, a customized shortcut and the app''s own menu entry'
  foreach ($dir in $publicDirs) { Set-AddFileDenied $dir $false }
  $denied = @()
  Remove-Item -LiteralPath $desktopLink, $menuLink -Force
  # App ID only, without a per-user toast activator.
  [XingmangMoveSmoke.Link]::Create($menuLink, $secondExe, '', $appId)
  [XingmangMoveSmoke.Link]::Create($desktopLink, $secondExe, '--customer', $appId)
  $customized = (Get-FileHash -LiteralPath $desktopLink).Hash
  # Files inside resources or locales are not in this list: those two folders
  # are the package's own, and every upgrade, moved or in place, replaces their
  # files wholesale. A folder in there that is not ours still has to survive.
  $kept = @('customer-notes.txt', 'customer-folder\keep.txt')
  $null = New-Item -ItemType Directory -Path (Join-Path $secondDir 'resources\customer-empty')
  foreach ($relative in $kept) {
    $path = Join-Path $secondDir $relative
    $null = New-Item -ItemType Directory -Force -Path (Split-Path -Parent $path)
    [IO.File]::WriteAllText($path, "the customer's own: $relative")
  }

  Install-App 'moving back' $Installer $firstDir
  $firstExe = (Get-AppExe $firstDir).FullName
  Check (!(Test-Path -LiteralPath $menuLink)) 'moving back removed the redundant user menu link'
  Check ([XingmangMoveSmoke.Link]::Read($commonMenu)[3] -eq $appId) 'moving back kept the notification identity on the public menu entry'
  foreach ($dir in $publicDirs) { Assert-Opens 'moving back' (Join-Path $dir $name) $firstExe }
  Check ((Get-FileHash -LiteralPath $desktopLink).Hash -eq $customized) 'moving back did not touch the shortcut the customer changed'
  $files = @(Get-ChildItem -LiteralPath $secondDir -Recurse -Force -File | ForEach-Object { $_.FullName.Substring($secondDir.Length + 1) } | Sort-Object)
  Check (($files -join '|') -eq (($kept | Sort-Object) -join '|')) "only the customer's files are left at the old place (left: $($files -join ', '))"
  foreach ($relative in $kept) {
    Check ([IO.File]::ReadAllText((Join-Path $secondDir $relative)) -eq "the customer's own: $relative") "moving back kept $relative"
  }
  $folders = @(Get-ChildItem -LiteralPath $secondDir -Recurse -Force -Directory | ForEach-Object { $_.FullName.Substring($secondDir.Length + 1) } | Sort-Object)
  $expected = @('customer-folder', 'resources', 'resources\customer-empty') | Sort-Object
  Check (($folders -join '|') -eq ($expected -join '|')) "only the folders that are not ours, and what holds them, are left (left: $($folders -join ', '))"

  Write-Output '--- 3. reinstalling in place'
  # A plain duplicate can be removed. A toast shortcut must survive below.
  [XingmangMoveSmoke.Link]::Create($menuLink, $firstExe, '', $appId)
  $renamed = Join-Path $userPrograms ($suffix + '-' + $name)
  $leftovers += $renamed
  Copy-Item -LiteralPath $menuLink -Destination $renamed
  $renamedBefore = (Get-FileHash -LiteralPath $renamed).Hash
  Install-App 'upgrading in place' $Installer $firstDir
  Assert-Opens 'upgrading in place' $commonMenu $firstExe
  Check (!(Test-Path -LiteralPath $menuLink)) 'upgrading in place left just the public entry under the default name'
  Check ((Get-FileHash -LiteralPath $renamed).Hash -eq $renamedBefore) 'the renamed copy was left alone'

  $product = [IO.Path]::GetFileNameWithoutExtension($name)
  foreach ($kind in 'case-only rename', 'case-only description', 'hidden user entry', 'toast registration') {
    $leaf = if ($kind -eq 'case-only rename') { $name.ToLowerInvariant() } else { $name }
    $description = if ($kind -eq 'case-only description') { $product.ToLowerInvariant() } else { $product }
    $candidate = Join-Path $userPrograms $leaf
    [XingmangMoveSmoke.Link]::Create($candidate, $firstExe, '', $appId, $description, ($kind -eq 'toast registration'))
    if ($kind -eq 'hidden user entry') { [IO.File]::SetAttributes($candidate, [IO.FileAttributes]::Hidden) }
    $before = (Get-FileHash -LiteralPath $candidate).Hash
    Install-App $kind $Installer $firstDir
    Assert-Opens $kind $commonMenu $firstExe
    $actual = @(Get-ChildItem -LiteralPath $userPrograms -Force -File | Where-Object { $_.Name -ceq $leaf })
    Check ($actual.Count -eq 1) "$kind kept the original spelling"
    Check ((Get-FileHash -LiteralPath $candidate).Hash -eq $before) "$kind kept the original contents"
    if ($kind -eq 'hidden user entry') {
      Check (($actual[0].Attributes -band [IO.FileAttributes]::Hidden) -ne 0) "$kind stayed hidden"
    }
    Remove-Item -LiteralPath $candidate -Force
  }

  [XingmangMoveSmoke.Link]::Create($menuLink, $firstExe, '--customer', $appId)
  $menuBefore = (Get-FileHash -LiteralPath $menuLink).Hash
  Install-App 'reinstalling in place' $Installer $firstDir
  Assert-Opens 'reinstalling in place' $commonMenu $firstExe
  Check ((Get-FileHash -LiteralPath $menuLink).Hash -eq $menuBefore) 'reinstalling in place did not rewrite the customized menu entry'
  Check ((Get-FileHash -LiteralPath $desktopLink).Hash -eq $customized) 'reinstalling in place did not touch the customized shortcut'
  Check (Test-Path -LiteralPath (Join-Path $firstDir 'resources\app.asar')) 'reinstalling in place kept the app complete'
} catch {
  Write-Output $_.ScriptStackTrace
  throw
} finally {
  # A failure here must not hide the one that brought us here.
  foreach ($dir in $denied) {
    try { Set-AddFileDenied $dir $false } catch { Write-Output "could not restore the ACL of ${dir}: $_" }
  }
  # Clears the registry too: the next smoke starts from a machine without the app.
  foreach ($dir in $firstDir, $secondDir) {
    try {
      $uninstaller = if (Test-Path -LiteralPath $dir) { Get-ChildItem -LiteralPath $dir -Filter 'Uninstall *.exe' | Select-Object -First 1 } else { $null }
      if ($null -ne $uninstaller) { $null = Start-Process -FilePath $uninstaller.FullName -ArgumentList @('/S', "_?=$dir") -Wait -PassThru }
    } catch { Write-Output "could not uninstall ${dir}: $_" }
  }
  if ($leftovers.Count -gt 0) { Remove-Item -LiteralPath $leftovers -Force -ErrorAction SilentlyContinue }
  if (Test-Path -LiteralPath $root) { Remove-Item -LiteralPath $root -Recurse -Force -ErrorAction SilentlyContinue }
}
