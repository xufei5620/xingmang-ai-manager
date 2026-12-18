import { randomUUID as nodeRandomUUID } from 'node:crypto'
import { canvasRunContractVersion } from './canvas-run-contract'
import type {
  CanvasImagePreparation,
  CanvasRunChargeEvent,
  CanvasRunDownloadHeldEvent,
  CanvasRunEvent,
  CanvasRunGraph,
  CanvasRunRecord,
  CanvasRunScope,
} from './canvas-run-contract'
import type { CanvasImageDownloadRetryResult } from './canvas-contract'
import { canvasImageCandidateCacheKey, computeCanvasGraphRevision } from './canvas-fingerprint'
import {
  canvasRunDescendants,
  canvasRunDesktopUnsupportedReason,
  canvasRunExclusiveNodeIds,
  canvasRunRemoteGenerationUpperBound,
  executeCanvasRun,
  type CanvasNodeExecutors,
} from './canvas-run-engine'
import type { CanvasRunStore } from './canvas-run-store'
import type { CanvasRunPreparationBroker, CanvasRunPreparationCompletion } from './canvas-run-preparations'
import type { CanvasRunChargeChecker } from './canvas-run-charges'
import { aiImageKeptInMemoryMessage, aiImageKeptUnsavedMessage, type AiImageService } from './ai-image-service'
import { aiImageDownloadMessages } from './ai-image-download-messages'
import {
  applyRecoveredImageDownload,
  canvasRunImageRequestId,
  canvasRunRecoveredCandidates,
  heldImageDownloadAttempts,
  markRecoverableImageDownloads,
} from './canvas-run-download-recovery'

export interface CanvasRunServiceOptions {
  store: Pick<CanvasRunStore, 'initializeUser' | 'listRuns' | 'getRun' | 'getAssetLineage' | 'listAssetIdsByLineage' | 'saveRun' | 'resolveCache' | 'storeCache' | 'resolveAssetOrigin' | 'reconcileAssets'>
    & Partial<Pick<CanvasRunStore, 'updateRun' | 'flushDeferredWrites'>>
  /**
   * The canvas image service's held links (重新下载). Without it no node is
   * marked recoverable and a request to download again is refused.
   */
  heldDownloads?: Pick<AiImageService, 'hasHeldDownload' | 'retryDownload'>
  executors: CanvasNodeExecutors
  /** The frames this service's frame-extract executor waits on; the page answers through completePreparation. */
  preparations?: Pick<CanvasRunPreparationBroker, 'complete'>
  /**
   * Builds the checker of each finished run's 实扣 against the account's usage
   * records, handed this service's own publisher; left out where the records
   * cannot be matched.
   */
  charges?: (publish: (event: CanvasRunChargeEvent, userId: number, ownerId: number) => Promise<void>) => Pick<CanvasRunChargeChecker, 'schedule' | 'clear'>
  maxConcurrency?: number
  maxActiveRuns?: number
  maxRemoteGenerationsPerRun?: number
  now?: () => Date
  randomUUID?: () => string
}

export interface StartCanvasRunInput {
  userId: number
  ownerId: number
  projectId?: string
  graphRevision: string
  graph: CanvasRunGraph
  scope: CanvasRunScope
}

export interface CanvasRunHandle {
  runId: string
  graphRevision: string
  promise: Promise<CanvasRunRecord>
  cancel(): boolean
}

interface ActiveRun {
  userId: number
  ownerId: number
  lockKey: string
  exclusiveNodeIds: string[]
  controller: AbortController
  handle: CanvasRunHandle
  /**
   * The pictures this run waits on, from its latest waiting event (画布完善第
   * 7 条第三步). The run file never holds them; listRuns and getRun add them
   * back so a reloaded page can still answer.
   */
  imagePreparations?: CanvasImagePreparation[]
}

/** 画布这次运行还有节点没跑完时点「重新下载」（yoyo 2026-12-01 回「重下按钮改」确认的字）。 */
export const canvasRunRecoveryBusyMessage = '请等待当前运行结束后再重新下载'

/**
 * 没补回来的原因换成画布认的结果：网断了这类还能再点；链接没了、换了账号、图已经暂存着（主进程会自己存进去）
 * 都不用再点。认不出的原样抛出去，画布照原话说、按钮留着。
 */
export function canvasImageDownloadRetryFailure(error: unknown): CanvasImageDownloadRetryResult {
  const message = error instanceof Error ? error.message : ''
  if (message === canvasRunRecoveryBusyMessage) return { outcome: 'busy', message }
  if (message === aiImageDownloadMessages.retryFailed) return { outcome: 'failed', message, retryable: true }
  if ([aiImageDownloadMessages.expired, aiImageDownloadMessages.accountChanged, aiImageKeptUnsavedMessage, aiImageKeptInMemoryMessage].includes(message)) {
    return { outcome: 'failed', message, retryable: false }
  }
  throw error
}

export interface CanvasRunRecoveryInput {
  userId: number
  ownerId: number
  projectId?: string
  runId: string
  nodeId: string
}

export interface CanvasRunPublication {
  event: CanvasRunEvent | CanvasRunChargeEvent | CanvasRunDownloadHeldEvent
  userId: number
  ownerId: number
}

export function createCanvasRunService(options: CanvasRunServiceOptions) {
  const randomUUID = options.randomUUID ?? nodeRandomUUID
  const maxRemoteGenerationsPerRun = options.maxRemoteGenerationsPerRun ?? 64
  const maxActiveRuns = options.maxActiveRuns ?? 20
  if (!Number.isSafeInteger(maxRemoteGenerationsPerRun) || maxRemoteGenerationsPerRun < 1 || maxRemoteGenerationsPerRun > 1_000) {
    throw new Error('单次画布远程生成上限无效')
  }
  if (!Number.isSafeInteger(maxActiveRuns) || maxActiveRuns < 1 || maxActiveRuns > 64) {
    throw new Error('画布并行运行上限无效')
  }
  const active = new Map<string, ActiveRun>()
  const nodeLocks = new Map<string, string>()

  function nodeLockId(lockKey: string, nodeId: string): string {
    return `${lockKey}\u0000${nodeId}`
  }
  const listeners = new Set<(publication: CanvasRunPublication) => void | Promise<void>>()
  const charges = options.charges?.((event, userId, ownerId) => publish(event, userId, ownerId))

  function activeRunLockKey(input: Pick<StartCanvasRunInput, 'userId' | 'ownerId' | 'projectId'>): string {
    return JSON.stringify([input.userId, input.ownerId, input.projectId ?? null])
  }

  async function publish(event: CanvasRunPublication['event'], userId: number, ownerId: number): Promise<void> {
    for (const listener of listeners) {
      try {
        await listener({ event: structuredClone(event), userId, ownerId })
      } catch {
        // UI projection failures cannot change durable run ownership or cause
        // a paid executor to be replayed.
      }
    }
  }

  async function start(input: StartCanvasRunInput): Promise<CanvasRunHandle> {
    const expectedRevision = computeCanvasGraphRevision(input.graph)
    if (expectedRevision !== input.graphRevision) throw new Error('工作流已发生变化，请重新发起运行')
    const unsupported = canvasRunDesktopUnsupportedReason(input.graph, input.scope)
    if (unsupported) throw new Error(unsupported)
    const remoteGenerations = canvasRunRemoteGenerationUpperBound(input.graph, input.scope)
    if (remoteGenerations > maxRemoteGenerationsPerRun) {
      // Counted per paid request: a node set to four images is four.
      throw new Error(`本次运行最多需生成 ${remoteGenerations} 次，单次运行上限为 ${maxRemoteGenerationsPerRun} 次（单次生成多张时按张数计算），请分多次运行`)
    }
    const lockKey = activeRunLockKey(input)
    const exclusiveNodeIds = canvasRunExclusiveNodeIds(input.graph, input.scope)
    if (exclusiveNodeIds.some((nodeId) => nodeLocks.has(nodeLockId(lockKey, nodeId)))) {
      throw new Error('这些节点已在生成中，请等待结束或先取消后再运行')
    }
    const activeForProject = [...active.values()].filter((run) => run.lockKey === lockKey).length
    if (activeForProject >= maxActiveRuns) throw new Error('当前生成任务过多，请等待已有任务完成')
    const runId = randomUUID()
    const controller = new AbortController()
    const handle = {} as CanvasRunHandle
    const activeRun: ActiveRun = { userId: input.userId, ownerId: input.ownerId, lockKey, exclusiveNodeIds, controller, handle }
    active.set(runId, activeRun)
    for (const nodeId of exclusiveNodeIds) nodeLocks.set(nodeLockId(lockKey, nodeId), runId)
    let admissionSettled = false
    let resolveAdmission!: () => void
    let rejectAdmission!: (error: unknown) => void
    const admission = new Promise<void>((resolve, reject) => {
      resolveAdmission = resolve
      rejectAdmission = reject
    })
    const promise = executeCanvasRun({
      userId: input.userId,
      ownerId: input.ownerId,
      projectId: input.projectId,
      runId,
      graphRevision: input.graphRevision,
      graph: structuredClone(input.graph),
      scope: structuredClone(input.scope),
      executors: options.executors,
      signal: controller.signal,
      maxConcurrency: options.maxConcurrency,
      remoteGenerationLimit: remoteGenerations,
      now: options.now,
      randomUUID,
      resolveCache: (fingerprint) => options.store.resolveCache(input.userId, fingerprint),
      storeCache: (entry) => options.store.storeCache(input.userId, entry),
      resolveAssetOrigin: (assetId, matches) => options.store.resolveAssetOrigin(input.userId, assetId, matches),
      admitRecord: async (record) => {
        await options.store.saveRun(input.userId, record)
        admissionSettled = true
        resolveAdmission()
      },
      persistRecord: (record) => options.store.saveRun(input.userId, record),
      persistProgress: (record) => options.store.saveRun(input.userId, record, { deferWrite: true }),
      onEvent: (event) => {
        if (event.type === 'run-waiting' && event.imagePreparations !== undefined) activeRun.imagePreparations = structuredClone(event.imagePreparations)
        return publish(event, input.userId, input.ownerId)
      },
    }).then((record) => {
      // The terminal record is on disk by now; its charges are checked a few seconds later.
      try {
        charges?.schedule(record, input.ownerId)
      } catch {
        // 实扣 is a display; failing to schedule it never fails the run.
      }
      return record
    }).finally(() => {
      if (active.get(runId)?.handle === handle) active.delete(runId)
      for (const nodeId of exclusiveNodeIds) {
        const key = nodeLockId(lockKey, nodeId)
        if (nodeLocks.get(key) === runId) nodeLocks.delete(key)
      }
    })
    Object.assign(handle, {
      runId,
      graphRevision: input.graphRevision,
      promise,
      cancel: () => {
        const current = active.get(runId)
        if (!current || current.controller.signal.aborted) return false
        current.controller.abort(new Error('用户取消画布运行'))
        return true
      },
    })
    void promise.catch((error) => {
      if (admissionSettled) return
      admissionSettled = true
      rejectAdmission(error)
    })
    try {
      await admission
    } catch (error) {
      await promise.catch(() => undefined)
      throw error
    }
    return handle
  }

  function cancel(runId: string, ownerId: number, userId?: number): boolean {
    const run = active.get(runId)
    if (!run || run.ownerId !== ownerId || (userId !== undefined && run.userId !== userId) || run.controller.signal.aborted) return false
    run.controller.abort(new Error('用户取消画布运行'))
    return true
  }

  function cancelOwner(ownerId: number): number {
    let count = 0
    for (const run of active.values()) {
      if (run.ownerId !== ownerId || run.controller.signal.aborted) continue
      run.controller.abort(new Error('画布窗口已关闭'))
      count += 1
    }
    return count
  }

  function cancelUser(userId: number): number {
    let count = 0
    for (const run of active.values()) {
      if (run.userId !== userId || run.controller.signal.aborted) continue
      run.controller.abort(new Error('账号已切换'))
      count += 1
    }
    return count
  }

  function shutdown(): number {
    // Runs keep coming after this (main.ts calls it on every account change), so
    // only the checks still waiting go; the checker itself stays.
    charges?.clear()
    let count = 0
    for (const run of active.values()) {
      if (run.controller.signal.aborted) continue
      run.controller.abort(new Error('应用正在退出'))
      count += 1
    }
    return count
  }

  function subscribe(listener: (publication: CanvasRunPublication) => void | Promise<void>): () => void {
    listeners.add(listener)
    return () => listeners.delete(listener)
  }

  function isHeldFor(userId: number, projectId: string | undefined): (requestId: string) => boolean {
    const held = options.heldDownloads
    return held ? (requestId) => held.hasHeldDownload(userId, requestId, projectId) : () => false
  }

  // 只有这个进程里、同一个账号出的图才可能还记着链接；记录文件里读出来的标记一律去掉再按内存重标。
  // Marked once the record is terminal, not once the run has left `active`:
  // the canvas reads the run on its terminal event, which can arrive before
  // that, and a click in between is told to wait (recoverOnce).
  function withRecoverableDownloads(run: CanvasRunRecord, userId: number): CanvasRunRecord {
    return run.status === 'running' ? run : markRecoverableImageDownloads(run, isHeldFor(userId, run.projectId))
  }

  // One recovery at a time per run: two nodes of one run filled in at once
  // would each write back the other's run without its picture.
  const recoveries = new Map<string, Promise<void>>()

  /**
   * 「重新下载」：照记着的链接把这个节点没下下来的图再下一次，补进那次运行的记录。不发生图请求，不扣费。
   * 运行还没结束、或这个节点正被另一次运行占着时不动，免得跟正在写的记录互相覆盖。
   */
  async function recoverImageDownload(input: CanvasRunRecoveryInput): Promise<CanvasImageDownloadRetryResult> {
    const key = JSON.stringify([input.userId, input.runId])
    const previous = recoveries.get(key) ?? Promise.resolve()
    const current = previous.catch(() => undefined).then(() => recoverOnce(input))
    const settled = current.catch(() => undefined)
    recoveries.set(key, settled)
    void settled.then(() => { if (recoveries.get(key) === settled) recoveries.delete(key) })
    try {
      await current
      return { outcome: 'recovered' }
    } catch (error) {
      return canvasImageDownloadRetryFailure(error)
    }
  }

  async function recoverOnce(input: CanvasRunRecoveryInput): Promise<void> {
    const held = options.heldDownloads
    if (!held || !options.store.updateRun) throw new Error(aiImageDownloadMessages.expired)
    if (active.has(input.runId) || nodeLocks.has(nodeLockId(activeRunLockKey(input), input.nodeId))) {
      throw new Error(canvasRunRecoveryBusyMessage)
    }
    const run = await options.store.getRun(input.userId, input.runId)
    if (!run || run.projectId !== input.projectId) throw new Error(aiImageDownloadMessages.expired)
    if (run.status === 'running') throw new Error(canvasRunRecoveryBusyMessage)
    const attempts = heldImageDownloadAttempts(run, input.nodeId, isHeldFor(input.userId, run.projectId))
    if (attempts.length === 0) throw new Error(aiImageDownloadMessages.expired)
    const node = run.nodes.find((entry) => entry.nodeId === input.nodeId)!
    let failure: unknown
    for (const attempt of attempts) {
      let assets: Awaited<ReturnType<typeof held.retryDownload>>
      try {
        assets = await held.retryDownload(input.userId, canvasRunImageRequestId(attempt.attemptId), run.projectId)
      } catch (error) {
        // 网断了时后面几张也一样下不下来，不必再等一轮。
        failure = error
        break
      }
      const at = (options.now?.() ?? new Date()).toISOString()
      const candidates = canvasRunRecoveredCandidates(attempt, assets, at, randomUUID)
      if (candidates.length === 0) continue
      // Written onto the run as it stands now, not the copy read above: the
      // charge check may have written its 实扣 while the picture downloaded.
      await options.store.updateRun(input.userId, input.runId, (latest) => applyRecoveredImageDownload(latest, input.nodeId, attempt.attemptId, candidates, at).changed)
      try {
        await options.store.storeCache(input.userId, {
          version: run.version,
          fingerprint: attempt.imageBatch ? canvasImageCandidateCacheKey(attempt.fingerprint, attempt.imageBatch.index) : attempt.fingerprint,
          nodeKind: node.kind,
          candidate: candidates[0],
          createdAt: at,
          lastUsedAt: at,
        })
      } catch {
        // As in the run engine: the run record keeps the picture either way.
      }
    }
    if (failure !== undefined) throw failure
  }

  /**
   * 停止后接着收的那张图没下下来、链接还记着（复查第 4 块 C4-28）：找出它是哪次运行哪个节点的，推一次
   * run-download-held，页面据此在那个节点下放「重新下载」。照请求号认，跟「重新下载」找链接是同一个。
   * 停止刚按下时那次运行可能还没写完（停止的那次尝试写完才进记录），先等这个账号已停下、还没写完的运行。
   * 找不到、已经补回来的都不推，链接照样记着。
   */
  async function noteHeldImageDownload(userId: number, requestId: string): Promise<void> {
    const stopping = [...active.values()].filter((run) => run.userId === userId && run.controller.signal.aborted)
    await Promise.all(stopping.map((run) => run.handle.promise.catch(() => undefined)))
    for (const run of await options.store.listRuns(userId)) {
      const node = run.nodes.find((entry) => entry.attempts.some((attempt) => canvasRunImageRequestId(attempt.attemptId) === requestId))
      if (!node) continue
      if (heldImageDownloadAttempts(run, node.nodeId, isHeldFor(userId, run.projectId)).length === 0) return
      await publish({
        version: canvasRunContractVersion,
        type: 'run-download-held',
        runId: run.runId,
        graphRevision: run.graphRevision,
        sequence: (run.events.at(-1)?.sequence ?? 0) + 1,
        at: (options.now?.() ?? new Date()).toISOString(),
        nodeId: node.nodeId,
      }, userId, run.ownerId)
      return
    }
  }

  // Only a run still going in this process, under the same account, waits on
  // pictures; whatever a record read from the file says is dropped.
  function withImagePreparations(run: CanvasRunRecord, userId: number): CanvasRunRecord {
    const { imagePreparations: _stored, ...record } = run
    const current = active.get(run.runId)
    if (run.status !== 'running' || !current || current.userId !== userId || !current.imagePreparations?.length) return record
    return { ...record, imagePreparations: structuredClone(current.imagePreparations) }
  }

  return {
    initializeUser: (userId: number) => options.store.initializeUser(userId),
    listRuns: async (userId: number, projectId?: string) => {
      const runs = await options.store.listRuns(userId)
      return (projectId ? runs.filter((run) => run.projectId === projectId) : runs).map((run) => withRecoverableDownloads(withImagePreparations(run, userId), userId))
    },
    getRun: async (userId: number, runId: string) => {
      const run = await options.store.getRun(userId, runId)
      return run ? withRecoverableDownloads(withImagePreparations(run, userId), userId) : run
    },
    getAssetLineage: (userId: number, assetIds: readonly string[]) => options.store.getAssetLineage(userId, assetIds),
    listAssetIdsByLineage: (userId: number, selector: { runId?: string; nodeId?: string }) => options.store.listAssetIdsByLineage(userId, selector),
    reconcileAssets: (userId: number) => options.store.reconcileAssets(userId),
    start,
    /**
     * A frame the page decoded for one of this window's running runs. The
     * broker checks the operation itself; this only lets a window answer for
     * a run it started, under the account that started it.
     */
    completePreparation: async (userId: number, ownerId: number, completion: CanvasRunPreparationCompletion) => {
      const run = active.get(completion.runId)
      if (!run || run.userId !== userId || run.ownerId !== ownerId || !options.preparations) {
        throw new Error(completion.kind === 'image' ? '本次图片处理不在等待中，可能已超时或运行已停止' : '该帧不在等待中，可能已超时或运行已停止')
      }
      await options.preparations.complete(userId, completion)
    },
    recoverImageDownload,
    noteHeldImageDownload,
    cancel,
    cancelOwner,
    cancelUser,
    shutdown,
    // Progress saves wait up to two seconds on an unref'd timer; quitting writes them now.
    flush: async () => { await options.store.flushDeferredWrites?.() },
    whenIdle: async () => { await Promise.allSettled([...active.values()].map((run) => run.handle.promise)) },
    hasActiveRuns: () => active.size > 0,
    subscribe,
    descendants: canvasRunDescendants,
  }
}

export type CanvasRunService = ReturnType<typeof createCanvasRunService>
