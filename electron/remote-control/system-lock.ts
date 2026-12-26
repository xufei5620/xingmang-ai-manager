export type RemoteSystem = 'classic' | 'current'

/**
 * 经典界面的手机遥控和 1.0 的用同一份凭据、认同一个人，只能开着一套：两套都连着时，
 * 手机上的一句话会被两边各做一遍、各扣一次费。谁先开谁拿着，全关了才放。
 */
export interface RemoteSystemLock {
  acquire(system: RemoteSystem): boolean
  release(system: RemoteSystem): void
  holder(): RemoteSystem | null
}

export function createRemoteSystemLock(): RemoteSystemLock {
  let holder: RemoteSystem | null = null
  return {
    acquire(system) {
      if (holder !== null && holder !== system) return false
      holder = system
      return true
    },
    release(system) {
      if (holder === system) holder = null
    },
    holder: () => holder,
  }
}

/** 整个软件只用这一把。 */
export const sharedRemoteSystemLock = createRemoteSystemLock()
