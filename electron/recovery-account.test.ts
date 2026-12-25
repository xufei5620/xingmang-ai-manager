import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { createActiveIdentityReader } from './active-identity'
import { createRecoveryAccount } from './recovery-account'
import { recoveryHomeCases, withRecoveryHome } from './recovery-home.test-support'
import { setRelocatedFolderPolicy } from './relocated-folders'

function account(userData: string) {
  const identities = createActiveIdentityReader({
    siteId: 'solov', realmId: 'xm-account', accountOrigin: 'https://unit.test',
  }, {
    getSessionRevision: () => 1,
    getSessionState: () => ({ authenticated: true, account: { userId: 7 } }),
  })
  return createRecoveryAccount({ userData, identities, assertReady() {} })
}

describe('recovery ownership probes', () => {
  for (const kind of recoveryHomeCases) {
    it(`checks both markers without rewriting the session through ${kind}`, async ({ skip }) => {
      const result = await withRecoveryHome(kind, ({ userData, realUserData }) => {
        const reader = account(userData)
        const session = reader.capture()
        expect(session.userData).toBe(userData)
        expect(session.isClassic()).toBe(true)
        const suffix = path.join('v1', 'xm-account', 'user-7')
        expect(session.inbox).toBe(path.join(userData, 'recovery-inbox', suffix))
        const media = path.join(realUserData, 'media-roots', suffix)
        fs.mkdirSync(media, { recursive: true })
        expect(() => reader.capture().isClassic()).toThrow()
        const inbox = path.join(realUserData, 'recovery-inbox', suffix)
        fs.mkdirSync(inbox, { recursive: true })
        expect(reader.capture().isClassic()).toBe(false)
        fs.rmdirSync(inbox)
        fs.rmdirSync(media)
        expect(() => reader.capture().isClassic()).toThrow()
      })
      if (result === 'unsupported') skip()
    })

    it(`keeps strict probes when the same-user exception is off through ${kind}`, async ({ skip }) => {
      const result = await withRecoveryHome(kind, ({ userData }) => {
        setRelocatedFolderPolicy(null)
        expect(() => account(userData).capture().isClassic()).toThrow()
      })
      if (result === 'unsupported') skip()
    })
  }

  it('does not follow a link outside the permitted home lineage', async () => {
    await withRecoveryHome('home', ({ userData, realUserData }) => {
      setRelocatedFolderPolicy({
        homeDirectories: [path.join(realUserData, 'another-home')],
        acceptsTarget: () => true,
      })
      expect(() => account(userData).capture().isClassic()).toThrow()
    })
  })

  it('does not normalize invalid path components into evidence of non-takeover', async () => {
    await withRecoveryHome('plain', ({ userData }) => {
      const invalid = [userData, 'other', '..'].join(path.sep)
      expect(() => account(invalid).capture().isClassic()).toThrow()
    })
  })

  it('requires the same resolved directory before clearing a relocated owner', async () => {
    await withRecoveryHome('home', ({ userData, home }) => {
      let permitted = true
      setRelocatedFolderPolicy({
        homeDirectories: [home],
        acceptsTarget: () => {
          const allowed = permitted
          permitted = false
          return allowed
        },
      })
      expect(() => account(userData).capture().isClassic()).toThrow()
    })
  })

  for (const name of ['recovery-inbox', 'media-roots']) {
    it(`never applies the home exception to the ${name} marker`, async () => {
      await withRecoveryHome('appdata', ({ realUserData, userData, home }) => {
        const target = path.join(home, 'unrelated')
        fs.mkdirSync(target)
        fs.symlinkSync(target, path.join(realUserData, name), process.platform === 'win32' ? 'junction' : 'dir')
        setRelocatedFolderPolicy({ homeDirectories: [home], acceptsTarget: () => true })
        expect(() => account(userData).capture().isClassic()).toThrow()
      })
    })
  }
})
