import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { managedCliKeyProfiles, sub2ApiManagedCliKeyProfiles, providerIds, type ProviderId } from './catalog'
import {
  ManagedCliKeyStore,
  decodePersistedManagedCliKeys,
  encodePersistedManagedCliKeys,
  isPersistedManagedCliKeys,
  isReplacedManagedKey,
  managedKeyDigest,
  readManagedSkillKeys,
  type ManagedSkillKeys,
  type PersistedManagedCliKeys,
  type StoredManagedCliKey,
} from './managed-cli-key-store'
import type { SafeStorageLike } from './account-session-store'

const temporaryDirectories: string[] = []

function temporaryFilePath(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-managed-cli-key-store-'))
  temporaryDirectories.push(directory)
  return path.join(directory, 'nested', 'managed-cli-keys.dat')
}

function fakeSafeStorage(overrides: Partial<SafeStorageLike> = {}): SafeStorageLike {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (plainText) => Buffer.from(`managed-key-v1:${plainText}`, 'utf8'),
    decryptString: (encrypted) => {
      const text = encrypted.toString('utf8')
      if (!text.startsWith('managed-key-v1:')) throw new Error('ciphertext not recognized')
      return text.slice('managed-key-v1:'.length)
    },
    ...overrides,
  }
}

function managedKey(provider: ProviderId, suffix = provider): StoredManagedCliKey {
  const profile = managedCliKeyProfiles[provider]
  return {
    id: providerIds.indexOf(provider) + 1,
    provider,
    group: profile.group,
    name: profile.keyName,
    key: `sk-${suffix}-managed-secret-123456`,
  }
}

function persistedRecord(userId = 42): PersistedManagedCliKeys {
  return {
    version: 2,
    accounts: [{
      userId,
      updatedAt: '2026-08-11T00:00:00.000Z',
      keys: providerIds.map((provider) => managedKey(provider)),
    }],
  }
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

describe('managed CLI key safeStorage codec', () => {
  it('round-trips all provider keys through safeStorage encryption', () => {
    const storage = fakeSafeStorage()
    const record = persistedRecord()

    const encoded = encodePersistedManagedCliKeys(record, storage)

    expect(decodePersistedManagedCliKeys(encoded, storage)).toEqual(record)
    for (const account of record.accounts) {
      for (const entry of account.keys) expect(encoded).not.toContain(entry.key)
    }
  })

  it('rejects duplicate providers and keeps old unscoped records on their original group names', () => {
    const record = persistedRecord()
    const account = record.accounts[0]
    expect(isPersistedManagedCliKeys(record)).toBe(true)
    expect(isPersistedManagedCliKeys({
      ...record,
      accounts: [{ ...account, keys: [account.keys[0], { ...account.keys[0] }] }],
    })).toBe(false)
    expect(isPersistedManagedCliKeys({
      ...record,
      accounts: [{ ...account, keys: [{ ...account.keys[0], group: 'wrong-group' }] }],
    })).toBe(false)
  })

  it('accepts safe renamed groups only with an explicit matching site', () => {
    const record = persistedRecord()
    record.siteId = 'solov'
    record.accounts[0].keys[1].group = 'Codex-Professional-Relay'

    expect(isPersistedManagedCliKeys(record, 'solov')).toBe(true)
    expect(isPersistedManagedCliKeys(record, 'solov-api')).toBe(false)
    expect(isPersistedManagedCliKeys({ ...record, siteId: undefined }, 'solov')).toBe(false)
    expect(isPersistedManagedCliKeys({ ...record, siteId: 'unknown' }, 'solov')).toBe(false)
  })

  it('rejects unsafe dynamic groups without weakening the other key fields', () => {
    const record = persistedRecord()
    record.siteId = 'solov'
    const original = record.accounts[0].keys[1]
    for (const group of ['', ' Codex 专用', 'x'.repeat(129), 'Codex\u0000专用', 'Codex\u007f专用']) {
      expect(isPersistedManagedCliKeys({
        ...record,
        accounts: [{ ...record.accounts[0], keys: [{ ...original, group }] }],
      })).toBe(false)
    }
    expect(isPersistedManagedCliKeys({
      ...record,
      accounts: [{ ...record.accounts[0], keys: [{ ...original, id: 0 }] }],
    })).toBe(false)
    expect(isPersistedManagedCliKeys({
      ...record,
      accounts: [{ ...record.accounts[0], keys: [{ ...original, key: 'not-a-key' }] }],
    })).toBe(false)
  })

  it('migrates the original single-account payload without contacting the server', () => {
    const storage = fakeSafeStorage()
    const legacy = {
      version: 1,
      userId: 42,
      updatedAt: '2026-08-11T00:00:00.000Z',
      keys: providerIds.map((provider) => managedKey(provider)),
    }

    const encoded = storage.encryptString(JSON.stringify(legacy)).toString('base64')

    expect(decodePersistedManagedCliKeys(encoded, storage)).toEqual({
      version: 2,
      accounts: [{
        userId: legacy.userId,
        updatedAt: legacy.updatedAt,
        keys: legacy.keys,
      }],
    })
  })

  it('degrades corrupted, foreign, and malformed ciphertext to null', () => {
    const storage = fakeSafeStorage()
    expect(decodePersistedManagedCliKeys('not-valid-ciphertext', storage)).toBeNull()
    expect(decodePersistedManagedCliKeys(
      Buffer.from('foreign-ciphertext', 'utf8').toString('base64'),
      storage,
    )).toBeNull()
    const malformed = storage.encryptString('{not-json').toString('base64')
    expect(decodePersistedManagedCliKeys(malformed, storage)).toBeNull()
  })
})

describe('ManagedCliKeyStore', () => {
  it('persists ciphertext and only returns keys for the matching userId', async () => {
    const filePath = temporaryFilePath()
    const store = new ManagedCliKeyStore(filePath, fakeSafeStorage())
    const keys = providerIds.map((provider) => managedKey(provider))

    await store.save(42, keys)

    expect(fs.existsSync(filePath)).toBe(true)
    const onDisk = fs.readFileSync(filePath, 'utf8')
    for (const entry of keys) expect(onDisk).not.toContain(entry.key)
    await expect(store.read(42)).resolves.toEqual(keys)
    await expect(store.read(99)).resolves.toEqual([])
  })

  it('keeps independent encrypted caches when users switch accounts', async () => {
    const filePath = temporaryFilePath()
    const store = new ManagedCliKeyStore(filePath, fakeSafeStorage())
    const firstUserKeys = providerIds.map((provider) => managedKey(provider))
    const secondUserKeys = providerIds.map((provider) => ({
      ...managedKey(provider),
      id: managedKey(provider).id + 100,
      key: `sk-${provider}-second-user-secret-123456`,
    }))

    await store.save(42, firstUserKeys)
    await store.save(99, secondUserKeys)

    await expect(store.read(42)).resolves.toEqual(firstUserKeys)
    await expect(store.read(99)).resolves.toEqual(secondUserKeys)
    const onDisk = fs.readFileSync(filePath, 'utf8')
    for (const entry of [...firstUserKeys, ...secondUserKeys]) expect(onDisk).not.toContain(entry.key)
  })

  it('hands out the other accounts cached on this site, with the keys each one replaced', async () => {
    const store = new ManagedCliKeyStore(temporaryFilePath(), fakeSafeStorage())
    const replaced = { ...managedKey('claude'), key: 'sk-claude-replaced-managed-secret-123456' }
    const firstUserKeys = [managedKey('claude'), managedKey('codex')]
    const secondUserKeys = [{ ...managedKey('claude'), id: 101, key: 'sk-claude-second-managed-secret-123456' }]

    await store.save(42, [replaced, managedKey('codex')])
    await store.save(42, firstUserKeys)
    await store.save(99, secondUserKeys)

    await expect(store.readOtherAccounts(99)).resolves.toEqual([{ userId: 42, keys: [
      { ...firstUserKeys[0], replacedKeyDigests: [managedKeyDigest(replaced.key)] },
      firstUserKeys[1],
    ] }])
    await expect(store.readOtherAccounts(42)).resolves.toEqual([{ userId: 99, keys: secondUserKeys }])
    await expect(store.readOtherAccounts(7)).resolves.toHaveLength(2)
    await expect(new ManagedCliKeyStore(temporaryFilePath(), fakeSafeStorage()).readOtherAccounts(42)).resolves.toEqual([])
  })

  it('rejects a corrupted cache instead of silently treating it as a server miss', async () => {
    const filePath = temporaryFilePath()
    fs.mkdirSync(path.dirname(filePath), { recursive: true })
    fs.writeFileSync(filePath, 'broken encrypted payload', 'utf8')
    const store = new ManagedCliKeyStore(filePath, fakeSafeStorage())

    await expect(store.read(42)).rejects.toThrow('本地托管密钥配置已损坏或无法解密')
  })

  it('quarantines a corrupted cache and rebuilds it on the next save', async () => {
    const filePath = temporaryFilePath()
    fs.mkdirSync(path.dirname(filePath), { recursive: true })
    fs.writeFileSync(filePath, 'broken encrypted payload', 'utf8')
    const store = new ManagedCliKeyStore(filePath, fakeSafeStorage())

    await expect(store.save(42, [managedKey('codex')])).resolves.toBe(true)

    expect(fs.existsSync(filePath)).toBe(true)
    expect(fs.readdirSync(path.dirname(filePath)).some((name) => name.startsWith('managed-cli-keys.dat.corrupt-'))).toBe(true)
    await expect(store.read(42)).resolves.toEqual([managedKey('codex')])
  })

  it('returns the rebuilt record to both account reads started during quarantine on the same store', async () => {
    const filePath = temporaryFilePath()
    fs.mkdirSync(path.dirname(filePath), { recursive: true })
    fs.writeFileSync(filePath, 'damaged')
    const store = new ManagedCliKeyStore(filePath, fakeSafeStorage())
    const keys = [managedKey('codex')]
    let signalQuarantine!: () => void
    let resumeSave!: () => void
    const quarantined = new Promise<void>((resolve) => { signalQuarantine = resolve })
    const resume = new Promise<void>((resolve) => { resumeSave = resolve })
    const rename = fs.promises.rename
    const spy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (source, target) => {
      await rename(source, target)
      if (source !== filePath) return
      signalQuarantine()
      await resume
    })
    const saved = store.save(42, keys)
    try {
      // If the save skips quarantine or fails early, do not wait forever for the rename.
      await Promise.race([quarantined, saved])
      expect(fs.existsSync(filePath)).toBe(false)
      const current = store.read(42)
      const others = store.readOtherAccounts(99)
      resumeSave()
      await expect(Promise.all([saved, current, others])).resolves.toEqual([true, keys, [{ userId: 42, keys }]])
    } finally {
      resumeSave()
      spy.mockRestore()
    }
  })

  it('retries a busy quarantine without replacing an older copy from the same millisecond', async () => {
    const filePath = temporaryFilePath()
    const directory = path.dirname(filePath)
    const store = new ManagedCliKeyStore(filePath, fakeSafeStorage())
    fs.mkdirSync(directory, { recursive: true })
    const now = vi.spyOn(Date, 'now').mockReturnValue(1800000000000)
    const older = `${filePath}.corrupt-${Date.now()}`
    fs.writeFileSync(older, 'older')
    fs.writeFileSync(filePath, 'damaged')
    const rename = fs.promises.rename
    let attempts = 0
    const spy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (source, target) => {
      if (source === filePath && ++attempts === 1) throw Object.assign(new Error('busy'), { code: 'EPERM' })
      await rename(source, target)
    })
    try {
      await expect(store.save(42, [managedKey('codex')])).resolves.toBe(true)
      expect(attempts).toBe(2)
      expect(fs.readFileSync(older, 'utf8')).toBe('older')
      const backups = fs.readdirSync(directory).filter((name) => name.startsWith('managed-cli-keys.dat.corrupt-'))
      expect(backups.map((name) => fs.readFileSync(path.join(directory, name), 'utf8')).sort()).toEqual(['damaged', 'older'])
      await expect(store.read(42)).resolves.toEqual([managedKey('codex')])
    } finally {
      spy.mockRestore()
      now.mockRestore()
    }
  })

  it.each(['busy destination', 'new source', 'permanent failure'])('preserves files when quarantine encounters a %s', async (reason) => {
    const filePath = temporaryFilePath()
    const store = new ManagedCliKeyStore(filePath, fakeSafeStorage())
    fs.mkdirSync(path.dirname(filePath), { recursive: true })
    fs.writeFileSync(filePath, 'damaged')
    const rename = fs.promises.rename
    let attempted: string | undefined
    const spy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (source, target) => {
      if (source === filePath && !attempted) {
        attempted = String(target)
        if (reason === 'busy destination') fs.writeFileSync(target, 'existing')
        if (reason === 'new source') fs.writeFileSync(source, 'another writer')
        throw Object.assign(new Error('unavailable'), { code: reason === 'permanent failure' ? 'EIO' : 'EBUSY' })
      }
      await rename(source, target)
    })
    try {
      await expect(store.save(42, [managedKey('codex')])).rejects.toThrow('备份')
      expect(attempted).toBeTruthy()
      expect(fs.readFileSync(filePath, 'utf8')).toBe(reason === 'new source' ? 'another writer' : 'damaged')
      if (reason === 'busy destination') expect(fs.readFileSync(attempted!, 'utf8')).toBe('existing')
    } finally {
      spy.mockRestore()
    }
  })

  it('preserves the original cache when safeStorage temporarily fails to decrypt and encrypt', async () => {
    const filePath = temporaryFilePath()
    const storage = fakeSafeStorage()
    const store = new ManagedCliKeyStore(filePath, storage)
    const first = managedKey('codex')
    const second = managedKey('claude')
    await store.save(1, [first])
    const intact = fs.readFileSync(filePath, 'utf8')

    storage.decryptString = () => { throw new Error(first.key) }
    storage.encryptString = () => { throw new Error(second.key) }
    const failure = await store.save(2, [second]).catch((error: unknown) => error)

    expect(failure).toBeInstanceOf(Error)
    expect(fs.readdirSync(path.dirname(filePath)).some((name) => name.includes('.corrupt-'))).toBe(false)
    expect(fs.readFileSync(filePath, 'utf8')).toBe(intact)
    expect(String(failure)).not.toContain(first.key)
    expect(String(failure)).not.toContain(second.key)
    const recovered = new ManagedCliKeyStore(filePath, fakeSafeStorage())
    await expect(recovered.read(1)).resolves.toEqual([first])
    await expect(recovered.read(2)).resolves.toEqual([])
  })

  it('keeps the cache in place if safeStorage returns different text without throwing', async () => {
    const filePath = temporaryFilePath()
    const storage = fakeSafeStorage()
    const store = new ManagedCliKeyStore(filePath, storage)
    const first = managedKey('codex')
    await store.save(1, [first])
    const intact = fs.readFileSync(filePath, 'utf8')
    storage.decryptString = () => 'unreadable'

    await expect(store.save(2, [managedKey('claude')])).rejects.toThrow('系统安全存储不可用')
    expect(fs.readFileSync(filePath, 'utf8')).toBe(intact)
    expect(fs.readdirSync(path.dirname(filePath)).some((name) => name.includes('.corrupt-'))).toBe(false)
  })

  it('keeps the first account if decryption recovers during the storage check', async () => {
    const filePath = temporaryFilePath()
    const storage = fakeSafeStorage()
    const store = new ManagedCliKeyStore(filePath, storage)
    const first = managedKey('codex')
    const second = managedKey('claude')
    await store.save(1, [first])
    const decrypt = storage.decryptString
    storage.decryptString = () => {
      storage.decryptString = decrypt
      throw new Error('temporary decryption failure')
    }

    await expect(store.save(2, [second])).resolves.toBe(true)
    const recovered = new ManagedCliKeyStore(filePath, fakeSafeStorage())
    await expect(recovered.read(1)).resolves.toEqual([first])
    await expect(recovered.read(2)).resolves.toEqual([second])
    expect(fs.readdirSync(path.dirname(filePath)).some((name) => name.includes('.corrupt-'))).toBe(false)
  })

  it('accepts only the first queued save after a failed initial read on restart', async () => {
    const filePath = temporaryFilePath()
    const first = managedKey('codex')
    const second = managedKey('claude')
    await new ManagedCliKeyStore(filePath, fakeSafeStorage()).save(1, [first])

    const storage = fakeSafeStorage()
    const restarted = new ManagedCliKeyStore(filePath, storage)
    const decrypt = storage.decryptString
    storage.decryptString = () => { throw new Error('temporary decryption failure') }
    await expect(restarted.read(2)).rejects.toThrow()
    const revision = restarted.captureRevision()
    storage.decryptString = decrypt

    const saves = await Promise.all([
      restarted.save(2, [second], revision),
      restarted.save(2, [managedKey('grok')], revision),
    ])
    expect(saves).toEqual([true, false])
    const recovered = new ManagedCliKeyStore(filePath, fakeSafeStorage())
    await expect(recovered.read(1)).resolves.toEqual([first])
    await expect(recovered.read(2)).resolves.toEqual([second])
  })

  it('rejects a stale save after another instance changes a previously read cache', async () => {
    const filePath = temporaryFilePath()
    const writer = new ManagedCliKeyStore(filePath, fakeSafeStorage())
    await writer.save(1, [managedKey('codex')])
    const reader = new ManagedCliKeyStore(filePath, fakeSafeStorage())
    await reader.read(2)
    const revision = reader.captureRevision()
    await writer.save(2, [managedKey('claude')])

    await expect(reader.save(2, [managedKey('grok')], revision)).resolves.toBe(false)
    await expect(writer.read(2)).resolves.toEqual([managedKey('claude')])
  })

  describe.each(['missing', 'readable'])('with a %s cache', (state) => {
    it.each([
      { fault: 'encryption throws', encrypt: () => { throw new Error(managedKey('claude').key) } },
      { fault: 'encryption returns no bytes', encrypt: () => Buffer.alloc(0) },
      { fault: 'the ciphertext cannot be decrypted', encrypt: () => Buffer.from('unreadable') },
      { fault: 'the ciphertext decodes to a different record', encrypt: () => fakeSafeStorage().encryptString(JSON.stringify(persistedRecord(3))) },
      { fault: 'storage becomes unavailable before writing', encrypt: undefined },
      { fault: 'storage status throws', encrypt: undefined },
      { fault: 'storage becomes unavailable during encryption', encrypt: undefined },
    ])('leaves the cache untouched and reports a fixed error when $fault', async ({ encrypt, fault }) => {
      const filePath = temporaryFilePath()
      const storage = fakeSafeStorage()
      const store = new ManagedCliKeyStore(filePath, storage)
      if (state === 'readable') await store.save(1, [managedKey('codex')])
      const before = state === 'readable' ? fs.readFileSync(filePath) : null
      if (encrypt) {
        storage.encryptString = encrypt
      } else if (fault === 'storage status throws') {
        storage.isEncryptionAvailable = () => { throw new Error(managedKey('claude').key) }
      } else if (fault === 'storage becomes unavailable during encryption') {
        const encryptString = storage.encryptString
        storage.encryptString = (plain) => {
          storage.isEncryptionAvailable = () => false
          return encryptString(plain)
        }
      } else {
        let checks = 0
        storage.isEncryptionAvailable = () => ++checks === 1
      }

      await expect(store.save(2, [managedKey('claude')])).rejects.toThrow(/^系统安全存储不可用，无法保存托管密钥$/)
      const directory = path.dirname(filePath)
      expect(fs.existsSync(directory) ? fs.readdirSync(directory) : []).toEqual(before ? [path.basename(filePath)] : [])
      if (before) expect(fs.readFileSync(filePath)).toEqual(before)
    })
  })

  it('rethrows a non-decrypt read failure instead of discarding every cached account', async () => {
    const filePath = temporaryFilePath()
    fs.mkdirSync(path.dirname(filePath), { recursive: true })
    const store = new ManagedCliKeyStore(filePath, fakeSafeStorage())
    await store.save(42, providerIds.map((provider) => managedKey(provider)))
    const intact = fs.readFileSync(filePath, 'utf8')
    // A file larger than the read limit is rejected before any decryption is
    // attempted -- the same class as an nlink !== 1 or mid-read change that an
    // antivirus scanner or a sync client can produce at any moment.
    fs.appendFileSync(filePath, 'x'.repeat(64 * 1024))

    await expect(store.save(99, [managedKey('codex')])).rejects.toThrow('超过 64 KB 安全上限')

    expect(fs.readFileSync(filePath, 'utf8').startsWith(intact)).toBe(true)
    expect(fs.readdirSync(path.dirname(filePath)).some((name) => name.includes('.corrupt-'))).toBe(false)
  })

  it('does not move a damaged file for a save that is already stale', async () => {
    const filePath = temporaryFilePath()
    const store = new ManagedCliKeyStore(filePath, fakeSafeStorage())
    const staleRevision = store.captureRevision()
    await store.save(42, [managedKey('claude')])
    fs.writeFileSync(filePath, 'damaged')

    await expect(store.save(42, [managedKey('codex')], staleRevision)).resolves.toBe(false)
    expect(fs.readFileSync(filePath, 'utf8')).toBe('damaged')
    expect(fs.readdirSync(path.dirname(filePath)).some((name) => name.includes('.corrupt-'))).toBe(false)
  })

  it('keeps the newly quarantined file when the system clock moves back', async () => {
    const filePath = temporaryFilePath()
    const directory = path.dirname(filePath)
    fs.mkdirSync(directory, { recursive: true })
    fs.writeFileSync(filePath, 'damaged')
    const future = Date.now() + 86_400_000
    for (const offset of [1, 2, 3]) fs.writeFileSync(`${filePath}.corrupt-${future + offset}`, 'older')
    const unrelated = `${filePath}.corrupt-1-my-notes`
    fs.writeFileSync(unrelated, 'unrelated')

    await expect(new ManagedCliKeyStore(filePath, fakeSafeStorage()).save(42, [managedKey('codex')])).resolves.toBe(true)
    const copies = fs.readdirSync(directory).filter((name) => name.includes('.corrupt-') && name !== path.basename(unrelated))
    expect(copies).toHaveLength(3)
    expect(copies.map((name) => fs.readFileSync(path.join(directory, name), 'utf8'))).toContain('damaged')
    expect(fs.readFileSync(unrelated, 'utf8')).toBe('unrelated')
  })

  it('preserves another account rebuilt while the damaged cache is being quarantined', async () => {
    const filePath = temporaryFilePath()
    const storage = fakeSafeStorage()
    const store = new ManagedCliKeyStore(filePath, storage)
    const other = new ManagedCliKeyStore(filePath, storage)
    fs.mkdirSync(path.dirname(filePath), { recursive: true })
    fs.writeFileSync(filePath, 'damaged')
    const rename = fs.promises.rename
    const spy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (source, target) => {
      await rename(source, target)
      if (source === filePath) await other.save(73, [managedKey('claude')])
    })
    try {
      await expect(store.save(42, [managedKey('codex')])).resolves.toBe(true)
      await expect(store.read(73)).resolves.toEqual([managedKey('claude')])
      await expect(store.read(42)).resolves.toEqual([managedKey('codex')])
    } finally {
      spy.mockRestore()
    }
  })

  it('keeps at most three quarantined copies of a damaged cache', async () => {
    const filePath = temporaryFilePath()
    const directory = path.dirname(filePath)
    fs.mkdirSync(directory, { recursive: true })
    fs.writeFileSync(filePath, 'broken encrypted payload', 'utf8')
    for (const stamp of [1, 2, 3, 4, 5]) {
      fs.writeFileSync(`${filePath}.corrupt-${stamp}`, 'older damaged payload', 'utf8')
    }
    const store = new ManagedCliKeyStore(filePath, fakeSafeStorage())

    await expect(store.save(42, [managedKey('codex')])).resolves.toBe(true)

    const quarantined = fs.readdirSync(directory).filter((name) => name.includes('.corrupt-'))
    expect(quarantined).toHaveLength(3)
    expect(quarantined.some((name) => name.endsWith('.corrupt-1'))).toBe(false)
    expect(quarantined.some((name) => name.endsWith('.corrupt-5'))).toBe(true)
  })

  it('refuses to persist through safeStorage\'s plaintext backend', async () => {
    const filePath = temporaryFilePath()
    const store = new ManagedCliKeyStore(filePath, fakeSafeStorage({
      getSelectedStorageBackend: () => 'basic_text',
    }))

    await expect(store.save(42, [managedKey('codex')])).rejects.toThrow('已拒绝写入托管密钥')
    await expect(store.read(42)).rejects.toThrow('已拒绝写入托管密钥')
    expect(fs.existsSync(filePath)).toBe(false)
  })

  it('removes a key only from the matching user record', async () => {
    const store = new ManagedCliKeyStore(temporaryFilePath(), fakeSafeStorage())
    const keys = providerIds.map((provider) => managedKey(provider))
    await store.save(42, keys)

    await store.remove(99, managedKey('codex').id)
    await expect(store.read(42)).resolves.toEqual(keys)

    await store.remove(42, managedKey('codex').id)
    await expect(store.read(42)).resolves.toEqual(
      keys.filter((entry) => entry.provider !== 'codex'),
    )
  })

  it('fails explicitly without reading the server when OS encryption is unavailable', async () => {
    const filePath = temporaryFilePath()
    const store = new ManagedCliKeyStore(filePath, fakeSafeStorage({
      isEncryptionAvailable: () => false,
    }))

    await expect(store.save(42, [managedKey('codex')]))
      .rejects.toThrow('系统安全存储不可用，无法保存托管密钥')

    expect(fs.existsSync(filePath)).toBe(false)
    await expect(store.read(42)).rejects.toThrow('系统安全存储不可用，无法保存托管密钥')
  })
})


describe('managed key realm validation', () => {
  it('persists dynamic groups only in the explicitly selected realm store', async () => {
    const file = temporaryFilePath()
    const cipher = fakeSafeStorage()
    const apiKeys = providerIds.map((provider) => ({
      ...managedKey(provider),
      group: provider === 'codex' ? 'Codex-Professional-Relay' : sub2ApiManagedCliKeyProfiles[provider].group,
    }))
    const api = new ManagedCliKeyStore(file, cipher, 'solov-api')
    await expect(api.save(7, apiKeys)).resolves.toBe(true)
    expect(await new ManagedCliKeyStore(file, cipher, 'solov-api').read(7)).toEqual(apiKeys)
    await expect(new ManagedCliKeyStore(file, cipher).read(7)).rejects.toThrow('已损坏或无法解密')
    expect(await api.read(7)).toEqual(apiKeys)
  })
})

describe('ManagedCliKeyStore session-only mode (Linux without a keyring)', () => {
  it('keeps keys for this run without a usable keyring and never creates the file', async () => {
    const filePath = temporaryFilePath()
    const store = new ManagedCliKeyStore(filePath, fakeSafeStorage({
      isEncryptionAvailable: () => false,
      getSelectedStorageBackend: () => 'basic_text',
    }), 'solov', 'session-only')

    await expect(store.save(42, [managedKey('codex'), managedKey('claude')])).resolves.toBe(true)
    await expect(store.read(42)).resolves.toEqual([managedKey('codex'), managedKey('claude')])
    await store.remove(42, managedKey('codex').id)
    await expect(store.read(42)).resolves.toEqual([managedKey('claude')])
    await expect(store.read(7)).resolves.toEqual([])
    expect(fs.existsSync(path.dirname(filePath))).toBe(false)
  })

  it('rejects a stale save the same way the file cache does', async () => {
    const store = new ManagedCliKeyStore(temporaryFilePath(), fakeSafeStorage(), 'solov', 'session-only')
    const revision = store.captureRevision()
    await store.save(42, [managedKey('codex')])
    await expect(store.save(42, [managedKey('gemini')], revision)).resolves.toBe(false)
    await expect(store.read(42)).resolves.toEqual([managedKey('codex')])
  })

  it('hands out copies, so a caller cannot edit the cached record', async () => {
    const store = new ManagedCliKeyStore(temporaryFilePath(), fakeSafeStorage(), 'solov', 'session-only')
    await store.save(42, [managedKey('codex')])
    const [entry] = await store.read(42)
    entry.key = 'sk-tampered-value-123456'
    await expect(store.read(42)).resolves.toEqual([managedKey('codex')])
  })

  it('keeps refusing in the default durable mode', async () => {
    const store = new ManagedCliKeyStore(temporaryFilePath(), fakeSafeStorage({ isEncryptionAvailable: () => false }))
    await expect(store.read(42)).rejects.toThrow('系统安全存储不可用')
  })
})

// xm 站 2026-10-16 删掉的老分组名，按 catalog.ts 逐字抄写。
const retiredXmGroups: Record<ProviderId, string> = {
  claude: 'Claude-MAX订阅',
  codex: 'GPT-中转/订阅',
  grok: 'Grok-中转/订阅',
  gemini: 'Gemini-中转/订阅',
}

function writeRecord(filePath: string, record: PersistedManagedCliKeys, storage: SafeStorageLike): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, encodePersistedManagedCliKeys(record, storage))
}

describe('group names the xm site retired', () => {
  it('still reads a cache an old version wrote before it recorded the site, under the current names', async () => {
    const filePath = temporaryFilePath()
    const storage = fakeSafeStorage()
    const record = persistedRecord()
    record.accounts[0].keys = record.accounts[0].keys.map((entry) => ({ ...entry, group: retiredXmGroups[entry.provider] }))
    writeRecord(filePath, record, storage)

    expect(isPersistedManagedCliKeys(record, 'solov')).toBe(true)
    // 历史账号那套后端从没用过这些名字。
    expect(isPersistedManagedCliKeys(record, 'solov-api')).toBe(false)
    expect(await new ManagedCliKeyStore(filePath, storage).read(42)).toEqual(providerIds.map((provider) => managedKey(provider)))
  })

  it('hands out the current name for a key a later version cached under the old one', async () => {
    const filePath = temporaryFilePath()
    const storage = fakeSafeStorage()
    const record = persistedRecord()
    record.siteId = 'solov'
    record.accounts[0].keys = record.accounts[0].keys.map((entry) => (
      entry.provider === 'codex' ? { ...entry, group: retiredXmGroups.codex } : entry.provider === 'claude' ? { ...entry, group: 'Claude AWS-B' } : entry
    ))
    writeRecord(filePath, record, storage)

    const keys = await new ManagedCliKeyStore(filePath, storage, 'solov').read(42)
    expect(keys.find((entry) => entry.provider === 'codex')?.group).toBe('GPT')
    // 用户自己挑的、不是老名字的分组不动。
    expect(keys.find((entry) => entry.provider === 'claude')?.group).toBe('Claude AWS-B')
  })

  it('leaves the history account cache alone', async () => {
    const filePath = temporaryFilePath()
    const storage = fakeSafeStorage()
    const keys = providerIds.map((provider) => ({ ...managedKey(provider), group: provider === 'codex' ? retiredXmGroups.codex : sub2ApiManagedCliKeyProfiles[provider].group }))
    const store = new ManagedCliKeyStore(filePath, storage, 'solov-api')
    await store.save(7, keys)
    expect(await store.read(7)).toEqual(keys)
  })
})

// #1153：开机补写只认「缓存以前给这家、后来换掉的那把」，客户自己选的那把要认得出不是。
describe('keys the cache replaced', () => {
  const replacement = (provider: ProviderId, suffix: string): StoredManagedCliKey => ({
    ...managedKey(provider), id: 100 + suffix.length, key: `sk-${provider}-${suffix}-secret-123456`,
  })

  it('remembers which key each tool had before, newest first and at most three', async () => {
    const store = new ManagedCliKeyStore(temporaryFilePath(), fakeSafeStorage())
    const others = providerIds.filter((provider) => provider !== 'claude').map((provider) => managedKey(provider))
    const sequence = ['first', 'second', 'third', 'fourth', 'fifth'].map((suffix) => replacement('claude', suffix))
    for (const entry of sequence) await store.save(42, [entry, ...others])

    const keys = await store.read(42)
    expect(keys.find((entry) => entry.provider === 'claude')?.replacedKeyDigests)
      .toEqual(['fourth', 'third', 'second'].map((suffix) => managedKeyDigest(replacement('claude', suffix).key)))
    // 没换过的那几家什么也不附。
    for (const provider of providerIds.filter((entry) => entry !== 'claude')) {
      expect(keys.find((entry) => entry.provider === provider)).toEqual(managedKey(provider))
    }
  })

  it('keeps the history out of the saved entries and never stores an old key itself', async () => {
    const filePath = temporaryFilePath()
    const storage = fakeSafeStorage()
    const store = new ManagedCliKeyStore(filePath, storage)
    await store.save(42, [managedKey('codex')])
    const [current] = await store.read(42)
    await store.save(42, [{ ...current, key: replacement('codex', 'new').key, replacedKeyDigests: ['0'.repeat(64)] }])

    const record = decodePersistedManagedCliKeys(fs.readFileSync(filePath, 'utf8'), storage)
    expect(record?.accounts[0].keys[0]).not.toHaveProperty('replacedKeyDigests')
    expect(record?.accounts[0].replacedKeys).toEqual({ codex: [managedKeyDigest(managedKey('codex').key)] })
    expect(JSON.stringify(record)).not.toContain(managedKey('codex').key)
  })

  it('still remembers a key it dropped before the next one was issued', async () => {
    const store = new ManagedCliKeyStore(temporaryFilePath(), fakeSafeStorage())
    await store.save(42, [managedKey('codex'), managedKey('claude')])
    // 分组被删：旧那把先从缓存里拿掉，下一轮才签出新的。
    await store.save(42, [managedKey('claude')])
    await store.save(42, [replacement('codex', 'new'), managedKey('claude')])
    expect((await store.read(42)).find((entry) => entry.provider === 'codex')?.replacedKeyDigests)
      .toEqual([managedKeyDigest(managedKey('codex').key)])

    // 失效重签：先 remove 再存新的。
    await store.remove(42, managedKey('claude').id)
    await store.save(42, [replacement('codex', 'new'), replacement('claude', 'new')])
    expect((await store.read(42)).find((entry) => entry.provider === 'claude')?.replacedKeyDigests)
      .toEqual([managedKeyDigest(managedKey('claude').key)])
  })

  it('does not count the key a tool is using now, even if it was replaced before', async () => {
    const store = new ManagedCliKeyStore(temporaryFilePath(), fakeSafeStorage())
    await store.save(42, [managedKey('codex')])
    await store.save(42, [replacement('codex', 'new')])
    await store.save(42, [managedKey('codex')])
    expect((await store.read(42))[0].replacedKeyDigests).toEqual([managedKeyDigest(replacement('codex', 'new').key)])
    // 同一把 Key 只是改了分组名，不算换掉。
    await store.save(42, [{ ...managedKey('codex'), group: 'GPT' }])
    expect((await store.read(42))[0].replacedKeyDigests).toEqual([managedKeyDigest(replacement('codex', 'new').key)])
  })

  it('reads a cache whose history it cannot make sense of instead of discarding every key', async () => {
    const filePath = temporaryFilePath()
    const storage = fakeSafeStorage()
    const record = persistedRecord()
    record.siteId = 'solov'
    // 别的版本或损坏写下的形状，类型上本来就不该写得出来。
    const account = record.accounts[0] as unknown as Record<string, unknown>
    account.replacedKeys = { codex: ['not-a-digest', 42], claude: 'nope', unknown: [managedKeyDigest('sk-x')] }
    writeRecord(filePath, record, storage)
    expect(await new ManagedCliKeyStore(filePath, storage, 'solov').read(42)).toEqual(providerIds.map((provider) => managedKey(provider)))

    account.replacedKeys = ['codex']
    expect(isPersistedManagedCliKeys(record, 'solov')).toBe(false)
  })

  it('recognises only a replaced key of the same tool that is not the current one', () => {
    const old = managedKey('codex').key
    const cached = [{ ...replacement('codex', 'new'), replacedKeyDigests: [managedKeyDigest(old)] }]
    expect(isReplacedManagedKey('codex', old, cached)).toBe(true)
    expect(isReplacedManagedKey('codex', 'sk-customer-chosen-secret-123456', cached)).toBe(false)
    expect(isReplacedManagedKey('codex', cached[0].key, cached)).toBe(false)
    expect(isReplacedManagedKey('claude', old, cached)).toBe(false)
    expect(isReplacedManagedKey('codex', old, [])).toBe(false)
    expect(isReplacedManagedKey('codex', '', cached)).toBe(false)
  })
})

describe('the cached group check (#1157 item 8)', () => {
  const check = { at: Date.parse('2026-10-18T02:00:00.000Z'), succeeded: true, hints: managedKeyDigest('hints') }

  it('remembers the last group check across a restart without bumping the key revision', async () => {
    const filePath = temporaryFilePath()
    const storage = fakeSafeStorage()
    const keys = providerIds.map((provider) => managedKey(provider))
    const store = new ManagedCliKeyStore(filePath, storage)
    await store.save(42, keys)
    await store.read(42)
    const revision = store.captureRevision()

    await store.saveGroupCheck(42, check)

    expect(store.captureRevision()).toBe(revision)
    await expect(new ManagedCliKeyStore(filePath, storage).readGroupCheck(42)).resolves.toEqual(check)
    // 同步那一轮记下查过以后再存换好的 Key，不能被当成「缓存被别的操作改过」。
    await expect(store.save(42, [{ ...managedKey('codex'), id: 500, key: 'sk-codex-replacement-secret-123456' }], revision)).resolves.toBe(true)
    await expect(store.readGroupCheck(42)).resolves.toEqual(check)
    await store.remove(42, 500)
    await expect(store.readGroupCheck(42)).resolves.toEqual(check)
  })

  it('records nothing for an account without cached keys and keeps checks apart per account', async () => {
    const store = new ManagedCliKeyStore(temporaryFilePath(), fakeSafeStorage())
    await store.saveGroupCheck(42, check)
    await expect(store.readGroupCheck(42)).resolves.toBeUndefined()

    await store.save(42, [managedKey('codex')])
    await store.save(7, [managedKey('claude')])
    await store.saveGroupCheck(42, check)
    await expect(store.readGroupCheck(42)).resolves.toEqual(check)
    await expect(store.readGroupCheck(7)).resolves.toBeUndefined()
  })

  it('reads a check it cannot make sense of as never checked, keeping every key', async () => {
    const filePath = temporaryFilePath()
    const storage = fakeSafeStorage()
    for (const groupCheck of [
      'yesterday',
      { ...check, at: -1 },
      { ...check, at: 1.5 },
      { ...check, succeeded: 'yes' },
      { ...check, hints: '[["GPT"]]' },
    ]) {
      const record = persistedRecord()
      ;(record.accounts[0] as unknown as Record<string, unknown>).groupCheck = groupCheck
      writeRecord(filePath, record, storage)
      const store = new ManagedCliKeyStore(filePath, storage)
      await expect(store.read(42)).resolves.toEqual(providerIds.map((provider) => managedKey(provider)))
      await expect(store.readGroupCheck(42)).resolves.toBeUndefined()
    }
    // 没对照时指纹是空串。
    const record = persistedRecord()
    record.accounts[0].groupCheck = { ...check, hints: '' }
    writeRecord(filePath, record, storage)
    await expect(new ManagedCliKeyStore(filePath, storage).readGroupCheck(42)).resolves.toEqual({ ...check, hints: '' })
  })

  it('answers never checked when the cache cannot be read', async () => {
    const filePath = temporaryFilePath()
    fs.mkdirSync(path.dirname(filePath), { recursive: true })
    fs.writeFileSync(filePath, 'not ciphertext')
    await expect(new ManagedCliKeyStore(filePath, fakeSafeStorage()).readGroupCheck(42)).resolves.toBeUndefined()
    await expect(new ManagedCliKeyStore(temporaryFilePath(), fakeSafeStorage({ isEncryptionAvailable: () => false })).readGroupCheck(42))
      .resolves.toBeUndefined()
  })
})

// 0.2.24 深查 R1：画图技能以前每次开机都取一次明文，跟登录共用按 IP 的限流。它用的两把记在同一份加密缓存里。
describe('the keys the image skill last wrote', () => {
  const skillKeys: ManagedSkillKeys = {
    codex: { id: 7, group: managedCliKeyProfiles.codex.group, name: 'tester-codex', key: 'sk-skill-codex-secret-123456' },
    image: { id: 42, group: '图片模型', name: 'tester-图片模型', key: 'sk-skill-image-secret-123456' },
  }

  function countingSafeStorage() {
    const storage = fakeSafeStorage()
    let writes = 0
    return {
      storage: { ...storage, encryptString: (plainText: string) => { writes += 1; return storage.encryptString(plainText) } },
      writes: () => writes,
    }
  }

  it('decrypts one record for usage and only includes listed tools and skill fingerprints for this account', async () => {
    const storage = fakeSafeStorage()
    const decrypt = vi.spyOn(storage, 'decryptString')
    const store = new ManagedCliKeyStore(temporaryFilePath(), storage)
    const codex = managedKey('codex')
    const claude = managedKey('claude')
    const other = managedKey('grok')
    const image = skillKeys.image!
    await store.save(42, [claude, { ...codex, key: 'sk-earlier-test-value' }])
    await store.save(42, [claude, codex])
    await store.saveSkillKeys(42, skillKeys)
    await store.save(7, [other])
    const listed = new Map([codex, other, image].map(({ id, group, name }) => [id, { group, name }]))
    decrypt.mockClear()
    const usage = await store.readUsage(42, listed)
    expect(decrypt).toHaveBeenCalledOnce()
    expect(usage).toEqual({
      tools: [codex], skills: { image: { id: image.id, group: image.group, digest: managedKeyDigest(image.key) } },
    })
    expect(JSON.stringify(usage)).not.toContain(image.key)
    await expect(store.readUsage(99, listed)).resolves.toEqual({ tools: [], skills: {} })
    listed.set(codex.id, { group: 'other', name: codex.name })
    listed.set(image.id, { group: image.group, name: 'changed' })
    await expect(store.readUsage(42, listed)).resolves.toEqual({ tools: [], skills: {} })
    decrypt.mockClear()
    await expect(store.readUsage(42, new Map())).resolves.toEqual({ tools: [], skills: {} })
    expect(decrypt).not.toHaveBeenCalled()
  })

  it('remembers them across a restart without bumping the key revision, and keeps them through tool key saves', async () => {
    const filePath = temporaryFilePath()
    const storage = fakeSafeStorage()
    const store = new ManagedCliKeyStore(filePath, storage)
    await store.save(42, providerIds.map((provider) => managedKey(provider)))
    await store.read(42)
    const revision = store.captureRevision()

    await store.saveSkillKeys(42, skillKeys)

    expect(store.captureRevision()).toBe(revision)
    await expect(new ManagedCliKeyStore(filePath, storage).readSkillKeys(42)).resolves.toEqual(skillKeys)
    // 同步那一轮正要存的工具 Key 不能被当成「缓存被别的操作改过」。
    await expect(store.save(42, [{ ...managedKey('codex'), id: 500, key: 'sk-codex-replacement-secret-123456' }], revision)).resolves.toBe(true)
    await expect(store.readSkillKeys(42)).resolves.toEqual(skillKeys)
    await store.remove(42, 500)
    await expect(store.readSkillKeys(42)).resolves.toEqual(skillKeys)
    await expect(store.readSkillKeys(7)).resolves.toBeUndefined()
  })

  it('takes the one it is not given away and does not rewrite the cache when nothing changed', async () => {
    const { storage, writes } = countingSafeStorage()
    const store = new ManagedCliKeyStore(temporaryFilePath(), storage)
    await store.save(42, [managedKey('codex')])
    await store.saveSkillKeys(42, skillKeys)
    const afterFirst = writes()

    await store.saveSkillKeys(42, { ...skillKeys })
    expect(writes()).toBe(afterFirst)

    await store.saveSkillKeys(42, { codex: skillKeys.codex })
    expect(writes()).toBe(afterFirst + 1)
    await expect(store.readSkillKeys(42)).resolves.toEqual({ codex: skillKeys.codex })
    await store.saveSkillKeys(42, {})
    await expect(store.readSkillKeys(42)).resolves.toBeUndefined()
  })

  it('records nothing for an account without cached tool keys', async () => {
    const store = new ManagedCliKeyStore(temporaryFilePath(), fakeSafeStorage())
    await store.saveSkillKeys(42, skillKeys)
    await expect(store.readSkillKeys(42)).resolves.toBeUndefined()
  })

  it.each(['solov', 'solov-api'] as const)('keeps an independent image-only choice on %s without changing the pending tool save', async site => {
    const file = temporaryFilePath()
    const { storage, writes } = countingSafeStorage()
    const store = new ManagedCliKeyStore(file, storage, site)
    await store.saveSkillKeys(7, {}, { allowStandalone: true })
    expect(writes()).toBe(0)
    const revision = store.captureRevision()
    const image = { image: skillKeys.image }
    await store.saveSkillKeys(7, image, { allowStandalone: true })
    await store.saveSkillKeys(7, image, { allowStandalone: true })
    expect(writes()).toBe(1)
    expect(store.captureRevision()).toBe(revision)
    const restarted = new ManagedCliKeyStore(file, storage, site)
    expect(await restarted.readSkillKeys(7)).toEqual(image)
    expect(await restarted.read(7)).toEqual([])
    expect(await restarted.readSkillKeys(8)).toBeUndefined()
    expect(await store.save(7, [managedKey('codex')], revision)).toBe(true)
    expect(await store.readSkillKeys(7)).toEqual(image)
    await store.saveSkillKeys(8, image, { allowStandalone: true })
    expect(await store.read(7)).toEqual([managedKey('codex')])
    expect(await store.readSkillKeys(8)).toEqual(image)
    await store.remove(8, image.image!.id)
    expect(await store.readSkillKeys(8)).toBeUndefined()
    expect(await store.readSkillKeys(7)).toEqual(image)
  })

  it('retains a legacy account when adding a standalone skill and never replaces an unreadable file', async () => {
    const storage = fakeSafeStorage()
    const file = temporaryFilePath()
    fs.mkdirSync(path.dirname(file))
    const legacy = { version: 1, ...persistedRecord().accounts[0] }
    fs.writeFileSync(file, storage.encryptString(JSON.stringify(legacy)).toString('base64'))
    const store = new ManagedCliKeyStore(file, storage)
    await store.saveSkillKeys(8, skillKeys, { allowStandalone: true })
    const reopened = new ManagedCliKeyStore(file, storage)
    expect(await reopened.read(legacy.userId)).toEqual(legacy.keys)
    expect(await reopened.readSkillKeys(8)).toEqual(skillKeys)
    fs.writeFileSync(file, 'unreadable')
    await expect(store.saveSkillKeys(9, skillKeys, { allowStandalone: true })).rejects.toThrow('已损坏')
    expect(fs.readFileSync(file, 'utf8')).toBe('unreadable')
  })

  it('never mixes standalone skills with another user in session-only storage with random account and key ids', async () => {
    const file = temporaryFilePath()
    const id = fc.integer({ min: 1, max: 1_000_000_000 })
    await fc.assert(fc.asyncProperty(id, id, fc.constantFrom('solov' as const, 'solov-api' as const), async (user, keyId, site) => {
      const store = new ManagedCliKeyStore(file, fakeSafeStorage({ isEncryptionAvailable: () => false }), site, 'session-only')
      const other = user + 1
      const existing = { ...managedKey('codex'), id: keyId }
      await store.save(other, [existing])
      const skill = { image: { ...skillKeys.image!, id: keyId } }
      await store.saveSkillKeys(user, skill, { allowStandalone: true })
      expect(await store.readSkillKeys(user)).toEqual(skill)
      expect(await store.readSkillKeys(other)).toBeUndefined()
      await store.remove(user, keyId)
      expect(await store.readSkillKeys(user)).toBeUndefined()
      expect(await store.read(other)).toEqual([existing])
    }), { numRuns: 100 })
    expect(fs.existsSync(file)).toBe(false)
  })

  it('forgets a revoked one, bumping the revision only when a tool held it too', async () => {
    const store = new ManagedCliKeyStore(temporaryFilePath(), fakeSafeStorage())
    const codex = { ...managedKey('codex'), id: 7, key: skillKeys.codex!.key }
    await store.save(42, [codex, managedKey('claude')])
    await store.saveSkillKeys(42, skillKeys)
    await store.read(42)
    const revision = store.captureRevision()

    await store.remove(42, 42)
    expect(store.captureRevision()).toBe(revision)
    await expect(store.readSkillKeys(42)).resolves.toEqual({ codex: skillKeys.codex })
    await expect(store.read(42)).resolves.toEqual([codex, managedKey('claude')])

    await store.remove(42, 7)
    expect(store.captureRevision()).toBe(revision + 1)
    await expect(store.readSkillKeys(42)).resolves.toBeUndefined()
    await expect(store.read(42)).resolves.toEqual([managedKey('claude')])
  })

  it('reads entries it cannot make sense of as never remembered, keeping every tool key', async () => {
    const filePath = temporaryFilePath()
    const storage = fakeSafeStorage()
    for (const value of [
      'yesterday',
      { codex: { ...skillKeys.codex, id: 0 } },
      { codex: { ...skillKeys.codex, key: 'not-a-key' } },
      { image: { ...skillKeys.image, group: ' 图片模型' } },
      { image: { ...skillKeys.image, name: '' } },
    ]) {
      const record = persistedRecord()
      ;(record.accounts[0] as unknown as Record<string, unknown>).skillKeys = value
      writeRecord(filePath, record, storage)
      const store = new ManagedCliKeyStore(filePath, storage)
      await expect(store.read(42)).resolves.toEqual(providerIds.map((provider) => managedKey(provider)))
      await expect(store.readSkillKeys(42)).resolves.toBeUndefined()
    }
    expect(readManagedSkillKeys({ codex: skillKeys.codex, image: 'broken' })).toEqual({ codex: skillKeys.codex })
  })

  it('answers nothing remembered when the cache cannot be read', async () => {
    const filePath = temporaryFilePath()
    fs.mkdirSync(path.dirname(filePath), { recursive: true })
    fs.writeFileSync(filePath, 'not ciphertext')
    await expect(new ManagedCliKeyStore(filePath, fakeSafeStorage()).readSkillKeys(42)).resolves.toBeUndefined()
    await expect(new ManagedCliKeyStore(temporaryFilePath(), fakeSafeStorage({ isEncryptionAvailable: () => false })).readSkillKeys(42))
      .resolves.toBeUndefined()
  })

  it('still fits sixteen full accounts under the size the cache reads back', () => {
    const secret = (seed: string) => `sk-${seed.padEnd(48, 'x')}`
    const group = '超长的分组名字用来压一压大小上限试试看'
    const record: PersistedManagedCliKeys = {
      version: 2,
      siteId: 'solov',
      revision: 1,
      accounts: Array.from({ length: 16 }, (_, index) => ({
        userId: index + 1,
        updatedAt: '2026-11-09T00:00:00.000Z',
        keys: providerIds.map((provider, slot) => ({
          id: 100_000 + index * 10 + slot,
          provider,
          group,
          name: `用户名用户名用户名-${group}`.slice(0, 50),
          key: secret(`${index}${provider}`),
        })),
        replacedKeys: Object.fromEntries(providerIds.map((provider) => [provider, [0, 1, 2].map((n) => managedKeyDigest(`${index}${provider}${n}`))])),
        groupCheck: { at: Date.parse('2026-11-09T00:00:00.000Z'), succeeded: true, hints: managedKeyDigest('hints') },
        skillKeys: {
          codex: { id: 200_000 + index, group, name: `用户名用户名用户名-${group}`.slice(0, 50), key: secret(`${index}skill-codex`) },
          image: { id: 300_000 + index, group, name: `用户名用户名用户名-${group}`.slice(0, 50), key: secret(`${index}skill-image`) },
        },
      })),
    }
    expect(isPersistedManagedCliKeys(record, 'solov')).toBe(true)
    expect(Buffer.byteLength(encodePersistedManagedCliKeys(record, fakeSafeStorage()))).toBeLessThan(64 * 1024)
  })
})
