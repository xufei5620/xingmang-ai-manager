import fs from 'node:fs'
import path from 'node:path'
import { trustedCommandEnvironment, windowsSystemExecutable } from './command-runner'
import { environmentOverrideNames } from './diagnostics'
import {
  buildPowerShellConstrainedLanguageBranch,
  buildPowerShellEnvironmentBroadcastStatements,
  powerShellMachineEnvironmentKey,
  powerShellReadEnvironmentValueFunction,
  powerShellUserEnvironmentKey,
} from './powershell-constrained-language'
import { buildPowerShellModuleImportStatement } from './powershell-module-imports'
import { GENERATED_PROJECT_INSTRUCTION_FILENAME, hasUntouchedHomeProjectInstructions } from './project-instructions'
import { assertNoReparseComponents, assertSafeDataFile } from './safe-local-data'
import { runPowerShell, type PowerShellRunner } from './stale-proxy-environment'

/**
 * 检查页里「点这里就好」的按钮（新手引导梳理 2026-09-25 第 2 条）。以前这几项
 * 只有一句「删掉它」或一颗把人带回首页的「去处理」，首页上并没有能处理它们的地方。
 */

export type DiagnosticFixKind = 'set-aside-codex-dotenv' | 'clear-user-overrides' | 'set-aside-home-agents-md'

export function isDiagnosticFixKind(value: unknown): value is DiagnosticFixKind {
  return value === 'set-aside-codex-dotenv' || value === 'clear-user-overrides' || value === 'set-aside-home-agents-md'
}

export interface DiagnosticFixResult {
  kind: DiagnosticFixKind
  /** 这次真的处理掉的项数：挪开的文件（0 或 1），或删掉的设置个数。 */
  fixed: number
  /** 还剩下要管理员才能改的（整台电脑那一份），这次没动。只有清设置时会有。 */
  machineRemaining: boolean
}

/** 改名挪开的那一下：原来在哪、现在叫什么。只留在主进程里，拿来撤销。 */
export interface SetAsideMove {
  source: string
  target: string
}

/**
 * 撤销“挪开”：把改过名的那份改回原名。原来的位置已经又有一份了就不动，免得盖掉客户后来写的。
 * I8 的检查跟挪开时一样。
 */
export function restoreSetAsideFile({ source, target }: SetAsideMove): void {
  const label = '停用的设置'
  if (path.dirname(source) !== path.dirname(target)) throw new Error('这份停用的设置不在原来的文件夹')
  if (!assertSafeDataFile(target, label)) throw new Error('停用的那份文件已不存在，无法撤销')
  assertNoReparseComponents(path.dirname(source), label)
  if (fs.existsSync(source)) throw new Error('原来的位置已有新的文件，未撤销')
  fs.renameSync(target, source)
}

function timestamp(now: Date): string {
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
}

/**
 * 把 Codex 文件夹里那份 `.env` 改个名留在原处，不删：里面可能是用户自己写的密钥，
 * 想用回来把名字改回去就行。改名前按 I8 过一遍：文件夹路径上不许有联接，文件本身
 * 必须是单链接普通文件，免得被人放个链接把改名引到别处。
 */
export function setAsideCodexDotenv(codexHome: string, now: Date = new Date(), onMoved?: (move: SetAsideMove) => void): DiagnosticFixResult {
  const source = path.join(codexHome, '.env')
  const label = 'Codex 文件夹中的额外设置'
  if (!assertSafeDataFile(source, label)) return { kind: 'set-aside-codex-dotenv', fixed: 0, machineRemaining: false }
  const base = `.env.xingmang-${timestamp(now)}.bak`
  let target = path.join(codexHome, base)
  for (let attempt = 2; fs.existsSync(target); attempt++) {
    if (attempt > 20) throw new Error('该额外设置未能移开：同名旧文件过多，请删除 Codex 文件夹中的部分旧备份后重试')
    target = path.join(codexHome, `${base}.${attempt}`)
  }
  assertNoReparseComponents(path.dirname(target), label)
  fs.renameSync(source, target)
  onMoved?.({ source, target })
  return { kind: 'set-aside-codex-dotenv', fixed: 1, machineRemaining: false }
}

/**
 * 「停用此说明」（已知36）：个人文件夹里星芒早先放的那份 AGENTS.md 改个名留在原处，
 * 不删，想用回来把名字改回去就行。点下去那一刻再认一遍内容：检查之后客户改过的就算
 * 他的了，不挪，答「已经不在了」（星芒放的那份确实不在了）。改名前的 I8 检查同上。
 */
export function setAsideHomeProjectInstructions(home: string, now: Date = new Date(), onMoved?: (move: SetAsideMove) => void): DiagnosticFixResult {
  const source = path.join(home, GENERATED_PROJECT_INSTRUCTION_FILENAME)
  const label = '个人文件夹里的项目说明'
  if (!hasUntouchedHomeProjectInstructions(home) || !assertSafeDataFile(source, label)) {
    return { kind: 'set-aside-home-agents-md', fixed: 0, machineRemaining: false }
  }
  const base = `${GENERATED_PROJECT_INSTRUCTION_FILENAME}.xingmang-${timestamp(now)}.bak`
  let target = path.join(home, base)
  // 不设上限也一定停得下：每一轮换一个没用过的名字，文件夹里的文件总是有限的。
  for (let attempt = 2; fs.existsSync(target); attempt++) target = path.join(home, `${base}.${attempt}`)
  assertNoReparseComponents(path.dirname(target), label)
  fs.renameSync(source, target)
  onMoved?.({ source, target })
  return { kind: 'set-aside-home-agents-md', fixed: 1, machineRemaining: false }
}

// 「删除这些设置」那一步（删、出错后再查一遍）给的时间。删完要通知所有顶层窗口「设置变了」：每个窗口最多等一秒，
// 有程序卡着时这一下就要好几秒（同 stale-proxy-environment.ts 清旧代理那一步的 20 秒）。以前用缺省的 8 秒，
// 而且删一项通知一次，项多就拖过时限被掐、报「操作失败」，其实已经删掉了（同 #2277）。客户自己点的、等着转圈，多给几秒没有代价。
export const clearProviderOverridesTimeoutMs = 20_000

// 开着应用控制策略的电脑上 PowerShell 跑在受限语言模式里，下面这条的 [Environment]::...
// 和设 UTF-8 输出那句都被拒，第二句就整条结束，检查页「删掉这几项」次次失败（2026-11-10
// Windows CI 锁定实测）。受限模式下改走注册表命令。
export const clearProviderOverridesConstrainedModules = ['Microsoft.PowerShell.Management'] as const

/** 出错后再查一遍那条脚本在受限模式下用到的模块（读注册表）。 */
export const findProviderOverridesConstrainedModules = ['Microsoft.PowerShell.Management'] as const

const powerShellMachineEnvironmentSubKey = 'SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment'

// What [Environment]::GetEnvironmentVariable(name, 'User' | 'Machine') counts
// as set: a string value (REG_SZ, or REG_EXPAND_SZ). Asked through the value's
// kind, so the value itself, which may be a key (I3), is never read, not even
// into this process. Registry value names are case-insensitive, and so is -contains.
const testStringValueFunction: readonly string[] = [
  'function Test-XingmangStringValue($key, [string]$name) {',
  '  if ($null -eq $key -or -not ($key.GetValueNames() -contains $name)) { return $false }',
  '  $kind = $key.GetValueKind($name)',
  '  return ($kind -eq [Microsoft.Win32.RegistryValueKind]::String -or $kind -eq [Microsoft.Win32.RegistryValueKind]::ExpandString)',
  '}',
]

function buildClearProviderOverridesConstrainedStatements(allowed: string): string[] {
  return [
    buildPowerShellModuleImportStatement(clearProviderOverridesConstrainedModules),
    ...powerShellReadEnvironmentValueFunction,
    `$allowed = @(${allowed})`,
    '$cleared = @()',
    '$machine = @()',
    'foreach ($name in ($env:XINGMANG_CLEAR_OVERRIDES -split ";")) {',
    '  if (-not ($allowed -contains $name)) { continue }',
    `  if ($null -ne (Read-XingmangEnvironmentValue '${powerShellUserEnvironmentKey}' $name)) {`,
    `    Remove-ItemProperty -LiteralPath '${powerShellUserEnvironmentKey}' -Name $name`,
    '    $cleared += $name',
    '  }',
    `  if ($null -ne (Read-XingmangEnvironmentValue '${powerShellMachineEnvironmentKey}' $name)) { $machine += $name }`,
    '}',
    'if ($cleared.Count -gt 0) {',
    ...buildPowerShellEnvironmentBroadcastStatements().map((line) => `  ${line}`),
    '}',
    '"cleared:" + ($cleared -join ";")',
    '"machine:" + ($machine -join ";")',
  ]
}

/**
 * 删掉当前 Windows 账号下 `$env:XINGMANG_CLEAR_OVERRIDES` 列出的几个设置。名字经
 * 环境变量传入、不拼进脚本；脚本里再对照固定名单过一遍，名单外的一律不碰。只删
 * 「当前账号」那一份，整台电脑那一份要管理员，只报告它还在，不提权。
 * 值一律不读出来：ANTHROPIC_AUTH_TOKEN 这类的值本身就是一把 Key（I3、I13）。普通模式只问值的类型，
 * 连本进程里都不读值；受限模式那段在 PowerShell 里读到值只看它在不在，同样不输出。
 * 直接删注册表里的值，删完只通知系统一次（同清旧代理、PATH、Antigravity 那几条脚本），之后新开的命令行
 * 窗口就看不到它了；以前每删一项就调一次 SetEnvironmentVariable，每次都要挨个等所有窗口回话。
 * 受限模式下删完由 setx 广播同一个消息。
 */
export function buildClearProviderOverridesScript(): string {
  const allowed = environmentOverrideNames.map((name) => `"${name}"`).join(',')
  return [
    '$ErrorActionPreference = "Stop"',
    ...buildPowerShellConstrainedLanguageBranch(buildClearProviderOverridesConstrainedStatements(allowed)),
    '$OutputEncoding = [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
    ...testStringValueFunction,
    `$allowed = @(${allowed})`,
    '$cleared = @()',
    '$machine = @()',
    '$key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey("Environment", $true)',
    `$machineKey = [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey("${powerShellMachineEnvironmentSubKey}")`,
    'try {',
    '  foreach ($name in ($env:XINGMANG_CLEAR_OVERRIDES -split ";")) {',
    '    if (-not ($allowed -contains $name)) { continue }',
    '    if (Test-XingmangStringValue $key $name) {',
    '      $key.DeleteValue($name, $false)',
    '      $cleared += $name',
    '    }',
    '    if (Test-XingmangStringValue $machineKey $name) { $machine += $name }',
    '  }',
    '} finally {',
    '  if ($null -ne $key) { $key.Close() }',
    '  if ($null -ne $machineKey) { $machineKey.Close() }',
    '}',
    // Only for its WM_SETTINGCHANGE broadcast, as in the proxy and PATH
    // scripts: the value does not exist, so nothing is removed.
    'if ($cleared.Count -gt 0) { [Environment]::SetEnvironmentVariable("XINGMANG_ENVIRONMENT_REFRESH", $null, "User") }',
    '"cleared:" + ($cleared -join ";")',
    '"machine:" + ($machine -join ";")',
  ].join('\n')
}

function overrideNamesAfter(line: string, prefix: string): string[] {
  return line.slice(prefix.length).split(';')
    .map((entry) => entry.trim().toUpperCase())
    .filter((entry) => environmentOverrideNames.includes(entry))
}

export function parseClearProviderOverridesOutput(stdout: string): { cleared: string[]; machine: string[] } {
  const lines = stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
  const cleared = lines.find((line) => line.startsWith('cleared:'))
  const machine = lines.find((line) => line.startsWith('machine:'))
  if (cleared === undefined || machine === undefined) throw new Error('无法确认这几项设置是否已删除')
  return { cleared: overrideNamesAfter(cleared, 'cleared:'), machine: overrideNamesAfter(machine, 'machine:') }
}

function buildFindProviderOverridesConstrainedStatements(allowed: string): string[] {
  return [
    buildPowerShellModuleImportStatement(findProviderOverridesConstrainedModules),
    ...powerShellReadEnvironmentValueFunction,
    `$allowed = @(${allowed})`,
    '$user = @()',
    '$machine = @()',
    'foreach ($name in ($env:XINGMANG_FIND_OVERRIDES -split ";")) {',
    '  if (-not ($allowed -contains $name)) { continue }',
    `  if ($null -ne (Read-XingmangEnvironmentValue '${powerShellUserEnvironmentKey}' $name)) { $user += $name }`,
    `  if ($null -ne (Read-XingmangEnvironmentValue '${powerShellMachineEnvironmentKey}' $name)) { $machine += $name }`,
    '}',
    '"user:" + ($user -join ";")',
    '"machine:" + ($machine -join ";")',
  ]
}

/**
 * 删的那一步出错（含超时被掐）后再查一遍：`$env:XINGMANG_FIND_OVERRIDES` 列出的名字里，当前账号和整台电脑
 * 各还设着哪几个。只答名字，不读值、不改任何东西；「设着」的认法和删的那条脚本一样（字符串类的值才算）。
 */
export function buildFindProviderOverridesScript(): string {
  const allowed = environmentOverrideNames.map((name) => `"${name}"`).join(',')
  return [
    '$ErrorActionPreference = "Stop"',
    ...buildPowerShellConstrainedLanguageBranch(buildFindProviderOverridesConstrainedStatements(allowed)),
    '$OutputEncoding = [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
    ...testStringValueFunction,
    `$allowed = @(${allowed})`,
    '$user = @()',
    '$machine = @()',
    '$key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey("Environment")',
    `$machineKey = [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey("${powerShellMachineEnvironmentSubKey}")`,
    'try {',
    '  foreach ($name in ($env:XINGMANG_FIND_OVERRIDES -split ";")) {',
    '    if (-not ($allowed -contains $name)) { continue }',
    '    if (Test-XingmangStringValue $key $name) { $user += $name }',
    '    if (Test-XingmangStringValue $machineKey $name) { $machine += $name }',
    '  }',
    '} finally {',
    '  if ($null -ne $key) { $key.Close() }',
    '  if ($null -ne $machineKey) { $machineKey.Close() }',
    '}',
    '"user:" + ($user -join ";")',
    '"machine:" + ($machine -join ";")',
  ].join('\n')
}

export function parseFindProviderOverridesOutput(stdout: string): { user: string[]; machine: string[] } {
  const lines = stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
  const user = lines.find((line) => line.startsWith('user:'))
  const machine = lines.find((line) => line.startsWith('machine:'))
  if (user === undefined || machine === undefined) throw new Error('无法确认这几项设置是否还在')
  return { user: overrideNamesAfter(user, 'user:'), machine: overrideNamesAfter(machine, 'machine:') }
}

export interface ClearProviderOverridesOptions {
  /** 这次要删的名字，由调用方在点下去那一刻按当前环境重新算（clearableEnvironmentOverrides）。 */
  names: readonly string[]
  platform?: NodeJS.Platform
  run?: PowerShellRunner
  /** 删掉之后同步改本进程的环境，下次打开工具、跑检查就不再看到它；缺省 = process.env。 */
  processEnv?: NodeJS.ProcessEnv
}

export async function clearUserProviderOverrides(options: ClearProviderOverridesOptions): Promise<DiagnosticFixResult> {
  if ((options.platform ?? process.platform) !== 'win32') throw new Error('仅 Windows 支持在此删除这几项设置')
  const targets = options.names.filter((name) => environmentOverrideNames.includes(name))
  if (!targets.length) return { kind: 'clear-user-overrides', fixed: 0, machineRemaining: false }
  const run = options.run ?? runPowerShell
  let result: { cleared: string[]; machine: string[] }
  let failed = false
  let failure: unknown
  try {
    result = parseClearProviderOverridesOutput(await run(buildClearProviderOverridesScript(), {
      ...trustedCommandEnvironment(),
      XINGMANG_CLEAR_OVERRIDES: targets.join(';'),
      // 只有受限模式那一段用它（I14：System32 里那一份的绝对路径）。
      XINGMANG_SETX_EXE: windowsSystemExecutable('setx.exe'),
    }, clearProviderOverridesTimeoutMs))
  } catch (error) {
    // 删设置在前、通知窗口在后：通知那一下拖过时限被掐掉时，设置其实已经删了。再查一遍哪些还在（只查在不在，
    // 不读值），当前账号下已经没有的照常算删掉（本进程的环境也跟着改）；还在的才算没删掉，报原来那个错。
    // 再查也查不出来的同样报原来那个错。名字是点下去那一刻按本进程环境算的，分不清当初是不是只有整台电脑那份：
    // 那样的也算进删掉的，它在整台电脑那份里还在，下面照旧不动本进程里的它，界面也照旧提示要管理员。
    failed = true
    failure = error
    const after = await run(buildFindProviderOverridesScript(), {
      ...trustedCommandEnvironment(),
      XINGMANG_FIND_OVERRIDES: targets.join(';'),
    }, clearProviderOverridesTimeoutMs).then(parseFindProviderOverridesOutput).catch(() => null)
    if (!after) throw error
    result = { cleared: targets.filter((name) => !after.user.includes(name)), machine: after.machine }
  }
  const processEnv = options.processEnv ?? process.env
  // 整台电脑那一份还在的，本进程里的值多半就是它，留着；只删只有当前账号那份的。
  for (const name of result.cleared.filter((entry) => !result.machine.includes(entry))) {
    for (const key of Object.keys(processEnv)) {
      if (key.toUpperCase() === name) delete processEnv[key]
    }
  }
  if (failed && result.cleared.length < targets.length) throw failure
  return { kind: 'clear-user-overrides', fixed: result.cleared.length, machineRemaining: result.machine.length > 0 }
}
