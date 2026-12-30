import { useState, type FormEvent, type ReactNode } from 'react'
import { Avatar } from '../ui/Avatar'
import { Button } from '../ui/controls'
import { Dialog } from '../ui/Dialog'
import { Field } from '../ui/Field'
import { ProblemCode } from '../ui/ProblemCode'

type ReloginDialogProps = {
  name: string
  avatarUrl?: string
  accountLabel: string
  draftNotice?: string
  error?: string
  problemCode?: string
  highlightBox?: boolean
  children?: ReactNode
  /** 跟在那句错误后面的按钮。 */
  errorAction?: { readonly label: string; onSelect(): void }
  busy?: boolean
  onSubmit(value: string): void
} & (
  | { onForgotPassword(): void; onSwitchAccount(): void }
  | { verifying: boolean; onBackToUpdate(): void }
)

/** 普通重登不能关。由更新框打开时，只能回到更新框。 */
export function ReloginDialog(props: ReloginDialogProps) {
  const { name, avatarUrl, accountLabel, draftNotice, error, problemCode, highlightBox, errorAction, busy, onSubmit, children } = props
  const verifying = 'verifying' in props && props.verifying
  const [value, setValue] = useState('')

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (value && !busy) onSubmit(value)
  }

  return (
    <Dialog label="重新登录" width={440} topPercent={23.34} className="xm-relogin">
      <form onSubmit={submit}>
        <div className="xm-relogin-account">
          <Avatar name={name} imageUrl={avatarUrl} size={46} />
          <div><h2>{verifying ? '两步验证' : '登录已过期'}</h2><span>{accountLabel}</span></div>
        </div>
        <Field
          data-autofocus
          password={!verifying}
          icon="lock"
          label={verifying ? '验证码或备用码' : '密码'}
          autoComplete={verifying ? 'one-time-code' : 'current-password'}
          disabled={busy}
          value={value}
          feedback={error ? {
            kind: 'error',
            highlightBox,
            content: <>
              {error}
              {errorAction && <button type="button" className="xm-link" onClick={errorAction.onSelect}>{errorAction.label}</button>}
              <ProblemCode code={problemCode} />
            </>,
          } : undefined}
          action={'onForgotPassword' in props && <button type="button" className="xm-link" disabled={busy} onClick={props.onForgotPassword}>忘记密码？</button>}
          onValueChange={setValue}
        />
        <p>{draftNotice ?? '当前页面与未发送的内容会保留'}</p>
        <div className="xm-dialog-actions">
          {'onBackToUpdate' in props
            ? <Button disabled={busy} onClick={props.onBackToUpdate}>返回更新</Button>
            : <Button disabled={busy} onClick={props.onSwitchAccount}>切换账号</Button>}
          <Button variant="primary" type="submit" disabled={busy} aria-busy={busy || undefined}>{busy ? '正在登录' : '登录'}</Button>
        </div>
      </form>
      {children}
    </Dialog>
  )
}
