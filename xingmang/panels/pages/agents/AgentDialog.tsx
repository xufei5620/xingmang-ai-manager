import { useEffect, useRef, useState, type ComponentProps, type ReactNode } from 'react'
import { classNames } from '../../ui/class-names'
import { Button, IconButton } from '../../ui/controls'
import { Dialog } from '../../ui/Dialog'
import { Icon } from '../../ui/Icon'
import { DownloadSteps } from '../first-run/InstallButtons'
import { SettingsSubdialog } from '../settings/SettingsSubdialog'
import { ChoiceButton, DeepSeekAlternative, ProgressBar } from './AgentParts'
import { agentChatProvider, deepSeekDesktopNotice, describeProgress, describeStatus, installLabel, installSpaceHint, installStepsFor, isBusy, requiresManualInstall, sameUninstallTarget, sameUpdateTarget, spaceAfter, updateTargetId } from './agents-state'
import type { AgentProgress, AgentsPageProps, AgentSourceId, AgentTool, MoreTool } from './types'

interface AgentDialogProps extends AgentsPageProps {
  tool: AgentTool | MoreTool
  title: string
  tile: ReactNode
  coverUrl?: string
}

function Row({ title, note, children }: { title: string; note?: string; children: ReactNode }) {
  return <div className="agents-row"><div><span>{title}</span>{note && <small>{note}</small>}</div>{children}</div>
}

function Plain({ children }: { children: ReactNode }) {
  return <span className="agents-plain">{children}</span>
}

const deepSeekOriginal = '原版使用自己的账号设置，星芒不会代填账号。'

/** 卡片和管理弹窗给出同样的去处，命令行的管理弹窗保留「在终端中打开」。 */
export function LaunchButtons({ id, onLaunch, onOpenInTerminal, primary }: {
  id: string
  onLaunch: AgentsPageProps['onLaunch']
  onOpenInTerminal?: AgentsPageProps['onOpenInTerminal']
  primary?: boolean
}) {
  const variant = primary ? 'primary' : undefined
  if (id === 'deepseek-desktop') return <Button variant={variant} title={deepSeekOriginal} onClick={() => onLaunch(id, 'original')}>打开原版</Button>
  if (!agentChatProvider(id)) return <Button variant={variant} onClick={() => onLaunch(id, 'original')}>打开</Button>
  const home = <Button variant={variant} onClick={() => onLaunch(id, 'home')}>在星芒里用</Button>
  if (onOpenInTerminal) return <><Button onClick={() => onOpenInTerminal(id)}>在终端中打开</Button>{home}</>
  return <>{home}<Button title={id === 'deepseek' ? deepSeekOriginal : undefined} onClick={() => onLaunch(id, 'original')}>打开原版</Button></>
}

function OpeningHint({ tool }: { tool: AgentTool }) {
  if (tool.id === 'deepseek') return <p className="agents-opening-hint">「在星芒里用」会开始新对话。「打开原版」优先打开桌面端，没装桌面端就打开终端。{deepSeekOriginal}</p>
  if (tool.id === 'deepseek-desktop') return <p className="agents-opening-hint">{deepSeekOriginal}</p>
  const inChat = agentChatProvider(tool.id)
  if (tool.group === 'desktop' && !inChat) return null
  return (
    <p className="agents-opening-hint">
      {tool.group === 'command-line' && (tool.canOpenInTerminal ? '没有单独的应用图标，点「在终端中打开」即可使用。' : '没有单独的应用图标，点「打开」可在终端中使用。')}
      {inChat && '首页对话使用当前登录账号，下方的账号来源用于原版。'}
    </p>
  )
}

function InstallSteps({ status, ownAccount }: { status: AgentProgress; ownAccount: boolean }) {
  const steps = installStepsFor(ownAccount)
  const stage = status.step === 'cancelling' ? 'runtime' : status.step === 'official-download' ? 'download' : status.step
  const current = steps.findIndex(({ id }) => id === stage)
  const finishing = status.uncancellable && (status.step === 'install' || status.step === 'configure')
  const title = status.uninstalling || status.step === 'cancelling' || status.step === 'official-download' || finishing
    ? describeProgress({ ...status, percent: null })
    : status.updating ? '正在更新' : '正在安装'
  return (
    <div className="agents-card agents-installing">
      <div className="agents-installing-title"><b>{title}</b>{status.percent !== null && <span className="xm-number">{status.percent}%</span>}</div>
      <ProgressBar label={title} percent={status.percent} />
      {/* 开着这个弹窗时，后面那一页是念不到的。 */}
      <p className="xm-visually-hidden" role="status">{describeProgress({ ...status, percent: null })}</p>
      {!status.uninstalling && <ol>
        {steps.map(({ id, label }, index) => {
          const done = index < current
          const going = index === current && status.kind === 'running'
          return <li key={id} className={classNames(done && 'done', going && 'going')} aria-current={going ? 'step' : undefined}><Icon name={done ? 'circle-check' : going ? 'loader-circle' : 'circle'} size={17} />{label}</li>
        })}
      </ol>}
    </div>
  )
}

function InstalledDetails({ tool, title, ...props }: AgentDialogProps & { tool: AgentTool }) {
  const [onlySource] = tool.sources

  function choose(source: AgentSourceId) {
    // 自有 API Key 填好、存上以后主程序才会改 sourceId。在那之前工具用的仍是原来那种，这里不先亮过去。
    if (source === 'own-key') props.onEnterOwnKey(tool.id)
    else if (source !== tool.sourceId) props.onSourceChange(tool.id, source)
  }

  function chooseModel(id: string) {
    if (id !== tool.modelId) props.onModelChange(tool.id, id)
  }

  const rows = [
    tool.models && tool.models.length > 0 && <Row key="model" title="默认模型">{tool.sourceId === 'own-key' ? <Plain>由 API Key 决定</Plain> : <ChoiceButton label="默认模型" width={236} choices={tool.models} value={tool.modelId} onChange={chooseModel} />}</Row>,
    props.modelListError && (
      <div className="agents-row" key="model-list-error">
        <span role="alert">{props.modelListError.message}</span>
        <span className="xm-spacer" />
        <Button onClick={props.modelListError.retry}>重试</Button>
      </div>
    ),
    tool.locationLabel && <Row key="location" title="安装位置"><span className="agents-path" title={tool.locationLabel}>{tool.locationLabel}</span>{tool.canOpenLocation && <IconButton icon="folder-open" iconSize={17} label="打开安装文件夹" title="打开文件夹" onClick={() => props.onOpenLocation(tool.id)} />}</Row>,
    tool.backupLabel && <Row key="backup" title="配置备份" note={tool.backupLabel}><Button onClick={() => props.onShowBackups(tool.id)}>查看备份</Button></Row>,
  ].filter(Boolean)

  if (tool.sources.length <= 1) {
    if (!onlySource && rows.length === 0) return null
    return (
      <div className="agents-card">
        {onlySource && (tool.usesAnotherAccount
          ? <Row title="账号来源"><Plain>正在使用另一个账号</Plain></Row>
          : tool.sourceId === onlySource.id
            ? <Row title="账号来源"><Plain>{onlySource.label}</Plain></Row>
            : <Row title="账号来源" note="未连接"><Button onClick={() => choose(onlySource.id)}>连接{onlySource.label}</Button></Row>)}
        {rows}
      </div>
    )
  }
  return (
    <>
      <b className="agents-dialog-heading">账号来源</b>
      {tool.sourceNotice && <p className="agents-opening-hint" role="status">{tool.sourceNotice}</p>}
      {tool.configIssue && <p role="alert">{tool.configIssue === 'broken' ? '配置文件已损坏' : '配置中缺少默认模型的设置'}。重新选择账号来源后，将先备份原配置再修复。</p>}
      <div className="agents-sources" role="radiogroup" aria-label="账号来源" style={{ gridTemplateColumns: `repeat(${tool.sources.length}, 1fr)` }}>
        {tool.sources.map(({ id, label, detail }) => (
          <button key={id} type="button" role="radio" aria-checked={tool.sourceId === id} className="agents-card" onClick={() => choose(id)}><i /><b>{label}</b><span>{detail}</span></button>
        ))}
      </div>
      {tool.needsRestart && (
        <div className="agents-restart" role="status">
          <Icon name="refresh-cw" size={17} />
          {tool.id === 'claude-desktop'
            ? <span>请先完全退出 Claude 桌面端，再点下方的「打开」让新设置生效。</span>
            : <><span>{spaceAfter(title)}正在运行，重新打开后生效</span><Button onClick={() => props.onRestart(tool.id)}>重新打开</Button></>}
        </div>
      )}
      {rows.length > 0 && <div className="agents-card agents-settings">{rows}</div>}
    </>
  )
}

type UpdateActions = Pick<AgentsPageProps, 'onRetry' | 'onUpdate' | 'onRecheck'>

function ConfirmUpdate({ tool, actions, close }: { tool: AgentTool; actions: UpdateActions; close(): void }) {
  const [accepted, setAccepted] = useState(false)
  const targetId = updateTargetId(tool)

  function confirm() {
    if (!accepted || !targetId) return
    close()
    actions.onUpdate(tool.id, targetId)
  }

  return (
    <SettingsSubdialog
      label={`更新 ${tool.name}`}
      className="small"
      width={480}
      top={210}
      onClose={close}
      footer={<>
        <Button data-autofocus onClick={close}>取消</Button>
        {!targetId && <Button onClick={() => { close(); actions.onRecheck(tool.id) }}>重新检测</Button>}
        <Button variant="danger" disabled={!accepted || !targetId} onClick={confirm}>卸载并更新</Button>
      </>}
    >
      <h2>更新 {tool.name}</h2>
      <p className="settings-lead">更新前需要先卸载当前安装的这一份。{tool.uninstallExternal && '这里可能有外部安装，请核对位置。'}</p>
      {targetId ? (
        <>
          <p>安装位置</p>
          <p className="settings-lead"><code style={{ overflowWrap: 'anywhere', whiteSpace: 'pre-wrap' }}>{tool.locationLabel}</code></p>
          <label><input type="checkbox" style={{ outline: 'revert' }} checked={accepted} onChange={(event) => setAccepted(event.currentTarget.checked)} /> 我确认卸载这一份并安装新版本</label>
        </>
      ) : <p role="alert">无法确认安装位置，请重新检测后再试。</p>}
    </SettingsSubdialog>
  )
}

/** 卡片和管理弹窗共用确认流程。取消、换目标或切回普通更新都会卸下弹窗，勾选不沿用。 */
export function UpdateOrRetryButton({ tool, actions, ...button }: {
  tool: AgentTool | MoreTool
  actions: UpdateActions
} & Omit<ComponentProps<typeof Button>, 'onClick'>) {
  const [selected, setSelected] = useState<AgentTool>()
  const confirming = selected && 'sources' in tool && sameUpdateTarget(selected, tool)
  useEffect(() => {
    if (selected && !confirming) setSelected(undefined)
  }, [selected, confirming])

  function request() {
    const { status } = tool
    if ('sources' in tool && tool.updateRequiresUninstall && !(status.kind === 'failed' && status.needsAccount)) setSelected(tool)
    else if (status.kind === 'failed') actions.onRetry(tool.id)
    else actions.onUpdate(tool.id)
  }

  return <>
    <Button {...button} onClick={request} />
    {confirming && <ConfirmUpdate tool={selected} actions={actions} close={() => setSelected(undefined)} />}
  </>
}

function ConfirmUninstall({ title, tool, onCancel, onConfirm }: { title: string; tool: AgentTool; onCancel(): void; onConfirm(): void }) {
  const box = useRef<HTMLDivElement>(null)
  const [accepted, setAccepted] = useState(false)
  const cli = tool.group === 'command-line'
  const external = cli && tool.uninstallExternal
  const incomplete = cli && (!tool.locationLabel || !tool.uninstallTargetId)
  const note = tool.id === 'deepseek-desktop' ? '只卸载程序，保留设置和历史对话。' : '配置与历史对话会保留在本机'
  useEffect(() => {
    box.current?.scrollIntoView({ block: 'nearest' })
    box.current?.querySelector('button')?.focus({ preventScroll: true })
  }, [])
  return (
    <div ref={box} className={classNames('agents-uninstall', cli && 'with-place')} role="group" aria-label={`卸载 ${title}`}>
      {cli ? (
        <div>
          <b>只卸载这一份 {title}？</b>
          {incomplete ? <span role="alert">无法确认安装位置，请重新检测后再试。</span> : (
            <>
              <span>安装位置</span>
              <code style={{ overflowWrap: 'anywhere', whiteSpace: 'pre-wrap' }}>{tool.locationLabel}</code>
              <span>其他安装不受影响，配置和历史对话会保留在本机。</span>
              {external && <label>
                <input type="checkbox" style={{ outline: 'revert' }} checked={accepted} onChange={(event) => setAccepted(event.currentTarget.checked)} /> 这里可能有外部安装，我确认卸载这一份
              </label>}
            </>
          )}
        </div>
      ) : <div><b>卸载 {title}？</b><span>{note}</span></div>}
      <Button variant="quiet" onClick={onCancel}>取消</Button>
      <Button variant="danger" disabled={incomplete || (external && !accepted)} onClick={onConfirm}>{cli ? '只卸载这一份' : '卸载'}</Button>
    </div>
  )
}

/** 一个工具的详情。更多工具用各家自己的账号，没有来源、模型和卸载，只有装和打开。 */
export function AgentDialog(props: AgentDialogProps) {
  const { tool, title, tile, coverUrl } = props
  const [selected, setSelected] = useState<AgentTool>()
  const { status } = tool
  const managed = 'sources' in tool ? tool : undefined
  const deepSeekDesktop = tool.id === 'deepseek-desktop'
  const close = () => props.onOpenTool(undefined)
  const install = () => props.onInstall(tool.id)
  const launchButtons = <LaunchButtons id={tool.id} onLaunch={props.onLaunch} onOpenInTerminal={managed?.canOpenInTerminal ? props.onOpenInTerminal : undefined} primary={status.kind === 'installed'} />
  const confirming = selected && managed && sameUninstallTarget(selected, managed)
  useEffect(() => {
    if (selected && !confirming) setSelected(undefined)
  }, [selected, confirming])

  const body = (() => {
    if (managed?.desktopUnsupported) return <DeepSeekAlternative {...props} />
    if (isBusy(status)) return <InstallSteps status={status} ownAccount={!managed || deepSeekDesktop} />
    switch (status.kind) {
      case 'checking': return <div className="agents-card agents-message"><Icon name="loader-circle" size={21} /><div><b>正在检测</b></div></div>
      case 'unknown': return <div className="agents-card agents-message"><Icon name="circle-alert" size={21} /><div><b>未能检测安装状态</b><p>现有的安装和配置没有改动</p></div></div>
      case 'failed': return (
        <div className="agents-card agents-message failed" role="alert">
          <Icon name="circle-alert" size={21} />
          <div>
            <b>{status.title}</b>
            <p>{status.detail}</p>
            {status.downloadIssue && <div className="install-download-help">
              {props.onCheckNetwork && <Button onClick={props.onCheckNetwork}>检测网络</Button>}
              <DownloadSteps key={status.downloadIssue} issue={status.downloadIssue} />
            </div>}
            {deepSeekDesktop && !status.installed && status.retryLabel && <p>{deepSeekDesktopNotice}</p>}
          </div>
        </div>
      )
      case 'not-installed': {
        if (deepSeekDesktop) return (
          <div className="agents-card agents-message">
            <Icon name="info" size={21} />
            <div><b>{deepSeekDesktopNotice}</b><p>{deepSeekOriginal}</p></div>
          </div>
        )
        if (requiresManualInstall(tool.id)) return (
          <div className="agents-card agents-message">
            <Icon name="info" size={21} />
            <div><b>请自行安装 {title}</b><p>安装完成后，点「重新检测」查看是否已识别。</p></div>
          </div>
        )
        if (!managed) return <div className="agents-card"><Row title="账号"><Plain>使用官方账号登录</Plain></Row><Row title="费用"><Plain>由服务商收取，不使用星芒余额</Plain></Row></div>
        const source = managed.sources.find(({ id }) => id === 'account')
        const spaceHint = installSpaceHint(managed.id)
        return (
          <div className="agents-card">
            {spaceHint && <Row title="磁盘空间"><Plain>{spaceHint}</Plain></Row>}
            {source && <Row title="账号来源" note="安装后自动配置，无需填写 API Key"><Plain>{source.label}</Plain></Row>}
            {props.drives && props.drives.length > 0 && <Row title="安装位置"><ChoiceButton label="安装位置" width={236} icon="hard-drive" filled choices={props.drives} value={props.driveId} onChange={props.onDriveChange} /></Row>}
          </div>
        )
      }
      case 'installed': return managed ? <><OpeningHint tool={managed} /><InstalledDetails {...props} tool={managed} /></> : <div className="agents-card"><Row title="账号"><Plain>使用官方账号登录</Plain></Row></div>
    }
  })()

  const footer = (() => {
    if (managed?.desktopUnsupported) return null
    if (isBusy(status) && status.step === 'cancelling') return <span className="agents-background">可关闭此窗口</span>
    if (isBusy(status)) return <><span className="agents-background">可关闭此窗口，{status.uninstalling ? '卸载' : status.updating ? '更新' : '安装'}将在后台继续</span>{!status.uncancellable && <Button onClick={() => props.onCancel(tool.id)}>{status.updating ? '取消更新' : '取消安装'}</Button>}</>
    switch (status.kind) {
      case 'checking': return null
      case 'unknown': return <><Button variant="quiet" onClick={() => props.onSupport(tool.id)}>联系客服</Button><span className="xm-spacer" /><Button variant="primary" onClick={() => props.onRecheck(tool.id)}>重新检测</Button></>
      case 'failed': return <><Button variant="quiet" onClick={() => props.onSupport(tool.id)}>联系客服</Button><span className="xm-spacer" />{status.installed && launchButtons}{status.retryLabel && <UpdateOrRetryButton tool={tool} actions={props} variant="primary">{status.retryLabel}</UpdateOrRetryButton>}{status.restartLabel && props.onRestartComputer && <Button variant="primary" onClick={props.onRestartComputer}>{status.restartLabel}</Button>}</>
      case 'not-installed': return requiresManualInstall(tool.id)
        ? <><Button variant="quiet" onClick={close}>取消</Button><Button variant="primary" onClick={() => props.onRecheck(tool.id)}>重新检测</Button></>
        : <><span className="xm-spacer" /><Button variant="primary" onClick={install}><Icon name="download" size={16} />{installLabel(status)}</Button></>
      case 'installed': return (
        <>
          {!confirming && managed?.canUninstall && <Button variant="quiet" className="agents-uninstall-button" onClick={() => setSelected(managed)}>卸载</Button>}
          {!confirming && managed?.canReinstall && <Button variant="quiet" onClick={() => props.onReinstall(tool.id)}>重新安装</Button>}
          <span className="xm-spacer" />
          {status.updateVersion && <UpdateOrRetryButton tool={tool} actions={props}>更新</UpdateOrRetryButton>}
          {launchButtons}
        </>
      )
    }
  })()

  return (
    <Dialog label={title} width={600} topPercent={86 / 9} className="agents-dialog" closeOnScrim onClose={close}>
      <div className={classNames('agents-dialog-head', !coverUrl && 'plain')} style={coverUrl ? { backgroundImage: `url(${coverUrl})` } : undefined}>
        {tile}<div><h2>{title}</h2><span>{describeStatus(status)}</span></div>
      </div>
      <button type="button" className="agents-dialog-close" title="关闭 Esc" aria-label="关闭" onClick={close}><Icon name="x" size={19} /></button>
      <div className="agents-dialog-body">
        {body}
        {confirming && <ConfirmUninstall
          title={title}
          tool={selected}
          onCancel={() => setSelected(undefined)}
          onConfirm={() => { setSelected(undefined); props.onUninstall(selected.id, selected.uninstallTargetId) }}
        />}
      </div>
      {footer && <div className="agents-dialog-foot">{footer}</div>}
    </Dialog>
  )
}
