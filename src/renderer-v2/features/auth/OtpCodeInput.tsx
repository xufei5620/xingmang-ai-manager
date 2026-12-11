import { useRef, useState } from 'react'
import { normalizeEmailVerificationCode } from '../../../../electron/email-verification-code'

const otpInvisible = /[\s\u200b-\u200d\u2060\ufeff]/g
const otpFullWidth = /[０-９Ａ-Ｚａ-ｚ]/g

/**
 * 清洗 6 格 OTP 输入：去掉空白（含全角空格）与零宽字符、全角字母数字换半角，
 * 保留全部字母与数字（严守 #2334 表单 F8：绝不限制为纯数字），截断到目标长度，
 * 并在符合 6 位十六进制形态时与 normalizeEmailVerificationCode 保持同一小写规范。
 */
export function sanitizeOtpCode(value: string, length = 6): string {
  const halfWidth = value
    .replace(otpInvisible, '')
    .replace(otpFullWidth, (character) => String.fromCharCode(character.charCodeAt(0) - 0xfee0))
  const trimmed = Array.from(halfWidth).slice(0, length).join('')
  return length === 6 ? normalizeEmailVerificationCode(trimmed) : trimmed
}

/** 将验证码拆为固定长度的字符槽位数组（空槽为 ''），供 6 格独立视觉卡片渲染。 */
export function otpSlotCharacters(value: string, length = 6): string[] {
  const chars = Array.from(value).slice(0, length)
  return Array.from({ length }, (_, index) => chars[index] ?? '')
}

/** 按当前输入值与光标位置计算应当高亮的活跃槽位索引（0 ~ length - 1）。 */
export function otpActiveSlotIndex(value: string, selectionStart: number | null, length = 6): number {
  const count = Array.from(value).length
  const base = selectionStart === null ? count : Math.min(selectionStart, count)
  return Math.max(0, Math.min(base, length - 1))
}

function slotIndexFromPoint(element: HTMLElement, clientX: number, length: number): number {
  const rect = element.getBoundingClientRect()
  if (rect.width <= 0) return 0
  const ratio = Math.max(0, Math.min(0.9999, (clientX - rect.left) / rect.width))
  return Math.floor(ratio * length)
}

export interface OtpCodeInputProps {
  id: string
  label: string
  value: string
  onChange: (value: string) => void
  placeholder?: string
  error?: string
  disabled?: boolean
  autoComplete?: string
  testId?: string
  length?: number
}

/**
 * Apple / Stripe 风格 6 格独立字符 OTP 输入框（单原生 input 叠加 6 视觉槽位架构）：
 * - 100% 兼容字母+数字混排（#2334 F8）、整段粘贴自动清洗、自动前进跳格、退格回跳、左右方向键移动；
 * - 单原生 `<input>` 保留 `id`、`data-testid`、`placeholder`、屏幕阅读器与 `fill()` 自动化契约。
 */
export function OtpCodeInput({
  id,
  label,
  value,
  onChange,
  placeholder = '邮件里的 6 位验证码',
  error,
  disabled = false,
  autoComplete = 'one-time-code',
  testId,
  length = 6,
}: OtpCodeInputProps) {
  const inputRef = useRef<HTMLInputElement>(null)
  const [focused, setFocused] = useState(false)
  const [selection, setSelection] = useState<{ start: number | null; end: number | null }>({ start: null, end: null })
  const resolvedTestId = testId ?? id
  const slots = otpSlotCharacters(value, length)
  const activeIndex = otpActiveSlotIndex(value, selection.start, length)
  const rangeStart = selection.start ?? 0
  const rangeEnd = selection.end ?? rangeStart
  const hasRangeSelection = focused && !disabled && rangeEnd > rangeStart

  function syncSelection(input: HTMLInputElement) {
    setSelection({ start: input.selectionStart, end: input.selectionEnd })
  }

  return (
    <div
      className="auth-field auth-otp-field"
      data-invalid={Boolean(error) || undefined}
      data-testid={`${resolvedTestId}-otp`}
    >
      <div className="auth-otp-head">
        <label className="auth-otp-label" htmlFor={id}>{label}</label>
        <span className="auth-otp-hint" aria-hidden="true">{placeholder}</span>
      </div>
      <div
        className={`auth-otp-control${focused ? ' is-focused' : ''}${error ? ' is-invalid' : ''}${disabled ? ' is-disabled' : ''}`}
      >
        <div className="auth-otp-slots" aria-hidden="true">
          {slots.map((char, index) => {
            const isFilled = char !== ''
            const isActive = focused && !disabled && !hasRangeSelection && activeIndex === index
            const isSelected = hasRangeSelection && index >= rangeStart && index < rangeEnd
            return (
              <span
                key={index}
                className={`auth-otp-slot${isFilled ? ' is-filled' : ''}${isActive ? ' is-active' : ''}${isSelected ? ' is-selected' : ''}`}
                data-slot-index={index}
                data-filled={isFilled ? 'true' : 'false'}
                data-active={isActive ? 'true' : 'false'}
              >
                <span key={isFilled ? `char-${char}` : 'empty'} className="auth-otp-char">{char}</span>
                {isActive && !isFilled && <span className="auth-otp-caret" />}
              </span>
            )
          })}
        </div>
        <input
          ref={inputRef}
          id={id}
          className="auth-otp-input"
          type="text"
          autoComplete={autoComplete}
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          aria-label={label}
          aria-invalid={Boolean(error) || undefined}
          aria-describedby={error ? `${id}-error` : undefined}
          placeholder={placeholder}
          value={value}
          disabled={disabled}
          data-testid={resolvedTestId}
          onFocus={(event) => {
            setFocused(true)
            syncSelection(event.currentTarget)
          }}
          onBlur={() => setFocused(false)}
          onClick={(event) => {
            const input = event.currentTarget
            if (input.selectionStart === input.selectionEnd) {
              const targetSlot = slotIndexFromPoint(input, event.clientX, length)
              const position = Math.min(targetSlot, Array.from(input.value).length)
              input.setSelectionRange(position, position)
            }
            syncSelection(input)
          }}
          onSelect={(event) => syncSelection(event.currentTarget)}
          onKeyUp={(event) => syncSelection(event.currentTarget)}
          onKeyDown={(event) => {
            if (event.key === 'ArrowLeft' || event.key === 'ArrowRight' || event.key === 'Backspace' || event.key === 'Delete') {
              const input = event.currentTarget
              window.requestAnimationFrame(() => syncSelection(input))
            }
          }}
          onChange={(event) => {
            const next = sanitizeOtpCode(event.target.value, length)
            onChange(next)
            const nextLength = Array.from(next).length
            const rawCaret = event.target.selectionStart ?? nextLength
            const nextCaret = next === event.target.value ? Math.min(rawCaret, nextLength) : nextLength
            setSelection({ start: nextCaret, end: nextCaret })
          }}
        />
      </div>
      {error && <em id={`${id}-error`} className="auth-otp-error" role="alert">{error}</em>}
    </div>
  )
}
