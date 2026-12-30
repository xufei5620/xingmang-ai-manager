import { randomUUID } from 'node:crypto'
import path from 'node:path'
import type { SafeStorageLike } from '../account-session-store'
import { isRecord } from '../input-guards'
import type { RealmAccountOwner } from '../realm-account'
import type { AutomationFolder } from '../ui-bridge/core/automation-contract'
import { createAccountFile, AutomationStoreError } from './account-file'

interface BookEntry {
  readonly folderId: string
  readonly path: string
}

const maxEntries = 1_000
const maxPathLength = 4_096

function isEntry(value: unknown): value is BookEntry {
  return isRecord(value) && typeof value.folderId === 'string' && value.folderId.length <= 64
    && typeof value.path === 'string' && value.path.length <= maxPathLength && path.isAbsolute(value.path)
}

function toFolder(entry: BookEntry): AutomationFolder {
  return { folderId: entry.folderId, displayName: path.basename(entry.path) }
}

function pathKey(folder: string): string {
  return process.platform === 'win32' ? folder.toLowerCase() : folder
}

/**
 * 客户给自动任务选过的文件夹。界面只拿编号和名字，完整路径只留在主进程。
 * 同一个文件夹一直是同一个编号：「同一个文件夹不同时跑两个」按编号认。
 */
export function createFolderBook({ userDataPath, storage }: { readonly userDataPath: string; readonly storage: SafeStorageLike }) {
  const file = createAccountFile({
    userDataPath, storage, name: 'folders.dat', maxBytes: 8 * 1024 * 1024, label: '自动任务文件夹',
    unavailableMessage: '系统安全存储不可用，无法使用自动任务。',
    readFailedMessage: '文件夹读取失败，请重新选择。',
    newerMessage: '选过的文件夹由新版本的星芒 AI 保存，当前版本无法读取，请更新星芒 AI。',
    writeFailedMessage: '文件夹保存失败，请检查磁盘空间后重试。',
  })
  let queue: Promise<unknown> = Promise.resolve()

  function enqueue<T>(work: () => Promise<T>): Promise<T> {
    const next = queue.then(work)
    queue = next.catch(() => undefined)
    return next
  }

  async function read(owner: RealmAccountOwner): Promise<readonly BookEntry[] | null> {
    try {
      return (await file.read(owner, ({ folders }) => (Array.isArray(folders) && folders.every(isEntry) ? folders : null)))?.value ?? []
    } catch (error) {
      // 读不懂不能拿旧编号授权。只有客户在系统选择框重新选好文件夹，才会另存一份清单。
      if (error instanceof AutomationStoreError && error.code === 'STORAGE_DAMAGED') return null
      throw error
    }
  }

  function find(owner: RealmAccountOwner, folderId: string): Promise<BookEntry | null> {
    return enqueue(async () => (await read(owner))?.find((entry) => entry.folderId === folderId) ?? null)
  }

  return {
    /** 用来提示哪些任务要重选文件夹。只读一次清单，不返回路径，也不替客户重新绑定。 */
    readFolderIds(owner: RealmAccountOwner): Promise<ReadonlySet<string>> {
      return enqueue(async () => new Set((await read(owner))?.map((entry) => entry.folderId)))
    },
    /** 只收系统选择框给的路径，不收界面传来的。 */
    add(owner: RealmAccountOwner, folder: string): Promise<AutomationFolder> {
      return enqueue(async () => {
        const resolved = path.resolve(folder)
        // 整个磁盘给 AI 太大，对话那边也不收，在选的时候就说清楚。
        if (!path.isAbsolute(folder) || resolved.length > maxPathLength || resolved === path.parse(resolved).root) {
          throw new AutomationStoreError('STORAGE_FAILED', '不能选择整个磁盘，请选择其中的一个文件夹。')
        }
        const entries = await read(owner)
        const known = entries?.find((entry) => pathKey(entry.path) === pathKey(resolved))
        if (known) return toFolder(known)
        if (entries && entries.length >= maxEntries) throw new AutomationStoreError('STORAGE_FAILED', '选过的文件夹太多，请使用已有的文件夹。')
        const entry = { folderId: randomUUID(), path: resolved }
        await file.write(owner, { folders: entries === null ? [entry] : [...entries, entry] })
        return toFolder(entry)
      })
    },
    async resolve(owner: RealmAccountOwner, folderId: string): Promise<AutomationFolder | null> {
      const entry = await find(owner, folderId)
      return entry && toFolder(entry)
    },
    async pathOf(owner: RealmAccountOwner, folderId: string): Promise<string | null> {
      return (await find(owner, folderId))?.path ?? null
    },
  }
}

export type FolderBook = ReturnType<typeof createFolderBook>
