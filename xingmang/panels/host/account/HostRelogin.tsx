import { useState } from 'react'
import type { AccountDomainService, AccountSessionSnapshot } from '../../../core/index'
import { useAccountLeave } from '../../app/account-leave'
import { ReloginDialog } from '../../app/ReloginDialog'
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
  const { guard, question } = useAccountLeave('none')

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
    else guard(onTwoFactor)
  }

  return (
    <>
      <ReloginDialog name={name} accountLabel={accountLabel} busy={busy} error={error} errorAction={restartNeeded ? { label: restartAppLabel, onSelect: onRestartApp } : undefined} onSubmit={(password) => void submit(password)} onForgotPassword={() => guard(onForgotPassword)} onSwitchAccount={() => guard(onSwitchAccount)} />
      {question}
    </>
  )
}
