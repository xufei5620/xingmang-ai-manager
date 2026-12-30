import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { currentAccountGroupName, isProviderId, providerIds, resolveManagedCliKeyProfiles, type ProviderId } from './catalog'
import { isManagedCliGroupName } from './managed-cli-groups'
import type { SafeStorageLike } from './account-session-store'
import { inspectSafeStorageBackend, safeStoragePlaintextMessage, type CredentialPersistence } from './safe-storage-backend'
import { resolveRelocatedPath } from './relocated-folders'
import {
  assertSafeDataFile,
  ensureSafeDataDirectory,
  readSafeUtf8File,
  removeSafeDataFile,
  renameWithTransientRetry,
  writeAtomicSafeUtf8File,
} from './safe-local-data'
import { isRecord } from './input-guards'

const CURRENT_VERSION = 2
const MAX_FILE_BYTES = 64 * 1024
const MAX_CACHED_ACCOUNTS = 16
const FILE_LABEL = '托管工具密钥'
const MAX_QUARANTINED_RECORDS = 3
const STORAGE_UNAVAILABLE = '系统安全存储不可用，无法保存托管密钥'
// 换掉的那几把记几条：连着换两次组、中间都没写进配置，也还认得出最早那把。
const MAX_REPLACED_KEYS = 3

export interface StoredManagedCliKey {
  id: number
  provider: ProviderId
  group: string
  name: string
  key: string
  /**
   * 读出来时由缓存附上：这家工具以前缓存过、后来被换掉的托管 Key 的指纹（managedKeyDigest），新的在前。
   * 存回去时不看这一项，换没换由缓存自己比出来。缺省 = 这台电脑上没换过。
   */
  replacedKeyDigests?: string[]
}

export interface PersistedManagedCliKeyAccount {
  userId: number
  updatedAt: string
  keys: StoredManagedCliKey[]
  /**
   * 每家工具被换掉、被拿掉的托管 Key 的指纹（#1153）。配置里那把正好在这里，才说明是「上一轮换了 Key
   * 没写进配置」；客户在密钥页、配置窗口自己选的那把从来不在缓存里，不会被开机补写换掉。
   * 拿掉的也记：分组被删、旧那把从缓存里去掉，下一轮才签出新的，中间隔着一次保存。
   */
  replacedKeys?: Partial<Record<ProviderId, string[]>>
  /**
   * 三把都在缓存里时上一次去问服务端分组是什么时候、问成了没有（account-cli-provisioner.ts 的
   * isCachedGroupCheckDue，#1157 第 8 条）。以前只记在内存里，每次开机第一轮同步都算「该查了」，
   * 要联网、要等状态文件，首页「打开」跟着等。缺省 = 这台电脑上还没查过。
   */
  groupCheck?: ManagedCliGroupCheck
  /**
   * 画图技能（xingmang-ai-skill.ts）上次写进技能配置的那两把。Codex 那把多半就是上面工具那把，图片分组那把
   * 只记在这里。有了它，开机同步时服务端挑出来的正好是这把就不再取一次明文（0.2.24 深查 R1）。
   * 缺省 = 这台电脑上还没记过，照旧取。
   */
  skillKeys?: ManagedSkillKeys
}

export interface StoredManagedSkillKey {
  id: number
  group: string
  name: string
  key: string
}

export interface ManagedSkillKeys {
  codex?: StoredManagedSkillKey
  image?: StoredManagedSkillKey
}

export type ManagedSkillUsage = Partial<Record<keyof ManagedSkillKeys, { id: number; group: string; digest: string }>>

const managedSkillKeyRoles = ['codex', 'image'] as const

export interface ManagedCliGroupCheck {
  at: number
  /** 那次问成了没有。没问成（离线、超时、接口出错）隔一会儿就再试，不等满一天。 */
  succeeded: boolean
  /** 那次用的分组对照的指纹（accountGroupHintsFingerprint）。发布者一改对照就不等满一天。 */
  hints: string
}

export interface PersistedManagedCliKeys {
  version: 2
  /** Absent in older files, which still require the shipped group names. */
  siteId?: 'solov' | 'solov-api'
  revision?: number
  accounts: PersistedManagedCliKeyAccount[]
}

interface LegacyPersistedManagedCliKeys extends PersistedManagedCliKeyAccount {
  version: 1
}

/** 托管 Key 的指纹：只用来认「配置里这把是不是缓存以前的那把」，缓存里不留旧 Key 本身。 */
export function managedKeyDigest(key: string): string {
  return createHash('sha256').update(key).digest('hex')
}

/**
 * 配置里这把 Key 是不是这家工具以前缓存过、后来被换掉的托管 Key（#1153）。缓存里眼下没有这家的 Key、
 * 或者配置里就是眼下那把时不算。
 */
export function isReplacedManagedKey(provider: ProviderId, key: string, cachedKeys: readonly StoredManagedCliKey[]): boolean {
  const entry = cachedKeys.find((item) => item.provider === provider)
  if (!entry || !key || entry.key === key) return false
  return entry.replacedKeyDigests?.includes(managedKeyDigest(key)) === true
}

function replacedDigests(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((digest): digest is string => typeof digest === 'string' && /^[0-9a-f]{64}$/.test(digest))
}

// 这次保存以后每家工具换掉过的那几把：上一份里有、这一份里没了或换了的，排到最前面。眼下还在用的那把不记。
function nextReplacedKeys(
  previous: PersistedManagedCliKeyAccount | undefined,
  keys: readonly StoredManagedCliKey[],
): Partial<Record<ProviderId, string[]>> {
  const result: Partial<Record<ProviderId, string[]>> = {}
  for (const provider of providerIds) {
    const before = previous?.keys.find((entry) => entry.provider === provider)
    const current = keys.find((entry) => entry.provider === provider)
    const currentDigest = current ? managedKeyDigest(current.key) : null
    const history = [
      ...(before && before.key !== current?.key ? [managedKeyDigest(before.key)] : []),
      ...replacedDigests(previous?.replacedKeys?.[provider]),
    ]
    const kept = [...new Set(history)].filter((digest) => digest !== currentDigest).slice(0, MAX_REPLACED_KEYS)
    if (kept.length) result[provider] = kept
  }
  return result
}

// 指纹是 sha256 的十六进制，没有对照时是空串；时间不能是负数。认不出的当没查过，不为它挪走整份缓存。
export function readManagedCliGroupCheck(value: unknown): ManagedCliGroupCheck | undefined {
  if (!isRecord(value)) return undefined
  const { at, succeeded, hints } = value
  if (typeof at !== 'number' || !Number.isSafeInteger(at) || at < 0 || typeof succeeded !== 'boolean') return undefined
  if (typeof hints !== 'string' || !/^(?:[0-9a-f]{64})?$/.test(hints)) return undefined
  return { at, succeeded, hints }
}

function readManagedSkillKey(value: unknown): StoredManagedSkillKey | undefined {
  if (!isRecord(value)) return undefined
  const { id, group, name, key } = value
  if (typeof id !== 'number' || !Number.isInteger(id) || id <= 0 || !isManagedCliGroupName(group)) return undefined
  if (typeof name !== 'string' || name.length === 0 || name.length > 50) return undefined
  if (typeof key !== 'string' || !/^sk-\S{8,509}$/.test(key)) return undefined
  return { id, group, name, key }
}

// 认不出的那一把当没记过：下次开机多取一次明文而已，不为它把整份缓存当坏的挪走、重签工具的 Key。
export function readManagedSkillKeys(value: unknown): ManagedSkillKeys | undefined {
  if (!isRecord(value)) return undefined
  const result: ManagedSkillKeys = {}
  for (const role of managedSkillKeyRoles) {
    const entry = readManagedSkillKey(value[role])
    if (entry) result[role] = entry
  }
  return result.codex || result.image ? result : undefined
}

export function sameManagedSkillKey(left: StoredManagedSkillKey | undefined, right: StoredManagedSkillKey | undefined): boolean {
  if (!left || !right) return left === right
  return left.id === right.id && left.group === right.group && left.name === right.name && left.key === right.key
}

function persistedAccount(
  userId: number,
  keys: readonly StoredManagedCliKey[],
  previous: PersistedManagedCliKeyAccount | undefined,
  skillKeys: ManagedSkillKeys | undefined,
): PersistedManagedCliKeyAccount {
  const replacedKeys = nextReplacedKeys(previous, keys)
  const groupCheck = readManagedCliGroupCheck(previous?.groupCheck)
  return {
    userId,
    updatedAt: new Date().toISOString(),
    keys: keys.map(({ replacedKeyDigests: _replacedKeyDigests, ...entry }) => ({ ...entry })),
    ...(Object.keys(replacedKeys).length ? { replacedKeys } : {}),
    ...(groupCheck ? { groupCheck } : {}),
    ...(skillKeys ? { skillKeys } : {}),
  }
}

// 撤销的那把从技能那两把里也拿掉：留着它的明文没有用处。两把都不是它时原样交回同一个对象。
function skillKeysWithout(skillKeys: ManagedSkillKeys | undefined, keyId: number): ManagedSkillKeys | undefined {
  if (!skillKeys || !managedSkillKeyRoles.some((role) => skillKeys[role]?.id === keyId)) return skillKeys
  const result: ManagedSkillKeys = {}
  for (const role of managedSkillKeyRoles) {
    const entry = skillKeys[role]
    if (entry && entry.id !== keyId) result[role] = entry
  }
  return result.codex || result.image ? result : undefined
}

function accountWithSkillKeys(
  account: PersistedManagedCliKeyAccount,
  skillKeys: ManagedSkillKeys | undefined,
): PersistedManagedCliKeyAccount {
  const { skillKeys: _previous, ...rest } = account
  return skillKeys ? { ...rest, skillKeys } : rest
}

// 不分站点的老文件（0.2.12 以前写的）只认出厂的分组名。xm 站 10-16 删了老名字，出厂名换成了新名字，
// 0.2.8、0.2.10 这些老版本写下的老名字也还得认，不然整份缓存读不出来、被当成损坏挪走。
function isShippedGroup(group: unknown, provider: ProviderId, siteId: 'solov' | 'solov-api'): boolean {
  const shipped = resolveManagedCliKeyProfiles(siteId)[provider].group
  return typeof group === 'string' && (group === shipped || (siteId === 'solov' && currentAccountGroupName(group) === shipped))
}

function isStoredManagedCliKey(
  value: unknown,
  siteId: 'solov' | 'solov-api',
  scoped: boolean,
): value is StoredManagedCliKey {
  if (!isRecord(value) || !isProviderId(value.provider)) return false
  return typeof value.id === 'number'
    && Number.isInteger(value.id)
    && value.id > 0
    && (scoped ? isManagedCliGroupName(value.group) : isShippedGroup(value.group, value.provider, siteId))
    && typeof value.name === 'string'
    && value.name.length > 0
    && value.name.length <= 50
    && typeof value.key === 'string'
    && /^sk-\S{8,509}$/.test(value.key)
}

function isPersistedManagedCliKeyAccount(
  value: unknown,
  siteId: 'solov' | 'solov-api',
  scoped: boolean,
): value is PersistedManagedCliKeyAccount {
  if (!isRecord(value)) return false
  if (typeof value.userId !== 'number' || !Number.isInteger(value.userId) || value.userId <= 0) return false
  if (typeof value.updatedAt !== 'string' || Number.isNaN(Date.parse(value.updatedAt))) return false
  if (!Array.isArray(value.keys) || value.keys.length > 4 || !value.keys.every((entry) => isStoredManagedCliKey(entry, siteId, scoped))) return false
  // 换掉过的那几把只是线索：认不出的条目读的时候丢掉就是，不为它把整份缓存当坏的挪走、重签一遍 Key。
  if (value.replacedKeys !== undefined && !isRecord(value.replacedKeys)) return false
  return new Set(value.keys.map((entry) => entry.provider)).size === value.keys.length
}

function isLegacyPersistedManagedCliKeys(value: unknown): value is LegacyPersistedManagedCliKeys {
  return isRecord(value) && value.version === 1 && isPersistedManagedCliKeyAccount(value, 'solov', false)
}

export function isPersistedManagedCliKeys(value: unknown, siteId: 'solov' | 'solov-api' = 'solov'): value is PersistedManagedCliKeys {
  if (!isRecord(value) || value.version !== CURRENT_VERSION) return false
  if (value.siteId !== undefined && value.siteId !== siteId) return false
  if (value.revision !== undefined && (
    typeof value.revision !== 'number' || !Number.isSafeInteger(value.revision) || value.revision < 0
  )) return false
  if (!Array.isArray(value.accounts) || value.accounts.length > MAX_CACHED_ACCOUNTS) return false
  if (!value.accounts.every((entry) => isPersistedManagedCliKeyAccount(entry, siteId, value.siteId === siteId))) return false
  return new Set(value.accounts.map((entry) => entry.userId)).size === value.accounts.length
}

export function encodePersistedManagedCliKeys(
  data: PersistedManagedCliKeys,
  storage: Pick<SafeStorageLike, 'encryptString' | 'decryptString'>,
): string {
  const plain = JSON.stringify(data)
  try {
    const bytes = storage.encryptString(plain)
    if (bytes.length > 0 && storage.decryptString(bytes) === plain) return bytes.toString('base64')
  } catch {
    // 系统错误可能包含输入内容，不能直接返回。
  }
  throw new Error(STORAGE_UNAVAILABLE)
}

export function decodePersistedManagedCliKeys(
  content: string,
  storage: Pick<SafeStorageLike, 'decryptString'>,
  siteId: 'solov' | 'solov-api' = 'solov',
): PersistedManagedCliKeys | null {
  try {
    const plainText = storage.decryptString(Buffer.from(content, 'base64'))
    const parsed = JSON.parse(plainText) as unknown
    if (isPersistedManagedCliKeys(parsed, siteId)) return parsed
    if (siteId === 'solov' && isLegacyPersistedManagedCliKeys(parsed)) {
      const { userId, updatedAt, keys } = parsed
      return { version: CURRENT_VERSION, accounts: [{ userId, updatedAt, keys }] }
    }
    return null
  } catch {
    return null
  }
}

/**
 * Only a record the current cipher cannot decrypt, or one whose shape no
 * longer validates, is evidence that the cache itself is unusable. Every other
 * read failure -- a reparse component, nlink !== 1, a size overrun, a file an
 * antivirus scanner is holding -- is transient or environmental, and must not
 * quarantine a file that still holds up to 16 accounts' keys: doing so forces
 * a freshly signed token per provider on the next switch, which is exactly the
 * server-side token pile-up this cache exists to prevent.
 */
export class ManagedCliKeyCacheCorruptError extends Error {}

export class ManagedCliKeyStore {
  private operationQueue: Promise<void> = Promise.resolve()
  // 调用方捕获的是本实例的变更次数。首次读到磁盘版本只建立基线，不能使重启后的首次重试过期。
  private revision = 0
  private knownDiskRevision?: number
  // Session-only: the record this store would have written, so switching
  // accounts within one run still reuses keys instead of signing new ones.
  private sessionRecord: PersistedManagedCliKeys | null = null

  constructor(
    private readonly filePath: string,
    private readonly storage: SafeStorageLike,
    private readonly siteId: 'solov' | 'solov-api' = 'solov',
    private readonly persistence: CredentialPersistence = 'durable',
  ) {}

  getSiteId(): 'solov' | 'solov-api' {
    return this.siteId
  }

  async read(userId: number): Promise<StoredManagedCliKey[]> {
    const record = await this.readQueuedRecord()
    const account = record?.accounts.find((entry) => entry.userId === userId)
    return account ? this.accountKeys(account) : []
  }

  /** 列表只解密一次。工具配置摘要需要比对当前那把，技能只用指纹，不带出旧密钥记录或其他账号。 */
  async readUsage(userId: number, listed: ReadonlyMap<number, { name: string; group: string }>) {
    const tools: StoredManagedCliKey[] = []
    const skills: ManagedSkillUsage = {}
    if (!listed.size) return { tools, skills }
    const record = await this.readQueuedRecord()
    const account = record?.accounts.find((entry) => entry.userId === userId)
    if (!account) return { tools, skills }
    const listedGroup = (entry: StoredManagedSkillKey) => {
      const row = listed.get(entry.id)
      const group = this.siteId === 'solov' ? currentAccountGroupName(entry.group) : entry.group
      return row && row.name === entry.name && row.group === group ? group : undefined
    }
    for (const entry of account.keys) {
      const group = listedGroup(entry)
      if (group) tools.push({ id: entry.id, provider: entry.provider, group, name: entry.name, key: entry.key })
    }
    for (const role of managedSkillKeyRoles) {
      const entry = readManagedSkillKey(account.skillKeys?.[role])
      if (entry && listedGroup(entry)) skills[role] = { id: entry.id, group: entry.group, digest: managedKeyDigest(entry.key) }
    }
    return { tools, skills }
  }

  /**
   * 这台电脑上同一个站缓存过托管 Key 的别的账号（已知37）：换了账号、工具同步成新账号那把以后，外部客户端
   * 手上的要是上一个账号给这个工具的那把，跟着换。读法同 read。
   */
  async readOtherAccounts(userId: number): Promise<{ userId: number; keys: StoredManagedCliKey[] }[]> {
    const record = await this.readQueuedRecord()
    return record?.accounts.filter((entry) => entry.userId !== userId)
      .map((entry) => ({ userId: entry.userId, keys: this.accountKeys(entry) })) ?? []
  }

  // xm 站删老分组名之前把老名字下的 Key 全挂到了新名字下（Key 不变），本机记的老名字照着换，
  // 开机时就不会因为「分组对不上」去重签一把、再重写一遍配置。文件里的老名字等下次保存时自然换掉。
  private accountKeys(account: PersistedManagedCliKeyAccount): StoredManagedCliKey[] {
    return account.keys.map((entry) => {
      const replaced = replacedDigests(account.replacedKeys?.[entry.provider])
      return {
        ...entry,
        ...(this.siteId === 'solov' ? { group: currentAccountGroupName(entry.group) } : {}),
        ...(replaced.length ? { replacedKeyDigests: replaced } : {}),
      }
    })
  }

  captureRevision(): number {
    return this.revision
  }

  save(
    userId: number,
    keys: readonly StoredManagedCliKey[],
    expectedRevision?: number,
    keepRecovered?: (entry: StoredManagedCliKey) => boolean,
  ): Promise<boolean> {
    return this.enqueue(async () => {
      // A stale caller must not move any files. Recheck after reading, since a
      // different instance may have changed the persisted revision as well.
      if (expectedRevision !== undefined && expectedRevision !== this.revision) return false
      this.assertEncryptionAvailable()
      const existing = await this.readForSave()
      if (expectedRevision !== undefined && expectedRevision !== this.revision) return false
      const previous = existing?.accounts.find((entry) => entry.userId === userId)
      // 只有初次读取失败的调用方才要求保留恢复出来的其他工具。正常保存仍是完整替换。
      const recovered = previous && keepRecovered
        ? this.accountKeys(previous).filter((entry) =>
          !keys.some((key) => key.provider === entry.provider) && keepRecovered(entry))
        : []
      const account = persistedAccount(userId, [...keys, ...recovered], previous, readManagedSkillKeys(previous?.skillKeys))
      const accounts = [
        account,
        ...(existing?.accounts.filter((entry) => entry.userId !== userId) ?? []),
      ].slice(0, MAX_CACHED_ACCOUNTS)
      const record: PersistedManagedCliKeys = {
        version: CURRENT_VERSION,
        siteId: this.siteId,
        revision: (this.knownDiskRevision ?? 0) + 1,
        accounts,
      }
      await this.writeRecord(record)
      this.knownDiskRevision = record.revision
      this.revision += 1
      return true
    })
  }

  /** 读不到、读坏了、认不出都当这台电脑上还没查过：多问一次服务端而已。 */
  async readGroupCheck(userId: number): Promise<ManagedCliGroupCheck | undefined> {
    try {
      const record = await this.readQueuedRecord()
      return readManagedCliGroupCheck(record?.accounts.find((entry) => entry.userId === userId)?.groupCheck)
    } catch {
      return undefined
    }
  }

  /**
   * 只改这一项，不动 Key，也不加 revision：同步那一轮先记下查过、再存换好的 Key，revision 一变那次保存就会
   * 当成「缓存被别的操作改过」而放弃，新签的 Key 存不上。缓存里没有这个账号时不记（没有 Key 就不走这一查）。
   */
  saveGroupCheck(userId: number, check: ManagedCliGroupCheck): Promise<void> {
    return this.enqueue(async () => {
      this.assertEncryptionAvailable()
      const record = await this.readRecord()
      const account = record?.accounts.find((entry) => entry.userId === userId)
      if (!record || !account) return
      await this.writeRecord({
        ...record,
        accounts: record.accounts.map((entry) => entry === account ? { ...entry, groupCheck: { ...check } } : entry),
      })
    })
  }

  /** 画图技能上次记下的那两把。读不到、读坏了、认不出都当没记过：开机同步照旧取一次明文而已。 */
  async readSkillKeys(userId: number): Promise<ManagedSkillKeys | undefined> {
    try {
      const record = await this.readQueuedRecord()
      return readManagedSkillKeys(record?.accounts.find((entry) => entry.userId === userId)?.skillKeys)
    } catch {
      return undefined
    }
  }

  /**
   * 记下画图技能这次写进配置的两把，没给的那一把同时拿掉。跟 saveGroupCheck 一样只改这一项、不加 revision，
   * 免得同步那一轮正要存的工具 Key 被当成「缓存被别的操作改过」而放弃。跟记着的一样就不写，开机不白写一遍。
   * 经典界面没有工具记录时照旧不记。1.0 的画图技能有独立的账号选择，不要求先配置任何命令行工具。
   */
  saveSkillKeys(userId: number, skillKeys: ManagedSkillKeys, options?: { allowStandalone: boolean }): Promise<void> {
    return this.enqueue(async () => {
      this.assertEncryptionAvailable()
      const record = await this.readRecord()
      const account = record?.accounts.find((entry) => entry.userId === userId)
      const next = readManagedSkillKeys(skillKeys)
      if (!record || !account) {
        if (!options?.allowStandalone || !next) return
        await this.writeRecord({
          version: CURRENT_VERSION,
          siteId: this.siteId,
          revision: record?.revision ?? 0,
          accounts: [persistedAccount(userId, [], undefined, next), ...(record?.accounts ?? [])].slice(0, MAX_CACHED_ACCOUNTS),
        })
        return
      }
      const previous = readManagedSkillKeys(account.skillKeys)
      if (managedSkillKeyRoles.every((role) => sameManagedSkillKey(previous?.[role], next?.[role]))) return
      await this.writeRecord({
        ...record,
        accounts: record.accounts.map((entry) => entry === account ? accountWithSkillKeys(entry, next) : entry),
      })
    })
  }

  async remove(userId: number, keyId: number): Promise<void> {
    await this.enqueue(async () => {
      this.assertEncryptionAvailable()
      const record = await this.readRecord()
      const account = record?.accounts.find((entry) => entry.userId === userId)
      if (!record || !account) return
      const skillKeys = readManagedSkillKeys(account.skillKeys)
      const remainingSkillKeys = skillKeysWithout(skillKeys, keyId)
      const holdsToolKey = account.keys.some((entry) => entry.id === keyId)
      if (!holdsToolKey) {
        // 只是技能记着的那把：跟 saveSkillKeys 一样不加 revision。
        if (remainingSkillKeys === skillKeys) return
        await this.writeRecord({
          ...record,
          accounts: record.accounts.map((entry) => entry === account ? accountWithSkillKeys(entry, remainingSkillKeys) : entry),
        })
        return
      }
      const updated: PersistedManagedCliKeys = {
        version: CURRENT_VERSION,
        siteId: this.siteId,
        revision: (this.knownDiskRevision ?? 0) + 1,
        accounts: record.accounts.map((entry) => entry.userId === userId
          ? persistedAccount(userId, entry.keys.filter((key) => key.id !== keyId), entry, remainingSkillKeys)
          : entry),
      }
      await this.writeRecord(updated)
      this.knownDiskRevision = updated.revision
      this.revision += 1
    })
  }

  // Reads update knownDiskRevision too. A read finishing after the next save
  // would otherwise put the previous disk revision back into this instance.
  private readQueuedRecord(): Promise<PersistedManagedCliKeys | null> {
    return this.enqueue(() => {
      this.assertEncryptionAvailable()
      return this.readRecord()
    })
  }

  private async readRecord(): Promise<PersistedManagedCliKeys | null> {
    if (this.persistence === 'session-only') return this.sessionRecord && structuredClone(this.sessionRecord)
    const content = await readSafeUtf8File(this.filePath, FILE_LABEL, MAX_FILE_BYTES)
    const record = content === null ? null : decodePersistedManagedCliKeys(content, this.storage, this.siteId)
    if (content !== null && !record) throw new ManagedCliKeyCacheCorruptError('本地托管密钥配置已损坏或无法解密')
    const diskRevision = record?.revision ?? 0
    if (this.knownDiskRevision !== undefined && diskRevision !== this.knownDiskRevision) this.revision += 1
    this.knownDiskRevision = diskRevision
    return record
  }

  private async readForSave(): Promise<PersistedManagedCliKeys | null> {
    try {
      return await this.readRecord()
    } catch (error) {
      if (!(error instanceof ManagedCliKeyCacheCorruptError)) throw error
    }
    // A transient OS failure does not establish that the file is corrupt.
    this.assertEncryptionAvailable()
    try {
      const probe = `xingmang-cli-key-probe:${randomUUID()}`
      if (this.storage.decryptString(this.storage.encryptString(probe)) !== probe) throw new Error()
    } catch {
      throw new Error(STORAGE_UNAVAILABLE)
    }
    // Pin the file being rechecked. A competing writer can replace it during
    // the read or while Windows is holding it open between rename attempts.
    const source = resolveRelocatedPath(this.filePath)
    const original = assertSafeDataFile(source, FILE_LABEL) ? fs.lstatSync(source, { bigint: true }) : null
    // The original record may be readable again by the time the probe succeeds.
    try {
      return await this.readRecord()
    } catch (error) {
      if (!(error instanceof ManagedCliKeyCacheCorruptError)) throw error
      this.assertEncryptionAvailable()
      await this.quarantineCorruptRecord(source, original)
      // Another instance may already have rebuilt the cache during cleanup.
      return assertSafeDataFile(source, FILE_LABEL) ? this.readRecord() : null
    }
  }

  private async quarantineCorruptRecord(source: string, original: fs.BigIntStats | null): Promise<void> {
    const quarantine = `${source}.corrupt-${Date.now()}-${randomUUID()}`
    try {
      await renameWithTransientRetry(source, quarantine, () => {
        if (!original || resolveRelocatedPath(this.filePath) !== source) throw new Error()
        if (!assertSafeDataFile(source, FILE_LABEL) || assertSafeDataFile(quarantine, FILE_LABEL)) throw new Error()
        const current = fs.lstatSync(source, { bigint: true })
        if (
          current.dev !== original.dev || current.ino !== original.ino || current.size !== original.size ||
          current.ctimeNs !== original.ctimeNs || current.mtimeNs !== original.mtimeNs
        ) throw new Error()
      })
    } catch {
      // Never replace a cache we failed to preserve.
      throw new Error('本地托管密钥配置暂时无法备份，请稍后重试')
    }
    await this.pruneQuarantinedRecords(quarantine)
  }

  // Quarantined copies still hold real API Keys, so they are kept for support
  // but never without a bound.
  private async pruneQuarantinedRecords(latest: string): Promise<void> {
    try {
      if (!assertSafeDataFile(latest, FILE_LABEL)) return
      const directory = path.dirname(latest)
      const latestName = path.basename(latest)
      const prefix = `${path.basename(this.filePath)}.corrupt-`
      const stale = (await fs.promises.readdir(directory))
        .flatMap((name) => {
          if (!name.startsWith(prefix) || name === latestName) return []
          // Older builds used only the timestamp. Never prune unrelated files.
          const match = /^(\d+)(?:-[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12})?$/.exec(name.slice(prefix.length))
          if (!match) return []
          const stamp = Number(match[1])
          return Number.isSafeInteger(stamp) && stamp > 0 ? [{ name, stamp }] : []
        })
        .sort((left, right) => right.stamp - left.stamp)
        .slice(MAX_QUARANTINED_RECORDS - 1)
      // removeSafeDataFile re-validates the path, so a symlink planted under
      // the quarantine name is left in place rather than followed.
      for (const entry of stale) {
        await removeSafeDataFile(path.join(directory, entry.name), FILE_LABEL)
      }
    } catch {
      // Housekeeping never blocks the save that follows.
    }
  }

  private assertEncryptionAvailable(): void {
    if (this.persistence === 'session-only') return
    let backend: ReturnType<typeof inspectSafeStorageBackend>
    try {
      backend = inspectSafeStorageBackend(this.storage)
    } catch {
      throw new Error(STORAGE_UNAVAILABLE)
    }
    if (backend === 'unavailable') throw new Error(STORAGE_UNAVAILABLE)
    if (backend === 'plaintext') throw new Error(safeStoragePlaintextMessage('托管密钥'))
  }

  private async writeRecord(record: PersistedManagedCliKeys): Promise<void> {
    if (!isPersistedManagedCliKeys(record, this.siteId)) throw new Error('托管工具密钥格式错误')
    if (this.persistence === 'session-only') {
      this.sessionRecord = structuredClone(record)
      return
    }
    this.assertEncryptionAvailable()
    const encoded = encodePersistedManagedCliKeys(record, this.storage)
    this.assertEncryptionAvailable()
    ensureSafeDataDirectory(path.dirname(this.filePath), FILE_LABEL)
    await writeAtomicSafeUtf8File(this.filePath, encoded, FILE_LABEL)
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.operationQueue.then(operation, operation)
    this.operationQueue = next.then(() => undefined, () => undefined)
    return next
  }
}
