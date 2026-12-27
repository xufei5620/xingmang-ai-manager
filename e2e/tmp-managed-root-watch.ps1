# 临时：盯着装工具的公共文件夹，权限一变就记下时间和当时在跑的程序，核完就删
$ErrorActionPreference = 'Continue'
$root = Join-Path $env:ProgramData 'XingMangAI'
$seen = @{}
function Name($reference) {
  $text = [string]$reference
  if ($text -match 'Codex|SYSTEM|Administrators|Users|CREATOR|Everyone|Authenticated|S-1-5-21-\d+-\d+-\d+-\d+$|S-1-') { return ($text -replace '^.*\\', '') }
  return 'some account'
}
while ($true) {
  if (Test-Path -LiteralPath $root) {
    foreach ($item in @(Get-Item -LiteralPath $root -Force) + @(Get-ChildItem -LiteralPath $root -Force -Recurse -Depth 3 -ErrorAction SilentlyContinue)) {
      if (!$item) { continue }
      try { $acl = Get-Acl -LiteralPath $item.FullName -ErrorAction Stop } catch { continue }
      $rules = @($acl.Access | ForEach-Object { '{0} {1} {2}{3}' -f $_.AccessControlType, (Name $_.IdentityReference), $_.FileSystemRights, $(if ($_.IsInherited) { '' } else { ' (own)' }) }) -join ' | '
      $line = 'owner={0} link={1} protected={2} :: {3}' -f (Name $acl.Owner), [bool]($item.Attributes -band 1024), $acl.AreAccessRulesProtected, $rules
      if ($seen[$item.FullName] -ne $line) {
        $seen[$item.FullName] = $line
        $running = @(Get-Process -Name 'codex*', 'claude*', 'electron', 'node', 'icacls', 'npm*', 'powershell', 'XingMang*' -ErrorAction SilentlyContinue | Select-Object -ExpandProperty ProcessName | Sort-Object -Unique) -join ','
        '{0} {1} {2}  [{3}]' -f (Get-Date).ToUniversalTime().ToString('HH:mm:ss.f'), $item.FullName.Substring($root.Length), $line, $running
      }
    }
  }
  Start-Sleep -Milliseconds 400
}
