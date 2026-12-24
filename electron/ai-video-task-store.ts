import fs from 'node:fs'
import path from 'node:path'
import { randomUUID as nodeRandomUUID } from 'node:crypto'
import { readBoundedFileSync } from './bounded-file'
import { assertRecoveryPath, ensureRecoveryDirectory, readRecoveryFile } from './recovery-files'
import { parseStrictJson, validRequestId } from './recovery-inbox-v1'
import {
  ensureSafeDataDirectory,
  localPathPresentSync,
  readSafeUtf8File,
  writeAtomicSafeUtf8File,
} from './safe-local-data'

const FILE_LABEL = 'AI 视频任务记录'
const MAXIMUM_FILE_BYTES = 2 * 1024 * 1024
export const MAXIMUM_VIDEO_TASKS = 200
export const MAXIMUM_FINISHED_VIDEO_TASKS = 100
export const MAXIMUM_UNCONFIRMED_VIDEO_REQUESTS = 100
const MAXIMUM_NOT_SUBMITTED_REQUESTS = 100
export const AI_VIDEO_TASK_VERSION = 2
const MAXIMUM_PROMPT_LENGTH = 2_000
const TASK_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/
const ASSET_ID_PATTERN = /^[A-Za-z0-9_-]{43}$/
const secretOrEndpoint = /\b(?:apiKey|accessToken|refreshToken)\b|https?:\/\//i
// 打不开文件的这几种多半过一会儿就好：Windows 上杀毒、备份、索引程序正开着这个文件，一时打开的文件太多。
// 先隔一小会儿再读两次，读到了客户什么都不会察觉。
const RETRIED_READ_CODES = new Set(['EBUSY', 'EPERM', 'EACCES', 'EAGAIN', 'EMFILE', 'ENFILE'])
const READ_RETRY_DELAYS_MS = [100, 400]

export interface StoredAiVideoTask {
  version: typeof AI_VIDEO_TASK_VERSION
  userId: number
  taskId: string
  group: string
  model: string
  requestId: string
  createdAt: string
  projectId?: string
  runId?: string
  nodeId?: string
  attemptId?: string
  graphRevision?: string
  /**
   * What the person asked for. Carried here because a video outlives the
   * session that requested it: the record is what a resumed task has to write
   * onto the finished asset, and the prompt is the one thing about a clip that
   * is still recognisable weeks later.
   */
  prompt?: string
}

/**
 * Which clip a finished task became, kept after the task itself is gone. The
 * window that asked for a clip is not always there when it lands: the app was
 * closed and the next launch fetched it, or the page reloaded mid-wait. The
 * video studio keeps the request id of every shot still generating and asks
 * for it here when it reopens, so a clip the account already paid for goes
 * back onto its shot instead of reading "not generated" and being paid for a
 * second time.
 */
export interface FinishedAiVideoTask {
  requestId: string
  taskId: string
  assetId: string
  width?: number
  height?: number
  durationSeconds?: number
  finishedAt: string
}

export type FinishedAiVideoAsset = Pick<FinishedAiVideoTask, 'assetId' | 'width' | 'height' | 'durationSeconds'>

/**
 * A paid request that left this machine without a task id coming back. It is
 * written before the POST goes out, so a dropped reply, a 5xx, a stop pressed
 * mid-submit and even the app being killed all leave it behind. The server may
 * already have accepted (and charged for) the clip, but without a task id
 * there is nothing to poll. A reopened video studio asks for its shot here and
 * must hear "unclear, maybe paid" rather than "never sent": the latter puts
 * the shot back to "not generated" and the next click pays a second time.
 */
export interface UnconfirmedAiVideoRequest {
  requestId: string
  submittedAt: string
}

interface AiVideoTaskState {
  version: typeof AI_VIDEO_TASK_VERSION
  userId: number
  tasks: StoredAiVideoTask[]
  finished: FinishedAiVideoTask[]
  unconfirmed: UnconfirmedAiVideoRequest[]
  /** Only the separate post-takeover queue can prove a request was never accepted. */
  notSubmitted?: string[]
}

export interface AiVideoTaskStoreOptions {
  rootDirectory: string
  now?: () => Date
  randomUUID?: () => string
  /** Only for the separate queue of new requests after takeover. */
  strict?: boolean
  /** Recheck ownership before staging, replacing or moving a corrupt classic file. */
  beforeWrite?: (userId: number) => void
}

function assertUserId(value: number): void {
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error('AI 视频账号标识格式错误')
}

function assertTaskId(value: string): void {
  if (typeof value !== 'string' || !TASK_ID_PATTERN.test(value)) throw new Error('AI 视频任务标识格式错误')
}

function safeString(value: unknown, maximum: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= maximum && !/[\x00-\x1F\x7F]/.test(value)
}

function safeCorrelationFields(task: Partial<StoredAiVideoTask>): boolean {
  const fields = [task.runId, task.nodeId, task.attemptId, task.graphRevision]
  const hasCorrelation = fields.some((value) => value !== undefined)
  if (!hasCorrelation) return true
  if (!fields.every((value) => safeString(value, 256))) return false
  return /^[a-f0-9]{64}$/.test(task.graphRevision as string)
}

export function normalizeAiVideoTaskPrompt(value: unknown): string {
  if (typeof value !== 'string') throw new Error('AI 视频提示词格式错误')
  // Newlines and tabs are ordinary in a prompt; the rest would corrupt the
  // stored JSON view and never came from a person typing.
  const prompt = value.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, ' ').trim().slice(0, MAXIMUM_PROMPT_LENGTH)
  if (!prompt) throw new Error('AI 视频提示词格式错误')
  return prompt
}

function safePrompt(value: unknown): boolean {
  if (value === undefined) return true
  try {
    return normalizeAiVideoTaskPrompt(value) === value
  } catch {
    return false
  }
}

function safeTaskFields(value: unknown, userId: number): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const task = value as Partial<StoredAiVideoTask>
  return task.userId === userId
    && typeof task.taskId === 'string'
    && TASK_ID_PATTERN.test(task.taskId)
    && safeString(task.group, 128)
    && safeString(task.model, 128)
    && safeString(task.requestId, 160)
    && typeof task.createdAt === 'string'
    && !Number.isNaN(Date.parse(task.createdAt))
    && (task.projectId === undefined || (typeof task.projectId === 'string' && /^[a-f0-9-]{36}$/.test(task.projectId)))
    && safeCorrelationFields(task)
}

function safeTask(value: unknown, userId: number): value is StoredAiVideoTask {
  return safeTaskFields(value, userId)
    && (value as Partial<StoredAiVideoTask>).version === AI_VIDEO_TASK_VERSION
    && safePrompt((value as Partial<StoredAiVideoTask>).prompt)
}

/**
 * Version 1 records predate the prompt and are read as they stand, with the
 * prompt simply absent: a task submitted before the upgrade still has to be
 * resumable, and its asset just lands without a prompt the way it would have
 * anyway.
 */
function migrateTask(value: unknown, userId: number): StoredAiVideoTask | null {
  if (!safeTaskFields(value, userId)) return null
  if ((value as { version?: unknown }).version === 1) {
    const { prompt: _legacyPrompt, ...rest } = value as StoredAiVideoTask
    return { ...rest, version: AI_VIDEO_TASK_VERSION }
  }
  return safeTask(value, userId) ? value : null
}

function positive(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
}

function readFinished(value: unknown): FinishedAiVideoTask | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const entry = value as Partial<FinishedAiVideoTask>
  if (!safeString(entry.requestId, 160) || typeof entry.taskId !== 'string' || !TASK_ID_PATTERN.test(entry.taskId)
    || typeof entry.assetId !== 'string' || !ASSET_ID_PATTERN.test(entry.assetId)
    || typeof entry.finishedAt !== 'string' || Number.isNaN(Date.parse(entry.finishedAt))) return null
  const width = positive(entry.width), height = positive(entry.height), durationSeconds = positive(entry.durationSeconds)
  return {
    requestId: entry.requestId, taskId: entry.taskId, assetId: entry.assetId,
    ...(width ? { width } : {}), ...(height ? { height } : {}), ...(durationSeconds ? { durationSeconds } : {}),
    finishedAt: entry.finishedAt,
  }
}

function readUnconfirmed(value: unknown): UnconfirmedAiVideoRequest | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const entry = value as Partial<UnconfirmedAiVideoRequest>
  if (!safeString(entry.requestId, 160) || typeof entry.submittedAt !== 'string' || Number.isNaN(Date.parse(entry.submittedAt))) return null
  return { requestId: entry.requestId, submittedAt: entry.submittedAt }
}

export { MAXIMUM_FILE_BYTES as MAXIMUM_VIDEO_TASK_FILE_BYTES }

// The classic reader can drop an invalid receipt, trim a list or rename a bad
// file. During recovery every row is evidence of a possibly paid request.
// Only upgrade a v1 task in memory, never repair or write the source.
export function parseRecoveryVideoTasks(
  value: unknown,
  userId: number,
): Pick<AiVideoTaskState, 'tasks' | 'finished' | 'unconfirmed'> {
  function invalid(): never {
    throw new Error('无法核对旧版视频任务记录')
  }
  function knownFields(row: unknown, allowed: string[]): row is Record<string, unknown> {
    return !!row && typeof row === 'object' && !Array.isArray(row)
      && Object.keys(row).every((name) => allowed.includes(name))
  }
  function unchanged<T extends FinishedAiVideoTask | UnconfirmedAiVideoRequest>(row: unknown, parsed: T | null): T {
    if (!parsed || !knownFields(row, Object.keys(parsed))
      || Object.entries(parsed).some(([key, field]) => row[key] !== field)
      || secretOrEndpoint.test(JSON.stringify(parsed))) invalid()
    const time = 'finishedAt' in parsed ? parsed.finishedAt : parsed.submittedAt
    if (new Date(time).toISOString() !== time) invalid()
    return parsed
  }

  assertUserId(userId)
  if (!knownFields(value, ['version', 'userId', 'tasks', 'finished', 'unconfirmed'])
    || (value.version !== 1 && value.version !== AI_VIDEO_TASK_VERSION) || value.userId !== userId) invalid()
  const { tasks, finished = [], unconfirmed = [] } = value
  if (!Array.isArray(tasks) || tasks.length > MAXIMUM_VIDEO_TASKS
    || !Array.isArray(finished) || finished.length > MAXIMUM_FINISHED_VIDEO_TASKS
    || !Array.isArray(unconfirmed) || unconfirmed.length > MAXIMUM_UNCONFIRMED_VIDEO_REQUESTS) invalid()

  return {
    tasks: tasks.map((row: unknown) => {
      if (!knownFields(row, ['version', 'userId', 'taskId', 'group', 'model', 'requestId', 'createdAt',
        'projectId', 'runId', 'nodeId', 'attemptId', 'graphRevision', 'prompt'])
        || (row.version === 1 && Object.hasOwn(row, 'prompt'))) invalid()
      const task = migrateTask(row, userId)
      if (!task || new Date(task.createdAt).toISOString() !== task.createdAt
        || secretOrEndpoint.test(JSON.stringify({ ...task, prompt: undefined }))) invalid()
      return task
    }),
    finished: finished.map((row: unknown) => unchanged(row, readFinished(row))),
    unconfirmed: unconfirmed.map((row: unknown) => unchanged(row, readUnconfirmed(row))),
  }
}

function parseState(content: string, userId: number): AiVideoTaskState {
  const value = JSON.parse(content) as Partial<AiVideoTaskState>
  const version = (value as { version?: unknown }).version
  if ((version !== 1 && version !== AI_VIDEO_TASK_VERSION) || value.userId !== userId
    || !Array.isArray(value.tasks) || value.tasks.length > MAXIMUM_VIDEO_TASKS) {
    throw new Error('AI 视频任务记录格式错误')
  }
  const tasks = value.tasks.map((task) => migrateTask(task, userId))
  if (tasks.some((task) => task === null)) throw new Error('AI 视频任务记录格式错误')
  // The tripwire keeping credentials and endpoints out of this file runs over
  // everything except the prompts. A prompt is text the user wrote and may
  // legitimately quote a URL; it is never fetched, and it is already persisted
  // verbatim beside the asset. Scanning it here would let one such prompt
  // condemn the whole file and lose every task waiting to be resumed.
  const scanned = JSON.stringify({ ...value, finished: undefined, unconfirmed: undefined, tasks: tasks.map((task) => ({ ...task, prompt: undefined })) })
  if (secretOrEndpoint.test(scanned)) {
    throw new Error('AI 视频任务记录包含凭据或远程地址')
  }
  // A bad entry among the finished or unconfirmed ones only means one shot
  // cannot find its clip again. It is dropped on its own and must not condemn
  // the tasks above, which are still waiting on money already spent.
  const finished = (Array.isArray(value.finished) ? value.finished : [])
    .map(readFinished)
    .filter((entry): entry is FinishedAiVideoTask => entry !== null && !secretOrEndpoint.test(JSON.stringify(entry)))
    .slice(0, MAXIMUM_FINISHED_VIDEO_TASKS)
  const unconfirmed = (Array.isArray(value.unconfirmed) ? value.unconfirmed : [])
    .map(readUnconfirmed)
    .filter((entry): entry is UnconfirmedAiVideoRequest => entry !== null && !secretOrEndpoint.test(JSON.stringify(entry)))
    .slice(0, MAXIMUM_UNCONFIRMED_VIDEO_REQUESTS)
  return { version: AI_VIDEO_TASK_VERSION, userId, tasks: tasks as StoredAiVideoTask[], finished, unconfirmed }
}

function emptyState(userId: number): AiVideoTaskState {
  return { version: AI_VIDEO_TASK_VERSION, userId, tasks: [], finished: [], unconfirmed: [] }
}

function parseStrictState(raw: Buffer, userId: number): AiVideoTaskState {
  const value = parseStrictJson(raw, MAXIMUM_FILE_BYTES)
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('无法核对视频任务记录')
  // Keep this extension out of the read-only decoder for pre-takeover files.
  const { notSubmitted = [], ...queue } = value as Record<string, unknown>
  const lists = parseRecoveryVideoTasks(queue, userId)
  if (!Array.isArray(notSubmitted) || notSubmitted.length > MAXIMUM_NOT_SUBMITTED_REQUESTS
    || !notSubmitted.every((id) => validRequestId(id) && id === id.trim())
    || ('notSubmitted' in value && queue.version !== AI_VIDEO_TASK_VERSION)) {
    throw new Error('无法核对未提交的视频请求记录')
  }
  const known = [...lists.tasks, ...lists.finished]
  const requests = [...known, ...lists.unconfirmed, ...notSubmitted.map((requestId: string) => ({ requestId }))]
  if (requests.some(({ requestId }) => !validRequestId(requestId))
    || new Set(known.map(({ taskId }) => taskId)).size !== known.length
    || new Set(requests.map(({ requestId }) => requestId)).size !== requests.length) {
    throw new Error('视频任务记录有冲突，请先核对后再提交。')
  }
  return { version: AI_VIDEO_TASK_VERSION, userId, ...lists, notSubmitted }
}

/** The errno-style code Node puts on a failure from the file system itself, as opposed to our own checks. */
function fileSystemErrorCode(error: unknown): string | undefined {
  const code = error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined
  return typeof code === 'string' && /^E[A-Z0-9]+$/.test(code) ? code : undefined
}

function waitBeforeReadRetry(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}

export class AiVideoTaskStore {
  private readonly rootDirectory: string
  private readonly now: () => Date
  private readonly randomUUID: () => string
  private readonly strict: boolean
  private readonly beforeWrite?: (userId: number) => void
  private readonly snapshots = new WeakMap<AiVideoTaskState, Buffer | null>()
  private readonly queues = new Map<number, Promise<void>>()
  private readonly reservations = new Map<number, Set<string>>()
  private reservationSequence = 0

  constructor(options: AiVideoTaskStoreOptions) {
    this.rootDirectory = path.resolve(options.rootDirectory)
    this.now = options.now ?? (() => new Date())
    this.randomUUID = options.randomUUID ?? nodeRandomUUID
    this.strict = options.strict === true
    this.beforeWrite = options.beforeWrite
  }

  async list(userId: number): Promise<StoredAiVideoTask[]> {
    return this.enqueue(userId, async () => structuredClone((await this.read(userId)).tasks))
  }

  async reserve(userId: number): Promise<string> {
    return this.enqueue(userId, async () => {
      const state = await this.read(userId)
      const reservations = this.reservations.get(userId) ?? new Set<string>()
      if (state.tasks.length + reservations.size >= MAXIMUM_VIDEO_TASKS) {
        throw new Error(`AI 视频待恢复任务已达 ${MAXIMUM_VIDEO_TASKS} 条上限，请先等待或清理已有任务`)
      }
      this.reservationSequence += 1
      const reservationId = `${this.randomUUID()}-${this.reservationSequence.toString(36)}`
      reservations.add(reservationId)
      this.reservations.set(userId, reservations)
      return reservationId
    })
  }

  async commitReservation(reservationId: string, task: StoredAiVideoTask): Promise<void> {
    assertUserId(task.userId)
    assertTaskId(task.taskId)
    if (!safeString(reservationId, 256) || !safeTask(task, task.userId)) {
      throw new Error('AI 视频任务预留或记录格式错误')
    }
    return this.enqueue(task.userId, async () => {
      const reservations = this.reservations.get(task.userId)
      if (!reservations?.has(reservationId)) throw new Error('AI 视频任务预留已失效')
      const state = await this.read(task.userId)
      const existing = state.tasks.some((entry) => entry.taskId === task.taskId)
      const otherReservations = reservations.size - 1
      if (!existing && state.tasks.length + otherReservations >= MAXIMUM_VIDEO_TASKS) {
        throw new Error('AI 视频待恢复任务已达 200 条上限，未覆盖已有任务记录')
      }
      state.tasks = [structuredClone(task), ...state.tasks.filter((entry) => entry.taskId !== task.taskId)]
      // The task id is in hand: the request is no longer unclear.
      state.unconfirmed = state.unconfirmed.filter((entry) => entry.requestId !== task.requestId)
      await this.write(task.userId, state)
      reservations.delete(reservationId)
      if (reservations.size === 0) this.reservations.delete(task.userId)
    })
  }

  async releaseReservation(userId: number, reservationId: string): Promise<void> {
    if (!safeString(reservationId, 256)) throw new Error('AI 视频任务预留格式错误')
    return this.enqueue(userId, async () => {
      const reservations = this.reservations.get(userId)
      if (!reservations) return
      reservations.delete(reservationId)
      if (reservations.size === 0) this.reservations.delete(userId)
    })
  }

  async upsert(task: StoredAiVideoTask): Promise<void> {
    assertUserId(task.userId)
    assertTaskId(task.taskId)
    if (!safeTask(task, task.userId)) throw new Error('AI 视频任务记录格式错误')
    return this.enqueue(task.userId, async () => {
      const state = await this.read(task.userId)
      const existing = state.tasks.some((entry) => entry.taskId === task.taskId)
      const reservationCount = this.reservations.get(task.userId)?.size ?? 0
      if (!existing && state.tasks.length + reservationCount >= MAXIMUM_VIDEO_TASKS) {
        throw new Error('AI 视频待恢复任务已达 200 条上限，未覆盖已有任务记录')
      }
      state.tasks = [structuredClone(task), ...state.tasks.filter((entry) => entry.taskId !== task.taskId)]
      await this.write(task.userId, state)
    })
  }

  async remove(userId: number, taskId: string): Promise<void> {
    assertTaskId(taskId)
    return this.enqueue(userId, async () => {
      const state = await this.read(userId)
      state.tasks = state.tasks.filter((entry) => entry.taskId !== taskId)
      await this.write(userId, state)
    })
  }

  /** The clip is saved: drop the task and remember which clip its request became, in one write. */
  async finish(task: Pick<StoredAiVideoTask, 'userId' | 'taskId' | 'requestId'>, asset: FinishedAiVideoAsset): Promise<void> {
    assertTaskId(task.taskId)
    return this.enqueue(task.userId, async () => {
      const state = await this.read(task.userId)
      state.tasks = state.tasks.filter((entry) => entry.taskId !== task.taskId)
      const entry = readFinished({ ...asset, requestId: task.requestId, taskId: task.taskId, finishedAt: this.now().toISOString() })
      if (this.strict && !entry) throw new Error('视频完成记录无效，请先核对。')
      if (entry) {
        state.finished = [entry, ...state.finished.filter((existing) => existing.requestId !== entry.requestId)]
          .slice(0, MAXIMUM_FINISHED_VIDEO_TASKS)
      }
      await this.write(task.userId, state)
    })
  }

  /**
   * About to send a paid request: remember it until the task id comes back, in
   * case it never does. Answers whether an earlier attempt under the same id was
   * already unclear: the video studio resubmits such a shot under its old id,
   * and that earlier attempt may have been paid for whatever becomes of this one.
   */
  async markUnconfirmed(userId: number, requestId: string): Promise<boolean> {
    const entry = readUnconfirmed({ requestId, submittedAt: this.now().toISOString() })
    if (!entry || (this.strict && !validRequestId(requestId))) throw new Error('AI 视频请求标识格式错误')
    return this.enqueue(userId, async () => {
      const state = await this.read(userId)
      const earlier = state.unconfirmed.some((existing) => existing.requestId === requestId)
      if (this.strict) {
        // A router preflight alone cannot prevent a second window from
        // registering the same request between the lookup and the write.
        if (earlier || state.tasks.some((task) => task.requestId === requestId)
          || state.finished.some((task) => task.requestId === requestId)) {
          throw new Error('这次视频请求已有记录，请先核对进度，避免重复付费。')
        }
        if (state.unconfirmed.length >= MAXIMUM_UNCONFIRMED_VIDEO_REQUESTS) {
          throw new Error('已有 ' + MAXIMUM_UNCONFIRMED_VIDEO_REQUESTS + ' 条视频请求尚未确认，请先核对后再提交。')
        }
        // Replace the earlier refusal in the same commit as the new hold.
        // A crash at any point after this write must leave the request blocked.
        state.notSubmitted = state.notSubmitted?.filter((id) => id !== requestId)
        state.unconfirmed.unshift(entry)
      } else {
        state.unconfirmed = [entry, ...state.unconfirmed.filter((existing) => existing.requestId !== requestId)]
          .slice(0, MAXIMUM_UNCONFIRMED_VIDEO_REQUESTS)
      }
      await this.write(userId, state)
      return earlier
    })
  }

  /** The request never got through (stopped before sending, or the server turned it down): nothing was paid. */
  async clearUnconfirmed(userId: number, requestId: string): Promise<void> {
    if (!safeString(requestId, 160)) return
    return this.enqueue(userId, async () => {
      const state = await this.read(userId)
      if (!state.unconfirmed.some((entry) => entry.requestId === requestId)) return
      state.unconfirmed = state.unconfirmed.filter((entry) => entry.requestId !== requestId)
      if (this.strict) {
        state.notSubmitted = [requestId, ...(state.notSubmitted ?? [])].slice(0, MAXIMUM_NOT_SUBMITTED_REQUESTS)
      }
      await this.write(userId, state)
    })
  }

  async isNotSubmitted(userId: number, requestId: string): Promise<boolean> {
    if (!this.strict || !validRequestId(requestId)) return false
    return this.enqueue(userId, async () => (await this.read(userId)).notSubmitted?.includes(requestId) === true)
  }

  async findUnconfirmed(userId: number, requestId: string): Promise<UnconfirmedAiVideoRequest | null> {
    if (!safeString(requestId, 160)) return null
    return this.enqueue(userId, async () => {
      const entry = (await this.read(userId)).unconfirmed.find((candidate) => candidate.requestId === requestId)
      return entry ? structuredClone(entry) : null
    })
  }

  async findFinished(userId: number, requestId: string): Promise<FinishedAiVideoTask | null> {
    if (!safeString(requestId, 160)) return null
    return this.enqueue(userId, async () => {
      const entry = (await this.read(userId)).finished.find((candidate) => candidate.requestId === requestId)
      return entry ? structuredClone(entry) : null
    })
  }

  private userDirectory(userId: number): string {
    assertUserId(userId)
    return path.join(this.rootDirectory, `user-${userId}`)
  }

  private filePath(userId: number): string {
    return path.join(this.userDirectory(userId), 'video-tasks.json')
  }

  private async read(userId: number): Promise<AiVideoTaskState> {
    const filePath = this.filePath(userId)
    if (this.strict) {
      const raw = await readRecoveryFile(filePath, MAXIMUM_FILE_BYTES)
      const state = raw === null ? emptyState(userId) : parseStrictState(raw, userId)
      this.snapshots.set(state, raw)
      return state
    }
    try {
      const content = await this.readContent(filePath)
      return content === null ? emptyState(userId) : parseState(content, userId)
    } catch (error) {
      // 文件系统这一层打不开、读不出（被占着、没权限、盘出错）不等于文件坏了：原样留着、照实报错。
      // 以前读失败一次就改名、按空的往下走，下一次写入把空列表写回去，还没取回的已付费视频就全找不回了
      // （0.2.27 复查 C4-27）。这时拒绝只拦得住还没付钱的新提交；已经交出去的那一单另有本机内存里的那份接着等。
      if (fileSystemErrorCode(error)) throw error
      // Read in full but unparseable, or refused by the safety checks (a link,
      // a second hard link, over the size cap): it is set aside, never deleted,
      // and the account starts over.
      this.beforeWrite?.(userId)
      try {
        const backup = `${filePath}.corrupt-${this.now().getTime()}-${this.randomUUID()}.bak`
        await fs.promises.rename(filePath, backup)
      } catch {
        // State that cannot be moved aside is left where it is and ignored.
      }
      return emptyState(userId)
    }
  }

  private async readContent(filePath: string): Promise<string | null> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await readSafeUtf8File(filePath, FILE_LABEL, MAXIMUM_FILE_BYTES)
      } catch (error) {
        const code = fileSystemErrorCode(error)
        if (!code || !RETRIED_READ_CODES.has(code) || attempt >= READ_RETRY_DELAYS_MS.length) throw error
        await waitBeforeReadRetry(READ_RETRY_DELAYS_MS[attempt])
      }
    }
  }

  private async write(userId: number, state: AiVideoTaskState): Promise<void> {
    const directory = this.userDirectory(userId)
    const file = this.filePath(userId)
    this.beforeWrite?.(userId)
    if (this.strict) {
      ensureRecoveryDirectory(directory)
    } else {
      ensureSafeDataDirectory(this.rootDirectory, FILE_LABEL)
      ensureSafeDataDirectory(directory, FILE_LABEL)
    }
    // Older builds read only `tasks` and drop the rest when they write, which
    // costs nothing but the shots they never knew to look for.
    const { finished, unconfirmed, notSubmitted, ...rest } = state
    const content = `${JSON.stringify({
      ...rest,
      ...(finished.length ? { finished } : {}),
      ...(unconfirmed.length ? { unconfirmed } : {}),
      ...(this.strict && notSubmitted?.length ? { notSubmitted } : {}),
    }, null, 2)}\n`
    if (Buffer.byteLength(content, 'utf8') > MAXIMUM_FILE_BYTES) throw new Error('AI 视频任务记录超过安全上限')
    if (this.strict) parseStrictState(Buffer.from(content), userId)
    if (!this.strict && !this.beforeWrite) return writeAtomicSafeUtf8File(file, content, FILE_LABEL)
    await writeAtomicSafeUtf8File(file, content, FILE_LABEL, {
      beforeReplace: () => {
        this.beforeWrite?.(userId)
        if (!this.strict) return
        // A damaged or newly created queue during staging must never be
        // overwritten with the previous snapshot, even after a rename retry.
        assertRecoveryPath(file)
        const original = this.snapshots.get(state)
        if (original === undefined || (original === null ? localPathPresentSync(file)
          : !readBoundedFileSync(file, MAXIMUM_FILE_BYTES, FILE_LABEL).equals(original))) {
          throw new Error('视频任务记录已变化，请先核对后再提交。')
        }
      },
    })
  }

  private enqueue<T>(userId: number, operation: () => Promise<T>): Promise<T> {
    assertUserId(userId)
    const previous = this.queues.get(userId) ?? Promise.resolve()
    const result = previous.then(operation)
    const tail = result.then(() => undefined, () => undefined)
    this.queues.set(userId, tail)
    void tail.then(() => {
      if (this.queues.get(userId) === tail) this.queues.delete(userId)
    })
    return result
  }
}
