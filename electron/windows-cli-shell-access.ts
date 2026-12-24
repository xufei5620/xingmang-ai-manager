import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'
import { readBoundedUtf8File } from './bounded-file'
import { cliCatalog, type ProviderId } from './catalog'
import { trustedCommandEnvironment, windowsSystemExecutable } from './command-runner'
import {
  buildPowerShellConstrainedLanguageBranch,
  buildPowerShellEnvironmentBroadcastStatements,
  buildPowerShellJsonOutputStatements,
  powerShellMachineEnvironmentKey,
  powerShellReadEnvironmentValueFunction,
  powerShellUserEnvironmentKey,
  powerShellUtf8OutputStatement,
} from './powershell-constrained-language'
import { buildPowerShellModuleImportStatement } from './powershell-module-imports'
import { assertNoReparseComponents } from './safe-local-data'
import type { CliInstallation, CliInstallSource } from './tool-installation'
import { resolveWindowsPowerShellExecutable } from './windows-elevation'

const execFileAsync = promisify(execFile)

// npm's cmd-shim writes a few hundred bytes; anything far larger is not one.
const maximumPowerShellShimBytes = 64 * 1024

// Windows PowerShell starts cold in well over ten seconds on a slow disk with
// Defender scanning. Classic installs run the check in the background; a
// workbench install waits for the check within its authorization lifetime.
const userPathTimeoutMs = 60_000

export type PowerShellShimRemoval = 'removed' | 'absent' | 'kept'
export type UserPathOutcome = 'added' | 'present'
export type UserPathRemoval = 'removed' | 'absent'

export interface RemoveNpmPowerShellShimOptions {
  /** npm's global bin directory; on Windows that is the prefix itself. */
  binDirectory: string
  /** The command users type, e.g. `claude`. */
  command: string
  /** The package the shim must point into; any other `.ps1` is left alone. */
  packageName: string
  /** Revalidate the workbench lease after reading the shim, just before unlinking. */
  assertCurrent?: () => void
}

/**
 * Recognises the `.ps1` launcher npm's cmd-shim writes for a global package.
 * The first two lines are fixed by cmd-shim, and every target it writes is
 * `$basedir/node_modules/<package>/...`, so a script someone wrote by hand, or a
 * shim for another package that happens to share the command name, never
 * matches.
 */
export function isNpmPowerShellShim(content: string, packageName: string): boolean {
  const normalized = content.replace(/\r\n/g, '\n')
  if (!normalized.startsWith('#!/usr/bin/env pwsh\n$basedir=Split-Path $MyInvocation.MyCommand.Definition -Parent\n')) {
    return false
  }
  return normalized.includes(`$basedir/node_modules/${packageName}/`)
}

/**
 * npm writes `claude.cmd` and `claude.ps1` side by side, and PowerShell prefers
 * the `.ps1`. Client Windows ships with the Restricted execution policy, so a
 * user who types `claude` in PowerShell gets "running scripts is disabled"
 * although the very same command works in cmd. Removing only the `.ps1` makes
 * PowerShell fall through to the `.cmd`, which the policy does not govern, so
 * nobody has to loosen their execution policy. The app itself never launches
 * through either shim (tool-installation.ts refuses `.cmd`/`.ps1`).
 *
 * The price, accepted knowingly (深查 Shell差异 SH-9): once PowerShell falls
 * through to the `.cmd`, cmd.exe parses the arguments a second time, so an
 * argument without spaces that carries `& | < > ^` is read as cmd syntax and
 * `%NAME%` is expanded (the BatBadBut class). Typing `claude` or `codex` on its
 * own is unaffected; only one-shot calls such as `claude -p '…'` with those
 * characters are. PowerShell 7 defaults to RemoteSigned and could have run the
 * `.ps1`, but telling the two apart means asking `Get-ExecutionPolicy`, a
 * PowerShell cold start per sweep, so the `.ps1` goes everywhere.
 */
export async function removeNpmPowerShellShim(
  options: RemoveNpmPowerShellShimOptions,
): Promise<PowerShellShimRemoval> {
  const label = '命令行启动文件'
  const binDirectory = path.resolve(options.binDirectory)
  // The bin directory is normally user-writable; a junction on the way would
  // turn this unlink into a deletion somewhere else (I8).
  assertNoReparseComponents(binDirectory, label)
  const scriptPath = path.join(binDirectory, `${options.command}.ps1`)
  const batchPath = path.join(binDirectory, `${options.command}.cmd`)
  let scriptStats: fs.Stats
  try {
    scriptStats = await fs.promises.lstat(scriptPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'absent'
    throw error
  }
  // Without the `.cmd` next to it, deleting the `.ps1` would leave PowerShell
  // with nothing to run instead of something it refuses to run.
  const batchStats = await fs.promises.lstat(batchPath).catch(() => null)
  if (!batchStats?.isFile()) return 'kept'
  if (!scriptStats.isFile() || scriptStats.nlink !== 1) return 'kept'
  const content = await readBoundedUtf8File(scriptPath, maximumPowerShellShimBytes, label)
  if (!isNpmPowerShellShim(content, options.packageName)) return 'kept'
  const current = await fs.promises.lstat(scriptPath)
  if (current.ino !== scriptStats.ino || current.dev !== scriptStats.dev || !current.isFile()) {
    return 'kept'
  }
  // force: the startup sweep and an install finishing at the same moment may
  // both get here; the loser simply finds the file already gone.
  options.assertCurrent?.()
  await fs.promises.rm(scriptPath, { force: true })
  return 'removed'
}

function normalizedWindowsDirectory(value: string): string | null {
  const trimmed = value.trim().replace(/^"(.*)"$/, '$1').trim()
  if (!trimmed || !path.win32.isAbsolute(trimmed)) return null
  return path.win32.resolve(trimmed).replace(/[\\/]+$/, '').toLowerCase()
}

/**
 * Whether a Windows PATH value already lists `directory`. Entries are compared
 * the way Windows resolves them: case-insensitively and ignoring a trailing
 * separator. Entries that still hold `%VAR%` references are not expanded here;
 * the PowerShell side does that against the registry.
 */
export function pathListIncludesDirectory(pathValue: string | undefined, directory: string): boolean {
  const target = normalizedWindowsDirectory(directory)
  if (!target || !pathValue) return false
  return pathValue.split(';').some((entry) => normalizedWindowsDirectory(entry) === target)
}

// Where an application-control policy (WDAC, AppLocker) runs PowerShell in
// ConstrainedLanguage, both PATH scripts below were refused at their second
// line, the UTF-8 one, and every [IO.Path], [Environment] and RegistryKey call
// after it is refused too (Windows runner under the system lockdown,
// 2026-11-10): the CLI was installed, but a terminal the user opened later did
// not find it by name. The statements below are what those scripts run there
// instead; the FullLanguage lines after them are untouched. Every command they
// call is in Microsoft.PowerShell.Management.
export const userPathConstrainedModules = ['Microsoft.PowerShell.Management'] as const

const userPathConstrainedFunctions: readonly string[] = [
  // [Environment]::ExpandEnvironmentVariables, as Windows expands: %NAME% is
  // replaced when NAME is set in this process, and an unknown %NAME% is left as
  // written, its closing % starting the next search.
  'function Expand-XingmangReferences([string]$text) {',
  "  $result = ''",
  '  $rest = $text',
  '  while ($true) {',
  "    $start = $rest.IndexOf('%', [System.StringComparison]::Ordinal)",
  '    if ($start -lt 0) { break }',
  "    $end = $rest.IndexOf('%', $start + 1, [System.StringComparison]::Ordinal)",
  '    if ($end -lt 0) { break }',
  '    $name = $rest.Substring($start + 1, $end - $start - 1)',
  '    $item = $null',
  "    if ($name) { $item = Get-Item -LiteralPath ('Env:' + $name) -ErrorAction SilentlyContinue }",
  '    if ($null -ne $item) {',
  '      $result += $rest.Substring(0, $start) + [string]$item.Value',
  '      $rest = $rest.Substring($end + 1)',
  '    } else {',
  '      $result += $rest.Substring(0, $end)',
  '      $rest = $rest.Substring($end)',
  '    }',
  '  }',
  '  return $result + $rest',
  '}',
  // [IO.Path]::GetFullPath(...).TrimEnd("\") for the absolute paths PATH
  // holds, in string operations alone: quotes trimmed, / read as \, empty and
  // . segments dropped, .. taking the segment before it, no trailing \.
  // One difference: Windows PowerShell's GetFullPath also turns an 8.3 name
  // such as RUNNER~1 into the long one, and nothing allowed here does (seen on
  // the Windows runner). The folder the app hands over is the npm prefix,
  // normally the long spelling under %APPDATA% or ProgramData, so the most it
  // costs is a second entry next to a short-spelled one the user wrote, or one
  // left behind on removal.
  'function ConvertTo-XingmangDirectory([string]$value) {',
  "  $text = $value.Trim() -replace '^\"+', '' -replace '\"+$', ''",
  "  $text = $text.Replace('/', '\\')",
  "  $prefix = ''",
  "  if ($text.StartsWith('\\\\', [System.StringComparison]::Ordinal)) { $prefix = '\\\\'; $text = $text.Substring(2) } elseif ($text.StartsWith('\\', [System.StringComparison]::Ordinal)) { $prefix = '\\'; $text = $text.Substring(1) }",
  '  $parts = @()',
  "  foreach ($part in ($text -split '\\\\')) {",
  "    if ($part -eq '' -or $part -eq '.') { continue }",
  "    if ($part -eq '..') { if ($parts.Count -gt 1) { $parts = @($parts[0..($parts.Count - 2)]) }; continue }",
  '    $parts += $part',
  '  }',
  "  return $prefix + ($parts -join '\\')",
  '}',
  'function Test-XingmangIsTarget([string]$entry) {',
  '  if (-not $entry.Trim()) { return $false }',
  '  return ((ConvertTo-XingmangDirectory (Expand-XingmangReferences $entry.Trim())) -ieq $target)',
  '}',
  // The user PATH as stored, %USERPROFILE%\... and all. The registry provider
  // expands REG_EXPAND_SZ against this process's environment, and the
  // DoNotExpandEnvironmentNames read the FullLanguage lines make is refused
  // here. Windows leaves a %NAME% it cannot resolve as written, though, so with
  // every variable taken out of this process for that one read, the value
  // comes back exactly as stored. They are all put back before anything else
  // runs, and nothing is written from inside this function.
  'function Read-XingmangStoredUserPath {',
  "  $saved = @(Get-ChildItem -Path 'Env:')",
  '  try {',
  "    foreach ($variable in $saved) { Remove-Item -LiteralPath ('Env:' + $variable.Key) }",
  `    $item = Get-ItemProperty -LiteralPath '${powerShellUserEnvironmentKey}' -Name 'Path' -ErrorAction SilentlyContinue`,
  '  } finally {',
  "    foreach ($variable in $saved) { Set-Item -LiteralPath ('Env:' + $variable.Key) -Value $variable.Value }",
  '  }',
  '  if ($null -eq $item) { return $null }',
  '  return $item.Path',
  '}',
  // Keeps the kind as the FullLanguage lines do: REG_SZ stays REG_SZ, anything
  // else is written as REG_EXPAND_SZ. reg.exe names the kind in plain ASCII
  // whatever the console code page does to the value after it. Its path is
  // System32's, resolved by the main process (I14).
  'function Get-XingmangUserPathKind {',
  "  $query = & { $ErrorActionPreference = 'Continue'; & $env:XINGMANG_REG_EXE query 'HKCU\\Environment' /v Path 2>$null }",
  "  if ($LASTEXITCODE -ne 0) { throw ('reg query exited with ' + $LASTEXITCODE) }",
  "  if (@($query | Where-Object { $_ -match '^\\s*Path\\s+REG_SZ(\\s|$)' }).Count -gt 0) { return 'String' }",
  "  return 'ExpandString'",
  '}',
]

function buildEnsureUserPathConstrainedStatements(): string[] {
  return [
    buildPowerShellModuleImportStatement(userPathConstrainedModules),
    ...powerShellReadEnvironmentValueFunction,
    ...userPathConstrainedFunctions,
    '$target = ConvertTo-XingmangDirectory $env:XINGMANG_ADD_PATH',
    "if (-not $target) { throw 'Invalid directory' }",
    'function Test-XingmangListsTarget([string]$value) {',
    '  foreach ($entry in ($value -split ";")) { if (Test-XingmangIsTarget $entry) { return $true } }',
    '  return $false',
    '}',
    `$machine = Read-XingmangEnvironmentValue '${powerShellMachineEnvironmentKey}' 'Path'`,
    '$stored = Read-XingmangStoredUserPath',
    '$raw = ""',
    '$kind = "ExpandString"',
    'if ($null -ne $stored) {',
    '  $raw = [string]$stored',
    '  $kind = Get-XingmangUserPathKind',
    '}',
    'if ((Test-XingmangListsTarget $machine) -or (Test-XingmangListsTarget $raw)) { "present"; return }',
    "$next = if ($raw.Trim()) { ($raw -replace ';+$', '') + ';' + $target } else { $target }",
    `if (-not (Test-Path -LiteralPath '${powerShellUserEnvironmentKey}')) { $null = New-Item -Path '${powerShellUserEnvironmentKey}' }`,
    `$null = New-ItemProperty -LiteralPath '${powerShellUserEnvironmentKey}' -Name 'Path' -Value $next -PropertyType $kind -Force`,
    ...buildPowerShellEnvironmentBroadcastStatements(),
    '"added"',
  ]
}

/**
 * Appends `$env:XINGMANG_ADD_PATH` to the current user's PATH unless the user
 * or machine PATH already lists it. It reads the raw registry value so entries
 * written as `%USERPROFILE%\...` survive: `[Environment]::SetEnvironmentVariable`
 * would store the expanded text as REG_SZ and silently freeze them. The final
 * `SetEnvironmentVariable` on a throwaway name exists only for its
 * WM_SETTINGCHANGE broadcast, so terminals opened from now on see the change
 * without signing out. Under ConstrainedLanguage the statements above do the
 * same with registry cmdlets, reg.exe and setx.exe.
 */
export function buildEnsureUserPathScript(): string {
  return [
    '$ErrorActionPreference = "Stop"',
    ...buildPowerShellConstrainedLanguageBranch(buildEnsureUserPathConstrainedStatements()),
    '$OutputEncoding = [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
    '$target = [IO.Path]::GetFullPath($env:XINGMANG_ADD_PATH).TrimEnd("\\")',
    'function Test-ListsTarget([string]$value) {',
    '  foreach ($entry in ($value -split ";")) {',
    '    if (-not $entry.Trim()) { continue }',
    '    try {',
    '      $expanded = [Environment]::ExpandEnvironmentVariables($entry.Trim().Trim(\'"\'))',
    '      if ([IO.Path]::GetFullPath($expanded).TrimEnd("\\") -ieq $target) { return $true }',
    '    } catch {}',
    '  }',
    '  return $false',
    '}',
    '$machine = [Environment]::GetEnvironmentVariable("Path", "Machine")',
    '$key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey("Environment")',
    'try {',
    '  $names = $key.GetValueNames()',
    '  $raw = ""',
    '  $kind = [Microsoft.Win32.RegistryValueKind]::ExpandString',
    '  if ($names -contains "Path") {',
    '    $raw = [string]$key.GetValue("Path", "", [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)',
    '    if ($key.GetValueKind("Path") -eq [Microsoft.Win32.RegistryValueKind]::String) { $kind = [Microsoft.Win32.RegistryValueKind]::String }',
    '  }',
    '  if ((Test-ListsTarget $machine) -or (Test-ListsTarget $raw)) { "present"; return }',
    '  $next = if ($raw.Trim()) { $raw.TrimEnd(";") + ";" + $target } else { $target }',
    '  $key.SetValue("Path", $next, $kind)',
    '} finally {',
    '  $key.Close()',
    '}',
    '[Environment]::SetEnvironmentVariable("XINGMANG_PATH_REFRESH", $null, "User")',
    '"added"',
  ].join('\n')
}

export function parseEnsureUserPathOutput(stdout: string): UserPathOutcome {
  const last = stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).at(-1)
  if (last === 'added' || last === 'present') return last
  throw new Error('无法确认命令行工具目录是否已加入当前用户的设置')
}

export interface EnsureUserPathOptions {
  /** Classic installs can skip PowerShell when this process already inherited the directory. */
  inheritedPath?: string
  /** Workbench installs must check the current registry, even when the inherited PATH lists the directory. */
  assertCurrent?: () => void
  signal?: AbortSignal
  /** A workbench transaction owns only its own append, identified across processes. */
  receiptId?: string
  runPowerShell?: (script: string, env: NodeJS.ProcessEnv, signal?: AbortSignal) => Promise<string>
}

/** The two System32 programs only the ConstrainedLanguage statements call (I14). */
function constrainedLanguageExecutables(): NodeJS.ProcessEnv {
  return {
    XINGMANG_REG_EXE: windowsSystemExecutable('reg.exe'),
    XINGMANG_SETX_EXE: windowsSystemExecutable('setx.exe'),
  }
}

async function runPowerShellScript(script: string, env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<string> {
  const { stdout } = await execFileAsync(resolveWindowsPowerShellExecutable(), [
    '-NoLogo',
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    script,
  ], {
    env,
    signal,
    windowsHide: true,
    timeout: userPathTimeoutMs,
    // ConstrainedLanguage escapes each non-ASCII PATH character as six ASCII bytes.
    maxBuffer: env.XINGMANG_GROK_ACTION === 'inspect' ? 256 * 1024 : 64 * 1024,
  })
  return stdout
}

/**
 * Makes `directory` reachable by name from terminals the user opens later.
 * Only the current user's PATH is written, which needs no elevation; the
 * directory is appended so a CLI the user placed earlier on PATH still wins.
 */
export async function ensureDirectoryOnWindowsUserPath(
  directory: string,
  options: EnsureUserPathOptions = {},
): Promise<UserPathOutcome> {
  if (!path.win32.isAbsolute(directory) || directory.includes('\0') || directory.includes(';')) {
    throw new Error('命令行工具目录无效')
  }
  if (options.receiptId !== undefined) return addOwnedGrokPath(directory, options.receiptId, options)
  const inherited = options.inheritedPath ?? process.env.Path ?? process.env.PATH
  if (!options.assertCurrent && pathListIncludesDirectory(inherited, directory)) return 'present'
  const run = options.runPowerShell ?? runPowerShellScript
  const script = buildEnsureUserPathScript()
  const env = {
    ...trustedCommandEnvironment(),
    XINGMANG_ADD_PATH: directory,
    ...constrainedLanguageExecutables(),
  }
  options.signal?.throwIfAborted()
  options.assertCurrent?.()
  const stdout = await run(script, env, options.signal)
  options.signal?.throwIfAborted()
  options.assertCurrent?.()
  return parseEnsureUserPathOutput(stdout)
}

// Native Grok and managed npm share the original Grok wire format. Receipts
// are keyed by directory, not provider: Claude and Codex share one prefix.
// Rollback always requires this transaction's ID. Only Grok uninstall can
// rely on the persisted receipt alone. Never store a copy of the user's PATH.
const grokReceiptRoot = 'HKCU:\\Software\\XingMangAI'
const grokReceiptId = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/
const grokPathReceipt = /^v1:([0-9a-f-]{36}):(Absent|String|ExpandString):([0-9a-f]{64}):([0-9a-f]{64})$/

interface GrokPathSnapshot {
  raw: string
  kind: 'Absent' | 'String' | 'ExpandString'
  receipt: string
}

function pathDigest(value: string): string {
  return createHash('sha256').update(value, 'utf16le').digest('hex')
}

// Use the same registry cmdlets under either language mode. Only the trusted
// host computes digests. Every write compares the exact raw value, its type
// and the previous receipt again after the PowerShell cold start.
function buildGrokPathScript(): string {
  return [
    powerShellUtf8OutputStatement,
    '$ErrorActionPreference = "Stop"',
    buildPowerShellModuleImportStatement(userPathConstrainedModules),
    ...powerShellReadEnvironmentValueFunction,
    ...userPathConstrainedFunctions,
    'function Assert-XingmangGrokPath {',
    '  $owner = [string](Read-XingmangEnvironmentValue $root $name)',
    '  if (-not $receipt.Equals($owner, [System.StringComparison]::Ordinal)) { throw "PATH receipt changed" }',
    '  if ($kind -ne "Absent" -and $kind -ne (Get-XingmangUserPathKind)) { throw "PATH kind changed" }',
    '  $current = Read-XingmangStoredUserPath',
    '  if (($kind -eq "Absent") -ne ($null -eq $current) -or -not $raw.Equals([string]$current, [System.StringComparison]::Ordinal)) { throw "PATH changed" }',
    '}',
    "$root = '" + grokReceiptRoot + "'",
    "$environment = '" + powerShellUserEnvironmentKey + "'",
    '$name = $env:XINGMANG_GROK_NAME',
    '$action = $env:XINGMANG_GROK_ACTION',
    '$directory = $env:XINGMANG_GROK_DIRECTORY',
    '$target = ConvertTo-XingmangDirectory $directory',
    'if (-not $target -or $name -cnotmatch "^GrokPath-[0-9a-f]{64}$") { throw "Invalid Grok path" }',
    '$receipt = [string](Read-XingmangEnvironmentValue $root $name)',
    '$stored = Read-XingmangStoredUserPath',
    '$raw = [string]$stored',
    '$kind = "Absent"',
    'if ($null -ne $stored) {',
    '  if ($stored -isnot [string]) { throw "Invalid PATH type" }',
    '  $kind = Get-XingmangUserPathKind',
    '} elseif ((Test-Path -LiteralPath $environment) -and ((Get-Item -LiteralPath $environment).Property -contains "Path")) {',
    '  throw "Cannot read PATH"',
    '}',
    'if ($action -eq "inspect") {',
    ...buildPowerShellJsonOutputStatements('@{ raw = $raw; kind = $kind; receipt = $receipt } | ConvertTo-Json -Compress'),
    '  return',
    '}',
    'if (-not ($kind + "|" + $raw).Equals($env:XINGMANG_GROK_EXPECTED_PATH, [System.StringComparison]::Ordinal) -or',
    '    -not ("|" + $receipt).Equals($env:XINGMANG_GROK_EXPECTED_RECEIPT, [System.StringComparison]::Ordinal)) { throw "PATH changed" }',
    'if ($action -eq "add") {',
    "  $machine = Read-XingmangEnvironmentValue '" + powerShellMachineEnvironmentKey + "' 'Path'",
    '  foreach ($entry in (($raw + ";" + $machine) -split ";")) {',
    '    if (Test-XingmangIsTarget $entry) {',
    '      if ($receipt) { Remove-ItemProperty -LiteralPath $root -Name $name }',
    '      "present"; return',
    '    }',
    '  }',
    '  $next = if ($raw.Length) { $raw + ";" + $directory } else { $directory }',
    '  if ($next.Length -gt 32000) { throw "PATH too long" }',
    '  if (-not (Test-Path -LiteralPath $root)) { $null = New-Item -Path $root }',
    '  if (-not (Test-Path -LiteralPath $environment)) { $null = New-Item -Path $environment }',
    '  Assert-XingmangGrokPath',
    // Journal first: a timeout or cancellation can kill the child before stdout.
    '  $null = New-ItemProperty -LiteralPath $root -Name $name -Value $env:XINGMANG_GROK_RECEIPT -PropertyType String -Force',
    '  if ($kind -eq "Absent") { $kind = "ExpandString" }',
    '  $null = New-ItemProperty -LiteralPath $environment -Name Path -Value $next -PropertyType $kind -Force',
    '  $outcome = "added"',
    '} elseif ($action -eq "restore" -and $receipt) {',
    '  $originalKind = $env:XINGMANG_GROK_RESTORE_KIND',
    '  $split = $raw.LastIndexOf(";", [System.StringComparison]::Ordinal)',
    '  $original = if ($split -lt 0) { "" } else { $raw.Substring(0, $split) }',
    '  Assert-XingmangGrokPath',
    '  if ($originalKind -eq "Absent" -and $split -lt 0) {',
    '    Remove-ItemProperty -LiteralPath $environment -Name Path',
    '  } elseif ($originalKind -eq "String" -or $originalKind -eq "ExpandString") {',
    '    $null = New-ItemProperty -LiteralPath $environment -Name Path -Value $original -PropertyType $originalKind -Force',
    '  } else { throw "Invalid original PATH type" }',
    '  Remove-ItemProperty -LiteralPath $root -Name $name',
    '  $outcome = "removed"',
    '} elseif ($action -eq "discard" -and $receipt) {',
    '  Remove-ItemProperty -LiteralPath $root -Name $name',
    '  "absent"; return',
    '} else { throw "Invalid Grok PATH action" }',
    'if ($ExecutionContext.SessionState.LanguageMode -eq "FullLanguage") {',
    '  [Environment]::SetEnvironmentVariable("XINGMANG_PATH_REFRESH", $null, "User")',
    '} else {',
    ...buildPowerShellEnvironmentBroadcastStatements(),
    '}',
    '$outcome',
  ].join('\n')
}

function parseGrokPathSnapshot(text: string): GrokPathSnapshot {
  // JSON.parse's diagnostic can quote the raw value; never put it into a log.
  let value: unknown
  try { value = JSON.parse(text) } catch { value = null }
  if (value && typeof value === 'object' && 'raw' in value && 'kind' in value && 'receipt' in value
    && typeof value.raw === 'string' && !value.raw.includes('\0') && value.raw.length <= 32_000
    && typeof value.receipt === 'string' && (!value.receipt || grokPathReceipt.test(value.receipt))
    && (value.kind === 'String' || value.kind === 'ExpandString' || (value.kind === 'Absent' && !value.raw))) {
    return { raw: value.raw, kind: value.kind, receipt: value.receipt }
  }
  throw new Error('无法核对工具目录的 PATH 写入记录')
}

async function inspectGrokPath(directory: string, options: EnsureUserPathOptions) {
  const run = options.runPowerShell ?? runPowerShellScript
  const script = buildGrokPathScript()
  const env = {
    ...trustedCommandEnvironment(),
    ...constrainedLanguageExecutables(),
    XINGMANG_GROK_NAME: 'GrokPath-' + pathDigest(path.win32.resolve(directory).toLowerCase()),
    XINGMANG_GROK_DIRECTORY: directory,
  }
  options.signal?.throwIfAborted()
  options.assertCurrent?.()
  const snapshot = parseGrokPathSnapshot(await run(script, { ...env, XINGMANG_GROK_ACTION: 'inspect' }, options.signal))
  async function apply(action: 'add' | 'restore' | 'discard', fields: NodeJS.ProcessEnv) {
    options.signal?.throwIfAborted()
    options.assertCurrent?.()
    const result = await run(script, {
      ...env,
      XINGMANG_GROK_ACTION: action,
      XINGMANG_GROK_EXPECTED_PATH: snapshot.kind + '|' + snapshot.raw,
      XINGMANG_GROK_EXPECTED_RECEIPT: '|' + snapshot.receipt,
      ...fields,
    }, options.signal)
    options.signal?.throwIfAborted()
    options.assertCurrent?.()
    return result
  }
  return { snapshot, apply }
}

async function addOwnedGrokPath(directory: string, receiptId: string, options: EnsureUserPathOptions): Promise<UserPathOutcome> {
  if (!grokReceiptId.test(receiptId)) throw new Error('工具目录的 PATH 写入标识无效')
  const { snapshot, apply } = await inspectGrokPath(directory, options)
  const next = snapshot.raw ? snapshot.raw + ';' + directory : directory
  const receipt = ['v1', receiptId, snapshot.kind, pathDigest(snapshot.raw), pathDigest(next)].join(':')
  return parseEnsureUserPathOutput(await apply('add', { XINGMANG_GROK_RECEIPT: receipt }))
}

async function restoreOwnedGrokPath(directory: string, options: RemoveUserPathOptions): Promise<UserPathRemoval> {
  const { snapshot, apply } = await inspectGrokPath(directory, options)
  const receipt = grokPathReceipt.exec(snapshot.receipt)
  if (!receipt || !grokReceiptId.test(receipt[1]) || (options.receiptId !== undefined && options.receiptId !== receipt[1])) return 'absent'
  const [, , originalKind, before, after] = receipt
  const split = snapshot.raw.lastIndexOf(';')
  const original = split < 0 ? '' : snapshot.raw.slice(0, split)
  const entry = snapshot.raw.slice(split + 1)
  // Even a malformed receipt must never authorize substituting arbitrary bytes:
  // only the last literal directory can be stripped, and only from this snapshot.
  const unchanged = snapshot.kind === (originalKind === 'Absent' ? 'ExpandString' : originalKind)
    && (originalKind !== 'Absent' || split < 0)
    && entry.toLowerCase() === directory.toLowerCase()
    && pathDigest(snapshot.raw) === after && pathDigest(original) === before
  return parseRemoveUserPathOutput(unchanged
    ? await apply('restore', { XINGMANG_GROK_RESTORE_KIND: originalKind })
    : await apply('discard', {}))
}

function buildRemoveUserPathConstrainedStatements(): string[] {
  return [
    buildPowerShellModuleImportStatement(userPathConstrainedModules),
    ...userPathConstrainedFunctions,
    '$target = ConvertTo-XingmangDirectory $env:XINGMANG_REMOVE_PATH',
    "if (-not $target) { throw 'Invalid directory' }",
    '$stored = Read-XingmangStoredUserPath',
    'if ($null -eq $stored) { "absent"; return }',
    '$raw = [string]$stored',
    '$kept = @()',
    '$removed = $false',
    'foreach ($entry in ($raw -split ";")) {',
    '  if (Test-XingmangIsTarget $entry) { $removed = $true } else { $kept += $entry }',
    '}',
    'if (-not $removed) { "absent"; return }',
    '$kind = Get-XingmangUserPathKind',
    `$null = New-ItemProperty -LiteralPath '${powerShellUserEnvironmentKey}' -Name 'Path' -Value ($kept -join ";") -PropertyType $kind -Force`,
    ...buildPowerShellEnvironmentBroadcastStatements(),
    '"removed"',
  ]
}

/**
 * Takes `$env:XINGMANG_REMOVE_PATH` back out of the current user's PATH. Like
 * buildEnsureUserPathScript it reads and writes the raw registry value and
 * keeps its kind, so the entries that stay keep their `%USERPROFILE%\...` form;
 * entries are expanded only to compare them, so the directory goes however it
 * was written. Nothing is written when no entry matches, and the machine PATH
 * is never touched. Under ConstrainedLanguage the statements above do the same.
 */
export function buildRemoveUserPathScript(): string {
  return [
    '$ErrorActionPreference = "Stop"',
    ...buildPowerShellConstrainedLanguageBranch(buildRemoveUserPathConstrainedStatements()),
    '$OutputEncoding = [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
    '$target = [IO.Path]::GetFullPath($env:XINGMANG_REMOVE_PATH).TrimEnd("\\")',
    'function Test-IsTarget([string]$entry) {',
    '  if (-not $entry.Trim()) { return $false }',
    '  try {',
    '    $expanded = [Environment]::ExpandEnvironmentVariables($entry.Trim().Trim(\'"\'))',
    '    return ([IO.Path]::GetFullPath($expanded).TrimEnd("\\") -ieq $target)',
    '  } catch { return $false }',
    '}',
    '$key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey("Environment", $true)',
    'if ($null -eq $key) { "absent"; return }',
    'try {',
    '  if (-not ($key.GetValueNames() -contains "Path")) { "absent"; return }',
    '  $raw = [string]$key.GetValue("Path", "", [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)',
    '  $kept = @()',
    '  $removed = $false',
    '  foreach ($entry in ($raw -split ";")) {',
    '    if (Test-IsTarget $entry) { $removed = $true } else { $kept += $entry }',
    '  }',
    '  if (-not $removed) { "absent"; return }',
    '  $kind = [Microsoft.Win32.RegistryValueKind]::ExpandString',
    '  if ($key.GetValueKind("Path") -eq [Microsoft.Win32.RegistryValueKind]::String) { $kind = [Microsoft.Win32.RegistryValueKind]::String }',
    '  $key.SetValue("Path", ($kept -join ";"), $kind)',
    '} finally {',
    '  $key.Close()',
    '}',
    '[Environment]::SetEnvironmentVariable("XINGMANG_PATH_REFRESH", $null, "User")',
    '"removed"',
  ].join('\n')
}

export function parseRemoveUserPathOutput(stdout: string): UserPathRemoval {
  const last = stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).at(-1)
  if (last === 'removed' || last === 'absent') return last
  throw new Error('无法确认命令行工具目录是否已从当前用户的设置中去掉')
}

export interface RemoveUserPathOptions {
  runPowerShell?: (script: string, env: NodeJS.ProcessEnv) => Promise<string>
  /** Uninstall uses the persisted receipt. Rollback additionally requires the current transaction ID. */
  onlyOwnedGrok?: boolean
  receiptId?: string
}

/**
 * After a CLI was uninstalled from `directory`, stops terminals the user opens
 * later from looking there. The PATH this process inherited says nothing about
 * the registry (the entry may have been added after launch), so PowerShell
 * always runs; it writes only when an entry actually matches.
 */
export async function removeDirectoryFromWindowsUserPath(
  directory: string,
  options: RemoveUserPathOptions = {},
): Promise<UserPathRemoval> {
  if (!path.win32.isAbsolute(directory) || directory.includes('\0') || directory.includes(';')) {
    throw new Error('命令行工具目录无效')
  }
  if (options.onlyOwnedGrok || options.receiptId !== undefined) return restoreOwnedGrokPath(directory, options)
  const run = options.runPowerShell ?? runPowerShellScript
  const stdout = await run(buildRemoveUserPathScript(), {
    ...trustedCommandEnvironment(),
    XINGMANG_REMOVE_PATH: directory,
    ...constrainedLanguageExecutables(),
  })
  return parseRemoveUserPathOutput(stdout)
}

export interface CliTerminalAccessInput {
  platform: NodeJS.Platform
  executionMode: 'trusted-only' | 'same-user'
  source: CliInstallSource
  npmPrefix: string | null
  /** Whether the install lives in the app's own admin-owned directory. */
  managed: boolean
  reason: 'install' | 'startup'
}

export interface CliTerminalAccessPlan {
  /** The directory holding `<command>.cmd` / `.ps1`; null means leave everything alone. */
  binDirectory: string | null
  ensureUserPath: boolean
}

/**
 * Decides what to touch so a user's own terminal can run a CLI by name.
 * Only npm installs on Windows have the `.ps1` problem. Under an elevated
 * token only the admin-owned managed prefix is touched, because deleting inside
 * a user-writable directory with that token is exactly the redirection I8
 * guards against. The PATH is checked right after an install or update only:
 * at startup that would mean a PowerShell cold start on every launch.
 */
export function buildCliTerminalAccessPlan(input: CliTerminalAccessInput): CliTerminalAccessPlan {
  const skip = { binDirectory: null, ensureUserPath: false }
  if (input.platform !== 'win32' || input.source !== 'npm' || !input.npmPrefix) return skip
  if (input.executionMode === 'trusted-only' && !input.managed) return skip
  return { binDirectory: input.npmPrefix, ensureUserPath: input.reason === 'install' }
}

export interface CliTerminalAccessTarget {
  provider: ProviderId
  installation: Pick<CliInstallation, 'source' | 'npmPrefix'>
  /** Supplied only after the workbench installer verified the native Windows Grok executable. */
  nativeGrokDirectory?: string
  /** Native Grok or managed npm only. The installer awaits cleanup before abandoning the transaction. */
  registerRollback?: (rollback: () => Promise<void>) => void
}

export interface CliTerminalAccessOptions {
  platform: NodeJS.Platform
  executionMode: 'trusted-only' | 'same-user'
  /** Whether an install lives in the app's admin-owned managed prefix; may throw. */
  isManaged: (installation: CliTerminalAccessTarget['installation']) => boolean
  /** Absent = never touch PATH (tests and hosts other than the desktop app). */
  ensureUserPath?: (directory: string, assertCurrent?: () => void, signal?: AbortSignal, receiptId?: string) => Promise<UserPathOutcome>
  /** The way back for `forgetUserPath`. Absent = never touch PATH, as above. */
  removeUserPath?: (directory: string, receiptId?: string) => Promise<UserPathRemoval>
  /**
   * macOS counterpart of `ensureUserPath`: makes the user's own terminal find
   * the CLIs. Absent = never touch the shell profile. The outcome string only
   * goes to the log.
   */
  ensureShellProfile?: (reason: 'install' | 'startup', assertCurrent?: () => void) => Promise<string>
  /**
   * Linux counterpart (linux-shell-profile.ts): keeps one launcher per CLI the
   * app installed and the marked lines in the shell startup files in step with
   * what is installed, and takes the lines out again after the last uninstall.
   * Absent = never touch either.
   */
  syncTerminalCommands?: (reason: 'install' | 'startup' | 'uninstall') => Promise<TerminalCommandsSyncResult>
  log?: (level: 'info' | 'warn', event: string, message: string, detail: Record<string, unknown>) => void
  /** Error text for the log; the caller redacts home directories and secrets. */
  describeError?: (error: unknown) => string
}

export interface TerminalCommandsSyncResult {
  outcome: string
  /** Files that could not be changed safely, named for the log without the home directory. */
  skipped: readonly string[]
}

export interface CliTerminalAccess {
  /** Workbench installs wait for their own check. Revocation and failed transactional PATH updates reject. */
  prepare(target: CliTerminalAccessTarget, reason: 'install' | 'startup', assertCurrent?: () => void, signal?: AbortSignal): Promise<void>
  /** The first call sweeps every detected install; later calls do nothing. */
  sweepOnce(targets: readonly CliTerminalAccessTarget[]): Promise<void>
  /** After a CLI was uninstalled. Only Linux has anything to undo; never throws. */
  release(provider: ProviderId): Promise<void>
  /**
   * After an uninstall emptied `directory` on Windows, takes it back out of the
   * user's PATH. Returns at once and never throws; the outcome only reaches the log.
   */
  forgetUserPath(provider: ProviderId, directory: string): void
}

/**
 * Everything the service does so a user's own terminal can run a CLI by name,
 * kept out of the scan so it can be exercised on a real Windows file system
 * without the rest of the machine probes. On macOS the whole job is the shell
 * profile (macos-shell-profile.ts): npm writes no `.ps1` there, and the
 * directories it adds are fixed, so which CLI triggered it does not matter.
 * Linux (linux-shell-profile.ts) adds a launcher per installed CLI on top, so
 * there every install and uninstall syncs again instead of once per session.
 */
export function createCliTerminalAccess(options: CliTerminalAccessOptions): CliTerminalAccess {
  const describe = options.describeError ?? ((error: unknown) => error instanceof Error ? error.message : String(error))
  // Only classic installs can reuse a check. A workbench install must see
  // edits made since startup, including a directory the user took off PATH.
  const classicChecks = new Set<string>()
  let swept = false
  // Serialize read-modify-write operations on the same profile or registry value.
  let terminalCommandsQueue: Promise<void> = Promise.resolve()
  const linux = options.platform !== 'win32' && options.platform !== 'darwin'

  function isManagedSafely(installation: CliTerminalAccessTarget['installation']): boolean {
    try { return options.isManaged(installation) } catch { return false }
  }

  function queueTerminalChange(
    assertCurrent: (() => void) | undefined,
    change: () => Promise<void>,
    failed: (error: unknown) => void,
    classicKey?: string,
  ) {
    if (!assertCurrent && classicKey) {
      if (classicChecks.has(classicKey)) return
      classicChecks.add(classicKey)
    }
    const task = terminalCommandsQueue.then(async () => {
      // A startup sweep or uninstall may have held this queue since the last check.
      assertCurrent?.()
      try {
        await change()
      } catch (error) {
        if (!assertCurrent && classicKey) classicChecks.delete(classicKey)
        assertCurrent?.()
        failed(error)
      }
      assertCurrent?.()
    })
    // A revoked request rejects its own caller, never the next sync in this queue.
    terminalCommandsQueue = task.catch(() => undefined)
    if (assertCurrent) return task
  }

  function syncTerminalCommands(provider: ProviderId, reason: 'install' | 'startup' | 'uninstall', assertCurrent?: () => void) {
    const sync = options.syncTerminalCommands
    if (!sync) return
    return queueTerminalChange(assertCurrent, async () => {
      const result = await sync(reason)
      options.log?.('info', result.outcome === 'removed' ? 'cli.shell-profile.removed' : 'cli.shell-profile.checked',
        result.outcome === 'added'
          ? '已让新开的终端可以直接敲工具名'
          : result.outcome === 'removed'
            ? '星芒装的工具都卸掉了，终端启动设置里加的那几行已去掉'
            : '终端启动设置无需改动', { provider, reason, outcome: result.outcome })
      if (result.skipped.length) {
        options.log?.('warn', 'cli.shell-profile.skipped', '有的终端启动设置没能改，从星芒首页「打开」不受影响', {
          provider,
          reason,
          skipped: [...result.skipped],
        })
      }
    }, (error) => {
      options.log?.('warn', 'cli.shell-profile.failed', '没能让终端直接敲工具名，从星芒首页「打开」不受影响', {
        provider,
        reason,
        error: describe(error),
      })
    })
  }

  function checkShellProfile(provider: ProviderId, reason: 'install' | 'startup', assertCurrent?: () => void) {
    const ensureShellProfile = options.ensureShellProfile
    if (!ensureShellProfile) return
    return queueTerminalChange(assertCurrent, async () => {
      const outcome = await (assertCurrent ? ensureShellProfile(reason, assertCurrent) : ensureShellProfile(reason))
      // 跳过的 shell 要明说，别让客服看成「这一步没问题」。
      options.log?.('info', 'cli.shell-profile.checked', outcome === 'added'
        ? '已让新开的终端可以直接敲工具名'
        : outcome === 'unsupported-shell'
          ? '登录 shell 不是 zsh、bash、fish，没改终端启动设置'
          : '终端启动设置无需改动', { provider, reason, outcome })
    }, (error) => {
      options.log?.('warn', 'cli.shell-profile.failed', '没能让终端直接敲工具名，从星芒首页「打开」不受影响', {
        provider,
        reason,
        error: describe(error),
      })
    }, reason)
  }

  function checkUserPath(target: CliTerminalAccessTarget, directory: string, assertCurrent?: () => void, signal?: AbortSignal) {
    const { provider, installation, registerRollback } = target
    const nativeGrok = provider === 'grok' && installation.source === 'native'
    const useReceipt = !!assertCurrent && (nativeGrok || !!registerRollback)
    const ensureUserPath = options.ensureUserPath
    if (!ensureUserPath) return
    return queueTerminalChange(assertCurrent, async () => {
      signal?.throwIfAborted()
      let outcome: UserPathOutcome
      if (useReceipt) {
        // The child may have committed before it timed out, was cancelled or failed to
        // broadcast the change. Register first, then let the registry prove ownership.
        const receiptId = randomUUID()
        let alreadyPresent = false
        registerRollback?.(async () => {
          if (alreadyPresent) return
          const remove = options.removeUserPath
          if (!remove) throw new Error('无法核对工具目录的 PATH 写入记录')
          const rollback = terminalCommandsQueue.then(() => remove(directory, receiptId))
          terminalCommandsQueue = rollback.then(() => undefined, () => undefined)
          try { await rollback } catch { throw new Error('未能恢复当前用户的 PATH，请检查终端设置。') }
        })
        outcome = await ensureUserPath(directory, assertCurrent, signal, receiptId)
        alreadyPresent = outcome === 'present'
      } else {
        outcome = await (assertCurrent ? ensureUserPath(directory, assertCurrent, signal) : ensureUserPath(directory))
      }
      signal?.throwIfAborted()
      options.log?.('info', 'cli.user-path.checked', outcome === 'added'
        ? '工具目录已加入当前用户的 PATH，新开的终端即可直接使用'
        : '工具目录已在 PATH 中', { provider, outcome })
    }, (error) => {
      signal?.throwIfAborted()
      options.log?.('warn', 'cli.user-path.failed', '工具目录没有加入当前用户的 PATH', {
        provider,
        // A receipt check reads raw PATH. A failing child may quote it in a diagnostic.
        error: useReceipt ? '无法确认 PATH 写入结果' : describe(error),
      })
      if (useReceipt) throw new Error(`没能把 ${nativeGrok ? 'Grok' : cliCatalog[provider].name} 加入当前用户的 PATH，请重试。`)
    }, path.win32.resolve(directory).toLowerCase())
  }

  async function prepare(target: CliTerminalAccessTarget, reason: 'install' | 'startup', assertCurrent?: () => void, signal?: AbortSignal): Promise<void> {
    const { provider, installation } = target
    signal?.throwIfAborted()
    assertCurrent?.()
    if (linux) {
      // Same rule as macOS at startup (Grok as in sweepOnce); after an install the
      // sync itself looks at what the app installed, whichever CLI triggered it.
      if (reason === 'startup' && provider !== 'grok' && !isManagedSafely(installation)) return
      return syncTerminalCommands(provider, reason, assertCurrent)
    }
    if (options.platform === 'darwin') {
      // At startup only an install the app itself made counts: someone who
      // brought their own CLI has no use for the app's directories on PATH.
      if (reason === 'startup') {
        let managed = false
        try { managed = options.isManaged(installation) } catch { managed = false }
        if (!managed) return
      }
      return checkShellProfile(provider, reason, assertCurrent)
    }
    if (provider === 'grok' && installation.source === 'native' && target.nativeGrokDirectory && reason === 'install' && assertCurrent) {
      // Only the verified native binary needs this directory. It has no npm shims.
      return checkUserPath(target, target.nativeGrokDirectory, assertCurrent, signal)
    }
    // A rollback hook is not proof of directory ownership. Never fall back to
    // a best-effort write to a shared prefix if verification fails.
    const npmTransaction = reason === 'install' && !!assertCurrent && !!target.registerRollback && installation.source === 'npm'
    const managed = (options.executionMode === 'trusted-only' || npmTransaction) && isManagedSafely(installation)
    if (npmTransaction && (!managed || !installation.npmPrefix || (provider !== 'claude' && provider !== 'codex')
      || (options.ensureUserPath && !options.removeUserPath))) {
      throw new Error('无法确认托管工具目录或安全恢复 PATH，已停止安装。')
    }
    const plan = buildCliTerminalAccessPlan({
      platform: options.platform,
      executionMode: options.executionMode,
      source: installation.source,
      npmPrefix: installation.npmPrefix,
      managed,
      reason,
    })
    const binDirectory = plan.binDirectory
    if (!binDirectory) return
    const definition = cliCatalog[provider]
    try {
      const removal = await removeNpmPowerShellShim({
        binDirectory,
        command: definition.command,
        packageName: definition.packageName,
        assertCurrent,
      })
      if (removal === 'removed') {
        options.log?.('info', 'cli.powershell-shim.removed', `${definition.name} 的 PowerShell 启动文件已移除，改用 .cmd`, { provider, reason })
      }
    } catch (error) {
      assertCurrent?.()
      options.log?.('warn', 'cli.powershell-shim.failed', `${definition.name} 的 PowerShell 启动文件没有清理成功`, {
        provider,
        reason,
        error: describe(error),
      })
    }
    assertCurrent?.()
    if (plan.ensureUserPath) return checkUserPath(target, binDirectory, assertCurrent, signal)
  }

  async function sweepOnce(targets: readonly CliTerminalAccessTarget[]): Promise<void> {
    if (swept) return
    swept = true
    if (linux) {
      // One sync covers all four CLIs, so the first install of ours is enough to trigger it.
      // Grok never lives in the app's npm folder on Linux (it goes to ~/.grok/bin), so
      // any Grok install triggers it and the sync tells whether that one is ours.
      const managed = targets.find((target) => target.provider === 'grok' || isManagedSafely(target.installation))
      if (managed) syncTerminalCommands(managed.provider, 'startup')
      return
    }
    await Promise.all(targets.map((target) => prepare(target, 'startup')))
  }

  async function release(provider: ProviderId): Promise<void> {
    if (linux) syncTerminalCommands(provider, 'uninstall')
  }

  // The uninstall still returns immediately, but a reinstall must wait for
  // this removal so the old PowerShell process cannot erase its PATH entry.
  function forgetUserPath(provider: ProviderId, directory: string): void {
    const removeUserPath = options.removeUserPath
    if (options.platform !== 'win32' || !removeUserPath) return
    classicChecks.delete(path.win32.resolve(directory).toLowerCase())
    queueTerminalChange(undefined, async () => {
      const outcome = await removeUserPath(directory)
      options.log?.('info', 'cli.user-path.removed', outcome === 'removed'
        ? '工具目录已从当前用户的 PATH 中去掉'
        : '工具目录不在当前用户的 PATH 中', { provider, outcome })
    }, (error: unknown) => {
      options.log?.('warn', 'cli.user-path.remove-failed', '工具目录没能从当前用户的 PATH 中去掉，不影响卸载结果', {
        provider,
        error: describe(error),
      })
    })
  }

  return { prepare, sweepOnce, release, forgetUserPath }
}
