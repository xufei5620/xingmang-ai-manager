import type {
  RemoteControlChannelId,
  RemoteControlChannelSnapshot,
  RemoteControlPreferences,
  RemoteControlSnapshot,
} from '../../../core/remote-control-contract'
import { sidebarApps } from '../../app/navigation'
import { PageHeader } from '../../app/PageHeader'
import feishu from '../../assets/phone/feishu.svg'
import weixin from '../../assets/payments/wechat.svg'
import { AppTile } from '../../ui/AppTile'
import type { BackTarget } from '../../ui/BackButton'
import { classNames } from '../../ui/class-names'
import { Button, Switch } from '../../ui/controls'
import { ScrollArea } from '../../ui/ScrollArea'
import { channelNames, describeChannel, type PhoneChannelAction } from './phone-status'
import { PhoneIllustration } from './PhoneIllustration'
import './phone.css'

interface PhonePageProps {
  /** 还没读到时给 null，按钮先不画，免得把没读到当成没连接。 */
  snapshot: RemoteControlSnapshot | null
  /** 第一次就没读到时的原因。 */
  loadError: string | null
  /** 正在处理的渠道，它的按钮先不能点。 */
  busyChannel: RemoteControlChannelId | null
  back: BackTarget
  onReload(): void
  onAction(channel: RemoteControlChannelId, action: PhoneChannelAction): void
  /** 「断开」先打开一个弹窗：绑定的是谁、换手机、暂时关闭都在那里。 */
  onManage(channel: RemoteControlChannelId): void
  onPreferenceChange(change: Partial<RemoteControlPreferences>): void
}

const channelLogos: Record<RemoteControlChannelId, string> = { feishu, weixin }

const preferenceRows: ReadonlyArray<{ id: keyof RemoteControlPreferences; label: string; hintWhenOn?: string }> = [
  { id: 'notifyOnRequest', label: '需要确认时通知我' },
  { id: 'notifyOnComplete', label: '任务完成时通知我' },
  { id: 'viewOnly', label: '仅允许查看，不允许修改文件', hintWhenOn: '手机可以查看进度、停止和拒绝，不能下达任务或同意操作' },
]

const app = sidebarApps.find(({ id }) => id === 'phone')

function ChannelRow({ channel, disabled, busy, onAction, onManage }: {
  channel: RemoteControlChannelSnapshot
  disabled: boolean
  busy: boolean
} & Pick<PhonePageProps, 'onAction' | 'onManage'>) {
  const id = channel.channel
  const name = channelNames[id]
  const { detail, attention, action, canDisconnect } = describeChannel(channel)
  return (
    <div className="phone-channel">
      <span className="phone-logo"><img src={channelLogos[id]} width={34} height={34} alt="" /></span>
      <div className="phone-channel-name">
        <b>{name}</b>
        {detail && <small className={classNames(attention && 'attention')} role="status">{detail}</small>}
      </div>
      {/* 不能用的时候也要能断开，客户才删得掉绑定。 */}
      {canDisconnect && <Button variant="quiet" disabled={busy} aria-label={`断开${name}`} onClick={() => onManage(id)}>断开</Button>}
      {action && <Button variant="primary" disabled={disabled || busy} aria-label={`${action.label}${name}`} onClick={() => onAction(id, action.id)}>{action.label}</Button>}
    </div>
  )
}

export function PhonePage({ snapshot, loadError, busyChannel, back, onReload, onAction, onManage, onPreferenceChange }: PhonePageProps) {
  const unavailable = snapshot?.unavailableReason ?? null
  const preferences = snapshot?.preferences ?? null
  const weixinInUse = snapshot?.channels.some(({ channel, state }) => channel === 'weixin' && state !== 'not-connected')
  const unreadable = loadError ?? (snapshot && !preferences ? '暂时无法读取遥控设置，原有设置未改动' : null)
  return (
    <div className="phone-page">
      <PageHeader title="手机遥控" back={back} media={app && <AppTile icon={app.icon} background={app.background} size={28} />} />
      <div className="phone-layout">
        <PhoneIllustration />
        <div className="phone-side"><ScrollArea>
          <div className="phone-content">
            <h2>离开电脑，<br />也能掌握任务进展</h2>
            <p>在飞书或微信中查看进度、确认操作、下达任务。</p>
            {unavailable && <div className="phone-notice" role="alert">{unavailable}</div>}
            {snapshot && (
              <div className="phone-card">
                {snapshot.channels.map((channel) => (
                  <ChannelRow
                    key={channel.channel}
                    channel={channel}
                    disabled={Boolean(unavailable) || !preferences}
                    busy={busyChannel === channel.channel}
                    onAction={onAction}
                    onManage={onManage}
                  />
                ))}
              </div>
            )}
            {unreadable && (
              <div className="phone-notice with-action" role="alert">
                <span>{unreadable}</span>
                <Button small onClick={onReload}>重新读取</Button>
              </div>
            )}
            {preferences && (
              <div className="phone-card">
                {preferenceRows.map(({ id, label, hintWhenOn }) => (
                  <div key={id} className="phone-preference">
                    <span>{label}{hintWhenOn && preferences[id] && <small>{hintWhenOn}</small>}</span>
                    <Switch label={label} checked={preferences[id]} onChange={(checked) => onPreferenceChange({ [id]: checked })} />
                  </div>
                ))}
              </div>
            )}
            {weixinInUse && <p className="phone-footnote">微信长时间未对话时，通知可能无法送达。重要任务建议使用飞书。</p>}
            {snapshot?.credentialsSessionOnly && <p className="phone-footnote">这台电脑无法安全保存登录信息，关闭星芒后需要重新连接。</p>}
          </div>
        </ScrollArea></div>
      </div>
    </div>
  )
}
