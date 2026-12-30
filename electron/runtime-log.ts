import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { defaultProviderConfigRoots } from './codex-home'
import { cleanCommandOutput, redactCommandText } from './command-runner'
import { readReportIdentityNames } from './diagnostic-bundle/identity'
import { canIncludeLogMessage, createBundleRedactor, redactReportText, ReportPrivacyError, type BundleRedactor, type BundleRedactionContext } from './diagnostic-bundle/redactor'
import { isRecord } from './input-guards'
import { installedPackageSite } from './installed-package-site'
import { credentialArgumentValues, isSensitiveFieldName, maskEmailAddresses } from './redaction-patterns'
import { drainStartupFailures, redactHomeDirectory, STARTUP_LOG_FILE_NAME } from './startup-log'
import { cutAtBreak, cutLayerHead, redactWrappedSecrets } from './wrapped-secrets'
import {
  appendSafeUtf8File,
  appendSafeUtf8FileSync,
  assertSafeDataFile,
  createUnchangedFileCheck,
  ensureSafeDataDirectory,
  readSafeUtf8File,
  removeSafeDataFile,
  removeSafeDataFileSync,
  renameWithTransientRetry,
  renameWithTransientRetrySync,
} from './safe-local-data'

export type RuntimeLogLevel = 'debug' | 'info' | 'warn' | 'error'

export interface RuntimeLogEntry {
  id: string
  timestamp: string
  level: RuntimeLogLevel
  source: string
  event: string
  message: string
  detail: Record<string, unknown> | null
  /** 同一编号的后续记录给出累计次数，旧日志没有这个字段。 */
  occurrences?: number
}

export interface RuntimeLogSnapshot {
  generatedAt: string
  directory: string
  filePath: string
  sizeBytes: number
  total: number
  truncated: boolean
  counts: Record<RuntimeLogLevel, number>
  sources: string[]
  // The log file survives restarts, so the feedback page cannot tell this run's
  // entries from the previous one's without knowing which process wrote them.
  // Entry ids carry the writing pid; a pid the OS has since reused is ruled out
  // by also requiring the entry to be no older than this run.
  currentProcessId: number
  startedAt: string
  entries: RuntimeLogEntry[]
  /**
   * 本次启动有日志没写进文件时才有。缺省 = 一切正常（旧行为）。只给中文原因，
   * 上游原文（带路径）只进反馈报告。
   */
  writeFailure?: RuntimeLogWriteFailure
}

export interface RuntimeLogWriteFailure {
  /** 给用户看的半句原因。 */
  reason: string
  /** 本次启动没写进文件的条数。 */
  lostEntries: number
  firstFailedAt: string
}

export interface RuntimeLogStoreOptions {
  directory: string
  appName: string
  appVersion: string
  packaged: boolean
  maxFileBytes?: number
  archiveCount?: number
  now?: () => Date
  /** 反馈报告头部那段「工具与配置」的读取预算，缺省 2 秒（测试用）。 */
  environmentTimeoutMs?: number
}

/**
 * 反馈报告头部要带的「工具与配置」几行。由 main.ts 在服务起来之后接上，
 * 本模块不认识 CLI 也不认识配置文件，只负责限时取用与脱敏。
 */
export type RuntimeEnvironmentDescriber = () => Promise<readonly string[]>

/**
 * 「最近一次自检」那几行，同样由 main.ts 接上。读的是主进程内存里已有的上一份
 * 结果，本模块不认识诊断项，也不会因为要生成报告而触发一次新的自检。
 */
export type RuntimeSelfCheckDescriber = (sensitiveValues?: readonly string[]) => Promise<readonly string[]>

type FeedbackRedaction = (cachedOnly?: boolean) => Pick<BundleRedactionContext, 'userHome' | 'codexHome' | 'secrets'>

/** 反馈、经典日志列表和恢复页共用。服务还没接好时，仍要遮住本机身份、目录和可识别的凭据。 */
export function createRuntimeFeedbackRedactor(context?: ReturnType<FeedbackRedaction>, secrets = context?.secrets): BundleRedactor {
  return createLogRedactor(context, installedPackageSite, secrets)
}

// 原始日志按原来的规则落盘。读出后才按此刻安装的包决定哪些字能展示。
function createLogRedactor(context?: ReturnType<FeedbackRedaction>, packageSite?: BundleRedactionContext['packageSite'], secrets = context?.secrets): BundleRedactor {
  const roots = context ?? defaultProviderConfigRoots()
  return createBundleRedactor({
    userHome: roots.userHome, codexHome: roots.codexHome, identityNames: readReportIdentityNames(), secrets: secrets ?? [], classic: true, packageSite,
  })
}

/**
 * 「运行环境」那几行（系统里的 Node / npm / Python / Git、Codex 桌面端、网络
 * 位置、运行权限、安装与数据位置），同样由 main.ts 接上，只读上一次扫描的快照。
 */
export type RuntimeHostDescriber = () => Promise<readonly string[]>

/**
 * 当前登录的是哪个账号，由 main.ts 接上。只要数字 ID：客服查「付了没到账」
 * 最需要它，而这份报告是用户自己发到客服群里的，所以不带邮箱、用户名和站点。
 */
export type RuntimeAccountDescriber = () => { authenticated: boolean; userId: number | null | undefined }

/**
 * 报告开头的「账号 ID」一行。已登录但拿不到正整数 ID（历史账号个别情况）时
 * 不出这一行，不拿 0 或 NaN 冒充。
 */
export function buildFeedbackAccountLine(state: ReturnType<RuntimeAccountDescriber>): string | null {
  if (!state.authenticated) return '账号 ID: 未登录'
  const id = state.userId
  return typeof id === 'number' && Number.isSafeInteger(id) && id > 0 ? `账号 ID: ${id}` : null
}

/**
 * 报告开头「生成时间（本机）」那一行的时间（D61）：客户说「下午三点出的错」，客服不用再自己减
 * 8 小时。下面每一行日志的时间照旧是 UTC，好跟 Sentry 和服务端日志对。偏移量可以单独传，测试
 * 才不跟着跑测试那台机器的时区走。
 */
export function formatFeedbackLocalTime(at: Date, offsetMinutes = -at.getTimezoneOffset()): string {
  const offset = Math.round(offsetMinutes)
  const wall = new Date(at.getTime() + offset * 60_000)
  const pad = (value: number) => String(value).padStart(2, '0')
  const date = `${wall.getUTCFullYear()}-${pad(wall.getUTCMonth() + 1)}-${pad(wall.getUTCDate())}`
  const time = `${pad(wall.getUTCHours())}:${pad(wall.getUTCMinutes())}:${pad(wall.getUTCSeconds())}`
  const absolute = Math.abs(offset)
  return `${date} ${time} ${offset < 0 ? '-' : '+'}${pad(Math.floor(absolute / 60))}:${pad(absolute % 60)}`
}

const ENVIRONMENT_TIMEOUT_MS = 2_000
const ENVIRONMENT_UNREADABLE = '未能读取'
// 日志里还可能把字段名拼进错误属性名，保留原有的子串识别范围。
const SENSITIVE_KEY = /api[_-]?key|authorization|bearer|token|secret|password|credential|cookie/i
const MAX_TEXT_LENGTH = 8_192
const MAX_DETAIL_DEPTH = 5
const MAX_DETAIL_ITEMS = 128
const MAX_LINE_BYTES = 256 * 1024
const MAX_SNAPSHOT_LIMIT = 2_000
const REPEAT_WINDOW_MS = 60_000
const MAX_REPEAT_GROUPS = 64
// 写不进文件的日志先留在内存里，好让反馈页和报告照样看得到；只留最近这么多条，
// 写入一直失败的机器上内存也是有界的。
const MAX_UNSAVED_ENTRIES = 200

interface RepeatGroup {
  started: number
  id: string
  count: number
  pending?: RuntimeLogEntry
  timer: ReturnType<typeof setTimeout>
}

// Lives in startup-log because that module must redact without importing
// anything that could itself be the failure it is recording. Re-exported here
// so existing callers keep their import path.
export { redactHomeDirectory }

/** 旧调用方只替换个人目录。实际交给反馈页前还要对整个快照做脱敏和复核。 */
export function redactRuntimeLogEntriesHome(
  entries: readonly RuntimeLogEntry[],
  homeDirectory: string,
  platform: NodeJS.Platform = process.platform,
): RuntimeLogEntry[] {
  return entries.map((entry) => ({
    ...entry,
    id: redactHomeDirectory(entry.id, homeDirectory, platform),
    timestamp: redactHomeDirectory(entry.timestamp, homeDirectory, platform),
    source: redactHomeDirectory(entry.source, homeDirectory, platform),
    event: redactHomeDirectory(entry.event, homeDirectory, platform),
    message: redactHomeDirectory(entry.message, homeDirectory, platform),
    detail: entry.detail ? redactHomeInDetail(entry.detail, homeDirectory, platform) : entry.detail,
  }))
}

function redactHomeInDetail(value: Record<string, unknown>, homeDirectory: string, platform: NodeJS.Platform): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [
    redactHomeDirectory(key, homeDirectory, platform), redactHomeInValue(entry, homeDirectory, platform),
  ]))
}

function redactHomeInValue(value: unknown, homeDirectory: string, platform: NodeJS.Platform): unknown {
  if (typeof value === 'string') return redactHomeDirectory(value, homeDirectory, platform)
  if (Array.isArray(value)) return value.map((entry) => redactHomeInValue(entry, homeDirectory, platform))
  if (isRecord(value)) return redactHomeInDetail(value, homeDirectory, platform)
  return value
}

type LogText = (value: string, limit?: number) => string
const truncated = '[TRUNCATED]'

function localText(value: string): string {
  return maskEmailAddresses(redactWrappedSecrets(value, { redactPlain: redactCommandText }))
}

// 两层报错都很长、这一行放不下时，长的那层只留开头这么多字，短的那层接在后面，谁的原因都不丢。
// 列表一行只有三百字，两层的开头都要落在里面。
const layerHeadLimit = 120

// 安装程序会在错误原因之前放整页依赖清单。只选取明文报错，解开的内容仍须完整脱敏。
function diagnosticMessages(value: string): { code: string | null; messages: string[] } | null {
  if (!/^\s*\{/.test(value)) return null
  try {
    const parsed: unknown = JSON.parse(value)
    if (isRecord(parsed)) {
      const error = isRecord(parsed.error) ? parsed.error : undefined
      const outer = [parsed.message].filter(isSentence)
      // npm 把原因写在 error.summary。外层没有说明时原样留着，编号和原因本来就在最前面。
      const inner = [error?.message, outer.length ? error?.summary : undefined].filter(isSentence).slice(0, 1)
      if (!inner.length && !outer.length) return null
      // 内外两层都可能是一整页输出。先留短的一句，等长时仍以里层为先。
      const messages = [...new Set([...inner, ...outer])].sort((left, right) => left.length - right.length)
      const code = error?.code ?? parsed.code
      return { code: typeof code === 'number' || (typeof code === 'string' && /^[\w.:+-]{1,64}$/.test(code)) ? String(code) : null, messages }
    }
  } catch {
    // 一段普通报错也可能以左花括号开头。
  }
  return null
}

function isSentence(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim()
}

function redactDiagnosticMessage(protectedText: string, redactor: BundleRedactor, limit: number): string {
  const found = diagnosticMessages(protectedText)
  if (!found) return protectedText
  // 去掉终端控制字符或解开 JSON 后，原来隔开的两段可能拼成一个完整的已知值。
  const joined = (parts: readonly (string | null)[]) => redactor.text(cleanCommandOutput(parts.filter((part) => part !== null).join(' ')), Number.POSITIVE_INFINITY)
  const whole = joined([found.code, ...found.messages])
  const [short, long] = found.messages
  if (long === undefined || short.length <= layerHeadLimit || whole.replace(/\s+/g, ' ').trim().length <= limit) return whole
  // 先整段脱敏再截，截断的地方留记号：以后读到新的密钥，还会照记号回头再认一遍。
  return joined([found.code, cutLayerHead(joined([long]), layerHeadLimit) + truncated, short])
}

/** 列表和导出的单行上限比落盘短。只有这一行放不下原文时才提取报错。 */
export function formatLogMessage(value: string, redactor: BundleRedactor, limit: number): string {
  const protectedText = redactor.text(value)
  const line = protectedText.replace(/\s+/g, ' ').trim()
  if (line.length <= limit) return line
  const message = redactDiagnosticMessage(protectedText, redactor, limit)
  if (message === protectedText) return line
  const compact = message.replace(/\s+/g, ' ').trim()
  return compact === message ? message : redactor.text(compact)
}

// 读旧日志时把需要缩短的字段留到快照阶段，再按该次请求的值保护。写入期间只用内存，
// 绝不触发配置读取（读取失败本身会写日志）。同一条记录的各字段共用一份上下文。
function createLogText(getRedactor: () => BundleRedactor = createLogRedactor, defer?: () => void): LogText {
  let redactor: BundleRedactor | undefined
  return (value, limit = MAX_TEXT_LENGTH) => {
    if (value.length <= limit && !value.includes(truncated)) {
      const shown = localText(value)
      if (shown.length <= limit) return shown
    }
    if (defer) {
      defer()
      return value
    }
    try {
      redactor ??= getRedactor()
      const protectedText = redactor.text(cleanCommandOutput(value), Number.POSITIVE_INFINITY)
      const shown = localText(value.length > limit ? redactDiagnosticMessage(protectedText, redactor, limit) : protectedText)
      if (shown.length <= limit) return shown
      const head = cutAtBreak(shown, limit - truncated.length, 'pending-secrets')
      return head + truncated
    } catch {
      return truncated
    }
  }
}

function logSource(source: string, safeText: LogText): string {
  const shown = safeText(source, 80)
  // 不能让被改写的来源恰巧变成允许外带正文的分类。
  return shown !== source && canIncludeLogMessage(shown) ? '[REDACTED]' : shown
}

function sanitizeValue(value: unknown, safeText: LogText, depth = 0, key = ''): unknown {
  if (isSensitiveFieldName(key) || SENSITIVE_KEY.test(key)) return '[REDACTED]'
  if (value === null || value === undefined || typeof value === 'boolean' || typeof value === 'number') {
    return value ?? null
  }
  if (typeof value === 'string') return safeText(value)
  if (typeof value === 'bigint') return safeText(value.toString())
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return '[REDACTED]'
  if (depth >= MAX_DETAIL_DEPTH) return '[TRUNCATED]'
  if (value instanceof Error) {
    const metadata = Object.fromEntries(
      Object.entries(value)
        .slice(0, MAX_DETAIL_ITEMS)
        .map(([name, entry]) => [safeText(name), sanitizeValue(entry, safeText, depth + 1, name)]),
    )
    // `new Error(message, { cause })` defines cause as non-enumerable, so the
    // entries above never reach it, and a wrapped failure would be logged as
    // the translated outer sentence only: the errno, exit code and stderr that
    // explain it live on the cause. An error that assigns `this.cause` itself
    // (RealmAccountError) already has it among the entries.
    const cause = value.cause === undefined || 'cause' in metadata
      ? {}
      : { cause: sanitizeValue(value.cause, safeText, depth + 1, 'cause') }
    return {
      ...metadata,
      name: safeText(value.name),
      message: safeText(value.message),
      stack: value.stack ? safeText(value.stack) : null,
      ...cause,
    }
  }
  if (Array.isArray(value)) {
    const items = value.slice(0, MAX_DETAIL_ITEMS)
    const credentials = new Set(credentialArgumentValues(items.map((item) => typeof item === 'string' ? item : '')))
    return items.map((entry) => typeof entry === 'string' && credentials.has(entry) ? '[REDACTED]' : sanitizeValue(entry, safeText, depth + 1))
  }
  if (typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .slice(0, MAX_DETAIL_ITEMS)
        .map(([name, entry]) => [safeText(name), sanitizeValue(entry, safeText, depth + 1, name)]),
    )
  }
  return safeText(String(value))
}

function sanitizeDetail(detail: unknown, safeText: LogText): Record<string, unknown> | null {
  if (!detail || typeof detail !== 'object' || Array.isArray(detail)) return null
  const shown = sanitizeValue(detail, safeText)
  return isRecord(shown) ? shown : null
}

function emptyCounts(): Record<RuntimeLogLevel, number> {
  return { debug: 0, info: 0, warn: 0, error: 0 }
}

function validEntry(value: unknown): value is RuntimeLogEntry {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const entry = value as Partial<RuntimeLogEntry>
  return typeof entry.id === 'string'
    && typeof entry.timestamp === 'string'
    && ['debug', 'info', 'warn', 'error'].includes(entry.level ?? '')
    && typeof entry.source === 'string'
    && typeof entry.event === 'string'
    && typeof entry.message === 'string'
    && (entry.detail === null || (typeof entry.detail === 'object' && !Array.isArray(entry.detail)))
}

/**
 * 单个日志文件解析后的样子。归档文件轮转完就不会再变，所以这份摘要可以按
 * 「大小 + 修改时间 + inode」缓存起来复用，反馈页第二次打开就不必再读一遍。
 * 只留尾部若干条：snapshot 最多回 MAX_SNAPSHOT_LIMIT 条，更早的永远进不了结果，
 * 留着只会让主进程白白多占一份内存。
 */
export interface RuntimeLogFileSummary {
  entries: RuntimeLogEntry[]
  /**
   * 同样只留尾部，但只留调试级以外的，给不附调试级的反馈报告用。要是从上面那段里
   * 再筛，调试级一多（公告、订阅轮询每几分钟一条），尾部 2000 条里剩不下 600 条能附的，
   * 报告就短了、看得也近了（第二十六批 B）。
   */
  nonDebugEntries: RuntimeLogEntry[]
  total: number
  counts: Record<RuntimeLogLevel, number>
  sources: string[]
  sizeBytes: number
}

function emptySummary(): RuntimeLogFileSummary {
  return { entries: [], nonDebugEntries: [], total: 0, counts: emptyCounts(), sources: [], sizeBytes: 0 }
}

function normalizeEntry(value: RuntimeLogEntry, safeText: LogText): RuntimeLogEntry {
  return {
    level: value.level,
    id: safeText(value.id),
    timestamp: safeText(value.timestamp),
    source: logSource(value.source, safeText),
    event: safeText(value.event, 120),
    message: safeText(value.message),
    detail: sanitizeDetail(value.detail, safeText),
    ...(value.occurrences && Number.isSafeInteger(value.occurrences) && value.occurrences > 1
      ? { occurrences: value.occurrences } : {}),
  }
}

/**
 * 逐行解析一个日志文件。计数与来源要全量统计，但只有尾部那些条目会被展示，
 * 所以先按原样滚动留一小段，最后才对这一段做脱敏——8 MB 日志里绝大多数条目
 * 的 sanitizeDetail 就此省掉了。
 */
export function summarizeRuntimeLogFile(content: string): RuntimeLogFileSummary {
  return parseRuntimeLogFile(content)
}

function parseRuntimeLogFile(content: string, pending?: WeakSet<RuntimeLogEntry>): RuntimeLogFileSummary {
  let deferred = false
  const safeText = createLogText(undefined, pending && (() => { deferred = true }))
  const counts = emptyCounts()
  const sources = new Set<string>()
  const recent: RuntimeLogEntry[] = []
  const recentNonDebug: RuntimeLogEntry[] = []
  let total = 0
  for (const line of content.split(/\r?\n/)) {
    if (!line.trim()) continue
    let value: unknown
    try {
      value = JSON.parse(line) as unknown
    } catch {
      // A partial final line must not make the rest of the log unreadable.
      continue
    }
    if (!validEntry(value)) continue
    total += 1
    counts[value.level] += 1
    sources.add(logSource(value.source, safeText))
    recent.push(value)
    if (recent.length >= MAX_SNAPSHOT_LIMIT * 2) recent.splice(0, recent.length - MAX_SNAPSHOT_LIMIT)
    if (value.level !== 'debug') {
      recentNonDebug.push(value)
      if (recentNonDebug.length >= MAX_SNAPSHOT_LIMIT * 2) recentNonDebug.splice(0, recentNonDebug.length - MAX_SNAPSHOT_LIMIT)
    }
  }
  // 两段尾部大多是同一批条目，脱敏一次、共用同一个对象。
  const normalized = new Map<RuntimeLogEntry, RuntimeLogEntry>()
  const normalize = (entry: RuntimeLogEntry) => {
    const existing = normalized.get(entry)
    if (existing) return existing
    deferred = false
    const next = normalizeEntry(entry, safeText)
    if (deferred) pending?.add(next)
    normalized.set(entry, next)
    return next
  }
  return foldRepeats({
    entries: recent.slice(-MAX_SNAPSHOT_LIMIT).map(normalize),
    nonDebugEntries: recentNonDebug.slice(-MAX_SNAPSHOT_LIMIT).map(normalize),
    total,
    counts,
    sources: [...sources],
    sizeBytes: Buffer.byteLength(content, 'utf8'),
  })
}

// 首次错误立即写入，次数随后追加。跨轮转、跨快照只保留同一编号的最后一次汇总，
// 不能修改归档缓存里的原对象，也不能让重复行挤掉报告中其他来源的消息。
function foldRepeats(summary: RuntimeLogFileSummary): RuntimeLogFileSummary {
  if (!summary.nonDebugEntries.some(entry => entry.occurrences)) {
    summary.entries = summary.entries.slice(-MAX_SNAPSHOT_LIMIT)
    summary.nonDebugEntries = summary.nonDebugEntries.slice(-MAX_SNAPSHOT_LIMIT)
    return summary
  }
  const latest = new Map<string, RuntimeLogEntry>()
  const replaced = new Set<RuntimeLogEntry>()
  for (const entry of summary.nonDebugEntries) {
    if (entry.level !== 'warn' && entry.level !== 'error') continue
    const previous = latest.get(entry.id)
    if (previous && (entry.occurrences || previous.occurrences) && previous.level === entry.level
      && previous.source === entry.source && previous.event === entry.event) {
      // 没能写进文件的早期记录会从内存最后补进来，不能盖掉已写入的较大计数。
      const older = (previous.occurrences ?? 1) > (entry.occurrences ?? 1) ? entry : previous
      replaced.add(older)
      summary.total--
      summary.counts[entry.level]--
      if (older === entry) continue
    }
    latest.set(entry.id, entry)
  }
  function recent(entries: RuntimeLogEntry[]) {
    // 汇总可能比稍后的另一条日志更晚落盘，按实际发生时间取最后几条。
    const kept = entries.filter(entry => !replaced.has(entry))
    kept.sort((a, b) => a.timestamp.localeCompare(b.timestamp))
    return kept.slice(-MAX_SNAPSHOT_LIMIT)
  }
  summary.entries = recent(summary.entries)
  summary.nonDebugEntries = recent(summary.nonDebugEntries)
  return summary
}

function mergeSummaries(parts: readonly RuntimeLogFileSummary[]): RuntimeLogFileSummary {
  const merged = emptySummary()
  const sources = new Set<string>()
  const entries: RuntimeLogEntry[] = []
  const nonDebugEntries: RuntimeLogEntry[] = []
  for (const part of parts) {
    entries.push(...part.entries)
    nonDebugEntries.push(...part.nonDebugEntries)
    merged.total += part.total
    merged.sizeBytes += part.sizeBytes
    for (const level of Object.keys(merged.counts) as RuntimeLogLevel[]) {
      merged.counts[level] += part.counts[level]
    }
    for (const source of part.sources) sources.add(source)
  }
  merged.entries = entries
  merged.nonDebugEntries = nonDebugEntries
  merged.sources = [...sources]
  return foldRepeats(merged)
}

/**
 * 缓存键。大小与修改时间挡住「同一个文件被追加了」，inode 再挡住「轮转后换成了
 * 另一个恰好同样大小、同样时间的文件」——重命名会把 mtime 一起带过去。
 */
async function fingerprintLogFile(filePath: string): Promise<string | null> {
  try {
    const stats = await fs.promises.lstat(filePath)
    return `${stats.size}:${stats.mtimeMs}:${stats.ino}`
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

async function removeIfPresent(filePath: string): Promise<void> {
  await removeSafeDataFile(filePath, '运行日志文件')
}

function prepareLogRotation(source: string, destination: string): (() => void) | null {
  const sourcePresent = createUnchangedFileCheck(source, '运行日志文件')
  if (!sourcePresent()) return null
  // Only the original archive may be removed. Never clear a new destination
  // or move a changed source after waiting for a lock.
  return () => {
    if (!sourcePresent() || assertSafeDataFile(destination, '运行日志文件')) {
      throw new Error('运行日志文件在轮转前发生变化')
    }
  }
}

async function renameIfPresent(source: string, destination: string): Promise<void> {
  const check = prepareLogRotation(source, destination)
  if (!check) return
  await removeIfPresent(destination)
  await renameWithTransientRetry(source, destination, check)
}

function renameIfPresentSync(source: string, destination: string): void {
  const check = prepareLogRotation(source, destination)
  if (!check) return
  removeSafeDataFileSync(destination, '运行日志文件')
  renameWithTransientRetrySync(source, destination, check)
}

/**
 * 日志写不进文件的原因，说成用户看得懂的半句。最常见的一种是软件数据文件夹被
 * 「搬家」到了别的盘：safe-local-data 的校验（I8）会拒绝经过目录联接的路径，
 * 那句原文是「……不能经过符号链接或目录联接」。
 */
export function describeRuntimeLogWriteFailure(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  const code = error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined
  if (/不能经过符号链接或目录联接/.test(message)) return '日志所在的文件夹已被移动到其他位置'
  if (code === 'ENOSPC' || /ENOSPC|no space left/i.test(message)) return '磁盘已满'
  if (code === 'EACCES' || code === 'EPERM' || /EACCES|EPERM|permission denied|operation not permitted/i.test(message)) {
    return '无权写入日志文件夹'
  }
  if (code === 'EBUSY' || /EBUSY|resource busy or locked/i.test(message)) return '日志文件已被其他程序占用'
  return '写入日志文件时出错'
}

export class RuntimeLogStore {
  readonly directory: string
  readonly filePath: string
  readonly startedAt: string
  private readonly appName: string
  private readonly appVersion: string
  private readonly packaged: boolean
  private readonly maxFileBytes: number
  private readonly archiveCount: number
  private readonly now: () => Date
  private readonly environmentTimeoutMs: number
  private describeEnvironment: RuntimeEnvironmentDescriber | null = null
  private describeSelfCheck: RuntimeSelfCheckDescriber | null = null
  private describeRedaction?: FeedbackRedaction
  private cachedRedaction?: () => ReturnType<FeedbackRedaction>
  private describeHost: RuntimeHostDescriber | null = null
  private describeAccount: RuntimeAccountDescriber | null = null
  private writeQueue: Promise<void> = Promise.resolve()
  // 排在 writeQueue 里还没跑完的追加和读取有几件；同步写只在一件都没有时才动手。
  private queuedTasks = 0
  private writeSynchronously = false
  // 每个日志文件一份解析结果，键是文件路径，所以最多 archiveCount + 1 份，天然有界。
  private readonly parsedFiles = new Map<string, { fingerprint: string; summary: RuntimeLogFileSummary }>()
  // 这里只标出需要按当前配置复核的记录，不另留一份日志或配置。轮转、清空后随缓存一起释放。
  private readonly pendingEntries = new WeakSet<RuntimeLogEntry>()
  private readonly repeats = new Map<string, RepeatGroup>()
  private firstWrite?: RepeatGroup
  private sequence = 0
  private readonly unsavedEntries: RuntimeLogEntry[] = []
  private writeFailure: (RuntimeLogWriteFailure & { detail: string }) | null = null

  constructor(options: RuntimeLogStoreOptions) {
    this.directory = path.resolve(options.directory)
    this.filePath = path.join(this.directory, 'runtime.jsonl')
    this.appName = options.appName
    this.appVersion = options.appVersion
    this.packaged = options.packaged
    this.maxFileBytes = options.maxFileBytes ?? 2 * 1024 * 1024
    this.archiveCount = options.archiveCount ?? 3
    this.now = options.now ?? (() => new Date())
    this.environmentTimeoutMs = options.environmentTimeoutMs ?? ENVIRONMENT_TIMEOUT_MS
    this.startedAt = this.now().toISOString()
    this.adoptStartupFailures()
  }

  /**
   * 接上「工具与配置」那段的读取。报告随时可能被生成，而这段数据要等系统服务
   * 起来才有，所以不放构造参数里。
   */
  attachEnvironmentDescriber(describe: RuntimeEnvironmentDescriber): void {
    this.describeEnvironment = describe
  }

  /** 同上，接上「最近一次自检」那段。 */
  attachSelfCheckDescriber(describe: RuntimeSelfCheckDescriber): void {
    this.describeSelfCheck = describe
  }

  attachFeedbackRedaction(describe: FeedbackRedaction, cached?: () => ReturnType<FeedbackRedaction>): void {
    this.describeRedaction = describe
    this.cachedRedaction = cached
  }

  private localLogText(): LogText {
    return createLogText(() => createLogRedactor(this.cachedRedaction?.()))
  }

  private feedbackContext(cachedOnly: boolean): ReturnType<FeedbackRedaction> | undefined {
    try {
      return this.describeRedaction?.(cachedOnly)
    } catch {
      // 不把配置读取错误里的路径或原值送回界面，也不能降级成“没附上报告”继续复制。
      throw new ReportPrivacyError()
    }
  }

  // 客服留言与附带报告必须用同一批值。等生成报告期间，另一笔请求可能已更换了缓存。
  // 快照和报告共用这次的核对范围，配置值留在闭包里，不进入预览缓存和 IPC 返回值。
  prepareFeedback(cachedOnly = false) {
    const context = this.feedbackContext(cachedOnly)
    const redactor = createRuntimeFeedbackRedactor(context)
    return {
      redactor,
      snapshot: (limit?: number) => this.snapshot(limit, { redactor }),
      capture: (limit: number, maxLength: number) => this.captureFeedbackReport(limit, maxLength, undefined, context?.secrets),
    }
  }

  /** 同上，接上「运行环境」那段。 */
  attachHostDescriber(describe: RuntimeHostDescriber): void {
    this.describeHost = describe
  }

  /** 同上，接上报告开头的「账号 ID」。账号服务比本模块晚起来。 */
  attachAccountDescriber(describe: RuntimeAccountDescriber): void {
    this.describeAccount = describe
  }

  /**
   * Folds any pre-startup crash records into the runtime log. A failure early
   * enough to miss this store still lands on disk, and once the app does start
   * it has to reach the feedback page and the diagnostics export — both of
   * which read the runtime log and nothing else.
   */
  private adoptStartupFailures(): void {
    const filePath = path.join(this.directory, STARTUP_LOG_FILE_NAME)
    const recorded = drainStartupFailures(filePath)
    if (!recorded) return
    this.log('error', 'main', 'startup.failure.recovered', '上次启动失败，已找回早期日志', {
      source: filePath,
      records: recorded.split(/\n{2,}/).filter((record) => record.trim()),
    })
  }

  log(
    level: RuntimeLogLevel,
    source: string,
    event: string,
    message: string,
    detail?: unknown,
  ): void {
    const now = this.now()
    const timestamp = now.toISOString()
    const safeText = this.localLogText()
    const entry: RuntimeLogEntry = {
      id: `${timestamp}:${process.pid}:${this.sequence += 1}`,
      timestamp,
      level,
      source: logSource(source, safeText),
      event: safeText(event, 120),
      message: safeText(message),
      detail: sanitizeDetail(detail, safeText),
    }
    // 先按脱敏后的完整内容区分故障，再截过大的详情。索引只留摘要，不再保存一份正文。
    if (level !== 'error' && level !== 'warn') {
      if (this.firstWrite) this.flushRepeat(this.firstWrite)
      return this.writeEntry(entry)
    }
    const identity = JSON.stringify([level, entry.source, entry.event, entry.message, entry.detail])
    const key = createHash('sha256').update(identity).digest('hex')
    if (Buffer.byteLength(identity, 'utf8') > MAX_LINE_BYTES) entry.detail = { truncated: '[TRUNCATED: detail too large]' }
    const group = this.repeats.get(key)
    if (this.firstWrite && this.firstWrite !== group) this.flushRepeat(this.firstWrite)
    const time = now.getTime()
    if (group && time >= group.started && time - group.started < REPEAT_WINDOW_MS) {
      group.count++
      group.pending = { ...entry, id: group.id, occurrences: group.count }
      if (this.writeSynchronously) this.flushRepeat(group)
      return
    }
    if (group) this.finishRepeat(key)
    if (this.repeats.size >= MAX_REPEAT_GROUPS) this.finishRepeat(this.repeats.keys().next().value!)
    const timer = setTimeout(() => this.finishRepeat(key), REPEAT_WINDOW_MS)
    timer.unref()
    const first = { started: time, id: entry.id, count: 1, timer, pending: entry }
    this.repeats.set(key, first)
    if (this.writeSynchronously) return this.flushRepeat(first)
    // 同一次调用栈里连报几十次，只排一次写入。第一条不等一分钟，退出、读日志也不会越过它。
    this.firstWrite = first
    queueMicrotask(() => {
      if (this.firstWrite === first) this.flushRepeat(first)
    })
  }

  private flushRepeat(group: RepeatGroup): void {
    if (group === this.firstWrite) this.firstWrite = undefined
    const entry = group.pending
    if (!entry) return
    group.pending = undefined
    this.writeEntry(group.count === 1 ? entry : { ...entry, message: `（共 ${group.count} 次）${entry.message}` })
  }

  private finishRepeat(key: string): void {
    const group = this.repeats.get(key)
    if (!group) return
    clearTimeout(group.timer)
    this.repeats.delete(key)
    this.flushRepeat(group)
  }

  private writeEntry(entry: RuntimeLogEntry): void {
    let stored = entry
    let line = `${JSON.stringify(entry)}\n`
    if (Buffer.byteLength(line, 'utf8') > MAX_LINE_BYTES) {
      // A single oversized entry would instantly rotate the whole file away.
      stored = { ...entry, detail: { truncated: '[TRUNCATED: detail too large]' } }
      line = `${JSON.stringify(stored)}\n`
    }
    if (this.writeSynchronously && this.queuedTasks === 0) {
      try {
        this.appendSync(line)
      } catch (error) {
        this.recordWriteFailure(stored, error)
      }
      return
    }
    this.queuedTasks += 1
    this.writeQueue = this.writeQueue
      .then(() => this.append(line))
      .catch((error: unknown) => this.recordWriteFailure(stored, error))
      .finally(() => { this.queuedTasks -= 1 })
  }

  /**
   * 进程马上要退出（will-quit）时调：从这一刻起每一条当场同步写进文件。排队的异步追加在 will-quit
   * 返回、进程退出前多半跑不完，「应用主进程即将退出」和退出清理哪一步失败了那几条以前常常落不了盘
   * （#1335 第 3 条）。队列里还有没跑完的就照旧排在后面：不跟进行中的那次追加抢同一个文件位置，
   * 先后也不乱，代价只是这一条可能还是赶不上。
   */
  writeSynchronouslyFromNowOn(): void {
    this.writeSynchronously = true
    for (const group of this.repeats.values()) this.flushRepeat(group)
  }

  /**
   * 以前这里直接吞掉：日志文件夹被搬走、没权限、磁盘满时一行都写不进去，界面上
   * 什么也看不出来，客服拿到的报告也是空的。现在记下原因，并把这条留在内存里。
   */
  private recordWriteFailure(entry: RuntimeLogEntry, error: unknown): void {
    this.pendingEntries.add(entry)
    this.unsavedEntries.push(entry)
    if (this.unsavedEntries.length > MAX_UNSAVED_ENTRIES) {
      this.unsavedEntries.splice(0, this.unsavedEntries.length - MAX_UNSAVED_ENTRIES)
    }
    const message = error instanceof Error ? error.message : String(error)
    if (this.writeFailure) {
      this.writeFailure.lostEntries += 1
      return
    }
    this.writeFailure = {
      reason: describeRuntimeLogWriteFailure(error),
      lostEntries: 1,
      firstFailedAt: this.now().toISOString(),
      detail: this.localLogText()(message, 300),
    }
  }

  private unsavedSummary(): RuntimeLogFileSummary | null {
    if (!this.unsavedEntries.length) return null
    const summary = emptySummary()
    const sources = new Set<string>()
    for (const entry of this.unsavedEntries) {
      summary.counts[entry.level] += 1
      sources.add(entry.source)
    }
    summary.entries = [...this.unsavedEntries]
    summary.nonDebugEntries = this.unsavedEntries.filter((entry) => entry.level !== 'debug')
    summary.total = this.unsavedEntries.length
    summary.sources = [...sources]
    return summary
  }

  exception(source: string, event: string, error: unknown, detail?: Record<string, unknown>): void {
    const message = error instanceof Error ? error.message : String(error)
    this.log('error', source, event, message || '未知错误', {
      ...detail,
      error,
    })
  }

  /** 已排队的日志都写完（或写失败）时兑现；进程马上要退出时用，免得最后几条留在半路。 */
  idle(): Promise<void> {
    return this.runExclusive(() => Promise.resolve())
  }

  private archivePath(index: number): string {
    return `${this.filePath}.${index}`
  }

  private async append(line: string): Promise<void> {
    ensureSafeDataDirectory(this.directory, '运行日志目录')
    const lineBytes = Buffer.byteLength(line, 'utf8')
    let currentBytes = 0
    if (assertSafeDataFile(this.filePath, '运行日志文件')) {
      currentBytes = (await fs.promises.stat(this.filePath)).size
    }
    if (currentBytes > 0 && currentBytes + lineBytes > this.maxFileBytes) {
      // 轮转后每个路径指向的都是另一个文件，指纹本来也会失配；这里顺手清掉，
      // 免得被挤掉的那一份归档白占内存。
      this.parsedFiles.clear()
      if (this.archiveCount > 0) {
        await removeIfPresent(this.archivePath(this.archiveCount))
        for (let index = this.archiveCount - 1; index >= 1; index -= 1) {
          await renameIfPresent(this.archivePath(index), this.archivePath(index + 1))
        }
        await renameIfPresent(this.filePath, this.archivePath(1))
      } else {
        await removeIfPresent(this.filePath)
      }
    }
    await appendSafeUtf8File(this.filePath, line, '运行日志文件')
  }

  /** append() 的同步版，同一套检查和轮转；只在退出那一拍、队列空着的时候用（见 writeSynchronouslyFromNowOn）。 */
  private appendSync(line: string): void {
    ensureSafeDataDirectory(this.directory, '运行日志目录')
    const lineBytes = Buffer.byteLength(line, 'utf8')
    let currentBytes = 0
    if (assertSafeDataFile(this.filePath, '运行日志文件')) {
      currentBytes = fs.statSync(this.filePath).size
    }
    if (currentBytes > 0 && currentBytes + lineBytes > this.maxFileBytes) {
      this.parsedFiles.clear()
      if (this.archiveCount > 0) {
        removeSafeDataFileSync(this.archivePath(this.archiveCount), '运行日志文件')
        for (let index = this.archiveCount - 1; index >= 1; index -= 1) {
          renameIfPresentSync(this.archivePath(index), this.archivePath(index + 1))
        }
        renameIfPresentSync(this.filePath, this.archivePath(1))
      } else {
        removeSafeDataFileSync(this.filePath, '运行日志文件')
      }
    }
    appendSafeUtf8FileSync(this.filePath, line, '运行日志文件')
  }

  private runExclusive<T>(task: () => Promise<T>): Promise<T> {
    for (const group of this.repeats.values()) this.flushRepeat(group)
    // Reads and clears share the write queue so an in-flight append can never
    // rotate or truncate a file while it is being read.
    this.queuedTasks += 1
    // 先减计数再兑现：等 idle() 的人醒来时，计数已经回到 0。
    const result = this.writeQueue.then(task).finally(() => { this.queuedTasks -= 1 })
    this.writeQueue = result.then(() => undefined, () => undefined)
    return result
  }

  private readSummary(): Promise<RuntimeLogFileSummary> {
    return this.runExclusive(async () => {
      const parts: RuntimeLogFileSummary[] = []
      const files = [
        ...Array.from({ length: this.archiveCount }, (_, index) => this.archivePath(this.archiveCount - index)),
        this.filePath,
      ]
      for (const filePath of files) {
        try {
          const fingerprint = await fingerprintLogFile(filePath)
          if (fingerprint === null) {
            this.parsedFiles.delete(filePath)
            continue
          }
          const cached = this.parsedFiles.get(filePath)
          if (cached && cached.fingerprint === fingerprint) {
            parts.push(cached.summary)
            continue
          }
          const content = await readSafeUtf8File(
            filePath,
            '运行日志文件',
            this.maxFileBytes + MAX_TEXT_LENGTH * 4,
          )
          if (content === null) {
            this.parsedFiles.delete(filePath)
            continue
          }
          const summary = parseRuntimeLogFile(content, this.pendingEntries)
          // 读完再对一次指纹：只有确实没变过的那一份才值得留下来复用。
          if (await fingerprintLogFile(filePath) === fingerprint) {
            this.parsedFiles.set(filePath, { fingerprint, summary })
          } else {
            this.parsedFiles.delete(filePath)
          }
          parts.push(summary)
        } catch (error) {
          this.parsedFiles.delete(filePath)
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
          // One unreadable file must not take down the whole log page.
          const timestamp = this.now().toISOString()
          const entry: RuntimeLogEntry = {
            id: `${timestamp}:${process.pid}:${this.sequence += 1}`,
            timestamp,
            level: 'warn',
            source: 'runtime-log',
            event: 'read-failed',
            message: this.localLogText()(`无法读取日志文件 ${path.basename(filePath)}：${
              error instanceof Error ? error.message : String(error)
            }`),
            detail: null,
          }
          this.pendingEntries.add(entry)
          parts.push({
            entries: [entry],
            nonDebugEntries: [entry],
            total: 1,
            counts: { ...emptyCounts(), warn: 1 },
            sources: [entry.source],
            sizeBytes: 0,
          })
        }
      }
      const unsaved = this.unsavedSummary()
      if (!unsaved) return mergeSummaries(parts)
      const merged = mergeSummaries([...parts, unsaved])
      // 写失败可能时好时坏，内存里这几条要按时间插回去，不能一律排在最后。
      merged.entries.sort((left, right) => left.timestamp.localeCompare(right.timestamp))
      merged.nonDebugEntries.sort((left, right) => left.timestamp.localeCompare(right.timestamp))
      return merged
    })
  }

  /**
   * `excludeDebug` 只影响附带的条目：总数与分级计数照旧按全部日志算，文件里
   * 的调试级记录也照旧留着。
   */
  async snapshot(limit = 1_000, options: { excludeDebug?: boolean; redactor?: BundleRedactor } = {}): Promise<RuntimeLogSnapshot> {
    const safeLimit = Number.isInteger(limit) ? Math.min(Math.max(limit, 1), MAX_SNAPSHOT_LIMIT) : 1_000
    const summary = await this.readSummary()
    const candidates = options.excludeDebug ? summary.nonDebugEntries : summary.entries
    const selected = candidates.slice(-safeLimit).reverse()
    const safeText = createLogText(() => options.redactor ?? createRuntimeFeedbackRedactor(this.feedbackContext(true)))
    const sources = new Set(summary.sources.map((source) => logSource(source, safeText)))
    return {
      generatedAt: this.now().toISOString(),
      directory: this.directory,
      filePath: this.filePath,
      sizeBytes: summary.sizeBytes,
      total: summary.total,
      truncated: summary.total > selected.length,
      counts: summary.counts,
      sources: [...sources].sort((left, right) => left.localeCompare(right)),
      currentProcessId: process.pid,
      startedAt: this.startedAt,
      entries: selected.map((entry) => this.pendingEntries.has(entry) ? normalizeEntry(entry, safeText) : entry),
      ...(this.writeFailure ? {
        writeFailure: {
          reason: this.writeFailure.reason,
          lostEntries: this.writeFailure.lostEntries,
          firstFailedAt: this.writeFailure.firstFailedAt,
        },
      } : {}),
    }
  }

  clear(): Promise<void> {
    // 在入队时划界，clear 返回之前新写的同类错误属于下一批。
    this.firstWrite = undefined
    for (const group of this.repeats.values()) clearTimeout(group.timer)
    this.repeats.clear()
    return this.runExclusive(async () => {
      this.parsedFiles.clear()
      this.unsavedEntries.length = 0
      this.writeFailure = null
      await Promise.all([
        removeIfPresent(this.filePath),
        ...Array.from({ length: this.archiveCount }, (_, index) => removeIfPresent(this.archivePath(index + 1))),
      ])
    })
  }

  /**
   * `maxLength` 是整份报告的字符上限（预览要整段送进渲染层）。超了不报错：从最旧
   * 的日志开始丢，直到装得下，并在开头写明只附了最近几条——报告最需要的时候往往
   * 正是日志最多的时候，用户手里也没有「减少日志」这个动作。只有日志以外的部分
   * 就已经超限时才报错。
   */
  async captureFeedbackReport(
    limit = 600,
    maxLength = Number.POSITIVE_INFINITY,
    /** 一条日志怎么写成一行。不给就照原样写（经典界面的报告）。 */
    describeEntry?: (entry: RuntimeLogEntry) => string,
    /** 1.0 生成同一份报告已读过配置，用同一批值复核。 */
    knownSecrets?: readonly string[],
  ): Promise<{ text: string; entries: number }> {
    // 调试级主要是每次 IPC 读取的耗时记录，开着加速页一个下午就能有上千条，
    // 按条数取最近 600 条时会把登录、写 Key、拉起工具这些真正有用的记录挤出去。
    // 报告里默认不附，本机日志文件照留。
    const context = this.feedbackContext(knownSecrets !== undefined)
    const secrets = knownSecrets ?? context?.secrets
    const redactor = createRuntimeFeedbackRedactor(context, secrets)
    const snapshot = await this.snapshot(limit, { excludeDebug: true, redactor })
    const debugOmitted = snapshot.counts.debug > 0
    const writeFailure = this.writeFailure
    const accountLine = this.readAccountLine()
    const localGeneratedAt = formatFeedbackLocalTime(new Date(snapshot.generatedAt))
    const headLines = (attached: number, sizeTrimmed: boolean) => [
      `${this.appName} 反馈与诊断`,
      `生成时间: ${snapshot.generatedAt}`,
      // 字照 D61 逐字，冒号用的是单子上的中文冒号。
      `生成时间（本机）：${localGeneratedAt}`,
      `应用版本: ${this.appVersion}`,
      ...(accountLine ? [accountLine] : []),
      `运行模式: ${this.packaged ? 'packaged' : 'development'}`,
      `系统: ${process.platform} ${os.release()} ${process.arch}`,
      `Electron: ${process.versions.electron ?? 'unknown'}`,
      // 这是 Electron 自带的那份 Node，不是用户装的；原来叫「Node.js」，客服
      // 和用户都会把它当成系统里的 Node 版本。系统 Node 在下面「运行环境」段。
      `软件内置 Node: ${process.versions.node}`,
      `日志条数: ${snapshot.total}${snapshot.truncated || sizeTrimmed
        ? `（附最近 ${attached} 条${debugOmitted ? `，调试级 ${snapshot.counts.debug} 条未附` : ''}）`
        : ''}`,
      ...(sizeTrimmed ? [`日志已截断: 报告超过大小上限，只保留最近 ${attached} 条`] : []),
      `日志目录: ${snapshot.directory}`,
      ...(writeFailure ? [
        `日志写入失败: 本次启动有 ${writeFailure.lostEntries} 条没写进日志文件（${writeFailure.reason}，`
          + `${redactor.text(writeFailure.detail)}），下面附的是软件内存里留下的`,
      ] : []),
    ]
    const sections: string[] = []
    const host = await this.describeSectionLines(this.describeHost, redactor)
    if (host.length) sections.push('', '运行环境:', ...host)
    const environment = await this.describeSectionLines(this.describeEnvironment, redactor)
    if (environment.length) sections.push('', '工具与配置:', ...environment)
    const selfCheck = await this.describeSectionLines(this.describeSelfCheck, redactor, secrets)
    if (selfCheck.length) sections.push('', '最近一次自检:', ...selfCheck)
    sections.push('', '运行日志:')
    // 详情序列化、各段拼接后还可能有单条记录过不了复核。只替换这一条，
    // 不能跳过下面对完整报告（含报告头、自检、截断后版本）的核对。
    const checkedLine = (line: string) => redactor.isClean(line) ? line : '已隐去'
    // Newest first, so trimming keeps a prefix; printed oldest first below.
    const logLines = snapshot.entries.map((entry) => {
      // 来源和事件会用斜杠相连。先分开处理，避免拼好以后路径的开头已变成普通文字。
      const source = redactor.text(entry.source)
      const event = redactor.text(entry.event)
      const timestamp = redactor.text(entry.timestamp)
      const message = redactor.text(entry.message)
      const detail = entry.detail ? redactor.value(entry.detail) : null
      if (describeEntry) {
        // 格式化函数也会缩短日志。不能把缓存里的原文交给它，也不能让改写过的来源碰巧进入正文白名单。
        const formatted = describeEntry({
          ...entry, id: redactor.text(entry.id), timestamp, event, message,
          source: canIncludeLogMessage(entry.source) || source === entry.source ? entry.source : '[REDACTED]',
          detail: isRecord(detail) ? detail : null,
        })
        return checkedLine(redactor.text(formatted))
      }
      return checkedLine(`[${timestamp}] [${entry.level.toUpperCase()}] [${source}/${event}] ${message}${detail ? ` ${JSON.stringify(detail)}` : ''}`)
    })
    // 恢复页直接把 feedbackReport 写进导出文件，不经过经典界面的预览和复制通道。
    // 在这里核对整份成品，覆盖报告头、环境说明以及调用方提供的日志格式。
    const render = (head: string[], kept: string[]) => redactReportText(redactor, `${[...head, ...sections, ...[...kept].reverse()].join('\n')}\n`)
    const full = render(headLines(logLines.length, false), logLines)
    if (full.length <= maxLength) return { text: full, entries: snapshot.total }
    // The notice's own digit count only shrinks as entries are dropped, so
    // sizing it with the untrimmed count keeps the budget conservative.
    const fixedLength = render(headLines(logLines.length, true), []).length
    if (fixedLength > maxLength) {
      throw new Error('反馈报告过大，请在「反馈与客服」页点击「打开日志文件夹」查看出错时间，只向客服描述问题和时间，请勿发送原始日志')
    }
    let budget = maxLength - fixedLength
    let kept = 0
    for (const line of logLines) {
      // Each kept line adds itself plus one joining newline.
      if (line.length + 1 > budget) break
      budget -= line.length + 1
      kept += 1
    }
    return { text: render(headLines(kept, true), logLines.slice(0, kept)), entries: snapshot.total }
  }

  /**
   * 取不到就算了：反馈报告本身（尤其是运行日志）比这几行重要得多，所以给一个
   * 总预算，超时或抛错都退回一行说明，报告照常生成。每段各自计时，一段超时不
   * 影响另一段。
   */
  private readAccountLine(): string | null {
    if (!this.describeAccount) return null
    try {
      return buildFeedbackAccountLine(this.describeAccount())
    } catch {
      // 读不到登录态时这一行不出，报告照常生成。
      return null
    }
  }

  private async describeSectionLines(describe: RuntimeSelfCheckDescriber | null, redactor: BundleRedactor, secrets?: readonly string[]): Promise<string[]> {
    if (!describe) return []
    let timer: NodeJS.Timeout | undefined
    try {
      const timedOut = Symbol('timeout')
      const lines = await Promise.race([
        Promise.resolve().then(() => describe(secrets)),
        new Promise<typeof timedOut>((resolve) => {
          timer = setTimeout(() => resolve(timedOut), this.environmentTimeoutMs)
        }),
      ])
      if (lines === timedOut) return [`${ENVIRONMENT_UNREADABLE}（读取超时）`]
      return lines.map((line) => redactor.text(line, MAX_TEXT_LENGTH)).filter((line) => line.length > 0)
    } catch (error) {
      if (error instanceof ReportPrivacyError) throw error
      return [ENVIRONMENT_UNREADABLE]
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  async feedbackReport(limit = 600): Promise<string> {
    return (await this.captureFeedbackReport(limit)).text
  }
}
