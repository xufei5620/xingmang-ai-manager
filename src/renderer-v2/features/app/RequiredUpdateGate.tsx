import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { BookOpen, Download } from 'lucide-react'
import type { UpdateDownloadOptions, UpdateSnapshot } from '../../../../electron/ipc-contract'
import { macKeychainUpdateHint } from '../../../../electron/mac-keychain-update-copy'
import { userFacingErrorMessage } from '../../business-common'
import { updateDiskShortfallText } from '../../registry/business'
import { updateDiskCleanupStepsFor } from '../../registry/update-disk-cleanup'
import { Button, Progress } from '../../ui'
import { requiredUpdateFollowUp, requiredUpdateGate, type RequiredUpdateAction } from './required-update'

/** postponed：还有工具在装或任务没做完，客户在主进程问的那一句里点了「继续安装」「等待完成」，这次没装（已知31、D10）。 */
export interface RequiredUpdateInstallOutcome {
  postponed?: true
}

export interface RequiredUpdateActions {
  check: () => Promise<unknown>
  download: (options?: UpdateDownloadOptions) => Promise<unknown>
  /** 装之前主进程要先看有没有工具在装（askIfInstalling），有就先问退出时那一句，不能直接重启把它打断。 */
  install: () => Promise<RequiredUpdateInstallOutcome | void> | void
  openDownloadPage: () => void
  contactSupport: () => void
}

/**
 * 状态文件定了最低版本、本机又低于它时盖在整个界面上的那层提示。
 *
 * 它故意关不掉：没有右上角的叉，Esc 和点空白处都不起作用，底下的界面被 showModal
 * 设成不可操作。能做的只有更新和找客服；自动更新走不通时再多一个「打开下载页」。
 * 「联系客服」打开的帮助框是后开的模态框，会叠在这层上面。
 *
 * 磁盘不够时更新器不下载、也不报错，这层就换成版本更新卡那段「只剩多少、要多少、怎么清理」，
 * 主按钮改成「空间够了，再试一次」；版本更新卡给了「仍要下载」，这里也给，说法相同。
 */
export function RequiredUpdateGate({ update, windows, linux = false, mac = false, actions }: {
  update: UpdateSnapshot | null
  windows: boolean
  /** Linux 的清理步骤另有一份（没有「设置 → 存储」，只说文件管理器和回收站）。缺省 = 旧行为。 */
  linux?: boolean
  /** Mac 装好重开时会弹钥匙串密码框，先说一句怎么点（mac-keychain-update-copy.ts）。缺省 = 旧行为。 */
  mac?: boolean
  actions: RequiredUpdateActions
}) {
  const [requested, setRequested] = useState(false)
  const [installing, setInstalling] = useState(false)
  const [cleanupOpen, setCleanupOpen] = useState(false)
  // 「重试」在量盘：按钮转圈，量完还不够就多说一句，免得他以为没点上。
  const [measuring, setMeasuring] = useState(false)
  const [stillShort, setStillShort] = useState(false)
  const followed = useRef('')
  const gate = requiredUpdateGate(update, installing)

  // 用户点过「立即更新」后，找到了就接着下载、下载好就接着装，不用再点第二下。
  const followUp = requested ? requiredUpdateFollowUp(update) : null
  const followKey = followUp ? `${followUp}:${update?.availableVersion ?? ''}` : ''
  useEffect(() => {
    if (!followUp || followed.current === followKey) return
    followed.current = followKey
    void run(followUp)
  })

  // 这层提示收起了，先前那一下「立即更新」就作废：之后再盖回来，等他自己再点，不替他接着装（RC-01）。
  const shown = gate !== null
  useEffect(() => {
    if (shown) return
    setRequested(false)
    followed.current = ''
  }, [shown])

  const short = Boolean(gate?.diskShortfall)
  useEffect(() => {
    if (!short) setStillShort(false)
  }, [short])

  useEffect(() => {
    // 安装没能启动时更新器会回到「已下载」并带上错误，这时让按钮重新可点。
    if (installing && update?.error) setInstalling(false)
  }, [installing, update?.error])

  async function run(action: RequiredUpdateAction, options?: UpdateDownloadOptions) {
    const retryingShortfall = action === 'download' && short
    try {
      if (action === 'check') await actions.check()
      else if (action === 'download') {
        if (retryingShortfall) setMeasuring(true)
        await actions.download(options)
        if (retryingShortfall && !options?.ignoreDiskSpace) setStillShort(true)
      } else {
        setInstalling(true)
        const outcome = await actions.install()
        // 客户选了先让工具装完：按钮回到「立即更新」，装完他自己再点。
        if (outcome && outcome.postponed) setInstalling(false)
      }
    } catch {
      // 失败会体现在更新快照里（阶段与错误），这层提示照着快照换成「重试」。
      if (action === 'install') setInstalling(false)
    } finally {
      if (retryingShortfall) setMeasuring(false)
    }
  }

  function start(action: RequiredUpdateAction, options?: UpdateDownloadOptions) {
    setRequested(true)
    // 这一下已经做了的事，别让「接着做」再做一遍。
    followed.current = action === 'check' ? '' : `${action}:${update?.availableVersion ?? ''}`
    void run(action, options)
  }

  if (!gate) return null
  // 门里进不了版本更新卡，也不等后台自己下：用「自动更新关着」那句，下一步由下面的按钮给。
  const shortfallText = gate.diskShortfall ? updateDiskShortfallText(update, false) : null
  const busy = !gate.action || measuring
  return <GateDialog>
    <header><Download size={20} aria-hidden="true" /><div><h2 id="required-update-title">当前版本需更新后才能继续使用</h2></div></header>
    <div className="xm-modal-content">
      <div className="xm-dialog-body">
        {gate.belowMinimum
          ? <p>为确保工具和账号正常使用，请更新至 {gate.minimumVersion} 或更高版本。</p>
          : update?.installMethod === 'system-installer'
          ? <p data-testid="required-update-system-installer">为确保工具和账号正常使用，请更新至 {gate.minimumVersion} 或更高版本。点击「立即更新」后，新版本下载完成时星芒将关闭并打开安装窗口，请按窗口中的提示操作并输入开机密码。安装完成后重新打开星芒即可，账号和设置均将保留。</p>
          : <p>为确保工具和账号正常使用，请更新至 {gate.minimumVersion} 或更高版本。点击「立即更新」后将自动下载并安装，期间软件会重启一次，账号和设置均将保留。</p>}
        {/* 账号不在管理员组时授权窗口要的是管理员密码，「点「是」」对他没用。 */}
        {windows && (update?.installNeedsAdminPassword
          ? <p data-testid="required-update-admin-password">需要管理员密码，请由管理员操作或联系客服。</p>
          : <p>安装时如弹出「是否允许更改」，请点击「是」。</p>)}
        {mac && <p data-testid="required-update-mac-keychain">{macKeychainUpdateHint}</p>}
        <p data-testid="required-update-versions">现在是 {gate.currentVersion}{gate.availableVersion ? `，将更新到 ${gate.availableVersion}` : ''}</p>
        {gate.percent !== null && <Progress value={gate.percent} label="下载进度" testId="required-update-progress" />}
        {gate.progressDetail && <p className="v2-update-progress-detail" data-testid="required-update-progress-detail">{gate.progressDetail}</p>}
        {shortfallText && <div role="alert" data-testid="required-update-disk">
          <p><strong>磁盘空间不足，新版本未开始下载。</strong>{shortfallText}</p>
          <p>请清理磁盘空间后点击「重新检查空间」。</p>
          {stillShort && !measuring && <p data-testid="required-update-disk-still">已重新检查，磁盘空间仍不足。</p>}
          {cleanupOpen && <p data-testid="required-update-disk-cleanup">{updateDiskCleanupStepsFor(linux ? 'linux' : 'win')}</p>}
          <Button size="sm" icon={BookOpen} testId="required-update-disk-help" onClick={() => setCleanupOpen((open) => !open)}>{cleanupOpen ? '收起' : '怎么清理'}</Button>
        </div>}
        {gate.failure && <div role="alert" data-testid="required-update-failure">
          <p><strong>{gate.failureTitle}。</strong>{userFacingErrorMessage(gate.failure)}</p>
          {!gate.manualReinstall && <p>如仍无法更新，请点击「打开下载页」下载适用于本机的安装包并安装。</p>}
        </div>}
      </div>
      <footer>
        <Button variant="ghost" testId="required-update-support" onClick={actions.contactSupport}>联系客服</Button>
        {gate.failure && <Button variant={gate.manualReinstall ? 'primary' : 'secondary'} testId="required-update-download-page" onClick={actions.openDownloadPage}>打开下载页</Button>}
        {/* 空间是估算的：他清出了一点、或者就想试一次，由他决定，和版本更新卡一样。 */}
        {gate.diskShortfall && <Button testId="required-update-download-anyway" disabled={busy} onClick={() => start('download', { ignoreDiskSpace: true })}>仍要下载</Button>}
        {!gate.manualReinstall && <Button variant="primary" testId="required-update-start" disabled={busy} loading={busy} onClick={() => { if (gate.action) start(gate.action) }}>{gate.label}</Button>}
      </footer>
    </div>
  </GateDialog>
}

function GateDialog({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => {
    const dialog = ref.current
    if (!dialog) return
    // Chromium lets a page veto only a couple of Esc close requests in a row; the third cancel event
    // is no longer cancelable and the <dialog> closes, leaving the outdated version usable until the
    // app restarts (0.2.24 KB-1). Cancelling the keydown itself keeps the close request from ever being
    // made. It listens on the document because a click on "立即更新" disables that button and focus can
    // leave the gate. Esc aimed at a dialog raised above the gate (the support dialog) is left to it:
    // by the time it bubbles here that dialog has either handled it or let a search field clear itself.
    const holdEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return
      const target = event.target
      if (target instanceof Element && !dialog.contains(target) && target.closest('dialog[open]')) return
      event.preventDefault()
    }
    // Should the browser still close it some other way, the gate goes straight back up.
    const reopen = () => { if (dialog.isConnected && !dialog.open) dialog.showModal() }
    document.addEventListener('keydown', holdEscape)
    dialog.addEventListener('close', reopen)
    if (!dialog.open) dialog.showModal()
    return () => {
      document.removeEventListener('keydown', holdEscape)
      dialog.removeEventListener('close', reopen)
      if (dialog.open) dialog.close()
    }
  }, [])
  return <dialog ref={ref} className="xm-modal xm-dialog xm-dialog-480" data-testid="required-update-gate" tabIndex={-1} aria-modal="true" aria-labelledby="required-update-title"
    onCancel={(event) => event.preventDefault()}>
    {children}
  </dialog>
}
