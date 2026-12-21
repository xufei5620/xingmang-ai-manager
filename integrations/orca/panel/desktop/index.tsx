import { useLayoutEffect, useState, useSyncExternalStore } from 'react'
import { ArrowUpRight, BriefcaseBusiness, Download, RefreshCw } from 'lucide-react'
import { sessionScope } from '../../../../src/renderer-v2/account-context'
import { jobToolName } from '../../../../src/renderer-v2/features/tools/tool-jobs'
import { AntigravityIcon, ClaudeIcon, OpenAIIcon } from '../../../../src/renderer-v2/ui/vendor-icons'
import { createDesktopController, type DesktopController } from './controller'
import type { DesktopId, DesktopPanelProps, Device, UpdateOffer } from './model'
import { RowMessage } from './RowMessage'
import './desktop.css'

export type { DesktopApi, DesktopPanelProps } from './model'

const icons = {
  codexDesktop: OpenAIIcon,
  claudeDesktop: ClaudeIcon,
  antigravity: AntigravityIcon,
  workbuddy: BriefcaseBusiness,
}

function versionText(value: string | null | undefined) {
  return value && /^[vV]?\d[\w.+-]{0,48}$/.test(value) ? 'v' + value.replace(/^v/i, '') : ''
}

function deviceSummary(device: Device) {
  return [device.installed ? device.running ? '运行中' : '已安装' : '未安装', device.detail].filter(Boolean).join(' · ')
}

interface RowProps extends DesktopPanelProps {
  id: DesktopId
  controller: DesktopController
  row: NonNullable<ReturnType<DesktopController['snapshot']>[DesktopId]>
  inline?: boolean
  onRefreshConfig?: () => void
  onCancelQueued?: () => void
}

function DesktopRow({ id, controller, row, session, versions, capabilities, onConnected, onRecharge,
  inline, onRefreshConfig, onCancelQueued }: RowProps) {
  const [approval, setApproval] = useState<UpdateOffer>()
  const { progress, pending, error, device, notice, cancelling } = row
  const name = id === 'codexDesktop' ? 'Codex Desktop'
    : inline && id === 'antigravity' ? 'Antigravity 桌面端' : jobToolName(id) ?? id
  const Icon = icons[id]
  const initialVersion = id === 'codexDesktop' ? versions.codex : id === 'claudeDesktop' ? versions.claude : null
  const version = versionText(device ? device.version : pending ? initialVersion : null)
  const target = versionText(device?.update?.target)
  const asking = Boolean(approval && approval === device?.update && !pending && !progress)
  const signedIn = Boolean(session.authenticated && session.account)
  const needsLogin = !signedIn && !session.restoring && (device?.canInstall || device?.update)
  const summary = progress ? cancelling ? '正在取消' : progress.label
    : pending ? '正在检测' : device ? deviceSummary(device) : '检测未完成'
  const refresh = () => {
    void controller.refresh(id)
    onRefreshConfig?.()
  }
  const retry = device && !device.installed && !device.canInstall
  return <li className="xm-desktop-row" data-tool={id} aria-label={name}
    onKeyDown={(event) => {
      if (asking && event.key === 'Escape') { event.stopPropagation(); setApproval(undefined) }
    }}>
    <div className="xm-desktop-logo" aria-hidden="true"><Icon size={25} /></div>
    <div className="xm-desktop-info">
      <div className="xm-desktop-name">
        <strong>{name}</strong>
        {version && <span className="xm-desktop-version">{!device && '初检 '}{version}</span>}
      </div>
      <div className="xm-desktop-meta" role="status">
        {summary}{!cancelling && progress?.percent !== undefined && !summary.includes('%') && ' · ' + progress.percent + '%'}
      </div>
      {progress && (inline || progress.percent !== undefined) && !cancelling &&
        <progress className="xm-desktop-meter" aria-label={name + '进度'} max={100} value={progress.percent} />}
    </div>
    <div className="xm-desktop-actions">
      {progress ? (onCancelQueued || progress.cancel || cancelling) &&
        <button type="button" disabled={cancelling} onClick={onCancelQueued ?? (() => controller.cancel(id))}>取消</button>
      : pending ? null
      : error ? <button type="button" data-variant="outline" onClick={refresh}>重新检测</button>
      : asking ? <>
        <button type="button" onClick={() => setApproval(undefined)}>暂不更新</button>
        <button type="button" data-variant="primary" onClick={() => {
          setApproval(undefined)
          void controller.run(id, 'update', onConnected, approval)
        }}>确认更新</button>
      </> : <>
        {device?.update && !needsLogin &&
          <button type="button" onClick={() => setApproval(device.update)}>更新{capabilities.isMac && target && '至 ' + target}</button>}
        {device?.canConnect && signedIn &&
          <button type="button" onClick={() => void controller.run(id, 'connect', onConnected)}>接入当前账号</button>}
        {device?.canOpen &&
          <button type="button" data-variant="outline" onClick={() => void controller.run(id, 'open', onConnected)}>
            打开<ArrowUpRight size={14} aria-hidden="true" />
          </button>}
        {device?.canInstall && !needsLogin &&
          <button type="button" data-variant="outline" onClick={() => void controller.run(id, 'install', onConnected)}>
            <Download size={14} aria-hidden="true" />{inline && device.preserveConfig ? '仅安装' : '安装'}
          </button>}
        {retry &&
          <button type="button" data-variant="outline" onClick={refresh}>重新检测</button>}
        {inline && !retry &&
          <button type="button" className="xm-command-refresh" aria-label={'重新检测 ' + name}
            title={'重新检测 ' + name} onClick={refresh}><RefreshCw size={14} aria-hidden /></button>}
      </>}
    </div>
    {asking && <div className="xm-desktop-message" role="status">
      {capabilities.isMac
        ? '将替换“应用程序”中的 ' + name + (target ? '，更新至 ' + target : '') + '。请先保存工作并退出应用。'
        : '请先保存工作并退出 Codex。更新期间请勿重新打开，安装程序可能会关闭它。'}
    </div>}
    {!progress && !pending && needsLogin && <div className="xm-desktop-message">
      登录后可{device?.installed ? '更新' : '安装'}此应用。
    </div>}
    {!progress && !pending && (error || device?.warning) && (inline
      ? <RowMessage text={error || device?.warning || ''} error={!!error} />
      : <div className="xm-desktop-message" role="alert" data-error={Boolean(error)}>{error || device?.warning}</div>)}
    {notice && (inline ? <RowMessage text={notice.text} error={notice.error} onRecharge={notice.recharge ? onRecharge : undefined} />
      : <div className="xm-desktop-message" role={notice.error ? 'alert' : 'status'} data-error={notice.error}>
      <span>{notice.text}</span>
      {notice.recharge && <button type="button" data-variant="outline" onClick={onRecharge}>去充值</button>}
    </div>)}
  </li>
}

// Settings views come and go as the user expands agents. The corresponding
// controller and subscription belong to the account, never to this row.
export function DesktopAgent(props: RowProps) {
  return <section className="xm-desktop" aria-label="桌面应用" data-only={props.id}>
    <ul className="xm-desktop-list">
      <DesktopRow {...props} inline />
    </ul>
  </section>
}

function DesktopSession(props: DesktopPanelProps) {
  const [controller] = useState(() => createDesktopController(props))
  const rows = useSyncExternalStore(controller.subscribe, controller.snapshot, controller.snapshot)
  useLayoutEffect(controller.start, [controller])
  const ids = controller.ids.filter((id) => !rows[id]?.hidden)
  const scanning = ids.some((id) => rows[id]?.pending)
  const installed = ids.filter((id) => rows[id]?.device?.installed).length
  return <section className="xm-desktop" aria-label="桌面应用">
    {ids.length ? <>
      <div className="xm-desktop-heading">
        <h2>本机应用{!scanning && installed > 0 && <span>已安装 {installed} 个</span>}</h2>
        <button type="button" disabled={scanning} onClick={() => void controller.refresh()}>
          <RefreshCw size={14} aria-hidden="true" />{scanning ? '检测中' : '重新检测'}
        </button>
      </div>
      <ul className="xm-desktop-list">
        {ids.map((id) => {
          const row = rows[id]
          return row && <DesktopRow key={id} controller={controller} {...props} row={row} id={id} />
        })}
      </ul>
    </> : <p className="xm-desktop-meta">当前系统暂不支持这些桌面应用。</p>}
  </section>
}

export function DesktopPanel(props: DesktopPanelProps) {
  const { session, capabilities } = props
  // 账号或平台变化立刻卸下旧检测与任务。余额刷新不重挂，避免丢掉正在下载的进度。
  const key = [sessionScope(session), session.authenticated, capabilities.platform, capabilities.architecture,
    capabilities.codexDesktop.launch, capabilities.codexDesktop.install].join('/')
  return <DesktopSession key={key} {...props} />
}
