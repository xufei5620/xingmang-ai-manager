import type { AiChatMessage } from '../ai-chat-protocol'
import { isAutomationSchedule, isLocalSlot, type LocalSlot } from '../automations/schedule'
import type { CompanionAiFamily, CompanionAvatar, CompanionKind, CompanionMemory, CompanionRunRecord, CompanionSchedule, CompanionStopReason } from './contract'
import type { FileIdentity } from './tidy-folder'
import { normalizeFolderName, tidyLimits } from './tidy-folder'
import type { MoveJournal, MoveProblem } from './tidy-moves'

/** 存在本机的一个 Bot。带完整路径，只在主进程用，给界面的在 bot-view.ts 另外拼。 */
export interface StoredBot {
  readonly version: 1
  readonly botId: string
  readonly kind: CompanionKind
  readonly name: string
  readonly avatar: CompanionAvatar
  readonly description: string
  readonly schedule: CompanionSchedule
  /** 只跑比它晚的时间点；null 是还没开始定时。 */
  readonly after: LocalSlot | null
  /** 电脑时间调错过、换算以后才有，见 schedule.ts 的 SlotMark。 */
  readonly before: LocalSlot | null
  readonly ai: CompanionAiFamily
  readonly paused: boolean
  readonly stopReason: CompanionStopReason | null
  readonly stopDetail: string | null
  readonly failures: { readonly step: string; readonly count: number } | null
  readonly folder: StoredFolder | null
  readonly memories: readonly CompanionMemory[]
  /** 正在做，或者停在半路、能接着做的那一次。 */
  readonly run: StoredRun | null
  /** 眼前的结果属于哪一次。 */
  readonly last: CompanionRunRecord | null
  readonly history: readonly CompanionRunRecord[]
  readonly tidy: StoredTidy | null
  /** 会花钱的动作用过的编号。 */
  readonly requests: readonly { readonly id: string; readonly action: string }[]
  /** 点了删除、还能撤销的时候有值。 */
  readonly removedAt: string | null
}

export interface StoredFolder {
  readonly folderId: string
  readonly path: string
  readonly allowed: boolean
}

export interface StoredFile {
  readonly fileId: string
  readonly name: string
  readonly identity: FileIdentity
}

export interface StoredRun {
  readonly runId: string
  readonly trigger: 'schedule' | 'customer'
  readonly scheduledFor: string | null
  readonly late: boolean
  readonly startedAt: string
  /** handed-over 以后没有回答，就是结果不明，不能自动再发。 */
  readonly phase: 'claimed' | 'handed-over' | 'answered'
  readonly ai: CompanionAiFamily
  /** 冻结的那份：这一次发什么，接着做时还是它。 */
  readonly frozen: { readonly messages: readonly AiChatMessage[]; readonly material: StoredMaterial } | null
  readonly answer: string | null
}

export type StoredMaterial = { readonly kind: 'tidy'; readonly root: string; readonly files: readonly StoredFile[]; readonly remaining: number }

export interface StoredTidy {
  readonly planId: string
  readonly revision: number
  readonly phase: 'awaiting-confirmation' | 'moving' | 'moved' | 'restoring' | 'restored'
  readonly root: string
  readonly folders: readonly { readonly folderId: string; readonly name: string }[]
  readonly files: readonly (StoredFile & { readonly targetFolderId: string | null; readonly reason: string | null })[]
  readonly remaining: number
  readonly journal: MoveJournal | null
  readonly notMoved: readonly MoveProblem[]
  readonly notRestored: readonly MoveProblem[]
}

export const botLimits = { history: 100, historyDays: 90, requests: 50, fileBytes: 8 * 1024 * 1024 } as const

type Check = (value: unknown) => boolean

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function shape(fields: Readonly<Record<string, Check>>): Check {
  const names = Object.keys(fields)
  return (value) => isRecord(value) && Object.keys(value).length === names.length
    && names.every((name) => Object.hasOwn(value, name) && fields[name]!(value[name]))
}

function list(check: Check, maximum: number): Check {
  return (value) => Array.isArray(value) && value.length <= maximum && value.every(check)
}

function text(maximum: number): Check {
  return (value) => typeof value === 'string' && value.length <= maximum
}

function oneOf(...values: readonly unknown[]): Check {
  return (value) => values.includes(value)
}

function nullable(check: Check): Check {
  return (value) => value === null || check(value)
}

function isCount(value: unknown): boolean {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function isMoment(value: unknown): boolean {
  return typeof value === 'string' && value.length <= 40 && !Number.isNaN(Date.parse(value))
}

export function isBotId(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value)
}

/** 存下来的名字会拼成路径，带斜杠的、指向上一级的一律不认。 */
function isPlainName(value: unknown): boolean {
  return typeof value === 'string' && value.length > 0 && value.length <= 255 && !/[/\\\0]/.test(value) && value !== '.' && value !== '..'
}

function isFolderName(value: unknown): boolean {
  return typeof value === 'string' && normalizeFolderName(value) === value
}

function isFullPath(value: unknown): boolean {
  return typeof value === 'string' && value.length <= 4096 && !value.includes('\0') && (/^[A-Za-z]:[\\/]/.test(value) || value.startsWith('/'))
}

const isId = text(80)
const isFamily = oneOf('deepseek', 'gpt', 'claude', 'grok', 'gemini')
const isIdentity = shape({ dev: text(40), ino: text(40), size: isCount, mtimeMs: (value) => typeof value === 'number' && Number.isFinite(value) })
const isProblem = shape({ fileId: isId, name: isPlainName, reason: text(120) })
const isRunRecord = shape({
  runId: isId, companionId: isId,
  outcome: oneOf('completed', 'completed-late', 'few-results', 'awaiting-answer', 'awaiting-confirmation', 'stopped', 'failed', 'skipped-still-running', 'skipped-awaiting-customer'),
  scheduledFor: nullable(isMoment), startedAt: nullable(isMoment), summary: text(200),
})
const isTidyMaterial = shape({ kind: oneOf('tidy'), root: isFullPath, files: list(shape({ fileId: isId, name: isPlainName, identity: isIdentity }), tidyLimits.files), remaining: isCount })
const isRun = shape({
  runId: isId, trigger: oneOf('schedule', 'customer'), scheduledFor: nullable(isMoment), late: oneOf(true, false), startedAt: isMoment,
  phase: oneOf('claimed', 'handed-over', 'answered'), ai: isFamily,
  frozen: nullable(shape({
    messages: list(shape({ role: oneOf('system', 'user', 'assistant'), content: text(40_000) }), 100),
    material: isTidyMaterial,
  })),
  answer: nullable(text(400_000)),
})
const isTidy = shape({
  planId: isId, revision: isCount, phase: oneOf('awaiting-confirmation', 'moving', 'moved', 'restoring', 'restored'), root: isFullPath,
  folders: list(shape({ folderId: isId, name: isFolderName }), tidyLimits.folders),
  files: list(shape({ fileId: isId, name: isPlainName, identity: isIdentity, targetFolderId: nullable(isId), reason: nullable(text(120)) }), tidyLimits.files),
  remaining: isCount,
  journal: nullable(shape({
    root: isFullPath, startedAt: isCount,
    moves: list(shape({ fileId: isId, name: isPlainName, folderName: isFolderName, targetName: isPlainName, identity: isIdentity }), tidyLimits.files),
    createdFolders: list(isFolderName, tidyLimits.folders),
  })),
  notMoved: list(isProblem, tidyLimits.files), notRestored: list(isProblem, tidyLimits.files),
})
const isBot = shape({
  version: oneOf(1), botId: isBotId, kind: oneOf('news', 'tidy', 'custom'), name: text(20), avatar: oneOf('owl', 'crane', 'pink', 'mail', 'news', 'tidy'),
  description: text(200), schedule: isAutomationSchedule, after: nullable(isLocalSlot), before: nullable(isLocalSlot), ai: isFamily, paused: oneOf(true, false),
  stopReason: oneOf(null, 'customer', 'insufficient-balance', 'failed-repeatedly', 'ran-too-long', 'ai-unavailable', 'folder-unavailable', 'result-unknown'),
  stopDetail: nullable(text(200)), failures: nullable(shape({ step: text(40), count: isCount })),
  folder: nullable(shape({ folderId: isId, path: isFullPath, allowed: oneOf(true, false) })),
  memories: list(shape({ memoryId: isId, text: text(80) }), 200),
  run: nullable(isRun), last: nullable(isRunRecord), history: list(isRunRecord, botLimits.history), tidy: nullable(isTidy),
  requests: list(shape({ id: text(80), action: text(200) }), botLimits.requests), removedAt: nullable(isMoment),
})

/** 读不懂的一律不认，也不猜着修。 */
export function parseStoredBot(content: string): StoredBot | null {
  try {
    const value: unknown = JSON.parse(content)
    return isBot(value) ? value as StoredBot : null
  } catch {
    return null
  }
}

export function pushHistory(history: readonly CompanionRunRecord[], record: CompanionRunRecord, now: number): readonly CompanionRunRecord[] {
  const oldest = now - botLimits.historyDays * 86_400_000
  return [record, ...history].filter(({ startedAt, scheduledFor }) => Date.parse(startedAt ?? scheduledFor ?? '') >= oldest).slice(0, botLimits.history)
}
