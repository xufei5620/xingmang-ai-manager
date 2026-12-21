import { Component, useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { CircleCheck, LogOut, Monitor, Wallet } from 'lucide-react'
import type { AccountSessionState, PlatformCapabilities } from '../../../electron/ipc-contract'
import { accountScope, accountSiteId } from '../../../src/renderer-v2/account-context'
import { useLatestRequest } from '../../../src/renderer-v2/latest-request'
import mark from '../../../assets/brand/v3/micro32-standard.svg'
import inverted from '../../../assets/brand/v3/micro32-dark.svg'
import type { PanelBridge, Versions } from '../contract'
import { AccountStrip, RechargePanel, WalletPanel } from './wallet'
import { useSettingsSurface } from './settings-surface'
import { LoginPanel, WelcomeLogin } from './login'
import { DesktopAgent, DesktopPanel } from './desktop'
import { companionFor, desktopId, setupState } from './guide/model'
import type { agentSections } from '../setup'
import { createDesktopController, type DesktopController } from './desktop/controller'
import type { DesktopId, DesktopPanelProps } from './desktop/model'
import { createCliController, type CliController, type CliId } from './cli/controller'
import { CommandPanel, SetupRowView, localLoginLabel, useSetup } from './guide'
import './shell.css'

declare const __XM_LIVE__: boolean

declare global {
  interface Window { xmServices?: PanelBridge }
}

class StopOnError extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false }
  static getDerivedStateFromError() { return { failed: true } }
  render() {
    if (!this.state.failed) return this.props.children
    return <Unavailable />
  }
}

function Unavailable() {
  return <div className="xm-unavailable" role="alert">
    <strong>星芒服务暂时不可用</strong>
    <p>如果正在付款，请先核对订单，避免重复支付。</p>
    <button type="button" onClick={() => location.reload()}>重新加载</button>
  </div>
}

function Brand() {
  return <div className="xm-brand">
    <picture><source media="(prefers-color-scheme: dark)" srcSet={inverted} /><img src={mark} alt="" /></picture>
    星芒 AI
  </div>
}

type AgentSection = typeof agentSections[number]

const agentCommands: Record<AgentSection, CliId | undefined> = {
  'agent-claude': 'claude', 'agent-codex': 'codex', 'agent-antigravity': 'antigravity',
  'agent-grok': 'grok', 'agent-workbuddy': undefined,
}

interface AgentRowsProps extends DesktopPanelProps, Pick<ReturnType<typeof useSetup>, 'commands' | 'apps' | 'jobs' | 'batch'> {
  section: AgentSection
  cli: CliController
  desktop: DesktopController
}

export function AgentRows({ section, cli, desktop, commands, apps, jobs, batch, ...props }: AgentRowsProps) {
  const only = agentCommands[section]
  const companion = only && companionFor[only]
  const id = section === 'agent-workbuddy' ? 'workbuddy' : companion && desktopId(companion)
  const command = only && commands[only]
  const showCommand = only && command && setupState(command) !== 'unsupported'
  const app = id && apps[id]
  const showApp = id && app && !app.hidden && desktop.ids.includes(id)
  if (!showCommand && !showApp) return <p className="xm-agent-empty" role="status">当前系统暂不支持管理此工具。</p>

  const queued = companion && jobs[companion] === 'waiting' && !app?.progress
  let row = app
  let onConnected = props.onConnected
  // The native Codex probe only knows whether the desktop app can run. The
  // CLI inventory owns the shared configuration, even without a CLI install.
  if (id === 'codexDesktop' && app?.device) {
    const device = app.device
    const shared = commands.codex
    const source = shared?.codexDesktopStatus
    const checking = !!(shared?.pending || shared?.progress)
    const unknown = !shared || shared.configUnknown || shared.error || source === 'blocked'
    const keep = !!(unknown || checking || device.preserveConfig || shared?.preserveConfig || source === 'preserved')
    // The workbench and its CLI have one configuration target. A second
    // action on the desktop app would imply a switch of the user's own login.
    const local = device.installed && shared?.localCli
    const detail = checking ? '正在检查共用配置'
      : local && local.found ? '沿用本机配置'
      : local ? '本机 · ' + localLoginLabel('codex', local.login)
      : unknown ? '暂时无法确认配置'
      : keep ? '保留已有配置'
      : source === 'ready' ? '已连接星芒'
      : device.installed && !source ? '请重新检测配置'
      : device.running && source === 'connect' ? '退出后可连接星芒' : device.detail
    row = { ...app, device: { ...device, detail, preserveConfig: keep,
      canConnect: device.canConnect && !keep && !shared?.localCli?.found && source === 'connect' } }
    if (keep) onConnected = async () => { await cli.refresh('codex') }
  }
  if (id === 'antigravity' && app?.device && !app.device.installed && (command?.installed || command?.preserveConfig)) {
    // A companion install keeps the existing gateway or Google login. Don't
    // describe an intentionally skipped account binding as an install error.
    row = { ...app, device: { ...app.device, preserveConfig: true,
      detail: command.preserveConfig ? '保留 Google 账号登录' : '保留已有配置' } }
    onConnected = async () => { await cli.refresh('antigravity') }
  }
  if (queued && row) row = { ...row, progress: { label: row.device?.installed ? '等待配置' : '等待安装' } }

  return <div className="xm-agent-rows">
    {showCommand && <CommandPanel key={only} only={only} cli={cli} rows={commands} jobs={jobs}
      windows={props.capabilities.platform === 'windows'} onRecharge={props.onRecharge} />}
    {showApp && row && <DesktopAgent key={'desktop-' + id} id={id} controller={desktop} row={row} {...props}
      onConnected={onConnected} onRefreshConfig={id === 'codexDesktop' ? () => void cli.refresh('codex') : undefined}
      onCancelQueued={queued ? () => batch.cancel(companion) : undefined} />}
  </div>
}

// The two Antigravity rows inspect the same status at startup. Share only
// synchronous reads, never a stale pending request from before an operation.
export function createAgentControllers(api: PanelBridge['api'], session: AccountSessionState, capabilities: PlatformCapabilities) {
  let inspection: ReturnType<typeof api.inspectAntigravity> | undefined
  const tools = {
    ...api,
    inspectAntigravity() {
      if (!inspection) {
        inspection = api.inspectAntigravity()
        queueMicrotask(() => { inspection = undefined })
      }
      return inspection
    },
  }
  const desktop = createDesktopController({ api: tools, session, capabilities })
  const cli = createCliController({
    api: tools, session, capabilities,
    onInstalled(id) {
      if (id === 'antigravity') void desktop.refresh(id, false)
    },
  })
  return { cli, desktop }
}

function canUse(session: AccountSessionState) {
  return session.authenticated && !!session.account && !session.restoring
}

function Xingmang({ bridge }: { bridge: PanelBridge }) {
  const { api } = bridge
  const [session, setSession] = useState<AccountSessionState>()
  const [capabilities, setCapabilities] = useState<PlatformCapabilities>()
  const [failed, setFailed] = useState(false)
  const latest = useLatestRequest()
  const accept = useCallback((session: AccountSessionState) => {
    latest.invalidate()
    setSession(session)
  }, [latest])
  useEffect(() => {
    let active = true
    const read = latest.begin()
    const stop = api.onAccountSessionChanged(accept)
    void api.getPlatformCapabilities().then((v) => {
      if (active) setCapabilities(v)
    }).catch(() => { if (active) setFailed(true) })
    void api.getAccountSession().then((v) => {
      if (read()) accept(v)
    }).catch(() => { if (read()) setFailed(true) })
    return () => {
      active = false
      stop()
    }
  }, [api, latest, accept])

  if (failed) return <Unavailable />
  if (!capabilities || !session || session.restoring) {
    return <p className="xm-unavailable" role="status">{session?.restoring?.retrying
      ? '网络暂不可用，正在重新连接星芒账号…' : '正在读取星芒账号…'}</p>
  }
  if (!canUse(session) && __XM_LIVE__) {
    return <WelcomeLogin api={api} capabilities={capabilities} onAuthenticated={accept} />
  }
  if (!canUse(session)) return <main className="xm-sign-in">
    <Brand />
    {!__XM_LIVE__ && <div className="xm-preview-note">
      离线演示仅供查看，不能输入账号。
      <button type="button" onClick={() => location.reload()}>返回体验账号</button>
    </div>}
    <fieldset disabled={!__XM_LIVE__}>
      <LoginPanel api={api} capabilities={capabilities} onAuthenticated={accept} />
    </fieldset>
  </main>
  return <Account key={accountScope(session)} bridge={bridge} capabilities={capabilities} session={session} accept={accept} />
}

function Account({ bridge, capabilities, session, accept }: {
  bridge: PanelBridge
  capabilities: PlatformCapabilities
  session: AccountSessionState
  accept: (session: AccountSessionState) => void
}) {
  const { api } = bridge
  const [versions, setVersions] = useState<Versions>({})
  const [exitState, setExitState] = useState<'ready' | 'busy' | 'failed'>('ready')
  const latest = useLatestRequest()
  const exit = useLatestRequest()
  const [{ cli, desktop }] = useState(() => createAgentControllers(api, session, capabilities))
  const setup = __XM_LIVE__ ? bridge.setup : undefined
  useLayoutEffect(() => {
    if (setup) return desktop.start()
  }, [setup, desktop])
  const guide = useSetup({ setup, cli, desktop })
  const { ref, balance, refreshBalance, recharge } = useSettingsSurface(setup, guide.view)
  const { section, dark, offset } = guide.view
  const windows = capabilities.platform === 'windows'
  const exitLock = useRef(false)

  const connect = useCallback(async (id: DesktopId) => {
    if (!__XM_LIVE__) return
    const active = latest.capture()
    const { connectAccountTools } = await import('./connect')
    if (!active()) return
    const result = await connectAccountTools(api, session, id, active)
    if (!active()) return
    if (id === 'codexDesktop') await cli.refresh('codex')
    if (id === 'antigravity') await cli.refresh('antigravity')
    if (result.warnings.length) throw new Error(result.warnings[0])
  }, [api, latest, session, cli])
  useEffect(() => {
    let active = true
    void bridge.readVersions().then((v) => { if (active) setVersions(v) }).catch(() => {})
    return () => { active = false }
  }, [bridge])

  async function logout() {
    if (exitLock.current) return
    exitLock.current = true
    latest.invalidate()
    const active = exit.begin()
    setExitState('busy')
    try {
      await api.logoutAccount()
      if (!active()) return
      const next = await api.getAccountSession()
      if (active()) {
        if (next.authenticated) setExitState('failed')
        else accept(next)
      }
    } catch {
      if (active()) setExitState('failed')
    } finally {
      exitLock.current = false
    }
  }

  if (!__XM_LIVE__) return <Preview api={api} session={session} capabilities={capabilities} versions={versions}
    onConnected={connect} exitState={exitState} logout={logout} />
  if (!setup) return <Unavailable />
  return <>
    {guide.view.tool && <SetupRowView key={guide.view.tool} {...guide} tool={guide.view.tool}
      setup={setup} windows={windows} cli={cli} desktop={desktop} onConnected={connect} />}
    <main className="xm-integrated" hidden={!section}
      ref={ref} data-dark={dark} data-section={section}
      style={offset ? { transform: 'translateY(-' + offset + 'px)' } : undefined}>
      {section === 'account' && <AccountStrip session={session} balance={balance} exitState={exitState}
        reload={refreshBalance} onRecharge={recharge} onLogout={() => void logout()} />}
      {section === 'recharge' && <RechargePanel session={session} api={api} onBalanceChanged={refreshBalance} />}
      {section && section !== 'account' && section !== 'recharge' &&
        <AgentRows section={section} cli={cli} desktop={desktop} commands={guide.commands} apps={guide.apps}
          jobs={guide.jobs} batch={guide.batch} api={api} capabilities={capabilities} session={session}
          versions={versions} onConnected={connect} onRecharge={recharge} />}
    </main>
  </>
}

// The isolated offline preview keeps the original two tabs for its smoke tests.
interface PreviewProps extends Omit<DesktopPanelProps, 'api' | 'onRecharge'> {
  api: PanelBridge['api']
  exitState: 'ready' | 'busy' | 'failed'
  logout(): Promise<void>
}

function Preview({ api, session, capabilities, versions, onConnected, exitState, logout }: PreviewProps) {
  const [page, setPage] = useState<'desktop' | 'wallet'>('desktop')
  const [walletOpened, setWalletOpened] = useState(false)
  function showWallet() {
    setWalletOpened(true)
    setPage('wallet')
  }
  const name = session.account?.username ?? '星芒账号'
  return <main className="xm-shell">
    <header className="xm-top">
      <Brand />
      <span className="xm-preview">离线演示</span>
      <span className="xm-profile">{name}</span>
      <button type="button" className="xm-icon" aria-label="退出登录" title="退出登录"
        disabled={exitState === 'busy'} onClick={() => void logout()}><LogOut size={16} aria-hidden /></button>
    </header>
    {exitState === 'failed' && <p className="xm-notice" role="alert">退出未完成，请检查账号状态后重试。</p>}
    <nav className="xm-sections" aria-label="星芒服务">
      <button type="button" aria-current={page === 'desktop' ? 'page' : undefined}
        onClick={() => setPage('desktop')}><Monitor aria-hidden size={16} />桌面应用</button>
      <button type="button" aria-current={page === 'wallet' ? 'page' : undefined}
        onClick={showWallet}><Wallet aria-hidden size={16} />用量与充值</button>
    </nav>
    <div className="xm-page" hidden={page !== 'desktop'}>
      <div className="xm-introduction">
        <h1>安装和配置工具</h1>
        <p>优先从国内下载。按需安装命令行工具或桌面端，已有的其他账号和自定义设置会保留。</p>
      </div>
      <DesktopPanel api={api} capabilities={capabilities} session={session} versions={versions}
        onRecharge={showWallet} onConnected={onConnected} />
      <section className="xm-binding" aria-label="连接状态">
        <div className="xm-binding-name">
          <CircleCheck size={16} aria-hidden />
          <strong>{accountSiteId(session) === 'solov' ? '星芒账号' : '历史账号'}</strong>
        </div>
        <p>应用状态和账单均为示例。不会安装软件、写入配置或实际扣款。</p>
      </section>
    </div>
    {walletOpened && <div className="xm-page xm-account-page" hidden={page !== 'wallet'}>
      <WalletPanel session={session} api={api} />
    </div>}
  </main>
}

export function renderPanel(bridge?: PanelBridge) {
  const root = createRoot(document.getElementById('root')!)
  root.render(bridge ? <StopOnError><Xingmang bridge={bridge} /></StopOnError> : <Unavailable />)
}
