import { useEffect, useRef, useState } from 'react'
import { Check, Copy } from 'lucide-react'
import { Button, type ButtonProps } from '../../ui'

const copiedHoldMs = 1_500

export interface CopyActionButtonProps {
  label?: string
  copiedLabel?: string
  onCopy: () => Promise<boolean | void> | boolean | void
  variant?: ButtonProps['variant']
  size?: ButtonProps['size']
  disabled?: boolean
  testId?: string
  ariaLabel?: string
  title?: string
}

/**
 * 个人中心全站统一的锁宽原地 Copy ⇄ ✓ 已复制 弹簧变身按钮：
 * - 网格叠层（grid-area: 1 / 1）天然锁死按钮宽度，变身 1.5s 全程零抖动；
 * - 未触发态或图标模式下通过 aria-label 保持精确可访问名称，100% 兼容 exact: true 自动化断言。
 */
export function CopyActionButton({
  label,
  copiedLabel = '已复制',
  onCopy,
  variant,
  size,
  disabled,
  testId,
  ariaLabel,
  title,
}: CopyActionButtonProps) {
  const [copied, setCopied] = useState(false)
  const mounted = useRef(false)
  const timerRef = useRef<number | null>(null)

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      if (timerRef.current !== null) window.clearTimeout(timerRef.current)
    }
  }, [])

  function triggerCopied() {
    if (!mounted.current) return
    setCopied(true)
    if (timerRef.current !== null) window.clearTimeout(timerRef.current)
    timerRef.current = window.setTimeout(() => {
      if (mounted.current) setCopied(false)
    }, copiedHoldMs)
  }

  function handleClick() {
    void Promise.resolve(onCopy())
      .then((outcome) => {
        if (outcome !== false) triggerCopied()
      })
      .catch(() => undefined)
  }

  const iconOnly = label === undefined
  const iconSize = size === 'xs' ? 14 : 15
  return (
    <Button
      variant={variant}
      size={size}
      disabled={disabled}
      onClick={handleClick}
      testId={testId}
      aria-label={ariaLabel ?? label}
      title={title}
    >
      <span
        className={`v2-copy-swap${iconOnly ? ' is-icon-only' : ''}`}
        data-copied={copied ? 'true' : 'false'}
        data-icon-only={iconOnly ? 'true' : undefined}
      >
        <span className="v2-copy-layer is-idle" aria-hidden={copied || undefined}>
          <Copy size={iconSize} aria-hidden="true" />
          {!iconOnly && <span>{label}</span>}
        </span>
        <span className="v2-copy-layer is-done" aria-hidden={!copied || undefined}>
          <Check size={iconSize} strokeWidth={2.5} aria-hidden="true" />
          {!iconOnly && <span>{copiedLabel}</span>}
        </span>
      </span>
    </Button>
  )
}
