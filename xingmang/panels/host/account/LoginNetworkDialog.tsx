import { useState } from 'react'
import type { UiRouteChoice } from '../../../core/settings-contract'
import { SettingsCard, SettingsRow } from '../../pages/settings/SettingsLayout'
import { SettingsSubdialog } from '../../pages/settings/SettingsSubdialog'
import { Button, Segmented } from '../../ui/controls'
import type { UiDomainAccess } from '../bridge'
import { useSettings } from '../settings/local/use-settings'

interface LoginNetworkDialogProps {
  readonly domains: UiDomainAccess | undefined
  onClose(): void
}

/** 过期时完整设置不能打开。这里只用不依赖登录的设备设置，只展示和修改线路。 */
export function LoginNetworkDialog({ domains, onClose }: LoginNetworkDialogProps) {
  const [service] = useState(() => domains?.forSession(null).settings ?? null)
  const [failure, setFailure] = useState('')
  const { data, retry, change } = useSettings(service, ({ text }) => setFailure(text))

  function renderRoute() {
    if (!service || (data.status === 'ready' && data.value.unavailable.includes('route'))) {
      return <SettingsRow title={<span role="alert">暂时无法切换线路，请稍后再试。</span>} />
    }
    if (data.status === 'failed') {
      return <SettingsRow title={<span role="alert">{data.message}</span>}><Button onClick={retry}>重试</Button></SettingsRow>
    }
    if (data.status === 'loading') return <SettingsRow title={<span role="status">正在读取线路</span>} />
    const { settings, pendingRestart } = data.value
    return (
      <SettingsRow title="线路" description={pendingRestart.includes('route') ? '重启星芒后生效' : undefined}>
        <Segmented<UiRouteChoice>
          label="线路"
          options={[{ value: 'auto', label: '自动' }, { value: 'route-1', label: '线路 1' }, { value: 'route-2', label: '线路 2' }]}
          value={settings.route}
          onChange={(route) => {
            if (route === settings.route) return
            setFailure('')
            change({ route })
          }}
        />
      </SettingsRow>
    )
  }

  return (
    <SettingsSubdialog label="网络设置" width={460} top={270} className="small" onClose={onClose} footer={<Button variant="primary" onClick={onClose}>返回登录</Button>}>
      <h2>网络设置</h2>
      <p className="settings-lead">更改线路需要重启星芒。返回登录页会保留已填写的内容。</p>
      <SettingsCard>{renderRoute()}</SettingsCard>
      {failure && <div role="alert" className="xm-field-error">{failure}</div>}
    </SettingsSubdialog>
  )
}
