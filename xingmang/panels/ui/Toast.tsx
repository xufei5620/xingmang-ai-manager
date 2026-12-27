import { useCallback, useEffect, useRef, useState } from 'react'

export interface ToastMessage {
  text: string
  actionLabel?: string
  onAction?(): void
}

const visibleMilliseconds = 4200

/** 引号里的名字太长时收短中间：开头认得出是哪个，结尾留着文件类型，后面的原因也还在提示条里。 */
export function shortenQuotedNames(text: string): string {
  return text.replace(/“([^“”]+)”/g, (quoted, name: string) => {
    const characters = Array.from(name)
    return characters.length > 40 ? `“${characters.slice(0, 24).join('')}…${characters.slice(-12).join('')}”` : quoted
  })
}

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
      <span>{shortenQuotedNames(message.text)}</span>
      {message.actionLabel
        ? <button type="button" onClick={() => { onDismiss(); message.onAction?.() }}>{message.actionLabel}</button>
        : <i />}
    </div>
  )
}
