import path from 'node:path'
import { createRecoveryAccount, readCurrentRecord, readRecoveryState, recoverySnapshot, requireEvidence,
  reviewMessage, RecoveryBusy, type RecoveryAccountOptions, type RecoverySession,
  type RecoverySnapshot, type VideoSource } from './recovery-account'
import { completeDelivery, locateDelivered, recoveryRoot } from './recovery-delivery'
import { DEFAULT_MAXIMUM_VIDEO_BYTES, inspectMp4Video } from './ai-video-asset-store'
import { raceAbort } from './bounded-response'
import { hashRecoveryFile } from './recovery-files'
import { listRecoveryImages, readRecoveryImage } from './recovery-sources'
import type { RecoveryLegacyAsset, RecoveryRecord } from './recovery-inbox-v1'
import type { GeneratedAiVideoAsset, RecoveryVideoFetch } from './ai-video-service'
import type { RecoveryRoot } from './recovery-media-root'
import { hasRecoveryVideoPrefix, recoveryVideoId } from './recovery-video-id'
import { createFirstMediaRoot, mediaRootTablePath } from './media-root-setup'
import { recordKnownWorks } from './media-root-known-works'
import {
  adoptMediaRoot, countWorksMissingFromCopy, findEarlierMediaRoots, inspectMediaRoot, refreshMediaRootLocations, type EarlierMediaRoots, type FoundMediaRoot,
} from './media-root-find'
import {
  cancelMediaRootMove, continueMediaRootMove, moveMediaRoot, reconnectLostRoots, replaceLostMediaRoot, restoreAbandonedRoots, settleInterruptedMove,
  type MediaRootMoveOptions, type MediaRootMoveResult,
} from './media-root-move'
import { readMediaRootTable, resumeMediaRootTable } from './media-root-registry'
import { takeOverRecovery, type RecoveryTakeoverOptions } from './recovery-takeover'
import { measureOlderCopies, removeOlderCopies } from './media-root-tidy'
import { localPathPresentSync } from './safe-local-data'

interface RecoveryInboxOptions extends RecoveryAccountOptions {
  resolveLegacyVideo(userId: number, source: VideoSource, projectId: string | null, assetId: string): Promise<string>
  /** Present only in the version that takes over. 0.2.28 reads and completes, but never starts a takeover. */
  takeover?: RecoveryTakeoverOptions
}

export interface RecoveryTakeoverReport {
  /** Switched over just now, rather than at an earlier login. */
  created: boolean
  /** Paid work that can still be fetched, once a media folder is available. */
  waiting: number
  /** Kept with its evidence. Never fetched or submitted again on its own. */
  needsReview: number
  /** 'moving': a change of folder was interrupted and waits for the customer to continue or cancel. */
  mediaRoot: 'ready' | 'missing' | 'unavailable' | 'moving'
}

type RecoveryMode = 'classic' | 'review' | 'complete'

interface VideoPoll {
  controller: AbortController
  result: Promise<GeneratedAiVideoAsset>
  waiters: number
}

function sourceTask(snapshot: RecoverySnapshot, record: RecoveryRecord) {
  const { source, taskId, requestId, projectId } = record
  requireEvidence(source !== 'stashed-image' && taskId && !record.reason)
  requireEvidence(source !== 'chat-video' || projectId === null)
  const other = snapshot.sources[source === 'chat-video' ? 'canvas-video' : 'chat-video']
  requireEvidence(!other.tasks.some((t) => t.taskId === taskId) && !other.finished.some((t) => t.taskId === taskId))
  const { tasks, finished, unconfirmed } = snapshot.sources[source]
  const matching = tasks.filter((t) => t.taskId === taskId)
  requireEvidence(matching.length <= 1 && finished.filter((t) => t.taskId === taskId).length <= 1)
  const task = matching[0]
  if (task) {
    requireEvidence((task.projectId ?? null) === projectId && (!requestId || task.requestId === requestId))
  }
  const alias = requestId ?? task?.requestId
  if (alias) {
    requireEvidence(!tasks.some((t) => t.requestId === alias && (t.projectId ?? null) === projectId && t.taskId !== taskId))
    requireEvidence(!finished.some((t) => t.requestId === alias && t.taskId !== taskId))
    requireEvidence(!unconfirmed.some((t) => t.requestId === alias))
  }
  for (const done of finished) {
    if (done.taskId !== taskId) continue
    requireEvidence(record.asset?.origin === 'legacy' && record.asset.assetId === done.assetId && (!alias || done.requestId === alias))
  }
  return task
}

/**
 * What the customer has to be told about. A finished row means the old app had
 * delivered the clip: when its file is gone now, the customer deleted it or its
 * project, and the outcome of that order is not unknown.
 */
export function countUnknownResults({ index, sources }: RecoverySnapshot): number {
  const delivered = new Set((['chat-video', 'canvas-video'] as const).flatMap((source) =>
    sources[source].finished.map(({ taskId }) => source + ':' + taskId)))
  const records = [...index.byId.values()].filter(({ reason, source, taskId }) =>
    reason && !(reason === 'unavailable' && delivered.has(source + ':' + taskId)))
  // Nothing can be counted in a table that cannot be read, but it is not nothing either.
  return records.length + Object.values(sources).filter((source) => source.damaged).length
}

export function videoByRequest(
  snapshot: RecoverySnapshot, source: VideoSource, requestId: string, projectId: string | null,
): RecoveryRecord | undefined {
  const matches = snapshot.index.byRequest.get(requestId)?.filter(
    (entry) => entry.source === source && entry.projectId === projectId,
  ) ?? []
  requireEvidence(matches.length <= 1)
  if (matches.length) return matches[0]
  const { tasks, finished, unconfirmed } = snapshot.sources[source]
  requireEvidence(!unconfirmed.some((t) => t.requestId === requestId))
  const aliases = [...tasks.filter((t) => (t.projectId ?? null) === projectId), ...finished]
    .filter((t) => t.requestId === requestId)
  if (!aliases.length) return undefined
  const record = snapshot.index.byTask.get(aliases[0].taskId)
  requireEvidence(record && record.source === source && record.projectId === projectId
    && (!record.requestId || record.requestId === requestId) && aliases.every((t) => t.taskId === record.taskId))
  return record
}

export function createRecoveryInbox(options: RecoveryInboxOptions) {
  const { capture, currentUserId } = createRecoveryAccount(options)
  const fetching = new Map<string, VideoPoll>()
  const flushing = new Map<string, Promise<RecoveryMode>>()
  const listeners = new Set<(session: RecoverySession, deliveryId: string) => void>()
  let reading: { inbox: string; revision: number; result: Promise<RecoverySnapshot | null> } | undefined
  let media: { inbox: string; revision: number; root: Promise<RecoveryRoot> } | undefined

  function onDelivered(userId: number, notify: (deliveryId: string) => void) {
    const owner = capture(userId)
    function listener(session: RecoverySession, deliveryId: string) {
      if (session.inbox !== owner.inbox || session.revision !== owner.revision) return
      owner.assertCurrent()
      notify(deliveryId)
    }
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  }

  // 续查也会打开早已交付的原件。只报本次真正写完回执的，提醒失败不影响交付。
  function delivered(session: RecoverySession, before: RecoveryRecord) {
    if (before.phase === 'delivered') return
    for (const listener of listeners) {
      try { listener(session, before.deliveryId) } catch { /* 登录已结束，或提示已关闭。 */ }
    }
  }

  async function inspectLegacy(
    session: RecoverySession, source: VideoSource, projectId: string | null, assetId: string,
  ): Promise<RecoveryLegacyAsset> {
    session.assertCurrent()
    requireEvidence(!hasRecoveryVideoPrefix(assetId))
    const file = await options.resolveLegacyVideo(Number(session.owner.userId), source, projectId, assetId)
    session.assertCurrent()
    const result = await hashRecoveryFile(file, DEFAULT_MAXIMUM_VIDEO_BYTES)
    session.assertCurrent()
    requireEvidence(result)
    inspectMp4Video(result.prefix)
    return { origin: 'legacy', assetId, bytes: result.bytes, sha256: result.sha256 }
  }

  // Login and page restoration often arrive in the same tick. Only coalesce
  // overlapping scans; a negative lookup is not cached as permission to POST.
  function snapshot(session: RecoverySession) {
    session.assertCurrent()
    if (reading?.inbox === session.inbox && reading.revision === session.revision) return reading.result
    const result = recoverySnapshot(session, inspectLegacy, options.takeover).finally(() => { if (reading?.result === result) reading = undefined })
    reading = { inbox: session.inbox, revision: session.revision, result }
    return result
  }

  function rootFor(session: RecoverySession) {
    session.assertCurrent()
    if (media?.inbox === session.inbox && media.revision === session.revision) return media.root
    const root = recoveryRoot(session)
    media = { inbox: session.inbox, revision: session.revision, root }
    void root.catch(() => { if (media?.root === root) media = undefined })
    return root
  }

  async function inspect(userId: number): Promise<RecoveryMode> {
    try { return capture(userId).isClassic() ? 'classic' : 'complete' }
    catch { return 'review' }
  }

  async function flush(userId: number): Promise<RecoveryMode> {
    let session: RecoverySession
    try { session = capture(userId) } catch { return 'review' }
    const key = JSON.stringify([session.inbox, session.revision])
    const current = flushing.get(key)
    if (current) return current
    const work = flushSession(session, userId)
    flushing.set(key, work)
    try { return await work }
    finally { flushing.delete(key) }
  }

  async function flushSession(session: RecoverySession, userId: number): Promise<RecoveryMode> {
    try {
      const scan = await snapshot(session)
      if (!scan) return 'classic'
      const { assertCurrent, oldRoot } = session
      assertCurrent()
      const names = await listRecoveryImages(oldRoot, userId, assertCurrent)
      const namesByHash = new Map(names.map((name) => [name.slice(0, 64), name]))
      let review = names.some((name) => !scan.index.byImage.has(name.slice(0, 64)))
      for (const [hash, record] of scan.index.byImage) {
        assertCurrent()
        const name = namesByHash.get(hash)
        try {
          const reader = name ? { image: () => readRecoveryImage(oldRoot, userId, name) } : undefined
          await completeDelivery(session, record, await rootFor(session), reader)
          delivered(session, record)
        } catch {
          review = true
        }
      }
      assertCurrent()
      if (review && media?.inbox === session.inbox && media.revision === session.revision) media = undefined
      return review ? 'review' : 'complete'
    } catch {
      media = undefined
      return 'review'
    }
  }

  async function locateVideo(
    session: RecoverySession, scan: RecoverySnapshot, record: RecoveryRecord,
    signal: AbortSignal, take: RecoveryVideoFetch,
  ): Promise<GeneratedAiVideoAsset> {
    const { source, taskId } = record
    requireEvidence(source !== 'stashed-image' && taskId)
    const task = sourceTask(scan, record)
    const check = () => {
      session.assertCurrent()
      signal.throwIfAborted()
    }
    check()
    let assetId: string
    if (record.asset?.origin === 'legacy') {
      assetId = record.asset.assetId
      const proof = await inspectLegacy(session, source, record.projectId, assetId)
      requireEvidence(proof.bytes === record.asset.bytes && proof.sha256 === record.asset.sha256)
      check()
      const current = await readCurrentRecord(session, record.deliveryId)
      requireEvidence(JSON.stringify(current.record) === JSON.stringify(record))
    } else {
      const root = await rootFor(session)
      check()
      const result = await completeDelivery(
        { ...session, assertCurrent: check }, record, root,
        task ? { video: (write) => take(task, signal, check, write) } : undefined,
      )
      delivered(session, record)
      assetId = recoveryVideoId(result.deliveryId)
    }
    check()
    return { taskId, assetId, fileName: assetId + '.mp4', mimeType: 'video/mp4', localUrl: 'xingmang-asset://video/' + assetId }
  }

  async function video(
    session: RecoverySession, scan: RecoverySnapshot, record: RecoveryRecord, signal: AbortSignal, take: RecoveryVideoFetch,
  ): Promise<GeneratedAiVideoAsset> {
    const key = JSON.stringify([session.inbox, session.revision, record.deliveryId])
    signal.throwIfAborted()
    let poll = fetching.get(key)
    // Until the previous attempt releases its lock a new caller can neither
    // join its cancelled work nor safely start a second delivery.
    if (poll?.controller.signal.aborted) throw new RecoveryBusy()
    if (!poll) {
      const controller = new AbortController()
      const result = locateVideo(session, scan, record, controller.signal, take).finally(() => {
        if (fetching.get(key)?.result === result) fetching.delete(key)
      })
      poll = { controller, result, waiters: 0 }
      fetching.set(key, poll)
    }
    poll.waiters++
    try {
      const asset = await raceAbort(poll.result, signal)
      session.assertCurrent()
      signal.throwIfAborted()
      return asset
    } catch (error) {
      signal.throwIfAborted()
      if (error instanceof RecoveryBusy) throw error
      if (media?.inbox === session.inbox && media.revision === session.revision) media = undefined
      throw new Error(reviewMessage)
    } finally {
      poll.waiters--
      // Only the last waiter owns cancellation and must keep whenIdle()
      // pending until the part file is closed and the attempt lock released.
      if (!poll.waiters && signal.aborted && fetching.get(key) === poll) {
        poll.controller.abort(signal.reason)
        await poll.result.catch(() => undefined)
      }
    }
  }

  async function resolveVideo(userId: number, deliveryId: string, projectId?: string): Promise<string> {
    try {
      const session = capture(userId)
      const record = await session.locked(async () => {
        const { state } = await readRecoveryState(session)
        requireEvidence(state.phase === 'active')
        return (await readCurrentRecord(session, deliveryId)).record
      })
      requireEvidence(record.phase === 'delivered' && record.asset.origin === 'media' && record.source !== 'stashed-image')
      if (projectId !== undefined) requireEvidence(record.source === 'canvas-video' && record.projectId === projectId)
      return await locateDelivered(session, record, await rootFor(session))
    } catch {
      media = undefined
      throw new Error(reviewMessage)
    }
  }

  async function openMediaRoot(session: RecoverySession): Promise<'ready' | 'unavailable' | 'moving'> {
    try {
      await session.locked(async () => resumeMediaRootTable(session, mediaRootTablePath(session)))
      if (await settleInterruptedMove(session) === 'waiting') return 'moving'
      await restoreAbandonedRoots(session).catch(() => session.assertCurrent())
      // Older folders count as well: the one in use may open while the disk of an
      // earlier one came back under another number and would stay out of reach.
      const moved = await refreshMediaRootLocations(session).catch(() => {
        session.assertCurrent()
        return false
      })
      if (moved) media = undefined
      const root = await rootFor(session)
      // A disk that was given up may be back. What it holds is a bonus, never a reason to stop.
      await reconnectLostRoots(session).catch(() => session.assertCurrent())
      // Under the lock of the folder, or a result that is just being saved would be counted twice.
      await session.locked(() => recordKnownWorks(session, path.dirname(path.dirname(root.directory)), root.rootId, root.generation), root.directory)
        .catch(() => session.assertCurrent())
      return 'ready'
    } catch {
      session.assertCurrent()
      return 'unavailable'
    }
  }

  async function takeOver(userId: number): Promise<RecoveryTakeoverReport> {
    requireEvidence(options.takeover)
    const session = capture(userId)
    media = undefined // The folder may have gone since it was last opened.
    const created = await takeOverRecovery(session, inspectLegacy, options.takeover)
    const scan = await snapshot(session)
    requireEvidence(scan)
    const records = [...scan.index.byId.values()]
    let mediaRoot: RecoveryTakeoverReport['mediaRoot'] = 'missing'
    if (localPathPresentSync(mediaRootTablePath(session))) {
      mediaRoot = await openMediaRoot(session)
    }
    session.assertCurrent()
    return {
      created, mediaRoot,
      waiting: records.filter((record) => record.phase !== 'delivered' && !record.reason).length,
      needsReview: countUnknownResults(scan),
    }
  }

  async function chooseFirstRoot(userId: number, directory: string): Promise<void> {
    requireEvidence(options.takeover)
    const session = capture(userId)
    media = undefined
    await createFirstMediaRoot(session, directory)
    session.assertCurrent()
  }

  async function withMediaRoot<T>(userId: number, work: (session: RecoverySession) => Promise<T>): Promise<T> {
    requireEvidence(options.takeover)
    const session = capture(userId)
    try {
      return await work(session)
    } finally {
      // Whatever happened, the next reader must open the table again.
      media = undefined
    }
  }

  // Whatever is being generated right now still has to be written to the old folder.
  // Asked again at the moment the journal is written, because the checks before it take seconds.
  function assertQuiet(): void {
    if (options.takeover?.hasClassicWork() || options.takeover?.hasActiveGeneration()) {
      throw new Error('有作品正在生成，请等它完成后再换文件夹。')
    }
  }

  const mediaRoots = {
    /** The folder in use, or only its name while it cannot be found. For showing, never as permission to write. */
    describe: (userId: number): Promise<{ directory: string | null; name: string | null; missingWorks: number }> =>
      withMediaRoot(userId, async (session) => {
        const saved = await readMediaRootTable(session, mediaRootTablePath(session)).catch(() => null)
        const hint = saved?.table.locations.get(saved.table.activeRootId)?.pathHint
        const root = await recoveryRoot(session).catch(() => null)
        const missingWorks = root || !saved ? 0 : await countWorksMissingFromCopy(session).catch(() => 0)
        session.assertCurrent()
        // The root itself ends in the account's own subfolder. The customer chose the folder around it.
        return { directory: root ? path.dirname(path.dirname(root.directory)) : null, name: hint?.split('/').at(-1) ?? null, missingWorks }
      }),
    move: (userId: number, directory: string, moveOptions?: MediaRootMoveOptions): Promise<MediaRootMoveResult> =>
      withMediaRoot(userId, async (session) => {
        assertQuiet()
        return moveMediaRoot(session, directory, assertQuiet, moveOptions)
      }),
    /** Only after the customer confirmed that the old disk is gone for good. */
    replaceLost: (userId: number, directory: string): Promise<void> =>
      withMediaRoot(userId, async (session) => {
        assertQuiet()
        await replaceLostMediaRoot(session, directory, assertQuiet)
      }),
    /** Folders of this account that a previous installation left on the disks. Reads only. */
    findEarlier: (userId: number, directories: readonly string[]): Promise<EarlierMediaRoots> =>
      withMediaRoot(userId, (session) => findEarlierMediaRoots(session, directories)),
    continueMove: (userId: number, moveOptions?: MediaRootMoveOptions): Promise<MediaRootMoveResult | null> =>
      withMediaRoot(userId, (session) => continueMediaRootMove(session, moveOptions)),
    cancelMove: (userId: number): Promise<void> => withMediaRoot(userId, cancelMediaRootMove),
    inspect: (userId: number, directory: string): Promise<FoundMediaRoot> =>
      withMediaRoot(userId, (session) => inspectMediaRoot(session, directory)),
    /** `acceptedMissing` is the number the customer was shown and agreed to. */
    adopt: (userId: number, directory: string, acceptedMissing?: number): Promise<void> =>
      withMediaRoot(userId, (session) => adoptMediaRoot(session, directory, acceptedMissing)),
    /** Bytes that older contents of the folders take up although the same files are there again. */
    measureOlderCopies: (userId: number): Promise<number> => withMediaRoot(userId, measureOlderCopies),
    removeOlderCopies: (userId: number): Promise<number> => withMediaRoot(userId, removeOlderCopies),
  }

  function captureAuthorization(userId: number) { return capture(userId).assertCurrent }
  return {
    capture, snapshot, video, resolveVideo, captureAuthorization, takeOver, chooseFirstRoot, mediaRoots, onDelivered,
    images: { currentUserId, capture: captureAuthorization, inspect, flush },
  }
}

export type RecoveryInbox = ReturnType<typeof createRecoveryInbox>
