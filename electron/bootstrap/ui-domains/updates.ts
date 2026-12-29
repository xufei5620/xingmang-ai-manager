import { macKeychainUpdateHint } from '../../mac-keychain-update-copy'
import type { UpdaterService, UpdateSnapshot } from '../../updater'
import type { UiResult } from '../../ui-bridge/core/common'
import type { UiReleaseNote, UiUpdateChangedEvent, UiUpdateErrorCode, UiUpdateSnapshot, UiUpdateState, UpdatesDomainService } from '../../ui-bridge/core/updates-contract'
import { isUpdateBelowRequiredVersion } from '../../versions'
import type { UiDomainEnvironment, UiDomainRuntime } from './types'

const maximumNotes = 40

function readState(snapshot: UpdateSnapshot): UiUpdateState {
  const version = snapshot.availableVersion
  const message = snapshot.error?.message
  const code = snapshot.error?.code
  const manual = code === 'UPDATE_HANDOFF_BLOCKED' || code === 'UPDATE_SIGNATURE_REJECTED' || code === 'UPDATE_SIGNATURE_UNCONFIGURED'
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
    state: readState(snapshot),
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
  const { hostOptions, runtimeLog } = environment
  const updater: UpdaterService = hostOptions.updaterService
  const listeners = new Set<(event: UiUpdateChangedEvent) => void>()
  let disposed = false
  let last = buildUiUpdateSnapshot(updater.getState())

  // 经典界面由 registerIpcHandlers 接这一句（记日志、使用统计、托盘），1.0 没有它，在这里接。
  const unsubscribe = updater.subscribe((snapshot) => {
    hostOptions.broadcastUpdate(snapshot)
    const next = buildUiUpdateSnapshot(snapshot)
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
    .then(() => (disposed ? undefined : updater.startup()))
    .catch(reportFailure('ui.startup.failed'))

  function start(event: string, operation: () => Promise<unknown>): UiResult<{ readonly started: true }, UiUpdateErrorCode> {
    void operation().catch(reportFailure(event))
    return { ok: true, data: { started: true } }
  }

  function refuse(customerMessage: string): UiResult<never, UiUpdateErrorCode> {
    return { ok: false, error: { code: 'NOT_READY', customerMessage, retryable: true } }
  }

  /** 下载失败、取消以后，更新器要重新查到这一版才肯再下。 */
  async function redownload(previous: UpdateSnapshot): Promise<void> {
    const checked = await updater.check({ manual: true })
    if (disposed || checked.phase !== 'available' || isUpdateBelowRequiredVersion(checked)) return
    // 点的是上一版的重试。退回后如果重查换了版本，留在更新页等客户重新确认。
    if (checked.needsDownloadConfirmation) return
    if ((previous.pausedAfterRollback || checked.pausedAfterRollback) && checked.availableVersion !== previous.availableVersion) return
    await updater.download({ ignoreDiskSpace: false })
  }

  /** 有没做完的活要先问客户；问着的时候又点，不再问第二遍。 */
  let asking = false

  async function install(): Promise<void> {
    if (asking) return
    const { availableVersion } = updater.getState()
    asking = true
    try {
      if (hostOptions.confirmUpdateInstall && !await hostOptions.confirmUpdateInstall()) return
    } finally {
      asking = false
    }
    // 答完时那一版可能已经撤回、换成了别的，客户答应的不是它。
    const current = updater.getState()
    if (disposed || current.phase !== 'downloaded' || current.availableVersion !== availableVersion) return
    updater.install()
  }

  return {
    service: {
      getState: async () => ({ ok: true, data: buildUiUpdateSnapshot(updater.getState()) }),
      check: async () => start('ui.check.failed', () => updater.check({ manual: true })),
      download: async () => {
        const snapshot = updater.getState()
        const { phase, availableVersion } = snapshot
        if (phase === 'downloading') return { ok: true, data: { started: true } }
        if (!availableVersion) return refuse('暂无可下载的更新')
        if (phase === 'downloaded') return refuse('更新已下载完成')
        if (phase !== 'available') return start('ui.download.failed', () => redownload(snapshot))
        // 空间不够时客户看过提示又点了一次，就照他的意思下。
        const ignoreDiskSpace = Boolean(snapshot.diskShortfall)
        return start('ui.download.failed', () => updater.download({ ignoreDiskSpace }))
      },
      install: async () => (updater.getState().phase === 'downloaded'
        ? start('ui.install.failed', install)
        : refuse('更新尚未下载完成')),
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
