import path from 'node:path'
import {
  ensureSafeDataDirectory,
  readSafeUtf8File,
  removeSafeDataFile,
  writeAtomicSafeUtf8File,
} from './safe-local-data'
import type { SafeStorageLike } from './account-session-store'
import { isSafeStorageUsable } from './safe-storage-backend'
import { isRecord } from './input-guards'
import { requireAccountRealm, requireRealmUserId, type RealmAccountOwner } from './realm-account'

// Persists the "记住密码" login credential -- the identifier + password the
// user asked the login dialog to keep. Same posture as account-session-store:
// this is the app's OWN login credential, not the relay API Key AGENTS.md's
// "不给 API Key 加密" rule targets, so safeStorage encryption at rest is the
// correct (and already-established) treatment. The plaintext only ever
// crosses IPC on the dedicated account:get-remembered-login channel -- the
// same "explicit reveal channel" pattern config:reveal-api-key set (I3) --
// and both channels are quiet-success in ipc-channel-policy.ts so neither the
// value nor its shape reaches the runtime log (I13).

const CURRENT_VERSION = 1
const MAX_FILE_BYTES = 64 * 1024
const FILE_LABEL = '记住的登录凭据'

export interface PersistedAccountCredentials {
  version: 1
  identifier: string
  password: string
  // Older readers accept extra fields in v1, but rebuild the account vault
  // with just the most recent site for an identifier shared by both sites.
  readonly owner?: RealmAccountOwner
}

function credentialOwner(value: unknown): RealmAccountOwner {
  if (!isRecord(value)) throw new Error('无法确认记住的登录凭据。')
  return { realmId: requireAccountRealm(value.realmId), userId: requireRealmUserId(value.userId) }
}

export function isPersistedAccountCredentials(value: unknown): value is PersistedAccountCredentials {
  if (!isRecord(value)) return false
  if (value.version !== CURRENT_VERSION) return false
  if (typeof value.identifier !== 'string' || value.identifier.length === 0) return false
  if (typeof value.password !== 'string' || value.password.length === 0) return false
  if (value.owner !== undefined) {
    try { credentialOwner(value.owner) } catch { return false }
  }
  return true
}

export function encodePersistedAccountCredentials(
  data: PersistedAccountCredentials,
  storage: Pick<SafeStorageLike, 'encryptString'>,
): string {
  return storage.encryptString(JSON.stringify(data)).toString('base64')
}

// Never throws: a corrupted file, a safeStorage blob written under a
// different OS user/profile, or a malformed payload all collapse to "nothing
// remembered" -- the login dialog just opens empty, same degradation rule as
// the session store.
export function decodePersistedAccountCredentials(
  content: string,
  storage: Pick<SafeStorageLike, 'decryptString'>,
): PersistedAccountCredentials | null {
  try {
    const plainText = storage.decryptString(Buffer.from(content, 'base64'))
    const parsed = JSON.parse(plainText) as unknown
    return isPersistedAccountCredentials(parsed) ? parsed : null
  } catch {
    return null
  }
}

/**
 * Reads/saves/clears the single encrypted credential file under the app's
 * userData directory. Writes and clears share one promise chain for the same
 * reason AccountSessionStore's do: a login-triggered save must never
 * interleave on disk with an "uncheck 记住密码"-triggered clear.
 */
export class AccountCredentialStore {
  private writeQueue: Promise<void> = Promise.resolve()

  constructor(
    private readonly filePath: string,
    private readonly storage: SafeStorageLike,
  ) {}

  async read(purpose: 'login' | 'profile' = 'login'): Promise<PersistedAccountCredentials | null> {
    // Autofill can open empty on failure. The profile must distinguish a
    // missing file from one that exists but could not be checked.
    try {
      if (!isSafeStorageUsable(this.storage)) throw new Error()
      const content = await readSafeUtf8File(this.filePath, FILE_LABEL, MAX_FILE_BYTES)
      if (content === null) return null
      const record = decodePersistedAccountCredentials(content, this.storage)
      if (!record) throw new Error()
      return purpose === 'profile' ? record : { version: record.version, identifier: record.identifier, password: record.password }
    } catch {
      if (purpose === 'profile') throw new Error('暂时无法确认是否已记住密码。')
      return null
    }
  }

  async save(identifier: string, password: string, owner?: RealmAccountOwner): Promise<void> {
    const captured = owner && credentialOwner(owner)
    return this.enqueue(() => this.write({ version: CURRENT_VERSION, identifier, password, owner: captured }))
  }

  /** Only upgrade the exact legacy record that was checked. A queued save or
   * clear wins, even if it used the same identifier on the same site. */
  bindOwner(expected: PersistedAccountCredentials, confirm: () => Promise<RealmAccountOwner | null>): Promise<boolean> {
    return this.enqueue(async () => {
      const owner = await confirm()
      if (!owner) return false
      const current = await this.read('profile')
      if (!current || current.owner || current.identifier !== expected.identifier || current.password !== expected.password) return false
      // A read-only disk must not hide an otherwise verified credential.
      await this.write({ ...current, owner: credentialOwner(owner) }).catch(() => undefined)
      return true
    })
  }

  private async write(record: PersistedAccountCredentials): Promise<void> {
    // 记住密码 stores the account password itself, so a plaintext backend is
    // refused outright rather than downgraded to obfuscation.
    if (!isSafeStorageUsable(this.storage)) return
    const encoded = encodePersistedAccountCredentials(record, this.storage)
    // An upgrade must not turn a readable v1 file into an unreadable one.
    if (encoded.length > MAX_FILE_BYTES || JSON.stringify(decodePersistedAccountCredentials(encoded, this.storage)) !== JSON.stringify(record)) {
      throw new Error('无法安全保存记住的登录凭据。')
    }
    ensureSafeDataDirectory(path.dirname(this.filePath), FILE_LABEL)
    await writeAtomicSafeUtf8File(this.filePath, encoded, FILE_LABEL)
  }

  clear(assertCurrent?: (identifier: string | null, owner?: RealmAccountOwner) => void | Promise<void>): Promise<void> {
    return this.enqueue(async () => {
      // A save already in the queue may replace the credential after the
      // profile checked ownership. Recheck inside the same queue as removal.
      if (assertCurrent) {
        const current = await this.read('profile').catch(() => null)
        await assertCurrent(current?.identifier ?? null, current?.owner)
      }
      await removeSafeDataFile(this.filePath, FILE_LABEL)
    })
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.writeQueue.then(operation, operation)
    this.writeQueue = next.then(() => undefined, () => undefined)
    return next
  }
}
