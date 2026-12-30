import { createHash, randomUUID } from 'node:crypto'
import {
  accountRealms, isRealmRecord, parseRealmSavedAccount, realmAccountSummary, realmOwnerKey, RealmAccountError,
  requireAccountRealm, requireRealmUserId,
  type AccountRealmId, type RealmAccountOwner, type RealmAccountSummary, type RealmCredential, type RealmSavedAccount,
} from './realm-account'
import { classifyStorageFailure } from './startup-failure'

const maxFileBytes = 512 * 1024
const maxPlaintextBytes = 320 * 1024
// 每一种账号各自最多存这么多。两套包（星芒站、历史站）共用本机这一份账号库，切换列表只列本套那一种
// （#2290）：以前合起来算 16 个，满了报「已满」，占名额的另一种账号在列表里看不到、照提示删不掉
// （0.2.27 发版前复查第 2 块第 8 条）。注意 0.2.27 以前的版本只认合计 16 个以内的库：两种合起来存过
// 16 个以上，再回到旧版（撤回某一版时会退回去）会当成读不出、要重新登录一次，库留一份 .unreadable 备份。
const maxAccounts = 16
const maxStoredAccounts = maxAccounts * Object.keys(accountRealms).length
const maxLoginHints = 64

function exceedsRealmLimit(accounts: readonly RealmAccountOwner[]): boolean {
  const counts = new Map<AccountRealmId, number>()
  for (const account of accounts) counts.set(account.realmId, (counts.get(account.realmId) ?? 0) + 1)
  return [...counts.values()].some((count) => count > maxAccounts)
}

function assertRoomForAccount(others: readonly RealmAccountOwner[], realmId: AccountRealmId): void {
  if (others.filter(entry => entry.realmId === realmId).length >= maxAccounts) throw new RealmAccountError('ACCOUNT_LIMIT')
}

/** Inject safeStorage and safe-local-data here; never supply unbounded raw fs writes. */
export interface RealmVaultStorage {
  isEncryptionAvailable(): boolean
  encryptString(plaintext: string): Uint8Array
  decryptString(ciphertext: Uint8Array): string
  read(): Promise<string | null>
  /** Must atomically replace the file or reject with the original file intact. */
  writeAtomic(ciphertext: string): Promise<void>
  /** Preserve the exact failed ciphertext before replacing it; reject if it changed. */
  recoverAtomic?(expectedCiphertext: string, replacementCiphertext: string, reason: RealmVaultRecoveryReason): Promise<void>
}

export type RealmVaultFailureStage = 'availability' | 'read' | 'decode' | 'decrypt' | 'parse' | 'validate'
  | 'encrypt' | 'verify' | 'write' | 'recover'

/**
 * 点登录时可以留一份备份、换成空库的几种「读不懂」（DM-2）：decode 是文件本身坏了（空的、截断、
 * 被别的程序改过、坏道读出乱码），decrypt 是钥匙丢了或密文被改，parse 是解得开、却连一份 JSON
 * 文档都不是。validate 不在里面：解得开、是 JSON、只是版本或字段认不出，多半是退回旧版读到了
 * 新版写的库，清掉它客户升回去以后账号也没了。读不到文件（权限、链接、大小）同样不算。
 */
export type RealmVaultRecoveryReason = Extract<RealmVaultFailureStage, 'decode' | 'decrypt' | 'parse'>

function isRealmVaultRecoveryReason(stage: RealmVaultFailureStage): stage is RealmVaultRecoveryReason {
  return stage === 'decode' || stage === 'decrypt' || stage === 'parse'
}

// The OS key store itself refused, as opposed to the file being unreadable. On
// macOS this is a denied or dismissed keychain prompt: Chromium keeps the key
// missing for the rest of the run and asks again on the next launch, so the
// login box tells the customer to relaunch and click "Always Allow". A lost key
// with a working keychain fails at 'decrypt' and is recovered on login instead.
const keyStoreRefusedStages: readonly RealmVaultFailureStage[] = ['availability', 'encrypt', 'verify']
// 渲染层 features/auth/state.ts 按「系统加密服务没有放行」认这句：这个模块带 node:crypto，
// 那边值导入不了，只能按字面认（有意重复）。前半句照旧是 STORAGE 那句，认不出的地方仍按存储不可用处理。
export const realmVaultKeyStoreRefusedMessage = '账号安全存储不可用：系统加密服务没有放行，原记录未修改'
// 系统盘满了写不进去（数据和迁移 DM-4）：以前跟别的写失败一样只剩 stage=write，登录框叫客户重开、找客服，
// 日志里也看不出是盘满。渲染层按「账号安全存储不可用：磁盘空间不足」认这句（同上，有意重复）。
export const realmVaultDiskFullMessage = '账号安全存储不可用：磁盘空间不足，原记录未修改'

/**
 * Stage only: native errors/JSON parse failures can contain credential material.
 * A write that failed for lack of disk space keeps just that one bit, never the
 * native error itself.
 */
export class RealmVaultStorageError extends RealmAccountError {
  constructor(readonly stage: RealmVaultFailureStage, readonly diskFull = false) {
    super('STORAGE')
    if (keyStoreRefusedStages.includes(stage)) this.message = realmVaultKeyStoreRefusedMessage
    else if (diskFull) this.message = realmVaultDiskFullMessage
  }
}

interface VaultDocument {
  readonly version: 2
  readonly activeId: string | null
  readonly accounts: readonly RealmSavedAccount[]
  // 恢复被拒的账号可能已从 accounts 移除。只留调度需要的账号范围，不留另一份登录信息。
  readonly expiredScheduleScopes?: readonly string[]
  readonly legacyMigrated?: boolean
  readonly loginHints?: readonly LoginHint[]
  // Keep loginHints unique by identifier for older clients and login routing.
  // Only a shared identifier needs a second, site-specific ownership record.
  readonly otherRealmLoginHints?: readonly LoginHint[]
}

interface LoginHint extends RealmAccountOwner {
  readonly identifier: string
}
export interface RealmLoginHintSummary {
  readonly identifier: string
  readonly realmId: AccountRealmId
}

export interface RealmAccountVault {
  /** Present only on createSessionRealmAccountVault: nothing outlives this run. */
  readonly sessionOnly?: true
  /** Explicit signed-out login recovery only; ordinary reads never reset accounts. */
  recoverUnreadable(): Promise<boolean>
  list(): Promise<RealmAccountSummary[]>
  active(): Promise<RealmSavedAccount | null>
  /** 'activate' 同时核对新增账号有没有位置，不预留；提交时仍由 activate 在同一次写入里复核。 */
  get(owner: RealmAccountOwner, purpose?: 'activate'): Promise<RealmSavedAccount | null>
  /** Only a committed activation consumes this owner's pending schedule marker. */
  activate(account: RealmSavedAccount, identifier?: string): Promise<'skip-catch-up' | void>
  expireSession(owner: RealmAccountOwner, record: 'remove' | 'keep'): Promise<void>
  /** Routing preference only; this must never restore credentials or authenticate. */
  preferredLoginSite(identifier: string): Promise<'solov' | 'solov-api' | null>
  latestLoginHint(): Promise<RealmLoginHintSummary | null>
  /** Without a realm this is the last successful login. A scoped lookup never falls back to the other site. */
  loginHintOwner(identifier: string, realmId?: AccountRealmId): Promise<RealmAccountOwner | null>
  /** Refresh credentials in place. Never create a record or change activeId. */
  updateSession(account: RealmSavedAccount): Promise<void>
  /**
   * Save a refreshed credential only over the one its session presented to
   * the server. A record that now holds anything else belongs to a newer
   * login of the same owner (the user signed in again while a late refresh
   * was in flight); that login wins and the record is left untouched. Other
   * fields are kept. Never creates a record or changes activeId.
   */
  rotateCredential(owner: RealmAccountOwner, expected: RealmCredential, next: RealmCredential): Promise<RealmCredentialRotation>
  signOut(owner?: RealmAccountOwner): Promise<void>
  forget(owner: RealmAccountOwner): Promise<void>
  importLegacy(accounts: readonly unknown[]): Promise<number>
  migrateLegacy(accounts: readonly unknown[], active?: unknown): Promise<number>
  hasMigratedLegacy(): Promise<boolean>
}

/** saved：记录里现在就是新凭据；absent：这个账号已不在本机；superseded：记录已换成别的登录，没动。 */
export type RealmCredentialRotation = 'saved' | 'absent' | 'superseded'

function captureRealmCredential(value: RealmCredential): RealmCredential {
  return value.kind === 'new-api' ? Object.freeze({ kind: 'new-api', cookies: Object.freeze([...value.cookies]) })
    : Object.freeze({ kind: 'sub2api', accessToken: value.accessToken, refreshToken: value.refreshToken, expiresAt: value.expiresAt })
}

function sameRealmCredential(left: RealmCredential, right: RealmCredential): boolean {
  if (left.kind === 'new-api' && right.kind === 'new-api') {
    return left.cookies.length === right.cookies.length && left.cookies.every((cookie, index) => cookie === right.cookies[index])
  }
  if (left.kind === 'sub2api' && right.kind === 'sub2api') {
    return left.accessToken === right.accessToken && left.refreshToken === right.refreshToken && left.expiresAt === right.expiresAt
  }
  return false
}

/** Namespace for every new store/cache. No raw ID or origin can become a path component. */
export function realmStorageScope(owner: RealmAccountOwner): string {
  return createHash('sha256').update(realmOwnerKey(owner), 'utf8').digest('hex')
}

/** Email login aliases are case-insensitive; ordinary usernames retain case. */
export function normalizeRealmLoginIdentifier(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 256
    || /[\u0000-\u001f\u007f]/.test(value)) throw new RealmAccountError('INVALID')
  const identifier = value.trim()
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(identifier) ? identifier.toLowerCase() : identifier
}

function parseLoginHints(value: unknown): readonly LoginHint[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.length > maxLoginHints) throw new RealmAccountError('INVALID')
  const hints = value.map((entry: unknown) => {
    if (!isRealmRecord(entry) || Object.keys(entry).some((key) => !['identifier', 'realmId', 'userId'].includes(key))) throw new RealmAccountError('INVALID')
    const identifier = normalizeRealmLoginIdentifier(entry.identifier)
    if (identifier !== entry.identifier) throw new RealmAccountError('INVALID')
    return Object.freeze({ identifier, realmId: requireAccountRealm(entry.realmId), userId: requireRealmUserId(entry.userId) })
  })
  if (new Set(hints.map((hint) => hint.identifier)).size !== hints.length) throw new RealmAccountError('INVALID')
  return Object.freeze(hints)
}

function parseExpiredScheduleScopes(value: unknown): readonly string[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.some(scope => typeof scope !== 'string' || !/^[a-f0-9]{64}$/.test(scope))
    || new Set(value).size !== value.length) throw new RealmAccountError('INVALID')
  return value
}

function withoutSession(data: VaultDocument, id: string | null): VaultDocument {
  return { ...data, legacyMigrated: true, activeId: data.activeId === id ? null : data.activeId,
    accounts: data.accounts.filter((entry) => realmOwnerKey(entry) !== id) }
}

function recordLoginHint(data: VaultDocument, next: LoginHint): Pick<VaultDocument, 'loginHints' | 'otherRealmLoginHints'> {
  const hints = data.loginHints ?? []
  const loginHints = [...hints.filter(hint => hint.identifier !== next.identifier), next].slice(-maxLoginHints)
  // A change of site swaps the two owners. Updating the same site replaces
  // only that owner. Eviction removes both records for the identifier.
  const others = new Map(data.otherRealmLoginHints?.map(hint => [hint.identifier, hint]))
  const previous = hints.find(hint => hint.identifier === next.identifier)
  if (previous && previous.realmId !== next.realmId) others.set(next.identifier, previous)
  const otherRealmLoginHints = loginHints.flatMap(hint => others.get(hint.identifier) ?? [])
  return { loginHints, otherRealmLoginHints: otherRealmLoginHints.length ? otherRealmLoginHints : undefined }
}

/** Historical records may only migrate into xm; unknown origins are never guessed. */
export function migrateLegacySavedAccount(value: unknown): RealmSavedAccount {
  if (!isRealmRecord(value) || value.origin !== 'https://xm.solov.cc'
    || !Number.isSafeInteger(value.userId) || typeof value.userId !== 'number' || value.userId <= 0) throw new RealmAccountError('INVALID')
  return parseRealmSavedAccount({ version: 2, realmId: 'xm-account', origin: value.origin,
    userId: String(value.userId), username: value.username, credential: { kind: 'new-api', cookies: value.cookies } })
}

export function createRealmAccountVault(storage: RealmVaultStorage): RealmAccountVault {
  let tail = Promise.resolve()

  function enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const next = tail.then(operation, operation)
    tail = next.then(() => undefined, () => undefined)
    return next
  }

  function assertEncryption(): void {
    try {
      if (!storage.isEncryptionAvailable()) throw new Error()
    } catch { throw new RealmVaultStorageError('availability') }
  }

  async function readCiphertext(): Promise<string | null> {
    assertEncryption()
    try { return await storage.read() } catch { throw new RealmVaultStorageError('read') }
  }

  function decode(content: string): VaultDocument {
    // 记事本这类编辑器打开再存，会在末尾补换行、在开头加 BOM（trim 连 U+FEFF 一起去掉）；
    // 密文本身没坏，去掉它们照常读（DM-2）。
    const ciphertext = content.trim()
    if (!ciphertext || Buffer.byteLength(content) > maxFileBytes
      || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(ciphertext)) {
      throw new RealmVaultStorageError('decode')
    }
    let plaintext: string
    try { plaintext = storage.decryptString(Buffer.from(ciphertext, 'base64')) }
    catch { throw new RealmVaultStorageError('decrypt') }
    if (Buffer.byteLength(plaintext) > maxPlaintextBytes) throw new RealmVaultStorageError('validate')
    // A future build must keep writing a JSON object here (or move to a new
    // file name): this build reads anything else as damage and replaces it on
    // an explicit signed-out login, which would lose the newer accounts.
    let data: unknown
    try { data = JSON.parse(plaintext) } catch { throw new RealmVaultStorageError('parse') }
    if (!isRealmRecord(data)) throw new RealmVaultStorageError('parse')
    try {
      if (data.version !== 2 || !Array.isArray(data.accounts) || data.accounts.length > maxStoredAccounts) throw new Error()
      const accounts = data.accounts.map(parseRealmSavedAccount)
      if (exceedsRealmLimit(accounts)) throw new Error()
      const ids = new Set(accounts.map(realmOwnerKey))
      if (ids.size !== accounts.length || (data.activeId !== null && (typeof data.activeId !== 'string' || !ids.has(data.activeId)))) throw new Error()
      if (data.legacyMigrated !== undefined && typeof data.legacyMigrated !== 'boolean') throw new Error()
      const loginHints = parseLoginHints(data.loginHints)
      const otherRealmLoginHints = parseLoginHints(data.otherRealmLoginHints)
      if (otherRealmLoginHints?.some(other => !loginHints?.some(hint =>
        hint.identifier === other.identifier && hint.realmId !== other.realmId))) throw new Error()
      return { version: 2, activeId: data.activeId as string | null, accounts,
        expiredScheduleScopes: parseExpiredScheduleScopes(data.expiredScheduleScopes),
        ...(data.legacyMigrated === undefined ? {} : { legacyMigrated: data.legacyMigrated }),
        ...(loginHints === undefined ? {} : { loginHints }),
        ...(otherRealmLoginHints === undefined ? {} : { otherRealmLoginHints }) }
    } catch { throw new RealmVaultStorageError('validate') }
  }

  async function read(): Promise<VaultDocument> {
    const ciphertext = await readCiphertext()
    return ciphertext === null ? { version: 2, activeId: null, accounts: [] } : decode(ciphertext)
  }

  function encode(document: VaultDocument): string {
    assertEncryption()
    const plaintext = JSON.stringify(document)
    let encrypted: Uint8Array
    try {
      if (Buffer.byteLength(plaintext) > maxPlaintextBytes) throw new Error()
      encrypted = storage.encryptString(plaintext)
      if (!encrypted.byteLength) throw new Error()
      if (Buffer.byteLength(Buffer.from(encrypted).toString('base64')) > maxFileBytes) throw new Error()
    } catch { throw new RealmVaultStorageError('encrypt') }
    // Never commit bytes that the current OS-backed cipher cannot read back.
    try {
      if (storage.decryptString(encrypted) !== plaintext) throw new Error()
    } catch { throw new RealmVaultStorageError('verify') }
    assertEncryption()
    return Buffer.from(encrypted).toString('base64')
  }

  async function write(document: VaultDocument): Promise<void> {
    const ciphertext = encode(document)
    try { await storage.writeAtomic(ciphertext) } catch (error) {
      throw new RealmVaultStorageError('write', classifyStorageFailure(error) === 'disk-full')
    }
  }

  /** Returns why the bytes are unreadable, or rethrows anything that must be preserved. */
  function unreadableReason(error: unknown): RealmVaultRecoveryReason {
    if (error instanceof RealmVaultStorageError && isRealmVaultRecoveryReason(error.stage)) return error.stage
    throw error
  }

  function recoverUnreadable(): Promise<boolean> {
    return enqueue(async () => {
      const ciphertext = await readCiphertext()
      if (ciphertext === null) return false
      let reason: RealmVaultRecoveryReason
      // Unknown schemas, unsafe paths and I/O failures rethrow here and are
      // preserved without recovery (see RealmVaultRecoveryReason).
      try { decode(ciphertext); return false } catch (error) { reason = unreadableReason(error) }
      if (!storage.recoverAtomic) throw new RealmVaultStorageError('recover')
      assertEncryption()
      try {
        const probe = `xingmang-vault-probe:${randomUUID()}`
        if (storage.decryptString(storage.encryptString(probe)) !== probe) throw new Error()
      } catch { throw new RealmVaultStorageError('verify') }
      // A temporarily unavailable key may have recovered during the probe.
      assertEncryption()
      try { decode(ciphertext); return false } catch (error) { reason = unreadableReason(error) }
      // The durable marker prevents resurrecting legacy sessions after reset.
      const replacement = encode({ version: 2, activeId: null, accounts: [], legacyMigrated: true })
      try { await storage.recoverAtomic(ciphertext, replacement, reason) }
      catch { throw new RealmVaultStorageError('recover') }
      return true
    })
  }

  function importLegacy(values: readonly unknown[], active?: unknown): Promise<number> {
    if (!Array.isArray(values) || values.length > maxAccounts) throw new RealmAccountError('INVALID')
    const captured = values.map(migrateLegacySavedAccount)
    const selected = active === undefined || active === null ? null : migrateLegacySavedAccount(active)
    return enqueue(async () => {
      const data = await read()
      if (data.legacyMigrated) return 0
      const entries = new Map(data.accounts.map((entry) => [realmOwnerKey(entry), entry]))
      const before = entries.size
      for (const entry of captured) if (!entries.has(realmOwnerKey(entry))) entries.set(realmOwnerKey(entry), entry)
      if (selected && !entries.has(realmOwnerKey(selected))) entries.set(realmOwnerKey(selected), selected)
      if (exceedsRealmLimit([...entries.values()])) throw new RealmAccountError('STORAGE')
      await write({ ...data, legacyMigrated: true, accounts: [...entries.values()],
        activeId: data.activeId ?? (selected ? realmOwnerKey(selected) : null) })
      return entries.size - before
    })
  }

  return Object.freeze({
    recoverUnreadable,
    hasMigratedLegacy: () => enqueue(async () => (await read()).legacyMigrated === true),
    preferredLoginSite: (identifier: string) => {
      const normalized = normalizeRealmLoginIdentifier(identifier)
      return enqueue(async () => {
        const data = await read()
        const hint = data.loginHints?.find((entry) => entry.identifier === normalized)
        if (hint) return hint.realmId === 'xm-account' ? 'solov' : 'solov-api'
        // Pre-hint vaults know only the authenticated profile name. Match
        // exactly within that active account, never infer from numeric IDs
        // or treat an unrelated email as a profile alias.
        const active = data.accounts.find((entry) => realmOwnerKey(entry) === data.activeId)
        return active && normalizeRealmLoginIdentifier(active.username) === normalized
          ? active.realmId === 'xm-account' ? 'solov' : 'solov-api' : null
      })
    },
    latestLoginHint: () => enqueue(async () => {
      const hint = (await read()).loginHints?.at(-1)
      return hint ? Object.freeze({ identifier: hint.identifier, realmId: hint.realmId }) : null
    }),
    loginHintOwner: (identifier: string, realmId?: AccountRealmId) => {
      const normalized = normalizeRealmLoginIdentifier(identifier)
      return enqueue(async () => {
        const data = await read()
        const latest = data.loginHints?.find(entry => entry.identifier === normalized)
        const hint = realmId === undefined || latest?.realmId === realmId ? latest
          : data.otherRealmLoginHints?.find(entry => entry.identifier === normalized && entry.realmId === realmId)
        return hint ? Object.freeze({ realmId: hint.realmId, userId: hint.userId }) : null
      })
    },
    list: () => enqueue(async () => (await read()).accounts.map(realmAccountSummary)),
    active: () => enqueue(async () => {
      const data = await read()
      return data.accounts.find((account) => realmOwnerKey(account) === data.activeId) ?? null
    }),
    get: (owner: RealmAccountOwner, purpose?: 'activate') => {
      const key = realmOwnerKey(owner)
      const realmId = owner.realmId
      return enqueue(async () => {
        const { accounts } = await read()
        const stored = accounts.find((account) => realmOwnerKey(account) === key) ?? null
        if (purpose === 'activate' && !stored) assertRoomForAccount(accounts, realmId)
        return stored
      })
    },
    activate: (account: RealmSavedAccount, identifier?: string) => {
      const captured = parseRealmSavedAccount(account)
      const normalized = identifier === undefined ? undefined : normalizeRealmLoginIdentifier(identifier)
      return enqueue<'skip-catch-up' | void>(async () => {
        const data = await read()
        const id = realmOwnerKey(captured)
        const accounts = data.accounts.filter((entry) => realmOwnerKey(entry) !== id)
        assertRoomForAccount(accounts, captured.realmId)
        const hints = normalized === undefined ? {} : recordLoginHint(data, {
          identifier: normalized, realmId: captured.realmId, userId: captured.userId,
        })
        // Commit the active pointer, routing preference and schedule marker together.
        // A failed login or disk write must leave the next attempt's marker intact.
        const pending = new Set(data.expiredScheduleScopes)
        const skipCatchUp = pending.delete(realmStorageScope(captured))
        await write({ ...data, ...hints, legacyMigrated: true, activeId: id, accounts: [...accounts, captured],
          expiredScheduleScopes: pending.size ? [...pending] : undefined })
        if (skipCatchUp) return 'skip-catch-up'
      })
    },
    expireSession: (owner: RealmAccountOwner, record: 'remove' | 'keep') => {
      const id = realmOwnerKey(owner)
      const scope = realmStorageScope(owner)
      return enqueue(async () => {
        const data = await read()
        const scopes = new Set(data.expiredScheduleScopes)
        if (record === 'keep' && scopes.has(scope)) return
        scopes.add(scope)
        await write({ ...(record === 'remove' ? withoutSession(data, id) : data), expiredScheduleScopes: [...scopes] })
      })
    },
    updateSession: (account: RealmSavedAccount) => {
      const captured = parseRealmSavedAccount(account)
      return enqueue(async () => {
        const data = await read()
        const id = realmOwnerKey(captured)
        if (!data.accounts.some((entry) => realmOwnerKey(entry) === id)) return
        await write({ ...data, accounts: data.accounts.map((entry) => realmOwnerKey(entry) === id ? captured : entry) })
      })
    },
    rotateCredential: (owner: RealmAccountOwner, expectedInput: RealmCredential, nextInput: RealmCredential) => {
      const key = realmOwnerKey(owner)
      const expected = captureRealmCredential(expectedInput)
      const next = captureRealmCredential(nextInput)
      return enqueue(async (): Promise<RealmCredentialRotation> => {
        const data = await read()
        const stored = data.accounts.find((entry) => realmOwnerKey(entry) === key)
        if (!stored) return 'absent'
        if (sameRealmCredential(stored.credential, next)) return 'saved'
        if (!sameRealmCredential(stored.credential, expected)) return 'superseded'
        const captured = parseRealmSavedAccount({ ...stored, credential: next })
        await write({ ...data, accounts: data.accounts.map((entry) => realmOwnerKey(entry) === key ? captured : entry) })
        return 'saved'
      })
    },
    signOut: (owner?: RealmAccountOwner) => {
      const expectedId = owner === undefined ? undefined : realmOwnerKey(owner)
      return enqueue(async () => {
        const data = await read()
        await write(withoutSession(data, expectedId ?? data.activeId))
      })
    },
    forget: (owner: RealmAccountOwner) => {
      const key = realmOwnerKey(owner)
      return enqueue(async () => {
        const data = await read()
        if (data.activeId === key) throw new RealmAccountError('BUSY')
        const accounts = data.accounts.filter((entry) => realmOwnerKey(entry) !== key)
        if (accounts.length !== data.accounts.length || !data.legacyMigrated) await write({ ...data, legacyMigrated: true, accounts })
      })
    },
    importLegacy,
    migrateLegacy: importLegacy,
  })
}

/**
 * For Linux desktops without a usable keyring (resolveCredentialPersistence).
 * Same rules as the file vault -- limits, login hints, one commit point -- but
 * the document lives only in this process: no file is opened or written, so
 * the cookies never reach disk unprotected (I3) and the next launch starts
 * signed out. The "cipher" is an identity encoding for that reason; it must
 * never be handed to anything that persists.
 */
export function createSessionRealmAccountVault(): RealmAccountVault {
  let document: string | null = null
  const vault = createRealmAccountVault({
    isEncryptionAvailable: () => true,
    encryptString: (plaintext) => Buffer.from(plaintext, 'utf8'),
    decryptString: (encoded) => Buffer.from(encoded).toString('utf8'),
    read: async () => document,
    writeAtomic: async (encoded) => { document = encoded },
  })
  return Object.freeze({ ...vault, sessionOnly: true as const })
}
