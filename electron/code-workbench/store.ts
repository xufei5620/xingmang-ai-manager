import path from 'node:path'
import { isRecord } from '../input-guards'
import { resolveRelocatedPath } from '../relocated-folders'
import {
  ensureSafeDataDirectory, findReparseComponent, localPathPresentSync, readSafeUtf8File, renameWithTransientRetry,
  writeAtomicSafeUtf8File,
} from '../safe-local-data'
import { emptyWorkbench, parseWorkbench, serializeWorkbench, type WorkbenchData, type WorkbenchOwner } from './model'

const label = '智能编程的项目列表'
const maxBytes = 32 * 1024 * 1024
const version = 1

export interface CodeWorkbenchStore {
  /** 还没有这份文件时给空的。一时打不开、是更新的版本写的，都报错，不拿空的顶替。 */
  read(owner: WorkbenchOwner): Promise<WorkbenchData>
  write(owner: WorkbenchOwner, data: WorkbenchData): Promise<void>
}

/** 一个账号一份。每次保存前把原来能读懂的那份留作上一份：断电把新的写坏了，还能接着用。 */
export function createCodeWorkbenchStore(userDataDirectory: string): CodeWorkbenchStore {
  /** 最近一次读懂或写成的内容，下一次保存时留作上一份。 */
  const readable = new Map<string, string>()
  const damaged = new Set<string>()

  function locate({ siteId, userId }: WorkbenchOwner): string {
    if ((siteId !== 'xm' && siteId !== 'api') || !Number.isSafeInteger(userId) || userId <= 0) throw new Error(`${label}缺少账号`)
    const file = path.join(resolveRelocatedPath(userDataDirectory), 'code-workbench', `v${version}`, siteId, `user-${userId}`, 'workspace.json')
    assertNoLink(file)
    return file
  }

  // 软件的数据目录可以被搬走，里面的不行：一个账号的文件夹不许指到另一个账号那里。
  function assertNoLink(file: string): void {
    if (findReparseComponent(file)) throw new Error(`${label}不能经过符号链接或目录联接`)
  }

  function decode(content: string, owner: WorkbenchOwner): WorkbenchData | null {
    let parsed: unknown
    try {
      parsed = JSON.parse(content)
    } catch {
      return null
    }
    if (!isRecord(parsed) || parsed.siteId !== owner.siteId || parsed.userId !== owner.userId) return null
    if (typeof parsed.version === 'number' && parsed.version > version) throw new Error(`${label}来自更新的版本`)
    return parsed.version === version ? parseWorkbench(parsed) : null
  }

  return {
    async read(owner) {
      const file = locate(owner)
      const content = await readSafeUtf8File(file, label, maxBytes)
      if (content === null && localPathPresentSync(file)) throw new Error(`${label}暂时无法读取`)
      const data = content === null ? null : decode(content, owner)
      if (content !== null && data !== null) {
        readable.set(file, content)
        return data
      }
      if (content !== null) damaged.add(file)
      const previous = await readSafeUtf8File(`${file}.previous`, label, maxBytes)
      const restored = previous === null ? null : decode(previous, owner)
      if (previous === null || restored === null) return emptyWorkbench()
      readable.set(file, previous)
      return restored
    },
    async write(owner, data) {
      const file = locate(owner)
      const content = JSON.stringify({ version, siteId: owner.siteId, userId: owner.userId, ...serializeWorkbench(data) })
      if (Buffer.byteLength(content) > maxBytes) throw new Error(`${label}太大`)
      ensureSafeDataDirectory(path.dirname(file), label)
      if (damaged.has(file)) {
        // 读不懂的那份挪到一边留着，不盖掉，以后还有机会找回。
        if (localPathPresentSync(file)) await renameWithTransientRetry(file, `${file}.damaged`, () => assertNoLink(file))
        damaged.delete(file)
      }
      const previous = readable.get(file)
      if (previous !== undefined) {
        const target = `${file}.previous`
        // 上一份没留成不耽误这一次保存，更早的那份还在。
        await writeAtomicSafeUtf8File(target, previous, label, { beforeReplace: () => assertNoLink(target) }).catch(() => undefined)
      }
      await writeAtomicSafeUtf8File(file, content, label, { beforeReplace: () => assertNoLink(file) })
      readable.set(file, content)
    },
  }
}
