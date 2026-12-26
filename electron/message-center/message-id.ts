import type { MessageSource } from '../ui-bridge/core/messages-contract'

const messageIdPattern = /^[A-Za-z0-9._:-]{1,300}$/

export function isMessageId(value: unknown): value is string {
  return typeof value === 'string' && messageIdPattern.test(value)
}

export function toMessageId(source: MessageSource, key: string): string {
  return `${source}:${key}`
}
