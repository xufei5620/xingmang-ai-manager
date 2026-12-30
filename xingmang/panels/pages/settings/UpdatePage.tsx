import { useState } from 'react'
import symbolDark from '../../assets/brand/symbol-dark.svg'
import symbolStandard from '../../assets/brand/symbol-standard.svg'
import { Button, Switch } from '../../ui/controls'
import { SettingsCard, SettingsHeading, SettingsPage, SettingsRow } from './SettingsLayout'
import { ProgressBar } from './SettingsParts'
import { ReleaseNotesDialog, RemoveCliHooksDialog, RestartDialog, UninstallDialog, type ReleaseNote, type UninstallChoice } from './UpdateDialogs'
import { useSettingsAction, type SettingsActionResult } from './use-settings-action'

export type UpdateState =
  | { status: 'idle' }
  | { status: 'current' }
  | { status: 'checking' }
  | { status: 'check-failed'; message: string }
  | { status: 'available'; version: string }
  | { status: 'downloading'; version: string; percent: number; progressLabel: string }
  | { status: 'ready'; version: string }
  | { status: 'outdated'; version: string; blockedMessage?: string }
  | { status: 'failed'; version: string; message: string; failedStep?: 'install'; manualInstallOnly?: boolean; canOpenDownloadPage?: boolean }

export interface UpdateHandlers {
  onCheck(): void
  onDownload(): void
  onOpenDownloadPage?(): void
  onSupport?(): void
  /** 不给就不能中途取消，按钮显示“正在下载”。 */
  onCancelDownload?(): void
  onRestart(): void
  /** 不给就由主进程自己问要不要等，这里不再问。 */
  onRestartAfterTasks?(): void
}

interface UpdatePageProps extends UpdateHandlers {
  state: UpdateState
  currentVersion: string
  pausedAfterRollback?: boolean
  rollbackRecordUnreadable?: boolean
  isMac?: boolean
  dark: boolean
  releases: ReadonlyArray<ReleaseNote>
  checkUpdatesOnStart: boolean
  downloadAutomatically: boolean
  runningTaskCount: number
  /** 装之前要说的一句，下载好了、能点“重启更新”时才显示。 */
  installNote?: string | null
  /** 各系统卸载时能选什么不一样，不给就不显示卸载。 */
  uninstall?: { dataSizeLabel?: string; toolsSizeLabel?: string; onUninstall(choice: UninstallChoice): Promise<SettingsActionResult> }
  /** Mac 客户自己卸载应用前，只撤下星芒给命令行加的提醒和状态行。 */
  onRemoveCliHooks?(): Promise<SettingsActionResult>
  onPreferencesChange(change: { checkUpdatesOnStart: boolean } | { downloadAutomatically: boolean }): void
}

interface UpdateSummary {
  title: string
  detail: string
  failed?: boolean
}

export function describeUpdate(state: UpdateState, currentVersion: string, pausedAfterRollback = false): UpdateSummary {
  const current = pausedAfterRollback ? `当前版本 v${currentVersion}` : `当前版本 ${currentVersion}`
  switch (state.status) {
    case 'idle': return { title: pausedAfterRollback ? '已暂停自动更新' : '待检查更新', detail: current }
    case 'current': return { title: pausedAfterRollback ? '已暂停自动更新' : '已是最新版本', detail: current }
    case 'checking': return { title: '正在检查更新', detail: current }
    case 'check-failed': return { title: '检查更新失败', detail: state.message, failed: true }
    case 'available': return { title: pausedAfterRollback ? `有新版本 v${state.version}` : `${state.version} 可更新`, detail: current }
    case 'downloading': return { title: `正在下载 ${state.version}`, detail: state.progressLabel }
    case 'ready': return pausedAfterRollback
      ? { title: '更新已下载', detail: `待安装版本 v${state.version}` }
      : { title: `${state.version} 已下载`, detail: '历史对话会保留。请先等任务完成再更新。' }
    case 'outdated': return { title: `${state.version} 暂不能安装`, detail: state.blockedMessage ?? '此版本低于最低版本要求，请重新检查更新。', failed: true }
    case 'failed': return { title: state.failedStep === 'install' ? '安装失败' : '下载失败', detail: state.message, failed: true }
  }
}

function UpdateAction({ state, onRestart, ...handlers }: { state: UpdateState } & UpdateHandlers) {
  switch (state.status) {
    case 'idle':
    case 'current':
    case 'check-failed': return <Button onClick={handlers.onCheck}>检查更新</Button>
    case 'checking': return <Button disabled>正在检查</Button>
    case 'available': return <Button variant="primary" onClick={handlers.onDownload}>下载更新</Button>
    case 'downloading': return handlers.onCancelDownload ? <Button onClick={handlers.onCancelDownload}>取消</Button> : <Button disabled>正在下载</Button>
    case 'ready': return <Button variant="primary" onClick={onRestart}>重启更新</Button>
    case 'outdated': return state.blockedMessage ? null : <Button variant="primary" onClick={handlers.onCheck}>检查更新</Button>
    case 'failed':
      if (state.manualInstallOnly) {
        const openPage = state.canOpenDownloadPage && handlers.onOpenDownloadPage
        if (!openPage && !handlers.onSupport) return null
        return (
          <span className="settings-update-manual">
            {handlers.onSupport && <Button onClick={handlers.onSupport}>联系客服</Button>}
            {openPage && <Button variant="primary" onClick={openPage}>打开下载页</Button>}
          </span>
        )
      }
      return state.failedStep === 'install'
        ? <Button variant="primary" onClick={onRestart}>重新安装</Button>
        : <Button variant="primary" onClick={handlers.onDownload}>重新下载</Button>
  }
}

function RemoveCliHooks({ onRemove, onClose }: { onRemove(): Promise<SettingsActionResult>; onClose(): void }) {
  const { pending, run } = useSettingsAction()
  const [result, setResult] = useState<SettingsActionResult>()

  async function confirm() {
    setResult(undefined)
    const reply = await run(onRemove)
    if (reply) setResult(reply)
  }

  return <RemoveCliHooksDialog pending={pending} result={result} onConfirm={() => void confirm()} onClose={onClose} />
}

export function UpdatePage(props: UpdatePageProps) {
  const [dialog, setDialog] = useState<'notes' | 'restart' | 'uninstall' | 'remove-cli-hooks'>()
  const { state, uninstall, onRemoveCliHooks, pausedAfterRollback } = props
  const summary = describeUpdate(state, props.currentVersion, pausedAfterRollback)
  const closeDialog = () => setDialog(undefined)
  return (
    <SettingsPage section="updates">
      <SettingsCard className="settings-update">
        <div className="settings-update-summary">
          <img src={props.dark ? symbolDark : symbolStandard} height={62} alt="" />
          <div role="status"><b>{summary.title}</b><small className={summary.failed ? 'failed' : undefined}>{summary.detail}</small></div>
          <Button variant="quiet" onClick={() => setDialog('notes')}>更新内容</Button>
          <UpdateAction
            state={state}
            onCheck={props.onCheck}
            onDownload={props.onDownload}
            onCancelDownload={props.onCancelDownload}
            onOpenDownloadPage={props.onOpenDownloadPage}
            onSupport={props.onSupport}
            onRestart={() => props.onRestartAfterTasks && props.runningTaskCount > 0 ? setDialog('restart') : props.onRestart()}
          />
        </div>
        {pausedAfterRollback && <p className="settings-update-note">{props.rollbackRecordUnreadable ? '无法确认上次运行的版本' : '您已装回旧版'}，自动更新已暂停。您仍可手动更新。</p>}
        {state.status === 'ready' && props.installNote && <p className="settings-update-note">{props.installNote}</p>}
        {props.isMac && state.status === 'failed' && state.canOpenDownloadPage && (
          <p className="settings-update-note">首次打开新版时，Mac 可能会请求访问钥匙串。如果拒绝，可能需要重新登录。</p>
        )}
        {state.status === 'downloading' && <ProgressBar percent={state.percent} label="下载进度" />}
      </SettingsCard>
      {!pausedAfterRollback && (
        <>
          <SettingsHeading>更新</SettingsHeading>
          <SettingsCard>
            <SettingsRow title="启动时检查新版本" description="关闭后仍可手动检查，运行期间的定时检查不受影响。">
              <Switch label="启动时检查新版本" checked={props.checkUpdatesOnStart} onChange={(checkUpdatesOnStart) => props.onPreferencesChange({ checkUpdatesOnStart })} />
            </SettingsRow>
            <SettingsRow title="自动下载更新" description="开启后，自动检查发现新版本时会下载，并可能在启动、空闲或退出时自动安装。">
              <Switch label="自动下载更新" checked={props.downloadAutomatically} onChange={(downloadAutomatically) => props.onPreferencesChange({ downloadAutomatically })} />
            </SettingsRow>
          </SettingsCard>
        </>
      )}
      {(onRemoveCliHooks || uninstall) && (
        <>
          <SettingsHeading>其他</SettingsHeading>
          <SettingsCard>
            {onRemoveCliHooks ? (
              <SettingsRow className="wraps" title="卸载星芒前" description="移除星芒添加的命令行提醒和状态行，保留 API Key、线路、工具和您的其他配置。">
                <Button onClick={() => setDialog('remove-cli-hooks')}>移除星芒写入的设置</Button>
              </SettingsRow>
            ) : (
              <SettingsRow title="卸载星芒 AI"><Button variant="danger" aria-label="卸载星芒 AI" onClick={() => setDialog('uninstall')}>卸载</Button></SettingsRow>
            )}
          </SettingsCard>
        </>
      )}
      {dialog === 'notes' && <ReleaseNotesDialog releases={props.releases} currentVersion={props.currentVersion} onClose={closeDialog} />}
      {dialog === 'restart' && (
        <RestartDialog
          runningTaskCount={props.runningTaskCount}
          onLater={() => {
            closeDialog()
            props.onRestartAfterTasks?.()
          }}
          onRestart={() => {
            closeDialog()
            props.onRestart()
          }}
          onClose={closeDialog}
        />
      )}
      {dialog === 'remove-cli-hooks' && onRemoveCliHooks && <RemoveCliHooks onRemove={onRemoveCliHooks} onClose={closeDialog} />}
      {dialog === 'uninstall' && uninstall && <UninstallDialog {...uninstall} onClose={closeDialog} />}
    </SettingsPage>
  )
}
