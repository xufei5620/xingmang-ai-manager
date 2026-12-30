import fs from 'node:fs'
import path from 'node:path'
import { readDiskSpace } from '../disk-space'
import { fileKey, fingerprintFile, matchesFingerprint, resolveFolderFile, statFolderFile, type ProjectFolder } from './file-state'
import { compareScans, scanFolder, scanStamp, type FolderScan, type FolderScanChange, type FolderScanLimits } from './folder-scan'
import type { StoredCopy, StoredTask, TaskStore } from './store'

// 命令没有要写的文件清单。只短暂保留小文件夹，不能为了备份无关文件挤掉以前的撤销记录。
export const COMMAND_BACKUP_LIMITS = { maxFiles: 128, maxBytes: 16 * 1024 * 1024 } as const

export class CommandBackupUnavailableError extends Error {
  constructor() {
    super('这条命令改的文件撤销不了。')
  }
}

export interface CommandRun {
  readonly task: StoredTask
  readonly providerId: string
  readonly providerName: string
  readonly plannedKeys?: ReadonlySet<string>
  readonly before: FolderScan
  /** null 是没留住原样。空表是原来没有文件，新建的仍可撤销。 */
  readonly copies: Map<string, StoredCopy> | null
  readonly overlappingFolders: Map<string, string>
}

export async function canKeepCommandFiles(
  folder: ProjectFolder, scan: FolderScan, store: TaskStore, rootDirectory: string, maxSingleFileBytes: number,
): Promise<boolean> {
  if (!scan.complete) return false
  const root = fileKey(path.resolve(rootDirectory))
  if (root === fileKey(folder.real) || root.startsWith(fileKey(path.join(folder.real, path.sep)))) return false
  let count = 0
  let bytes = 0
  try {
    for (const { relative, size, link } of scan.files.values()) {
      if (link) continue
      bytes += size
      count += 1
      if (count > COMMAND_BACKUP_LIMITS.maxFiles || bytes > COMMAND_BACKUP_LIMITS.maxBytes || size > maxSingleFileBytes) return false
      const file = resolveFolderFile(folder, relative)
      await fs.promises.access(file.absolute, fs.constants.R_OK)
    }
    await store.makeRoom(bytes, () => true)
    const space = await readDiskSpace(rootDirectory)
    return !space || space.availableBytes >= bytes
  } catch {
    return false
  }
}

export async function discardCommandCopies(store: TaskStore, task: StoredTask, copies: Map<string, StoredCopy> | null): Promise<void> {
  if (!copies) return
  for (const copy of copies.values()) await store.dropCopies(task, [copy]).catch(() => undefined)
  copies.clear()
}

export async function keepCommandFiles(
  task: StoredTask, before: FolderScan, store: TaskStore, limits: FolderScanLimits,
): Promise<Map<string, StoredCopy> | null> {
  const copies = new Map<string, StoredCopy>()
  try {
    for (const [key, entry] of before.files) {
      if (entry.link) continue
      const file = resolveFolderFile(task.folder, entry.relative)
      const copy = await store.keepCopy(task, file.absolute, () => true, Math.max(1, entry.size))
      copies.set(key, copy)
      if (copy.fingerprint.size !== entry.size) throw new CommandBackupUnavailableError()
    }
    // 如果有人在留副本期间保存了文件，不能拿过时的副本覆盖，也不能把新文件算给还没放行的命令。
    const ready = await scanFolder(task.folder, limits)
    if (!ready.complete || compareScans(before, ready).length) throw new CommandBackupUnavailableError()
    return copies
  } catch {
    await discardCommandCopies(store, task, copies)
    return null
  }
}

export async function commandChanges(run: CommandRun, after: FolderScan): Promise<ReadonlyArray<FolderScanChange>> {
  const contentChanges = new Set<string>()
  // 同样大小、同一刻写入也可能是不同内容。只给已留副本的小文件做这一步。
  if (run.copies) {
    for (const [key, copy] of run.copies) {
      const current = after.files.get(key)
      if (!current || current.stamp !== run.before.files.get(key)?.stamp) continue
      try {
        const file = resolveFolderFile(run.task.folder, current.relative)
        if (!await matchesFingerprint(file.absolute, copy.fingerprint, Math.max(1, current.size))) contentChanges.add(key)
      } catch {
        contentChanges.add(key)
      }
    }
  }
  return compareScans(run.before, after, contentChanges)
}

/** Only promote a scan result when both ends are known. Never infer creation from a missing backup. */
export async function commandVersions(run: CommandRun, after: FolderScan, item: FolderScanChange, maxBytes: number) {
  if (!run.copies) return null
  const key = fileKey(item.relative)
  const copy = run.copies.get(key) ?? null
  if (!copy && item.operation !== 'created') return null
  const file = resolveFolderFile(run.task.folder, item.relative)
  if (file.key !== key) return null
  const entry = after.files.get(key)
  if (entry && (entry.link || entry.size > maxBytes)) return null
  const current = entry ? await fingerprintFile(file.absolute, Math.max(1, entry.size)) : null
  const stats = await statFolderFile(file.absolute)
  if (entry ? !current?.sha256 || !stats || scanStamp(stats) !== entry.stamp : stats !== null) return null
  return { before: copy?.fingerprint ?? null, copy, after: current }
}
