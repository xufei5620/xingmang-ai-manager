import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { fixture } from '../../panel/connect/fixtures.test-support'
import { cliProbe } from '../../panel/cli/model'
import { platformCapabilitiesFor } from '../../../../electron/platform-capabilities'
import { createLocalInventory, matchDevelopmentHome } from './local-inventory'

const home = path.resolve('machine')
const dataDir = path.join(home, 'AppData', 'Local', 'Xingmang-Orca-Dev', 'profile', 'xingmang-services', 'xm')
const workbenchHome = path.join(dataDir, 'tool-home')
const paths = { home, dataDir, workbenchHome, processHome: workbenchHome }

function inventory() {
  const programs = vi.fn(async () => ({ codex: { version: '0.179.0' }, antigravity: {} }))
  const login = vi.fn(async () => 'official' as const)
  const emptyGateway = vi.fn(async () => true)
  return { local: createLocalInventory({ home, workbenchHome, programs, login, emptyGateway }), programs, login, emptyGateway }
}

describe('machine evidence in the isolated development workbench', () => {
  it('only accepts this user’s matching workbench and isolated HOME', () => {
    expect(matchDevelopmentHome(paths)).toBe(true)
    expect(matchDevelopmentHome({ ...paths, dataDir: home })).toBe(false)
    expect(matchDevelopmentHome({ ...paths, home: path.dirname(home) })).toBe(false)
    expect(matchDevelopmentHome({ ...paths, workbenchHome: home })).toBe(false)
    expect(matchDevelopmentHome({ ...paths, processHome: home })).toBe(false)
    expect(matchDevelopmentHome({ ...paths, home: '.' })).toBe(false)
  })

  it('reuses the local CLI without mutating the cache, adopting the real profile, or authorizing an uninstall', async () => {
    const { local, programs, login } = inventory()
    const { system, config, settings, owned } = fixture()
    const scan = await local.system(system)
    expect(scan.clis.codex).toMatchObject({
      installed: true, version: '0.179.0', uninstall: { available: false }, path: null, installDirectory: null,
      localCli: { found: true, login: 'official' },
    })
    expect(system.clis.codex.installed).toBe(false)
    expect(system.clis.codex).not.toHaveProperty('localCli')
    expect(scan.clis.gemini).toBe(system.clis.gemini)
    expect(programs).toHaveBeenCalledWith(home)
    expect(login).toHaveBeenCalledWith(home, 'codex')
    expect(login).not.toHaveBeenCalledWith(home, 'gemini')
    const row = () => cliProbe('codex', platformCapabilitiesFor('win32', 'x64'), 'solov', scan, config, settings)
    expect(row()).toMatchObject({ installed: true, canInstall: false, canConnect: true })
    owned('codex')
    expect(row()).toMatchObject({ configured: true, canInstall: false, canConnect: false })
    config.providers.codex.codexAuthMode = 'chatgpt'
    expect(row()).toMatchObject({ preserveConfig: true, canConnect: false })
  })

  it('preserves an existing isolated installation, ignores stale snapshots, and does not cache an uninstalled program', async () => {
    const { local, programs } = inventory()
    const { system } = fixture()
    expect(await local.system({ ...system, cachedAt: 'before' })).not.toHaveProperty('clis.codex.localCli')
    expect(programs).not.toHaveBeenCalled()
    const current = { ...system.clis.codex, installed: true, version: '0.180.0' }
    system.clis.codex = current
    expect((await local.system(system)).clis.codex.version).toBe('0.180.0')
    system.clis.codex = { ...current, installed: false, version: null }
    programs.mockRejectedValueOnce(new Error('scan unavailable'))
    expect((await local.system(system)).clis.codex.installed).toBe(false)
    expect((await local.system(system)).clis.codex.installed).toBe(true)
  })

  it('does not use login records as proof a program exists, and keeps uncertain probe errors intact', async () => {
    const { local, login } = inventory()
    const { system } = fixture()
    system.clis.codex.detectionFailed = true
    const scan = await local.system(system)
    expect(scan.clis.codex.detectionFailed).toBe(true)
    expect(scan.clis.claude.installed).toBe(false)
    login.mockRejectedValue(new Error('unavailable'))
    expect((await local.system(fixture().system)).clis.codex.localCli?.login).toBe('unknown')
  })

  it('keeps the gateway write target inside the workbench and blocks custom, unknown and official modes', async () => {
    const { local, emptyGateway } = inventory()
    const status = { supported: true, cliInstalled: false, desktopInstalled: false, configured: false }
    expect(await local.antigravity(status)).toMatchObject({ cliInstalled: true, localCli: { canConfigure: true } })
    expect(emptyGateway).toHaveBeenCalledWith(workbenchHome)
    emptyGateway.mockResolvedValueOnce(false).mockRejectedValueOnce(new Error('invalid'))
    for (const candidate of [status, status, { ...status, official: true as const }, { ...status, configured: true }]) {
      expect((await local.antigravity(candidate)).localCli?.canConfigure).toBe(false)
    }
    expect(await local.antigravity({ ...status, supported: false })).not.toHaveProperty('localCli')
  })
})
