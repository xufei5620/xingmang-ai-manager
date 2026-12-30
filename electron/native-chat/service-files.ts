import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { isRunnableFileName } from '../first-run/artifacts'
import { isRecord } from '../input-guards'
import { assertSafeDataFile, findReparseComponent, localPathPresentSync } from '../safe-local-data'
import {
  isSafeSystemOpenFileName, type ChatDomainService, type ChatFileChangeItem, type ChatFileChangeRefInput,
  type ChatMessageRecord, type ChatOpenProjectFolderInput, type ChatTurnFileChanges,
} from '../ui-bridge/core/chat-contract'
import type { UiAccountLease } from '../ui-bridge/core/common'
import { readLiveCodexFileChanges } from './events'
import { readCodexFileChanges } from './history/codex'
import { isDeepSeekWriteTool } from './history/deepseek'
import { isPathInside } from './history/history-files'
import {
  buildHistoryPathScope, countDiffLines, countLines, describeHistoryFile, describeReplacement, isSafeHistoryRelativePath,
  mergeFileChange, readChangePreview, readHistoryChangeAction, type HistoryFileChangeInput, type HistoryPathScope,
} from './history/transcript'
import { checkRoom } from './service-conversations'
import type { NativeChatFolders } from './service-folders'
import { patchChanges } from './service-interactive-approval'
import type { IndexedConversation, NativeChatIndexStore } from './service-model'
import type { ChatRoom, ChatRooms } from './service-rooms'
import { checkFields, reject, ServiceFault, take, validId, type ChatScope } from './service-scope'
import type { NativeChatActionCompletedEvent, NativeChatActionStartedEvent } from './types'

function replacement(args: Record<string, unknown>): boolean {
  return typeof args.old_string === 'string' && typeof args.new_string === 'string' && args.old_string !== args.new_string
}

function missingBeforeWrite(file: string, paths: HistoryPathScope): boolean {
  const relative = describeHistoryFile(file, paths)
  if (relative.outside || !isSafeHistoryRelativePath(relative.name)) return false
  const target = path.join(paths.projectFolders[0], relative.name)
  return !findReparseComponent(target) && !localPathPresentSync(target)
}

function startedChanges(event: NativeChatActionStartedEvent, paths: HistoryPathScope): HistoryFileChangeInput[] {
  const args = event.arguments
  if (event.server !== undefined || event.detailsTruncated) return []
  const name = event.toolName?.toLowerCase()
  if (event.actionType === 'file_change' && name === 'filechange') {
    return readLiveCodexFileChanges(event) ?? (isRecord(args) ? readCodexFileChanges(args) : [])
  }
  if (!name || !isRecord(args) || !['tool', 'toolExecution', 'write'].includes(event.actionType)) return []
  if (name === 'apply_patch') {
    const changes = patchChanges(args.input)
    return changes ? readCodexFileChanges({ changes }) : []
  }
  const names = [args.file_path, args.path, args.filePath, args.notebook_path].filter(value => value !== undefined)
  const file = names[0]
  if (names.length !== 1 || typeof file !== 'string' || !file.trim()) return []
  let diff: string | undefined
  switch (name) {
    case 'delete':
    case 'delete_file':
      return [{ path: file, kind: 'deleted' }]
    case 'write':
    case 'write_file':
      // A write can replace a previous file. Only a known creation has a full preview.
      if (typeof args.content !== 'string') return []
      if (missingBeforeWrite(file, paths)) {
        return [{ path: file, kind: 'added', diff: args.content, linesAdded: countLines(args.content), linesRemoved: 0 }]
      }
      break
    case 'edit':
    case 'edit_file':
      if (!replacement(args)) return []
      diff = describeReplacement(args)
      break
    case 'multiedit':
      if (!Array.isArray(args.edits) || !args.edits.some(edit => isRecord(edit) && replacement(edit))) return []
      break
    case 'notebookedit':
      if (!args.notebook_path || (typeof args.new_source !== 'string' && args.edit_mode !== 'delete')) return []
      break
    case 'str_replace_editor': {
      if (!isDeepSeekWriteTool(name, args)) return []
      if (args.command === 'str_replace') {
        const edit = { old_string: args.old_str, new_string: args.new_str }
        if (!replacement(edit)) return []
        diff = describeReplacement(edit)
      }
      if (args.command === 'create' && typeof args.file_text !== 'string') return []
      if (args.command === 'insert' && typeof args.new_str !== 'string') return []
      break
    }
    default: return []
  }
  return [{ path: file, kind: 'modified', ...(diff ? { diff, ...countDiffLines(diff) } : {}) }]
}

// The renderer knows a random change id only. A history replay can recover
// the tool's call id, but must never grant the file currently at that path.
interface FileObservation {
  actionId: string
  turnId: string
  identity: string
}

const liveFiles = new WeakMap<ChatFileChangeItem, FileObservation>()

export function createLiveFileChanges(projectPath: string, turnId: string) {
  const pending = new Map<string, { type: string; tool?: string; files: HistoryFileChangeInput[] }>()
  const changes = new Map<string, ChatFileChangeItem>()
  const paths = buildHistoryPathScope([projectPath], os.homedir())
  let complete = true
  return {
    markIncomplete() { complete = false },
    accept(event: NativeChatActionStartedEvent | NativeChatActionCompletedEvent) {
      const name = event.toolName?.toLowerCase()
      if (event.actionType === 'command' || event.actionType === 'commandExecution' || event.detailsTruncated ||
          (name && ['powershell', 'pwsh', 'bash', 'shell', 'cmd'].includes(name))) complete = false
      if (event.type === 'action-started') {
        const files = startedChanges(event, paths)
        if (!files.length && name === 'apply_patch') complete = false
        if (files.length) pending.set(event.actionId, { type: event.actionType, tool: name, files })
        return
      }
      const started = pending.get(event.actionId)
      pending.delete(event.actionId)
      if (event.status !== 'completed' || event.error || event.detailsTruncated ||
          (started && (started.type !== event.actionType || (name && name !== started.tool)))) return
      const files = readLiveCodexFileChanges(event) ?? started?.files
      for (const file of files ?? []) {
        const item = mergeFileChange(changes, file, paths)
        if (!item || item.outsideProjectFolder || item.kind === 'deleted') continue
        try {
          const { identity } = checkedTarget(projectPath, item.relativePath)
          liveFiles.set(item, { actionId: event.actionId, turnId: event.turnId, identity })
        } catch {
          // A preview is still useful. Never bind a later file on first click.
          item.fileActionUnavailable = true
        }
      }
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

function findChange(room: ChatRoom, changeId: string) {
  let found: { item: ChatFileChangeItem; turnId: string } | undefined
  const messages = room.live ? room.messages.concat(room.live.stream.messages()) : room.messages
  for (const message of messages) {
    for (const item of message.fileChanges?.items ?? []) {
      if (item.changeId !== changeId) continue
      if (found) reject('FILE_CHANGE_NOT_FOUND')
      found = { item, turnId: message.turnId }
    }
  }
  if (!found) reject('FILE_CHANGE_NOT_FOUND')
  if (found.item.kind === 'deleted') reject('FILE_CHANGE_DELETED')
  if (found.item.outsideProjectFolder) reject('BACKEND_GUARD_BLOCKED', '只能打开这段对话的工作文件夹里的文件。')
  return found
}

function checkedTarget(root: string, relative: string) {
  if (!isSafeHistoryRelativePath(relative)) reject('BACKEND_GUARD_BLOCKED', '无法确认这个文件的位置，请在工作文件夹中核对。')
  const file = path.join(root, relative)
  try {
    if (!isPathInside(root, file)) throw new Error()
    const blocked = findReparseComponent(file)
    if (blocked) {
      // On POSIX a non-directory parent is reported as an uninspectable
      // component. Recover ENOTDIR for the message only. Always refuse it.
      if (blocked.target === null && process.platform !== 'win32') fs.lstatSync(blocked.component)
      throw new Error()
    }
    if (assertSafeDataFile(file, '改动文件')) {
      const stat = fs.lstatSync(file, { bigint: true })
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n || !stat.ino) throw new Error()
      // A later save can also replace the document without renaming it.
      const identity = [stat.dev, stat.ino, stat.birthtimeNs, stat.mtimeNs, stat.size].join(':')
      return { file, identity }
    }
  } catch (error) {
    if (!isRecord(error) || (error.code !== 'ENOENT' && error.code !== 'ENOTDIR')) {
      reject('BACKEND_GUARD_BLOCKED', '无法确认这个文件的位置，请在工作文件夹中核对。')
    }
  }
  reject('FILE_CHANGE_NOT_FOUND', '文件已不在原位置，可能已被移动或删除。')
}

// Deliberately independent of the UI change id: it is reissued on each read.
// No filenames, contents or native action ids are written to the index.
function fileProof(record: IndexedConversation, item: ChatFileChangeItem, observed: FileObservation): string {
  const name = process.platform === 'win32' ? item.relativePath.toLowerCase() : item.relativePath
  // Codex exposes a stable native turn id. Claude and DeepSeek assign
  // transient turn ids, but keep the tool call or event id across restarts.
  const turn = record.providerId === 'codex' ? observed.turnId : null
  return createHash('sha256').update(JSON.stringify([
    record.conversationId, record.nativeSessionId, record.projectFolder.folderId, turn, observed.actionId, name, observed.identity,
  ])).digest('hex')
}

export function fileChangeProofs(record: IndexedConversation, messages: readonly ChatMessageRecord[]): string[] {
  const proofs: string[] = []
  for (const message of messages) {
    for (const item of message.fileChanges?.items ?? []) {
      const live = liveFiles.get(item)
      if (live) proofs.push(fileProof(record, item, live))
    }
  }
  return proofs
}

function canOpen(file: string): boolean {
  // File identity alone does not tell us which name the system will use to select an application.
  let name: string
  try {
    name = path.basename(fs.realpathSync.native(file))
  } catch {
    return false
  }
  return name === path.basename(file) && isSafeSystemOpenFileName(name) && !isRunnableFileName(name)
    && (process.platform === 'win32' || (fs.lstatSync(file).mode & 0o111) === 0)
}

export function createChatFileMethods(deps: FileDependencies): FileMethods {
  const { scope, rooms, folders, store } = deps

  async function confirmRoom(lease: UiAccountLease, room: ChatRoom): Promise<IndexedConversation> {
    const { conversationId } = room.record
    const record = (await store.read(lease)).conversations.find(item => item.conversationId === conversationId)
    scope.check(lease)
    if (!record || rooms.rooms.get(conversationId) !== room) reject('CONVERSATION_NOT_FOUND')
    checkRoom(record, room)
    return record
  }

  async function confirmProject(lease: UiAccountLease, room: ChatRoom): Promise<IndexedConversation> {
    let record = await confirmRoom(lease, room)
    const { conversationId } = record
    if (record.projectFolder.isDefaultWorkspace && record.folderIdentity === null) {
      const selection = take(await folders.selectProjectFolder({ conversationId }))
      scope.check(lease)
      if (selection.canceled) reject('PROJECT_FOLDER_NOT_FOUND', '已取消确认默认工作目录。')
      if (selection.folder?.folderId !== record.projectFolder.folderId) reject('PROJECT_FOLDER_NOT_FOUND')
      checkRoom(record, room)
      record = await confirmRoom(lease, room)
    }
    await folders.confirm(lease, record, { existingOnly: true })
    scope.check(lease)
    if (rooms.rooms.get(conversationId) !== room) reject('CONVERSATION_NOT_FOUND')
    checkRoom(record, room)
    return record
  }

  async function projectDirectory(lease: UiAccountLease, { folderId, conversationId }: ChatOpenProjectFolderInput) {
    if (!validId(folderId) || (conversationId !== undefined && !validId(conversationId))) reject('INVALID_INPUT')
    if (conversationId === undefined) {
      const selected = folders.locate(lease, folderId)
      if (selected.ok) return selected.data
      // Older callers only know a folder id. It must identify exactly one
      // saved conversation, even when just one of several rooms is loaded.
      const index = await store.read(lease)
      scope.check(lease)
      const matches = index.conversations.filter(entry => entry.projectFolder.folderId === folderId)
      if (matches.length !== 1) throw new ServiceFault(selected.error)
      conversationId = matches[0].conversationId
    }
    const room = rooms.rooms.get(conversationId)
    if (!room || room.record.projectFolder.folderId !== folderId) reject('PROJECT_FOLDER_NOT_FOUND')
    return (await confirmProject(lease, room)).projectPath
  }

  function change(input: ChatFileChangeRefInput) {
    checkFields(input, ['conversationId', 'changeId'])
    const { conversationId, changeId } = input
    if (!validId(conversationId) || typeof changeId !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._:@-]{0,127}$/.test(changeId)
        || changeId.includes('..')) reject('INVALID_INPUT')
    // Only an already delivered page can grant a file operation. Never start a
    // tool or search the disk to resolve a renderer-supplied identifier.
    const room = rooms.rooms.get(conversationId)
    if (!room) reject('CONVERSATION_NOT_FOUND')
    return { ...findChange(room, changeId), room }
  }

  async function show(lease: UiAccountLease, input: ChatFileChangeRefInput, open: boolean) {
    const { item, room, turnId } = change(input)
    const record = await confirmProject(lease, room)
    scope.check(lease)
    const { file, identity } = checkedTarget(record.projectPath, item.relativePath)
    const live = liveFiles.get(item)
    const actionId = readHistoryChangeAction(item)
    const original = live ? live.identity === identity
      : actionId && record.fileChangeProofs?.includes(fileProof(record, item, { turnId, actionId, identity }))
    if (!original) reject('BACKEND_GUARD_BLOCKED', '无法确认这还是当时改动的文件，请在工作文件夹中核对。')
    const direct = open && canOpen(file)
    const launch = direct ? deps.openFile : deps.revealFile
    if (!launch) reject('UNSUPPORTED')
    scope.check(lease)
    try {
      await launch(file)
    } catch {
      reject('BACKEND_GUARD_BLOCKED', direct ? '文件没有打开，请在工作文件夹里查看。' : '无法在文件夹中显示这个文件，请重试。')
    }
    return direct
  }

  return {
    getFileChangeDiff: input => scope.scoped(async lease => {
      // The immutable preview requires the current room, never a disk grant.
      const { item, room } = change(input)
      await confirmRoom(lease, room)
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
      checkFields(input, ['folderId', 'conversationId'])
      if (!deps.openFolder) reject('UNSUPPORTED')
      const directory = await projectDirectory(lease, input)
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
