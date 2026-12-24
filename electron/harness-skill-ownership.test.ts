import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createAccountWorkGate } from './account-work-gate'
import { createActiveIdentityReader } from './active-identity'
import type { OrcaAdapterLease } from './adapters/orca'
import { createHarnessAccountStore, type HarnessBillingSource } from './harness-account-store'
import { createHarnessService } from './harness-service'
import { configureRelocatedFolderAccess, setRelocatedFolderPolicy } from './relocated-folders'
import { requireSiteRuntimeDefinition } from './site-runtime'

const managed = 'xingmang-account'
const own = 'customer-own-credential'
const ready = { installedVersion: '0.3.0-rc.4', nodeVersion: 'v24.22.3', ready: true }
let root: string
let userDataPath: string

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-harness-skill-')))
  userDataPath = path.join(root, 'app')
  vi.stubEnv('DSH_HOME', path.join(root, 'external'))
  vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('Unexpected network request') }))
})

afterEach(() => {
  vi.restoreAllMocks()
  setRelocatedFolderPolicy(null)
  vi.unstubAllEnvs()
  const network = globalThis.fetch
  vi.unstubAllGlobals()
  fs.rmSync(root, { recursive: true, force: true })
  expect(network).not.toHaveBeenCalled()
})

// Exercise real directory resolution and ownership together. Never install a binary or resolve a key.
function profile(siteId: OrcaAdapterLease['siteId'] = 'xm', userId = 7, source: HarnessBillingSource = managed) {
  const lease = { siteId, userId, sessionRevision: 1 }
  const identities = createActiveIdentityReader(requireSiteRuntimeDefinition(siteId === 'xm' ? 'solov' : 'solov-api'), {
    getSessionState: () => ({ authenticated: true, account: { userId } }),
    getSessionRevision: () => lease.sessionRevision,
  })
  const service = createHarnessService({
    userDataPath, identities, credentialPersistence: 'session-only',
    accountWork: createAccountWorkGate({ assertReady: () => undefined, revision: () => lease.sessionRevision }),
    store: createHarnessAccountStore({
      userDataPath, storage: { isEncryptionAvailable: () => false, encryptString: vi.fn(), decryptString: vi.fn() },
    }),
    chatCredentials: { listGroups: vi.fn(), prepareGroup: vi.fn(), resolveCredential: vi.fn() },
    runtime: {
      inspect: vi.fn(), launch: vi.fn(), install: (work) => work.run(async () => ready),
      configure: (work, change) => work.run(change),
    },
  })
  const confirmedDirectory = service.skillDirectory(lease, source)
  const grant = { source, confirmedDirectory, l2Authorized: true }
  return {
    file: path.join(confirmedDirectory, 'orchestration', 'SKILL.md'),
    install: () => service.install(lease, { isDestroyed: () => false, send: vi.fn() }, grant),
    remove: () => service.removeSkill(lease, grant),
  }
}

describe('Harness orchestration skill ownership across profiles', () => {
  it('installs and removes each realm, user and billing source independently', async () => {
    const profiles = [profile(), profile('api'), profile('xm', 8), profile('xm', 7, own)]
    expect(new Set(profiles.map(({ file }) => file)).size).toBe(4)
    for (const item of profiles) {
      expect(await item.install()).toMatchObject({ skill: { status: 'installed' } })
      expect(fs.readFileSync(item.file, 'utf8')).toContain('name: orchestration')
    }
    for (const item of profiles) {
      expect(await item.install()).toMatchObject({ skill: { status: 'already-installed' } })
      expect(await item.remove()).toEqual({ status: 'uninstalled' })
      expect(fs.existsSync(item.file)).toBe(false)
      expect(await item.remove()).toEqual({ status: 'absent' })
    }
    expect(fs.existsSync(path.join(root, 'external'))).toBe(false)
  })

  it('preserves an edited profile across installation and removal of another profile', async () => {
    const first = profile()
    const other = profile('api')
    await first.install()
    fs.writeFileSync(first.file, 'customer')
    expect(await other.install()).toMatchObject({ skill: { status: 'installed' } })
    expect(await first.install()).toMatchObject({ skill: { status: 'preserved' } })
    expect(await first.remove()).toEqual({ status: 'preserved' })
    expect(await other.remove()).toEqual({ status: 'uninstalled' })
    expect(fs.readFileSync(first.file, 'utf8')).toBe('customer')
  })

  it.runIf(process.platform === 'win32')('uses the same approved relocated root for both files only as the same user', async () => {
    const moved = path.join(root, 'moved')
    fs.mkdirSync(moved)
    fs.symlinkSync(moved, userDataPath, 'junction')
    configureRelocatedFolderAccess('trusted-only', { homeDirectory: root })
    expect(() => profile()).toThrow()
    configureRelocatedFolderAccess('same-user', { homeDirectory: path.join(root, 'elsewhere') })
    expect(() => profile()).toThrow()
    expect(fs.readdirSync(moved)).toEqual([])
    configureRelocatedFolderAccess('same-user', { homeDirectory: root })
    const item = profile()
    expect(item.file.startsWith(moved + path.sep)).toBe(true)
    expect(await item.install()).toMatchObject({ skill: { status: 'installed' } })
    const records = path.join(moved, 'orchestration-skills', 'v1')
    expect(fs.readdirSync(records)).toHaveLength(1)
    expect(await profile().remove()).toEqual({ status: 'uninstalled' })
    expect(fs.readdirSync(records)).toEqual([])
    expect(fs.existsSync(item.file)).toBe(false)
  })

  it('rejects a redirect inside the app even under a broad relocation policy', async () => {
    const outside = path.join(root, 'outside')
    fs.mkdirSync(outside)
    fs.mkdirSync(userDataPath)
    fs.symlinkSync(outside, path.join(userDataPath, 'orchestration-skills'), 'junction')
    setRelocatedFolderPolicy({ homeDirectories: [root], acceptsTarget: () => true })
    const item = profile()
    expect(await item.install()).toMatchObject({ skill: { status: 'preserved' } })
    expect(await item.remove()).toEqual({ status: 'preserved' })
    expect(fs.readdirSync(outside)).toEqual([])
    expect(fs.existsSync(item.file)).toBe(false)
  })

  it.each(['install', 'remove'] as const)('rolls back a relocated root switch during %s', async (action) => {
    const moved = path.join(root, 'moved')
    const other = path.join(root, 'other')
    fs.mkdirSync(moved)
    fs.mkdirSync(other)
    fs.symlinkSync(moved, userDataPath, 'junction')
    setRelocatedFolderPolicy({ homeDirectories: [root], acceptsTarget: () => true })
    const item = profile()
    const retarget = (target: string) => {
      fs.unlinkSync(userDataPath)
      fs.symlinkSync(target, userDataPath, 'junction')
    }
    if (action === 'install') {
      const link = fs.linkSync
      vi.spyOn(fs, 'linkSync').mockImplementation((from, to) => {
        link(from, to)
        if (to === item.file) retarget(other)
      })
      expect(await item.install()).toMatchObject({ skill: { status: 'denied' } })
      expect(fs.existsSync(item.file)).toBe(false)
    } else {
      expect(await item.install()).toMatchObject({ skill: { status: 'installed' } })
      const rename = fs.renameSync
      vi.spyOn(fs, 'renameSync').mockImplementationOnce((from, to) => {
        rename(from, to)
        retarget(other)
      })
      expect(await item.remove()).toEqual({ status: 'denied' })
      expect(fs.readFileSync(item.file, 'utf8')).toContain('name: orchestration')
    }
    expect(fs.readdirSync(other)).toEqual([])
    expect(await item.remove()).toEqual({ status: 'denied' })
    retarget(moved)
    expect(await item.remove()).toEqual({ status: action === 'install' ? 'absent' : 'uninstalled' })
  })
})
