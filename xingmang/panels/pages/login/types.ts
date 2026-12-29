import type { ReactNode } from 'react'
import type { DesktopPlatform } from '../../app/types'

export type LoginSite = 'xingmang' | 'legacy'

export type LoginStep = 'in' | 'code' | 'bak' | 'fp' | 'lnk' | 'npw' | 'new'

export type LoginAuthMode = 'pwd' | 'code' | 'reg'

export type LoginFieldId = 'u' | 'pwd' | 'c6' | 'nm' | 'npw' | 'iv' | 'lnk' | 'bk'

export type LoginBirdPreset = 'owl' | 'crane' | 'pink' | 'mail' | 'news' | 'tidy'

export type LoginPalMood = 'free' | 'good' | 'bad'

export type LoginErrorActionKind = 'forgot-password' | 'switch-to-code' | 'resend-code' | 'open-website' | 'restart-app' | 'network-settings'

export interface LoginErrorAction {
  readonly label: string
  readonly kind: LoginErrorActionKind
  readonly external?: boolean
}

export interface LoginErrorState {
  readonly message: string
  readonly problemCode?: string
  readonly field?: Exclude<LoginFieldId, 'iv'>
  /** 缺省为 true，红框高亮输入框；网络中断与历史账号两步验证可设为 false。 */
  readonly highlightBox?: boolean
  readonly action?: LoginErrorAction
}

export interface LoginInlineHint {
  readonly kind: 'registered' | 'registered-unlogged'
  readonly message: string
}

export interface LoginSavedAccount {
  readonly id: string
  readonly name: string
  readonly accountLabel: string
  readonly avatarUrl?: string
  readonly presetBird?: LoginBirdPreset
}

export interface LoginLegalSection {
  readonly heading: string
  readonly body: string
}

export interface LoginLegalDocument {
  readonly id: 'terms' | 'privacy'
  readonly title: string
  readonly updatedLabel: string
  readonly sections: ReadonlyArray<LoginLegalSection>
}

export interface LoginInitialState {
  readonly step?: LoginStep
  readonly mode?: LoginAuthMode
  readonly email?: string
  readonly username?: string
  readonly inviteCode?: string | null
  readonly codePurpose?: '' | 'fp' | '2fa'
  readonly code?: string
  readonly verifyingCode?: boolean
  readonly resendCooldownSeconds?: number
  readonly resetToken?: string
  readonly savedPassword?: boolean
  /** 仅用于预览稿展示的虚拟圆点个数，不包含任何明文字符。 */
  readonly previewDraftDots?: number
  readonly rememberPassword?: boolean
  readonly showSavedAccounts?: boolean
  readonly hint?: LoginInlineHint
  readonly error?: LoginErrorState | null
  readonly initialFocus?: LoginFieldId
}

export interface LoginSubmitPayload {
  readonly site: LoginSite
  readonly step: LoginStep
  readonly mode: LoginAuthMode
  readonly identifier: string
  readonly password: string
  readonly code: string
  readonly username: string
  readonly inviteCode: string
  readonly backupCode: string
  readonly resetToken: string
  readonly rememberPassword: boolean
  readonly useSavedPassword: boolean
}

export interface LoginActionResult {
  readonly ok?: boolean
  readonly nextStep?: LoginStep
  readonly nextMode?: LoginAuthMode
  readonly codePurpose?: '' | 'fp' | '2fa'
  readonly hint?: LoginInlineHint
  readonly error?: LoginErrorState | null
  readonly toast?: string
  readonly clearSavedPassword?: boolean
  readonly startResendCooldown?: boolean
  readonly focusField?: LoginFieldId
  readonly prefillUsername?: string
}

export interface LoginPageProps {
  /** 登录所属站点，默认星芒；与历史账号互相隔离、不出现对方名称。 */
  readonly site?: LoginSite
  readonly platform?: DesktopPlatform
  readonly passwordMinLength?: number
  readonly passwordMaxLength?: number
  /** 是否开启邮箱验证码登录方式（控制 5 张验证码方式画面，默认关闭）。 */
  readonly codeLoginEnabled?: boolean
  readonly dark?: boolean
  readonly initialState?: LoginInitialState
  readonly savedAccounts?: ReadonlyArray<LoginSavedAccount>
  readonly returningAccountName?: string
  readonly legalDocuments?: ReadonlyArray<LoginLegalDocument>
  readonly submitting?: boolean
  readonly verifyingCode?: boolean
  onReturnToAccount?(): void
  /** 两步验证没输完就返回：这次登录不算了。 */
  onLeaveTwoFactor?(): void
  onContactSupport?(): void
  onReturnToClassic?(): Promise<LoginActionResult | 'cancelled'>
  onOpenNetworkSettings?(): void
  readonly networkNotice?: ReactNode
  /** 点了「重新打开星芒」。 */
  onRestartApp?(): void
  onOpenWebsite?(purpose: 'reset-password' | 'two-factor' | 'mailbox' | 'terms' | 'privacy', email?: string): void
  onPasteResetLink?(): Promise<string | null> | string | null
  onSelectSavedAccount?(accountId: string): LoginActionResult | Promise<LoginActionResult>
  onSubmit?(payload: LoginSubmitPayload): LoginActionResult | Promise<LoginActionResult>
  onSendCode?(email: string, purpose: 'login' | 'register' | 'reset'): LoginActionResult | Promise<LoginActionResult>
  onVerifyCode?(code: string, purpose: 'login' | 'two-factor' | 'reset'): LoginActionResult | Promise<LoginActionResult>
  onSkipSetPassword?(): LoginActionResult | Promise<LoginActionResult>
  onNotify?(message: string): void
}
