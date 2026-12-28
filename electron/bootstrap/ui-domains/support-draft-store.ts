import path from 'node:path'
import type { SafeStorageLike } from '../../account-session-store'
import { isRecord } from '../../input-guards'
import { ensureSafeDataDirectory, localPathPresentSync, readSafeUtf8File, removeSafeDataFile, writeAtomicSafeUtf8File } from '../../safe-local-data'
import { isSafeStorageUsable } from '../../safe-storage-backend'
import type { DiagnosticsSupportDraft } from '../../ui-bridge/core/diagnostics-contract'
import { parseSupportDraft } from '../../ui-bridge/domains/diagnostics'
import type { UiAccountTicket } from './types'

const label = '客服草稿'
const maximumBytes = 512 * 1024

interface PendingSave {
  readonly ticket: UiAccountTicket
  draft: DiagnosticsSupportDraft
  readonly done: Promise<void>
}

function assertCurrent(ticket: UiAccountTicket) {
  if (!ticket.isCurrent()) throw new Error('账号已变化')
}

/** 截图和诊断报告都不在草稿里。描述本身也可能含有个人信息，只用系统加密保存。 */
export function createSupportDraftStore(userDataDirectory: string, storage: SafeStorageLike) {
  let tail = Promise.resolve()
  let pending: PendingSave | null = null

  function queued<T>(work: () => Promise<T>): Promise<T> {
    const result = tail.then(work)
    tail = result.then(() => undefined, () => undefined)
    return result
  }

  function fileFor(ticket: UiAccountTicket) {
    assertCurrent(ticket)
    const { siteId, userId } = ticket.lease
    if ((siteId !== 'xm' && siteId !== 'api') || !Number.isSafeInteger(userId) || userId <= 0) throw new Error('账号无效')
    return path.join(userDataDirectory, 'support-drafts', `${siteId}-${userId}.dat`)
  }

  async function read(ticket: UiAccountTicket): Promise<DiagnosticsSupportDraft | null> {
    const file = fileFor(ticket)
    const content = await readSafeUtf8File(file, label, maximumBytes)
    assertCurrent(ticket)
    if (content === null && !localPathPresentSync(file)) return null
    if (!content || !isSafeStorageUsable(storage)) throw new Error('无法读取客服草稿')
    const record: unknown = JSON.parse(storage.decryptString(Buffer.from(content, 'base64')))
    const { siteId, userId } = ticket.lease
    if (!isRecord(record) || record.version !== 1 || record.siteId !== siteId || record.userId !== userId) throw new Error('无法识别客服草稿')
    return parseSupportDraft(record.draft)
  }

  async function write(ticket: UiAccountTicket, input: DiagnosticsSupportDraft) {
    const file = fileFor(ticket)
    const draft = parseSupportDraft(input)
    // 读不懂的旧稿、别人的存档和新版格式都不能被新输入覆盖，清空也一样。
    const previous = await read(ticket)
    assertCurrent(ticket)
    if (!draft.text) {
      if (previous) await removeSafeDataFile(file, label)
      return
    }
    if (!isSafeStorageUsable(storage)) throw new Error('无法安全保存客服草稿')
    const { siteId, userId } = ticket.lease
    const content = storage.encryptString(JSON.stringify({ version: 1, siteId, userId, draft })).toString('base64')
    if (content.length > maximumBytes) throw new Error('客服草稿太长')
    ensureSafeDataDirectory(path.dirname(file), label)
    await writeAtomicSafeUtf8File(file, content, label, { beforeReplace: () => assertCurrent(ticket) })
  }

  // 输入比写盘快时只排最后一份。读操作和账号变更隔开两批，已经动笔的那次不能再改。
  function save(ticket: UiAccountTicket, draft: DiagnosticsSupportDraft) {
    if (pending && pending.ticket.isCurrent() && ticket.isCurrent()
      && pending.ticket.lease.siteId === ticket.lease.siteId && pending.ticket.lease.userId === ticket.lease.userId) {
      pending.draft = draft
      return pending.done
    }
    const batch: PendingSave = {
      ticket,
      draft,
      done: queued(() => {
        if (pending === batch) pending = null
        return write(ticket, batch.draft)
      }),
    }
    pending = batch
    return batch.done
  }

  return {
    read(ticket: UiAccountTicket) {
      pending = null
      return queued(() => read(ticket))
    },
    save,
    flush: () => tail,
  }
}
