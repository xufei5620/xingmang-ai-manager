import fs from 'node:fs'
import path from 'node:path'
import { fileKey, type ProjectFolder } from './file-state'
import type { TaskFileOperation } from '../ui-bridge/core/task-rollback-contract'

export const FOLDER_SCAN_LIMITS = { maxEntries: 20_000, maxDurationMs: 3_000 } as const

export interface FolderScan {
  /** false：文件太多或者看得太久，没看完，不能拿来下结论。 */
  readonly complete: boolean
  readonly files: ReadonlyMap<string, Readonly<{ relative: string; stamp: string; size: number }>>
}

export interface FolderScanChange {
  readonly relative: string
  readonly operation: Exclude<TaskFileOperation, 'moved'>
  readonly sizeBytes: number | null
}

export interface FolderScanLimits {
  readonly maxEntries: number
  readonly maxDurationMs: number
}

/** 只记名字、大小和修改时间，不读内容，也不跟着链接走到文件夹外面去。 */
export async function scanFolder(folder: ProjectFolder, limits: FolderScanLimits = FOLDER_SCAN_LIMITS, now: () => number = Date.now): Promise<FolderScan> {
  const files = new Map<string, { relative: string; stamp: string; size: number }>()
  const startedAt = now()
  const pending = ['']
  let entries = 0
  while (pending.length > 0) {
    const parent = pending.pop() ?? ''
    let directory: fs.Dir
    try {
      directory = await fs.promises.opendir(path.join(folder.real, parent))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
      return { complete: false, files }
    }
    for await (const entry of directory) {
      entries += 1
      if (entries > limits.maxEntries || now() - startedAt > limits.maxDurationMs) return { complete: false, files }
      const relative = parent ? `${parent}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        // 依赖和仓库内部文件常比整个项目还多，别让它们用掉核对源文件的名额。
        const name = fileKey(entry.name)
        if (name === '.git' || name === 'node_modules') continue
        pending.push(relative)
        continue
      }
      try {
        const stats = await fs.promises.lstat(path.join(folder.real, relative))
        files.set(fileKey(relative), { relative, size: stats.size, stamp: `${stats.size}:${stats.mtimeMs}:${stats.ino}` })
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return { complete: false, files }
      }
    }
  }
  return { complete: true, files }
}

export function compareScans(before: FolderScan, after: FolderScan): ReadonlyArray<FolderScanChange> {
  const changes: FolderScanChange[] = []
  for (const [key, { relative, stamp, size }] of after.files) {
    const previous = before.files.get(key)
    if (!previous) changes.push({ relative, operation: 'created', sizeBytes: size })
    else if (previous.stamp !== stamp) changes.push({ relative, operation: 'modified', sizeBytes: size })
  }
  for (const [key, { relative }] of before.files) {
    if (!after.files.has(key)) changes.push({ relative, operation: 'deleted', sizeBytes: null })
  }
  return changes
}
