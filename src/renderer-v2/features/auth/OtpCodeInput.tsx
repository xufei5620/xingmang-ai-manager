import { useLayoutEffect, useRef, useState } from 'react'
import { normalizeEmailVerificationCode } from '../../../../electron/email-verification-code'

const otpInvisible = /[\s\u200b-\u200d\u2060\ufeff]/g
const otpZeroWidth = /[\u200b-\u200d\u2060\ufeff]/g
// 验证器、密码管理器复制出来的常是「123-456」：带着横杠先截 6 位就成了「123-45」，两步验证再报「请输入验证器里的 6 位数字」。
// 两种验证码里都没有横杠，跟空白一样去掉（parseTwoFactorCode 本来也认这个写法）。
const otpSeparators = /[-－]/g
const otpFullWidth = /[０-９Ａ-Ｚａ-ｚ]/g
const otpNonAlphanumeric = /[^A-Za-z0-9]+/

function toHalfWidth(value: string): string {
  return value.replace(otpFullWidth, (character) => String.fromCharCode(character.charCodeAt(0) - 0xfee0))
}

function cleanOtpCharacters(value: string): string {
  return toHalfWidth(value.replace(otpInvisible, '').replace(otpSeparators, ''))
}

/**
 * 清洗 6 格 OTP 输入：去掉空白（含全角空格）、零宽字符与横杠、全角字母数字换半角，
 * 保留全部字母与数字（严守 #2334 表单 F8：绝不限制为纯数字），截断到目标长度，
 * 并在符合 6 位十六进制形态时与 normalizeEmailVerificationCode 保持同一小写规范。
 */
export function sanitizeOtpCode(value: string, length = 6): string {
  const trimmed = Array.from(cleanOtpCharacters(value)).slice(0, length).join('')
  return length === 6 ? normalizeEmailVerificationCode(trimmed) : trimmed
}

function pickOtpToken(text: string, length: number): string | null {
  const exact = text.split(otpNonAlphanumeric).filter((token) => token.length === length)
  return exact.find((token) => /\d/.test(token)) ?? exact[0] ?? null
}

/**
 * 从粘贴进来的整段文字里找出验证码：客户常把邮件里「验证码：3fa9c1，10 分钟内有效」整句复制过来，
 * 逐字清洗只会留下「验证码：3f」。先按标点和空白切开找正好 length 位的字母数字串（带数字的优先，
 * 免得把「Please」这种 6 个字母的词当成验证码），找不到再把空白和横杠去掉找一次（「3fa 9c1」「123-456」）。
 * 找不到就返回 null，交给原来的逐字输入处理。
 */
export function extractPastedOtpCode(text: string, length = 6): string | null {
  const separated = toHalfWidth(text.replace(otpZeroWidth, ''))
  const picked = pickOtpToken(separated, length) ?? pickOtpToken(separated.replace(/\s+/g, '').replace(otpSeparators, ''), length)
  return picked === null ? null : sanitizeOtpCode(picked, length)
}

export interface OtpInputChange {
  value: string
  caret: number
}

/**
 * 算出一次输入之后框里该是什么、光标停在哪。6 格都填满时在中间再打字，原生输入框会插进去、
 * 把最后一位挤掉（填好 3fa9c1 点第 2 格打 e 得到 3efa9c）；这时按「改这一格」处理，
 * 把光标后面多出来的那几位换掉。没填满时照旧插入，漏打的一位还能补进去。
 */
export function mergeOtpInput(previous: string, raw: string, caret: number | null, length = 6): OtpInputChange {
  const characters = Array.from(cleanOtpCharacters(raw))
  const typedCaret = caret === null ? characters.length : Array.from(cleanOtpCharacters(raw.slice(0, caret))).length
  const overflow = characters.length - length
  const kept = overflow > 0 && Array.from(previous).length >= length
    ? [...characters.slice(0, typedCaret), ...characters.slice(typedCaret + overflow)]
    : characters
  const value = sanitizeOtpCode(kept.join(''), length)
  return { value, caret: Math.min(typedCaret, Array.from(value).length) }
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
  // React 把新值写回输入框时光标会跳到最后；改完中间那一格要把光标放回下一格。
  const pendingCaret = useRef<number | null>(null)
  const resolvedTestId = testId ?? id
  const slots = otpSlotCharacters(value, length)
  const activeIndex = otpActiveSlotIndex(value, selection.start, length)
  const rangeStart = selection.start ?? 0
  const rangeEnd = selection.end ?? rangeStart
  const hasRangeSelection = focused && !disabled && rangeEnd > rangeStart

  useLayoutEffect(() => {
    const caret = pendingCaret.current
    pendingCaret.current = null
    const input = inputRef.current
    if (caret === null || !input || input.ownerDocument.activeElement !== input) return
    if (input.selectionStart !== caret || input.selectionEnd !== caret) input.setSelectionRange(caret, caret)
  })

  function syncSelection(input: HTMLInputElement) {
    setSelection({ start: input.selectionStart, end: input.selectionEnd })
  }

  function applyChange(change: OtpInputChange) {
    onChange(change.value)
    pendingCaret.current = change.caret
    setSelection({ start: change.caret, end: change.caret })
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
          onPaste={(event) => {
            const code = extractPastedOtpCode(event.clipboardData.getData('text'), length)
            if (code === null) return
            event.preventDefault()
            applyChange({ value: code, caret: Array.from(code).length })
          }}
          onChange={(event) => applyChange(mergeOtpInput(value, event.target.value, event.target.selectionStart, length))}
        />
      </div>
      {error && <em id={`${id}-error`} className="auth-otp-error" role="alert">{error}</em>}
    </div>
  )
}
