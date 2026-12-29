import { useRef, useState } from 'react'
import type { MailFrequentSender, MailPrivacyCategory, MailSettings } from '../../../core/mail-contract'
import { Button, IconButton, Switch } from '../../ui/controls'
import { Dialog } from '../../ui/Dialog'
import { Icon, type IconName } from '../../ui/Icon'
import { useUnsavedMail } from './unsaved-mail'
import { useSentValue } from './use-sent-value'

const categories: ReadonlyArray<{ id: MailPrivacyCategory; label: string; hint: string; icon: IconName }> = [
  { id: 'bank', label: '银行与支付', hint: '账单、付款通知', icon: 'landmark' },
  { id: 'medical', label: '医疗与体检', hint: '挂号、报告', icon: 'heart-pulse' },
  { id: 'payroll', label: '工资、税务与社保', hint: '工资条、缴费记录', icon: 'file-text' },
]

interface PrivacyFiltersProps {
  settings: MailSettings
  senders: ReadonlyArray<MailFrequentSender>
  /** 第一次设置时不出现，免得一上来要填的太多。 */
  showKeywords?: boolean
  onFilteredChange(category: MailPrivacyCategory, filtered: boolean): void
  onSenderBlocked(senderId: string, blocked: boolean): void
  onKeywordsChange(keywords: ReadonlyArray<string>): Promise<unknown>
}

function KeywordFilter({ saved, onChange }: { saved: ReadonlyArray<string>; onChange(keywords: ReadonlyArray<string>): Promise<unknown> }) {
  const [keywords, changeKeywords] = useSentValue(saved, onChange)
  const [text, setText] = useState('')
  useUnsavedMail('邮件过滤关键词', text.trim() !== '')
  const input = useRef<HTMLInputElement>(null)
  function add() {
    const word = text.trim()
    if (word) changeKeywords((words) => words.includes(word) ? words : [...words, word])
    setText('')
    input.current?.focus()
  }
  return (
    <>
      <b className="mail-filter-title">过滤关键词</b>
      <div className="mail-chips">
        {keywords.map((word) => (
          <span key={word} className="mail-chip mail-keyword">{word}<IconButton icon="x" iconSize={14} label={`移除“${word}”`} onClick={() => changeKeywords((words) => words.filter((other) => other !== word))} /></span>
        ))}
        <form className="mail-keyword-input" onSubmit={(event) => { event.preventDefault(); add() }}>
          <input ref={input} value={text} maxLength={40} aria-label="添加关键词" placeholder="标题或正文中的词" onChange={(event) => setText(event.target.value)} />
          <Button type="submit" variant="quiet" small disabled={!text.trim()}>添加</Button>
        </form>
      </div>
    </>
  )
}

export function PrivacyFilters({ settings, senders, showKeywords, onFilteredChange, onSenderBlocked, onKeywordsChange }: PrivacyFiltersProps) {
  const [asking, setAsking] = useState<MailPrivacyCategory>()
  const askingLabel = categories.find(({ id }) => id === asking)?.label ?? ''
  return (
    <>
      <div className="mail-card mail-rows mail-filters">
        <div><span className="mail-row-icon"><Icon name="key-round" size={18} /></span><b>验证码与登录提醒</b><small>始终过滤</small></div>
        {categories.map(({ id, label, hint, icon }) => (
          <div key={id}>
            <span className="mail-row-icon"><Icon name={icon} size={18} /></span><b title={hint}>{label}</b>
            <Switch checked={settings.filtered[id]} label={`过滤${label}`} onChange={(filtered) => filtered ? onFilteredChange(id, true) : setAsking(id)} />
          </div>
        ))}
      </div>
      {senders.length > 0 && (
        <>
          <b className="mail-filter-title">过滤指定发件人</b>
          <div className="mail-chips">
            {senders.map(({ senderId, name, mailCount, blocked }) => (
              <button key={senderId} type="button" className="mail-chip" aria-pressed={blocked} title={`${mailCount} 封`} onClick={() => onSenderBlocked(senderId, !blocked)}>{blocked && <Icon name="eye-off" size={15} />}{name}</button>
            ))}
          </div>
          <p className="mail-filter-note">名单来自最近来信的发件人，仅在本机读取</p>
        </>
      )}
      {showKeywords && <KeywordFilter saved={settings.blockedKeywords} onChange={onKeywordsChange} />}
      {asking && (
        <Dialog label={`停止过滤${askingLabel}`} width={420} className="mail-confirm" onClose={() => setAsking(undefined)}>
          <h2>停止过滤“{askingLabel}”？</h2>
          <p>此类邮件的标题和正文将经星芒服务器发送给所选模型分析。</p>
          <div><Button data-autofocus onClick={() => setAsking(undefined)}>取消</Button><Button variant="primary" onClick={() => { onFilteredChange(asking, false); setAsking(undefined) }}>停止过滤</Button></div>
        </Dialog>
      )}
    </>
  )
}
