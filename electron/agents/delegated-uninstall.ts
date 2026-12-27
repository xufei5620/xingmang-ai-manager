import type { ActiveProviderId } from '../catalog'

const retryMs = 5_000
const limitMs = 2 * 60_000

interface PendingUninstall {
  isCurrent(): boolean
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
    if (watch.isCurrent() && (watch.deadline === undefined || now() < watch.deadline)) return true
    stop(provider)
    return false
  }

  async function check(provider: ActiveProviderId, watch: PendingUninstall) {
    if (!installed || !current(provider, watch) || watch.reading) return
    if (watch.deadline === undefined) {
      // 从第一次回来算；来回切窗口不能一直续期，读到一半过期也不要再发结果。
      watch.deadline = now() + limitMs
      watch.expiry = setTimeout(() => stop(provider), limitMs)
    }
    clearTimeout(watch.retry)
    watch.reading = true
    let present: boolean | undefined
    try { present = await installed(provider) } catch { /* 读不出来不等于卸完了，稍后再看。 */ }
    watch.reading = false
    if (!current(provider, watch)) return
    if (present === false) {
      stop(provider)
      removed(provider)
    } else {
      watch.retry = setTimeout(() => { void check(provider, watch) }, retryMs)
    }
  }

  return {
    stop,
    stopAll() {
      generation += 1
      for (const provider of pending.keys()) stop(provider)
    },
    foreground() {
      focusCount += 1
      for (const [provider, watch] of pending) void check(provider, watch)
    },
    // 窗口可能刚打开就关了，主窗口收到焦点时，打开窗口的调用还没返回。
    beforeLaunch(provider: ActiveProviderId, isCurrent: () => boolean) {
      const before = focusCount
      const started = generation
      return () => {
        if (!installed || started !== generation || !isCurrent()) return
        const watch = { reading: false, isCurrent }
        pending.set(provider, watch)
        if (before !== focusCount) void check(provider, watch)
      }
    },
  }
}
