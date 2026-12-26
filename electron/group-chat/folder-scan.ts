import fs from 'node:fs'
import path from 'node:path'
import { DirectoryEntryLimitError, readDirectoryEntries } from '../bounded-directory'
import { classifyDirectory, isVersionControlPath, isSafeRelativePath, looksLikeSecretFile } from './file-rules'
import { GroupChatError, groupChatLimits, type GroupChatOmission } from './types'

export interface ScannedFile {
  readonly path: string
  readonly size: number
  readonly secret: boolean
  readonly cloudOnly: boolean
}

export interface FolderScan {
  readonly files: readonly ScannedFile[]
  readonly fileCount: number
  readonly totalBytes: number
  readonly tooLarge: boolean
  readonly omitted: readonly GroupChatOmission[]
}

export interface FolderScanOptions {
  readonly signal?: AbortSignal
  readonly maximumBytes?: number
  readonly maximumFiles?: number
}

const maximumDepth = 64
/** 超了上限还接着数，好告诉客户到底多大；数到这里为止，免得选中整个盘时数个没完。 */
const countingLimit = 200_000

/**
 * 网盘上还没下载的文件，系统报得出大小，却一块磁盘都没占。小文件可能直接存在目录项里，
 * 也是一块没占，所以只看大过一个簇的。认错了只是多问客户一句。
 */
export function isCloudOnlyFile(stats: Pick<fs.Stats, 'size' | 'blocks'>): boolean {
  return stats.size > 4096 && stats.blocks === 0
}

export function throwIfCancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new GroupChatError('CANCELLED')
}

/**
 * 看一个文件夹里有什么。只列普通文件：链接和联接一律不跟（I8），它们指到文件夹外面，
 * 跟进去就等于把客户没选的东西也给了 AI。
 */
export async function scanFolder(root: string, options: FolderScanOptions = {}): Promise<FolderScan> {
  const maximumBytes = options.maximumBytes ?? groupChatLimits.folderBytes
  const maximumFiles = options.maximumFiles ?? groupChatLimits.folderFiles
  const files: ScannedFile[] = []
  const omitted = new Set<GroupChatOmission>()
  const pending: Array<{ directory: string; prefix: string; depth: number }> = [{ directory: root, prefix: '', depth: 0 }]
  let fileCount = 0
  let totalBytes = 0
  let seen = 0
  for (let next = pending.pop(); next; next = pending.pop()) {
    throwIfCancelled(options.signal)
    if (seen >= countingLimit) break
    let entries: fs.Dirent[]
    try {
      entries = await readDirectoryEntries(next.directory, countingLimit, '项目文件夹')
    } catch (error) {
      if (error instanceof DirectoryEntryLimitError) {
        seen = countingLimit
        fileCount += countingLimit
        break
      }
      throw new GroupChatError('FOLDER_UNAVAILABLE')
    }
    for (const entry of entries) {
      seen += 1
      if (seen > countingLimit) break
      const relativePath = `${next.prefix}${entry.name}`
      const absolutePath = path.join(next.directory, entry.name)
      let stats: fs.Stats
      try {
        // Dirent 在 Windows 上会把网盘占位文件也报成链接，以 lstat 为准。
        stats = await fs.promises.lstat(absolutePath)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
        throw new GroupChatError('FOLDER_UNAVAILABLE')
      }
      if (stats.isSymbolicLink()) {
        omitted.add('links')
        continue
      }
      if (!stats.isDirectory() && isVersionControlPath(entry.name)) {
        omitted.add('version-control')
        continue
      }
      // Electron 把 .asar 当文件夹打开，读出来的不是磁盘上的那个文件。
      if (entry.name.toLowerCase().endsWith('.asar') || !isSafeRelativePath(relativePath)) {
        omitted.add('unsupported')
        continue
      }
      if (stats.isDirectory()) {
        const rule = classifyDirectory(entry.name, next.depth === 0)
        if (rule === 'reference') continue
        if (rule) omitted.add(rule)
        else if (next.depth + 1 > maximumDepth) omitted.add('unsupported')
        else pending.push({ directory: absolutePath, prefix: `${relativePath}/`, depth: next.depth + 1 })
        continue
      }
      // 硬链接的另一头可能在文件夹外面，读写它就动了外面的文件。
      if (!stats.isFile() || stats.nlink !== 1) {
        omitted.add(stats.isFile() ? 'links' : 'unsupported')
        continue
      }
      fileCount += 1
      totalBytes += stats.size
      if (fileCount <= maximumFiles) {
        files.push({
          path: relativePath,
          size: stats.size,
          secret: looksLikeSecretFile(entry.name, stats.size),
          cloudOnly: isCloudOnlyFile(stats),
        })
      }
    }
  }
  files.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))
  return {
    files,
    fileCount,
    totalBytes,
    tooLarge: totalBytes > maximumBytes || fileCount > maximumFiles || seen >= countingLimit,
    omitted: [...omitted].sort(),
  }
}
