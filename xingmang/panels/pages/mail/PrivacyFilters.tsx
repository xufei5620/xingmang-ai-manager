import { useCallback, useContext, useEffect, useRef, useState } from 'react'
import type { MailFrequentSender, MailPrivacyCategory, MailSettings } from '../../../core/mail-contract'
import { Button, IconButton, Switch } from '../../ui/controls'
import { Dialog } from '../../ui/Dialog'
import { Icon, type IconName } from '../../ui/Icon'
import { UpdateDraftDialog, useUpdateEditor } from '../shared/unsaved-text'
import { MailDraftContext } from './unsaved-mail'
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

// 和主进程 readKeywords、normalizeKeyword 一样认同一个词。列表保留先存的写法，不能拿输入原文找。
function keywordKey(word: string): string {
  const text = word.replace(/\s+/g, ' ').trim().normalize('NFKC')
  const visible = text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufe00-\ufe0f\ufeff\ufff9-\ufffb]|\udb40[\udc00-\uddef]/g, '')
  return visible.toLowerCase().replace(/[\s·•・_*|~-]+/g, '')
}

function KeywordFilter({ saved, onChange }: { saved: ReadonlyArray<string>; onChange(keywords: ReadonlyArray<string>): Promise<unknown> }) {
  const [keywords, changeKeywords] = useSentValue(saved, onChange)
  const local = useState('')
  const [text, setText] = useContext(MailDraftContext)?.keyword ?? local
  const [submission, setSubmission] = useState<'saving' | 'settled' | 'failed'>()
  const word = text.trim()
  const saving = submission === 'saving' || submission === 'settled'
  const discard = useCallback(() => setText(''), [setText])
  const editor = useUpdateEditor('邮件过滤关键词', !!word, saving, discard)
  const input = useRef<HTMLInputElement>(null)

  // 保存队列失败时也会正常返回。更新前只有确认已存的列表里有这个词，才能放下原稿。
  useEffect(() => {
    if (submission !== 'settled') return
    const key = keywordKey(word)
    if (!key || !saved.some((other) => keywordKey(other) === key)) {
      setSubmission('failed')
      return
    }
    setSubmission(undefined)
    setText('')
    editor?.close()
  }, [submission, saved, word, editor])

  function add() {
    if (!word || saving) return
    const append = (words: ReadonlyArray<string>) => words.includes(word) ? words : [...words, word]
    if (editor) {
      setSubmission('saving')
      void onChange(append(keywords)).then(() => setSubmission('settled'), () => setSubmission('failed'))
      return
    }
    changeKeywords(append)
    setText('')
    input.current?.focus()
  }
  const form = (
    <form className="mail-keyword-input" onSubmit={(event) => { event.preventDefault(); add() }}>
      <input ref={input} data-autofocus={editor ? true : undefined} value={text} readOnly={saving} maxLength={40} aria-label="添加关键词" placeholder="标题或正文中的词" onChange={(event) => { setText(event.target.value); setSubmission(undefined) }} />
      <Button type="submit" variant="quiet" small disabled={!word || saving}>{saving ? '添加中' : '添加'}</Button>
    </form>
  )
  if (editor) return (
    <UpdateDraftDialog editor={editor} label="邮件过滤关键词">
      <div className="mail-chips">{form}</div>
      {submission === 'failed' && <p role="alert">还没确认保存成功，请核对后重试。</p>}
    </UpdateDraftDialog>
  )
  return (
    <>
      <b className="mail-filter-title">过滤关键词</b>
      <div className="mail-chips">
        {keywords.map((word) => (
          <span key={word} className="mail-chip mail-keyword">{word}<IconButton icon="x" iconSize={14} label={`移除“${word}”`} onClick={() => changeKeywords((words) => words.filter((other) => other !== word))} /></span>
        ))}
        {form}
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
