import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import type { MailBody, MailItem, MailReplyDraft } from '../../../core/mail-contract'
import { classNames } from '../../ui/class-names'
import { Button, IconButton, Segmented } from '../../ui/controls'
import { Icon } from '../../ui/Icon'
import { ScrollArea } from '../../ui/ScrollArea'
import type { ToastMessage } from '../../ui/Toast'
import { avatarColor, avatarLetter, describeDay, draftKey, formatReceivedAt, mailProviderNames } from './mail-view'
import type { MailActions } from './types'

type DraftSource = MailReplyDraft['source']
type DraftState = { status: 'writing' } | { status: 'ready'; draft: MailReplyDraft } | { status: 'failed'; error: string }

interface MailReaderProps {
  mail: MailItem
  body: MailBody | null
  now: Date
  actions: MailActions
  notify(message: ToastMessage): void
  onClose(): void
}

function markRange(text: string, range: { start: number; end: number } | null, warning = false): ReactNode {
  if (!range) return text
  return <>{text.slice(0, range.start)}<mark className={warning ? 'warning' : undefined}>{text.slice(range.start, range.end)}</mark>{text.slice(range.end)}</>
}

/** 空里填的是客户自己的字，跟周围的文字一起按显示的先后取出来。 */
function readDraftText(root: HTMLElement): { text: string; firstEmpty: HTMLInputElement | undefined; missing: ReadonlyArray<string> } {
  const inputs = [...root.querySelectorAll('input')]
  const empty = inputs.filter((input) => !input.value.trim())
  function read(node: Node): string {
    if (node instanceof HTMLInputElement) return node.value.trim()
    if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? ''
    if (node instanceof HTMLBRElement) return '\n'
    return [...node.childNodes].map(read).join('')
  }
  return { text: read(root).trim(), firstEmpty: empty[0], missing: empty.map((input) => input.placeholder) }
}

function DraftText({ draft, textRef }: { draft: MailReplyDraft; textRef: React.RefObject<HTMLDivElement | null> }) {
  return (
    <div ref={textRef} className="mail-draft-text" role="textbox" aria-multiline="true" aria-label="回复草稿，可编辑" contentEditable="plaintext-only" suppressContentEditableWarning spellCheck={false}>
      {draft.parts.map((part, index) => part.kind === 'text'
        ? <span key={index}>{part.text}</span>
        : <input key={part.blankId} contentEditable={false} autoComplete="off" placeholder={part.label} aria-label={`填写${part.label}`} />)}
    </div>
  )
}

function ReplyArea({ mail, actions, notify, onDone }: Pick<MailReaderProps, 'mail' | 'actions' | 'notify'> & { onDone(): void }) {
  const [chosen, setChosen] = useState<string>()
  const [instruction, setInstruction] = useState('')
  const [drafts, setDrafts] = useState<Readonly<Record<string, DraftState>>>({})
  const input = useRef<HTMLInputElement>(null)
  const text = useRef<HTMLDivElement>(null)
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => { alive.current = false }
  }, [])
  const current = chosen === undefined ? undefined : drafts[chosen]

  async function write(source: DraftSource) {
    const key = draftKey(source)
    setChosen(key)
    const known = drafts[key]?.status
    if (known === 'writing' || known === 'ready') return
    setDrafts((all) => ({ ...all, [key]: { status: 'writing' } }))
    const result = await actions.draftReply(mail.mailId, source)
    if (!alive.current) return
    setDrafts((all) => ({ ...all, [key]: result.error === undefined ? { status: 'ready', draft: result.data } : { status: 'failed', error: result.error } }))
  }

  function writeOwn(event: FormEvent) {
    event.preventDefault()
    if (instruction.trim()) void write({ instruction: instruction.trim() })
    else {
      input.current?.focus()
      notify({ text: '请输入回复要求' })
    }
  }

  async function copy() {
    if (!text.current) return
    const { text: value, firstEmpty, missing } = readDraftText(text.current)
    if (firstEmpty) {
      firstEmpty.focus()
      notify({ text: `请填写：${missing.join('、')}` })
      return
    }
    if (!await actions.copy(value)) {
      notify({ text: '复制失败，请手动选择文字复制' })
      return
    }
    actions.openWebmail(mail.providerId, 'inbox')
    const name = mailProviderNames[mail.providerId]
    notify({ text: `已复制，并打开${/^[A-Za-z]/.test(name) ? ' ' : ''}${name}` })
  }

  return (
    <div className="mail-reader-foot">
      <b>回复草稿</b>
      {mail.replyOptions.length > 0 && (
        <div className="mail-chips">
          {mail.replyOptions.map(({ optionId, label }) => <button key={optionId} type="button" className="mail-chip" aria-pressed={chosen === `option:${optionId}`} onClick={() => void write({ optionId })}>{label}</button>)}
        </div>
      )}
      <form className={classNames('mail-instruction', chosen?.startsWith('custom:') && 'chosen')} onSubmit={writeOwn}>
        <input ref={input} value={instruction} maxLength={200} autoComplete="off" aria-label="自定义回复要求" placeholder="自定义回复要求" onChange={(event) => setInstruction(event.target.value)} />
        <Button type="submit" variant="quiet">生成草稿</Button>
      </form>
      {current?.status === 'writing' && <div className="mail-draft" role="status"><span className="mail-thinking">生成中</span></div>}
      {current?.status === 'failed' && <div className="mail-draft" role="alert"><span className="mail-draft-failed">{current.error}</span></div>}
      {current?.status === 'ready' && (
        <>
          <div className="mail-draft"><DraftText key={chosen} draft={current.draft} textRef={text} />{current.draft.chineseMeaning && <small>{current.draft.chineseMeaning}</small>}</div>
          <div className="mail-reader-buttons"><Button variant="primary" onClick={() => void copy()}><Icon name="copy" size={16} />复制并打开邮箱</Button><Button variant="quiet" onClick={onDone}>标为已回复</Button></div>
        </>
      )}
    </div>
  )
}

export function MailReader({ mail, body, now, actions, notify, onClose }: MailReaderProps) {
  const [language, setLanguage] = useState<'original' | 'chinese'>('original')
  const [translating, setTranslating] = useState(false)
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => { alive.current = false }
  }, [])
  const translation = body?.translation ?? null
  const chinese = language === 'chinese' ? translation : null

  async function translate() {
    setTranslating(true)
    const result = await actions.translate(mail.mailId)
    if (!alive.current) return
    setTranslating(false)
    if (result.error === undefined) setLanguage('chinese')
    else notify({ text: result.error })
  }

  function finish() {
    actions.setDone(mail.mailId, !mail.done)
    if (!mail.done) {
      onClose()
      notify({ text: '已标记', actionLabel: '撤销', onAction: () => actions.setDone(mail.mailId, false) })
    }
  }

  async function toggleReminder() {
    const on = mail.reminder !== 'on'
    const result = await actions.setReminder(mail.mailId, on)
    if (result.error !== undefined) notify({ text: result.error })
    else if (on && mail.deadline?.date) {
      const eve = new Date(`${mail.deadline.date}T00:00:00Z`)
      eve.setUTCDate(eve.getUTCDate() - 1)
      notify({ text: `将于 ${describeDay(eve.toISOString().slice(0, 10)).monthDay}提醒` })
    } else notify({ text: '已取消提醒' })
  }

  function markImportant() {
    actions.setImportant(mail.mailId, true)
    onClose()
    notify({ text: `已将“${mail.senderName}”设为重要发件人`, actionLabel: '撤销', onAction: () => actions.setImportant(mail.mailId, false) })
  }

  return (
    <section className="mail-card mail-panel" aria-label={mail.subject}>
      <header>
        <span className="mail-avatar" style={{ background: mail.bucket === 'other' ? '#e4eaf2' : avatarColor(mail.senderName) }}>{avatarLetter(mail.senderName)}</span>
        <div><b>{mail.senderName}</b><small>{formatReceivedAt(mail.receivedAt, now)}，{mailProviderNames[mail.providerId]}</small></div>
        {translation && <Segmented<'original' | 'chinese'> label="语言" value={language} options={[{ value: 'original', label: '原文' }, { value: 'chinese', label: '中文' }]} onChange={setLanguage} />}
        <IconButton icon="x" label="关闭" title="关闭 Esc" onClick={onClose} />
      </header>
      <div className="mail-reader-scroll">
        <ScrollArea>
          <div className="mail-reader-body">
            {mail.foreignLanguage && body && !translation && (
              <div className="mail-translate"><span>{mail.foreignLanguage}邮件</span><Button disabled={translating} onClick={() => void translate()}><Icon name="languages" size={16} />{translating ? '翻译中' : '翻译为中文'}</Button></div>
            )}
            <h3>{chinese?.subject ?? mail.subject}</h3>
            {mail.suspicious && body && (
              <div className="mail-warning"><Icon name="shield-alert" size={20} /><div><b>疑似诈骗邮件</b><span>{body.suspiciousNote ?? '请勿点击链接或填写密码。'}</span></div></div>
            )}
            {mail.needsLook && <p className="mail-note">AI 未能给出可靠结论，请查看原文</p>}
            {!body && <p className="mail-note" role="status">正在读取</p>}
            {chinese
              ? chinese.paragraphs.map((paragraph, index) => <p key={index}>{index === body?.quote?.paragraph ? <mark>{paragraph.text}</mark> : paragraph.text}{!paragraph.translated && <small className="mail-untranslated">此段未翻译</small>}</p>)
              : body?.paragraphs.map((paragraph, index) => {
                const warning = mail.suspicious && body.suspiciousQuote?.paragraph === index
                return <p key={index}>{warning ? markRange(paragraph, body.suspiciousQuote, true) : markRange(paragraph, body.quote?.paragraph === index ? body.quote : null)}</p>
              })}
            {chinese?.numbersMismatch && <p className="mail-note strong">部分数字与原文不一致，请核对原文</p>}
            {chinese && <p className="mail-note">由 AI 翻译，请以原文为准</p>}
            {mail.truncated && <p className="mail-note">邮件较长，仅分析了部分内容</p>}
            {body && body.hiddenLinkCount > 0 && <p className="mail-note">链接已屏蔽</p>}
          </div>
        </ScrollArea>
      </div>
      {mail.bucket === 'reply' && !mail.done && !mail.suspicious ? <ReplyArea mail={mail} actions={actions} notify={notify} onDone={finish} />
        : mail.bucket === 'other' ? !mail.suspicious && <div className="mail-reader-foot row"><Button onClick={markImportant}>标为重要</Button></div>
          : (
            <div className="mail-reader-foot row">
              {mail.reminder !== 'unavailable' && !mail.done && <Button onClick={() => void toggleReminder()}><Icon name="bell" size={16} />{mail.reminder === 'on' ? '已设置提醒' : '提前一天提醒'}</Button>}
              <Button variant="quiet" onClick={finish}>{mail.done ? '取消标记' : '标为已处理'}</Button>
            </div>
          )}
    </section>
  )
}
