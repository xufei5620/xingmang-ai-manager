import { createHash } from 'node:crypto'
import path from 'node:path'
import { claudeDesktopModelCandidates } from './claude-desktop-models'
import { isCliModelName } from './cli-model-defaults'
import { ensureSafeDataDirectory, readSafeUtf8File, writeAtomicSafeUtf8File } from './safe-local-data'

// Claude Desktop 的型号菜单只在客户点「保存配置」那一刻写（claude-desktop-models.ts），保存时每个候选都照它的开机检查
// 发一个字试通了才放。之后账号上了新型号它看不到，服务端停了的型号也一直留在菜单里，点到就是「型号被拒」。
//
// 0.2.24～0.2.26 开机替客户把新型号试一遍补进去，要拿当前账号的密钥一个个发消息，没人点也扣钱；yoyo 2026-12-14
// 「只停开机那条」停了它。0.2.27 复查 L1（yoyo 2026-12-15「全部按照推荐」）：开机只读这把密钥列着的型号（列型号
// 不扣钱），一条消息都不发。菜单里有、列表里没有的，Claude Desktop 关着时拿掉；账号上了今天保存会放进菜单的新型号，
// 或者菜单里一个都对不上了，首页提示客户保存一次，试型号留给保存那一下。
//
// 哪些算新上的：每次保存把这把密钥当时列着的 Claude 型号记一笔（这个文件），开机只看记录里没有的。保存时试过没通的、
// 菜单放不下的、客户自己拿掉的都在记录里，不会每次开机又催一遍。0.2.24～0.2.26 开机补型号写的记录同一个格式、
// 同一个位置，照样认。

const recordLabel = 'Claude Desktop 型号菜单记录'
const recordMaximumBytes = 64 * 1024
// 一个分组列几百个 Claude 型号已经不正常了，记录也就不认。
const recordMaximumModels = 500
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * 开机那一阵本机还在检测工具、恢复登录、查更新，Windows 上要起好几段 PowerShell。读 Claude Desktop 的配置（商店版也要
 * 起 PowerShell）、联网读型号、往它那里放工作区，都等这一阵过去再做。
 */
export const claudeDesktopStartupWorkDelayMs = 30_000

/** 星芒写进 Claude Desktop、现在正用着的那一份。主进程内部专用：apiKey 永不跨 IPC（I3），也不落盘（记录里只存摘要）。 */
export interface ClaudeDesktopModelMenu {
  /** 那份配置在 configLibrary 里的编号，记录按它分开记。 */
  id: string
  /** 菜单里现在的型号，第一项是默认。 */
  models: readonly string[]
  apiKey: string
}

export interface ClaudeDesktopModelCheckPlan {
  /** 菜单里有、这把密钥已经不列的：Claude Desktop 关着时从菜单里拿掉。 */
  stale: string[]
  /** 账号新上的、今天保存会放进菜单的（只进运行日志）。 */
  fresh: string[]
  /** 首页要提示客户保存一次：有 fresh，或者菜单里一个都对不上了。 */
  outdated: boolean
}

function recordPath(dataDirectory: string, configId: string): string {
  if (!uuidPattern.test(configId)) throw new Error(`${recordLabel}的配置编号无效`)
  return path.join(dataDirectory, 'external-clients', 'claude-desktop-models', `${configId.toLowerCase()}.json`)
}

// 记录跟着这把密钥走：换了 Key（换账号、换组、重签），能用的型号可能整个变了，上一把的记录不算。只存摘要。
function keyDigest(apiKey: string): string {
  return createHash('sha256').update(apiKey, 'utf8').digest('hex')
}

function claudeModels(models: readonly string[]): string[] {
  return [...new Set(models)].filter((model) => /^claude-/i.test(model) && isCliModelName(model))
}

function buildRecord(apiKey: string, models: readonly string[]): string {
  return `${JSON.stringify({ version: 1, key: keyDigest(apiKey), models })}\n`
}

/** 记录里的型号；没有记录、是别的密钥的、或者读出来对不上格式，都当没有（null）。 */
export function parseClaudeDesktopModelRecord(content: string | null, apiKey: string): string[] | null {
  if (content === null) return null
  let value: unknown
  try { value = JSON.parse(content) } catch { return null }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  if (record.version !== 1 || record.key !== keyDigest(apiKey) || !Array.isArray(record.models) || record.models.length > recordMaximumModels) return null
  const models = record.models
  return models.every((model): model is string => typeof model === 'string' && model.length <= 512 && isCliModelName(model)) ? models : null
}

export async function readClaudeDesktopModelRecord(dataDirectory: string, menu: Pick<ClaudeDesktopModelMenu, 'id' | 'apiKey'>): Promise<string[] | null> {
  return parseClaudeDesktopModelRecord(await readSafeUtf8File(recordPath(dataDirectory, menu.id), recordLabel, recordMaximumBytes), menu.apiKey)
}

/**
 * 保存配置以后记下这把密钥当时列着的 Claude 型号（试没试、通没通都算）：它们在保存那一下都看过了，开机不再当新上的。
 * 写不进去往外抛，由调用方记日志；保存本身不算失败，下次开机按没有记录算。
 */
export async function writeClaudeDesktopModelRecord(dataDirectory: string, menu: Pick<ClaudeDesktopModelMenu, 'id' | 'apiKey'>, offered: readonly string[]): Promise<void> {
  const filePath = recordPath(dataDirectory, menu.id)
  const listed = claudeModels(offered).slice(0, recordMaximumModels)
  ensureSafeDataDirectory(path.dirname(filePath), recordLabel)
  await writeAtomicSafeUtf8File(filePath, buildRecord(menu.apiKey, listed), recordLabel)
}

/**
 * 开机那一次只靠型号列表能看出什么。menu 是菜单里现在的型号（第一项是默认），offered 是这把密钥现在列着的，known 是上次
 * 保存时它列着的 Claude 型号（没有记录时为 null，按今天保存会挑的那几个全算新上的）。
 *
 * - 列表里一个 Claude 型号都没有：多半是没读全，或者这把密钥换了分组、保存也救不了，不拿掉、也不催。
 * - 菜单里一个都对不上了：不拿掉（菜单不能是空的），催客户保存一次。
 * - 其余：对不上的拿掉，默认那个也对不上就由菜单里下一个顶上（它保存时试通过）；按顶上以后的默认算今天保存会挑的
 *   那几个（claudeDesktopModelCandidates），菜单里没有、记录里也没有的算新上的。
 */
export function planClaudeDesktopModelCheck(menu: readonly string[], offered: readonly string[], known: readonly string[] | null): ClaudeDesktopModelCheckPlan {
  if (!menu.length || !claudeModels(offered).length) return { stale: [], fresh: [], outdated: false }
  const kept = menu.filter((model) => offered.includes(model))
  if (!kept.length) return { stale: [], fresh: [], outdated: true }
  const fresh = claudeDesktopModelCandidates(offered, kept[0]).filter((model) => !kept.includes(model) && !known?.includes(model))
  return { stale: menu.filter((model) => !offered.includes(model)), fresh, outdated: fresh.length > 0 }
}
