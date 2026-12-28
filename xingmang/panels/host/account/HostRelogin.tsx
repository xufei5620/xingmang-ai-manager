import { useState } from 'react'
import type { AccountDomainService, AccountSessionSnapshot } from '../../../core/index'
import { useAccountLeave } from '../../app/account-leave'
import { ReloginDialog } from '../../app/ReloginDialog'
import { LeaveUnsavedDialog } from '../../pages/account/LeaveUnsavedDialog'
import { describeSupportAfterRelogin, useSupportWarning } from '../../pages/account/SupportDraftWarning'
import { restartAppLabel } from './login-actions'

export interface HostReloginProps {
  readonly account: AccountDomainService
  readonly name: string
  readonly accountLabel: string
  onSignedIn(session: AccountSessionSnapshot): void
  /** 密码对了，还要验证码：去登录页接着输。 */
  onTwoFactor(): void
  onForgotPassword(): void
  onSwitchAccount(): void
  onRestartApp(): void
}

export function HostRelogin({ account, name, accountLabel, onSignedIn, onTwoFactor, onForgotPassword, onSwitchAccount, onRestartApp }: HostReloginProps) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<{ message: string; problemCode?: string; restartNeeded?: boolean }>()
  const { pending } = useSupportWarning()
  const { guard, question } = useAccountLeave('none')
  const [leaving, setLeaving] = useState<{ proceed(): void; switching: boolean }>()
  if (leaving && !pending) setLeaving(undefined)

  // 原地续登不用问。去登录页后能改登别的账号，退出这一页前先提醒。
  function leave(proceed: () => void, switching = false) {
    guard(() => {
      if (pending) setLeaving({ proceed, switching })
      else proceed()
    })
  }

  async function submit(loginPassword: string) {
    setBusy(true)
    setError(undefined)
    const result = await account.reauthenticate({ loginPassword }).catch(() => undefined)
    setBusy(false)
    if (!result) setError({ message: '登录失败，请重试' })
    else if (!result.ok) {
      const { code, customerMessage, actionHint, problemCode } = result.error
      setError({
        message: code === 'INVALID_CREDENTIALS' ? '密码错误' : customerMessage,
        problemCode,
        restartNeeded: actionHint === 'restart-app',
      })
    }
    else if (result.data.status === 'authenticated') onSignedIn(result.data.session)
    else leave(onTwoFactor)
  }

  return (
    <>
      <ReloginDialog
        name={name}
        accountLabel={accountLabel}
        draftNotice={pending && describeSupportAfterRelogin(pending)}
        busy={busy}
        error={error?.message}
        problemCode={error?.problemCode}
        errorAction={error?.restartNeeded ? { label: restartAppLabel, onSelect: onRestartApp } : undefined}
        onSubmit={(password) => void submit(password)}
        onForgotPassword={() => leave(onForgotPassword)}
        onSwitchAccount={() => leave(onSwitchAccount, true)}
      />
      {leaving && pending && (
        <LeaveUnsavedDialog
          switching={leaving.switching}
          unsavedBoardCount={0}
          supportDraft={pending}
          onLeave={() => {
            setLeaving(undefined)
            leaving.proceed()
          }}
          onClose={() => setLeaving(undefined)}
        />
      )}
      {question}
    </>
  )
}
