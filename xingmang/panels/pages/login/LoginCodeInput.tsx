import type { ChangeEvent, KeyboardEvent } from 'react'
import { classNames } from '../../ui/class-names'
import { isImeComposing, sanitizeOtpInput } from './login-state'

interface LoginCodeInputProps {
  readonly value: string
  readonly invalid?: boolean
  readonly busy?: boolean
  readonly numericOnly?: boolean
  readonly autoFocus?: boolean
  onChange(value: string): void
  onFocus?(): void
  onBlur?(): void
  onKeyDown?(event: KeyboardEvent<HTMLInputElement>): void
}

const slotIndices = [0, 1, 2, 3, 4, 5] as const

export function LoginCodeInput({
  value,
  invalid,
  busy,
  numericOnly = false,
  autoFocus,
  onChange,
  onFocus,
  onBlur,
  onKeyDown,
}: LoginCodeInputProps) {
  function handleChange(event: ChangeEvent<HTMLInputElement>) {
    if (busy) return
    onChange(sanitizeOtpInput(event.target.value, numericOnly))
  }

  function handleKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === 'Enter' && isImeComposing(event)) {
      event.preventDefault()
      return
    }
    onKeyDown?.(event)
  }

  return (
    <label className={classNames('login-code-grid', invalid && 'invalid', busy && 'busy')}>
      <input
        data-login-field="c6"
        data-autofocus={autoFocus || undefined}
        inputMode={numericOnly ? 'numeric' : undefined}
        autoComplete="one-time-code"
        autoCapitalize="off"
        spellCheck={false}
        aria-label="6 位验证码"
        aria-invalid={Boolean(invalid)}
        readOnly={busy}
        value={value}
        onChange={handleChange}
        onFocus={onFocus}
        onBlur={onBlur}
        onKeyDown={handleKeyDown}
      />
      {slotIndices.map((index) => {
        const char = value[index] ?? ''
        const isCurrent = index === value.length
        return (
          <i key={index} className={classNames(char && 'filled', isCurrent && 'cur')} aria-hidden="true">
            {char}
          </i>
        )
      })}
    </label>
  )
}
