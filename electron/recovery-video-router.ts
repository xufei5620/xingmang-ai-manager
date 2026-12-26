import { AiVideoTaskStore } from './ai-video-task-store'
import type { AiVideoService, GeneratedAiVideoAsset, RecoveryVideoFetch } from './ai-video-service'
import { RecoveryBusy, requireEvidence, reviewMessage, type RecoverySession, type RecoverySnapshot, type VideoSource } from './recovery-account'
import { videoByRequest, type RecoveryInbox } from './recovery-inbox'
import { isRecoveryTaskId, validRequestId } from './recovery-inbox-v1'

export interface RecoveryVideoOptions {
  inbox: RecoveryInbox
  source: VideoSource
  afterTakeoverDirectory: string
  generationEnabled: boolean
}

interface QueueOverrides {
  tasks?: AiVideoTaskStore
  afterTakeover?: true
  captureVideoRoute(userId?: number): () => void
  registerRecoveryFetch?(take: RecoveryVideoFetch): void
}

interface Pending {
  senderId: number
  requestId: string
  userId: number
  controller: AbortController
}

function checked(value: string): string {
  requireEvidence(typeof value === 'string' && validRequestId(value.trim()))
  return value.trim()
}

function requireNoOlderOrder(scan: RecoverySnapshot, source: 'chat-video' | 'canvas-video', requestId: string): void {
  // An unreadable table may list this very request as already paid.
  requireEvidence(!scan.sources[source].damaged)
  requireEvidence(!scan.index.hasUncommittedRecords && !scan.index.byRequest.has(requestId))
  for (const { tasks, finished, unconfirmed } of Object.values(scan.sources)) {
    requireEvidence(![...tasks, ...finished, ...unconfirmed].some((entry) => entry.requestId === requestId))
  }
}

// Old task tables are read-only after takeover. Explicitly new requests may
// still use the classic UI, but cannot evict or repair the previous queue.
export function routeRecoveryVideos(
  options: RecoveryVideoOptions, makeQueue: (overrides: QueueOverrides) => AiVideoService,
): AiVideoService {
  const { inbox, source, generationEnabled } = options
  const pending = new Set<Pending>()
  const work = new Set<Promise<unknown>>()
  function captureRoute(classic: boolean) {
    return (userId?: number) => {
      const session = inbox.capture(userId)
      const check = () => requireEvidence(session.isClassic() === classic)
      check()
      return check
    }
  }
  let take: RecoveryVideoFetch = async () => { throw new Error(reviewMessage) }
  const original = makeQueue({
    captureVideoRoute: captureRoute(true),
    registerRecoveryFetch: (fetch) => { take = fetch },
  })
  const freshTasks = new AiVideoTaskStore({
    rootDirectory: options.afterTakeoverDirectory,
    strict: true,
    beforeWrite(userId) { requireEvidence(!inbox.capture(userId).isClassic()) },
  })
  const submitting = new Map<string, Promise<GeneratedAiVideoAsset>>()
  const fresh = makeQueue({ captureVideoRoute: captureRoute(false), tasks: freshTasks, afterTakeover: true })
  function allowGeneration() {
    if (!generationEnabled) throw new Error('当前账号暂不支持视频生成')
  }

  async function route<T>(
    senderId: number, userId: number | undefined, requestId: string,
    classic: () => Promise<T>,
    handle: (session: RecoverySession, scan: RecoverySnapshot, signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    let session: RecoverySession
    let useClassic: boolean
    try {
      session = inbox.capture(userId)
      useClassic = session.isClassic()
    } catch { throw new Error(reviewMessage) }
    if (useClassic) {
      const result = await classic()
      requireEvidence(session.isClassic())
      return result
    }
    const entry = { senderId, userId: Number(session.owner.userId), requestId, controller: new AbortController() }
    pending.add(entry)
    const { signal } = entry.controller
    const action = (async () => {
      const scan = await inbox.snapshot(session).catch((error: unknown) => {
        if (error instanceof RecoveryBusy) throw error
        throw new Error(reviewMessage)
      })
      session.assertCurrent()
      signal.throwIfAborted()
      requireEvidence(scan)
      const result = await handle(session, scan, signal)
      session.assertCurrent()
      signal.throwIfAborted()
      return result
    })()
    work.add(action)
    try { return await action } finally {
      pending.delete(entry)
      work.delete(action)
    }
  }

  function cancelWhere(predicate: (entry: Pending) => boolean) {
    let count = 0
    for (const entry of pending) {
      if (predicate(entry) && !entry.controller.signal.aborted) {
        entry.controller.abort(new Error('已停止等待，原任务已保留。'))
        count++
      }
    }
    return count
  }

  return {
    async generate(senderId, input, progress) {
      allowGeneration()
      const requestId = checked(input.requestId)
      return route(senderId, input.expectedUserId, requestId,
        () => original.generate(senderId, input, progress), async (session, scan, signal) => {
          const record = videoByRequest(scan, source, requestId, input.projectId ?? null)
          if (record) return inbox.video(session, scan, record, signal, take)
          // An ambiguous retry must not turn into a purchase even if both
          // previous files have vanished or the old request list was capped.
          requireEvidence(!input.recoveryRetry)
          requireNoOlderOrder(scan, source, requestId)
          const userId = Number(session.owner.userId)
          const key = JSON.stringify([session.inbox, session.revision, requestId, input.projectId ?? null])
          const existing = submitting.get(key)
          if (existing) return existing
          // One promise per account/request across windows. The strict queue
          // also checks the disk inside markUnconfirmed immediately before POST.
          const submission = (async () => {
            const tasks = await freshTasks.list(userId)
            const task = tasks.find((entry) => entry.requestId === requestId)
            session.assertCurrent()
            signal.throwIfAborted()
            if (task) {
              requireEvidence(task.projectId === input.projectId)
              return fresh.resumeVideoTask(senderId, userId, task.taskId, input.projectId)
            }
            const finished = await freshTasks.findFinished(userId, requestId)
            if (finished) {
              // Classic finished rows do not carry the project ownership.
              requireEvidence(source === 'chat-video' && input.projectId === undefined)
              return {
                ...finished, mimeType: 'video/mp4' as const, fileName: finished.assetId + '.mp4',
                localUrl: 'xingmang-asset://video/' + finished.assetId,
              }
            }
            requireEvidence(!await freshTasks.findUnconfirmed(userId, requestId))
            session.assertCurrent()
            signal.throwIfAborted()
            return fresh.generate(senderId, { ...input, expectedUserId: userId }, progress)
          })()
          submitting.set(key, submission)
          try { return await submission }
          finally { submitting.delete(key) }
        })
    },
    async resumeRequest(senderId, userId, request, progress) {
      const requestId = checked(request)
      return route(senderId, userId, requestId, () => original.resumeRequest(senderId, userId, requestId, progress),
        async (session, scan, signal) => {
          const record = videoByRequest(scan, source, requestId, null)
          if (record) return inbox.video(session, scan, record, signal, take)
          requireEvidence(generationEnabled)
          const clip = await fresh.resumeRequest(senderId, userId, requestId, progress)
          if (clip) return clip
          // Absence alone can mean a crash, a truncated history or an older
          // purchase. Only an explicit refusal in this account's new queue
          // permits the UI to offer a fresh request, never an automatic POST.
          requireNoOlderOrder(scan, source, requestId)
          requireEvidence(await freshTasks.isNotSubmitted(userId, requestId))
          requireEvidence(!submitting.has(JSON.stringify([session.inbox, session.revision, requestId, null])))
          return null
        })
    },
    async resumeVideoTask(senderId, userId, input, projectId) {
      if (!generationEnabled && inbox.images.currentUserId() !== userId) allowGeneration()
      const taskId = typeof input === 'string' ? input.trim() : ''
      requireEvidence(isRecoveryTaskId(taskId))
      return route(senderId, userId, taskId, () => {
        allowGeneration()
        return original.resumeVideoTask(senderId, userId, taskId, projectId)
      }, async (session, scan, signal) => {
        const record = scan.index.byTask.get(taskId)
        if (record) {
          requireEvidence(record.source === source && (projectId === undefined || projectId === record.projectId))
          return inbox.video(session, scan, record, signal, take)
        }
        requireEvidence(generationEnabled && !Object.values(scan.sources).some((legacy) =>
          [...legacy.tasks, ...legacy.finished].some((entry) => entry.taskId === taskId)))
        requireEvidence((await freshTasks.list(userId)).some((task) => task.taskId === taskId))
        signal.throwIfAborted()
        session.assertCurrent()
        return fresh.resumeVideoTask(senderId, userId, taskId, projectId)
      })
    },
    async resumeUser(userId) {
      return route(-userId, userId, '', async () => generationEnabled ? original.resumeUser(userId) : [],
        async (session, scan, signal) => {
          const outstanding = new Set(scan.sources[source].tasks.map((task) => task.taskId))
          const locate = async (taskId: string) => {
            const record = scan.index.byTask.get(taskId)
            if (!record || record.source !== source || record.reason) return []
            return [await inbox.video(session, scan, record, signal, take)]
          }
          // Visit all interrupted commits, including clips no longer in the
          // old task table. Keep local verification sequential; the network
          // queue separately bounds actual requests, not sleeping jobs.
          async function local() {
            const found: GeneratedAiVideoAsset[] = []
            for (const record of scan.index.byId.values()) {
              if (record.source !== source || !record.taskId || record.reason || record.phase === 'pending') continue
              if (record.phase === 'delivered' && !outstanding.has(record.taskId)) continue
              signal.throwIfAborted()
              session.assertCurrent()
              try { found.push(...await locate(record.taskId)) }
              catch { /* An unavailable item cannot suppress another paid result. */ }
            }
            return found
          }
          const pendingIds = [...outstanding].filter((id) => scan.index.byTask.get(id)?.phase === 'pending')
          const settled = await Promise.allSettled([
            local(), ...pendingIds.map(locate), generationEnabled ? fresh.resumeUser(userId) : Promise.resolve([]),
          ])
          signal.throwIfAborted()
          session.assertCurrent()
          return settled.flatMap((result) => result.status === 'fulfilled' ? result.value : [])
        })
    },
    cancel(senderId, requestId, expectedUserId) {
      const a = original.cancel(senderId, requestId, expectedUserId)
      const b = fresh.cancel(senderId, requestId, expectedUserId)
      const canceled = cancelWhere((entry) => entry.senderId === senderId && entry.requestId === requestId.trim()
        && (expectedUserId === undefined || entry.userId === expectedUserId))
      return { canceled: a.canceled || b.canceled || canceled > 0, mayStillComplete: a.mayStillComplete || b.mayStillComplete }
    },
    cancelSender(senderId, stop) {
      return original.cancelSender(senderId, stop) + fresh.cancelSender(senderId, stop)
        + cancelWhere((entry) => entry.senderId === senderId)
    },
    cancelUser(userId) {
      return original.cancelUser(userId) + fresh.cancelUser(userId) + cancelWhere((entry) => entry.userId === userId)
    },
    cancelAll() { return original.cancelAll() + fresh.cancelAll() + cancelWhere(() => true) },
    hasActiveRequests() { return pending.size > 0 || original.hasActiveRequests() || fresh.hasActiveRequests() },
    async whenIdle() {
      while (work.size) await Promise.allSettled([...work])
      await Promise.all([original.whenIdle(), fresh.whenIdle()])
    },
  }
}
