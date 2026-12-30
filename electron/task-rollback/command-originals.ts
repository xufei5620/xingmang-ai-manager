import { classifyFileFailure, resolveFolderFile, type ProjectFolder } from './file-state'
import type { FolderScan } from './folder-scan'
import type { StoredCopy, StoredTask, TaskStore } from './store'

export interface CommandOriginalLimits {
  readonly maxFiles: number
  readonly maxTotalBytes: number
  readonly maxDurationMs: number
}

/** 一条命令会改哪几个文件事先不知道，只能整个文件夹先留一份。太大的项目不全留，免得客户点一下「允许」要等很久。 */
export const COMMAND_ORIGINAL_LIMITS: CommandOriginalLimits = { maxFiles: 3_000, maxTotalBytes: 300 * 1024 * 1024, maxDurationMs: 5_000 }

export interface CommandOriginals {
  /** false：文件太多，没看完，一份都没留。 */
  readonly complete: boolean
  /** 按 `fileKey` 找。 */
  readonly copies: ReadonlyMap<string, StoredCopy>
  /** 没能留下的，大的排在前面。 */
  readonly missing: ReadonlyArray<string>
}

interface ShelvedOriginal {
  readonly version: string | null
  readonly copy: StoredCopy
}

export interface CommandOriginalShelf {
  /** 把文件夹现在的样子留一份。上一条命令留过、之后没变的接着用，不再复制。 */
  refresh(task: StoredTask, folder: ProjectFolder, scan: FolderScan): Promise<CommandOriginals>
  /** 收走用不上的。`inUse` 是还没核对完的命令要用的；登记成改动的那几份归改动自己管。 */
  release(task: StoredTask, keepLatest: boolean, inUse: ReadonlySet<string>): Promise<void>
  /** 登记过的改动又变回原样、不用再列了，它那一份还给这里，照旧等 `release` 收。 */
  takeBack(task: StoredTask, copy: StoredCopy): void
}

export const noOriginals: CommandOriginals = { complete: false, copies: new Map(), missing: [] }

const parallelCopies = 4

export function createCommandOriginalShelf(options: {
  readonly store: Pick<TaskStore, 'keepCopy' | 'dropCopies' | 'availableBytes'>
  readonly keyOf: (task: StoredTask) => string
  readonly isProtected: (taskKey: string) => boolean
  readonly maxSingleFileBytes: number
  readonly limits?: CommandOriginalLimits
}): CommandOriginalShelf {
  const { store, keyOf, isProtected, maxSingleFileBytes, limits = COMMAND_ORIGINAL_LIMITS } = options
  const latest = new Map<string, Map<string, ShelvedOriginal>>()
  const created = new Map<string, Map<string, StoredCopy>>()

  return {
    async refresh(task, folder, scan) {
      if (!scan.complete) return noOriginals
      const taskId = keyOf(task)
      const previous = latest.get(taskId) ?? new Map<string, ShelvedOriginal>()
      const shelf = new Map<string, ShelvedOriginal>()
      const owned = created.get(taskId) ?? new Map<string, StoredCopy>()
      created.set(taskId, owned)
      const wanted: [string, { relative: string; version: string | null; size: number }][] = []
      const missing: { relative: string; size: number }[] = []
      let bytes = 0
      for (const [key, file] of scan.files) {
        // 链接不复制，也不顺着它走到文件夹外面去。
        if (file.link) continue
        const kept = previous.get(key)
        if (kept && kept.version !== null && kept.version === file.version) {
          shelf.set(key, kept)
          bytes += file.size
        } else wanted.push([key, file])
      }
      // Only spend space nobody else is using: a copy made just in case must never push out
      // the originals of an earlier task that the customer may still want back.
      const room = Math.min(limits.maxTotalBytes - bytes, await store.availableBytes())
      wanted.sort(([, left], [, right]) => left.size - right.size)
      let planned = 0
      const queued = wanted.filter(([, file], index) => {
        if (shelf.size + index < limits.maxFiles && file.size <= maxSingleFileBytes && planned + file.size <= room) {
          planned += file.size
          return true
        }
        missing.push(file)
        return false
      })
      const startedAt = Date.now()
      let full = false
      const remaining = queued.values()
      async function copyNext(): Promise<void> {
        for (const [key, file] of remaining) {
          if (full || Date.now() - startedAt > limits.maxDurationMs) {
            missing.push(file)
            continue
          }
          try {
            const copy = await store.keepCopy(task, resolveFolderFile(folder, file.relative).absolute, isProtected)
            owned.set(copy.copyId, copy)
            shelf.set(key, { version: file.version, copy })
          } catch (error) {
            // 正被占用、没有权限、刚好在变的，只少这一份。
            if (classifyFileFailure(error) === 'insufficient-space') full = true
            missing.push(file)
          }
        }
      }
      await Promise.all(Array.from({ length: parallelCopies }, copyNext))
      latest.set(taskId, shelf)
      return {
        complete: true,
        copies: new Map([...shelf].map(([key, { copy }]) => [key, copy])),
        missing: missing.sort((left, right) => right.size - left.size).map(({ relative }) => relative),
      }
    },

    async release(task, keepLatest, inUse) {
      const taskId = keyOf(task)
      const owned = created.get(taskId)
      if (!owned) return
      const registered = new Set(task.changes.flatMap(({ copy }) => copy ? [copy.copyId] : []))
      const shelved = new Set(keepLatest ? [...latest.get(taskId)?.values() ?? []].map(({ copy }) => copy.copyId) : [])
      const unused: StoredCopy[] = []
      for (const [copyId, copy] of owned) {
        if (registered.has(copyId)) owned.delete(copyId)
        else if (!inUse.has(copyId) && !shelved.has(copyId)) {
          owned.delete(copyId)
          unused.push(copy)
        }
      }
      if (!keepLatest) latest.delete(taskId)
      if (owned.size === 0) created.delete(taskId)
      // 有一份删不掉也接着删其余的，剩下的随任务记录一起到期。
      for (const copy of unused) await store.dropCopies(task, [copy]).catch(() => undefined)
    },

    takeBack(task, copy) {
      const taskId = keyOf(task)
      const owned = created.get(taskId) ?? new Map<string, StoredCopy>()
      created.set(taskId, owned.set(copy.copyId, copy))
    },
  }
}
