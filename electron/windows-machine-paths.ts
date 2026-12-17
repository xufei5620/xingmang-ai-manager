import { execFile, execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'
import { buildPowerShellModuleImportStatement } from './powershell-module-imports'
import { absoluteWindowsDirectory, pathWithinWindowsRoot, resolveWindowsSystemRoot } from './windows-system-root'

const execFileAsync = promisify(execFile)
const MAX_PROGRAM_FILES_ACL_CACHE_ENTRIES = 512

export { deriveWindowsSystemRoot, pathWithinWindowsRoot } from './windows-system-root'

export interface WindowsMachinePaths {
  systemRoot: string
  system32: string
  programFiles: string
  programFilesX86: string | null
  programData: string
}

export interface WindowsMachinePathResolutionOptions {
  platform?: NodeJS.Platform
  sharedObjects?: readonly string[]
  resolveSystemRoot?: () => string
  resolveKnownFolders?: (systemRoot: string) => Partial<Pick<
    WindowsMachinePaths,
    'programFiles' | 'programFilesX86' | 'programData'
  >>
}

type WindowsKnownFolders = Partial<Pick<
  WindowsMachinePaths,
  'programFiles' | 'programFilesX86' | 'programData'
>>

export interface WindowsKnownFolderResolutionOptions {
  readRegistryValue?: (systemRoot: string, key: string, name: string) => string | null
  resolveWithPowerShell?: (systemRoot: string) => WindowsKnownFolders
}

let cachedMachinePaths: WindowsMachinePaths | null = null

/**
 * A Program Files ACL probe costs a synchronous PowerShell launch, so its
 * verdict is remembered rather than paid on every trusted-only execution.
 *
 * The lifetime is bounded because nothing invalidates the verdict on its own:
 * the probe reads an ACL, and an ACL can be loosened after we have read it -
 * by an installer, by a repair run, or by an administrator - without touching
 * anything this process observes. A process that stays open for days would
 * otherwise keep clearing an elevated launch on a directory that stopped
 * being administrator-only hours ago. Five minutes matches the deep-signature
 * cache in macos-codex-app.ts: long enough that a burst of scans pays one
 * probe, short enough that a weakened ACL is noticed while the window it
 * opens is still narrow.
 */
export const programFilesAclCacheTtlMs = 5 * 60_000

export interface ProgramFilesAclCache {
  read: (key: string, now: number) => boolean | null
  write: (key: string, trusted: boolean, now: number) => void
}

export function createProgramFilesAclCache(ttlMs: number = programFilesAclCacheTtlMs): ProgramFilesAclCache {
  const entries = new Map<string, { trusted: boolean; checkedAt: number }>()
  return {
    read(key, now) {
      const entry = entries.get(key)
      if (!entry) return null
      const age = now - entry.checkedAt
      // A negative age means the wall clock moved backwards (NTP correction,
      // a user changing the date). Treat that as expired rather than letting
      // a backwards jump extend the entry's life past the TTL.
      if (age < 0 || age >= ttlMs) {
        entries.delete(key)
        return null
      }
      return entry.trusted
    },
    write(key, trusted, now) {
      entries.delete(key)
      entries.set(key, { trusted, checkedAt: now })
      while (entries.size > MAX_PROGRAM_FILES_ACL_CACHE_ENTRIES) {
        entries.delete(entries.keys().next().value!)
      }
    },
  }
}

const programFilesAclCache = createProgramFilesAclCache()

const TRUSTED_WINDOWS_OWNER_SIDS = new Set([
  'S-1-5-18', // LocalSystem
  'S-1-5-32-544', // BUILTIN\\Administrators
  // NT SERVICE\\TrustedInstaller
  'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464',
])

const WINDOWS_SID_PATTERN = /^S-\d(?:-\d+)+$/

export interface WindowsMachineAclEntry {
  ownerSid: string
  reparsePoint: boolean
  allowWriteSids: string[]
}

export interface WindowsMachineAclSnapshot {
  tokenSids: string[]
  entries: WindowsMachineAclEntry[]
}

export interface WindowsMachinePathTrustOptions {
  realpath?: (candidate: string) => string
  inspectProgramFilesAcl?: (
    candidate: string,
    root: string,
    machinePaths: WindowsMachinePaths,
  ) => unknown
  /** Tests only: the verdict cache to consult and fill. Defaults to the process-wide one. */
  aclCache?: ProgramFilesAclCache
}

export interface WindowsMachinePathPrimeOptions {
  realpath?: (candidate: string) => string
  inspectProgramFilesAcl?: (
    candidate: string,
    root: string,
    machinePaths: WindowsMachinePaths,
  ) => Promise<unknown>
  aclCache?: ProgramFilesAclCache
}

function parseKnownFolders(output: string): Partial<Pick<
  WindowsMachinePaths,
  'programFiles' | 'programFilesX86' | 'programData'
>> {
  const parsed = JSON.parse(output.trim()) as unknown
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
  const record = parsed as Record<string, unknown>
  return {
    programFiles: typeof record.programFiles === 'string' ? record.programFiles : undefined,
    programFilesX86: typeof record.programFilesX86 === 'string' ? record.programFilesX86 : undefined,
    programData: typeof record.programData === 'string' ? record.programData : undefined,
  }
}

/** Uses the inbox PowerShell at the already resolved SystemRoot to call the
 * Windows Known Folder API. No process environment path is used as a trust root. */
function knownFoldersFromWindows(systemRoot: string): Partial<Pick<
  WindowsMachinePaths,
  'programFiles' | 'programFilesX86' | 'programData'
>> {
  const system32 = path.win32.join(systemRoot, 'System32')
  const powershell = path.win32.join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  if (!fs.existsSync(powershell)) return {}
  const script = [
    "$ProgressPreference = 'SilentlyContinue'",
    '$OutputEncoding = [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
    '[pscustomobject]@{',
    '  programFiles = [Environment]::GetFolderPath([Environment+SpecialFolder]::ProgramFiles)',
    '  programFilesX86 = [Environment]::GetFolderPath([Environment+SpecialFolder]::ProgramFilesX86)',
    '  programData = [Environment]::GetFolderPath([Environment+SpecialFolder]::CommonApplicationData)',
    '} | ConvertTo-Json -Compress',
  ].join('\n')
  try {
    return parseKnownFolders(execFileSync(powershell, [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-EncodedCommand',
      Buffer.from(script, 'utf16le').toString('base64'),
    ], {
      encoding: 'utf8',
      env: {
        SystemRoot: systemRoot,
        WINDIR: systemRoot,
        PATH: system32,
        PSModulePath: '',
      },
      windowsHide: true,
      timeout: 5_000,
      maxBuffer: 64 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    }))
  } catch {
    return {}
  }
}

function registryValue(systemRoot: string, key: string, name: string): string | null {
  const executable = path.win32.join(systemRoot, 'System32', 'reg.exe')
  try {
    const output = execFileSync(executable, ['query', key, '/v', name, '/reg:64'], {
      encoding: 'utf8',
      env: {
        SystemRoot: systemRoot,
        WINDIR: systemRoot,
        PATH: path.win32.join(systemRoot, 'System32'),
      },
      windowsHide: true,
      timeout: 5_000,
      maxBuffer: 64 * 1024,
    })
    const escapedName = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    return output.match(new RegExp(
      `^\\s*${escapedName}\\s+REG_(?:EXPAND_)?SZ\\s+(.+?)\\s*$`,
      'im',
    ))?.[1] ?? null
  } catch {
    return null
  }
}

function validatedRegistryFolder(value: string | null): string | undefined {
  const trimmed = value?.trim()
  if (
    !trimmed
    || trimmed.includes('\0')
    || /%[^%]+%/.test(trimmed)
    || !path.win32.isAbsolute(trimmed)
  ) {
    return undefined
  }
  return trimmed
}

export function resolveWindowsKnownFolders(
  systemRoot: string,
  options: WindowsKnownFolderResolutionOptions = {},
): WindowsKnownFolders {
  const readRegistryValue = options.readRegistryValue ?? registryValue
  const currentVersion = 'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion'
  const registry = {
    programFiles: validatedRegistryFolder(
      readRegistryValue(systemRoot, currentVersion, 'ProgramFilesDir'),
    ),
    programFilesX86: validatedRegistryFolder(
      readRegistryValue(systemRoot, currentVersion, 'ProgramFilesDir (x86)'),
    ),
    programData: validatedRegistryFolder(readRegistryValue(
      systemRoot,
      `${currentVersion}\\Explorer\\Shell Folders`,
      'Common AppData',
    )),
  }
  if (registry.programFiles && registry.programFilesX86 && registry.programData) return registry
  const powershell = (options.resolveWithPowerShell ?? knownFoldersFromWindows)(systemRoot)
  return {
    programFiles: registry.programFiles ?? powershell.programFiles,
    programFilesX86: registry.programFilesX86 ?? powershell.programFilesX86,
    programData: registry.programData ?? powershell.programData,
  }
}

/**
 * Resolves machine-owned Windows locations without trusting `process.env`.
 * SystemRoot comes from the Windows object manager and the remaining roots
 * come from protected HKLM values, with the Known Folder API hosted by the
 * resolved system PowerShell only as a fallback for incomplete registry data.
 */
export function resolveWindowsMachinePaths(
  options: WindowsMachinePathResolutionOptions = {},
): WindowsMachinePaths {
  const platform = options.platform ?? process.platform
  if (platform !== 'win32') throw new Error('Windows 机器目录解析仅支持 Windows')
  const useCache = options.platform === undefined
    && options.sharedObjects === undefined
    && options.resolveSystemRoot === undefined
    && options.resolveKnownFolders === undefined
  if (useCache && cachedMachinePaths) return cachedMachinePaths

  const systemRoot = options.resolveSystemRoot
    ? absoluteWindowsDirectory(options.resolveSystemRoot(), 'SystemRoot')
    : resolveWindowsSystemRoot(options)
  const systemDrive = path.win32.parse(systemRoot).root
  const knownFolders = (options.resolveKnownFolders ?? resolveWindowsKnownFolders)(systemRoot)
  const result: WindowsMachinePaths = {
    systemRoot,
    system32: path.win32.join(systemRoot, 'System32'),
    programFiles: absoluteWindowsDirectory(
      knownFolders.programFiles ?? path.win32.join(systemDrive, 'Program Files'),
      'Program Files',
    ),
    programFilesX86: knownFolders.programFilesX86?.trim()
      ? absoluteWindowsDirectory(knownFolders.programFilesX86, 'Program Files (x86)')
      : null,
    programData: absoluteWindowsDirectory(
      knownFolders.programData ?? path.win32.join(systemDrive, 'ProgramData'),
      'ProgramData',
    ),
  }
  if (useCache) cachedMachinePaths = result
  return result
}

export const windowsMachinePaths = resolveWindowsMachinePaths

async function registryValueAsync(systemRoot: string, key: string, name: string): Promise<string | null> {
  const executable = path.win32.join(systemRoot, 'System32', 'reg.exe')
  try {
    const { stdout } = await execFileAsync(executable, ['query', key, '/v', name, '/reg:64'], {
      encoding: 'utf8',
      env: {
        SystemRoot: systemRoot,
        WINDIR: systemRoot,
        PATH: path.win32.join(systemRoot, 'System32'),
      },
      windowsHide: true,
      timeout: 5_000,
      maxBuffer: 64 * 1024,
    })
    const escapedName = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    return stdout.match(new RegExp(
      `^\\s*${escapedName}\\s+REG_(?:EXPAND_)?SZ\\s+(.+?)\\s*$`,
      'im',
    ))?.[1] ?? null
  } catch {
    return null
  }
}

async function knownFoldersFromWindowsAsync(systemRoot: string): Promise<WindowsKnownFolders> {
  const system32 = path.win32.join(systemRoot, 'System32')
  const powershell = path.win32.join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  if (!fs.existsSync(powershell)) return {}
  const script = [
    "$ProgressPreference = 'SilentlyContinue'",
    '$OutputEncoding = [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
    '[pscustomobject]@{',
    '  programFiles = [Environment]::GetFolderPath([Environment+SpecialFolder]::ProgramFiles)',
    '  programFilesX86 = [Environment]::GetFolderPath([Environment+SpecialFolder]::ProgramFilesX86)',
    '  programData = [Environment]::GetFolderPath([Environment+SpecialFolder]::CommonApplicationData)',
    '} | ConvertTo-Json -Compress',
  ].join('\n')
  try {
    const { stdout } = await execFileAsync(powershell, [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-EncodedCommand',
      Buffer.from(script, 'utf16le').toString('base64'),
    ], {
      encoding: 'utf8',
      env: {
        SystemRoot: systemRoot,
        WINDIR: systemRoot,
        PATH: system32,
        PSModulePath: '',
      },
      windowsHide: true,
      timeout: 5_000,
      maxBuffer: 64 * 1024,
    })
    return parseKnownFolders(stdout)
  } catch {
    return {}
  }
}

let primeMachinePathsPromise: Promise<WindowsMachinePaths> | null = null

/**
 * Prewarms the cached WindowsMachinePaths asynchronously during cold start so
 * later synchronous `resolveWindowsMachinePaths()` callers hit memory instead
 * of spawning blocking `reg.exe` / `powershell.exe` subprocesses.
 */
export function primeWindowsMachinePathsAsync(): Promise<WindowsMachinePaths> {
  if (process.platform !== 'win32') return Promise.reject(new Error('Windows 机器目录解析仅支持 Windows'))
  if (cachedMachinePaths) return Promise.resolve(cachedMachinePaths)
  primeMachinePathsPromise ??= (async () => {
    const systemRoot = resolveWindowsSystemRoot()
    const systemDrive = path.win32.parse(systemRoot).root
    const currentVersion = 'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion'
    const [pfRaw, pf86Raw, pdRaw] = await Promise.all([
      registryValueAsync(systemRoot, currentVersion, 'ProgramFilesDir'),
      registryValueAsync(systemRoot, currentVersion, 'ProgramFilesDir (x86)'),
      registryValueAsync(systemRoot, `${currentVersion}\\Explorer\\Shell Folders`, 'Common AppData'),
    ])
    const registry: WindowsKnownFolders = {
      programFiles: validatedRegistryFolder(pfRaw),
      programFilesX86: validatedRegistryFolder(pf86Raw),
      programData: validatedRegistryFolder(pdRaw),
    }
    const powershell = registry.programFiles && registry.programFilesX86 && registry.programData
      ? {}
      : await knownFoldersFromWindowsAsync(systemRoot)
    const result: WindowsMachinePaths = {
      systemRoot,
      system32: path.win32.join(systemRoot, 'System32'),
      programFiles: absoluteWindowsDirectory(
        registry.programFiles ?? powershell.programFiles ?? path.win32.join(systemDrive, 'Program Files'),
        'Program Files',
      ),
      programFilesX86: (registry.programFilesX86 ?? powershell.programFilesX86)?.trim()
        ? absoluteWindowsDirectory((registry.programFilesX86 ?? powershell.programFilesX86)!, 'Program Files (x86)')
        : null,
      programData: absoluteWindowsDirectory(
        registry.programData ?? powershell.programData ?? path.win32.join(systemDrive, 'ProgramData'),
        'ProgramData',
      ),
    }
    cachedMachinePaths = result
    return result
  })().finally(() => {
    primeMachinePathsPromise = null
  })
  return primeMachinePathsPromise
}

function stringArray(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length > 256) return null
  const result = value.filter((entry): entry is string => typeof entry === 'string' && entry.length <= 256)
  return result.length === value.length ? result : null
}

export function validateWindowsMachineAclSnapshot(value: unknown): value is WindowsMachineAclSnapshot {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const snapshot = value as Record<string, unknown>
  const tokenSids = stringArray(snapshot.tokenSids)
  if (
    !tokenSids
    || tokenSids.length === 0
    || tokenSids.some((sid) => !WINDOWS_SID_PATTERN.test(sid))
    || !Array.isArray(snapshot.entries)
    || snapshot.entries.length === 0
    || snapshot.entries.length > 256
  ) {
    return false
  }
  return snapshot.entries.every((value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false
    const entry = value as Record<string, unknown>
    const allowWriteSids = stringArray(entry.allowWriteSids)
    return typeof entry.ownerSid === 'string'
      && TRUSTED_WINDOWS_OWNER_SIDS.has(entry.ownerSid)
      && entry.reparsePoint === false
      && allowWriteSids !== null
      && allowWriteSids.every((sid) => (
        WINDOWS_SID_PATTERN.test(sid)
        && TRUSTED_WINDOWS_OWNER_SIDS.has(sid)
      ))
  })
}

/**
 * The ACL probes below run with PSModulePath narrowed to System32 and no module
 * analysis cache, the same shape as trustedCommandEnvironment(): a cmdlet left
 * to autoloading there costs the whole System32 module scan (20 s and more on
 * the CI runner, see buildPowerShellModuleImportStatement), against 8 s for
 * the Program Files probe. A timeout there is cached as "not trusted", so a
 * trusted-only run refuses Node.js or Git under Program Files for a while and
 * the check page shows no version for them. Get-Acl
 * is called module-qualified, which loads Security by name already.
 */
export const windowsAclProbeModules = [
  'Microsoft.PowerShell.Utility',
  'Microsoft.PowerShell.Management',
] as const

interface ProgramFilesAclProbe {
  file: string
  args: string[]
  env: NodeJS.ProcessEnv
}

export function buildProgramFilesAclProbe(
  candidate: string,
  root: string,
  machinePaths: WindowsMachinePaths,
): ProgramFilesAclProbe {
  const powershell = path.win32.join(
    machinePaths.system32,
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  )
  const script = [
    buildPowerShellModuleImportStatement(windowsAclProbeModules),
    "$ErrorActionPreference = 'Stop'",
    '$target = [IO.Path]::GetFullPath($env:XINGMANG_TRUST_TARGET)',
    '$root = [IO.Path]::GetFullPath($env:XINGMANG_TRUST_ROOT).TrimEnd("\\")',
    '$identity = [Security.Principal.WindowsIdentity]::GetCurrent()',
    '$tokenSids = @($identity.User.Value) + @($identity.Groups | ForEach-Object { $_.Value })',
    '$writeMask = [long](2 -bor 4 -bor 16 -bor 64 -bor 256 -bor 65536 -bor 262144 -bor 524288)',
    '$entries = @()',
    '$current = $target',
    'while ($true) {',
    '  $item = Get-Item -LiteralPath $current -Force',
    '  $acl = Microsoft.PowerShell.Security\\Get-Acl -LiteralPath $item.FullName',
    '  try { $ownerSid = ([Security.Principal.NTAccount]$acl.Owner).Translate([Security.Principal.SecurityIdentifier]).Value } catch { $ownerSid = [string]$acl.Owner }',
    '  $writeSids = @()',
    '  foreach ($rule in @($acl.Access)) {',
    '    if ([string]$rule.AccessControlType -ne "Allow" -or (([long]$rule.FileSystemRights -band $writeMask) -eq 0)) { continue }',
    '    try { $writeSids += $rule.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value } catch { $writeSids += [string]$rule.IdentityReference }',
    '  }',
    '  $entries += [pscustomobject]@{ ownerSid = $ownerSid; reparsePoint = [bool]($item.Attributes -band [IO.FileAttributes]::ReparsePoint); allowWriteSids = @($writeSids) }',
    '  $normalized = [IO.Path]::GetFullPath($item.FullName).TrimEnd("\\")',
    '  if ([StringComparer]::OrdinalIgnoreCase.Equals($normalized, $root)) { break }',
    '  $parent = [IO.Directory]::GetParent($item.FullName)',
    '  if ($null -eq $parent) { throw "Program Files ACL path escaped its root" }',
    '  $current = $parent.FullName',
    '}',
    '[pscustomobject]@{ tokenSids = @($tokenSids); entries = @($entries) } | ConvertTo-Json -Compress -Depth 5',
  ].join('\n')
  return {
    file: powershell,
    args: [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-EncodedCommand',
      Buffer.from(script, 'utf16le').toString('base64'),
    ],
    env: {
      SystemRoot: machinePaths.systemRoot,
      WINDIR: machinePaths.systemRoot,
      PATH: machinePaths.system32,
      PSModulePath: path.win32.join(
        machinePaths.system32,
        'WindowsPowerShell',
        'v1.0',
        'Modules',
      ),
      XINGMANG_TRUST_TARGET: candidate,
      XINGMANG_TRUST_ROOT: root,
    },
  }
}

export const programFilesAclTimeoutMs = 8_000
const programFilesAclMaxBytes = 512 * 1024

/** Shared owner/reparse probe: trusted-temp.ts reuses it for ProgramData managed
 * roots so the PowerShell inspection logic exists exactly once. */
export function inspectProgramFilesAcl(
  candidate: string,
  root: string,
  machinePaths: WindowsMachinePaths,
): unknown {
  const probe = buildProgramFilesAclProbe(candidate, root, machinePaths)
  const output = execFileSync(probe.file, probe.args, {
    encoding: 'utf8',
    env: probe.env,
    windowsHide: true,
    timeout: programFilesAclTimeoutMs,
    maxBuffer: programFilesAclMaxBytes,
    stdio: ['ignore', 'pipe', 'ignore'],
  })
  return JSON.parse(output.trim()) as unknown
}

/**
 * The same probe as inspectProgramFilesAcl, run without holding the main
 * thread. A cold PowerShell start costs seconds on a busy machine, and the
 * synchronous probe used to run inside the home-page scan whenever the app
 * held an elevated token, freezing window close and input for that long.
 * Same executable, script, environment, timeout and output bound; only the
 * wait differs, so a verdict primed through here is the verdict the
 * synchronous path would have reached.
 */
export function inspectProgramFilesAclAsync(
  candidate: string,
  root: string,
  machinePaths: WindowsMachinePaths,
): Promise<unknown> {
  const probe = buildProgramFilesAclProbe(candidate, root, machinePaths)
  return new Promise((resolve, reject) => {
    const child = spawn(probe.file, probe.args, {
      env: probe.env,
      windowsHide: true,
      shell: false,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    const chunks: Buffer[] = []
    let bytes = 0
    let settled = false
    function finish(error: Error | null, output?: string) {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (error) {
        child.stdout?.destroy()
        child.kill()
        reject(error)
        return
      }
      try { resolve(JSON.parse((output ?? '').trim()) as unknown) } catch (cause) { reject(cause) }
    }
    const timer = setTimeout(() => finish(new Error('Program Files ACL probe timed out')), programFilesAclTimeoutMs)
    child.stdout?.on('data', (chunk: Buffer) => {
      bytes += chunk.length
      if (bytes > programFilesAclMaxBytes) {
        finish(new Error('Program Files ACL probe output exceeded its bound'))
        return
      }
      chunks.push(chunk)
    })
    child.once('error', (error) => finish(error))
    child.once('close', (code) => {
      if (code !== 0) finish(new Error(`Program Files ACL probe exited with ${code}`))
      else finish(null, Buffer.concat(chunks).toString('utf8'))
    })
  })
}

export function buildWindowsDirectoryTreeAclScript(): string {
  return [
    buildPowerShellModuleImportStatement(windowsAclProbeModules),
    "$ErrorActionPreference = 'Stop'",
    '$root = [IO.Path]::GetFullPath($env:XINGMANG_TRUST_ROOT)',
    '$identity = [Security.Principal.WindowsIdentity]::GetCurrent()',
    '$tokenSids = @($identity.User.Value) + @($identity.Groups | ForEach-Object { $_.Value })',
    '$writeMask = [long](2 -bor 4 -bor 16 -bor 64 -bor 256 -bor 65536 -bor 262144 -bor 524288)',
    '$items = @(Get-Item -LiteralPath $root -Force) + @(Get-ChildItem -LiteralPath $root -Force -Recurse -Depth 2 -Directory)',
    'if ($items.Count -gt 512) { throw "受保护目录树条目数超过上限，拒绝采信: $root" }',
    '$entries = @()',
    'foreach ($item in $items) {',
    '  $acl = Microsoft.PowerShell.Security\\Get-Acl -LiteralPath $item.FullName',
    '  try { $ownerSid = ([Security.Principal.NTAccount]$acl.Owner).Translate([Security.Principal.SecurityIdentifier]).Value } catch { $ownerSid = [string]$acl.Owner }',
    '  $writeSids = @()',
    '  foreach ($rule in @($acl.Access)) {',
    '    if ([string]$rule.AccessControlType -ne "Allow" -or (([long]$rule.FileSystemRights -band $writeMask) -eq 0)) { continue }',
    '    try { $writeSids += $rule.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value } catch { $writeSids += [string]$rule.IdentityReference }',
    '  }',
    '  $entries += [pscustomobject]@{ ownerSid = $ownerSid; reparsePoint = [bool]($item.Attributes -band [IO.FileAttributes]::ReparsePoint); allowWriteSids = @($writeSids) }',
    '}',
    '[pscustomobject]@{ tokenSids = @($tokenSids); entries = @($entries) } | ConvertTo-Json -Compress -Depth 5',
  ].join('\n')
}

export const windowsDirectoryTreeAclTimeoutMs = 20_000

/** Owner/ACL probe for preexisting ProgramData managed roots.
 * Registration short-circuits later per-directory checks, so a root whose top
 * level looks trusted could smuggle attacker-owned descendants past hardening
 * unless the descendants are sampled before the root is first believed.
 *
 * Sampling stops at directories two levels down. A standard user can only place
 * files under this root by first owning a directory that grants them write
 * access, and every such directory sits at or above the managed layout depth
 * (XingMangAI\Cli\npm). Once those levels show no untrusted write ACE, the
 * hardening pass runs icacls with /inheritance:r /T, which strips explicit ACEs
 * deeper down as well. Walking the full tree instead would mean reading ACLs for
 * every file under the npm prefix - measured at ~67k entries on a machine with
 * the CLIs installed - which cannot finish inside any sane timeout. */
export function inspectWindowsDirectoryTreeAcl(
  root: string,
  machinePaths: WindowsMachinePaths,
): unknown {
  const powershell = path.win32.join(
    machinePaths.system32,
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  )
  const script = buildWindowsDirectoryTreeAclScript()
  const output = execFileSync(powershell, [
    '-NoLogo',
    '-NoProfile',
    '-NonInteractive',
    '-EncodedCommand',
    Buffer.from(script, 'utf16le').toString('base64'),
  ], {
    encoding: 'utf8',
    env: {
      SystemRoot: machinePaths.systemRoot,
      WINDIR: machinePaths.systemRoot,
      PATH: machinePaths.system32,
      PSModulePath: path.win32.join(
        machinePaths.system32,
        'WindowsPowerShell',
        'v1.0',
        'Modules',
      ),
      XINGMANG_TRUST_ROOT: root,
    },
    windowsHide: true,
    timeout: windowsDirectoryTreeAclTimeoutMs,
    maxBuffer: 1024 * 1024,
    stdio: ['ignore', 'pipe', 'ignore'],
  })
  return JSON.parse(output.trim()) as unknown
}

interface ProgramFilesAclTarget {
  realCandidate: string
  realRoot: string
  key: string
}

function programFilesAclTarget(
  candidate: string,
  root: string,
  realpath: (candidate: string) => string,
): ProgramFilesAclTarget | null {
  let realCandidate: string
  let realRoot: string
  try {
    realCandidate = realpath(candidate)
    realRoot = realpath(root)
  } catch {
    return null
  }
  if (!pathWithinWindowsRoot(realCandidate, realRoot)) return null
  const key = `${path.win32.normalize(realRoot).toLowerCase()}\0${path.win32.normalize(realCandidate).toLowerCase()}`
  return { realCandidate, realRoot, key }
}

function trustedProgramFilesPath(
  candidate: string,
  root: string,
  machinePaths: WindowsMachinePaths,
  options: WindowsMachinePathTrustOptions,
): boolean {
  const target = programFilesAclTarget(candidate, root, options.realpath ?? fs.realpathSync.native)
  if (!target) return false
  // An injected probe is a test seam; it bypasses the process-wide cache
  // unless the test hands in its own.
  const cache = options.aclCache ?? (options.inspectProgramFilesAcl ? null : programFilesAclCache)
  const cached = cache?.read(target.key, Date.now()) ?? null
  if (cached !== null) return cached
  let trusted = false
  try {
    const snapshot = (options.inspectProgramFilesAcl ?? inspectProgramFilesAcl)(
      target.realCandidate,
      target.realRoot,
      machinePaths,
    )
    trusted = validateWindowsMachineAclSnapshot(snapshot)
  } catch {
    trusted = false
  }
  cache?.write(target.key, trusted, Date.now())
  return trusted
}

function programFilesRootFor(candidate: string, machinePaths: WindowsMachinePaths): string | null {
  if (pathWithinWindowsRoot(candidate, machinePaths.system32)) return null
  if (pathWithinWindowsRoot(candidate, machinePaths.programFiles)) return machinePaths.programFiles
  if (machinePaths.programFilesX86 && pathWithinWindowsRoot(candidate, machinePaths.programFilesX86)) {
    return machinePaths.programFilesX86
  }
  return null
}

const primesInFlight = new Map<string, Promise<void>>()

/**
 * Fills the Program Files verdict cache off the main thread, so the next
 * isTrustedWindowsMachinePath for the same path answers from the cache
 * instead of blocking on a synchronous PowerShell start. It never decides
 * anything itself: the verdict is the same validateWindowsMachineAclSnapshot
 * over the same probe, stored under the same key, and a failed probe is
 * cached as untrusted exactly as the synchronous path would cache it. When
 * the entry has expired again by the time the synchronous check runs, that
 * check simply probes on its own, as before. Never rejects.
 */
export async function primeTrustedWindowsMachinePath(
  candidate: string,
  machinePaths: WindowsMachinePaths,
  options: WindowsMachinePathPrimeOptions = {},
): Promise<void> {
  if (!path.win32.isAbsolute(candidate) || candidate.includes('\0')) return
  const root = programFilesRootFor(candidate, machinePaths)
  if (!root) return
  const target = programFilesAclTarget(candidate, root, options.realpath ?? fs.realpathSync.native)
  if (!target) return
  const cache = options.aclCache ?? programFilesAclCache
  if (cache.read(target.key, Date.now()) !== null) return
  const running = primesInFlight.get(target.key)
  if (running) return running
  const probe = options.inspectProgramFilesAcl ?? inspectProgramFilesAclAsync
  const priming = (async () => {
    let trusted = false
    try {
      trusted = validateWindowsMachineAclSnapshot(await probe(target.realCandidate, target.realRoot, machinePaths))
    } catch {
      trusted = false
    }
    cache.write(target.key, trusted, Date.now())
  })().finally(() => primesInFlight.delete(target.key))
  primesInFlight.set(target.key, priming)
  return priming
}

export function isTrustedWindowsMachinePath(
  candidate: string,
  machinePaths: WindowsMachinePaths = resolveWindowsMachinePaths(),
  options: WindowsMachinePathTrustOptions = {},
): boolean {
  if (!path.win32.isAbsolute(candidate) || candidate.includes('\0')) return false
  const realpath = options.realpath ?? fs.realpathSync.native
  if (pathWithinWindowsRoot(candidate, machinePaths.system32)) {
    try {
      return pathWithinWindowsRoot(realpath(candidate), realpath(machinePaths.system32))
    } catch {
      return false
    }
  }
  if (pathWithinWindowsRoot(candidate, machinePaths.programFiles)) {
    return trustedProgramFilesPath(candidate, machinePaths.programFiles, machinePaths, options)
  }
  if (machinePaths.programFilesX86 && pathWithinWindowsRoot(candidate, machinePaths.programFilesX86)) {
    return trustedProgramFilesPath(candidate, machinePaths.programFilesX86, machinePaths, options)
  }
  // ProgramData is writable by non-administrators in many installations.
  // App-owned paths become trusted only after their ACL has been hardened and
  // registered by trusted-temp.ts; a string prefix is never sufficient.
  return false
}
