import { useContext, useEffect, useLayoutEffect, useRef } from 'react'
import type { CloseWindowDomainService } from '../../core/close-window-contract'
import { AccountLeaveContext } from '../app/account-leave'
import type { ToastMessage } from '../ui/Toast'
import { pendingBotSave } from './bot-request-draft'
import type { UiDomainApi } from './bridge'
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

/** 没存上的画布：数一变就告诉主进程，关软件之前由它来问；离开画布页还没存上的提醒一声；回到窗口时再存一次。 */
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
  /** 主进程手上记着的数。界面刚打开时是 0，不用报。 */
  const reported = useRef(0)

  useEffect(() => {
    if (!closeWindow) return undefined
    function report(): void {
      const boardCount = work.count()
      if (boardCount === reported.current) return
      reported.current = boardCount
      void closeWindow?.reportUnsaved({ boardCount }).catch(() => undefined)
    }
    report()
    return work.subscribe(report)
  }, [work, closeWindow])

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
