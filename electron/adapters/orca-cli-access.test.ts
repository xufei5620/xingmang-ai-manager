import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { resolveWorkbenchCliCredential } from '../account-cli-provisioner'
import { createAccountWorkGate } from '../account-work-gate'
import { createToolRouteRoutingSnapshot, requireRelaySite, type RelayEndpointId } from '../relay-sites'
import { providerConfigPaths } from '../config-files-context'
import { createOrcaCliAccess, type OrcaCliAccessHost } from './orca-cli-access'
import type { OrcaAdapterLease } from './orca'

vi.mock('../account-cli-provisioner', () => ({ resolveWorkbenchCliCredential: vi.fn() }))

const directories: string[] = []
afterEach(() => {
  vi.useRealTimers()
  vi.resetAllMocks()
  for (const dir of directories.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

function fixture(active: 'xm' | 'api' = 'xm') {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'xm-host-cli-')))
  directories.push(root)
  const roots = { userHome: root, codexHome: path.join(root, 'codex') }
  const managerDataDirectory = path.join(root, 'manager')
  const lease: OrcaAdapterLease = { siteId: active, userId: 543, sessionRevision: 9 }
  const state = {
    site: active === 'xm' ? 'solov' : 'solov-api',
    revision: 9, id: lease.userId, signedIn: true, ready: true, oldUrl: '',
    selection: 'direct' as RelayEndpointId | undefined,
  }
  const gate = createAccountWorkGate({
    assertReady() { if (!state.ready) throw new Error('switching') },
    revision: () => state.revision,
  })
  const account = {
    getSessionState: () => ({ authenticated: state.signedIn, account: { userId: state.id } }),
    getSessionRevision: () => state.revision,
    getActiveSiteId: () => state.site,
  } as OrcaCliAccessHost['automaticProvisioning']
  const prompt = vi.fn(async () => ({ response: 1 }))
  const credential = vi.mocked(resolveWorkbenchCliCredential).mockResolvedValue({ apiKey: 'sk-mock-test', model: 'gpt-5' })
  const queue = vi.fn()
  const host: OrcaCliAccessHost = {
    managerDataDirectory, currentLease: () => lease, providerRoots: () => roots,
    env: () => ({ CODEX_HOME: roots.codexHome }),
    showMessageBox: prompt, accountWork: gate, automaticProvisioning: account,
    managedCliKeys: { getSiteId: () => state.site, read: async () => [], save: async () => {}, remove: async () => {} },
    toolRouting: { selection: () => state.selection },
    service: {
      getConfig: () => ({ providers: { codex: {
        actualBaseUrl: state.oldUrl, matchesRelay: !!state.oldUrl, model: 'model-from-config',
      } } }),
      relayModelBeforeOfficial: () => 'model-from-history',
      fetchAvailableModels: vi.fn(),
      async serializeToolConfigWrite(operation) { queue(); return operation() },
    },
  }
  const app = createOrcaCliAccess(host)
  return { app, root, roots, host, state, prompt, credential, queue, lease }
}

describe('workbench host external CLI boundary', () => {
  it.each(['xm', 'api'] as const)('is scoped to %s and uses the official write queue for both operations', async site => {
    const x = fixture(site)
    expect(await Promise.all([x.app.connect('codex'), x.app.connect('codex')])).toEqual([
      { status: 'connected' }, { status: 'connected' },
    ])
    expect(x.prompt).toHaveBeenCalledTimes(1)
    expect(x.credential).toHaveBeenCalledTimes(1)
    expect(x.credential).toHaveBeenCalledWith(x.host.automaticProvisioning, x.host.service, 'codex',
      'model-from-history', x.host.managedCliKeys, { siteId: x.state.site, userId: x.lease.userId, revision: 9 })
    const [config, auth] = providerConfigPaths('codex', x.roots)
    expect(fs.readFileSync(config, 'utf8')).toContain(requireRelaySite(x.state.site, 'direct').providerBaseUrls.codex)
    expect(fs.readFileSync(auth, 'utf8')).toContain('sk-mock-test')
    expect(JSON.stringify(x.prompt.mock.calls)).not.toContain('sk-mock-test')
    expect(x.queue).toHaveBeenCalledOnce()
    const realm = site === 'xm' ? 'xm-account' : 'api-account'
    const data = path.join(x.host.managerDataDirectory, 'workbench-cli')
    expect(fs.readdirSync(path.join(data, 'backups', realm, 'user-543'))).toEqual(['codex'])
    expect(fs.readdirSync(path.join(data, 'undo'))[0]).toMatch(new RegExp('^' + realm + '-user-543-codex[.]'))
    x.state.selection = undefined
    expect(await createOrcaCliAccess(x.host).restore('codex')).toEqual({ status: 'restored' })
    expect(x.queue).toHaveBeenCalledTimes(2)
    expect(x.credential).toHaveBeenCalledTimes(1)
    expect(fs.existsSync(config)).toBe(false)
    expect(fs.existsSync(auth)).toBe(false)
  })

  it.each(['', 'other-site'])('resumes automatically once the API route is known (%s)', async origin => {
    const x = fixture('api')
    let settled = false
    if (origin) x.state.oldUrl = requireRelaySite('solov', 'direct').providerBaseUrls.codex
    x.host.toolRouting = createToolRouteRoutingSnapshot(
      { 'solov-api': 'auto' },
      () => ({ 'solov-api': { line: 'primary', settled } }),
      () => 'direct',
    )
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
    const result = x.app.connect('codex')
    expect(vi.getTimerCount()).toBe(1)
    await vi.advanceTimersByTimeAsync(9_800)
    expect(x.prompt).not.toHaveBeenCalled()
    expect(x.credential).not.toHaveBeenCalled()
    expect(x.queue).not.toHaveBeenCalled()
    expect(fs.readdirSync(x.root)).toEqual([])

    settled = true
    await vi.advanceTimersByTimeAsync(200)
    vi.useRealTimers()
    expect(await result).toEqual({ status: 'connected' })
    expect(x.prompt).toHaveBeenCalledOnce()
    expect(x.credential).toHaveBeenCalledOnce()
    expect(fs.readFileSync(providerConfigPaths('codex', x.roots)[0], 'utf8'))
      .toContain(requireRelaySite('solov-api', 'primary').providerBaseUrls.codex)
  })

  it.each(['timeout', 'account', 'edited'])('stops safely before consent on an API route wait: %s', async reason => {
    const x = fixture('api')
    x.state.selection = undefined
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
    const result = x.app.connect('codex')
    expect(vi.getTimerCount()).toBe(1)
    if (reason === 'account') x.state.revision++
    if (reason === 'edited') {
      fs.mkdirSync(x.roots.codexHome)
      fs.writeFileSync(providerConfigPaths('codex', x.roots)[0], '# user edit')
      x.state.selection = 'primary'
    }
    await vi.advanceTimersByTimeAsync(reason === 'timeout' ? 10_000 : 200)
    expect(vi.getTimerCount()).toBe(0)
    const outcome = await result
    if (reason === 'timeout') {
      expect(outcome).toEqual({ status: 'blocked', message: '线路还没检查完，请检查网络后再试' })
    } else expect(outcome.status).toBe('blocked')
    expect(x.prompt).not.toHaveBeenCalled()
    expect(x.credential).not.toHaveBeenCalled()
    expect(x.queue).not.toHaveBeenCalled()
    if (reason === 'edited') expect(fs.readFileSync(providerConfigPaths('codex', x.roots)[0], 'utf8')).toBe('# user edit')
    else expect(fs.readdirSync(x.root)).toEqual([])
  })

  it('can retain a current, same-site route while automatic routing starts', async () => {
    const x = fixture('api')
    x.state.selection = undefined
    x.state.oldUrl = requireRelaySite(x.state.site, 'primary').providerBaseUrls.codex
    expect(await x.app.connect('codex')).toEqual({ status: 'connected' })
    expect(x.credential.mock.calls[0][3]).toBe('model-from-config')
    expect(fs.readFileSync(providerConfigPaths('codex', x.roots)[0], 'utf8')).toContain(x.state.oldUrl)
  })

  it.each(['user', 'site', 'switch', 'logged out', 'revision', 'store', 'queue', 'cross-site', 'no route', 'cancel'])(
    'does not issue a key or create files on %s', async fault => {
      const x = fixture()
      if (fault === 'user') x.state.id++
      if (fault === 'site') x.state.site = 'solov-api'
      if (fault === 'switch') x.state.ready = false
      if (fault === 'logged out') x.state.signedIn = false
      if (fault === 'revision') x.state.revision++
      if (fault === 'store') x.host.managedCliKeys.getSiteId = () => 'solov-api'
      if (fault === 'queue') delete x.host.service.serializeToolConfigWrite
      if (fault === 'no route' || fault === 'cross-site') x.state.selection = undefined
      if (fault === 'cross-site') x.state.oldUrl = requireRelaySite('solov-api', 'primary').providerBaseUrls.codex
      if (fault === 'cancel') x.prompt.mockResolvedValue({ response: 0 })
      expect(await x.app.connect('codex')).toMatchObject({ status: fault === 'cancel' ? 'cancelled' : 'blocked' })
      expect(x.credential).not.toHaveBeenCalled()
      expect(fs.readdirSync(x.root)).toEqual([])
    },
  )

  it.each(['route', 'switch', 'revision', 'key site'])('rechecks %s inside the shared write queue', async fault => {
    const x = fixture()
    x.host.service.serializeToolConfigWrite = async operation => {
      if (fault === 'route') x.state.selection = 'primary'
      if (fault === 'switch') x.state.ready = false
      if (fault === 'revision') x.state.revision++
      if (fault === 'key site') x.host.managedCliKeys.getSiteId = () => 'solov-api'
      return operation()
    }
    expect(await x.app.connect('codex')).toMatchObject({ status: 'blocked' })
    expect(x.credential).toHaveBeenCalledOnce()
    expect(fs.readdirSync(x.root)).toEqual([])
  })
})
