import path from 'node:path'
import {
  assertCompleteAntigravityEnvironment,
  type AntigravityEnvironmentClearOutcome,
  type AntigravityEnvironmentValues,
  type AntigravityEnvironmentWriteOutcome,
  type AntigravityGatewayEnvironment,
} from './antigravity-gateway'
import { isRecord } from './input-guards'
import { ensureSafeDataDirectory, readSafeUtf8File, readSafeUtf8FileSync, writeAtomicSafeUtf8File } from './safe-local-data'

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
const unreadableMessage = '无法读取 Antigravity 的设置'

/** 设置文件在哪：用户主目录下 .gemini/config/config.json，按平台拼。 */
export function antigravityConfigFilePath(homeDirectory: string, platform: NodeJS.Platform = process.platform): string {
  const join = platform === 'win32' ? path.win32.join : path.posix.join
  return join(homeDirectory, '.gemini', 'config', 'config.json')
}

/** 读回来的整份：没有文件是 null；读得出但不是一个 JSON 对象的报错，不替它猜。 */
export function parseAntigravityConfig(content: string | null): Record<string, unknown> | null {
  if (content === null) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(content.replace(/^﻿/, ''))
  } catch {
    throw new Error(unreadableMessage)
  }
  if (!isRecord(parsed)) throw new Error(unreadableMessage)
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

async function readConfigText(filePath: string): Promise<string | null> {
  return readSafeUtf8File(filePath, label, maximumConfigBytes)
}

/** 文件里的网关设置（见 antigravityConfigGatewayValues）；没有文件、没有网关都是空的。 */
// 不能只核对四个环境变量。缺菜单、停用的网关和自定义字段也都是客户的设置。
export type AntigravityBlocks = Record<string, unknown>
export const changedSettingsMessage = 'Antigravity 的连接设置已变化，请重新检测后再操作。'

export function antigravityBlocks(config: Record<string, unknown> | null): AntigravityBlocks {
  const result: AntigravityBlocks = {}
  for (const key of [gatewayKey, modelsKey]) {
    if (config && Object.hasOwn(config, key)) result[key] = config[key]
  }
  return result
}

export async function readAntigravityBlocks(options: AntigravityConfigFileOptions): Promise<AntigravityBlocks> {
  const filePath = antigravityConfigFilePath(options.homeDirectory, options.platform)
  return antigravityBlocks(parseAntigravityConfig(await readConfigText(filePath)))
}

export async function readAntigravityConfigFile(options: AntigravityConfigFileOptions): Promise<AntigravityEnvironmentValues> {
  return antigravityConfigGatewayValues(await readAntigravityBlocks(options))
}

/** 只接受主进程核过归属的两块。排队期间别的字段有变化时，合并进最新文件；暂存后又变则停止。 */
export async function replaceAntigravityBlocks(
  options: AntigravityConfigFileOptions,
  expected: AntigravityBlocks,
  next: AntigravityBlocks,
  assertCurrent: () => void,
): Promise<AntigravityEnvironmentWriteOutcome> {
  const filePath = antigravityConfigFilePath(options.homeDirectory, options.platform)
  const original = await readConfigText(filePath)
  const config = parseAntigravityConfig(original) ?? {}
  assertCurrent()
  if (!sameJsonValue(antigravityBlocks(config), expected)) throw new Error(changedSettingsMessage)
  if (sameJsonValue(expected, next)) return 'unchanged'
  for (const key of [gatewayKey, modelsKey]) {
    if (Object.hasOwn(next, key)) config[key] = next[key]
    else delete config[key]
  }
  const content = serialize(config)
  if (Buffer.byteLength(content) > maximumConfigBytes) throw new Error('Antigravity 的设置文件过大，已保留原文件')
  ensureSafeDataDirectory(path.dirname(filePath), label)
  await writeAtomicSafeUtf8File(filePath, content, label, {
    beforeReplace() {
      if (readSafeUtf8FileSync(filePath, label, maximumConfigBytes) !== original) throw new Error(changedSettingsMessage)
      assertCurrent()
    },
  })
  return 'written'
}

/** 未附归属证明的单独写入只允许创建或确认相同内容。 */
export async function writeAntigravityConfigFile(
  environment: AntigravityGatewayEnvironment,
  options: AntigravityConfigFileOptions,
): Promise<AntigravityEnvironmentWriteOutcome> {
  const next = buildAntigravityConfigBlocks(environment)
  const expected = await readAntigravityBlocks(options)
  if (Object.keys(expected).length && !sameJsonValue(expected, next)) throw new Error(changedSettingsMessage)
  return replaceAntigravityBlocks(options, expected, next, () => undefined)
}

export async function clearAntigravityConfigFile(
  options: AntigravityConfigFileOptions,
  isManaged: (values: AntigravityEnvironmentValues) => boolean,
): Promise<AntigravityEnvironmentClearOutcome> {
  const expected = await readAntigravityBlocks(options)
  const values = antigravityConfigGatewayValues(expected)
  if (!isManaged(values)) return 'unchanged'
  assertCompleteAntigravityEnvironment(values)
  if (!sameJsonValue(expected, buildAntigravityConfigBlocks(values))) return 'unchanged'
  await replaceAntigravityBlocks(options, expected, {}, () => undefined)
  return 'removed'
}
