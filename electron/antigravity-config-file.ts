import path from 'node:path'
import {
  assertCompleteAntigravityEnvironment,
  type AntigravityEnvironmentClearOutcome,
  type AntigravityEnvironmentValues,
  type AntigravityEnvironmentWriteOutcome,
  type AntigravityGatewayEnvironment,
} from './antigravity-gateway'
import { isCliModelName } from './cli-model-defaults'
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
// 别的键原样、原来的先后照旧。主动设置时 gateway 整块换掉，不留旁人写过的子项（别的工具留下的 customHeaders 里
// 可能带着别家的密钥，不能跟着发给中转）。后台跟随时遇到这种网关不动，菜单不换时连 models 的原文也留着。

/** 只改这两项，同 CC Switch 的 AGY_FLOOR_TOP。 */
const gatewayKey = 'gateway'
const modelsKey = 'models'

// 带插件设置也就几十 KB；再大就不是这个文件该有的样子，不去碰它。
const maximumConfigBytes = 2 * 1024 * 1024
// 同 Mac 以前那两个设置文件的名字：报错里的「Antigravity 的设置…」不出新字。
const label = 'Antigravity 的设置'
const configChangedMessage = 'Antigravity 的设置已变化，未覆盖新设置，请重试。'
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
 * 文件里的网关设置，换成跟以前四个环境变量一样的四项（这里只供识别线路等，不足以判断能否改写整块）。
 * 菜单是 models.list 里的 modelId 按先后用逗号连起来，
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

export interface AntigravityConfigFollow {
  action: 'move-route' | 'switch-account'
  previous: AntigravityConfigBlocks
}

/** 后台只接手星芒写的网关。型号要逐个认得，不能把四项里看不见的坏行、重复项当成没有。 */
export function antigravityConfigFollowValues(blocks: AntigravityConfigBlocks): AntigravityGatewayEnvironment | null {
  const { models } = blocks
  if (!isRecord(models) || !Array.isArray(models.list)) return null
  const ids = new Set<string>()
  for (const item of models.list) {
    if (!isRecord(item) || typeof item.modelId !== 'string' || !isCliModelName(item.modelId) || ids.has(item.modelId)) return null
    ids.add(item.modelId)
  }
  if (typeof models.defaultModelId !== 'string' || !ids.has(models.defaultModelId)) return null
  const values = antigravityConfigGatewayValues({ ...blocks })
  try {
    assertCompleteAntigravityEnvironment(values)
  } catch {
    return null
  }
  return sameJsonValue(blocks.gateway, buildAntigravityConfigBlocks(values).gateway) ? values : null
}

function serialize(config: Record<string, unknown>): string {
  return `${JSON.stringify(config, null, 2)}\n`
}

// 改这个文件只动顶层的 gateway、models 两项，别的键一个字都照抄原文（0.2.27 发版前复查 A5）：整份 JSON.parse 再
// JSON.stringify，别的键里超过 2^53 的整数会丢精度、`1e400` 变成 null、`1.0` 变成 `1`。所以先在原文里找出顶层每一项
// 从哪到哪，只把那两项换掉、拿掉或接在最后；原文排得跟 serialize 一样时，结果也跟以前整份重写一字不差。

interface TopLevelEntry {
  key: string
  /** 键的引号起在哪。 */
  start: number
  valueStart: number
  /** 值后面紧挨着的位置。 */
  end: number
}

interface TopLevelLayout {
  /** `{` 在哪（开头的 BOM 不算在里面）。 */
  open: number
  /** 跟它配对的 `}` 在哪。 */
  close: number
  entries: TopLevelEntry[]
}

function skipJsonWhitespace(text: string, index: number): number {
  let at = index
  while (at < text.length && (text[at] === ' ' || text[at] === '\t' || text[at] === '\n' || text[at] === '\r')) at += 1
  return at
}

/** text[index] 是引号：答这个字符串后面紧挨着的位置，没收尾是 -1。 */
function jsonStringEnd(text: string, index: number): number {
  for (let at = index + 1; at < text.length; at += 1) {
    if (text[at] === '\\') at += 1
    else if (text[at] === '"') return at + 1
  }
  return -1
}

/** 从 index 起的一个 JSON 值后面紧挨着的位置；认不出是 -1。 */
function jsonValueEnd(text: string, index: number): number {
  const first = text[index]
  if (first === '"') return jsonStringEnd(text, index)
  if (first === '{' || first === '[') {
    let depth = 0
    for (let at = index; at < text.length; at += 1) {
      const char = text[at]
      if (char === '"') {
        const end = jsonStringEnd(text, at)
        if (end < 0) return -1
        at = end - 1
      } else if (char === '{' || char === '[') {
        depth += 1
      } else if (char === '}' || char === ']') {
        depth -= 1
        if (depth === 0) return at + 1
      }
    }
    return -1
  }
  let at = index
  while (at < text.length && !',}] \t\n\r'.includes(text[at])) at += 1
  return at > index ? at : -1
}

/** 原文顶层各项的位置。只认一个对象、键不重复的原文；认不清（重复的键、后面还有别的）是 null。 */
function topLevelLayout(text: string): TopLevelLayout | null {
  const open = skipJsonWhitespace(text, text.startsWith('\uFEFF') ? 1 : 0)
  if (text[open] !== '{') return null
  const entries: TopLevelEntry[] = []
  let at = skipJsonWhitespace(text, open + 1)
  while (text[at] !== '}') {
    if (text[at] !== '"') return null
    const keyEnd = jsonStringEnd(text, at)
    if (keyEnd < 0) return null
    const key: unknown = JSON.parse(text.slice(at, keyEnd))
    if (typeof key !== 'string' || entries.some((entry) => entry.key === key)) return null
    const colon = skipJsonWhitespace(text, keyEnd)
    if (text[colon] !== ':') return null
    const valueStart = skipJsonWhitespace(text, colon + 1)
    const end = jsonValueEnd(text, valueStart)
    if (end < 0) return null
    entries.push({ key, start: at, valueStart, end })
    at = skipJsonWhitespace(text, end)
    if (text[at] === ',') at = skipJsonWhitespace(text, at + 1)
    else if (text[at] !== '}') return null
  }
  if (skipJsonWhitespace(text, at + 1) !== text.length) return null
  return { open, close: at, entries }
}

/** 顶层一项前面的缩进：键另起一行时是行首到它的空白，跟 `{` 挤在一行时照 serialize 用两个空格。 */
function entryIndent(text: string, start: number): string {
  const lineStart = text.lastIndexOf('\n', start - 1) + 1
  const indent = text.slice(lineStart, start)
  return lineStart > 0 && /^[ \t]*$/.test(indent) ? indent : '  '
}

/** 顶层一项的值照 serialize 排：两个空格一层，里面的行跟着这一项的缩进。 */
function formatTopLevelValue(value: unknown, indent: string): string {
  return JSON.stringify(value, null, 2).split('\n').join(`\n${indent}`)
}

/**
 * 把设置换成 config：config 里有 gateway、models 的照它换上（原来没有的接在最后），没有的拿掉；别的键照抄 current
 * 原文，config 里别的键不看（是从 current 读出来的，只会更不准）。原文认不清时后台跟随停下，主动设置照 serialize 整份写。
 * 后台不换菜单时 models 也当作别的键照抄，避免附加字段里的大整数丢精度。
 */
function replaceConfigBlocks(current: string | null, config: Record<string, unknown>, follow?: { keepModels: boolean }): string {
  const layout = current === null ? null : topLevelLayout(current)
  if (current === null || layout === null) {
    if (follow) throw new Error(configChangedMessage)
    return serialize(config)
  }
  const managedKeys = follow?.keepModels ? [gatewayKey] : [gatewayKey, modelsKey]
  const indent = layout.entries.length ? entryIndent(current, layout.entries[0].start) : '  '
  const kept: string[] = []
  for (const entry of layout.entries) {
    if (!managedKeys.includes(entry.key)) kept.push(current.slice(entry.start, entry.end))
    else if (Object.prototype.hasOwnProperty.call(config, entry.key)) {
      kept.push(`${current.slice(entry.start, entry.valueStart)}${formatTopLevelValue(config[entry.key], indent)}`)
    }
  }
  for (const key of managedKeys) {
    if (Object.prototype.hasOwnProperty.call(config, key) && !layout.entries.some((entry) => entry.key === key)) {
      kept.push(`${JSON.stringify(key)}: ${formatTopLevelValue(config[key], indent)}`)
    }
  }
  // 开头的 BOM 照以前整份重写时一样去掉（读的时候本来就不认它）。
  const head = current.slice(current.startsWith('\uFEFF') ? 1 : 0, layout.open + 1)
  const tail = current.slice(layout.close)
  if (!kept.length) return `${head}${tail}`
  if (!layout.entries.length) return `${head}\n${indent}${kept.join(`,\n${indent}`)}\n${tail}`
  const first = layout.entries[0]
  const last = layout.entries[layout.entries.length - 1]
  const separator = layout.entries.length > 1 ? current.slice(first.end, layout.entries[1].start) : `,\n${indent}`
  return `${head}${current.slice(layout.open + 1, first.start)}${kept.join(separator)}${current.slice(last.end)}`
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
export function planAntigravityConfigWrite(
  current: string | null,
  environment: AntigravityGatewayEnvironment,
  canReplace?: (blocks: AntigravityConfigBlocks) => boolean,
  follow?: AntigravityConfigFollow,
): string | null {
  const config = parseAntigravityConfig(current) ?? {}
  const currentBlocks = antigravityConfigBlocks(config)
  if (canReplace && !canReplace(currentBlocks)) throw new Error(configChangedMessage)
  const blocks = buildAntigravityConfigBlocks(environment)
  let keepModels = false
  if (follow) {
    // Recheck the original snapshot on every retry. A projection loses headers, model metadata and list order.
    const previous = antigravityConfigFollowValues(follow.previous)
    if (!previous || !sameJsonValue(currentBlocks, follow.previous)) throw new Error(configChangedMessage)
    if (follow.action === 'move-route' && (previous.AGY_LLM_GATEWAY_API_KEY !== environment.AGY_LLM_GATEWAY_API_KEY
      || previous.AGY_LLM_GATEWAY_WIRE_PROTOCOL !== environment.AGY_LLM_GATEWAY_WIRE_PROTOCOL)) throw new Error(configChangedMessage)
    keepModels = follow.action === 'move-route' || previous.AGY_LLM_GATEWAY_MODELS === environment.AGY_LLM_GATEWAY_MODELS
    // 换账号确实要换菜单时，只能替换能原样还原的那一份，不能把客户给旧型号加的字段丢掉或挪到新型号上。
    if (!keepModels && !sameJsonValue(currentBlocks.models, buildAntigravityConfigBlocks(previous).models)) throw new Error(configChangedMessage)
  }
  if (sameJsonValue(config[gatewayKey], blocks.gateway) && (keepModels || sameJsonValue(config[modelsKey], blocks.models))) return null
  config[gatewayKey] = blocks.gateway
  if (!keepModels) config[modelsKey] = blocks.models
  return replaceConfigBlocks(current, config, follow ? { keepModels } : undefined)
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
  return replaceConfigBlocks(current, config)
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
// 有归属或备份要求时最后一次也要核对，宁可请客户重试，也不能盖掉刚换过的网关。
const rewriteAttempts = 3

class ConfigChangedBeforeReplace extends Error {}

/** 读、照 plan 算出新的整份、写；plan 答 null 是不用写（答 false）。写了答 true。 */
async function rewriteConfigText(filePath: string, plan: (current: string | null) => string | null, requireUnchanged = true): Promise<boolean> {
  for (let attempt = 1; ; attempt += 1) {
    const current = await readConfigText(filePath)
    const content = plan(current)
    if (content === null) return false
    const checked = requireUnchanged || attempt < rewriteAttempts
    try {
      await replaceConfigText(filePath, content, checked ? function assertUnchanged() {
        if (readSafeUtf8FileSync(filePath, label, maximumConfigBytes) !== current) throw new ConfigChangedBeforeReplace()
      } : undefined)
      return true
    } catch (error) {
      if (!(error instanceof ConfigChangedBeforeReplace)) throw error
      if (attempt >= rewriteAttempts) throw new Error(configChangedMessage)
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
  options: AntigravityConfigFileOptions & { canReplace?: (blocks: AntigravityConfigBlocks) => boolean, follow?: AntigravityConfigFollow },
): Promise<AntigravityEnvironmentWriteOutcome> {
  assertCompleteAntigravityEnvironment(environment)
  const filePath = antigravityConfigFilePath(options.homeDirectory, options.platform)
  await refusingLinks(filePath, async () => ensureSafeDataDirectory(path.dirname(filePath), label))
  const written = await rewriteConfigText(filePath,
    (current) => planAntigravityConfigWrite(current, environment, options.canReplace, options.follow),
    options.canReplace !== undefined || options.follow !== undefined,
  )
  return written ? 'written' : 'unchanged'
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
  return replaceConfigBlocks(current, config)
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
