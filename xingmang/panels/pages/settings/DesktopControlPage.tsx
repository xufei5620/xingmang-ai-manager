import { useRef, useState } from 'react'
import { classNames } from '../../ui/class-names'
import { Button, IconButton, Segmented, Switch } from '../../ui/controls'
import { Icon, type IconName } from '../../ui/Icon'
import { Popover, PopoverCard } from '../../ui/Popover'
import { ProviderLogo, type ProviderLogoName } from '../../ui/ProviderLogo'
import { SettingsCard, SettingsHeading, SettingsPage, SettingsRow } from './SettingsLayout'
import { KeyCaps, ProgressBar } from './SettingsParts'

export interface ControlledApp {
  id: string
  name: string
  /** 应用自己的图标，由传数据的那一层转成图片地址。没有就画 `icon`。 */
  iconUrl?: string
  icon?: IconName
}

export interface AllowedApp extends ControlledApp {
  /** true 是始终允许，false 是每次询问。 */
  always: boolean
}

export type DesktopControlState =
  | { status: 'off' }
  | { status: 'downloading'; percent: number; sizeLabel: string }
  | { status: 'download-failed' }
  /** Mac 上要客户自己到系统设置里打开两项。 */
  | { status: 'needs-permission'; accessibility: boolean; screenRecording: boolean }
  /** 以管理员身份运行时一律不开，免得替客户点到系统级的东西。 */
  | { status: 'elevated' }
  | { status: 'on' }

export type SystemPermission = 'accessibility' | 'screenRecording'

interface DesktopControlPageProps {
  state: DesktopControlState
  dark: boolean
  /** 画面里鼠标旁边跟着的那一家。 */
  provider: ProviderLogoName
  allowedApps: ReadonlyArray<AllowedApp>
  /** 还能加的，不含支付、网银、密码这几类。 */
  addableApps: ReadonlyArray<ControlledApp>
  pauseOnInput: boolean
  onEnable(): void
  onDisable(): void
  onCancelDownload(): void
  onRestartNormally(): void
  onOpenPermission(permission: SystemPermission): void
  onAppPermissionChange(id: string, always: boolean): void
  onAddApp(id: string): void
  onRemoveApp(id: string): void
  onPauseOnInputChange(enabled: boolean): void
}

const promises: ReadonlyArray<{ icon: IconName; label: string }> = [
  { icon: 'app-window', label: '仅操作您允许的应用' },
  { icon: 'keyboard', label: '按 Esc 立即停止' },
  { icon: 'lock', label: '支付、网银和密码类应用始终禁止' },
]
const forbidden: ReadonlyArray<{ icon: IconName; label: string }> = [
  { icon: 'credit-card', label: '支付与网银' },
  { icon: 'key-round', label: '密码管理' },
  { icon: 'shield', label: '系统安全设置' },
]
const permissions: ReadonlyArray<{ id: SystemPermission; icon: IconName; label: string; detail: string }> = [
  { id: 'accessibility', icon: 'accessibility', label: '辅助功能', detail: '用于点击和输入' },
  { id: 'screenRecording', icon: 'screen-share', label: '屏幕录制', detail: '用于识别窗口内容' },
]

function ControlledAppIcon({ app, size }: { app: ControlledApp; size: number }) {
  const style = { width: size, height: size, borderRadius: size * .28 }
  if (app.iconUrl) return <span className="settings-app-icon" style={style}><img src={app.iconUrl} width={size * .56} height={size * .56} alt="" /></span>
  return <span className="settings-app-icon plain" style={style}><Icon name={app.icon ?? 'app-window'} size={size * .52} /></span>
}

function DesktopPicture({ dark, provider }: { dark: boolean; provider: ProviderLogoName }) {
  return (
    <div className={classNames('settings-desktop-picture', dark && 'night')} aria-hidden="true">
      <div><i /><i /><i /><u /><u /><u /></div>
      <span>
        <svg width="30" height="32" viewBox="0 0 30 32"><path d="M4 2.5 25.5 13.4c1.3.7 1.1 2.6-.3 3L16 18.9l-4.3 8.7c-.7 1.3-2.6 1.1-3-.3L2 5C1.6 3.4 2.7 1.8 4 2.5Z" fill="#2f6fce" stroke="#fff" strokeWidth="2.4" strokeLinejoin="round" /></svg>
        <b><ProviderLogo name={provider} size={17} onLight /></b>
      </span>
    </div>
  )
}

function IntroductionAction(props: DesktopControlPageProps) {
  const { state } = props
  switch (state.status) {
    case 'downloading':
      return (
        <div className="settings-desktop-step">
          <div className="settings-desktop-download"><span>正在下载组件，共 {state.sizeLabel}</span><span className="xm-number">{state.percent}%</span></div>
          <ProgressBar percent={state.percent} label="组件下载进度" />
          <Button variant="quiet" small onClick={props.onCancelDownload}>取消</Button>
        </div>
      )
    case 'download-failed':
      return (
        <div className="settings-desktop-step">
          <p className="failed" role="alert"><Icon name="triangle-alert" size={16} />网络中断，下载未完成</p>
          <Button variant="primary" onClick={props.onEnable}>重试</Button>
        </div>
      )
    case 'elevated':
      return (
        <div className="settings-desktop-step">
          <p className="elevated"><Icon name="shield-alert" size={16} />以管理员身份运行时不可用</p>
          <Button variant="primary" onClick={props.onRestartNormally}>以普通身份重新启动</Button>
        </div>
      )
    case 'needs-permission':
      return null
    case 'off':
    case 'on':
      return <Button variant="primary" className="settings-desktop-enable" onClick={props.onEnable}>启用</Button>
  }
}

function DesktopControlIntroduction(props: DesktopControlPageProps) {
  const { state } = props
  return (
    <SettingsPage section="desktop-control">
      <SettingsCard className="settings-desktop">
        <DesktopPicture dark={props.dark} provider={props.provider} />
        <div className="settings-desktop-text">
          <h2>由 AI 操作本机应用</h2>
          {promises.map(({ icon, label }) => <div key={label}><Icon name={icon} size={18} />{label}</div>)}
          <IntroductionAction {...props} />
        </div>
      </SettingsCard>
      {state.status === 'needs-permission' && (
        <>
          <SettingsHeading>系统授权</SettingsHeading>
          <SettingsCard>
            {permissions.map(({ id, icon, label, detail }) => (
              <SettingsRow key={id} className="settings-permission" title={label} description={detail} leading={<span className="settings-permission-icon"><Icon name={icon} size={18} /></span>}>
                {state[id]
                  ? <span className="settings-ok"><Icon name="circle-check" size={17} />已授权</span>
                  : <Button aria-label={`打开系统设置，授权${label}`} onClick={() => props.onOpenPermission(id)}>打开系统设置</Button>}
              </SettingsRow>
            ))}
          </SettingsCard>
        </>
      )}
    </SettingsPage>
  )
}

export function DesktopControlPage(props: DesktopControlPageProps) {
  const [adding, setAdding] = useState(false)
  const addButton = useRef<HTMLButtonElement>(null)
  const addable = props.addableApps.filter(({ id }) => !props.allowedApps.some((app) => app.id === id))
  if (props.state.status !== 'on') return <DesktopControlIntroduction {...props} />
  return (
    <SettingsPage section="desktop-control" actions={<Switch label="电脑操控" checked onChange={props.onDisable} />}>
      <SettingsHeading>允许的应用</SettingsHeading>
      <SettingsCard>
        {props.allowedApps.map((app) => (
          <div key={app.id} className="settings-row settings-app">
            <ControlledAppIcon app={app} size={40} />
            <b>{app.name}</b>
            <Segmented label={`${app.name} 的操作权限`} options={[{ value: 'ask', label: '每次询问' }, { value: 'always', label: '始终允许' }]} value={app.always ? 'always' : 'ask'} onChange={(value) => props.onAppPermissionChange(app.id, value === 'always')} />
            <IconButton icon="trash-2" iconSize={16} label={`移除 ${app.name}`} title="移除" onClick={() => props.onRemoveApp(app.id)} />
          </div>
        ))}
        <div className="settings-row settings-app-add">
          <button ref={addButton} type="button" className="xm-button quiet" aria-haspopup="menu" aria-expanded={adding} onClick={() => setAdding(true)}><Icon name="plus" size={16} />添加应用</button>
        </div>
      </SettingsCard>
      <SettingsHeading>始终禁止</SettingsHeading>
      <SettingsCard className="settings-forbidden">{forbidden.map(({ icon, label }) => <span key={label}><Icon name={icon} size={17} />{label}</span>)}</SettingsCard>
      <SettingsHeading>操作保护</SettingsHeading>
      <SettingsCard>
        <SettingsRow title="使用鼠标或键盘时自动暂停"><Switch label="使用鼠标或键盘时自动暂停" checked={props.pauseOnInput} onChange={props.onPauseOnInputChange} /></SettingsRow>
        <SettingsRow title="提交、付款和删除前确认"><span className="settings-always-on"><Icon name="lock" size={15} />始终开启</span></SettingsRow>
        <SettingsRow title="停止操作"><KeyCaps keys={['Esc']} /></SettingsRow>
      </SettingsCard>
      {adding && (
        <Popover anchor={addButton} width={236} label="添加应用" compact onClose={() => setAdding(false)}>
          <PopoverCard>
            <div className="settings-menu-title">添加应用</div>
            {addable.map((app) => (
              <button
                key={app.id}
                type="button"
                role="menuitem"
                className="xm-menu-row settings-add-app"
                onClick={() => {
                  setAdding(false)
                  props.onAddApp(app.id)
                }}
              >
                <ControlledAppIcon app={app} size={28} /><span className="xm-spacer">{app.name}</span>
              </button>
            ))}
            {addable.length === 0 && <p className="settings-menu-note">没有可添加的应用</p>}
          </PopoverCard>
        </Popover>
      )}
    </SettingsPage>
  )
}
