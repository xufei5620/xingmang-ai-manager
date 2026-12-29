// 不要改这里。这一份抄自 xingmang/core/remote-control-contract.ts，改那一份，再跑 node scripts/sync-ui-contracts.cjs
import type { UiAccountLease, UiResult, UiUnsubscribe } from './common'

/**
 * 手机遥控（M1-08）：客户在飞书、微信里跟同一份首页对话说话。
 * 界面拿不到凭据、登录链接、平台用户编号和本机完整位置。
 */
export const REMOTE_CONTROL_CHANNEL_IDS = ['feishu', 'weixin'] as const

export type RemoteControlChannelId = (typeof REMOTE_CONTROL_CHANNEL_IDS)[number]

export type RemoteControlErrorCode =
  | 'UNAUTHENTICATED'
  | 'ACCOUNT_SWITCHED'
  | 'INVALID_INPUT'
  /** 以管理员身份运行、远程关闭等，原因见 customerMessage。 */
  | 'UNAVAILABLE'
  | 'CREDENTIAL_INVALID'
  | 'LOGIN_EXPIRED'
  | 'NETWORK_ERROR'
  /** 设置读不出来或存不进去，这次什么都没改。 */
  | 'STORAGE_FAILED'

export type RemoteControlChannelState =
  /** 没有凭据。 */
  | 'not-connected'
  /** 有凭据和绑定，这次没打开。 */
  | 'off'
  | 'connecting'
  /** 连上了，还没绑过人，等手机发配对码。换手机时仍是 connected，另看 pairing。 */
  | 'pairing'
  | 'connected'
  /** 断了，正在自己重连。 */
  | 'reconnecting'
  | 'needs-login'
  /** 已停下，要客户点「重新连接」。 */
  | 'failed'

export interface RemoteControlPairing {
  readonly code: string
  readonly expiresAt: string
}

export interface RemoteControlBoundPerson {
  /** 平台昵称，拿不到时为 null。只用来认人。 */
  readonly displayName: string | null
  /** 平台编号最后 4 位。 */
  readonly idTail: string
  readonly boundAt: string
}

export interface RemoteControlChannelSnapshot {
  readonly channel: RemoteControlChannelId
  readonly state: RemoteControlChannelState
  /** 只有任务发起渠道带这一轮的临时编号。暂时关闭前问过客户，才把它带回去。 */
  readonly activeTaskId?: string
  /** 停下、要重新登录的原因；没连过时是另一个账号正用着这台电脑上的连接。 */
  readonly customerMessage: string | null
  readonly boundPerson: RemoteControlBoundPerson | null
  readonly pairing: RemoteControlPairing | null
  /** 错的次数满了，上一个配对码已作废。 */
  readonly pairingLocked: boolean
}

export interface RemoteControlPreferences {
  /** 需要确认时通知我，默认开。 */
  readonly notifyOnRequest: boolean
  /** 任务完成时通知我，默认开。 */
  readonly notifyOnComplete: boolean
  /** 仅允许查看，默认关。打开后手机不能下任务，也不能点允许。 */
  readonly viewOnly: boolean
  /** 打开星芒时自动开启，默认关。开着时，电脑和星芒开着，绑定的手机就能让 AI 在这台电脑上做事。 */
  readonly autoStart: boolean
}

export interface RemoteControlSnapshot {
  readonly lease: UiAccountLease | null
  /** 每变一次加一，界面只收更新的那份。 */
  readonly revision: number
  /** 不能用时的白话原因；能用为 null。 */
  readonly unavailableReason: string | null
  readonly channels: readonly RemoteControlChannelSnapshot[]
  /** 读不到时为 null，开关不能点，不拿默认值顶替。 */
  readonly preferences: RemoteControlPreferences | null
  /** 凭据只能留到这次关闭软件（系统没有密钥环）。 */
  readonly credentialsSessionOnly: boolean
  /** 飞书能不能扫码连接。没用真飞书核实过以前一直是 false，界面只给手动填写。 */
  readonly feishuScanAvailable: boolean
}

/** 扫码连接的一步。二维码是主进程画好的图，不含可复制的链接。 */
export type RemoteControlScanStep =
  | { readonly kind: 'waiting'; readonly qrImageDataUrl: string; readonly expiresAt: string }
  | { readonly kind: 'scanned' }
  /** 微信在手机上显示一串数字，要在电脑上输入。 */
  | { readonly kind: 'needs-code'; readonly wrongCode: boolean }
  | { readonly kind: 'done' }
  | { readonly kind: 'expired' }
  | { readonly kind: 'denied' }

export interface RemoteControlScanSession {
  readonly scanId: string
  readonly channel: RemoteControlChannelId
  readonly step: RemoteControlScanStep
}

/** `sessionRevision` 是哪一次登录的：换账号以后晚到的，公用部分直接丢掉。 */
export type RemoteControlEvent =
  | { readonly type: 'snapshot-changed'; readonly sessionRevision: number; readonly snapshot: RemoteControlSnapshot }
  | { readonly type: 'scan-changed'; readonly sessionRevision: number; readonly scan: RemoteControlScanSession }

type Result<T> = Promise<UiResult<T, RemoteControlErrorCode>>

export interface RemoteControlDomainService {
  getSnapshot(): Result<RemoteControlSnapshot>
  startScan(input: { readonly channel: RemoteControlChannelId }): Result<RemoteControlScanSession>
  submitScanCode(input: { readonly scanId: string; readonly code: string }): Result<RemoteControlScanSession>
  cancelScan(input: { readonly scanId: string }): Result<{ readonly cancelled: boolean }>
  /** 扫码用不了时手动填写。appSecret 只进不出，成功失败都不记日志。 */
  connectFeishuManually(input: { readonly appId: string; readonly appSecret: string }): Result<RemoteControlSnapshot>
  /** 打开飞书开放平台的应用列表，网址写死在主进程，这里不收参数。 */
  openFeishuConsole(): Result<{ readonly opened: boolean }>
  setEnabled(input: { readonly channel: RemoteControlChannelId; readonly enabled: boolean; readonly confirmedTaskId?: string }): Result<RemoteControlSnapshot>
  /** 换手机也走这里。新的绑上以前，原来的人照旧有效。 */
  startPairing(input: { readonly channel: RemoteControlChannelId }): Result<RemoteControlSnapshot>
  cancelPairing(input: { readonly channel: RemoteControlChannelId }): Result<RemoteControlSnapshot>
  /** 断开：停收发，删掉绑定和凭据。 */
  disconnect(input: { readonly channel: RemoteControlChannelId }): Result<RemoteControlSnapshot>
  /** 断了自己重连不上时，客户点「重新连接」。 */
  reconnect(input: { readonly channel: RemoteControlChannelId }): Result<RemoteControlSnapshot>
  updatePreferences(input: Partial<RemoteControlPreferences>): Result<RemoteControlSnapshot>
  subscribe(listener: (event: RemoteControlEvent) => void): UiUnsubscribe
}
