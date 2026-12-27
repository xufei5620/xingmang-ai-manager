import { useCallback, useEffect, useState } from 'react'
import type { AccountDomainService, AccountErrorCode, AccountProfileSnapshot, AccountSessionSnapshot } from '../../../../core/account-contract'
import type { UiResult } from '../../../../core/common'
import { AccountPage } from '../../../pages/account/AccountPage'
import { AvatarDialog } from '../../../pages/account/AvatarDialog'
import { PasswordDialog } from '../../../pages/account/PasswordDialog'
import { ResetCodeDialog } from '../../../pages/account/ResetCodeDialog'
import { SignOutDialog } from '../../../pages/account/SignOutDialog'
import type { AccountDevices } from '../../../pages/account/types'
import { useLeaveGuard } from '../../../pages/shared/unsaved-text'
import type { SettingsActionResult } from '../../../pages/settings/use-settings-action'
import { saveBeforeLeaving } from '../../unsaved-work'
import { defineSettingsPage, type HostSettingsProps } from '../define'
import { settle, useLoaded } from '../use-loaded'
import { toAvatar } from './avatar-image'
import { describeLastActive, describeLoginDevice } from './device-name'
import { SettingsState } from './SettingsState'
import { useSettingsDraft } from './settings-drafts'
import { useAvatar } from './use-avatar'

interface ProfileSource {
  readonly session: AccountSessionSnapshot
  readonly profile: AccountProfileSnapshot
  readonly remembered: boolean
}

const systemLabels = { windows: 'Windows', macos: 'macOS', linux: 'Linux' } as const

export async function readProfile(account: AccountDomainService): Promise<UiResult<ProfileSource, AccountErrorCode>> {
  const [session, profile, remembered] = await Promise.all([account.getSession(), account.getProfile(), account.getRememberedLogin()])
  if (!session.ok) return session
  if (!profile.ok) return profile
  return { ok: true, data: { session: session.data, profile: profile.data, remembered: remembered.ok && remembered.data.hasStoredCredential } }
}

/** 改密码、重置密码出错时标红哪一格。认不出来的标在新密码那一格。 */
export function findPasswordField(code: string, step: 'change' | 'reset'): string | undefined {
  if (step === 'change') return code === 'INVALID_CREDENTIALS' ? 'current' : undefined
  return code === 'EMAIL_CODE_INVALID' ? 'link' : undefined
}

async function toAction(call: () => Promise<UiResult<unknown, string>>, field?: (code: string) => string | undefined): Promise<SettingsActionResult> {
  const result = await settle(call)
  return result.ok ? { ok: true } : { ok: false, message: result.error.customerMessage, field: field?.(result.error.code) }
}

function useLoginDevices(account: AccountDomainService, supported: boolean, systemLabel: string): { devices?: AccountDevices; reload(): void; refresh(): void } {
  const load = useCallback(async () => supported ? account.listLoginDevices() : { ok: true as const, data: [] }, [account, supported])
  const { data, retry, refresh } = useLoaded(load)
  if (!supported) return { reload: retry, refresh }
  if (data.status !== 'ready') return { devices: { status: data.status }, reload: retry, refresh }
  const now = new Date()
  const others = data.value.filter(({ current }) => !current).map(({ deviceSessionId, userAgent, lastActiveAt }) => ({
    id: deviceSessionId,
    name: describeLoginDevice(userAgent),
    detail: describeLastActive(lastActiveAt, now),
  }))
  return { devices: { status: 'ready', systemLabel, others }, reload: retry, refresh }
}

function ProfileSettings({ account, domains, platform, runningTaskCount, unsaved, showToast }: HostSettingsProps<'avatars'>) {
  const load = useCallback(() => readProfile(account), [account])
  const { data, retry, refresh } = useLoaded(load)
  const { avatar, imageUrl } = useAvatar(domains.avatars)
  const [nameDraft, setNameDraft] = useSettingsDraft('display-name')
  const [dialog, setDialog] = useState<'avatar' | 'password' | 'reset-code' | 'sign-out'>()
  const [unsavedBoardCount, setUnsavedBoardCount] = useState(0)
  const [codeNote, setCodeNote] = useState('')
  const leave = useLeaveGuard()
  const [photo, setPhoto] = useState<{ file: File }>()
  const [mailSentAt, setMailSentAt] = useState<number | null>(null)
  const capabilities = data.status === 'ready' ? data.value.session.capabilities : null
  const { devices, reload: reloadDevices, refresh: refreshDevices } = useLoginDevices(account, capabilities?.supportsLoginDevices ?? false, systemLabels[platform])

  useEffect(() => account.subscribe((event) => { if (event.type === 'profile-changed') refresh() }), [account, refresh])

  if (data.status !== 'ready' || !capabilities) return <SettingsState section="profile" failure={data.status === 'failed' ? data.message : undefined} onRetry={retry} />
  const { profile, remembered, session } = data.value
  const needsNewPassword = session.pendingNewPasswordSetup
  const name = profile.displayName?.trim() || profile.username
  const email = profile.email ?? undefined
  const kind = capabilities.accountKind
  const closeDialog = () => setDialog(undefined)

  function copyUsername() {
    void navigator.clipboard.writeText(profile.username).then(() => showToast({ text: '已复制' }), () => showToast({ text: '复制失败，请手动选择后复制' }))
  }

  async function cancelResetCode() {
    closeDialog()
    const result = await settle(() => account.cancelTwoFactorLogin())
    const message = result.ok ? result.data.customerMessage : result.error.customerMessage
    if (message) showToast({ text: message })
  }

  async function changeRemember(remember: boolean) {
    // 软件里不留密码原文，要记住只能在登录时勾选。
    if (remember) return showToast({ text: '下次登录时勾选“记住密码”即可' })
    const result = await toAction(() => account.clearRememberedLogin())
    if (result.ok) refresh()
    else showToast({ text: result.message })
  }

  return (
    <>
      <AccountPage
        profile={{ kind, name, username: profile.username, email, avatarUrl: imageUrl, hasPassword: true }}
        devices={devices}
        rememberPassword={capabilities.supportsRememberLogin ? remembered : undefined}
        onRename={capabilities.supportsDisplayNameUpdate ? async (displayName) => {
          const result = await toAction(() => account.updateDisplayName({ displayName }))
          if (result.ok) {
            refresh()
            showToast({ text: '昵称已修改' })
          }
          return result
        } : undefined}
        nameDraft={nameDraft}
        onNameDraftChange={setNameDraft}
        onChangeAvatar={() => {
          setPhoto(undefined)
          setDialog('avatar')
        }}
        onDropAvatar={(file) => {
          setPhoto({ file })
          setDialog('avatar')
        }}
        onCopyUsername={copyUsername}
        needsNewPassword={needsNewPassword}
        onChangePassword={capabilities.supportsChangePassword ? () => setDialog('password') : undefined}
        onRememberPasswordChange={(remember) => void changeRemember(remember)}
        onReloadDevices={reloadDevices}
        onSignOutDevice={async (deviceSessionId) => {
          const result = await toAction(() => account.revokeLoginDevice({ deviceSessionId }))
          refreshDevices()
          return result
        }}
        onSignOutOthers={async () => {
          const result = await toAction(() => account.revokeOtherLoginDevices())
          refreshDevices()
          return result
        }}
        onSignOut={() => void saveBeforeLeaving(unsaved).then((count) => {
          setUnsavedBoardCount(count)
          leave(() => setDialog('sign-out'))
        })}
      />
      {dialog === 'avatar' && (
        <AvatarDialog
          name={name}
          current={avatar}
          initialPhoto={photo}
          onSave={async (choice) => {
            const next = await toAvatar(choice).catch(() => null)
            return next ? toAction(() => domains.avatars.setAvatar(next)) : { ok: false, message: '图片无法读取，请更换图片' }
          }}
          onClose={closeDialog}
        />
      )}
      {dialog === 'password' && (
        <PasswordDialog
          profile={{ kind, email, hasPassword: true }}
          minLength={capabilities.passwordMinLength}
          maxLength={capabilities.passwordMaxLength}
          otherDeviceNames={devices?.status === 'ready' ? devices.others.map((device) => device.name) : undefined}
          resendAvailableAt={mailSentAt}
          temporaryPassword={needsNewPassword ? { onCopy: async () => {
            const result = await toAction(() => account.copyResetTemporaryPassword())
            if (result.ok) showToast({ text: '已复制，60 秒后自动清除' })
            return result
          } } : undefined}
          onChangePassword={async (currentPassword, newPassword) => {
            const input = needsNewPassword ? { useResetTemporaryCredential: true as const, newPassword } : { currentPassword, newPassword }
            const result = await toAction(() => account.changePassword(input), (code) => needsNewPassword ? undefined : findPasswordField(code, 'change'))
            if (needsNewPassword) refresh()
            if (result.ok) showToast({ text: '密码已修改' })
            return result
          }}
          onSendResetMail={capabilities.supportsPasswordReset && email ? async () => {
            const result = await settle(() => account.sendPasswordResetCode({ email }))
            if (!result.ok) return { ok: false, message: result.error.customerMessage }
            setMailSentAt(Date.now() + result.data.cooldownSeconds * 1000)
            return { ok: true }
          } : undefined}
          onResetPassword={capabilities.supportsPasswordReset && email ? async (resetInput, newLoginPassword) => {
            const result = await settle(() => account.resetPassword({ email, resetInput, newLoginPassword }))
            if (!result.ok) return { ok: false, message: result.error.customerMessage, field: findPasswordField(result.error.code, 'reset') }
            // 链接已经用掉了，新密码没设上也不能再用同一条；怎么办由那一句说清楚。
            if (result.data.status === 'needs-two-factor') {
              setCodeNote(result.data.customerMessage)
              setDialog('reset-code')
              return { ok: true }
            }
            if (result.data.status === 'newPasswordApplyFailed') {
              refresh()
              return { ok: false, message: result.data.customerMessage }
            }
            showToast({ text: result.data.customerMessage })
            return { ok: true }
          } : undefined}
          onClose={() => setDialog((current) => current === 'password' ? undefined : current)}
        />
      )}
      {dialog === 'reset-code' && (
        <ResetCodeDialog
          note={codeNote}
          onSubmit={async (twoFactorCode) => {
            const result = await toAction(() => account.submitTwoFactorCode({ twoFactorCode }))
            refresh()
            return result
          }}
          onCancel={() => void cancelResetCode()}
          onDone={() => {
            closeDialog()
            showToast({ text: '密码已重置' })
          }}
        />
      )}
      {dialog === 'sign-out' && <SignOutDialog name={name} avatarUrl={imageUrl} runningTaskCount={runningTaskCount} unsavedBoardCount={unsavedBoardCount} onSignOut={() => toAction(() => account.logout())} onClose={closeDialog} />}
    </>
  )
}

export const profileSettings = defineSettingsPage({ section: 'profile', requires: ['avatars'], Page: ProfileSettings })
