import { useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { maximumTitleLength, readNewTitle } from './history-list'

interface RenameInputProps {
  title: string
  label: string
  className: string
  /** 没改、改成空的给 undefined。 */
  onFinish(title: string | undefined): void
}

/** 就地改名：回车和点到别处都算改好，Esc 不改。 */
export function RenameInput({ title, label, className, onFinish }: RenameInputProps) {
  const [text, setText] = useState(title)
  const input = useRef<HTMLInputElement>(null)
  const finished = useRef(false)
  useEffect(() => input.current?.focus(), [])

  // 回车以后输入框会消失，又来一次失去焦点，只算第一次。
  function finish(result: string | undefined) {
    if (finished.current) return
    finished.current = true
    onFinish(result)
  }

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing || (event.key !== 'Enter' && event.key !== 'Escape')) return
    event.preventDefault()
    event.stopPropagation()
    finish(event.key === 'Enter' ? readNewTitle(text, title) : undefined)
  }

  return <input ref={input} className={className} aria-label={label} maxLength={maximumTitleLength} value={text} onChange={(event) => setText(event.target.value)} onKeyDown={onKeyDown} onBlur={() => finish(readNewTitle(text, title))} />
}
