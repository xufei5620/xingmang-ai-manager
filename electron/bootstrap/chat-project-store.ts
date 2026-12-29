import path from 'node:path'
import { readBoundedFile, readBoundedFileSync } from '../bounded-file'
import { isRecord } from '../input-guards'
import { ServiceFault } from '../native-chat/service-scope'
import { resolveRelocatedPath } from '../relocated-folders'
import { ensureSafeDataDirectory, findReparseComponent, localPathPresentSync, writeAtomicSafeUtf8File } from '../safe-local-data'
import type { UiAccountLease } from '../ui-bridge/core/common'

const label = '项目显示设置'
const maximumBytes = 4 * 1024 * 1024
const queues = new Map<string, Promise<void>>()

interface ProjectEdit<T> {
  change(draft: T): void
  check(): void
  beforeReplace?(): Promise<void>
}

// All instances in the main process must serialize the read and the edit too.
function enqueue<T>(file: string, work: () => Promise<T>): Promise<T> {
  const key = file.toLowerCase()
  const result = (queues.get(key) ?? Promise.resolve()).then(work)
  const tail = result.then(() => undefined, () => undefined)
  queues.set(key, tail)
  void tail.then(() => {
    if (queues.get(key) === tail) queues.delete(key)
  })
  return result
}

function assertPrivatePath(file: string): void {
  // Only the data root may be relocated. Below it a junction can cross accounts.
  if (findReparseComponent(file)) throw new Error('项目显示设置的保存位置无效')
}

export function createChatProjectStore<T>(
  dataDirectory: string, decode: (value: unknown) => T, empty: () => T,
  section: 'projects' | 'toolColumns' | 'projectFolders' | 'unfinished' = 'projects',
) {
  if (!path.isAbsolute(dataDirectory) || dataDirectory.includes('\0') || dataDirectory.split(/[\\/]/).includes('..')
    || path.resolve(dataDirectory) === path.parse(dataDirectory).root
    || (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(dataDirectory))) throw new Error('项目显示设置的保存位置无效')
  const root = resolveRelocatedPath(dataDirectory)
  const filename = { projects: 'projects.json', toolColumns: 'tool-columns.json', projectFolders: 'project-folders.json', unfinished: 'unfinished.json' }[section]

  async function access(lease: UiAccountLease, edit?: ProjectEdit<T>): Promise<T> {
    const { siteId, userId, sessionRevision } = lease
    if ((siteId !== 'xm' && siteId !== 'api') || !Number.isSafeInteger(userId) || userId <= 0
      || !Number.isSafeInteger(sessionRevision) || sessionRevision < 0) throw new Error('账号无效')
    const file = path.join(root, 'native-chat', 'v1', siteId, 'user-' + userId, filename)

    function parse(content: string): T {
      const record: unknown = JSON.parse(content)
      // A duplicate key must not silently discard a name, a removal or a newer version.
      if (!isRecord(record) || record.version !== 1 || record.siteId !== siteId || record.userId !== userId
        || !Object.hasOwn(record, section) || Object.keys(record).length !== 4
        || JSON.stringify(record) !== content) throw new Error('项目显示设置无效')
      return decode(record[section])
    }

    return enqueue(file, async () => {
      let previous: Buffer | null
      let draft: T
      try {
        assertPrivatePath(file)
        previous = localPathPresentSync(file) ? await readBoundedFile(file, maximumBytes, label, {
          originalPath: true,
          assertCurrent: () => assertPrivatePath(file),
        }) : null
        draft = previous === null ? empty() : parse(new TextDecoder('utf-8', { fatal: true }).decode(previous))
      } catch {
        // JSON and filesystem errors can include project names or private paths.
        throw new Error('无法读取项目显示设置，已保留原文件。')
      }
      if (!edit) return draft
      edit.check()
      edit.change(draft)
      edit.check()
      try {
        const content = JSON.stringify({ version: 1, siteId, userId, [section]: draft })
        if (Buffer.byteLength(content) > maximumBytes) throw new Error('项目显示设置过大')
        parse(content)
        assertPrivatePath(file)
        ensureSafeDataDirectory(path.dirname(file), label)
        await writeAtomicSafeUtf8File(file, content, label, {
          async beforeReplace() {
            if (edit.beforeReplace) await edit.beforeReplace()
            edit.check()
            assertPrivatePath(file)
            // An external edit or a newly appeared file must survive every rename retry.
            if (previous === null ? localPathPresentSync(file) : !readBoundedFileSync(file, maximumBytes, label).equals(previous)) {
              throw new Error('项目显示设置已变化')
            }
          },
        })
      } catch (error) {
        // Keep a domain rejection from the final ownership check distinct from an I/O failure.
        if (error instanceof ServiceFault) throw error
        throw new Error('无法保存项目显示设置，请重新打开后再试。')
      }
      return draft
    })
  }

  return {
    read: (lease: UiAccountLease) => access(lease),
    async update(lease: UiAccountLease, change: (preferences: T) => void, check: () => void, beforeReplace?: () => Promise<void>): Promise<void> {
      await access(lease, { change, check, beforeReplace })
    },
  }
}
