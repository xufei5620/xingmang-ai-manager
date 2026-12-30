import { useEffect, useMemo, useState } from 'react'
import type { AccountSessionSnapshot } from '../../../core/index'
import { LoginPage } from '../../pages/login/LoginPage'
import type { LoginInitialState, LoginSavedAccount } from '../../pages/login/types'
import type { UiWindowLinkTarget, XingmangUiBridgeApi } from '../bridge'
import type { HostUiState } from '../host-state'
import { useLoginNetworkDialog } from './LoginNetworkDialog'
import { createLoginActions, describeFailure } from './login-actions'

export type LeftRelogin = 'switch-account' | 'forgot-password' | 'code'

export interface HostLoginProps {
  readonly bridge: XingmangUiBridgeApi
  readonly host: HostUiState
  /** 从“登录已过期”过来的，按客户最后一次选择打开。 */
  readonly startAt?: LeftRelogin
  /** 登录着别的账号时来登这一个；空的是要加一个新账号。不给就是照上次那个账号填。 */
  readonly signInAs?: string
  /** 登录着别的账号时才有：不登了，回到那个账号。 */
  readonly returnTo?: { readonly name: string; onReturn(): void }
  onSignedIn(session: AccountSessionSnapshot): void
  onNotify(text: string): void
  onOpenLink(target: UiWindowLinkTarget): void
  onRestartApp(): void
}

/** 登录页点“打开邮箱”以后说的那一句。 */
const mailboxOpenedText = '已在浏览器中打开邮箱'

interface LoginStart {
  readonly initialState: LoginInitialState
  readonly savedAccounts: readonly LoginSavedAccount[]
}

async function readLoginStart({ account }: XingmangUiBridgeApi, { capabilities, loginHint, loginMessage, pendingTwoFactor }: HostUiState, startAt: HostLoginProps['startAt'], signInAs: string | undefined): Promise<LoginStart> {
  if (signInAs !== undefined) {
    return { savedAccounts: [], initialState: { email: signInAs, rememberPassword: capabilities?.supportsRememberLogin ?? false } }
  }
  const [remembered, saved] = await Promise.all([
    account.getRememberedLogin().catch(() => undefined),
    capabilities?.supportsSavedAccountSwitch ? account.listSavedAccounts().catch(() => undefined) : undefined,
  ])
  const identifier = remembered?.ok ? remembered.data.identifier : null
  const savedAccounts = saved?.ok
    ? saved.data.filter(({ sessionExpired }) => !sessionExpired).map(({ savedAccountId, displayName, username }) => ({ id: savedAccountId, name: displayName?.trim() || username, accountLabel: username }))
    : []
  // 系统没让读本机存的登录信息（Mac 上点了「拒绝」）：一进来就说，不等客户填好再点一次才知道。
  const refused = saved && !saved.ok && saved.error.actionHint === 'restart-app' ? describeFailure(saved.error, 'pwd').error : null
  // 存着的密码是给存着的那个账号的，过期的是另一个账号时不能用。
  const useSaved = Boolean(remembered?.ok && remembered.data.hasStoredCredential && identifier && (loginHint === null || loginHint === identifier))
  // 取消验证后的会话通知可能还在路上。只有没指定入口时才续上未完成的验证。
  const entry = startAt ?? (pendingTwoFactor ? 'code' : undefined)
  return {
    savedAccounts,
    initialState: {
      email: loginHint ?? identifier ?? '',
      savedPassword: useSaved,
      showSavedAccounts: savedAccounts.length > 0,
      rememberPassword: capabilities?.supportsRememberLogin ?? false,
      error: refused ?? (loginMessage ? { message: loginMessage, highlightBox: false } : null),
      ...(entry === 'forgot-password' ? { step: 'fp' as const, error: null } : {}),
      ...(entry === 'code' ? { step: 'code' as const, error: null, codePurpose: '2fa' as const, initialFocus: 'c6' as const } : {}),
    },
  }
}

/** 在草稿确认框取消和从验证码页返回，都要释放主进程里未完成的登录。 */
export function cancelLoginCode(bridge: XingmangUiBridgeApi, onNotify: HostLoginProps['onNotify']): void {
  void bridge.account.cancelTwoFactorLogin()
    .then((result) => { if (result.ok && result.data.customerMessage) onNotify(result.data.customerMessage) })
    .catch(() => undefined)
}

export function HostLogin({ bridge, host, startAt, signInAs, returnTo, onSignedIn, onNotify, onOpenLink, onRestartApp }: HostLoginProps) {
  const [start, setStart] = useState<LoginStart>()
  const network = useLoginNetworkDialog(bridge.domains)
  const { capabilities } = host
  const site = capabilities?.accountKind ?? 'xingmang'
  const codeLoginEnabled = capabilities?.supportsVerificationCodeLogin ?? false
  const actions = useMemo(() => createLoginActions({ account: bridge.account, site, codeLoginEnabled, onSignedIn }), [bridge, site, codeLoginEnabled, onSignedIn])

  // 只在这一页出现时读一次：客户已经开始填了，后来的变化不能把他填的冲掉。
  const [opened] = useState(() => ({ bridge, host, startAt, signInAs }))
  useEffect(() => {
    let current = true
    void readLoginStart(opened.bridge, opened.host, opened.startAt, opened.signInAs).then((result) => {
      if (current) setStart(result)
    })
    return () => {
      current = false
    }
  }, [opened])

  function leaveTwoFactor(): void {
    cancelLoginCode(bridge, onNotify)
  }

  if (!start) return null
  // 与兜底页一样，地址只决定入口显隐。已登录时添加账号也会用到这个页面。
  const canReturnToClassic = !returnTo && !host.authenticated && typeof window !== 'undefined'
    && new URLSearchParams(window.location.search).get('classic') === '1'
  const login = (
    <LoginPage
      {...actions}
      site={site}
      platform={host.platform}
      dark={host.theme === 'dark'}
      passwordMinLength={capabilities?.passwordMinLength}
      passwordMaxLength={capabilities?.passwordMaxLength}
      codeLoginEnabled={codeLoginEnabled}
      initialState={start.initialState}
      savedAccounts={start.savedAccounts}
      returningAccountName={returnTo?.name}
      onReturnToAccount={returnTo && (() => {
        leaveTwoFactor()
        returnTo.onReturn()
      })}
      onLeaveTwoFactor={leaveTwoFactor}
      // 各家邮箱的网址不在允许打开的名单里，先请客户自己打开。
      onNotify={(text) => onNotify(text === mailboxOpenedText ? '请在浏览器中打开邮箱查看' : text)}
      onRestartApp={onRestartApp}
      onReturnToClassic={canReturnToClassic ? async () => {
        const result = await bridge.recovery.returnToClassic().catch(() => null)
        if (result?.ok && !result.data.restarting) return 'cancelled'
        return { toast: result?.ok ? '正在切回经典界面' : '未切回经典界面，请重试' }
      } : undefined}
      onOpenNetworkSettings={network.show}
      networkNotice={network.notice}
      onContactSupport={() => onOpenLink('support')}
      onOpenWebsite={(purpose) => {
        if (purpose !== 'mailbox') onOpenLink(purpose === 'terms' || purpose === 'privacy' ? purpose : 'account-website')
      }}
    />
  )
  return (
    <>
      {login}
      {network.dialog}
    </>
  )
}
