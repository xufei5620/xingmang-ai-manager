import type { AiChatMessage } from '../ai-chat-protocol'
import { isAutomationSchedule, isLocalSlot, type LocalSlot } from '../automations/schedule'
import type { ChatQuestionItem, CompanionAiFamily, CompanionAvatar, CompanionKind, CompanionMemory, CompanionResultBlock, CompanionRunRecord, CompanionSchedule, CompanionStopReason } from './contract'
import type { FileIdentity } from './tidy-folder'
import { isPlainFileName, normalizeFolderName, tidyLimits } from './tidy-folder'
import type { DataTable } from './tables'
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
  /** 新版预设第一次设好才有。旧版选目录、填主题就写入的 after 不能代表客户开启过定时。 */
  readonly preset?: {
    readonly tidyFileCount: number | null
    readonly scheduleNeedsConfirmation?: true
    /** 只在主进程核对，同一路径下新建的目录不能沿用旧的定时。 */
    readonly tidyFolderIdentity?: string
  }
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
  /** 更早的几次搬动，还没还原的。新的一次运行不能把它们盖掉。 */
  readonly undo: readonly StoredUndo[]
  /** 自己建的那种：读哪几个文件。只记名字。 */
  readonly source: { readonly selected: readonly string[]; readonly known: readonly string[] } | null
  readonly webAllowed: boolean
  readonly sites: readonly StoredSite[]
  readonly news: { readonly topics: readonly string[]; readonly pushed: readonly { readonly key: string; readonly at: number }[] } | null
  readonly question: StoredQuestion | null
  readonly result: StoredCustomResult | StoredNewsResult | null
  /** 还没启用的。重新打开软件就不要了。 */
  readonly draft: StoredDraft | null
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

export interface StoredSite {
  readonly siteId: string
  readonly name: string
  readonly url: string
}

export interface StoredQuestion {
  readonly requestId: string
  readonly createdAt: string
  readonly items: readonly ChatQuestionItem[]
}

export interface StoredCustomResult {
  readonly kind: 'custom'
  readonly blocks: readonly CompanionResultBlock[]
  /** path 是 null 的还没写成文件，客户点打开时再写。 */
  readonly outputs: readonly { readonly fileId: string; readonly name: string; readonly path: string | null }[]
}

export interface StoredNewsResult {
  readonly kind: 'news'
  readonly date: string
  readonly checkedCount: number
  readonly items: readonly { readonly itemId: string; readonly topic: string; readonly title: string; readonly summary: string; readonly quote: string; readonly sourceName: string; readonly url: string; readonly reducedBy: string | null }[]
}

export interface StoredDraft {
  readonly revision: number
  readonly phase: 'writing' | 'configuring' | 'trying' | 'reviewing' | 'failed'
  readonly request: string
  readonly needsFolder: boolean
  readonly failedAt: 'writing' | 'trying' | null
  readonly failureMessage: string | null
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
  /** 交出去的时候用的型号；还没交出是 null。 */
  readonly model: string | null
}

export type StoredMaterial =
  | { readonly kind: 'tidy'; readonly root: string; readonly files: readonly StoredFile[]; readonly remaining: number }
  | { readonly kind: 'custom'; readonly tables: readonly DataTable[]; readonly rounds: number }
  | { readonly kind: 'news'; readonly date: string; readonly articles: readonly StoredArticle[] }
  | { readonly kind: 'describe' }

export interface StoredArticle {
  readonly url: string
  readonly title: string
  readonly text: string
  readonly sourceName: string
}

export interface StoredUndo {
  /** 就是那一次运行的编号，历史记录里那一行靠它对上。 */
  readonly planId: string
  readonly journal: MoveJournal
  /** 本来就没搬成的，不算没还原。 */
  readonly neverMoved: readonly string[]
}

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

export const botLimits = {
  history: 100, historyDays: 90, requests: 50, undoPlans: 100, undoMoves: 30_000,
  fileBytes: 16 * 1024 * 1024, materialBytes: 5 * 1024 * 1024,
  optionDescription: 200, resultText: 4_000,
} as const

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
  return typeof value === 'string' && isPlainFileName(value)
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
function isWebUrl(value: unknown): boolean {
  return typeof value === 'string' && value.length <= 2_100 && value.startsWith('https://')
}
const isTable = shape({ name: text(400), columns: list(text(500), 200), rows: list(shape({ line: isCount, cells: list(text(40_000), 200) }), 50_000) })
function isQuestionItem(value: unknown): boolean {
  return isRecord(value) && Array.isArray(value.options)
    && text(80)(value.id) && text(200)(value.question) && value.multiSelect === false && value.allowFreeText === true
    && Object.keys(value).length === 5
    && list((option) => isRecord(option) && text(40)(option.label) && Object.entries(option).every(([key, entry]) => key === 'label' || (key === 'description' && text(botLimits.optionDescription)(entry)) || (key === 'recommended' && entry === true)), 6)(value.options)
}
const isBlockValue = shape({ label: text(100), value: text(100) })
function isBlock(value: unknown): boolean {
  if (!isRecord(value)) return false
  switch (value.type) {
    case 'title': return shape({ type: isId, title: text(100), value: nullable(text(100)) })(value)
    case 'headline': return shape({ type: isId, label: text(100), value: text(100), parts: list(isBlockValue, 10) })(value)
    case 'bars': return shape({ type: isId, items: list(shape({ label: text(40_000), value: (amount) => typeof amount === 'number' && Number.isFinite(amount), text: text(100) }), 20) })(value)
    case 'table': return shape({ type: isId, columns: list(text(500), 20), rows: list(list(text(40_000), 20), 500) })(value)
    case 'exercises': return shape({ type: isId, items: list(text(400), 200) })(value)
    case 'text': return shape({ type: isId, text: text(botLimits.resultText) })(value)
    default: return false
  }
}
const isCustomResult = shape({ kind: oneOf('custom'), blocks: list(isBlock, 20), outputs: list(shape({ fileId: isId, name: isPlainName, path: nullable(isFullPath) }), 5) })
const isNewsResult = shape({
  kind: oneOf('news'), date: text(20), checkedCount: isCount,
  items: list(shape({ itemId: isId, topic: text(40), title: text(200), summary: text(400), quote: text(400), sourceName: text(200), url: isWebUrl, reducedBy: nullable(isId) }), 40),
})
const isDraft = shape({
  revision: isCount, phase: oneOf('writing', 'configuring', 'trying', 'reviewing', 'failed'), request: text(200), needsFolder: oneOf(true, false),
  failedAt: oneOf(null, 'writing', 'trying'), failureMessage: nullable(text(200)),
})
const isNews = shape({ topics: list(text(40), 10), pushed: list(shape({ key: text(80), at: isCount }), 2_000) })
const isNewsMaterial = shape({ kind: oneOf('news'), date: text(20), articles: list(shape({ url: isWebUrl, title: text(400), text: text(4_000), sourceName: text(200) }), 100) })
function isMaterial(value: unknown): boolean {
  return isTidyMaterial(value) || isNewsMaterial(value)
    || shape({ kind: oneOf('custom'), tables: list(isTable, 400), rounds: isCount })(value) || shape({ kind: oneOf('describe') })(value)
}
const isTidyMaterial = shape({ kind: oneOf('tidy'), root: isFullPath, files: list(shape({ fileId: isId, name: isPlainName, identity: isIdentity }), tidyLimits.files), remaining: isCount })
const isRun = shape({
  runId: isId, trigger: oneOf('schedule', 'customer'), scheduledFor: nullable(isMoment), late: oneOf(true, false), startedAt: isMoment,
  phase: oneOf('claimed', 'handed-over', 'answered'), ai: isFamily,
  frozen: nullable(shape({
    messages: list(shape({ role: oneOf('system', 'user', 'assistant'), content: text(40_000) }), 100),
    material: isMaterial,
  })),
  answer: nullable(text(400_000)), model: nullable(text(128)),
})
const isJournal = shape({
  root: isFullPath, startedAt: isCount, claimMark: isCount,
  moves: list(shape({ fileId: isId, name: isPlainName, folderName: isFolderName, targetName: isPlainName, reserved: oneOf(true, false), identity: isIdentity }), tidyLimits.files),
  createdFolders: list(isFolderName, tidyLimits.folders),
})
const isTidy = shape({
  planId: isId, revision: isCount, phase: oneOf('awaiting-confirmation', 'moving', 'moved', 'restoring', 'restored'), root: isFullPath,
  folders: list(shape({ folderId: isId, name: isFolderName }), tidyLimits.folders),
  files: list(shape({ fileId: isId, name: isPlainName, identity: isIdentity, targetFolderId: nullable(isId), reason: nullable(text(120)) }), tidyLimits.files),
  remaining: isCount,
  journal: nullable(isJournal),
  notMoved: list(isProblem, tidyLimits.files), notRestored: list(isProblem, tidyLimits.files),
})
const botFields = {
  version: oneOf(1), botId: isBotId, kind: oneOf('news', 'tidy', 'custom'), name: text(20), avatar: oneOf('owl', 'crane', 'pink', 'mail', 'news', 'tidy'),
  description: text(200), schedule: isAutomationSchedule, after: nullable(isLocalSlot), before: nullable(isLocalSlot), ai: isFamily, paused: oneOf(true, false),
  stopReason: oneOf(null, 'customer', 'insufficient-balance', 'failed-repeatedly', 'ran-too-long', 'ai-unavailable', 'folder-unavailable', 'result-unknown'),
  stopDetail: nullable(text(200)), failures: nullable(shape({ step: text(40), count: isCount })),
  folder: nullable(shape({ folderId: isId, path: isFullPath, allowed: oneOf(true, false) })),
  memories: list(shape({ memoryId: isId, text: text(80) }), 200),
  run: nullable(isRun), last: nullable(isRunRecord), history: list(isRunRecord, botLimits.history + botLimits.undoPlans), tidy: nullable(isTidy),
  undo: list(shape({ planId: isId, journal: isJournal, neverMoved: list(isId, tidyLimits.files) }), botLimits.undoPlans),
  source: nullable(shape({ selected: list(isPlainName, 20), known: list(isPlainName, tidyLimits.entries) })), webAllowed: oneOf(true, false),
  sites: list(shape({ siteId: isId, name: text(200), url: isWebUrl }), 20), news: nullable(isNews),
  question: nullable(shape({ requestId: isId, createdAt: isMoment, items: list(isQuestionItem, 1) })),
  result: nullable((value) => isCustomResult(value) || isNewsResult(value)), draft: nullable(isDraft),
  requests: list(shape({ id: text(80), action: text(200) }), botLimits.requests), removedAt: nullable(isMoment),
}
const isBot = shape(botFields)
const presetCount = { tidyFileCount: nullable(isCount) }
const isPreset = shape(presetCount)
const needsConfirmation = shape({ ...presetCount, scheduleNeedsConfirmation: oneOf(true) })
const hasFolderIdentity = shape({
  ...presetCount, tidyFolderIdentity: (value) => typeof value === 'string' && /^\d{1,40}:[1-9]\d{0,39}:-?\d{1,40}$/.test(value),
})
const isConfiguredPreset = shape({
  ...botFields, kind: oneOf('news', 'tidy'), preset: (value) => isPreset(value) || needsConfirmation(value) || hasFolderIdentity(value),
})

// v1 的校验会拒绝不认识的停止原因，回退后整个 Bot 都打不开。沿用原版在本机写的
// 固定组合，只在存取边界转换，不从服务端报错或运行记录里的自由文本推断。
const legacySubscriptionStopDetail = '订阅额度暂不可用，请检查订阅或调整扣费方式'
export const subscriptionStopDetail = '订阅额度暂不可用，请检查订阅或调整扣费顺序'

export function serializeStoredBot(bot: StoredBot): string {
  return JSON.stringify(bot.stopReason === 'subscription-limit' ? { ...bot, stopReason: 'ai-unavailable' } : bot)
}

/** 读不懂的一律不认，也不猜着修。 */
export function parseStoredBot(content: string): StoredBot | 'newerVersion' | null {
  try {
    const value: unknown = JSON.parse(content)
    if (isRecord(value) && typeof value.version === 'number' && Number.isSafeInteger(value.version) && value.version > 1) return 'newerVersion'
    if (!isBot(value) && !isConfiguredPreset(value)) return null
    const bot = value as StoredBot
    return bot.stopReason === 'ai-unavailable' && (bot.stopDetail === subscriptionStopDetail || bot.stopDetail === legacySubscriptionStopDetail)
      ? { ...bot, stopReason: 'subscription-limit', stopDetail: subscriptionStopDetail } : bot
  } catch {
    return null
  }
}

/** 90 天以前的、100 次以外的不留；还能还原的那几次一直留着，不然客户找不到入口。 */
export function pushHistory({ history, undo }: Pick<StoredBot, 'history' | 'undo'>, record: CompanionRunRecord, now: number): readonly CompanionRunRecord[] {
  const oldest = now - botLimits.historyDays * 86_400_000
  const kept = new Set(undo.map(({ planId }) => planId))
  return [record, ...history].filter(({ runId, startedAt, scheduledFor }, index) => kept.has(runId)
    || (index < botLimits.history && Date.parse(startedAt ?? scheduledFor ?? '') >= oldest))
}

/** 从开始操作前写入清单，到最后一次保存成功为止，不能用另一份方案覆盖它。 */
export function hasUnsettledTidy(tidy: StoredTidy | null): tidy is StoredTidy & { phase: 'moving' | 'restoring' } {
  return tidy?.phase === 'moving' || tidy?.phase === 'restoring'
}

/** 搬过、还没全部还原的那一份挪到旁边留着，眼前空出来给下一次。 */
export function archiveTidy(bot: StoredBot): StoredBot {
  const { tidy } = bot
  if (!tidy?.journal || (tidy.phase === 'restored' && tidy.notRestored.length === 0)) return bot
  let moves = 0
  const undo = [{ planId: tidy.planId, journal: tidy.journal, neverMoved: tidy.notMoved.map(({ fileId }) => fileId) }, ...bot.undo]
    .filter(({ journal }, index) => (moves += journal.moves.length) <= botLimits.undoMoves && index < botLimits.undoPlans)
  return { ...bot, tidy: null, undo }
}
