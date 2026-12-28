import { useCallback, useEffect, useRef, useState } from 'react'

export interface ToastMessage {
  text: string
  actionLabel?: string
  onAction?(): void
  /** 只有绑定了归属的操作才传。失效时收走这一条，不能连带关掉后来弹出的提示。 */
  signal?: AbortSignal
}

const visibleMilliseconds = 4200

/** 引号里的名字太长时收短中间：开头认得出是哪个，结尾留着文件类型，后面的原因也还在提示条里。 */
export function shortenQuotedNames(text: string): string {
  return text.replace(/“([^“”]+)”/g, (quoted, name: string) => {
    const characters = Array.from(name)
    return characters.length > 40 ? `“${characters.slice(0, 24).join('')}…${characters.slice(-12).join('')}”` : quoted
  })
}

interface KeyedToast extends ToastMessage { key: number }

export interface ToastLine {
  shown?: KeyedToast
  waiting: ReadonlyArray<KeyedToast>
}

export const emptyToastLine: ToastLine = { waiting: [] }

/**
 * 正显示的那条带按钮时，后来的普通提示排在后面，等它收走再一条一条出来：
 * 不然客户还没点到“撤销”就没了，“没有存上”这类也可能一次都没露面。同一句话只排一次。
 */
export function receiveToast(line: ToastLine, message: KeyedToast): ToastLine {
  if (message.signal?.aborted) return line
  if (message.actionLabel || (!line.shown?.actionLabel && line.waiting.length === 0)) return { ...line, shown: message }
  return [line.shown, ...line.waiting].some((toast) => toast?.text === message.text && !toast.signal?.aborted) ? line : { ...line, waiting: [...line.waiting, message] }
}

export function dismissToast(line: ToastLine): ToastLine {
  const [shown, ...waiting] = line.waiting.filter((toast) => !toast.signal?.aborted)
  return { shown, waiting }
}

export function useToast() {
  const [line, setLine] = useState(emptyToastLine)
  const nextKey = useRef(0)
  const show = useCallback((message: ToastMessage) => {
    const key = nextKey.current += 1
    setLine((current) => receiveToast(current, { ...message, key }))
  }, [])
  const dismiss = useCallback(() => setLine(dismissToast), [])
  const { shown } = line
  useEffect(() => {
    const signal = shown?.signal
    if (!signal) return
    const discard = () => setLine((current) => current.shown === shown ? dismissToast(current) : current)
    if (signal.aborted) return discard()
    signal.addEventListener('abort', discard)
    return () => signal.removeEventListener('abort', discard)
  }, [shown])
  return { toast: line.shown, show, dismiss }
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
