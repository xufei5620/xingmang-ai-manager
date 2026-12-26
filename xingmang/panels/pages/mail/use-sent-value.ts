import { useRef, useState } from 'react'

/**
 * 点下去马上按新的显示，接着点就从新的往下算，不等主进程存好：不然连点两下，后一下还是从旧的算，
 * 会少走一格、丢掉前一个词。最后一次存完（或没存成），再以传进来的为准。
 */
export function useSentValue<T>(value: T, send: (next: T) => Promise<unknown>): readonly [T, (edit: (current: T) => T) => void] {
  const latest = useRef<{ readonly value: T } | null>(null)
  const [sent, setSent] = useState<{ readonly value: T } | null>(null)
  function change(edit: (current: T) => T): void {
    const next = { value: edit(latest.current ? latest.current.value : value) }
    latest.current = next
    setSent(next)
    function settle(): void {
      if (latest.current !== next) return
      latest.current = null
      setSent(null)
    }
    send(next.value).then(settle, settle)
  }
  return [sent ? sent.value : value, change]
}
