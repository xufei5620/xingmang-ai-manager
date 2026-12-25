import { useId, useRef, useState, type ChangeEvent, type InputHTMLAttributes, type KeyboardEvent, type ReactNode } from 'react'
import { classNames } from './class-names'
import { IconButton } from './controls'
import { Icon, type IconName } from './Icon'

export type FieldFeedbackKind = 'error' | 'warning' | 'info' | 'loading'

export interface FieldFeedback {
  readonly kind: FieldFeedbackKind
  readonly content: ReactNode
  /** 报错时是否给输入框套红色边框与 aria-invalid；缺省保持 true，网络中断等整表提示传 false。 */
  readonly highlightBox?: boolean
}

export const savedPasswordMask = '\ue000'.repeat(8)

interface FieldProps extends Omit<InputHTMLAttributes<HTMLInputElement>, 'type' | 'onChange'> {
  icon: IconName
  label: string
  /** 名字右边的链接，例如“忘记密码？”。 */
  action?: ReactNode
  error?: string
  feedback?: FieldFeedback
  /** 仅标记输入框为无效状态（红色边框与 aria-invalid）但不占用下方错误行时传入。 */
  invalid?: boolean
  reserveFeedbackSpace?: boolean
  password?: boolean
  allowReveal?: boolean
  savedPassword?: boolean
  onClearSavedPassword?(): void
  onValueChange(value: string): void
}

export function resolveFieldFeedback(error?: string, feedback?: FieldFeedback): FieldFeedback | undefined {
  if (error) return { kind: 'error', content: error }
  return feedback
}

export function extractSavedPasswordEdit(rawValue: string, inputType?: string): string {
  if (inputType?.startsWith('delete')) return ''
  return rawValue.replaceAll(savedPasswordMask[0], '')
}

export function isSavedPasswordBoundaryDelete(
  key: string,
  selectionStart: number | null,
  selectionEnd: number | null,
  valueLength: number,
  composing = false,
): boolean {
  if (composing || selectionStart === null || selectionEnd === null || selectionStart !== selectionEnd) return false
  return (key === 'Backspace' && selectionStart === 0) || (key === 'Delete' && selectionStart === valueLength)
}

/** 带名字、图标和出错提示的输入框。出错那一行的位置一直留着，免得提示出来时下面的按钮跳一下。 */
export function Field({
  icon,
  label,
  action,
  error,
  feedback,
  invalid: fieldInvalid = false,
  reserveFeedbackSpace = true,
  password,
  allowReveal = true,
  savedPassword = false,
  onClearSavedPassword,
  onValueChange,
  onKeyDown,
  value,
  defaultValue,
  ...input
}: FieldProps) {
  const [revealed, setRevealed] = useState(false)
  const id = useId()
  const inputRef = useRef<HTMLInputElement>(null)
  const activeFeedback = resolveFieldFeedback(error, feedback)
  const isError = activeFeedback?.kind === 'error'
  const invalid = Boolean(fieldInvalid || (isError && activeFeedback?.highlightBox !== false))
  const isPassword = Boolean(password || savedPassword)
  const canReveal = Boolean(password && allowReveal && !savedPassword)
  const showFeedback = reserveFeedbackSpace || Boolean(activeFeedback)
  const feedbackId = `${id}-error`
  const valueProps = savedPassword
    ? { value: savedPasswordMask }
    : {
        ...(value !== undefined ? { value } : {}),
        ...(defaultValue !== undefined ? { defaultValue } : {}),
      }

  function handleChange(event: ChangeEvent<HTMLInputElement>) {
    if (savedPassword) {
      if (revealed) setRevealed(false)
      const native = event.nativeEvent
      const inputType = 'inputType' in native && typeof native.inputType === 'string' ? native.inputType : undefined
      onClearSavedPassword?.()
      onValueChange(extractSavedPasswordEdit(event.target.value, inputType))
      return
    }
    onValueChange(event.target.value)
  }

  function handleKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (
      savedPassword
      && !input.readOnly
      && !input.disabled
      && isSavedPasswordBoundaryDelete(
        event.key,
        event.currentTarget.selectionStart,
        event.currentTarget.selectionEnd,
        event.currentTarget.value.length,
        event.nativeEvent.isComposing,
      )
    ) {
      event.preventDefault()
      if (revealed) setRevealed(false)
      onClearSavedPassword?.()
      onValueChange('')
    }
    onKeyDown?.(event)
  }

  return (
    <div className="xm-field">
      <div className="xm-field-label"><label htmlFor={id}>{label}</label>{action}</div>
      <div className={classNames('xm-field-box', invalid && 'invalid')}>
        <Icon name={icon} size={18} />
        <input
          ref={inputRef}
          id={id}
          type={isPassword && (!canReveal || !revealed) ? 'password' : 'text'}
          aria-invalid={invalid}
          aria-describedby={showFeedback ? feedbackId : undefined}
          onChange={handleChange}
          {...(onKeyDown || savedPassword ? { onKeyDown: handleKeyDown } : {})}
          {...valueProps}
          {...input}
        />
        {canReveal && (
          <IconButton
            icon={revealed ? 'eye-off' : 'eye'}
            label={revealed ? '隐藏密码' : '显示密码'}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => {
              setRevealed(!revealed)
              const element = inputRef.current
              if (element && typeof document !== 'undefined' && document.activeElement !== element) {
                element.focus({ preventScroll: true })
                const end = element.value.length
                try {
                  element.setSelectionRange(end, end)
                } catch {
                  // Password or synthetic inputs may reject selection updates.
                }
              }
            }}
          />
        )}
      </div>
      {showFeedback && (
        <div
          className={classNames('xm-field-error', activeFeedback && !isError && activeFeedback.kind)}
          id={feedbackId}
          role={isError || !activeFeedback ? 'alert' : 'status'}
        >
          {activeFeedback?.content}
        </div>
      )}
    </div>
  )
}
