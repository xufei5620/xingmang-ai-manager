import type { UiPlatformId } from '../ui-bridge/core/common'

/** ask：系统还没问过客户，要在星芒看得见的时候问；只有 Mac 有这一步。 */
export type MicrophonePermission = 'allowed' | 'ask' | 'denied'

export interface MicrophoneAccess {
  permission(): MicrophonePermission
  /** 让系统问客户。客户没点之前一直等着。 */
  ask(): Promise<boolean>
  /** 打开系统里管麦克风的那一页。这个系统没有统一的入口时返回 false。 */
  openSettings(): Promise<boolean>
}

export interface MicrophoneAccessParts {
  readonly platform: UiPlatformId
  mediaStatus(): 'not-determined' | 'granted' | 'denied' | 'restricted' | 'unknown'
  askSystem(): Promise<boolean>
  openAddress(address: string): Promise<void>
}

/** 写死的两个地址，不接外面给的。 */
const settingsAddresses: Readonly<Record<UiPlatformId, string | null>> = {
  windows: 'ms-settings:privacy-microphone',
  macos: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone',
  linux: null,
}

export function createMicrophoneAccess(parts: MicrophoneAccessParts): MicrophoneAccess {
  return {
    permission() {
      // Linux 上没有这个开关，能不能用开麦时才知道。
      if (parts.platform === 'linux') return 'allowed'
      const status = parts.mediaStatus()
      if (status === 'denied' || status === 'restricted') return 'denied'
      return parts.platform === 'macos' && status !== 'granted' ? 'ask' : 'allowed'
    },
    ask: () => parts.askSystem(),
    async openSettings() {
      const address = settingsAddresses[parts.platform]
      if (!address) return false
      try {
        await parts.openAddress(address)
        return true
      } catch {
        return false
      }
    },
  }
}

/**
 * Mac 上软件包里没写麦克风用途，一碰麦克风系统就直接结束整个软件，不报错也不弹窗。
 * 打包配置加上那句说明之前，听写在 Mac 上要当没开放。
 */
export function describesMicrophoneUse(infoPlist: string): boolean {
  return infoPlist.includes('NSMicrophoneUsageDescription')
}
