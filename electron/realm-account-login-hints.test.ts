import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { parseRealmSavedAccount } from './realm-account'
import { createRealmAccountVault, normalizeRealmLoginIdentifier, type RealmVaultStorage } from './realm-account-vault'

function account(api = false) {
  return parseRealmSavedAccount({ version: 2, realmId: api ? 'api-account' : 'xm-account', userId: '7',
    origin: api ? 'https://api.solov.cc' : 'https://xm.solov.cc', username: 'profile-name',
    credential: api ? { kind: 'sub2api', accessToken: 'test-access-token', refreshToken: 'test-refresh-token', expiresAt: null }
      : { kind: 'new-api', cookies: ['session=test-cookie'] } })
}
function fixture() {
  let content: string | null = null
  let fail = false
  const storage: RealmVaultStorage = {
    isEncryptionAvailable: () => true,
    encryptString: (text) => Buffer.from(text), decryptString: (bytes) => Buffer.from(bytes).toString('utf8'),
    read: async () => content,
    writeAtomic: async (next) => { if (fail) throw new Error('disk busy'); content = next },
  }
  return { vault: createRealmAccountVault(storage), storage, fail: (value: boolean) => { fail = value },
    content: () => content,
    document: () => JSON.parse(Buffer.from(content!, 'base64').toString('utf8')) as { loginHints?: unknown[] },
    setDocument: (value: unknown) => { content = Buffer.from(JSON.stringify(value)).toString('base64') } }
}

describe('encrypted realm login routing hints', () => {
  it('returns no preference for unknown identifiers and matches only the active profile in old vaults', async () => {
    const f = fixture()
    expect(await f.vault.preferredLoginSite('same@example.test')).toBeNull()
    await f.vault.activate(account())
    expect(await f.vault.preferredLoginSite('profile-name')).toBe('solov')
    expect(await f.vault.preferredLoginSite('other-profile')).toBeNull()
    expect(await f.vault.latestLoginHint()).toBeNull()
    expect(f.document().loginHints).toBeUndefined()
  })
  it('records the entered identifier and normalizes email aliases without guessing from the profile', async () => {
    const f = fixture()
    await f.vault.activate(account(true), '  Same@Example.TEST  ')
    expect(await f.vault.preferredLoginSite('same@example.test')).toBe('solov-api')
    expect(await f.vault.preferredLoginSite('SAME@EXAMPLE.TEST')).toBe('solov-api')
    expect(await f.vault.preferredLoginSite('profile-name')).toBe('solov-api')
    expect(f.document().loginHints).toEqual([{ identifier: 'same@example.test', realmId: 'api-account', userId: '7' }])
    expect(JSON.stringify(f.document().loginHints)).not.toMatch(/password|credential|accessToken|refreshToken|test-access|test-cookie/)
  })
  it('preserves case for ordinary usernames', async () => {
    const f = fixture()
    await f.vault.activate(account(), '  Alice  ')
    expect(await f.vault.preferredLoginSite('Alice')).toBe('solov')
    expect(await f.vault.preferredLoginSite('alice')).toBeNull()
    expect(normalizeRealmLoginIdentifier('user@not-a-domain')).toBe('user@not-a-domain')
  })
  it('atomically replaces the preference only when a different account activation succeeds', async () => {
    const f = fixture()
    await f.vault.activate(account(), 'same@example.test')
    const before = f.content()
    f.fail(true)
    await expect(f.vault.activate(account(true), 'same@example.test')).rejects.toMatchObject({ code: 'STORAGE' })
    expect(f.content()).toBe(before)
    expect(await f.vault.preferredLoginSite('same@example.test')).toBe('solov')
    expect((await f.vault.active())?.realmId).toBe('xm-account')
    f.fail(false)
    await f.vault.activate(account(true), 'same@example.test')
    expect(await f.vault.preferredLoginSite('same@example.test')).toBe('solov-api')
    expect((await f.vault.list())).toHaveLength(2)
  })
  it('serializes competing successful activations so hint and active pointer agree', async () => {
    const f = fixture()
    await Promise.all([f.vault.activate(account(), 'same@example.test'), f.vault.activate(account(true), 'same@example.test')])
    expect((await f.vault.active())?.realmId).toBe('api-account')
    expect(await f.vault.preferredLoginSite('same@example.test')).toBe('solov-api')
    expect(f.document().loginHints).toHaveLength(1)
  })
  it('keeps routing preferences after logout or forgetting without retaining credentials', async () => {
    const f = fixture()
    await f.vault.activate(account(), 'xm@example.test')
    await f.vault.activate(account(true), 'api@example.test')
    await f.vault.forget(account())
    await f.vault.signOut()
    const restarted = createRealmAccountVault(f.storage)
    expect(await restarted.active()).toBeNull()
    expect(await restarted.list()).toEqual([])
    expect(await restarted.preferredLoginSite('xm@example.test')).toBe('solov')
    expect(await restarted.preferredLoginSite('api@example.test')).toBe('solov-api')
    expect(Buffer.from(f.content()!, 'base64').toString('utf8')).not.toMatch(/test-access-token|test-refresh-token|test-cookie/)
  })
  it('does not alter preferences when restoring or silently refreshing a saved session', async () => {
    const f = fixture()
    await f.vault.activate(account(true), 'same@example.test')
    await f.vault.activate(account())
    await f.vault.updateSession(account())
    expect(await f.vault.preferredLoginSite('same@example.test')).toBe('solov-api')
  })
  it('returns only the latest successful identifier and realm for remembered-login routing', async () => {
    const f = fixture()
    await f.vault.activate(account(), 'First@Example.TEST')
    await f.vault.activate(account(true), 'Second@example.test')
    await f.vault.preferredLoginSite('first@example.test')
    await f.vault.signOut()
    expect(await f.vault.latestLoginHint()).toEqual({ identifier: 'second@example.test', realmId: 'api-account' })
    await f.vault.activate(account(), 'First@example.test')
    expect(await f.vault.latestLoginHint()).toEqual({ identifier: 'first@example.test', realmId: 'xm-account' })
  })
  it('names the account an identifier last signed in without guessing from profile names', async () => {
    const f = fixture()
    await f.vault.activate(account(true), 'Same@Example.TEST')
    await f.vault.activate(account(), 'Alice')
    expect(await f.vault.loginHintOwner('same@example.test')).toEqual({ realmId: 'api-account', userId: '7' })
    expect(await f.vault.loginHintOwner('Alice')).toEqual({ realmId: 'xm-account', userId: '7' })
    expect(await f.vault.loginHintOwner('alice')).toBeNull()
    expect(await f.vault.loginHintOwner('profile-name')).toBeNull()
    expect(() => f.vault.loginHintOwner('')).toThrow()
  })
  it('retains both owners after restart while routing only to the last successful site', async () => {
    const f = fixture()
    const alias = 'same@example.test'
    await f.vault.activate(account(), 'Same@Example.TEST')
    await expect(f.vault.loginHintOwner(alias, 'api-account')).resolves.toBeNull()
    await f.vault.activate({ ...account(true), userId: '8' }, alias)
    await f.vault.activate({ ...account(true), userId: '9' }, alias)
    await f.vault.activate(account())
    const restarted = createRealmAccountVault(f.storage)
    const xm = { realmId: 'xm-account', userId: '7' }
    const api = { realmId: 'api-account', userId: '9' }
    await expect(restarted.loginHintOwner(alias, 'xm-account')).resolves.toEqual(xm)
    await expect(restarted.loginHintOwner(alias, 'api-account')).resolves.toEqual(api)
    await expect(restarted.loginHintOwner(alias)).resolves.toEqual(api)
    await expect(restarted.preferredLoginSite(alias)).resolves.toBe('solov-api')
    await restarted.activate(account(), alias)
    await expect(restarted.loginHintOwner(alias)).resolves.toEqual(xm)
    await expect(restarted.loginHintOwner(alias, 'api-account')).resolves.toEqual(api)
    await expect(restarted.preferredLoginSite(alias)).resolves.toBe('solov')
    expect(f.document().loginHints).toEqual([{ identifier: alias, ...xm }])
  })
  it('keeps the recorded owner from a v2 backup without inventing one for the other site', async () => {
    const f = fixture()
    const identifier = 'shared@example.test'
    const hint = { identifier, realmId: 'api-account', userId: '7' }
    f.setDocument({ version: 2, activeId: null, accounts: [], loginHints: [hint] })
    const backup = f.content()
    await expect(f.vault.loginHintOwner(identifier, 'xm-account')).resolves.toBeNull()
    await expect(f.vault.loginHintOwner(identifier, 'api-account')).resolves.toEqual({ realmId: 'api-account', userId: '7' })
    expect(f.content()).toBe(backup)
    f.fail(true)
    await expect(f.vault.activate(account(), identifier)).rejects.toMatchObject({ code: 'STORAGE' })
    expect(f.content()).toBe(backup)
    f.fail(false)
    await f.vault.activate(account(), identifier)
    const restarted = createRealmAccountVault(f.storage)
    await expect(restarted.loginHintOwner(identifier, 'api-account')).resolves.toEqual({ realmId: 'api-account', userId: '7' })
    await expect(restarted.loginHintOwner(identifier, 'xm-account')).resolves.toEqual({ realmId: 'xm-account', userId: '7' })
  })
  it('keeps the last owner per site across random login sequences', async () => {
    const login = fc.record({ api: fc.boolean(), id: fc.integer({ min: 1, max: 4 }) })
    await fc.assert(fc.asyncProperty(fc.array(login, { minLength: 1, maxLength: 10 }), async logins => {
      const f = fixture()
      const alias = 'shared@example.test'
      for (const { api, id } of logins) await f.vault.activate({ ...account(api), userId: String(id) }, alias)
      const restarted = createRealmAccountVault(f.storage)
      for (const api of [false, true]) {
        const last = logins.filter(entry => entry.api === api).at(-1)
        const realmId = account(api).realmId
        expect(await restarted.loginHintOwner(alias, realmId)).toEqual(last ? { realmId, userId: String(last.id) } : null)
      }
      expect(await restarted.preferredLoginSite(alias)).toBe(logins.at(-1)?.api ? 'solov-api' : 'solov')
    }))
  })
  it('expires both owners when a shared routing hint ages out', async () => {
    const f = fixture()
    await f.vault.activate(account(), 'shared')
    await f.vault.activate(account(true), 'shared')
    await expect(f.vault.loginHintOwner('shared', 'xm-account')).resolves.toMatchObject({ realmId: 'xm-account' })
    for (let index = 0; index < 64; index++) await f.vault.activate(account(), `user-${index}`)
    await expect(f.vault.loginHintOwner('shared', 'xm-account')).resolves.toBeNull()
    await expect(f.vault.loginHintOwner('shared', 'api-account')).resolves.toBeNull()
    expect(JSON.stringify(f.document())).not.toContain('shared')
  })
  it('refuses unpaired or conflicting secondary owners without overwriting the vault', async () => {
    for (const identifier of ['shared', 'unpaired']) {
      const f = fixture()
      const hint = { identifier: 'shared', realmId: 'xm-account', userId: '7' }
      f.setDocument({ version: 2, activeId: null, accounts: [], loginHints: [hint],
        otherRealmLoginHints: [{ ...hint, identifier, userId: '8' }] })
      const original = f.content()
      await expect(f.vault.activate(account(), 'shared')).rejects.toMatchObject({ code: 'STORAGE' })
      expect(f.content()).toBe(original)
    }
  })
  it('uses a matching legacy active email without guessing inactive profiles or unrelated input', async () => {
    const f = fixture()
    await f.vault.activate({ ...account(), username: 'older@example.test' })
    await f.vault.activate({ ...account(true), username: 'Same@Example.TEST' })
    expect(await f.vault.preferredLoginSite('same@example.test')).toBe('solov-api')
    expect(await f.vault.preferredLoginSite('older@example.test')).toBeNull()
    expect(await f.vault.preferredLoginSite('unrelated@example.test')).toBeNull()
  })
  it('bounds hints at 64 and retains the most recent successful uses', async () => {
    const f = fixture()
    for (let index = 0; index < 64; index++) await f.vault.activate(account(), `user-${index}`)
    await f.vault.activate(account(true), 'user-0')
    await f.vault.activate(account(), 'user-64')
    expect(f.document().loginHints).toHaveLength(64)
    expect(await f.vault.preferredLoginSite('user-0')).toBe('solov-api')
    expect(await f.vault.preferredLoginSite('user-1')).toBeNull()
    expect(await f.vault.preferredLoginSite('user-64')).toBe('solov')
    expect(await f.vault.list()).toHaveLength(2)
  })
  for (const value of [null, '', '   ', 'a\nb', 'a\0b', 'x'.repeat(257), { identifier: 'a' }]) {
    it(`rejects invalid routing identifiers of type ${typeof value}`, () => {
      const f = fixture()
      expect(() => normalizeRealmLoginIdentifier(value)).toThrow()
      expect(() => f.vault.activate(account(), value as string)).toThrow()
      expect(f.content()).toBeNull()
    })
  }
  for (const hint of [
    { identifier: 'same@example.test', realmId: 'unknown', userId: '7' },
    { identifier: 'same@example.test', realmId: 'api-account', userId: '../7' },
    { identifier: 'Same@Example.TEST', realmId: 'api-account', userId: '7' },
    { identifier: 'same@example.test', realmId: 'api-account', userId: '7', password: 'unexpected' },
  ]) it('rejects malformed persisted hints without replacing the encrypted document', async () => {
    const f = fixture()
    f.setDocument({ version: 2, activeId: null, accounts: [], loginHints: [hint] })
    const before = f.content()
    await expect(f.vault.preferredLoginSite('same@example.test')).rejects.toMatchObject({ code: 'STORAGE' })
    await expect(f.vault.activate(account())).rejects.toMatchObject({ code: 'STORAGE' })
    expect(f.content()).toBe(before)
  })
  it('rejects duplicate and oversized persisted hint lists', async () => {
    const hint = { identifier: 'same@example.test', realmId: 'api-account', userId: '7' }
    for (const loginHints of [[hint, hint], Array.from({ length: 65 }, (_, index) => ({ ...hint, identifier: `user-${index}` }))]) {
      const f = fixture()
      f.setDocument({ version: 2, activeId: null, accounts: [], loginHints })
      await expect(f.vault.list()).rejects.toMatchObject({ code: 'STORAGE' })
    }
  })
})
