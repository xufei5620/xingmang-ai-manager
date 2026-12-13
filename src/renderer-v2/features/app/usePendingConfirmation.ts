import { useLayoutEffect, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from 'react'
import { operationFailureFrom } from '../../business-common'
import type { OperationFailure } from './OperationErrorDialog'
import type { AppToast, PendingConfirmation, Toolbox } from './runtime-context'

/** 卸载和退出由点开弹窗的那次登录确认。已入队的本机任务照常完成，旧的重试不交给新登录。 */
export function usePendingConfirmation(
  currentLogin: () => boolean,
  setOperationError: Dispatch<SetStateAction<OperationFailure | null>>,
  toast: AppToast,
  toolbox: Toolbox,
  mounted: RefObject<boolean>,
) {
  const [confirmation, setConfirmation] = useState<PendingConfirmation | null>(null)
  const [confirmBusy, setConfirmBusy] = useState<PendingConfirmation | null>(null)
  const confirmationLock = useRef<PendingConfirmation | null>(null)
  useLayoutEffect(() => {
    setConfirmation(old => old?.currentLogin && old.currentLogin !== currentLogin ? null : old)
    setOperationError(old => old?.currentLogin && old.currentLogin !== currentLogin ? null : old)
  }, [currentLogin, setOperationError])
  function runConfirmed(pending: PendingConfirmation) {
    if (pending.currentLogin?.() === false || (confirmationLock.current && confirmationLock.current.currentLogin?.() !== false)) return
    confirmationLock.current = pending
    setConfirmBusy(pending)
    void pending.work().then(() => setConfirmation(old => old === pending ? null : old)).catch((cause) => {
      if (pending.currentLogin?.() === false) {
        if (pending.tool && mounted.current) {
          toast.show('未能确认卸载结果，请重新检测工具状态。', 'warn')
          void toolbox.refresh(true).catch(() => undefined)
        }
        return
      }
      setOperationError({ ...operationFailureFrom(cause), currentLogin: pending.currentLogin, retry: () => runConfirmed(pending), tool: pending.tool })
    }).finally(() => {
      if (confirmationLock.current !== pending) return
      confirmationLock.current = null
      setConfirmBusy(null)
    })
  }
  return { confirmation, setConfirmation, confirmBusy: Boolean(confirmation && confirmBusy === confirmation), runConfirmed }
}
