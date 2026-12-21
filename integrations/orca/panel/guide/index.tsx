import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { CheckCircle2, Download, RefreshCw } from 'lucide-react'
import { AntigravityIcon, ClaudeIcon, GrokIcon, OpenAIIcon } from '../../../../src/renderer-v2/ui/vendor-icons'
import type { SetupBridge, SetupTool, SetupView } from '../../setup'
import type { LocalLogin } from '../../local-cli'
import type { CliController, CliId, CliRow } from '../cli/controller'
import type { DesktopController } from '../desktop/controller'
import type { DesktopPanelProps } from '../desktop/model'
import { RowMessage } from '../desktop/RowMessage'
import { createSetupBatch } from './batch'
import {
  bundlePercent, bundleSummary, cliIds, companionFor, desktopId, preparation, setupMembers, setupState, stateLabels,
  summarize, toolNames, type SetupMember,
} from './model'
import './guide.css'

const icons = {
  codex: OpenAIIcon, claude: ClaudeIcon, grok: GrokIcon, antigravity: AntigravityIcon,
}

interface Options {
  setup?: SetupBridge
  cli: CliController
  desktop: DesktopController
}

// Keep both controllers above the transient guide. Leaving the step detaches
// the rows only, so progress, cancellation and the account page stay in sync.
export function useSetup({ setup, cli, desktop }: Options) {
  const [batch] = useState(() => createSetupBatch(cli, desktop))
  useLayoutEffect(batch.start, [batch])
  const jobs = useSyncExternalStore(batch.subscribe, batch.snapshot, batch.snapshot)
  const [view, setView] = useState<SetupView>({ tool: null, dark: false, revision: 0 })
  const commands = useSyncExternalStore(cli.subscribe, cli.snapshot, cli.snapshot)
  const apps = useSyncExternalStore(desktop.subscribe, desktop.snapshot, desktop.snapshot)
  useLayoutEffect(() => {
    if (!setup) return
    let active = true
    const read = (next: SetupView) => {
      if (active) setView((old) => next.revision > old.revision ? next : old)
    }
    const stop = setup.subscribe(read)
    void setup.read().then(read).catch(() => {})
    const stopController = cli.start()
    return () => { active = false; stop(); stopController() }
  }, [setup, cli])
  useLayoutEffect(() => { setup?.rendered(view.revision) }, [setup, view.revision])
  const inventory = summarize(commands, apps, desktop.ids)
  for (const id of Object.keys(jobs) as SetupTool[]) inventory[id] = 'busy'
  const report = JSON.stringify(inventory)
  useEffect(() => {
    if (setup) setup.report(JSON.parse(report))
  }, [setup, report, view.tool, view.section])
  return { view, commands, apps, jobs, batch }
}

const accountNames: Record<CliId, string> = {
  codex: 'ChatGPT', claude: 'Claude', grok: 'Grok', antigravity: 'Google',
}

export function localLoginLabel(id: CliId, login: LocalLogin) {
  switch (login) {
    case 'official': return accountNames[id] + ' 官方登录记录'
    case 'api': return 'API Key 配置'
    case 'custom': return '自定义配置'
    case 'none': return '未发现登录记录'
    case 'unknown': return '登录方式暂时无法确认'
  }
}

function status(row: CliRow, only?: CliId) {
  if (row.cancelling) return '正在取消'
  const progress = row.progress
  if (progress) return progress.label + (progress.percent != null && !progress.label.includes('%') ? ' · ' + progress.percent + '%' : '')
  const state = setupState(row)
  if (state === 'missing' && only) return '未检测到独立命令行'
  if (only && row.localCli?.found && row.installed && !row.pending) {
    const { version, login } = row.localCli
    const suffix = version && /^v?\d+(?:\.\d+){0,3}(?:[-+][\w.-]+)?$/i.test(version)
      ? ' · v' + version.replace(/^v/i, '') : ''
    return '本机已安装' + suffix + ' · ' + localLoginLabel(only, login)
  }
  const version = row.version && /^v?\d+(?:\.\d+){0,3}(?:[-+][\w.-]+)?$/i.test(row.version)
  return stateLabels[state] + (version && row.installed ? ' · v' + row.version!.replace(/^v/i, '') : '')
}

function workbenchStatus(row: CliRow) {
  if (row.pending || row.progress || row.cancelling || !row.localCli?.found || !row.installed) return
  if (row.error || row.configUnknown) return '工作台配置待确认'
  if (row.preserveConfig) return '工作台保留已有配置'
  if (row.configured) return '工作台已配置星芒'
  if (row.canConnect) return '工作台待配置 · 保留本机登录和设置'
}

function Meter({ row, name }: { row: CliRow; name: string }) {
  return row.progress && !row.cancelling
    ? <progress className="xm-desktop-meter" aria-label={name + '进度'} max={100} value={row.progress.percent} />
    : null
}

interface RowProps extends Options, ReturnType<typeof useSetup> {
  tool: SetupTool
  setup: SetupBridge
  windows: boolean
  onConnected: DesktopPanelProps['onConnected']
}

function memberNote({ id, row }: SetupMember, paired: boolean) {
  const message = row.error || row.notice?.text || row.warning
    || (!row.configured && (!row.preserveConfig || row.configUnknown) ? row.detail : undefined)
  if (!message) return
  const prefix = paired ? (desktopId(id) ? '桌面端' : '命令行') + ' · ' : ''
  return prefix + message + (row.notice?.recharge ? ' 可从左下角账号菜单进入「充值」。' : '')
}

export function SetupRowView(props: RowProps) {
  const { setup, view, commands, apps, desktop, cli, batch, windows, onConnected } = props
  const ref = useRef<HTMLElement>(null)
  const primary = props.tool as CliId
  const companion = companionFor[primary]
  const app = companion && desktopId(companion)
  const members = setupMembers(primary, commands, apps, desktop.ids)
  const { state, label, button, hint, pending, choices } = bundleSummary(members)
  const paired = members.length === 2
  const name = toolNames[primary]
  const Icon = icons[primary]
  const plan = batch.group(primary)
  const current = plan ? members.find(({ id }) => id === plan.tool) : members.find(({ row }) => row.progress)
  const active = !!plan || !!current
  const waiting = plan?.phase === 'waiting'
  const row = current?.row
  const isDesktop = current && desktopId(current.id)
  const shared = primary === 'codex' && plan?.phase === 'connect'
  const stage = waiting ? (plan.index ? '正在检查状态' : '等待安装') : row?.cancelling ? '正在取消'
    : shared ? '正在配置星芒账号' : row?.progress?.label.replace(/\s*·?\s*\d+(?:\.\d+)?[%％]/g, '').trim()
      || (plan?.phase === 'connect' ? '正在配置' : '正在准备')
  const target = paired && !waiting && !shared ? (isDesktop ? '桌面端' : '命令行') + ' · ' : ''
  const reported = bundlePercent(plan, !waiting && !row?.cancelling ? row?.progress?.percent : undefined)
  const [last, setLast] = useState<number>()
  // Installation substeps can reset their own percentage when switching sources or verifying.
  const percent = !active ? undefined : last === undefined ? reported : Math.max(last, reported ?? last)
  useLayoutEffect(() => { setLast(percent) }, [percent])
  const progressValue = percent ?? 0
  const canCancel = waiting || row?.progress?.cancellable || row?.cancelling
  const notes = active || pending ? [] : members.map((member) => memberNote(member, paired)).filter(Boolean)
  const needsNode = members[0].row.canInstall && members[0].row.needsNode
  const needsGit = members[0].row.canInstall && windows && primary === 'claude'
  const dependencies = [needsNode && 'Node.js 和 npm', needsGit && 'Git'].filter(Boolean).join('、')
  function apply() {
    if (batch.group(primary) || cli.snapshot()[primary] !== commands[primary]
      || (app && desktop.snapshot()[app] !== apps[app])) return
    if (choices.length) {
      void batch.run(primary, choices, onConnected)
    } else {
      void cli.refresh(primary)
      if (app) void desktop.refresh(app)
    }
  }
  function cancel() {
    if (plan) batch.cancelGroup(primary)
    else if (isDesktop) desktop.cancel(isDesktop)
    else cli.cancel(primary)
  }
  useLayoutEffect(() => {
    const list = ref.current
    if (!list) return
    let height = 0
    const measure = () => {
      const next = Math.min(512, Math.ceil(list.getBoundingClientRect().height))
      if (next && height !== next) {
        height = next
        setup.measured(view.revision, next)
      }
    }
    const observer = new ResizeObserver(measure)
    observer.observe(list)
    measure()
    return () => observer.disconnect()
  }, [setup, view.revision])
  return <main ref={ref} className="xm-install-list" data-dark={view.dark} aria-label="安装与配置">
    <section className="xm-install-row" data-setup={primary} data-state={active ? 'busy' : state}
      data-companion={paired ? companion : undefined} aria-label={members.map(({ id }) => toolNames[id]).join('、')}>
      <div className="xm-install-header">
        <div className="xm-install-icon" aria-hidden><Icon size={18} /></div>
        <div className="xm-install-line">
          <div className="xm-install-name" title={members.map(({ id, row }) => preparation(id, row, windows)).join(' ')}>
            <strong>{name}{paired && ' + 桌面端'}</strong>
            {!active && !pending && (hint || dependencies) && <small>
              {[hint, dependencies && '需要时一并安装 ' + dependencies].filter(Boolean).join(' · ')}
            </small>}
          </div>
          <span className="xm-install-status" role="status">
            {!active && state === 'ready' && <CheckCircle2 size={14} aria-hidden />}
            {active ? target + stage : label}
          </span>
        </div>
        {active ? canCancel && <button type="button" data-action="cancel" disabled={row?.cancelling} onClick={cancel}>取消</button>
          : !pending && <button type="button" data-action={choices.length ? 'apply' : 'refresh'}
              title={choices.map((id) => toolNames[id]).join('、') || '重新检测'} onClick={apply}>
              {!choices.length ? <RefreshCw size={13} aria-hidden /> : button !== '连接星芒' && <Download size={14} aria-hidden />}
              {button}
            </button>}
      </div>
      {active && <div className="xm-install-meter">
        <progress className="xm-install-progress" max={100} value={progressValue} aria-label={name + '安装与配置进度'} />
        <span aria-hidden>{progressValue}%</span>
      </div>}
    </section>
    {!!notes.length && <div className="xm-install-note" role={state === 'error' ? 'alert' : 'status'}>
      {notes.join('　')}
    </div>}
  </main>
}

export function CommandPanel({ cli, rows, jobs, windows, onRecharge, only }: {
  jobs: ReturnType<typeof useSetup>['jobs']
  cli: CliController; rows: ReturnType<CliController['snapshot']>; windows: boolean; onRecharge: () => void
  only?: CliId
}) {
  const [asking, setAsking] = useState<CliRow>()
  const ids = only ? [only] : cliIds
  const selected = only && rows[only]
  if (only && (!selected || setupState(selected) === 'unsupported')) return null
  const scanning = ids.some((id) => rows[id]?.pending)
  return <section className="xm-desktop xm-commands" data-only={only} aria-label={only ? toolNames[only] : '命令行工具'}>
    {!only && <div className="xm-desktop-heading">
      <h2>命令行工具</h2>
      <button type="button" disabled={scanning} onClick={() => void cli.refresh()}>
        <RefreshCw size={14} aria-hidden />{scanning ? '检测中' : '重新检测'}
      </button>
    </div>}
    <ul className="xm-desktop-list">
      {ids.map((id) => {
        const device = rows[id]
        const row = device && jobs[id] && !device.progress
          ? { ...device, progress: { label: device.installed ? '等待配置' : '等待安装' } } : device
        if (!row || setupState(row) === 'unsupported') return null
        const Icon = icons[id]
        const name = toolNames[id]
        const confirm = asking === row && row.canInstall
        const detail = row.error || (only && row.installed ? row.detail?.replace(/^已安装，/, '') : row.detail)
        const refreshLabel = '重新检测 ' + name
        const workbench = only && workbenchStatus(row)
        return <li className="xm-desktop-row" data-command={id} key={id} aria-label={name}
          onKeyDown={(event) => { if (event.key === 'Escape') setAsking(undefined) }}>
          <div className="xm-desktop-logo" aria-hidden><Icon size={23} /></div>
          <div className="xm-desktop-info">
            <div className="xm-desktop-name"><strong>{name}</strong></div>
            <div className="xm-desktop-meta" role="status">{status(row, only)}</div>
            {workbench && <div className="xm-desktop-meta">{workbench}</div>}
            <Meter row={row} name={name} />
          </div>
          <div className="xm-desktop-actions">
            {row.progress ? (row.progress.cancellable || row.cancelling) &&
              <button type="button" disabled={row.cancelling} onClick={() => cli.cancel(id)}>取消</button>
            : row.pending ? null
            : row.error ? <button type="button" data-variant="outline" onClick={() => void cli.refresh(id)}>重新检测</button>
            : confirm ? <>
              <button type="button" onClick={() => setAsking(undefined)}>暂不安装</button>
              <button type="button" data-variant="primary" onClick={() => {
                setAsking(undefined)
                if (cli.snapshot()[id] === row) void cli.run(id, 'install')
              }}>{row.preserveConfig ? '仅安装' : '确认安装'}</button>
            </> : row.canInstall
              ? <button type="button" data-variant="outline" onClick={() => setAsking(row)}><Download size={14} aria-hidden />安装</button>
              : row.canConnect && !row.preserveConfig && <button type="button" data-variant="outline"
                title={row.localCli?.found ? '仅配置工作台，保留本机登录和设置' : undefined}
                onClick={() => void cli.run(id, 'connect')}>{row.localCli?.found ? '配置星芒' : '连接星芒'}</button>}
            {only && !row.progress && !row.pending && !row.error && !confirm &&
              <button type="button" className="xm-command-refresh" title={refreshLabel} aria-label={refreshLabel}
                onClick={() => void cli.refresh(id)}><RefreshCw size={14} aria-hidden /></button>}
          </div>
          {confirm && <div className="xm-desktop-message" role="status">{preparation(id, row, windows)}</div>}
          {!row.progress && !row.pending && detail && (only
            ? <RowMessage text={detail} error={!!row.error} />
            : <div className="xm-desktop-message" data-error={!!row.error}>{detail}</div>)}
          {row.notice && (only
            ? <RowMessage text={row.notice.text} error={row.notice.error} onRecharge={row.notice.recharge ? onRecharge : undefined} />
            : <div className="xm-desktop-message" role={row.notice.error ? 'alert' : 'status'} data-error={row.notice.error}>
            {row.notice.text}
            {row.notice.recharge && <button type="button" data-variant="outline" onClick={onRecharge}>去充值</button>}
          </div>)}
        </li>
      })}
    </ul>
  </section>
}
