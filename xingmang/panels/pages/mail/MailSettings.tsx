import { useState } from 'react'
import type { MailboxSummary } from '../../../core/mail-contract'
import { PageHeader } from '../../app/PageHeader'
import { Button } from '../../ui/controls'
import { Dialog } from '../../ui/Dialog'
import { Icon } from '../../ui/Icon'
import { ScrollArea } from '../../ui/ScrollArea'
import type { ToastMessage } from '../../ui/Toast'
import { useLeaveGuard } from '../shared/unsaved-text'
import { credentialGuides, mailboxName, mailProviderIds, mailProviderNames, outlookNotice, showTime, stepDailyTime, supportedMailSuffixes } from './mail-view'
import { MailLogo, ModelLogo } from './MailLogo'
import { PrivacyFilters } from './PrivacyFilters'
import { TimeStepper } from './TimeStepper'
import type { MailActions, MailData, MailView } from './types'
import { useSentValue } from './use-sent-value'

interface MailSettingsProps {
  data: MailData
  actions: MailActions
  onView(view: MailView): void
  notify(message: ToastMessage): void
}

/** 断开就找不回来了，先问一句，停在“取消”上。 */
export function DisconnectDialog({ mailbox, last, onCancel, onConfirm }: { mailbox: MailboxSummary; last: boolean; onCancel(): void; onConfirm(): void }) {
  const name = mailboxName(mailbox.providerId, mailbox.maskedAddress)
  const gap = /^[A-Za-z]/.test(name) ? ' ' : ''
  return (
    <Dialog label={`断开${gap}${name}`} width={420} className="mail-confirm" onClose={onCancel}>
      <h2>断开{gap}{name}？</h2>
      <p>将删除 {mailbox.maskedAddress} 的{credentialGuides[mailbox.providerId].credentialName}，以及本机保存的邮件、汇报内容和提醒，无法恢复。邮箱里的邮件不受影响。{last && '这是最后一个邮箱，断开后每日汇报将关闭。'}</p>
      <div><Button data-autofocus onClick={onCancel}>取消</Button><Button variant="danger" onClick={onConfirm}>断开</Button></div>
    </Dialog>
  )
}

export function MailSettings({ data, actions, onView, notify }: MailSettingsProps) {
  const { mailboxes, settings, aiOptions, frequentSenders, sessionOnly } = data.state
  const leave = useLeaveGuard()
  const [leaving, setLeaving] = useState<string>()
  const [disconnecting, setDisconnecting] = useState<string>()
  const [dailyTime, changeDailyTime] = useSentValue(settings.dailyTime, actions.setDailyTime)
  const unconnected = mailProviderIds.filter((id) => !mailboxes.some(({ providerId }) => providerId === id))
  const model = aiOptions.find(({ family }) => family === settings.aiFamily)
  const asked = mailboxes.find(({ mailboxId }) => mailboxId === leaving)
  async function disconnect({ mailboxId, providerId, maskedAddress }: MailboxSummary) {
    setLeaving(undefined)
    setDisconnecting(mailboxId)
    const name = mailboxName(providerId, maskedAddress)
    const result = await actions.disconnect(mailboxId)
    setDisconnecting(undefined)
    notify({ text: result.error ?? `已断开${/^[A-Za-z]/.test(name) ? ' ' : ''}${name}，${credentialGuides[providerId].credentialName}和本地邮件已删除` })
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
                    <span className="mail-row-text">
                      <b>{mailboxName(providerId, maskedAddress)}</b>
                      <small>{maskedAddress}</small>
                      {health !== 'ok' && <small className="failed">{health === 'credential-invalid' ? `${credentialGuides[providerId].credentialName}已失效` : '暂时无法连接'}</small>}
                    </span>
                    {health === 'credential-invalid' && <Button onClick={() => onView({ screen: 'setup', step: 'credential', providerId, mailboxId, from: 'settings' })}>重新连接</Button>}
                    <Button variant="quiet" disabled={disconnecting !== undefined} onClick={() => mailboxes.length === 1 ? leave(() => setLeaving(mailboxId)) : setLeaving(mailboxId)}>断开</Button>
                  </div>
                ))}
                {unconnected.length > 0 && (
                  <div className="mail-add">
                    <span>添加邮箱</span>
                    {unconnected.map((providerId) => <Button key={providerId} title={supportedMailSuffixes(providerId)} onClick={() => onView({ screen: 'setup', step: 'credential', providerId, from: 'settings' })}><MailLogo providerId={providerId} size={18} />{mailProviderNames[providerId]}{providerId === 'netease' && ' / 126 / yeah'}</Button>)}
                    <small>{outlookNotice}</small>
                  </div>
                )}
              </div>
              <h2>隐私过滤</h2>
              <PrivacyFilters settings={settings} senders={frequentSenders} showKeywords onFilteredChange={actions.setFiltered} onSenderBlocked={actions.setSenderBlocked} onKeywordsChange={actions.setKeywords} />
            </section>
            <section>
              <h2>每日更新时间</h2>
              <div className="mail-card mail-time"><div><b aria-live="polite">{showTime(dailyTime)}</b><TimeStepper time={dailyTime} hideTime onStep={(minutes) => changeDailyTime((time) => stepDailyTime(time, minutes))} /></div><p>{data.state.historyNotice ?? '如电脑未开机，将在开机后补充生成'}</p></div>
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
      {asked && <DisconnectDialog mailbox={asked} last={mailboxes.length === 1} onCancel={() => setLeaving(undefined)} onConfirm={() => void disconnect(asked)} />}
    </>
  )
}
