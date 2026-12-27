import type { UiAccountLease } from '../../../core/common'
import type {
  RemoteControlBoundPerson,
  RemoteControlChannelId,
  RemoteControlChannelSnapshot,
  RemoteControlSnapshot,
} from '../../../core/remote-control-contract'

export const channelNames: Record<RemoteControlChannelId, string> = { feishu: '飞书', weixin: '微信' }

export type PhoneChannelAction = 'connect' | 'enable' | 'show-pairing' | 'reconnect' | 'sign-in'

export interface PhoneChannelView {
  /** 名字下面那一行；没连过的、连着没事的都不写。 */
  detail: string | null
  /** 要客户处理的用醒目的颜色。 */
  attention: boolean
  action: { id: PhoneChannelAction; label: string } | null
  /** 连过的才有「管理」：绑定的是谁、换手机、断开都在里面。 */
  canManage: boolean
}

export function boundPersonText({ displayName, idTail }: RemoteControlBoundPerson): string {
  return displayName ? `已绑定 ${displayName}（尾号 ${idTail}）` : `已绑定尾号 ${idTail}`
}

/** 无 default：多一种状态而这里没跟上，是编译错。 */
export function describeChannel(channel: RemoteControlChannelSnapshot): PhoneChannelView {
  const bound = channel.boundPerson ? boundPersonText(channel.boundPerson) : null
  const quiet = { attention: false, canManage: true }
  switch (channel.state) {
    case 'not-connected':
      return { ...quiet, detail: channel.customerMessage, action: { id: 'connect', label: '连接' }, canManage: false }
    case 'off':
      return { ...quiet, detail: bound ? `未开启，${bound}` : '未开启', action: { id: 'enable', label: '开启' } }
    case 'connecting':
      return { ...quiet, detail: '正在连接', action: null }
    case 'pairing':
      return { ...quiet, detail: '等待手机发送配对码', action: { id: 'show-pairing', label: '继续配对' } }
    case 'connected':
      return { ...quiet, detail: null, action: null }
    case 'reconnecting':
      return { ...quiet, detail: '连接中断，正在重新连接', attention: true, action: null }
    case 'needs-login':
      return { ...quiet, detail: channel.customerMessage ?? '登录已失效，请重新登录', attention: true, action: { id: 'sign-in', label: '重新登录' } }
    case 'failed':
      return { ...quiet, detail: channel.customerMessage ?? '未能连接', attention: true, action: { id: 'reconnect', label: '重新连接' } }
  }
}

/**
 * 操作的返回值和推送都是整份快照，到达先后不定，只收更新的那份。
 * 换了账号，版本号可能从头数：先看是哪一次登录，再比版本号，不然屏幕上一直是上一个账号绑的人。
 */
export function newerSnapshot(current: RemoteControlSnapshot | null, next: RemoteControlSnapshot): RemoteControlSnapshot {
  if (!current) return next
  if (!isSameAccount(current.lease, next.lease)) {
    // 登录代次只增不减：代次更小的是上一个账号晚到的，不能盖回来。
    return current.lease && next.lease && next.lease.sessionRevision < current.lease.sessionRevision ? current : next
  }
  return current.revision > next.revision ? current : next
}

function isSameAccount(left: UiAccountLease | null, right: UiAccountLease | null): boolean {
  if (!left || !right) return left === right
  return left.siteId === right.siteId && left.userId === right.userId
}

export function remainingText(expiresAt: string, now: number): string | null {
  const seconds = Math.ceil((Date.parse(expiresAt) - now) / 1000)
  if (!(seconds > 0)) return null
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}

export type PairingView = 'connecting' | 'code' | 'locked' | 'expired' | 'bound' | 'stopped'

/** 换手机时原来的人一直在，所以要看绑定时间变没变，不能只看有没有人。 */
export function resolvePairingView(channel: RemoteControlChannelSnapshot, boundAtWhenOpened: string | null, now: number): PairingView {
  if (channel.boundPerson && channel.boundPerson.boundAt !== boundAtWhenOpened) return 'bound'
  if (channel.state === 'connecting' || channel.state === 'reconnecting') return 'connecting'
  if (channel.state === 'not-connected' || channel.state === 'off' || channel.state === 'needs-login' || channel.state === 'failed') return 'stopped'
  if (channel.pairingLocked) return 'locked'
  return channel.pairing && remainingText(channel.pairing.expiresAt, now) ? 'code' : 'expired'
}
