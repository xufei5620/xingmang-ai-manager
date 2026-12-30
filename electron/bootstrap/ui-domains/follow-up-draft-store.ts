import path from 'node:path'
import { safeStorage } from 'electron'
import { isRecord } from '../../input-guards'
import { ensureSafeDataDirectory, localPathPresentSync, readSafeFileBytes, removeSafeDataFile, writeAtomicSafeBinaryFile } from '../../safe-local-data'
import { isSafeStorageUsable } from '../../safe-storage-backend'
import { uiErr, uiOk, type UiResult } from '../../ui-bridge/core/common'
import type { GroupChatFollowUpDraft, GroupChatStartDraft } from '../../ui-bridge/core/group-chat-contract'
import type { TeamworkFollowUpDraft } from '../../ui-bridge/core/teamwork-contract'
import type { StoredTeamworkStart } from './teamwork-start-draft'
import type { UiAccountTicket, UiDomainEnvironment } from './types'

/** 新建那一页写了一半的（`…-start`）跟追问同一种存法，一个账号只有一份。 */
type Draft = GroupChatFollowUpDraft | TeamworkFollowUpDraft | GroupChatStartDraft | StoredTeamworkStart
type DraftDomain = 'teamwork' | 'teamwork-start' | 'group-chat' | 'group-chat-start'
type Reply<T> = UiResult<T, 'ACCOUNT_SWITCHED' | 'STORAGE_FAILED'>

export const startDraftKey = 'start'
const maximumBytes = 4 * 1024 * 1024
const maximumDrafts = 256

function keyOf(draft: Draft): string {
  if ('groupId' in draft) return draft.groupId
  return 'conversationId' in draft ? draft.conversationId : startDraftKey
}

function assertCurrent(ticket: UiAccountTicket) {
  if (!ticket.isCurrent()) throw new Error('账号已变化')
}

function ownerOf(ticket: UiAccountTicket): string {
  const { siteId, userId } = ticket.lease
  if ((siteId !== 'xm' && siteId !== 'api') || !Number.isSafeInteger(userId) || userId <= 0) throw new Error('账号无效')
  return `${siteId}-${userId}`
}

/** 跟客服草稿一样，按站点和账号加密保存。图片用群聊已有的附件编号，不另存图片或路径。 */
export function createFollowUpDraftStore<T extends Draft>(
  environment: Pick<UiDomainEnvironment, 'userDataDirectory' | 'captureAccount' | 'runtimeLog'>,
  domain: DraftDomain,
  parse: (value: unknown) => T,
) {
  const label = domain.endsWith('-start') ? '没发出去的内容' : '追问草稿'
  let tail = Promise.resolve()
  let pending: { ticket: UiAccountTicket; draft: T; done: Promise<Reply<null>> } | undefined
  // 发送已成功，即使清除旧稿时磁盘暂不可写，也不能让迟到的同一稿再次出现在输入框里。
  const accepted = new Set<string>()
  const retryCleanup = new Set<string>()

  function receipt(ticket: UiAccountTicket, id: string, requestId: string) {
    return JSON.stringify([ownerOf(ticket), id, requestId])
  }

  function fileFor(ticket: UiAccountTicket) {
    return path.join(environment.userDataDirectory, 'follow-up-drafts', domain, ownerOf(ticket) + '.dat')
  }

  async function read(ticket: UiAccountTicket): Promise<Map<string, T>> {
    const file = fileFor(ticket)
    const content = await readSafeFileBytes(file, label, maximumBytes)
    assertCurrent(ticket)
    const drafts = new Map<string, T>()
    if (!content && !localPathPresentSync(file)) return drafts
    if (!content || !isSafeStorageUsable(safeStorage)) throw new Error(`无法读取${label}`)
    const record: unknown = JSON.parse(safeStorage.decryptString(content))
    if (!isRecord(record) || record.version !== 1 || record.owner !== ownerOf(ticket) || record.domain !== domain ||
      !Array.isArray(record.drafts) || record.drafts.length > maximumDrafts) throw new Error(`无法识别${label}`)
    for (const value of record.drafts) {
      const draft = parse(value)
      const id = keyOf(draft)
      if (drafts.has(id)) throw new Error(`${label}重复`)
      drafts.set(id, draft)
    }
    return drafts
  }

  async function write(ticket: UiAccountTicket, drafts: Map<string, T>) {
    assertCurrent(ticket)
    const file = fileFor(ticket)
    if (!drafts.size) return removeSafeDataFile(file, label)
    if (drafts.size > maximumDrafts || !isSafeStorageUsable(safeStorage)) throw new Error(`无法安全保存${label}`)
    const json = JSON.stringify({ version: 1, owner: ownerOf(ticket), domain, drafts: [...drafts.values()] })
    if (Buffer.byteLength(json) > maximumBytes) throw new Error(`${label}太多`)
    const content = safeStorage.encryptString(json)
    if (content.length > maximumBytes) throw new Error(`${label}太多`)
    ensureSafeDataDirectory(path.dirname(file), label)
    await writeAtomicSafeBinaryFile(file, content, label, { beforeReplace: () => assertCurrent(ticket) })
  }

  function queued<R>(ticket: UiAccountTicket | null, work: (current: UiAccountTicket) => Promise<R>): Promise<Reply<R>> {
    pending = undefined
    const result = tail.then(async (): Promise<Reply<R>> => {
      if (ticket?.isCurrent()) {
        try {
          const data = await work(ticket)
          if (ticket.isCurrent()) return uiOk(data)
        } catch {
          if (ticket.isCurrent()) return uiErr('STORAGE_FAILED', `${label}暂时无法读写，请检查磁盘空间后重试。`)
        }
      }
      return uiErr('ACCOUNT_SWITCHED', '账号已变化，请重新打开。')
    })
    tail = result.then(() => undefined, () => undefined)
    return result
  }

  function listFollowUpDrafts() {
    return queued(environment.captureAccount(), async (ticket) => {
      const drafts = await read(ticket)
      return [...drafts.values()].filter((draft) => !accepted.has(receipt(ticket, keyOf(draft), draft.clientRequestId)))
    })
  }

  function saveFollowUpDraft(input: T): Promise<Reply<null>> {
    const ticket = environment.captureAccount()
    if (!ticket?.isCurrent()) return Promise.resolve(uiErr('ACCOUNT_SWITCHED', '账号已变化，请重新打开。'))
    // 在合并前挡掉迟到的旧稿，否则会把已排队的新输入挤掉。
    if (accepted.has(receipt(ticket, keyOf(input), input.clientRequestId))) return Promise.resolve(uiOk(null))
    // 连续输入只合并同一个框里尚未开始落盘的修改。读取、回执和切换账号会截断合并。
    if (pending && pending.ticket.isCurrent() && ownerOf(ticket) === ownerOf(pending.ticket) && keyOf(pending.draft) === keyOf(input)) {
      pending.draft = input
      return pending.done
    }
    const batch = {
      ticket,
      draft: input,
      done: queued(ticket, async (current) => {
        if (pending === batch) pending = undefined
        const draft = parse(batch.draft)
        const id = keyOf(draft)
        const drafts = await read(current)
        if (draft.text || ('attachments' in draft && draft.attachments.length)) drafts.set(id, draft)
        else if (!drafts.delete(id)) return null
        await write(current, drafts)
        return null
      }),
    }
    pending = batch
    return batch.done
  }

  /** 只有删掉整组时才不带请求号。发送成功后，一次落盘失败也不能把成功改报成失败。 */
  async function forget(ticket: UiAccountTicket | null, id: string, requestId?: string) {
    if (requestId !== undefined && ticket?.isCurrent()) {
      accepted.add(receipt(ticket, id, requestId))
      const oldest = accepted.values().next()
      if (accepted.size > 512 && !oldest.done) accepted.delete(oldest.value)
    }
    const result = await queued(ticket, async (current) => {
      const drafts = await read(current)
      const previous = drafts.get(id)
      if (!previous || (requestId !== undefined && previous.clientRequestId !== requestId)) return
      drafts.delete(id)
      await write(current, drafts)
    })
    if (!result.ok) {
      if (requestId !== undefined && ticket?.isCurrent()) retryCleanup.add(ownerOf(ticket))
      environment.runtimeLog.log('warn', 'main', 'follow-up-drafts.clear', `${label}未能清除`, { domain, code: result.error.code })
    }
  }

  async function flush() {
    await tail
    const ticket = environment.captureAccount()
    if (!ticket?.isCurrent() || !retryCleanup.has(ownerOf(ticket))) return
    await queued(ticket, async (current) => {
      const drafts = await read(current)
      const count = drafts.size
      for (const [id, draft] of drafts) {
        if (accepted.has(receipt(current, id, draft.clientRequestId))) drafts.delete(id)
      }
      if (drafts.size < count) await write(current, drafts)
      retryCleanup.delete(ownerOf(current))
    })
  }

  return { listFollowUpDrafts, saveFollowUpDraft, forget, flush }
}
