import { useContext, useLayoutEffect, useState, useSyncExternalStore, type ReactNode } from 'react'
import type { UiUpdateSnapshot, UiUpdateState } from '../../core/updates-contract'
import { RequiredUpdateDialog, RestartNoteDialog, type RequiredUpdateState } from '../pages/settings/UpdateDialogs'
import { useSettingsAction } from '../pages/settings/use-settings-action'
import { EditingBeforeUpdate } from '../pages/shared/unsaved-text'
import { OverlayRootContext } from '../ui/Popover'
import type { UiDomainApis } from './bridge'
import { useLatestRequest } from './latest-request'
import type { AppUpdate } from './updates/use-app-update'

interface RequiredUpdateProps {
  children: ReactNode
  offer: Offer | null
  appUpdate: AppUpdate
  updates: UiDomainApis['updates']
  dark: boolean
  guard(leave: () => void): void
  saveBoards(): Promise<number>
  renewSession?(onBack: () => void): ReactNode
  onSupport(): void
}

type Offer = Extract<UiUpdateState, { status: RequiredUpdateState['status'] }>

/** 跟经典界面一样只拦升级。主进程已排除开发态、不支持的系统和低于最低版本的包，
 * 但退回旧版也可能是 available 或 ready。只比开头三段，跟更新器的版本口径一致。 */
export function readRequiredUpdate(snapshot: UiUpdateSnapshot | null, online: boolean): Offer | null {
  if (!online || !snapshot?.required || snapshot.pausedAfterRollback) return null
  const { state, currentVersion } = snapshot
  if (state.status !== 'available' && state.status !== 'downloading' && state.status !== 'ready' && state.status !== 'failed') return null
  if (state.status === 'failed' && state.manualInstallOnly && !state.canOpenDownloadPage) return null
  const version = /^v?(\d+\.\d+\.\d+)/
  const current = version.exec(currentVersion.trim())?.[1]
  const next = version.exec(state.version.trim())?.[1]
  return next && current && next.localeCompare(current, 'en', { numeric: true }) > 0 ? state : null
}

function watchNetwork(change: () => void): () => void {
  window.addEventListener('online', change)
  window.addEventListener('offline', change)
  return () => {
    window.removeEventListener('online', change)
    window.removeEventListener('offline', change)
  }
}

/** Dialog 已经挡住主页面。搜索、设置等先打开的弹窗和它在同一层，Shift+Tab 仍能进去。
 * 只挡前面的，留出后面才问的重启和草稿确认。 */
function useBlockEarlierDialogs() {
  const root = useContext(OverlayRootContext)
  useLayoutEffect(() => {
    const layer = root?.querySelector('.settings-required')?.closest('.xm-dialog-layer')
    if (!layer) return
    const blocked: Element[] = []
    for (let other = layer.previousElementSibling; other; other = other.previousElementSibling) {
      if (!other.matches('.xm-dialog-layer, .xm-popover') || other.hasAttribute('inert')) continue
      other.setAttribute('inert', '')
      blocked.push(other)
    }
    return () => {
      for (const other of blocked) other.removeAttribute('inert')
    }
  }, [root])
}

export function useRequiredUpdate(snapshot: UiUpdateSnapshot | null): Offer | null {
  const online = useSyncExternalStore(watchNetwork, () => navigator.onLine, () => true)
  return readRequiredUpdate(snapshot, online)
}

export function RequiredUpdate(props: RequiredUpdateProps) {
  const { snapshot } = props.appUpdate
  const { offer } = props
  if (!offer || !snapshot) return props.children
  // 换包时保留原来的弹窗层级，不能重新挂载盖住客户正在回答的「有没保存的内容」。
  return <UpdatePrompt {...props} offer={offer} snapshot={snapshot} />
}

function UpdatePrompt({ appUpdate, updates, dark, guard, saveBoards, renewSession, onSupport, offer, snapshot, children }: RequiredUpdateProps & { offer: Offer; snapshot: UiUpdateSnapshot }) {
  useBlockEarlierDialogs()
  const { pending, run } = useSettingsAction()
  const [failure, setFailure] = useState<{ snapshot: UiUpdateSnapshot; state: RequiredUpdateState }>()
  const [asking, setAsking] = useState<UiUpdateSnapshot>()
  const [renewal, setRenewal] = useState<{ snapshot: UiUpdateSnapshot; count: number; open: boolean }>()
  const lifetime = useLatestRequest()
  // 续得上也不能沿用之前的重启确认。用新会话再核一次草稿、画布和要安装的版本。
  const login = renewSession && renewal?.snapshot === snapshot ? renewal : undefined
  if (renewal && !login) setRenewal(undefined)

  async function start(step: 'download' | 'install' | 'open-page', current = lifetime.capture()) {
    // “开始了”不等于已重启。系统询问里选择等待后没有新事件，按钮要能再点。
    const active = () => current() && appUpdate.isCurrent() && navigator.onLine
    if (!active()) return
    let failedStep: 'save' | 'install' | undefined
    const result = await run(async () => {
      if (step === 'install') {
        // 存盘时也要挡住连点。中途可能换了包，或者断网后又打开了同一版的更新提示。
        failedStep = 'save'
        const count = await saveBoards()
        if (!active()) return { ok: true }
        if (count > 0 && renewSession) {
          setRenewal({ snapshot, count, open: false })
          return { ok: true }
        }
        if (count > 0) return { ok: false, message: `有 ${count} 个画布还没存上，已暂停更新。请检查硬盘空间和素材文件夹后重试。` }
        failedStep = 'install'
      }
      const reply = step === 'open-page' ? await updates.openDownloadPage()
        : step === 'install' ? await updates.install({ version: offer.version }) : await updates.download()
      return reply.ok ? { ok: true } : { ok: false, message: reply.error.customerMessage }
    })
    if (!result || !active()) return
    setFailure(result.ok ? undefined : {
      snapshot,
      state: { status: 'failed', message: result.message, failedStep },
    })
  }

  function restart() {
    setAsking(undefined)
    const current = lifetime.capture()
    // 先问设置和页面上没存的字。还在跑的任务由主进程在安装前统一问，不能另走 restartApp。
    guard(() => void start('install', current))
  }

  // 打开网页失败时只换提示，按钮仍按主进程最后确认的状态走，不能变成重新下载。
  const manual = offer.status === 'failed' && offer.manualInstallOnly && offer.canOpenDownloadPage
  return (
    <RequiredUpdateDialog
      version={offer.version}
      state={failure?.snapshot === snapshot ? failure.state : offer}
      dark={dark}
      pending={pending || !appUpdate.isCurrent()}
      needsSystemInstaller={snapshot.needsSystemInstaller}
      onDownload={() => void start('download')}
      onOpenDownloadPage={manual ? () => void start('open-page') : undefined}
      onRestart={() => snapshot.installNote ? setAsking(snapshot) : restart()}
      renewal={login && { count: login.count, onLogin: () => setRenewal({ ...login, open: true }) }}
      onSupport={onSupport}
    >
      {login?.open && renewSession?.(() => setRenewal({ ...login, open: false }))}
      {asking === snapshot && snapshot.installNote && (
        <RestartNoteDialog version={offer.version} note={snapshot.installNote} onRestart={restart} onClose={() => setAsking(undefined)} />
      )}
      {/* 先开的确认框和断网后恢复的确认框也必须在更新层里面，不能靠挂载顺序。 */}
      <EditingBeforeUpdate value>{children}</EditingBeforeUpdate>
    </RequiredUpdateDialog>
  )
}
