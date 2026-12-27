import { useEffect, useRef, useState, type ButtonHTMLAttributes, type MouseEvent, type ReactNode } from 'react'
import { Button } from '../../ui/controls'

interface ActionButtonProps extends Pick<ButtonHTMLAttributes<HTMLButtonElement>, 'className' | 'title' | 'disabled' | 'aria-label'> {
  variant?: 'plain' | 'primary' | 'quiet' | 'danger'
  children: ReactNode
  /** 返回的 Promise 有结果之前，按钮一直是灰的。 */
  onAction(): unknown
}

/** 同一件事没结束前不做第二次。记在 ref 里：连点的第二下可能赶在重画之前。 */
export function usePending(): readonly [boolean, (action: () => unknown) => void] {
  const [pending, setPending] = useState(false)
  const running = useRef(false)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  function run(action: () => unknown): void {
    if (running.current) return
    const result = action()
    if (!(result instanceof Promise)) return
    running.current = true
    setPending(true)
    const finish = () => {
      running.current = false
      if (mounted.current) setPending(false)
    }
    result.then(finish, finish)
  }
  return [pending, run]
}

/** 会花钱、会动文件、会改状态的按钮都用这个。 */
export function ActionButton({ onAction, disabled, ...rest }: ActionButtonProps) {
  const [pending, run] = usePending()
  return <Button {...rest} disabled={disabled || pending} aria-busy={pending || undefined} onClick={() => run(onAction)} />
}

/** 双击的第二下不算：删掉一行以后，下一行正好落在鼠标底下。 */
export function isRepeatedClick(event: MouseEvent): boolean {
  return event.detail > 1
}
