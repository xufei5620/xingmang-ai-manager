import { useState } from 'react'
import type { AccountDomainService, AccountSessionSnapshot } from '../../../core/index'
import { useAccountLeave } from '../../app/account-leave'
import { ReloginDialog } from '../../app/ReloginDialog'
import { describeSupportAfterRelogin, useSupportWarning } from '../../pages/account/SupportDraftWarning'
import { buildLoginNetworkError } from '../../pages/login/login-state'
import type { LoginErrorState } from '../../pages/login/types'
import { readXingmangUiBridge } from '../bridge'
import { useLoginNetworkDialog } from './LoginNetworkDialog'
import { describeFailure } from './login-actions'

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
  const [error, setError] = useState<LoginErrorState | null>()
  const network = useLoginNetworkDialog(readXingmangUiBridge()?.domains)
  const { pending } = useSupportWarning()
  const { guard, question } = useAccountLeave('none')

  async function submit(loginPassword: string) {
    setBusy(true)
    setError(undefined)
    const result = await account.reauthenticate({ loginPassword }).catch(() => undefined)
    setBusy(false)
    if (!result) {
      setError(typeof navigator !== 'undefined' && navigator.onLine === false
        ? buildLoginNetworkError('', 'pwd')
        : { message: '登录失败，请重试', highlightBox: false })
    } else if (!result.ok) {
      const { code, actionHint, problemCode } = result.error
      setError(code === 'INVALID_CREDENTIALS' && actionHint !== 'restart-app'
        ? { message: '密码错误', problemCode }
        : describeFailure(result.error, 'pwd').error)
    } else if (result.data.status === 'authenticated') onSignedIn(result.data.session)
    else guard(onTwoFactor)
  }

  const action = error?.action
  const errorAction = action?.kind === 'restart-app'
    ? { label: action.label, onSelect: onRestartApp }
    : action?.kind === 'network-settings' ? { label: action.label, onSelect: network.show } : undefined

  return (
    <>
      <ReloginDialog
        name={name}
        accountLabel={accountLabel}
        draftNotice={pending && describeSupportAfterRelogin(pending)}
        busy={busy}
        error={error?.message}
        problemCode={error?.problemCode}
        highlightBox={error?.highlightBox}
        errorAction={errorAction}
        onSubmit={(password) => void submit(password)}
        onForgotPassword={() => guard(onForgotPassword)}
        onSwitchAccount={() => guard(onSwitchAccount)}
      >
        {/* 用重登弹窗自己的嵌套层，外壳的提示条不能改变两个弹窗的先后顺序。 */}
        {network.notice}
        {network.dialog}
      </ReloginDialog>
      {question}
    </>
  )
}
