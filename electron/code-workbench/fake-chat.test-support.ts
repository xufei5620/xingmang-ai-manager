import path from 'node:path'
import type { ChatConversationDetail, ChatDomainEvent, ChatErrorCode, ChatMessageRecord, ChatPermissionMode, ChatProviderOptionsSnapshot } from '../ui-bridge/core/chat-contract'
import type { UiResult } from '../ui-bridge/core/common'
import type { CodeWorkbenchChat } from './chat-host'

function refused(code: ChatErrorCode, customerMessage = `对话服务拒绝：${code}`): UiResult<never, ChatErrorCode> {
  return { ok: false, error: { code, customerMessage, retryable: false } }
}

/**
 * 照对话服务的规矩来的假的一份：文件夹许可只能用一次；重新打开软件以后（restart），以前的对话
 * 要拿原来的文件夹接回来才认得；没说用哪一档权限的不让开。
 */
export function createFakeChat() {
  let nextId = 0
  const saved = new Map<string, string>()
  const rooms = new Set<string>()
  const grants = new Map<string, string>()
  const active = new Set<string>()
  const listeners = new Set<(event: ChatDomainEvent) => void>()
  const created: Array<{ readonly providerId: string; readonly title?: string; readonly folder: string; readonly permissionMode: ChatPermissionMode }> = []
  const controls = {
    created,
    listeners,
    active,
    /** 换一种结果给下一次新开对话。 */
    refuseCreate: null as UiResult<never, ChatErrorCode> | null,
    /** 客户在首页给这个工具定过的那一档。 */
    savedPermission: null as ChatPermissionMode | null,
    refusedFolders: new Set<string>(),
    sessionRevision: 1,
    emit(event: ChatDomainEvent) {
      for (const listener of [...listeners]) listener(event)
    },
    /** 客户在首页把这段对话删了。 */
    forget(conversationId: string) {
      saved.delete(conversationId)
    },
    restart() {
      rooms.clear()
      grants.clear()
      active.clear()
      listeners.clear()
    },
    start(conversationId: string, text: string) {
      active.add(conversationId)
      const message = { messageId: 'm1', turnId: 't1', role: 'user', content: text, createdAt: '2026-12-26T00:00:00.000Z', status: 'completed' } as ChatMessageRecord
      controls.emit({ type: 'turn-started', sessionRevision: controls.sessionRevision, conversationId, turnId: 't1', message })
    },
    finish(event: Extract<ChatDomainEvent, { type: 'turn-completed' | 'turn-stopped' | 'turn-failed' }>['type'], conversationId: string, extra: object = {}) {
      active.delete(conversationId)
      controls.emit({ type: event, sessionRevision: controls.sessionRevision, conversationId, turnId: 't1', hasProgress: true, ...extra } as ChatDomainEvent)
    },
  }
  const chat: CodeWorkbenchChat = {
    async getProviderOptions() {
      return { ok: true, data: {
        selectedPermissionMode: controls.savedPermission, permissionSupport: { supported: true, modes: ['ask', 'full-access'], defaultMode: 'ask' },
      } as unknown as ChatProviderOptionsSnapshot }
    },
    async createConversation({ providerId, title, projectFolderId, permissionMode }) {
      if (controls.refuseCreate) return controls.refuseCreate
      const folder = grants.get(projectFolderId ?? '')
      if (folder === undefined) return refused('INVALID_INPUT')
      grants.delete(projectFolderId ?? '')
      if (title?.includes('不合适')) return refused('INVALID_INPUT')
      if (!permissionMode) return refused('PERMISSION_MODE_REQUIRED')
      const conversationId = `chat-${nextId += 1}`
      saved.set(conversationId, folder)
      rooms.add(conversationId)
      created.push({ providerId, title, folder, permissionMode })
      return { ok: true, data: { conversationId } as ChatConversationDetail }
    },
    getActiveTurns: () => [...active].map((conversationId) => ({ conversationId, turnId: 't1', origin: 'home' as const })),
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    hosted: {
      async grantFolder(projectPath) {
        if (controls.refusedFolders.has(projectPath)) return refused('INVALID_INPUT')
        const folderId = `grant-${nextId += 1}`
        grants.set(folderId, projectPath)
        return { ok: true, data: { folderId, displayName: path.basename(projectPath), isDefaultWorkspace: false } }
      },
      async restore(conversationId, projectPath) {
        const folder = saved.get(conversationId)
        if (folder === undefined) return refused('CONVERSATION_NOT_FOUND')
        if (folder !== projectPath || controls.refusedFolders.has(projectPath)) return refused('INVALID_INPUT')
        rooms.add(conversationId)
        return { ok: true, data: {} as never }
      },
    },
  }
  return { chat, rooms, ...controls, controls }
}
