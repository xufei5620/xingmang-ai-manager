import { strict as assert } from 'node:assert'
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import fc from 'fast-check'
import { describe, it } from 'vitest'
import {
  parseRealmSavedAccount, realmAccountSummary, realmForExplicitSite, realmOwnerKey, RealmAccountError,
  type AccountRealmId, type RealmCredential, type RealmSavedAccount,
} from './realm-account'
import {
  createRealmAccountVault, createSessionRealmAccountVault, migrateLegacySavedAccount, realmStorageScope, realmVaultDiskFullMessage,
  realmVaultKeyStoreRefusedMessage, RealmVaultStorageError, type RealmVaultStorage,
} from './realm-account-vault'

function account(realmId: AccountRealmId = 'xm-account', userId = '7'): RealmSavedAccount {
  return parseRealmSavedAccount({ version: 2, realmId, userId, username: `user-${userId}`,
    origin: realmId === 'xm-account' ? 'https://xm.solov.cc' : 'https://api.solov.cc',
    credential: realmId === 'xm-account' ? { kind: 'new-api', cookies: [`session=private-${userId}`] }
      : { kind: 'sub2api', accessToken: `access-${userId}`, refreshToken: `refresh-${userId}`, expiresAt: null } })
}

function storageFixture() {
  const key = randomBytes(32)
  let content: string | null = null
  let available = true
  let failWrite = false
  let writes = 0
  const storage: RealmVaultStorage = {
    isEncryptionAvailable: () => available,
    encryptString: (plaintext) => {
      const iv = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', key, iv)
      const bytes = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
      return Buffer.concat([iv, cipher.getAuthTag(), bytes])
    },
    decryptString: (value) => {
      const bytes = Buffer.from(value)
      const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12))
      decipher.setAuthTag(bytes.subarray(12, 28))
      return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString('utf8')
    },
    read: async () => content,
    writeAtomic: async (next) => { if (failWrite) throw new Error('private file detail'); content = next; writes += 1 },
  }
  return { storage, vault: createRealmAccountVault(storage), content: () => content, writes: () => writes,
    setAvailable(value: boolean) { available = value }, setFail(value: boolean) { failWrite = value },
    corrupt(value: string) { content = value } }
}

function hasCode(code: string) { return (error: unknown) => error instanceof RealmAccountError && error.code === code }
function keyStoreRefused(error: unknown) { return hasCode('STORAGE')(error) && error instanceof Error && error.message === realmVaultKeyStoreRefusedMessage }
function fileUnreadable(error: unknown) { return hasCode('STORAGE')(error) && !keyStoreRefused(error) }

describe('realm account contracts and encrypted vault', () => {
  for (const site of ['solov', 'sub2api']) it(`keeps historical ${site} on xm`, () => assert.equal(realmForExplicitSite(site), 'xm-account'))
  it('assigns a fresh site id to api', () => assert.equal(realmForExplicitSite('solov-api'), 'api-account'))
  for (const value of [null, undefined, '', ' solov', 'SOLOV', 'xm.solov.cc', 'https://api.solov.cc', {}, ['solov']]) {
    it(`rejects invalid selection ${JSON.stringify(value)}`, () => assert.throws(() => realmForExplicitSite(value), hasCode('INVALID')))
  }
  it('separates equal numeric ids across realms in keys and filesystem scopes', () => {
    const xm = account(); const api = account('api-account')
    assert.notEqual(realmOwnerKey(xm), realmOwnerKey(api))
    assert.notEqual(realmStorageScope(xm), realmStorageScope(api))
    assert.match(realmStorageScope(xm), /^[a-f0-9]{64}$/)
  })
  for (const userId of ['../7', '07', '0', '-1', '7.0', '1e2', '9007199254740992', 7]) {
    it(`rejects noncanonical or unsafe ids ${String(userId)}`, () => assert.throws(() => parseRealmSavedAccount({ ...account(), userId }), hasCode('INVALID')))
  }
  for (const origin of ['https://api.solov.cc', 'https://xm.solov.cc/', 'http://xm.solov.cc', 'https://xm.solov.cc.evil.test']) {
    it(`rejects xm envelopes with a different origin ${origin}`, () => assert.throws(() => parseRealmSavedAccount({ ...account(), origin }), hasCode('INVALID')))
  }
  it('rejects credentials for the wrong backend', () => assert.throws(() => parseRealmSavedAccount({ ...account(), credential: account('api-account').credential }), hasCode('INVALID')))
  it('does not expose credentials in summaries', () => {
    for (const realmId of ['xm-account', 'api-account'] as const) {
      assert.deepEqual(Object.keys(realmAccountSummary(account(realmId))).sort(), ['id', 'origin', 'realmId', 'userId', 'username'])
    }
  })
  it('persists two realms without overwriting matching user ids', async () => {
    const example = storageFixture()
    await Promise.all([example.vault.activate(account()), example.vault.activate(account('api-account'))])
    assert.equal((await example.vault.list()).length, 2)
    assert.equal((await example.vault.active())?.realmId, 'api-account')
    assert.equal((await example.vault.get(account()))?.credential.kind, 'new-api')
    assert.ok(!Buffer.from(example.content()!, 'base64').includes(Buffer.from('private-7')))
  })
  it('reads a pre-marker vault and commits each schedule skip only with its own login', async () => {
    const example = storageFixture()
    const current = account()
    const other = account('api-account')
    const old = { version: 2, activeId: realmOwnerKey(current), accounts: [other, current], legacyMigrated: true }
    const backup = Buffer.from(example.storage.encryptString(JSON.stringify(old))).toString('base64')
    example.corrupt(backup)
    assert.deepEqual(await example.vault.active(), current)
    assert.equal(await example.vault.activate(current), undefined)
    await example.vault.expireSession(other, 'keep')
    await example.vault.expireSession(other, 'keep')
    assert.deepEqual(await example.vault.active(), current)
    assert.deepEqual(await example.vault.get(other), other)
    await example.vault.expireSession(current, 'remove')
    assert.equal(await example.vault.active(), null)
    assert.equal(await example.vault.get(current), null)
    const reopened = createRealmAccountVault(example.storage)
    assert.equal(await reopened.activate(account('xm-account', '8')), undefined)
    const before = example.content()
    example.setFail(true)
    await assert.rejects(reopened.activate(other), hasCode('STORAGE'))
    assert.equal(example.content(), before)
    example.setFail(false)
    assert.equal(await reopened.activate(other), 'skip-catch-up')
    assert.equal(await reopened.activate(other), undefined)
    assert.equal(await reopened.activate(current), 'skip-catch-up')
    await reopened.signOut()
    assert.equal(await reopened.activate(current), undefined)
    example.corrupt(backup)
    assert.deepEqual(await reopened.active(), current)
    assert.equal(await reopened.activate(other), undefined)
  })

  it('never overwrites a vault containing malformed schedule scopes', async () => {
    const scope = realmStorageScope(account())
    for (const expiredScheduleScopes of [null, scope, [7], [scope, scope], [scope.slice(1)], ['z'.repeat(64)]]) {
      const example = storageFixture()
      const data = { version: 2, accounts: [account()], activeId: null, expiredScheduleScopes }
      const original = Buffer.from(example.storage.encryptString(JSON.stringify(data))).toString('base64')
      example.corrupt(original)
      await assert.rejects(example.vault.activate(account()), hasCode('STORAGE'))
      await assert.rejects(example.vault.recoverUnreadable(), hasCode('STORAGE'))
      assert.equal(example.content(), original)
      assert.equal(example.writes(), 0)
    }
  })

  it('captures credential input before enqueueing', async () => {
    const example = storageFixture()
    const cookies = ['session=original']
    const pending = example.vault.activate({ ...account(), credential: { kind: 'new-api', cookies } })
    cookies[0] = 'session=changed'
    await pending
    assert.deepEqual((await example.vault.active())?.credential, { kind: 'new-api', cookies: ['session=original'] })
  })
  it('preserves encrypted bytes and active selection when writing fails', async () => {
    const example = storageFixture()
    await example.vault.activate(account())
    const before = example.content()
    example.setFail(true)
    await assert.rejects(example.vault.activate(account('api-account')), hasCode('STORAGE'))
    assert.equal(example.content(), before)
    example.setFail(false)
    assert.equal((await example.vault.active())?.realmId, 'xm-account')
    await example.vault.activate(account('api-account'))
    assert.equal((await example.vault.active())?.realmId, 'api-account')
  })
  it('says the disk is full when a write fails for lack of space, without carrying the native error', async () => {
    for (const code of ['ENOSPC', 'EDQUOT']) {
      const full = storageFixture()
      full.storage.writeAtomic = async () => { throw Object.assign(new Error(`${code}: no space left on device, open 'C:\\Users\\private\\realm.dat'`), { code }) }
      await assert.rejects(full.vault.activate(account()), (error: unknown) => {
        assert.ok(error instanceof RealmVaultStorageError)
        assert.equal(error.code, 'STORAGE')
        assert.equal(error.stage, 'write')
        assert.equal(error.diskFull, true)
        assert.equal(error.message, realmVaultDiskFullMessage)
        assert.equal(error.cause, undefined)
        return true
      })
      assert.equal(full.content(), null)
    }
    // 别的写失败（被占用、没权限、不认识的错）照旧是那句存储不可用，不说成盘满。
    for (const code of ['EPERM', 'EBUSY', undefined]) {
      const blocked = storageFixture()
      blocked.storage.writeAtomic = async () => { throw Object.assign(new Error('private file detail'), code ? { code } : {}) }
      await assert.rejects(blocked.vault.activate(account()), (error: unknown) => {
        assert.ok(error instanceof RealmVaultStorageError)
        assert.equal(error.diskFull, false)
        assert.equal(error.message, '账号安全存储不可用，原记录未修改')
        return true
      })
    }
  })
  it('does not fall back to plaintext when encryption is unavailable', async () => {
    const example = storageFixture(); example.setAvailable(false)
    await assert.rejects(example.vault.activate(account()), hasCode('STORAGE'))
    assert.equal(example.writes(), 0)
  })
  // 登录框只在系统加解密本身不干时叫 Mac 客户重开星芒、点「始终允许」；文件坏了、写不进去照旧是存储不可用那句。
  it('tells a refused OS key store apart from an unreadable or unwritable file', async () => {
    const unavailable = storageFixture(); unavailable.setAvailable(false)
    await assert.rejects(unavailable.vault.list(), keyStoreRefused)

    // The keychain can also refuse only when the key is actually used.
    const encryptRefused = storageFixture()
    encryptRefused.storage.encryptString = () => { throw new Error('keychain denied') }
    await assert.rejects(encryptRefused.vault.activate(account()), keyStoreRefused)
    assert.equal(encryptRefused.writes(), 0)

    const probeRefused = storageFixture()
    await probeRefused.vault.activate(account())
    const kept = probeRefused.content()
    probeRefused.storage.decryptString = () => { throw new Error('keychain denied') }
    probeRefused.storage.encryptString = () => { throw new Error('keychain denied') }
    probeRefused.storage.recoverAtomic = async () => { throw new Error('must not replace while the keychain refuses') }
    await assert.rejects(probeRefused.vault.recoverUnreadable(), keyStoreRefused)
    assert.equal(probeRefused.content(), kept)

    const unwritable = storageFixture(); unwritable.setFail(true)
    await assert.rejects(unwritable.vault.activate(account()), fileUnreadable)
    const corrupt = storageFixture(); corrupt.corrupt('not-base64!')
    await assert.rejects(corrupt.vault.list(), fileUnreadable)
    const rekeyed = storageFixture()
    await rekeyed.vault.activate(account())
    rekeyed.storage.decryptString = () => { throw new Error('authentication tag mismatch') }
    await assert.rejects(rekeyed.vault.list(), fileUnreadable)
  })
  for (const corrupt of ['not-base64!', 'Zg==', 'a'.repeat(600000)]) {
    it(`does not overwrite corrupt ciphertext of length ${corrupt.length}`, async () => {
      const example = storageFixture(); example.corrupt(corrupt)
      await assert.rejects(example.vault.activate(account()), hasCode('STORAGE'))
      assert.equal(example.content(), corrupt); assert.equal(example.writes(), 0)
    })
  }
  it('rejects duplicate accounts, dangling active pointers and more than 16 of one kind on read', async () => {
    const seventeen = Array.from({ length: 17 }, (_unused, index) => account('xm-account', String(index + 1)))
    for (const document of [{ version: 2, activeId: null, accounts: [account(), account()] },
      { version: 2, activeId: 'unknown', accounts: [account()] },
      { version: 2, activeId: null, accounts: seventeen }]) {
      const example = storageFixture()
      example.corrupt(Buffer.from(example.storage.encryptString(JSON.stringify(document))).toString('base64'))
      await assert.rejects(example.vault.list(), hasCode('STORAGE'))
    }
  })
  it('does not exceed the saved-account limit or evict an old account', async () => {
    const example = storageFixture()
    for (let i = 1; i <= 16; i += 1) await example.vault.activate(account('xm-account', String(i)))
    await assert.rejects(example.vault.activate(account('xm-account', '17')), hasCode('ACCOUNT_LIMIT'))
    assert.equal((await example.vault.list()).length, 16)
    // 已经存着的账号再登录一次不算新增，满了也照样能登。
    await example.vault.activate(account('xm-account', '3'))
  })
  it('checks capacity without writing or reserving a slot, and checks again at activation', async () => {
    const example = storageFixture()
    for (let i = 1; i <= 15; i += 1) await example.vault.activate(account('xm-account', String(i)))
    const next = account('xm-account', '17')
    assert.equal(await example.vault.get(next, 'activate'), null)
    await example.vault.activate(account('xm-account', '16'))
    const before = example.content()
    await assert.rejects(example.vault.activate(next), hasCode('ACCOUNT_LIMIT'))
    await assert.rejects(example.vault.get(next, 'activate'), hasCode('ACCOUNT_LIMIT'))
    assert.equal(await example.vault.get(next), null)
    assert.equal(await example.vault.get(account('api-account', '17'), 'activate'), null)
    assert.deepEqual(await example.vault.get(account(), 'activate'), account())
    assert.equal(example.writes(), 16)
    assert.equal(example.content(), before)
  })
  it('counts the limit for each kind of account separately, since each package lists only its own kind', async () => {
    const example = storageFixture()
    for (let i = 1; i <= 16; i += 1) await example.vault.activate(account('xm-account', String(i)))
    // 星芒站那套存满了，历史站那套照样能登，反过来也一样（0.2.27 发版前复查第 2 块第 8 条）。
    for (let i = 1; i <= 16; i += 1) await example.vault.activate(account('api-account', String(i)))
    await assert.rejects(example.vault.activate(account('api-account', '17')), hasCode('ACCOUNT_LIMIT'))
    await assert.rejects(example.vault.activate(account('xm-account', '17')), hasCode('ACCOUNT_LIMIT'))
    // 写下去的 32 个，下次开机读得回来。
    const reopened = createRealmAccountVault(example.storage)
    assert.equal((await reopened.list()).length, 32)
    assert.equal((await reopened.active())?.realmId, 'api-account')
    // 移除一个，那一种就又能登一个新的。
    await reopened.forget(account('xm-account', '5'))
    await reopened.activate(account('xm-account', '17'))
    await assert.rejects(reopened.activate(account('xm-account', '18')), hasCode('ACCOUNT_LIMIT'))
  })
  it('migrates legacy xm records idempotently without overwriting a newer credential', async () => {
    const example = storageFixture()
    const legacy = { origin: 'https://xm.solov.cc', userId: 7, username: 'old', cookies: ['old-cookie'] }
    assert.equal((await example.vault.importLegacy([legacy])), 1)
    assert.equal(await example.vault.active(), null)
    await example.vault.activate(account())
    assert.equal(await example.vault.importLegacy([legacy]), 0)
    assert.equal((await example.vault.active())?.username, 'user-7')
  })
  it('never guesses an origin during legacy migration', () => {
    for (const origin of [undefined, 'https://api.solov.cc', 'https://xm.solov.cc/']) {
      assert.throws(() => migrateLegacySavedAccount({ origin, userId: 7, username: 'old', cookies: ['old'] }), hasCode('INVALID'))
    }
  })
  it('distinguishes sign-out from forgetting an inactive account', async () => {
    const example = storageFixture()
    await example.vault.activate(account()); await example.vault.activate(account('api-account'))
    await assert.rejects(example.vault.forget(account('api-account')), hasCode('BUSY'))
    await example.vault.signOut()
    assert.equal(await example.vault.active(), null)
    assert.equal((await example.vault.list()).length, 1)
    await example.vault.forget(account())
    assert.equal((await example.vault.list()).length, 0)
  })
})

// 0.2.25 总单第 19 项（11-18 复核 O08）：开机重试那次续期晚回来时，客户已经又登了同一个号。
describe('credential rotation against a newer login of the same account', () => {
  function cookies(value: string): RealmCredential { return { kind: 'new-api', cookies: [`session=${value}`] } }
  function tokens(value: string): RealmCredential { return { kind: 'sub2api', accessToken: `access-${value}`, refreshToken: `refresh-${value}`, expiresAt: null } }

  it('saves a refreshed credential over the one it was refreshed from and keeps the rest of the record', async () => {
    const example = storageFixture()
    await example.vault.activate(account())
    assert.equal(await example.vault.rotateCredential(account(), account().credential, cookies('rotated')), 'saved')
    assert.deepEqual(await example.vault.get(account()), { ...account(), credential: cookies('rotated') })
    assert.equal(realmOwnerKey((await example.vault.active())!), realmOwnerKey(account()))
  })
  it('leaves a newer login of the same account untouched', async () => {
    for (const realmId of ['xm-account', 'api-account'] as const) {
      const example = storageFixture()
      const credential = (value: string) => realmId === 'xm-account' ? cookies(value) : tokens(value)
      const fresh = parseRealmSavedAccount({ ...account(realmId), credential: credential('fresh-login') })
      await example.vault.activate(fresh)
      const writes = example.writes()
      assert.equal(await example.vault.rotateCredential(account(realmId), account(realmId).credential, credential('late-retry')), 'superseded')
      assert.deepEqual(await example.vault.get(fresh), fresh)
      assert.equal(example.writes(), writes)
    }
  })
  it('captures the credentials before waiting its turn', async () => {
    const example = storageFixture()
    await example.vault.activate(account())
    const next = ['session=rotated']
    const pending = example.vault.rotateCredential(account(), account().credential, { kind: 'new-api', cookies: next })
    next[0] = 'session=changed'
    assert.equal(await pending, 'saved')
    assert.deepEqual((await example.vault.get(account()))?.credential, cookies('rotated'))
  })
  it('does not write again when the record already holds the refreshed credential', async () => {
    const example = storageFixture()
    await example.vault.activate(parseRealmSavedAccount({ ...account(), credential: cookies('rotated') }))
    const writes = example.writes()
    assert.equal(await example.vault.rotateCredential(account(), account().credential, cookies('rotated')), 'saved')
    assert.equal(example.writes(), writes)
  })
  it('never creates a record that is no longer on this computer', async () => {
    const example = storageFixture()
    await example.vault.activate(account('api-account', '7'))
    assert.equal(await example.vault.rotateCredential(account(), account().credential, cookies('rotated')), 'absent')
    assert.equal(await example.vault.get(account()), null)
    assert.deepEqual(await example.vault.get(account('api-account', '7')), account('api-account', '7'))
  })
  it('never replaces a credential other than the expected one, with random inputs', async () => {
    const value = fc.stringMatching(/^[a-z0-9]{1,12}$/)
    await fc.assert(fc.asyncProperty(value, value, value, async (stored, expected, next) => {
      const example = storageFixture()
      const record = parseRealmSavedAccount({ ...account(), credential: cookies(stored) })
      await example.vault.activate(record)
      const result = await example.vault.rotateCredential(account(), cookies(expected), cookies(next))
      const after = await example.vault.get(account())
      if (stored === expected || stored === next) {
        assert.equal(result, 'saved')
        assert.deepEqual(after, { ...record, credential: cookies(next) })
      } else {
        assert.equal(result, 'superseded')
        assert.deepEqual(after, record)
      }
    }), { numRuns: 100 })
  })
})

describe('session-only realm account vault (Linux without a keyring)', () => {
  it('says it is session-only, which the durable vault never does', () => {
    assert.equal(createSessionRealmAccountVault().sessionOnly, true)
    assert.equal(storageFixture().vault.sessionOnly, undefined)
  })
  it('keeps accounts, the active pointer and login hints for this run', async () => {
    const vault = createSessionRealmAccountVault()
    await vault.activate(account(), 'User-7@Example.test')
    await vault.activate(account('api-account', '8'))
    assert.equal((await vault.list()).length, 2)
    assert.equal((await vault.active())?.realmId, 'api-account')
    assert.equal(await vault.preferredLoginSite('user-7@example.test'), 'solov')
    await vault.signOut()
    assert.equal(await vault.active(), null)
    assert.deepEqual((await vault.get(account()))?.credential, account().credential)
  })
  it('enforces the same account limit as the durable vault', async () => {
    const vault = createSessionRealmAccountVault()
    for (let i = 1; i <= 16; i += 1) await vault.activate(account('xm-account', String(i)))
    await assert.rejects(vault.activate(account('xm-account', '17')), hasCode('ACCOUNT_LIMIT'))
    await vault.activate(account('api-account'))
    assert.equal((await vault.list()).length, 17)
  })
  it('starts empty on every launch, so nothing outlives the process', async () => {
    const first = createSessionRealmAccountVault()
    await first.activate(account())
    const next = createSessionRealmAccountVault()
    assert.equal(await next.active(), null)
    assert.deepEqual(await next.list(), [])
    assert.equal(await next.hasMigratedLegacy(), false)
    assert.equal(await next.recoverUnreadable(), false)
  })
})
