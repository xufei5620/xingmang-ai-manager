import type { ChatDomainService, ChatDraft, ChatDraftsSnapshot } from '../../../core/index'
import type { ChatSessionState, OpenConversation } from './chat-session'

type Words = Pick<ChatDraft, 'text' | 'unconfirmedText'>

interface Handed extends Words {
  /** 主程序没替客户留住：太长、存满了，或者这一次没交成。 */
  readonly lost: boolean
  readonly tooLong: boolean
}

export interface DraftKeeperOptions {
  readonly chat: Pick<ChatDomainService, 'listDrafts' | 'saveDraft'>
  getState(): ChatSessionState
  notify(text: string): void
  /** 上次没发出去的字读回来了，填回输入框。 */
  onRestore(drafts: ReadonlyArray<ChatDraft>): void
  /** 输入框里的字是不是只有界面自己拿着。 */
  onRiskChange(atRisk: boolean): void
}

const tooLongMessage = '这段文字太长，退出账号或关闭星芒后不会保留'
const noRoomMessage = '没发出去的文字太多，这一段在退出账号或关闭星芒后不会保留'

/** 没发出去的字放回输入框。里面已经有字的接在前面，两边都不丢。 */
export function joinWords(returned: string, draft: string): string {
  if (returned.trim() === '') return draft
  return draft.trim() === '' ? returned : `${returned.trimEnd()}\n${draft}`
}

/** 说不准发没发出去的那一句单独记，下次打开先对一遍记录；确定没发出去的，下次直接在输入框里。 */
function wordsOf({ text, outgoing }: OpenConversation): Words {
  if (!outgoing) return { text }
  const { kind } = outgoing.status
  if (kind === 'sending' || (kind === 'blocked' && outgoing.status.code === 'SEND_UNCONFIRMED')) return { text, unconfirmedText: outgoing.text }
  return { text: joinWords(outgoing.text, text) }
}

function isEmpty({ text, unconfirmedText }: Words): boolean {
  return text.trim() === '' && !unconfirmedText
}

/**
 * 没发出去的字，退出登录、关掉软件以后都要还在。改了就马上交给主程序，由它攒着写盘：
 * 退出、换账号、关软件都是主程序在管，不用等界面。每一次都写明是谁的，晚到了也落不到别人名下。
 */
export function createDraftKeeper({ chat, getState, notify, onRestore, onRiskChange }: DraftKeeperOptions) {
  /** 读回来以前是 null。这之前一个字都不交，不然会盖掉上次存的。 */
  let kept: Pick<ChatDraftsSnapshot, 'owner' | 'maxTextLength'> | null = null
  let round = 0
  /** 已经交给主程序的，null 是首页。 */
  const handed = new Map<string | null, Handed>()
  /** 读回来了、那条对话还没打开。 */
  const waiting = new Map<string, ChatDraft>()

  function reportRisk() {
    onRiskChange(kept === null || [...handed.values()].some((words) => words.lost && !isEmpty(words)))
  }

  async function hand(id: string | null, words: Words): Promise<void> {
    if (!kept) return
    const { owner, maxTextLength } = kept
    const before = handed.get(id)
    const tooLong = words.text.length > maxTextLength || (words.unconfirmedText?.length ?? 0) > maxTextLength
    const entry: Handed = { ...words, tooLong, lost: tooLong || (before?.lost ?? false) }
    handed.set(id, entry)
    if (tooLong && !before?.tooLong) notify(tooLongMessage)
    // 太长的已经请主程序把旧的那份清掉了，接着往下写不用每个字再说一遍。
    if (tooLong && before?.tooLong) return
    reportRisk()
    const saved = await chat.saveDraft({ owner, conversationId: id, ...(tooLong ? { text: '' } : words) }).catch(() => undefined)
    if (tooLong || handed.get(id) !== entry) return
    const lost = !saved?.ok || !saved.data.kept
    handed.set(id, { ...entry, lost })
    if (saved?.ok && lost && !entry.lost) notify(noRoomMessage)
    reportRisk()
  }

  function follow() {
    if (!kept) return
    const { homeText, conversations } = getState()
    const boxes: ReadonlyArray<readonly [string | null, Words]> = [[null, { text: homeText }], ...Object.entries(conversations).map(([id, view]) => [id, wordsOf(view)] as const)]
    for (const [id, words] of boxes) {
      const before = handed.get(id)
      if ((before?.text ?? '') !== words.text || before?.unconfirmedText !== words.unconfirmedText) void hand(id, words)
    }
  }

  return {
    /** 输入框变了就叫一次；没变的不会再交。 */
    follow,

    /** 读回这个人上次没发出去的字。已经读过的（例如重新登录），只把没交成的再交一遍。 */
    async load(owner: string): Promise<void> {
      if (kept) {
        for (const [id, { text, unconfirmedText, lost, tooLong }] of [...handed]) if (lost && !tooLong) void hand(id, unconfirmedText === undefined ? { text } : { text, unconfirmedText })
        return
      }
      const started = round
      const result = await chat.listDrafts().catch(() => undefined)
      if (started !== round || kept || !result?.ok) return
      const { owner: { siteId, userId }, maxTextLength, drafts } = result.data
      if (`${siteId}:${userId}` !== owner) return
      for (const draft of drafts) {
        const { conversationId, text, unconfirmedText } = draft
        handed.set(conversationId, { text, unconfirmedText, tooLong: false, lost: false })
        if (conversationId !== null) waiting.set(conversationId, draft)
      }
      onRestore(drafts)
      // 都填回去了才开始交，填到一半的空输入框不能当成客户删空了。
      kept = { owner: { siteId, userId }, maxTextLength }
      reportRisk()
      follow()
    },

    /** 打开一条对话时取走它的那一份，只取一次。 */
    take(id: string): ChatDraft | undefined {
      const draft = waiting.get(id)
      waiting.delete(id)
      return draft
    },

    /** 对话移除了，主程序那边自己会清。 */
    forget(id: string) {
      waiting.delete(id)
      handed.delete(id)
    },

    /** 换人、退出。要在清画面之前叫，清掉的那一下不能当成客户自己删空。 */
    stop() {
      round += 1
      kept = null
      handed.clear()
      waiting.clear()
    },
  }
}
