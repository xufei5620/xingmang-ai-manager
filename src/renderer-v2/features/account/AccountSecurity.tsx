import { useCallback, useState } from 'react'
import { KeyRound, LogOut, Monitor, RefreshCw, ShieldCheck, Trash2, TriangleAlert } from 'lucide-react'
import { Button, Card, Dialog, Empty, Input, ListRow, Pill, SettingRow, useToast } from '../../ui'
import { ListState, ResultNotice, useOperation, useRefreshRequest, useResource } from '../../business-common'
import { accountSiteId, accountSupports } from '../../account-context'
import type { V2Bridge } from '../../types'
import type { AccountSessionState } from '../../../../electron/ipc-contract'
import { rememberedLoginAction, rememberedLoginForgottenMessage, sessionOnlyLoginNotice } from '../app/remembered-login'
import { sessionEndedNotice, voluntaryLogoutTracker, type VoluntaryLogoutTracker } from '../app/voluntary-logout'
import { describeLoginDevice } from './login-device-label'
import { deviceActivityText, passwordChangeFailure, passwordChangeUnconfirmedNotice, passwordRules, validatePasswordChange } from './account-center'

export interface PasswordFormState {
  busy: string
  originalPassword: string
  password: string
  confirmPassword: string
}

// Esc and the backdrop must raise the discard confirmation while any password
// field still holds a secret, not only while the request is in flight: a
// silent close used to leave the plaintext in React state, where reopening the
// dialog refilled both boxes and the eye toggle revealed them.
export function passwordFormDirty(form: PasswordFormState): boolean {
  return Boolean(
    form.busy || form.originalPassword || form.password || form.confirmPassword,
  )
}

/** 改密码之后这台电脑还登不登着，两种账号不一样（T12）。 */
function passwordCopy(historical: boolean) {
  return historical
    ? { row: '修改后当前登录将失效，需使用新密码重新登录', dialog: '修改密码后当前登录会失效，请使用新密码重新登录。', done: '密码已修改，请用新密码重新登录' }
    : { row: '修改后本机保持登录，其他设备需重新登录', dialog: '修改后本机保持登录，其他设备需重新登录', done: '密码已修改，本机保持登录' }
}

export async function runAccountPasswordChange(options: {
  historical: boolean
  form: { originalPassword: string; password: string; confirmPassword: string }
  changePassword(input: { originalPassword: string; newPassword: string }): Promise<unknown>
  onClose(): void
  onChanged(): void
  onLoggedOut?(): void
  current?(): boolean
  signedOut?(): void
  warn(message: string): void
  tracker?: Pick<VoluntaryLogoutTracker, 'beginPasswordChange'>
}): Promise<void> {
  const rules = passwordRules(options.historical ? 'solov-api' : 'solov')
  validatePasswordChange(options.form, rules)
  function change() {
    return options.changePassword({
      originalPassword: options.form.originalPassword,
      newPassword: options.form.password,
    }).catch((reason: unknown) => {
      throw passwordChangeFailure(reason)
    })
  }
  if (!options.historical) {
    await change()
    if (options.current?.() === false) return
    options.onClose()
    options.onChanged()
    return
  }
  // 历史账号改完密码，主进程当场退出登录，外壳回到欢迎页。这一下是客户自己点的：记一笔，外壳就只留
  // 「密码已修改，请用新密码重新登录」，不再另说「当前登录已结束」；也不再去读资料、余额，已经没登着了。
  const guard = (options.tracker ?? voluntaryLogoutTracker).beginPasswordChange()
  try {
    await change()
  } catch (cause) {
    if (guard.sessionEnded()) {
      // 没改成，登录却也结束了：框跟着页面一起没了，框里那条红字看不见，换成外壳角落的提示。
      const unconfirmed = cause instanceof Error && cause.message === passwordChangeUnconfirmedNotice
      options.warn(unconfirmed ? passwordChangeUnconfirmedNotice : sessionEndedNotice)
    }
    throw cause
  } finally {
    guard.finish()
  }
  if (options.current?.() === false) {
    // 仅本次历史账号改密引起的登出可以回到欢迎页报成功；新登录会清掉这次登记。
    if (guard.sessionEnded()) options.signedOut?.()
    return
  }
  options.onClose()
  if (guard.sessionEnded()) return
  // 会话变化的广播还没到：给它留一次记号，并请外壳自己再读一次登录状态。
  guard.expectDelayedLogout()
  options.onLoggedOut?.()
}

function PasswordDialog({
  api,
  historical,
  onClose,
  onChanged,
  onLoggedOut,
}: {
  api: V2Bridge
  historical: boolean
  onClose: () => void
  onChanged: () => void
  onLoggedOut?: () => void
}) {
  const toast = useToast()
  const operation = useOperation()
  const [originalPassword, setOriginal] = useState('')
  const [password, setPassword] = useState('')
  const [confirmPassword, setConfirm] = useState('')
  const rules = passwordRules(historical ? 'solov-api' : 'solov')
  const copy = passwordCopy(historical)
  const busy = operation.busy === 'password'
  return (
    <Dialog
      open
      title="修改密码"
      onClose={onClose}
      busy={busy}
      dirty={passwordFormDirty({ busy: operation.busy, originalPassword, password, confirmPassword })}
      testId="account-security-password-dialog"
      footer={
        <>
          <Button onClick={onClose} disabled={busy}>取消</Button>
          <Button
            variant="primary"
            icon={ShieldCheck}
            loading={busy}
            onClick={() =>
              void operation.execute(
                'password',
                () => runAccountPasswordChange({
                  historical,
                  form: { originalPassword, password, confirmPassword },
                  changePassword: (input) => api.changeAccountPassword(input),
                  onClose,
                  onChanged,
                  onLoggedOut,
                  current: operation.current,
                  signedOut: () => toast.show(copy.done, 'ok'),
                  warn: (message) => toast.show(message, 'warn'),
                }),
                copy.done,
              )
            }
          >
            保存新密码
          </Button>
        </>
      }
    >
      <ResultNotice error={operation.error} detail={operation.detail} />
      <p>{copy.dialog}</p>
      <Input label="原密码" password value={originalPassword} placeholder="现在用的密码" onChange={(event) => setOriginal(event.target.value)} autoComplete="current-password" />
      <Input label="新密码" password value={password} placeholder={`${rules.minimum} 至 ${rules.maximum} 位`} onChange={(event) => setPassword(event.target.value)} autoComplete="new-password" />
      <Input label="确认新密码" password value={confirmPassword} placeholder="请再次输入新密码" onChange={(event) => setConfirm(event.target.value)} autoComplete="new-password" />
    </Dialog>
  )
}

function Devices({ api, onChanged, refreshRequest }: { api: V2Bridge; onChanged: () => void; refreshRequest?: number }) {
  const load = useCallback(() => api.getAccountLoginSessions(), [api])
  const resource = useResource(load)
  useRefreshRequest(refreshRequest, () => void resource.reload())
  const operation = useOperation()
  const [revoke, setRevoke] = useState<{ sid: string; name: string } | 'others' | null>(null)
  const now = Date.now()
  const others = resource.data?.some((session) => !session.current) ?? false
  return (
    <>
      <div className="v2-acct-section-head">
        <h2>登录设备</h2>
        {others && <Button size="sm" variant="ghost" icon={LogOut} onClick={() => setRevoke('others')} testId="account-security-devices-others">下线其他设备</Button>}
      </div>
      <ResultNotice {...operation} />
      <Card padding="none" testId="account-security-devices">
        {!resource.loading && !resource.error && !(resource.data?.length) ? (
          <Empty
            testId="devices-empty"
            icon={TriangleAlert}
            title="登录设备获取失败"
            description="请点击「重新加载」。"
            action={<Button size="sm" icon={RefreshCw} onClick={() => void resource.reload()} testId="devices-empty-retry">重新加载</Button>}
          />
        ) : (
          <ListState
            page="devices"
            noun="登录设备"
            loading={resource.loading}
            error={resource.error}
            count={resource.data?.length ?? 0}
            retry={() => void resource.reload()}
          >
            {resource.data?.map((session) => {
              const name = describeLoginDevice(session.userAgent)
              return (
                <ListRow
                  key={session.sid}
                  icon={Monitor}
                  title={name}
                  desc={deviceActivityText(session, now)}
                  actions={session.current
                    ? <Pill tone="accent">当前设备</Pill>
                    : <Button size="sm" variant="ghost" icon={Trash2} onClick={() => setRevoke({ sid: session.sid, name })}>下线此设备</Button>}
                />
              )
            })}
          </ListState>
        )}
      </Card>
      <Dialog
        open={Boolean(revoke)}
        title={revoke === 'others' ? '是否下线所有其他设备？' : revoke ? `是否下线「${revoke.name}」？` : ''}
        onClose={() => setRevoke(null)}
        busy={operation.busy === 'revoke'}
        footer={
          <>
            <Button onClick={() => setRevoke(null)} disabled={operation.busy === 'revoke'}>取消</Button>
            <Button
              variant="danger"
              icon={Trash2}
              loading={operation.busy === 'revoke'}
              onClick={() => {
                const target = revoke
                if (!target) return
                void operation.execute(
                  'revoke',
                  async () => {
                    if (target === 'others') await api.revokeOtherAccountLoginSessions()
                    else await api.revokeAccountLoginSession(target.sid)
                    if (!operation.current()) return
                    setRevoke(null)
                    onChanged()
                    await resource.reload()
                  },
                  target === 'others' ? '其他设备已下线' : `${target.name}已下线`,
                )
              }}
            >
              {revoke === 'others' ? '全部下线' : '下线'}
            </Button>
          </>
        }
      >
        <p>{revoke === 'others' ? '除本机外，其他设备需重新登录才能查看账号信息，其上已配置的工具可正常使用。' : '该设备需重新登录才能查看账号信息，其上已配置的工具可正常使用。'}</p>
        <p>如担心密钥泄露，请前往「密钥管理」撤销对应密钥。</p>
        <ResultNotice error={operation.error} detail={operation.detail} />
      </Dialog>
    </>
  )
}

/** 账号安全：登录与密码、登录设备、密钥。两步验证这次不放（v4 方案问 3）。 */
export function AccountSecurity({
  api,
  session,
  refreshRequest,
  onChanged,
  onLoggedOut,
  onDevicesChanged,
  onOpenKeys,
}: {
  api: V2Bridge
  session: AccountSessionState
  refreshRequest?: number
  /** 改了密码且本机仍保持登录：重读账号状态。 */
  onChanged: () => void
  /** 改了密码后当前登录失效、但会话变化广播尚未先到时，请外壳重读一次登录状态。 */
  onLoggedOut?: () => void
  /** 让设备下线了：账号概览那张卡上的台数跟着重读。 */
  onDevicesChanged: () => void
  /** 「前往密钥管理」；缺省 = 这个账号没有密钥管理，不出这一节。 */
  onOpenKeys?: () => void
}) {
  const historical = accountSiteId(session) === 'solov-api'
  const devicesSupported = accountSupports(session, 'supportsSessionManagement')
  const operation = useOperation()
  const [passwordOpen, setPasswordOpen] = useState(false)
  const remembered = rememberedLoginAction(session)
  const keysLoad = useCallback(async () => onOpenKeys ? (await api.getAccountKeys({ page: 1, pageSize: 1 })).total : null, [api, Boolean(onOpenKeys)])
  const keys = useResource(keysLoad)
  useRefreshRequest(refreshRequest, () => void keys.reload())
  return (
    <>
      <div className="v2-acct-section-head"><h2>登录与密码</h2></div>
      <ResultNotice {...operation} />
      <Card padding="none">
        <SettingRow
          anchor="change-password"
          title="修改密码"
          description={passwordCopy(historical).row}
          control={<Button size="sm" icon={ShieldCheck} onClick={() => setPasswordOpen(true)} testId="account-security-password">修改</Button>}
        />
        <SettingRow
          anchor="remember-password"
          title="记住密码"
          description={session.sessionOnly ? sessionOnlyLoginNotice : '清除后下次登录需重新输入'}
          control={!session.sessionOnly && remembered.kind === 'forget' && (
            <Button
              size="sm"
              icon={Trash2}
              loading={operation.busy === 'forget-remembered-login'}
              onClick={() => void operation.execute('forget-remembered-login', () => api.setRememberedAccountLogin(null, remembered.siteId), rememberedLoginForgottenMessage)}
              testId="account-security-remember"
            >
              清除已存密码
            </Button>
          )}
        />
      </Card>
      <div data-anchor="devices" className="v2-acct-section">
        {devicesSupported ? (
          <Devices api={api} onChanged={onDevicesChanged} refreshRequest={refreshRequest} />
        ) : (
          <>
            <div className="v2-acct-section-head"><h2>登录设备</h2></div>
            <Card padding="none" testId="account-security-devices">
              <ListRow icon={Monitor} title={<span className="v2-acct-muted">当前账号暂不提供登录设备管理。</span>} />
            </Card>
          </>
        )}
      </div>
      {onOpenKeys && (
        <>
          <div className="v2-acct-section-head"><h2>密钥</h2></div>
          <Card padding="none">
            <SettingRow
              title={keys.data !== null ? `您共有 ${keys.data} 个密钥` : '密钥'}
              description="如有密钥泄露，请及时撤销"
              control={<Button size="sm" icon={KeyRound} onClick={onOpenKeys} testId="account-security-keys">前往密钥管理</Button>}
            />
          </Card>
        </>
      )}
      {passwordOpen && <PasswordDialog api={api} historical={historical} onClose={() => setPasswordOpen(false)} onChanged={onChanged} onLoggedOut={onLoggedOut} />}
    </>
  )
}
