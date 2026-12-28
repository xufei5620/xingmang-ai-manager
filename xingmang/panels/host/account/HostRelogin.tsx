import { useState } from 'react'
import type { AccountDomainService, AccountSessionSnapshot } from '../../../core/index'
import { ReloginDialog } from '../../app/ReloginDialog'
import { LeaveUnsavedDialog } from '../../pages/account/LeaveUnsavedDialog'
import { describeSupportAfterRelogin, useSupportWarning } from '../../pages/account/SupportDraftWarning'
import { offlineFailureMessage } from '../../pages/login/login-state'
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
  const [error, setError] = useState<string>()
  const [restartNeeded, setRestartNeeded] = useState(false)
  const { pending } = useSupportWarning()
  const [leaving, setLeaving] = useState<{ proceed(): void; switching: boolean }>()
  if (leaving && !pending) setLeaving(undefined)

  // 原地续登不用问。去登录页后能改登别的账号，退出这一页前先提醒。
  function leave(proceed: () => void, switching = false) {
    if (pending) setLeaving({ proceed, switching })
    else proceed()
  }

  async function submit(loginPassword: string) {
    setBusy(true)
    setError(undefined)
    setRestartNeeded(false)
    const result = await account.reauthenticate({ loginPassword }).catch(() => undefined)
    setBusy(false)
    if (!result) setError('登录失败，请重试')
    else if (!result.ok) {
      setError(result.error.code === 'INVALID_CREDENTIALS' ? '密码错误' : result.error.code === 'NETWORK_ERROR' ? offlineFailureMessage : result.error.customerMessage)
      setRestartNeeded(result.error.actionHint === 'restart-app')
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
        error={error}
        errorAction={restartNeeded ? { label: restartAppLabel, onSelect: onRestartApp } : undefined}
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
    </>
  )
}
