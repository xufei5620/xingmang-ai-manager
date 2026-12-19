import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { promises as fsPromises } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  CodexSessionsService,
  type CodexSessionDeleteResult,
  type CodexSessionDetail,
  type CodexSessionSummary,
  type CodexSessionsCapabilities,
} from './codex-sessions'
import { mapWithConcurrency } from './async-map'
import { DirectoryEntryLimitError, readDirectoryEntries } from './bounded-directory'
import { isRetiredProviderId } from './catalog'
import type {
  ProviderSessionProbeCacheWarning,
  ProviderSessionProbeState,
} from './provider-session-probe-cache'
import { ProviderSessionProbeCache } from './provider-session-probe-cache'
import {
  createSessionActivityTracker,
  observeClaudeActivity,
  type SessionTurnActivity,
} from './session-activity'
import { exportSessionMarkdown, sessionMarkdownFileName } from './session-markdown-export'
import { goneReadErrorCodes, readErrorCode, retryTransientRead } from './session-read-retry'

export const providerSessionProviders = ['codex', 'claude', 'gemini', 'grok'] as const

export type ProviderSessionProvider = (typeof providerSessionProviders)[number]

// 下线的工具（Gemini CLI）不再列它的对话记录，记录本身留在客户电脑上。类型里照旧有它：
// 旧回滚界面按四家取统计数。
export const listedProviderSessionProviders: readonly ProviderSessionProvider[] = providerSessionProviders
  .filter((provider) => !isRetiredProviderId(provider))

export interface ProviderSessionCapability {
  provider: ProviderSessionProvider
  available: boolean
  readable: boolean
  /**
   * 这一轮有记录没读出来：记录目录或其中某个文件夹系统不让读（安全软件、权限），超过上限没列全，
   * 或者 Codex 的记录库读不了。一时读不了的已经自己再读过，读的时候被删掉的不算。跟「没有记录目录」
   * 分开：那个是没装过、没用过。缺省 = 读全了（旧行为）。
   */
  readFailed?: boolean
  readonly: boolean
  source: 'sqlite-jsonl' | 'jsonl' | 'json-jsonl'
  reason: string
  operations: {
    list: boolean
    detail: boolean
    exportMarkdown: boolean
    archive: boolean
    restore: boolean
    /** 彻底删除这台电脑上的记录文件。缺省 = 不能删（旧行为）。 */
    delete?: boolean
  }
}

export interface ProviderSessionSummary {
  id: string
  provider: ProviderSessionProvider
  nativeId: string
  title: string
  cwd: string
  model: string
  archived: boolean
  readonly: boolean
  createdAt: number | null
  updatedAt: number | null
  messageCount: number | null
  sourcePath: string
  detailAvailable: boolean
  /** 列表读取原文时出错，打开详情时可以再试。缺省时仍按 detailAvailable 判断有没有原文。 */
  detailReadFailed?: boolean
  /**
   * 这条记录的工作目录现在还在不在。只有 `list()` 会填，而且只填当前这一页；
   * 缺省（未记录文件夹的老记录、或别的入口拿到的摘要）表示没查过，界面按
   * 「不知道」处理，不因此置灰任何按钮。
   */
  cwdExists?: boolean
}

export interface ProviderSessionMessage {
  role: string
  text: string
  timestamp: string | null
  /**
   * 只挂在一轮里最后一条 AI 回复上：这一轮跑了哪些命令（只有程序名）、改了哪些文件（只有文件名）。
   * 只有详情会填，目前读得出的是 Claude Code 和 Codex。缺省 = 这一轮没有，或这家工具读不出（旧行为）。
   */
  activity?: SessionTurnActivity
}

export interface ProviderSessionMessageStats {
  total: number
  user: number
  assistant: number
  system: number
  other: number
  invalidLines: number
}

export interface ProviderSessionDetail {
  session: ProviderSessionSummary
  messages: ProviderSessionMessage[]
  messageStats: ProviderSessionMessageStats
  messagesTruncated: boolean
  sourceTruncated: boolean
}

export interface ProviderSessionListQuery {
  provider?: ProviderSessionProvider | 'all'
  search?: string
  /**
   * 记录页「同时搜索对话内容」：标题、文件夹、模型都对不上的，再翻最近一批对话的内容。
   * 缺省 = 只比对标题、文件夹、模型（旧行为）。
   */
  searchContent?: boolean
  page?: number
  pageSize?: number
  /**
   * true = 只是换了搜索词、工具或页码：几秒内刚扫过一遍的话直接拿那份重新筛、分页，
   * 不再把各工具的会话文件夹从头扫一遍（R-3）。缺省 = 每次现扫（旧行为）。
   */
  reuseRecentScan?: boolean
}

export interface ProviderSessionPage {
  items: ProviderSessionSummary[]
  total: number
  page: number
  pageSize: number
  pages: number
  stats: {
    total: number
    byProvider: Record<ProviderSessionProvider, number>
  }
  capabilities: Record<ProviderSessionProvider, ProviderSessionCapability>
}

/** 「继续对话」按记录接上那一条要的两样，见 ProviderSessionsService.resolveResumeTarget。 */
export interface ProviderSessionResumeTarget {
  /** 这条对话当时在哪个文件夹里跑的。 */
  workspace: string
  /** 交给命令行的对话编号（裸 UUID）；认不出时为 null，「继续对话」就不打开（#2375 R8）。 */
  sessionId: string | null
}

export interface ProviderSessionExportResult {
  id: string
  provider: ProviderSessionProvider
  outputPath: string
  messages: number
  truncated: boolean
}

export interface ProviderSessionDeleteResult {
  id: string
  provider: ProviderSessionProvider
  deletedFiles: number
}

export interface CodexSessionReader extends Pick<CodexSessionsService, 'findById' | 'listMetadata' | 'availableRollouts'> {
  capabilities(): CodexSessionsCapabilities
  detail(sessionId: string): Promise<CodexSessionDetail>
  exportMarkdown(sessionId: string, destinationPath: string): Promise<{
    sessionId: string
    outputPath: string
    messages: number
    truncated?: boolean
  }>
  delete(sessionId: string): Promise<CodexSessionDeleteResult>
  /** 缺省 = 这份读取器不会翻内容，Codex 的记录就只按标题搜（旧行为）。 */
  contentMatches?(sessionId: string, needle: string, maxBytes: number): Promise<boolean>
}

export interface ProviderSessionsOptions {
  codexService?: CodexSessionReader
  codexHome?: string
  claudeProjectsRoot?: string
  geminiTmpRoot?: string
  grokSessionsRoot?: string
  listProbeBytes?: number
  maxTranscriptBytes?: number
  maxJsonLineBytes?: number
  maxFilesPerProvider?: number
  /** Omitted keeps the probe cache memory-only, as it was before 0.2.9. */
  probeCacheFile?: string
  onProbeCacheWarning?: (warning: ProviderSessionProbeCacheWarning) => void
  /** Clock for the recent-scan reuse window; omitted uses Date.now. */
  now?: () => number
}

interface ProviderRoots {
  claude: string
  gemini: string
  grok: string
}

interface SourceCandidate {
  provider: Exclude<ProviderSessionProvider, 'codex'>
  keyPath: string
  sourcePath: string
  summaryPath?: string
}

interface DiscoveryResult {
  files: string[]
  skipped: number
  errors: number
  /** 到了上限就停下，后面的没列进来。 */
  truncated: boolean
}

/** 一个工具扫一遍的结果：它的全部会话，外部工具另记扫完时会话目录还在不在。 */
interface ProviderSweep {
  items: ProviderSessionSummary[]
  available: boolean
  codexCapability?: ProviderSessionCapability
  /** 有记录没读出来（见 ProviderSessionCapability.readFailed）。这样的一轮不留给下一次请求。 */
  incomplete?: boolean
  /** 探测时另存的摘要恰好被移走。没有丢对话，不提示失败，但下一次要重新找摘要。 */
  summaryChanged?: boolean
}

interface ProviderSweepEntry {
  promise: Promise<ProviderSweep>
  /** 扫完的时刻；还在扫时是 null。 */
  settledAt: number | null
}

/** 只活在这一次查询内。同一条正文搜索查过，分页就不重查；下次查时文件可能已经变了。 */
interface RolloutChecks {
  known: Map<string, boolean>
  blocked: Set<string>
  failed: boolean
}

interface JsonLineScanResult {
  invalidLines: number
  sourceTruncated: boolean
}

interface MessageReadResult {
  messages: ProviderSessionMessage[]
  stats: ProviderSessionMessageStats
  sourceTruncated: boolean
  retainedTextTruncated: boolean
}

type ProbeState = ProviderSessionProbeState

type MessageConsumer = (message: ProviderSessionMessage) => void | Promise<void>

const DEFAULT_PAGE_SIZE = 20
const MAX_PAGE_SIZE = 100
const DEFAULT_LIST_PROBE_BYTES = 512 * 1024
const DEFAULT_MAX_TRANSCRIPT_BYTES = 128 * 1024 * 1024
const DEFAULT_MAX_JSON_LINE_BYTES = 8 * 1024 * 1024
const DEFAULT_MAX_FILES = 50_000
const MAX_DISCOVERY_ENTRIES = 500_000
const DETAIL_MESSAGE_LIMIT = 250
const MESSAGE_TEXT_LIMIT = 24_000
const MAX_PROBE_CACHE_ENTRIES = 10_000
// 「同时搜索对话内容」只翻最近这么多条，每条只读开头这么多：不建索引、不常驻，客户点一下
// 勾就要等的事，得在几秒内翻完。更早的、更长的照旧只按标题找得到。
const CONTENT_SEARCH_SESSION_LIMIT = 100
const CONTENT_SEARCH_BYTE_LIMIT = 16 * 1024 * 1024
const CONTENT_SEARCH_CONCURRENCY = 4
// 翻页、切回这一页都会再搜一遍；同一条记录没变、搜的词也没变时直接用上次的结论。
const MAX_CONTENT_SEARCH_CACHE_ENTRIES = 2_000

// Thrown out of a message consumer to stop reading a transcript at the first
// match; scanJsonLines closes the file in its finally block on the way out.
const contentFound = new Error('content found')

// 会话页换搜索词、换工具、翻页时，扫完不到这么久的那份直接拿来筛（R-3）。进页、再显示、
// 点重新加载都不带 reuseRecentScan，照旧现扫，所以这里只管一次搜索、翻页的那十几秒。
const RECENT_SCAN_REUSE_MS = 10_000

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function asNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function positiveInteger(value: number | undefined, fallback: number, maximum: number): number {
  if (!Number.isInteger(value) || (value ?? 0) < 1) return fallback
  return Math.min(value as number, maximum)
}

function normalizePath(filePath: string): string {
  let normalized = filePath
  if (process.platform === 'win32') {
    if (/^\\\\\?\\UNC\\/i.test(normalized)) normalized = `\\\\${normalized.slice(8)}`
    else if (/^\\\\\?\\/i.test(normalized)) normalized = normalized.slice(4)
  }
  const resolved = path.resolve(normalized)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function isInside(parentPath: string, childPath: string): boolean {
  const relative = path.relative(normalizePath(parentPath), normalizePath(childPath))
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
}

function stableSessionId(provider: Exclude<ProviderSessionProvider, 'codex'>, root: string, keyPath: string): string {
  let relative = path.relative(root, keyPath).split(path.sep).join('/')
  if (process.platform === 'win32') relative = relative.toLowerCase()
  return `${provider}:${createHash('sha256').update(relative).digest('hex')}`
}

function cleanText(value: string, maximum = 160): string {
  const cleaned = value.replace(/\s+/g, ' ').trim()
  return cleaned.length > maximum ? `${cleaned.slice(0, maximum)}…` : cleaned
}

function messageText(value: unknown, depth = 0): string {
  if (depth > 4) return ''
  if (typeof value === 'string') return value
  if (Array.isArray(value)) {
    return value.map((item) => messageText(item, depth + 1)).filter(Boolean).join('\n')
  }
  const record = asRecord(value)
  if (!record) return ''
  if (typeof record.text === 'string') return record.text
  if (typeof record.input_text === 'string') return record.input_text
  if (typeof record.output_text === 'string') return record.output_text
  if (record.type === 'tool_use' || record.type === 'tool_result' || record.type === 'thinking') return ''
  if ('content' in record) return messageText(record.content, depth + 1)
  return ''
}

function timestampMilliseconds(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value < 10_000_000_000 ? value * 1000 : value
  }
  if (typeof value !== 'string' || !value.trim()) return null
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : null
}

function isoTimestamp(value: unknown): string | null {
  const milliseconds = timestampMilliseconds(value)
  return milliseconds === null ? null : new Date(milliseconds).toISOString()
}

function truncateMessageText(text: string): string {
  const trimmed = text.trim()
  return trimmed.length > MESSAGE_TEXT_LIMIT ? `${trimmed.slice(0, MESSAGE_TEXT_LIMIT)}\n…` : trimmed
}

function emptyMessageStats(): ProviderSessionMessageStats {
  return { total: 0, user: 0, assistant: 0, system: 0, other: 0, invalidLines: 0 }
}

function recordMessage(stats: ProviderSessionMessageStats, message: ProviderSessionMessage): void {
  stats.total += 1
  if (message.role === 'user') stats.user += 1
  else if (message.role === 'assistant') stats.assistant += 1
  else if (message.role === 'system' || message.role === 'developer') stats.system += 1
  else stats.other += 1
}

function normalizeRole(role: string, provider: ProviderSessionProvider): string {
  const normalized = role.toLowerCase()
  if (normalized === 'user' || normalized === 'human') return 'user'
  if (normalized === 'assistant' || normalized === 'gemini' || normalized === 'claude' || normalized === 'grok') {
    return 'assistant'
  }
  if (normalized === 'system' || normalized === 'developer' || normalized === 'info' || normalized === 'error') {
    return normalized === 'developer' ? 'developer' : 'system'
  }
  return normalized || provider
}

function statTimestamp(stat: fs.Stats, kind: 'created' | 'updated'): number | null {
  const value = kind === 'created' ? stat.birthtimeMs : stat.mtimeMs
  return Number.isFinite(value) && value > 0 ? value : null
}

/**
 * 列记录时看记录目录在不在。没有这个目录（没用过这个工具）回 false；在、但系统不让看
 * （安全软件、权限）就报错，不能当成「没有记录」。
 */
async function sessionRootExists(root: string): Promise<boolean> {
  try {
    const info = await retryTransientRead(() => fsPromises.lstat(root))
    return info.isDirectory() && !info.isSymbolicLink()
  } catch (error) {
    if (goneReadErrorCodes.has(readErrorCode(error))) return false
    throw new Error('无法读取本地会话目录')
  }
}

async function existingDirectory(root: string): Promise<boolean> {
  try {
    const info = await fsPromises.lstat(root)
    return info.isDirectory() && !info.isSymbolicLink()
  } catch {
    return false
  }
}

/**
 * 「继续对话」要用的那个工作目录还在不在。判断条件和主进程真正打开工具时的
 * 那一处（provider-launch-service.ts 的 launchProviderOperation）逐字对齐：跟随符号
 * 链接、只认目录。对不齐的话界面要么把一颗其实按得动的按钮置灰，要么反过来
 * 留一颗按下去必报错的按钮。
 */
async function workspaceDirectoryExists(target: string): Promise<boolean> {
  try {
    const info = await fsPromises.stat(target)
    return info.isDirectory()
  } catch {
    // 权限不足、路径被占、盘符掉了——用户的处境都是「这条接不上」，
    // 和目录真被删掉没有区别，所以一律当作不存在。
    return false
  }
}

/**
 * 给一页记录补上工作目录的存在性。**只在分页切片之后调用**：一页最多 100 条，
 * 一条一次 stat，重复目录只查一次。结果也**不进探测缓存**——缓存的指纹认的是
 * 会话文件本身，目录却可能下一秒就被删掉或恢复，缓存住就会一直显示旧状态。
 */
export async function annotateWorkspaceExistence(
  items: readonly ProviderSessionSummary[],
  exists: (target: string) => Promise<boolean> = workspaceDirectoryExists,
): Promise<ProviderSessionSummary[]> {
  const checked = new Map<string, Promise<boolean>>()
  return Promise.all(items.map(async (item) => {
    const target = item.cwd.trim()
    // 没记录过文件夹的老记录本来就没有「继续对话」，不值得为它做一次 stat。
    if (target === '') return item
    let pending = checked.get(target)
    if (!pending) {
      pending = exists(target)
      checked.set(target, pending)
    }
    return { ...item, cwdExists: await pending }
  }))
}

async function safeRegularFileStat(filePath: string): Promise<fs.Stats> {
  const info = await fsPromises.lstat(filePath)
  if (!info.isFile() || info.isSymbolicLink() || info.nlink > 1) {
    throw new Error('会话源不是单链接普通文件')
  }
  return info
}

interface OpenedSafeRegularFile {
  handle: fs.promises.FileHandle
  stat: fs.Stats
}

async function openSafeRegularFile(filePath: string): Promise<OpenedSafeRegularFile> {
  const handle = await fsPromises.open(filePath, 'r')
  try {
    const [handleInfo, pathInfo, realPath] = await Promise.all([
      handle.stat(),
      fsPromises.lstat(filePath),
      fsPromises.realpath(filePath),
    ])
    if (
      !handleInfo.isFile()
      || !pathInfo.isFile()
      || pathInfo.isSymbolicLink()
      || handleInfo.nlink > 1
      || pathInfo.nlink > 1
    ) {
      throw new Error('会话源不是单链接普通文件')
    }
    if (handleInfo.dev !== pathInfo.dev || handleInfo.ino !== pathInfo.ino) {
      throw new Error('会话源在打开期间发生变化')
    }
    if (normalizePath(realPath) !== normalizePath(filePath)) {
      throw new Error('会话源经过了符号链接或目录联接')
    }
    return { handle, stat: handleInfo }
  } catch (error) {
    await handle.close().catch(() => undefined)
    throw error
  }
}

async function readOpenedUtf8File(
  opened: OpenedSafeRegularFile,
  byteLimit: number,
): Promise<string> {
  if (opened.stat.size > byteLimit) throw new Error('会话 JSON 文件超过安全读取上限')
  const buffer = Buffer.allocUnsafe(opened.stat.size)
  let offset = 0
  while (offset < buffer.length) {
    const { bytesRead } = await opened.handle.read(buffer, offset, buffer.length - offset, offset)
    if (bytesRead === 0) break
    offset += bytesRead
  }
  const after = await opened.handle.stat()
  if (after.size !== opened.stat.size) throw new Error('会话 JSON 文件在读取过程中发生变化')
  return buffer.subarray(0, offset).toString('utf8')
}

async function discoverFiles(
  root: string,
  accept: (filePath: string) => boolean,
  maximum: number,
): Promise<DiscoveryResult> {
  if (!await sessionRootExists(root)) return { files: [], skipped: 0, errors: 0, truncated: false }
  const realRoot = await retryTransientRead(() => fsPromises.realpath(root))
  const rootInfo = await retryTransientRead(() => fsPromises.lstat(root))
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) {
    return { files: [], skipped: 0, errors: 1, truncated: false }
  }
  const pending = [realRoot]
  const visitedDirectories = new Set([normalizePath(realRoot)])
  const files: string[] = []
  const maximumEntries = Math.min(Math.max(maximum * 4, 10_000), MAX_DISCOVERY_ENTRIES)
  let inspectedEntries = 0
  let skipped = 0
  let errors = 0
  let truncated = false
  // 到了上限就停下、交出已经找到的：以前是整个工具的记录一条都不列。上限本身不放宽。
  discovery: while (pending.length > 0) {
    const directory = pending.pop() as string
    let entries: fs.Dirent[]
    try {
      const remaining = maximumEntries - inspectedEntries
      if (remaining < 1) throw new DirectoryEntryLimitError('会话目录', maximumEntries)
      entries = await retryTransientRead(() => readDirectoryEntries(directory, remaining, '会话目录'))
      inspectedEntries += entries.length
    } catch (error) {
      if (error instanceof DirectoryEntryLimitError) {
        truncated = true
        break
      }
      if (!goneReadErrorCodes.has(readErrorCode(error))) errors += 1
      continue
    }
    for (const entry of entries) {
      const candidate = path.join(directory, entry.name)
      if (entry.isSymbolicLink()) {
        skipped += 1
        continue
      }
      if (entry.isDirectory()) {
        try {
          const realDirectory = await retryTransientRead(() => fsPromises.realpath(candidate))
          if (!isInside(realRoot, realDirectory)) {
            skipped += 1
            continue
          }
          const key = normalizePath(realDirectory)
          if (visitedDirectories.has(key)) {
            skipped += 1
            continue
          }
          visitedDirectories.add(key)
          pending.push(realDirectory)
        } catch (error) {
          if (!goneReadErrorCodes.has(readErrorCode(error))) errors += 1
        }
        continue
      }
      if (!entry.isFile() || !accept(candidate)) continue
      let realPath: string
      let fileInfo: fs.Stats
      try {
        realPath = await retryTransientRead(() => fsPromises.realpath(candidate))
        fileInfo = await retryTransientRead(() => fsPromises.lstat(candidate))
      } catch (error) {
        if (!goneReadErrorCodes.has(readErrorCode(error))) errors += 1
        continue
      }
      if (!fileInfo.isFile() || fileInfo.isSymbolicLink() || fileInfo.nlink > 1) {
        skipped += 1
        continue
      }
      if (!isInside(realRoot, realPath)) {
        skipped += 1
        continue
      }
      if (files.length >= maximum) {
        truncated = true
        break discovery
      }
      files.push(realPath)
    }
  }
  files.sort((left, right) => left.localeCompare(right))
  return { files, skipped, errors, truncated }
}

async function scanJsonLines(
  filePath: string,
  byteLimit: number,
  lineLimit: number,
  onValue: (value: unknown) => void | Promise<void>,
): Promise<JsonLineScanResult> {
  const opened = await openSafeRegularFile(filePath)
  try {
    const sourceTruncated = opened.stat.size > byteLimit
    const end = Math.min(opened.stat.size, byteLimit) - 1
    if (end < 0) return { invalidLines: 0, sourceTruncated: false }
    const stream = opened.handle.createReadStream({
      encoding: 'utf8',
      start: 0,
      end,
      highWaterMark: 64 * 1024,
      autoClose: false,
    })
    let pending = ''
    let dropping = false
    let oversizedLine = false
    let invalidLines = 0

    const consumeLine = async (line: string): Promise<void> => {
      const trimmed = line.replace(/\r$/, '').trim()
      if (!trimmed) return
      let parsed: unknown
      try {
        parsed = JSON.parse(trimmed) as unknown
      } catch {
        invalidLines += 1
        return
      }
      await onValue(parsed)
    }

    for await (const rawChunk of stream) {
      const chunk = rawChunk as string
      let start = 0
      for (let index = 0; index < chunk.length; index += 1) {
        if (chunk.charCodeAt(index) !== 10) continue
        const segment = chunk.slice(start, index)
        start = index + 1
        if (dropping) {
          dropping = false
          continue
        }
        if (Buffer.byteLength(pending + segment, 'utf8') > lineLimit) {
          pending = ''
          oversizedLine = true
          invalidLines += 1
          continue
        }
        await consumeLine(pending + segment)
        pending = ''
      }
      const remainder = chunk.slice(start)
      if (dropping) continue
      if (Buffer.byteLength(pending + remainder, 'utf8') > lineLimit) {
        pending = ''
        dropping = true
        oversizedLine = true
        invalidLines += 1
      } else {
        pending += remainder
      }
    }
    if (!sourceTruncated && !dropping && pending) await consumeLine(pending)
    const after = await opened.handle.stat()
    const changedDuringRead = after.size !== opened.stat.size || after.mtimeMs !== opened.stat.mtimeMs
    return { invalidLines, sourceTruncated: sourceTruncated || oversizedLine || changedDuringRead }
  } finally {
    await opened.handle.close()
  }
}

async function readJsonBounded(filePath: string, byteLimit: number): Promise<{
  value: unknown | null
  invalidLines: number
  sourceTruncated: boolean
}> {
  const opened = await openSafeRegularFile(filePath)
  try {
    if (opened.stat.size > byteLimit) return { value: null, invalidLines: 0, sourceTruncated: true }
    const content = await readOpenedUtf8File(opened, byteLimit)
    try {
      return { value: JSON.parse(content) as unknown, invalidLines: 0, sourceTruncated: false }
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error
      return { value: null, invalidLines: 1, sourceTruncated: false }
    }
  } finally {
    await opened.handle.close()
  }
}

function parseClaudeMessage(entry: Record<string, unknown>): ProviderSessionMessage | null {
  if (entry.type !== 'user' && entry.type !== 'assistant') return null
  const message = asRecord(entry.message)
  if (!message) return null
  const text = messageText(message.content).trim()
  if (!text) return null
  return {
    role: normalizeRole(asString(message.role) || asString(entry.type), 'claude'),
    text,
    timestamp: isoTimestamp(entry.timestamp),
  }
}

function applyClaudeProbe(state: ProbeState, value: unknown): ProviderSessionMessage | null {
  const entry = asRecord(value)
  if (!entry) return null
  state.nativeId ||= asString(entry.sessionId) || asString(entry.session_id)
  state.cwd ||= asString(entry.cwd)
  const timestamp = timestampMilliseconds(entry.timestamp)
  if (timestamp !== null) {
    state.createdAt = state.createdAt === null ? timestamp : Math.min(state.createdAt, timestamp)
    state.updatedAt = state.updatedAt === null ? timestamp : Math.max(state.updatedAt, timestamp)
  }
  if (entry.type === 'custom-title') state.title = cleanText(asString(entry.customTitle)) || state.title
  else if (entry.type === 'ai-title' && !state.title) state.title = cleanText(asString(entry.aiTitle))
  const message = parseClaudeMessage(entry)
  if (!message) return null
  const body = asRecord(entry.message)
  if (!state.model) state.model = asString(body?.model)
  if (message.role === 'user' && !state.firstUserText) state.firstUserText = cleanText(message.text)
  return message
}

function parseGeminiMessage(value: unknown): ProviderSessionMessage | null {
  const entry = asRecord(value)
  if (!entry) return null
  const type = asString(entry.type) || asString(entry.role)
  if (!type) return null
  const text = messageText(entry.content).trim()
  if (!text) return null
  return {
    role: normalizeRole(type, 'gemini'),
    text,
    timestamp: isoTimestamp(entry.timestamp),
  }
}

function applyGeminiDocument(
  state: ProbeState,
  value: unknown,
  seenMessageIds?: Set<string>,
): ProviderSessionMessage[] {
  const document = asRecord(value)
  if (!document) return []
  state.nativeId ||= asString(document.sessionId)
    || (Array.isArray(document.messages) ? asString(document.id) : '')
  state.createdAt = timestampMilliseconds(document.startTime) ?? state.createdAt
  state.updatedAt = timestampMilliseconds(document.lastUpdated) ?? state.updatedAt
  const mutation = asRecord(document.$set)
  if (mutation) state.updatedAt = timestampMilliseconds(mutation.lastUpdated) ?? state.updatedAt
  const payload = mutation ?? document
  const messages = Array.isArray(payload.messages) ? payload.messages : [payload]
  const parsed: ProviderSessionMessage[] = []
  for (const item of messages) {
    const message = parseGeminiMessage(item)
    if (!message) continue
    const record = asRecord(item)
    const messageId = asString(record?.id)
    if (seenMessageIds && messageId) {
      if (seenMessageIds.has(messageId)) continue
      seenMessageIds.add(messageId)
    }
    parsed.push(message)
    if (!state.model) state.model = asString(record?.model)
    if (message.role === 'user' && !state.firstUserText) state.firstUserText = cleanText(message.text)
  }
  if (!seenMessageIds && Array.isArray(payload.messages)) state.messageCount = parsed.length
  return parsed
}

function parseGrokMessage(value: unknown): ProviderSessionMessage | null {
  const entry = asRecord(value)
  if (!entry) return null
  const type = asString(entry.type) || asString(entry.role)
  if (type !== 'user' && type !== 'assistant' && type !== 'system') return null
  const text = messageText(entry.content).trim()
  if (!text) return null
  return {
    role: normalizeRole(type, 'grok'),
    text,
    timestamp: isoTimestamp(entry.timestamp),
  }
}

function applyGrokSummary(state: ProbeState, value: unknown): void {
  const summary = asRecord(value)
  if (!summary) return
  const info = asRecord(summary.info)
  state.nativeId ||= asString(info?.id) || asString(summary.id)
  state.cwd ||= asString(info?.cwd) || asString(summary.cwd)
  state.title ||= cleanText(asString(summary.generated_title) || asString(summary.session_summary))
  state.model ||= asString(summary.current_model_id)
  state.createdAt = timestampMilliseconds(summary.created_at) ?? state.createdAt
  state.updatedAt = timestampMilliseconds(summary.last_active_at)
    ?? timestampMilliseconds(summary.updated_at)
    ?? state.updatedAt
  state.messageCount = asNumber(summary.num_chat_messages) ?? asNumber(summary.num_messages) ?? state.messageCount
}

function newProbeState(stat: fs.Stats): ProbeState {
  return {
    nativeId: '',
    title: '',
    cwd: '',
    model: '',
    createdAt: statTimestamp(stat, 'created'),
    updatedAt: statTimestamp(stat, 'updated'),
    messageCount: null,
    firstUserText: '',
  }
}

// 老版本续聊后，记录开头可能还是上一段的编号。只用于主进程搜索，不把别名随摘要送给界面。
const previousClaudeIds = new WeakMap<ProviderSessionSummary, string>()

function finalizeExternalSummary(
  candidate: SourceCandidate,
  root: string,
  state: ProbeState,
): ProviderSessionSummary {
  const fallbackId = path.basename(candidate.keyPath, path.extname(candidate.keyPath))
  const nativeId = candidate.provider === 'claude' && cliSessionIdPattern.test(fallbackId)
    ? fallbackId : state.nativeId || fallbackId
  const summary: ProviderSessionSummary = {
    id: stableSessionId(candidate.provider, root, candidate.keyPath),
    provider: candidate.provider,
    nativeId,
    title: state.title || state.firstUserText || nativeId,
    cwd: state.cwd,
    model: state.model,
    archived: false,
    readonly: true,
    createdAt: state.createdAt,
    updatedAt: state.updatedAt,
    messageCount: state.messageCount,
    sourcePath: candidate.sourcePath,
    detailAvailable: candidate.provider !== 'grok' || path.basename(candidate.sourcePath).toLowerCase() === 'chat_history.jsonl',
  }
  if (candidate.provider === 'claude' && state.nativeId && state.nativeId !== nativeId) {
    previousClaudeIds.set(summary, state.nativeId)
  }
  return summary
}

// Codex surfaces (the desktop app's attachments, the IDE extension's editor
// context) put model-only context before this delimiter and the user's own
// words after it. The long form is the same literal as USER_MESSAGE_BEGIN in
// openai/codex codex-rs/protocol, whose strip_user_message_prefix also cuts at
// the first one; Codex Desktop 26.1120 writes the short form for attachments.
// Whichever form comes first is the cut.
const codexRequestDelimiter = /## My request(?: for Codex)?:/
const codexFilesHeading = '# Files mentioned by the user:'

/**
 * 只附了文件、没打字的那一句，分隔行后面是空的或者根本没有分隔行，只剩
 * 「# Files mentioned by the user:」加一串「## 文件名: 路径」。这时拿文件名当标题，比整段英文加路径好认。
 * 「## My request…:」那一行长得也像「## 名字: 」，分隔行哪天再换写法也不能把它当成文件名。
 */
function codexMentionedFileNames(title: string): string {
  const trimmed = title.trimStart()
  if (!trimmed.startsWith(codexFilesHeading)) return ''
  const section = trimmed.slice(codexFilesHeading.length).split(codexRequestDelimiter)[0]
  const names = Array.from(section.matchAll(/##\s+(.+?):\s/g), (match) => cleanText(match[1], 60))
  return names.filter((name) => name && !/^My request(?:\s|$)/.test(name)).join('、')
}

/**
 * Codex 把会话标题原样存成第一句话。定时任务（Codex 的 Automation）那一句是整段任务说明：
 * 「Automation: 每日制作头像 Automation ID: … Automation memory: … Last run: …」再接几百字的
 * 指令，原样上屏会把首页「最近」那张卡撑破。定时任务只留任务名。
 * Codex 桌面端附了文件的那一句前面垫着「# Files mentioned by the user: …」，客户打的字在
 * 「## My request for Codex:」后面（Windows 上的桌面端 26.1120 写成「## My request:」），
 * 首页「最近」只露出前面那段英文；只取客户打的字。
 * 其余标题收成一行、限长。
 */
export function codexSessionTitle(title: string, sessionId: string): string {
  const automation = /^\s*Automation:\s*(.+?)\s+Automation ID:/s.exec(title)
  if (automation) {
    const name = cleanText(automation[1], 60)
    if (name) return `定时任务：${name}`
  }
  const delimiter = codexRequestDelimiter.exec(title)
  const request = delimiter ? cleanText(title.slice(delimiter.index + delimiter[0].length)) : ''
  return request || codexMentionedFileNames(title) || cleanText(title) || sessionId
}

function codexSummary(
  summary: Omit<CodexSessionSummary, 'rolloutAvailable'>,
  readonly: boolean,
  detailAvailable: boolean,
): ProviderSessionSummary {
  return {
    id: `codex:${summary.id}`,
    provider: 'codex',
    nativeId: summary.id,
    title: codexSessionTitle(summary.title, summary.id),
    cwd: summary.cwd,
    model: summary.model,
    archived: summary.archived,
    readonly,
    createdAt: summary.createdAt,
    updatedAt: summary.updatedAt,
    messageCount: null,
    sourcePath: '',
    detailAvailable,
  }
}

function codexCapability(schema?: CodexSessionsCapabilities['schema']): ProviderSessionCapability {
  const available = !!schema && schema.kind !== 'missing'
  const readable = schema?.readable === true
  const writable = readable && schema.mutationsAllowed
  return {
    provider: 'codex',
    available,
    readable,
    ...(available && !readable ? { readFailed: true } : {}),
    readonly: !writable,
    source: 'sqlite-jsonl',
    reason: schema?.reason ?? '',
    operations: {
      list: readable,
      detail: readable,
      exportMarkdown: readable,
      archive: writable,
      restore: writable,
      delete: writable,
    },
  }
}

const cliSessionIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** 只用命令行认得的编号；argv 那边（tool-installation.ts 的 cliResumeArgv）还会再核一次。 */
function resumableSessionId(candidate: string): string | null {
  return cliSessionIdPattern.test(candidate) ? candidate : null
}

function providerFromId(id: string): ProviderSessionProvider {
  const separator = id.indexOf(':')
  const provider = separator > 0 ? id.slice(0, separator) : ''
  if (!providerSessionProviders.includes(provider as ProviderSessionProvider)) {
    throw new Error('会话 ID 缺少有效 Provider 前缀')
  }
  return provider as ProviderSessionProvider
}

interface DeletionTarget {
  kind: 'file' | 'directory'
  path: string
}

function providerLabel(provider: ProviderSessionProvider): string {
  if (provider === 'claude') return 'Claude Code'
  if (provider === 'gemini') return 'Gemini CLI'
  if (provider === 'grok') return 'Grok CLI'
  return 'Codex'
}

async function assertDeletableFile(realRoot: string, filePath: string): Promise<void> {
  await safeRegularFileStat(filePath)
  const realPath = await fsPromises.realpath(filePath)
  if (
    normalizePath(realPath) !== normalizePath(filePath)
    || !isInside(realRoot, realPath)
    || normalizePath(realPath) === normalizePath(realRoot)
  ) {
    throw new Error('要删除的记录文件不在该工具自己的记录目录里，已拒绝删除')
  }
}

// A directory is only removed when it is a real directory strictly below the
// root: never the root itself, never a symlink or junction standing in for one.
async function isDeletableDirectory(realRoot: string, directory: string): Promise<boolean> {
  let info: fs.Stats
  try {
    info = await fsPromises.lstat(directory)
  } catch {
    return false
  }
  if (!info.isDirectory() || info.isSymbolicLink()) return false
  const realPath = await fsPromises.realpath(directory)
  return normalizePath(realPath) === normalizePath(directory)
    && isInside(realRoot, realPath)
    && normalizePath(realPath) !== normalizePath(realRoot)
}

/**
 * 和一条 Claude Code 记录并排、同名的那个文件夹。删记录时它跟着一起删，列记录时
 * 它里面的 .jsonl 也就不另算一条：两处都从这里取，口径才对得上。
 */
function claudeCompanionDirectory(transcript: string): string {
  return path.join(path.dirname(transcript), path.basename(transcript, path.extname(transcript)))
}

/**
 * Claude Code 自己认对话，只认项目文件夹里按会话 id（UUID）起名的 .jsonl。一次对话
 * 派出去的子任务另存一份过程：2.0 到 2.1 初期叫 agent-<id>.jsonl，和记录并排放在项目
 * 文件夹里；之后挪进与记录同名的文件夹（<记录id>/subagents/agent-<id>.jsonl）。它们不是
 * 客户的另一次对话，单列出来标题一般是 AI 交代给子任务的话，还会把首页「最近」挤满。在发现
 * 这一步按名字跳过，连探测都省掉，也不占会话文件上限的名额。
 */
function isClaudeTranscriptFile(file: string): boolean {
  return file.toLowerCase().endsWith('.jsonl') && !/^agent-/i.test(path.basename(file))
}

function insideAnyDirectory(file: string, directories: ReadonlySet<string>): boolean {
  let current = path.dirname(file)
  for (;;) {
    if (directories.has(normalizePath(current))) return true
    const parent = path.dirname(current)
    if (parent === current) return false
    current = parent
  }
}

/**
 * 同名文件夹里不叫 agent- 的 .jsonl（Claude Code 往里放的别种过程记录）同样属于那一次
 * 对话，不另算一条。
 */
function claudeConversationFiles(files: readonly string[]): string[] {
  const companions = new Set(files.map((file) => normalizePath(claudeCompanionDirectory(file))))
  return files.filter((file) => !insideAnyDirectory(file, companions))
}

/**
 * 一条记录在硬盘上都有哪些文件。Claude Code 把子任务和大段工具输出放在与
 * 记录同名的文件夹里，Grok 一条记录就是一个文件夹；这些都是这条对话的内容，
 * 只删主文件就谈不上「彻底」。Gemini 一条记录只有一个文件。
 */
async function deletionTargets(
  candidate: SourceCandidate,
  root: string,
  siblings: readonly SourceCandidate[] = [],
): Promise<DeletionTarget[]> {
  const realRoot = await fsPromises.realpath(root)
  const rootInfo = await fsPromises.lstat(root)
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) throw new Error('未找到本地会话目录')
  if (candidate.provider === 'grok') {
    // A session folder that also holds another session's files is not this
    // session's to remove wholesale; fall back to deleting only its own files.
    const holdsOthers = siblings.some((other) => other !== candidate
      && normalizePath(other.keyPath) !== normalizePath(candidate.keyPath)
      && isInside(candidate.keyPath, other.keyPath))
    if (!holdsOthers && await isDeletableDirectory(realRoot, candidate.keyPath)) {
      await assertDeletableFile(realRoot, candidate.sourcePath)
      if (candidate.summaryPath) await assertDeletableFile(realRoot, candidate.summaryPath)
      return [{ kind: 'directory', path: candidate.keyPath }]
    }
    const files = [candidate.sourcePath, ...(candidate.summaryPath && candidate.summaryPath !== candidate.sourcePath ? [candidate.summaryPath] : [])]
    for (const file of files) await assertDeletableFile(realRoot, file)
    return files.map((file) => ({ kind: 'file', path: file }))
  }
  await assertDeletableFile(realRoot, candidate.sourcePath)
  const targets: DeletionTarget[] = [{ kind: 'file', path: candidate.sourcePath }]
  if (candidate.provider === 'claude') {
    const companion = claudeCompanionDirectory(candidate.sourcePath)
    if (await isDeletableDirectory(realRoot, companion)) targets.push({ kind: 'directory', path: companion })
  }
  return targets
}

async function countFiles(directory: string): Promise<number> {
  let count = 0
  const pending = [directory]
  while (pending.length > 0) {
    const current = pending.pop() as string
    let entries: fs.Dirent[]
    try {
      entries = await fsPromises.readdir(current, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (entry.isDirectory() && !entry.isSymbolicLink()) pending.push(path.join(current, entry.name))
      else count += 1
      if (count >= 100_000) return count
    }
  }
  return count
}

export class ProviderSessionsService {
  readonly codexService: CodexSessionReader
  readonly roots: ProviderRoots
  private readonly listProbeBytes: number
  private readonly maxTranscriptBytes: number
  private readonly maxJsonLineBytes: number
  private readonly maxFilesPerProvider: number
  private readonly probeCache: ProviderSessionProbeCache
  private readonly candidateIndex = new Map<string, SourceCandidate>()
  private readonly contentSearchCache = new Map<string, { item: ProviderSessionSummary; found: boolean }>()
  private readonly sweeps = new Map<ProviderSessionProvider, ProviderSweepEntry>()
  private readonly now: () => number

  constructor(options: ProviderSessionsOptions = {}) {
    const home = os.homedir()
    this.now = options.now ?? Date.now
    this.codexService = options.codexService ?? new CodexSessionsService({ codexHome: options.codexHome })
    this.roots = {
      claude: path.resolve(options.claudeProjectsRoot ?? path.join(home, '.claude', 'projects')),
      gemini: path.resolve(options.geminiTmpRoot ?? path.join(home, '.gemini', 'tmp')),
      grok: path.resolve(options.grokSessionsRoot ?? path.join(home, '.grok', 'sessions')),
    }
    this.listProbeBytes = positiveInteger(options.listProbeBytes, DEFAULT_LIST_PROBE_BYTES, 16 * 1024 * 1024)
    this.maxTranscriptBytes = positiveInteger(
      options.maxTranscriptBytes,
      DEFAULT_MAX_TRANSCRIPT_BYTES,
      1024 * 1024 * 1024,
    )
    this.maxJsonLineBytes = positiveInteger(
      options.maxJsonLineBytes,
      DEFAULT_MAX_JSON_LINE_BYTES,
      64 * 1024 * 1024,
    )
    this.maxFilesPerProvider = positiveInteger(options.maxFilesPerProvider, DEFAULT_MAX_FILES, 500_000)
    this.probeCache = new ProviderSessionProbeCache({
      filePath: options.probeCacheFile,
      maxEntries: MAX_PROBE_CACHE_ENTRIES,
      onWarning: options.onProbeCacheWarning,
    })
  }

  async capabilities(): Promise<Record<ProviderSessionProvider, ProviderSessionCapability>> {
    return this.collectCapabilities(this.inspectCodexCapability())
  }

  private inspectCodexCapability(): ProviderSessionCapability {
    try {
      return codexCapability(this.codexService.capabilities().schema)
    } catch {
      return { ...codexCapability(), readFailed: true, reason: '无法读取 Codex 会话数据库' }
    }
  }

  private async collectCapabilities(codex: ProviderSessionCapability): Promise<ProviderSessionPage['capabilities']> {
    return {
      codex,
      claude: await this.externalCapability('claude', 'jsonl'),
      gemini: await this.externalCapability('gemini', 'json-jsonl'),
      grok: await this.externalCapability('grok', 'json-jsonl'),
    }
  }

  async list(query: ProviderSessionListQuery = {}): Promise<ProviderSessionPage> {
    const provider = query.provider ?? 'all'
    const selected = provider === 'all' ? [...listedProviderSessionProviders] : [provider]
    // Claimed before the first await, so a request sent alongside this one
    // (the records page reads its page and the counts together) joins the
    // same sweeps instead of racing them.
    const claimed = this.claimSweeps(selected, query.reuseRecentScan === true)
    // Codex 打开数据库也可能失败。只在这一轮选中了它时探测，和元数据一起复用。
    const capabilities = await this.collectCapabilities(codexCapability())
    const items: ProviderSessionSummary[] = []
    for (const [index, current] of selected.entries()) {
      try {
        const sweep = await claimed[index]
        const providerItems = sweep.items
        for (const item of providerItems) items.push(item)
        if (sweep.codexCapability) {
          capabilities.codex = { ...sweep.codexCapability }
        } else {
          const capability = capabilities[current]
          if (sweep.incomplete) capability.readFailed = true
          capability.available = sweep.available
          capability.readable = capability.available
          capability.reason = capability.available
            ? `已读取 ${providerItems.length} 个本地会话；该 Provider 仅开放只读管理`
            : '未找到本地会话目录'
          capability.operations.list = capability.available
          capability.operations.detail = capability.available
          capability.operations.exportMarkdown = capability.available
          capability.operations.delete = capability.available
        }
      } catch (error) {
        const capability = capabilities[current]
        capability.readFailed = true
        capability.readable = false
        capability.reason = error instanceof Error ? error.message : String(error)
        capability.operations.list = false
        capability.operations.detail = false
        capability.operations.exportMarkdown = false
        capability.operations.delete = false
      }
    }

    const search = query.search?.trim().toLocaleLowerCase() ?? ''
    const checks: RolloutChecks = { known: new Map(), blocked: new Set(), failed: false }
    const metadataMatches = (item: ProviderSessionSummary) => [
      item.title, item.cwd, item.model, item.nativeId, item.provider, previousClaudeIds.get(item) ?? '',
    ].some((value) => value.toLocaleLowerCase().includes(search))
    let filtered = search ? items.filter(metadataMatches) : items
    if (search && query.searchContent) {
      const matches = new Set(filtered)
      const candidates = items.filter((item) => !matches.has(item))
      const contentHits = await this.searchContent(candidates, search, checks, capabilities)
      filtered.push(...contentHits)
    }
    filtered.sort((left, right) => (
      (right.updatedAt ?? right.createdAt ?? 0) - (left.updatedAt ?? left.createdAt ?? 0)
      || left.provider.localeCompare(right.provider)
      || left.id.localeCompare(right.id)
    ))
    const byProvider: Record<ProviderSessionProvider, number> = { codex: 0, claude: 0, gemini: 0, grok: 0 }
    for (const item of filtered) byProvider[item.provider] += 1
    const pageSize = positiveInteger(query.pageSize, DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE)
    const requestedPage = positiveInteger(query.page, 1, Number.MAX_SAFE_INTEGER)
    const pages = filtered.length === 0 ? 0 : Math.ceil(filtered.length / pageSize)
    const page = pages === 0 ? 1 : Math.min(requestedPage, pages)
    // Deliberately not awaited: the page is already complete, and the user
    // should not wait on a cache write to see the list.
    void this.probeCache.persist()
    const visible = filtered.slice((page - 1) * pageSize, page * pageSize)
    await this.checkRollouts(visible, checks)
    if (checks.failed || checks.blocked.size) capabilities.codex.readFailed = true
    const pageItems = await annotateWorkspaceExistence(visible.map((item) => {
      if (item.provider !== 'codex') return item
      const available = checks.known.get(item.nativeId)
      if (available === undefined || checks.blocked.has(item.nativeId)) return { ...item, detailReadFailed: true }
      return { ...item, detailAvailable: available }
    }))
    return {
      items: pageItems,
      total: filtered.length,
      page,
      pageSize,
      pages,
      stats: { total: filtered.length, byProvider },
      capabilities,
    }
  }

  async detail(id: string): Promise<ProviderSessionDetail> {
    const provider = providerFromId(id)
    if (provider === 'codex') {
      const nativeId = id.slice('codex:'.length)
      if (!nativeId) throw new Error('会话 ID 为空')
      const detail = await this.codexService.detail(nativeId)
      return {
        session: codexSummary(detail.session, this.inspectCodexCapability().readonly, detail.session.rolloutAvailable),
        messages: detail.messages,
        messageStats: detail.messageStats,
        messagesTruncated: detail.messagesTruncated,
        sourceTruncated: false,
      }
    }
    const session = await this.resolveExternalSummary(provider, id)
    const content = await this.readExternalMessages(session)
    return {
      session,
      messages: content.messages,
      messageStats: content.stats,
        messagesTruncated: content.messages.length < content.stats.total
          || content.sourceTruncated
          || content.retainedTextTruncated
          || content.stats.invalidLines > 0,
      sourceTruncated: content.sourceTruncated,
    }
  }

  private async checkRollouts(items: readonly ProviderSessionSummary[], checks: RolloutChecks): Promise<void> {
    if (checks.failed) return
    const ids = items.filter((item) => item.provider === 'codex' && !checks.known.has(item.nativeId))
      .map((item) => item.nativeId)
    if (!ids.length) return
    try {
      const available = await this.codexService.availableRollouts(ids, (id) => checks.blocked.add(id))
      for (const id of ids) checks.known.set(id, available.has(id))
    } catch {
      checks.failed = true
    }
  }

  /** 只翻最近一批读得到的对话。原文丢了的不占名额，读失败的也不当成「没有说过」缓存。 */
  private async searchContent(
    candidates: readonly ProviderSessionSummary[],
    needle: string,
    checks: RolloutChecks,
    capabilities: ProviderSessionPage['capabilities'],
  ): Promise<ProviderSessionSummary[]> {
    const ordered = candidates
      .filter((item) => item.provider === 'codex' ? !!this.codexService.contentMatches : item.detailAvailable)
      .sort((left, right) => (right.updatedAt ?? right.createdAt ?? 0) - (left.updatedAt ?? left.createdAt ?? 0))
    const recent: ProviderSessionSummary[] = []
    let offset = 0
    let batchSize = CONTENT_SEARCH_SESSION_LIMIT
    while (offset < ordered.length && recent.length < CONTENT_SEARCH_SESSION_LIMIT) {
      const batch = ordered.slice(offset, offset + batchSize)
      offset += batch.length
      await this.checkRollouts(batch, checks)
      const before = recent.length
      for (const item of batch) {
        if (item.provider !== 'codex' || checks.known.get(item.nativeId)) recent.push(item)
        if (recent.length === CONTENT_SEARCH_SESSION_LIMIT) break
      }
      // 通常只差一两条，只补查缺的数量。连续缺失时扩大一批，免得一条重开一次数据库。
      batchSize = before === recent.length
        ? Math.min(batchSize * 2, CONTENT_SEARCH_SESSION_LIMIT)
        : CONTENT_SEARCH_SESSION_LIMIT - recent.length
    }
    const verdicts = await mapWithConcurrency(recent, CONTENT_SEARCH_CONCURRENCY, async (item) => {
      // 只有复用同一次扫描才会拿到同一个摘要对象。重新读取时即使时间戳、消息数都没变，
      // 也不能信任旧结论，尤其是上一次搜索可能还在跑。
      const key = `${item.id}\u0000${needle}`
      const cached = this.contentSearchCache.get(key)
      if (cached?.item === item) return cached.found
      let found: boolean
      try {
        found = await retryTransientRead(() => this.sessionContentMatches(item, needle))
      } catch (error) {
        if (!goneReadErrorCodes.has(readErrorCode(error))) capabilities[item.provider].readFailed = true
        return false
      }
      this.contentSearchCache.set(key, { item, found })
      while (this.contentSearchCache.size > MAX_CONTENT_SEARCH_CACHE_ENTRIES) {
        this.contentSearchCache.delete(this.contentSearchCache.keys().next().value as string)
      }
      return found
    })
    return recent.filter((_, index) => verdicts[index])
  }

  private async sessionContentMatches(item: ProviderSessionSummary, needle: string): Promise<boolean> {
    if (item.provider === 'codex') {
      return this.codexService.contentMatches?.(item.nativeId, needle, CONTENT_SEARCH_BYTE_LIMIT) ?? false
    }
    try {
      await this.readExternalMessages(item, (message) => {
        if (message.text.toLocaleLowerCase().includes(needle)) throw contentFound
      }, 0, Math.min(this.maxTranscriptBytes, CONTENT_SEARCH_BYTE_LIMIT))
    } catch (error) {
      if (error === contentFound) return true
      throw error
    }
    return false
  }

  /**
   * 这条记录当时在哪个文件夹里跑的。「打开文件夹」只需要这一行路径，所以刻意
   * 不走 detail()——那会把整份对话读出来。渲染层也刻意只传会话 id：路径由主进程
   * 从记录里取，界面就没有办法让资源管理器去打开任意目录。
   */
  async resolveWorkspace(id: string): Promise<string> {
    const provider = providerFromId(id)
    if (provider === 'codex') {
      return (await this.codexService.findById(id.slice('codex:'.length))).cwd
    }
    return (await this.resolveExternalSummary(provider, id)).cwd
  }

  /**
   * 记录页上点哪条接哪条（0.2.25 S1）：交给命令行的是记录里读出来的编号，不是渲染层传来的
   * 那个 id。三家都只认标准 UUID 格式的编号；Claude Code 的编号就是记录文件名（`--resume`
   * 按它找文件，老版本续聊时另起的文件里开头几行还带着上一段的 sessionId，所以文件名优先），
   * Grok CLI 是 summary.json 里的 info.id（没有就是会话文件夹名）。认不出就给 null，
   * 启动那边不打开、说找不到这条（#2375 R8），不再退回按文件夹接最近一条。
   */
  async resolveResumeTarget(id: string): Promise<ProviderSessionResumeTarget> {
    const provider = providerFromId(id)
    if (provider === 'codex') {
      const session = await this.codexService.findById(id.slice('codex:'.length))
      return { workspace: session.cwd, sessionId: resumableSessionId(session.id) }
    }
    const session = await this.resolveExternalSummary(provider, id)
    if (provider === 'claude' || provider === 'grok') {
      return { workspace: session.cwd, sessionId: resumableSessionId(session.nativeId) }
    }
    return { workspace: session.cwd, sessionId: null }
  }

  async exportMarkdown(id: string, destinationPath: string): Promise<ProviderSessionExportResult> {
    const provider = providerFromId(id)
    if (provider === 'codex') {
      const nativeId = id.slice('codex:'.length)
      const exported = await this.codexService.exportMarkdown(nativeId, destinationPath)
      return { id, provider, outputPath: exported.outputPath, messages: exported.messages, truncated: exported.truncated === true }
    }
    const session = await this.resolveExternalSummary(provider, id)
    const exported = await exportSessionMarkdown({
      destinationPath,
      fileName: sessionMarkdownFileName(session.title, `${session.provider}-session`, session.nativeId),
      title: session.title,
      identity: [['Provider', session.provider], ['会话 ID', session.nativeId]],
      cwd: session.cwd,
      model: session.model,
      assistantLabel: 'AI',
      writeMessages: async (write) => {
        const content = await this.readExternalMessages(session, write, 0)
        return { messages: content.stats.total, truncated: content.sourceTruncated || content.stats.invalidLines > 0 }
      },
    })
    return { id, provider, ...exported }
  }

  /**
   * 彻底删除一条记录在这台电脑上的文件。渲染层只传会话 id：要删的路径全部由
   * 主进程从各工具自己的记录目录里重新发现出来，删之前逐个再校验一遍，任何一个
   * 不在该工具记录目录之内、经过链接或是多链接文件，整条都不删。
   */
  async delete(id: string): Promise<ProviderSessionDeleteResult> {
    try {
      return await this.deleteRecord(id)
    } finally {
      // 删了一半出错也可能已经少了文件，扫过的那份一律作废。
      this.invalidateListCache()
    }
  }

  private async deleteRecord(id: string): Promise<ProviderSessionDeleteResult> {
    const provider = providerFromId(id)
    if (provider === 'codex') {
      const nativeId = id.slice('codex:'.length)
      if (!/^[0-9a-f-]{36}$/i.test(nativeId)) throw new Error('会话 ID 格式错误')
      const removed = await this.codexService.delete(nativeId)
      return { id, provider, deletedFiles: removed.deletedFiles }
    }
    // Deletion never trusts the cached id → path mapping: the root is swept
    // again so the candidate is one discoverFiles just proved to be a
    // single-link regular file reached without links from inside the root.
    const { candidates } = await this.sourceCandidates(provider)
    const candidate = candidates.find((entry) => stableSessionId(provider, this.roots[provider], entry.keyPath) === id)
    if (!candidate) throw new Error('未找到该记录，可能已被删除')
    const targets = await deletionTargets(candidate, this.roots[provider], candidates)
    let deletedFiles = 0
    for (const target of targets) {
      try {
        if (target.kind === 'file') {
          await fsPromises.rm(target.path)
          deletedFiles += 1
        } else {
          deletedFiles += await countFiles(target.path)
          await fsPromises.rm(target.path, { recursive: true })
        }
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code === 'ENOENT') continue
        throw new Error(code === 'EBUSY' || code === 'EPERM' || code === 'EACCES'
          ? `该记录正被其他程序占用，请先关闭 ${providerLabel(provider)} 后再删除`
          : `删除记录失败：${error instanceof Error ? error.message : String(error)}`)
      }
    }
    this.candidateIndex.delete(id)
    this.probeCache.delete(normalizePath(candidate.sourcePath))
    void this.probeCache.persist()
    return { id, provider, deletedFiles }
  }

  private async externalCapability(
    provider: Exclude<ProviderSessionProvider, 'codex'>,
    source: ProviderSessionCapability['source'],
  ): Promise<ProviderSessionCapability> {
    const available = await existingDirectory(this.roots[provider])
    return {
      provider,
      available,
      readable: available,
      readonly: true,
      source,
      reason: available ? '已找到本地会话目录，仅开放只读操作' : '未找到本地会话目录',
      operations: {
        list: available,
        detail: available,
        exportMarkdown: available,
        archive: false,
        restore: false,
        delete: available,
      },
    }
  }

  /**
   * 忘掉扫过的会话列表：下一次列表不管带不带 reuseRecentScan 都现扫。本服务删记录之后自己会调；
   * Codex 的归档、恢复走的是另一条通道，由那边的处理器调。还在扫的那一轮也一起丢开，免得删除之前
   * 开始扫的结果被删除之后的请求接着用。
   */
  invalidateListCache(): void {
    this.sweeps.clear()
    this.contentSearchCache.clear()
  }

  /**
   * One sweep per provider, in order. New sweeps still run one provider after
   * another, as the list always did, so a full listing never walks several
   * session folders at once.
   */
  private claimSweeps(providers: readonly ProviderSessionProvider[], reuseRecent: boolean): Promise<ProviderSweep>[] {
    const claimed: Promise<ProviderSweep>[] = []
    let previous: Promise<unknown> = Promise.resolve()
    for (const provider of providers) {
      const sweep = this.sweep(provider, reuseRecent, previous)
      // Awaited in the list loop; this only keeps a later provider's failure
      // from surfacing as an unhandled rejection while an earlier one runs.
      sweep.catch(() => undefined)
      claimed.push(sweep)
      previous = sweep
    }
    return claimed
  }

  /**
   * One provider's full listing, shared between overlapping requests. A
   * request that only changes the search, provider filter or page may also
   * take a sweep that finished within RECENT_SCAN_REUSE_MS; every other
   * request starts a new one unless one is already running.
   */
  private sweep(provider: ProviderSessionProvider, reuseRecent: boolean, after: Promise<unknown>): Promise<ProviderSweep> {
    const known = this.sweeps.get(provider)
    if (known && (known.settledAt === null
      || (reuseRecent && this.now() - known.settledAt < RECENT_SCAN_REUSE_MS))) {
      return known.promise
    }
    const started = after.then(() => undefined, () => undefined).then(() => this.sweepProvider(provider))
    const entry: ProviderSweepEntry = { promise: started, settledAt: null }
    this.sweeps.set(provider, entry)
    entry.promise.then(
      (sweep) => {
        // 没读全的一轮跟失败的一样不留：客户点「重新读取」时要真的再读一遍。
        if (!sweep.incomplete && !sweep.summaryChanged) entry.settledAt = this.now()
        else if (this.sweeps.get(provider) === entry) this.sweeps.delete(provider)
      },
      () => {
        // A failed sweep is never reused: the next request tries again.
        if (this.sweeps.get(provider) === entry) this.sweeps.delete(provider)
      },
    )
    return entry.promise
  }

  private async sweepProvider(provider: ProviderSessionProvider): Promise<ProviderSweep> {
    if (provider === 'codex') {
      const capability = this.inspectCodexCapability()
      const rows = capability.readable ? await this.codexService.listMetadata() : []
      return {
        items: rows.map((row) => codexSummary(row, capability.readonly, false)),
        available: capability.available,
        incomplete: capability.readFailed,
        codexCapability: capability,
      }
    }
    const listing = await this.listExternalSessions(provider)
    return { ...listing, available: await existingDirectory(this.roots[provider]) }
  }

  private async sourceCandidates(
    provider: Exclude<ProviderSessionProvider, 'codex'>,
  ): Promise<{ candidates: SourceCandidate[]; incomplete: boolean }> {
    const { candidates, incomplete } = await this.discoverSourceCandidates(provider)
    for (const candidate of candidates) {
      const id = stableSessionId(provider, this.roots[provider], candidate.keyPath)
      this.candidateIndex.delete(id)
      this.candidateIndex.set(id, candidate)
    }
    while (this.candidateIndex.size > MAX_PROBE_CACHE_ENTRIES) {
      this.candidateIndex.delete(this.candidateIndex.keys().next().value as string)
    }
    return { candidates, incomplete }
  }

  private async discoverSourceCandidates(
    provider: Exclude<ProviderSessionProvider, 'codex'>,
  ): Promise<{ candidates: SourceCandidate[]; incomplete: boolean }> {
    const root = this.roots[provider]
    if (provider === 'claude') {
      const discovery = await discoverFiles(root, isClaudeTranscriptFile, this.maxFilesPerProvider)
      return {
        candidates: claudeConversationFiles(discovery.files).map((sourcePath) => ({ provider, keyPath: sourcePath, sourcePath })),
        incomplete: discovery.errors > 0 || discovery.truncated,
      }
    }
    if (provider === 'gemini') {
      const discovery = await discoverFiles(
        root,
        (file) => /^session-.*\.(json|jsonl)$/i.test(path.basename(file)),
        this.maxFilesPerProvider,
      )
      return {
        candidates: discovery.files.map((sourcePath) => ({ provider, keyPath: sourcePath, sourcePath })),
        incomplete: discovery.errors > 0 || discovery.truncated,
      }
    }
    const discovery = await discoverFiles(
      root,
      (file) => /^(chat_history\.jsonl|summary\.json)$/i.test(path.basename(file)),
      this.maxFilesPerProvider * 2,
    )
    const grouped = new Map<string, { history?: string; summary?: string }>()
    for (const file of discovery.files) {
      const directory = path.dirname(file)
      const entry = grouped.get(directory) ?? {}
      if (path.basename(file).toLowerCase() === 'chat_history.jsonl') entry.history = file
      else entry.summary = file
      grouped.set(directory, entry)
    }
    // 跟 discoverFiles 一样：超过上限只列前面这些，并说没列全。
    const entries = [...grouped.entries()]
    return {
      candidates: entries.slice(0, this.maxFilesPerProvider).map(([keyPath, files]) => ({
        provider,
        keyPath,
        sourcePath: files.history ?? files.summary as string,
        summaryPath: files.summary,
      })),
      incomplete: discovery.errors > 0 || discovery.truncated || entries.length > this.maxFilesPerProvider,
    }
  }

  private async listExternalSessions(
    provider: Exclude<ProviderSessionProvider, 'codex'>,
  ): Promise<Pick<ProviderSweep, 'items' | 'incomplete' | 'summaryChanged'>> {
    const discovery = await this.sourceCandidates(provider)
    let incomplete = discovery.incomplete
    let summaryChanged = false
    const onSummaryUnavailable = (error: unknown) => {
      if (goneReadErrorCodes.has(readErrorCode(error))) summaryChanged = true
      else incomplete = true
    }
    const items: ProviderSessionSummary[] = []
    const seen = new Set<string>()
    for (const candidate of discovery.candidates) {
      const key = normalizePath(candidate.sourcePath)
      try {
        items.push(await retryTransientRead(() => this.probeExternalSession(candidate, onSummaryUnavailable)))
        seen.add(key)
      } catch (error) {
        if (goneReadErrorCodes.has(readErrorCode(error))) continue
        incomplete = true
        this.probeCache.delete(key)
        // 仍能确认是普通文件时保留记录入口，不能假装已经读出了它的内容。
        try {
          const stat = await safeRegularFileStat(candidate.sourcePath)
          const summary = finalizeExternalSummary(candidate, this.roots[provider], newProbeState(stat))
          items.push({ ...summary, detailAvailable: false, detailReadFailed: true })
        } catch {
          // 没有通过文件校验，不能仅凭路径列出来。
        }
      }
    }
    // A full sweep of one root is the only moment the cache can tell a deleted
    // session from one that simply was not asked for, so pruning happens here
    // and never on a single-session probe.
    // A sweep that left some folders out cannot tell a deleted session from
    // one it did not reach, so nothing is pruned then.
    if (!incomplete) this.probeCache.pruneScope(provider, seen)
    return { items, incomplete, summaryChanged }
  }

  private async probeMetadata(candidate: SourceCandidate, stat: fs.Stats, cacheKey: string) {
    // The inode guards against a rewrite that lands in the same millisecond
    // with the same size; the summary file participates for grok candidates.
    let fingerprint = `${stat.size}:${stat.mtimeMs}:${stat.ino}`
    if (candidate.summaryPath) {
      const summaryStat = candidate.summaryPath === candidate.sourcePath
        ? stat : await safeRegularFileStat(candidate.summaryPath)
      fingerprint += `|${summaryStat.size}:${summaryStat.mtimeMs}:${summaryStat.ino}`
    }
    const cached = this.probeCache.get(cacheKey)
    if (cached?.fingerprint === fingerprint) return { fingerprint, cached: cached.state }
    const summary = candidate.summaryPath
      ? await readJsonBounded(candidate.summaryPath, Math.min(this.maxTranscriptBytes, 16 * 1024 * 1024))
      : null
    return { fingerprint, summary: summary?.value }
  }

  private async probeExternalSession(
    candidate: SourceCandidate,
    onSummaryUnavailable?: (error: unknown) => void,
  ): Promise<ProviderSessionSummary> {
    await this.probeCache.ready()
    const stat = await safeRegularFileStat(candidate.sourcePath)
    const cacheKey = normalizePath(candidate.sourcePath)
    // Grok 的聊天正文是独立文件。可选的摘要被轮换或占用时仍然可以读正文；
    // 真正只有摘要的记录则照旧按源文件的失败处理。
    const readMetadata = () => this.probeMetadata(candidate, stat, cacheKey)
    const metadata = candidate.summaryPath && candidate.summaryPath !== candidate.sourcePath
      ? await retryTransientRead(readMetadata).catch((error) => {
        this.probeCache.delete(cacheKey)
        onSummaryUnavailable?.(error)
        return null
      })
      : await readMetadata()
    if (metadata?.cached) {
      return finalizeExternalSummary(candidate, this.roots[candidate.provider], { ...metadata.cached })
    }
    const state = newProbeState(stat)
    if (candidate.provider === 'claude') {
      let count = 0
      const scan = await scanJsonLines(candidate.sourcePath, this.listProbeBytes, this.maxJsonLineBytes, (value) => {
        if (applyClaudeProbe(state, value)) count += 1
      })
      if (!scan.sourceTruncated) state.messageCount = count
    } else if (candidate.provider === 'gemini') {
      if (candidate.sourcePath.toLowerCase().endsWith('.jsonl')) {
        let count = 0
        const seenMessageIds = new Set<string>()
        const scan = await scanJsonLines(candidate.sourcePath, this.listProbeBytes, this.maxJsonLineBytes, (value) => {
          const messages = applyGeminiDocument(state, value, seenMessageIds)
          count += messages.length
        })
        if (!scan.sourceTruncated) state.messageCount = count
      } else {
        const document = await readJsonBounded(candidate.sourcePath, this.maxTranscriptBytes)
        if (document.value) applyGeminiDocument(state, document.value)
      }
    } else {
      if (metadata?.summary) applyGrokSummary(state, metadata.summary)
      if (path.basename(candidate.sourcePath).toLowerCase() === 'chat_history.jsonl') {
        let count = 0
        const scan = await scanJsonLines(candidate.sourcePath, this.listProbeBytes, this.maxJsonLineBytes, (value) => {
          const message = parseGrokMessage(value)
          if (!message) return
          count += 1
          if (message.role === 'user' && !state.firstUserText) state.firstUserText = cleanText(message.text)
          const record = asRecord(value)
          if (!state.model) state.model = asString(record?.model_id)
        })
        if (!scan.sourceTruncated && state.messageCount === null) state.messageCount = count
      }
    }
    if (metadata) this.probeCache.set(cacheKey, { scope: candidate.provider, fingerprint: metadata.fingerprint, state: { ...state } })
    return finalizeExternalSummary(candidate, this.roots[candidate.provider], state)
  }

  private async resolveExternalSummary(
    provider: Exclude<ProviderSessionProvider, 'codex'>,
    id: string,
  ): Promise<ProviderSessionSummary> {
    // The cached candidate avoids a full rescan, but the file must still prove
    // it is a live regular file before the mapping is trusted.
    const known = this.candidateIndex.get(id)
    if (known && known.provider === provider) {
      try {
        await safeRegularFileStat(known.sourcePath)
        return await this.probeExternalSession(known)
      } catch {
        this.candidateIndex.delete(id)
      }
    }
    return this.probeExternalSession(await this.discoverExternalCandidate(provider, id))
  }

  private async discoverExternalCandidate(
    provider: Exclude<ProviderSessionProvider, 'codex'>,
    id: string,
  ): Promise<SourceCandidate> {
    const { candidates } = await this.sourceCandidates(provider)
    const candidate = candidates.find((entry) => stableSessionId(provider, this.roots[provider], entry.keyPath) === id)
    if (!candidate) throw new Error(`未找到 ${provider} 会话`)
    return candidate
  }

  private async readExternalMessages(
    session: ProviderSessionSummary,
    consumer?: MessageConsumer,
    retainLimit = DETAIL_MESSAGE_LIMIT,
    byteLimit = this.maxTranscriptBytes,
  ): Promise<MessageReadResult> {
    const messages: ProviderSessionMessage[] = []
    const stats = emptyMessageStats()
    let retainedTextTruncated = false
    // 每一轮做了什么只给详情看；导出（retainLimit 为 0）不读。
    const activity = retainLimit > 0 ? createSessionActivityTracker() : null
    const accept = async (message: ProviderSessionMessage | null): Promise<void> => {
      if (!message) return
      recordMessage(stats, message)
      await consumer?.(message)
      if (retainLimit > 0) {
        const retainedText = truncateMessageText(message.text)
        if (retainedText !== message.text) retainedTextTruncated = true
        const retained = { ...message, text: retainedText }
        messages.push(retained)
        activity?.message(message.role, retained)
        if (messages.length > retainLimit) messages.shift()
      }
    }
    let sourceTruncated = false
    if (session.provider === 'claude') {
      const scan = await scanJsonLines(session.sourcePath, byteLimit, this.maxJsonLineBytes, async (value) => {
        const entry = asRecord(value)
        if (entry && activity) observeClaudeActivity(activity, entry)
        await accept(entry ? parseClaudeMessage(entry) : null)
      })
      stats.invalidLines += scan.invalidLines
      sourceTruncated = scan.sourceTruncated
    } else if (session.provider === 'gemini') {
      if (session.sourcePath.toLowerCase().endsWith('.jsonl')) {
        const state = newProbeState(await safeRegularFileStat(session.sourcePath))
        const seenMessageIds = new Set<string>()
        const scan = await scanJsonLines(session.sourcePath, byteLimit, this.maxJsonLineBytes, async (value) => {
          for (const message of applyGeminiDocument(state, value, seenMessageIds)) await accept(message)
        })
        stats.invalidLines += scan.invalidLines
        sourceTruncated = scan.sourceTruncated
      } else {
        const document = await readJsonBounded(session.sourcePath, byteLimit)
        stats.invalidLines += document.invalidLines
        sourceTruncated = document.sourceTruncated
        if (document.value) {
          const state = newProbeState(await safeRegularFileStat(session.sourcePath))
          for (const message of applyGeminiDocument(state, document.value)) await accept(message)
        }
      }
    } else if (path.basename(session.sourcePath).toLowerCase() === 'chat_history.jsonl') {
      const scan = await scanJsonLines(session.sourcePath, byteLimit, this.maxJsonLineBytes, async (value) => {
        await accept(parseGrokMessage(value))
      })
      stats.invalidLines += scan.invalidLines
      sourceTruncated = scan.sourceTruncated
    }
    activity?.finish()
    return { messages, stats, sourceTruncated, retainedTextTruncated }
  }
}
