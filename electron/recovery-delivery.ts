import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { inspectAiImage } from './ai-asset-store'
import { DEFAULT_MAXIMUM_VIDEO_BYTES, inspectMp4Video } from './ai-video-asset-store'
import { readDirectoryEntries } from './bounded-directory'
import {
  readCurrentRecord, readRecoveryState, RecoveryBusy, requireEvidence, updateRecoveryRecord,
  type RecoverySession,
} from './recovery-account'
import {
  createRecoveryPart, discardRecoveryPart, ensureRecoveryDirectory, hashRecoveryFile, publishRecoveryFile, readRecoveryFile,
  recoveryDirectoryExists, resumeGenerationPublication, resumePreparedPublication, streamRecoveryVideoPart,
} from './recovery-files'
import type { RecoveryAsset, RecoveryMediaAsset, RecoveryRecord } from './recovery-inbox-v1'
import { tryRecoveryLock } from './recovery-lock'
import {
  assertNoRecoveryObject, assertRecoveryPublishable, assertRecoveryRoot, guardRecoveryFile, registerRecoveryAsset,
  objectIndex, resolveRecoveryAsset, resolveRecoveryRoot, type RecoveryRoot,
} from './recovery-media-root'

type Prepared = Extract<RecoveryRecord, { phase: 'prepared' }>
type Delivered = Extract<RecoveryRecord, { phase: 'delivered' }>
type RecoverySourceReader =
  | { image(): Promise<Buffer> }
  | { video(writeChunk: (chunk: Buffer) => Promise<void>): Promise<Buffer> }

export async function verifyVideo(file: string, asset: RecoveryAsset): Promise<void> {
  const value = await hashRecoveryFile(file, DEFAULT_MAXIMUM_VIDEO_BYTES)
  requireEvidence(value && value.bytes === asset.bytes && value.sha256 === asset.sha256)
  inspectMp4Video(value.prefix)
}

async function verifyFile(file: string, record: Prepared | Delivered): Promise<void> {
  if (record.source !== 'stashed-image') return verifyVideo(file, record.asset)
  const bytes = await readRecoveryFile(file, 64 * 1024 * 1024)
  requireEvidence(bytes && bytes.length === record.asset.bytes && record.asset.origin === 'media')
  requireEvidence(createHash('sha256').update(bytes).digest('hex') === record.asset.sha256)
  requireEvidence(record.asset.relativePath.endsWith('.' + inspectAiImage(bytes).extension))
}

async function confirmRecord(session: RecoverySession, expected: RecoveryRecord) {
  const { state } = await readRecoveryState(session)
  requireEvidence(state.phase === 'active')
  const { record } = await readCurrentRecord(session, expected.deliveryId)
  requireEvidence(record.revision === expected.revision && JSON.stringify(record) === JSON.stringify(expected))
}

function attemptLock(session: RecoverySession, id: string): () => void {
  const dir = path.join(session.inbox, 'attempts')
  ensureRecoveryDirectory(dir)
  const release = tryRecoveryLock(path.join(dir, id + '.lock'))
  if (!release) throw new RecoveryBusy()
  return release
}

export async function locateDelivered(session: RecoverySession, record: Delivered, root: RecoveryRoot): Promise<string> {
  requireEvidence(record.asset.origin === 'media' && !record.reason)
  const file = await resolveRecoveryAsset(root, record.deliveryId, record.asset)
  session.assertCurrent()
  const stillSame = guardRecoveryFile(file)
  await verifyFile(file, record)
  session.assertCurrent()
  await assertRecoveryRoot(root)
  await confirmRecord(session, record)
  requireEvidence(await resolveRecoveryAsset(root, record.deliveryId, record.asset) === file)
  session.assertCurrent()
  stillSame()
  return file
}

async function publish(session: RecoverySession, root: RecoveryRoot, prepared: Prepared): Promise<Delivered> {
  const { asset, attempt, deliveryId } = prepared
  const { assertCurrent } = session
  requireEvidence(root.rootId === attempt.rootId && root.generation === attempt.generation)
  const row = path.join(objectIndex(root.directory), deliveryId.slice(0, 2), deliveryId + '.json')
  if (recoveryDirectoryExists(path.dirname(row))) {
    await confirmRecord(session, prepared)
    await assertRecoveryRoot(root)
    resumeGenerationPublication(row, assertCurrent)
  }
  await assertRecoveryPublishable(root, deliveryId, asset)
  assertCurrent()
  const file = path.join(root.directory, asset.relativePath)
  const part = path.join(path.dirname(file), attempt.attemptId + '.part')
  // A matching final file is the durable commit point. Never reinterpret a
  // missing index entry as permission to fetch a second copy.
  const entries = await readDirectoryEntries(path.dirname(file), 2, '找回作品')
  requireEvidence(entries.length > 0 && entries.every(entry => entry.isFile()))
  assertCurrent()
  if (entries.length === 2) {
    requireEvidence(entries.some(entry => entry.name === path.basename(file))
      && entries.some(entry => entry.name === path.basename(part)))
    await confirmRecord(session, prepared)
    await assertRecoveryRoot(root)
    assertNoRecoveryObject(root, deliveryId)
    resumePreparedPublication(file, attempt.attemptId, asset.bytes, assertCurrent)
  } else if (entries[0].name !== path.basename(file)) {
    requireEvidence(entries[0].name === path.basename(part))
    assertNoRecoveryObject(root, deliveryId)
    await assertRecoveryPublishable(root, deliveryId, asset)
    await confirmRecord(session, prepared)
    const samePart = guardRecoveryFile(part)
    await verifyFile(part, prepared)
    await publishRecoveryFile(part, file, () => { assertCurrent(); samePart() })
  }
  const sameFile = guardRecoveryFile(file)
  const check = () => { assertCurrent(); sameFile() }
  await verifyFile(file, prepared)
  check()
  await confirmRecord(session, prepared)
  await registerRecoveryAsset(root, deliveryId, asset, check)
  check()
  requireEvidence(await resolveRecoveryAsset(root, deliveryId, asset) === file)
  const result = await updateRecoveryRecord({ ...session, assertCurrent: check }, prepared, {
    ...prepared, phase: 'delivered', attempt: null,
  })
  requireEvidence(result.phase === 'delivered')
  return result
}

// A pending attempt has no trusted content digest yet. An orphaned partial
// download cannot be promoted, nor can a leftover final file be claimed.
// Returns with the old attempt's lock held.
async function reclaimAttempt(
  session: RecoverySession, root: RecoveryRoot, record: RecoveryRecord,
): Promise<(() => void) | null> {
  assertNoRecoveryObject(root, record.deliveryId)
  const previous = record.attempt
  if (previous) requireEvidence(previous.rootId === root.rootId && previous.generation === root.generation)
  const release = previous && attemptLock(session, previous.attemptId)
  try {
    const dir = path.join(root.directory, 'recovered', 'v1', record.deliveryId)
    if (recoveryDirectoryExists(dir)) {
      const entries = await readDirectoryEntries(dir, 1, '找回作品')
      session.assertCurrent()
      for (const entry of entries) {
        requireEvidence(previous && entry.name === previous.attemptId + '.part' && entry.isFile())
        await assertRecoveryRoot(root)
        await confirmRecord(session, record)
        await discardRecoveryPart(path.join(dir, entry.name), previous.attemptId, session.assertCurrent)
      }
    }
    return release
  } catch (error) {
    release?.()
    throw error
  }
}

/**
 * Before the media folder changes, no receipt may still point at the old
 * generation. Finishes what already has its bytes, and takes back downloads
 * that have not. Caller holds the root and inbox locks.
 */
export async function settleRecoveryAttempts(
  session: RecoverySession, root: RecoveryRoot, records: Iterable<RecoveryRecord>,
): Promise<void> {
  for (const record of records) {
    session.assertCurrent()
    if (record.phase === 'prepared') {
      const release = attemptLock(session, record.attempt.attemptId)
      try { await publish(session, root, record) } finally { release() }
    } else if (record.phase === 'pending' && record.attempt) {
      const release = await reclaimAttempt(session, root, record)
      try {
        const next = await updateRecoveryRecord(session, record, { ...record, attempt: null })
        requireEvidence(next.attempt === null)
      } finally { release?.() }
    }
  }
}

/**
 * The disk an unfinished download was going to is gone for good. Nothing on it
 * can be finished, so the work is simply waiting again: a clip is fetched and an
 * image is read from its stash once more. Neither is ever submitted again.
 * Caller holds the inbox lock.
 */
export async function releaseLostAttempts(session: RecoverySession, records: Iterable<RecoveryRecord>): Promise<void> {
  for (const record of records) {
    session.assertCurrent()
    if (record.phase === 'delivered' || !record.attempt) continue
    const release = attemptLock(session, record.attempt.attemptId)
    try { await updateRecoveryRecord(session, record, { ...record, phase: 'pending', attempt: null, asset: null }) }
    finally { release() }
  }
}

async function startAttempt(session: RecoverySession, root: RecoveryRoot, record: RecoveryRecord) {
  requireEvidence(record.phase === 'pending' && !record.reason)
  const releaseOld = await reclaimAttempt(session, root, record)
  try {
    const dir = path.join(root.directory, 'recovered', 'v1', record.deliveryId)
    session.assertCurrent()
    ensureRecoveryDirectory(dir)
    const attempt = { attemptId: randomUUID(), rootId: root.rootId, generation: root.generation }
    const next = await updateRecoveryRecord(session, record, { ...record, attempt })
    requireEvidence(next.phase === 'pending' && next.attempt)
    const release = attemptLock(session, attempt.attemptId)
    return { next, release, dir, part: path.join(dir, attempt.attemptId + '.part') }
  } finally { releaseOld?.() }
}

// A peer inspecting this same attempt can briefly hold the account locks as
// the download finishes. Keep the attempt lock while yielding outside the
// account queue, otherwise the peer can discard our completed pending part.
async function withPublishLocks(
  session: RecoverySession, root: RecoveryRoot, commit: () => Promise<Delivered>,
): Promise<Delivered> {
  const backoff = [25, 50, 100, 200, 400, 400, 400, 400]
  for (let retry = 0; ; retry++) {
    session.assertCurrent()
    let entered = false
    try {
      return await session.locked(() => {
        entered = true
        session.assertCurrent()
        return commit()
      }, root.directory)
    } catch (error) {
      // Never replay a transaction that may already have written a file.
      const wait = backoff[retry]
      if (entered || !(error instanceof RecoveryBusy) || wait === undefined) throw error
      session.assertCurrent()
      await delay(wait)
    }
  }
}

export async function completeDelivery(
  session: RecoverySession, record: RecoveryRecord, root: RecoveryRoot, take?: RecoverySourceReader,
): Promise<Delivered> {
  requireEvidence(!record.reason)
  if (record.phase === 'delivered') {
    await locateDelivered(session, record, root)
    return record
  }
  const { assertCurrent } = session
  // locked() checks the authorization again after the callback returns. Own
  // the attempt before that check, including when the session changes there.
  let release: (() => void) | undefined
  try {
    await assertRecoveryRoot(root)
    assertCurrent()
    const preparation = await session.locked(async () => {
      await assertRecoveryRoot(root)
      await confirmRecord(session, record)
      if (record.phase === 'prepared') {
        release = attemptLock(session, record.attempt.attemptId)
        return { delivered: await publish(session, root, record) }
      }
      requireEvidence(take)
      const started = await startAttempt(session, root, record)
      release = started.release
      return started
    }, root.directory)
    if ('delivered' in preparation) return preparation.delivered
    const { next, part } = preparation
    // Deliberately do not hold either account lock while waiting for the
    // network. A second process can see the attempt, but cannot take its lock.
    requireEvidence(take)
    assertCurrent()
    requireEvidence((record.source === 'stashed-image') === ('image' in take))
    const data = 'image' in take ? await take.image() : await streamRecoveryVideoPart(part, take.video, assertCurrent)
    assertCurrent()
    const extension = Buffer.isBuffer(data) ? inspectAiImage(data).extension : inspectMp4Video(data.prefix).extension
    const asset: RecoveryMediaAsset = {
      origin: 'media', rootId: root.rootId,
      bytes: Buffer.isBuffer(data) ? data.length : data.bytes,
      sha256: Buffer.isBuffer(data) ? createHash('sha256').update(data).digest('hex') : data.sha256,
      relativePath: 'recovered/v1/' + record.deliveryId + '/asset.' + extension,
    }
    if (record.source === 'stashed-image') requireEvidence(asset.sha256 === record.imageSha256)
    await assertRecoveryRoot(root)
    return await withPublishLocks(session, root, async () => {
      await assertRecoveryRoot(root)
      await confirmRecord(session, next)
      assertNoRecoveryObject(root, record.deliveryId)
      await assertRecoveryPublishable(root, record.deliveryId, asset)
      assertCurrent()
      if (Buffer.isBuffer(data)) await createRecoveryPart(part, data, assertCurrent)
      requireEvidence(next.attempt)
      const candidate: Prepared = { ...next, phase: 'prepared', asset, attempt: next.attempt }
      await verifyFile(part, candidate)
      const prepared = await updateRecoveryRecord(session, next, candidate)
      requireEvidence(prepared.phase === 'prepared')
      return publish(session, root, prepared)
    })
  } finally { release?.() }
}

export async function recoveryRoot(session: RecoverySession): Promise<RecoveryRoot> {
  session.assertCurrent()
  const root = await resolveRecoveryRoot(session.userData, session.owner, session.media)
  session.assertCurrent()
  return root
}
