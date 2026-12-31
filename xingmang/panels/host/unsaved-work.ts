import type { PendingChatDraft, PendingSettingsDraft, PendingSupportDraft } from '../../core/close-window-contract'
import type { ChatSession, ChatSessionState } from './chat/chat-session'

/** 附件名能存盘，图片和文件本身仍在内存里。旧稿里只剩名字的、已经送达的不再提醒。 */
export function pendingChatDraft(state: ChatSessionState, chat?: Pick<ChatSession, 'heldAttachments'> | null): PendingChatDraft | undefined {
  const files = state.homeAttachments.length > 0 || Object.values(state.conversations).some(view =>
    view.attachments.length > 0 || (view.outgoing && view.outgoingAttachments?.length)
    || view.heldQuestions?.some(item => !item.dismissed && !item.unconfirmed
      && chat?.heldAttachments(item).some(file => !file.key.startsWith('skill:'))))
  if (files) return state.wordsAtRisk ? 'both' : 'attachment'
  return state.wordsAtRisk ? 'text' : undefined
}

/** 一处做好了、还没到硬盘上的东西。 */
export interface UnsavedSource {
  count(): number
  /** 再存一次，等它有结果。存没存上再看 `count`。 */
  save(): Promise<unknown>
  subscribe(listener: () => void): () => void
}

export interface UnsavedWork extends UnsavedSource {
  add(source: UnsavedSource): () => void
  /** 截图不能写盘，不参加画布的计数和自动重存。 */
  readonly supportDraft?: PendingSupportDraft
  setSupportDraft(draft?: PendingSupportDraft): void
  readonly mailDraft: boolean
  trackMailDraft(): () => void
  readonly automationDraft: boolean
  setAutomationDraft(pending: boolean): void
  readonly settingsDraft?: PendingSettingsDraft
  trackSettingsDraft(draft: PendingSettingsDraft, resume: () => void): () => void
  resumeSettingsDraft(): void
}

function createUnsavedWork(): UnsavedWork {
  let supportDraft: PendingSupportDraft | undefined
  let automationDraft = false
  let settings: { draft: PendingSettingsDraft; resume(): void } | undefined
  const mailDrafts = new Set<symbol>()
  const sources = new Map<UnsavedSource, () => void>()
  const listeners = new Set<() => void>()

  function changed(): void {
    for (const listener of [...listeners]) listener()
  }

  return {
    get settingsDraft() { return settings?.draft },
    trackSettingsDraft(draft, resume) {
      const current = { draft, resume }
      settings = current
      changed()
      return () => {
        if (settings !== current) return
        settings = undefined
        changed()
      }
    },
    resumeSettingsDraft() { settings?.resume() },
    get automationDraft() { return automationDraft },
    setAutomationDraft(pending) {
      if (automationDraft === pending) return
      automationDraft = pending
      changed()
    },
    get mailDraft() { return mailDrafts.size > 0 },
    trackMailDraft() {
      const token = Symbol()
      mailDrafts.add(token)
      if (mailDrafts.size === 1) changed()
      return () => {
        if (mailDrafts.delete(token) && !mailDrafts.size) changed()
      }
    },
    get supportDraft() { return supportDraft },
    setSupportDraft(next) {
      if (next === supportDraft) return
      supportDraft = next
      changed()
    },
    count: () => [...sources.keys()].reduce((total, source) => total + source.count(), 0),
    async save() {
      await Promise.allSettled([...sources.keys()].map((source) => source.save()))
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    add(source) {
      sources.set(source, source.subscribe(changed))
      changed()
      return () => {
        sources.get(source)?.()
        sources.delete(source)
        changed()
      }
    },
  }
}

const known = new WeakMap<object, UnsavedWork>()

/** 按这一次登录的人分开（见 HostPageProps 的 accountScope），换了人这一份就没了。页面登记进来，外壳在退出、换号、关软件之前问。 */
export function unsavedWorkOf(accountScope: object): UnsavedWork {
  let work = known.get(accountScope)
  if (!work) {
    work = createUnsavedWork()
    known.set(accountScope, work)
  }
  return work
}

/** 存不动的时候也不能让客户干等着关不掉窗口。 */
const longestWait = 2_000

/** 走之前再存一次，交回还剩几个没存上的。 */
export async function saveBeforeLeaving(work: Pick<UnsavedWork, 'count' | 'save'>, wait = longestWait): Promise<number> {
  if (work.count() === 0) return 0
  let timer: ReturnType<typeof setTimeout> | undefined
  await Promise.race([work.save(), new Promise<void>((resolve) => { timer = setTimeout(resolve, wait) })])
  clearTimeout(timer)
  return work.count()
}
