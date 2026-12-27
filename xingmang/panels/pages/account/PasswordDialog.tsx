import { useEffect, useState, type ReactNode } from 'react'
import { computeRemainingCooldownSeconds, isPasswordLengthValid, measurePasswordLength, resolveMailboxLabel, resolvePasswordLengthBounds } from '../login/login-state'
import { SettingsSubdialog } from '../settings/SettingsSubdialog'
import { useSettingsAction, type SettingsActionResult } from '../settings/use-settings-action'
import { classNames } from '../../ui/class-names'
import { Button } from '../../ui/controls'
import { Field } from '../../ui/Field'
import { Icon } from '../../ui/Icon'
import { describeReloginAfterChange, describeResetLinkProblem, findPasswordProblem, readResetLink } from './account-state'
import type { AccountProfile } from './types'
import './account.css'

export type PasswordStep = 'current' | 'mail' | 'link'

export interface PasswordDialogProps {
  profile: Pick<AccountProfile, 'kind' | 'email' | 'hasPassword'>
  minLength?: number
  maxLength?: number
  /** 别的已登录设备的名字。没读到就不给，画面不写会影响谁。 */
  otherDeviceNames?: ReadonlyArray<string>
  /** 预览和用例里直接从某一步开始。 */
  initialStep?: PasswordStep
  /** 上一封邮件是什么时候发的，关掉再开也接着算。 */
  resendAvailableAt?: number | null
  onChangePassword(current: string, next: string): Promise<SettingsActionResult>
  /** 找回密码后新密码没设上，账号眼下只认一串临时密码：不问当前密码，直接设新的。内容由主进程写进剪贴板，界面拿不到。 */
  temporaryPassword?: { onCopy(): Promise<SettingsActionResult> }
  /** 历史账号没有，那边在官网重置。 */
  onSendResetMail?(): Promise<SettingsActionResult>
  /** `link` 是认出来的那一条，是不是本站的、过没过期由主进程和账号服务判断。 */
  onResetPassword?(link: string, next: string): Promise<SettingsActionResult>
  onOpenMailbox?(): void
  onOpenWebsite?(): void
  onReadClipboard?(): Promise<string>
  onClose(): void
}

const resendSeconds = 60

function PasswordRule({ value, minLength, maxLength }: { value: string; minLength?: number; maxLength?: number }) {
  const bounds = resolvePasswordLengthBounds(minLength, maxLength)
  const valid = isPasswordLengthValid(value, minLength, maxLength)
  const tooLong = measurePasswordLength(value) > bounds.maxLength
  return (
    <div className={classNames('account-password-rule', valid && 'ok', tooLong && 'no')}>
      <Icon name={valid ? 'circle-check' : 'circle'} size={16} />{tooLong ? `最多 ${bounds.maxLength} 个字符` : `${bounds.minLength}–${bounds.maxLength} 个字符`}
    </div>
  )
}

function useRemainingSeconds(availableAt: number | null): number {
  const [now, setNow] = useState(() => Date.now())
  const remaining = computeRemainingCooldownSeconds(availableAt, now)
  useEffect(() => {
    if (!remaining) return undefined
    const timer = window.setInterval(() => setNow(Date.now()), 500)
    return () => window.clearInterval(timer)
  }, [remaining])
  // 刚发出去的那一下，上面记的“现在”还是旧的，不封顶会多出一秒。
  return Math.min(remaining, resendSeconds)
}

export function PasswordDialog(props: PasswordDialogProps) {
  const { profile, minLength, maxLength, onSendResetMail, onResetPassword, onOpenWebsite } = props
  const { temporaryPassword } = props
  const title = temporaryPassword ? '设置新密码' : profile.hasPassword ? '修改密码' : '设置密码'
  const [shownStep, setStep] = useState<PasswordStep>(props.initialStep ?? (profile.hasPassword ? 'current' : 'mail'))
  // 重置到一半才变成临时密码的，链接已经用完，回到直接设新密码这一步。
  const step = temporaryPassword ? 'current' : shownStep
  const [current, setCurrent] = useState('')
  const [next, setNext] = useState('')
  const [mailText, setMailText] = useState('')
  const [link, setLink] = useState('')
  const [error, setError] = useState<{ field: 'current' | 'next' | 'link'; message: string }>()
  const [availableAt, setAvailableAt] = useState(props.resendAvailableAt ?? null)
  const remaining = useRemainingSeconds(availableAt)
  const { pending, run } = useSettingsAction()
  /** 正在存的那一份不能再改，不然存下的跟客户最后填的不是一份。复制临时密码、发邮件不算。 */
  const [saving, setSaving] = useState(false)
  const canUseMail = Boolean(onSendResetMail && onResetPassword && profile.email)
  const relogin = describeReloginAfterChange(profile.kind, props.otherDeviceNames)
  const waitingForLink = step === 'link' && !link

  function readMail(text: string) {
    setMailText(text)
    const reading = readResetLink(text)
    if (reading.status === 'found') {
      setLink(reading.link)
      setError(undefined)
      return
    }
    const message = text.trim().length > 5 ? describeResetLinkProblem(reading) : undefined
    setError(message ? { field: 'link', message } : undefined)
  }

  async function sendMail(field: 'current' | 'link') {
    if (!onSendResetMail) return
    setError(undefined)
    const result = await run(onSendResetMail)
    if (!result) return
    if (!result.ok) {
      setError({ field, message: result.message })
      return
    }
    setAvailableAt(Date.now() + resendSeconds * 1000)
    setLink('')
    setMailText('')
    setStep('link')
  }

  async function submit() {
    if (step === 'mail') {
      await sendMail('link')
      return
    }
    if (waitingForLink) {
      setError({ field: 'link', message: describeResetLinkProblem(readResetLink(mailText)) ?? '请粘贴邮件中的重置链接' })
      return
    }
    const problem = findPasswordProblem({ current: step === 'current' && !temporaryPassword ? current : undefined, next, minLength, maxLength })
    if (problem) {
      setError(problem)
      return
    }
    setSaving(true)
    const result = await run(() => step === 'current' ? props.onChangePassword(current, next) : onResetPassword ? onResetPassword(link, next) : Promise.reject(new Error('missing reset handler')))
    setSaving(false)
    if (!result) return
    if (result.ok) {
      props.onClose()
      return
    }
    // 链接过期或用过了，要回去换一条，光在密码那一格报错客户没有出路。
    if (result.field === 'link') setLink('')
    setError({ field: result.field === 'current' || result.field === 'link' ? result.field : 'next', message: result.message })
  }

  async function copyTemporary() {
    if (!temporaryPassword) return
    const result = await run(temporaryPassword.onCopy)
    setError(result && !result.ok ? { field: 'next', message: result.message } : undefined)
  }

  async function paste() {
    const text = await props.onReadClipboard?.().catch(() => '')
    if (text) readMail(text)
    else setError({ field: 'link', message: '未能读取剪贴板，请直接在框中粘贴' })
  }

  const useCurrent = profile.hasPassword && (
    <button type="button" className="xm-link account-use-current" onClick={() => {
      setStep('current')
      setError(undefined)
    }}>使用当前密码</button>
  )

  function renderForgot(): ReactNode {
    if (profile.kind === 'legacy') return onOpenWebsite && <button type="button" className="xm-link" onClick={onOpenWebsite}>在官网重置密码<Icon name="arrow-up-right" size={15} /></button>
    return canUseMail && <button type="button" className="xm-link" disabled={pending} onClick={() => remaining > 0 ? setStep('link') : void sendMail('current')}>忘记密码？</button>
  }

  if (step === 'mail') {
    return (
      <SettingsSubdialog label={title} width={440} top={190} className="account-password-dialog" onClose={props.onClose} onSubmit={() => void submit()} footer={<><span className="xm-spacer" /><Button variant="quiet" onClick={props.onClose}>取消</Button><Button variant="primary" type="submit" disabled={pending || !canUseMail}>发送邮件</Button></>}>
        <h2>{title}</h2>
        <p className="account-mail-note">重置链接将发送至 <b>{profile.email}</b></p>
        <div className="xm-field-error" role="alert">{error?.message}</div>
      </SettingsSubdialog>
    )
  }
  if (waitingForLink) {
    return (
      <SettingsSubdialog label={title} width={440} top={190} className="account-password-dialog" onClose={props.onClose} onSubmit={() => void submit()}>
        <h2>{title}</h2>
        <p className="account-mail-note">邮件已发送至 <b>{profile.email}</b><br />请复制邮件中的重置链接，不要直接打开</p>
        <div className={classNames('account-link-box', error?.field === 'link' && 'invalid')}>
          <textarea data-autofocus autoFocus aria-label="邮件里的链接" aria-invalid={error?.field === 'link'} spellCheck={false} placeholder="粘贴重置链接或邮件全文" value={mailText} onChange={(event) => readMail(event.target.value)} />
          {props.onReadClipboard && <Button onClick={() => void paste()}><Icon name="clipboard-paste" size={16} />粘贴</Button>}
        </div>
        <div className="xm-field-error" role="alert">{error?.field === 'link' ? error.message : undefined}</div>
        <div className="account-resend">
          {remaining > 0 ? <span>{remaining} 秒后可重新发送</span> : <button type="button" className="xm-link" disabled={pending} onClick={() => void sendMail('link')}>重新发送</button>}
          <span className="xm-spacer" />
          {props.onOpenMailbox && profile.email && <button type="button" className="xm-link" onClick={props.onOpenMailbox}>{resolveMailboxLabel(profile.email)}<Icon name="arrow-up-right" size={15} /></button>}
        </div>
        {useCurrent}
      </SettingsSubdialog>
    )
  }
  return (
    <SettingsSubdialog
      label={title}
      width={440}
      top={190}
      className="account-password-dialog"
      onClose={props.onClose}
      onSubmit={() => void submit()}
      footer={<><span className="xm-spacer" /><Button variant="quiet" onClick={props.onClose}>取消</Button><Button variant="primary" className="account-password-save" type="submit" disabled={pending}>保存</Button></>}
    >
      <h2>{title}</h2>
      {temporaryPassword
        ? <p className="account-mail-note">原密码已失效，请重新设置密码。无法设置时，可用临时密码登录<br /><button type="button" className="xm-link" disabled={pending} onClick={() => void copyTemporary()}><Icon name="copy" size={15} />复制临时密码</button></p>
        : step === 'link'
        ? <div className="account-link-ready" role="status"><Icon name="circle-check" size={18} />已识别重置链接</div>
        : (
          <Field
            data-autofocus
            password
            icon="lock"
            label="当前密码"
            autoComplete="current-password"
            readOnly={saving}
            value={current}
            action={renderForgot()}
            error={error?.field === 'current' ? error.message : undefined}
            onValueChange={(value) => {
              setCurrent(value)
              setError(undefined)
            }}
          />
        )}
      <Field
        password
        autoFocus={step === 'link' || temporaryPassword !== undefined}
        icon="lock"
        label="新密码"
        autoComplete="new-password"
        readOnly={saving}
        value={next}
        reserveFeedbackSpace={false}
        error={error?.field === 'next' ? error.message : undefined}
        onValueChange={(value) => {
          setNext(value)
          setError(undefined)
        }}
      />
      {error?.field !== 'next' && <PasswordRule value={next} minLength={minLength} maxLength={maxLength} />}
      {relogin && <p className="account-relogin">{relogin}</p>}
    </SettingsSubdialog>
  )
}
