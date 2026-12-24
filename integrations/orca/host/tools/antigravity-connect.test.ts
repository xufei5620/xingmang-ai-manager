import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAccountWorkGate } from '../../../../electron/account-work-gate'
import * as config from '../../../../electron/antigravity-config-file'
import type { AntigravityKeyResolver, AntigravityStatus } from '../../../../electron/antigravity-service'
import type { SystemService, SystemSnapshot } from '../../../../electron/system-service'
import { createPanelToolService } from './events'

function fixture(isolated = true) {
  let revision = 1
  let closed = false
  const accountWork = createAccountWorkGate({ assertReady: vi.fn(), revision: () => revision })
  const userHome = '/fixture/tool-home'
  const read = vi.spyOn(config, 'readAntigravityConfigBlocks').mockResolvedValue({})
  const profile: AntigravityStatus = { supported: true, cliInstalled: false, desktopInstalled: true, configured: false }
  const local = { found: true as const, login: 'unknown' as const, canConfigure: true }
  const resolve = vi.fn(async () => ({ key: 'test-only', models: ['sample'], group: 'gemini' }))
  const inspect = vi.fn(async () => ({ ...profile }))
  const configure = vi.fn(async (guarded: AntigravityKeyResolver) => {
    await guarded()
    profile.configured = true
    local.canConfigure = false
    return { ...profile }
  })
  const switchSource = vi.fn()
  const install = vi.fn()
  const scanSystem = vi.fn(async () => ({} as SystemSnapshot))
  const source = {
    scanSystem, readStoredConfig: () => ({}), antigravity: { inspect, configure, switchSource, install },
  } as unknown as SystemService
  const inventory = {
    system: vi.fn(async (system: SystemSnapshot) => ({ ...system, cachedAt: '2026-12-21T00:00:00Z' })),
    antigravity: vi.fn(async (status: AntigravityStatus) => ({ ...status, cliInstalled: true, localCli: { ...local } })),
  }
  const service = createPanelToolService(source, {
    userHome, accountWork, localInventory: isolated ? inventory : undefined,
  }, async () => { throw new Error('unexpected installer gate') }, () => closed)
  const panel = service.antigravity!
  return {
    accountWork, panel, resolve, configure, read, scanSystem, service, inventory, profile, local, install, switchSource,
    connect: () => panel.switchSource('account', resolve), close: () => { closed = true }, change: () => { revision++ },
  }
}

describe('Orca local Antigravity connection', () => {
  afterEach(() => { vi.restoreAllMocks() })

  it('merges both inventory views and verifies the configured CLI without installing or switching accounts', async () => {
    const f = fixture()
    expect(await f.service.scanSystem(true)).toMatchObject({ cachedAt: '2026-12-21T00:00:00Z' })
    expect(f.scanSystem).toHaveBeenCalledExactlyOnceWith(true)
    expect(await f.panel.inspect()).toMatchObject({ cliInstalled: true, localCli: { canConfigure: true } })
    expect(f.configure).not.toHaveBeenCalled()
    const result = await f.connect()
    expect(result.status).toMatchObject({ cliInstalled: true, configured: true })
    expect(f.configure).toHaveBeenCalledExactlyOnceWith(expect.any(Function), { onlyIfEmpty: true })
    expect(f.resolve).toHaveBeenCalledOnce()
    expect(f.install).not.toHaveBeenCalled()
    expect(f.switchSource).not.toHaveBeenCalled()
    expect(JSON.stringify(result)).not.toContain('test-only')
  })

  it('keeps native snapshots without local discovery and denies any direct account switch', async () => {
    const f = fixture(false)
    expect(await f.service.scanSystem()).toEqual({})
    expect(await f.panel.inspect()).toEqual(f.profile)
    await expect(f.connect()).rejects.toThrow()
    await expect(f.panel.switchSource('official', f.resolve)).rejects.toThrow()
    expect(f.read).not.toHaveBeenCalled()
    expect(f.configure).not.toHaveBeenCalled()
    expect(f.switchSource).not.toHaveBeenCalled()
  })

  it('never exposes the original switch even with local discovery enabled', async () => {
    const f = fixture()
    await expect(f.panel.switchSource('official', f.resolve)).rejects.toThrow()
    expect(f.switchSource).not.toHaveBeenCalled()
    expect(f.configure).not.toHaveBeenCalled()
    expect(f.resolve).not.toHaveBeenCalled()
  })

  it('refuses an unverified success when the local CLI rescan cannot see the new configuration', async () => {
    const f = fixture()
    f.configure.mockImplementationOnce(async (guarded) => {
      await guarded()
      return { ...f.profile, configured: true }
    })
    await expect(f.connect()).rejects.toThrow('重新检测')
    expect(f.configure).toHaveBeenCalledOnce()
  })

  it.each(['official', 'unavailable', 'configured', 'custom', 'other-account'] as const)('preserves %s before issuing a key', async (reason) => {
    const f = fixture()
    if (reason === 'official') f.profile.official = true
    if (reason === 'unavailable') f.local.canConfigure = false
    if (reason === 'configured') f.profile.configured = true
    if (reason === 'custom') f.read.mockResolvedValue({ models: {} })
    if (reason === 'other-account') f.read.mockResolvedValue({
      gateway: { enabled: true, url: 'https://xm.solov.cc', wireProtocol: 'genai', apiKey: 'someone-else' },
      models: { list: [{ modelId: 'test' }] },
    })
    await expect(f.connect()).rejects.toThrow()
    expect(f.resolve).not.toHaveBeenCalled()
    expect(f.profile.configured).toBe(reason === 'configured')
    expect(f.switchSource).not.toHaveBeenCalled()
  })

  it.each(['close', 'change', 'inventory', 'settings'] as const)('rejects %s during key resolution', async (reason) => {
    const f = fixture()
    f.resolve.mockImplementationOnce(async () => {
      if (reason === 'close') f.close()
      if (reason === 'change') f.change()
      if (reason === 'inventory') f.local.canConfigure = false
      if (reason === 'settings') f.read.mockResolvedValue({ gateway: { enabled: false } })
      return { key: 'test-only', group: 'gemini', models: ['sample'] }
    })
    await expect(f.connect()).rejects.toThrow()
    expect(f.resolve).toHaveBeenCalledOnce()
    expect(f.profile.configured).toBe(false)
  })

  it('refuses reentry and tracks the entire operation as account work', async () => {
    const f = fixture()
    const first = f.connect()
    const idle = vi.fn()
    const drained = f.accountWork.whenIdle().then(idle)
    await expect(f.connect()).rejects.toThrow()
    expect(idle).not.toHaveBeenCalled()
    await Promise.all([first, drained])
    expect(idle).toHaveBeenCalledOnce()
    expect(f.resolve).toHaveBeenCalledOnce()
  })
})
