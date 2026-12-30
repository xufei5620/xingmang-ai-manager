import { isUtf8 } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { isRecord } from '../input-guards'
import { resolveRelocatedPath } from '../relocated-folders'
import {
  createUnchangedFileCheck, ensureSafeDataDirectory, findReparseComponent, localPathPresentSync, readSafeFileBytes,
  writeAtomicSafeBinaryFile,
} from '../safe-local-data'
import { emptyWorkbench, parseWorkbench, serializeWorkbench, type WorkbenchData, type WorkbenchOwner } from './model'

const label = '智能编程的项目列表'
const maxBytes = 32 * 1024 * 1024
const version = 1

export class WorkbenchReadError extends Error {
  constructor(readonly code: 'DAMAGED' | 'NEWER_VERSION') {
    super(code === 'DAMAGED' ? `${label}已损坏` : `${label}来自更新的版本`)
  }
}

interface SavedFiles {
  readonly bytes: Buffer | null
  readonly damaged: boolean
  readonly checkCurrent: () => void
  checkPrevious: () => void
}

export interface CodeWorkbenchStore {
  /** 仅在主文件和上一份都不存在时给空的。两份都读不懂或遇到新版文件时，保留原件并报错。 */
  read(owner: WorkbenchOwner): Promise<WorkbenchData>
  write(owner: WorkbenchOwner, data: WorkbenchData): Promise<void>
}

/** 一个账号一份。每次保存前把原来能读懂的那份留作上一份：断电把新的写坏了，还能接着用。 */
export function createCodeWorkbenchStore(userDataDirectory: string): CodeWorkbenchStore {
  const saved = new Map<string, SavedFiles>()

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

  // Read and replace must agree on both files, even after a retry. A customer
  // may have restored the originals while this version was still open.
  function watch(file: string, present: boolean): () => void {
    const unchanged = createUnchangedFileCheck(file, label)
    const check = () => {
      assertNoLink(file)
      if (unchanged() !== present || (!present && localPathPresentSync(file))) throw new Error(`${label}已发生变化`)
    }
    check()
    return check
  }

  function decode(bytes: Buffer | null, owner: WorkbenchOwner): WorkbenchData | null {
    if (bytes === null || !isUtf8(bytes)) return null
    let parsed: unknown
    try {
      parsed = JSON.parse(bytes.toString('utf8'))
    } catch {
      return null
    }
    if (!isRecord(parsed)) return null
    // 新版可能连账号都换了存法，不能当成坏文件再拿旧版覆盖。
    if (typeof parsed.version === 'number' && parsed.version > version) throw new WorkbenchReadError('NEWER_VERSION')
    if (parsed.siteId !== owner.siteId || parsed.userId !== owner.userId) return null
    return parsed.version === version ? parseWorkbench(parsed) : null
  }

  async function readCopy(file: string, owner: WorkbenchOwner) {
    const present = localPathPresentSync(file)
    const check = watch(file, present)
    const bytes = await readSafeFileBytes(file, label, maxBytes)
    check()
    if ((bytes !== null) !== present) throw new Error(`${label}暂时无法读取`)
    return { bytes, check, data: decode(bytes, owner) }
  }

  return {
    async read(owner) {
      const file = locate(owner)
      saved.delete(file)
      const current = await readCopy(file, owner)
      // 即使主文件能读，也要确认保存时即将替换的备份不是新版写的。
      const previous = await readCopy(`${file}.previous`, owner)
      current.check()
      const data = current.data ?? previous.data
      if (!data && (current.bytes !== null || previous.bytes !== null)) throw new WorkbenchReadError('DAMAGED')
      saved.set(file, {
        bytes: current.bytes, damaged: current.bytes !== null && !current.data,
        checkCurrent: current.check, checkPrevious: previous.check,
      })
      return data ?? emptyWorkbench()
    },
    async write(owner, data) {
      const file = locate(owner)
      const target = `${file}.previous`
      const bytes = Buffer.from(JSON.stringify({ version, siteId: owner.siteId, userId: owner.userId, ...serializeWorkbench(data) }))
      if (bytes.length > maxBytes) throw new Error(`${label}太大`)
      ensureSafeDataDirectory(path.dirname(file), label)
      // 首次保存允许没有读过，但绝不能盖掉还没读过或上次没能读懂的清单。
      const before = saved.get(file) ?? {
        bytes: null, damaged: false, checkCurrent: watch(file, false), checkPrevious: watch(target, false),
      }
      const check = () => {
        before.checkCurrent()
        before.checkPrevious()
      }
      check()
      if (before.bytes && before.damaged) {
        // 不动唯一能读的上一份。坏文件的原始字节另存成功后，才允许原子替换它。
        const first = `${file}.damaged`
        const archive = localPathPresentSync(first) ? `${first}.${randomUUID()}` : first
        const vacant = watch(archive, false)
        await writeAtomicSafeBinaryFile(archive, before.bytes, label, {
          beforeReplace() {
            check()
            vacant()
          },
        })
      } else if (before.bytes) {
        // 上一份没留成不耽误这一次保存，更早的那份还在。
        const replaced = await writeAtomicSafeBinaryFile(target, before.bytes, label, { beforeReplace: check })
          .then(() => true, () => false)
        if (replaced) before.checkPrevious = watch(target, true)
      }
      await writeAtomicSafeBinaryFile(file, bytes, label, { beforeReplace: check })
      saved.set(file, { bytes, damaged: false, checkCurrent: watch(file, true), checkPrevious: before.checkPrevious })
    },
  }
}
