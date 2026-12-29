import { useState } from 'react'
import type { UiRouteChoice } from '../../../core/settings-contract'
import { SettingsCard, SettingsRow } from '../../pages/settings/SettingsLayout'
import { SettingsSubdialog } from '../../pages/settings/SettingsSubdialog'
import { Button, Segmented } from '../../ui/controls'
import type { UiDomainAccess, UiDomainApis } from '../bridge'
import { useSettings } from '../settings/local/use-settings'

/** 线路可能在关窗后才写完。由登录页接收结果，保留原来的登录诊断和输入。 */
export function useLoginNetworkDialog(domains: UiDomainAccess | undefined) {
  const [open, setOpen] = useState(false)
  const [service, setService] = useState<UiDomainApis['settings'] | null>(null)
  const [failure, setFailure] = useState('')
  const { data, retry, change } = useSettings(service, ({ text }) => setFailure(text.includes('线路') ? text : `线路未能保存。${text}`))

  function show() {
    // 直到客户打开网络设置才读，只使用不依赖登录的设备设置。
    if (!service) setService(domains?.forSession(null).settings ?? null)
    setOpen(true)
  }

  function onClose() {
    setOpen(false)
  }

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

  const notice = failure && (
    <div role="alert" className="xm-field-error">
      {failure}
      {!open && <button type="button" className="xm-link" onClick={show}>重选线路</button>}
    </div>
  )
  const dialog = open && (
    <SettingsSubdialog label="网络设置" width={460} top={270} className="small" onClose={onClose} footer={<Button variant="primary" onClick={onClose}>返回登录</Button>}>
      <h2>网络设置</h2>
      <p className="settings-lead">更改线路需要重启星芒。返回登录页会保留已填写的内容。</p>
      <SettingsCard>{renderRoute()}</SettingsCard>
      {notice}
    </SettingsSubdialog>
  )
  return { show, dialog, notice: !open && notice }
}
