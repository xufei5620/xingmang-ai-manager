import { useEffect, useRef, useState, type FormEvent } from 'react'
import mailboxPicture from '../../assets/mail/mailbox.jpg'
import type { MailAiFamily, MailProviderId } from '../../../core/mail-contract'
import { classNames } from '../../ui/class-names'
import { Button, IconButton } from '../../ui/controls'
import { Icon } from '../../ui/Icon'
import { Popover, PopoverCard } from '../../ui/Popover'
import { ScrollArea } from '../../ui/ScrollArea'
import type { ToastMessage } from '../../ui/Toast'
import { useLeaveGuard } from '../shared/unsaved-text'
import { checkCredential, compactMailCredential, credentialGuides, credentialLinks, describeDay, findMailOwner, isKnownMailAddress, localDate, mailboxName, mailProviderIds, mailProviderNames, needsGoogleConfirmation, outlookNotice, stepDailyTime, supportedMailSuffixes, unsupportedMailAddress, type CredentialProblems } from './mail-view'
import { MailLogo, ModelLogo } from './MailLogo'
import { DisconnectDialog } from './MailSettings'
import { PrivacyFilters } from './PrivacyFilters'
import { TimeStepper } from './TimeStepper'
import type { MailActions, MailData, MailSetupStep, MailView } from './types'
import { useSentValue } from './use-sent-value'

type SetupView = Extract<MailView, { screen: 'setup' }>

interface MailSetupProps {
  data: MailData
  view: SetupView
  actions: MailActions
  onView(view: MailView): void
  /** “暂不使用”和第一步没有上一页时的返回。 */
  onLeave(): void
  notify(message: ToastMessage): void
  /** 刚才填错了家的地址。换到正好是这一家的就接着用，不用重打。 */
  misplacedAddress: string
  onMisplacedAddress(address: string): void
}

const steps: ReadonlyArray<{ id: MailSetupStep; label: string }> = [
  { id: 'choose', label: '选择邮箱' }, { id: 'credential', label: '获取授权码' }, { id: 'privacy', label: '隐私过滤' },
]

function Steps({ current, providerId }: { current: MailSetupStep; providerId: MailProviderId }) {
  const position = steps.findIndex(({ id }) => id === current)
  return (
    <ol className="mail-steps">
      {steps.map(({ id, label }, index) => (
        <li key={id} className={classNames(index === position && 'current', index < position && 'finished')} aria-current={index === position ? 'step' : undefined}>
          <i>{index < position ? <Icon name="check" size={13} /> : index + 1}</i>{id === 'credential' && current !== 'choose' ? `获取${credentialGuides[providerId].credentialName}` : label}
        </li>
      ))}
    </ol>
  )
}

const samples = [
  { letter: '林', color: '#fbead0', title: '申请将周六课程改到下午', name: '林老师', when: '今天', urgent: true },
  { letter: '陈', color: '#dfeaf7', title: '订购 40 只茶杯，需报价', name: '陈越', when: '明天下班前', urgent: true },
  { letter: 'M', color: '#e6e2f4', title: '杂志申请刊登茶碗照片', name: 'Mia Keller', when: '1 月 5 日前', urgent: false },
]

/** 存着的设置读不出来了：每日汇报已经停了，不说的话客户只会觉得邮箱自己不见了。 */
function LostNotice({ title, text }: { title: string; text: string }) {
  return <div className="mail-notice mail-lost" role="status"><div><Icon name="unplug" size={21} /><div><b>{title}</b><span>{text}</span></div></div></div>
}

interface ChooseStepProps {
  sampleDay: { monthDay: string; weekday: string }
  state: MailData['state']
  connecting: MailData['connecting']
  onChoose(id: MailProviderId): void
}

function ChooseStep({ sampleDay, state, connecting, onChoose }: ChooseStepProps) {
  return (
    <div className="mail-choose">
      <h1>每天一份邮件汇报</h1>
      <p>自动整理待回复和即将到期的邮件。仅读取，不会代发或删除。</p>
      {state.settingsLost && <LostNotice title="请重新连接邮箱" text={`邮箱设置无法读取，每日汇报已停止。${state.reports.length > 0 ? '以前的汇报仍在本机，重新开始后可查看。' : ''}`} />}
      <div className="mail-providers">
        {mailProviderIds.map((id) => (
          <button key={id} type="button" className="mail-card" onClick={() => onChoose(id)}>
            <MailLogo providerId={id} size={44} />
            <b>{mailProviderNames[id]}</b>
            <small>{supportedMailSuffixes(id)}</small>
          </button>
        ))}
      </div>
      {connecting ? <small role="status">正在连接 {mailProviderNames[connecting]}</small> : <small>{outlookNotice}</small>}
      <div className="mail-card mail-sample" aria-hidden="true">
        <div className="mail-banner"><div><b>{sampleDay.monthDay}</b><span>{sampleDay.weekday}</span><strong>示例</strong></div><h1>23 封新邮件，3 封待回复</h1></div>
        <div className="mail-list">
          {samples.map(({ letter, color, title, name, when, urgent }) => (
            <div key={name} className="mail-entry">
              <span className="mail-avatar" style={{ background: color }}>{letter}</span>
              <span className="mail-entry-text"><b>{title}</b><small>{name}</small></span>
              <em className={urgent ? 'urgent' : undefined}>{when}</em>
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}

/**
 * 点“连接”之前就要看到会花钱。断开时本机的记录都删了，再连上认不出哪些整理过，会从头再来、再扣一次；
 * 不能加密的电脑上，退出登录、退出软件也一样。只是换授权码的（`isRenewal`）记录还在，不重来。
 */
function describeConnectCharge(isRenewal: boolean, sessionOnly: boolean): string {
  if (isRenewal) return '重新连接后，只整理尚未整理的邮件，按实际用量扣费。'
  return `连接后将整理最近 24 小时的邮件，按实际用量扣费。断开${sessionOnly ? '、退出登录或退出软件' : ''}后重新连接，会重新整理并再次扣费。`
}

function CredentialStep({ data, view, actions, onView, notify, misplacedAddress, onMisplacedAddress }: Omit<MailSetupProps, 'onLeave'>) {
  const { providerId, mailboxId } = view
  const guide = credentialGuides[providerId]
  const [address, setAddress] = useState(() => findMailOwner(misplacedAddress) === providerId ? misplacedAddress : data.initialAddress ?? '')
  const renewing = data.state.mailboxes.find((mailbox) => mailbox.mailboxId === mailboxId)
  const shownAddress = renewing?.maskedAddress ?? address
  const links = credentialLinks(providerId, shownAddress)
  const host = links.length === 1 ? links[0]?.host : undefined
  const name = mailboxName(providerId, shownAddress)
  const [confirmedGoogleAddress, setConfirmedGoogleAddress] = useState<string>()
  const [addressPhase, setAddressPhase] = useState<'typing' | 'finished'>('finished')
  const askGoogle = confirmedGoogleAddress !== address && needsGoogleConfirmation(providerId, address, addressPhase)
  const [credential, setCredential] = useState('')
  const [problems, setProblems] = useState<CredentialProblems>({})
  /** 断网、服务器连不上：跟两格都没关系，只写字，不标哪一格。 */
  const [failure, setFailure] = useState<string>()
  const [connecting, setConnecting] = useState(false)
  // 重画前也会收到第二次提交，连接一开始就占住表单。
  const pending = useRef(false)
  const credentialInput = useRef<HTMLInputElement>(null)
  const addressInput = useRef<HTMLInputElement>(null)
  const alive = useRef(true)
  useEffect(() => { actions.rememberAddress?.(address) }, [actions, address])
  useEffect(() => {
    alive.current = true
    const input = address === '' ? addressInput : credentialInput
    input.current?.focus({ preventScroll: true })
    return () => { alive.current = false }
  }, [])

  function clearCredential() {
    setCredential('')
    setProblems({})
    setFailure(undefined)
  }

  function changeAddress(raw: string) {
    if (pending.current) return
    const next = raw.replace(/\p{Cf}/gu, '')
    // 首次填地址可以先填密码。换掉已认出的邮箱，或改回确认过的地址，都不能沿用原来的密码。
    if (confirmedGoogleAddress !== undefined || isKnownMailAddress(address) || needsGoogleConfirmation(providerId, next, 'typing')) clearCredential()
    else setProblems(({ credential: problem }) => problem === undefined ? {} : { credential: problem })
    setConfirmedGoogleAddress(undefined)
    setAddressPhase('typing')
    setAddress(next)
    onMisplacedAddress('')
  }

  function changeCredential(next: string) {
    if (pending.current) return
    setCredential(next)
    setProblems(({ address: addressProblem }) => addressProblem === undefined ? {} : { address: addressProblem })
    setFailure(undefined)
  }

  function finishAddress() {
    setAddressPhase('finished')
    const unsupported = unsupportedMailAddress(address)
    if (unsupported) setProblems({ address: unsupported })
    if (confirmedGoogleAddress === address || !needsGoogleConfirmation(providerId, address)) return true
    clearCredential()
    return false
  }

  /** 哪一格错标哪一格，光标放进第一个错的格里。 */
  function markProblems(next: CredentialProblems) {
    setProblems(next)
    const input = next.address !== undefined ? addressInput : next.credential !== undefined ? credentialInput : null
    input?.current?.focus()
  }

  async function connect(event: FormEvent) {
    event.preventDefault()
    // 在地址框按回车也能提交，不一定先失焦。
    if (pending.current || data.connecting) return
    if (data.connectionFailure) actions.clearConnectionFailure?.()
    if (!finishAddress()) return
    // 左侧那四家只在第一次设置时有，见 MailColumn。从设置里添加的，返回后能选的是还没连上的那几家。
    const { enabled, mailboxes } = data.state
    const canGoBack = view.from === 'settings' && mailboxId === undefined && !mailboxes.some((mailbox) => mailbox.providerId === findMailOwner(address))
    const found = checkCredential(providerId, address, credential, !enabled ? 'left' : canGoBack ? 'back' : null)
    markProblems(found)
    setFailure(undefined)
    if (found.address !== undefined || found.credential !== undefined) {
      if (findMailOwner(address) !== providerId) onMisplacedAddress(address.trim())
      return
    }
    pending.current = true
    setConnecting(true)
    const result = await actions.connect({ providerId, address: address.trim(), credential: compactMailCredential(credential), mailboxId })
    if (!alive.current) return
    pending.current = false
    setConnecting(false)
    if (result.error !== undefined) {
      if (result.field === undefined) setFailure(result.error)
      else markProblems(result.field === 'address' ? { address: result.error } : { credential: result.error })
      return
    }
    setCredential('')
    onMisplacedAddress('')
    notify({ text: mailboxId ? '已重新连接' : `已连接${/^[A-Za-z]/.test(name) ? ' ' : ''}${name}` })
    if (view.from === 'settings') onView({ screen: 'settings' })
    else if (view.from === 'report') onView({ screen: 'report', reportId: null, mailId: null })
    else onView({ ...view, step: 'privacy' })
  }

  // 只替换显示内容，确认未连上时恢复原来的两格，不把授权码放到跨页记忆里。
  if (data.connectionCheck) {
    const { failure, reload } = data.connectionCheck
    return failure === null ? <div className="mail-empty" role="status"><p>正在读取</p></div>
      : <div className="mail-empty" role="alert"><p>{failure}</p><Button onClick={reload}>重新读取</Button></div>
  }

  return (
    <div className="mail-credential">
      <section>
        <h1>获取 {name}{name.endsWith('箱') ? '' : ' '}{guide.credentialName}</h1>
        {renewing && <p className="mail-renew">请使用原来的邮箱 {renewing.maskedAddress} 重新连接。</p>}
        <p>{guide.credentialName}不同于登录密码，可随时撤销。</p>
        <ol>
          {guide.steps.map(({ title, note }, index) => (
            <li key={title}>
              <i>{index + 1}</i>
              <div>
                <b>{title}</b>
                {note && <span>{note}</span>}
                {providerId === 'gmail' && index === 0 && <Button onClick={() => actions.openWebmail(providerId, 'two-step')}><Icon name="external-link" size={16} />前往两步验证设置</Button>}
                {index === (providerId === 'gmail' ? 1 : 0) && (
                  <div className="mail-guide-links">
                    {links.map((link) => (
                      <Button key={link.page} onClick={() => actions.openWebmail(providerId, link.page)}>
                        <Icon name="external-link" size={16} />前往 {link.host}
                      </Button>
                    ))}
                  </div>
                )}
              </div>
            </li>
          ))}
        </ol>
      </section>
      <div className="mail-credential-side">
        <div className="mail-browser" aria-hidden="true">
          <div><i /><i /><i /><span>{host ?? '网易邮箱'}</span></div>
          <div>
            <div><i /><i /><i className="current" /><i /></div>
            <div>
              <b>{guide.picture.title}</b><small>{guide.picture.subtitle}</small>
              {guide.picture.rows.map((row, index) => <div key={row} className={index === guide.picture.target ? 'target' : undefined}><span>{row}</span>{index === guide.picture.target && <em>{guide.picture.action}</em>}</div>)}
            </div>
          </div>
        </div>
        <form className="mail-card mail-connect" onSubmit={(event) => void connect(event)} noValidate>
          <label>邮箱地址<input ref={addressInput} type="email" readOnly={connecting} autoComplete="off" spellCheck={false} placeholder={guide.addressPlaceholder} value={address} className={problems.address === undefined ? undefined : 'invalid'} aria-invalid={problems.address !== undefined} aria-describedby={problems.address === undefined ? undefined : 'mail-address-note'} onChange={(event) => changeAddress(event.target.value)} onBlur={finishAddress} /></label>
          {problems.address !== undefined && <div id="mail-address-note" role="alert" className="mail-connect-error">{problems.address}</div>}
          {askGoogle ? (
            <div className="mail-google-check" role="group" aria-labelledby="mail-google-question">
              <div id="mail-google-question">这个邮箱由 Google 提供吗？</div>
              <div className="mail-connect-note">不确定时，请先向邮箱管理员核实。</div>
              <div className="mail-google-actions">
                <Button small onClick={() => setConfirmedGoogleAddress(address)}>是，由 Google 提供</Button>
                <Button small variant="quiet" onClick={() => addressInput.current?.focus()}>修改地址</Button>
              </div>
            </div>
          ) : (
            <>
              <label>{guide.credentialName}
                <small>按 Ctrl+V（⌘V）粘贴</small>
                <span className={problems.credential === undefined ? undefined : 'invalid'}>
                  <input ref={credentialInput} type="password" readOnly={connecting} autoFocus={confirmedGoogleAddress !== undefined} autoComplete="off" placeholder={`16 位${guide.credentialName}`} value={credential} aria-invalid={problems.credential !== undefined} aria-describedby="mail-connect-note" onChange={(event) => changeCredential(event.target.value)} />
                </span>
              </label>
              {failure !== undefined && <div role="alert" className="mail-connect-error">{failure}</div>}
              <div id="mail-connect-note" role={problems.credential === undefined ? undefined : 'alert'} className={problems.credential === undefined ? 'mail-connect-note' : 'mail-connect-error'}>{problems.credential ?? <><Icon name="lock" size={14} />{data.state.sessionOnly ? `当前系统无法加密保存，${guide.credentialName}仅保留到退出软件` : '加密保存在本机，断开连接时删除'}</>}</div>
            </>
          )}
          <p id="mail-connect-charge" className="mail-connect-charge">{describeConnectCharge(mailboxId !== undefined, data.state.sessionOnly)}</p>
          <Button type="submit" variant="primary" disabled={connecting || !!data.connecting || askGoogle} aria-describedby="mail-connect-charge">
            {connecting || data.connecting ? <><Icon name="loader-circle" size={17} className="mail-spin" />{data.connecting ? `正在连接 ${mailProviderNames[data.connecting]}` : '连接中'}</> : '连接'}
          </Button>
        </form>
      </div>
    </div>
  )
}

function ModelPicker({ data, actions }: Pick<MailSetupProps, 'data' | 'actions'>) {
  const [open, setOpen] = useState(false)
  const anchor = useRef<HTMLButtonElement>(null)
  const { aiOptions, settings } = data.state
  const chosen = aiOptions.find(({ family }) => family === settings.aiFamily)
  return (
    <>
      <button ref={anchor} type="button" className="mail-chip" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(true)}>{chosen && <ModelLogo family={chosen.family} size={17} />}{chosen?.displayName ?? '请选择'}<Icon name="chevron-down" size={15} /></button>
      {open && (
        <Popover anchor={anchor} width={210} label="分析模型" compact onClose={() => setOpen(false)}>
          <PopoverCard>
            {aiOptions.map(({ family, displayName, available, unavailableReason }) => (
              <button key={family} type="button" role="menuitemradio" aria-checked={family === settings.aiFamily} className="xm-menu-row" aria-disabled={!available || undefined} title={unavailableReason ?? undefined} onClick={() => { if (available) { actions.setAiFamily(family); setOpen(false) } }}>
                <ModelLogo family={family} size={18} /><span className="xm-nowrap">{displayName}</span><span className="xm-spacer" />{family === settings.aiFamily && <Icon name="check" size={16} className="xm-menu-check" />}
              </button>
            ))}
          </PopoverCard>
        </Popover>
      )}
    </>
  )
}

function PrivacyStep({ data, actions, onView, onLeave, onMisplacedAddress }: MailSetupProps) {
  const { settings, frequentSenders, aiOptions, settingsLost } = data.state
  const mailbox = data.state.mailboxes[0]
  const model = aiOptions.find(({ family, available }) => family === settings.aiFamily && available)
  const [dailyTime, changeDailyTime] = useSentValue(settings.dailyTime, actions.setDailyTime)
  const leave = useLeaveGuard()
  const [asking, setAsking] = useState(false)
  const [busy, setBusy] = useState(false)
  const pending = useRef(false)
  useEffect(() => () => { pending.current = false }, [])
  const [error, setError] = useState<string>()
  async function finish(choice: { start: MailAiFamily } | { disconnect: string }) {
    if (pending.current || !mailbox) return
    pending.current = true
    setBusy(true)
    setError(undefined)
    if ('disconnect' in choice) {
      setAsking(false)
      onMisplacedAddress('')
      // 连接时可能停在另一家的表单。先记下断开后要去的地方，邮箱还在时仍由 settleMailView 留在第三步。
      onView({ screen: 'setup', step: 'choose', providerId: mailbox.providerId, from: 'setup' })
    }
    const result = 'start' in choice ? await actions.acceptAndStart(choice.start) : await actions.disconnect(choice.disconnect)
    if (!pending.current) return
    pending.current = false
    setBusy(false)
    if (result.error !== undefined) setError(result.error)
    else if ('start' in choice) onView({ screen: 'report', reportId: null, mailId: null })
  }
  return (
    <div className="mail-privacy">
      <section>
        <h1>隐私过滤</h1>
        <p>已过滤的邮件不会发送给 AI，汇报中仅显示数量。</p>
        {mailbox && (
          <div className="mail-card mail-rows mail-filters">
            <div>
              <MailLogo providerId={mailbox.providerId} size={28} />
              <span className="mail-row-text"><b>{mailProviderNames[mailbox.providerId]}</b><small style={{ overflowWrap: 'anywhere' }}>{mailbox.maskedAddress}</small></span>
              <Button variant="quiet" disabled={busy} onClick={() => leave(() => setAsking(true))}>断开并更换邮箱</Button>
            </div>
          </div>
        )}
        {settingsLost && <LostNotice title="请重新设置过滤" text="以前指定的发件人和关键词无法读取。" />}
        <PrivacyFilters settings={settings} senders={frequentSenders} showKeywords={settingsLost} onFilteredChange={actions.setFiltered} onSenderBlocked={actions.setSenderBlocked} onKeywordsChange={actions.setKeywords} />
      </section>
      <div className="mail-card mail-start">
        <img src={mailboxPicture} alt="" />
        <div>
          <div><span>每日更新时间</span><TimeStepper time={dailyTime} onStep={(minutes) => changeDailyTime((time) => stepDailyTime(time, minutes))} /></div>
          <div><span>分析模型</span><ModelPicker data={data} actions={actions} /></div>
          <p>{model ? data.disclosure(model.displayName) : '请选择分析模型。'}</p>
          {data.state.historyNotice && <p role="status">{data.state.historyNotice}</p>}
          {error && <p className="mail-start-error" role="alert">{error}</p>}
          <Button variant="primary" disabled={!model || busy} onClick={() => { if (model) leave(() => void finish({ start: model.family })) }}>同意并开始</Button>
          <Button variant="quiet" onClick={onLeave}>暂不使用</Button>
        </div>
      </div>
      {asking && mailbox && <DisconnectDialog mailbox={mailbox} last={false} onCancel={() => setAsking(false)} onConfirm={() => void finish({ disconnect: mailbox.mailboxId })} />}
    </div>
  )
}

/** 连接邮箱：选哪家，照着拿授权码，说好哪些不给 AI 看。 */
export function MailSetup(props: MailSetupProps) {
  const { view, data, onView, onLeave } = props
  const canGoBack = view.step !== 'choose' || data.state.enabled
  function goBack() {
    if (view.from === 'settings') onView({ screen: 'settings' })
    else if (view.from === 'report') onView({ screen: 'report', reportId: null, mailId: null })
    else if (view.step === 'credential') onView({ ...view, step: 'choose' })
    else onLeave()
  }
  return (
    <ScrollArea>
      <div className="mail-setup">
        <div className="mail-setup-back">{canGoBack && !data.connectionCheck && <IconButton icon="chevron-left" iconSize={20} label="返回" onClick={goBack} />}</div>
        {!data.connectionCheck && view.from === 'setup' && <Steps current={view.step} providerId={view.providerId} />}
        {data.connectionFailure && <p className="mail-connect-error" role="status">上次连接未成功。{data.connectionFailure}</p>}
        {view.step === 'choose' && <ChooseStep sampleDay={describeDay(localDate(data.now))} state={data.state} connecting={data.connecting} onChoose={(providerId) => onView({ ...view, step: 'credential', providerId })} />}
        {view.step === 'credential' && <CredentialStep key={view.providerId} {...props} />}
        {view.step === 'privacy' && <PrivacyStep key={data.state.mailboxes[0]?.mailboxId} {...props} />}
      </div>
    </ScrollArea>
  )
}
