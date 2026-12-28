import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import type { ActiveIdentityReader } from './active-identity'
import { resolveRealmDataRoots } from './realm-data-roots'
import {
  isRecoveryOwner, parseRecoveryRecord, parseRecoveryState,
  type RecoveryLegacyAsset, type RecoveryOwner, type RecoveryRecord, type RecoveryState,
} from './recovery-inbox-v1'
import {
  assertRecoveryPath, ensureRecoveryDirectory, ownershipProbeRoot, readRecoveryFile, recoveryDirectoryExists, writeRecoveryJson,
} from './recovery-files'
import { activeRelocatedFolderPolicy } from './relocated-folders'
import { tryRecoveryLock } from './recovery-lock'
import { readRecoveryIndex, recoveryRecordPath, type RecoveryIndex } from './recovery-record-index'
import { listRecoveryImages, readRecoveryImage, readRecoverySources, type RecoverySources } from './recovery-sources'
import type { StoredAiVideoTask } from './ai-video-task-store'
import type { RecoveryRootOptions } from './recovery-media-root'

export const reviewMessage = '这笔作品待核对，已保留原记录。请勿重新提交，以免重复扣费。'
export const recoveringMessage = '正在找回这笔作品，请稍后查看。无须重新提交。'

export class RecoveryBusy extends Error {
  constructor() { super(recoveringMessage) }
}

export function requireEvidence(condition: unknown): asserts condition {
  if (!condition) throw new Error(reviewMessage)
}

export type VideoSource = 'canvas-video' | 'chat-video'
export type InspectLegacy = (
  session: RecoverySession, source: VideoSource, projectId: string | null, assetId: string,
) => Promise<RecoveryLegacyAsset>

/**
 * Supplied only by the version that takes over (1.0). Without it an unlisted
 * task is always kept for review, exactly as 0.2.28 does.
 */
export interface RecoveryTakeoverPolicy {
  /**
   * True when a clip nobody lists may already be this task's result: the old
   * app saved the file and stopped before writing its finished row.
   */
  mayAlreadyBeStored(
    session: RecoverySession, source: VideoSource, task: StoredAiVideoTask, sources: RecoverySources,
  ): Promise<boolean>
}

export interface RecoverySession {
  owner: RecoveryOwner
  userData: string
  oldRoot: string
  revision: number
  inbox: string
  media: RecoveryRootOptions
  assertCurrent(): void
  isClassic(): boolean
  locked<T>(operation: () => Promise<T>, mediaDirectory?: string): Promise<T>
}

export interface RecoverySnapshot {
  index: RecoveryIndex
  sources: RecoverySources
}

export interface RecoveryAccountOptions {
  userData: string
  identities: ActiveIdentityReader
  assertReady(): void
  media?: RecoveryRootOptions
}

function directoryIdentity(dir: string): fs.BigIntStats | null {
  const stats = fs.lstatSync(dir, { bigint: true, throwIfNoEntry: false }) ?? null
  if (!stats) return null
  requireEvidence(stats.isDirectory())
  return stats
}

function sameDirectoryIdentity(left: fs.BigIntStats | null, right: fs.BigIntStats | null): boolean {
  return left !== null && right !== null && left.isDirectory() && right.isDirectory()
    && left.dev === right.dev && left.ino === right.ino
}

function inboxChainDirectories(userData: string, realmId: string, ownerId: string): string[] {
  const base = path.join(userData, 'recovery-inbox')
  const v1 = path.join(base, 'v1')
  const realm = path.join(v1, realmId)
  return [base, v1, realm, path.join(realm, 'user-' + ownerId)]
}

// Before login probe only the realm. Once authenticated, check one owner in it.
export function probeRecoveryOwnership(userData: string, suffix: string): 'inbox' | 'media' | 'classic' {
  const root = ownershipProbeRoot(userData)
  assertRecoveryPath(root)
  if (recoveryDirectoryExists(path.join(root, 'recovery-inbox', suffix))) {
    requireEvidence(ownershipProbeRoot(userData) === root)
    return 'inbox'
  }
  if (recoveryDirectoryExists(path.join(root, 'media-roots', suffix))) {
    requireEvidence(ownershipProbeRoot(userData) === root)
    return 'media'
  }
  if (root !== userData) requireEvidence(recoveryDirectoryExists(root) && ownershipProbeRoot(userData) === root)
  return 'classic'
}

export function createRecoveryAccount(options: RecoveryAccountOptions) {
  // Never wait on a filesystem lock. Serialise this process's short transactions
  // (login fans out to three services), then try the OS locks in root/inbox order.
  let tail: Promise<void> = Promise.resolve()
  const takenOver = new Set<string>()
  function capture(userId?: number): RecoverySession {
    options.assertReady()
    const identity = options.identities.capture()
    const { siteId, realmId } = identity
    requireEvidence(siteId === 'solov' || siteId === 'solov-api')
    requireEvidence(realmId === (siteId === 'solov' ? 'xm-account' : 'api-account'))
    const owner: RecoveryOwner = { siteId, userId: identity.userId }
    requireEvidence(isRecoveryOwner(owner) && (userId === undefined || userId === Number(owner.userId)))
    const requestedUserData = options.userData
    const userData = ownershipProbeRoot(requestedUserData)
    assertRecoveryPath(userData)
    const initialUserData = directoryIdentity(userData)
    if (!initialUserData) requireEvidence(userData === requestedUserData)
    const oldRoot = resolveRealmDataRoots(userData, realmId).rootDirectory
    const suffix = path.join('v1', realmId, 'user-' + owner.userId)
    const inboxChain = inboxChainDirectories(userData, realmId, owner.userId)
    const inbox = inboxChain[inboxChain.length - 1]
    assertRecoveryPath(inbox)
    const initialInbox = inboxChain.map(directoryIdentity)
    let activeLockedUserData: fs.BigIntStats | null = null
    let activeLockedInbox: Array<fs.BigIntStats | null> | null = null

    function verifyPinnedPaths(): void {
      if (activeRelocatedFolderPolicy() !== null || userData !== requestedUserData) {
        requireEvidence(ownershipProbeRoot(requestedUserData) === userData)
      }
      const pinnedUserData = activeLockedUserData ?? initialUserData
      const currentUserData = directoryIdentity(userData)
      if (pinnedUserData) {
        requireEvidence(sameDirectoryIdentity(currentUserData, pinnedUserData))
      } else {
        requireEvidence(userData === requestedUserData)
      }
      const pinnedInbox = activeLockedInbox ?? initialInbox
      let deepestExisting = currentUserData ? userData : null
      for (let i = 0; i < inboxChain.length; i += 1) {
        const current = directoryIdentity(inboxChain[i])
        const expected = pinnedInbox[i]
        if (expected) requireEvidence(sameDirectoryIdentity(current, expected))
        if (current) deepestExisting = inboxChain[i]
      }
      if (deepestExisting) {
        const native = fs.realpathSync.native(deepestExisting)
        if (process.platform === 'win32' ? native.toLowerCase() !== deepestExisting.toLowerCase() : native !== deepestExisting) {
          requireEvidence(false)
        }
      } else {
        assertRecoveryPath(inbox)
      }
    }

    function assertCurrent(): void {
      options.assertReady()
      options.identities.assertCurrent(identity)
      verifyPinnedPaths()
    }
    function isClassic(): boolean {
      assertCurrent()
      assertRecoveryPath(userData)
      assertRecoveryPath(inbox)
      // An incomplete takeover, or a missing inbox next to an existing account
      // root, is never evidence that a paid request was not submitted.
      const marker = probeRecoveryOwnership(requestedUserData, suffix)
      assertCurrent()
      if (marker === 'inbox') {
        takenOver.add(inbox)
        return false
      }
      requireEvidence(!takenOver.has(inbox) && marker === 'classic')
      return true
    }
    function locked<T>(operation: () => Promise<T>, mediaDirectory?: string): Promise<T> {
      const work = tail.then(async () => {
        assertCurrent()
        assertRecoveryPath(inbox)
        requireEvidence(recoveryDirectoryExists(inbox))
        const lockedUserData = directoryIdentity(userData)
        requireEvidence(lockedUserData !== null)
        const lockedInbox = inboxChain.map(directoryIdentity)
        requireEvidence(lockedInbox.every((entry) => entry !== null))
        let lockedMedia: fs.BigIntStats | null = null
        if (mediaDirectory !== undefined) {
          assertRecoveryPath(mediaDirectory)
          lockedMedia = directoryIdentity(mediaDirectory)
          requireEvidence(lockedMedia !== null)
        }
        const assertLockedMedia = () => {
          if (mediaDirectory === undefined) return
          assertRecoveryPath(mediaDirectory)
          requireEvidence(sameDirectoryIdentity(directoryIdentity(mediaDirectory), lockedMedia))
        }
        const unlockRoot = mediaDirectory !== undefined ? tryRecoveryLock(path.join(mediaDirectory, '.canvas.lock')) : undefined
        if (unlockRoot === null) throw new RecoveryBusy()
        try {
          const unlock = tryRecoveryLock(path.join(inbox, '.inbox.lock'))
          if (!unlock) throw new RecoveryBusy()
          try {
            activeLockedUserData = lockedUserData
            activeLockedInbox = lockedInbox
            assertCurrent()
            assertLockedMedia()
            const result = await operation()
            assertCurrent()
            assertLockedMedia()
            return result
          } finally {
            activeLockedUserData = null
            activeLockedInbox = null
            unlock()
          }
        } finally { unlockRoot?.() }
      })
      tail = work.then(() => undefined, () => undefined)
      return work
    }
    return {
      owner, userData, oldRoot, inbox, revision: identity.sessionRevision, assertCurrent, isClassic, locked,
      media: { ...options.media, assertCurrent },
    }
  }
  function currentUserId(): number | null {
    try { return Number(capture().owner.userId) } catch { return null }
  }
  return { capture, currentUserId }
}

export async function readRecoveryState(session: RecoverySession): Promise<{ state: RecoveryState; raw: Buffer }> {
  session.assertCurrent()
  const raw = await readRecoveryFile(path.join(session.inbox, 'state.json'), 65536)
  session.assertCurrent()
  requireEvidence(raw)
  return { state: parseRecoveryState(raw, session.owner), raw }
}

export async function readCurrentRecord(session: RecoverySession, deliveryId: string) {
  session.assertCurrent()
  const file = recoveryRecordPath(session.inbox, deliveryId)
  const raw = await readRecoveryFile(file, 65536)
  session.assertCurrent()
  requireEvidence(raw)
  return { file, raw, record: parseRecoveryRecord(raw, session.owner, deliveryId) }
}

export async function updateRecoveryRecord(
  session: RecoverySession, before: RecoveryRecord, next: RecoveryRecord,
): Promise<RecoveryRecord> {
  const { file, raw, record } = await readCurrentRecord(session, before.deliveryId)
  requireEvidence(record.revision === before.revision && JSON.stringify(record) === JSON.stringify(before))
  const value = parseRecoveryRecord(Buffer.from(JSON.stringify({
    ...next, revision: record.revision + 1, updatedAt: new Date().toISOString(),
  })), session.owner, record.deliveryId)
  await writeRecoveryJson(file, raw, value, session.assertCurrent)
  session.assertCurrent()
  return value
}

// If the upgrade stopped half way through inventory, record uncertain tasks
// without inferring a second delivery from a leftover task. The old finished
// table may have evicted the proof, or the app may have died before writing it.
export async function registerRecoverySources(
  session: RecoverySession, sources: RecoverySources, index: RecoveryIndex,
  inspectLegacy: InspectLegacy, policy?: RecoveryTakeoverPolicy,
  verifyOnly?: RecoveryRecord,
): Promise<number> {
  requireEvidence(!index.hasUncommittedRecords)
  const { inbox, owner, assertCurrent } = session
  let added = 0
  const images = await listRecoveryImages(session.oldRoot, Number(owner.userId), assertCurrent)
  const byImage = new Set(index.byImage.keys())
  const byTask = new Set(index.byTask.keys())
  const byRequest = new Set([...index.byId.values()].map((r) => JSON.stringify([r.source, r.projectId, r.requestId])))
  async function add(
    fields: Pick<RecoveryRecord, 'source' | 'taskId' | 'requestId' | 'projectId' | 'imageSha256' | 'reason'>,
    asset: RecoveryLegacyAsset | null = null,
  ) {
    assertCurrent()
    // During reconciliation replay the original inventory without writing.
    // Only the generated id and time come from the interrupted receipt.
    const deliveryId = verifyOnly?.deliveryId ?? randomUUID()
    const data = parseRecoveryRecord(Buffer.from(JSON.stringify({
      ...owner, version: 1, revision: 1, updatedAt: verifyOnly?.updatedAt ?? new Date().toISOString(), deliveryId,
      ...fields, phase: asset ? 'delivered' : 'pending', attempt: null, asset,
    })), owner, deliveryId)
    if (verifyOnly) {
      if (JSON.stringify(data) === JSON.stringify(verifyOnly)) {
        if (data.imageSha256) {
          const original = images.find(name => name.startsWith(data.imageSha256!))
          requireEvidence(original)
          await readRecoveryImage(session.oldRoot, Number(owner.userId), original)
          assertCurrent()
        }
        added++
      }
      return
    }
    const file = recoveryRecordPath(inbox, deliveryId)
    ensureRecoveryDirectory(path.dirname(file))
    await writeRecoveryJson(file, null, data, assertCurrent)
    assertCurrent()
    added++
  }
  for (const name of images) {
    const imageSha256 = name.slice(0, 64)
    if (byImage.has(imageSha256)) continue
    await add({ source: 'stashed-image', taskId: null, requestId: null, projectId: null, imageSha256, reason: null })
    byImage.add(imageSha256)
  }
  for (const source of ['canvas-video', 'chat-video'] as const) {
    const { tasks, finished, unconfirmed } = sources[source]
    const other = sources[source === 'canvas-video' ? 'chat-video' : 'canvas-video']
    for (const task of [...tasks, ...finished]) {
      if (byTask.has(task.taskId)) continue
      const projectId = 'projectId' in task ? task.projectId ?? null : null
      const key = JSON.stringify([source, projectId, task.requestId])
      // After going back to a version that ignores the inbox, a shot can be
      // submitted again under its old id. That order was paid for as well: keep
      // it for review by task id instead of refusing the whole account.
      const reused = byRequest.has(key)
      requireEvidence(!reused || policy)
      const done = finished.filter((row) => row.taskId === task.taskId)
      const conflict = reused || [...other.tasks, ...other.finished].some((row) => row.taskId === task.taskId)
        || [...tasks, ...finished].some((row) => (row.requestId === task.requestId) !== (row.taskId === task.taskId))
        || unconfirmed.some((row) => row.requestId === task.requestId)
        || tasks.filter((row) => row.taskId === task.taskId).length > 1 || done.length > 1
      let asset: RecoveryLegacyAsset | null = null
      if (!conflict && done.length === 1 && (source === 'chat-video' ? projectId === null : !!projectId)) {
        try { asset = await inspectLegacy(session, source, projectId, done[0].assetId) }
        catch { assertCurrent() } // No proof of ownership or bytes. Keep a review record instead.
      }
      let reason: RecoveryRecord['reason'] = asset ? null : conflict ? 'conflict' : 'unavailable'
      if (reason === 'unavailable' && policy && !done.length && 'createdAt' in task) {
        const suspected = await policy.mayAlreadyBeStored(session, source, task, sources)
        assertCurrent()
        if (!suspected) reason = null
      }
      await add({
        source, taskId: task.taskId, requestId: reused ? null : task.requestId, imageSha256: null, projectId, reason,
      }, asset)
      byTask.add(task.taskId)
      byRequest.add(key)
    }
    for (const { requestId } of unconfirmed) {
      const key = JSON.stringify([source, null, requestId])
      if (byRequest.has(key)) continue
      await add({ source, taskId: null, requestId, projectId: null, imageSha256: null, reason: 'unconfirmed' })
      byRequest.add(key)
    }
  }
  return added
}

// A classic version that ignores the inbox may have collected a clip after we
// registered it as waiting. Its finished row and file are proof enough: point
// the receipt at that file instead of downloading the same clip again.
async function adoptClassicClips(
  session: RecoverySession, sources: RecoverySources, index: RecoveryIndex, inspectLegacy: InspectLegacy,
): Promise<number> {
  let adopted = 0
  for (const source of ['canvas-video', 'chat-video'] as const) {
    for (const done of sources[source].finished) {
      const record = index.byTask.get(done.taskId)
      if (!record || record.source !== source || record.phase !== 'pending'
        || (record.reason !== null && record.reason !== 'unavailable') || record.requestId !== done.requestId
        || (source === 'canvas-video') !== (record.projectId !== null)
        || [sources['canvas-video'], sources['chat-video']].some(({ tasks }) => tasks.some((task) => task.taskId === done.taskId))
        || sources[source === 'canvas-video' ? 'chat-video' : 'canvas-video'].finished.some((row) => row.taskId === done.taskId)) continue
      let release: (() => void) | null = null
      if (record.attempt) {
        const attempts = path.join(session.inbox, 'attempts')
        ensureRecoveryDirectory(attempts)
        release = tryRecoveryLock(path.join(attempts, record.attempt.attemptId + '.lock'))
        if (!release) continue // Another window is still downloading it.
      }
      try {
        let asset: RecoveryLegacyAsset
        try { asset = await inspectLegacy(session, source, record.projectId, done.assetId) }
        catch {
          session.assertCurrent()
          continue
        }
        await updateRecoveryRecord(session, record, { ...record, phase: 'delivered', reason: null, attempt: null, asset })
        adopted++
      } finally { release?.() }
    }
  }
  return adopted
}

async function finishInventory(
  session: RecoverySession, state: RecoveryState, raw: Buffer, sources: RecoverySources, index: RecoveryIndex,
  inspectLegacy: InspectLegacy, policy?: RecoveryTakeoverPolicy,
): Promise<RecoveryIndex> {
  await registerRecoverySources(session, sources, index, inspectLegacy, policy)
  const { inbox, owner, assertCurrent } = session
  const completed = await readRecoveryIndex(inbox, owner, assertCurrent)
  const active = parseRecoveryState(Buffer.from(JSON.stringify({
    ...state, phase: 'active', revision: state.revision + 1, updatedAt: new Date().toISOString(),
  })), owner)
  await writeRecoveryJson(path.join(inbox, 'state.json'), raw, active, assertCurrent)
  return completed
}

export async function recoverySnapshot(
  session: RecoverySession, inspectLegacy: InspectLegacy, policy?: RecoveryTakeoverPolicy,
): Promise<RecoverySnapshot | null> {
  if (session.isClassic()) return null
  return session.locked(async () => {
    const { state, raw } = await readRecoveryState(session)
    const { owner, inbox, assertCurrent } = session
    assertRecoveryPath(path.join(inbox, 'records'))
    const index = await readRecoveryIndex(inbox, owner, assertCurrent, policy ? async (known, candidate) => {
      const proof = await readRecoverySources(session.oldRoot, Number(owner.userId), assertCurrent)
      assertCurrent()
      requireEvidence(!Object.values(proof).some(source => source.damaged))
      return await registerRecoverySources(session, proof, known, inspectLegacy, policy, candidate) === 1
    } : undefined)
    assertCurrent()
    const sources = await readRecoverySources(session.oldRoot, Number(owner.userId), assertCurrent)
    assertCurrent()
    // Only the version that takes over can come back later for a table that is readable again.
    requireEvidence(policy || !Object.values(sources).some((source) => source.damaged))
    if (state.phase !== 'active') {
      return { sources, index: await finishInventory(session, state, raw, sources, index, inspectLegacy, policy) }
    }
    // Only an older version still writes these tables after takeover. A receipt
    // that may be missing blocks new rows, but never the ones already readable.
    if (!policy || index.hasUncommittedRecords) return { sources, index }
    const changed = await adoptClassicClips(session, sources, index, inspectLegacy)
      + await registerRecoverySources(session, sources, index, inspectLegacy, policy)
    return { sources, index: changed ? await readRecoveryIndex(inbox, owner, assertCurrent) : index }
  })
}
