import { PageHeader } from '../../app/PageHeader'
import { Button } from '../../ui/controls'
import { Icon } from '../../ui/Icon'
import { ScrollArea } from '../../ui/ScrollArea'
import type { ToastMessage } from '../../ui/Toast'
import { mailProviderIds, mailProviderNames, showTime } from './mail-view'
import { MailLogo, ModelLogo } from './MailLogo'
import { PrivacyFilters } from './PrivacyFilters'
import { TimeStepper } from './TimeStepper'
import type { MailActions, MailData, MailView } from './types'

interface MailSettingsProps {
  data: MailData
  actions: MailActions
  onView(view: MailView): void
  notify(message: ToastMessage): void
}

export function MailSettings({ data, actions, onView, notify }: MailSettingsProps) {
  const { mailboxes, settings, aiOptions, frequentSenders, sessionOnly } = data.state
  const unconnected = mailProviderIds.filter((id) => !mailboxes.some(({ providerId }) => providerId === id))
  const model = aiOptions.find(({ family }) => family === settings.aiFamily)
  async function disconnect(mailboxId: string, name: string) {
    const result = await actions.disconnect(mailboxId)
    notify({ text: result.error ?? `已断开${/^[A-Za-z]/.test(name) ? ' ' : ''}${name}，授权码和本地邮件已删除` })
  }
  return (
    <>
      <PageHeader title="汇报设置" />
      <div className="mail-settings-scroll">
        <ScrollArea>
          <div className="mail-settings">
            {sessionOnly && <p className="mail-session-only"><Icon name="lock" size={16} />当前系统无法加密保存。授权码和汇报仅保留到退出软件。</p>}
            <section>
              <h2>已连接的邮箱</h2>
              <div className="mail-card mail-rows">
                {mailboxes.map(({ mailboxId, providerId, maskedAddress, health }) => (
                  <div key={mailboxId}>
                    <MailLogo providerId={providerId} size={28} />
                    <span className="mail-row-text"><b>{mailProviderNames[providerId]}</b><small className={health === 'ok' ? undefined : 'failed'}>{health === 'ok' ? maskedAddress : health === 'credential-invalid' ? '授权码已失效' : '暂时无法连接'}</small></span>
                    {health === 'credential-invalid' && <Button onClick={() => onView({ screen: 'setup', step: 'credential', providerId, mailboxId, from: 'settings' })}>重新连接</Button>}
                    <Button variant="quiet" onClick={() => void disconnect(mailboxId, mailProviderNames[providerId])}>断开</Button>
                  </div>
                ))}
                {unconnected.length > 0 && (
                  <div className="mail-add">
                    <span>添加邮箱</span>
                    {unconnected.map((providerId) => <Button key={providerId} onClick={() => onView({ screen: 'setup', step: 'credential', providerId, from: 'settings' })}><MailLogo providerId={providerId} size={18} />{mailProviderNames[providerId]}</Button>)}
                  </div>
                )}
              </div>
              <h2>隐私过滤</h2>
              <PrivacyFilters settings={settings} senders={frequentSenders} showKeywords onFilteredChange={actions.setFiltered} onSenderBlocked={actions.setSenderBlocked} onKeywordsChange={actions.setKeywords} />
            </section>
            <section>
              <h2>每日更新时间</h2>
              <div className="mail-card mail-time"><div><b aria-live="polite">{showTime(settings.dailyTime)}</b><TimeStepper time={settings.dailyTime} hideTime onChange={actions.setDailyTime} /></div><p>如电脑未开机，将在开机后补充生成</p></div>
              <h2>分析模型</h2>
              <div className="mail-card mail-models" role="radiogroup" aria-label="分析模型">
                {aiOptions.map(({ family, displayName, available, unavailableReason }) => (
                  <button key={family} type="button" role="radio" className="xm-menu-row" aria-checked={family === settings.aiFamily} aria-disabled={!available || undefined} onClick={() => available && actions.setAiFamily(family)}>
                    <span className="xm-provider-badge"><ModelLogo family={family} size={20} /></span><span>{displayName}</span>{!available && <small>{unavailableReason}</small>}<i>{family === settings.aiFamily && <Icon name="check" size={18} className="xm-menu-check" />}</i>
                  </button>
                ))}
              </div>
              {model && <p className="mail-disclosure">{data.disclosure(model.displayName)}</p>}
            </section>
          </div>
        </ScrollArea>
      </div>
    </>
  )
}
