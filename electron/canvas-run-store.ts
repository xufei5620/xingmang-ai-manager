import fs from 'node:fs'
import path from 'node:path'
import { randomUUID as nodeRandomUUID } from 'node:crypto'
import {
  assertSafeDataFile,
  ensureSafeDataDirectory,
  readSafeUtf8File,
  writeAtomicSafeUtf8File,
} from './safe-local-data'
import {
  canvasRunContractVersion,
  canvasRunImageToolNodeLabels,
  canvasRunKernelOnlyNodeLabels,
  type CanvasRunAsset,
  type CanvasRunAssetLineage,
  type CanvasRunAssetManifestEntry,
  type CanvasRunCacheEntry,
  type CanvasRunCandidate,
  type CanvasRunNodeKind,
  type CanvasRunRecord,
} from './canvas-run-contract'
import type { CanvasRunAssetOrigin } from './canvas-run-engine'
import { isRecord } from './input-guards'

const DEFAULT_MAXIMUM_BYTES = 8 * 1024 * 1024
const DEFAULT_RUN_RETENTION = 100
const DEFAULT_CACHE_RETENTION = 500
const DEFAULT_ASSET_RETENTION = 2_000
const DEFAULT_DEFERRED_WRITE_DELAY_MS = 2_000
// The remembered state is only worth its memory while the canvas is busy.
const CACHED_STATE_IDLE_RELEASE_MS = 60_000
const FILE_LABEL = '画布运行记录'
const FINGERPRINT_PATTERN = /^[a-f0-9]{64}$/
const ASSET_ID_PATTERN = /^[A-Za-z0-9_-]{43}$/
const PROJECT_ID_PATTERN = /^[a-f0-9-]{36}$/
// Kernel-only kinds are listed although nothing caches them yet: once a later
// release adds their executors, a rollback to this one must still read its
// cache instead of treating the whole run file as damaged (#1392).
const CACHEABLE_NODE_KINDS = new Set<CanvasRunNodeKind>([
  'text', 'image', 'video', 'prompt', 'image-input', 'video-input', 'audio-input', 'image-generate', 'image-edit',
  'video-generate', 'frame-extract', 'router', 'gallery', 'output', 'group', 'note',
  'drama-bible', 'drama-script', 'drama-parse', 'drama-character', 'drama-scene', 'drama-prop', 'drama-shot', 'text-generate',
  ...Object.keys(canvasRunImageToolNodeLabels) as CanvasRunNodeKind[],
  ...Object.keys(canvasRunKernelOnlyNodeLabels) as CanvasRunNodeKind[],
])
const CANVAS_RUN_NODE_STAGES = new Set([
  'validating', 'resolving-cache', 'waiting-slot', 'submitting', 'processing', 'downloading', 'saving',
])

interface CanvasRunStateFile {
  version: typeof canvasRunContractVersion
  userId: number
  runs: CanvasRunRecord[]
  cache: CanvasRunCacheEntry[]
  assets: CanvasRunAssetManifestEntry[]
}

export interface CanvasRunAssetResolver {
  readOwned(userId: number, assetId: string): Promise<{ asset: Omit<CanvasRunAsset, 'kind'> }>
}

export interface CanvasRunStoreOptions {
  rootDirectory: string
  assets: CanvasRunAssetResolver
  maximumBytes?: number
  runRetention?: number
  cacheRetention?: number
  assetRetention?: number
  /** Longest a deferred progress save stays in memory only; default 2 seconds. */
  deferredWriteDelayMs?: number
  now?: () => Date
  randomUUID?: () => string
}

export interface CanvasRunSaveOptions {
  /**
   * A progress-only snapshot (stage and percentage updates). It replaces the
   * run in memory at once, so every read sees it, but reaches the disk with
   * the next ordinary save or within `deferredWriteDelayMs`. Nothing paid
   * hangs on it: the snapshot written before a paid request is dispatched,
   * the one carrying its result and the terminal one are all ordinary saves.
   */
  deferWrite?: boolean
}

/**
 * The parsed state of one user's file, kept so that a save does not read,
 * parse and scan the whole file (up to 8 MB) again. `identity` is the file as
 * it was when this state was read from or written to it; anything that
 * changes the file behind our back changes it, and the file wins.
 */
interface CachedRunState {
  state: CanvasRunStateFile
  identity: string | null
  dirty: boolean
}

function assertPositiveInteger(value: number, label: string, maximum = 100_000): void {
  if (!Number.isSafeInteger(value) || value <= 0 || value > maximum) throw new Error(`${label}配置无效`)
}

function requireUserId(userId: number): void {
  assertPositiveInteger(userId, '画布账号标识', Number.MAX_SAFE_INTEGER)
}

function isIsoDate(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 20 && value.length <= 40 && !Number.isNaN(Date.parse(value))
}

function safeIdentifier(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[\x00-\x1F\x7F]/.test(value)
}

function safeAsset(value: unknown): value is CanvasRunAsset {
  if (!isRecord(value) || (value.kind !== 'image' && value.kind !== 'video' && value.kind !== 'audio')) return false
  if (typeof value.assetId !== 'string' || !ASSET_ID_PATTERN.test(value.assetId)) return false
  if (value.localUrl !== `xingmang-asset://${value.kind}/${value.assetId}`) return false
  if (value.mimeType !== undefined && (typeof value.mimeType !== 'string' || value.mimeType.length > 128)) return false
  if (value.width !== undefined && (!Number.isSafeInteger(value.width) || (value.width as number) <= 0)) return false
  if (value.height !== undefined && (!Number.isSafeInteger(value.height) || (value.height as number) <= 0)) return false
  if (value.taskId !== undefined && !safeIdentifier(value.taskId)) return false
  return true
}

// The page decodes what is listed here, so a damaged file must not name an
// arbitrary asset or a second it never asked for.
function safeFramePreparations(value: unknown): boolean {
  return Array.isArray(value) && value.length <= 256 && value.every((entry) => isRecord(entry)
    && safeIdentifier(entry.operationId) && safeIdentifier(entry.nodeId) && safeIdentifier(entry.attemptId)
    && typeof entry.sourceAssetId === 'string' && ASSET_ID_PATTERN.test(entry.sourceAssetId)
    && typeof entry.timestampSeconds === 'number' && Number.isFinite(entry.timestampSeconds)
    && entry.timestampSeconds >= 0 && entry.timestampSeconds <= 86_400)
}

function safeRunRecord(value: unknown, userId: number): value is CanvasRunRecord {
  if (!isRecord(value) || value.version !== canvasRunContractVersion || value.userId !== userId) return false
  if (!safeIdentifier(value.runId) || !safeIdentifier(value.graphRevision)) return false
  if (value.projectId !== undefined && (typeof value.projectId !== 'string' || !PROJECT_ID_PATTERN.test(value.projectId))) return false
  if (!isIsoDate(value.createdAt) || !isIsoDate(value.startedAt)) return false
  if (!Array.isArray(value.nodes) || !Array.isArray(value.events)) return false
  if (value.nodes.length > 5_000 || value.events.length > 25_000) return false
  const safeProgress = (entry: Record<string, unknown>, progressKey: string, modeKey: string, healthKey: string) => (
    (entry[progressKey] === undefined || (typeof entry[progressKey] === 'number' && Number.isFinite(entry[progressKey]) && (entry[progressKey] as number) >= 0 && (entry[progressKey] as number) <= 100))
    && (entry[modeKey] === undefined || entry[modeKey] === 'determinate' || entry[modeKey] === 'indeterminate')
    && (entry[healthKey] === undefined || entry[healthKey] === 'normal' || entry[healthKey] === 'delayed')
  )
  if (value.nodes.some((node) => !isRecord(node)
    || (node.latestStage !== undefined && !CANVAS_RUN_NODE_STAGES.has(node.latestStage as string))
    || !safeProgress(node, 'latestProgress', 'latestProgressMode', 'latestHealth'))) return false
  if (value.events.some((event) => !isRecord(event)
    || (event.type === 'node-stage' && (!CANVAS_RUN_NODE_STAGES.has(event.stage as string)
      || !safeProgress(event, 'progress', 'progressMode', 'health'))))) return false
  if (value.framePreparations !== undefined && !safeFramePreparations(value.framePreparations)) return false
  return value.status === 'running'
    || value.status === 'succeeded'
    || value.status === 'partial'
    || value.status === 'failed'
    || value.status === 'cancelled'
    || value.status === 'interrupted'
}

function safeCacheEntry(value: unknown): value is CanvasRunCacheEntry {
  if (!isRecord(value) || value.version !== canvasRunContractVersion) return false
  if (typeof value.fingerprint !== 'string' || !FINGERPRINT_PATTERN.test(value.fingerprint)) return false
  if (!CACHEABLE_NODE_KINDS.has(value.nodeKind as CanvasRunNodeKind)) return false
  if (!isIsoDate(value.createdAt) || !isIsoDate(value.lastUsedAt)) return false
  if (value.outputText !== undefined && (typeof value.outputText !== 'string' || value.outputText.length > 100_000)) return false
  if (value.candidate !== undefined && !safeCandidate(value.candidate)) return false
  if (value.candidates !== undefined && !safeCachedCandidates(value.candidates, value.candidate)) return false
  return value.outputText !== undefined || value.candidate !== undefined
}

/** A grid split's slices (at most 4 x 4), led by the entry's own candidate. */
function safeCachedCandidates(value: unknown, first: unknown): boolean {
  return Array.isArray(value) && value.length >= 2 && value.length <= 16 && value.every(safeCandidate)
    && isRecord(first) && value[0].candidateId === first.candidateId
}

/** Every candidate a cache entry hands out: all of them when it kept several. */
function cachedCandidates(entry: CanvasRunCacheEntry): CanvasRunCandidate[] {
  return entry.candidates ?? (entry.candidate ? [entry.candidate] : [])
}

function safeCandidate(value: unknown): value is CanvasRunCandidate {
  return isRecord(value)
    && safeIdentifier(value.candidateId)
    && safeIdentifier(value.attemptId)
    && isIsoDate(value.createdAt)
    && safeAsset(value.asset)
    // A grid split makes at most 4 x 4 slices.
    && (value.outputIndex === undefined || (Number.isSafeInteger(value.outputIndex) && (value.outputIndex as number) >= 0 && (value.outputIndex as number) < 16))
}

function safeManifestEntry(value: unknown): value is CanvasRunAssetManifestEntry {
  return isRecord(value)
    && value.version === canvasRunContractVersion
    && safeAsset(value.asset)
    && isIsoDate(value.createdAt)
    && isIsoDate(value.lastVerifiedAt)
    && (value.lineage === undefined || safeLineage(value.lineage))
}

function safeLineage(value: unknown): value is CanvasRunAssetLineage {
  if (!isRecord(value) || value.origin !== 'generated') return false
  if (!safeIdentifier(value.runId) || !safeIdentifier(value.graphRevision)
    || !safeIdentifier(value.nodeId) || !safeIdentifier(value.attemptId) || !safeIdentifier(value.candidateId)) return false
  if (value.projectId !== undefined && (typeof value.projectId !== 'string' || !PROJECT_ID_PATTERN.test(value.projectId))) return false
  return Array.isArray(value.sourceAssetIds)
    && value.sourceAssetIds.length <= 256
    && value.sourceAssetIds.every((assetId) => typeof assetId === 'string' && ASSET_ID_PATTERN.test(assetId))
}

function parseState(content: string, userId: number): CanvasRunStateFile {
  const value = JSON.parse(content) as unknown
  if (!isRecord(value) || value.version !== canvasRunContractVersion || value.userId !== userId) {
    throw new Error('画布运行记录版本或账号不匹配')
  }
  if (!Array.isArray(value.runs) || !value.runs.every((run) => safeRunRecord(run, userId))) {
    throw new Error('画布运行历史格式错误')
  }
  if (!Array.isArray(value.cache) || !value.cache.every(safeCacheEntry)) throw new Error('画布运行缓存格式错误')
  if (!Array.isArray(value.assets) || !value.assets.every(safeManifestEntry)) throw new Error('画布资产清单格式错误')
  return value as unknown as CanvasRunStateFile
}

function emptyState(userId: number): CanvasRunStateFile {
  return { version: canvasRunContractVersion, userId, runs: [], cache: [], assets: [] }
}

/**
 * Fields whose value is free-form text rather than a structured reference:
 * `outputText` is whatever the user typed into a text / prompt node (or what
 * the model wrote back), and `errorMessage` is already redacted at
 * construction by the run engine's `sanitizeRunError`.
 */
const FREE_TEXT_KEYS = new Set(['outputText', 'errorMessage'])

/**
 * The serialization the secret / address / path assertion runs over: the state
 * minus its free-form text fields.
 *
 * Asserting over user content was a durability bug, not a protection. A prompt
 * as ordinary as 「参考 https://example.com/ref.png」 made every `saveRun` throw,
 * and persistence happens *after* the paid generation has been charged, so the
 * run was lost over its own input. User text already lands on disk unredacted
 * in the canvas project file, so exempting it here leaks nothing new — while
 * the structured fields (asset references, identifiers, mime types, task ids)
 * still must never carry a credential, a remote address or a host path.
 */
function stateScanSubject(state: CanvasRunStateFile | CanvasRunRecord): string {
  return JSON.stringify(state, (key, value) => (FREE_TEXT_KEYS.has(key) ? undefined : value))
}

function stateContainsSecretOrPath(content: string): boolean {
  return /\bBearer\s+\S+/i.test(content)
    || /\bsk-[a-z0-9._-]{8,}\b/i.test(content)
    || /"(?:apiKey|accessToken|refreshToken|remoteUrl|filePath)"\s*:/i.test(content)
    || /https?:\/\//i.test(content)
    || /(?:[A-Za-z]:\\|file:\/\/)/i.test(content)
}

function serializeState(state: CanvasRunStateFile): string {
  return `${JSON.stringify(state, null, 2)}\n`
}

// Each run / cache entry sits two levels deep in the pretty-printed file: four
// extra spaces on every line, plus the separating comma and newline.
function serializedEntryBytes(entry: unknown): number {
  const text = JSON.stringify(entry, null, 2)
  return Buffer.byteLength(text, 'utf8') + text.split('\n').length * 4 + 2
}

// 先丢最旧的运行记录（只是历史，丢了不花钱），再丢最旧的缓存（丢了下次要重新生成）。
// 最新一条和还在跑的记录不丢，它们正是这次要保存的东西。
function dropOldestEntry(state: CanvasRunStateFile): unknown {
  for (let index = state.runs.length - 1; index > 0; index -= 1) {
    if (state.runs[index].status !== 'running') return state.runs.splice(index, 1)[0]
  }
  return state.cache.pop()
}

/**
 * Serializes the state within the byte budget, evicting the oldest history
 * first. Retention used to be count-only, so long text outputs filled the file
 * long before 100 runs and every later save failed for good (#542).
 */
function serializeStateWithinBudget(state: CanvasRunStateFile, maximumBytes: number): string {
  let content = serializeState(state)
  let excess = Buffer.byteLength(content, 'utf8') - maximumBytes
  while (excess > 0) {
    const dropped = dropOldestEntry(state)
    if (dropped === undefined) throw new Error('画布运行记录超过安全上限')
    excess -= serializedEntryBytes(dropped)
    if (excess <= 0) {
      content = serializeState(state)
      excess = Buffer.byteLength(content, 'utf8') - maximumBytes
    }
  }
  return content
}

/**
 * Cheap identity of the run file: one async lstat instead of a full read.
 * null means there is no file; undefined means it could not be told, and the
 * caller must fall back to reading the file.
 */
async function runFileIdentity(filePath: string): Promise<string | null | undefined> {
  try {
    const stats = await fs.promises.lstat(filePath, { bigint: true })
    if (!stats.isFile()) return undefined
    return `${stats.dev}:${stats.ino}:${stats.nlink}:${stats.size}:${stats.mtimeNs}`
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? null : undefined
  }
}

export class CanvasRunStore {
  private readonly rootDirectory: string
  private readonly assets: CanvasRunAssetResolver
  private readonly maximumBytes: number
  private readonly runRetention: number
  private readonly cacheRetention: number
  private readonly assetRetention: number
  private readonly deferredWriteDelayMs: number
  private readonly now: () => Date
  private readonly randomUUID: () => string
  private readonly queues = new Map<number, Promise<void>>()
  private readonly cached = new Map<number, CachedRunState>()
  private readonly deferredWrites = new Map<number, ReturnType<typeof setTimeout>>()
  private readonly idleReleases = new Map<number, ReturnType<typeof setTimeout>>()
  // Entries that already passed secret/path scanning and have not been replaced;
  // every saveRun/updateRun clones its record, so modified records are always new
  // references and get scanned again.
  private readonly verifiedCleanEntries = new WeakSet<object>()

  constructor(options: CanvasRunStoreOptions) {
    this.rootDirectory = path.resolve(options.rootDirectory)
    this.assets = options.assets
    this.maximumBytes = options.maximumBytes ?? DEFAULT_MAXIMUM_BYTES
    this.runRetention = options.runRetention ?? DEFAULT_RUN_RETENTION
    this.cacheRetention = options.cacheRetention ?? DEFAULT_CACHE_RETENTION
    this.assetRetention = options.assetRetention ?? DEFAULT_ASSET_RETENTION
    this.deferredWriteDelayMs = options.deferredWriteDelayMs ?? DEFAULT_DEFERRED_WRITE_DELAY_MS
    this.now = options.now ?? (() => new Date())
    this.randomUUID = options.randomUUID ?? nodeRandomUUID
    assertPositiveInteger(this.maximumBytes, '画布记录大小上限', 64 * 1024 * 1024)
    assertPositiveInteger(this.runRetention, '画布运行历史保留数')
    assertPositiveInteger(this.cacheRetention, '画布缓存保留数')
    assertPositiveInteger(this.assetRetention, '画布资产清单保留数')
    assertPositiveInteger(this.deferredWriteDelayMs, '画布进度写盘间隔', 60_000)
  }

  async initializeUser(userId: number): Promise<CanvasRunRecord[]> {
    return this.enqueue(userId, async () => {
      const state = await this.readState(userId)
      let changed = false
      const recoveredAt = this.now()
      for (const run of state.runs) {
        if (run.status !== 'running') continue
        this.verifiedCleanEntries.delete(run)
        run.status = 'interrupted'
        // Nothing waits on these frames any more; the page must not decode them.
        delete run.framePreparations
        run.completedAt = recoveredAt.toISOString()
        run.durationMs = Math.max(0, recoveredAt.getTime() - Date.parse(run.startedAt))
        for (const node of run.nodes) {
          if (node.state === 'queued' || node.state === 'running' || node.state === 'cancelling') {
            node.state = 'interrupted'
            // 交给服务端的视频照样出、照样扣费，任务记录留着，登录后主进程接着取回放进本项目素材库（main.ts 的
            // resumeUser）；节点上说清楚，免得客户以为没了再跑一次再付一次（复查第 4 块 C4-09「视频停止改」）。
            node.errorMessage = node.kind === 'video' || node.kind === 'video-generate'
              ? '应用上次退出时节点仍在运行，未自动重试付费操作。已提交的视频会在登录后自动取回，存入本项目素材库，请先查看再决定是否重新运行。'
              : '应用上次退出时节点仍在运行，未自动重试付费操作'
          }
        }
        changed = true
      }
      if (changed) await this.writeState(userId, state)
      return structuredClone(state.runs)
    })
  }

  async listRuns(userId: number): Promise<CanvasRunRecord[]> {
    return this.enqueue(userId, async () => structuredClone((await this.readState(userId)).runs))
  }

  async getRun(userId: number, runId: string): Promise<CanvasRunRecord | null> {
    return this.enqueue(userId, async () => {
      if (!safeIdentifier(runId)) throw new Error('画布运行标识格式错误')
      const run = (await this.readState(userId)).runs.find((entry) => entry.runId === runId)
      return run ? structuredClone(run) : null
    })
  }

  async getAssetLineage(userId: number, assetIds: readonly string[]): Promise<Record<string, CanvasRunAssetLineage>> {
    return this.enqueue(userId, async () => {
      if (assetIds.length > 1_500) throw new Error('画布资产谱系查询数量超限')
      const wanted = new Set(assetIds)
      if ([...wanted].some((assetId) => !ASSET_ID_PATTERN.test(assetId))) throw new Error('画布资产标识格式错误')
      const state = await this.readState(userId)
      return Object.fromEntries(state.assets
        .filter((entry) => entry.lineage && wanted.has(entry.asset.assetId))
        .map((entry) => [entry.asset.assetId, structuredClone(entry.lineage!)]))
    })
  }

  /**
   * The reverse of `getAssetLineage`: which assets came out of one run, or out
   * of one node across every run. "Find similar" resolves to identifiers here
   * and lets the library apply them as a filter, so the count and the paging
   * still describe the whole matching set rather than one page of it.
   */
  async listAssetIdsByLineage(userId: number, selector: { runId?: string; nodeId?: string }): Promise<string[]> {
    return this.enqueue(userId, async () => {
      const { runId, nodeId } = selector
      if (!runId && !nodeId) throw new Error('画布资产谱系查询条件为空')
      if (runId !== undefined && !safeIdentifier(runId)) throw new Error('画布运行标识格式错误')
      if (nodeId !== undefined && !safeIdentifier(nodeId)) throw new Error('画布节点标识格式错误')
      const state = await this.readState(userId)
      return state.assets
        .filter((entry) => entry.lineage
          && (!runId || entry.lineage.runId === runId)
          && (!nodeId || entry.lineage.nodeId === nodeId))
        .map((entry) => entry.asset.assetId)
    })
  }

  async saveRun(userId: number, run: CanvasRunRecord, options: CanvasRunSaveOptions = {}): Promise<void> {
    return this.enqueue(userId, async () => {
      if (!safeRunRecord(run, userId)) throw new Error('画布运行记录格式错误')
      const state = await this.readState(userId)
      const copy = structuredClone(run)
      // Recipes stay in memory (canvas-run-service.ts): they can be hundreds of KB each.
      delete copy.imagePreparations
      for (const event of copy.events) if (event.type === 'run-waiting') delete event.imagePreparations
      const existing = state.runs.findIndex((entry) => entry.runId === copy.runId)
      if (existing >= 0) state.runs.splice(existing, 1)
      state.runs.unshift(copy)
      state.runs = state.runs.slice(0, this.runRetention)
      this.recordRunAssetsInState(state, copy)
      // Only a state that is kept in memory can wait; one read from a file
      // that could not be cached (a failed identity check, a corrupt file just
      // set aside) would lose the update, so it is written now as before.
      if (options.deferWrite && this.cached.get(userId)?.state === state) {
        // The write that will carry it checks the whole file; a snapshot that
        // could never be written is refused now, as an ordinary save would be.
        if (stateContainsSecretOrPath(stateScanSubject(copy))) throw new Error('画布运行记录包含密钥、远程地址或本地路径')
        this.scheduleDeferredWrite(userId)
      } else {
        await this.writeState(userId, state)
      }
    })
  }

  /**
   * Changes one finished run where it stands, read and written in one turn of
   * this user's queue, so a write that read the run earlier (the charge check,
   * which reads usage records in between) cannot undo it, nor it undo that
   * one. Used by 重新下载, which fills in a picture a failed attempt paid for.
   * Resolves to the saved run, or null when there is no such run or `change`
   * left it alone.
   */
  async updateRun(userId: number, runId: string, change: (run: CanvasRunRecord) => boolean): Promise<CanvasRunRecord | null> {
    return this.enqueue(userId, async () => {
      if (!safeIdentifier(runId)) throw new Error('画布运行标识格式错误')
      const state = await this.readState(userId)
      const index = state.runs.findIndex((entry) => entry.runId === runId)
      if (index < 0) return null
      const copy = structuredClone(state.runs[index])
      if (!change(copy)) return null
      if (copy.runId !== runId || !safeRunRecord(copy, userId)) throw new Error('画布运行记录格式错误')
      delete copy.imagePreparations
      state.runs[index] = copy
      this.recordRunAssetsInState(state, copy)
      await this.writeState(userId, state)
      return structuredClone(copy)
    })
  }

  private recordRunAssetsInState(state: CanvasRunStateFile, copy: CanvasRunRecord): void {
    for (const node of copy.nodes) {
      for (const attempt of node.attempts) {
        for (const candidate of attempt.candidates) {
          this.recordAssetInState(state, candidate.asset, candidate.createdAt, attempt.cached ? undefined : {
            origin: 'generated',
            runId: copy.runId,
            graphRevision: copy.graphRevision,
            nodeId: node.nodeId,
            attemptId: attempt.attemptId,
            candidateId: candidate.candidateId,
            ...(copy.projectId ? { projectId: copy.projectId } : {}),
            sourceAssetIds: [...(attempt.inputAssetIds ?? [])],
          })
        }
      }
    }
  }

  /** Writes every deferred progress save now, instead of when its timer fires. */
  async flushDeferredWrites(): Promise<void> {
    const userIds = [...this.deferredWrites.keys()]
    await Promise.all(userIds.map((userId) => this.enqueue(userId, () => this.writeDeferredState(userId))))
  }

  async resolveCache(userId: number, fingerprint: string): Promise<CanvasRunCacheEntry | null> {
    return this.enqueue(userId, async () => {
      if (!FINGERPRINT_PATTERN.test(fingerprint)) throw new Error('画布节点指纹格式错误')
      const state = await this.readState(userId)
      const index = state.cache.findIndex((entry) => entry.fingerprint === fingerprint)
      if (index < 0) return null
      const cached = state.cache[index]
      // A grid split's slices come back together or not at all: a batch with
      // a slice missing would hand the next node fewer pictures than it shows.
      for (const candidate of cachedCandidates(cached)) {
        try {
          const owned = await this.assets.readOwned(userId, candidate.asset.assetId)
          candidate.asset = {
            kind: candidate.asset.kind,
            ...structuredClone(owned.asset),
          }
        } catch {
          state.cache.splice(index, 1)
          state.assets = state.assets.filter((entry) => entry.asset.assetId !== candidate.asset.assetId)
          await this.writeState(userId, state)
          return null
        }
      }
      if (cached.candidate && cached.candidates) cached.candidate = cached.candidates[0]
      cached.lastUsedAt = this.now().toISOString()
      this.verifiedCleanEntries.delete(cached)
      state.cache.splice(index, 1)
      state.cache.unshift(cached)
      await this.writeState(userId, state)
      return structuredClone(cached)
    })
  }

  async storeCache(userId: number, entry: CanvasRunCacheEntry): Promise<void> {
    return this.enqueue(userId, async () => {
      if (!safeCacheEntry(entry)) throw new Error('画布节点缓存格式错误')
      for (const candidate of cachedCandidates(entry)) await this.assets.readOwned(userId, candidate.asset.assetId)
      const state = await this.readState(userId)
      state.cache = [structuredClone(entry), ...state.cache.filter((item) => item.fingerprint !== entry.fingerprint)]
        .slice(0, this.cacheRetention)
      for (const candidate of cachedCandidates(entry)) this.recordAssetInState(state, candidate.asset, candidate.createdAt)
      await this.writeState(userId, state)
    })
  }

  /**
   * The newest remembered attempt, in any project, that handed out this asset
   * and that `matches` accepts, while the asset is still owned. The cache keeps
   * only the latest result per fingerprint, so an older candidate the user
   * switched back to, or a result copied into a duplicated project, can only be
   * proven from the run history. The asset itself is read only for the
   * accepted attempt, not for every attempt that mentions it.
   */
  async resolveAssetOrigin(
    userId: number,
    assetId: string,
    matches: (origin: CanvasRunAssetOrigin) => boolean,
  ): Promise<CanvasRunAssetOrigin | null> {
    return this.enqueue(userId, async () => {
      if (!ASSET_ID_PATTERN.test(assetId)) throw new Error('画布资产标识格式错误')
      const state = await this.readState(userId)
      const tried = new Set<string>()
      // parseState does not look inside attempts. Whatever is reused here goes
      // downstream as a real input, so check every field the reuse rests on.
      for (const run of state.runs) {
        for (const node of run.nodes) {
          if (!Array.isArray(node.attempts)) continue
          for (const attempt of node.attempts) {
            if (!isRecord(attempt) || (attempt.state !== 'succeeded' && attempt.state !== 'cached')) continue
            if (typeof attempt.fingerprint !== 'string' || !FINGERPRINT_PATTERN.test(attempt.fingerprint)) continue
            if (!Array.isArray(attempt.candidates)) continue
            const candidate = attempt.candidates.find((entry) => safeCandidate(entry) && entry.asset.assetId === assetId)
            if (!candidate) continue
            const key = JSON.stringify([attempt.fingerprint, run.projectId ?? null])
            if (tried.has(key)) continue
            tried.add(key)
            const origin: CanvasRunAssetOrigin = {
              fingerprint: attempt.fingerprint,
              ...(run.projectId ? { projectId: run.projectId } : {}),
              candidate: structuredClone(candidate),
              ...(typeof attempt.outputText === 'string' ? { outputText: attempt.outputText } : {}),
            }
            if (!matches(origin)) continue
            let owned: { asset: Omit<CanvasRunAsset, 'kind'> }
            try {
              owned = await this.assets.readOwned(userId, assetId)
            } catch {
              return null
            }
            return {
              ...origin,
              candidate: { ...origin.candidate, asset: { kind: origin.candidate.asset.kind, ...structuredClone(owned.asset) } },
            }
          }
        }
      }
      return null
    })
  }

  async reconcileAssets(userId: number): Promise<CanvasRunAssetManifestEntry[]> {
    return this.enqueue(userId, async () => {
      const state = await this.readState(userId)
      const verified: CanvasRunAssetManifestEntry[] = []
      const missing = new Set<string>()
      for (const entry of state.assets) {
        try {
          const owned = await this.assets.readOwned(userId, entry.asset.assetId)
          verified.push({
            ...entry,
            asset: { kind: entry.asset.kind, ...structuredClone(owned.asset) },
            lastVerifiedAt: this.now().toISOString(),
          })
        } catch {
          missing.add(entry.asset.assetId)
        }
      }
      state.assets = verified.slice(0, this.assetRetention)
      if (missing.size > 0) {
        state.cache = state.cache.filter((entry) => !cachedCandidates(entry).some((candidate) => missing.has(candidate.asset.assetId)))
      }
      await this.writeState(userId, state)
      return structuredClone(state.assets)
    })
  }

  private recordAssetInState(
    state: CanvasRunStateFile,
    asset: CanvasRunAsset,
    createdAt: string,
    lineage?: CanvasRunAssetLineage,
  ): void {
    if (!safeAsset(asset)) throw new Error('画布资产记录格式错误')
    const existing = state.assets.find((entry) => entry.asset.assetId === asset.assetId)
    const entry: CanvasRunAssetManifestEntry = existing
      ? {
        ...existing,
        asset: structuredClone(asset),
        lastVerifiedAt: this.now().toISOString(),
        ...(existing.lineage ? { lineage: existing.lineage } : lineage ? { lineage: structuredClone(lineage) } : {}),
      }
      : {
        version: canvasRunContractVersion,
        asset: structuredClone(asset),
        createdAt,
        lastVerifiedAt: this.now().toISOString(),
        ...(lineage ? { lineage: structuredClone(lineage) } : {}),
      }
    state.assets = [entry, ...state.assets.filter((item) => item.asset.assetId !== asset.assetId)]
      .slice(0, this.assetRetention)
  }

  private userDirectory(userId: number): string {
    requireUserId(userId)
    return path.join(this.rootDirectory, `user-${userId}`)
  }

  private filePath(userId: number): string {
    return path.join(this.userDirectory(userId), 'canvas-runtime.json')
  }

  private async readState(userId: number): Promise<CanvasRunStateFile> {
    requireUserId(userId)
    const filePath = this.filePath(userId)
    // Taken before the read: a change that lands during the read leaves the
    // remembered identity stale, so the next call reads the file again.
    const identity = await runFileIdentity(filePath)
    const cached = this.cached.get(userId)
    if (cached && identity !== undefined && cached.identity === identity) return cached.state
    this.forgetState(userId)
    let content: string | null
    try {
      content = await readSafeUtf8File(filePath, FILE_LABEL, this.maximumBytes)
    } catch (error) {
      // Only a file larger than our write ceiling is permanently unreadable.
      // Transient locks (antivirus / indexer EBUSY/EPERM/EACCES) or refused
      // links must bubble up untouched instead of backing up and wiping history.
      if (!await this.exceedsFileCeiling(filePath)) throw error
      await this.backupCorruptState(filePath)
      return emptyState(userId)
    }
    if (content === null) {
      const state = emptyState(userId)
      if (identity !== undefined) this.cached.set(userId, { state, identity, dirty: false })
      return state
    }
    try {
      const state = parseState(content, userId)
      if (stateContainsSecretOrPath(stateScanSubject(state))) throw new Error('画布运行记录包含密钥、远程地址或本地路径')
      this.markStateVerifiedClean(state)
      if (identity !== undefined) this.cached.set(userId, { state, identity, dirty: false })
      return state
    } catch {
      await this.backupCorruptState(filePath)
      return emptyState(userId)
    }
  }

  private async exceedsFileCeiling(filePath: string): Promise<boolean> {
    try {
      const stats = await fs.promises.lstat(filePath)
      return stats.isFile() && !stats.isSymbolicLink() && stats.nlink === 1 && stats.size > this.maximumBytes
    } catch {
      return false
    }
  }

  private markStateVerifiedClean(state: CanvasRunStateFile): void {
    for (const run of state.runs) {
      if (run.status !== 'running') this.verifiedCleanEntries.add(run)
    }
    for (const entry of state.cache) this.verifiedCleanEntries.add(entry)
    for (const asset of state.assets) this.verifiedCleanEntries.add(asset)
  }

  private assertStateClean(state: CanvasRunStateFile): void {
    const unchecked: CanvasRunStateFile = {
      version: state.version,
      userId: state.userId,
      runs: state.runs.filter((run) => !this.verifiedCleanEntries.has(run)),
      cache: state.cache.filter((entry) => !this.verifiedCleanEntries.has(entry)),
      assets: state.assets.filter((asset) => !this.verifiedCleanEntries.has(asset)),
    }
    if (stateContainsSecretOrPath(stateScanSubject(unchecked))) {
      throw new Error('画布运行记录包含密钥、远程地址或本地路径')
    }
    this.markStateVerifiedClean(unchecked)
  }

  private async backupCorruptState(filePath: string): Promise<void> {
    try {
      if (!assertSafeDataFile(filePath, FILE_LABEL)) return
      const backupPath = `${filePath}.corrupt-${this.now().getTime()}-${this.randomUUID()}.bak`
      await fs.promises.rename(filePath, backupPath)
    } catch {
      // Unsafe paths are deliberately left untouched. Recovery still degrades
      // to an empty in-memory state instead of following attacker-controlled links.
    }
  }

  private async writeState(userId: number, state: CanvasRunStateFile): Promise<void> {
    // This write carries every deferred progress save along with it.
    this.cancelDeferredWrite(userId)
    const directory = this.userDirectory(userId)
    ensureSafeDataDirectory(this.rootDirectory, FILE_LABEL)
    ensureSafeDataDirectory(directory, FILE_LABEL)
    // Fresh arrays are enough: eviction below only splices them, and the
    // entries are copies this store made itself. A deep copy of the whole
    // file here cost the main process tens of milliseconds per write.
    const normalized: CanvasRunStateFile = {
      ...state,
      runs: state.runs.slice(0, this.runRetention),
      cache: state.cache.slice(0, this.cacheRetention),
      assets: state.assets.slice(0, this.assetRetention),
    }
    const content = serializeStateWithinBudget(normalized, this.maximumBytes)
    this.assertStateClean(normalized)
    await writeAtomicSafeUtf8File(this.filePath(userId), content, FILE_LABEL)
    // What was just written, history evicted for the byte budget included, is
    // exactly what reading the file back would give.
    const identity = await runFileIdentity(this.filePath(userId))
    if (identity === undefined) this.forgetState(userId)
    else this.cached.set(userId, { state: normalized, identity, dirty: false })
  }

  private scheduleDeferredWrite(userId: number): void {
    const cached = this.cached.get(userId)
    if (!cached) return
    cached.dirty = true
    if (this.deferredWrites.has(userId)) return
    // Not pushed back by later progress: a video reporting every two seconds
    // would otherwise keep its timeline off the disk until it finished.
    const timer = setTimeout(() => {
      if (this.deferredWrites.get(userId) !== timer) return
      this.deferredWrites.delete(userId)
      void this.enqueue(userId, () => this.writeDeferredState(userId)).catch(() => undefined)
    }, this.deferredWriteDelayMs)
    timer.unref?.()
    this.deferredWrites.set(userId, timer)
  }

  private cancelDeferredWrite(userId: number): void {
    const timer = this.deferredWrites.get(userId)
    if (timer === undefined) return
    clearTimeout(timer)
    this.deferredWrites.delete(userId)
  }

  private async writeDeferredState(userId: number): Promise<void> {
    this.cancelDeferredWrite(userId)
    if (!this.cached.get(userId)?.dirty) return
    // A file changed behind our back is read back instead, and wins.
    const state = await this.readState(userId)
    const cached = this.cached.get(userId)
    if (cached?.state === state && cached.dirty) await this.writeState(userId, state)
  }

  private forgetState(userId: number): void {
    this.cached.delete(userId)
    this.cancelDeferredWrite(userId)
  }

  private scheduleIdleRelease(userId: number): void {
    if (!this.cached.has(userId) || this.idleReleases.has(userId)) return
    const timer = setTimeout(() => {
      if (this.idleReleases.get(userId) !== timer) return
      this.idleReleases.delete(userId)
      // Pending progress keeps it: its own write drains the queue again and
      // schedules another release.
      if (this.queues.has(userId) || this.deferredWrites.has(userId) || this.cached.get(userId)?.dirty) return
      this.cached.delete(userId)
    }, CACHED_STATE_IDLE_RELEASE_MS)
    timer.unref?.()
    this.idleReleases.set(userId, timer)
  }

  private cancelIdleRelease(userId: number): void {
    const timer = this.idleReleases.get(userId)
    if (timer === undefined) return
    clearTimeout(timer)
    this.idleReleases.delete(userId)
  }

  private enqueue<T>(userId: number, operation: () => Promise<T>): Promise<T> {
    requireUserId(userId)
    this.cancelIdleRelease(userId)
    const previous = this.queues.get(userId) ?? Promise.resolve()
    const result = previous.then(operation)
    // A failed operation may have changed the remembered state without
    // writing it (a rejected write, a bad asset halfway through a save), so the
    // next one starts again from the file, as every operation used to.
    const tail = result.then(() => undefined, () => { this.forgetState(userId) })
    this.queues.set(userId, tail)
    void tail.then(() => {
      if (this.queues.get(userId) !== tail) return
      this.queues.delete(userId)
      this.scheduleIdleRelease(userId)
    })
    return result
  }
}
