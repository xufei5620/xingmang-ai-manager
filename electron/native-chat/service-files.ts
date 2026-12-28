import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { isRunnableFileName } from '../first-run/artifacts'
import { isRecord } from '../input-guards'
import { assertSafeDataFile, findReparseComponent } from '../safe-local-data'
import {
  isSafeSystemOpenFileName, type ChatDomainService, type ChatFileChangeItem, type ChatFileChangeRefInput, type ChatTurnFileChanges,
} from '../ui-bridge/core/chat-contract'
import type { UiAccountLease } from '../ui-bridge/core/common'
import { readCodexFileChanges } from './history/codex'
import { isPathInside } from './history/history-files'
import {
  buildHistoryPathScope, countDiffLines, describeReplacement, mergeFileChange, readChangePreview, type HistoryFileChangeInput,
} from './history/transcript'
import { checkRoom } from './service-conversations'
import type { NativeChatFolders } from './service-folders'
import type { NativeChatIndexStore } from './service-model'
import type { ChatRoom, ChatRooms } from './service-rooms'
import { checkFields, reject, ServiceFault, validId, type ChatScope } from './service-scope'
import type { NativeChatActionCompletedEvent, NativeChatActionStartedEvent } from './types'

function startedChanges(event: NativeChatActionStartedEvent): HistoryFileChangeInput[] {
  const args = event.arguments
  if (event.server !== undefined || event.detailsTruncated || !isRecord(args)) return []
  const name = event.toolName?.toLowerCase()
  if (event.actionType === 'file_change' && name === 'filechange') return readCodexFileChanges(args)
  if (!name || !['write', 'write_file', 'edit', 'edit_file', 'multiedit', 'str_replace_editor', 'delete', 'delete_file'].includes(name)) return []
  const names = [args.file_path, args.path, args.filePath].filter(value => value !== undefined)
  const file = names[0]
  if (names.length !== 1 || typeof file !== 'string' || !file) return []
  if (name.startsWith('delete')) return [{ path: file, kind: 'deleted' }]
  // Write can overwrite an existing file. Its new contents alone cannot
  // tell us what was added, so only an actual edit offers a comparison.
  const diff = name === 'edit' || name === 'edit_file' ? describeReplacement(args) : undefined
  return [{ path: file, kind: 'modified', ...(diff ? { diff, ...countDiffLines(diff) } : {}) }]
}

export function createLiveFileChanges(projectPath: string, turnId: string) {
  const pending = new Map<string, HistoryFileChangeInput[]>()
  const changes = new Map<string, ChatFileChangeItem>()
  const paths = buildHistoryPathScope([projectPath], os.homedir())
  let complete = true
  return {
    accept(event: NativeChatActionStartedEvent | NativeChatActionCompletedEvent) {
      if (event.type === 'action-started') {
        const files = startedChanges(event)
        if (files.length) pending.set(event.actionId, files)
        if (event.actionType === 'command' || event.detailsTruncated) complete = false
        return
      }
      const files = pending.get(event.actionId)
      pending.delete(event.actionId)
      if (!files || event.status !== 'completed') return
      for (const file of files) mergeFileChange(changes, file, paths)
    },
    finish(): ChatTurnFileChanges | undefined {
      if (!changes.size) return
      return { turnId, items: [...changes.values()], totalCount: changes.size, complete }
    },
  }
}

interface FileDependencies {
  scope: ChatScope
  rooms: ChatRooms
  folders: NativeChatFolders
  store: NativeChatIndexStore
  openFolder?(directory: string): Promise<void>
  openFile?(file: string): Promise<void>
  revealFile?(file: string): void | Promise<void>
}

type FileMethods = Pick<ChatDomainService, 'getFileChangeDiff' | 'openFileChangeInSystemApp' | 'revealFileChangeInFolder' | 'openProjectFolder'>

function findChange(room: ChatRoom, changeId: string): ChatFileChangeItem {
  let found: ChatFileChangeItem | undefined
  const messages = room.live ? room.messages.concat(room.live.stream.messages()) : room.messages
  for (const message of messages) {
    for (const item of message.fileChanges?.items ?? []) {
      if (item.changeId !== changeId) continue
      if (found) reject('FILE_CHANGE_NOT_FOUND')
      found = item
    }
  }
  if (!found) reject('FILE_CHANGE_NOT_FOUND')
  if (found.kind === 'deleted') reject('FILE_CHANGE_DELETED')
  if (found.outsideProjectFolder) reject('BACKEND_GUARD_BLOCKED', '只能打开这段对话的项目文件夹里的文件。')
  return found
}

function checkedTarget(root: string, relative: string): string {
  const parts = relative.split('/')
  if (!relative || relative.length > 4096 || parts.length > 64 || parts.some(part =>
    !part || part === '.' || part === '..' || part.length > 255 || /[\\<>:"|?*\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]|[. ]$/.test(part)
    || /^(?:con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])$/i.test(part.split('.')[0].trim()))) {
    reject('BACKEND_GUARD_BLOCKED', '无法确认这个文件的位置，请在项目文件夹里查看。')
  }
  const file = path.join(root, ...parts)
  let exists: boolean
  try {
    // A grant is for the exact folder picked. Do not follow even a same-user
    // relocation under it, and do not trust the last component from a listing.
    if (!isPathInside(root, file) || findReparseComponent(file)) throw new Error()
    exists = assertSafeDataFile(file, '改动文件')
  } catch {
    reject('BACKEND_GUARD_BLOCKED', '无法确认这个文件的位置，请在项目文件夹里查看。')
  }
  if (!exists) reject('FILE_CHANGE_NOT_FOUND', '文件已不在原位置，可能已被移动或删除。')
  return file
}

function canOpen(file: string): boolean {
  const name = path.basename(file)
  return isSafeSystemOpenFileName(name) && !isRunnableFileName(name)
    && (process.platform === 'win32' || (fs.lstatSync(file).mode & 0o111) === 0)
}

export function createChatFileMethods(deps: FileDependencies): FileMethods {
  const { scope, rooms, folders, store } = deps

  async function confirmProject(lease: UiAccountLease, room: ChatRoom): Promise<void> {
    const { conversationId } = room.record
    const record = (await store.read(lease)).conversations.find(item => item.conversationId === conversationId)
    scope.check(lease)
    if (!record || rooms.rooms.get(conversationId) !== room) reject('CONVERSATION_NOT_FOUND')
    checkRoom(record, room)
    await folders.confirm(lease, record, { existingOnly: true })
    scope.check(lease)
    if (rooms.rooms.get(conversationId) !== room) reject('CONVERSATION_NOT_FOUND')
    checkRoom(record, room)
  }

  async function change(lease: UiAccountLease, input: ChatFileChangeRefInput) {
    checkFields(input, ['conversationId', 'changeId'])
    const { conversationId, changeId } = input
    if (!validId(conversationId) || typeof changeId !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._:@-]{0,127}$/.test(changeId)
        || changeId.includes('..')) reject('INVALID_INPUT')
    // Only an already delivered page can grant a file operation. Never start a
    // tool or search the disk to resolve a renderer-supplied identifier.
    const room = rooms.rooms.get(conversationId)
    if (!room) reject('CONVERSATION_NOT_FOUND')
    const item = findChange(room, changeId)
    await confirmProject(lease, room)
    return { item, root: room.record.projectPath }
  }

  async function show(lease: UiAccountLease, input: ChatFileChangeRefInput, open: boolean) {
    const { item, root } = await change(lease, input)
    scope.check(lease)
    const file = checkedTarget(root, item.relativePath)
    const direct = open && canOpen(file)
    const launch = direct ? deps.openFile : deps.revealFile
    if (!launch) reject('UNSUPPORTED')
    scope.check(lease)
    try {
      await launch(file)
    } catch {
      reject('BACKEND_GUARD_BLOCKED', direct ? '文件没有打开，请在项目文件夹里查看。' : '无法在文件夹中显示这个文件，请重试。')
    }
    return direct
  }

  return {
    getFileChangeDiff: input => scope.scoped(async lease => {
      const { item } = await change(lease, input)
      if (!item.isText) reject('FILE_CHANGE_NOT_TEXT')
      const preview = readChangePreview(item)
      if (!preview) reject('FILE_CHANGE_DIFF_UNAVAILABLE')
      const { relativePath, previousRelativePath, kind, linesAdded, linesRemoved } = item
      return { ...input, relativePath, previousRelativePath, kind, linesAdded, linesRemoved, ...preview }
    }),
    openFileChangeInSystemApp: input => scope.scoped(async lease => {
      const opened = await show(lease, input, true)
      return opened ? { ...input, action: 'opened-in-system-app' as const } : {
        ...input, action: 'revealed-in-folder' as const, customerMessage: '已在文件夹中选中，请核对后再打开。',
      }
    }),
    revealFileChangeInFolder: input => scope.scoped(async lease => {
      await show(lease, input, false)
      return { ...input, revealed: true as const }
    }),
    openProjectFolder: input => scope.scoped(async lease => {
      checkFields(input, ['folderId'])
      if (!deps.openFolder) reject('UNSUPPORTED')
      if (!validId(input.folderId)) reject('INVALID_INPUT')
      // Before sending, the home page holds a temporary choice. Afterwards
      // the room owns the grant, including the account's default workspace.
      const selected = folders.locate(lease, input.folderId)
      let directory: string
      if (selected.ok) directory = selected.data
      else {
        const room = [...rooms.rooms.values()].find(({ record }) => record.projectFolder.folderId === input.folderId)
        if (!room) throw new ServiceFault(selected.error)
        await confirmProject(lease, room)
        directory = room.record.projectPath
      }
      scope.check(lease)
      try {
        if (findReparseComponent(directory) || !fs.lstatSync(directory).isDirectory()) throw new Error()
        await deps.openFolder(directory)
      } catch {
        reject('BACKEND_GUARD_BLOCKED', '文件夹没有打开，请重试。')
      }
      return { opened: true as const }
    }),
  }
}
