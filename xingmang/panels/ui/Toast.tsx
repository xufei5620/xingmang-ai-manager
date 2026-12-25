import { useCallback, useEffect, useRef, useState } from 'react'

export interface ToastMessage {
  text: string
  actionLabel?: string
  onAction?(): void
}

const visibleMilliseconds = 4200

export function useToast() {
  const [toast, setToast] = useState<ToastMessage & { key: number }>()
  const nextKey = useRef(0)
  const show = useCallback((message: ToastMessage) => setToast({ ...message, key: nextKey.current += 1 }), [])
  const dismiss = useCallback(() => setToast(undefined), [])
  return { toast, show, dismiss }
}

/** 鼠标或键盘停在上面时不收走，来得及点“撤销”。 */
export function Toast({ message, onDismiss }: { message: ToastMessage; onDismiss(): void }) {
  const [held, setHeld] = useState(false)
  useEffect(() => {
    if (held) return undefined
    const timer = window.setTimeout(onDismiss, visibleMilliseconds)
    return () => window.clearTimeout(timer)
  }, [held, onDismiss])
  return (
    <div className="xm-toast" role="status" onMouseEnter={() => setHeld(true)} onMouseLeave={() => setHeld(false)} onFocus={() => setHeld(true)} onBlur={() => setHeld(false)}>
      <span>{message.text}</span>
      {message.actionLabel
        ? <button type="button" onClick={() => { onDismiss(); message.onAction?.() }}>{message.actionLabel}</button>
        : <i />}
    </div>
  )
}
