import type { ReactNode } from 'react'
import { formatBalance } from '../../app/balance'
import type { DesktopPlatform } from '../../app/types'
import { classNames } from '../../ui/class-names'
import { Button } from '../../ui/controls'
import { Icon } from '../../ui/Icon'
import { ProblemCode } from '../../ui/ProblemCode'
import { ProviderLogo } from '../../ui/ProviderLogo'
import { resolveBirdMood } from './bird-motion'
import { FirstRunBirds } from './FirstRunBirds'
import { InstallButtons } from './InstallButtons'
import { InstallProgress } from './InstallProgress'
import { countBirds, describeInstall, describeSendFailure, describeSetupSend, describeStage, restartWithMessageDetail } from './install-copy'
import { PendingMessage, type PendingMessageActions } from './PendingMessage'
import type { InstallActions, InstallTarget, InstallView, PendingBalance, PendingMessageView, SendFailure } from './types'
import { usePendingAction } from './use-pending-action'
import './first-run.css'

export interface PendingConversationProps extends PendingMessageActions {
  platform: DesktopPlatform
  target: InstallTarget
  install: InstallView
  installActions: InstallActions
  hasAddition?: boolean
  message: PendingMessageView
  editing: boolean
  /** 已经交出去、还没得到回复的那一小会儿。 */
  sending: boolean
  /** 读不到余额就不给，不能当成 0。 */
  balance?: PendingBalance
  /** 充值还没开放时不给，按钮就不显示。 */
  onRecharge?(): void
  /** 说不准发没发出去时，去看那一条对话。还没有对话可看时不给，按钮就不显示。 */
  onViewConversation?(): void
  /** 只有客户点了才会来：充值以后的“发送”，和确定没发出去时的“重新发送”。 */
  onSend(): void | Promise<void>
  /** 说不准时的“核对对话”：用原来的编号去问，绝不能接成再发一次。 */
  onRecheck(): void | Promise<void>
}

function SendButton({ label, large, onSend }: { label: string; large?: boolean; onSend(): void | Promise<void> }) {
  const { pending, run } = usePendingAction()
  return <Button variant="primary" className={large ? 'first-run-large' : undefined} aria-disabled={pending || undefined} onClick={() => run(onSend)}>{label}</Button>
}

function BalanceCard({ balance, onRecharge, onSend }: Pick<PendingConversationProps, 'balance' | 'onRecharge' | 'onSend'>) {
  const recharged = balance?.state === 'recharged'
  return (
    <div className="first-run-card balance" role="status">
      <span className="first-run-card-icon"><Icon name="wallet" size={21} /></span>
      <span className="first-run-card-text">
        <b>{recharged ? `余额 ${formatBalance(balance.amount)}` : '余额不足'}</b>
        {recharged ? <span>可继续发送</span> : balance && <span>当前余额 {formatBalance(balance.amount)}</span>}
      </span>
      {recharged || !onRecharge
        ? <SendButton key="send" label={recharged ? '发送' : '重新发送'} large onSend={onSend} />
        : <Button key="recharge" variant="primary" className="first-run-large" onClick={onRecharge}>充值</Button>}
    </div>
  )
}

function SendFailureCard({ failure, onSend, onRecheck, onCheckNetwork, onViewConversation }: { failure: Exclude<SendFailure, 'balance'> } & Pick<PendingConversationProps, 'onSend' | 'onRecheck' | 'onViewConversation'> & Pick<InstallActions, 'onCheckNetwork'>) {
  const copy = describeSendFailure(failure)
  return (
    <div className="first-run-card failed" role="alert">
      <b>{copy.title}</b>
      <p>{copy.detail}</p>
      <span className="first-run-card-buttons">
        {failure === 'unconfirmed'
          ? <SendButton key="recheck" label="核对对话" onSend={onRecheck} />
          : <SendButton key="send" label="重新发送" onSend={onSend} />}
        {failure === 'unconfirmed' && onViewConversation && <Button onClick={onViewConversation}>查看对话</Button>}
        {failure === 'network' && onCheckNetwork && <Button onClick={onCheckNetwork}>检测网络</Button>}
      </span>
    </div>
  )
}

function BalanceRow({ balance, onRecharge }: { balance: PendingBalance; onRecharge?(): void }) {
  const recharged = balance.state === 'recharged'
  return (
    <div className="first-run-balance">
      <Icon name={recharged ? 'circle-check' : 'wallet'} size={18} className={recharged ? 'done' : undefined} />
      <span>余额 {formatBalance(balance.amount)}</span>
      {!recharged && onRecharge && <Button onClick={onRecharge}>充值</Button>}
    </div>
  )
}

function InstallCard(props: PendingConversationProps) {
  const { balance, editing, install, installActions, onRecharge, platform, target } = props
  const copy = describeInstall(install, target.name, platform, target.id)
  if (copy.tone === 'failed') {
    const configuration = install.status === 'failed' && !editing && install.configuration
    return (
      <div className="first-run-card failed" role="alert">
        <b>{copy.title}</b>
        <p>
          {copy.detail}
          {configuration && `${describeSetupSend(configuration, props.hasAddition)}。`}
          {install.status === 'failed' && <ProblemCode code={install.problemCode} />}
        </p>
        <span className="first-run-card-buttons"><InstallButtons copy={copy} actions={installActions} /></span>
      </div>
    )
  }
  if (copy.tone === 'waiting') {
    return (
      <div className="first-run-card waiting" role="status">
        <Icon name={copy.icon === 'provider' ? 'shield-check' : copy.icon} size={22} className="first-run-tone" />
        <span className="first-run-card-text">
          <b>{copy.title}</b>
          {copy.spaceHint && <span>{copy.spaceHint}</span>}
          <span>{install.status === 'restart' ? restartWithMessageDetail : copy.detail}</span>
        </span>
        <InstallButtons copy={copy} actions={installActions} />
      </div>
    )
  }
  return (
    <div className="first-run-card">
      <div className={classNames('first-run-card-title', copy.tone === 'ready' && 'ready')} role="status">
        {copy.tone === 'ready' && <Icon name="circle-check" size={20} className="first-run-tone" />}
        <b>{copy.title}</b>
        {copy.spaceHint && <span>{copy.spaceHint}</span>}
        {copy.tone === 'ready' && (editing ? <span>保存后自动发送</span> : <span className="first-run-sending">正在发送</span>)}
        {install.status === 'installing' && install.percent !== null && <b className="percent xm-number" aria-hidden="true">{install.percent}%</b>}
        {install.status === 'missing' && <InstallButtons copy={copy} actions={installActions} />}
      </div>
      {install.status === 'installing' && (
        <>
          <InstallProgress label={copy.title} percent={install.percent} />
          <div className="first-run-card-foot">
            <span role="status">{describeStage(install.stage)}</span>
            {install.stage !== 'cancelling' && (editing ? '保存后才会发送' : '完成后自动发送')}
          </div>
        </>
      )}
      {install.status === 'queued' && <div className="first-run-card-foot"><span>{copy.detail}</span></div>}
      {balance && <BalanceRow balance={balance} onRecharge={onRecharge} />}
    </div>
  )
}

/** 助手那一行：左边头像，右边内容。 */
export function AssistantLine({ target, birds, spaced, children }: { target: InstallTarget; birds?: ReactNode; spaced?: boolean; children: ReactNode }) {
  return (
    <div className={classNames('first-run-assistant', spaced && 'spaced')}>
      <span className="first-run-avatar" title={target.name}><ProviderLogo name={target.logo} size={20} /></span>
      <div>{birds}{children}</div>
    </div>
  )
}

/** 没装好就点了发送、或者没发出去时，对话里显示的内容。外框和输入框由对话页给。 */
export function PendingConversation(props: PendingConversationProps) {
  const { editing, install, message, sending, target } = props
  const { failure } = message
  const stopped = failure !== undefined || install.status === 'failed'
  return (
    <div className="first-run-log">
      <PendingMessage
        message={message}
        editing={editing}
        sendsOnSave={install.status === 'ready'}
        stopped={stopped}
        sending={sending}
        onEdit={props.onEdit}
        onSaveEdit={props.onSaveEdit}
        onCancelEdit={props.onCancelEdit}
        onWithdraw={props.onWithdraw}
      />
      <AssistantLine target={target} spaced={!failure} birds={!failure && <FirstRunBirds layout="card" count={countBirds(install)} mood={resolveBirdMood(install)} />}>
        {failure === 'balance' ? <BalanceCard balance={props.balance} onRecharge={props.onRecharge} onSend={props.onSend} />
          : failure ? <SendFailureCard failure={failure} onSend={props.onSend} onRecheck={props.onRecheck} onCheckNetwork={props.installActions.onCheckNetwork} onViewConversation={props.onViewConversation} />
            : <InstallCard {...props} />}
      </AssistantLine>
    </div>
  )
}
