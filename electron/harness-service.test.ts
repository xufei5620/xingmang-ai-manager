import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createAccountWorkGate, staleAccountMessage } from './account-work-gate'
import { createActiveIdentityReader } from './active-identity'
import type { OrcaAdapterLease } from './adapters/orca'
import type { ChatCredentialCoordinator, ResolvedChatCredential } from './chat-credential-coordinator'
import type { HarnessAccountStore, HarnessBillingSource } from './harness-account-store'
import { prepareHarnessDirectories, resolveHarnessDirectories } from './harness-directories'
import type { HarnessRuntimeService } from './harness-runtime-service'
import { createHarnessService, type HarnessChatLaunch } from './harness-service'
import { installOrchestrationSkill, uninstallOrchestrationSkill } from './orchestration-skill-ownership'
import { realmOwnerKey, type RealmAccountOwner } from './realm-account'
import { requireSiteRuntimeDefinition } from './site-runtime'
import type { RendererMessageTarget } from './system-service'

vi.mock('./harness-directories', () => ({ prepareHarnessDirectories: vi.fn(), resolveHarnessDirectories: vi.fn() }))
vi.mock('./orchestration-skill-ownership', () => ({
  installOrchestrationSkill: vi.fn(), uninstallOrchestrationSkill: vi.fn(),
}))

const own = 'customer-own-credential'
const managed = 'xingmang-account'
const model = 'deepseek-flash'
const group = 'DeepSeek-A'
const otherGroup = 'DeepSeek-B'
const ownKey = 'sk-fakeHarnessCustomerKey'
const managedKey = 'sk-fakeHarnessManagedKey'
const inheritedKey = 'sk-fakeHarnessInheritedKey'
const ready = { ready: true, installedVersion: '0.3.0-rc.4', nodeVersion: 'v24.22.3' }
const request = { source: managed, model, group } as const
const ownRequest = { source: own, model } as const
const target: RendererMessageTarget = { isDestroyed: () => false, send: vi.fn() }
let userDataPath: string

beforeEach(() => {
  userDataPath = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-harness-service-'))
  vi.stubEnv('DEEPSEEK_API_KEY', inheritedKey)
  vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('Unexpected network request') }))
  vi.mocked(installOrchestrationSkill).mockReset().mockResolvedValue({ status: 'installed' })
  vi.mocked(uninstallOrchestrationSkill).mockReset().mockResolvedValue({ status: 'uninstalled' })
  vi.mocked(resolveHarnessDirectories).mockReset().mockImplementation(({ owner, source, isCurrent }) => {
    if (!isCurrent()) throw new Error(staleAccountMessage)
    const dshHome = path.join(userDataPath, owner.realmId, owner.userId, source)
    return { dshHome, sessionsDirectory: path.join(userDataPath, 'sessions'), userDataPath }
  })
  vi.mocked(prepareHarnessDirectories).mockReset().mockImplementation(async (input) => {
    const dirs = resolveHarnessDirectories(input)
    return { ...dirs, sessionArgs: ['--patch', path.join(dirs.dshHome, 'session.json')] }
  })
})

afterEach(() => {
  const network = globalThis.fetch
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  fs.rmSync(userDataPath, { recursive: true, force: true })
  expect(network).not.toHaveBeenCalled()
})

function mockStore() {
  const records = new Map<string, { source: HarnessBillingSource, key: string | null, revision: string | null }>()
  let nextId = 0
  function record(owner: RealmAccountOwner, current: () => boolean) {
    if (!current()) throw new Error(staleAccountMessage)
    const id = realmOwnerKey(owner)
    const entry = records.get(id) ?? { source: managed, key: null, revision: null }
    records.set(id, entry)
    return entry
  }
  function status(owner: RealmAccountOwner, current: () => boolean) {
    const { source, key } = record(owner, current)
    return { source, ownKeyConfigured: key !== null }
  }
  return {
    getStatus: vi.fn<HarnessAccountStore['getStatus']>(async (owner, current) => status(owner, current)),
    saveOwnKey: vi.fn<HarnessAccountStore['saveOwnKey']>(async (owner, key, current) => {
      const entry = record(owner, current)
      if (entry.key !== key) entry.revision = String(++nextId)
      entry.key = key
      return status(owner, current)
    }),
    removeOwnKey: vi.fn<HarnessAccountStore['removeOwnKey']>(async (owner, current) => {
      record(owner, current).key = null
      record(owner, current).revision = null
      return status(owner, current)
    }),
    selectSource: vi.fn<HarnessAccountStore['selectSource']>(async (owner, source, current) => {
      record(owner, current).source = source
      return status(owner, current)
    }),
    getOwnKeyRevision: vi.fn<HarnessAccountStore['getOwnKeyRevision']>(async (owner, current) => record(owner, current).revision),
    readOwnKey: vi.fn<HarnessAccountStore['readOwnKey']>(async (owner, current, revision) => {
      const entry = record(owner, current)
      if (entry.revision !== revision) throw new Error('授权已失效')
      return entry.key
    }),
  }
}

function credential(name = group): ResolvedChatCredential {
  return { group: name, userId: 7, models: [model], keyCreated: false, apiKey: managedKey, keyId: 19, keyName: 'fixture' }
}

function fixture(
  siteId: OrcaAdapterLease['siteId'] = 'xm', store = mockStore(),
  credentialPersistence: 'durable' | 'session-only' = 'durable',
) {
  const lease: OrcaAdapterLease = { siteId, userId: 7, sessionRevision: 1 }
  let userId: number | null = lease.userId
  let revision = lease.sessionRevision
  const identities = createActiveIdentityReader(requireSiteRuntimeDefinition(siteId === 'xm' ? 'solov' : 'solov-api'), {
    getSessionState: () => ({ authenticated: userId !== null, account: userId === null ? null : { userId } }),
    getSessionRevision: () => revision,
  })
  const accountWork = createAccountWorkGate({ assertReady: () => undefined, revision: () => revision })
  const runtime: HarnessRuntimeService = {
    inspect: vi.fn(async () => ready),
    install: vi.fn<HarnessRuntimeService['install']>((work) => work.run(async () => ready)),
    configure: (work, change) => work.run(change),
    launch: (work, start) => work.run(() => start({
      version: ready.installedVersion, entrypoint: path.join(userDataPath, 'bin.js'), nodeExecutable: path.join(userDataPath, 'node'),
    })),
  }
  const chatCredentials = {
    listGroups: vi.fn(async () => [group, otherGroup].map((name) => ({ name, ratio: 1, description: '' }))),
    prepareGroup: vi.fn(async (name: string) => ({ group: name, keyCreated: false, models: [model, 'gpt-other'] })),
    resolveCredential: vi.fn(async (name: string) => credential(name)),
  } satisfies ChatCredentialCoordinator
  const service = createHarnessService({ userDataPath, identities, accountWork, store, runtime, chatCredentials, credentialPersistence })
  return {
    service, lease, store, runtime, chatCredentials,
    changeAccount(next: number | null) {
      accountWork.abortQueued()
      userId = next
      revision++
    },
    async useOwnKey(key = ownKey) {
      await service.saveOwnKey(lease, key)
      await service.selectSource(lease, own)
    },
  }
}

describe('Harness account ownership', () => {
  it('reports runtime and preference without disclosing a saved key or changing the payer on save', async () => {
    const { service, lease, runtime, store } = fixture()
    await expect(service.install(lease, target)).resolves.toEqual(ready)
    const [work, destination] = vi.mocked(runtime.install).mock.calls[0]
    expect(work.run).toBeTypeOf('function')
    expect(destination).toBe(target)
    expect(installOrchestrationSkill).not.toHaveBeenCalled()
    const saved = await service.saveOwnKey(lease, ownKey)
    const status = await service.inspect(lease)
    expect(status).toEqual({ runtime: ready, source: managed, ownKeyConfigured: true, canSaveOwnKey: true })
    expect(JSON.stringify({ saved, status })).not.toContain(ownKey)
    expect(store.readOwnKey).not.toHaveBeenCalled()
  })

  it.each([null, 7, 8])('rejects an old lease before any work after changing to user %s', async (next) => {
    const { service, lease, runtime, store, chatCredentials, changeAccount } = fixture()
    changeAccount(next)
    const start = vi.fn()
    for (const operation of [
      () => service.inspect(lease), () => service.install(lease, target),
      () => service.saveOwnKey(lease, ownKey), () => service.removeOwnKey(lease),
      () => service.selectSource(lease, managed), () => service.availableModels(lease, managed, group),
      () => service.launch(lease, request, start),
    ]) await expect(operation()).rejects.toThrow(next === null ? '请先登录账号' : staleAccountMessage)
    expect(runtime.inspect).not.toHaveBeenCalled()
    expect(runtime.install).not.toHaveBeenCalled()
    for (const method of [...Object.values(store), ...Object.values(chatCredentials), prepareHarnessDirectories, start]) {
      expect(method).not.toHaveBeenCalled()
    }
  })

  it('keeps equal numeric IDs separate across sites on save, inspect, launch and resume', async () => {
    const xm = fixture()
    const api = fixture('api', xm.store)
    await xm.useOwnKey()
    await expect(api.service.inspect(api.lease)).resolves.toMatchObject({ source: managed, ownKeyConfigured: false })
    await expect(api.service.inspect(xm.lease)).rejects.toThrow(staleAccountMessage)
    await api.useOwnKey('sk-fakeOtherCustomerKey')
    const a = await xm.service.launch(xm.lease, ownRequest, async (input) => input)
    const b = await api.service.launch(api.lease, ownRequest, async (input) => input)
    expect(a.binding.siteId).toBe('xm')
    expect(b.binding.siteId).toBe('api')
    expect(a.environment.DSH_HOME).not.toBe(b.environment.DSH_HOME)
    await expect(a.resolveCredential()).resolves.toBe(ownKey)
    await expect(b.resolveCredential()).resolves.toBe('sk-fakeOtherCustomerKey')
    const start = vi.fn()
    await expect(api.service.launch(api.lease, { ...ownRequest, resume: a.binding }, start)).rejects.toThrow()
    expect(start).not.toHaveBeenCalled()
  })

  it('does not start if the account changes while preparing session directories', async () => {
    const { service, lease, changeAccount } = fixture()
    const start = vi.fn()
    vi.mocked(prepareHarnessDirectories).mockImplementationOnce(async () => {
      changeAccount(8)
      return { dshHome: userDataPath, sessionsDirectory: userDataPath, sessionArgs: [] }
    })
    await expect(service.launch(lease, request, start)).rejects.toThrow(staleAccountMessage)
    expect(prepareHarnessDirectories).toHaveBeenCalledOnce()
    expect(start).not.toHaveBeenCalled()
  })

  it('rejects an outstanding model list and skips key preparation if the group lookup outlives login', async () => {
    const { service, lease, chatCredentials, changeAccount } = fixture()
    chatCredentials.listGroups.mockImplementationOnce(async () => {
      changeAccount(7)
      return [{ name: group, ratio: 1, description: '' }]
    })
    await expect(service.availableModels(lease, managed, group)).rejects.toThrow(staleAccountMessage)
    expect(chatCredentials.prepareGroup).not.toHaveBeenCalled()
  })
})

describe('Harness orchestration skill permission', () => {
  it.each([
    { site: 'xm', realmId: 'xm-account', source: managed },
    { site: 'api', realmId: 'api-account', source: own },
  ] as const)('binds both queued changes to the confirmed $site owner and $source directory', async ({ site, realmId, source }) => {
    const { service, lease, runtime, changeAccount, useOwnKey } = fixture(site)
    if (source === own) await useOwnKey()
    const configure = vi.spyOn(runtime, 'configure')
    const confirmedDirectory = service.skillDirectory(lease, source)
    expect(confirmedDirectory).toBe(path.join(userDataPath, realmId, '7', source, 'skills'))
    expect(prepareHarnessDirectories).not.toHaveBeenCalled()
    expect(installOrchestrationSkill).not.toHaveBeenCalled()
    expect(uninstallOrchestrationSkill).not.toHaveBeenCalled()
    expect(fs.readdirSync(userDataPath)).toEqual([])
    const grant = { source, confirmedDirectory, l2Authorized: true }
    await expect(service.install(lease, target, grant)).resolves.toEqual({ ...ready, skill: { status: 'installed' } })
    await expect(service.removeSkill(lease, grant)).resolves.toEqual({ status: 'uninstalled' })
    expect(configure).toHaveBeenCalledTimes(2)
    expect(runtime.install).toHaveBeenCalledOnce()
    const expected = {
      userDataPath, toolId: 'dsh', sourceId: source, skillsDirectory: confirmedDirectory, l2Authorized: true,
      owner: { realmId, userId: '7' }, content: expect.stringContaining('orchestration'), isCurrent: expect.any(Function),
    }
    expect(installOrchestrationSkill).toHaveBeenCalledExactlyOnceWith(expected)
    expect(uninstallOrchestrationSkill).toHaveBeenCalledExactlyOnceWith(expected)
    const installed = vi.mocked(installOrchestrationSkill).mock.calls[0][0]
    const removed = vi.mocked(uninstallOrchestrationSkill).mock.calls[0][0]
    expect(removed.content).toBe(installed.content)
    expect(installed.content.match(/「[^」]+」/g)).toEqual([
      '「提交任务清单」', '「查进度」', '「处理子任务」', '「提问」', '「交回结果」',
    ])
    expect(installed.content).toContain('最多自动退回两次')
    expect(installed.content).toContain('改动可完整还原时可并行')
    expect(installed.content).toContain('主会话自己要改的文件也要单列一行')
    expect(installed.content).toContain('在等谁、等哪个文件')
    expect(installed.content).toContain('等本行的文件修改和命令都结束')
    expect(installed.content).toContain('客户指定只改列出的文件时')
    expect(installed.content).toContain('只限空闲文件')
    expect(installed.content).toContain('通过前逐项说明理由')
    expect(installed.content).toContain('主会话和子会话都要停下')
    expect(installed.content).toContain('不得改项目外的文件')
    expect(installed.content).toContain('禁止代替客户批准权限')
    expect(installed.isCurrent()).toBe(true)
    expect(removed.isCurrent()).toBe(true)
    vi.mocked(resolveHarnessDirectories).mockReturnValueOnce({
      dshHome: path.join(userDataPath, 'changed'), sessionsDirectory: path.join(userDataPath, 'sessions'), userDataPath,
    })
    expect(installed.isCurrent()).toBe(false)
    vi.mocked(resolveHarnessDirectories).mockReturnValueOnce({
      dshHome: path.dirname(confirmedDirectory), sessionsDirectory: path.join(userDataPath, 'sessions'),
      userDataPath: path.join(userDataPath, 'changed'),
    })
    expect(removed.isCurrent()).toBe(false)
    changeAccount(7)
    expect(installed.isCurrent()).toBe(false)
    expect(removed.isCurrent()).toBe(false)
  })

  it.each(['missing permission', 'changed directory', 'other site', 'other user', 'other source'] as const)(
    'does not modify any skill after %s', async (reason) => {
      const { service, lease, changeAccount } = fixture()
      const confirmedDirectory = reason === 'other site'
        ? fixture('api').service.skillDirectory({ ...lease, siteId: 'api' }, managed)
        : service.skillDirectory(lease, reason === 'other source' ? own : managed)
      if (reason === 'changed directory') {
        vi.mocked(resolveHarnessDirectories).mockReturnValue({
          dshHome: path.join(userDataPath, 'moved'), sessionsDirectory: path.join(userDataPath, 'sessions'), userDataPath,
        })
      }
      if (reason === 'other user') changeAccount(8)
      const current = reason === 'other user' ? { ...lease, userId: 8, sessionRevision: 2 } : lease
      const grant = { source: managed, confirmedDirectory, l2Authorized: reason !== 'missing permission' } as const
      await expect(service.install(current, target, grant)).resolves.toEqual({ ...ready, skill: { status: 'denied' } })
      await expect(service.removeSkill(current, grant)).resolves.toEqual({ status: 'denied' })
      expect(installOrchestrationSkill).not.toHaveBeenCalled()
      expect(uninstallOrchestrationSkill).not.toHaveBeenCalled()
      expect(prepareHarnessDirectories).not.toHaveBeenCalled()
    },
  )

  it('does not accept permission added to the grant while the runtime is installing', async () => {
    const { service, lease } = fixture()
    const grant = {
      source: 'xingmang-account' as const, confirmedDirectory: service.skillDirectory(lease, managed), l2Authorized: false,
    }
    const pending = service.install(lease, target, grant)
    grant.l2Authorized = true
    await expect(pending).resolves.toEqual({ ...ready, skill: { status: 'denied' } })
    expect(installOrchestrationSkill).not.toHaveBeenCalled()
  })

  it('discards a successful package result if the account changes before skill installation', async () => {
    const { service, lease, runtime, changeAccount } = fixture()
    const confirmedDirectory = service.skillDirectory(lease, managed)
    vi.mocked(runtime.install).mockImplementationOnce(async (work) => {
      const status = await work.run(async () => ready)
      changeAccount(8)
      return status
    })
    const grant = { source: managed, confirmedDirectory, l2Authorized: true } as const
    await expect(service.install(lease, target, grant)).rejects.toThrow(staleAccountMessage)
    expect(() => service.skillDirectory(lease, managed)).toThrow(staleAccountMessage)
    await expect(service.removeSkill(lease, grant)).rejects.toThrow(staleAccountMessage)
    expect(installOrchestrationSkill).not.toHaveBeenCalled()
    expect(uninstallOrchestrationSkill).not.toHaveBeenCalled()
  })

  it('cancels a queued removal if the account changes before configuration starts', async () => {
    const { service, lease, runtime, changeAccount } = fixture()
    const confirmedDirectory = service.skillDirectory(lease, managed)
    runtime.configure = (work, change) => {
      changeAccount(8)
      return work.run(change)
    }
    const removal = service.removeSkill(lease, { source: managed, confirmedDirectory, l2Authorized: true })
    await expect(removal).rejects.toThrow(staleAccountMessage)
    expect(uninstallOrchestrationSkill).not.toHaveBeenCalled()
  })

  it('never tries to install a skill when the runtime is unavailable or installation fails', async () => {
    const { service, lease, runtime } = fixture()
    const confirmedDirectory = service.skillDirectory(lease, managed)
    const grant = { source: managed, confirmedDirectory, l2Authorized: true } as const
    const unavailable = { ...ready, ready: false, installedVersion: null }
    vi.mocked(runtime.install).mockResolvedValueOnce(unavailable)
    await expect(service.install(lease, target, grant)).resolves.toEqual(unavailable)
    vi.mocked(runtime.install).mockRejectedValueOnce(new Error('package failed'))
    await expect(service.install(lease, target, grant)).rejects.toThrow('package failed')
    expect(installOrchestrationSkill).not.toHaveBeenCalled()
  })
})

describe('Harness billing source and model eligibility', () => {
  it.each(['xm', 'api'] as const)('launches and resumes with the actual Flash name offered by %s', async (site) => {
    const { service, lease, chatCredentials } = fixture(site)
    const legacy = 'deepseek-v4-flash'
    const offered = [legacy, legacy, 'deepseek-v4-pro', 'deepseek-flash-other']
    chatCredentials.prepareGroup.mockResolvedValue({ group, models: offered, keyCreated: false })
    chatCredentials.resolveCredential.mockImplementation(async () => ({ ...credential(), models: [...offered] }))
    await expect(service.availableModels(lease, managed, group)).resolves.toEqual([legacy, 'deepseek-v4-pro'])
    const first = await service.launch(lease, { ...request, model: legacy }, async (input) => input)
    expect(first.model).toBe(legacy)
    await expect(first.resolveCredential()).resolves.toBe(managedKey)

    offered.push(model)
    await expect(service.availableModels(lease, managed, group)).resolves.toEqual([model, 'deepseek-v4-pro'])
    offered.splice(0, 2)
    const resumed = await service.launch(lease, { ...request, model: legacy, resume: first.binding }, async (input) => input)
    expect(resumed.model).toBe(model)
    await expect(resumed.resolveCredential()).resolves.toBe(managedKey)
    await expect(first.resolveCredential()).rejects.toThrow('型号')
    offered.splice(0, offered.length, legacy)
    const again = await service.launch(lease, { ...request, resume: resumed.binding }, async (input) => input)
    expect(again.model).toBe(legacy)
    await expect(again.resolveCredential()).resolves.toBe(managedKey)
  })

  it('keeps relay aliases out of own-key sessions and rejects unapproved Flash variants', async () => {
    const { service, lease, useOwnKey, chatCredentials } = fixture()
    const start = vi.fn()
    await useOwnKey()
    await expect(service.availableModels(lease, own)).resolves.toEqual([model, 'deepseek-v4-pro'])
    await expect(service.launch(lease, { ...ownRequest, model: 'deepseek-v4-flash' }, start)).rejects.toThrow('型号')
    await expect(service.launch(lease, { ...request, model: 'deepseek-v4-flash-vision-exp' }, start)).rejects.toThrow('型号')
    expect(chatCredentials.prepareGroup).not.toHaveBeenCalled()
    expect(start).not.toHaveBeenCalled()
  })

  it('disables own credentials in session-only mode even with a pre-existing durable key', async () => {
    const durable = fixture()
    await durable.useOwnKey()
    const { service, lease, store, chatCredentials } = fixture('xm', durable.store, 'session-only')
    const start = vi.fn()
    for (const method of Object.values(store)) method.mockClear()
    await expect(service.inspect(lease)).resolves.toMatchObject({ canSaveOwnKey: false, ownKeyConfigured: false })
    await expect(service.saveOwnKey(lease, ownKey)).rejects.toThrow('安全存储')
    await expect(service.removeOwnKey(lease)).rejects.toThrow('安全存储')
    await expect(service.selectSource(lease, own)).rejects.toThrow('安全存储')
    await expect(service.availableModels(lease, own)).resolves.toEqual([])
    await expect(service.launch(lease, ownRequest, start)).rejects.toThrow()
    for (const method of [...Object.values(store), chatCredentials.resolveCredential, start]) {
      expect(method).not.toHaveBeenCalled()
    }
  })

  it('does not provision a legacy account key when a new request names an outdated billing source', async () => {
    const { service, lease, useOwnKey, chatCredentials } = fixture('api')
    await useOwnKey()
    const start = vi.fn()
    await expect(service.launch(lease, request, start)).rejects.toThrow('收费来源')
    // On Sub2API even preparing a model list can create a new account key.
    expect(chatCredentials.prepareGroup).not.toHaveBeenCalled()
    expect(start).not.toHaveBeenCalled()
  })

  it('rechecks the billing source of a new session after directory preparation', async () => {
    const { service, lease } = fixture()
    await service.saveOwnKey(lease, ownKey)
    vi.mocked(prepareHarnessDirectories).mockImplementationOnce(async () => {
      await service.selectSource(lease, own)
      return { dshHome: userDataPath, sessionsDirectory: userDataPath, sessionArgs: [] }
    })
    const start = vi.fn()
    await expect(service.launch(lease, request, start)).rejects.toThrow('收费来源')
    expect(start).not.toHaveBeenCalled()
  })

  it('never passes a real key to a child or charges the account for an own-key session, including after removal', async () => {
    const { service, lease, chatCredentials, useOwnKey } = fixture()
    await expect(service.availableModels(lease, own)).resolves.toEqual([])
    await useOwnKey()
    await expect(service.availableModels(lease, own)).resolves.toContain(model)
    const session = await service.launch(lease, ownRequest, async (input) => input)
    expect(session.binding).toEqual({ source: own, siteId: 'xm', userId: 7, providerId: 'customer-deepseek', group: null })
    expect(JSON.stringify(session)).not.toContain(ownKey)
    expect(JSON.stringify(session)).not.toContain(inheritedKey)
    await expect(session.resolveCredential()).resolves.toBe(ownKey)
    await service.selectSource(lease, managed)
    const resumed = await service.launch(lease, { ...ownRequest, resume: session.binding }, async (input) => input)
    await expect(resumed.resolveCredential()).resolves.toBe(ownKey)
    await service.selectSource(lease, own)
    await service.removeOwnKey(lease)
    await expect(service.inspect(lease)).resolves.toMatchObject({ source: own, ownKeyConfigured: false })
    await expect(session.resolveCredential()).rejects.toThrow()
    const start = vi.fn()
    await expect(service.launch(lease, ownRequest, start)).rejects.toThrow()
    expect(start).not.toHaveBeenCalled()
    for (const method of Object.values(chatCredentials)) expect(method).not.toHaveBeenCalled()
  })

  it('keeps sessions alive on identical saves but rejects replacements from another instance', async () => {
    const { service, lease, useOwnKey, store } = fixture()
    const other = fixture('xm', store)
    await useOwnKey()
    const session = await service.launch(lease, ownRequest, async (input) => input)
    await service.saveOwnKey(lease, ownKey)
    await expect(session.resolveCredential()).resolves.toBe(ownKey)
    await other.service.saveOwnKey(other.lease, 'sk-fakeReplacementCustomerKey')
    await expect(session.resolveCredential()).rejects.toThrow('授权已失效')
  })

  it.each(['revoke', 'login'])('drops late customer keys after %s', async (reason) => {
    const { service, lease, useOwnKey, store, changeAccount } = fixture()
    await useOwnKey()
    const session = await service.launch(lease, ownRequest, async (input) => input)
    store.readOwnKey.mockImplementationOnce(async () => {
      if (reason === 'revoke') session.revoke()
      else changeAccount(7)
      return ownKey
    })
    await expect(session.resolveCredential()).rejects.toThrow()
    await expect(session.resolveCredential()).rejects.toThrow()
    expect(store.readOwnKey).toHaveBeenCalledOnce()
  })

  it('does not silently authorize a running session to use a replacement customer key', async () => {
    const { service, lease, useOwnKey, store } = fixture()
    await useOwnKey()
    const first = await service.launch(lease, ownRequest, async (input) => input)
    await service.saveOwnKey(lease, 'sk-fakeReplacementCustomerKey')
    await expect(first.resolveCredential()).rejects.toThrow('授权已失效')
    expect(store.readOwnKey).toHaveBeenCalledWith(expect.anything(), expect.any(Function), '1')
    const second = await service.launch(lease, ownRequest, async (input) => input)
    await expect(second.resolveCredential()).resolves.toBe('sk-fakeReplacementCustomerKey')
  })

  it('lists only eligible models from the selected group and waits for a request before resolving the account key', async () => {
    const { service, lease, chatCredentials } = fixture()
    await expect(service.availableModels(lease, managed, group)).resolves.toEqual([model])
    expect(chatCredentials.prepareGroup).toHaveBeenCalledWith(group)
    const session = await service.launch(lease, request, async (input) => input)
    expect(session.binding).toEqual({ source: managed, group, siteId: 'xm', userId: 7, providerId: 'xingmang-deepseek' })
    expect(session.cwd).toBe(session.environment.DSH_HOME)
    expect(session.executable).toBe(path.join(userDataPath, 'node'))
    expect(session.args).toEqual([
      '--no-global-search-paths', path.join(userDataPath, 'bin.js'), '--profile', 'acp',
      '--patch', path.join(session.cwd, 'session.json'),
    ])
    expect(JSON.stringify(session)).not.toContain(managedKey)
    expect(JSON.stringify(session)).not.toContain(inheritedKey)
    expect(chatCredentials.resolveCredential).not.toHaveBeenCalled()
    await expect(session.resolveCredential()).resolves.toBe(managedKey)
    expect(chatCredentials.resolveCredential).toHaveBeenCalledExactlyOnceWith(group)
    chatCredentials.resolveCredential.mockRejectedValueOnce(new Error('密钥已撤销'))
    await expect(session.resolveCredential()).rejects.toThrow()
  })

  it('blocks missing or unauthorized groups and unavailable models before start or key provisioning', async () => {
    const { service, lease, chatCredentials } = fixture()
    const start = vi.fn()
    for (const name of [undefined, 'not-authorized']) {
      await expect(service.availableModels(lease, managed, name)).resolves.toEqual([])
      await expect(service.launch(lease, { ...request, group: name }, start)).rejects.toThrow()
    }
    await expect(service.launch(lease, { ...request, group: group + ' ' }, start)).rejects.toThrow('分组')
    await expect(service.launch(lease, { ...ownRequest, group }, start)).rejects.toThrow('分组')
    expect(chatCredentials.prepareGroup).not.toHaveBeenCalled()
    for (const name of ['', 'deepseek-v4-pro', 'gpt-other']) {
      await expect(service.launch(lease, { ...request, model: name }, start)).rejects.toThrow()
    }
    expect(start).not.toHaveBeenCalled()
    expect(chatCredentials.resolveCredential).not.toHaveBeenCalled()
  })

  it('keeps the original payer and group on resume while rejecting a stale selection for new sessions', async () => {
    const { service, lease, useOwnKey } = fixture()
    const resume = await service.launch(lease, request, async (input) => input.binding)
    await useOwnKey()
    const start = vi.fn()
    await expect(service.launch(lease, request, start)).rejects.toThrow()
    await expect(service.launch(lease, { ...ownRequest, resume }, start)).rejects.toThrow()
    await expect(service.launch(lease, { ...request, group: otherGroup, resume }, start)).rejects.toThrow()
    await expect(service.launch(lease, { ...request, resume: { ...resume, providerId: 'customer-deepseek' } }, start)).rejects.toThrow()
    expect(start).not.toHaveBeenCalled()
    const resumed = await service.launch(lease, { ...request, resume }, async (input) => input)
    expect(resumed.binding).toEqual(resume)
    await expect(resumed.resolveCredential()).resolves.toBe(managedKey)
  })

  it('rejects credentials for a different user, group or model on every request', async () => {
    const { service, lease, chatCredentials } = fixture()
    const session = await service.launch(lease, request, async (input) => input)
    for (const changed of [{ userId: 8 }, { group: otherGroup }, { models: [] }, { apiKey: '' }]) {
      chatCredentials.resolveCredential.mockResolvedValueOnce({ ...credential(), ...changed })
      await expect(session.resolveCredential()).rejects.toThrow()
    }
  })

  it('rejects a late key response after re-login and never consults the new session through the old broker', async () => {
    const { service, lease, chatCredentials, changeAccount } = fixture()
    const session = await service.launch(lease, request, async (input) => input)
    chatCredentials.resolveCredential.mockImplementationOnce(async () => {
      changeAccount(7)
      return credential()
    })
    await expect(session.resolveCredential()).rejects.toThrow()
    await expect(session.resolveCredential()).rejects.toThrow()
    expect(chatCredentials.resolveCredential).toHaveBeenCalledOnce()
  })

  it('drops a pending credential after revocation and rejects later requests without another lookup', async () => {
    const { service, lease, chatCredentials } = fixture()
    const session = await service.launch(lease, request, async (input) => input)
    chatCredentials.resolveCredential.mockImplementationOnce(async () => {
      session.revoke()
      return credential()
    })
    await expect(session.resolveCredential()).rejects.toThrow('授权已失效')
    await expect(session.resolveCredential()).rejects.toThrow('授权已失效')
    expect(chatCredentials.resolveCredential).toHaveBeenCalledOnce()
  })

  it('revokes the callback retained by a failed launcher', async () => {
    const { service, lease, chatCredentials } = fixture()
    const start = vi.fn(async (_input: HarnessChatLaunch) => { throw new Error('launch failed') })
    await expect(service.launch(lease, request, start)).rejects.toThrow('launch failed')
    await expect(start.mock.calls[0][0].resolveCredential()).rejects.toThrow('授权已失效')
    expect(chatCredentials.resolveCredential).not.toHaveBeenCalled()
  })

  it('rejects leases and session bindings for other owners with random user IDs', async () => {
    const { service, lease } = fixture()
    const binding = await service.launch(lease, request, async (input) => input.binding)
    const start = vi.fn()
    await fc.assert(fc.asyncProperty(fc.integer({ min: 8, max: 2 ** 31 - 1 }), async (userId) => {
      await expect(service.inspect({ ...lease, userId })).rejects.toThrow(staleAccountMessage)
      await expect(service.launch(lease, { ...request, resume: { ...binding, userId } }, start)).rejects.toThrow()
    }), { numRuns: 20 })
    expect(start).not.toHaveBeenCalled()
  })
})
