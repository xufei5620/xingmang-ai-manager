import { useState, type FormEvent, type ReactNode } from 'react'
import { Avatar } from '../ui/Avatar'
import { Button } from '../ui/controls'
import { Dialog } from '../ui/Dialog'
import { Field } from '../ui/Field'
import { ProblemCode } from '../ui/ProblemCode'

interface ReloginDialogProps {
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
  onSubmit(password: string): void
  onForgotPassword(): void
  onSwitchAccount(): void
}

/** 没有关闭按钮，也不能按 Esc：不重新登录什么都用不了，出路是登录或切换账号。 */
export function ReloginDialog({ name, avatarUrl, accountLabel, draftNotice, error, problemCode, highlightBox, errorAction, busy, onSubmit, onForgotPassword, onSwitchAccount, children }: ReloginDialogProps) {
  const [password, setPassword] = useState('')

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (password && !busy) onSubmit(password)
  }

  return (
    <Dialog label="重新登录" width={440} topPercent={23.34} className="xm-relogin">
      <form onSubmit={submit}>
        <div className="xm-relogin-account">
          <Avatar name={name} imageUrl={avatarUrl} size={46} />
          <div><h2>登录已过期</h2><span>{accountLabel}</span></div>
        </div>
        <Field
          data-autofocus
          password
          icon="lock"
          label="密码"
          autoComplete="current-password"
          disabled={busy}
          value={password}
          feedback={error ? {
            kind: 'error',
            highlightBox,
            content: <>
              {error}
              {errorAction && <button type="button" className="xm-link" onClick={errorAction.onSelect}>{errorAction.label}</button>}
              <ProblemCode code={problemCode} />
            </>,
          } : undefined}
          action={<button type="button" className="xm-link" disabled={busy} onClick={onForgotPassword}>忘记密码？</button>}
          onValueChange={setPassword}
        />
        <p>{draftNotice ?? '当前页面与未发送的内容会保留'}</p>
        <div className="xm-dialog-actions">
          <Button disabled={busy} onClick={onSwitchAccount}>切换账号</Button>
          <Button variant="primary" type="submit" disabled={busy} aria-busy={busy || undefined}>{busy ? '正在登录' : '登录'}</Button>
        </div>
      </form>
      {children}
    </Dialog>
  )
}
