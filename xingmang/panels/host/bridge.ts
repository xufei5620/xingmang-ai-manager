import type {
  AccountDomainService,
  BillingDomainService,
  ChatDomainService,
  UiPlatformId,
  UiResult,
  UiUnsubscribe,
} from '../../core/index'

export interface UiWindowState {
  readonly platform: UiPlatformId
  readonly maximized: boolean
  readonly theme: 'light' | 'dark'
}

export type UiWindowEvent =
  | {
      readonly type: 'state-changed'
      readonly state: UiWindowState
    }

export interface UiWindowActivity {
  readonly busy: boolean
  readonly work: readonly string[]
}

export interface UiWindowService {
  getState(): Promise<UiResult<UiWindowState, 'UNAVAILABLE'>>
  minimize(): Promise<UiResult<{ readonly minimized: true }, 'UNAVAILABLE'>>
  toggleMaximize(): Promise<UiResult<{ readonly maximized: boolean }, 'UNAVAILABLE'>>
  close(): Promise<UiResult<{ readonly closed: true }, 'UNAVAILABLE'>>
  reportReady(activity: UiWindowActivity): Promise<UiResult<{ readonly recorded: true }, 'UNAVAILABLE' | 'INVALID_INPUT'>>
  subscribe(listener: (event: UiWindowEvent) => void): UiUnsubscribe
}

export interface XingmangUiBridgeApi {
  readonly account: AccountDomainService
  readonly billing: BillingDomainService
  readonly chat: ChatDomainService
  readonly window: UiWindowService
}

declare global {
  interface Window {
    xingmangUi?: XingmangUiBridgeApi
  }
}

export function readXingmangUiBridge(): XingmangUiBridgeApi | null {
  if (typeof window === 'undefined' || !window.xingmangUi) return null
  return window.xingmangUi
}
