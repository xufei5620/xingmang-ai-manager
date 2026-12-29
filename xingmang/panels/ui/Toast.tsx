import { useCallback, useEffect, useState } from 'react'
import { useFading } from './use-fading'

export interface ToastMessage {
  text: string
  /** 接下来要做的事另起一行，不能挤掉上面的检查结果。 */
  detail?: string
  actionLabel?: string
  onAction?(): void
  /** 仅当新按钮已经包含同一批的全部操作时，才用同一个标记原位更新。 */
  actionGroup?: symbol
  /** 主按钮之外还能做的另一件事，例如采用群聊版本后的撤销。 */
  secondaryAction?: { label: string; onAction(): void }
  /** 有下一步要做的提示不能被普通成功消息盖掉。 */
  important?: boolean
  /** 同一份监听函数代表同一个有效期，到期时连排队的也一起撤回。 */
  until?(remove: () => void): () => void
  /** 只有绑定了归属的操作才传。失效时收走这一条，不能连带关掉后来弹出的提示。 */
  signal?: AbortSignal
}

/** 字多的多留一会儿，带按钮的再多留一点：提示在窗口最底下，客户要先看见它，再读完，再挪过去点。 */
export function readingMilliseconds({ text, detail = '', actionLabel, secondaryAction }: ToastMessage): number {
  const reading = 1400 + Array.from(text + detail).length * 140
  const buttons = actionLabel ? (secondaryAction ? 2 : 1) : 0
  return Math.min(12_000, Math.max(4200, reading) + buttons * 1800)
}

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
 * 按钮排在重要提示和普通提示前面。同名的“撤销”也可能属于两次操作，只有不带按钮的提示按文字去重。
 */
export function receiveToast(line: ToastLine, message: KeyedToast): ToastLine {
  if (message.signal?.aborted) return line
  const { shown, waiting } = line
  if (!shown) return { shown: message, waiting }
  if (message.actionLabel) {
    if (!shown.actionLabel) return { shown: message, waiting: shown.important ? [shown, ...waiting] : waiting }
    if (message.actionGroup) {
      if (shown.actionGroup === message.actionGroup) return { shown: message, waiting }
      const index = waiting.findIndex((item) => item.actionGroup === message.actionGroup)
      if (index >= 0) return { shown, waiting: waiting.map((item, i) => i === index ? message : item) }
    }
  } else {
    if (!shown.actionLabel && !shown.important && waiting.length === 0) return { shown: message, waiting }
    if ([shown, ...waiting].some((toast) => !toast.actionLabel && toast.text === message.text && toast.detail === message.detail && toast.until === message.until && toast.important === message.important && toast.signal === message.signal)) return line
  }
  const before = waiting.findIndex((item) => !item.actionLabel && (message.actionLabel || (message.important && !item.important)))
  return { shown, waiting: before < 0 ? [...waiting, message] : [...waiting.slice(0, before), message, ...waiting.slice(before)] }
}

export function dismissToast(line: ToastLine): ToastLine {
  const [shown, ...waiting] = line.waiting.filter((toast) => !toast.signal?.aborted)
  return { shown, waiting }
}

/** 提示和换人通知可能在同一次绘制之前一起到，不能等提示画出来才开始监听。 */
export function createToastQueue(render: (toast: KeyedToast | undefined) => void) {
  let line = emptyToastLine
  let nextKey = 0
  const subscriptions = new Map<KeyedToast, () => void>()

  function update(next: ToastLine): void {
    line = next
    for (const [item, stop] of subscriptions) {
      if (line.shown === item || line.waiting.includes(item)) continue
      subscriptions.delete(item)
      stop()
    }
    render(line.shown)
  }

  function dismiss(key: number): void {
    if (line.shown?.key === key) update(dismissToast(line))
  }

  function show(message: ToastMessage): void {
    const item = { ...message, key: ++nextKey }
    const next = receiveToast(line, item)
    if (next === line) return
    if (item.until) subscriptions.set(item, item.until(() => {
      // 一次收完，免得撤第一条时又把同一人的下一条推到前台。旧的回调不能收走新登录的提示。
      if (!subscriptions.has(item)) return
      const waiting = line.waiting.filter((other) => other.until !== item.until)
      update(line.shown?.until === item.until ? dismissToast({ waiting }) : { ...line, waiting })
    }))
    update(next)
  }

  function dispose(): void {
    for (const stop of subscriptions.values()) stop()
    subscriptions.clear()
  }

  return { show, dismiss, dispose }
}

export function useToast() {
  const [toast, setToast] = useState<KeyedToast>()
  const [queue] = useState(() => createToastQueue(setToast))
  useEffect(() => queue.dispose, [queue])
  const dismiss = useCallback(() => { if (toast) queue.dismiss(toast.key) }, [queue, toast])
  useEffect(() => {
    const signal = toast?.signal
    if (!signal) return
    if (signal.aborted) return dismiss()
    signal.addEventListener('abort', dismiss)
    return () => signal.removeEventListener('abort', dismiss)
  }, [toast, dismiss])
  return { toast, show: queue.show, dismiss }
}

/** 在窗口最底下那一条里，不压着页面。 */
export function Toast({ message, onDismiss }: { message: ToastMessage; onDismiss(): void }) {
  const fading = useFading(readingMilliseconds(message), onDismiss)
  const { secondaryAction } = message
  return (
    <div className="xm-toast" role="status" {...fading}>
      <span style={message.important ? { WebkitLineClamp: 'unset' } : undefined}>
        {message.important ? message.text : shortenQuotedNames(message.text)}
        {message.detail && <span style={{ display: 'block' }}>{message.detail}</span>}
      </span>
      {message.actionLabel && <button type="button" onClick={() => { onDismiss(); message.onAction?.() }}>{message.actionLabel}</button>}
      {message.actionLabel && secondaryAction && <button type="button" onClick={() => { onDismiss(); secondaryAction.onAction() }}>{secondaryAction.label}</button>}
    </div>
  )
}
