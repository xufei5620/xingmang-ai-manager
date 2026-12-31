import { useContext, useEffect, useLayoutEffect, useRef } from 'react'
import type { CloseWindowDomainService, PendingChatDraft } from '../../core/close-window-contract'
import { AccountLeaveContext } from '../app/account-leave'
import { useSupportWarning } from '../pages/account/SupportDraftWarning'
import type { ToastMessage } from '../ui/Toast'
import { pendingBotSave } from './bot-request-draft'
import type { UiDomainApi } from './bridge'
import { settle } from './settings/use-loaded'
import { hasOpenDialog } from './shortcuts'
import { unsavedWorkOf, type UnsavedWork } from './unsaved-work'

// 几张没存上每次离开画布都重数，旧的数字不排着。
const backToCanvas = Symbol()

type UnsavedReport = Parameters<CloseWindowDomainService['reportUnsaved']>[0]

interface UnsavedWorkOptions {
  readonly accountScope: object
  /** 没接通时给 null。 */
  readonly closeWindow: UiDomainApi<CloseWindowDomainService> | null
  readonly chatDraft?: PendingChatDraft
  /** 正看着画布，那一页自己写着没存上。 */
  readonly atCanvas: boolean
  showToast(message: ToastMessage): void
  onBackToCanvas(): void
}

export function describeUnsavedBoards(count: number): string {
  return `有 ${count} 个画布还没存上`
}

/** 关窗前要提醒的内容一变就告诉主进程。只有画布能在回到窗口时自动重存。 */
export function useUnsavedWork({ accountScope, closeWindow, chatDraft, atCanvas, showToast, onBackToCanvas }: UnsavedWorkOptions): UnsavedWork {
  const work = unsavedWorkOf(accountScope)
  const accountLeave = useContext(AccountLeaveContext)
  useLayoutEffect(() => {
    if (!accountLeave) return
    accountLeave.current = () => pendingBotSave(accountScope)
    return () => { delete accountLeave.current }
  }, [accountLeave, accountScope])
  const latest = useRef({ showToast, onBackToCanvas })
  useEffect(() => { latest.current = { showToast, onBackToCanvas } })
  const { report: reportSupport } = useSupportWarning()
  const confirmed = useRef<UnsavedReport | null>({ boardCount: 0 })

  useLayoutEffect(() => {
    let pending: UnsavedReport | undefined
    async function report(): Promise<void> {
      const supportDraft = work.supportDraft
      reportSupport(supportDraft)
      if (!closeWindow) return
      const boardCount = work.count()
      const mailDraft = work.mailDraft
      const automationDraft = work.automationDraft
      const settingsDraft = work.settingsDraft
      const previous = pending ?? confirmed.current
      if (boardCount === previous?.boardCount && supportDraft === previous.supportDraft && mailDraft === !!previous.mailDraft
        && automationDraft === !!previous.automationDraft && chatDraft === previous.chatDraft && settingsDraft === previous.settingsDraft) return
      const next = {
        boardCount, ...(supportDraft && { supportDraft }), ...(mailDraft && { mailDraft }),
        ...(automationDraft && { automationDraft }),
        ...(chatDraft && { chatDraft }), ...(settingsDraft && { settingsDraft }),
      }
      // 登录恢复后会重新订阅。只有主进程确认过的状态才可以沿用，不能用在途的回执去重。
      pending = next
      confirmed.current = null
      const send = () => settle(() => closeWindow.reportUnsaved(next)).then(result => result.ok)
      let noted = await send()
      // 在首页写完就从托盘退出，可能一直没有焦点变化。草稿出现、清空或前一份没回执时补报一次。
      if (!noted && pending === next && (chatDraft || previous?.chatDraft || automationDraft || previous?.automationDraft
        || mailDraft || previous?.mailDraft || !previous)) noted = await send()
      if (pending !== next) return
      pending = undefined
      if (noted) confirmed.current = next
    }
    void report()
    const unsubscribe = work.subscribe(report)
    document.addEventListener('visibilitychange', report)
    window.addEventListener('focus', report)
    return () => {
      pending = undefined
      unsubscribe()
      document.removeEventListener('visibilitychange', report)
      window.removeEventListener('focus', report)
    }
  }, [work, closeWindow, reportSupport, chatDraft])

  useLayoutEffect(() => closeWindow?.subscribe((event) => {
    if (event.type !== 'resume-settings-draft') return
    // 先让这次点击关掉关窗框。若原先的确认框还在，键盘归它，不能在背后编辑或提交。
    queueMicrotask(() => {
      if (!hasOpenDialog('settings')) work.resumeSettingsDraft()
    })
  }), [work, closeWindow])

  useEffect(() => {
    // 客户可能刚去腾了地方、插回了硬盘。
    const retry = () => { if (work.count() > 0) void work.save() }
    window.addEventListener('focus', retry)
    return () => window.removeEventListener('focus', retry)
  }, [work])

  useEffect(() => {
    if (atCanvas || work.count() === 0) return undefined
    let current = true
    void work.save().then(() => {
      const count = work.count()
      if (current && count > 0) latest.current.showToast({ text: describeUnsavedBoards(count), actionLabel: '回到画布', actionGroup: backToCanvas, onAction: () => latest.current.onBackToCanvas() })
    })
    return () => { current = false }
  }, [work, atCanvas])

  return work
}
