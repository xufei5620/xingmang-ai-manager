import { useContext, useEffect, useLayoutEffect, useRef } from 'react'
import type { CloseWindowDomainService } from '../../core/close-window-contract'
import { AccountLeaveContext } from '../app/account-leave'
import { useSupportWarning } from '../pages/account/SupportDraftWarning'
import type { ToastMessage } from '../ui/Toast'
import { pendingBotSave } from './bot-request-draft'
import type { UiDomainApi } from './bridge'
import { settle } from './settings/use-loaded'
import { hasOpenDialog } from './shortcuts'
import { unsavedWorkOf, type UnsavedWork } from './unsaved-work'

interface UnsavedWorkOptions {
  readonly accountScope: object
  /** 没接通时给 null。 */
  readonly closeWindow: UiDomainApi<CloseWindowDomainService> | null
  /** 正看着画布，那一页自己写着没存上。 */
  readonly atCanvas: boolean
  showToast(message: ToastMessage): void
  onBackToCanvas(): void
}

export function describeUnsavedBoards(count: number): string {
  return `有 ${count} 个画布还没存上`
}

/** 关窗前要提醒的内容一变就告诉主进程。只有画布能在回到窗口时自动重存。 */
export function useUnsavedWork({ accountScope, closeWindow, atCanvas, showToast, onBackToCanvas }: UnsavedWorkOptions): UnsavedWork {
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
  const reported = useRef<Parameters<CloseWindowDomainService['reportUnsaved']>[0] | null>({ boardCount: 0 })

  useLayoutEffect(() => {
    function report(): void {
      const supportDraft = work.supportDraft
      reportSupport(supportDraft)
      if (!closeWindow) return
      const boardCount = work.count()
      const mailDraft = work.mailDraft
      const settingsDraft = work.settingsDraft
      const previous = reported.current
      if (boardCount === previous?.boardCount && supportDraft === previous.supportDraft && mailDraft === !!previous.mailDraft && settingsDraft === previous.settingsDraft) return
      const next = { boardCount, ...(supportDraft && { supportDraft }), ...(mailDraft && { mailDraft }), ...(settingsDraft && { settingsDraft }) }
      reported.current = next
      // 没报成，缩到托盘或回到窗口时补报。晚到的失败不能撤掉新状态。
      void settle(() => closeWindow.reportUnsaved(next)).then((result) => {
        if (!result.ok && reported.current === next) reported.current = null
      })
    }
    report()
    const unsubscribe = work.subscribe(report)
    const stopListening = closeWindow?.subscribe((event) => {
      if (event.type !== 'resume-settings-draft') return
      // 先让这次点击关掉关窗框。若原先的确认框还在，键盘归它，不能在背后编辑或提交。
      queueMicrotask(() => {
        if (!hasOpenDialog('settings')) work.resumeSettingsDraft()
      })
    })
    document.addEventListener('visibilitychange', report)
    window.addEventListener('focus', report)
    return () => {
      unsubscribe()
      stopListening?.()
      document.removeEventListener('visibilitychange', report)
      window.removeEventListener('focus', report)
    }
  }, [work, closeWindow, reportSupport])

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
      if (current && count > 0) latest.current.showToast({ text: describeUnsavedBoards(count), actionLabel: '回到画布', onAction: () => latest.current.onBackToCanvas() })
    })
    return () => { current = false }
  }, [work, atCanvas])

  return work
}
