import { useEffect, useRef, useState, type ClipboardEvent } from 'react'
import { classNames } from '../../ui/class-names'
import { Button, IconButton, Segmented, Switch, type SegmentedOption } from '../../ui/controls'
import { Dialog } from '../../ui/Dialog'
import { Icon } from '../../ui/Icon'
import { useHostActions } from '../shared/use-host-actions'
import { buildSupportMessage, describeCopied, supportPlaceholders } from './support-message'
import type { SupportDialogProps, SupportDraft, SupportTopic } from './types'
import './support.css'

const topicOptions: ReadonlyArray<SegmentedOption<SupportTopic>> = [
  { value: 'problem', label: '问题反馈' },
  { value: 'billing', label: '充值与账单' },
  { value: 'suggestion', label: '功能建议' },
]

// 和主进程的 SUPPORT_SCREENSHOT_MAX_BYTES 一致，在读入整张图之前先拦一次。
const maximumScreenshotBytes = 20 * 1024 * 1024
const clipboardReadFailure = '暂时读不到剪贴板，可能被其他软件占用，请稍后再粘贴一次'

/** 联系客服：写清楚、带上报告、复制，再去微信里粘贴。这里不直接发送，客服看到的就是客户粘贴的那份。 */
export function SupportDialog(props: SupportDialogProps) {
  const { draft, report, onCaptureScreenshot, onCopyAccount, onNotify } = props
  const actions = useHostActions(props.sessionRevision)
  const [error, setError] = useState<string>()
  const [showReport, setShowReport] = useState(false)
  const [copied, setCopied] = useState<string>()
  const textBox = useRef<HTMLTextAreaElement>(null)
  const copiedNotice = useRef<HTMLDivElement>(null)
  const switched = useRef(false)
  const edited = useRef(false)
  const showingCopied = copied !== undefined
  const copying = actions.isBusy('copy')
  const capturing = actions.isBusy('capture')
  const reportPending = draft.includeReport && report?.status === 'loading'

  // 换画面时原来那个按钮没了，焦点会掉到弹窗外面，要接住；光标放在已经写好的字后面。
  useEffect(() => {
    const box = textBox.current
    if (switched.current) (showingCopied ? copiedNotice.current : box)?.focus({ preventScroll: true })
    switched.current = true
    box?.setSelectionRange(box.value.length, box.value.length)
  }, [showingCopied])

  /** 复制的过程中又改了内容，剪贴板里就是旧的，不能再说“已复制”。所以复制时先锁住。 */
  function change(next: Partial<SupportDraft>) {
    if (copying) return
    setError(undefined)
    edited.current = true
    props.onDraftChange(next)
  }

  async function capture(take: NonNullable<SupportDialogProps['onCaptureScreenshot']>, file?: File) {
    setError(undefined)
    let pasted: Uint8Array | undefined
    if (file) {
      // 读完再看弹窗是否还在。已经关窗或换人时，旧图片不能去替换下一张。
      const read = await actions.run('capture', async () => ({ ok: true, bytes: new Uint8Array(await file.arrayBuffer()) }), clipboardReadFailure)
      if (!read) return
      if (!read.ok) return setError(read.message)
      pasted = read.bytes
    }
    const result = await actions.run('capture', () => take(pasted), file ? '粘贴失败，请重新截图' : '截取失败，请重试')
    if (!result) return
    if (result.ok) change({ screenshot: result.screenshot })
    else if (file) setError(result.message)
    else onNotify({ text: result.message })
  }

  function paste(event: ClipboardEvent<HTMLTextAreaElement>) {
    if (!onCaptureScreenshot) return
    let files: FileList | undefined
    try {
      const data = event.clipboardData
      // 表格里的文字照常粘贴。截图工具有时也声明了纯文本，但内容是空的。
      if (data?.types.length && !data.types.includes('Files')) return
      if (data?.types.includes('text/plain') && data.getData('text/plain')) return
      files = data?.files
    } catch {
      event.preventDefault()
      return setError(clipboardReadFailure)
    }
    event.preventDefault()
    if (copying || capturing) return
    if (draft.screenshot) return setError('已有一张截图，请先移除再粘贴')
    if (!files?.length) return setError(clipboardReadFailure)
    if (files.length > 1) return setError('一次只能粘贴一张截图')
    const file = files[0]
    if (!file || !['image/png', 'image/jpeg'].includes(file.type)) return setError('请粘贴截图或 PNG、JPG 图片')
    if (!file.size) return setError('图片没有内容，请重新截图')
    if (file.size > maximumScreenshotBytes) return setError('图片超过 20 MB，请缩小截图范围后重试')
    void capture(onCaptureScreenshot, file)
  }

  async function copy() {
    const message = buildSupportMessage(draft, report)
    if (!message.text) {
      setError('请输入问题描述')
      return
    }
    // 重新打开草稿后可能一次也没改过。复制没成功就关窗，仍要保留这份内容。
    edited.current = true
    setError(undefined)
    const result = await actions.run('copy', () => props.onCopyMessage(message), '复制失败，请重试')
    if (!result) return
    if (!result.ok) {
      setError(result.message)
      return
    }
    edited.current = false
    if (result.screenshotMissing) {
      props.onDraftChange({ screenshot: undefined })
      setCopied(`${describeCopied({ ...message, screenshotId: null }, false)}。截图没有保留，请重新截取`)
    } else setCopied(describeCopied(message, result.screenshotIncluded))
  }

  async function openConversation() {
    const result = await actions.run('open', () => props.onOpenConversation(), '没能打开客服对话，请用微信扫码联系')
    if (result) onNotify({ text: result.ok ? '已打开客服对话' : result.message })
  }

  async function copyAccount(save: NonNullable<SupportDialogProps['onCopyAccount']>) {
    const result = await actions.run('account', () => save(props.accountLines.join('\n')), '复制失败，请重试')
    if (result) onNotify({ text: result.ok ? '已复制' : result.message })
  }

  function close() {
    props.onClose(edited.current && (!!draft.text || !!draft.screenshot))
  }

  function renderReport() {
    if (!report) return null
    const failed = report.status === 'failed'
    return (
      <>
        <div className="support-report">
          <div>
            <b>附带诊断报告</b>
            <small className={classNames(failed && 'page-failure')}>{report.status === 'loading' ? '正在生成' : failed ? report.message ?? '报告生成失败，可以不带报告继续' : '已去除 API Key 和个人路径'}</small>
          </div>
          {failed && props.onReloadReport && <Button variant="quiet" onClick={props.onReloadReport}>重新生成</Button>}
          {report.status === 'ready' && <Button variant="quiet" aria-expanded={showReport} onClick={() => setShowReport((shown) => !shown)}>{showReport ? '收起' : '预览'}</Button>}
          {!failed && <Switch label="附带诊断报告" checked={draft.includeReport} onChange={(includeReport) => change({ includeReport })} />}
        </div>
        {showReport && report.status === 'ready' && (
          <div className="support-report-text page-code" role="region" tabIndex={0} aria-label="诊断报告内容">
            {report.data.split('\n').map((line, index) => <div key={index}>{line}</div>)}
          </div>
        )}
      </>
    )
  }

  function renderForm() {
    return (
      <>
        <div className="support-form">
          <Segmented label="反馈类型" options={topicOptions} value={draft.topic} onChange={(topic) => change({ topic })} />
          <div className={classNames('support-box', error !== undefined && 'invalid')}>
            <textarea ref={textBox} data-autofocus aria-label="问题描述" aria-invalid={error !== undefined} placeholder={supportPlaceholders[draft.topic]} readOnly={copying} value={draft.text} onPaste={paste} onChange={(event) => change({ text: event.target.value })} />
            {(draft.screenshot || onCaptureScreenshot) && (
              <div>
                {draft.screenshot && (
                  <span className="support-screenshot" role="img" aria-label="已附上的截图" style={{ backgroundImage: `url("${draft.screenshot.url}")` }}>
                    <button type="button" title="移除" aria-label="移除截图" onClick={() => change({ screenshot: undefined })}><Icon name="x" size={12} /></button>
                  </span>
                )}
                {onCaptureScreenshot && (
                  <Button variant="quiet" disabled={draft.screenshot !== undefined || capturing || copying} onClick={() => void capture(onCaptureScreenshot)}>
                    <Icon name="camera" size={16} />{capturing ? '正在截取' : '截取当前页面'}
                  </Button>
                )}
              </div>
            )}
          </div>
          {error !== undefined && <div className="support-error" role="alert">{error}</div>}
          {renderReport()}
        </div>
        <Button variant="primary" className="support-submit" disabled={copying || capturing || reportPending} onClick={() => void copy()}>
          {copying ? '正在复制' : reportPending ? '正在生成诊断报告' : '复制并联系客服'}
        </Button>
      </>
    )
  }

  function renderCopied(detail: string) {
    return (
      <div ref={copiedNotice} className="support-copied" role="status" tabIndex={-1}>
        <span><Icon name="check" size={30} /></span>
        <b>问题描述已复制</b>
        <p>{detail}</p>
        <div>
          <Button onClick={() => setCopied(undefined)}>返回修改</Button>
          <Button variant="primary" disabled={actions.isBusy('open')} onClick={() => void openConversation()}>打开客服对话<Icon name="arrow-up-right" size={15} /></Button>
        </div>
        {props.onSent && <Button variant="quiet" onClick={props.onSent}>已发送，清空草稿</Button>}
      </div>
    )
  }

  return (
    <Dialog label="联系客服" width={840} topPercent={190 / 9} className="support-dialog" onClose={close}>
      <div className="support-main">
        <h2>联系客服</h2>
        {copied === undefined ? renderForm() : renderCopied(copied)}
      </div>
      <aside className="support-side">
        {props.qrUrl !== undefined && <><img src={props.qrUrl} alt="客服二维码" /><b>微信扫码联系客服</b></>}
        {props.accountLines.length > 0 && (
          <div className="support-account">
            <span>{props.accountLines.map((line) => <span key={line}>{line}</span>)}</span>
            {onCopyAccount && <IconButton icon="copy" iconSize={16} label="复制账号信息" onClick={() => void copyAccount(onCopyAccount)} />}
          </div>
        )}
      </aside>
      <button type="button" className="support-close" aria-label="关闭" title="关闭" onClick={close}><Icon name="x" size={19} /></button>
    </Dialog>
  )
}
