export type RemoteSystem = 'classic' | 'current'

/**
 * 经典界面的手机遥控和 1.0 的用同一份凭据、认同一个人，只能开着一套：两套都连着时，
 * 手机上的一句话会被两边各做一遍、各扣一次费。谁先开谁拿着，全关了才放。
 */
export interface RemoteSystemLock {
  /** `turnOff` 是把自己开着的都关掉，给托盘「关闭遥控」用。 */
  acquire(system: RemoteSystem, turnOff?: () => Promise<void>): boolean
  release(system: RemoteSystem): void
  holder(): RemoteSystem | null
  /** 让拿着的那一套全关掉；没人拿着就什么都不做。 */
  turnOff(): Promise<void>
  /** 换人拿、放开时通知，托盘和防睡眠那几处跟着变。 */
  subscribe(listener: () => void): () => void
}

export function createRemoteSystemLock(): RemoteSystemLock {
  let holder: RemoteSystem | null = null
  let turnHolderOff: (() => Promise<void>) | null = null
  const listeners = new Set<() => void>()

  function change(next: RemoteSystem | null): void {
    if (holder === next) return
    holder = next
    for (const listener of [...listeners]) {
      try {
        listener()
      } catch {
        // 托盘那边出错不影响遥控开关。
      }
    }
  }

  return {
    acquire(system, turnOff) {
      if (holder !== null && holder !== system) return false
      turnHolderOff = turnOff ?? turnHolderOff
      change(system)
      return true
    },
    release(system) {
      if (holder !== system) return
      turnHolderOff = null
      change(null)
    },
    holder: () => holder,
    turnOff: async () => turnHolderOff?.(),
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
}

/** 整个软件只用这一把。 */
export const sharedRemoteSystemLock = createRemoteSystemLock()
