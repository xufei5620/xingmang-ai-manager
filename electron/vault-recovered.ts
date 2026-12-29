import { createHash } from 'node:crypto'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { MAXIMUM_INDEXED_ASSETS } from './ai-asset-index'
import { inspectAiImage } from './ai-asset-store'
import { inspectMp4Video } from './ai-video-asset-store'
import { readBoundedFile } from './bounded-file'
import { readCurrentRecord, readRecoveryState, requireEvidence, type RecoverySession } from './recovery-account'
import { recoveryRoot } from './recovery-delivery'
import { isRecoveryUuid, type RecoveryRecord } from './recovery-inbox-v1'
import {
  assertRecoveryRoot, guardRecoveryFile, RecoveryDiskOfflineError, RecoveryFileMissingError, resolveRecoveryAsset, type RecoveryRoot,
} from './recovery-media-root'
import { scanRecoveryDirectory } from './recovery-record-index'
import type { VaultAsset } from './vault-assets'
import type { VaultContext, VaultEntry } from './vault-context'

type Delivered = Extract<RecoveryRecord, { phase: 'delivered' }>

export interface RecoveredWork extends VaultEntry {
  readRecovered(guard: VaultContext): Promise<VaultAsset>
}

export function recoveredFailureState(error: unknown): 'offline' | 'missing' | 'damaged' {
  return error instanceof RecoveryDiskOfflineError ? 'offline' : error instanceof RecoveryFileMissingError ? 'missing' : 'damaged'
}

// The receipt and the current media index must still agree when opening a
// selection. Verify the bytes used by the view and Save As, not an earlier
// read of the same name. A large clip is read only when it is selected.
async function openRecovered(
  guard: VaultContext, session: RecoverySession, root: RecoveryRoot, record: Delivered,
): Promise<VaultAsset> {
  const { asset, deliveryId } = record
  requireEvidence(asset.origin === 'media')
  function check() {
    guard.assertCurrent()
    session.assertCurrent()
  }
  check()
  const file = await resolveRecoveryAsset(root, deliveryId, asset)
  check()
  const same = guardRecoveryFile(file)
  const bytes = await readBoundedFile(file, asset.bytes, '找回的作品', { originalPath: true, assertCurrent: check })
  check()
  requireEvidence(bytes.length === asset.bytes && createHash('sha256').update(bytes).digest('hex') === asset.sha256)
  const kind = record.source === 'stashed-image' ? 'image' : 'video'
  const { extension } = kind === 'image' ? inspectAiImage(bytes) : inspectMp4Video(bytes)
  requireEvidence(asset.relativePath.endsWith('.' + extension))
  await assertRecoveryRoot(root)
  requireEvidence((await readRecoveryState(session)).state.phase === 'active')
  requireEvidence(isDeepStrictEqual((await readCurrentRecord(session, deliveryId)).record, record))
  requireEvidence(await resolveRecoveryAsset(root, deliveryId, asset) === file)
  check()
  same()
  return { id: deliveryId, kind, extension, bytes }
}

/** 只读正式回执。不能用接管时的 snapshot，它会补登记旧任务、续写中断的回执。 */
export async function inspectRecoveredWorks(
  context: VaultContext, capture: () => RecoverySession,
): Promise<readonly (VaultEntry | RecoveredWork)[]> {
  context.assertCurrent()
  const works: (VaultEntry | RecoveredWork)[] = []
  const { identity } = context
  try {
    const session = capture()
    if (session.owner.siteId !== identity.siteId || session.owner.userId !== identity.userId
      || path.relative(session.userData, context.userData) !== '' || session.isClassic()) return []
    function check() {
      context.assertCurrent()
      session.assertCurrent()
    }
    if ((await readRecoveryState(session)).state.phase !== 'active') return []
    let folder: Promise<RecoveryRoot> | undefined
    const records = path.join(session.inbox, 'records')
    await scanRecoveryDirectory(records, check, async (shard) => {
      if (!shard.isDirectory() || !/^[a-f0-9]{2}$/.test(shard.name)) return
      await scanRecoveryDirectory(path.join(records, shard.name), check, async (entry) => {
        if (works.length >= MAXIMUM_INDEXED_ASSETS || !entry.isFile() || !entry.name.endsWith('.json')) return
        const id = entry.name.slice(0, -5)
        if (!isRecoveryUuid(id) || !id.startsWith(shard.name)) return
        let work: VaultEntry = { kind: 'image', id, title: '找回的作品', state: 'damaged', preview: '' }
        try {
          const { record } = await readCurrentRecord(session, id)
          if (record.phase !== 'delivered' || record.reason || record.asset.origin !== 'media') return
          const kind = record.source === 'stashed-image' ? 'image' : 'video'
          const title = (kind === 'image' ? '找回的图片' : '找回的视频') + ' · ' + record.updatedAt.slice(0, 10)
          const format = path.extname(record.asset.relativePath).slice(1).toUpperCase()
          const preview = format + ' · ' + Math.ceil(record.asset.bytes / 1024) + ' KB'
          work = { kind, id, title, state: 'damaged', recordedAt: Date.parse(record.updatedAt), preview }
          const root = await (folder ??= recoveryRoot(session))
          await resolveRecoveryAsset(root, id, record.asset)
          check()
          works.push({ ...work, state: 'ready', readRecovered: (guard) => openRecovered(guard, session, root, record) })
        } catch (error) {
          check()
          // The receipt is still here, so say which work it is and what is known about its file.
          works.push({ ...work, state: recoveredFailureState(error) })
        }
      })
    })
    // A folder that could not be opened has already marked its works above.
    const root = await folder?.catch(() => undefined)
    if (root) await assertRecoveryRoot(root)
    check()
  } catch {
    context.assertCurrent()
    // 一个不可用的素材盘不应挡住旧聊天和文档里的原作品。
    return [{ kind: 'image', id: 'recovery', state: 'damaged', title: '找回的作品', preview: '无法读取找回记录' }]
  }
  return works.sort((a, b) => (b.recordedAt ?? 0) - (a.recordedAt ?? 0))
}
