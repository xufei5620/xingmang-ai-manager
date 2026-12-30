import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AppSettingsStore } from './app-settings'
import { createSystemScanService, detectNetworkLocation } from './system-scan-service'
import type { DesktopAppStatus, SystemServiceOptions } from './system-service'
import { createServiceContext } from './system-service-context'

// #1070 第 3 步把首页检测那一段搬成了 createSystemScanService。整轮检测仍由 system-service 的测试经
// createSystemService 覆盖；这里钉住搬家新接上的那几处：镜像策略钉死时不去探网络、网络位置只探一次，
// Codex 首次设置检查用的是传进来的那个桌面端探测。

const temporaryDirectories: string[] = []

afterEach(() => {
  vi.unstubAllEnvs()
  for (const directory of temporaryDirectories.splice(0)) fs.rmSync(directory, { recursive: true, force: true })
})

const desktopMissing: DesktopAppStatus = {
  installed: false,
  version: null,
  path: null,
  installDirectory: null,
  appVersion: null,
  mirrorVersion: null,
  mirrorUpdateAvailable: null,
  mirrorError: null,
  running: false,
}

function createService(options: SystemServiceOptions = {}, inspectCodexDesktop = vi.fn(async () => desktopMissing)) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-system-scan-service-'))
  temporaryDirectories.push(root)
  const store = new AppSettingsStore(path.join(root, 'settings.json'), root)
  const context = createServiceContext(store, {
    platform: 'linux',
    managerDataDirectory: root,
    providerRoots: { userHome: path.join(root, 'home'), codexHome: path.join(root, 'codex') },
    findExecutable: async () => null,
    ...options,
  })
  const service = createSystemScanService(context, {
    providerEnvironment: () => ({}),
    inspectCodexDesktop,
    inspectCodexDesktopUpdate: async () => desktopMissing,
  })
  return { store, service, inspectCodexDesktop }
}

function traceFetch(body: string) {
  return vi.fn(async () => new Response(body, { status: 200 }))
}

describe('system scan service', () => {
  it('binds an uninstall confirmation to one package location and version without publishing a path as an id', async () => {
    let prefix = '/opt/a'
    let packageVersion = '2.1.0'
    const { service } = createService({
      resolveCliInstallation: async () => {
        const packageRoot = prefix + '/lib/node_modules/@openai/codex'
        return { source: 'npm', packageRoot, installDirectory: packageRoot, npmPrefix: prefix, packageVersion, commandPath: prefix + '/bin/codex' }
      },
    })
    async function target() { return (await service.inspectCliTool('codex')).status.uninstall }
    const first = await target()
    expect(first?.targetId).toMatch(/^[0-9a-f]{64}$/)
    expect(first?.external).toBe(true)
    expect((await target())?.targetId).toBe(first?.targetId)
    prefix = '/opt/b'
    expect((await target())?.targetId).not.toBe(first?.targetId)
    prefix = '/opt/a'
    packageVersion = '2.1.1'
    expect((await target())?.targetId).not.toBe(first?.targetId)
  })

  it.runIf(process.platform === 'win32')('uses the bundled npm prefix for both Windows package probes and the install target', async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-npm-root-')))
    temporaryDirectories.push(root)
    const node = path.join(root, 'Program Files', 'nodejs')
    const npm = path.join(node, 'npm.cmd')
    const appData = path.join(root, 'AppData', 'Roaming')
    const bundled = path.join(node, 'node_modules', 'npm')
    fs.mkdirSync(bundled, { recursive: true })
    fs.writeFileSync(path.join(bundled, 'npmrc'), 'prefix=${APPDATA}\\npm\r\n')
    vi.stubEnv('APPDATA', appData)
    vi.stubEnv('HOME', root)
    vi.stubEnv('npm_config_userconfig', undefined)
    vi.stubEnv('npm_config_prefix', undefined)
    vi.stubEnv('npm_config_globalconfig', undefined)
    vi.stubEnv('PREFIX', undefined)
    const resolveCliInstallation = vi.fn(async () => null)
    const { service } = createService({
      platform: 'win32',
      windowsExecutionMode: 'same-user',
      findExecutable: async (command) => command === 'npm' ? npm : null,
      resolveCliInstallation,
    })

    const globalRoot = path.join(appData, 'npm', 'node_modules')
    const status = await service.inspectCliUpdate('codex')
    expect(status.installTarget).toBe(path.join(globalRoot, '@openai', 'codex'))
    expect(resolveCliInstallation).toHaveBeenCalledWith('codex', expect.objectContaining({ npmGlobalRoot: globalRoot }))

    // A user prefix is passed to the installer only when its shims are reachable.
    const custom = path.join(root, 'custom')
    fs.writeFileSync(path.join(root, '.npmrc'), 'prefix=${HOME}\\custom\n')
    expect((await service.inspectCliUpdate('codex')).installTarget).toBe(status.installTarget)
    vi.stubEnv('PATH', custom)
    expect((await service.inspectCliUpdate('codex')).installTarget)
      .toBe(path.join(custom, 'node_modules', '@openai', 'codex'))
  })

  it('takes the region from a pinned mirror policy without probing the network', async () => {
    const networkLocationFetch = traceFetch('ip=203.0.113.8\nloc=US\n')
    const { store, service } = createService({ networkLocationFetch })
    await store.update({ version: 2, mirrorPolicy: 'mirror-first' })

    await expect(service.inspectNetworkRegion()).resolves.toBe('mainland-china')
    expect(networkLocationFetch).not.toHaveBeenCalled()
  })

  it('probes the network location once and reuses it for the next region question', async () => {
    const networkLocationFetch = traceFetch('ip=203.0.113.8\nloc=CN\n')
    const { service } = createService({ networkLocationFetch })

    await expect(service.inspectNetworkRegion()).resolves.toBe('mainland-china')
    await expect(service.inspectNetworkRegion()).resolves.toBe('mainland-china')
    expect(networkLocationFetch).toHaveBeenCalledTimes(1)
  })

  it('reads a full JSON location reply when the primary and text probes fail', async () => {
    const body = JSON.stringify({
      ip: '203.0.113.8', country_code: 'US', country_name: 'United States', region: 'California',
      city: 'San Francisco', timezone: 'America/Los_Angeles', utc_offset: '-0800', currency: 'USD',
      languages: 'en-US,es-US', country_calling_code: '+1', continent_code: 'NA', network: '203.0.113.0/24',
    })
    expect(Buffer.byteLength(body)).toBeGreaterThan(256)
    const probe = vi.fn<typeof fetch>(async (url) => String(url).includes('ipapi.co')
      ? new Response(body)
      : new Response('', { status: 503 }))

    await expect(detectNetworkLocation(probe)).resolves.toMatchObject({
      publicIp: '203.0.113.8', countryCode: 'US', region: 'outside-mainland-china', error: null,
    })
    expect(probe).toHaveBeenCalledTimes(3)
  })

  it('skips an oversized JSON location reply and uses the next provider', async () => {
    const probe = vi.fn<typeof fetch>(async (url) => {
      if (String(url).includes('ipapi.co')) {
        return new Response(JSON.stringify({ ip: '203.0.113.8', country_code: 'US', extra: 'x'.repeat(8 * 1024) }))
      }
      if (String(url).includes('ipinfo.io')) return new Response(JSON.stringify({ ip: '192.0.2.1', country: 'CN' }))
      return new Response('', { status: 503 })
    })

    await expect(detectNetworkLocation(probe)).resolves.toMatchObject({
      publicIp: '192.0.2.1', countryCode: 'CN', region: 'mainland-china', error: null,
    })
    expect(probe).toHaveBeenCalledTimes(4)
  })

  it('reports a tool as missing when its command is not found', async () => {
    const { service } = createService()

    await expect(service.inspectTool('git')).resolves.toEqual({
      installed: false,
      version: null,
      path: null,
      installDirectory: null,
    })
  })

  it('uses local installation probes for the skills list even without a cached system scan', async () => {
    const network = vi.fn<typeof fetch>()
    const resolveCliInstallation = vi.fn(async () => null)
    const { service, inspectCodexDesktop } = createService({
      networkLocationFetch: network, registryFetch: network, resolveCliInstallation,
    }, vi.fn(async () => ({ ...desktopMissing, installed: true })))
    await expect(service.inspectExtensionTools()).resolves.toEqual({ commandLine: [], codexDesktop: true })
    expect(inspectCodexDesktop).toHaveBeenCalledExactlyOnceWith({ localOnly: true })
    for (const provider of ['claude', 'codex', 'grok']) {
      expect(resolveCliInstallation).toHaveBeenCalledWith(provider, expect.objectContaining({ readOnly: true }))
    }
    expect(resolveCliInstallation).toHaveBeenCalledTimes(3)
    expect(network).not.toHaveBeenCalled()
  })

  it('checks the Codex setup with the desktop probe it was given', async () => {
    const desktop: DesktopAppStatus = { ...desktopMissing, installed: true, version: '26.1.0', path: '/Applications/Codex.app' }
    const inspectCodexDesktop = vi.fn(async () => desktop)
    const { service } = createService({}, inspectCodexDesktop)

    const status = await service.inspectCodexSetupStatus()

    expect(inspectCodexDesktop).toHaveBeenCalledTimes(1)
    expect(status.desktop).toMatchObject({ installed: true, version: '26.1.0' })
    expect(status.runtime.node.installed).toBe(false)
    expect(status.cli.installed).toBe(false)
  })
})
