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
import { tryRecoveryLock } from './recovery-lock'
import { readRecoveryIndex, recoveryRecordPath, type RecoveryIndex } from './recovery-record-index'
import { listRecoveryImages, readRecoverySources, type RecoverySources } from './recovery-sources'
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
type InspectLegacy = (
  session: RecoverySession, source: VideoSource, projectId: string | null, assetId: string,
) => Promise<RecoveryLegacyAsset>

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

// Before login probe only the realm. Once authenticated, check one owner in it.
export function probeRecoveryOwnership(userData: string, suffix: string): 'inbox' | 'media' | 'classic' {
  const root = ownershipProbeRoot(userData)
  if (recoveryDirectoryExists(path.join(root, 'recovery-inbox', suffix))) return 'inbox'
  if (recoveryDirectoryExists(path.join(root, 'media-roots', suffix))) return 'media'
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
    const { userData } = options
    const oldRoot = resolveRealmDataRoots(userData, realmId).rootDirectory
    const suffix = path.join('v1', realmId, 'user-' + owner.userId)
    const inbox = path.join(userData, 'recovery-inbox', suffix)
    function assertCurrent(): void {
      options.assertReady()
      options.identities.assertCurrent(identity)
    }
    function isClassic(): boolean {
      assertCurrent()
      // An incomplete takeover, or a missing inbox next to an existing account
      // root, is never evidence that a paid request was not submitted.
      const marker = probeRecoveryOwnership(userData, suffix)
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
        requireEvidence(recoveryDirectoryExists(inbox))
        const unlockRoot = mediaDirectory ? tryRecoveryLock(path.join(mediaDirectory, '.canvas.lock')) : undefined
        if (unlockRoot === null) throw new RecoveryBusy()
        try {
          const unlock = tryRecoveryLock(path.join(inbox, '.inbox.lock'))
          if (!unlock) throw new RecoveryBusy()
          try {
            const result = await operation()
            assertCurrent()
            return result
          } finally { unlock() }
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
async function finishInventory(
  session: RecoverySession, state: RecoveryState, raw: Buffer, sources: RecoverySources, index: RecoveryIndex,
  inspectLegacy: InspectLegacy,
): Promise<RecoveryIndex> {
  requireEvidence(!index.hasUncommittedRecords)
  const { inbox, owner, assertCurrent } = session
  const images = await listRecoveryImages(session.oldRoot, Number(owner.userId), assertCurrent)
  const byImage = new Set(index.byImage.keys())
  const byTask = new Set(index.byTask.keys())
  const byRequest = new Set([...index.byId.values()].map((r) => JSON.stringify([r.source, r.projectId, r.requestId])))
  async function add(
    fields: Pick<RecoveryRecord, 'source' | 'taskId' | 'requestId' | 'projectId' | 'imageSha256' | 'reason'>,
    asset: RecoveryLegacyAsset | null = null,
  ) {
    assertCurrent()
    const deliveryId = randomUUID()
    const data = parseRecoveryRecord(Buffer.from(JSON.stringify({
      ...owner, version: 1, revision: 1, updatedAt: new Date().toISOString(), deliveryId,
      ...fields, phase: asset ? 'delivered' : 'pending', attempt: null, asset,
    })), owner, deliveryId)
    const file = recoveryRecordPath(inbox, deliveryId)
    ensureRecoveryDirectory(path.dirname(file))
    await writeRecoveryJson(file, null, data, assertCurrent)
    assertCurrent()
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
      requireEvidence(!byRequest.has(key))
      const done = finished.filter((row) => row.taskId === task.taskId)
      const conflict = [...other.tasks, ...other.finished].some((row) => row.taskId === task.taskId)
        || [...tasks, ...finished].some((row) => (row.requestId === task.requestId) !== (row.taskId === task.taskId))
        || unconfirmed.some((row) => row.requestId === task.requestId)
        || tasks.filter((row) => row.taskId === task.taskId).length > 1 || done.length > 1
      let asset: RecoveryLegacyAsset | null = null
      if (!conflict && done.length === 1 && (source === 'chat-video' ? projectId === null : !!projectId)) {
        try { asset = await inspectLegacy(session, source, projectId, done[0].assetId) }
        catch { assertCurrent() } // No proof of ownership or bytes. Keep a review record instead.
      }
      await add({
        source, taskId: task.taskId, requestId: task.requestId, imageSha256: null,
        projectId, reason: asset ? null : conflict ? 'conflict' : 'unavailable',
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
  const completed = await readRecoveryIndex(inbox, owner, assertCurrent)
  const active = parseRecoveryState(Buffer.from(JSON.stringify({
    ...state, phase: 'active', revision: state.revision + 1, updatedAt: new Date().toISOString(),
  })), owner)
  await writeRecoveryJson(path.join(inbox, 'state.json'), raw, active, assertCurrent)
  return completed
}

export async function recoverySnapshot(session: RecoverySession, inspectLegacy: InspectLegacy): Promise<RecoverySnapshot | null> {
  if (session.isClassic()) return null
  return session.locked(async () => {
    const { state, raw } = await readRecoveryState(session)
    const { owner, inbox, assertCurrent } = session
    assertRecoveryPath(path.join(inbox, 'records'))
    const index = await readRecoveryIndex(inbox, owner, assertCurrent)
    assertCurrent()
    const sources = await readRecoverySources(session.oldRoot, Number(owner.userId), assertCurrent)
    assertCurrent()
    return {
      sources,
      index: state.phase === 'active' ? index : await finishInventory(session, state, raw, sources, index, inspectLegacy),
    }
  })
}
