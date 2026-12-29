import { createHash } from 'node:crypto'
import { lstatSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { isRecord, isStringArray } from '../input-guards'
import type { NativeChatService } from '../native-chat/service'
import { provider } from '../native-chat/service-conversations'
import { nativeChatIndexLimits } from '../native-chat/service-index'
import type { IndexedConversation, NativeChatIndexStore } from '../native-chat/service-model'
import { checkFields, createChatScope, reject, take, validId } from '../native-chat/service-scope'
import { redactSecretPatterns } from '../redaction-patterns'
import { findReparseComponent } from '../safe-local-data'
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
  return (record: Pick<IndexedConversation, 'projectPath' | 'projectFolder' | 'folderIdentity'>, pathOnly = false) => {
    const location = record.projectPath
    const directory = record.projectFolder.isDefaultWorkspace ? null
      : location.startsWith('/') ? path.posix.resolve(location) : path.win32.resolve(location).toLowerCase()
    // Reusing a path after a move must not give the replacement the old
    // project's settings. Older records have only the path to go by.
    const key = directory && record.folderIdentity && !pathOnly ? directory + '\0' + record.folderIdentity : directory
    let id = ids.get(key)
    if (!id) {
      id = createHash('sha256').update(JSON.stringify([lease.siteId, lease.userId, key])).digest('hex')
      ids.set(key, id)
    }
    return id
  }
}

// Earlier preferences used just the path, even for records with a disk identity.
// Only bind a name or alias when the full index agrees on one owner. A read
// changes only its local copy. The next explicit edit saves the resolved IDs.
function resolveOldProjectIds(settings: Preferences, records: readonly IndexedConversation[], identify: ReturnType<typeof projectIds>): void {
  const known = new Set(Object.keys(settings))
  if (!known.size) return
  for (const item of Object.values(settings)) {
    for (const id of item.linked?.ids ?? []) known.add(id)
  }
  const resolved = new Map<string, string | null>()
  for (const record of records) {
    const old = identify(record, true)
    if (!known.has(old)) continue
    const id = identify(record)
    if (known.has(id) || (resolved.has(old) && resolved.get(old) !== id)) resolved.set(old, null)
    else resolved.set(old, id)
  }
  if (!resolved.size) return
  for (const [old, item] of Object.entries(settings)) {
    // An explicit empty link is a checked but unverified legacy group.
    // Removing its last chat does not make the remaining directory its owner.
    if (item.linked?.ids.length === 0) continue
    // A link already bound to a disk ID can outlive every original chat.
    // Never transfer its settings to a new occupant of the same path.
    const hasUnresolvedLink = item.linked?.ids.some(id => !resolved.get(id))
    if (item.linked) item.linked.ids = item.linked.ids.map(id => resolved.get(id) ?? id)
    const next = resolved.get(old)
    if (!next || hasUnresolvedLink) continue
    delete settings[old]
    settings[next] = item
  }
}

// Match the lasting identity stored by service-folders without creating
// or consuming a grant. The directory is never opened for a conversation here.
function inspectProjectDirectory(directory: string) {
  if (findReparseComponent(directory)) reject('PROJECT_FOLDER_NOT_FOUND')
  const info = lstatSync(directory, { bigint: true })
  if (!info.isDirectory() || info.isSymbolicLink() || !info.ino) reject('PROJECT_FOLDER_NOT_FOUND')
  return { folderIdentity: [info.ino, info.birthtimeNs].join(':'), birthtimeNs: info.birthtimeNs, ctimeNs: info.ctimeNs }
}

function legacyFolderIdentity(directory: string, firstChat: number): string | null {
  const { folderIdentity, birthtimeNs, ctimeNs } = inspectProjectDirectory(directory)
  if (realpathSync.native(directory) !== directory) return null
  const created = Number(birthtimeNs / 1_000_000n)
  if (created <= 0 || created > firstChat || ctimeNs < birthtimeNs) return null
  // A rename preserves birth time. If a later change falls in the same
  // millisecond as the chat, its order is unknown too.
  if (ctimeNs !== birthtimeNs && Number(ctimeNs / 1_000_000n) >= firstChat) return null

  // Moving a whole tree leaves the project directory itself untouched.
  // A metadata change after the last entry edit can indicate an ancestor
  // rename. Ordinary sibling creation updates the entry time as well.
  const root = path.parse(directory).root
  for (let parent = path.dirname(directory); parent !== root; parent = path.dirname(parent)) {
    const info = lstatSync(parent, { bigint: true })
    if (!info.isDirectory() || info.isSymbolicLink() || Number(info.birthtimeNs / 1_000_000n) > firstChat
      || (info.ctimeNs > info.mtimeNs && Number(info.ctimeNs / 1_000_000n) >= firstChat)) return null
  }
  return folderIdentity
}

// Version-one chats have no disk identity. Only on an explicit edit of
// that project, remember the current directory's opaque ID while it is
// still there. Looking it up later could silently bind a replacement.
function rememberLegacyFolder(
  settings: Preferences, projectId: string, members: readonly IndexedConversation[],
  records: readonly IndexedConversation[], identify: ReturnType<typeof projectIds>,
): void {
  const item = settings[projectId]
  const first = members[0]
  if (!item || item.linked || first.projectFolder.isDefaultWorkspace) return
  const directory = first.projectPath
  if (members.some(record => record.folderIdentity || record.projectPath !== directory)) return
  const linked: NonNullable<ChatProjectPreference['linked']> = { ids: [], displayName: first.projectFolder.displayName }
  if (!isPreference({ linked })) return
  item.linked = linked
  if (records.some(record => record.folderIdentity && identify(record, true) === projectId)) return
  if (!path.isAbsolute(directory) || path.resolve(directory) !== directory || directory === path.parse(directory).root
    || (process.platform === 'win32' && !/^[a-z]:\\/i.test(directory))) return
  let folderIdentity: string | null
  try {
    folderIdentity = legacyFolderIdentity(directory, Math.min(...members.map(record => Date.parse(record.createdAt))))
  } catch {
    // An unplugged drive must not prevent hiding, naming or pinning a project.
    return
  }
  if (!folderIdentity) return
  const id = identify({ ...first, folderIdentity })
  if (settings[id] || Object.values(settings).some(entry => entry.linked?.ids.includes(id))) return
  linked.ids.push(id)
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
        const [{ conversations }, settings = {}] = await Promise.all([
          store.read(lease), preferences?.read(lease).catch(() => ({})),
        ])
        scope.check(lease)
        const identify = projectIds(lease)
        resolveOldProjectIds(settings, conversations, identify)
        const page = buildChatProjectPage(conversations, { providerId, cursor, limit }, identify, settings)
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
          const identify = projectIds(lease)
          resolveOldProjectIds(settings, conversations, identify)
          const members = groupChatProjects(conversations, identify, settings).get(input.projectId)
          if (!members || !applyChatProjectUpdate(settings, members, input)) reject('INVALID_INPUT')
          rememberLegacyFolder(settings, input.projectId, members, conversations, identify)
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
        const initial = await store.read(lease)
        scope.check(lease)
        resolveOldProjectIds(before, initial.conversations, identify)
        const original = groupChatProjects(initial.conversations, identify, before).get(projectId)
        if (!original) reject('INVALID_INPUT')
        // A fresh, unbound grant is for a future chat only. The native service
        // validates each path component and verifies the same directory again
        // when the grant is inspected, then once more when it is consumed.
        const originalIds = new Set(original.map(item => item.conversationId))
        const selection = take(await chat.selectProjectFolder())
        scope.check(lease)
        if (selection.canceled) return selection
        const folder = selection.folder
        if (!folder || folder.isDefaultWorkspace) reject('INVALID_INPUT')
        // The default group contains unrelated chats. Let the customer start
        // a new one in the chosen folder without linking the whole group to it.
        if (original[0].projectFolder.isDefaultWorkspace) return selection
        const selected = take(await chat.hosted.inspectFolder(folder.folderId))
        scope.check(lease)
        const { folderIdentity } = inspectProjectDirectory(selected.projectPath)
        const target = identify({ ...selected, folderIdentity })
        await preferences.update(lease, settings => {
          resolveOldProjectIds(settings, initial.conversations, identify)
          const current = settings[projectId] ?? {}
          if (JSON.stringify(current.linked) !== JSON.stringify(before[projectId]?.linked)) reject('INVALID_INPUT', '项目文件夹已变化，请重新选择。')
          const ids = new Set(current.linked?.ids)
          if (target !== projectId && !ids.has(target)) {
            if (settings[target] || Object.values(settings).some(item => item.linked?.ids.includes(target))) {
              reject('INVALID_INPUT', '这个文件夹已属于另一个项目，请选择其他文件夹。')
            }
            ids.add(target)
          }
          settings[projectId] = { ...current, linked: { ids: [...ids], displayName: selected.projectFolder.displayName } }
        }, () => scope.check(lease), async () => {
          scope.check(lease)
          const verified = take(await chat.hosted.inspectFolder(folder.folderId))
          scope.check(lease)
          // A different grant can start a chat while either check is pending.
          // Check the latest index against the links before this edit, on every retry.
          const { conversations } = await store.read(lease)
          scope.check(lease)
          if (verified.projectPath !== selected.projectPath || inspectProjectDirectory(verified.projectPath).folderIdentity !== folderIdentity) {
            reject('PROJECT_FOLDER_NOT_FOUND')
          }
          const groups = groupChatProjects(conversations, identify, before)
          if (!groups.get(projectId)?.some(item => originalIds.has(item.conversationId))) reject('INVALID_INPUT')
          if (target !== projectId && groups.has(target)) {
            reject('INVALID_INPUT', '这个文件夹已属于另一个项目，请选择其他文件夹。')
          }
        })
        return selection
      })
    },
  }
}
