import type { ActiveProviderId } from '../catalog'
import { localPathPresentSync } from '../safe-local-data'

const retryMs = 5_000
const limitMs = 2 * 60_000

interface PendingUninstall {
  isCurrent(): boolean
  directory?: string
  reading: boolean
  deadline?: number
  retry?: ReturnType<typeof setTimeout>
  expiry?: ReturnType<typeof setTimeout>
}

/** 另一个窗口只能告诉我们“已打开”。等客户回来再查这一家，不走会补配置的“重新检测”。 */
export function createDelegatedUninstallChecks(
  installed: ((provider: ActiveProviderId) => Promise<boolean>) | undefined,
  removed: (provider: ActiveProviderId) => void,
  now: () => number,
  timedOut: (provider: ActiveProviderId) => void,
  foundAnother: (provider: ActiveProviderId, directory: string, isCurrent: () => boolean) => Promise<void>,
) {
  const pending = new Map<ActiveProviderId, PendingUninstall>()
  let focusCount = 0
  let generation = 0

  function stop(provider: ActiveProviderId) {
    const watch = pending.get(provider)
    if (!watch) return
    clearTimeout(watch.retry)
    clearTimeout(watch.expiry)
    pending.delete(provider)
  }

  function current(provider: ActiveProviderId, watch: PendingUninstall) {
    if (pending.get(provider) !== watch) return false
    const active = watch.isCurrent()
    if (active && (watch.deadline === undefined || now() < watch.deadline)) return true
    stop(provider)
    if (active) timedOut(provider)
    return false
  }

  async function check(provider: ActiveProviderId, watch: PendingUninstall) {
    if (!installed || !current(provider, watch) || watch.reading) return
    if (watch.deadline === undefined) {
      // 从第一次回来算；来回切窗口不能一直续期，读到一半过期也不要再发结果。
      watch.deadline = now() + limitMs
      watch.expiry = setTimeout(() => {
        if (pending.get(provider) !== watch) return
        stop(provider)
        if (watch.isCurrent()) timedOut(provider)
      }, limitMs)
    }
    clearTimeout(watch.retry)
    watch.reading = true
    let present: boolean | undefined
    try { present = await installed(provider) } catch { /* 读不出来不等于卸完了，稍后再看。 */ }
    if (!current(provider, watch)) return
    // A name search may miss the selected package or find a different copy.
    // Do not report removal while the selected directory is still present.
    const gone = !watch.directory || !localPathPresentSync(watch.directory)
    if (gone && present === false) {
      stop(provider)
      removed(provider)
    } else if (gone && watch.directory && present === true) {
      // Keep the check in flight until the second location has been identified.
      // A focus event during the scan must not queue another read or notice.
      try {
        await foundAnother(provider, watch.directory, () => current(provider, watch))
      } finally {
        if (pending.get(provider) === watch) stop(provider)
      }
    } else {
      watch.reading = false
      watch.retry = setTimeout(() => { void check(provider, watch) }, retryMs)
    }
  }

  return {
    stop,
    observedMissing(provider: ActiveProviderId) {
      const watch = pending.get(provider)
      if (!watch?.directory || !localPathPresentSync(watch.directory)) stop(provider)
    },
    stopAll() {
      generation += 1
      for (const provider of pending.keys()) stop(provider)
    },
    foreground() {
      focusCount += 1
      for (const [provider, watch] of pending) void check(provider, watch)
    },
    // 窗口可能刚打开就关了，主窗口收到焦点时，打开窗口的调用还没返回。
    beforeLaunch(provider: ActiveProviderId, isCurrent: () => boolean, directory?: string) {
      const before = focusCount
      const started = generation
      return () => {
        if (!installed || started !== generation || !isCurrent()) return
        const watch = { reading: false, isCurrent, directory }
        pending.set(provider, watch)
        if (before !== focusCount) void check(provider, watch)
      }
    },
  }
}
