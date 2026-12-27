import { createHash } from 'node:crypto'
import type { RemoteChannelId } from '../codex-remote-channel'

/**
 * 每条手机消息的发送编号，由渠道、发送的人和平台的消息编号算出来：平台重送、断线重连、软件重开，
 * 算出来都是同一个，对话服务靠它认出是同一条，不会做两遍。
 */
export function requestNumber(channel: RemoteChannelId, userId: string, messageId: string): string {
  const digest = createHash('sha256').update(JSON.stringify([channel, userId, messageId])).digest('hex')
  return `remote-${digest.slice(0, 40)}`
}

/** 客户确认要再做一遍时用的：跟原来那条不是同一次，但同一次确认算出来总是一样。 */
export function repeatedRequestNumber(channel: RemoteChannelId, userId: string, confirmationMessageId: string): string {
  return requestNumber(channel, userId, `repeat:${confirmationMessageId}`)
}
