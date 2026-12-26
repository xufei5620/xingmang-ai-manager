import { Button, Segmented, Switch } from '../../ui/controls'
import { Icon } from '../../ui/Icon'
import { SettingsCard, SettingsHeading, SettingsPage, SettingsRow } from './SettingsLayout'

export type RouteChoice = 'auto' | 'route-1' | 'route-2'
export type DownloadSource = 'auto' | 'domestic' | 'official'

export interface NetworkPreferences {
  route: RouteChoice
  remindRestart: boolean
  downloadSource: DownloadSource
  certificate: { name: string; expiryLabel: string } | null
}

interface NetworkPageProps {
  preferences: NetworkPreferences
  onChange(change: Partial<Pick<NetworkPreferences, 'route' | 'remindRestart' | 'downloadSource'>>): void
  onDiagnose(): void
  onAddCertificate(): void
  onRemoveCertificate(): void
}

export function NetworkPage({ preferences, onChange, onDiagnose, onAddCertificate, onRemoveCertificate }: NetworkPageProps) {
  const { certificate } = preferences
  return (
    <SettingsPage section="network">
      <SettingsHeading>网络</SettingsHeading>
      <SettingsCard>
        <SettingsRow title="线路"><Segmented<RouteChoice> label="线路" options={[{ value: 'auto', label: '自动' }, { value: 'route-1', label: '线路 1' }, { value: 'route-2', label: '线路 2' }]} value={preferences.route} onChange={(route) => onChange({ route })} /></SettingsRow>
        <SettingsRow title="切换线路后提醒重启工具"><Switch label="切换线路后提醒重启工具" checked={preferences.remindRestart} onChange={(remindRestart) => onChange({ remindRestart })} /></SettingsRow>
        <SettingsRow title="网络诊断"><Button onClick={onDiagnose}><Icon name="activity" size={16} />开始检测</Button></SettingsRow>
      </SettingsCard>
      <SettingsHeading>下载</SettingsHeading>
      <SettingsCard>
        <SettingsRow title="下载源"><Segmented<DownloadSource> label="下载源" options={[{ value: 'auto', label: '自动' }, { value: 'domestic', label: '国内' }, { value: 'official', label: '官方' }]} value={preferences.downloadSource} onChange={(downloadSource) => onChange({ downloadSource })} /></SettingsRow>
        <SettingsRow title="企业网络证书" description={certificate?.expiryLabel}>
          {certificate
            ? <><span className="settings-value small">{certificate.name}</span><Button variant="quiet" className="danger" onClick={onRemoveCertificate}>移除</Button></>
            : <Button onClick={onAddCertificate}>添加证书</Button>}
        </SettingsRow>
      </SettingsCard>
    </SettingsPage>
  )
}
