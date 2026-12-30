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
  /** 重要提示依次展示，带按钮的也排队。普通的“撤销”等操作可以临时插到前面。 */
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

/** 先后：过一会儿就点不到的“撤销”“继续支付”，要客户知道的重要提示，普通提示。 */
function toastRank({ actionLabel, important }: ToastMessage): 0 | 1 | 2 {
  return important ? 1 : actionLabel ? 0 : 2
}

/**
 * “撤销”这类按钮之间按先后排队，谁也不挤掉谁；重要提示给它们让一下，再接着显示。
 * 同名的“撤销”也可能属于两次操作，不按文字去重。
 */
export function receiveToast(line: ToastLine, message: KeyedToast): ToastLine {
  if (message.signal?.aborted) return line
  const { shown, waiting } = line
  const group = message.actionGroup
  if (group && shown?.actionGroup === group) return { shown: message, waiting }
  if (group && waiting.some((item) => item.actionGroup === group)) return { shown, waiting: waiting.map((item) => item.actionGroup === group ? message : item) }
  if (!shown) return { shown: message, waiting }
  const rank = toastRank(message)
  if (rank === 0 && toastRank(shown) !== 0) return { shown: message, waiting: shown.important ? [shown, ...waiting] : waiting }
  if (rank !== 0) {
    if (toastRank(shown) === 2 && waiting.length === 0) return { shown: message, waiting }
    if ([shown, ...waiting].some((toast) => toast.text === message.text && toast.detail === message.detail && toast.actionLabel === message.actionLabel && toast.until === message.until && toast.important === message.important && toast.signal === message.signal)) return line
  }
  const before = waiting.findIndex((item) => toastRank(item) > rank)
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

  function clear(): void {
    // 旧按钮的倒计时可能还没结束。只清队列，编号接着走。
    update(emptyToastLine)
  }

  function show(message: ToastMessage): void {
    const item = { ...message, key: ++nextKey }
    const next = receiveToast(line, item)
    if (next === line) return
    if (item.until) {
      // 已经结束的登录可能在订阅时就通知失效。退订后再来的旧回调也不能收走新登录的提示。
      let expired = false
      const stop = item.until(() => {
        if (expired) return
        expired = true
        // 一次收完，免得撤第一条时又把同一人的下一条推到前台。
        const waiting = line.waiting.filter((other) => other.until !== item.until)
        if (line.shown?.until === item.until) update(dismissToast({ waiting }))
        else if (waiting.length !== line.waiting.length) update({ ...line, waiting })
      })
      if (expired) return stop()
      subscriptions.set(item, () => {
        expired = true
        stop()
      })
    }
    update(next)
  }

  function dispose(): void {
    for (const stop of subscriptions.values()) stop()
    subscriptions.clear()
  }

  return { show, dismiss, clear, dispose }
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
  return { toast, show: queue.show, dismiss, clear: queue.clear }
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
