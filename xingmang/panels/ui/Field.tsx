import { useId, useState, type InputHTMLAttributes, type ReactNode } from 'react'
import { classNames } from './class-names'
import { IconButton } from './controls'
import { Icon, type IconName } from './Icon'

interface FieldProps extends Omit<InputHTMLAttributes<HTMLInputElement>, 'type' | 'onChange'> {
  icon: IconName
  label: string
  /** 名字右边的链接，例如“忘记密码？”。 */
  action?: ReactNode
  error?: string
  password?: boolean
  onValueChange(value: string): void
}

/** 带名字、图标和出错提示的输入框。出错那一行的位置一直留着，免得提示出来时下面的按钮跳一下。 */
export function Field({ icon, label, action, error, password, onValueChange, ...input }: FieldProps) {
  const [revealed, setRevealed] = useState(false)
  const id = useId()
  return (
    <div className="xm-field">
      <div className="xm-field-label"><label htmlFor={id}>{label}</label>{action}</div>
      <div className={classNames('xm-field-box', error && 'invalid')}>
        <Icon name={icon} size={18} />
        <input
          id={id}
          type={password && !revealed ? 'password' : 'text'}
          aria-invalid={Boolean(error)}
          aria-describedby={`${id}-error`}
          onChange={(event) => onValueChange(event.target.value)}
          {...input}
        />
        {password && <IconButton icon={revealed ? 'eye-off' : 'eye'} label={revealed ? '隐藏密码' : '显示密码'} onClick={() => setRevealed(!revealed)} />}
      </div>
      <div className="xm-field-error" id={`${id}-error`} role="alert">{error}</div>
    </div>
  )
}
