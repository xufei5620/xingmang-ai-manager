import { useState, type FormEvent, type KeyboardEvent, type Ref } from 'react'
import { isImeComposing } from '../login/login-state'
import { SettingsCard, SettingsHeading, SettingsPage, SettingsRow } from '../settings/SettingsLayout'
import { FailureLine } from '../settings/SettingsParts'
import { useSettingsAction, type SettingsActionResult } from '../settings/use-settings-action'
import { Avatar } from '../../ui/Avatar'
import { classNames } from '../../ui/class-names'
import { Button, IconButton } from '../../ui/controls'
import { Icon } from '../../ui/Icon'
import { countCharacters, findNameProblem, maximumNameLength } from './account-state'
import type { AccountDevices, AccountProfile } from './types'
import './account.css'

type DeviceListState = AccountDevices & { message?: string }

export interface AccountPageProps {
  profile: AccountProfile
  /** 不给就没有“登录设备”这一段，历史账号没有。 */
  devices?: DeviceListState
  /** 不支持就不给，暂时读不到给 null。 */
  rememberPassword?: boolean | null
  clearingPassword?: boolean
  /** 不给就没有铅笔，不能改名。 */
  onRename?(name: string): Promise<SettingsActionResult>
  /** 正在改的昵称，没在改是 undefined。放在外面，改到一半去看别的页，回来还在。 */
  nameDraft?: string
  nicknameInput?: Ref<HTMLInputElement>
  onNameDraftChange(draft: string | undefined): void
  onChangeAvatar(): void
  onDropAvatar(file: File): void
  onCopyUsername(): void
  /** 不给就不能在软件里改密码。 */
  onChangePassword?(): void
  /** 找回密码后新密码没设上，要提醒客户再设一次。 */
  needsNewPassword?: boolean
  onRememberPasswordChange(remember: false): void
  onReloadDevices(): void
  onSignOutDevice(id: string): Promise<SettingsActionResult>
  onSignOutOthers(): Promise<SettingsActionResult>
  onSignOut(): void
  /** 账号服务支持注销才给，不给就没有这个入口。 */
  onDeleteAccount?(): void
}

interface NameEditorProps {
  name: string
  draft: string
  input?: Ref<HTMLInputElement>
  onDraftChange(draft: string): void
  onRename(name: string): Promise<SettingsActionResult>
  onDone(): void
  /** 更新弹窗里取消只返回更新页，保留这一稿。 */
  onCancel?(): void
}

export function NameEditor({ name, draft, input, onDraftChange, onRename, onDone, onCancel = onDone }: NameEditorProps) {
  const [error, setError] = useState<string>()
  const { pending, run } = useSettingsAction()

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const problem = findNameProblem(draft)
    setError(problem)
    if (problem) return
    if (draft.trim() === name) {
      onDone()
      return
    }
    const result = await run(async () => {
      const saved = await onRename(draft.trim())
      // 切页会卸载编辑器，run 不再返回结果。保存成功仍要通知设置窗口结束这份草稿。
      if (saved.ok) onDone()
      return saved
    })
    if (result && !result.ok) setError(result.message)
  }

  function cancelOnEscape(event: KeyboardEvent<HTMLFormElement>) {
    if (event.key !== 'Escape' || isImeComposing(event)) return
    // 只取消改名，不连设置一起关掉。
    event.stopPropagation()
    onCancel()
  }

  return (
    <form className="account-name-editor" onSubmit={(event) => void save(event)} onKeyDown={cancelOnEscape}>
      <div>
        <label className={classNames(error && 'invalid')}>
          <input
            ref={input}
            autoFocus
            data-autofocus
            aria-label="昵称"
            aria-invalid={Boolean(error)}
            autoComplete="off"
            // 存好以后草稿就清掉，存的时候不能再改。
            readOnly={pending}
            value={draft}
            onChange={(event) => {
              onDraftChange(event.target.value)
              setError(undefined)
            }}
          />
          <span>{countCharacters(draft)} / {maximumNameLength}</span>
        </label>
        <Button variant="primary" type="submit" disabled={pending || !draft.trim()}>保存</Button>
        <Button variant="quiet" onClick={onCancel}>取消</Button>
      </div>
      {error && <p role="alert">{error}</p>}
    </form>
  )
}

function DeviceList({ devices, onReloadDevices, onSignOutDevice, onSignOutOthers }: { devices: DeviceListState } & Pick<AccountPageProps, 'onReloadDevices' | 'onSignOutDevice' | 'onSignOutOthers'>) {
  const [askingId, setAskingId] = useState<string>()
  const [failure, setFailure] = useState<string>()
  const { pending, run } = useSettingsAction()

  async function submit(action: () => Promise<SettingsActionResult>) {
    setFailure(undefined)
    const result = await run(action)
    if (!result) return
    if (result.ok) setAskingId(undefined)
    else setFailure(result.message)
  }

  const others = devices.status === 'ready' ? devices.others : []
  return (
    <>
      <SettingsHeading trailing={others.length > 1 && <button type="button" className="xm-link" disabled={pending} onClick={() => void submit(onSignOutOthers)}>退出其他设备</button>}>登录设备</SettingsHeading>
      <SettingsCard>
        {devices.status === 'loading' && <SettingsRow title={<span className="account-devices-note" role="status">正在读取</span>} />}
        {devices.status === 'failed' && (
          <SettingsRow title={<span className="account-devices-note" role="alert">登录设备读取失败{devices.message && `。${devices.message}`}</span>}>
            <Button onClick={onReloadDevices}><Icon name="refresh-cw" size={16} />重试</Button>
          </SettingsRow>
        )}
        {devices.status === 'ready' && <SettingsRow title="本机" description={devices.systemLabel} />}
        {others.map(({ id, name, detail }) => (
          <SettingsRow key={id} title={name} description={id === askingId ? '该设备需重新登录才能使用此账号' : detail}>
            {id === askingId
              ? <span className="account-device-confirm"><Button variant="danger" disabled={pending} onClick={() => void submit(() => onSignOutDevice(id))}>确认退出</Button><Button variant="quiet" autoFocus disabled={pending} onClick={() => setAskingId(undefined)}>取消</Button></span>
              : <Button aria-label={`退出 ${name}`} disabled={pending} onClick={() => setAskingId(id)}>退出</Button>}
          </SettingsRow>
        ))}
      </SettingsCard>
      <FailureLine message={failure} />
    </>
  )
}

export function AccountPage(props: AccountPageProps) {
  const { profile, devices, onRename, onChangePassword, onDeleteAccount } = props
  const [dragging, setDragging] = useState(false)
  return (
    <SettingsPage section="profile" actions={<Button onClick={props.onSignOut}><Icon name="log-out" size={16} />退出登录</Button>}>
      <SettingsCard className="account-identity">
        <button
          type="button"
          className={classNames('account-avatar', dragging && 'dragging')}
          title="更换头像"
          aria-label="更换头像"
          onClick={props.onChangeAvatar}
          onDragOver={(event) => {
            event.preventDefault()
            setDragging(true)
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={(event) => {
            event.preventDefault()
            setDragging(false)
            const file = event.dataTransfer.files[0]
            if (file) props.onDropAvatar(file)
          }}
        >
          <Avatar name={profile.name} imageUrl={profile.avatarUrl} size={84} />
          <i><Icon name="camera" size={16} /></i>
        </button>
        {props.nameDraft !== undefined && onRename
          ? <NameEditor name={profile.name} draft={props.nameDraft} input={props.nicknameInput} onDraftChange={props.onNameDraftChange} onRename={onRename} onDone={() => props.onNameDraftChange(undefined)} />
          : <div className="account-name"><b>{profile.name}</b>{onRename && <IconButton icon="pencil" iconSize={17} label="修改昵称" onClick={() => props.onNameDraftChange(profile.name)} />}</div>}
      </SettingsCard>
      <SettingsCard>
        <SettingsRow title="用户名"><span className="settings-value">{profile.username}<IconButton icon="copy" iconSize={16} label="复制用户名" onClick={props.onCopyUsername} /></span></SettingsRow>
        {profile.email && <SettingsRow title="邮箱"><span className="settings-value">{profile.email}</span></SettingsRow>}
      </SettingsCard>
      {(onChangePassword || props.rememberPassword !== undefined) && (
        <>
          <SettingsHeading>安全</SettingsHeading>
          <SettingsCard>
            {onChangePassword && <SettingsRow title="密码" description={props.needsNewPassword ? '新密码尚未设置成功' : profile.hasPassword ? undefined : '未设置'}><Button onClick={onChangePassword}>{props.needsNewPassword ? '设置新密码' : profile.hasPassword ? '修改密码' : '设置密码'}</Button></SettingsRow>}
            {profile.hasPassword && props.rememberPassword !== undefined && (
              <SettingsRow title="记住密码" description={props.rememberPassword === null
                ? '暂时无法确认是否已记住密码，请重新打开账号资料'
                : props.rememberPassword ? '这台电脑已记住密码' : '如需记住密码，请在下次登录时勾选“记住密码”'}>
                {props.rememberPassword && <Button aria-label="清除已记住的密码" disabled={props.clearingPassword} onClick={() => props.onRememberPasswordChange(false)}>{props.clearingPassword ? '正在清除' : '清除'}</Button>}
              </SettingsRow>
            )}
          </SettingsCard>
        </>
      )}
      {devices && <DeviceList devices={devices} onReloadDevices={props.onReloadDevices} onSignOutDevice={props.onSignOutDevice} onSignOutOthers={props.onSignOutOthers} />}
      {onDeleteAccount && <div className="account-delete-entry"><Button variant="quiet" onClick={onDeleteAccount}>注销账号</Button></div>}
    </SettingsPage>
  )
}
