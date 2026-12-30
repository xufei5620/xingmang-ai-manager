import { useContext, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import symbolDark from '../../assets/brand/symbol-dark.svg'
import symbolStandard from '../../assets/brand/symbol-standard.svg'
import { Button } from '../../ui/controls'
import { useDeliberateClick } from '../../ui/deliberate-click'
import { OverlayRootContext } from '../../ui/Popover'
import { CheckRow, FailureLine, ProgressBar } from './SettingsParts'
import { SettingsSubdialog } from './SettingsSubdialog'
import { useSettingsAction, type SettingsActionResult } from './use-settings-action'

export interface ReleaseNote {
  version: string
  dateLabel?: string
  changes: ReadonlyArray<string>
}

export function ReleaseNotesDialog({ releases, currentVersion, onClose }: { releases: ReadonlyArray<ReleaseNote>; currentVersion: string; onClose(): void }) {
  return (
    <SettingsSubdialog label="更新内容" width={540} top={140} className="settings-releases" closeOnScrim onClose={onClose}>
      <h2>更新内容</h2>
      {releases.map(({ version, dateLabel, changes }) => (
        <section key={version}>
          <header><b>{version}</b>{version === currentVersion && <em className="settings-tag current">当前版本</em>}{dateLabel && <><span className="xm-spacer" /><span className="settings-faint">{dateLabel}</span></>}</header>
          <ul>{changes.map((change) => <li key={change}>{change}</li>)}</ul>
        </section>
      ))}
      {releases.length === 0 && <p className="settings-empty-list">暂无更新内容</p>}
    </SettingsSubdialog>
  )
}

/** 只在有任务正在进行时才问，没有就直接重启。 */
export function RestartDialog({ runningTaskCount, onLater, onRestart, onClose }: { runningTaskCount: number; onLater(): void; onRestart(): void; onClose(): void }) {
  return (
    <SettingsSubdialog label="重启更新" width={440} top={270} className="small centered" onClose={onClose} footer={<><Button onClick={onLater}>任务完成后更新</Button><Button variant="primary" onClick={onRestart}>立即重启</Button></>}>
      <h2>重启并更新？</h2>
      <p>{runningTaskCount} 个任务正在进行，将会中断，重启后需手动继续。</p>
    </SettingsSubdialog>
  )
}

/** 从左侧栏点的“重启更新”，页面上没有地方写重启前要知道的那一句（例如 Mac 会弹密码框），所以先在这里说。 */
export function RestartNoteDialog({ version, note, onRestart, onClose }: { version: string; note: string; onRestart(): void; onClose(): void }) {
  const press = useDeliberateClick()
  return (
    <SettingsSubdialog label="重启更新" width={440} top={270} className="small centered" onClose={onClose} footer={<><Button onClick={onClose}>稍后</Button><Button variant="primary" onClick={(event) => press(event, onRestart)}>重启更新</Button></>}>
      <h2>重启更新到 {version}？</h2>
      <p>{note}</p>
    </SettingsSubdialog>
  )
}

export type RequiredUpdateState =
  | { status: 'available' }
  | { status: 'downloading'; percent: number }
  | { status: 'ready' }
  | { status: 'failed'; message: string; failedStep?: 'save' | 'install' }

interface RequiredUpdateDialogProps {
  children?: ReactNode
  version: string
  state: RequiredUpdateState
  dark: boolean
  pending?: boolean
  needsSystemInstaller?: boolean
  renewal?: { count: number; onLogin(): void }
  onDownload(): void
  onOpenDownloadPage?(): void
  onRestart(): void
  onSupport(): void
}

/** 这一版已经停用，不更新什么都用不了，所以关不掉；出路是更新或联系客服。 */
export function RequiredUpdateDialog({ version, state, dark, pending, needsSystemInstaller, renewal, onDownload, onOpenDownloadPage, onRestart, onSupport, children }: RequiredUpdateDialogProps) {
  const retrySave = state.status === 'failed' && state.failedStep === 'save'
  const install = state.status === 'ready' || (state.status === 'failed' && state.failedStep === 'install')
  const action = retrySave ? '重新保存并更新' : install
    ? needsSystemInstaller ? '打开安装窗口' : state.status === 'failed' ? '重新安装' : '重启更新'
    : state.status === 'failed' ? '重新下载' : '立即更新'
  return (
    <SettingsSubdialog
      label="需要更新"
      width={440}
      top={270}
      className="small centered settings-required"
      footer={<>
        <Button onClick={onSupport}>联系客服</Button>
        {onOpenDownloadPage
          ? <Button variant="primary" disabled={pending} onClick={onOpenDownloadPage}>打开下载页</Button>
          : <Button variant="primary" disabled={pending || state.status === 'downloading'} onClick={renewal?.onLogin ?? (retrySave || install ? onRestart : onDownload)}>{renewal ? '重新登录' : action}</Button>}
      </>}
    >
      <img src={dark ? symbolDark : symbolStandard} height={66} alt="" />
      <h2>请更新后继续使用</h2>
      <p>当前版本已停止支持。对话、文件与设置均会保留。</p>
      {state.status === 'downloading' && (
        <div className="settings-required-progress">
          <ProgressBar percent={state.percent} label="下载进度" />
          <div><span>正在下载 {version}</span>{state.percent}%</div>
        </div>
      )}
      {renewal ? <FailureLine message={`登录已过期，有 ${renewal.count} 个画布还没存上。请重新登录原账号，保存后再更新。`} />
        : state.status === 'failed' && <FailureLine message={state.message} />}
      {children}
    </SettingsSubdialog>
  )
}

/** 正要退出去装新版的那一会儿，盖住整个窗口。 */
export function UpdatingScreen({ version }: { version: string }) {
  const overlayRoot = useContext(OverlayRootContext)
  if (!overlayRoot) return null
  return createPortal(<div className="settings-updating" role="status"><img src={symbolDark} height={104} alt="" /><b>正在更新到 {version}</b><i /></div>, overlayRoot)
}

interface RemoveCliHooksDialogProps {
  pending: boolean
  result?: SettingsActionResult
  onConfirm(): void
  onClose(): void
}

export function RemoveCliHooksDialog({ pending, result, onConfirm, onClose }: RemoveCliHooksDialogProps) {
  const accept = useDeliberateClick()
  const done = result?.ok
  return (
    <SettingsSubdialog
      label="移除星芒写入的设置"
      width={460}
      top={240}
      className="small"
      onClose={pending ? undefined : onClose}
      footer={done ? <Button variant="primary" onClick={onClose}>知道了</Button> : <>
        <Button data-autofocus disabled={pending} onClick={onClose}>取消</Button>
        <Button variant="danger" disabled={pending} onClick={(event) => accept(event, onConfirm)}>{pending ? '正在移除' : result ? '重试' : '确认移除'}</Button>
      </>}
    >
      <div role="status">
        {done ? (
          <>
            <h2>已移除星芒写入的设置</h2>
            <p className="settings-uninstall-note">请先完全退出星芒，然后打开访达，在「应用程序」中把星芒拖到废纸篓。</p>
            <p className="settings-uninstall-note">如果重新打开星芒或重新配置命令行工具，卸载前可能需要再次移除这些设置。</p>
          </>
        ) : (
          <>
            <h2>{pending ? '正在移除设置' : '移除星芒写入的设置？'}</h2>
            <p className="settings-uninstall-note">只移除星芒写入的命令行提醒和状态行。API Key、线路、已安装的工具和您的其他配置都会保留。</p>
            <p className="settings-uninstall-note">您改过的命令也会保留。卸载前请自行检查这些命令是否仍引用星芒。</p>
          </>
        )}
      </div>
      {result && !result.ok && <FailureLine message={`移除未完成，请先保留星芒。${result.message}`} />}
    </SettingsSubdialog>
  )
}

export interface UninstallChoice {
  removeData: boolean
  removeTools: boolean
}

interface UninstallDialogProps {
  dataSizeLabel?: string
  toolsSizeLabel?: string
  onUninstall(choice: UninstallChoice): Promise<SettingsActionResult>
  onClose(): void
}

/** 两样都默认不勾：不勾就什么都不删，重新装回来还在。 */
export function UninstallDialog({ dataSizeLabel, toolsSizeLabel, onUninstall, onClose }: UninstallDialogProps) {
  const [removeData, setRemoveData] = useState(false)
  const [removeTools, setRemoveTools] = useState(false)
  const [failure, setFailure] = useState<string>()
  const { pending, run } = useSettingsAction()

  async function uninstall() {
    setFailure(undefined)
    const result = await run(() => onUninstall({ removeData, removeTools }))
    if (result && !result.ok) setFailure(result.message)
  }

  return (
    <SettingsSubdialog label="卸载" width={440} top={210} className="small" onClose={onClose} footer={<><Button onClick={onClose}>取消</Button><Button variant="danger" disabled={pending} onClick={() => void uninstall()}>卸载</Button></>}>
      <h2>卸载星芒 AI</h2>
      <div className="settings-card settings-transfer-card">
        <CheckRow icon="messages-square" label="删除对话、作品与设置" trailing={dataSizeLabel ?? ''} checked={removeData} onChange={setRemoveData} />
        <CheckRow icon="bot" label="卸载由星芒安装的 AI 工具" trailing={toolsSizeLabel ?? ''} checked={removeTools} onChange={setRemoveTools} />
      </div>
      <p className="settings-uninstall-note">{removeData ? <b>删除后无法恢复。</b> : '数据会保留在本机，重新安装后可继续使用。'}账号与余额不受影响。</p>
      <FailureLine message={failure} />
    </SettingsSubdialog>
  )
}
