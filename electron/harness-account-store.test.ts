import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SafeStorageLike } from './account-session-store'
import { createHarnessAccountStore } from './harness-account-store'
import type { RealmAccountOwner } from './realm-account'
import { setRelocatedFolderPolicy } from './relocated-folders'

const xm: RealmAccountOwner = { realmId: 'xm-account', userId: '7' }
const api: RealmAccountOwner = { realmId: 'api-account', userId: '7' }
const another: RealmAccountOwner = { ...xm, userId: '8' }
const own = 'customer-own-credential'
const managed = 'xingmang-account'
const firstKey = 'sk-testHarnessAlpha123456'
const secondKey = 'sk-testHarnessBeta654321'
const defaults = { source: managed, ownKeyConfigured: false }
const roots: string[] = []

function current(): boolean { return true }

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-harness-store-'))
  roots.push(root)
  const userDataPath = path.join(root, 'userData')
  const file = (owner: RealmAccountOwner) => path.join(userDataPath, 'harness-accounts', 'v1', owner.realmId, `user-${owner.userId}`, 'account.dat')
  // Only the test cipher knows what each opaque blob stands for, including across store restarts.
  const records = new Map<string, string>()
  const storage: SafeStorageLike = {
    isEncryptionAvailable: () => true,
    encryptString(text) {
      const id = `mock-ciphertext-${records.size + 1}`
      records.set(id, text)
      return Buffer.from(id)
    },
    decryptString(bytes) {
      const text = records.get(bytes.toString())
      if (!text) throw new Error('foreign ciphertext')
      return text
    },
  }
  const open = () => createHarnessAccountStore({ userDataPath, storage })
  return { root, userDataPath, file, storage, open, store: open() }
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  setRelocatedFolderPolicy(null)
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})

describe('Harness account store', () => {
  it('pins a running session to its original key across writers, including remove and re-add', async () => {
    const { store, open, file } = fixture()
    const writer = open()
    await store.saveOwnKey(xm, firstKey, current)
    const revision = await store.getOwnKeyRevision(xm, current)
    expect(revision).toBeTruthy()
    const original = fs.readFileSync(file(xm), 'utf8')
    await writer.saveOwnKey(xm, '  ' + firstKey + '\u200B', current)
    expect(fs.readFileSync(file(xm), 'utf8')).toBe(original)
    await writer.selectSource(xm, own, current)
    await expect(store.readOwnKey(xm, current, revision)).resolves.toBe(firstKey)
    await writer.saveOwnKey(xm, secondKey, current)
    await expect(store.readOwnKey(xm, current, revision)).rejects.toThrow('授权已失效')
    const replacement = await store.getOwnKeyRevision(xm, current)
    await writer.removeOwnKey(xm, current)
    await writer.saveOwnKey(xm, secondKey, current)
    await expect(store.readOwnKey(xm, current, replacement)).rejects.toThrow('授权已失效')
    await expect(store.readOwnKey(xm, current, null)).rejects.toThrow('授权已失效')
  })

  it('defaults to the signed-in account without creating directories or consulting external Harness state', async () => {
    const { root, userDataPath, store } = fixture()
    const external = path.join(root, 'external')
    fs.mkdirSync(external)
    fs.writeFileSync(path.join(external, 'credentials.json'), secondKey)
    vi.stubEnv('DSH_HOME', external)
    await expect(store.getStatus(xm, current)).resolves.toStrictEqual(defaults)
    await expect(store.readOwnKey(xm, current, null)).resolves.toBeNull()
    await expect(store.removeOwnKey(xm, current)).resolves.toStrictEqual(defaults)
    await expect(store.selectSource(xm, own, current)).rejects.toThrow('DeepSeek 密钥')
    expect(fs.existsSync(userDataPath)).toBe(false)
    await store.saveOwnKey(xm, firstKey, current)
    expect(fs.readdirSync(external)).toEqual(['credentials.json'])
    expect(fs.readFileSync(path.join(external, 'credentials.json'), 'utf8')).toBe(secondKey)
    expect(fs.readdirSync(userDataPath)).toEqual(['harness-accounts'])
  })

  it('keeps only an encrypted record and never changes the chosen payer implicitly, including on revocation', async () => {
    const { open, store, file } = fixture()
    await expect(store.saveOwnKey(xm, '  ' + firstKey + '\u200B', current)).resolves.toStrictEqual({ ...defaults, ownKeyConfigured: true })
    const bytes = fs.readFileSync(file(xm), 'utf8')
    expect(bytes).not.toContain(firstKey)
    expect(Buffer.from(bytes, 'base64').toString()).toBe('mock-ciphertext-1')
    await expect(store.selectSource(xm, own, current)).resolves.toStrictEqual({ source: own, ownKeyConfigured: true })
    await expect(open().getStatus(xm, current)).resolves.toStrictEqual({ source: own, ownKeyConfigured: true })
    await expect(open().readOwnKey(xm, current, await store.getOwnKeyRevision(xm, current))).resolves.toBe(firstKey)
    await expect(store.removeOwnKey(xm, current)).resolves.toStrictEqual({ source: own, ownKeyConfigured: false })
    await expect(open().getStatus(xm, current)).resolves.toStrictEqual({ source: own, ownKeyConfigured: false })
    await expect(open().readOwnKey(xm, current, null)).resolves.toBeNull()
    expect(fs.readdirSync(path.dirname(file(xm)))).toEqual(['account.dat'])
    await expect(store.saveOwnKey(xm, secondKey, current)).resolves.toStrictEqual({ source: own, ownKeyConfigured: true })
    await expect(store.selectSource(xm, managed, current)).resolves.toStrictEqual({ ...defaults, ownKeyConfigured: true })
    await expect(open().readOwnKey(xm, current, await store.getOwnKeyRevision(xm, current))).resolves.toBe(secondKey)
  })

  it('binds ciphertext to both native owner fields and rejects transplanted records on reads and writes', async () => {
    const { file, store } = fixture()
    await store.saveOwnKey(xm, firstKey, current)
    await store.selectSource(xm, own, current)
    for (const other of [api, another]) {
      await expect(store.getStatus(other, current)).resolves.toStrictEqual(defaults)
      await store.saveOwnKey(other, secondKey, current)
      await expect(store.readOwnKey(other, current, await store.getOwnKeyRevision(other, current))).resolves.toBe(secondKey)
      fs.copyFileSync(file(xm), file(other))
      await expect(store.readOwnKey(other, current, null)).rejects.toThrow()
      await expect(store.getStatus(other, current)).rejects.toThrow()
      await expect(store.saveOwnKey(other, secondKey, current)).rejects.toThrow()
      expect(fs.readFileSync(file(other))).toEqual(fs.readFileSync(file(xm)))
    }
    await expect(store.readOwnKey(xm, current, await store.getOwnKeyRevision(xm, current))).resolves.toBe(firstKey)
  })

  it('never creates files for malformed owners, credentials or billing choices', async () => {
    const { store, userDataPath } = fixture()
    for (const userId of ['0', '007', '9007199254740992', '../7', '7/8']) {
      await expect(store.saveOwnKey({ ...xm, userId }, firstKey, current)).rejects.toThrow()
    }
    // @ts-expect-error Runtime boundary must not coerce numeric user IDs to strings.
    await expect(store.saveOwnKey({ ...xm, userId: 7 }, firstKey, current)).rejects.toThrow()
    // @ts-expect-error Unknown realms cannot fall back to xm-account.
    await expect(store.saveOwnKey({ ...xm, realmId: 'solov' }, firstKey, current)).rejects.toThrow()
    // @ts-expect-error Unknown sources cannot silently select managed billing.
    await expect(store.selectSource(xm, 'default', current)).rejects.toThrow()
    for (const key of ['sk-****', 'sk-partial', firstKey + '\r\nInjected: text', ' '.repeat(4096) + firstKey]) {
      await expect(store.saveOwnKey(xm, key, current)).rejects.toThrow('DeepSeek 密钥')
    }
    await fc.assert(fc.asyncProperty(fc.string(), async (fragment) => {
      await expect(store.saveOwnKey({ ...xm, userId: '7/' + fragment }, firstKey, current)).rejects.toThrow()
    }))
    expect(fs.existsSync(userDataPath)).toBe(false)
  })

  it('refuses weak, unavailable and broken encryption without leaking native errors or creating a record', async () => {
    const { userDataPath, storage, store } = fixture()
    const encrypt = vi.spyOn(storage, 'encryptString')
    storage.getSelectedStorageBackend = () => 'basic_text'
    await expect(store.saveOwnKey(xm, firstKey, current)).rejects.toThrow()
    storage.getSelectedStorageBackend = () => 'mock'
    storage.isEncryptionAvailable = () => false
    await expect(store.saveOwnKey(xm, firstKey, current)).rejects.toThrow()
    expect(encrypt).not.toHaveBeenCalled()
    storage.isEncryptionAvailable = () => true
    encrypt.mockImplementationOnce(() => { throw new Error(firstKey) })
    const failure = await store.saveOwnKey(xm, firstKey, current).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(Error)
    expect(String(failure)).not.toContain(firstKey)
    expect(failure).not.toHaveProperty('cause')
    storage.decryptString = () => 'wrong plaintext'
    await expect(store.saveOwnKey(xm, firstKey, current)).rejects.toThrow()
    expect(fs.existsSync(userDataPath)).toBe(false)
  })

  it('never assumes default billing when an existing file is damaged, insecure or unreadable', async () => {
    const { store, file, storage } = fixture()
    await store.saveOwnKey(xm, firstKey, current)
    storage.isEncryptionAvailable = () => false
    await expect(store.getStatus(xm, current)).rejects.toThrow()
    storage.isEncryptionAvailable = () => true
    const decrypt = vi.spyOn(storage, 'decryptString')
    decrypt.mockImplementationOnce(() => { throw new Error(firstKey) })
    await expect(store.readOwnKey(xm, current, null)).rejects.toThrow(expect.not.stringContaining(firstKey))
    for (const content of ['', 'broken', 'A'.repeat(65_537)]) {
      fs.writeFileSync(file(xm), content)
      await expect(store.getStatus(xm, current)).rejects.toThrow()
      await expect(store.removeOwnKey(xm, current)).rejects.toThrow()
      expect(fs.readFileSync(file(xm), 'utf8')).toBe(content)
    }
    expect(decrypt).toHaveBeenCalledTimes(1)
  })

  it('does not rewrite unknown formats, ambiguous sources, or damaged key data', async () => {
    const { store, file, storage } = fixture()
    await store.saveOwnKey(xm, firstKey, current)
    const valid = { version: 1, ...xm, source: own, ownKey: firstKey, revision: 'd8ee96f4-7229-4d96-9f76-21db19e18cbe' }
    for (const text of [
      JSON.stringify({ ...valid, version: 2 }),
      JSON.stringify({ ...valid, source: 'unknown' }),
      JSON.stringify({ ...valid, ownKey: 'sk-masked******' }),
      JSON.stringify({ ...valid, sessionRevision: 42 }),
      JSON.stringify(valid).replace('{', '{"source":"xingmang-account",'),
    ]) {
      const ciphertext = storage.encryptString(text).toString('base64')
      fs.writeFileSync(file(xm), ciphertext)
      await expect(store.readOwnKey(xm, current, null)).rejects.toThrow()
      await expect(store.selectSource(xm, managed, current)).rejects.toThrow()
      expect(fs.readFileSync(file(xm), 'utf8')).toBe(ciphertext)
    }
  })

  it('refuses hard links and redirects inside userData even when the user profile may be relocated', async () => {
    const { store, file, root, userDataPath } = fixture()
    await store.saveOwnKey(xm, firstKey, current)
    const previous = fs.readFileSync(file(xm))
    const sentinel = path.join(root, 'sentinel')
    fs.linkSync(file(xm), sentinel)
    await expect(store.getStatus(xm, current)).rejects.toThrow()
    await expect(store.removeOwnKey(xm, current)).rejects.toThrow()
    expect(fs.readFileSync(sentinel)).toEqual(previous)
    const outside = path.join(root, 'outside')
    fs.mkdirSync(outside)
    fs.symlinkSync(outside, path.join(userDataPath, 'harness-accounts', 'v1', api.realmId), 'junction')
    setRelocatedFolderPolicy({ homeDirectories: [root], acceptsTarget: () => true })
    await expect(store.getStatus(api, current)).rejects.toThrow()
    await expect(store.saveOwnKey(api, secondKey, current)).rejects.toThrow()
    expect(fs.readdirSync(outside)).toEqual([])
  })

  it('captures the owner before awaiting and does not deliver a key after an account switch', async () => {
    const { store, storage } = fixture()
    const owner = { ...xm }
    const pending = store.saveOwnKey(owner, firstKey, current)
    owner.userId = another.userId
    await pending
    await expect(store.readOwnKey(another, current, null)).resolves.toBeNull()
    const decrypt = storage.decryptString
    let active = true
    storage.decryptString = (bytes) => {
      active = false
      return decrypt(bytes)
    }
    await expect(store.readOwnKey(xm, () => active, null)).rejects.toThrow()
    await expect(store.removeOwnKey(xm, () => false)).rejects.toThrow()
    await expect(store.readOwnKey(xm, current, await store.getOwnKeyRevision(xm, current))).resolves.toBe(firstKey)
  })

  it('aborts stale staged writes and restores the previous ciphertext if a lease expires during replacement', async () => {
    const { store, file } = fixture()
    await store.saveOwnKey(xm, firstKey, current)
    const before = fs.readFileSync(file(xm), 'utf8')
    const dir = path.dirname(file(xm))
    const beforeStaging = () => !fs.readdirSync(dir).some((name) => name.endsWith('.tmp'))
    await expect(store.selectSource(xm, own, beforeStaging)).rejects.toThrow()
    const beforeCommit = () => fs.readFileSync(file(xm), 'utf8') === before
    await expect(store.saveOwnKey(xm, secondKey, beforeCommit)).rejects.toThrow()
    expect(fs.readFileSync(file(xm), 'utf8')).toBe(before)
    expect(fs.readdirSync(dir)).toEqual(['account.dat'])
    await expect(store.readOwnKey(xm, current, await store.getOwnKeyRevision(xm, current))).resolves.toBe(firstKey)
  })

  it('keeps another writer’s record and cleans the staged file on a failed replacement', async () => {
    const { store, file, storage } = fixture()
    await store.saveOwnKey(xm, firstKey, current)
    const before = fs.readFileSync(file(xm), 'utf8')
    await store.saveOwnKey(xm, secondKey, current)
    const encrypt = storage.encryptString
    vi.spyOn(storage, 'encryptString').mockImplementationOnce((text) => {
      fs.writeFileSync(file(xm), before)
      return encrypt(text)
    })
    await expect(store.removeOwnKey(xm, current)).rejects.toThrow('已变化')
    expect(fs.readFileSync(file(xm), 'utf8')).toBe(before)
    vi.spyOn(fs.promises, 'rename').mockRejectedValueOnce(new Error(firstKey))
    await expect(store.removeOwnKey(xm, current)).rejects.toThrow(expect.not.stringContaining(firstKey))
    expect(fs.readFileSync(file(xm), 'utf8')).toBe(before)
    expect(fs.readdirSync(path.dirname(file(xm)))).toEqual(['account.dat'])
  })

  it('restores absence when a lease expires during the first commit', async () => {
    const { store, file } = fixture()
    await expect(store.saveOwnKey(xm, firstKey, () => !fs.existsSync(file(xm)))).rejects.toThrow('账号刚刚切换')
    expect(fs.readdirSync(path.dirname(file(xm)))).toEqual([])
    await expect(store.getStatus(xm, current)).resolves.toStrictEqual(defaults)
  })
})
