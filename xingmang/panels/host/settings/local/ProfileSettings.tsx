import { useCallback, useEffect, useState } from 'react'
import type { AccountDomainService, AccountErrorCode, AccountSessionSnapshot } from '../../../../core/account-contract'
import type { UiResult } from '../../../../core/common'
import { AccountPage, NameEditor, type AccountPageProps } from '../../../pages/account/AccountPage'
import { AvatarDialog } from '../../../pages/account/AvatarDialog'
import { PasswordDialog } from '../../../pages/account/PasswordDialog'
import { ResetCodeDialog } from '../../../pages/account/ResetCodeDialog'
import { SignOutDialog } from '../../../pages/account/SignOutDialog'
import { useSupportWarning } from '../../../pages/account/SupportDraftWarning'
import { SettingsSubdialog } from '../../../pages/settings/SettingsSubdialog'
import type { SettingsActionResult } from '../../../pages/settings/use-settings-action'
import { useLeaveGuard } from '../../../pages/shared/unsaved-text'
import { OverlayRootContext } from '../../../ui/Popover'
import { useLatestRequest } from '../../latest-request'
import { saveBeforeLeaving } from '../../unsaved-work'
import { defineSettingsPage, type HostSettingsProps } from '../define'
import { readAccountTasks, taskReadFailure, type AccountTasks } from '../running-tasks'
import { settle, useLoaded } from '../use-loaded'
import { toAvatar } from './avatar-image'
import { describeLastActive, describeLoginDevice } from './device-name'
import { SettingsState } from './SettingsState'
import { useNicknameInput, useSettingsDraft } from './settings-drafts'
import { useAvatar } from './use-avatar'

interface LocalAccount {
  readonly session: AccountSessionSnapshot
  readonly remembered: boolean | null
}

interface PendingClear {
  readonly login: string
  readonly result: Promise<SettingsActionResult>
}

// 关闭设置不会撤销主进程的清除。只共享还没返回的操作，不缓存登录名或清除结果。
const pendingClears = new WeakMap<AccountDomainService, PendingClear>()

function profileLogin(session: AccountSessionSnapshot): string | null {
  if (!session.authenticated || !session.account) return null
  // 与 host-state 的 sessionSite 一致，旧快照只有账号类型。
  const site = session.lease?.siteId ?? (session.capabilities.accountKind === 'legacy' ? 'api' : 'xm')
  return JSON.stringify([site, session.account.userId, session.sessionRevision])
}

const systemLabels = { windows: 'Windows', macos: 'macOS', linux: 'Linux' } as const

/** 联网补读账号资料时，不重复读取本机的登录状态和记住密码设置。 */
async function readLocalAccount(account: AccountDomainService): Promise<UiResult<LocalAccount, AccountErrorCode>> {
  const [session, remembered] = await Promise.all([account.getSession(), account.getRememberedLogin()])
  if (!session.ok) return session
  return { ok: true, data: { session: session.data, remembered: remembered.ok ? remembered.data.hasStoredCredential : null } }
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

function useLoginDevices(account: AccountDomainService, supported: boolean, systemLabel: string): { devices?: AccountPageProps['devices']; reload(): void; refresh(): void } {
  const load = useCallback(async () => supported ? account.listLoginDevices() : { ok: true as const, data: [] }, [account, supported])
  const { data, retry, refresh } = useLoaded(load, { retryOnReconnect: supported })
  if (!supported) return { reload: retry, refresh }
  if (data.status !== 'ready') return { devices: data, reload: retry, refresh }
  const now = new Date()
  const others = data.value.filter(({ current }) => !current).map(({ deviceSessionId, userAgent, lastActiveAt }) => ({
    id: deviceSessionId,
    name: describeLoginDevice(userAgent),
    detail: describeLastActive(lastActiveAt, now),
  }))
  return { devices: { status: 'ready', systemLabel, others }, reload: retry, refresh }
}

function ProfileSettings({ account, domains, platform, runningTaskCount, readLocalWork, unsaved, showToast }: HostSettingsProps<'avatars'>) {
  const loadLocal = useCallback(() => readLocalAccount(account), [account])
  const loadProfile = useCallback(() => account.getProfile(), [account])
  const { data: localResult, retry: retryLocal, refresh: refreshLocal, refreshAfterWrite } = useLoaded(loadLocal)
  const { data: profileResult, retry, refresh: refreshProfile } = useLoaded(loadProfile, { retryOnReconnect: true })
  const refresh = useCallback(() => {
    refreshLocal()
    refreshProfile()
  }, [refreshLocal, refreshProfile])
  const { avatar, imageUrl } = useAvatar(domains.avatars)
  const [nameDraft, setNameDraft, editor, trackRename] = useSettingsDraft('display-name')
  const nicknameInput = useNicknameInput()
  const [dialog, setDialog] = useState<'avatar' | 'password' | 'reset-code' | 'sign-out'>()
  // 同号续登后两份资料会重读。等待读取时别把正在编辑的弹窗换成加载页，换人时整页按账号重建。
  const [editing, setEditing] = useState<{ local: typeof localResult; data: typeof profileResult }>()
  if (!dialog && editing) setEditing(undefined)
  else if (dialog && localResult.status === 'ready' && profileResult.status === 'ready'
    && (editing?.local !== localResult || editing.data !== profileResult)) setEditing({ local: localResult, data: profileResult })
  const local = dialog && editing && localResult.status === 'loading' ? editing.local : localResult
  const data = dialog && editing && profileResult.status === 'loading' ? editing.data : profileResult
  const [pending, setPending] = useState(() => pendingClears.get(account))
  const login = local.status === 'ready' ? profileLogin(local.value.session) : null
  const clearing = pending?.login === login ? pending : undefined
  const checking = useLatestRequest()
  const [signOut, setSignOut] = useState<AccountTasks & { unsavedBoardCount: number }>()
  const [codeNote, setCodeNote] = useState('')
  const leave = useLeaveGuard()
  const { pending: supportDraft } = useSupportWarning()
  const [photo, setPhoto] = useState<{ file: File }>()
  const [mailSentAt, setMailSentAt] = useState<number | null>(null)
  const capabilities = local.status === 'ready' && data.status === 'ready' ? local.value.session.capabilities : null
  const { devices, reload: reloadDevices, refresh: refreshDevices } = useLoginDevices(account, capabilities?.supportsLoginDevices ?? false, systemLabels[platform])

  useEffect(() => account.subscribe((event) => { if (event.type === 'profile-changed') refresh() }), [account, refresh])
  useEffect(() => {
    if (!clearing) return
    let current = true
    void clearing.result.then((result) => {
      if (!current) return
      setPending(undefined)
      // 清除已经成功，不等本机状态回读，也不卸载资料页或重读登录设备。
      if (result.ok) refreshAfterWrite((shown) => ({ ...shown, remembered: false }))
      else showToast({ text: result.message })
    })
    return () => { current = false }
  }, [clearing, refreshAfterWrite, showToast])

  async function rename(displayName: string) {
    const finish = trackRename('昵称')
    try {
      const result = await toAction(() => account.updateDisplayName({ displayName }))
      if (result.ok) {
        refresh()
        showToast({ text: '昵称已修改' })
      }
      return result
    } finally {
      finish()
    }
  }

  const failure = local.status === 'failed' ? local.message : data.status === 'failed' ? data.message : undefined
  const state = (
    <SettingsState section="profile" failure={failure} onRetry={() => {
      if (local.status === 'failed') retryLocal()
      if (data.status === 'failed') retry()
    }} />
  )
  const name = data.status === 'ready' ? data.value.displayName?.trim() || data.value.username : undefined

  function changeName(draft: string | undefined) {
    setNameDraft(draft, draft !== undefined && draft !== name ? '昵称' : undefined)
  }

  if (editor && nameDraft !== undefined) {
    return (
      <OverlayRootContext value={editor.root}>
        <SettingsSubdialog label="修改昵称" width={540} top={250} onClose={editor.close}>
          <h2>修改昵称</h2>
          <p className="settings-lead">关闭后仍会保留草稿，重启前请保存或复制昵称。</p>
          {capabilities?.supportsDisplayNameUpdate && name !== undefined ? (
            <NameEditor name={name} draft={nameDraft} onDraftChange={changeName} onRename={rename} onCancel={editor.close} onDone={() => {
              changeName(undefined)
              editor.close()
            }} />
          ) : (
            <>
              {/* 从别页回来要重读资料，断网时也得能复制原稿。 */}
              <input aria-label="昵称" data-autofocus readOnly value={nameDraft} />
              {capabilities ? <p>当前账号暂不支持修改昵称。</p> : state}
            </>
          )}
        </SettingsSubdialog>
      </OverlayRootContext>
    )
  }
  if (local.status !== 'ready' || data.status !== 'ready' || !capabilities || name === undefined) return state
  const { remembered, session } = local.value
  const profile = data.value
  const needsNewPassword = session.pendingNewPasswordSetup
  const email = profile.email ?? undefined
  const kind = capabilities.accountKind
  const closeDialog = () => setDialog(undefined)

  async function confirmSignOut() {
    const current = checking.begin()
    const unsavedBoardCount = await saveBeforeLeaving(unsaved)
    if (!current()) return
    const tasks = await readAccountTasks(account, '退出登录', runningTaskCount, readLocalWork)
    if (!current()) return
    if (!tasks) return showToast({ text: taskReadFailure })
    setSignOut({ ...tasks, unsavedBoardCount })
    setDialog('sign-out')
  }

  function copyUsername() {
    void navigator.clipboard.writeText(profile.username).then(() => showToast({ text: '已复制' }), () => showToast({ text: '复制失败，请手动选择后复制' }))
  }

  async function cancelResetCode() {
    closeDialog()
    const result = await settle(() => account.cancelTwoFactorLogin())
    const message = result.ok ? result.data.customerMessage : result.error.customerMessage
    if (message) showToast({ text: message })
  }

  function clearRemembered() {
    if (!login || pendingClears.get(account)?.login === login) return
    const next = { login, result: toAction(() => account.clearRememberedLogin()) }
    pendingClears.set(account, next)
    setPending(next)
    void next.result.then(() => {
      if (pendingClears.get(account) === next) pendingClears.delete(account)
    })
  }

  return (
    <>
      <AccountPage
        profile={{ kind, name, username: profile.username, email, avatarUrl: imageUrl, hasPassword: true }}
        devices={devices}
        rememberPassword={capabilities.supportsRememberLogin ? remembered : undefined}
        clearingPassword={Boolean(clearing)}
        onRename={capabilities.supportsDisplayNameUpdate ? rename : undefined}
        nameDraft={nameDraft}
        nicknameInput={nicknameInput}
        onNameDraftChange={changeName}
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
        onRememberPasswordChange={clearRemembered}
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
        onSignOut={() => leave(() => void confirmSignOut())}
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
      {dialog === 'sign-out' && signOut && <SignOutDialog name={name} avatarUrl={imageUrl} {...signOut} supportDraft={supportDraft} onSignOut={() => toAction(() => account.logout())} onClose={closeDialog} />}
    </>
  )
}

export const profileSettings = defineSettingsPage({ section: 'profile', requires: ['avatars'], Page: ProfileSettings })
