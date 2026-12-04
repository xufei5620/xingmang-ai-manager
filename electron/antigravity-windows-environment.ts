import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import {
  antigravityGatewayVariableNames,
  assertCompleteAntigravityEnvironment,
  type AntigravityEnvironmentClearOutcome,
  type AntigravityEnvironmentValues,
  type AntigravityEnvironmentWriteOutcome,
  type AntigravityGatewayEnvironment,
  type AntigravityGatewayVariableName,
} from './antigravity-gateway'
import { trustedCommandEnvironment, windowsSystemExecutable } from './command-runner'
import {
  buildPowerShellConstrainedLanguageBranch,
  buildPowerShellEnvironmentBroadcastStatements,
  buildPowerShellJsonOutputStatements,
  powerShellReadEnvironmentValueFunction,
  powerShellUserEnvironmentKey,
} from './powershell-constrained-language'
import { buildPowerShellModuleImportStatement } from './powershell-module-imports'
import { resolveWindowsPowerShellExecutable } from './windows-elevation'

const execFileAsync = promisify(execFile)

// Antigravity 的网关设置在 Windows 上写进当前用户的环境变量（HKCU\Environment）：yoyo 11-23 选的。
// 这样客户自己开的终端里敲 agy，和从开始菜单、桌面快捷方式打开的 Antigravity 桌面端都带着它
// （写完通知系统，资源管理器换上新环境，之后它开的程序都看得到）。只写当前用户那一份，不提权。
//
// 本进程的环境不跟着改，这只管这一次运行：客户下次从开始菜单、桌面图标打开的星芒，和别的程序一样从资源管理器
// 继承到这四个变量，之后它起的子进程（npm、别的命令行工具）也都带着。这把密钥本来就是写给客户自己开的每个程序用的，
// 星芒带着它不比别的程序多知道什么。所以星芒打开 Antigravity 时不靠自己的环境（可能是旧的，或者还没有），
// 由打开的那一步把这次写下的设置另外交给它（antigravity-service.ts 的 withAntigravityEnvironment，同名的整组换掉）。

/** timeoutMs 缺省 = antigravityEnvironmentPowerShellTimeoutMs（写、撤、读那一档）。 */
export type PowerShellRunner = (script: string, env: NodeJS.ProcessEnv, timeoutMs?: number) => Promise<string>

// 写完要等 setx / SetEnvironmentVariable 通知完所有顶层窗口，有窗口卡着时会多等几秒。
// 通知是挨个窗口发的，每个窗口最多等一秒（.NET 的 SetEnvironmentVariable 不跳过卡住的窗口），电脑上不回话的窗口多时
// 这 20 秒先到，脚本被掐断报错，可值其实已经写进去了（12-04 yoyo 真机：装好 Antigravity 弹红框、卡上却已是「当前账号」，
// 同 #2277）。所以写、撤报错时再读一遍，以读到的为准，没发完的那声通知另补（announceWindowsAntigravityEnvironment）。
export const antigravityEnvironmentPowerShellTimeoutMs = 20_000

// 补发的那声通知：不挡客户点的那一步，在后面慢慢发。一个窗口最多一秒，两分钟够挨个问完一屏卡着的程序。
export const antigravityEnvironmentAnnounceTimeoutMs = 120_000

// 写、撤、读这几步起不来、被掐断、读完也对不上时上屏的话（同 parse* 里认不出回答时那几句）。PowerShell 的原话
// 是整条命令行加系统语言的 stderr，不上屏，挂在 cause 上进日志。
const writeUnconfirmedMessage = '无法确认 Antigravity 的连接设置是否已写入，请重试'
const clearUnconfirmedMessage = '无法确认 Antigravity 的连接设置是否已撤除，请重试'
const readFailedMessage = '无法读取 Antigravity 的设置'

// 受限语言模式那一段读、写、通知系统都要 Microsoft.PowerShell.Management；读的那条还要 Utility 出 JSON
// （buildPowerShellModuleImportStatement 总会带上 Utility）。普通模式下读的那条同样先导入，理由同 stale-proxy-environment.ts。
export const antigravityEnvironmentConstrainedModules = ['Microsoft.PowerShell.Management'] as const
const readFullLanguageModules = ['Microsoft.PowerShell.Utility'] as const

/** 值经子进程的环境变量交给脚本，一个字也不拼进脚本（I1）。 */
export function antigravityEnvironmentValueVariable(name: AntigravityGatewayVariableName): string {
  return `XINGMANG_SET_${name}`
}

const powerShellNameList = antigravityGatewayVariableNames.map((name) => `'${name}'`).join(', ')
const powerShellValueList = antigravityGatewayVariableNames.map((name) => `$env:${antigravityEnvironmentValueVariable(name)}`).join(', ')

function buildWriteConstrainedStatements(): string[] {
  return [
    buildPowerShellModuleImportStatement(antigravityEnvironmentConstrainedModules),
    ...powerShellReadEnvironmentValueFunction,
    `$names = @(${powerShellNameList})`,
    `$values = @(${powerShellValueList})`,
    "foreach ($value in $values) { if (-not $value) { throw 'Missing value' } }",
    `if (-not (Test-Path -LiteralPath '${powerShellUserEnvironmentKey}')) { $null = New-Item -Path '${powerShellUserEnvironmentKey}' }`,
    '$changed = $false',
    'for ($i = 0; $i -lt $names.Count; $i++) {',
    `  if ((Read-XingmangEnvironmentValue '${powerShellUserEnvironmentKey}' $names[$i]) -ceq $values[$i]) { continue }`,
    `  $null = New-ItemProperty -LiteralPath '${powerShellUserEnvironmentKey}' -Name $names[$i] -Value $values[$i] -PropertyType String -Force`,
    '  $changed = $true',
    '}',
    'if (-not $changed) { "unchanged"; return }',
    ...buildPowerShellEnvironmentBroadcastStatements(),
    '"written"',
  ]
}

/**
 * 把 `$env:XINGMANG_SET_AGY_LLM_GATEWAY_*` 四个值写进当前用户的环境变量，一律存成 REG_SZ（里面没有 %…%，
 * 不用展开）。四个都已经是这个值时什么都不写、也不通知系统，答 unchanged；有一个不一样就写不一样的那几个，
 * 再通知一次，答 written。别的变量一个不碰：客户自己设的 AGY_LLM_GATEWAY_HEADERS、_PROXY_URL 之类照旧。
 * 开着应用控制策略的电脑上 PowerShell 跑在受限语言模式里，那里改走注册表命令和 setx，写下的结果一样
 * （Windows 冒烟两种模式各跑一遍对照）。
 */
export function buildWriteWindowsAntigravityEnvironmentScript(): string {
  return [
    '$ErrorActionPreference = "Stop"',
    ...buildPowerShellConstrainedLanguageBranch(buildWriteConstrainedStatements()),
    '$OutputEncoding = [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
    `$names = @(${powerShellNameList})`,
    `$values = @(${powerShellValueList})`,
    "foreach ($value in $values) { if (-not $value) { throw 'Missing value' } }",
    '$key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey("Environment")',
    '$changed = $false',
    'try {',
    '  for ($i = 0; $i -lt $names.Count; $i++) {',
    '    $current = $key.GetValue($names[$i])',
    '    if (($current -is [string]) -and ($current -ceq $values[$i])) { continue }',
    '    $key.SetValue($names[$i], $values[$i], [Microsoft.Win32.RegistryValueKind]::String)',
    '    $changed = $true',
    '  }',
    '} finally {',
    '  $key.Close()',
    '}',
    'if (-not $changed) { "unchanged"; return }',
    // Only for its WM_SETTINGCHANGE broadcast, as in the PATH scripts: the
    // value does not exist, so nothing is removed.
    '[Environment]::SetEnvironmentVariable("XINGMANG_ENVIRONMENT_REFRESH", $null, "User")',
    '"written"',
  ].join('\n')
}

/** 撤设置时「这个变量现在该是什么」也经子进程的环境变量交给脚本（I1），和写的那一组分开名字。 */
export function antigravityEnvironmentClearVariable(name: AntigravityGatewayVariableName): string {
  return `XINGMANG_CLEAR_${name}`
}

const powerShellExpectedList = antigravityGatewayVariableNames.map((name) => `$env:${antigravityEnvironmentClearVariable(name)}`).join(', ')

function buildClearConstrainedStatements(): string[] {
  return [
    buildPowerShellModuleImportStatement(antigravityEnvironmentConstrainedModules),
    ...powerShellReadEnvironmentValueFunction,
    `$names = @(${powerShellNameList})`,
    `$expected = @(${powerShellExpectedList})`,
    "foreach ($value in $expected) { if (-not $value) { throw 'Missing value' } }",
    '$changed = $false',
    'for ($i = 0; $i -lt $names.Count; $i++) {',
    `  if ((Read-XingmangEnvironmentValue '${powerShellUserEnvironmentKey}' $names[$i]) -cne $expected[$i]) { continue }`,
    `  Remove-ItemProperty -LiteralPath '${powerShellUserEnvironmentKey}' -Name $names[$i]`,
    '  $changed = $true',
    '}',
    'if (-not $changed) { "unchanged"; return }',
    ...buildPowerShellEnvironmentBroadcastStatements(),
    '"removed"',
  ]
}

/**
 * 客户切回官方账号时撤掉星芒写的那四个变量：只删现在的值和 `$env:XINGMANG_CLEAR_AGY_LLM_GATEWAY_*`
 * （调用方刚读到、认出是星芒写的那一份）一字不差的那几个，中间被客户改过的那一个照旧留着，别的变量一个不碰。
 * 删了就通知一次系统，资源管理器换上没有这几个变量的环境，之后它开的 Antigravity 回到谷歌登录；一个都没删答 unchanged。
 * 受限语言模式下改走注册表命令和 setx，结果一样。
 */
export function buildClearWindowsAntigravityEnvironmentScript(): string {
  return [
    '$ErrorActionPreference = "Stop"',
    ...buildPowerShellConstrainedLanguageBranch(buildClearConstrainedStatements()),
    '$OutputEncoding = [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
    `$names = @(${powerShellNameList})`,
    `$expected = @(${powerShellExpectedList})`,
    "foreach ($value in $expected) { if (-not $value) { throw 'Missing value' } }",
    '$key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey("Environment", $true)',
    'if ($null -eq $key) { "unchanged"; return }',
    '$changed = $false',
    'try {',
    '  for ($i = 0; $i -lt $names.Count; $i++) {',
    '    $current = $key.GetValue($names[$i])',
    '    if (-not (($current -is [string]) -and ($current -ceq $expected[$i]))) { continue }',
    '    $key.DeleteValue($names[$i], $false)',
    '    $changed = $true',
    '  }',
    '} finally {',
    '  $key.Close()',
    '}',
    'if (-not $changed) { "unchanged"; return }',
    // Only for its WM_SETTINGCHANGE broadcast, as in the write script.
    '[Environment]::SetEnvironmentVariable("XINGMANG_ENVIRONMENT_REFRESH", $null, "User")',
    '"removed"',
  ].join('\n')
}

function buildReadConstrainedStatements(): string[] {
  return [
    buildPowerShellModuleImportStatement(antigravityEnvironmentConstrainedModules),
    ...powerShellReadEnvironmentValueFunction,
    `$names = @(${powerShellNameList})`,
    '$found = @{}',
    'foreach ($name in $names) {',
    `  $value = Read-XingmangEnvironmentValue '${powerShellUserEnvironmentKey}' $name`,
    '  if ($null -ne $value) { $found[$name] = $value }',
    '}',
    ...buildPowerShellJsonOutputStatements('$found | ConvertTo-Json -Compress'),
  ]
}

/** 当前用户那四个变量现在是什么：只答是字符串的，没有的不出现。 */
export function buildReadWindowsAntigravityEnvironmentScript(): string {
  return [
    '$ErrorActionPreference = "Stop"',
    ...buildPowerShellConstrainedLanguageBranch(buildReadConstrainedStatements()),
    '$OutputEncoding = [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
    buildPowerShellModuleImportStatement(readFullLanguageModules),
    `$names = @(${powerShellNameList})`,
    '$found = @{}',
    'foreach ($name in $names) {',
    '  $value = [Environment]::GetEnvironmentVariable($name, "User")',
    '  if ($null -ne $value) { $found[$name] = $value }',
    '}',
    '$found | ConvertTo-Json -Compress',
  ].join('\n')
}

function lastLine(stdout: string): string | undefined {
  return stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).at(-1)
}

export function parseWriteAntigravityEnvironmentOutput(stdout: string): AntigravityEnvironmentWriteOutcome {
  const last = lastLine(stdout)
  if (last === 'written' || last === 'unchanged') return last
  throw new Error(writeUnconfirmedMessage)
}

export function parseClearAntigravityEnvironmentOutput(stdout: string): AntigravityEnvironmentClearOutcome {
  const last = lastLine(stdout)
  if (last === 'removed' || last === 'unchanged') return last
  throw new Error(clearUnconfirmedMessage)
}

export function parseAnnounceAntigravityEnvironmentOutput(stdout: string): void {
  if (lastLine(stdout) !== 'announced') throw new Error('无法确认系统是否已收到 Antigravity 设置变化的通知')
}

export function parseReadAntigravityEnvironmentOutput(stdout: string): AntigravityEnvironmentValues {
  const failure = readFailedMessage
  const last = lastLine(stdout)
  if (!last) throw new Error(failure)
  let parsed: unknown
  try {
    parsed = JSON.parse(last)
  } catch {
    throw new Error(failure)
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(failure)
  const record = parsed as Record<string, unknown>
  const values: AntigravityEnvironmentValues = {}
  // 注册表的值名不分大小写，PowerShell 的哈希表也不分，答回来的写法跟着注册表里存的那一份走。
  for (const [key, value] of Object.entries(record)) {
    const name = antigravityGatewayVariableNames.find((candidate) => candidate.toLowerCase() === key.toLowerCase())
    if (name && typeof value === 'string') values[name] = value
  }
  return values
}

function buildAnnounceConstrainedStatements(): string[] {
  return [
    buildPowerShellModuleImportStatement(antigravityEnvironmentConstrainedModules),
    ...buildPowerShellEnvironmentBroadcastStatements(),
    '"announced"',
  ]
}

/**
 * 只通知系统「环境变了」，一个值也不改：写、撤那一步的通知被时限掐断时补发这一声，资源管理器收到才换上新设置，
 * 之后经它打开的 Antigravity 才带着。普通模式下同写、撤那两条，借 SetEnvironmentVariable 删一个本来就没有的值发通知；
 * 受限语言模式下改走 setx，结果一样（Windows 冒烟两种模式各跑一遍）。
 */
export function buildAnnounceWindowsAntigravityEnvironmentScript(): string {
  return [
    '$ErrorActionPreference = "Stop"',
    ...buildPowerShellConstrainedLanguageBranch(buildAnnounceConstrainedStatements()),
    '$OutputEncoding = [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
    // Only for its WM_SETTINGCHANGE broadcast, as in the write script.
    '[Environment]::SetEnvironmentVariable("XINGMANG_ENVIRONMENT_REFRESH", $null, "User")',
    '"announced"',
  ].join('\n')
}

/** 读回来的四个值和要写的那份一字不差（大小写也算）：写那一步报错了，值其实已经写进去。 */
export function isAntigravityEnvironmentWritten(values: AntigravityEnvironmentValues, environment: AntigravityGatewayEnvironment): boolean {
  return antigravityGatewayVariableNames.every((name) => values[name] === environment[name])
}

/** 读回来的四个值没有一个还和要撤的那份一字不差：撤那一步报错了，该撤的其实已经撤掉（被客户改过的本来就不撤）。 */
export function isAntigravityEnvironmentCleared(values: AntigravityEnvironmentValues, expected: AntigravityGatewayEnvironment): boolean {
  return antigravityGatewayVariableNames.every((name) => values[name] !== expected[name])
}

async function runPowerShell(script: string, env: NodeJS.ProcessEnv, timeoutMs = antigravityEnvironmentPowerShellTimeoutMs): Promise<string> {
  const { stdout } = await execFileAsync(resolveWindowsPowerShellExecutable(), [
    '-NoLogo',
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    script,
  ], {
    env,
    windowsHide: true,
    timeout: timeoutMs,
    maxBuffer: 64 * 1024,
  })
  return stdout
}

export interface WindowsAntigravityEnvironmentOptions {
  platform?: NodeJS.Platform
  run?: PowerShellRunner
  /**
   * 写、撤那一步报错了（多半是通知窗口拖过时限被掐断），再读一遍发现值其实已经改好：照常答 written / removed，
   * 再叫这一声，交来原来那个错。那声通知没发完，资源管理器可能还是旧设置，调用方另补一次
   * （announceWindowsAntigravityEnvironment）。缺省 = 不补。
   */
  unannounced?(error: unknown): void
}

function assertWindows(platform: NodeJS.Platform): void {
  if (platform !== 'win32') throw new Error('当前系统不支持此项设置')
}

/**
 * 把网关设置写进当前用户的环境变量。环境必须是 buildAntigravityGatewayEnvironment 给的整份：
 * 少一个或有空值就什么都不写。答 written / unchanged，日志里只记这一个词，不记值。
 */
export async function writeWindowsAntigravityEnvironment(
  environment: AntigravityGatewayEnvironment,
  options: WindowsAntigravityEnvironmentOptions = {},
): Promise<AntigravityEnvironmentWriteOutcome> {
  assertWindows(options.platform ?? process.platform)
  assertCompleteAntigravityEnvironment(environment)
  const values: NodeJS.ProcessEnv = {}
  for (const name of antigravityGatewayVariableNames) values[antigravityEnvironmentValueVariable(name)] = environment[name]
  const run = options.run ?? runPowerShell
  try {
    return parseWriteAntigravityEnvironmentOutput(await run(buildWriteWindowsAntigravityEnvironmentScript(), {
      ...trustedCommandEnvironment(),
      ...values,
      // 只有受限模式那一段用它（I14：System32 里那一份的绝对路径）。
      XINGMANG_SETX_EXE: windowsSystemExecutable('setx.exe'),
    }))
  } catch (error) {
    // 先写值、后通知窗口：通知那一下拖过时限被掐掉时，值其实已经写了。再读一遍，四个都和要写的一字不差就算写成
    // （同 stale-proxy-environment.ts 清旧代理那一步）；读不出来、对不上的报那句中文，原来的错挂在 cause 上进日志。
    const after = await readValues(run).catch(() => null)
    if (after && isAntigravityEnvironmentWritten(after, environment)) {
      options.unannounced?.(error)
      return 'written'
    }
    throw new Error(writeUnconfirmedMessage, { cause: error })
  }
}

/**
 * 撤掉当前用户环境变量里星芒写的那份网关设置。expected 是刚读到、认出是星芒写的那一份（四个都得在）：
 * 只删和它一字不差的变量，少一个就什么都不删。答 removed / unchanged，日志里只记这一个词，不记值。
 */
export async function clearWindowsAntigravityEnvironment(
  expected: AntigravityEnvironmentValues,
  options: WindowsAntigravityEnvironmentOptions = {},
): Promise<AntigravityEnvironmentClearOutcome> {
  assertWindows(options.platform ?? process.platform)
  assertCompleteAntigravityEnvironment(expected)
  const values: NodeJS.ProcessEnv = {}
  for (const name of antigravityGatewayVariableNames) values[antigravityEnvironmentClearVariable(name)] = expected[name]
  const run = options.run ?? runPowerShell
  try {
    return parseClearAntigravityEnvironmentOutput(await run(buildClearWindowsAntigravityEnvironmentScript(), {
      ...trustedCommandEnvironment(),
      ...values,
      // 只有受限模式那一段用它广播（I14：System32 里那一份的绝对路径）。
      XINGMANG_SETX_EXE: windowsSystemExecutable('setx.exe'),
    }))
  } catch (error) {
    // 同写那一步：先删值、后通知，被掐断时值多半已经删了。再读一遍，一个都不再和要撤的一样就算撤掉。
    const after = await readValues(run).catch(() => null)
    if (after && isAntigravityEnvironmentCleared(after, expected)) {
      options.unannounced?.(error)
      return 'removed'
    }
    throw new Error(clearUnconfirmedMessage, { cause: error })
  }
}

/**
 * 补发一声「环境变了」，不改任何值（buildAnnounceWindowsAntigravityEnvironmentScript）。时限两分钟：调用方不让客户等它，
 * 只在打开桌面端之前等。发不完报错，调用方只记日志。
 */
export async function announceWindowsAntigravityEnvironment(
  options: Pick<WindowsAntigravityEnvironmentOptions, 'platform' | 'run'> = {},
): Promise<void> {
  assertWindows(options.platform ?? process.platform)
  const run = options.run ?? runPowerShell
  parseAnnounceAntigravityEnvironmentOutput(await run(buildAnnounceWindowsAntigravityEnvironmentScript(), {
    ...trustedCommandEnvironment(),
    // 只有受限模式那一段用它广播（I14：System32 里那一份的绝对路径）。
    XINGMANG_SETX_EXE: windowsSystemExecutable('setx.exe'),
  }, antigravityEnvironmentAnnounceTimeoutMs))
}

async function readValues(run: PowerShellRunner): Promise<AntigravityEnvironmentValues> {
  let stdout: string
  try {
    stdout = await run(buildReadWindowsAntigravityEnvironmentScript(), trustedCommandEnvironment())
  } catch (error) {
    throw new Error(readFailedMessage, { cause: error })
  }
  return parseReadAntigravityEnvironmentOutput(stdout)
}

/** 读当前用户那四个变量。答回来的值里有密钥，只在主进程里用，不进日志、不过 IPC（I3）。 */
export async function readWindowsAntigravityEnvironment(
  options: WindowsAntigravityEnvironmentOptions = {},
): Promise<AntigravityEnvironmentValues> {
  assertWindows(options.platform ?? process.platform)
  return readValues(options.run ?? runPowerShell)
}
