import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { claimCanvasDefaultProjectFolder } from '../canvas-default-project-folder'
import { resolveRelocatedPath } from '../relocated-folders'
import { assertNoReparseComponents, ensureSafeDataDirectory, readSafeUtf8File, writeAtomicSafeUtf8File } from '../safe-local-data'
import type { GroupChatFolder } from '../ui-bridge/core/group-chat-contract'
import { classifyWorkspace } from '../workspace-guard'
import type { GroupChatFolderOwner, GroupChatFolderPort } from './port'
import { GroupChatError, type GroupChatLease } from './types'

/**
 * 群聊用过的文件夹。完整位置只留在主进程，界面只拿编号和名字；
 * 编号只能来自客户在系统窗口里选的、或者星芒新建的，界面自己报不进来一个位置（I5）。
 */
export interface GroupChatFoldersOptions {
  /** 各账号的名单放在哪。 */
  readonly root: string
  readonly platform: NodeJS.Platform
  readonly home: string
  /** 新建的项目文件夹放在哪一层下面。 */
  projectsDirectory(): string
  currentLease(): GroupChatLease | null
  /** 打开系统的文件夹选择窗口，取消给 null。 */
  pickFolder(): Promise<string | null>
}

export interface GroupChatFolders extends GroupChatFolderPort {
  list(): Promise<readonly GroupChatFolder[]>
  choose(): Promise<GroupChatFolder | null>
}

interface StoredFolder extends GroupChatFolder {
  readonly path: string
}

const label = '群聊文件夹'
const maximumFolders = 200
const maximumBytes = 1024 * 1024

function isStoredFolder(value: unknown): value is StoredFolder {
  if (typeof value !== 'object' || value === null) return false
  const { folderId, name, path: folderPath } = value as Record<string, unknown>
  return typeof folderId === 'string' && /^[0-9a-f-]{36}$/.test(folderId) && typeof name === 'string'
    && typeof folderPath === 'string' && path.isAbsolute(folderPath) && !folderPath.includes('\0')
}

function isPlainFolder(folder: string): boolean {
  try {
    assertNoReparseComponents(folder, label)
    return fs.lstatSync(folder).isDirectory()
  } catch {
    return false
  }
}

function keyOf({ siteId, userId }: GroupChatFolderOwner): string {
  return `${siteId}-${userId}`
}

export function createGroupChatFolders(options: GroupChatFoldersOptions): GroupChatFolders {
  const known = new Map<string, Promise<StoredFolder[]>>()
  const writing = new Map<string, Promise<unknown>>()
  let changes: Promise<unknown> = Promise.resolve()
  let choosing = false

  function accountKey(): string {
    const lease = options.currentLease()
    if (!lease) throw new GroupChatError('UNAUTHENTICATED')
    return keyOf(lease)
  }

  async function load(key: string): Promise<StoredFolder[]> {
    const text = await readSafeUtf8File(path.join(options.root, `${key}.json`), label, maximumBytes)
    if (text === null) return []
    const value: unknown = JSON.parse(text)
    if (!Array.isArray(value) || !value.every(isStoredFolder)) throw new Error('群聊文件夹名单无效')
    return value
  }

  function read(key: string): Promise<StoredFolder[]> {
    const existing = known.get(key)
    if (existing) return existing
    const loading = load(key)
    known.set(key, loading)
    // 这次没读出来，下次再读。不能当成空的，不然一保存就把原来的名单盖掉了。
    loading.catch(() => known.delete(key))
    return loading
  }

  /** 放到最前面。已经有的还用原来的编号，以前的群聊才对得上。 */
  function remember(key: string, folderPath: string): Promise<StoredFolder> {
    const change = changes.then(async () => {
      const folders = await read(key)
      const same = folders.find((folder) => folder.path === folderPath)
      const folder = same ?? { folderId: randomUUID(), name: path.basename(folderPath), path: folderPath }
      const next = [folder, ...folders.filter((other) => other !== same)].slice(0, maximumFolders)
      ensureSafeDataDirectory(options.root, label)
      await writeAtomicSafeUtf8File(path.join(options.root, `${key}.json`), JSON.stringify(next), label)
      known.set(key, Promise.resolve(next))
      return folder
    })
    changes = change.catch(() => undefined)
    return change
  }

  return {
    async list() {
      const folders = await read(accountKey())
      return folders.filter((folder) => isPlainFolder(folder.path)).map(({ folderId, name }) => ({ folderId, name }))
    },

    async choose() {
      if (choosing) return null
      const key = accountKey()
      choosing = true
      try {
        const chosen = await options.pickFolder()
        if (chosen === null) return null
        // 桌面、文档可能搬到了别的盘。先换成实际位置，再照原样严查。
        const folderPath = resolveRelocatedPath(path.resolve(chosen))
        if (classifyWorkspace(folderPath, { platform: options.platform, home: options.home }) !== null) {
          throw new GroupChatError('FOLDER_UNAVAILABLE', '请选择具体的项目文件夹，不能使用整个桌面、文档、磁盘或系统文件夹')
        }
        if (!isPlainFolder(folderPath)) throw new GroupChatError('FOLDER_UNAVAILABLE')
        if (accountKey() !== key) throw new GroupChatError('ACCOUNT_SWITCHED')
        const { folderId, name } = await remember(key, folderPath)
        return { folderId, name }
      } finally {
        choosing = false
      }
    },

    async resolve(folderId, owner) {
      const folder = (await read(keyOf(owner))).find((candidate) => candidate.folderId === folderId)
      return folder && isPlainFolder(folder.path) ? { name: folder.name, path: folder.path } : null
    },

    async create(name, owner) {
      let created: string
      try {
        created = claimCanvasDefaultProjectFolder(resolveRelocatedPath(options.projectsDirectory()), name)
      } catch (error) {
        const { code } = error as NodeJS.ErrnoException
        throw new GroupChatError(code === 'ENOSPC' ? 'INSUFFICIENT_SPACE' : 'STORAGE_FAILED', code === 'ENOSPC' ? undefined : '无法在“文档”中新建项目文件夹，请检查写入权限后重试')
      }
      return remember(keyOf(owner), created)
    },

    async withExclusiveWrite(folderPath, work) {
      const previous = writing.get(folderPath) ?? Promise.resolve()
      const current = previous.then(work, work)
      const settled = current.catch(() => undefined)
      writing.set(folderPath, settled)
      try {
        return await current
      } finally {
        if (writing.get(folderPath) === settled) writing.delete(folderPath)
      }
    },
  }
}
