import { randomUUID } from 'node:crypto'
import path from 'node:path'
import type { SafeStorageLike } from './account-session-store'
import { deepSeekKeyMessages, normalizeDeepSeekKey } from './deepseek-platform'
import { isRealmRecord, requireAccountRealm, requireRealmUserId, type RealmAccountOwner } from './realm-account'
import { resolveRelocatedPath } from './relocated-folders'
import {
  ensureSafeDataDirectory, findReparseComponent, localPathPresentSync, readSafeUtf8File,
  readSafeUtf8FileSync, removeSafeDataFileSync, writeAtomicSafeUtf8File,
} from './safe-local-data'
import { isSafeStorageUsable } from './safe-storage-backend'

export type HarnessBillingSource = 'xingmang-account' | 'customer-own-credential'

export interface HarnessAccountStatus {
  readonly source: HarnessBillingSource
  readonly ownKeyConfigured: boolean
}

type IsCurrent = () => boolean

export interface HarnessAccountStore {
  getStatus(owner: RealmAccountOwner, isCurrent: IsCurrent): Promise<HarnessAccountStatus>
  saveOwnKey(owner: RealmAccountOwner, apiKey: string, isCurrent: IsCurrent): Promise<HarnessAccountStatus>
  removeOwnKey(owner: RealmAccountOwner, isCurrent: IsCurrent): Promise<HarnessAccountStatus>
  selectSource(owner: RealmAccountOwner, source: HarnessBillingSource, isCurrent: IsCurrent): Promise<HarnessAccountStatus>
  /** Main-process only. Capture a generation, never a copy of the key, when opening a session. */
  getOwnKeyRevision(owner: RealmAccountOwner, isCurrent: IsCurrent): Promise<string | null>
  readOwnKey(owner: RealmAccountOwner, isCurrent: IsCurrent, revision: string | null): Promise<string | null>
}

interface AccountRecord extends RealmAccountOwner {
  readonly version: 1
  readonly source: HarnessBillingSource
  readonly ownKey: string | null
  readonly revision: string | null
}

const label = 'DeepSeek 账号设置'
const maxBytes = 64 * 1024

// Only errors constructed here can reach the caller. Native and JSON errors may include secrets.
class StoreError extends Error {}

function assertCurrent(isCurrent: IsCurrent): void {
  if (isCurrent() !== true) throw new StoreError('账号刚刚切换，请重试')
}

function assertSecureStorage(storage: SafeStorageLike): void {
  if (!isSafeStorageUsable(storage)) throw new StoreError('系统安全存储不可用，请检查后重试。')
}

function isSource(value: unknown): value is HarnessBillingSource {
  return value === 'xingmang-account' || value === 'customer-own-credential'
}

function status(record: AccountRecord): HarnessAccountStatus {
  return { source: record.source, ownKeyConfigured: record.ownKey !== null }
}

function decode(content: string, owner: RealmAccountOwner, storage: SafeStorageLike): AccountRecord {
  assertSecureStorage(storage)
  const bytes = Buffer.from(content, 'base64')
  if (!bytes.length || bytes.toString('base64') !== content) throw new Error()
  const text = storage.decryptString(bytes)
  if (Buffer.byteLength(text) > maxBytes) throw new Error()
  const parsed: unknown = JSON.parse(text)
  if (!isRealmRecord(parsed) || parsed.version !== 1 || parsed.realmId !== owner.realmId || parsed.userId !== owner.userId
    || !isSource(parsed.source) || (parsed.ownKey !== null
      && (typeof parsed.ownKey !== 'string' || normalizeDeepSeekKey(parsed.ownKey) !== parsed.ownKey))) throw new Error()
  if ((parsed.ownKey === null) !== (parsed.revision === null)
    || (parsed.revision !== null && (typeof parsed.revision !== 'string'
      || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(parsed.revision)))) {
    throw new Error()
  }
  const record: AccountRecord = { version: 1, ...owner, source: parsed.source, ownKey: parsed.ownKey, revision: parsed.revision }
  // This is a private versioned format. Never rewrite a newer, ambiguous or extended payload.
  if (JSON.stringify(record) !== text) throw new Error()
  return record
}

function encode(record: AccountRecord, storage: SafeStorageLike): string {
  assertSecureStorage(storage)
  const text = JSON.stringify(record)
  const bytes = storage.encryptString(text)
  const content = bytes.toString('base64')
  if (!content || content.length > maxBytes || storage.decryptString(bytes) !== text) throw new Error()
  return content
}

function assertPrivatePath(file: string): void {
  // userData itself can be relocated. A link *inside* the vault must never redirect it to
  // another account, an external Harness home or a directory searchable by the workbench.
  if (findReparseComponent(file)) throw new Error()
}

function assertSnapshot(file: string, expected: string | null): void {
  assertPrivatePath(file)
  if (readSafeUtf8FileSync(file, label, maxBytes) !== expected || (expected === null && localPathPresentSync(file))) {
    throw new StoreError('DeepSeek 账号设置已变化，请重试。')
  }
}

/** The caller serializes operations with account changes and captures the lease before queueing. */
export function createHarnessAccountStore({ userDataPath, storage }: {
  userDataPath: string
  storage: SafeStorageLike
}): HarnessAccountStore {
  if (typeof userDataPath !== 'string' || !path.isAbsolute(userDataPath) || userDataPath.includes('\0')
    || (process.platform === 'win32' && !/^[A-Za-z]:[\\/]/.test(userDataPath))) throw new StoreError('应用数据目录无效')

  async function access<T>(
    input: RealmAccountOwner,
    isCurrent: IsCurrent,
    result: (record: AccountRecord) => T,
    change?: (record: AccountRecord) => AccountRecord,
  ): Promise<T> {
    try {
      const owner = { realmId: requireAccountRealm(input.realmId), userId: requireRealmUserId(input.userId) }
      assertCurrent(isCurrent)
      const file = path.join(resolveRelocatedPath(userDataPath), 'harness-accounts', 'v1', owner.realmId, `user-${owner.userId}`, 'account.dat')
      assertPrivatePath(file)
      const previous = await readSafeUtf8File(file, label, maxBytes)
      assertCurrent(isCurrent)
      // Windows can report ENOENT for a file in place of a parent directory.
      if (previous === null && localPathPresentSync(file)) throw new Error()
      const record: AccountRecord = previous === null
        ? { version: 1, ...owner, source: 'xingmang-account', ownKey: null, revision: null }
        : decode(previous, owner, storage)
      assertCurrent(isCurrent)
      const next = change ? change(record) : record
      if (next.source === record.source && next.ownKey === record.ownKey) return result(record)

      // Source and credential commit together. The old encrypted bytes are the rollback
      // copy, kept only until verification so revocation leaves no key in a backup file.
      const replacement = encode(next, storage)
      assertCurrent(isCurrent)
      assertPrivatePath(file)
      ensureSafeDataDirectory(path.dirname(file), label)
      await writeAtomicSafeUtf8File(file, replacement, label, {
        beforeReplace() {
          assertSnapshot(file, previous)
          assertSecureStorage(storage)
          assertCurrent(isCurrent)
        },
      })
      try {
        assertSnapshot(file, replacement)
        assertCurrent(isCurrent)
      } catch (error) {
        // Never roll back over another writer's record, even if the lease just expired.
        assertSnapshot(file, replacement)
        if (previous === null) removeSafeDataFileSync(file, label)
        else await writeAtomicSafeUtf8File(file, previous, label, { beforeReplace: () => assertSnapshot(file, replacement) })
        throw error
      }
      return result(next)
    } catch (error) {
      if (error instanceof StoreError) throw error
      throw new StoreError('无法安全读取或保存 DeepSeek 账号设置，请检查后重试。')
    }
  }

  return {
    getStatus: (owner, isCurrent) => access(owner, isCurrent, status),
    getOwnKeyRevision: (owner, isCurrent) => access(owner, isCurrent, (record) => record.revision),
    readOwnKey: (owner, isCurrent, revision) => access(owner, isCurrent, (record) => {
      if (record.revision !== revision) throw new StoreError('本次 DeepSeek 授权已失效，请重新打开对话')
      return record.ownKey
    }),
    saveOwnKey: (owner, apiKey, isCurrent) => access(owner, isCurrent, status, (record) => {
      const ownKey = typeof apiKey === 'string' && apiKey.length <= 4096 ? normalizeDeepSeekKey(apiKey) : null
      if (!ownKey) throw new StoreError(deepSeekKeyMessages.format)
      return ownKey === record.ownKey ? record : { ...record, ownKey, revision: randomUUID() }
    }),
    removeOwnKey: (owner, isCurrent) => access(owner, isCurrent, status, (record) => ({ ...record, ownKey: null, revision: null })),
    selectSource: (owner, source, isCurrent) => access(owner, isCurrent, status, (record) => {
      if (!isSource(source)) throw new StoreError('请选择收费来源。')
      if (source === 'customer-own-credential' && !record.ownKey) throw new StoreError(deepSeekKeyMessages.empty)
      return { ...record, source }
    }),
  }
}
