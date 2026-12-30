import { appReleaseDownloadUrlFor } from '../../app-download-page'
import { activeProviderIds, cliCatalog } from '../../catalog'
import { cliHookEventsDirectory } from '../../cli-hooks'
import { removeManagedCliHooks } from '../../config-files'
import { macKeychainUpdateHint } from '../../mac-keychain-update-copy'
import { resolveAllowedExternalUrl } from '../../security'
import { installAfterConfirmation, isOutdatedUpdate, updateHandoffBlockedCode, updateSignatureRejectedCode, type UpdaterService, type UpdateSnapshot } from '../../updater'
import type { UiResult } from '../../ui-bridge/core/common'
import type { UiReleaseNote, UiUpdateChangedEvent, UiUpdateErrorCode, UiUpdateSnapshot, UiUpdateState, UpdatesDomainService } from '../../ui-bridge/core/updates-contract'
import type { UiDomainEnvironment, UiDomainRuntime } from './types'

const maximumNotes = 40

function outdatedState(snapshot: UpdateSnapshot): Extract<UiUpdateState, { status: 'outdated' }> | null {
  if (!isOutdatedUpdate(snapshot)) return null
  const version = snapshot.availableVersion ?? ''
  if (snapshot.phase !== 'downloaded' || !snapshot.installHandoffLocked) return { status: 'outdated', version }
  // 安装准备失败后，Mac 仍可能持有旧包。正常交接还在进行时不要催客户退出。
  const blockedMessage = snapshot.failedStep === 'install' && snapshot.error
    ? '此版本低于最低版本要求。系统未能完成安装准备，请完全退出星芒后重新打开，再检查更新。'
    : '此版本低于最低版本要求。系统正在处理安装请求，请等待处理结束。'
  return { status: 'outdated', version, blockedMessage }
}

// 主进程可以提前发现签名线路不符，Squirrel.Mac 也可能在下载或安装时才拒绝签名。
function needsMacInstaller(snapshot: UpdateSnapshot, platform: NodeJS.Platform): boolean {
  if (platform !== 'darwin') return false
  if (snapshot.phase === 'error' && snapshot.failedStep === 'check' && snapshot.error?.code === 'UPDATE_MAC_CHANNEL_MISMATCH') return true
  return snapshot.error?.code === updateSignatureRejectedCode
    && ((snapshot.phase === 'downloaded' && snapshot.failedStep === 'install')
      || (snapshot.phase === 'error' && snapshot.failedStep === 'download'))
}

function manualInstallerMessage(snapshot: UpdateSnapshot, platform: NodeJS.Platform): string | null {
  if (needsMacInstaller(snapshot, platform)) return '请下载新的安装包，退出星芒后盖上去，登录和作品都在。'
  // Windows 只有安装交接被系统拦下时才给下载页。签名核对失败仍沿用原来的处理。
  if (platform === 'win32' && snapshot.phase === 'downloaded' && snapshot.failedStep === 'install'
    && snapshot.error?.code === updateHandoffBlockedCode) {
    return snapshot.error.message || '本机的安全设置不允许自动安装，请打开下载页手动安装。'
  }
  return null
}

function readState(snapshot: UpdateSnapshot, platform: NodeJS.Platform): UiUpdateState {
  const outdated = outdatedState(snapshot)
  if (outdated) return snapshot.checkingMinimumVersion && !outdated.blockedMessage ? { status: 'checking' } : outdated
  const version = snapshot.availableVersion
  const message = snapshot.error?.message
  const code = snapshot.error?.code
  const installer = manualInstallerMessage(snapshot, platform)
  if (installer) {
    return { status: 'failed', version: version ?? '', failedStep: 'install', message: installer, manualInstallOnly: true, canOpenDownloadPage: true }
  }
  const manual = code === updateHandoffBlockedCode || code === updateSignatureRejectedCode || code === 'UPDATE_SIGNATURE_UNCONFIGURED'
    ? { manualInstallOnly: true } : {}
  switch (snapshot.phase) {
    case 'checking': return { status: 'checking' }
    case 'downloading': {
      const progress = snapshot.progress
      return {
        status: 'downloading',
        version: version ?? '',
        percent: Math.max(0, Math.min(100, Math.floor(progress?.percent ?? 0))),
        transferredBytes: progress?.transferred ?? 0,
        totalBytes: progress?.total ?? 0,
        bytesPerSecond: progress?.averageBytesPerSecond ?? null,
      }
    }
    case 'downloaded':
      return message && snapshot.failedStep === 'install'
        ? { status: 'failed', version: version ?? '', message, failedStep: 'install', ...manual }
        : { status: 'ready', version: version ?? '' }
    case 'available':
    case 'cancelled':
      if (!version) return { status: 'idle' }
      return snapshot.diskShortfall ? { status: 'failed', version, message: '磁盘空间不足，请清理后重新下载' } : { status: 'available', version }
    case 'error':
      return version && snapshot.failedStep !== 'check'
        ? { status: 'failed', version, message: message ?? '下载失败，请重试', ...manual }
        : { status: 'check-failed', message: message ?? '检查更新失败，请重试' }
    case 'disabled':
      return { status: 'check-failed', message: message ?? '当前安装方式不支持自动更新' }
    case 'idle': return { status: 'idle' }
    case 'not-available':
      return { status: 'current' }
  }
}

function readNotes(text: string | null): string[] {
  return (text ?? '').split('\n').map((line) => line.replace(/^\s*[-*•]\s*/, '').trim()).filter((line) => line && !line.startsWith('#')).slice(0, maximumNotes)
}

export function buildUiUpdateSnapshot(snapshot: UpdateSnapshot, platform: NodeJS.Platform = process.platform): UiUpdateSnapshot {
  const releases: UiReleaseNote[] = []
  const coming = readNotes(snapshot.releaseNotesText)
  if (snapshot.availableVersion && snapshot.availableVersion !== snapshot.currentVersion && coming.length > 0) {
    releases.push({ version: snapshot.availableVersion, changes: coming })
  }
  const installed = snapshot.installedRelease?.notes?.slice(0, maximumNotes) ?? []
  if (installed.length > 0) releases.push({ version: snapshot.currentVersion, changes: installed })
  return {
    state: readState(snapshot, platform),
    currentVersion: snapshot.currentVersion,
    releases,
    required: Boolean(snapshot.requiredVersion),
    pausedAfterRollback: snapshot.pausedAfterRollback === true,
    rollbackRecordUnreadable: snapshot.pausedAfterRollback === true && snapshot.rollbackRecordUnreadable === true,
    needsSystemInstaller: snapshot.installMethod === 'system-installer',
    installNote: platform === 'darwin' ? macKeychainUpdateHint : null,
  }
}

function sameUpdate(left: UiUpdateSnapshot, right: UiUpdateSnapshot): boolean {
  return JSON.stringify(left) === JSON.stringify(right)
}

export function createUpdatesRuntime(environment: UiDomainEnvironment): UiDomainRuntime<UpdatesDomainService> {
  const { hostOptions, runtimeLog, platform, systemService } = environment
  const updater: UpdaterService = hostOptions.updaterService
  const listeners = new Set<(event: UiUpdateChangedEvent) => void>()
  let disposed = false
  const roots = hostOptions.providerRoots
  const serialize = systemService?.serializeToolConfigWrite
  const canRemoveCliHooks = platform === 'darwin' && Boolean(roots && serialize)

  function forPage(snapshot: UpdateSnapshot): UiUpdateSnapshot {
    return { ...buildUiUpdateSnapshot(snapshot, platform), canRemoveCliHooks }
  }

  let last = forPage(updater.getState())

  // 经典界面由 registerIpcHandlers 接这一句（记日志、使用统计、托盘），1.0 没有它，在这里接。
  const unsubscribe = updater.subscribe((snapshot) => {
    hostOptions.broadcastUpdate(snapshot)
    const next = forPage(snapshot)
    if (sameUpdate(last, next)) return
    last = next
    for (const listener of listeners) listener({ type: 'update-changed', snapshot: next })
  })

  function reportFailure(event: string) {
    return (error: unknown) => runtimeLog.exception('updater', event, error)
  }

  // 经典界面打开后由界面叫这一次（update:startup）；1.0 由主进程自己来，等开机那阵静下来。
  void environment.accountSessionReady
    .then(() => hostOptions.startupQuiet?.whenOver())
    .then(() => {
      if (disposed) return
      // 安静期内客户可能改过选项。只跳过普通的启动检查，已知的最低版本要求仍要处理。
      if (!updater.getState().requiredVersion && systemService.readStoredConfig().checkUpdatesOnStartup === false) return
      return updater.startup()
    })
    .catch(reportFailure('ui.startup.failed'))

  function start(event: string, operation: () => Promise<unknown>): UiResult<{ readonly started: true }, UiUpdateErrorCode> {
    void operation().catch(reportFailure(event))
    return { ok: true, data: { started: true } }
  }

  function refuse(customerMessage: string, retryable = true): UiResult<never, UiUpdateErrorCode> {
    return { ok: false, error: { code: 'NOT_READY', customerMessage, retryable } }
  }

  // 客户还要自己退出并把应用拖走。不要启动卸载程序，也不登记「重装时恢复」，
  // 否则下次读配置就可能把刚收回的提醒写回去。
  let removal: ReturnType<UpdatesDomainService['removeCliHooks']> | undefined
  async function removeCliHooks(): ReturnType<UpdatesDomainService['removeCliHooks']> {
    if (!canRemoveCliHooks || !roots || !serialize || disposed) return refuse('当前无法移除命令行提醒和状态行。', false)
    return serialize(async () => {
      if (disposed) return refuse('星芒正在退出，请重新打开后再试。')
      const queue = systemService.inspectInstallationQueue()
      if (queue.activeKeys.length || queue.pendingKeys.length) return refuse('有工具正在安装、卸载或打开，请等操作完成后重试。')
      const macEventsDirectory = cliHookEventsDirectory(environment.userDataDirectory)
      const failed: string[] = []
      for (const provider of activeProviderIds) {
        try {
          removeManagedCliHooks(provider, roots, { macEventsDirectory })
        } catch {
          // 解析错误可能带出配置内容。只告诉客户需要检查的工具名。
          failed.push(cliCatalog[provider].name)
        }
      }
      if (failed.length) {
        const customerMessage = `${failed.join('、')} 的设置未能处理。请检查配置文件和读写权限后重试。`
        return { ok: false, error: { code: 'FAILED', customerMessage, retryable: true } }
      }
      return { ok: true, data: { removed: true } }
    })
  }

  /** 下载失败、取消以后，更新器要重新查到这一版才肯再下。 */
  async function redownload(previous: UpdateSnapshot): Promise<void> {
    const checked = await updater.check({ manual: true })
    if (disposed || checked.phase !== 'available' || isOutdatedUpdate(checked)) return
    // 点的是上一版的重试。退回后如果重查换了版本，留在更新页等客户重新确认。
    if (checked.needsDownloadConfirmation) return
    if ((previous.pausedAfterRollback || checked.pausedAfterRollback) && checked.availableVersion !== previous.availableVersion) return
    await updater.download({ ignoreDiskSpace: false })
  }

  /** 有没做完的活要先问客户；问着的时候又点，不再问第二遍。 */
  let asking = false

  async function install(version: string): Promise<void> {
    if (asking) return
    asking = true
    try {
      await installAfterConfirmation(updater, hostOptions.confirmUpdateInstall, () => disposed, (current) => {
        // 新状态可能在系统询问仍打开时就发过了，答应后还要解释这一次为什么没有安装。
        const snapshot = forPage(current)
        for (const listener of listeners) listener({ type: 'update-changed', snapshot, installChangedFrom: version })
      })
    } finally {
      asking = false
    }
  }

  return {
    service: {
      getState: async () => ({ ok: true, data: forPage(updater.getState()) }),
      openDownloadPage: async () => {
        const state = readState(updater.getState(), platform)
        if (disposed || state.status !== 'failed' || !state.canOpenDownloadPage) return refuse('更新状态已变化，请重新查看', false)
        const url = resolveAllowedExternalUrl(appReleaseDownloadUrlFor(hostOptions.packageSite), hostOptions.externalUrlAllowlist)
        if (!url) return refuse('此安装包的下载页暂不可用', false)
        try {
          await environment.externalShell.openExternal(url)
          return { ok: true, data: { opened: true } }
        } catch {
          return { ok: false, error: { code: 'FAILED', customerMessage: '下载页未能打开，请重试', retryable: true } }
        }
      },
      removeCliHooks() {
        removal ??= removeCliHooks().finally(() => { removal = undefined })
        return removal
      },
      check: async () => {
        const blocked = outdatedState(updater.getState())?.blockedMessage
        if (blocked) return refuse(blocked, false)
        return start('ui.check.failed', () => updater.check({ manual: true }))
      },
      download: async () => {
        const selected = updater.getState()
        const { phase, availableVersion } = selected
        if (phase === 'downloading') return { ok: true, data: { started: true } }
        const outdated = outdatedState(selected)
        if (outdated) return refuse(outdated.blockedMessage ?? '此版本低于最低版本要求，请重新检查更新。', !outdated.blockedMessage)
        const installer = manualInstallerMessage(selected, platform)
        if (installer) return refuse(installer, false)
        if (!availableVersion) return refuse('暂无可下载的更新')
        if (phase === 'downloaded') return refuse('更新已下载完成')
        if (phase !== 'available') return start('ui.download.failed', () => redownload(selected))
        // 空间不够时客户看过提示又点了一次，就照他的意思下。
        const ignoreDiskSpace = Boolean(selected.diskShortfall)
        return start('ui.download.failed', () => updater.download({ ignoreDiskSpace }))
      },
      install: async ({ version }) => {
        const selected = updater.getState()
        const outdated = outdatedState(selected)
        if (outdated) return refuse(outdated.blockedMessage ?? '已下载的版本过低，请重新检查更新。', !outdated.blockedMessage)
        const installer = manualInstallerMessage(selected, platform)
        if (installer) return refuse(installer, false)
        if (selected.availableVersion !== version) {
          return refuse(selected.availableVersion
            ? `更新已换成 ${selected.availableVersion}，请核对后重新点击安装`
            : '原来的更新已不能安装，请重新检查更新。')
        }
        if (selected.phase !== 'downloaded') return refuse('更新尚未下载完成')
        return start('ui.install.failed', () => install(version))
      },
      subscribe(listener) {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
    },
    dispose() {
      disposed = true
      unsubscribe()
      listeners.clear()
    },
  }
}
