import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type FormEvent, type ReactNode, type RefObject } from 'react'
import type { MailBody, MailItem, MailRef, MailReplyDraft } from '../../../core/mail-contract'
import { classNames } from '../../ui/class-names'
import { Button, IconButton, Segmented } from '../../ui/controls'
import { Icon } from '../../ui/Icon'
import { ScrollArea } from '../../ui/ScrollArea'
import type { ToastMessage } from '../../ui/Toast'
import { UpdateDraftDialog, useLeaveGuard, type DraftEditor } from '../shared/unsaved-text'
import { useUnsavedMail } from './unsaved-mail'
import { avatarColor, avatarLetter, describeDay, draftKey, formatReceivedAt } from './mail-view'
import { confirmCopiedReply, discardReplyEdits, editDraft, readDraft, readyDraft, requestedDraft, savedDraftsFor, type DraftPiece, type DraftState, type ReplyWorkStore } from './reply-work'
import type { MailActions, MailMarkReceipt } from './types'

type DraftSource = MailReplyDraft['source']

interface MailReaderProps {
  mail: MailItem
  mailboxLabel: string
  /** 这封信在哪一份汇报里。 */
  reportId: string
  body: MailBody | null
  bodyFailure: string | null
  marking: boolean
  markFailure?: string
  now: Date
  actions: MailActions
  replyWork: ReplyWorkStore
  notify(message: ToastMessage): void
  onClose(): void
  onImportant(): void
}

/** 读信区和“其他邮件”共用同一条确认路径，撤销沿用原信的编号。 */
export async function confirmMailMark(save: (value: boolean) => Promise<MailMarkReceipt | null>, text: string, notify: MailReaderProps['notify'], close?: () => void): Promise<void> {
  const saved = await save(true)
  if (!saved || saved.signal?.aborted) return
  if (saved.sameView) close?.()
  notify({
    text, actionLabel: '撤销', signal: saved.signal,
    onAction() { if (!saved.signal?.aborted) void save(false) },
  })
}

export function MarkImportantButton({ mail, marking, onImportant, inList }: Pick<MailReaderProps, 'mail' | 'marking' | 'onImportant'> & { inList?: boolean }) {
  const reason = mail.canMarkImportant === false ? '无有效发件地址' : undefined
  return (
    <>
      {reason && inList && <em className="unclear">{reason}</em>}
      <Button variant={inList ? 'quiet' : 'plain'} disabled={marking || !!reason} aria-description={reason} onClick={onImportant}>标为重要</Button>
      {reason && !inList && <small>{reason}</small>}
    </>
  )
}

function markRange(text: string, range: { start: number; end: number } | null, warning = false): ReactNode {
  if (!range) return text
  return <>{text.slice(0, range.start)}<mark className={warning ? 'warning' : undefined}>{text.slice(range.start, range.end)}</mark>{text.slice(range.end)}</>
}

/** 空里填的、旁边改过的都是客户自己的字，按显示的先后读回来。 */
function readPieces(root: HTMLElement, known: ReadonlyArray<DraftPiece>): ReadonlyArray<DraftPiece> {
  const pieces: DraftPiece[] = []
  function add(text: string): void {
    const last = pieces.at(-1)
    if (last?.kind === 'text') pieces[pieces.length - 1] = { kind: 'text', text: last.text + text }
    else pieces.push({ kind: 'text', text })
  }
  function read(node: Node): void {
    if (node instanceof HTMLInputElement) {
      const blank = known.find((piece) => piece.kind === 'blank' && piece.blankId === node.dataset.blankId)
      if (blank?.kind === 'blank') pieces.push({ ...blank, value: node.value })
    } else if (node.nodeType === Node.TEXT_NODE) add(node.textContent ?? '')
    else if (node instanceof HTMLBRElement) add('\n')
    else node.childNodes.forEach(read)
  }
  read(root)
  return pieces
}

function DraftText({ pieces, textRef, onEdit }: { pieces: ReadonlyArray<DraftPiece>; textRef: RefObject<HTMLDivElement | null>; onEdit(pieces: ReadonlyArray<DraftPiece>): void }) {
  // 只在打开时画一次。之后里面的字归客户改，再按数据重画会把光标和刚打的字冲掉。
  const [shown] = useState(pieces)
  return (
    <div ref={textRef} className="mail-draft-text" role="textbox" aria-multiline="true" aria-label="回复草稿，可编辑" data-autofocus contentEditable="plaintext-only" suppressContentEditableWarning spellCheck={false} onInput={(event) => onEdit(readPieces(event.currentTarget, shown))}>
      {shown.map((piece, index) => piece.kind === 'text'
        ? <span key={index}>{piece.text}</span>
        : <input key={piece.blankId} data-blank-id={piece.blankId} defaultValue={piece.value} contentEditable={false} autoComplete="off" placeholder={piece.label} aria-label={`填写${piece.label}`} />)}
    </div>
  )
}

interface ReplyAreaProps extends Pick<MailReaderProps, 'mail' | 'mailboxLabel' | 'actions' | 'replyWork' | 'notify'> {
  mailRef: MailRef
  replyDrafts: MailBody['replyDrafts']
  /** 不用先生成草稿：客户可能在手机上已经回过了。 */
  marks: ReactNode
}

function draftLabel(key: string, mail: MailItem): string {
  if (key.startsWith('custom:')) return key.slice('custom:'.length)
  return mail.replyOptions.find((option) => draftKey(option) === key)?.label ?? '快捷回复'
}

async function copyDraft(pieces: ReadonlyArray<DraftPiece>, root: HTMLDivElement | null, copy: MailActions['copy']): Promise<string | null> {
  const { text, missing } = readDraft(pieces)
  if (missing.length > 0) {
    const empty = [...root?.querySelectorAll('input') ?? []].find((blank) => !blank.value.trim())
    empty?.focus()
    return `请填写：${missing.join('、')}`
  }
  return await copy(text) ? null : '复制失败，请手动选择文字复制'
}

function UpdateReplies({ editor, mail, edited, chosen, drafts, keepDraft, copy }: {
  editor: DraftEditor
  mail: MailItem
  edited: readonly string[]
  chosen: string | null
  drafts: Readonly<Record<string, DraftState>>
  keepDraft(key: string, draft: DraftState): void
  copy: MailActions['copy']
}) {
  // 只列打开时手改过的稿。改回原样或清空填空时仍能继续编辑，也不改变原页面选中的稿。
  const [keys] = useState(edited)
  const [selected, select] = useState(chosen && keys.includes(chosen) ? chosen : keys[0])
  const text = useRef<HTMLDivElement>(null)
  const [notice, setNotice] = useState<{ pieces: ReadonlyArray<DraftPiece>; message: string }>()
  const draft = drafts[selected]
  if (draft?.status !== 'ready') return null
  const { pieces } = draft
  async function copyOnly() {
    const failure = await copyDraft(pieces, text.current, copy)
    setNotice({ pieces, message: failure ?? '已复制草稿' })
  }
  return (
    <UpdateDraftDialog editor={editor} label="邮件回复草稿" footer={<Button variant="primary" onClick={() => void copyOnly()}>复制草稿</Button>}>
      <div className="mail-chips mail-saved-drafts" role="group" aria-label="修改过的草稿">
        {keys.map((key) => (
          <button key={key} type="button" className="mail-chip" aria-pressed={selected === key} onClick={() => select(key)} title={draftLabel(key, mail)}>
            {selected === key && <Icon name="check" size={14} />}<span>{draftLabel(key, mail)}</span>
          </button>
        ))}
      </div>
      <div className="mail-draft"><DraftText key={selected} pieces={pieces} textRef={text} onEdit={(next) => keepDraft(selected, editDraft(draft, next))} /></div>
      {notice?.pieces === pieces && <p role="status">{notice.message}</p>}
    </UpdateDraftDialog>
  )
}

function ReplyArea({ mail, mailboxLabel, mailRef, replyDrafts, actions, replyWork, notify, marks }: ReplyAreaProps) {
  const { mailId } = mail
  const reply = useSyncExternalStore(replyWork.subscribe, () => replyWork.get(mailId), () => replyWork.get(mailId))
  const { chosen, instruction } = reply
  // 正在看另一稿，或刚提交了新要求，前一稿里改过的字也只在本机内存里。
  const edited = Object.keys(reply.drafts).filter((key) => {
    const draft = reply.drafts[key]
    return draft.status === 'ready' && draft.editedFrom !== undefined
  })
  const [revision, setRevision] = useState(0)
  const discard = useCallback(() => {
    replyWork.change(mailId, discardReplyEdits)
    // 重启被取消时读信栏仍在。重新挂载编辑框，让浏览器里的字和填空也回到原稿。
    setRevision(value => value + 1)
  }, [mailId, replyWork])
  const editor = useUnsavedMail('邮件回复草稿', edited.length > 0, discard)
  const saved = useMemo(() => savedDraftsFor(mailId, replyDrafts), [mailId, replyDrafts])
  const input = useRef<HTMLInputElement>(null)
  const text = useRef<HTMLDivElement>(null)

  // 回音丢了但主程序已经存好，重读后直接看存稿。正在写的和客户手改的都以本页为准。
  function draftFor(key: string, work = reply): DraftState | undefined {
    const local = work.drafts[key]
    return local && local.status !== 'failed' ? local : saved[key] ?? local
  }

  const current = chosen === null ? undefined : draftFor(chosen)
  const requested = reply.requested === undefined ? undefined : draftFor(reply.requested)
  const busy = requested?.status === 'writing'
  const customKey = draftKey({ instruction })
  const canReadCustom = draftFor(customKey)?.status === 'ready'
  const previous = Object.keys({ ...saved, ...reply.drafts })
    .filter((key) => key.startsWith('custom:') && key !== customKey && draftFor(key)?.status === 'ready')

  /** 写到一半换了别的信，写好的照样记在这封信名下。 */
  function keepDraft(key: string, draft: DraftState): void {
    replyWork.change(mailId, (work) => ({ ...work, drafts: { ...work.drafts, [key]: draft } }))
  }

  /** 只切换正文，不改输入框里的下一句要求，也不把查看排进生成队列。 */
  function showDraft(key: string): boolean {
    const draft = draftFor(key, replyWork.get(mailId))
    if (draft?.status !== 'ready') return false
    replyWork.change(mailId, (work) => ({ ...work, chosen: key, drafts: { ...work.drafts, [key]: draft } }))
    return true
  }

  async function write(source: DraftSource) {
    const key = draftKey(source)
    // 选已写好的只切换显示。连点、回车提交都要按这一刻的整封信判断，不能只看选中的那份。
    if (showDraft(key) || requestedDraft(replyWork.get(mailId))?.status === 'writing') return
    const writing: DraftState = { status: 'writing' }
    replyWork.change(mailId, (work) => ({ ...work, chosen: key, requested: key, drafts: { ...work.drafts, [key]: writing } }))
    const result = await actions.draftReply(mailRef, source)
    // 断开时连自定义的回信要求也删了。旧请求即便失败，也不能把含原话的 key 写回来。
    if (replyWork.get(mailId).drafts[key] !== writing) return
    keepDraft(key, result.error === undefined ? readyDraft(result.data) : { status: 'failed', error: result.error })
  }

  function writeOwn(event: FormEvent) {
    event.preventDefault()
    if (busy && !canReadCustom) return
    if (instruction.trim()) void write({ instruction: instruction.trim() })
    else {
      input.current?.focus()
      notify({ text: '请输入回复要求' })
    }
  }

  async function copy(key: string, pieces: ReadonlyArray<DraftPiece>) {
    const failure = await copyDraft(pieces, text.current, actions.copy)
    if (failure) {
      notify({ text: failure })
      return
    }
    if (replyWork.get(mailId).drafts[key] === current) {
      replyWork.change(mailId, work => confirmCopiedReply(work, key, pieces))
    }
    actions.openWebmail(mail.providerId, 'inbox')
    notify({ text: `已复制，并打开${/^[A-Za-z0-9]/.test(mailboxLabel) ? ' ' : ''}${mailboxLabel}` })
  }

  if (editor) return <UpdateReplies editor={editor} mail={mail} edited={edited} chosen={chosen} drafts={reply.drafts} keepDraft={keepDraft} copy={actions.copy} />
  return (
    <div className="mail-reader-foot">
      <div className="mail-reply-title"><b>回复草稿</b>{marks}</div>
      {mail.replyOptions.length > 0 && (
        <div className="mail-chips">
          {mail.replyOptions.map(({ optionId, label }) => {
            const key = draftKey({ optionId })
            return <button key={optionId} type="button" className="mail-chip" aria-pressed={chosen === key} disabled={busy && draftFor(key)?.status !== 'ready'} onClick={() => void write({ optionId })}>{label}</button>
          })}
        </div>
      )}
      <form className={classNames('mail-instruction', chosen === customKey && 'chosen')} onSubmit={writeOwn}>
        <input ref={input} disabled={busy} value={instruction} maxLength={200} autoComplete="off" aria-label="自定义回复要求" placeholder="自定义回复要求" onChange={(event) => { const { value } = event.target; replyWork.change(mailId, (work) => ({ ...work, instruction: value })) }} />
        <Button type="submit" variant="quiet" disabled={canReadCustom ? chosen === customKey : busy}>{canReadCustom ? '查看草稿' : '生成草稿'}</Button>
      </form>
      {previous.length > 0 && (
        <div className="mail-chips mail-saved-drafts" role="group" aria-label="已写好的自定义草稿">
          {previous.map((key) => (
            <button key={key} type="button" className="mail-chip" aria-pressed={chosen === key} onClick={() => showDraft(key)} title={draftLabel(key, mail)}>
              <span>查看草稿 · {draftLabel(key, mail)}</span>
            </button>
          ))}
        </div>
      )}
      {busy && <div className="mail-draft" role="status"><span className="mail-thinking">{current?.status === 'ready' ? '另一份草稿生成中' : '生成中'}</span></div>}
      {requested?.status === 'failed' && reply.requested && (
        <div className="mail-draft mail-draft-failed" role="alert">
          <b>「{draftLabel(reply.requested, mail)}」草稿</b> <span>{requested.error.replace('再次点击', '再次生成这份草稿')}</span>
        </div>
      )}
      {current?.status === 'ready' && chosen !== null && (
        <>
          <div className="mail-draft"><DraftText key={`${revision}:${chosen}`} pieces={current.pieces} textRef={text} onEdit={(pieces) => keepDraft(chosen, editDraft(current, pieces))} />{current.chineseMeaning && <small>{current.chineseMeaning}</small>}</div>
          <div className="mail-reader-buttons"><Button variant="primary" onClick={() => void copy(chosen, current.pieces)}><Icon name="copy" size={16} />复制并打开邮箱</Button></div>
        </>
      )}
    </div>
  )
}

export function MailReader({ mail, mailboxLabel, reportId, body, bodyFailure, marking, markFailure, now, actions, replyWork, notify, onClose, onImportant }: MailReaderProps) {
  const leave = useLeaveGuard()
  const mailRef: MailRef = { reportId, mailId: mail.mailId }
  const panel = useRef<HTMLElement>(null)
  const [language, setLanguage] = useState<'original' | 'chinese'>('chinese')
  useEffect(() => {
    // 从“其他邮件”点开的，那个按钮已经不在了，焦点落到外面，按 Esc 就关不掉。
    if (!panel.current?.closest('.mail-report')?.contains(document.activeElement)) panel.current?.focus({ preventScroll: true })
  }, [])
  const readTranslation = () => replyWork.get(mail.mailId).translation
  const job = useSyncExternalStore(replyWork.subscribe, readTranslation, readTranslation)
  const translating = job?.status === 'translating'
  const translation = body && (body.translation ?? (job?.status === 'ready' ? job.value : null))
  const chinese = language === 'chinese' ? translation : null

  async function translate() {
    if (readTranslation()?.status === 'translating') return
    const pending = { status: 'translating' } as const
    replyWork.change(mail.mailId, (work) => ({ ...work, translation: pending }))
    const result = await actions.translate(mailRef)
    // 切页不取消，断开邮箱后即便重连读到同一封信，也不接上次的结果。
    if (readTranslation() !== pending) return
    replyWork.change(mail.mailId, (work) => ({
      ...work,
      translation: result.error === undefined ? { status: 'ready', value: result.data } : { status: 'failed', error: result.error },
    }))
  }

  function finish() {
    if (mail.done) void actions.setDone(mailRef, false)
    else void confirmMailMark((done) => actions.setDone(mailRef, done), '已标记', notify, onClose)
  }

  async function toggleReminder() {
    const on = mail.reminder !== 'on'
    const result = await actions.setReminder(mailRef, on)
    if (result.error !== undefined) notify({ text: result.error })
    else if (on && mail.deadline?.date) {
      const eve = new Date(`${mail.deadline.date}T00:00:00Z`)
      eve.setUTCDate(eve.getUTCDate() - 1)
      notify({ text: `将于 ${describeDay(eve.toISOString().slice(0, 10)).monthDay}提醒` })
    } else notify({ text: '已取消提醒' })
  }

  const reminder = mail.reminder !== 'unavailable' && !mail.done && <Button small={mail.bucket === 'reply'} variant={mail.bucket === 'reply' ? 'quiet' : 'plain'} onClick={() => void toggleReminder()}><Icon name="bell" size={16} />{mail.reminder === 'on' ? '已设置提醒' : '提前一天提醒'}</Button>

  return (
    <section ref={panel} tabIndex={-1} className="mail-card mail-panel" aria-label={mail.subject}>
      <header>
        <span className="mail-avatar" style={{ background: mail.bucket === 'other' ? '#e4eaf2' : avatarColor(mail.senderName) }}>{avatarLetter(mail.senderName)}</span>
        <div><b>{mail.senderName}</b><small>{formatReceivedAt(mail.receivedAt, now)}，{mailboxLabel}</small></div>
        {translation && <Segmented<'original' | 'chinese'> label="语言" value={language} options={[{ value: 'original', label: '原文' }, { value: 'chinese', label: '中文' }]} onChange={setLanguage} />}
        <IconButton icon="x" label="关闭" title="关闭 Esc" onClick={onClose} />
      </header>
      <div className="mail-reader-scroll">
        <ScrollArea>
          <div className="mail-reader-body">
            {mail.foreignLanguage && body && !translation && (
              <>
                <div className="mail-translate"><span>{mail.foreignLanguage}邮件</span><Button disabled={translating} onClick={() => void translate()}><Icon name="languages" size={16} />{translating ? '翻译中' : '翻译为中文'}</Button></div>
                {job?.status === 'failed' && <p className="mail-note strong" role="alert">{job.error}</p>}
              </>
            )}
            <h3>{chinese?.subject ?? mail.subject}</h3>
            {mail.suspicious && body && (
              <div className="mail-warning"><Icon name="shield-alert" size={20} /><div><b>疑似诈骗邮件</b><span>{body.suspiciousNote ?? '请勿点击链接或填写密码。'}</span></div></div>
            )}
            {mail.needsLook && <p className="mail-note">AI 未能给出可靠结论，请查看原文</p>}
            {!body && (bodyFailure === null ? <p className="mail-note" role="status">正在读取</p>
              : <div className="mail-unread" role="alert"><span>{bodyFailure}</span><Button onClick={actions.reloadMail}>重新读取</Button></div>)}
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
      {markFailure && <div className="mail-notice failed" role="alert"><span>{markFailure}</span></div>}
      {mail.bucket === 'reply' && !mail.done && !mail.suspicious
        ? <ReplyArea mail={mail} mailboxLabel={mailboxLabel} mailRef={mailRef} replyDrafts={body?.replyDrafts} actions={actions} replyWork={replyWork} notify={notify} marks={<>{reminder}<Button small variant="quiet" disabled={marking} onClick={() => leave(finish)}>标为已回复</Button></>} />
        : mail.bucket === 'other' ? !mail.suspicious && (
          <div className="mail-reader-foot row">
            <MarkImportantButton mail={mail} marking={marking} onImportant={onImportant} />
            {mail.needsLook && <Button variant="quiet" disabled={marking} onClick={finish}>{mail.done ? '取消标记' : '标为已处理'}</Button>}
          </div>
        ) : <div className="mail-reader-foot row">{reminder}<Button variant="quiet" disabled={marking} onClick={finish}>{mail.done ? '取消标记' : '标为已处理'}</Button></div>}
    </section>
  )
}
