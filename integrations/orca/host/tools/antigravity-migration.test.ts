import fc from 'fast-check'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAccountWorkGate } from '../../../../electron/account-work-gate'
import { buildAntigravityConfigBlocks } from '../../../../electron/antigravity-config-file'
import { buildAntigravityGatewayEnvironment } from '../../../../electron/antigravity-gateway'
import { createAntigravityService, type AntigravityServiceDependencies } from '../../../../electron/antigravity-service'
import * as files from '../../../../electron/safe-local-data'
import type { SystemService } from '../../../../electron/system-service'
import { createPanelToolService } from './events'

const ownerKey = { key: 'fixture-current', group: 'Gemini', models: ['gemini-4-neon'] }
const oldKey = 'fixture-old'
const oldRoute = 'https://xm.solov.cc'
const nextRoute = 'https://xm-direct.solov.cc'

function profile(apiKey = ownerKey.key, baseUrl = oldRoute) {
  return buildAntigravityConfigBlocks(buildAntigravityGatewayEnvironment({ apiKey, baseUrl, models: ownerKey.models }))
}

// Exercise the real reader, planner, write queue and atomic replacement checks,
// with the complete disk boundary replaced by a single in-memory JSON document.
function fixture(initial: object, overrides: Partial<AntigravityServiceDependencies> = {}) {
  const state = {
    text: JSON.stringify(initial), writes: 0, keys: [ownerKey.key], owner: 'xm-a', cli: true, desktop: false,
    beforeWrite: () => {}, beforeReplace: () => {},
  }
  vi.spyOn(files, 'readSafeUtf8File').mockImplementation(async () => state.text)
  vi.spyOn(files, 'readSafeUtf8FileSync').mockImplementation(() => state.text)
  vi.spyOn(files, 'ensureSafeDataDirectory').mockImplementation(() => {})
  vi.spyOn(files, 'findReparseComponent').mockReturnValue(null)
  vi.spyOn(files, 'writeAtomicSafeUtf8File').mockImplementation(async (_path, content, _label, options) => {
    state.beforeReplace()
    await options?.beforeReplace?.()
    state.text = content
    state.writes++
  })
  const resolve = vi.fn(async () => ownerKey)
  const followed = vi.fn()
  const legacy = vi.fn(async () => false)
  const deps: AntigravityServiceDependencies = {
    platform: 'win32', architecture: 'x64', env: {}, userHome: 'C:\\fixture', executionMode: 'same-user',
    protectExistingConfig: true,
    enqueue: (_name, task) => task(),
    serializeSettingsWrite: (task) => { state.beforeWrite(); return task() },
    terminalEnvironment: (env) => env,
    isPlainFile: (file) => file.endsWith('agy.exe') ? state.cli : state.desktop,
    hasWindowsEnvironment: legacy,
    accountOwner: () => state.owner,
    cachedAccountKeys: async () => state.keys,
    gatewayBaseUrl: () => nextRoute,
    onFollowed: followed,
    fetch: vi.fn<typeof fetch>(),
    installCli: async () => {
      state.cli = true
      return { version: '1.0', executablePath: 'fixture', source: 'bucket' }
    },
    installDesktopWindows: async () => {
      state.desktop = true
      return { version: '1.0', executablePath: 'fixture' }
    },
    ...overrides,
  }
  const service = createAntigravityService(deps)
  service.bindFollowKey(resolve)
  return { service, state, resolve, followed, legacy }
}

describe('Orca Antigravity profiles from an earlier installation', () => {
  afterEach(() => { vi.restoreAllMocks() })

  it.each(['route-changed', 'account-changed'] as const)('never claims another account on %s', async (reason) => {
    const { service, state, resolve, followed, legacy } = fixture(profile(oldKey))
    const original = state.text
    await service.follow(reason)
    state.keys = []
    await service.follow(reason)
    expect(resolve).not.toHaveBeenCalled()
    expect(followed).not.toHaveBeenCalled()
    expect(legacy).not.toHaveBeenCalled()
    expect(state.text).toBe(original)
  })

  it.each([undefined, async () => { throw new Error('unavailable') }])('requires a readable account cache', async (cachedAccountKeys) => {
    const { service, state, resolve } = fixture(profile(), { cachedAccountKeys })
    await service.follow('route-changed')
    expect(resolve).not.toHaveBeenCalled()
    expect(state.writes).toBe(0)
  })

  it('moves only the confirmed same-site route and preserves unrelated settings', async () => {
    const { service, state, resolve, followed } = fixture({ ...profile(), local: { sidecar: 5 } })
    await service.follow('route-changed')
    expect(resolve).not.toHaveBeenCalled()
    expect(followed).toHaveBeenCalledOnce()
    expect(JSON.parse(state.text)).toEqual({ ...profile(ownerKey.key, nextRoute), local: { sidecar: 5 } })
  })

  it('keeps a different site even when a fixture reuses the same key', async () => {
    const { service, state, resolve } = fixture(profile(ownerKey.key, 'https://api.solov.cc'))
    await service.follow('route-changed')
    expect(resolve).not.toHaveBeenCalled()
    expect(state.writes).toBe(0)
  })

  it('does not replace custom gateway fields with a canonical profile', async () => {
    const { service, state } = fixture({})
    await fc.assert(fc.asyncProperty(fc.string(), async (custom) => {
      state.text = JSON.stringify({ ...profile(), gateway: { ...profile().gateway, custom } })
      await service.follow('route-changed')
      expect(state.writes).toBe(0)
    }))
  })

  it.each(['beforeWrite', 'beforeReplace'] as const)('keeps a concurrent replacement at %s', async (when) => {
    const { service, state, followed } = fixture(profile())
    const other = JSON.stringify(profile(oldKey))
    state[when] = () => { state.text = other }
    await service.follow('route-changed')
    expect(state.text).toBe(other)
    expect(state.writes).toBe(0)
    expect(followed).not.toHaveBeenCalled()
  })

  it('does not fall back to an unchecked replacement after repeated concurrent changes', async () => {
    const { service, state } = fixture(profile())
    state.beforeReplace = () => { state.text += ' ' }
    await service.follow('route-changed')
    expect(state.writes).toBe(0)
  })

  it.each(['account', 'key', 'route', 'official', 'shutdown'])('rechecks %s before committing a queued route', async (change) => {
    let route = nextRoute
    let official = false
    const { service, state, resolve } = fixture(profile(), {
      gatewayBaseUrl: () => route, accountSource: () => official ? 'official' : 'account',
    })
    state.beforeWrite = () => {
      if (change === 'account') state.owner = 'xm-b'
      if (change === 'key') state.keys = []
      if (change === 'route') route = oldRoute
      if (change === 'official') official = true
      if (change === 'shutdown') service.dispose()
    }
    await service.follow('route-changed')
    expect(resolve).not.toHaveBeenCalled()
    expect(state.writes).toBe(0)
  })

  it('allows a companion install from the panel while retaining an external gateway', async () => {
    const { service, state, resolve } = fixture({ gateway: { url: 'https://other.invalid' } })
    const before = state.text
    const panel = createPanelToolService({
      readStoredConfig: () => ({}), antigravity: service,
    } as unknown as SystemService, {
      accountWork: createAccountWorkGate({ assertReady: vi.fn(), revision: () => 1 }), userHome: 'C:\\fixture',
    }, async () => {}, () => false)
    await expect(panel.antigravity?.install('desktop', resolve)).resolves.toMatchObject({
      status: { cliInstalled: true, desktopInstalled: true, configured: false },
    })
    expect(resolve).not.toHaveBeenCalled()
    expect(state.text).toBe(before)
  })

  it('retains gateway blocks even if both binaries had been removed', async () => {
    const { service, state, resolve } = fixture(profile(oldKey))
    state.cli = false
    const before = state.text
    expect((await service.install('cli', resolve)).status.configured).toBe(false)
    expect(resolve).not.toHaveBeenCalled()
    expect(state.text).toBe(before)
  })

  it('leaves macOS gateway and shell settings alone when adding the desktop companion', async () => {
    let desktop = false
    const readMacosEnvironment = vi.fn(async () => ({}))
    const { service, state, resolve } = fixture(profile(oldKey), {
      platform: 'darwin', architecture: 'arm64', env: { HOME: '/fixture' }, userHome: '/fixture',
      readMacosEnvironment, isPlainFile: () => true, isPlainDirectory: () => desktop,
      installDesktopMac: async () => {
        desktop = true
        return { version: '1.0', path: '/fixture/Applications/Antigravity.app' }
      },
    })
    await service.follow('route-changed')
    expect((await service.install('desktop', resolve)).status).toMatchObject({
      cliInstalled: true, desktopInstalled: true, configured: false,
    })
    expect(readMacosEnvironment).not.toHaveBeenCalled()
    expect(resolve).not.toHaveBeenCalled()
    expect(state.writes).toBe(0)
  })

  it.each(['cli', 'desktop'] as const)('installs only the missing %s and leaves the previous account alone', async (target) => {
    const { service, state, resolve } = fixture(profile(oldKey))
    state.cli = target !== 'cli'
    state.desktop = target !== 'desktop'
    const result = await service.install(target, resolve)
    expect(result.status).toMatchObject({ cliInstalled: true, desktopInstalled: true, configured: false })
    expect(result.configureError).toBeUndefined()
    expect(state.writes).toBe(0)
    expect(resolve).not.toHaveBeenCalled()
  })

  it('does not claim an unconfigured companion or treat it as linked', async () => {
    const { service, state, resolve } = fixture({})
    expect((await service.install('desktop', resolve)).status.configured).toBe(false)
    expect(resolve).not.toHaveBeenCalled()
    expect(state.writes).toBe(0)
  })

  it('still configures a fresh installation and preserves a setup created while waiting to write', async () => {
    const { service, state, resolve } = fixture({})
    state.cli = false
    const other = JSON.stringify(profile(oldKey))
    state.beforeWrite = () => { state.text = other }
    const result = await service.install('cli', resolve)
    expect(result.status.configured).toBe(false)
    expect(state.text).toBe(other)
    expect(state.writes).toBe(0)
    state.beforeWrite = () => {}
    state.text = '{}'
    state.cli = false
    expect((await service.install('cli', resolve)).status.configured).toBe(true)
    expect(state.writes).toBe(1)
  })

  it.each(['beforeWrite', 'beforeReplace'] as const)('only fills an empty workbench profile if it is still empty at %s', async (when) => {
    const { service, state, resolve } = fixture({})
    const other = JSON.stringify(profile(oldKey))
    state[when] = () => { state.text = other }
    await expect(service.configure(resolve, { onlyIfEmpty: true })).rejects.toThrow()
    expect(state.text).toBe(other)
    expect(state.writes).toBe(0)
  })

  it('checks ownership again after a queued workbench configuration and keeps the standalone source untouched', async () => {
    const { service, state, resolve, legacy } = fixture({})
    state.beforeWrite = () => { state.owner = 'xm-b' }
    await expect(service.configure(resolve, { onlyIfEmpty: true })).rejects.toThrow()
    expect(state.writes).toBe(0)
    state.beforeWrite = () => {}
    expect((await service.configure(resolve, { onlyIfEmpty: true })).configured).toBe(true)
    expect(state.writes).toBe(1)
    expect(legacy).not.toHaveBeenCalled()
  })

  it('allows the explicit connection and leaves Google mode untouched', async () => {
    let official = true
    const { service, state, resolve } = fixture(profile(oldKey), { accountSource: () => official ? 'official' : 'account' })
    await service.follow('route-changed')
    expect((await service.install('desktop', resolve)).status.official).toBe(true)
    expect(resolve).not.toHaveBeenCalled()
    expect(state.writes).toBe(0)
    official = false
    expect((await service.configure(resolve)).configured).toBe(true)
    expect(resolve).toHaveBeenCalledOnce()
  })

  it('keeps the standalone service behavior when the protection is not requested', async () => {
    const { service, state, resolve } = fixture(profile(oldKey), { protectExistingConfig: undefined })
    await service.follow('route-changed')
    expect(resolve).toHaveBeenCalledOnce()
    expect(state.writes).toBe(1)
  })
})
