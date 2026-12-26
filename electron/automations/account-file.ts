import path from 'node:path'
import type { SafeStorageLike } from '../account-session-store'
import { isRecord } from '../input-guards'
import { requireAccountRealm, requireRealmUserId, type RealmAccountOwner } from '../realm-account'
import { resolveRelocatedPath } from '../relocated-folders'
import {
  ensureSafeDataDirectory, findReparseComponent, localPathPresentSync, readSafeUtf8File, writeAtomicSafeUtf8File,
} from '../safe-local-data'
import { isSafeStorageUsable } from '../safe-storage-backend'

export class AutomationStoreError extends Error {
  constructor(readonly code: 'STORAGE_UNAVAILABLE' | 'STORAGE_FAILED', message: string) {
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
  readonly writeFailedMessage: string
}

/** 一个账号一份的加密文件。里面写着是哪个账号的，对不上不收。 */
export function createAccountFile(options: AccountFileOptions) {
  const { userDataPath, storage, label, maxBytes } = options

  function locate(input: RealmAccountOwner): { owner: RealmAccountOwner; file: string } {
    const owner = { realmId: requireAccountRealm(input.realmId), userId: requireRealmUserId(input.userId) }
    const file = path.join(resolveRelocatedPath(userDataPath), 'automations', 'v1', owner.realmId, `user-${owner.userId}`, options.name)
    if (findReparseComponent(file)) throw new Error()
    if (!isSafeStorageUsable(storage)) throw new AutomationStoreError('STORAGE_UNAVAILABLE', options.unavailableMessage)
    return { owner, file }
  }

  function fail(error: unknown, message: string): never {
    // 系统和 JSON 的报错里会带路径和内容，只放行自己写的那几句。
    if (error instanceof AutomationStoreError) throw error
    throw new AutomationStoreError('STORAGE_FAILED', message)
  }

  return {
    /** 还没有这份文件是 null；有但读不懂的报错。 */
    async read<T>(input: RealmAccountOwner, parse: (value: Record<string, unknown>) => T | null): Promise<T | null> {
      try {
        const { owner, file } = locate(input)
        const content = await readSafeUtf8File(file, label, maxBytes)
        if (content === null) {
          if (localPathPresentSync(file)) throw new Error()
          return null
        }
        const parsed: unknown = JSON.parse(storage.decryptString(Buffer.from(content, 'base64')))
        if (!isRecord(parsed) || parsed.version !== 1 || parsed.realmId !== owner.realmId || parsed.userId !== owner.userId) throw new Error()
        const value = parse(parsed)
        if (value === null) throw new Error()
        return value
      } catch (error) {
        return fail(error, options.readFailedMessage)
      }
    },
    async write(input: RealmAccountOwner, value: object): Promise<void> {
      try {
        const { owner, file } = locate(input)
        const text = JSON.stringify({ version: 1, realmId: owner.realmId, userId: owner.userId, ...value })
        const content = storage.encryptString(text).toString('base64')
        if (content.length > maxBytes) throw new Error()
        ensureSafeDataDirectory(path.dirname(file), label)
        await writeAtomicSafeUtf8File(file, content, label, {
          beforeReplace() {
            if (findReparseComponent(file)) throw new Error()
          },
        })
      } catch (error) {
        fail(error, options.writeFailedMessage)
      }
    },
  }
}
