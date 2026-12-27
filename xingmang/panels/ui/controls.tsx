import type { ButtonHTMLAttributes, ReactNode, Ref } from 'react'
import { classNames } from './class-names'
import { Icon, type IconName } from './Icon'
import type { SubmitOnceShown } from './use-submit-once'

interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: 'plain' | 'primary' | 'quiet' | 'danger'
  small?: boolean
}

export function Button({ variant = 'plain', small, className, type = 'button', ...rest }: ButtonProps) {
  return <button type={type} className={classNames('xm-button', variant !== 'plain' && variant, small && 'small', className)} {...rest} />
}

interface SettlingButtonProps extends Omit<ButtonProps, 'onClick'> {
  guard: SubmitOnceShown
  onSubmit(): void
}

/**
 * 会花钱、又刚在手底下冒出来的按钮。没到时候显示成灰的，点了不算。
 * 不用 disabled：那样 Tab 会跳过它，读屏也念不到。
 */
export function SettlingButton({ guard, onSubmit, className, ...rest }: SettlingButtonProps) {
  return <Button className={classNames(!guard.ready && 'settling', className)} aria-disabled={!guard.ready || undefined} onClick={(event) => guard.submit(event, onSubmit)} {...rest} />
}

interface IconButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  ref?: Ref<HTMLButtonElement>
  icon: IconName
  /** 鼠标停上去和读屏软件念的都是它，所以必填。 */
  label: string
  iconSize?: number
}

export function IconButton({ icon, label, iconSize = 18, className, title, type = 'button', children, ...rest }: IconButtonProps) {
  return (
    <button type={type} className={classNames('xm-icon-button', className)} title={title ?? label} aria-label={label} {...rest}>
      <Icon name={icon} size={iconSize} />
      {children}
    </button>
  )
}

interface SwitchProps {
  checked: boolean
  label: string
  onChange(checked: boolean): void
}

export function Switch({ checked, label, onChange }: SwitchProps) {
  return <button type="button" role="switch" className="xm-switch" aria-checked={checked} aria-label={label} onClick={() => onChange(!checked)} />
}

export interface SegmentedOption<TValue extends string> {
  value: TValue
  label: string
  icon?: IconName
}

interface SegmentedProps<TValue extends string> {
  label: string
  options: ReadonlyArray<SegmentedOption<TValue>>
  value: TValue
  onChange(value: TValue): void
}

export function Segmented<TValue extends string>({ label, options, value, onChange }: SegmentedProps<TValue>) {
  const iconsOnly = options.every((option) => option.icon)
  return (
    <span className={classNames('xm-segmented', iconsOnly && 'icons')} role="radiogroup" aria-label={label}>
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          role="radio"
          aria-checked={option.value === value}
          aria-label={option.label}
          title={iconsOnly ? option.label : undefined}
          onClick={() => onChange(option.value)}
        >
          {option.icon ? <Icon name={option.icon} size={16} /> : option.label}
        </button>
      ))}
    </span>
  )
}

interface MenuRowProps {
  icon: IconName
  label: string
  hint?: string
  accentHint?: boolean
  /** 点了还会打开下一层，右边画一个箭头。 */
  opensMore?: boolean
  disabled?: boolean
  trailing?: ReactNode
  onSelect?(): void
}

export function MenuRow({ icon, label, hint, accentHint, opensMore, disabled, trailing, onSelect }: MenuRowProps) {
  return (
    <button type="button" role="menuitem" className="xm-menu-row" aria-disabled={disabled || undefined} onClick={disabled ? undefined : onSelect}>
      <Icon name={icon} size={18} />
      <span className="xm-nowrap">{label}</span>
      <span className="xm-spacer" />
      {hint !== undefined && <span className={classNames('xm-menu-hint', accentHint && 'accent')}>{hint}</span>}
      {trailing}
      {opensMore && <Icon name="chevron-right" size={15} className="xm-menu-chevron" />}
    </button>
  )
}
