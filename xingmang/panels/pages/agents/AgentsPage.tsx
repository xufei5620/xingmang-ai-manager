import { useEffect, useRef, useState, type ReactNode } from 'react'
import antigravityCover from '../../assets/agents/cover-antigravity.webp'
import claudeCover from '../../assets/agents/cover-claude.webp'
import codexCover from '../../assets/agents/cover-codex.webp'
import deepseekCover from '../../assets/agents/cover-deepseek.webp'
import grokCover from '../../assets/agents/cover-grok.webp'
import heroImage from '../../assets/agents/hero.webp'
import emptyBird from '../../assets/illustrations/empty-bird.png'
import { Button, IconButton } from '../../ui/controls'
import { Icon } from '../../ui/Icon'
import { ScrollArea } from '../../ui/ScrollArea'
import { AgentDialog, LaunchButtons, UpdateOrRetryButton } from './AgentDialog'
import { AgentTile, DeepSeekAlternative, MoreToolTile, ProgressBar } from './AgentParts'
import { announceProgress, deepSeekDesktopNotice, describeProgress, describeStatus, filterMoreTools, filterTools, installLabel, installSpaceHint, isBusy, isPaused, missingToolIds, requiresManualInstall, spaceAfter } from './agents-state'
import { moreToolCatalog } from './more-tools'
import type { AgentCover, AgentsPageProps, AgentStatus, AgentTool, MoreTool } from './types'
import './agents.css'

export const agentCovers: Readonly<Record<AgentCover, string>> = {
  deepseek: deepseekCover,
  codex: codexCover,
  claude: claudeCover,
  grok: grokCover,
  antigravity: antigravityCover,
}

/** 收着时露三行。 */
const moreToolsShown = 15

type CardActions = Pick<AgentsPageProps, 'onOpenTool' | 'onInstall' | 'onRetry' | 'onCancel' | 'onUpdate' | 'onLaunch' | 'onRecheck' | 'onRestartComputer' | 'onSourceChange' | 'switchingAccountIds'>

function AccountReminder({ tool, onSourceChange, switchingAccountIds }: { tool: AgentTool } & Pick<CardActions, 'onSourceChange' | 'switchingAccountIds'>) {
  if (tool.status.kind !== 'installed') return null
  // 两个桌面客户端只能由客户自己退出，关掉窗口还不算。
  if (!tool.usesAnotherAccount) return tool.needsRestart && (tool.id === 'claude-desktop' || tool.id === 'workbuddy')
    ? <div className="agents-account-reminder" role="status">完全退出后重新打开，新设置才生效</div>
    : null
  const busy = switchingAccountIds?.has(tool.id)
  return (
    <div className="agents-account-reminder">
      <span>正在使用另一个账号</span>
      <Button small variant="quiet" disabled={busy} onClick={() => onSourceChange(tool.id, 'account', { onlyIfAnotherAccount: true })}>
        {busy ? '正在切换' : '换成当前账号'}
      </Button>
    </div>
  )
}

function ImageSkillReminder({ imageSkillAccount: state, onSwitchImageSkill, onRecheck }: Pick<AgentsPageProps, 'imageSkillAccount' | 'onSwitchImageSkill' | 'onRecheck'>) {
  if (!state) return null
  const message = {
    another: '正在使用另一个账号',
    paused: '上一个账号已断开，画图技能已暂停',
    unverified: '无法确认是否在使用当前账号',
    unreadable: '暂时无法读取账号设置',
    switching: '正在切换账号',
  }[state]
  return (
    <div className="agents-account-reminder agents-skill" role="status" aria-label="画图技能">
      <b>画图技能</b>
      <span>{message}</span>
      <span className="xm-spacer" />
      {state === 'unreadable'
        ? <Button small variant="quiet" onClick={() => onRecheck('image-skill')}>重新检测</Button>
        : <Button small variant="quiet" disabled={state === 'switching'} onClick={onSwitchImageSkill}>
          {state === 'switching' ? '正在切换' : '换成当前账号'}
        </Button>}
    </div>
  )
}

function ManageButton({ tool, onOpenTool }: { tool: AgentTool } & Pick<CardActions, 'onOpenTool'>) {
  return <IconButton icon="ellipsis" label={`管理 ${tool.name}`} title="管理" onClick={() => onOpenTool(tool.id)} />
}

function UpdateButton({ tool, actions }: { tool: AgentTool; actions: CardActions }) {
  const { status } = tool
  if (status.kind !== 'installed' || !status.updateVersion) return null
  return <UpdateOrRetryButton tool={tool} actions={actions} variant="quiet" className="agents-update" title={`更新到 ${status.updateVersion}`}>更新</UpdateOrRetryButton>
}

function CancelButton({ tool, onCancel }: { tool: AgentTool } & Pick<CardActions, 'onCancel'>) {
  if (!isBusy(tool.status) || tool.status.uncancellable) return null
  return <IconButton icon="x" iconSize={16} label={`取消安装 ${tool.name}`} title="取消" onClick={() => onCancel(tool.id)} />
}

function CommandLineActions({ tool, ...actions }: { tool: AgentTool } & CardActions) {
  const { status } = tool
  const restarts = status.kind === 'failed' && status.restartLabel !== undefined && actions.onRestartComputer !== undefined
  switch (status.kind) {
    case 'checking': return <span className="agents-note">正在检测</span>
    case 'unknown': return <><Button onClick={() => actions.onRecheck(tool.id)}>重新检测</Button><span className="xm-spacer" /><ManageButton tool={tool} onOpenTool={actions.onOpenTool} /></>
    case 'waiting':
    case 'running': return (
      <>
        <div className="agents-card-progress"><div className="agents-percent">{describeProgress(status)}</div><ProgressBar label={`${spaceAfter(tool.name)}${status.uninstalling ? '卸载' : status.updating ? '更新' : '安装'}进度`} percent={status.percent} /></div>
        <CancelButton tool={tool} onCancel={actions.onCancel} />
      </>
    )
    case 'failed': return (
      <>
        {status.installed && <div className="agents-launch"><LaunchButtons id={tool.id} opensDesktopApp={tool.opensDesktopApp} onLaunch={actions.onLaunch} /></div>}
        {status.retryLabel && <UpdateOrRetryButton tool={tool} actions={actions} variant={status.installed ? 'quiet' : 'primary'} className="agents-retry">{status.retryLabel}</UpdateOrRetryButton>}
        {restarts && <Button variant={status.installed ? 'quiet' : 'primary'} className="agents-retry" onClick={actions.onRestartComputer}>{status.restartLabel}</Button>}
        {(status.retryLabel || restarts) && <span className="xm-spacer" />}
        <button type="button" className="agents-failure" title={status.detail} onClick={() => actions.onOpenTool(tool.id)}>{status.shortLabel}</button>
      </>
    )
    case 'not-installed': return (
      <>
        <Button variant="primary" className={isPaused(status) ? 'agents-retry' : undefined} onClick={() => actions.onInstall(tool.id)}>{installLabel(status)}</Button>
        <span className="xm-spacer" />
        {/* 卡片放不下两样，跟没装成的一样：点这句话打开详情。 */}
        {isPaused(status)
          ? <button type="button" className="agents-note" onClick={() => actions.onOpenTool(tool.id)}>{describeStatus(status)}</button>
          : <ManageButton tool={tool} onOpenTool={actions.onOpenTool} />}
      </>
    )
    case 'installed': return <div className="agents-launch"><LaunchButtons id={tool.id} opensDesktopApp={tool.opensDesktopApp} onLaunch={actions.onLaunch} /></div>
  }
}

function CommandLineCard({ tool, ...actions }: { tool: AgentTool } & CardActions) {
  const { status } = tool
  const spaceHint = status.kind === 'not-installed' && installSpaceHint(tool.id)
  return (
    <article className="agents-card agents-command-line" data-tool={tool.id} aria-label={tool.name}>
      <div className="agents-cover" style={tool.cover && { backgroundImage: `url(${agentCovers[tool.cover]})` }}><AgentTile logo={tool.logo} size={58} /></div>
      <div className="agents-command-line-body">
        <div className="agents-card-title">
          <b>{tool.name}</b>
          {status.kind === 'installed' && <>
            <UpdateButton tool={tool} actions={actions} />
            <ManageButton tool={tool} onOpenTool={actions.onOpenTool} />
          </>}
        </div>
        <div className="agents-actions"><CommandLineActions tool={tool} {...actions} /></div>
        {tool.id === 'deepseek' && status.kind === 'installed' && status.version && <p className="agents-install-space">版本 {status.version}</p>}
        <AccountReminder tool={tool} {...actions} />
        {spaceHint && <p className="agents-install-space">{spaceHint}</p>}
      </div>
    </article>
  )
}

function DesktopActions({ tool, ...actions }: { tool: AgentTool } & CardActions) {
  const { status } = tool
  const noticeId = tool.id === 'deepseek-desktop' ? 'agents-deepseek-candidate' : undefined
  const installed = (
    <>
      <LaunchButtons id={tool.id} onLaunch={actions.onLaunch} />
      <UpdateButton tool={tool} actions={actions} />
      <ManageButton tool={tool} onOpenTool={actions.onOpenTool} />
    </>
  )
  switch (status.kind) {
    case 'checking': return null
    case 'unknown': return <Button onClick={() => actions.onRecheck(tool.id)}>重新检测</Button>
    case 'waiting':
    case 'running': return <CancelButton tool={tool} onCancel={actions.onCancel} />
    case 'failed': return status.installed
      ? installed
      : status.retryLabel
        ? <UpdateOrRetryButton tool={tool} actions={actions} variant="primary" aria-describedby={noticeId}>{status.retryLabel}</UpdateOrRetryButton>
        : status.restartLabel && actions.onRestartComputer && <Button variant="primary" onClick={actions.onRestartComputer}>{status.restartLabel}</Button>
    case 'not-installed': return requiresManualInstall(tool.id)
      ? <Button variant="primary" onClick={() => actions.onOpenTool(tool.id)}>安装</Button>
      : <Button variant="primary" aria-describedby={noticeId} onClick={() => actions.onInstall(tool.id)}>{installLabel(status)}</Button>
    case 'installed': return installed
  }
}

function DesktopCard({ tool, ...actions }: { tool: AgentTool } & CardActions & Pick<AgentsPageProps, 'platform' | 'tools'>) {
  const { status } = tool
  if (tool.desktopUnsupported) return (
    <article className="agents-card agents-desktop" data-tool={tool.id} aria-label={tool.name}>
      <AgentTile logo={tool.logo} size={40} />
      <div className="agents-desktop-name"><b>{tool.name}</b><DeepSeekAlternative {...actions} /></div>
    </article>
  )
  return (
    <article className="agents-card agents-desktop" data-tool={tool.id} aria-label={tool.name}>
      <AgentTile logo={tool.logo} size={40} />
      <div className="agents-desktop-name">
        <b>{tool.shortName ?? tool.name}</b>
        {tool.id === 'deepseek-desktop' && status.kind === 'installed' && status.version && <span className="agents-version">版本 {status.version}</span>}
        {tool.id === 'deepseek-desktop' && (status.kind === 'not-installed' || (status.kind === 'failed' && !status.installed && status.retryLabel)) && (
          <p className="agents-desktop-notice" id="agents-deepseek-candidate">{deepSeekDesktopNotice}</p>
        )}
        {isBusy(status) && <div className="agents-desktop-progress"><ProgressBar label={`${spaceAfter(tool.name)}${status.uninstalling ? '卸载' : status.updating ? '更新' : '安装'}进度`} percent={status.percent} /><span className="agents-percent">{describeProgress(status)}</span></div>}
        {status.kind === 'not-installed' && requiresManualInstall(tool.id)
          ? <span className="agents-note">需自行安装</span>
          : isPaused(status) && <span className="agents-note">{describeStatus(status)}</span>}
        {status.kind === 'checking' && <span className="agents-note">正在检测</span>}
        {status.kind === 'failed' && <button type="button" className="agents-failure" title={status.detail} onClick={() => actions.onOpenTool(tool.id)}>{status.shortLabel}</button>}
      </div>
      <span className="agents-desktop-actions"><DesktopActions tool={tool} {...actions} /></span>
      <AccountReminder tool={tool} {...actions} />
    </article>
  )
}

function MoreToolMark({ status }: { status: AgentStatus }) {
  if (status.kind === 'installed') return <Icon name="circle-check" size={17} className="agents-done" />
  if (status.kind === 'waiting') return <span className="agents-percent">等待</span>
  if (status.kind === 'running') return <span className="agents-percent">{status.percent === null ? '安装中' : `${status.percent}%`}</span>
  if (status.kind === 'failed') return <Icon name="circle-alert" size={16} className="agents-failed" />
  return <Icon name="download" size={16} className="agents-faint" />
}

function MoreToolCard({ tool, onOpen }: { tool: MoreTool; onOpen(): void }) {
  const { name } = moreToolCatalog[tool.id]
  return (
    <button type="button" className="agents-card agents-more-tool" title={name} onClick={onOpen}>
      <MoreToolTile id={tool.id} /><span>{name}</span><MoreToolMark status={tool.status} />
    </button>
  )
}

function Section({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) {
  return <section aria-label={title}><div className="agents-section-title"><h2>{title}</h2><span className="xm-spacer" />{action}</div>{children}</section>
}

export function AgentsPage(props: AgentsPageProps) {
  const { tools, moreTools, openToolId, arrivedToolId, onOpenTool } = props
  const [query, setQuery] = useState('')
  const [showAll, setShowAll] = useState(false)
  const view = useRef<HTMLDivElement>(null)

  // 刚打开时还在检测，卡片上没有按钮，等它有了再停过去。只停一次，之后客户翻到哪算哪。
  const arrived = useRef(false)
  const arrivedKind = tools.find(({ id }) => id === arrivedToolId)?.status.kind
  useEffect(() => {
    if (arrived.current || arrivedToolId === undefined) return
    const card = view.current?.querySelector(`[data-tool="${arrivedToolId}"]`)
    const button = card?.querySelector<HTMLButtonElement>('.agents-actions button.primary')
    if (!card || !button) return
    arrived.current = true
    card.scrollIntoView({ block: 'nearest' })
    button.focus({ preventScroll: true })
  }, [arrivedToolId, arrivedKind])

  const searching = query.trim() !== ''
  const found = filterTools(tools, query)
  const missing = missingToolIds(tools)
  const commandLine = found.filter(({ group }) => group === 'command-line')
  const desktop = found.filter(({ group }) => group === 'desktop')
  const more = filterMoreTools(moreTools, query)
  const canFold = !searching && more.length > moreToolsShown
  const openTool = tools.find(({ id }) => id === openToolId)
  const openMoreTool = moreTools.find(({ id }) => id === openToolId)

  return (
    <div className="agents-page">
      <ScrollArea viewRef={view}>
        <div className="agents-hero" style={{ backgroundImage: `url(${heroImage})` }} />
        <h1>AI 智能体</h1>
        <p className="xm-visually-hidden" role="status">{announceProgress(tools)}</p>
        <label className="agents-search">
          <Icon name="search" size={20} />
          <input value={query} placeholder="搜索 AI 工具" aria-label="搜索 AI 工具" onChange={(event) => setQuery(event.target.value)} />
          <Button variant="primary" disabled={missing.length === 0} title={missing.length === 0 ? '没有待安装的工具' : undefined} onClick={() => props.onInstallAll(missing)}><Icon name="download" size={16} />全部安装</Button>
        </label>
        <div className="agents-lists">
          <ImageSkillReminder {...props} />
          {commandLine.length > 0 && <Section title="命令行"><div className="agents-grid command-line">{commandLine.map((tool) => <CommandLineCard key={tool.id} {...props} tool={tool} />)}</div></Section>}
          {desktop.length > 0 && <Section title="桌面应用"><div className="agents-grid desktop">{desktop.map((tool) => <DesktopCard key={tool.id} {...props} tool={tool} />)}</div></Section>}
          {more.length > 0 && (
            <Section title="更多工具" action={canFold && <Button variant="quiet" className="agents-fold" aria-expanded={showAll} onClick={() => setShowAll(!showAll)}>{showAll ? '收起' : '查看全部'}<Icon name={showAll ? 'chevron-up' : 'chevron-down'} size={16} /></Button>}>
              <div className="agents-grid more">{(canFold && !showAll ? more.slice(0, moreToolsShown) : more).map((tool) => <MoreToolCard key={tool.id} tool={tool} onOpen={() => onOpenTool(tool.id)} />)}</div>
            </Section>
          )}
          {found.length + more.length === 0 && searching && <div className="agents-empty" role="status"><img src={emptyBird} alt="" /><b>未找到相关工具</b><span>请尝试其他关键词</span></div>}
        </div>
      </ScrollArea>
      {openTool && <AgentDialog key={openTool.id} {...props} tool={openTool} title={openTool.name} tile={<AgentTile logo={openTool.logo} size={62} />} coverUrl={openTool.cover && agentCovers[openTool.cover]} />}
      {openMoreTool && <AgentDialog key={openMoreTool.id} {...props} tool={openMoreTool} title={moreToolCatalog[openMoreTool.id].name} tile={<MoreToolTile id={openMoreTool.id} size={62} />} />}
    </div>
  )
}
