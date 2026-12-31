import { createHash } from 'node:crypto'
import path from 'node:path'
import { MAX_CHAT_HISTORY_CONVERSATIONS } from '../../ai-chat-history-store'
import { onAppSettingsWritten, readTransferIndex } from '../../app-settings'
import { readBoundedFile, readBoundedFileDigest } from '../../bounded-file'
import { MAX_DATA_TRANSFER_BYTES } from '../../data-transfer'
import { isRecord } from '../../input-guards'
import {
  createUnchangedFileCheck, ensureSafeDataDirectory, localPathPresentSync, removeSafeDataFile, removeSafeDataFileSync,
  writeAtomicSafeUtf8File,
} from '../../safe-local-data'
import type { UiAccountLease } from '../../ui-bridge/core/common'
import { parseTransferText, TransferTextError, type TransferText } from './device-transfer-text'

function digest(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex')
}

export function transferOwner(lease: UiAccountLease): string {
  return digest(`${lease.siteId}:${lease.userId}`)
}

export function indexTexts(texts: readonly TransferText[]): Map<string, TransferText> {
  const result = new Map<string, TransferText>()
  for (const text of texts) result.set(digest(JSON.stringify(text)), text)
  if (result.size > MAX_CHAT_HISTORY_CONVERSATIONS) throw new TransferTextError('many')
  return result
}

function archivePath(root: string, owner: string, archive: string) {
  return path.join(root, 'transferred-chats', owner, archive + '.json')
}

/** Uncommitted copies, including those left by a power cut, are never discovered by scanning a directory. */
export async function readTransferredTexts(root: string, owner: string) {
  const archive = readTransferIndex(path.join(root, 'settings.json')).archives[owner]
  if (!archive) return { archive, texts: new Map<string, TransferText>() }
  const bytes = await readBoundedFile(archivePath(root, owner, archive), MAX_DATA_TRANSFER_BYTES, '已导入的对话')
  if (digest(bytes) !== archive) throw new TransferTextError('unreadable')
  const data: unknown = JSON.parse(bytes.toString('utf8'))
  if (!isRecord(data) || data.owner !== owner || data.version !== 1 || !Array.isArray(data.conversations)
    || data.conversations.length > MAX_CHAT_HISTORY_CONVERSATIONS) throw new TransferTextError('unreadable')
  return { archive, texts: indexTexts(data.conversations.map(parseTransferText)) }
}

// Imports only append. Derive the names of strict prefixes of the *published*
// history in one pass. A directory scan could mistake a pending import or an
// unrelated history left by a settings rollback for a disposable generation.
async function olderArchives(root: string, owner: string, texts: ReadonlyMap<string, TransferText>, check: () => void) {
  const copies: Array<{ archive: string; file: string; unchanged: () => boolean }> = []
  const prefix = createHash('sha256').update(`{"version":1,"owner":${JSON.stringify(owner)},"conversations":[`)
  for (const [index, text] of [...texts.values()].slice(0, -1).entries()) {
    if (index > 0) prefix.update(',')
    prefix.update(JSON.stringify(text))
    const archive = prefix.copy().update(']}').digest('hex')
    const file = archivePath(root, owner, archive)
    // Most prefixes never existed or were already retired. Avoid a full
    // ancestor walk on Windows for each missing file; still verify every hit.
    if (!localPathPresentSync(file)) continue
    const unchanged = createUnchangedFileCheck(file, '旧对话存档')
    try {
      if (!unchanged()) continue
      const { sha256 } = await readBoundedFileDigest(file, MAX_DATA_TRANSFER_BYTES, '旧对话存档')
      if (sha256 === archive) copies.push({ archive, file, unchanged })
    } catch {
      // Leave inaccessible, linked or changed files alone.
    }
    check()
  }
  return copies
}

/** Prepare a new generation without touching either the live archive or the settings backup. */
export async function stageTransferredTexts(
  root: string, owner: string, incoming: readonly TransferText[], check: () => void,
) {
  const { archive: previous, texts } = await readTransferredTexts(root, owner)
  check()
  const merged = indexTexts([...texts.values(), ...incoming])
  const added = merged.size - texts.size
  if (!added) return { previous, archive: previous, added, verify: check, discard: undefined }
  const content = JSON.stringify({ version: 1, owner, conversations: [...merged.values()] })
  if (Buffer.byteLength(content) > MAX_DATA_TRANSFER_BYTES) throw new TransferTextError('large')
  const archive = digest(content)
  const file = archivePath(root, owner, archive)
  const older = await olderArchives(root, owner, texts, check)
  const settings = path.join(root, 'settings.json')
  ensureSafeDataDirectory(path.dirname(file), '已导入的对话目录')
  await writeAtomicSafeUtf8File(file, content, '已导入的对话', { beforeReplace: check })
  const unchanged = createUnchangedFileCheck(file, '已导入的对话')
  if (!unchanged() || digest(await readBoundedFile(file, MAX_DATA_TRANSFER_BYTES, '已导入的对话')) !== archive) throw new TransferTextError('unreadable')
  let unsubscribe: (() => void) | undefined
  function verify() {
    check()
    if (!unchanged()) throw new TransferTextError('unreadable')
    // verify runs inside the settings write queue, possibly again on a rename
    // retry. Only the successful replacement notifies, before the queue advances.
    if (older.length && !unsubscribe) unsubscribe = onAppSettingsWritten(settings, prune)
  }
  function prune() {
    unsubscribe?.()
    if (readTransferIndex(settings).archives[owner] !== archive || !unchanged()) return
    const backup = readTransferIndex(settings + '.bak').archives[owner]
    for (const copy of older) {
      if (copy.archive === archive || copy.archive === backup) continue
      try {
        if (copy.unchanged()) removeSafeDataFileSync(copy.file, '旧对话存档')
      } catch {
        // A busy file can be retried on the next import. This one is committed.
      }
    }
  }
  async function discard() {
    unsubscribe?.()
    // A late error may follow a successful rename. Never discard a published
    // archive, a backup's archive, or somebody else's replacement.
    if (readTransferIndex(settings).archives[owner] === archive
      || readTransferIndex(settings + '.bak').archives[owner] === archive || !unchanged()) return
    await removeSafeDataFile(file, '本次未完成的导入')
  }
  return { previous, archive, added, verify, discard }
}
