import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import type {
  RemoteControlChannelId,
  RemoteControlChannelSnapshot,
  RemoteControlDomainService,
  RemoteControlScanSession,
  RemoteControlSnapshot,
} from '../../../core/remote-control-contract'
import { Button, Switch } from '../../ui/controls'
import { Dialog } from '../../ui/Dialog'
import { Field } from '../../ui/Field'
import { boundPersonText, channelNames, remainingText, resolvePairingView } from './phone-status'

const privacyNote: Record<RemoteControlChannelId, string> = {
  feishu: 'AI 的回答、文件名和需要确认的操作会经过飞书的服务器。',
  weixin: 'AI 的回答和文件名会经过微信服务器，长时间未对话时通知可能无法送达。',
}

function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!active) return undefined
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [active])
  return now
}

interface FeishuFormDialogProps {
  service: RemoteControlDomainService
  /** 能扫码时，从这里换回扫码。 */
  onScanInstead?(): void
  onConnected(snapshot: RemoteControlSnapshot): void
  onError(message: string): void
  onClose(): void
}

/** 密钥只在这个弹窗里，提交成功或关掉就没了，不往外层放。 */
export function FeishuFormDialog({ service, onScanInstead, onConnected, onError, onClose }: FeishuFormDialogProps) {
  const [appId, setAppId] = useState('')
  const [appSecret, setAppSecret] = useState('')
  const [error, setError] = useState<string>()
  const [saving, setSaving] = useState(false)
  const form = useRef<HTMLFormElement>(null)
  const alive = useAlive()

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (saving) return
    if (!appId.trim() || !appSecret.trim()) {
      setError('请填写 App ID 和 App Secret')
      return
    }
    setSaving(true)
    setError(undefined)
    const result = await service.connectFeishuManually({ appId: appId.trim(), appSecret: appSecret.trim() }).catch(() => null)
    if (!alive()) return
    setSaving(false)
    if (result?.ok) onConnected(result.data)
    else {
      setError(result?.error.customerMessage ?? '暂时无法连接，请稍后重试')
      // 「连接」刚才变灰，焦点已经掉到弹窗外面，Esc 关不掉；多半也是要改密钥。
      form.current?.querySelector<HTMLInputElement>('[name="app-secret"]')?.focus()
    }
  }

  async function openConsole() {
    const result = await service.openFeishuConsole().catch(() => null)
    if (alive() && !(result?.ok && result.data.opened)) onError('未能打开浏览器，请自行访问飞书开放平台')
  }

  return (
    // 正在连接时关不掉：弹窗没了、后台却照样连上，客户会以为取消了。最多等十几秒就有结果。
    <Dialog label="连接飞书" width={560} className="phone-dialog phone-form" onClose={saving ? undefined : onClose}>
      <form ref={form} onSubmit={submit}>
        <h2>连接飞书</h2>
        <div className="phone-form-body">
          <ol className="phone-steps">
            <li>打开<button type="button" className="xm-link" onClick={openConsole}>飞书开放平台</button>，创建一个「企业自建应用」，并在「添加应用能力」中添加「机器人」。</li>
            <li>在「权限管理」中开通「读取用户发给机器人的单聊消息」「获取单聊、群组消息」和「以应用的身份发消息」。</li>
            <li>在「凭证与基础信息」中复制 App ID 和 App Secret，填写到下方。</li>
          </ol>
          <Field data-autofocus icon="app-window" label="App ID" autoComplete="off" spellCheck={false} value={appId} readOnly={saving} reserveFeedbackSpace={false} onValueChange={setAppId} />
          <div className="phone-field-gap" />
          <Field password name="app-secret" icon="key-round" label="App Secret" autoComplete="off" value={appSecret} readOnly={saving} error={error} onValueChange={setAppSecret} />
          <p className="phone-privacy">{privacyNote.feishu}</p>
        </div>
        <div className="xm-dialog-actions">
          {onScanInstead && <Button disabled={saving} onClick={onScanInstead}>扫码连接</Button>}
          <Button disabled={saving} onClick={onClose}>取消</Button>
          <Button variant="primary" type="submit" disabled={saving}>{saving ? '正在连接' : '连接'}</Button>
        </div>
      </form>
    </Dialog>
  )
}

/** 弹窗关掉以后才回来的结果不再用。 */
function useAlive(): () => boolean {
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => { alive.current = false }
  }, [])
  return () => alive.current
}

interface ScanDialogProps {
  channel: RemoteControlChannelId
  service: RemoteControlDomainService
  onManualInstead?(): void
  onDone(): void
  onClose(): void
}

export function ScanDialog({ channel, service, onManualInstead, onDone, onClose }: ScanDialogProps) {
  const [scan, setScan] = useState<RemoteControlScanSession | null>(null)
  const [failure, setFailure] = useState<string | null>(null)
  /** 每点一次“重新获取”加一，上一次的结果和二维码都不再认。 */
  const [attempt, setAttempt] = useState(0)
  const [code, setCode] = useState('')
  const [sending, setSending] = useState(false)
  const now = useNow(scan?.step.kind === 'waiting')
  const finish = useRef(onDone)
  finish.current = onDone
  const title = useRef<HTMLHeadingElement>(null)
  /** 现在显示的是哪一次扫码：旧的那次晚到的结果，不能盖在新二维码上。 */
  const shownScanId = useRef<string | null>(null)
  shownScanId.current = scan?.scanId ?? null

  function restart() {
    // 「重新获取」点完就没了，焦点会跟着掉到弹窗外面，Esc 关不掉。先挪到标题上。
    title.current?.focus({ preventScroll: true })
    setAttempt(attempt + 1)
  }

  useEffect(() => {
    let current = true
    let scanId: string | null = null
    // 推送可能比“开始扫码”的返回先到，先收着，知道编号以后再认。
    let early: RemoteControlScanSession | null = null
    setScan(null)
    setFailure(null)
    setCode('')
    setSending(false)
    const unsubscribe = service.subscribe((event) => {
      if (!current || event.type !== 'scan-changed') return
      if (scanId === null) early = event.scan
      else if (event.scan.scanId === scanId) setScan(event.scan)
    })
    void service.startScan({ channel }).catch(() => null).then((result) => {
      if (!result?.ok) {
        if (current) setFailure(result?.error.customerMessage ?? '暂时无法获取二维码，请稍后重试')
        return
      }
      if (!current) {
        void service.cancelScan({ scanId: result.data.scanId }).catch(() => null)
        return
      }
      scanId = result.data.scanId
      setScan(early && early.scanId === scanId ? early : result.data)
    })
    return () => {
      current = false
      unsubscribe()
      if (scanId !== null) void service.cancelScan({ scanId }).catch(() => null)
    }
  }, [service, channel, attempt])

  const step = scan?.step
  const finished = step?.kind === 'done'
  useEffect(() => { if (finished) finish.current() }, [finished])

  async function submitCode(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!scan || sending || !code.trim()) return
    const { scanId } = scan
    setSending(true)
    const result = await service.submitScanCode({ scanId, code: code.trim() }).catch(() => null)
    if (shownScanId.current !== scanId) return
    setSending(false)
    if (result?.ok) setScan((current) => current?.scanId === result.data.scanId ? result.data : current)
    else setFailure(result?.error.customerMessage ?? '暂时无法确认，请重新扫码')
  }

  const name = channelNames[channel]
  const expired = step?.kind === 'expired' || (step?.kind === 'waiting' && remainingText(step.expiresAt, now) === null)
  const stopped = failure ?? (expired ? '二维码已过期' : step?.kind === 'denied' ? '手机上已取消' : null)
  let body: ReactNode
  if (stopped) {
    body = <div className="phone-qr empty" role="alert"><b>{stopped}</b><Button variant="primary" onClick={restart}>重新获取</Button></div>
  } else if (step?.kind === 'needs-code') {
    body = (
      <form className="phone-scan-code" onSubmit={submitCode}>
        <Field
          data-autofocus
          autoFocus
          icon="numbers"
          label="请输入手机上显示的数字"
          inputMode="numeric"
          autoComplete="off"
          maxLength={8}
          value={code}
          disabled={sending}
          error={step.wrongCode ? '数字不正确，请对照手机重新输入' : undefined}
          onValueChange={setCode}
        />
        <Button variant="primary" type="submit" disabled={sending || !code.trim()}>确认</Button>
      </form>
    )
  } else if (step?.kind === 'waiting') {
    body = <><img className="phone-qr" src={step.qrImageDataUrl} alt={`${name}登录二维码`} width={208} height={208} /><p role="status">请使用手机{name}扫码，并在手机上确认</p></>
  } else {
    body = <div className="phone-qr empty" role="status">{step ? '已扫码，请在手机上确认' : '正在获取二维码'}</div>
  }

  return (
    <Dialog label={`连接${name}`} width={440} className="phone-dialog centered" onClose={onClose}>
      <h2 ref={title} tabIndex={-1}>连接{name}</h2>
      {body}
      <p className="phone-privacy">{privacyNote[channel]}</p>
      <div className="xm-dialog-actions">
        {onManualInstead && <Button onClick={onManualInstead}>手动填写</Button>}
        <Button onClick={onClose}>取消</Button>
      </div>
    </Dialog>
  )
}

interface PairingDialogProps {
  channel: RemoteControlChannelSnapshot
  busy: boolean
  autoStart: boolean | null
  onAutoStartChange(checked: boolean): void
  onNewCode(): void
  onClose(): void
}

export function PairingDialog({ channel, busy, autoStart, onAutoStartChange, onNewCode, onClose }: PairingDialogProps) {
  const [boundAtWhenOpened] = useState(channel.boundPerson?.boundAt ?? null)
  const now = useNow(channel.pairing !== null)
  const view = resolvePairingView(channel, boundAtWhenOpened, now)
  const name = channelNames[channel.channel]
  const replacing = boundAtWhenOpened !== null
  const title = view === 'bound' ? `${name}已连接` : replacing ? '更换手机' : `配对${name}`
  const heading = useRef<HTMLHeadingElement>(null)

  function requestNewCode() {
    // 跟扫码弹窗一样：按钮马上就没了，焦点留在弹窗里，Esc 才关得掉。
    heading.current?.focus({ preventScroll: true })
    onNewCode()
  }

  return (
    <Dialog label={title} width={480} className="phone-dialog centered" onClose={onClose}>
      <h2 ref={heading} tabIndex={-1}>{title}</h2>
      {view === 'code' && channel.pairing && (
        <>
          <p>{channel.channel === 'feishu' ? '请在飞书中私聊您的机器人，发送以下数字' : '请在微信的机器人对话中发送以下数字'}</p>
          <output className="phone-code" aria-label={`配对码 ${[...channel.pairing.code].join(' ')}`}>{channel.pairing.code}</output>
          <p className="phone-privacy">剩余 {remainingText(channel.pairing.expiresAt, now)}。{replacing ? '新手机配对成功后，原来的手机将无法继续使用。' : '请勿将配对码告知他人。'}</p>
          {channel.channel === 'feishu' && !replacing && (
            <details className="phone-help">
              <summary>找不到机器人，或发送后没有反应</summary>
              <ol className="phone-steps">
                <li>在飞书开放平台的「事件与回调」中，事件订阅方式选择「使用长连接接收事件」，添加事件「接收消息」；回调订阅方式同样选择长连接，添加「卡片回传交互」。</li>
                <li>在「版本管理与发布」中发布一个版本。</li>
                <li>在飞书中搜索机器人名称，发起私聊后发送配对码。</li>
              </ol>
            </details>
          )}
        </>
      )}
      {view === 'connecting' && <p role="status">正在连接，请稍候</p>}
      {view === 'expired' && <p role="alert">配对码已过期，请重新获取</p>}
      {view === 'locked' && <p role="alert">错误次数过多，配对码已作废，请重新获取</p>}
      {view === 'stopped' && <p role="alert">{channel.customerMessage ?? `${name}未连接，请返回后重新连接`}</p>}
      {view === 'bound' && channel.boundPerson && <p role="status">{boundPersonText(channel.boundPerson)}。现在可以在手机上发送消息，让 AI 查看和修改这台电脑上的文件，发送「帮助」可查看用法。</p>}
      {view === 'bound' && autoStart !== null && <AutoStartRow checked={autoStart} onChange={onAutoStartChange} />}
      <div className="xm-dialog-actions">
        {view === 'bound'
          ? <Button variant="primary" onClick={onClose}>完成</Button>
          : <Button onClick={onClose}>{view === 'stopped' ? '返回' : '取消'}</Button>}
        {(view === 'expired' || view === 'locked') && <Button variant="primary" disabled={busy} onClick={requestNewCode}>重新获取</Button>}
      </div>
    </Dialog>
  )
}

/** 默认关。说明一直摆着：开着时没人在电脑前也能用，要先知道再打开。 */
function AutoStartRow({ checked, onChange }: { checked: boolean; onChange(checked: boolean): void }) {
  return (
    <div className="phone-auto-start">
      <span><b>打开星芒时自动开启</b><small>对飞书和微信都有效。开启后，只要电脑和星芒开着，绑定的手机就能让 AI 在这台电脑上做事</small></span>
      <Switch label="打开星芒时自动开启" checked={checked} onChange={onChange} />
    </div>
  )
}

interface ManageDialogProps {
  channel: RemoteControlChannelSnapshot
  busy: boolean
  /** 没读到设置时不给，不拿默认值顶替。 */
  autoStart: boolean | null
  onAutoStartChange(checked: boolean): void
  onChangePhone(): void
  onTurnOff(confirmedTaskId?: string): void
  onDisconnect(): void
  onClose(): void
}

export function ManageDialog({ channel, busy, autoStart, onAutoStartChange, onChangePhone, onTurnOff, onDisconnect, onClose }: ManageDialogProps) {
  const [asking, setAsking] = useState<'disconnect' | { taskId: string } | null>(null)
  const name = channelNames[channel.channel]
  const bound = channel.boundPerson
  const running = channel.state === 'connected' || channel.state === 'connecting' || channel.state === 'reconnecting'
  const confirming = asking && asking !== 'disconnect' && asking.taskId === channel.activeTaskId && bound && running

  function turnOff() {
    if (channel.activeTaskId) setAsking({ taskId: channel.activeTaskId })
    else onTurnOff()
  }

  return (
    <Dialog label={name} width={480} className="phone-dialog" onClose={onClose}>
      <h2>{name}</h2>
      {bound ? (
        <div className="phone-bound">
          <span>{boundPersonText(bound)}</span>
          {channel.state === 'connected' && <Button small disabled={busy} onClick={onChangePhone}>更换手机</Button>}
        </div>
      ) : <p>尚未绑定手机。</p>}
      {bound && autoStart !== null && <AutoStartRow checked={autoStart} onChange={onAutoStartChange} />}
      <div className="phone-manage-actions">
        <Button variant="quiet" className="phone-disconnect" disabled={busy} onClick={() => setAsking('disconnect')}>断开</Button>
        {bound && running && <Button disabled={busy} onClick={turnOff}>暂时关闭</Button>}
        <Button data-autofocus variant="primary" onClick={onClose}>完成</Button>
      </div>
      {confirming && (
        <Dialog label={`暂时关闭${name}遥控`} width={400} className="phone-dialog" onClose={() => setAsking(null)}>
          <h2>暂时关闭{name}遥控？</h2>
          <p>从{name}发起的手机任务正在运行。关闭后，任务会中断，待确认的卡片会作废，已产生的费用不退。</p>
          <div className="xm-dialog-actions">
            <Button data-autofocus onClick={() => setAsking(null)}>取消</Button>
            <Button variant="danger" disabled={busy} onClick={() => onTurnOff(asking.taskId)}>停止任务并关闭</Button>
          </div>
        </Dialog>
      )}
      {asking === 'disconnect' && (
        <Dialog label={`断开${name}`} width={400} className="phone-dialog" onClose={() => setAsking(null)}>
          <h2>断开{name}？</h2>
          <p>断开后需重新配对。</p>
          <div className="xm-dialog-actions">
            <Button data-autofocus onClick={() => setAsking(null)}>取消</Button>
            <Button variant="danger" disabled={busy} onClick={onDisconnect}>断开</Button>
          </div>
        </Dialog>
      )}
    </Dialog>
  )
}
