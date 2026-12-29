import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import {
  antigravityGatewayVariableNames,
  assertCompleteAntigravityEnvironment,
  type AntigravityEnvironmentClearOutcome,
  type AntigravityEnvironmentValues,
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

// 0.2.25、0.2.26 把 Antigravity 的网关设置写进当前用户的环境变量（HKCU\Environment，yoyo 11-23 选的）。
// 2026-12-06 起改写进 Antigravity 自己的设置文件（antigravity-config-file.ts），这里不再写，只剩认出、撤掉旧的那一份：
// 这四个环境变量逐项盖过设置文件（12-06 实测），留着的话从开始菜单打开的 Antigravity 还用旧密钥、旧地址。
// 撤之前先用 reg.exe 问一声有没有（hasWindowsAntigravityEnvironment），没有就不起 PowerShell。
//
// 星芒自己的环境是它启动那一刻从资源管理器继承的，撤掉以后这次运行里可能还带着旧值；打开 Antigravity 时
// 由打开的那一步把设置另外交给它，同名的整组换掉（antigravity-service.ts 的 withAntigravityEnvironment）。

const userEnvironmentRegistryKey = 'HKCU\\Environment'
// 问一个值有没有，reg.exe 几十毫秒就答；3 秒同 windows-live-path.ts。
const registryProbeTimeoutMs = 3_000

/** timeoutMs 缺省 = antigravityEnvironmentPowerShellTimeoutMs（撤、读那一档）。 */
export type PowerShellRunner = (script: string, env: NodeJS.ProcessEnv, timeoutMs?: number) => Promise<string>

// 撤完要等 setx / SetEnvironmentVariable 通知完所有顶层窗口，有窗口卡着时会多等几秒。
// 通知是挨个窗口发的，每个窗口最多等一秒（.NET 的 SetEnvironmentVariable 不跳过卡住的窗口），电脑上不回话的窗口多时
// 这 20 秒先到，脚本被掐断报错，可值其实已经改了（12-04 yoyo 真机：装好 Antigravity 弹红框、卡上却已是「当前账号」，
// 同 #2277）。所以撤报错时再读一遍，以读到的为准，没发完的那声通知另补（announceWindowsAntigravityEnvironment）。
export const antigravityEnvironmentPowerShellTimeoutMs = 20_000

// 补发的那声通知：不挡客户点的那一步，在后面慢慢发。一个窗口最多一秒，两分钟够挨个问完一屏卡着的程序。
export const antigravityEnvironmentAnnounceTimeoutMs = 120_000

// 撤、读这两步起不来、被掐断、读完也对不上时上屏的话（同 parse* 里认不出回答时那几句）。PowerShell 的原话
// 是整条命令行加系统语言的 stderr，不上屏，挂在 cause 上进日志。
const clearUnconfirmedMessage = '无法确认 Antigravity 的连接设置是否已撤除，请重试'
// 读的是 0.2.25、0.2.26 写在用户环境变量里的那份，跟读不懂设置文件分开说（yoyo 12-15「反重力设置提示」，复查 A2）。
const readFailedMessage = '无法读取 Antigravity 以前的设置，请稍后重试；如仍失败，请联系客服。'

// 受限语言模式那一段读、撤、通知系统都要 Microsoft.PowerShell.Management；读的那条还要 Utility 出 JSON
// （buildPowerShellModuleImportStatement 总会带上 Utility）。普通模式下读的那条同样先导入，理由同 stale-proxy-environment.ts。
export const antigravityEnvironmentConstrainedModules = ['Microsoft.PowerShell.Management'] as const
const readFullLanguageModules = ['Microsoft.PowerShell.Utility'] as const

const powerShellNameList = antigravityGatewayVariableNames.map((name) => `'${name}'`).join(', ')

/** 撤设置时「这个变量现在该是什么」经子进程的环境变量交给脚本（I1），一个字也不拼进脚本。 */
export function antigravityEnvironmentClearVariable(name: AntigravityGatewayVariableName): string {
  return `XINGMANG_CLEAR_${name}`
}

// 先撤凭据，最后才撤能认出站点的地址。两个语言模式共用顺序，续做只带上核实过的剩余项。
export const windowsAntigravityClearOrder = [
  'AGY_LLM_GATEWAY_API_KEY', 'AGY_LLM_GATEWAY_MODELS', 'AGY_LLM_GATEWAY_WIRE_PROTOCOL', 'AGY_LLM_GATEWAY_URL',
] as const satisfies readonly AntigravityGatewayVariableName[]

function buildClearConstrainedStatements(names: string, expected: string): string[] {
  return [
    buildPowerShellModuleImportStatement(antigravityEnvironmentConstrainedModules),
    ...powerShellReadEnvironmentValueFunction,
    `$names = @(${names})`,
    `$expected = @(${expected})`,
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
 * 撤掉以前的版本写的那四个变量（搬进设置文件以后，或者客户切回了官方账号）：只删现在的值和 `$env:XINGMANG_CLEAR_AGY_LLM_GATEWAY_*`
 * （调用方刚读到、认出是星芒写的那一份）一字不差的那几个，中间被客户改过的那一个照旧留着，别的变量一个不碰。
 * 删了就通知一次系统，资源管理器换上没有这几个变量的环境，之后它开的 Antigravity 回到谷歌登录；一个都没删答 unchanged。
 * 受限语言模式下改走注册表命令和 setx，结果一样。
 */
export function buildClearWindowsAntigravityEnvironmentScript(): string {
  return clearScript(windowsAntigravityClearOrder)
}

function clearScript(order: readonly AntigravityGatewayVariableName[]): string {
  const names = order.map((name) => `'${name}'`).join(', ')
  const expected = order.map((name) => `$env:${antigravityEnvironmentClearVariable(name)}`).join(', ')
  return [
    '$ErrorActionPreference = "Stop"',
    ...buildPowerShellConstrainedLanguageBranch(buildClearConstrainedStatements(names, expected)),
    '$OutputEncoding = [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
    `$names = @(${names})`,
    `$expected = @(${expected})`,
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
    // Only for its WM_SETTINGCHANGE broadcast, as in the PATH scripts: the
    // value does not exist, so nothing is removed.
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
 * 只通知系统「环境变了」，一个值也不改：撤那一步的通知被时限掐断时补发这一声，资源管理器收到才扔掉旧设置，
 * 之后经它打开的 Antigravity 才不再带着。普通模式下同撤那一条，借 SetEnvironmentVariable 删一个本来就没有的值发通知；
 * 受限语言模式下改走 setx，结果一样（Windows 冒烟两种模式各跑一遍）。
 */
export function buildAnnounceWindowsAntigravityEnvironmentScript(): string {
  return [
    '$ErrorActionPreference = "Stop"',
    ...buildPowerShellConstrainedLanguageBranch(buildAnnounceConstrainedStatements()),
    '$OutputEncoding = [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
    // Only for its WM_SETTINGCHANGE broadcast, as in the clear script.
    '[Environment]::SetEnvironmentVariable("XINGMANG_ENVIRONMENT_REFRESH", $null, "User")',
    '"announced"',
  ].join('\n')
}

/** 读回来的四个值没有一个还和要撤的那份一字不差：撤那一步报错了，该撤的其实已经撤掉（被客户改过的本来就不撤）。 */
export function isAntigravityEnvironmentCleared(values: AntigravityEnvironmentValues, expected: AntigravityEnvironmentValues): boolean {
  return antigravityGatewayVariableNames.every((name) => expected[name] === undefined || values[name] !== expected[name])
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
   * 撤那一步报错了（多半是通知窗口拖过时限被掐断），再读一遍发现值其实已经撤掉：照常答 removed，
   * 再叫这一声，交来原来那个错。那声通知没发完，资源管理器可能还是旧设置，调用方另补一次
   * （announceWindowsAntigravityEnvironment）。缺省 = 不补。
   */
  unannounced?(error: unknown): void
}

function assertWindows(platform: NodeJS.Platform): void {
  if (platform !== 'win32') throw new Error('当前系统不支持此项设置')
}

/**
 * 正常撤除仍要四个都在。续做时，服务已用迁移后的设置或上次的进度核过剩余项的归属。
 * 两条路径都只把这次读到的值传进子进程，临删除再逐项比较，不能用补齐的值去删。
 */
export async function clearWindowsAntigravityEnvironment(
  expected: AntigravityEnvironmentValues,
  options: WindowsAntigravityEnvironmentOptions & { verifiedRemainder?: true } = {},
): Promise<AntigravityEnvironmentClearOutcome> {
  assertWindows(options.platform ?? process.platform)
  const order = windowsAntigravityClearOrder.filter((name) => expected[name] !== undefined)
  // Only the old URL-first order can leave a credential. Both the protocol
  // and menu must still be there in that case, even for a confirmed retry.
  const oldTail = expected.AGY_LLM_GATEWAY_URL === undefined && expected.AGY_LLM_GATEWAY_WIRE_PROTOCOL === 'genai'
    && expected.AGY_LLM_GATEWAY_MODELS !== undefined
  if (!options.verifiedRemainder || !order.length || (expected.AGY_LLM_GATEWAY_API_KEY !== undefined && !oldTail)) {
    assertCompleteAntigravityEnvironment(expected)
  }
  const values: NodeJS.ProcessEnv = {}
  for (const name of order) {
    const value = expected[name]
    if (!value || /[\0\r\n]/.test(value)) throw new Error(clearUnconfirmedMessage)
    values[antigravityEnvironmentClearVariable(name)] = value
  }
  const run = options.run ?? runPowerShell
  try {
    return parseClearAntigravityEnvironmentOutput(await run(clearScript(order), {
      ...trustedCommandEnvironment(),
      ...values,
      // 只有受限模式那一段用它广播（I14：System32 里那一份的绝对路径）。
      XINGMANG_SETX_EXE: windowsSystemExecutable('setx.exe'),
    }))
  } catch (error) {
    // 先删值、后通知，被掐断时值多半已经删了。再读一遍，一个都不再和要撤的一样就算撤掉
    // （同 stale-proxy-environment.ts 清旧代理那一步）；读不出来、对不上的报那句中文，原来的错挂在 cause 上进日志。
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

/** reg.exe 那一问：值在时正常退出；不在时 reg.exe 退出码是 1，抛出来的错 code 就是这个数。 */
export type RegistryQueryRunner = (argv: string[]) => Promise<void>

/** 只问这四个固定的值，不读其他用户环境变量。 */
export function antigravityEnvironmentProbeArguments(name: AntigravityGatewayVariableName = antigravityGatewayVariableNames[0]): string[] {
  return ['query', userEnvironmentRegistryKey, '/v', name]
}

// System32 里那份 reg.exe 的绝对路径（I14），收窄过的环境，异步起、不挡主线程。
async function runRegistryQuery(argv: string[]): Promise<void> {
  await execFileAsync(windowsSystemExecutable('reg.exe'), argv, {
    env: trustedCommandEnvironment(),
    windowsHide: true,
    timeout: registryProbeTimeoutMs,
    maxBuffer: 64 * 1024,
  })
}

function exitedWithCode(error: unknown, code: number): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === code
}

export interface WindowsAntigravityEnvironmentProbeOptions {
  platform?: NodeJS.Platform
  run?: RegistryQueryRunner
}

/**
 * 当前用户的环境变量里还有没有以前的版本写的那份：每次运行都要问一次，大多数电脑上没有，所以不起 PowerShell，
 * 以前的版本先撤地址，不能据它缺失断定撤完了。任一项还在再读全四个；reg.exe 起不来、
 * 超时之类看不准的抛出去，调用方改用那一步读。
 */
export async function hasWindowsAntigravityEnvironment(options: WindowsAntigravityEnvironmentProbeOptions = {}): Promise<boolean> {
  assertWindows(options.platform ?? process.platform)
  for (const name of antigravityGatewayVariableNames) {
    try {
      await (options.run ?? runRegistryQuery)(antigravityEnvironmentProbeArguments(name))
      return true
    } catch (error) {
      if (!exitedWithCode(error, 1)) throw error
    }
  }
  return false
}
