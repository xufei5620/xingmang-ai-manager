import { useState } from 'react'
import { DesktopControlPage } from '../../pages/settings/DesktopControlPage'
import { SettingsCard, SettingsPage, SettingsRow } from '../../pages/settings/SettingsLayout'
import { SettingsSubdialog } from '../../pages/settings/SettingsSubdialog'
import { Button } from '../../ui/controls'
import type { ProviderLogoName } from '../../ui/ProviderLogo'
import type { DesktopSession, DesktopSessionState } from './desktop-session'
import { desktopControlNotice, toPageState } from './desktop-view'

interface HostDesktopControlSettingsProps {
  readonly session: DesktopSession
  readonly state: DesktopSessionState
  readonly dark: boolean
  readonly provider: ProviderLogoName
}

function doNothing() {}

function Reason({ text, onRetry }: { text: string; onRetry?(): void }) {
  return (
    <SettingsPage section="desktop-control">
      <SettingsCard><SettingsRow title={text}>{onRetry && <Button onClick={onRetry}>重试</Button>}</SettingsRow></SettingsCard>
    </SettingsPage>
  )
}

export function HostDesktopControlSettings({ session, state, dark, provider }: HostDesktopControlSettingsProps) {
  const [explaining, setExplaining] = useState(false)
  const { settings } = state
  if (!settings) return state.settingsFailed ? <Reason text="没有读到电脑操控的设置" onRetry={() => void session.reloadSettings()} /> : null
  if (!settings.offered) return null
  const pageState = toPageState(settings.state)
  if (pageState.status === 'unavailable') return <Reason text={pageState.message} />

  function enable() {
    // 第一次打开，先让客户看一遍窗口里的内容会去哪。
    if (settings?.openedBefore === false) setExplaining(true)
    else void session.enable()
  }

  function agree() {
    setExplaining(false)
    void session.enable()
  }

  return (
    <>
      <DesktopControlPage
        state={pageState}
        dark={dark}
        provider={provider}
        // 每次都问，没有“允许过的软件”。这几样等画面去掉那一栏就跟着删。
        allowedApps={[]}
        addableApps={[]}
        onAppPermissionChange={doNothing}
        onAddApp={doNothing}
        onRemoveApp={doNothing}
        pauseOnInput={settings.pauseOnInput}
        onEnable={enable}
        onDisable={() => void session.disable()}
        onCancelDownload={() => void session.cancelDownload()}
        onRestartNormally={() => void session.restartNormally()}
        onOpenPermission={(permission) => void session.openPermission(permission)}
        onPauseOnInputChange={(enabled) => void session.setPauseOnInput(enabled)}
      />
      <div className="xm-settings-body"><SettingsCard><SettingsRow title="窗口里的内容" description={desktopControlNotice} /></SettingsCard></div>
      {explaining && (
        <SettingsSubdialog
          label="打开电脑操控" width={440} top={210} className="small" onClose={() => setExplaining(false)}
          footer={<><Button onClick={() => setExplaining(false)}>取消</Button><Button variant="primary" onClick={agree}>打开</Button></>}
        >
          <h2>打开电脑操控</h2>
          <p>{desktopControlNotice}</p>
        </SettingsSubdialog>
      )}
    </>
  )
}
