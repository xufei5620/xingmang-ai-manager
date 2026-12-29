import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AccountCredentialStore,
  decodePersistedAccountCredentials,
  encodePersistedAccountCredentials,
  isPersistedAccountCredentials,
  type PersistedAccountCredentials,
} from './account-credential-store'
import type { SafeStorageLike } from './account-session-store'

function fakeStorage(overrides: Partial<SafeStorageLike> = {}): SafeStorageLike {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (plainText) => Buffer.from(`enc:${plainText}`, 'utf8'),
    decryptString: (encrypted) => {
      const text = encrypted.toString('utf8')
      if (!text.startsWith('enc:')) throw new Error('not encrypted by this fake')
      return text.slice(4)
    },
    ...overrides,
  }
}

const record: PersistedAccountCredentials = {
  version: 1,
  identifier: 'boss@qq.com',
  password: 'hunter2!',
}

const tempDirs: string[] = []

function tempFilePath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-credential-store-'))
  tempDirs.push(dir)
  return path.join(dir, 'account-credentials.dat')
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('isPersistedAccountCredentials', () => {
  it('accepts a well-formed record', () => {
    expect(isPersistedAccountCredentials(record)).toBe(true)
  })

  it('rejects wrong versions, empty fields, and non-objects', () => {
    expect(isPersistedAccountCredentials({ ...record, version: 2 })).toBe(false)
    expect(isPersistedAccountCredentials({ ...record, identifier: '' })).toBe(false)
    expect(isPersistedAccountCredentials({ ...record, password: '' })).toBe(false)
    expect(isPersistedAccountCredentials({ ...record, password: 42 })).toBe(false)
    expect(isPersistedAccountCredentials(null)).toBe(false)
    expect(isPersistedAccountCredentials([record])).toBe(false)
  })
})

describe('encode/decode roundtrip', () => {
  it('roundtrips through the storage encryption', () => {
    const storage = fakeStorage()
    const encoded = encodePersistedAccountCredentials(record, storage)
    expect(decodePersistedAccountCredentials(encoded, storage)).toEqual(record)
  })

  it('collapses garbage, foreign ciphertext, and invalid payloads to null instead of throwing', () => {
    const storage = fakeStorage()
    expect(decodePersistedAccountCredentials('not-base64-ciphertext', storage)).toBeNull()
    const wrongShape = encodePersistedAccountCredentials(
      { version: 1, identifier: '', password: 'x' } as PersistedAccountCredentials,
      storage,
    )
    expect(decodePersistedAccountCredentials(wrongShape, storage)).toBeNull()
  })
})

describe('AccountCredentialStore', () => {
  it('saves, reads back, and clears the remembered credential', async () => {
    const store = new AccountCredentialStore(tempFilePath(), fakeStorage())
    await store.save(record.identifier, record.password)
    await expect(store.read()).resolves.toEqual(record)
    await store.clear()
    await expect(store.read()).resolves.toBeNull()
  })

  it('keeps a site-specific owner with the encrypted v1 record and out of autofill', async () => {
    const file = tempFilePath()
    const storage = fakeStorage()
    const store = new AccountCredentialStore(file, storage)
    const owner = { realmId: 'api-account', userId: '8' } as const
    await store.save(record.identifier, record.password, owner)
    const restarted = new AccountCredentialStore(file, storage)
    await expect(restarted.read('profile')).resolves.toEqual({ ...record, owner })
    await expect(restarted.read()).resolves.toEqual(record)
    const save = restarted.save(record.identifier, record.password, { ...owner, userId: '9' })
    const clear = restarted.clear((identifier, current) => {
      if (identifier !== record.identifier || current?.userId !== owner.userId) throw new Error('different login')
    })
    await save
    await expect(clear).rejects.toThrow('different login')
    await expect(restarted.read('profile')).resolves.toMatchObject({ owner: { userId: '9' } })
  })

  it('does not treat invalid owner metadata as an older unbound record', async () => {
    const file = tempFilePath()
    const storage = fakeStorage()
    const store = new AccountCredentialStore(file, storage)
    for (const owner of [null, {}, { realmId: 'xm-account', userId: '0' }, { realmId: 'unknown', userId: '7' }]) {
      const bytes = storage.encryptString(JSON.stringify({ ...record, owner })).toString('base64')
      fs.writeFileSync(file, bytes)
      await expect(store.read('profile')).rejects.toThrow()
      expect(fs.readFileSync(file, 'utf8')).toBe(bytes)
    }
  })

  it('does not overwrite an old record replaced or removed while its owner was being confirmed', async () => {
    const file = tempFilePath()
    const store = new AccountCredentialStore(file, fakeStorage())
    const other = new AccountCredentialStore(file, fakeStorage())
    const owner = { realmId: 'xm-account', userId: '7' } as const
    for (const removed of [false, true]) {
      await store.save(record.identifier, record.password)
      await expect(store.bindOwner(record, async () => {
        if (removed) await other.clear()
        else await other.save(record.identifier, 'replacement')
        return owner
      })).resolves.toBe(false)
      await expect(store.read('profile')).resolves.toEqual(removed ? null : { ...record, password: 'replacement' })
    }
  })

  it('preserves the original v1 bytes when the upgraded record cannot be read back', async () => {
    const file = tempFilePath()
    const original = encodePersistedAccountCredentials(record, fakeStorage())
    fs.writeFileSync(file, original)
    const store = new AccountCredentialStore(file, fakeStorage({ encryptString: () => Buffer.from('bad') }))
    await store.bindOwner(record, async () => ({ realmId: 'api-account', userId: '7' }))
    expect(fs.readFileSync(file, 'utf8')).toBe(original)
  })

  it('leaves the old bytes alone when the owner is uncertain or the new file would exceed the read limit', async () => {
    const file = tempFilePath()
    const storage = fakeStorage()
    const store = new AccountCredentialStore(file, storage)
    // Fill the 64 KiB base64 limit exactly, leaving no room for a new field.
    const overhead = storage.encryptString(JSON.stringify({ ...record, password: '' })).length
    const large = { ...record, password: 'x'.repeat(64 * 1024 * 3 / 4 - overhead) }
    const bytes = encodePersistedAccountCredentials(large, storage)
    expect(bytes).toHaveLength(64 * 1024)
    fs.writeFileSync(file, bytes)
    await expect(store.bindOwner(large, async () => null)).resolves.toBe(false)
    expect(fs.readFileSync(file, 'utf8')).toBe(bytes)
    await store.bindOwner(large, async () => ({ realmId: 'xm-account', userId: '7' }))
    expect(fs.readFileSync(file, 'utf8')).toBe(bytes)
    expect((await store.read('profile'))?.identifier).toBe(record.identifier)
  })

  it('checks the identifier inside the write queue so a pending save cannot be cleared by the previous owner', async () => {
    const store = new AccountCredentialStore(tempFilePath(), fakeStorage())
    await store.save('alice', 'first')
    const save = store.save('bob', 'second')
    const clear = store.clear((identifier) => {
      if (identifier !== 'alice') throw new Error('owner changed')
    })
    await save
    await expect(clear).rejects.toThrow('owner changed')
    await expect(store.read()).resolves.toMatchObject({ identifier: 'bob' })
    await store.clear((identifier) => { expect(identifier).toBe('bob') })
    await expect(store.read()).resolves.toBeNull()
  })

  it('reads an existing v1 file and preserves unreadable bytes on a guarded clear', async () => {
    const file = tempFilePath()
    const store = new AccountCredentialStore(file, fakeStorage())
    const previous = Buffer.from('enc:{"version":1,"identifier":"alice","password":"previous"}').toString('base64')
    fs.writeFileSync(file, previous)
    await expect(store.read()).resolves.toMatchObject({ version: 1, identifier: 'alice' })
    expect(fs.readFileSync(file, 'utf8')).toBe(previous)
    fs.writeFileSync(file, 'unreadable')
    await expect(store.clear((identifier) => {
      if (identifier !== 'alice') throw new Error('unknown owner')
    })).rejects.toThrow('unknown owner')
    expect(fs.readFileSync(file, 'utf8')).toBe('unreadable')
  })

  it('distinguishes unreadable credentials from a missing file for the profile only', async () => {
    const file = tempFilePath()
    const store = new AccountCredentialStore(file, fakeStorage())
    await expect(store.read('profile')).resolves.toBeNull()
    fs.writeFileSync(file, 'unreadable')
    await expect(store.read('profile')).rejects.toThrow()
    await expect(store.read()).resolves.toBeNull()
    expect(fs.readFileSync(file, 'utf8')).toBe('unreadable')
  })

  it('waits for the final owner check before removing a credential', async () => {
    const store = new AccountCredentialStore(tempFilePath(), fakeStorage())
    await store.save('alice', 'first')
    const check = Promise.reject(new Error('owner changed'))
    // Observe the rejection even on a client that discards the guard's promise.
    void check.catch(() => undefined)
    const clear = store.clear(() => check)
    await expect(clear).rejects.toThrow('owner changed')
    await expect(store.read()).resolves.toMatchObject({ identifier: 'alice' })
  })

  it('degrades to "nothing remembered" when encryption is unavailable, and never writes plaintext', async () => {
    const filePath = tempFilePath()
    const unavailable = fakeStorage({ isEncryptionAvailable: () => false })
    const store = new AccountCredentialStore(filePath, unavailable)
    await store.save(record.identifier, record.password)
    expect(fs.existsSync(filePath)).toBe(false)
    await expect(store.read()).resolves.toBeNull()
  })

  it('never writes the login password through the plaintext safeStorage backend', async () => {
    const filePath = tempFilePath()
    const store = new AccountCredentialStore(filePath, fakeStorage({
      getSelectedStorageBackend: () => 'basic_text',
    }))
    await store.save(record.identifier, record.password)
    expect(fs.existsSync(filePath)).toBe(false)
    await expect(store.read()).resolves.toBeNull()
  })

  it('reads null from a file another OS profile encrypted (decrypt failure degrades, not throws)', async () => {
    const filePath = tempFilePath()
    const store = new AccountCredentialStore(filePath, fakeStorage())
    await store.save(record.identifier, record.password)
    const foreign = new AccountCredentialStore(filePath, fakeStorage({
      decryptString: () => { throw new Error('DPAPI key mismatch') },
    }))
    await expect(foreign.read()).resolves.toBeNull()
  })
})
