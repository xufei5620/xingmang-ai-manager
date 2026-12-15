import path from 'node:path'
import {
  assertCompleteAntigravityEnvironment,
  type AntigravityEnvironmentClearOutcome,
  type AntigravityEnvironmentValues,
  type AntigravityEnvironmentWriteOutcome,
  type AntigravityGatewayEnvironment,
} from './antigravity-gateway'
import { isRecord } from './input-guards'
import { resolveRelocatedPath } from './relocated-folders'
import { ensureSafeDataDirectory, findReparseComponent, readSafeUtf8File, readSafeUtf8FileSync, removeSafeDataFile, writeAtomicSafeUtf8File } from './safe-local-data'

// Antigravity 自己的设置文件 ~/.gemini/config/config.json（Windows 是 %USERPROFILE%\.gemini\config\config.json）：
// 顶层的 gateway、models 两项就是「企业网关」那一套，命令行 agy 和桌面端都读它（CC Switch 4.0.45 先发现的）。
// 2026-12-06 在 GitHub 的 Windows、Mac 临时机器上对本机假接口实测（agy 1.5.25、桌面端 2.38.0）：只写这个文件、
// 一个环境变量都不设，agy 和从程序坞（open -a）、开始菜单打开的桌面端都用它，Bearer 带的就是文件里的密钥，菜单就是
// models 那一份（桌面端显示成跟官方一样的四行）；拿掉 gateway 回到谷歌登录。开着的桌面端不重读这个文件，改了要关掉重开。
// 桌面端自己也往这个文件里写（sidecars、userSettings），存的时候把键按字母重排，我们写的两项原样留着。AGY_LLM_GATEWAY_* 环境变量逐项盖过文件（只设了地址，就是文件里的密钥发到环境变量那个地址），
// 所以以前写进用户环境变量、Mac 终端启动文件的那四个，搬到这里以后要撤掉（antigravity-service.ts 的 retireLegacySettings）。
//
// 同一个文件里还有 Antigravity 自己和客户的东西（插件、userSettings 之类），一个字不动：只换顶层 gateway、models 两项，
// 别的键原样、原来的先后照旧。gateway 整块换掉，不留旁人写过的子项（别的工具留下的 customHeaders 里可能带着别家的密钥，
// 不能跟着发给中转）。

/** 只改这两项，同 CC Switch 的 AGY_FLOOR_TOP。 */
const gatewayKey = 'gateway'
const modelsKey = 'models'

// 带插件设置也就几十 KB；再大就不是这个文件该有的样子，不去碰它。
const maximumConfigBytes = 2 * 1024 * 1024
// 同 Mac 以前那两个设置文件的名字：报错里的「Antigravity 的设置…」不出新字。
const label = 'Antigravity 的设置'
// 文件在、读得出，可不是一个 JSON 对象：星芒不替它重写，请客户让 Antigravity 自己再存一次（yoyo 12-15「反重力设置提示」）。
// 以前跟读不出文件是同一句「无法读取 Antigravity 的设置」，客户没有下一步，客服也分不出是哪一种（0.2.27 发版前复查 A2）。
export const antigravityConfigMalformedMessage = 'Antigravity 的设置文件格式有误，星芒未做改动。请在 Antigravity 中重新保存一次设置后重试。'

/** 设置文件在哪：用户主目录下 .gemini/config/config.json，按平台拼。 */
export function antigravityConfigFilePath(homeDirectory: string, platform: NodeJS.Platform = process.platform): string {
  const join = platform === 'win32' ? path.win32.join : path.posix.join
  return join(homeDirectory, '.gemini', 'config', 'config.json')
}

/**
 * 读回来的整份：没有文件是 null；空文件（或只有空白、只有 BOM）也是 null，里面没有东西可丢，照没有文件写
 * （0.2.27 发版前复查 A2：以前空文件也报错，打开、装好后写设置、切换全失败）。读得出但不是一个 JSON 对象的报错，不替它猜。
 */
export function parseAntigravityConfig(content: string | null): Record<string, unknown> | null {
  if (content === null) return null
  const text = content.replace(/^\uFEFF/, '')
  if (!text.trim()) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new Error(antigravityConfigMalformedMessage)
  }
  if (!isRecord(parsed)) throw new Error(antigravityConfigMalformedMessage)
  return parsed
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

/**
 * 文件里的网关设置，换成跟以前四个环境变量一样的四项（判断是不是星芒写的、是哪条线路、要不要跟，
 * 都照旧用 antigravity-service.ts 里那几个只看这四项的函数）。菜单是 models.list 里的 modelId 按先后用逗号连起来，
 * defaultModelId 在里面就挪到第一个（agy 拿第一个当默认，以前那个变量也是这样）。gateway 明写了 enabled: false 的
 * 当没有网关：Antigravity 不用它，星芒也不认它。值里有密钥，只在主进程里用（I3）。
 */
export function antigravityConfigGatewayValues(config: Record<string, unknown> | null): AntigravityEnvironmentValues {
  const gateway = config?.[gatewayKey]
  if (!isRecord(gateway) || gateway.enabled === false) return {}
  const values: AntigravityEnvironmentValues = {}
  const url = text(gateway.url)
  const apiKey = text(gateway.apiKey)
  const wireProtocol = text(gateway.wireProtocol)
  if (url !== undefined) values.AGY_LLM_GATEWAY_URL = url
  if (apiKey !== undefined) values.AGY_LLM_GATEWAY_API_KEY = apiKey
  if (wireProtocol !== undefined) values.AGY_LLM_GATEWAY_WIRE_PROTOCOL = wireProtocol
  const models = config?.[modelsKey]
  if (isRecord(models) && Array.isArray(models.list)) {
    const ids = models.list.map((entry) => isRecord(entry) ? text(entry.modelId) : undefined).filter((id): id is string => !!id)
    const preferred = text(models.defaultModelId)
    const ordered = preferred && ids.includes(preferred) ? [preferred, ...ids.filter((id) => id !== preferred)] : ids
    if (ordered.length) values.AGY_LLM_GATEWAY_MODELS = ordered.join(',')
  }
  return values
}

/** 星芒写的那两项：gateway 只放地址、密钥、接口，models 照菜单的先后，第一个是默认。 */
export function buildAntigravityConfigBlocks(environment: AntigravityGatewayEnvironment): { gateway: Record<string, unknown>, models: Record<string, unknown> } {
  assertCompleteAntigravityEnvironment(environment)
  const menu = environment.AGY_LLM_GATEWAY_MODELS.split(',')
  return {
    gateway: {
      enabled: true,
      url: environment.AGY_LLM_GATEWAY_URL,
      apiKey: environment.AGY_LLM_GATEWAY_API_KEY,
      wireProtocol: environment.AGY_LLM_GATEWAY_WIRE_PROTOCOL,
    },
    models: { defaultModelId: menu[0], list: menu.map((modelId) => ({ modelId })) },
  }
}

function serialize(config: Record<string, unknown>): string {
  return `${JSON.stringify(config, null, 2)}\n`
}

/** 两份 JSON 值一样不一样，不看对象里键的先后：桌面端自己存这个文件时会把键按字母重排（12-06 Mac 实测）。 */
export function sameJsonValue(left: unknown, right: unknown): boolean {
  if (Array.isArray(left) || Array.isArray(right)) {
    return Array.isArray(left) && Array.isArray(right) && left.length === right.length
      && left.every((item, index) => sameJsonValue(item, right[index]))
  }
  if (isRecord(left) || isRecord(right)) {
    if (!isRecord(left) || !isRecord(right)) return false
    const keys = Object.keys(left)
    return keys.length === Object.keys(right).length
      && keys.every((key) => Object.prototype.hasOwnProperty.call(right, key) && sameJsonValue(left[key], right[key]))
  }
  return left === right
}

/**
 * 写这一份设置要把文件换成什么：两项都已经一字不差时 null（不写，也不算改写过）。文件里别的键原样，
 * gateway、models 原来在哪个位置还在哪个位置，没有的接在最后。
 */
export function planAntigravityConfigWrite(current: string | null, environment: AntigravityGatewayEnvironment): string | null {
  const config = parseAntigravityConfig(current) ?? {}
  const blocks = buildAntigravityConfigBlocks(environment)
  if (sameJsonValue(config[gatewayKey], blocks.gateway) && sameJsonValue(config[modelsKey], blocks.models)) return null
  config[gatewayKey] = blocks.gateway
  config[modelsKey] = blocks.models
  return serialize(config)
}

/**
 * 撤掉网关要把文件换成什么：isManaged 认得出是星芒写的那份（地址是中转的）才拿掉 gateway、models 两项，
 * 别的原样留着；没有网关、是客户自己接的别的网关，都是 null（不写）。
 */
export function planAntigravityConfigClear(
  current: string | null,
  isManaged: (values: AntigravityEnvironmentValues) => boolean,
): string | null {
  const config = parseAntigravityConfig(current)
  if (!config || !isManaged(antigravityConfigGatewayValues(config))) return null
  delete config[gatewayKey]
  delete config[modelsKey]
  return serialize(config)
}

export interface AntigravityConfigFileOptions {
  homeDirectory: string
  platform?: NodeJS.Platform
}

// 设置文件或它上面的文件夹（多半是 .gemini，同步配置的工具会把它换成链接）指向了别处：照 I8 照样不读不写，
// 只把 safe-local-data 那句「不能经过符号链接或目录联接」换成客户看得懂、有下一步的话（yoyo 12-15「反重力链接提示」，
// 0.2.27 发版前复查 A6）。原来那句挂在 cause 上进日志。
export const antigravityConfigLinkedMessage = 'Antigravity 的设置文件夹指向了其他位置，为安全起见未写入。请联系客服处理。'

/**
 * 跑一步读或写，出错时看路上是不是有链接：C 盘搬家那种认可的联接先换成实际位置（同 safe-local-data 自己的做法），
 * 还剩链接的就是被拒的原因，换成上面那句；别的错（读不懂、写不进、太大）原样往外抛。
 */
async function refusingLinks<T>(filePath: string, operation: () => Promise<T>): Promise<T> {
  try {
    return await operation()
  } catch (error) {
    if (findReparseComponent(resolveRelocatedPath(filePath)) !== null) throw new Error(antigravityConfigLinkedMessage, { cause: error })
    throw error
  }
}

async function readConfigText(filePath: string): Promise<string | null> {
  return refusingLinks(filePath, () => readSafeUtf8File(filePath, label, maximumConfigBytes))
}

async function replaceConfigText(filePath: string, content: string, beforeReplace?: () => void): Promise<void> {
  await refusingLinks(filePath, async () => {
    ensureSafeDataDirectory(path.dirname(filePath), label)
    await writeAtomicSafeUtf8File(filePath, content, label, { beforeReplace })
  })
}

// 读出来、算好、写下去之间，开着的 Antigravity 可能自己存了一次这个文件（加 sidecars、userSettings，见文件头）。
// 照先前读到的那份算出来的整份一换名，就把它刚存的冲掉（0.2.27 发版前复查 A4）。所以新内容落到旁边以后、换名之前，
// 再同步读一遍（中间不让出去，别的程序插不进来）：跟算的时候读到的不一样，这次不换，照最新的那份重算再写。
// 最后一次不再比、照算好的写：它要是一直在存，等下去也没有头，那就跟以前一样。
const rewriteAttempts = 3

class ConfigChangedBeforeReplace extends Error {}

/** 读、照 plan 算出新的整份、写；plan 答 null 是不用写（答 false）。写了答 true。 */
async function rewriteConfigText(filePath: string, plan: (current: string | null) => string | null): Promise<boolean> {
  for (let attempt = 1; ; attempt += 1) {
    const current = await readConfigText(filePath)
    const content = plan(current)
    if (content === null) return false
    const checked = attempt < rewriteAttempts
    try {
      await replaceConfigText(filePath, content, checked ? function assertUnchanged() {
        if (readSafeUtf8FileSync(filePath, label, maximumConfigBytes) !== current) throw new ConfigChangedBeforeReplace()
      } : undefined)
      return true
    } catch (error) {
      if (!(error instanceof ConfigChangedBeforeReplace)) throw error
    }
  }
}

/** 文件里的网关设置（见 antigravityConfigGatewayValues）；没有文件、没有网关都是空的。 */
export async function readAntigravityConfigFile(options: AntigravityConfigFileOptions): Promise<AntigravityEnvironmentValues> {
  const filePath = antigravityConfigFilePath(options.homeDirectory, options.platform)
  return antigravityConfigGatewayValues(parseAntigravityConfig(await readConfigText(filePath)))
}

/**
 * 写下整份网关设置。整份必须是 buildAntigravityGatewayEnvironment 的结果，少一样什么都不写。文件和它所在的两层文件夹
 * 都走 safe-local-data（I8）：路上有链接、文件是链接或有别的名字都拒绝，不跟过去；整份先写到旁边再换名（原子写，
 * 只有本人能读，里面有密钥）。文件读不懂（不是 JSON）时报错不写：那是 Antigravity 自己和客户的东西，不替它重写。
 */
export async function writeAntigravityConfigFile(
  environment: AntigravityGatewayEnvironment,
  options: AntigravityConfigFileOptions,
): Promise<AntigravityEnvironmentWriteOutcome> {
  assertCompleteAntigravityEnvironment(environment)
  const filePath = antigravityConfigFilePath(options.homeDirectory, options.platform)
  await refusingLinks(filePath, async () => ensureSafeDataDirectory(path.dirname(filePath), label))
  return await rewriteConfigText(filePath, (current) => planAntigravityConfigWrite(current, environment)) ? 'written' : 'unchanged'
}

/** 切回官方账号：拿掉星芒写的那份网关（planAntigravityConfigClear），别的不动。没有文件不建。 */
export async function clearAntigravityConfigFile(
  options: AntigravityConfigFileOptions,
  isManaged: (values: AntigravityEnvironmentValues) => boolean,
): Promise<AntigravityEnvironmentClearOutcome> {
  const filePath = antigravityConfigFilePath(options.homeDirectory, options.platform)
  return await rewriteConfigText(filePath, (current) => planAntigravityConfigClear(current, isManaged)) ? 'removed' : 'unchanged'
}

// ---------------------------------------------------------------------------
// 客户自己接的别家网关（yoyo 12-15「外部网关备份」，0.2.27 发版前复查 A3、#2375 O1）：点「打开」照旧换成星芒的，
// 换之前把原来的 gateway、models 两项原样存一份；切回官方账号时放回去。默认用法不变，只是多存一份、切回时多一步。
// 备份放在星芒自己的数据文件夹里，不放进 Antigravity 的文件夹（它会不会去读那里的别的文件没核过）。里面有别家的密钥：
// 跟原来那份一样是明文，文件只有本人能读（同 backups.ts 存工具配置的做法），只在主进程里读写，不进日志、不过 IPC（I3）。
// ---------------------------------------------------------------------------

/** 设置文件里的那两项，原样（不认的子项也留着）；没有的那一项就不在里面。 */
export interface AntigravityConfigBlocks {
  gateway?: unknown
  models?: unknown
}

const backupLabel = 'Antigravity 原来的外部配置'
const backupKind = 'xingmang-antigravity-external-gateway'

/** 整份设置里的那两项。 */
export function antigravityConfigBlocks(config: Record<string, unknown> | null): AntigravityConfigBlocks {
  const blocks: AntigravityConfigBlocks = {}
  if (config && Object.prototype.hasOwnProperty.call(config, gatewayKey)) blocks.gateway = config[gatewayKey]
  if (config && Object.prototype.hasOwnProperty.call(config, modelsKey)) blocks.models = config[modelsKey]
  return blocks
}

/**
 * 这两项是不是别人写的、换掉之前要存一份：两项里有一项在，可网关认不出是星芒写的（isManaged 看的是地址是不是中转的）。
 * 停用了的网关、只有型号清单没有网关的，也是客户的东西，一样存。两项都没有的不用存。
 */
export function isExternalAntigravityConfig(blocks: AntigravityConfigBlocks, isManaged: (values: AntigravityEnvironmentValues) => boolean): boolean {
  if (!('gateway' in blocks) && !('models' in blocks)) return false
  return !isManaged(antigravityConfigGatewayValues({ ...blocks }))
}

/**
 * 放回原来那两项要把文件换成什么：文件里现在两项都没有（星芒那份刚撤掉，或者本来就没有）才放回去，别的键原样；
 * 客户在这期间自己又接了别的（现在有其中一项），以他后来的为准，null（不写）。
 */
export function planAntigravityConfigRestore(current: string | null, blocks: AntigravityConfigBlocks): string | null {
  const config = parseAntigravityConfig(current) ?? {}
  if (Object.prototype.hasOwnProperty.call(config, gatewayKey) || Object.prototype.hasOwnProperty.call(config, modelsKey)) return null
  if ('gateway' in blocks) config[gatewayKey] = blocks.gateway
  if ('models' in blocks) config[modelsKey] = blocks.models
  return serialize(config)
}

/** 读设置文件里那两项（没有文件是空的）。 */
export async function readAntigravityConfigBlocks(options: AntigravityConfigFileOptions): Promise<AntigravityConfigBlocks> {
  const filePath = antigravityConfigFilePath(options.homeDirectory, options.platform)
  return antigravityConfigBlocks(parseAntigravityConfig(await readConfigText(filePath)))
}

/** 把原来那两项放回设置文件（planAntigravityConfigRestore）：放回去了 restored，现在已经有别的了 skipped。 */
export async function restoreAntigravityConfigBlocks(options: AntigravityConfigFileOptions, blocks: AntigravityConfigBlocks): Promise<'restored' | 'skipped'> {
  const filePath = antigravityConfigFilePath(options.homeDirectory, options.platform)
  return await rewriteConfigText(filePath, (current) => planAntigravityConfigRestore(current, blocks)) ? 'restored' : 'skipped'
}

/** 备份文件的内容：认不出的（被改坏、别的东西）当没有备份，不替它猜。 */
export function parseAntigravityGatewayBackup(content: string | null): AntigravityConfigBlocks | null {
  if (content === null) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(content)
  } catch {
    return null
  }
  if (!isRecord(parsed) || parsed.version !== 1 || parsed.kind !== backupKind || !isRecord(parsed.blocks)) return null
  const blocks = antigravityConfigBlocks(parsed.blocks)
  return 'gateway' in blocks || 'models' in blocks ? blocks : null
}

/** 存原来那两项；两项外面再包一层，文件本身不像 Antigravity 的设置（万一被谁当设置读了，也不会接上那个网关）。 */
export function serializeAntigravityGatewayBackup(blocks: AntigravityConfigBlocks): string {
  return serialize({ version: 1, kind: backupKind, blocks: { ...blocks } })
}

export async function readAntigravityGatewayBackup(backupPath: string): Promise<AntigravityConfigBlocks | null> {
  return parseAntigravityGatewayBackup(await readSafeUtf8File(backupPath, backupLabel, maximumConfigBytes + 1024))
}

export async function writeAntigravityGatewayBackup(backupPath: string, blocks: AntigravityConfigBlocks): Promise<void> {
  ensureSafeDataDirectory(path.dirname(backupPath), backupLabel)
  await writeAtomicSafeUtf8File(backupPath, serializeAntigravityGatewayBackup(blocks), backupLabel)
}

export async function removeAntigravityGatewayBackup(backupPath: string): Promise<void> {
  await removeSafeDataFile(backupPath, backupLabel)
}
