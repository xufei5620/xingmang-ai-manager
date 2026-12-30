import { useRef, useState } from 'react'
import type { AccountDomainService, AccountSessionSnapshot } from '../../../core/index'
import { useAccountLeave } from '../../app/account-leave'
import { ReloginDialog } from '../../app/ReloginDialog'
import { describeSupportAfterRelogin, useSupportWarning } from '../../pages/account/SupportDraftWarning'
import { buildLoginNetworkError } from '../../pages/login/login-state'
import type { LoginErrorState } from '../../pages/login/types'
import { readXingmangUiBridge } from '../bridge'
import { useLatestRequest } from '../latest-request'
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

/** 必须更新时只能续上这一位，不能离开更新框去普通登录页。 */
interface UpdateReloginProps extends Pick<HostReloginProps, 'account' | 'name' | 'accountLabel' | 'onSignedIn'> {
  onBackToUpdate(): void
}

export function HostRelogin(props: HostReloginProps | UpdateReloginProps) {
  const { account, name, accountLabel, onSignedIn } = props
  const [verifying, setVerifying] = useState(false)
  const [busy, setBusy] = useState(false)
  const submitting = useRef(false)
  const request = useLatestRequest()
  const [error, setError] = useState<LoginErrorState | null>()
  const network = useLoginNetworkDialog(readXingmangUiBridge()?.domains)
  const { pending } = useSupportWarning()
  const { guard, question } = useAccountLeave('none')

  // 正在核对密码时不走开，免得刚续上又被带去登录页。要不要提醒由外壳连别的草稿一起问。
  function leave(proceed: () => void): void {
    if (!submitting.current) guard(proceed)
  }

  async function submit(value: string) {
    if (submitting.current) return
    submitting.current = true
    const current = request.begin()
    setBusy(true)
    setError(undefined)
    const result = verifying
      ? await account.submitTwoFactorCode({ twoFactorCode: value.trim() }).catch(() => undefined)
      : await account.reauthenticate({ loginPassword: value }).catch(() => undefined)
    // 新会话的通知可能先关掉弹窗，随后才到的旧快照不能再交给外壳。
    if (!current()) return
    submitting.current = false
    setBusy(false)
    if (!result) {
      setError(typeof navigator !== 'undefined' && navigator.onLine === false
        ? buildLoginNetworkError('', 'pwd')
        : { message: '登录失败，请重试', highlightBox: false })
    } else if (!result.ok) {
      const { code, actionHint, problemCode } = result.error
      if (code === 'TWO_FACTOR_EXPIRED') setVerifying(false)
      setError(!verifying && code === 'INVALID_CREDENTIALS' && actionHint !== 'restart-app'
        ? { message: '密码错误', problemCode }
        : describeFailure(result.error, verifying ? 'c6' : 'pwd').error)
    } else if (!('status' in result.data)) onSignedIn(result.data)
    else if (result.data.status === 'authenticated') onSignedIn(result.data.session)
    else if ('onBackToUpdate' in props) setVerifying(true)
    else guard(props.onTwoFactor)
  }

  const action = error?.action
  const errorAction = action?.kind === 'restart-app' && 'onRestartApp' in props
    ? { label: action.label, onSelect: props.onRestartApp }
    : action?.kind === 'network-settings' ? { label: action.label, onSelect: network.show } : undefined

  return (
    <>
      <ReloginDialog
        key={verifying ? 'code' : 'password'}
        name={name}
        accountLabel={accountLabel}
        draftNotice={'onBackToUpdate' in props ? '画布原稿仍在。登录后，请在更新框里再次确认更新。' : pending && describeSupportAfterRelogin(pending)}
        busy={busy}
        error={error?.message}
        problemCode={error?.problemCode}
        highlightBox={error?.highlightBox}
        errorAction={errorAction}
        onSubmit={(value) => void submit(value)}
        {...('onBackToUpdate' in props ? {
          verifying,
          onBackToUpdate: () => {
            if (submitting.current) return
            if (verifying) void account.cancelTwoFactorLogin().catch(() => undefined)
            props.onBackToUpdate()
          },
        } : {
          onForgotPassword: () => leave(props.onForgotPassword),
          onSwitchAccount: () => leave(props.onSwitchAccount),
        })}
      >
        {/* 用重登弹窗自己的嵌套层，外壳的提示条不能改变两个弹窗的先后顺序。 */}
        {network.notice}
        {network.dialog}
      </ReloginDialog>
      {question}
    </>
  )
}
