import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import { promises as fsPromises } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline'
import { backup, DatabaseSync, type SQLOutputValue } from 'node:sqlite'
import { mapWithConcurrency } from './async-map'
import { readBoundedUtf8FileSync } from './bounded-file'
import { sameLocalPathIdentity } from './path-identity'
import { resolveRelocatedPath } from './relocated-folders'
import {
  appendSafeUtf8File,
  appendSafeUtf8FileSync,
  assertSafeDataFile,
  ensureSafeDataDirectory,
  readSafeUtf8File,
  writeAtomicSafeUtf8File,
} from './safe-local-data'
import {
  createSessionActivityTracker,
  observeCodexActivity,
  type SessionTurnActivity,
} from './session-activity'
import { exportSessionMarkdown, sessionMarkdownFileName } from './session-markdown-export'
import { goneReadErrorCodes, readErrorCode, retryTransientRead } from './session-read-retry'

// Thrown out of the message callback to stop reading at the first match; the
// stream is torn down by the for-await loop that is unwound by it.
const contentFound = new Error('content found')
const MAX_OPERATION_JOURNAL_BYTES = 64 * 1024 * 1024
// The journal is append-only, so a heavy user would eventually reach the 64 MB
// read ceiling, after which every archive and restore is refused for good. Once
// it passes this size and nothing is in flight, keep the last active archive
// per session and the backups of independent copies left for manual review.
const DEFAULT_JOURNAL_COMPACT_BYTES = 8 * 1024 * 1024
// This cap only applies to successful archives, never to copies awaiting review.
// A session archived longer ago than the newest 10 000 is restored into
// sessions/recovered, the same place used when its original folder is gone.
const MAX_RETAINED_COMMITTED_ARCHIVE_ENTRIES = 10_000
const OPERATION_JOURNAL_LABEL = 'Codex 会话操作日志'
const MAX_RECOVERY_WARNING_DETAILS = 32
const MAX_RETAINED_BACKUPS = 20
const BACKUP_RETENTION_MS = 7 * 24 * 60 * 60 * 1000

export type SessionArchiveFilter = 'all' | 'active' | 'archived'

export interface CodexSessionListQuery {
  search?: string
  archive?: SessionArchiveFilter
  page?: number
  pageSize?: number
}

export interface CodexSessionSummary {
  id: string
  title: string
  cwd: string
  model: string
  modelProvider: string
  archived: boolean
  createdAt: number | null
  updatedAt: number | null
  tokensUsed: number
  rolloutAvailable: boolean
}

export interface CodexSessionStats {
  total: number
  active: number
  archived: number
  projects: number
  tokensUsed: number
}

export interface CodexSessionSchemaStatus {
  kind: 'codex-threads' | 'unsupported' | 'missing'
  readable: boolean
  mutationsAllowed: boolean
  reason: string
  columns: string[]
}

export interface CodexSessionPage {
  items: CodexSessionSummary[]
  total: number
  page: number
  pageSize: number
  pages: number
  stats: CodexSessionStats
  schema: CodexSessionSchemaStatus
}

export interface CodexSessionMessage {
  role: string
  text: string
  timestamp: string | null
  /** 只挂在一轮里最后一条 AI 回复上：这一轮跑了哪些命令、改了哪些文件。缺省 = 这一轮没有（旧行为）。 */
  activity?: SessionTurnActivity
}

export interface CodexSessionMessageStats {
  total: number
  user: number
  assistant: number
  system: number
  other: number
  invalidLines: number
}

export interface CodexSessionDetail {
  session: CodexSessionSummary
  messages: CodexSessionMessage[]
  messageStats: CodexSessionMessageStats
  messagesTruncated: boolean
}

export interface CodexSessionMutationResult {
  sessionId: string
  archived: boolean
  backupPath: string
  rolloutPath: string
  operationId: string
}

export interface CodexSessionDeleteResult {
  sessionId: string
  /** 真正从硬盘上删掉的对话原文文件数；原文早已不在时为 0，只删了索引。 */
  deletedFiles: number
}

export interface CodexSessionExportResult {
  sessionId: string
  outputPath: string
  messages: number
  /** 源记录里有读不出来的行（损坏或超长），导出文件因此不完整。缺省 = 完整（旧行为）。 */
  truncated?: boolean
}

export interface CodexSessionsCapabilities {
  schema: CodexSessionSchemaStatus
  databasePath: string
  backupDirectory: string
  trashDirectory: string
  operationJournalPath: string
  permanentDeleteAllowed: boolean
}

export type CodexSessionRecoveryWarningCode =
  | 'journal-read-failed'
  | 'journal-invalid-line'
  | 'journal-compaction-failed'
  | 'backup-cleanup-failed'
  | 'database-unavailable'
  | 'operation-recovery-failed'
  | 'recovery-warnings-suppressed'

export interface CodexSessionRecoveryWarning {
  code: CodexSessionRecoveryWarningCode
  message: string
  detail: {
    lineNumber?: number
    operation?: 'archive' | 'restore'
    errorCode?: string
    pendingOperations?: number
    suppressedWarnings?: number
  }
}

export interface CodexSessionsOptions {
  codexHome?: string
  managerDataDirectory?: string
  databasePath?: string
  now?: () => number
  maxJsonLineBytes?: number
  /** Journal size that triggers compaction; tests lower it. */
  journalCompactBytes?: number
  onRecoveryWarning?: (warning: CodexSessionRecoveryWarning) => void
  hooks?: {
    afterMoveBeforeCommit?: (sourcePath: string, targetPath: string) => void | Promise<void>
  }
}

interface ThreadSchema {
  status: CodexSessionSchemaStatus
  columns: Set<string>
}

interface ThreadRow {
  id: string
  rolloutPath: string
  title: string
  cwd: string
  model: string
  modelProvider: string
  archived: boolean
  createdAt: number | null
  updatedAt: number | null
  tokensUsed: number
}

interface JournalEntry {
  operationId: string
  sessionId: string
  operation: 'archive' | 'restore'
  state: 'pending' | 'ready' | 'committed' | 'rolled-back'
  sourcePath: string
  targetPath: string
  /** 旧日志没有这一项，仍按数据库状态和首行会话编号恢复。 */
  targetIdentity?: string
  retainedCopy?: boolean
  backupPath: string
  timestamp: string
  error?: string
}

interface RecoveryJournalEntry extends JournalEntry {
  state: 'pending' | 'ready'
}

interface ParsedJournal {
  interrupted: RecoveryJournalEntry[]
  retainedCopies: JournalEntry[]
  committedArchives: JournalEntry[]
}

const DEFAULT_PAGE_SIZE = 20
const MAX_PAGE_SIZE = 100
// SQL 的一批可以取 100 条，磁盘检查另限并发，避免同一轮触发整页的文件扫描。
const ROLLOUT_PROBE_CONCURRENCY = 16
const DETAIL_MESSAGE_LIMIT = 250
const DETAIL_TEXT_LIMIT = 24_000
const MAX_ROLLOUT_METADATA_BYTES = 1024 * 1024
const DEFAULT_MAX_JSON_LINE_BYTES = 8 * 1024 * 1024
const MANAGER_DIRECTORY_NAME = '.xingmang-ai-manager'

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function asNumber(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'bigint') return Number(value)
  return 0
}

function nullableNumber(value: unknown): number | null {
  if (value === null || value === undefined) return null
  const number = asNumber(value)
  return Number.isFinite(number) ? number : null
}

function positiveInteger(value: number | undefined, fallback: number, maximum = Number.MAX_SAFE_INTEGER): number {
  if (!Number.isInteger(value) || (value ?? 0) < 1) return fallback
  return Math.min(value as number, maximum)
}

function quoteIdentifier(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`
}

function optionalColumn(columns: Set<string>, name: string, fallback: string): string {
  return columns.has(name) ? quoteIdentifier(name) : fallback
}

function timestampExpression(columns: Set<string>, millisecondName: string, secondName: string): string {
  if (columns.has(millisecondName) && columns.has(secondName)) {
    return `COALESCE(${quoteIdentifier(millisecondName)}, ${quoteIdentifier(secondName)} * 1000)`
  }
  if (columns.has(millisecondName)) return quoteIdentifier(millisecondName)
  if (columns.has(secondName)) return `${quoteIdentifier(secondName)} * 1000`
  return 'NULL'
}

function stripWindowsNamespace(filePath: string): string {
  if (process.platform !== 'win32') return filePath
  if (/^\\\\\?\\UNC\\/i.test(filePath)) return `\\\\${filePath.slice(8)}`
  if (/^\\\\\?\\/i.test(filePath)) return filePath.slice(4)
  return filePath
}

function resolveFilePath(filePath: string): string {
  return path.resolve(stripWindowsNamespace(filePath))
}

function requireAbsoluteCodexHome(value: string): string {
  const selected = value.trim()
  if (!selected || selected.includes('\0') || !path.isAbsolute(stripWindowsNamespace(selected))) {
    throw new Error('CODEX_HOME 必须是不含 NUL 的绝对路径')
  }
  return resolveFilePath(selected)
}

function normalizeForComparison(filePath: string): string {
  const resolved = resolveFilePath(filePath)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function isLexicallyInside(parentPath: string, childPath: string): boolean {
  const relative = path.relative(normalizeForComparison(parentPath), normalizeForComparison(childPath))
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
}

function isInside(parentPath: string, childPath: string): boolean {
  if (isLexicallyInside(parentPath, childPath)) return true
  // Codex canonicalizes the CODEX_HOME we launch it with, so on a profile moved
  // to another disk it records rollout paths under the new location while ours
  // still names the old one. Compare both sides where they really live; a link
  // the relocation policy does not accept stays in the path and still fails.
  return isLexicallyInside(resolveRelocatedPath(stripWindowsNamespace(parentPath)), resolveRelocatedPath(stripWindowsNamespace(childPath)))
}

function outsideCodexHome(label: string): Error {
  return new Error(`${label}不在 CODEX_HOME 内，已拒绝操作`)
}

function ensureInside(parentPath: string, childPath: string, label: string): string {
  const resolved = resolveFilePath(childPath)
  if (!isInside(parentPath, resolved)) throw outsideCodexHome(label)
  return resolved
}

/**
 * validateRollout only accepts a rollout whose real location is inside the real
 * CODEX_HOME. A destination folder that is a link out of it (archived_sessions
 * junctioned to another drive, say) passes the lexical check, so the move and
 * the database update used to succeed while every later detail, export and
 * restore refused the file: the session could never be brought back from the
 * app (D13). Archive and restore ask this same question before anything moves.
 * A folder that does not exist yet is judged by its nearest existing ancestor,
 * because mkdir creates the rest as plain directories under it; a dangling link
 * cannot be shown to stay inside and is refused.
 */
async function isReadableRolloutDirectory(codexHome: string, directory: string): Promise<boolean> {
  const homeRealPath = await fsPromises.realpath(codexHome)
  const missing: string[] = []
  let current = resolveFilePath(directory)
  for (;;) {
    let realPath: string
    try {
      realPath = await fsPromises.realpath(current)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      const dangling = await fsPromises.lstat(current).then(() => true, () => false)
      const parent = path.dirname(current)
      if (dangling || parent === current) return false
      missing.unshift(path.basename(current))
      current = parent
      continue
    }
    return isInside(homeRealPath, path.join(realPath, ...missing))
  }
}

function databaseExists(databasePath: string, mode: 'quiet' | 'report-errors' = 'quiet'): boolean {
  try {
    const info = fs.lstatSync(databasePath)
    // The session database is an application-owned file. Following a link here
    // could make a malformed CODEX_HOME expose an unrelated SQLite database.
    return info.isFile() && info.nlink <= 1 && !info.isSymbolicLink()
  } catch (error) {
    // A failed list must not be cached as an empty one. Startup recovery and
    // mutations keep their existing "database unavailable" handling.
    if (mode === 'report-errors' && !goneReadErrorCodes.has(readErrorCode(error))) throw error
    return false
  }
}

function openReadOnly(databasePath: string): DatabaseSync {
  const database = new DatabaseSync(databasePath, { readOnly: true, allowExtension: false })
  database.exec('PRAGMA query_only = ON; PRAGMA busy_timeout = 5000;')
  return database
}

function inspectSchema(database: DatabaseSync): ThreadSchema {
  const table = database.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'threads'",
  ).get()
  if (!table) {
    return {
      columns: new Set(),
      status: {
        kind: 'unsupported',
        readable: false,
        mutationsAllowed: false,
        reason: '未找到 Codex threads 表，仅允许检查数据库',
        columns: [],
      },
    }
  }

  const columns = new Set(
    database.prepare("PRAGMA table_info('threads')").all()
      .map((row) => asString((row as Record<string, SQLOutputValue>).name))
      .filter(Boolean),
  )
  const readable = columns.has('id')
  const mutationsAllowed = readable
    && columns.has('rollout_path')
    && columns.has('archived')
  const reason = !readable
    ? 'threads 表缺少 id 列，未识别的 schema 不会被写入'
    : mutationsAllowed
      ? '已识别 Codex threads schema，已开放受保护的归档与恢复'
      : '可读取会话，但 schema 缺少归档所需列，写操作已禁用'
  return {
    columns,
    status: {
      kind: readable ? 'codex-threads' : 'unsupported',
      readable,
      mutationsAllowed,
      reason,
      columns: [...columns].sort(),
    },
  }
}

function missingSchemaStatus(): CodexSessionSchemaStatus {
  return {
    kind: 'missing',
    readable: false,
    mutationsAllowed: false,
    reason: '未找到 Codex 会话数据库',
    columns: [],
  }
}

function metadataSelect(columns: Set<string>): string {
  return [
    'id AS id',
    `${optionalColumn(columns, 'title', "''")} AS title`,
    `${optionalColumn(columns, 'cwd', "''")} AS cwd`,
    `${optionalColumn(columns, 'model', "''")} AS model`,
    `${optionalColumn(columns, 'model_provider', "''")} AS model_provider`,
    `${optionalColumn(columns, 'archived', '0')} AS archived`,
    `${timestampExpression(columns, 'created_at_ms', 'created_at')} AS created_at_ms`,
    `${timestampExpression(columns, 'updated_at_ms', 'updated_at')} AS updated_at_ms`,
    `${optionalColumn(columns, 'tokens_used', '0')} AS tokens_used`,
  ].join(', ')
}

function threadSelect(columns: Set<string>): string {
  return `${metadataSelect(columns)}, ${optionalColumn(columns, 'rollout_path', "''")} AS rollout_path`
}

function mapThreadRow(row: Record<string, SQLOutputValue>): ThreadRow {
  return {
    id: asString(row.id),
    rolloutPath: asString(row.rollout_path),
    title: asString(row.title),
    cwd: asString(row.cwd),
    model: asString(row.model),
    modelProvider: asString(row.model_provider),
    archived: asNumber(row.archived) !== 0,
    createdAt: nullableNumber(row.created_at_ms),
    updatedAt: nullableNumber(row.updated_at_ms),
    tokensUsed: asNumber(row.tokens_used),
  }
}

function toMetadata(row: ThreadRow): Omit<CodexSessionSummary, 'rolloutAvailable'> {
  return {
    id: row.id,
    title: row.title || row.id,
    cwd: row.cwd,
    model: row.model,
    modelProvider: row.modelProvider,
    archived: row.archived,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    tokensUsed: row.tokensUsed,
  }
}

// On Windows even a page of synchronous stats can block the window while a
// scanner inspects each file. Only probe the rollouts the caller will use.
async function rolloutAvailable(rolloutPath: string, codexHome: string): Promise<boolean> {
  if (!rolloutPath || !isInside(codexHome, rolloutPath)) return false
  const info = await fsPromises.lstat(rolloutPath)
  return info.isFile() && info.nlink === 1 && !info.isSymbolicLink()
}

async function toSummary(row: ThreadRow, codexHome: string): Promise<CodexSessionSummary> {
  const available = await rolloutAvailable(row.rolloutPath, codexHome).catch(() => false)
  return { ...toMetadata(row), rolloutAvailable: available }
}

function searchClause(columns: Set<string>, search: string): { sql: string; values: string[] } {
  const searchable = ['id', 'title', 'cwd', 'model', 'model_provider', 'first_user_message']
    .filter((column) => columns.has(column))
  if (!search || searchable.length === 0) return { sql: '', values: [] }
  const escaped = search.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_')
  return {
    sql: `(${searchable.map((column) => `COALESCE(${quoteIdentifier(column)}, '') LIKE ? ESCAPE '\\'`).join(' OR ')})`,
    values: searchable.map(() => `%${escaped}%`),
  }
}

function whereClause(
  columns: Set<string>,
  query: CodexSessionListQuery,
): { sql: string; values: Array<string | number> } {
  const clauses: string[] = []
  const values: Array<string | number> = []
  if (columns.has('archived') && query.archive && query.archive !== 'all') {
    clauses.push(`${quoteIdentifier('archived')} = ?`)
    values.push(query.archive === 'archived' ? 1 : 0)
  }
  const search = searchClause(columns, query.search?.trim() ?? '')
  if (search.sql) {
    clauses.push(search.sql)
    values.push(...search.values)
  }
  return { sql: clauses.length ? ` WHERE ${clauses.join(' AND ')}` : '', values }
}

function bindAll(statement: ReturnType<DatabaseSync['prepare']>, values: Array<string | number>): unknown[] {
  return statement.all(...values)
}

function getThread(database: DatabaseSync, schema: ThreadSchema, sessionId: string): ThreadRow {
  if (!schema.status.readable) throw new Error(schema.status.reason)
  const row = database.prepare(
    `SELECT ${threadSelect(schema.columns)} FROM threads WHERE id = ? LIMIT 1`,
  ).get(sessionId) as Record<string, SQLOutputValue> | undefined
  if (!row) throw new Error(`未找到会话：${sessionId}`)
  return mapThreadRow(row)
}

function contentText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map((item) => {
    const record = asRecord(item)
    if (!record) return ''
    if (typeof record.text === 'string') return record.text
    if (typeof record.input_text === 'string') return record.input_text
    if (typeof record.output_text === 'string') return record.output_text
    return ''
  }).filter(Boolean).join('\n')
}

function extractMessage(value: unknown): CodexSessionMessage | null {
  const entry = asRecord(value)
  if (!entry || entry.type !== 'response_item') return null
  const payload = asRecord(entry.payload)
  if (!payload || payload.type !== 'message') return null
  const role = asString(payload.role) || 'other'
  const text = contentText(payload.content).trim()
  if (!text) return null
  return {
    role,
    text,
    timestamp: typeof entry.timestamp === 'string' ? entry.timestamp : null,
  }
}

async function validateRollout(codexHome: string, rolloutPath: string, sessionId: string): Promise<string> {
  return (await inspectRollout(codexHome, rolloutPath, sessionId)).filePath
}

async function inspectRollout(
  codexHome: string,
  rolloutPath: string,
  sessionId: string,
): Promise<{ filePath: string; identity: string }> {
  if (!rolloutPath) throw new Error('会话缺少 rollout_path，已拒绝操作')
  const safePath = ensureInside(codexHome, rolloutPath, 'rollout_path')
  const info = await fsPromises.lstat(safePath)
  if (!info.isFile() || info.isSymbolicLink() || info.nlink > 1) {
    throw new Error('rollout_path 不是单链接普通文件，已拒绝操作')
  }
  const homeRealPath = await fsPromises.realpath(codexHome)
  const rolloutRealPath = await fsPromises.realpath(safePath)
  if (!isInside(homeRealPath, rolloutRealPath)) {
    throw new Error('rollout_path 经由符号链接越出 CODEX_HOME，已拒绝操作')
  }

  const { firstLine, identity } = await readFirstLineBounded(
    rolloutRealPath,
    MAX_ROLLOUT_METADATA_BYTES,
    'rollout 首条元数据',
  )
  if (!firstLine) throw new Error('rollout 文件为空，已拒绝操作')
  let first: unknown
  try {
    first = JSON.parse(firstLine) as unknown
  } catch {
    throw new Error('rollout 首条记录不是有效 JSON，已拒绝操作')
  }
  const record = asRecord(first)
  const payload = asRecord(record?.payload)
  if (record?.type !== 'session_meta' || asString(payload?.id) !== sessionId) {
    throw new Error('rollout 首条 session_meta.id 与 SQLite 会话 ID 不匹配')
  }
  return { filePath: sameLocalPathIdentity(safePath, rolloutRealPath) ? safePath : rolloutRealPath, identity }
}

async function readFirstLineBounded(filePath: string, maximumBytes: number, label: string): Promise<{
  firstLine: string
  identity: string
}> {
  const handle = await fsPromises.open(filePath, 'r')
  try {
    // Capture the identity from the very handle whose session id we validate.
    // A later lookup by path could refer to a replacement installed during backup.
    const before = await handle.stat({ bigint: true })
    if (!before.isFile() || before.nlink !== 1n) throw new Error(`${label}不是单链接普通文件`)
    const length = Math.min(Number(before.size), maximumBytes + 1)
    const buffer = Buffer.allocUnsafe(length)
    let offset = 0
    while (offset < length) {
      const { bytesRead } = await handle.read(buffer, offset, length - offset, offset)
      if (bytesRead === 0) break
      offset += bytesRead
    }
    const newline = buffer.subarray(0, offset).indexOf(0x0a)
    if (newline < 0 && before.size > maximumBytes) throw new Error(`${label}超过 1024 KB 安全上限`)
    const after = await handle.stat({ bigint: true })
    if (after.size !== before.size || after.nlink !== before.nlink) throw new Error(`${label}在读取过程中发生变化`)
    return {
      firstLine: buffer.subarray(0, newline >= 0 ? newline : offset).toString('utf8').trim(),
      identity: fileIdentity(before),
    }
  } finally {
    await handle.close()
  }
}

function validateRolloutIdentitySync(rolloutPath: string, sessionId: string): void {
  const descriptor = fs.openSync(rolloutPath, 'r')
  const chunks: Buffer[] = []
  const buffer = Buffer.allocUnsafe(4096)
  let bytesRead = 0
  let total = 0
  const maximumMetadataBytes = 1024 * 1024
  try {
    while (total < maximumMetadataBytes) {
      bytesRead = fs.readSync(descriptor, buffer, 0, buffer.length, total)
      if (bytesRead === 0) break
      chunks.push(Buffer.from(buffer.subarray(0, bytesRead)))
      total += bytesRead
      if (buffer.subarray(0, bytesRead).includes(0x0a)) break
    }
  } finally {
    fs.closeSync(descriptor)
  }
  const firstLine = Buffer.concat(chunks).toString('utf8').split(/\r?\n/, 1)[0]?.trim()
  if (!firstLine) throw new Error('中断操作的 rollout 文件为空')
  let parsed: unknown
  try {
    parsed = JSON.parse(firstLine) as unknown
  } catch {
    throw new Error('中断操作的 rollout 首条记录不是有效 JSON')
  }
  const record = asRecord(parsed)
  const payload = asRecord(record?.payload)
  if (record?.type !== 'session_meta' || asString(payload?.id) !== sessionId) {
    throw new Error('中断操作的 rollout 与 SQLite 会话 ID 不匹配')
  }
}

interface StreamMessagesOptions {
  /** 每一行解析出来的原样 JSON（记录详情里那一轮跑了什么，session-activity.ts）。 */
  onEntry?: (value: unknown) => void
  /** 只读文件开头这么多字节。缺省 = 读完整个文件（旧行为）。 */
  maxBytes?: number
}

async function streamMessages(
  rolloutPath: string,
  maximumLineBytes: number,
  onMessage: (message: CodexSessionMessage) => void | Promise<void>,
  options: StreamMessagesOptions = {},
): Promise<CodexSessionMessageStats> {
  const stats: CodexSessionMessageStats = {
    total: 0,
    user: 0,
    assistant: 0,
    system: 0,
    other: 0,
    invalidLines: 0,
  }
  const consumeLine = async (line: string): Promise<void> => {
    const trimmed = line.replace(/\r$/, '').trim()
    if (!trimmed) return
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed) as unknown
    } catch {
      stats.invalidLines += 1
      return
    }
    options.onEntry?.(parsed)
    const message = extractMessage(parsed)
    if (!message) return
    stats.total += 1
    if (message.role === 'user') stats.user += 1
    else if (message.role === 'assistant') stats.assistant += 1
    else if (message.role === 'system' || message.role === 'developer') stats.system += 1
    else stats.other += 1
    await onMessage(message)
  }

  const input = fs.createReadStream(rolloutPath, {
    encoding: 'utf8',
    highWaterMark: 64 * 1024,
    ...(options.maxBytes !== undefined ? { end: Math.max(0, options.maxBytes - 1) } : {}),
  })
  let pending = ''
  let droppingOversizedLine = false
  for await (const rawChunk of input) {
    const chunk = rawChunk as string
    let start = 0
    for (let index = 0; index < chunk.length; index += 1) {
      if (chunk.charCodeAt(index) !== 10) continue
      const segment = chunk.slice(start, index)
      start = index + 1
      if (droppingOversizedLine) {
        droppingOversizedLine = false
        continue
      }
      if (Buffer.byteLength(pending, 'utf8') + Buffer.byteLength(segment, 'utf8') > maximumLineBytes) {
        pending = ''
        stats.invalidLines += 1
        continue
      }
      await consumeLine(pending + segment)
      pending = ''
    }
    const remainder = chunk.slice(start)
    if (droppingOversizedLine) continue
    if (Buffer.byteLength(pending, 'utf8') + Buffer.byteLength(remainder, 'utf8') > maximumLineBytes) {
      pending = ''
      droppingOversizedLine = true
      stats.invalidLines += 1
    } else {
      pending += remainder
    }
  }
  if (!droppingOversizedLine && pending) await consumeLine(pending)
  return stats
}

/**
 * `moveFileDurably` reserves the target with a hard link before unlinking the
 * source, so an interrupted move can leave both names on a single inode.
 * Dropping either name is only safe once that exact shape is confirmed — an
 * unrelated file that happens to sit at the target must never be removed.
 */
function isSameInodeLinkPair(sourceInfo: fs.BigIntStats, targetInfo: fs.BigIntStats): boolean {
  return sourceInfo.isFile() && !sourceInfo.isSymbolicLink()
    && targetInfo.isFile() && !targetInfo.isSymbolicLink()
    && sourceInfo.nlink === 2n && targetInfo.nlink === 2n
    && sourceInfo.dev === targetInfo.dev
    && sourceInfo.ino === targetInfo.ino
}

interface MoveProgress {
  sourceIdentity: string
  reservation?: 'link' | 'copy'
  targetIdentity?: string
  copiedFrom?: fs.BigIntStats
  copiedTo?: fs.BigIntStats
  moved?: boolean
}

function fileIdentity(info: fs.BigIntStats): string {
  return `${info.dev}:${info.ino}`
}

function assertMoveTarget(info: fs.BigIntStats, identity: string | undefined, links: bigint): void {
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== links
    || (identity !== undefined && fileIdentity(info) !== identity)) {
    throw new Error('会话目标文件已变化，已保留现状和备份')
  }
}

// A failed link/copy never grants ownership of an existing target. Even if
// our reservation succeeded, check both names again before dropping either.
async function assertReservation(sourcePath: string, targetPath: string, move: MoveProgress): Promise<void> {
  const [source, target] = await Promise.all([
    fsPromises.lstat(sourcePath, { bigint: true }),
    fsPromises.lstat(targetPath, { bigint: true }),
  ])
  assertReservationFiles(source, target, move)
}

function assertReservationFiles(source: fs.BigIntStats, target: fs.BigIntStats, move: MoveProgress): void {
  assertMoveTarget(source, move.sourceIdentity, move.reservation === 'link' ? 2n : 1n)
  if (move.reservation === 'link') {
    assertMoveTarget(target, move.targetIdentity, 2n)
    if (!isSameInodeLinkPair(source, target)) throw new Error('会话文件已变化，无法自动清理副本')
  } else {
    if (!move.targetIdentity) throw new Error('无法确认会话副本，已保留现状和备份')
    assertMoveTarget(target, move.targetIdentity, 1n)
    const before = move.copiedFrom
    const after = move.copiedTo
    if (!before || !after || source.size !== before.size || target.size !== before.size
      || source.mtimeNs !== before.mtimeNs || source.ctimeNs !== before.ctimeNs
      || target.mtimeNs !== after.mtimeNs || target.ctimeNs !== after.ctimeNs) {
      throw new Error('会话原文在复制期间发生变化，已保留现状和备份')
    }
  }
}

async function removeReservation(sourcePath: string, targetPath: string, move: MoveProgress): Promise<boolean> {
  await assertReservation(sourcePath, targetPath, move)
  return fsPromises.rm(targetPath).then(() => true, () => false)
}

function copySize(before: fs.BigIntStats, move: MoveProgress): number {
  assertMoveTarget(before, move.sourceIdentity, 1n)
  const size = Number(before.size)
  if (!Number.isSafeInteger(size)) throw new Error('会话原文过大，无法安全复制')
  return size
}

// copyFile followed by open would let a sync client substitute its own file
// before we record the identity. Keep both handles and copy only the bytes
// present at the start, even if Codex is still appending to the transcript.
async function copyRolloutExclusive(sourcePath: string, targetPath: string, move: MoveProgress): Promise<void> {
  const source = await fsPromises.open(sourcePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0))
  try {
    const before = await source.stat({ bigint: true })
    const size = copySize(before, move)
    const target = await fsPromises.open(targetPath, 'wx', 0o600)
    move.reservation = 'copy'
    try {
      move.targetIdentity = fileIdentity(await target.stat({ bigint: true }))
      const buffer = Buffer.allocUnsafe(Math.min(size, 1024 * 1024))
      let offset = 0
      while (offset < size) {
        const { bytesRead } = await source.read(buffer, 0, Math.min(buffer.length, size - offset), offset)
        if (!bytesRead) throw new Error('会话原文在复制期间发生变化')
        let written = 0
        while (written < bytesRead) {
          const { bytesWritten } = await target.write(buffer, written, bytesRead - written, offset + written)
          if (!bytesWritten) throw new Error('会话副本写入失败')
          written += bytesWritten
        }
        offset += bytesRead
      }
      await target.sync()
      move.copiedFrom = before
      move.copiedTo = await target.stat({ bigint: true })
    } finally {
      await target.close()
    }
  } finally {
    await source.close()
  }
}

async function moveFileDurably(
  sourcePath: string,
  targetPath: string,
  move: MoveProgress,
  recordCopy?: (identity: string) => Promise<void>,
): Promise<void> {
  await fsPromises.mkdir(path.dirname(targetPath), { recursive: true })
  // A hard-link gives us an atomic, no-overwrite target reservation on the
  // same volume. Falling back to an exclusive open keeps the same no-overwrite
  // guarantee across volumes and on filesystems that do not support links.
  try {
    try {
      await fsPromises.link(sourcePath, targetPath)
      move.reservation = 'link'
      move.targetIdentity = move.sourceIdentity
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'EXDEV' && code !== 'EPERM' && code !== 'EOPNOTSUPP') throw error
      await copyRolloutExclusive(sourcePath, targetPath, move)
      if (move.targetIdentity) await recordCopy?.(move.targetIdentity)
    }
    if (move.reservation === 'link') {
      const targetHandle = await fsPromises.open(targetPath, 'r+')
      try {
        assertMoveTarget(await targetHandle.stat({ bigint: true }), move.targetIdentity, 2n)
        await targetHandle.sync()
      } finally {
        await targetHandle.close()
      }
    }
    await assertReservation(sourcePath, targetPath, move)
    await fsPromises.rm(sourcePath)
    move.moved = true
  } catch (error) {
    if (move.reservation && await removeReservation(sourcePath, targetPath, move).catch(() => false)) {
      delete move.reservation
    }
    throw error
  }
}

// Startup recovery runs before the service accepts reads. Keep the same
// exclusive handles and ownership checks as the asynchronous archive path.
function copyRolloutExclusiveSync(sourcePath: string, targetPath: string, move: MoveProgress): void {
  const source = fs.openSync(sourcePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0))
  try {
    const before = fs.fstatSync(source, { bigint: true })
    const size = copySize(before, move)
    const target = fs.openSync(targetPath, 'wx', 0o600)
    move.reservation = 'copy'
    try {
      move.targetIdentity = fileIdentity(fs.fstatSync(target, { bigint: true }))
      const buffer = Buffer.allocUnsafe(Math.min(size, 1024 * 1024))
      let offset = 0
      while (offset < size) {
        const bytes = fs.readSync(source, buffer, 0, Math.min(buffer.length, size - offset), offset)
        if (!bytes) throw new Error('会话原文在复制期间发生变化')
        let written = 0
        while (written < bytes) {
          const count = fs.writeSync(target, buffer, written, bytes - written, offset + written)
          if (!count) throw new Error('会话副本写入失败')
          written += count
        }
        offset += bytes
      }
      fs.fsyncSync(target)
      move.copiedFrom = before
      move.copiedTo = fs.fstatSync(target, { bigint: true })
    } finally {
      fs.closeSync(target)
    }
  } finally {
    fs.closeSync(source)
  }
}

function moveFileDurablySync(sourcePath: string, targetPath: string, sourceIdentity: string): void {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true })
  const move: MoveProgress = { sourceIdentity }
  function checkReservation(): void {
    assertReservationFiles(fs.lstatSync(sourcePath, { bigint: true }), fs.lstatSync(targetPath, { bigint: true }), move)
  }
  try {
    try {
      fs.linkSync(sourcePath, targetPath)
      move.reservation = 'link'
      move.targetIdentity = sourceIdentity
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'EXDEV' && code !== 'EPERM' && code !== 'EOPNOTSUPP') throw error
      copyRolloutExclusiveSync(sourcePath, targetPath, move)
    }
    if (move.reservation === 'link') {
      const descriptor = fs.openSync(targetPath, 'r+')
      try {
        assertMoveTarget(fs.fstatSync(descriptor, { bigint: true }), sourceIdentity, 2n)
        fs.fsyncSync(descriptor)
      } finally {
        fs.closeSync(descriptor)
      }
    }
    checkReservation()
    fs.rmSync(sourcePath)
  } catch (error) {
    if (move.reservation) {
      try {
        checkReservation()
        fs.rmSync(targetPath)
      } catch {
        // A changed file belongs to another writer. Leave both names and the journal intact.
      }
    }
    throw error
  }
}

async function availableTarget(directory: string, basename: string, sessionId: string): Promise<string> {
  const direct = path.join(directory, basename)
  try {
    await fsPromises.lstat(direct)
  } catch {
    return direct
  }
  const extension = path.extname(basename)
  const stem = path.basename(basename, extension)
  return path.join(directory, `${stem}-${sessionId.slice(0, 8)}-${randomUUID().slice(0, 8)}${extension}`)
}

function mutationUpdateSql(columns: Set<string>): string {
  const assignments = ['archived = ?', 'rollout_path = ?']
  if (columns.has('archived_at')) assignments.push('archived_at = ?')
  return `UPDATE threads SET ${assignments.join(', ')} WHERE id = ?`
}

function mutationUpdateValues(
  columns: Set<string>,
  archived: boolean,
  rolloutPath: string,
  now: number,
  sessionId: string,
): Array<string | number | null> {
  const values: Array<string | number | null> = [archived ? 1 : 0, rolloutPath]
  if (columns.has('archived_at')) values.push(archived ? Math.floor(now / 1000) : null)
  values.push(sessionId)
  return values
}

function isJournalEntry(value: unknown): value is JournalEntry {
  const entry = asRecord(value)
  return Boolean(
    entry
    && typeof entry.operationId === 'string'
    && typeof entry.sessionId === 'string'
    && (entry.operation === 'archive' || entry.operation === 'restore')
    && (entry.state === 'pending' || entry.state === 'ready' || entry.state === 'committed' || entry.state === 'rolled-back')
    && typeof entry.sourcePath === 'string'
    && typeof entry.targetPath === 'string'
    && (entry.targetIdentity === undefined || typeof entry.targetIdentity === 'string')
    && (entry.retainedCopy === undefined || typeof entry.retainedCopy === 'boolean')
    && typeof entry.backupPath === 'string'
    && typeof entry.timestamp === 'string',
  )
}

function recoveryErrorCode(error: unknown): string {
  const candidate = error as { code?: unknown; name?: unknown }
  if (typeof candidate?.code === 'string' && /^[A-Z0-9_]{1,64}$/.test(candidate.code)) {
    return candidate.code
  }
  if (typeof candidate?.name === 'string' && /^[A-Za-z][A-Za-z0-9]{0,63}$/.test(candidate.name)) {
    return candidate.name
  }
  return 'UNKNOWN_ERROR'
}

function isExplicitlyTruncatedJson(line: string, error: unknown): boolean {
  if (!(error instanceof SyntaxError)) return false
  const input = line.trimEnd()
  const message = error.message
  if (/unexpected end of json input|unterminated string/i.test(message)) return true
  const position = message.match(/\bposition\s+(\d+)\b/i)?.[1]
  return position !== undefined && Number(position) >= input.length
}

export class CodexSessionsService {
  readonly codexHome: string
  readonly databasePath: string
  readonly managerDataDirectory: string
  readonly backupDirectory: string
  readonly trashDirectory: string
  readonly operationJournalPath: string
  private readonly now: () => number
  private readonly maxJsonLineBytes: number
  private readonly journalCompactBytes: number
  private readonly onRecoveryWarning: NonNullable<CodexSessionsOptions['onRecoveryWarning']>
  private readonly hooks: NonNullable<CodexSessionsOptions['hooks']>
  private mutationQueue: Promise<unknown> = Promise.resolve()
  private recoveryWarningsEmitted = 0
  private recoveryWarningsSuppressed = 0
  private journalUnreadable = false

  constructor(options: CodexSessionsOptions = {}) {
    this.codexHome = options.codexHome === undefined
      ? path.join(os.homedir(), '.codex')
      : requireAbsoluteCodexHome(options.codexHome)
    this.databasePath = resolveFilePath(options.databasePath ?? path.join(this.codexHome, 'state_5.sqlite'))
    this.managerDataDirectory = resolveFilePath(
      options.managerDataDirectory ?? path.join(os.homedir(), MANAGER_DIRECTORY_NAME, 'sessions'),
    )
    this.backupDirectory = path.join(this.managerDataDirectory, 'backups')
    this.trashDirectory = path.join(this.managerDataDirectory, 'trash')
    this.operationJournalPath = path.join(this.managerDataDirectory, 'operations.jsonl')
    this.now = options.now ?? Date.now
    this.maxJsonLineBytes = positiveInteger(
      options.maxJsonLineBytes,
      DEFAULT_MAX_JSON_LINE_BYTES,
      64 * 1024 * 1024,
    )
    this.journalCompactBytes = positiveInteger(
      options.journalCompactBytes,
      DEFAULT_JOURNAL_COMPACT_BYTES,
      MAX_OPERATION_JOURNAL_BYTES,
    )
    this.onRecoveryWarning = options.onRecoveryWarning ?? (() => undefined)
    this.hooks = options.hooks ?? {}
    try {
      this.recoverInterruptedOperations()
    } finally {
      this.flushSuppressedRecoveryWarnings()
    }
    // A journal that grew past the threshold before this version shrinks once
    // at startup, off the synchronous constructor and ahead of any mutation.
    void this.enqueueMutation(() => this.compactJournalIfNeeded())
  }

  capabilities(): CodexSessionsCapabilities {
    const schema = this.schemaStatus()
    return {
      schema,
      databasePath: this.databasePath,
      backupDirectory: this.backupDirectory,
      trashDirectory: this.trashDirectory,
      operationJournalPath: this.operationJournalPath,
      permanentDeleteAllowed: schema.mutationsAllowed,
    }
  }

  schemaStatus(): CodexSessionSchemaStatus {
    if (!databaseExists(this.databasePath, 'report-errors')) return missingSchemaStatus()
    const database = openReadOnly(this.databasePath)
    try {
      return inspectSchema(database).status
    } finally {
      database.close()
    }
  }

  async findById(sessionId: string): Promise<Pick<CodexSessionSummary, 'id' | 'cwd'>> {
    if (!databaseExists(this.databasePath, 'report-errors')) throw new Error('未找到这条记录')
    const database = openReadOnly(this.databasePath)
    try {
      const schema = inspectSchema(database)
      if (!schema.status.readable) throw new Error(schema.status.reason)
      const row = database.prepare(
        `SELECT id, ${optionalColumn(schema.columns, 'cwd', "''")} AS cwd FROM threads WHERE id = ? LIMIT 1`,
      ).get(sessionId)
      if (!row) throw new Error('未找到这条记录')
      return { id: asString(row.id), cwd: asString(row.cwd) }
    } finally {
      database.close()
    }
  }

  // 跨工具记录页先按元数据合并、筛选，再决定要看哪些正文。一次查询拿同一份
  // 快照，避免翻页期间 Codex 新增记录造成重复或漏项，也不反复算整库统计。
  async listMetadata(): Promise<Omit<CodexSessionSummary, 'rolloutAvailable'>[]> {
    if (!databaseExists(this.databasePath, 'report-errors')) return []
    const database = openReadOnly(this.databasePath)
    try {
      const schema = inspectSchema(database)
      if (!schema.status.readable) return []
      const order = timestampExpression(schema.columns, 'updated_at_ms', 'updated_at')
      return database.prepare(
        `SELECT ${metadataSelect(schema.columns)} FROM threads ORDER BY COALESCE(${order}, 0) DESC, id DESC`,
      ).all().map((row) => toMetadata(mapThreadRow(row)))
    } finally {
      database.close()
    }
  }

  async availableRollouts(sessionIds: readonly string[], onReadFailure?: (id: string) => void): Promise<Set<string>> {
    const available = new Set<string>()
    const ids = [...new Set(sessionIds)]
    if (!ids.length || !databaseExists(this.databasePath, 'report-errors')) return available
    const rows: Array<{ id: string; rolloutPath: string }> = []
    const database = openReadOnly(this.databasePath)
    try {
      const schema = inspectSchema(database)
      if (!schema.status.readable || !schema.columns.has('rollout_path')) return available
      for (let offset = 0; offset < ids.length; offset += MAX_PAGE_SIZE) {
        const batch = ids.slice(offset, offset + MAX_PAGE_SIZE)
        const placeholders = batch.map(() => '?').join(', ')
        const statement = database.prepare(`SELECT id, rollout_path FROM threads WHERE id IN (${placeholders})`)
        for (const row of statement.all(...batch)) {
          rows.push({ id: asString(row.id), rolloutPath: asString(row.rollout_path) })
        }
      }
    } finally {
      database.close()
    }
    await mapWithConcurrency(rows, ROLLOUT_PROBE_CONCURRENCY, async (row) => {
      try {
        if (await retryTransientRead(() => rolloutAvailable(row.rolloutPath, this.codexHome))) available.add(row.id)
      } catch (error) {
        if (!goneReadErrorCodes.has(readErrorCode(error))) onReadFailure?.(row.id)
      }
    })
    return available
  }

  async list(query: CodexSessionListQuery = {}): Promise<CodexSessionPage> {
    const page = positiveInteger(query.page, 1)
    const pageSize = positiveInteger(query.pageSize, DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE)
    if (!databaseExists(this.databasePath, 'report-errors')) {
      return {
        items: [], total: 0, page, pageSize, pages: 0,
        stats: { total: 0, active: 0, archived: 0, projects: 0, tokensUsed: 0 },
        schema: missingSchemaStatus(),
      }
    }

    let snapshot: Omit<CodexSessionPage, 'items'> & { rows: ThreadRow[] }
    const database = openReadOnly(this.databasePath)
    try {
      const schema = inspectSchema(database)
      if (!schema.status.readable) {
        return {
          items: [], total: 0, page, pageSize, pages: 0,
          stats: { total: 0, active: 0, archived: 0, projects: 0, tokensUsed: 0 },
          schema: schema.status,
        }
      }
      const where = whereClause(schema.columns, query)
      const totalRow = database.prepare(`SELECT COUNT(*) AS count FROM threads${where.sql}`)
        .get(...where.values) as Record<string, SQLOutputValue>
      const total = asNumber(totalRow.count)
      const pages = total === 0 ? 0 : Math.ceil(total / pageSize)
      const safePage = pages === 0 ? 1 : Math.min(page, pages)
      const order = timestampExpression(schema.columns, 'updated_at_ms', 'updated_at')
      const statement = database.prepare(
        `SELECT ${threadSelect(schema.columns)} FROM threads${where.sql}
         ORDER BY COALESCE(${order}, 0) DESC, id DESC LIMIT ? OFFSET ?`,
      )
      const rows = bindAll(statement, [...where.values, pageSize, (safePage - 1) * pageSize])
        .map((row) => mapThreadRow(row as Record<string, SQLOutputValue>))
      const stats = database.prepare(
        `SELECT COUNT(*) AS total,
          ${schema.columns.has('archived') ? 'SUM(CASE WHEN archived = 0 THEN 1 ELSE 0 END)' : 'COUNT(*)'} AS active,
          ${schema.columns.has('archived') ? 'SUM(CASE WHEN archived <> 0 THEN 1 ELSE 0 END)' : '0'} AS archived,
          ${schema.columns.has('cwd') ? "COUNT(DISTINCT NULLIF(cwd, ''))" : '0'} AS projects,
          ${schema.columns.has('tokens_used') ? 'COALESCE(SUM(tokens_used), 0)' : '0'} AS tokens_used
         FROM threads`,
      ).get() as Record<string, SQLOutputValue>
      snapshot = {
        rows,
        total,
        page: safePage,
        pageSize,
        pages,
        stats: {
          total: asNumber(stats.total),
          active: asNumber(stats.active),
          archived: asNumber(stats.archived),
          projects: asNumber(stats.projects),
          tokensUsed: asNumber(stats.tokens_used),
        },
        schema: schema.status,
      }
    } finally {
      database.close()
    }
    // Close the database before awaiting the rollout checks so no read-only
    // handle stays open across the event loop while Codex writes to it.
    const { rows, ...summary } = snapshot
    return {
      ...summary,
      items: await mapWithConcurrency(rows, ROLLOUT_PROBE_CONCURRENCY, (row) => toSummary(row, this.codexHome)),
    }
  }

  async detail(sessionId: string): Promise<CodexSessionDetail> {
    const { row, schema } = this.readThread(sessionId)
    if (!schema.status.readable) throw new Error(schema.status.reason)
    const rolloutPath = await validateRollout(this.codexHome, row.rolloutPath, row.id)
    const messages: CodexSessionMessage[] = []
    let textTruncated = false
    const activity = createSessionActivityTracker()
    const messageStats = await streamMessages(rolloutPath, this.maxJsonLineBytes, (message) => {
      // 预览上限只约束 IPC 返回内容；导出复用解析器，不能在解析阶段丢掉正文（#600）。
      let retained = message
      if (message.text.length > DETAIL_TEXT_LIMIT) {
        textTruncated = true
        retained = { ...message, text: `${message.text.slice(0, DETAIL_TEXT_LIMIT)}\n…` }
      }
      messages.push(retained)
      activity.message(message.role, retained)
      if (messages.length > DETAIL_MESSAGE_LIMIT) messages.shift()
    }, { onEntry: (value) => observeCodexActivity(activity, value) })
    activity.finish()
    return {
      session: await toSummary(row, this.codexHome),
      messages,
      messageStats,
      // 跳过的坏行也是看不到的内容（#491），和只留最近若干条一样算「不完整」。
      messagesTruncated: textTruncated || messageStats.total > messages.length || messageStats.invalidLines > 0,
    }
  }

  /**
   * 这段对话里有没有说过 `needle`（记录页「同时搜索对话内容」）。`needle` 由调用方统一转成
   * 小写；只读文件开头 `maxBytes` 字节，读到第一处就停。
   */
  async contentMatches(sessionId: string, needle: string, maxBytes: number): Promise<boolean> {
    const { row, schema } = this.readThread(sessionId)
    if (!schema.status.readable) return false
    const rolloutPath = await validateRollout(this.codexHome, row.rolloutPath, row.id)
    try {
      await streamMessages(rolloutPath, this.maxJsonLineBytes, (message) => {
        if (message.text.toLocaleLowerCase().includes(needle)) throw contentFound
      }, { maxBytes })
    } catch (error) {
      if (error === contentFound) return true
      throw error
    }
    return false
  }

  async exportMarkdown(sessionId: string, destinationPath: string): Promise<CodexSessionExportResult> {
    const { row } = this.readThread(sessionId)
    const rolloutPath = await validateRollout(this.codexHome, row.rolloutPath, row.id)
    const exported = await exportSessionMarkdown({
      destinationPath,
      fileName: sessionMarkdownFileName(row.title, 'Codex-session', row.id),
      title: row.title || row.id,
      identity: [['会话 ID', row.id]],
      cwd: row.cwd,
      model: row.model,
      assistantLabel: 'Codex',
      writeMessages: async (write) => {
        const stats = await streamMessages(rolloutPath, this.maxJsonLineBytes, write)
        return { messages: stats.total, truncated: stats.invalidLines > 0 }
      },
    })
    return { sessionId, ...exported }
  }

  archive(sessionId: string): Promise<CodexSessionMutationResult> {
    return this.enqueueMutation(() => this.changeArchiveState(sessionId, true))
  }

  restore(sessionId: string): Promise<CodexSessionMutationResult> {
    return this.enqueueMutation(() => this.changeArchiveState(sessionId, false))
  }

  /**
   * 彻底删除：从索引里删掉这一行，并删掉它的对话原文。刻意不做数据库备份——
   * 用户要的就是这条记录从硬盘上消失，留一份带着它的备份等于没删。
   */
  delete(sessionId: string): Promise<CodexSessionDeleteResult> {
    return this.enqueueMutation(() => this.deleteSession(sessionId))
  }

  private readThread(sessionId: string): { row: ThreadRow; schema: ThreadSchema } {
    if (!databaseExists(this.databasePath)) throw new Error('未找到 Codex 会话数据库')
    const database = openReadOnly(this.databasePath)
    try {
      const schema = inspectSchema(database)
      return { row: getThread(database, schema, sessionId), schema }
    } finally {
      database.close()
    }
  }

  private enqueueMutation<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.mutationQueue.then(operation, operation)
    this.mutationQueue = result.then(() => undefined, () => undefined)
    return result
  }

  private async createBackup(operation: 'archive' | 'restore', sessionId: string): Promise<string> {
    await fsPromises.mkdir(this.backupDirectory, { recursive: true })
    await fsPromises.mkdir(this.trashDirectory, { recursive: true })
    const timestamp = new Date(this.now()).toISOString().replaceAll(':', '-').replaceAll('.', '-')
    const targetPath = path.join(
      this.backupDirectory,
      `state_5-${timestamp}-${operation}-${sessionId.slice(0, 8)}-${randomUUID().slice(0, 8)}.sqlite`,
    )
    const source = openReadOnly(this.databasePath)
    try {
      await backup(source, targetPath)
    } finally {
      source.close()
    }
    const handle = await fsPromises.open(targetPath, 'r+')
    try {
      await handle.sync()
    } finally {
      await handle.close()
    }
    try {
      this.cleanupBackups(targetPath)
    } catch (error) {
      // Cleanup is best-effort; an unreadable journal must never delete backups.
      // Logged so that backups piling up for that reason can be traced.
      this.warnRecovery('backup-cleanup-failed', 'Codex 会话旧备份清理失败，已保留现有备份', {
        errorCode: recoveryErrorCode(error),
      })
      this.flushSuppressedRecoveryWarnings()
    }
    return targetPath
  }

  private cleanupBackups(currentBackupPath: string): void {
    // Journal-referenced backups are the last line of defense for interrupted
    // operations, so the protected set is resolved before anything is deleted.
    const { interrupted, retainedCopies } = this.readJournal()
    const protectedPaths = new Set(
      [...interrupted, ...retainedCopies].map((entry) => normalizeForComparison(entry.backupPath)),
    )
    protectedPaths.add(normalizeForComparison(currentBackupPath))
    const candidates: Array<{ filePath: string; mtimeMs: number }> = []
    for (const entry of fs.readdirSync(this.backupDirectory, { withFileTypes: true })) {
      if (!entry.isFile()) continue
      if (!entry.name.startsWith('state_5-') || !entry.name.endsWith('.sqlite')) continue
      const filePath = path.join(this.backupDirectory, entry.name)
      if (protectedPaths.has(normalizeForComparison(filePath))) continue
      try {
        const info = fs.lstatSync(filePath)
        if (!info.isFile() || info.isSymbolicLink()) continue
        candidates.push({ filePath, mtimeMs: info.mtimeMs })
      } catch {
        // A vanished entry needs no cleanup.
      }
    }
    candidates.sort((left, right) => right.mtimeMs - left.mtimeMs)
    const cutoff = this.now() - BACKUP_RETENTION_MS
    for (const [index, candidate] of candidates.entries()) {
      if (index < MAX_RETAINED_BACKUPS && candidate.mtimeMs >= cutoff) continue
      try {
        fs.rmSync(candidate.filePath, { force: true })
      } catch {
        // Leftover backups are retried on the next mutation.
      }
    }
  }

  // The journal lives in a user-writable directory. A plain open(..., 'a')
  // follows a planted hard link or reparse point and appends operation records
  // into whatever file it names, so every append goes through the same
  // single-link, no-reparse boundary as the other local data files.
  private async appendJournal(entry: JournalEntry): Promise<void> {
    ensureSafeDataDirectory(this.managerDataDirectory, OPERATION_JOURNAL_LABEL)
    await appendSafeUtf8File(
      this.operationJournalPath,
      `${JSON.stringify(entry)}\n`,
      OPERATION_JOURNAL_LABEL,
      { durable: true },
    )
  }

  private appendJournalSync(entry: JournalEntry): void {
    ensureSafeDataDirectory(this.managerDataDirectory, OPERATION_JOURNAL_LABEL)
    appendSafeUtf8FileSync(
      this.operationJournalPath,
      `${JSON.stringify(entry)}\n`,
      OPERATION_JOURNAL_LABEL,
      { durable: true },
    )
  }

  // A mutation that cannot be journaled safely must not start: without the
  // pending/ready records an interrupted archive can neither be recovered nor
  // rolled back. An earlier unreadable journal also hid interrupted operations
  // from startup recovery, so recovery is retried before anything new runs.
  private assertJournalUsable(): void {
    if (this.journalUnreadable) {
      try {
        this.recoverInterruptedOperations()
      } finally {
        this.flushSuppressedRecoveryWarnings()
      }
    }
    if (this.journalUnreadable) {
      throw new Error('Codex 会话操作日志无法安全读取，已暂停归档和恢复，请重启本工具后重试')
    }
    try {
      assertSafeDataFile(this.operationJournalPath, OPERATION_JOURNAL_LABEL)
    } catch {
      throw new Error('Codex 会话操作日志无法安全写入，已暂停归档和恢复，请重启本工具后重试')
    }
  }

  private readJournal(): ParsedJournal {
    let contents: string
    try {
      contents = readBoundedUtf8FileSync(
        this.operationJournalPath,
        MAX_OPERATION_JOURNAL_BYTES,
        'Codex 会话操作日志',
      )
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { interrupted: [], retainedCopies: [], committedArchives: [] }
      }
      throw error
    }
    return this.parseJournal(contents, true)
  }

  private parseJournal(contents: string, reportInvalidLines: boolean): ParsedJournal {
    const latest = new Map<string, JournalEntry>()
    // What originalActivePath() reads back: per session, the last committed
    // archive that a later committed restore has not undone. Re-inserting keeps
    // the map in journal order, so the newest archives are the ones kept.
    const committedArchives = new Map<string, JournalEntry>()
    const lines = contents.split(/\r?\n/)
    const partialLastLine = !/\r?\n$/.test(contents) ? lines.length - 1 : -1
    for (const [index, line] of lines.entries()) {
      if (!line.trim()) continue
      try {
        const entry = JSON.parse(line) as unknown
        if (isJournalEntry(entry)) {
          latest.set(entry.operationId, entry)
          if (entry.state === 'committed') {
            committedArchives.delete(entry.sessionId)
            if (entry.operation === 'archive') committedArchives.set(entry.sessionId, entry)
          }
        } else if (reportInvalidLines) {
          this.warnRecovery('journal-invalid-line', 'Codex 会话操作日志包含结构无效的记录', {
            lineNumber: index + 1,
            errorCode: 'INVALID_RECORD',
          })
        }
      } catch (error) {
        if (index === partialLastLine && isExplicitlyTruncatedJson(line, error)) continue
        if (!reportInvalidLines) continue
        this.warnRecovery('journal-invalid-line', 'Codex 会话操作日志包含无法解析的记录', {
          lineNumber: index + 1,
          errorCode: recoveryErrorCode(error),
        })
      }
    }
    const entries = [...latest.values()]
    return {
      interrupted: entries.filter(
        (entry): entry is RecoveryJournalEntry => entry.state === 'pending' || entry.state === 'ready',
      ),
      retainedCopies: entries.filter((entry) => entry.state === 'rolled-back' && entry.retainedCopy),
      committedArchives: [...committedArchives.values()].slice(-MAX_RETAINED_COMMITTED_ARCHIVE_ENTRIES),
    }
  }

  // Always runs on the mutation queue, so no archive or restore appends to the
  // journal while it is being rewritten.
  private async compactJournalIfNeeded(): Promise<void> {
    let size: number
    try {
      size = (await fsPromises.lstat(this.operationJournalPath)).size
    } catch {
      return
    }
    if (size < this.journalCompactBytes) return
    try {
      const contents = await readSafeUtf8File(this.operationJournalPath, OPERATION_JOURNAL_LABEL, MAX_OPERATION_JOURNAL_BYTES)
      if (contents === null) return
      const { interrupted, retainedCopies, committedArchives } = this.parseJournal(contents, false)
      // Startup recovery still needs every record of an operation left pending or ready.
      if (interrupted.length > 0) return
      // A later successful archive does not resolve an earlier divergent copy.
      // Keep those records by operation, independently of the per-session cap.
      const compacted = [...retainedCopies, ...committedArchives].map((entry) => `${JSON.stringify(entry)}\n`).join('')
      if (compacted === contents) return
      await writeAtomicSafeUtf8File(this.operationJournalPath, compacted, OPERATION_JOURNAL_LABEL)
    } catch (error) {
      this.warnRecovery('journal-compaction-failed', 'Codex 会话操作日志压缩失败，已保留原日志', {
        errorCode: recoveryErrorCode(error),
      })
      this.flushSuppressedRecoveryWarnings()
    }
  }

  private warnRecovery(
    code: CodexSessionRecoveryWarningCode,
    message: string,
    detail: CodexSessionRecoveryWarning['detail'],
  ): void {
    if (this.recoveryWarningsEmitted >= MAX_RECOVERY_WARNING_DETAILS) {
      this.recoveryWarningsSuppressed += 1
      return
    }
    this.recoveryWarningsEmitted += 1
    try {
      this.onRecoveryWarning({ code, message, detail })
    } catch {
      // Recovery observability must not turn an otherwise recoverable startup into a crash.
    }
  }

  private flushSuppressedRecoveryWarnings(): void {
    if (this.recoveryWarningsSuppressed === 0) return
    const suppressedWarnings = this.recoveryWarningsSuppressed
    this.recoveryWarningsSuppressed = 0
    try {
      this.onRecoveryWarning({
        code: 'recovery-warnings-suppressed',
        message: 'Codex 会话启动恢复产生过多告警，已省略其余明细',
        detail: { suppressedWarnings },
      })
    } catch {
      // The summary is best-effort and must not make startup fail.
    }
  }

  private recoveryPaths(entry: RecoveryJournalEntry): { sourcePath: string; targetPath: string } {
    const sourcePath = ensureInside(this.codexHome, entry.sourcePath, '恢复源文件')
    const targetPath = ensureInside(this.codexHome, entry.targetPath, '恢复目标文件')
    const sessionsDirectory = path.join(this.codexHome, 'sessions')
    const archivedDirectory = path.join(this.codexHome, 'archived_sessions')
    const validLayout = entry.operation === 'archive'
      ? isInside(sessionsDirectory, sourcePath) && isInside(archivedDirectory, targetPath)
      : isInside(archivedDirectory, sourcePath) && isInside(sessionsDirectory, targetPath)
    if (!validLayout) throw new Error('中断操作路径不符合 Codex 会话目录结构')
    return { sourcePath, targetPath }
  }

  private recoverInterruptedOperations(): void {
    let interrupted: RecoveryJournalEntry[]
    try {
      interrupted = this.readJournal().interrupted
      this.journalUnreadable = false
    } catch (error) {
      this.journalUnreadable = true
      this.warnRecovery('journal-read-failed', 'Codex 会话操作日志读取失败，已跳过启动恢复', {
        errorCode: recoveryErrorCode(error),
      })
      return
    }
    if (interrupted.length === 0) return
    if (!databaseExists(this.databasePath)) {
      this.warnRecovery('database-unavailable', 'Codex 会话数据库不可用，未能执行启动恢复', {
        pendingOperations: interrupted.length,
      })
      return
    }

    for (const entry of interrupted) {
      let database: DatabaseSync | null = null
      let transaction = false
      try {
        const { sourcePath, targetPath } = this.recoveryPaths(entry)
        database = new DatabaseSync(this.databasePath, { allowExtension: false })
        // Startup recovery runs synchronously on the main process; a busy Codex
        // must not block it for seconds — failures are retried on the next start.
        database.exec('PRAGMA busy_timeout = 500; PRAGMA foreign_keys = ON; BEGIN IMMEDIATE')
        transaction = true
        const schema = inspectSchema(database)
        if (!schema.status.mutationsAllowed) throw new Error(schema.status.reason)
        const row = getThread(database, schema, entry.sessionId)
        const expectedArchived = entry.operation === 'archive'
        const databaseCommitted = row.archived === expectedArchived
          && normalizeForComparison(row.rolloutPath) === normalizeForComparison(targetPath)
        const databaseRolledBack = row.archived !== expectedArchived
          && normalizeForComparison(row.rolloutPath) === normalizeForComparison(sourcePath)

        if (databaseCommitted && fs.existsSync(targetPath)) {
          assertMoveTarget(fs.lstatSync(targetPath, { bigint: true }), entry.targetIdentity, 1n)
          validateRolloutIdentitySync(targetPath, entry.sessionId)
          database.exec('COMMIT')
          transaction = false
          this.appendJournalSync({ ...entry, state: 'committed' })
          continue
        }
        if (databaseRolledBack) {
          const sourceExists = fs.existsSync(sourcePath)
          const targetExists = fs.existsSync(targetPath)
          if (!sourceExists && targetExists) {
            const moved = fs.lstatSync(targetPath, { bigint: true })
            assertMoveTarget(moved, entry.targetIdentity, 1n)
            validateRolloutIdentitySync(targetPath, entry.sessionId)
            moveFileDurablySync(targetPath, sourcePath, fileIdentity(moved))
          } else if (sourceExists && targetExists) {
            // A crash between link and rm leaves source and target as hard links
            // to the same inode; deleting the target completes the rollback.
            // changeArchiveState defers to this path too when a locked rollout
            // kept it from dropping the extra name in-process.
            const sourceInfo = fs.lstatSync(sourcePath, { bigint: true })
            const targetInfo = fs.lstatSync(targetPath, { bigint: true })
            assertMoveTarget(targetInfo, entry.targetIdentity, 2n)
            if (!isSameInodeLinkPair(sourceInfo, targetInfo)) {
              throw new Error('中断操作的 JSONL 文件状态不唯一，已保留现状和备份')
            }
            validateRolloutIdentitySync(targetPath, entry.sessionId)
            fs.rmSync(targetPath)
          } else if (!sourceExists) {
            throw new Error('中断操作的 JSONL 文件状态不唯一，已保留现状和备份')
          }
          database.exec('COMMIT')
          transaction = false
          this.appendJournalSync({ ...entry, state: 'rolled-back', error: '启动时已恢复未提交操作' })
          continue
        }
        throw new Error('SQLite 会话状态已变化，已保留中断操作和备份')
      } catch (error) {
        if (transaction && database) {
          try { database.exec('ROLLBACK') } catch { /* Preserve all artifacts for manual recovery. */ }
        }
        this.warnRecovery('operation-recovery-failed', 'Codex 会话中断操作自动恢复失败，已保留现状和备份', {
          operation: entry.operation,
          errorCode: recoveryErrorCode(error),
        })
      } finally {
        database?.close()
      }
    }
  }

  private async originalActivePath(sessionId: string, currentPath: string): Promise<string | null> {
    try {
      const before = await fsPromises.stat(this.operationJournalPath)
      if (!before.isFile() || before.size > MAX_OPERATION_JOURNAL_BYTES) {
        throw new Error('Codex 会话操作日志超过 64 MB 安全上限')
      }
      const input = fs.createReadStream(this.operationJournalPath, {
        encoding: 'utf8',
        start: 0,
        end: MAX_OPERATION_JOURNAL_BYTES - 1,
      })
      const lines = readline.createInterface({ input, crlfDelay: Infinity })
      let original: string | null = null
      try {
        for await (const line of lines) {
          if (!line.trim()) continue
          let entry: JournalEntry
          try {
            entry = JSON.parse(line) as JournalEntry
          } catch {
            continue
          }
          if (
            entry.sessionId === sessionId
            && entry.operation === 'archive'
            && entry.state === 'committed'
            && normalizeForComparison(entry.targetPath) === normalizeForComparison(currentPath)
          ) original = entry.sourcePath
        }
      } finally {
        lines.close()
        input.destroy()
      }
      const after = await fsPromises.stat(this.operationJournalPath)
      if (after.size !== before.size) throw new Error('Codex 会话操作日志在读取过程中发生变化')
      return original
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    }
  }

  private async archiveTarget(row: ThreadRow, sourcePath: string, archived: boolean): Promise<string> {
    if (archived) {
      const directory = ensureInside(this.codexHome, path.join(this.codexHome, 'archived_sessions'), '归档目录')
      if (!await isReadableRolloutDirectory(this.codexHome, directory)) throw outsideCodexHome('归档目录')
      await fsPromises.mkdir(directory, { recursive: true })
      return availableTarget(directory, path.basename(sourcePath), row.id)
    }
    const recorded = await this.originalActivePath(row.id, sourcePath)
    if (recorded && isInside(path.join(this.codexHome, 'sessions'), recorded)) {
      try {
        await fsPromises.access(recorded)
      } catch {
        // The original folder may have been linked elsewhere since archiving;
        // putting the rollout back there would strand it, so it goes to
        // recovered instead.
        if (await isReadableRolloutDirectory(this.codexHome, path.dirname(recorded))) {
          return ensureInside(this.codexHome, recorded, '恢复目录')
        }
      }
    }
    const recoveredDirectory = ensureInside(
      this.codexHome,
      path.join(this.codexHome, 'sessions', 'recovered'),
      '恢复目录',
    )
    if (!await isReadableRolloutDirectory(this.codexHome, recoveredDirectory)) throw outsideCodexHome('恢复目录')
    await fsPromises.mkdir(recoveredDirectory, { recursive: true })
    return availableTarget(recoveredDirectory, path.basename(sourcePath), row.id)
  }

  private async deleteSession(sessionId: string): Promise<CodexSessionDeleteResult> {
    const { row, schema } = this.readThread(sessionId)
    if (!schema.status.mutationsAllowed) throw new Error(schema.status.reason)
    // An interrupted archive/restore of this session is recovered from its
    // journal on the next start; deleting the row underneath it would turn a
    // recoverable state into a permanent recovery warning.
    let interrupted: RecoveryJournalEntry[]
    try {
      interrupted = this.readJournal().interrupted
    } catch {
      throw new Error('Codex 会话操作日志无法安全读取，已暂停删除，请重启本工具后重试')
    }
    if (interrupted.some((entry) => entry.sessionId === row.id)) {
      throw new Error('该记录上次的整理尚未完成，请重启本工具后再删除')
    }
    const rolloutPath = await this.deletableRollout(row)

    const database = new DatabaseSync(this.databasePath, { allowExtension: false })
    database.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;')
    let transaction = false
    try {
      database.exec('BEGIN IMMEDIATE')
      transaction = true
      const liveSchema = inspectSchema(database)
      if (!liveSchema.status.mutationsAllowed) throw new Error(liveSchema.status.reason)
      const liveRow = getThread(database, liveSchema, row.id)
      if (normalizeForComparison(liveRow.rolloutPath) !== normalizeForComparison(row.rolloutPath)) {
        throw new Error('会话在删除前已被 Codex 修改，请刷新后重试')
      }
      const removed = database.prepare('DELETE FROM threads WHERE id = ?').run(row.id)
      if (Number(removed.changes) !== 1) throw new Error('会话索引删除失败')
      // The file goes before COMMIT: if it cannot be removed (Codex or a
      // scanner still holds it) the row is rolled back and nothing changed.
      // A crash after the unlink leaves a row whose rollout is gone, which the
      // next delete treats as "only the index is left".
      if (rolloutPath) {
        try {
          await fsPromises.rm(rolloutPath)
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code
          if (code !== 'ENOENT') {
            throw new Error(code === 'EBUSY' || code === 'EPERM' || code === 'EACCES'
              ? '该记录正被其他程序占用，请先关闭 Codex 后再删除'
              : `删除对话原文失败：${error instanceof Error ? error.message : String(error)}`)
          }
        }
      }
      database.exec('COMMIT')
      transaction = false
      return { sessionId: row.id, deletedFiles: rolloutPath ? 1 : 0 }
    } catch (error) {
      if (transaction) {
        try { database.exec('ROLLBACK') } catch { /* Nothing was committed. */ }
      }
      throw error
    } finally {
      database.close()
    }
  }

  // Missing rollouts are the only thing tolerated here: an index row whose
  // transcript is already gone can still be removed. Every other refusal from
  // validateRollout (outside CODEX_HOME, linked, identity mismatch) means the
  // path does not provably belong to this session, so nothing is deleted.
  private async deletableRollout(row: ThreadRow): Promise<string | null> {
    if (!row.rolloutPath) return null
    const candidate = ensureInside(this.codexHome, row.rolloutPath, 'rollout_path')
    try {
      await fsPromises.lstat(candidate)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    }
    return validateRollout(this.codexHome, row.rolloutPath, row.id)
  }

  private async changeArchiveState(sessionId: string, archived: boolean): Promise<CodexSessionMutationResult> {
    this.assertJournalUsable()
    const { row, schema } = this.readThread(sessionId)
    if (!schema.status.mutationsAllowed) throw new Error(schema.status.reason)
    if (row.archived === archived) {
      throw new Error(archived ? '会话已归档' : '会话已处于活动状态')
    }
    const { filePath: sourcePath, identity: sourceIdentity } = await inspectRollout(this.codexHome, row.rolloutPath, row.id)
    const move: MoveProgress = { sourceIdentity }
    const targetPath = ensureInside(
      this.codexHome,
      await this.archiveTarget(row, sourcePath, archived),
      archived ? '归档目标' : '恢复目标',
    )
    const operation = archived ? 'archive' : 'restore'
    const operationId = randomUUID()
    const backupPath = await this.createBackup(operation, row.id)
    const journalBase = {
      operationId,
      sessionId: row.id,
      operation,
      sourcePath,
      targetPath,
      backupPath,
      timestamp: new Date(this.now()).toISOString(),
    } as const
    const database = new DatabaseSync(this.databasePath, { allowExtension: false })
    database.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;')
    let transaction = false
    let journaled = false
    try {
      database.exec('BEGIN IMMEDIATE')
      transaction = true
      const liveSchema = inspectSchema(database)
      if (!liveSchema.status.mutationsAllowed) throw new Error(liveSchema.status.reason)
      const liveRow = getThread(database, liveSchema, row.id)
      if (liveRow.archived !== row.archived || normalizeForComparison(liveRow.rolloutPath) !== normalizeForComparison(row.rolloutPath)) {
        throw new Error('会话在备份期间已被 Codex 修改，请刷新后重试')
      }
      assertMoveTarget(await fsPromises.lstat(sourcePath, { bigint: true }), sourceIdentity, 1n)
      const update = database.prepare(mutationUpdateSql(liveSchema.columns)).run(
        ...mutationUpdateValues(liveSchema.columns, archived, targetPath, this.now(), row.id),
      )
      if (Number(update.changes) !== 1) throw new Error('会话索引更新失败')
      // Another writer may have completed the same move during backup. Only
      // journal a recoverable intent after rechecking the row under the lock.
      // Hard links keep the original identity. An independent copy gets its own
      // durable intent before unlink, closing the gap before the ready record.
      const recordPending = (targetIdentity: string) => this.appendJournal({ ...journalBase, state: 'pending', targetIdentity })
      await recordPending(sourceIdentity)
      journaled = true
      await moveFileDurably(sourcePath, targetPath, move, recordPending)
      const movedEntry = { ...journalBase, targetIdentity: move.targetIdentity }
      await this.hooks.afterMoveBeforeCommit?.(sourcePath, targetPath)
      await this.appendJournal({ ...movedEntry, state: 'ready' })
      // A sync tool may have replaced the file while the journal was flushing.
      assertMoveTarget(await fsPromises.lstat(targetPath, { bigint: true }), move.targetIdentity, 1n)
      database.exec('COMMIT')
      transaction = false
      // The durable "ready" record is written before COMMIT. A final journal
      // append failure must not move the JSONL back after SQLite has committed.
      await this.appendJournal({ ...movedEntry, state: 'committed' }).catch(() => undefined)
      await this.compactJournalIfNeeded()
      return {
        sessionId: row.id,
        archived,
        backupPath,
        rolloutPath: targetPath,
        operationId,
      }
    } catch (error) {
      let rollbackError: unknown = null
      let unresolvedReservation = false
      let retainedCopy = false
      if (transaction) {
        // Keep the write lock until the file is back. Missing source + existing
        // target is not evidence of a move by this operation.
        try {
          if (move.moved) {
            const target = await fsPromises.lstat(targetPath, { bigint: true })
            assertMoveTarget(target, move.targetIdentity, 1n)
            await moveFileDurably(targetPath, sourcePath, { sourceIdentity: fileIdentity(target) })
          } else if (move.reservation === 'copy') {
            // A separate copy can diverge after restart. Never schedule
            // deletion of one of two independent files by pathname.
            retainedCopy = !await removeReservation(sourcePath, targetPath, move).catch(() => false)
          } else if (move.reservation === 'link') {
            // A scanner on Windows can keep both hard links locked. Retry
            // once and leave the intent pending for startup if still locked.
            unresolvedReservation = !await removeReservation(sourcePath, targetPath, move)
          }
        } catch (moveError) {
          rollbackError = moveError
        }
        try { database.exec('ROLLBACK') } catch { /* The online backup remains available. */ }
      }
      if (!journaled) throw error
      const failureMessage = error instanceof Error ? error.message : String(error)
      if (retainedCopy) {
        const message = '会话操作未完成，已保留原文、副本和备份，请手动核对副本后再处理'
        await this.appendJournal({
          ...journalBase, state: 'rolled-back', retainedCopy: true,
          targetIdentity: move.targetIdentity, error: `${failureMessage}；${message}`,
        }).catch(() => undefined)
        throw new Error(`${message}。副本：${targetPath}，备份：${backupPath}`)
      }
      await this.appendJournal({
        ...journalBase,
        targetIdentity: move.targetIdentity,
        state: rollbackError
          ? 'ready'
          : unresolvedReservation
            ? 'pending'
            : 'rolled-back',
        error: rollbackError
          ? `${failureMessage}；JSONL 自动回滚失败：${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`
          : unresolvedReservation
            ? `${failureMessage}；JSONL 目标副本仍被占用，将在下次启动时自动清理`
            : failureMessage,
      }).catch(() => undefined)
      if (rollbackError) {
        throw new Error(`会话操作失败，JSONL 自动回滚未完成；已保留 SQLite 备份和恢复日志：${backupPath}`)
      }
      if (unresolvedReservation) {
        throw new Error(`会话操作失败，会话文件正被其他程序占用；请关闭占用它的程序（如杀毒或备份软件）后重启本工具，将自动修复：${backupPath}`)
      }
      throw error
    } finally {
      database.close()
    }
  }
}
