import path from 'node:path'
import type { SafeStorageLike } from '../account-session-store'
import { isRecord } from '../input-guards'
import { requireAccountRealm, requireRealmUserId, type RealmAccountOwner } from '../realm-account'
import { resolveRelocatedPath } from '../relocated-folders'
import {
  ensureSafeDataDirectory, findReparseComponent, localPathPresentSync, readSafeUtf8File, renameWithTransientRetry,
  writeAtomicSafeUtf8File,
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

/**
 * 一个账号一份的加密文件。里面写着是哪个账号的，对不上不收。
 * 每次保存前把原来能读懂的那份留作上一份：断电、磁盘出错把新的写坏了，还能接着用。
 */
export function createAccountFile(options: AccountFileOptions) {
  const { userDataPath, storage, label, maxBytes } = options
  /** 最近一次读懂或写成的内容（已加密），下一次保存时留作上一份。 */
  const readable = new Map<string, string>()
  const damaged = new Set<string>()
  const newer = new Set<string>()

  function locate(input: RealmAccountOwner): { owner: RealmAccountOwner; file: string } {
    const owner = { realmId: requireAccountRealm(input.realmId), userId: requireRealmUserId(input.userId) }
    const file = path.join(resolveRelocatedPath(userDataPath), 'automations', 'v1', owner.realmId, `user-${owner.userId}`, options.name)
    if (findReparseComponent(file)) throw new Error()
    if (!isSafeStorageUsable(storage)) throw new AutomationStoreError('STORAGE_UNAVAILABLE', options.unavailableMessage)
    return { owner, file }
  }

  function assertNoLink(file: string): void {
    if (findReparseComponent(file)) throw new Error()
  }

  function writePrevious(file: string, content: string): Promise<void> {
    const target = `${file}.previous`
    return writeAtomicSafeUtf8File(target, content, label, { beforeReplace: () => assertNoLink(target) })
  }

  /** 读不懂的是 null。更新版本写的不算坏，报错，不能拿旧的盖掉它。 */
  function decode<T>(file: string, content: string, owner: RealmAccountOwner, parse: (value: Record<string, unknown>) => T | null): T | null {
    let parsed: unknown
    try {
      parsed = JSON.parse(storage.decryptString(Buffer.from(content, 'base64')))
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
     * 这以后再 write，就是从新的内容开始，坏的那份挪到一边。更新版本写的报 STORAGE_NEWER，读到以前不许写。
     */
    async read<T>(input: RealmAccountOwner, parse: (value: Record<string, unknown>) => T | null): Promise<AccountFileContent<T> | null> {
      try {
        const { owner, file } = locate(input)
        newer.delete(file)
        const content = await readSafeUtf8File(file, label, maxBytes)
        if (content === null && localPathPresentSync(file)) throw new Error()
        const value = content === null ? null : decode(file, content, owner, parse)
        if (content !== null && value !== null) {
          readable.set(file, content)
          damaged.delete(file)
          return { value, restored: false }
        }
        const previous = await readSafeUtf8File(`${file}.previous`, label, maxBytes)
        if (previous === null && localPathPresentSync(`${file}.previous`)) throw new Error()
        if (previous === null && content === null) return null
        // 上一份解得开，说明系统的安全存储是好的，坏的确实是那一份。
        const restored = previous === null ? null : decode(file, previous, owner, parse)
        if (previous === null || restored === null) {
          if (!isStorageWorking()) throw new Error()
          damaged.add(file)
          throw new AutomationStoreError('STORAGE_DAMAGED', options.readFailedMessage)
        }
        readable.set(file, previous)
        if (content === null) damaged.delete(file)
        else damaged.add(file)
        return { value: restored, restored: true }
      } catch (error) {
        return fail(error, options.readFailedMessage)
      }
    },
    /** 把上一份也换成现在这份。客户刚停用、删掉的，以后从上一份恢复时不能又冒出来。 */
    async refreshPrevious(input: RealmAccountOwner): Promise<void> {
      try {
        const { file } = locate(input)
        const content = readable.get(file)
        if (content === undefined || damaged.has(file)) throw new Error()
        await writePrevious(file, content)
      } catch (error) {
        fail(error, options.writeFailedMessage)
      }
    },
    async write(input: RealmAccountOwner, value: object): Promise<void> {
      try {
        const { owner, file } = locate(input)
        if (newer.has(file)) throw new AutomationStoreError('STORAGE_NEWER', options.newerMessage)
        const text = JSON.stringify({ version, realmId: owner.realmId, userId: owner.userId, ...value })
        const content = storage.encryptString(text).toString('base64')
        if (content.length > maxBytes) throw new Error()
        ensureSafeDataDirectory(path.dirname(file), label)
        if (damaged.has(file)) {
          // 坏的那份挪到一边留着，不盖掉，以后还有机会找回。只剩上一份的，留上一份。
          const broken = [file, `${file}.previous`].find(localPathPresentSync)
          if (broken) await renameWithTransientRetry(broken, `${file}.damaged`, () => assertNoLink(broken))
          damaged.delete(file)
        }
        const previous = readable.get(file)
        // 上一份没留成不耽误这一次保存，更早的那份还在。
        if (previous !== undefined) await writePrevious(file, previous).catch(() => undefined)
        await writeAtomicSafeUtf8File(file, content, label, { beforeReplace: () => assertNoLink(file) })
        readable.set(file, content)
      } catch (error) {
        fail(error, options.writeFailedMessage)
      }
    },
  }
}
