import path from 'node:path'
import { readBoundedFilePrefix } from '../bounded-file'
import { runCommand, trustedCommandEnvironment } from '../command-runner'
import { deepSeekDesktopWindowsProductCode, isDeepSeekDesktopPublisher } from '../external-client-runtime'
import { isRecord } from '../input-guards'
import { buildPowerShellJsonOutputStatements, powerShellUtf8OutputStatement } from '../powershell-constrained-language'
import { buildPowerShellPinnedModuleImportStatement } from '../powershell-module-imports'
import { createUnchangedFileCheck } from '../safe-local-data'
import { encodeWindowsPowerShellCommand, resolveWindowsPowerShellExecutable, type WindowsCliExecutionMode } from '../windows-elevation'
import { resolveWindowsMachinePaths } from '../windows-machine-paths'
import { parseWindowsExecutableMachine } from '../windows-processor'

export interface DeepSeekWindowsOptions {
  windowsExecutionMode: WindowsCliExecutionMode
  signal: AbortSignal
  version?: string
  assertCurrent(): void
  beforeChange(): Promise<void>
  runCommand?: typeof runCommand
  resolvePowerShellExecutable?: () => string
  resolveMachinePaths?: typeof resolveWindowsMachinePaths
  createFileCheck?: typeof createUnchangedFileCheck
  readPrefix?: typeof readBoundedFilePrefix
  env?: NodeJS.ProcessEnv
}

const product = 'DeepSeek Harness'
const verificationFailed = '无法确认 DeepSeek 桌面版的程序或数字签名，请重新检测。'
const registrationFailed = 'DeepSeek 桌面版安装记录不完整或安装位置已变化，请重新检测。'

function assertReady(options: DeepSeekWindowsOptions): void {
  options.signal.throwIfAborted()
  options.assertCurrent()
}

function validateProgramPath(file: string, uninstall: boolean): void {
  if (!/^[a-z]:\\/i.test(file) || /[<>:"|?*/\x00-\x1f]/.test(file.slice(2))
    || file.slice(3).split('\\').some(part => !part || /[. ]$/.test(part))
    || path.win32.extname(file).toLowerCase() !== '.exe'
    || (uninstall && (path.win32.dirname(file).length <= 3 || path.win32.basename(file).toLowerCase() !== 'deepseek harness.exe'))) {
    throw new Error('无法确认 DeepSeek 桌面版的程序位置，请重新检测。')
  }
}

// The application, installer and uninstaller have the same signer and ProductName.
// NSIS reads firstheader at 512-byte boundaries. Only FH_FLAGS_UNINSTALL identifies
// an uninstaller, so renaming one signed binary to another must never suffice.
function matchesNsisRole(bytes: Buffer, size: number, uninstall: boolean): boolean {
  if (!parseWindowsExecutableMachine(bytes)) return false
  for (let offset = 512; offset + 28 <= bytes.length; offset += 512) {
    const flags = bytes.readUInt32LE(offset)
    if (flags > 15 || bytes.readUInt32LE(offset + 4) !== 0xdeadbeef
      || bytes.toString('latin1', offset + 8, offset + 20) !== 'NullsoftInst') continue
    const length = bytes.readUInt32LE(offset + 24)
    return length > 28 && offset + length <= size && Boolean(flags & 1) === uninstall
  }
  return false
}

function windowsCommandOptions(options: DeepSeekWindowsOptions) {
  // DSH_HOME is a protection input for the official uninstaller. Never forward
  // API keys, alternate module paths or the manager's own runtime switches.
  const env = options.env ?? process.env
  const allowed: NodeJS.ProcessEnv = {}
  for (const name of [
    'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'HOMEDRIVE', 'HOMEPATH', 'TEMP', 'TMP', 'DSH_HOME',
    'USERNAME', 'USERDOMAIN', 'OS', 'PROCESSOR_ARCHITECTURE', 'NUMBER_OF_PROCESSORS',
  ]) {
    if (env[name] !== undefined) allowed[name] = env[name]
  }
  const roots = (options.resolveMachinePaths ?? resolveWindowsMachinePaths)()
  return { env: trustedCommandEnvironment(allowed, roots), cwd: roots.system32, windowsHide: true }
}

function registryStatements(): string[] {
  return [
    '$ErrorActionPreference = "Stop"',
    '$ProgressPreference = "SilentlyContinue"',
    '$installation = "HKCU:\\Software\\' + deepSeekDesktopWindowsProductCode + '"',
    '$removal = "HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\' + deepSeekDesktopWindowsProductCode + '"',
  ]
}

export function buildDeepSeekDesktopSignatureScript(uninstall: boolean): string {
  // The installer itself can consume an old uninstall command during a
  // relocation. A new installation must have neither registration, while
  // removal requires both current-user records to name this exact directory.
  return [
    powerShellUtf8OutputStatement,
    ...registryStatements(),
    buildPowerShellPinnedModuleImportStatement(['Microsoft.PowerShell.Utility', 'Microsoft.PowerShell.Security', 'Microsoft.PowerShell.Management']),
    '$target = $env:XINGMANG_DEEPSEEK_TARGET',
    '$file = Get-Item -LiteralPath $target -Force',
    '$signature = Get-AuthenticodeSignature -LiteralPath $target',
    ...(uninstall ? [
      '$location = (Get-ItemProperty -LiteralPath $installation -Name InstallLocation).InstallLocation',
      '$entry = Get-ItemProperty -LiteralPath $removal -Name InstallLocation,DisplayName',
      '$registration = ($entry.DisplayName -ceq "DeepSeek Harness" -and',
      '  $location -is [string] -and $entry.InstallLocation -is [string] -and',
      '  $location.TrimEnd("\\") -ieq $file.DirectoryName -and $entry.InstallLocation.TrimEnd("\\") -ieq $file.DirectoryName)',
    ] : [
      '$registration = !(Test-Path -LiteralPath $installation) -and !(Test-Path -LiteralPath $removal)',
    ]),
    ...buildPowerShellJsonOutputStatements([
      '@{',
      '  status = [string]$signature.Status',
      '  subject = [string]$signature.SignerCertificate.Subject',
      '  product = [string]$file.VersionInfo.ProductName',
      '  version = [string]$file.VersionInfo.FileVersion',
      '  samePath = ($signature.Path -ieq $target -and $file.FullName -ieq $target)',
      '  registration = $registration',
      '} | ConvertTo-Json -Compress',
    ].join('\n')),
  ].join('\n')
}

export function buildDeepSeekDesktopRemovalProbe(): string {
  // NSIS returns from the launched process before its temporary copy finishes.
  // Do not use _?= here: the original uninstaller must be able to remove itself.
  return [
    ...registryStatements(),
    buildPowerShellPinnedModuleImportStatement(['Microsoft.PowerShell.Utility', 'Microsoft.PowerShell.Management']),
    'for ($i = 0; $i -lt 480; $i++) {',
    '  if (!(Test-Path -LiteralPath $env:XINGMANG_DEEPSEEK_TARGET) -and !(Test-Path -LiteralPath $env:XINGMANG_DEEPSEEK_APP) -and !(Test-Path -LiteralPath $installation) -and !(Test-Path -LiteralPath $removal)) {',
    '    "removed"',
    '    exit 0',
    '  }',
    '  Start-Sleep -Milliseconds 250',
    '}',
    'exit 1',
  ].join('\n')
}

async function checkWithWindows(
  options: DeepSeekWindowsOptions, target: string, script: string, waitForApp?: string,
): Promise<string> {
  const executable = (options.resolvePowerShellExecutable ?? resolveWindowsPowerShellExecutable)()
  const system = windowsCommandOptions(options)
  const result = await (options.runCommand ?? runCommand)({
    executable,
    argv: ['-NoLogo', '-NoProfile', '-NonInteractive', '-InputFormat', 'None', '-EncodedCommand', encodeWindowsPowerShellCommand(script)],
  }, {
    ...system,
    env: {
      ...system.env, XINGMANG_DEEPSEEK_TARGET: target,
      ...(waitForApp ? { XINGMANG_DEEPSEEK_APP: waitForApp } : {}),
    },
    trustedOnly: true, maxOutputBytes: 32 * 1024, sensitiveValues: [target],
    ...(waitForApp ? { timeoutMs: 150_000, timeoutExcludesSleep: true } : { timeoutMs: 45_000, signal: options.signal }),
  })
  if (result.exitCode !== 0 || result.stderr.trim()) throw new Error(verificationFailed)
  return result.stdout.replace(/^\uFEFF/, '').trim()
}

async function changeDeepSeekWindows(file: string, uninstall: boolean, options: DeepSeekWindowsOptions): Promise<void> {
  assertReady(options)
  if (options.windowsExecutionMode !== 'same-user') {
    throw new Error('请以普通方式重新打开星芒，再安装或卸载 DeepSeek 桌面版。')
  }
  validateProgramPath(file, uninstall)
  const target = uninstall ? path.win32.join(path.win32.dirname(file), 'Uninstall DeepSeek Harness.exe') : file
  const check = options.createFileCheck ?? createUnchangedFileCheck
  const unchanged = check(target, 'DeepSeek 桌面版安装或卸载程序')
  const sameApp = uninstall ? check(file, 'DeepSeek 桌面版') : undefined
  function assertUnchanged(): void {
    try {
      if (unchanged() && (!sameApp || sameApp())) return
    } catch { /* Missing, changed and redirected files all fail closed. */ }
    throw new Error('DeepSeek 桌面版的程序不存在或已变化，请重新检测。')
  }

  assertUnchanged()
  let registration: boolean
  let version: unknown
  try {
    const { bytes, size } = await (options.readPrefix ?? readBoundedFilePrefix)(target, 2 * 1024 * 1024, 'DeepSeek 桌面版程序')
    if (!matchesNsisRole(bytes, size, uninstall)) throw new Error(verificationFailed)
    assertReady(options)
    const result: unknown = JSON.parse(await checkWithWindows(options, target, buildDeepSeekDesktopSignatureScript(uninstall)))
    if (!isRecord(result) || result.status !== 'Valid' || result.product !== product || result.samePath !== true
      || typeof result.subject !== 'string' || !isDeepSeekDesktopPublisher(result.subject)) throw new Error(verificationFailed)
    registration = result.registration === true
    version = result.version
  } catch {
    assertReady(options)
    throw new Error(verificationFailed)
  }
  assertReady(options)
  if (!registration) throw new Error(registrationFailed)
  if (options.version !== undefined && version !== options.version) {
    throw new Error('DeepSeek 桌面版的程序版本与预期不符，请重新检测。')
  }
  assertUnchanged()
  const commandOptions = windowsCommandOptions(options)
  await options.beforeChange()
  assertUnchanged()
  assertReady(options)

  // /KEEP_APP_DATA keeps the desktop settings as well as Harness conversations.
  // --updated would bypass DeepSeek's normal path and ownership safeguards.
  const argv = uninstall ? ['/S', '/currentuser', '/KEEP_APP_DATA'] : ['/S', '/currentuser']
  try {
    const result = await (options.runCommand ?? runCommand)({ executable: target, argv }, {
      ...commandOptions, timeoutMs: 10 * 60_000, timeoutExcludesSleep: true, maxOutputBytes: 64 * 1024,
      sensitiveValues: [target],
    })
    if (result.exitCode !== 0) throw new Error(verificationFailed)
    if (uninstall && await checkWithWindows(options, target, buildDeepSeekDesktopRemovalProbe(), file) !== 'removed') {
      throw new Error(registrationFailed)
    }
  } catch {
    throw new Error(uninstall
      ? 'DeepSeek 桌面版卸载未完成，请确认已完全退出后重新检测。'
      : 'DeepSeek 桌面版安装未完成，请重新检测。')
  }
}

export function installDeepSeekWindows(file: string, options: DeepSeekWindowsOptions): Promise<void> {
  return changeDeepSeekWindows(file, false, options)
}

export function uninstallDeepSeekWindows(executable: string, options: DeepSeekWindowsOptions): Promise<void> {
  return changeDeepSeekWindows(executable, true, options)
}
