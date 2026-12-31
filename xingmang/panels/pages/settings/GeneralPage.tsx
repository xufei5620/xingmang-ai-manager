import type { DesktopPlatform } from '../../app/types'
import { Button, Segmented, Switch } from '../../ui/controls'
import { SettingsCard, SettingsHeading, SettingsPage, SettingsRow } from './SettingsLayout'

export type CloseBehavior = 'ask' | 'background' | 'quit'

export interface GeneralPreferences {
  launchAtLogin: boolean
  closeBehavior: CloseBehavior
  checkEnvironmentOnStart: boolean
  desktopNotifications: boolean
  notifyTaskAttention: boolean
  notifyTaskInterrupted: boolean
  notifyLowBalance: boolean
  notifyHighSpend: boolean
  notifyInstallResults: boolean
  notifyAnnouncements: boolean
}

interface GeneralPageProps {
  platform: DesktopPlatform
  preferences: GeneralPreferences
  partialNotifications?: ReadonlyArray<NotificationKey>
  /** 这台电脑上改不了的几项，不显示。 */
  unavailable?: ReadonlyArray<string>
  /** 登记了、系统还没放行这类要客户自己处理的。 */
  launchNote?: string
  onChange(change: Partial<GeneralPreferences>): void
}

type NotificationKey = Extract<keyof GeneralPreferences, `notify${string}`>

const notificationRows: ReadonlyArray<{ key: NotificationKey; label: string }> = [
  { key: 'notifyTaskAttention', label: '任务完成或需要确认' },
  { key: 'notifyTaskInterrupted', label: '任务中断' },
  { key: 'notifyLowBalance', label: '余额不足' },
  { key: 'notifyHighSpend', label: '花费突然变多' },
  { key: 'notifyInstallResults', label: '安装与更新结果' },
  { key: 'notifyAnnouncements', label: '公告与活动' },
]

/** Mac 上没有“托盘”，图标在屏幕顶上的菜单栏里。 */
export function backgroundLabel(platform: DesktopPlatform): string {
  return platform === 'macos' ? '收到菜单栏' : '最小化到托盘'
}

export function GeneralPage({ platform, preferences, unavailable = [], partialNotifications = [], launchNote, onChange }: GeneralPageProps) {
  return (
    <SettingsPage section="general">
      <SettingsHeading>启动与关闭</SettingsHeading>
      <SettingsCard>
        {!unavailable.includes('launchAtLogin') && <SettingsRow title="开机自动启动" description={launchNote}><Switch label="开机自动启动" checked={preferences.launchAtLogin} onChange={(launchAtLogin) => onChange({ launchAtLogin })} /></SettingsRow>}
        <SettingsRow title="关闭窗口时" className="wraps">
          <Segmented<CloseBehavior>
            label="关闭窗口时"
            value={preferences.closeBehavior}
            options={[{ value: 'ask', label: '每次询问' }, { value: 'background', label: backgroundLabel(platform) }, { value: 'quit', label: '退出程序' }]}
            onChange={(closeBehavior) => onChange({ closeBehavior })}
          />
        </SettingsRow>
        <SettingsRow title="启动时检查运行环境"><Switch label="启动时检查运行环境" checked={preferences.checkEnvironmentOnStart} onChange={(checkEnvironmentOnStart) => onChange({ checkEnvironmentOnStart })} /></SettingsRow>
      </SettingsCard>
      <SettingsHeading>通知</SettingsHeading>
      <SettingsCard>
        <SettingsRow title="桌面通知" description="新版本、邮件和换线重启提醒也受此开关控制"><Switch label="桌面通知" checked={preferences.desktopNotifications} onChange={(desktopNotifications) => onChange({ desktopNotifications })} /></SettingsRow>
        {preferences.desktopNotifications && notificationRows.filter(({ key }) => !unavailable.includes(key)).map(({ key, label }) => {
          const partial = partialNotifications.includes(key)
          return (
            <SettingsRow key={key} title={label} description={partial ? '部分开启' : undefined}>
              {partial ? (
                <>
                  <Button aria-label={`${label}全部开启`} onClick={() => onChange({ [key]: true })}>全部开启</Button>
                  <Button aria-label={`${label}全部关闭`} onClick={() => onChange({ [key]: false })}>全部关闭</Button>
                </>
              ) : <Switch label={label} checked={preferences[key]} onChange={(checked) => onChange({ [key]: checked })} />}
            </SettingsRow>
          )
        })}
      </SettingsCard>
    </SettingsPage>
  )
}
