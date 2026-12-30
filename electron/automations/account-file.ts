import { randomUUID } from 'node:crypto'
import path from 'node:path'
import type { SafeStorageLike } from '../account-session-store'
import { isRecord } from '../input-guards'
import { requireAccountRealm, requireRealmUserId, type RealmAccountOwner } from '../realm-account'
import { resolveRelocatedPath } from '../relocated-folders'
import {
  createUnchangedFileCheck, ensureSafeDataDirectory, findReparseComponent, localPathPresentSync, readSafeFileBytes,
  writeAtomicSafeBinaryFile,
} from '../safe-local-data'
import { isSafeStorageUsable } from '../safe-storage-backend'

export class AutomationStoreError extends Error {
  /**
   * STORAGE_DAMAGED：两份都确定解不开了，再读多少次也一样。只是一时打不开的不算。
   * STORAGE_NEWER：更新版本的星芒写的，没坏，更新以后就能读。
   */
  constructor(readonly code: 'STORAGE_UNAVAILABLE' | 'STORAGE_FAILED' | 'STORAGE_DAMAGED' | 'STORAGE_NEWER', message: string) {
    super(message)
  }
}

export interface AccountFileOptions {
  readonly userDataPath: string
  readonly storage: SafeStorageLike
  readonly name: string
  readonly maxBytes: number
  readonly label: string
  readonly unavailableMessage: string
  readonly readFailedMessage: string
  readonly newerMessage: string
  readonly writeFailedMessage: string
}

export interface AccountFileContent<T> {
  readonly value: T
  /** 原来那份坏了或者不见了，这是再上一次保存的，可能少了最后一次改动。 */
  readonly restored: boolean
}

const version = 1

interface FileCopy {
  readonly bytes: Buffer | null
  readonly unchanged: () => void
  readonly damaged?: boolean
}

interface FilePair {
  current: FileCopy
  previous: FileCopy
}

/**
 * 一个账号一份的加密文件。里面写着是哪个账号的，对不上不收。
 * 每次保存前把原来能读懂的那份留作上一份：断电、磁盘出错把新的写坏了，还能接着用。
 */
export function createAccountFile(options: AccountFileOptions) {
  const { userDataPath, storage, label, maxBytes } = options
  const files = new Map<string, FilePair>()
  const newer = new Set<string>()

  function locate(input: RealmAccountOwner): { owner: RealmAccountOwner; file: string } {
    const owner = { realmId: requireAccountRealm(input.realmId), userId: requireRealmUserId(input.userId) }
    const file = path.join(resolveRelocatedPath(userDataPath), 'automations', 'v1', owner.realmId, `user-${owner.userId}`, options.name)
    if (findReparseComponent(file)) throw new Error()
    if (!isSafeStorageUsable(storage)) throw new AutomationStoreError('STORAGE_UNAVAILABLE', options.unavailableMessage)
    return { owner, file }
  }

  /** 从读取到替换（含每次重试）都必须是原来那份。客户可能已经找回旧文件，或用新版本保存过。 */
  function watch(file: string, present: boolean): () => void {
    const check = createUnchangedFileCheck(file, label)
    const unchanged = () => {
      if (findReparseComponent(file) || check() !== present || (!present && localPathPresentSync(file))) throw new Error()
    }
    unchanged()
    return unchanged
  }

  async function readCopy(file: string): Promise<FileCopy> {
    const present = localPathPresentSync(file)
    const unchanged = watch(file, present)
    const bytes = await readSafeFileBytes(file, label, maxBytes)
    unchanged()
    if ((bytes !== null) !== present) throw new Error()
    return { bytes, unchanged }
  }

  function checkPair(pair: FilePair): void {
    pair.current.unchanged()
    pair.previous.unchanged()
  }

  async function replace(file: string, bytes: Buffer, beforeReplace: () => void): Promise<FileCopy> {
    await writeAtomicSafeBinaryFile(file, bytes, label, { beforeReplace })
    return { bytes, unchanged: watch(file, true) }
  }

  async function saveBackup(target: string, bytes: Buffer, beforeReplace: () => void): Promise<void> {
    await writeAtomicSafeBinaryFile(target, bytes, label, { beforeReplace })
    if (!(await readCopy(target)).bytes?.equals(bytes)) throw new Error()
  }

  async function keepBackup(target: string, bytes: Buffer): Promise<void> {
    const older = await readCopy(target)
    // 上一次可能是留好备份以后才写失败的，重试时不再复制相同的档案。
    if (older.bytes?.equals(bytes)) return
    if (older.bytes) {
      const archive = `${target}.${randomUUID()}`
      await saveBackup(archive, older.bytes, watch(archive, false))
    }
    await saveBackup(target, bytes, older.unchanged)
  }

  /** 原件留在原处直到新文件写成。旧系统账号加密的文件也会解不开，主、副及历次备份都要保留原字节。 */
  async function keepDamaged(file: string, pair: FilePair): Promise<void> {
    const current = pair.current.damaged ? pair.current.bytes : null
    const previous = pair.previous.damaged ? pair.previous.bytes : null
    const latest = current ?? previous
    if (latest) await keepBackup(`${file}.damaged`, latest)
    if (current && previous) await keepBackup(`${file}.damaged.previous`, previous)
  }

  async function writePrevious(file: string, pair: FilePair, bytes: Buffer): Promise<void> {
    pair.previous = await replace(`${file}.previous`, bytes, () => checkPair(pair))
  }

  /** 读不懂的是 null。更新版本写的不算坏，报错，不能拿旧的盖掉它。 */
  function decode<T>(file: string, copy: FileCopy, owner: RealmAccountOwner, parse: (value: Record<string, unknown>) => T | null): T | null {
    if (copy.bytes === null) return null
    let parsed: unknown
    try {
      parsed = JSON.parse(storage.decryptString(Buffer.from(copy.bytes.toString('utf8'), 'base64')))
    } catch {
      return null
    }
    if (!isRecord(parsed)) return null
    // 先看版本再看别的：新版本里账号写在哪、写成什么样，这一版说不准，对不上也不能说成坏了。
    if (typeof parsed.version === 'number' && parsed.version > version) {
      newer.add(file)
      throw new AutomationStoreError('STORAGE_NEWER', options.newerMessage)
    }
    if (parsed.realmId !== owner.realmId || parsed.userId !== owner.userId) return null
    return parsed.version === version ? parse(parsed) : null
  }

  /** 解不开也可能是系统的安全存储这会儿不好用。现存现取一次是好的，才敢说是文件坏了。 */
  function isStorageWorking(): boolean {
    try {
      return storage.decryptString(storage.encryptString('ok')) === 'ok'
    } catch {
      return false
    }
  }

  function fail(error: unknown, message: string): never {
    // 系统和 JSON 的报错里会带路径和内容，只放行自己写的那几句。
    if (error instanceof AutomationStoreError) throw error
    throw new AutomationStoreError('STORAGE_FAILED', message)
  }

  return {
    /**
     * 还没有这份文件是 null；只是一时打不开的报错，不拿旧的顶替。两份都解不开的报 STORAGE_DAMAGED，
     * 这以后再 write，就是从新的内容开始，坏的留一份备份。更新版本写的报 STORAGE_NEWER，读到以前不许写。
     */
    async read<T>(input: RealmAccountOwner, parse: (value: Record<string, unknown>) => T | null): Promise<AccountFileContent<T> | null> {
      try {
        const { owner, file } = locate(input)
        files.delete(file)
        newer.delete(file)
        const current = await readCopy(file)
        const value = decode(file, current, owner, parse)
        // 即使主档能读，下一次保存也会改上一份，得先确认那一份不是新版本写的。
        const previous = await readCopy(`${file}.previous`)
        const restored = decode(file, previous, owner, parse)
        current.unchanged()
        const empty = current.bytes === null && previous.bytes === null
        if (!empty && value === null && restored === null && !isStorageWorking()) throw new Error()
        files.set(file, {
          current: { ...current, damaged: value === null && current.bytes !== null },
          previous: { ...previous, damaged: restored === null && previous.bytes !== null },
        })
        if (value !== null) return { value, restored: false }
        if (restored !== null) return { value: restored, restored: true }
        if (empty) return null
        throw new AutomationStoreError('STORAGE_DAMAGED', options.readFailedMessage)
      } catch (error) {
        return fail(error, options.readFailedMessage)
      }
    },
    /** 把上一份也换成现在这份。客户刚停用、删掉的，以后从上一份恢复时不能又冒出来。 */
    async refreshPrevious(input: RealmAccountOwner): Promise<void> {
      try {
        const { file } = locate(input)
        const pair = files.get(file)
        if (!pair || pair.current.damaged || !pair.current.bytes) throw new Error()
        checkPair(pair)
        await keepDamaged(file, pair)
        await writePrevious(file, pair, pair.current.bytes)
      } catch (error) {
        fail(error, options.writeFailedMessage)
      }
    },
    async write(input: RealmAccountOwner, value: object): Promise<void> {
      try {
        const { owner, file } = locate(input)
        if (newer.has(file)) throw new AutomationStoreError('STORAGE_NEWER', options.newerMessage)
        const text = JSON.stringify({ version, realmId: owner.realmId, userId: owner.userId, ...value })
        const content = Buffer.from(storage.encryptString(text).toString('base64'))
        if (content.length > maxBytes) throw new Error()
        ensureSafeDataDirectory(path.dirname(file), label)
        // 初次写入可以没有 read，但不能覆盖尚未读过的任何一份。
        const pair: FilePair = files.get(file) ?? {
          current: { bytes: null, unchanged: watch(file, false) },
          previous: { bytes: null, unchanged: watch(`${file}.previous`, false) },
        }
        checkPair(pair)
        await keepDamaged(file, pair)
        if (pair.current.bytes && !pair.current.damaged) {
          // 上一份没留成不耽误这一次保存；用上一份恢复时，不触碰唯一能读的那份。
          await writePrevious(file, pair, pair.current.bytes).catch(() => undefined)
        }
        pair.current = await replace(file, content, () => checkPair(pair))
        files.set(file, pair)
        // 两份都坏了，主档写成之后才把上一份也换掉，避免换回原系统账号时又用旧清单授权。
        if (pair.previous.damaged) await writePrevious(file, pair, content).catch(() => undefined)
      } catch (error) {
        fail(error, options.writeFailedMessage)
      }
    },
  }
}
