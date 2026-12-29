import { Button, Segmented, Switch } from '../../ui/controls'
import { Icon } from '../../ui/Icon'
import { SettingsCard, SettingsHeading, SettingsPage, SettingsRow } from './SettingsLayout'

export type RouteChoice = 'auto' | 'route-1' | 'route-2'
export type DownloadSource = 'auto' | 'domestic' | 'official'

export interface NetworkPreferences {
  route: RouteChoice
  remindRestart: boolean
  downloadSource: DownloadSource
  /** 不给就不显示这一行。 */
  certificate?: { name: string; expiryLabel: string } | null
}

interface NetworkPageProps {
  preferences: NetworkPreferences
  onChange(change: Partial<Pick<NetworkPreferences, 'route' | 'remindRestart' | 'downloadSource'>>): void
  /** 新选择的线路在下次启动时生效。 */
  routePending?: boolean
  /** 不给就没有“网络诊断”。 */
  onDiagnose?(): void
  onAddCertificate?(): void
  onRemoveCertificate?(): void
}

export function NetworkPage({ preferences, routePending, onChange, onDiagnose, onAddCertificate, onRemoveCertificate }: NetworkPageProps) {
  const { certificate } = preferences
  return (
    <SettingsPage section="network">
      <SettingsHeading>网络</SettingsHeading>
      <SettingsCard>
        <SettingsRow title="线路" description={routePending ? '当前仍用原线路，新线路在重启星芒后生效' : '更改后需重启星芒'}><Segmented<RouteChoice> label="线路" options={[{ value: 'auto', label: '自动' }, { value: 'route-1', label: '线路 1' }, { value: 'route-2', label: '线路 2' }]} value={preferences.route} onChange={(route) => onChange({ route })} /></SettingsRow>
        <SettingsRow title="切换线路后提醒重启工具" description="星芒因连接失败自动切换线路时，提醒你重启受影响的工具"><Switch label="切换线路后提醒重启工具" checked={preferences.remindRestart} onChange={(remindRestart) => onChange({ remindRestart })} /></SettingsRow>
        {onDiagnose && <SettingsRow title="网络诊断"><Button onClick={onDiagnose}><Icon name="activity" size={16} />开始检测</Button></SettingsRow>}
      </SettingsCard>
      <SettingsHeading>下载</SettingsHeading>
      <SettingsCard>
        <SettingsRow title="下载源" description="决定命令行工具（通过 npm 安装）、DeepSeek、Node.js 和 Git 优先从哪里下载。不影响星芒更新、桌面应用和 Python。"><Segmented<DownloadSource> label="下载源" options={[{ value: 'auto', label: '自动' }, { value: 'domestic', label: '国内' }, { value: 'official', label: '官方' }]} value={preferences.downloadSource} onChange={(downloadSource) => onChange({ downloadSource })} /></SettingsRow>
        {certificate !== undefined && <SettingsRow title="企业网络证书" description={certificate?.expiryLabel}>
            {certificate
              ? <><span className="settings-value small">{certificate.name}</span><Button variant="quiet" className="danger" onClick={onRemoveCertificate}>移除</Button></>
              : <Button onClick={onAddCertificate}>添加证书</Button>}
          </SettingsRow>}
      </SettingsCard>
    </SettingsPage>
  )
}
