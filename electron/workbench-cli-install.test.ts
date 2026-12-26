import { afterEach, describe, expect, it, vi } from 'vitest'
import { AppSettingsStore, defaultAppSettings } from './app-settings'
import type { ActiveProviderId } from './catalog'
import { createCliInstallService, type CliInstallServiceDependencies } from './cli-install-service'
import * as grok from './grok-installer'
import * as nodeRuntime from './node-runtime'
import { InstallCancelledError } from './install-cancellation'
import type { InstallationQueue } from './installation-queue'
import type { SystemServiceOptions } from './system-service'
import { createServiceContext } from './system-service-context'
import type { CliInstallDisplaySource } from './tool-installation'

type Probe = Awaited<ReturnType<CliInstallServiceDependencies['inspectCliTool']>>

const absent: Probe = {
  status: { installed: false, version: null, path: null, installDirectory: null, installTarget: '/fixture/bin' },
  installation: null,
}

const binary: grok.DownloadedGrokBinary = {
  directory: '/fixture/download', binaryPath: '/fixture/download/grok.exe', version: '0.2.112',
  sourceUrl: 'https://example.invalid/grok.exe', size: 3, sha256Hex: 'a'.repeat(64),
}

function present(installSource?: CliInstallDisplaySource): Probe {
  const commandPath = '/fixture/bin/tool'
  const installDirectory = '/fixture/bin'
  return {
    status: { installed: true, version: null, path: commandPath, installDirectory, installSource },
    installation: {
      commandPath, installDirectory, packageRoot: null, npmPrefix: null,
      source: installSource === 'npm' ? 'npm' : 'native',
    },
  }
}

afterEach(() => { vi.restoreAllMocks() })

function fixture(provider: ActiveProviderId, windowsExecutionMode: 'same-user' | 'trusted-only' = 'same-user') {
  const target = { isDestroyed: () => false, send: vi.fn() }
  const unexpected = vi.fn((): never => { throw new Error('Unexpected side effect') })
  const store = new AppSettingsStore('/fixture/settings.json', '/fixture')
  vi.spyOn(store, 'read').mockReturnValue(defaultAppSettings('/fixture'))
  vi.spyOn(store, 'write').mockImplementation(unexpected)
  vi.spyOn(store, 'update').mockImplementation(unexpected)
  const ensureUserPath = vi.fn<NonNullable<SystemServiceOptions['ensureWindowsUserPath']>>(async () => 'added')
  const context = createServiceContext(store, {
    platform: 'win32', windowsExecutionMode, ensureWindowsUserPath: ensureUserPath, removeWindowsUserPath: unexpected,
    providerRoots: { userHome: '/fixture', codexHome: '/fixture/codex' },
    runCommand: unexpected, findExecutable: unexpected, registryFetch: unexpected, downloadFetch: unexpected,
  })
  const find = vi.fn<typeof context.findInstalledExecutable>(async () => null)
  const findUsable = vi.fn<typeof context.findExecutableForService>(async () => null)
  const root = vi.fn<typeof context.resolveServiceNpmGlobalRoot>(async () => null)
  context.findInstalledExecutable = find
  context.findExecutableForService = findUsable
  context.resolveServiceNpmGlobalRoot = root
  const nodeInstall = vi.spyOn(nodeRuntime, 'installNodeRuntime').mockImplementation(unexpected)
  const region = vi.fn<CliInstallServiceDependencies['inspectNetworkRegion']>(async () => 'mainland-china')
  context.createInstallTemporaryDirectory = unexpected
  const disk = vi.spyOn(context, 'assertInstallDiskSpace').mockResolvedValue(undefined)
  const releaseRemoteCodex = vi.spyOn(context, 'releaseRemoteCodex').mockResolvedValue(undefined)
  vi.spyOn(context.cliUpdateHistory, 'record').mockImplementation(unexpected)
  const download = vi.spyOn(grok, 'downloadLatestGrokBinary').mockImplementation(unexpected)
  const place = vi.spyOn(grok, 'installDownloadedGrokBinary').mockImplementation(unexpected)
  const cleanup = vi.spyOn(grok, 'cleanupDownloadedGrokBinary').mockResolvedValue(undefined)
  const probe = vi.fn<CliInstallServiceDependencies['inspectCliTool']>(async () => absent)
  const takeBackUnreadableCodexModelCatalog = vi.fn(async () => {})
  const refresh = vi.fn(async () => { throw new Error('Fixture stopped npm setup') })
  const service = createCliInstallService(context, {
    inspectCliTool: probe, inspectNetworkRegion: region, invalidateCliUpdateCache: vi.fn(),
    withToolCertificateHint: async (message) => message, installGitRuntime: unexpected,
    refreshOutdatedManagedNodeRuntime: refresh, takeBackUnreadableCodexModelCatalog,
  })
  const check = vi.fn(async () => {})
  const install = (signal?: AbortSignal) => service.installWorkbenchCli(provider, target, check, undefined, signal)
  function expectNoOtherActions() {
    expect(unexpected).not.toHaveBeenCalled()
    expect(releaseRemoteCodex).not.toHaveBeenCalled()
    expect(takeBackUnreadableCodexModelCatalog).not.toHaveBeenCalled()
  }
  function expectNoChanges() {
    expectNoOtherActions()
    expect(disk).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
    expect(download).not.toHaveBeenCalled()
    expect(place).not.toHaveBeenCalled()
  }
  return { service, queue: context.installationQueue, check, probe, target, install, expectNoChanges, ensureUserPath,
    download, place, cleanup, refresh, region, find, root, findUsable, nodeInstall, expectNoOtherActions }
}

function hold(queue: InstallationQueue, key = 'runtime:node') {
  let release!: () => void
  const held = new Promise<void>((resolve) => { release = resolve })
  const job = queue.enqueue(key, () => held)
  return async () => { release(); await job }
}

describe('workbench CLI install only', () => {
  it('withdraws a revoked transfer from the queue without cancelling the owner ahead of it', async () => {
    const f = fixture('codex')
    const release = hold(f.queue)
    const transfer = new AbortController()
    const job = f.install(transfer.signal).catch(error => error)
    transfer.abort(new Error('登录状态已变化'))
    const queue = f.queue.snapshot()
    f.probe.mockResolvedValue(present('npm'))
    await release()
    expect(queue).toEqual({ activeKeys: ['runtime:node'], pendingKeys: [] })
    expect(await job).toBe(transfer.signal.reason)
    expect(f.check).not.toHaveBeenCalled()
    f.expectNoChanges()
  })

  it.runIf(process.platform === 'win32')('passes transfer revocation through to the missing Node installer', async () => {
    const f = fixture('codex')
    const transfer = new AbortController()
    const reason = new Error('停止安装')
    f.nodeInstall.mockImplementation(async options => {
      transfer.abort(reason)
      options.signal?.throwIfAborted()
      throw new Error('missing transfer cancellation')
    })
    await expect(f.install(transfer.signal)).rejects.toBe(reason)
    expect(f.nodeInstall).toHaveBeenCalledOnce()
    f.expectNoOtherActions()
  })

  it.each(['transfer', 'cancel'] as const)('stops an active Grok request on %s', async source => {
    const f = fixture('grok')
    const transfer = new AbortController()
    f.download.mockImplementation(async options => {
      if (source === 'transfer') transfer.abort(new Error('停止安装'))
      else f.service.cancelCliInstall('grok')
      options?.signal?.throwIfAborted()
      throw new Error('missing cancellation')
    })
    await expect(f.install(transfer.signal)).rejects.toThrow(source === 'transfer' ? '停止安装' : '安装已取消')
    expect(f.download).toHaveBeenCalledWith(expect.objectContaining({
      assertWorkbenchAllowed: expect.any(Function), assertWorkbenchCurrent: expect.any(Function),
    }))
    expect(f.place).not.toHaveBeenCalled()
    f.expectNoOtherActions()
  })

  it('uses the workbench probes when PATH resolves Grok to the bundled Orca runtime', async () => {
    const f = fixture('grok')
    f.find.mockResolvedValue('C:\\Orca\\agent-runtimes\\grok\\1.0.112\\bin\\grok.exe')
    const installed = vi.fn(async () => false)
    const stop = new Error('mock download reached')
    f.download.mockRejectedValue(stop)
    await expect(f.service.installWorkbenchCli('grok', f.target, f.check, installed)).rejects.toBe(stop)
    expect(installed).toHaveBeenCalled()
    expect(f.probe.mock.calls.every(call => call[4]?.readOnly)).toBe(true)
    expect(f.download).toHaveBeenCalledOnce()
    f.expectNoOtherActions()
  })

  it.each(['same-user', 'trusted-only'] as const)('awaits the verified Windows Grok PATH before success in %s mode', async mode => {
    const f = fixture('grok', mode)
    const order: string[] = []
    const transfer = new AbortController()
    f.download.mockResolvedValue(binary)
    f.place.mockImplementation(async (_download, options) => {
      const candidate = {
        version: binary.version, executablePath: '/fixture/bin/grok.exe', agentPath: '/fixture/bin/agent.exe', installDirectory: '/fixture/bin',
      }
      const result = present()
      result.status.version = binary.version
      result.installation!.commandPath = candidate.executablePath
      f.probe.mockImplementation(async () => { order.push('verified'); return result })
      f.check.mockImplementation(async () => { order.push('allowed') })
      await options?.verifyInstalled?.(candidate, vi.fn())
      return candidate
    })
    f.ensureUserPath.mockImplementation(async (_dir, current, signal) => {
      current?.()
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(f.target.send).not.toHaveBeenCalledWith('cli:install-progress', expect.objectContaining({ state: 'success' }))
      expect(signal?.aborted).toBe(false)
      order.push('path')
      return 'added'
    })
    await f.install(transfer.signal)
    expect(order).toEqual(['verified', 'allowed', 'path'])
    const requestSignal = f.download.mock.calls[0][0]?.signal
    expect(f.place).toHaveBeenCalledWith(binary, expect.objectContaining({
      signal: requestSignal, assertWorkbenchAllowed: expect.any(Function), assertWorkbenchCurrent: expect.any(Function),
    }))
    expect(f.ensureUserPath).toHaveBeenCalledWith('/fixture/bin', expect.any(Function), requestSignal, expect.any(String))
    expect(f.target.send).toHaveBeenCalledWith('cli:install-progress', expect.objectContaining({ state: 'success' }))
    f.expectNoOtherActions()
  })

  it('reports the Grok commit before temporary files are cleaned up and ignores later revocation', async () => {
    const f = fixture('grok')
    const transfer = new AbortController()
    const committed = vi.fn()
    f.download.mockResolvedValue(binary)
    f.place.mockImplementation(async (_download, options) => {
      const candidate = {
        version: binary.version, executablePath: '/fixture/bin/tool', agentPath: '/fixture/bin/agent', installDirectory: '/fixture/bin',
      }
      const result = present()
      result.status.version = binary.version
      f.probe.mockResolvedValue(result)
      await options?.verifyInstalled?.(candidate, vi.fn())
      options?.onCommitted?.()
      transfer.abort(new Error('已切换账号'))
      return candidate
    })
    await f.service.installWorkbenchCli('grok', f.target, f.check, undefined, transfer.signal, committed)
    expect(committed).toHaveBeenCalledOnce()
    expect(f.cleanup).toHaveBeenCalledWith(binary)
    f.expectNoOtherActions()
  })

  it.each([
    ['claude', 'npm'], ['claude', 'native'], ['codex', 'path'], ['codex', 'npm'], ['grok', undefined],
  ] as const)('leaves an existing %s (%s) alone even without a version', async (provider, source) => {
    const f = fixture(provider)
    f.probe.mockResolvedValue(present(source))
    await expect(f.install()).resolves.toBeUndefined()
    expect(f.probe.mock.calls.map(([id]) => id)).toEqual([provider])
    expect(f.probe.mock.calls[0][4]).toEqual({ readOnly: true })
    expect(f.root).not.toHaveBeenCalled()
    f.expectNoChanges()
  })

  it.each([
    ['a failed detection', { ...absent, status: { ...absent.status, detectionFailed: true } }],
    ['a probe error', { ...absent, status: { ...absent.status, detectionError: 'timeout' } }],
    ['an unrecognized installation', { ...present('path'), status: { ...present('path').status, unrecognizedInstall: true } }],
    ['a conflicting source', { ...absent, status: { ...absent.status, installSource: 'path' } }],
    ['a conflicting executable', { ...absent, status: { ...absent.status, path: '/fixture/bin/tool' } }],
    ['a conflicting directory', { ...absent, status: { ...absent.status, installDirectory: '/fixture/bin' } }],
    ['a conflicting version', { ...absent, status: { ...absent.status, version: '1.2.3' } }],
    ['a conflicting installation', { ...absent, installation: present('npm').installation }],
  ] satisfies [string, Probe][])('refuses to install after %s', async (_reason, result) => {
    const f = fixture('codex')
    f.probe.mockResolvedValue(result)
    await expect(f.install()).rejects.toThrow()
    expect(f.probe).toHaveBeenCalled()
    f.expectNoChanges()
  })

  it('does not interpret a thrown probe as absence or forward its raw details', async () => {
    const f = fixture('grok')
    f.probe.mockRejectedValue(new Error('/fixture/private'))
    const job = f.install()
    await expect(job).rejects.toThrow()
    await expect(job).rejects.not.toThrow('/fixture/private')
    expect(f.probe).toHaveBeenCalled()
    f.expectNoChanges()
  })

  it('shares a double click and uses the installation found when the queue actually starts', async () => {
    const f = fixture('claude')
    const release = hold(f.queue)
    const first = f.install()
    expect(f.install()).toBe(first)
    expect(f.queue.snapshot().pendingKeys).toEqual(['cli:install:claude'])
    expect(f.probe).not.toHaveBeenCalled()
    f.probe.mockResolvedValue(present('native'))
    await release()
    await expect(first).resolves.toBeUndefined()
    expect(f.probe).toHaveBeenCalledTimes(1)
    f.expectNoChanges()
  })

  it('refuses a different authorization callback instead of sharing its result', async () => {
    const f = fixture('codex')
    const other = vi.fn()
    f.probe.mockResolvedValue(present('npm'))
    const first = f.install()
    const next = f.service.installWorkbenchCli('codex', f.target, other)
    await expect(next).rejects.toThrow()
    await expect(first).resolves.toBeUndefined()
    expect(other).not.toHaveBeenCalled()
    f.expectNoChanges()
  })

  it.each([true, false])('keeps classic installs separate in either order (classic first: %s)', async (classicFirst) => {
    const f = fixture('codex')
    const release = hold(f.queue)
    const classic = () => f.service.installCli('codex', f.target)
    const first = classicFirst ? classic() : f.install()
    await expect(classicFirst ? f.install() : classic()).rejects.toThrow()
    expect(f.service.cancelCliInstall('codex').cancelled).toBe(true)
    await expect(first).rejects.toBeInstanceOf(InstallCancelledError)
    await release()
    expect(f.probe).not.toHaveBeenCalled()
    f.expectNoChanges()
  })

  it('keeps request identity even during synchronous queue notification', async () => {
    const f = fixture('codex')
    f.probe.mockResolvedValue(present('npm'))
    const classic: Promise<void>[] = []
    const duplicate: Promise<void>[] = []
    const detach = f.queue.onChange(({ activeKeys }) => {
      if (!activeKeys.includes('cli:install:codex')) return
      classic.push(f.service.installCli('codex', f.target))
      duplicate.push(f.install())
    })
    const first = f.install()
    detach()
    const [other, repeated] = await Promise.allSettled([classic[0], duplicate[0]])
    expect(other.status).toBe('rejected')
    expect(repeated.status).toBe('fulfilled')
    expect(duplicate[0]).toBe(first)
    await expect(first).resolves.toBeUndefined()
    f.expectNoChanges()
  })

  it.each([true, false])('never adopts a foreign queue entry for the same key (pending: %s)', async (pending) => {
    const f = fixture('codex')
    const release = pending ? hold(f.queue) : undefined
    const foreign = hold(f.queue, 'cli:install:codex')
    const attempt = f.install()
    await release?.()
    await foreign()
    await expect(attempt).rejects.toThrow()
    expect(f.check).not.toHaveBeenCalled()
    expect(f.probe).not.toHaveBeenCalled()
    expect(f.service.cancelCliInstall('codex').cancelled).toBe(false)
    f.expectNoChanges()
  })

  it('checks authorization after waiting and stops before detection on an account switch', async () => {
    const f = fixture('codex')
    const release = hold(f.queue)
    const first = f.install()
    expect(f.check).not.toHaveBeenCalled()
    f.check.mockRejectedValue(new Error('account changed'))
    await release()
    await expect(first).rejects.toThrow()
    expect(f.check).toHaveBeenCalled()
    expect(f.probe).not.toHaveBeenCalled()
    f.expectNoChanges()
  })

  it('rechecks authorization when the current account changes during detection', async () => {
    const f = fixture('codex')
    f.probe.mockImplementationOnce(async () => {
      f.check.mockRejectedValue(new Error('account changed'))
      return absent
    })
    await expect(f.install()).rejects.toThrow()
    expect(f.probe).toHaveBeenCalled()
    f.expectNoChanges()
  })

  it('removes a cancelled entry before authorization and allows a fresh request', async () => {
    const f = fixture('codex')
    const release = hold(f.queue)
    const first = f.install()
    expect(f.service.cancelCliInstall('codex').cancelled).toBe(true)
    await expect(first).rejects.toBeInstanceOf(InstallCancelledError)
    expect(f.queue.snapshot().pendingKeys).toEqual([])
    expect(f.check).not.toHaveBeenCalled()
    expect(f.probe).not.toHaveBeenCalled()
    await release()
    f.probe.mockResolvedValue(present('native'))
    await expect(f.install()).resolves.toBeUndefined()
    expect(f.probe).toHaveBeenCalledTimes(1)
    f.expectNoChanges()
  })

  it('leaves remote control and the model catalog alone when installing missing Codex fails', async () => {
    const f = fixture('codex')
    f.findUsable.mockRejectedValue(new Error('Fixture stopped npm setup'))
    await expect(f.install()).rejects.toThrow()
    expect(f.refresh).not.toHaveBeenCalled()
    expect(f.findUsable).toHaveBeenCalled()
    f.expectNoOtherActions()
  })

  it.runIf(process.platform === 'win32')('does not replace an existing Node installation to repair missing npm', async () => {
    const f = fixture('claude')
    f.find.mockImplementation(async (id) => id === 'node' ? 'C:\\fixture\\node.exe' : null)
    await expect(f.install()).rejects.toThrow(/Node\.js/)
    expect(f.nodeInstall).not.toHaveBeenCalled()
    f.expectNoOtherActions()
  })

  it.runIf(process.platform === 'win32')('checks the account again after checking the network for missing Node', async () => {
    const f = fixture('codex')
    f.region.mockImplementation(async () => {
      f.check.mockRejectedValue(new Error('expired'))
      return 'mainland-china'
    })
    await expect(f.install()).rejects.toThrow()
    expect(f.region).toHaveBeenCalledOnce()
    expect(f.nodeInstall).not.toHaveBeenCalled()
    f.expectNoOtherActions()
  })

  it.runIf(process.platform === 'win32')('passes cancellation and refuses to replace Node if npm appears while waiting', async () => {
    const f = fixture('claude')
    let refused = false
    f.nodeInstall.mockImplementation(async (options) => {
      f.check.mockImplementationOnce(async () => {
        f.findUsable.mockResolvedValue('C:\\fixture\\npm.cmd')
      })
      try { await options.assertWorkbenchAllowed?.() } catch { refused = true }
      throw new Error('Fixture stopped before Node installation')
    })
    await expect(f.install()).rejects.toThrow()
    expect(f.nodeInstall).toHaveBeenCalledOnce()
    expect(f.nodeInstall.mock.calls[0][0].signal).toBeInstanceOf(AbortSignal)
    expect(refused).toBe(true)
    f.expectNoOtherActions()
  })

  it.runIf(process.platform === 'win32')('rejects a stale window during the last Node presence check', async () => {
    const f = fixture('codex')
    let refused = false
    f.nodeInstall.mockImplementation(async (options) => {
      f.find.mockImplementation(async (id) => {
        if (id === 'node') f.target.isDestroyed = () => true
        return null
      })
      try { await options.assertWorkbenchAllowed?.() } catch { refused = true }
      throw new Error('Fixture stopped before Node installation')
    })
    await expect(f.install()).rejects.toThrow()
    expect(f.nodeInstall).toHaveBeenCalledOnce()
    expect(refused).toBe(true)
    f.expectNoOtherActions()
  })

  it('reports a locally managed CLI without invoking it or changing the terminal configuration', async () => {
    const f = fixture('codex')
    f.probe.mockResolvedValueOnce(present('npm'))
    await expect(f.service.workbenchCliInstalled('codex')).resolves.toBe(true)
    expect(f.probe.mock.calls[0][4]).toEqual({ readOnly: true })
    await expect(f.service.workbenchCliInstalled('codex')).resolves.toBe(false)
    f.probe.mockRejectedValueOnce(new Error('hidden path'))
    await expect(f.service.workbenchCliInstalled('codex')).rejects.toThrow('检测未完成')
    f.expectNoChanges()
  })

  it('keeps a previously unseen Orca command detected as soon as the queue starts', async () => {
    const f = fixture('codex')
    const release = hold(f.queue)
    const installed = vi.fn(async () => false)
    const result = f.service.installWorkbenchCli('codex', f.target, f.check, installed)
    expect(installed).not.toHaveBeenCalled()
    installed.mockResolvedValue(true)
    await release()
    await expect(result).resolves.toBeUndefined()
    expect(installed).toHaveBeenCalledOnce()
    f.expectNoChanges()
  })

  it.each(['available', 'inconclusive'])('aborts before committing a Grok download if a custom command becomes %s', async outcome => {
    const f = fixture('grok')
    const installed = vi.fn(async () => false)
    f.download.mockImplementation(async () => {
      if (outcome === 'available') installed.mockResolvedValue(true)
      else installed.mockRejectedValue(new Error('private-path'))
      return binary
    })
    await expect(f.service.installWorkbenchCli('grok', f.target, f.check, installed)).rejects.toThrow('重新检测')
    expect(f.place).not.toHaveBeenCalled()
    expect(f.cleanup).toHaveBeenCalledWith(binary)
    f.expectNoOtherActions()
  })

  it('checks for a competing installation after authorization resolves at the write boundary', async () => {
    const f = fixture('grok')
    f.download.mockImplementation(async () => {
      f.check.mockImplementationOnce(async () => { f.probe.mockResolvedValue(present()) })
      return binary
    })
    await expect(f.install()).rejects.toThrow()
    expect(f.download).toHaveBeenCalledOnce()
    expect(f.place).not.toHaveBeenCalled()
    expect(f.cleanup).toHaveBeenCalledWith(binary)
    f.expectNoOtherActions()
  })

  it('does not start a download after the window lease expires during detection', async () => {
    const f = fixture('grok')
    f.probe.mockImplementationOnce(async () => {
      f.target.isDestroyed = () => true
      return absent
    })
    await expect(f.install()).rejects.toThrow()
    expect(f.download).not.toHaveBeenCalled()
    f.expectNoOtherActions()
  })

  it.each(['authorization revoked', 'another installation appeared'] as const)(
    'stops before placing a Windows Grok download when %s', async (change) => {
      const f = fixture('grok')
      f.download.mockImplementation(async () => {
        if (change === 'authorization revoked') f.check.mockRejectedValue(new Error('account changed'))
        else f.probe.mockResolvedValue(present())
        return binary
      })
      await expect(f.install()).rejects.toThrow()
      expect(f.download).toHaveBeenCalledTimes(1)
      expect(f.place).not.toHaveBeenCalled()
      expect(f.cleanup).toHaveBeenCalledWith(binary)
      f.expectNoOtherActions()
    },
  )

  it('installs and verifies missing Windows Grok exactly once for two clicks', async () => {
    const f = fixture('grok')
    f.download.mockResolvedValue(binary)
    const candidate = {
      version: binary.version, executablePath: '/fixture/bin/tool', agentPath: '/fixture/bin/agent', installDirectory: '/fixture/bin',
    }
    f.place.mockImplementation(async (_download, options) => {
      const result = present()
      result.status.version = binary.version
      f.probe.mockResolvedValue(result)
      await options?.verifyInstalled?.(candidate, vi.fn())
      return candidate
    })
    const first = f.install()
    expect(f.install()).toBe(first)
    await expect(first).resolves.toBeUndefined()
    expect(f.download).toHaveBeenCalledTimes(1)
    expect(f.place).toHaveBeenCalledTimes(1)
    expect(f.probe.mock.calls.some(([, , , path]) => path === candidate.executablePath)).toBe(true)
    expect(f.cleanup).toHaveBeenCalledWith(binary)
    f.expectNoOtherActions()
  })
})
