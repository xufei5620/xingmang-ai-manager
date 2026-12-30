import fs from 'node:fs'
import path from 'node:path'
import { assertNoReparseComponents } from '../safe-local-data'
import { fileKey, type ProjectFolder } from './file-state'
import type { TaskFileOperation } from '../ui-bridge/core/task-rollback-contract'

export const FOLDER_SCAN_LIMITS = { maxEntries: 20_000, maxDurationMs: 3_000 } as const

interface ScannedFile {
  readonly relative: string
  readonly stamp: string
  readonly size: number
  readonly link: boolean
}

export interface FolderScan {
  /** false：文件太多或者看得太久，没看完，不能拿来下结论。 */
  readonly complete: boolean
  readonly files: ReadonlyMap<string, ScannedFile>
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
  const files = new Map<string, ScannedFile>()
  const startedAt = now()
  const pending = ['']
  let entries = 0
  while (pending.length > 0) {
    const parent = pending.pop() ?? ''
    let directory: fs.Dir
    try {
      // A queued directory could have become a junction since its parent was read.
      const target = path.join(folder.real, parent)
      assertNoReparseComponents(target, '工作文件夹')
      directory = await fs.promises.opendir(target)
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
        const key = fileKey(relative)
        if (files.has(key)) return { complete: false, files }
        files.set(key, { relative, size: stats.size, stamp: scanStamp(stats), link: stats.isSymbolicLink() })
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return { complete: false, files }
      }
    }
  }
  return { complete: true, files }
}

export function scanStamp(stats: fs.Stats): string {
  return `${stats.size}:${stats.mtimeMs}:${stats.ino}:${stats.ctimeMs}`
}

export function compareScans(before: FolderScan, after: FolderScan, contentChanges?: ReadonlySet<string>): ReadonlyArray<FolderScanChange> {
  const changes: FolderScanChange[] = []
  for (const [key, { relative, stamp, size }] of after.files) {
    const previous = before.files.get(key)
    if (!previous) changes.push({ relative, operation: 'created', sizeBytes: size })
    else if (previous.stamp !== stamp || contentChanges?.has(key)) changes.push({ relative, operation: 'modified', sizeBytes: size })
  }
  for (const [key, { relative }] of before.files) {
    if (!after.files.has(key)) changes.push({ relative, operation: 'deleted', sizeBytes: null })
  }
  return changes
}
