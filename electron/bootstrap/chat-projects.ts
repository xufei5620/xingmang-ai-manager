import { createHash } from 'node:crypto'
import path from 'node:path'
import { isRecord, isStringArray } from '../input-guards'
import type { NativeChatService } from '../native-chat/service'
import { provider } from '../native-chat/service-conversations'
import { nativeChatIndexLimits } from '../native-chat/service-index'
import type { IndexedConversation, NativeChatIndexStore } from '../native-chat/service-model'
import { checkFields, createChatScope, reject, take, validId } from '../native-chat/service-scope'
import { redactSecretPatterns } from '../redaction-patterns'
import {
  applyChatProjectUpdate, buildChatProjectPage, groupChatProjects, isChatProjectDisplayName,
  type ChatListProjectsInput, type ChatProjectPreference, type ChatUpdateProjectInput,
} from '../ui-bridge/core/chat-contract'
import type { UiAccountLease } from '../ui-bridge/core/common'
import { createChatProjectStore } from './chat-project-store'

interface ProjectOptions {
  dataDirectory: string
  nativeChat?: Pick<NativeChatService, 'selectProjectFolder' | 'hosted'> | null
}

type Preferences = Record<string, ChatProjectPreference>

function isProjectId(id: unknown): id is string {
  return typeof id === 'string' && /^[0-9a-f]{64}$/.test(id)
}

function isPreference(value: unknown): value is ChatProjectPreference {
  if (!isRecord(value)) return false
  checkFields(value, ['displayName', 'pinned', 'removed', 'linked'])
  const { displayName, pinned, removed, linked } = value
  if (displayName !== undefined && (!isChatProjectDisplayName(displayName) || displayName !== displayName.trim()
    || redactSecretPatterns(displayName) !== displayName)) return false
  if (pinned !== undefined) {
    if (!isStringArray(pinned, { maxItems: 3 }) || new Set(pinned).size !== pinned.length) return false
    for (const id of pinned) provider(id)
  }
  if (removed !== undefined) {
    if (!isRecord(removed)) return false
    for (const [id, ids] of Object.entries(removed)) {
      provider(id)
      if (!isStringArray(ids, { maxItems: nativeChatIndexLimits.conversations }) || !ids.every(validId) || new Set(ids).size !== ids.length) return false
    }
  }
  if (linked !== undefined) {
    if (!isRecord(linked)) return false
    checkFields(linked, ['ids', 'displayName'])
    const name = linked.displayName
    if (typeof name !== 'string' || !name || name.length > 255 || name.trim() !== name
      || /[\\/\x00-\x1f\x7f-\x9f\p{Bidi_Control}\ufffd\ud800-\udfff]/u.test(name)
      || /^(?:[a-z]:|file:|\.{1,2}$)/i.test(name) || redactSecretPatterns(name) !== name
      || !isStringArray(linked.ids) || !linked.ids.every(isProjectId)) return false
  }
  return true
}

function decodePreferences(value: unknown): Preferences {
  if (!isRecord(value)) reject('INVALID_INPUT')
  // A directory can belong to exactly one project. Never follow an alias chain.
  const seen = new Set(Object.keys(value))
  const result: Preferences = {}
  for (const [id, settings] of Object.entries(value)) {
    if (!isProjectId(id) || !isPreference(settings)) reject('INVALID_INPUT')
    for (const linked of settings.linked?.ids ?? []) {
      if (seen.has(linked)) reject('INVALID_INPUT')
      seen.add(linked)
    }
    result[id] = settings
  }
  return result
}

// Every folder selection has a fresh grant. A grant cannot identify a project,
// and a name alone would combine unrelated folders. Never walk these paths:
// the list must also work with an unplugged drive and gives no file access.
function projectIds(lease: UiAccountLease) {
  const ids = new Map<string | null, string>()
  return (record: Pick<IndexedConversation, 'projectPath' | 'projectFolder'>) => {
    const location = record.projectPath
    const key = record.projectFolder.isDefaultWorkspace ? null
      : location.startsWith('/') ? path.posix.resolve(location) : path.win32.resolve(location).toLowerCase()
    let id = ids.get(key)
    if (!id) {
      id = createHash('sha256').update(JSON.stringify([lease.siteId, lease.userId, key])).digest('hex')
      ids.set(key, id)
    }
    return id
  }
}

export function createChatProjects(
  store: Pick<NativeChatIndexStore, 'read'>,
  currentLease: () => UiAccountLease | null,
  options?: ProjectOptions,
) {
  const scope = createChatScope(currentLease)
  const preferences = options && createChatProjectStore<Preferences>(options.dataDirectory, decodePreferences, () => ({}))
  const chat = options?.nativeChat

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
        // The optional display settings cannot make the customer's conversations inaccessible.
        const [{ conversations }, settings] = await Promise.all([
          store.read(lease), preferences?.read(lease).catch(() => ({})),
        ])
        scope.check(lease)
        const page = buildChatProjectPage(conversations, { providerId, cursor, limit }, projectIds(lease), settings)
        return page ?? reject('INVALID_INPUT')
      })
    },
    updateProject(input: ChatUpdateProjectInput) {
      return scope.scoped(async lease => {
        checkFields(input, ['projectId', 'action', 'displayName', 'providerId', 'pinned'])
        if (!isProjectId(input.projectId)) reject('INVALID_INPUT')
        if (input.action === 'rename') {
          checkFields(input, ['projectId', 'action', 'displayName'])
          if (input.displayName !== null && (!isChatProjectDisplayName(input.displayName)
            || redactSecretPatterns(input.displayName) !== input.displayName)) reject('INVALID_INPUT')
        } else {
          if (input.action !== 'pin' && input.action !== 'remove') reject('INVALID_INPUT')
          checkFields(input, input.action === 'pin' ? ['projectId', 'action', 'providerId', 'pinned'] : ['projectId', 'action', 'providerId'])
          provider(input.providerId)
          if (input.action === 'pin' && typeof input.pinned !== 'boolean') reject('INVALID_INPUT')
        }
        if (!preferences) reject('UNSUPPORTED')
        const { conversations } = await store.read(lease)
        scope.check(lease)
        await preferences.update(lease, settings => {
          const members = groupChatProjects(conversations, projectIds(lease), settings).get(input.projectId)
          if (!members || !applyChatProjectUpdate(settings, members, input)) reject('INVALID_INPUT')
        }, () => scope.check(lease))
        return { updated: true as const }
      })
    },
    reselectProjectFolder(input: { readonly projectId: string }) {
      return scope.scoped(async lease => {
        checkFields(input, ['projectId'])
        const { projectId } = input
        if (!isProjectId(projectId)) reject('INVALID_INPUT')
        if (!chat || !preferences) reject('UNSUPPORTED')
        const identify = projectIds(lease)
        const before = await preferences.read(lease)
        scope.check(lease)
        const original = groupChatProjects((await store.read(lease)).conversations, identify, before).get(projectId)
        scope.check(lease)
        if (!original || original[0].projectFolder.isDefaultWorkspace) reject('INVALID_INPUT')
        // A fresh, unbound grant is for a future chat only. The native service
        // validates each path component and verifies the same directory again
        // when the grant is inspected, then once more when it is consumed.
        const originalIds = new Set(original.map(item => item.conversationId))
        const selection = take(await chat.selectProjectFolder())
        scope.check(lease)
        if (selection.canceled) return selection
        const folder = selection.folder
        if (!folder || folder.isDefaultWorkspace) reject('INVALID_INPUT')
        const { conversations } = await store.read(lease)
        scope.check(lease)
        const selected = take(await chat.hosted.inspectFolder(folder.folderId))
        scope.check(lease)
        const target = identify(selected)
        await preferences.update(lease, settings => {
          const groups = groupChatProjects(conversations, identify, settings)
          const members = groups.get(projectId)
          if (!members?.some(item => originalIds.has(item.conversationId))) reject('INVALID_INPUT')
          const current = settings[projectId] ?? {}
          if (JSON.stringify(current.linked) !== JSON.stringify(before[projectId]?.linked)) reject('INVALID_INPUT', '项目文件夹已变化，请重新选择。')
          const ids = new Set(current.linked?.ids)
          if (target !== projectId && !ids.has(target)) {
            if (groups.has(target) || settings[target] || Object.values(settings).some(item => item.linked?.ids.includes(target))) {
              reject('INVALID_INPUT', '这个文件夹已属于另一个项目，请选择其他文件夹。')
            }
            ids.add(target)
          }
          settings[projectId] = { ...current, linked: { ids: [...ids], displayName: selected.projectFolder.displayName } }
        }, () => scope.check(lease), async () => {
          scope.check(lease)
          const verified = take(await chat.hosted.inspectFolder(folder.folderId))
          if (verified.projectPath !== selected.projectPath) reject('PROJECT_FOLDER_NOT_FOUND')
        })
        return selection
      })
    },
  }
}
