import type { MessagesDomainService } from '../core/messages-contract'
import { requirePlainObject, requireSingleLineId } from '../validators'
import { defineUiDomain } from './define'

export const messagesDomain = defineUiDomain<MessagesDomainService>()({
  id: 'messages',
  events: 'account',
  methods: {
    getSnapshot: { log: 'quiet-success', input: 'none' },
    markRead: {
      log: 'quiet-success',
      input(value) {
        const input = requirePlainObject(value, ['id'], '消息')
        return { id: requireSingleLineId(input.id, '消息编号', 300) }
      },
    },
    markAllRead: { log: 'normal', input: 'none' },
    takeRequested: { log: 'quiet-success', input: 'none' },
  },
})
