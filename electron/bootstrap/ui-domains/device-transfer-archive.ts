import { createHash } from 'node:crypto'
import path from 'node:path'
import { MAX_CHAT_HISTORY_CONVERSATIONS } from '../../ai-chat-history-store'
import { readTransferIndex } from '../../app-settings'
import { readBoundedFile } from '../../bounded-file'
import { MAX_DATA_TRANSFER_BYTES } from '../../data-transfer'
import { isRecord } from '../../input-guards'
import { createUnchangedFileCheck, ensureSafeDataDirectory, removeSafeDataFile, writeAtomicSafeUtf8File } from '../../safe-local-data'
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
  ensureSafeDataDirectory(path.dirname(file), '已导入的对话目录')
  await writeAtomicSafeUtf8File(file, content, '已导入的对话', { beforeReplace: check })
  const unchanged = createUnchangedFileCheck(file, '已导入的对话')
  if (!unchanged() || digest(await readBoundedFile(file, MAX_DATA_TRANSFER_BYTES, '已导入的对话')) !== archive) throw new TransferTextError('unreadable')
  function verify() {
    check()
    if (!unchanged()) throw new TransferTextError('unreadable')
  }
  async function discard() {
    // A late error may follow a successful rename. Never discard a published
    // archive, a backup's archive, or somebody else's replacement.
    const settings = path.join(root, 'settings.json')
    if (readTransferIndex(settings).archives[owner] === archive
      || readTransferIndex(settings + '.bak').archives[owner] === archive || !unchanged()) return
    await removeSafeDataFile(file, '本次未完成的导入')
  }
  return { previous, archive, added, verify, discard }
}
