import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AppSettingsStore } from './app-settings'
import { createSystemScanService } from './system-scan-service'
import type { DesktopAppStatus, SystemServiceOptions } from './system-service'
import { createServiceContext } from './system-service-context'

// #1070 第 3 步把首页检测那一段搬成了 createSystemScanService。整轮检测仍由 system-service 的测试经
// createSystemService 覆盖；这里钉住搬家新接上的那几处：镜像策略钉死时不去探网络、网络位置只探一次，
// Codex 首次设置检查用的是传进来的那个桌面端探测。

const temporaryDirectories: string[] = []

afterEach(() => {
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
    fetchOfficialChatGptUsage: async () => null,
    findExecutable: async () => null,
    ...options,
  })
  context.resolveServiceNpmGlobalRoot = vi.fn(async () => null)
  context.cliTerminalAccess.sweepOnce = vi.fn(async () => undefined)
  const find = options.findExecutable
  if (find) context.findInstalledExecutable = command => find(command)
  const service = createSystemScanService(context, {
    providerEnvironment: () => ({}),
    inspectCodexDesktop,
    inspectCodexDesktopUpdate: inspectCodexDesktop,
  })
  return { store, service, inspectCodexDesktop, context }
}

function traceFetch(body: string) {
  return vi.fn(async () => new Response(body, { status: 200 }))
}

describe('system scan service', () => {
  it.each([false, true])('starts CLI probes after npm while Python, desktop and network are pending (npm rejects: %s)', async (rejectNpm) => {
    vi.useFakeTimers()
    try {
      const start = Date.now()
      const events: string[] = []
      let active = 0
      let peak = 0
      async function probe(name: string, duration: number) {
        events.push(name + '@' + (Date.now() - start))
        peak = Math.max(peak, ++active)
        await new Promise(resolve => setTimeout(resolve, duration))
        active--
      }
      const { service } = createService({
        findExecutable: async command => {
          await probe(command, command === 'python' ? 100 : 10)
          if (command === 'npm' && rejectNpm) throw new Error('npm failed')
          return null
        },
        networkLocationFetch: async () => {
          await new Promise(resolve => setTimeout(resolve, 150))
          return new Response('ip=203.0.113.8\nloc=US\n')
        },
        resolveCliInstallation: async provider => {
          await probe(provider, 20)
          return null
        },
      }, vi.fn(async () => {
        await probe('desktop', 110)
        return desktopMissing
      }))
      const scan = service.scanSystem()
      await vi.advanceTimersByTimeAsync(250)
      expect(events.filter(event => /^(codex|claude|grok)@/.test(event)).map(event => Number(event.split('@')[1]))).toEqual([20, 40, 60])
      const snapshot = await scan
      expect(snapshot.runtime.npm.installed).toBe(false)
      expect(Boolean(snapshot.runtime.npm.detectionFailed)).toBe(rejectNpm)
      expect(peak).toBe(3)
      expect(Date.parse(snapshot.checkedAt) - start).toBe(150)
    } finally {
      vi.useRealTimers()
    }
  })

  it('discards a scan crossing an installation revision before launcher maintenance', async () => {
    const { service, context } = createService({ networkLocationFetch: traceFetch('ip=203.0.113.8\nloc=US\n'), resolveCliInstallation: async () => null })
    const revision = vi.spyOn(context.installationQueue, 'revision', 'get').mockReturnValue(0)
    const scan = service.scanSystem()
    revision.mockReturnValue(1)
    await expect(scan).rejects.toThrow('安装状态已变化')
    expect(context.cliTerminalAccess.sweepOnce).not.toHaveBeenCalled()
    await expect(service.scanSystem()).resolves.toHaveProperty('clis')
    expect(context.cliTerminalAccess.sweepOnce).toHaveBeenCalledTimes(1)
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

  it('reports a tool as missing when its command is not found', async () => {
    const { service } = createService()

    await expect(service.inspectTool('git')).resolves.toEqual({
      installed: false,
      version: null,
      path: null,
      installDirectory: null,
    })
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
