import { createHash } from 'node:crypto'
import path from 'node:path'
import { provider } from '../native-chat/service-conversations'
import type { IndexedConversation, NativeChatIndexStore } from '../native-chat/service-model'
import { checkFields, createChatScope, reject, validId } from '../native-chat/service-scope'
import { buildChatProjectPage, type ChatListProjectsInput } from '../ui-bridge/core/chat-contract'
import type { UiAccountLease } from '../ui-bridge/core/common'

// Every folder selection has a fresh grant. A grant cannot identify a project,
// and a name alone would combine unrelated folders. Never walk these paths:
// the list must also work with an unplugged drive and gives no file access.
function projectKey(record: IndexedConversation): string | null {
  if (record.projectFolder.isDefaultWorkspace) return null
  const location = record.projectPath
  return location.startsWith('/') ? path.posix.resolve(location) : path.win32.resolve(location).toLowerCase()
}

export function createChatProjects(store: Pick<NativeChatIndexStore, 'read'>, currentLease: () => UiAccountLease | null) {
  const scope = createChatScope(currentLease)
  return {
    pause: scope.pause,
    settle() { scope.settle(() => {}) },
    close: scope.close,
    listProjects(input: ChatListProjectsInput = {}) {
      return scope.scoped(async lease => {
        checkFields(input, ['providerId', 'cursor', 'limit'])
        const { providerId, cursor, limit = 50 } = input
        if (providerId !== undefined) provider(providerId)
        if (!Number.isInteger(limit) || limit < 1 || limit > 200 || (cursor !== undefined && !validId(cursor))) reject('INVALID_INPUT')
        const { conversations } = await store.read(lease)
        scope.check(lease)
        const ids = new Map<string | null, string>()
        const page = buildChatProjectPage(conversations, { providerId, cursor, limit }, record => {
          const key = projectKey(record)
          let id = ids.get(key)
          if (!id) {
            id = createHash('sha256').update(JSON.stringify([lease.siteId, lease.userId, key])).digest('hex')
            ids.set(key, id)
          }
          return id
        })
        return page ?? reject('INVALID_INPUT')
      })
    },
  }
}
