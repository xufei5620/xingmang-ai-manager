import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createAccountWorkGate, staleAccountMessage } from './account-work-gate'
import { assertHarnessDiskSpace, ensureHarnessInstallation, inspectHarnessInstallation, resolveHarnessNodeBinary, resolveHarnessNpmCli } from './harness-install'
import { createHarnessRuntimeService } from './harness-runtime-service'
import { InstallationQueue, resolveInstallationQueueClaims } from './installation-queue'
import { managedNodeRuntimeBinDirectory } from './managed-cli-paths'
import type { NodeRuntimeInstallResult } from './node-runtime'
import type { NetworkRegion, RendererMessageTarget } from './system-service'

vi.mock('./harness-install', () => ({
  assertHarnessDiskSpace: vi.fn(),
  ensureHarnessInstallation: vi.fn(),
  inspectHarnessInstallation: vi.fn(),
  resolveHarnessNodeBinary: vi.fn(),
  resolveHarnessNpmCli: vi.fn(),
}))

const userDataPath = path.resolve('fixture', 'user-data')
const installed = { version: '0.3.0-rc.4', entrypoint: path.join(userDataPath, 'harness', 'lib', 'bin.js') }
const target: RendererMessageTarget = { isDestroyed: () => false, send: vi.fn() }
const upgraded: NodeRuntimeInstallResult = {
  installed: true, action: 'installed', method: 'msi', source: 'official', architecture: 'x64',
  version: 'v24.22.3', pathRefreshRequired: false, systemRestartRequired: false,
}

beforeEach(() => {
  vi.mocked(assertHarnessDiskSpace).mockReset().mockResolvedValue()
  vi.mocked(resolveHarnessNodeBinary).mockReset().mockImplementation(async (candidate) => candidate)
  vi.mocked(resolveHarnessNpmCli).mockReset().mockResolvedValue('/fixture/npm/bin/npm-cli.js')
  vi.mocked(inspectHarnessInstallation).mockReset().mockResolvedValue(null)
  vi.mocked(ensureHarnessInstallation).mockReset().mockResolvedValue(installed)
})

afterEach(() => {
  vi.unstubAllEnvs()
})

function fixture(platform: NodeJS.Platform = 'win32') {
  let revision = 0
  const gate = createAccountWorkGate({ assertReady: () => undefined, revision: () => revision })
  const queue = new InstallationQueue({ claimsOf: resolveInstallationQueueClaims })
  const node = platform === 'win32' ? 'C:\\Program Files\\nodejs\\node.exe' : '/usr/local/bin/node'
  const findInstalledExecutable = vi.fn(async (command: string): Promise<string | null> => command === 'node' ? node : '/usr/local/bin/npm')
  const executeVersion = vi.fn(async (_executable: string): Promise<string | null> => 'v24.22.3')
  const installNodeInQueue = vi.fn(async () => upgraded)
  const inspectNetworkRegion = vi.fn(async (): Promise<NetworkRegion> => 'unknown')
  const resolveSubprocessProxyEnvironment = vi.fn(async () => ({}))
  const probeLoopbackProxy = vi.fn(async () => true)
  const download = vi.fn()
  const log = vi.fn()
  const service = createHarnessRuntimeService({
    runtimeLog: { log },
    resolveSubprocessProxyEnvironment, serviceOptions: { probeLoopbackProxy },
    platform, windowsExecutionMode: 'same-user', installationQueue: queue, findInstalledExecutable, executeVersion,
    executeCommand: vi.fn(), registryMetadataFetch: vi.fn(),
    withDownloadAcceleration: (_note, operation) => {
      download()
      return operation()
    },
  }, { userDataPath, installNodeInQueue, inspectNetworkRegion })
  return {
    service, gate, queue, node, findInstalledExecutable, executeVersion, installNodeInQueue, inspectNetworkRegion, download, log,
    resolveSubprocessProxyEnvironment, probeLoopbackProxy,
    changeAccount: () => { revision++ },
  }
}

describe('Harness runtime service', () => {
  it('reports only versions and readiness and skips downloads when both components are verified', async () => {
    const { service, gate, node, installNodeInQueue, download, inspectNetworkRegion } = fixture()
    vi.mocked(inspectHarnessInstallation).mockResolvedValue(installed)
    vi.mocked(resolveHarnessNpmCli).mockRejectedValue(new Error('missing npm'))
    const ready = { installedVersion: installed.version, nodeVersion: 'v24.22.3', ready: true }
    await expect(service.inspect()).resolves.toEqual(ready)
    await expect(service.install(gate.queue(), target)).resolves.toEqual(ready)
    await expect(service.launch(gate.queue(), async (runtime) => runtime)).resolves.toEqual({ ...installed, nodeExecutable: node })
    expect(installNodeInQueue).not.toHaveBeenCalled()
    expect(resolveHarnessNpmCli).not.toHaveBeenCalled()
    expect(inspectNetworkRegion).not.toHaveBeenCalled()
    expect(assertHarnessDiskSpace).not.toHaveBeenCalled()
    expect(download).not.toHaveBeenCalled()
    expect(ensureHarnessInstallation).not.toHaveBeenCalled()
  })

  it.each(['darwin', 'linux'] as const)('uses managed Node on %s when the system version is too old', async (platform) => {
    vi.stubEnv('HOME', '/fixture/home')
    vi.stubEnv('XDG_DATA_HOME', '/fixture/data')
    const managed = path.posix.join(managedNodeRuntimeBinDirectory(process.env, platform), 'node')
    const { service, gate, findInstalledExecutable, executeVersion, installNodeInQueue } = fixture(platform)
    executeVersion.mockImplementation(async (file) => file === managed ? 'v24.22.3' : 'v24.22.2')
    await expect(service.inspect()).resolves.toEqual({ installedVersion: null, nodeVersion: 'v24.22.3', ready: false })
    const work = gate.queue()
    await expect(service.install(work, target)).resolves.toEqual({
      installedVersion: installed.version, nodeVersion: 'v24.22.3', ready: true,
    })
    expect(installNodeInQueue).not.toHaveBeenCalled()
    expect(findInstalledExecutable).not.toHaveBeenCalledWith('npm')
    expect(ensureHarnessInstallation).toHaveBeenCalledWith(expect.objectContaining({
      nodeExecutable: managed, npmExecutable: undefined, signal: work.signal,
    }))
    vi.mocked(inspectHarnessInstallation).mockResolvedValue(installed)
    await expect(service.launch(gate.queue(), async (runtime) => runtime.nodeExecutable)).resolves.toBe(managed)
  })

  it('checks the actual Windows executable again after upgrading an incompatible Node', async () => {
    const { service, gate, node, findInstalledExecutable, executeVersion, installNodeInQueue } = fixture()
    findInstalledExecutable.mockResolvedValueOnce('C:\\OldNode\\node.exe')
    executeVersion.mockResolvedValueOnce('v25.9.0').mockResolvedValue('v26.13.1')
    await expect(service.install(gate.queue(), target)).resolves.toEqual({
      installedVersion: installed.version, nodeVersion: 'v26.13.1', ready: true,
    })
    expect(installNodeInQueue).toHaveBeenCalledExactlyOnceWith(target)
    expect(ensureHarnessInstallation).toHaveBeenCalledWith(expect.objectContaining({ nodeExecutable: node }))
  })

  it('stops if Windows still resolves an old Node even when the installer reports a compatible version', async () => {
    const { service, gate, executeVersion, installNodeInQueue } = fixture()
    executeVersion.mockResolvedValue('v24.22.2')
    await expect(service.install(gate.queue(), target)).rejects.toThrow('需要 Node.js')
    expect(installNodeInQueue).toHaveBeenCalledTimes(1)
    expect(executeVersion).toHaveBeenCalledTimes(2)
    expect(ensureHarnessInstallation).not.toHaveBeenCalled()
  })

  it('stops before downloading Harness when the Node installer requires a Windows restart', async () => {
    const { service, gate, executeVersion, installNodeInQueue } = fixture()
    executeVersion.mockResolvedValueOnce('v24.22.2')
    installNodeInQueue.mockResolvedValue({ ...upgraded, systemRestartRequired: true })
    await expect(service.install(gate.queue(), target)).rejects.toThrow('重启电脑')
    expect(ensureHarnessInstallation).not.toHaveBeenCalled()
  })

  it('never executes an unverified Node or starts a session just because Harness is installed', async () => {
    const { service, gate, executeVersion } = fixture()
    vi.mocked(inspectHarnessInstallation).mockResolvedValue(installed)
    vi.mocked(resolveHarnessNodeBinary).mockRejectedValue(new Error('untrusted'))
    const start = vi.fn()
    await expect(service.inspect()).resolves.toEqual({ installedVersion: installed.version, nodeVersion: null, ready: false })
    await expect(service.launch(gate.queue(), start)).rejects.toThrow('请先安装或修复')
    expect(executeVersion).not.toHaveBeenCalled()
    expect(start).not.toHaveBeenCalled()
  })
})

describe('npm for a fresh Harness install', () => {
  it.each([false, true])('checks free space before any download, including a Node upgrade (%s)', async (upgrade) => {
    const { service, gate, executeVersion, installNodeInQueue, download, log } = fixture()
    if (upgrade) executeVersion.mockResolvedValueOnce('v22.0.0')
    vi.mocked(assertHarnessDiskSpace).mockRejectedValueOnce(new Error('磁盘空间不足'))
    await expect(service.install(gate.queue(), target)).rejects.toThrow('磁盘空间不足')
    expect(installNodeInQueue).not.toHaveBeenCalled()
    expect(download).not.toHaveBeenCalled()
    expect(ensureHarnessInstallation).not.toHaveBeenCalled()
    expect(log).toHaveBeenCalledWith('warn', 'install', 'harness.install.failed', expect.stringContaining('DeepSeek'),
      expect.objectContaining({ reason: 'disk-space', elapsedMs: expect.any(Number) }))
  })

  it('checks the install volume again after installing Node and stops on an account change', async () => {
    const { service, gate, executeVersion, installNodeInQueue, changeAccount, download } = fixture()
    executeVersion.mockResolvedValueOnce('v22.0.0')
    vi.mocked(assertHarnessDiskSpace).mockResolvedValueOnce().mockImplementationOnce(async () => changeAccount())
    await expect(service.install(gate.queue(), target)).rejects.toThrow(staleAccountMessage)
    expect(installNodeInQueue).toHaveBeenCalledTimes(1)
    expect(assertHarnessDiskSpace).toHaveBeenCalledTimes(2)
    expect(download).not.toHaveBeenCalled()
  })

  it('logs one timed sequence for a shared install and never logs raw failures or paths', async () => {
    const { service, gate, log } = fixture()
    vi.mocked(ensureHarnessInstallation).mockImplementationOnce(async ({ onStep }) => {
      onStep?.('download', { source: 'npm 官方源' })
      onStep?.('retry', { stage: 'read-lock', attempt: 2, code: 'EBUSY' })
      onStep?.('verify')
      onStep?.('replace')
      return installed
    })
    await Promise.all([service.install(gate.queue(), target), service.install(gate.queue(), target)])
    expect(log.mock.calls.map(([, , event]) => event)).toEqual(
      ['start', 'download', 'retry', 'verify', 'replace', 'ready'].map((step) => 'harness.install.' + step),
    )
    expect(log.mock.calls[1][4]).toMatchObject({ source: 'npm 官方源' })
    expect(log.mock.calls[1][3]).toContain('npm 官方源')
    expect(log.mock.calls[2][4]).toMatchObject({ stage: 'read-lock', attempt: 2, code: 'EBUSY' })
    const failure = Object.assign(new Error('EBUSY ' + installed.entrypoint), { code: 'EBUSY' })
    vi.mocked(ensureHarnessInstallation).mockRejectedValueOnce(failure)
    await expect(service.install(gate.queue(), target)).rejects.toBe(failure)
    expect(log.mock.calls.at(-1)?.[4]).toMatchObject({ reason: 'file-busy' })
    for (const [, source, , message, detail] of log.mock.calls) {
      expect(source).toBe('install')
      expect(message).toContain('DeepSeek')
      expect(detail.elapsedMs).toBeGreaterThanOrEqual(0)
    }
    expect(JSON.stringify(log.mock.calls)).not.toContain('user-data')
  })

  it('does not interrupt a retry or hide the installation failure when logging is unavailable', async () => {
    const { service, gate, log } = fixture()
    log.mockImplementation(() => { throw new Error('log unavailable') })
    const failure = new Error('installation failed')
    vi.mocked(ensureHarnessInstallation).mockImplementationOnce(async ({ onStep }) => {
      onStep?.('retry', { stage: 'rollback', attempt: 2, code: 'EBUSY' })
      throw failure
    })
    await expect(service.install(gate.queue(), target)).rejects.toBe(failure)
    expect(ensureHarnessInstallation).toHaveBeenCalledOnce()
  })

  it('checks the registry policy inside the download route and passes it to the installer', async () => {
    const { service, gate, download, inspectNetworkRegion } = fixture()
    inspectNetworkRegion.mockResolvedValue('mainland-china')
    await expect(service.install(gate.queue(), target)).resolves.toMatchObject({ ready: true })
    expect(download).toHaveBeenCalledBefore(inspectNetworkRegion)
    expect(ensureHarnessInstallation).toHaveBeenCalledWith(expect.objectContaining({ networkRegion: 'mainland-china' }))
  })

  it('passes the CLI proxy resolver and local port probe to the Harness installer without running them eagerly', async () => {
    const { service, gate, resolveSubprocessProxyEnvironment, probeLoopbackProxy } = fixture()
    await expect(service.install(gate.queue(), target)).resolves.toMatchObject({ ready: true })
    expect(ensureHarnessInstallation).toHaveBeenCalledWith(expect.objectContaining({
      resolveSubprocessProxyEnvironment, probeLoopbackProxy,
    }))
    expect(resolveSubprocessProxyEnvironment).not.toHaveBeenCalled()
    expect(probeLoopbackProxy).not.toHaveBeenCalled()
  })

  it('passes the download progress on to whoever asked for the install', async () => {
    const { service, gate } = fixture()
    vi.mocked(ensureHarnessInstallation).mockImplementation(async ({ onProgress }) => {
      onProgress?.({ phase: 'downloading', percent: 37 })
      return installed
    })
    const send = vi.fn()
    await service.install(gate.queue(), { isDestroyed: () => false, send })
    expect(send).toHaveBeenCalledWith('harness:install-progress', { phase: 'downloading', percent: 37 })
    send.mockClear()
    await service.install(gate.queue(), { isDestroyed: () => true, send })
    expect(send).not.toHaveBeenCalled()
  })

  it('does not start the package download after an account change during region detection', async () => {
    const { service, gate, changeAccount, inspectNetworkRegion } = fixture()
    inspectNetworkRegion.mockImplementation(async () => {
      changeAccount()
      return 'unknown'
    })
    await expect(service.install(gate.queue(), target)).rejects.toThrow(staleAccountMessage)
    expect(ensureHarnessInstallation).not.toHaveBeenCalled()
  })

  it('repairs a missing Windows npm once and validates the repaired pair before downloading', async () => {
    const { service, gate, node, installNodeInQueue, findInstalledExecutable } = fixture()
    vi.mocked(resolveHarnessNpmCli).mockRejectedValueOnce(new Error('not found'))
    await expect(service.install(gate.queue(), target)).resolves.toMatchObject({ ready: true })
    expect(installNodeInQueue).toHaveBeenCalledExactlyOnceWith(target, 'repair-npm')
    expect(resolveHarnessNpmCli).toHaveBeenCalledTimes(2)
    expect(findInstalledExecutable).not.toHaveBeenCalledWith('npm')
    expect(ensureHarnessInstallation).toHaveBeenCalledWith(expect.objectContaining({ nodeExecutable: node }))
  })

  it('stops with repair instructions when npm is still missing after a Windows repair', async () => {
    const { service, gate, installNodeInQueue, download } = fixture()
    vi.mocked(resolveHarnessNpmCli).mockRejectedValue(new Error('not found'))
    await expect(service.install(gate.queue(), target)).rejects.toThrow(/npm.*重新安装 Node\.js/)
    expect(installNodeInQueue).toHaveBeenCalledTimes(1)
    expect(download).not.toHaveBeenCalled()
    expect(ensureHarnessInstallation).not.toHaveBeenCalled()
  })

  it('never starts a second Windows installer if a Node upgrade left npm missing', async () => {
    const { service, gate, executeVersion, installNodeInQueue } = fixture()
    executeVersion.mockResolvedValueOnce('v24.22.1')
    vi.mocked(resolveHarnessNpmCli).mockRejectedValue(new Error('not found'))
    await expect(service.install(gate.queue(), target)).rejects.toThrow('npm')
    expect(installNodeInQueue).toHaveBeenCalledExactlyOnceWith(target)
    expect(ensureHarnessInstallation).not.toHaveBeenCalled()
  })

  it.each(['darwin', 'linux'] as const)('falls back to a complete managed pair on %s before reinstalling Node', async (platform) => {
    vi.stubEnv('HOME', '/fixture/home')
    vi.stubEnv('XDG_DATA_HOME', '/fixture/data')
    const managed = path.posix.join(managedNodeRuntimeBinDirectory(process.env, platform), 'node')
    const { service, gate, installNodeInQueue, findInstalledExecutable } = fixture(platform)
    vi.mocked(resolveHarnessNpmCli).mockImplementation(async (node) => {
      if (node !== managed) throw new Error('untrusted system npm')
      return '/fixture/managed/npm/bin/npm-cli.js'
    })
    await expect(service.install(gate.queue(), target)).resolves.toMatchObject({ ready: true })
    expect(installNodeInQueue).not.toHaveBeenCalled()
    expect(findInstalledExecutable).not.toHaveBeenCalledWith('npm')
    expect(ensureHarnessInstallation).toHaveBeenCalledWith(expect.objectContaining({ nodeExecutable: managed, npmExecutable: undefined }))
  })

  it('accepts the verified npm entry behind a distribution symlink next to the system Node', async () => {
    vi.stubEnv('HOME', '/fixture/home')
    vi.stubEnv('XDG_DATA_HOME', '/fixture/data')
    const { service, gate, node, installNodeInQueue } = fixture('linux')
    const cli = '/usr/share/nodejs/npm/bin/npm-cli.js'
    vi.mocked(resolveHarnessNpmCli).mockImplementation(async (_node, options) => {
      if (options.npmExecutable !== '/usr/local/bin/npm') throw new Error('not bundled')
      return cli
    })
    await expect(service.install(gate.queue(), target)).resolves.toMatchObject({ ready: true })
    expect(installNodeInQueue).not.toHaveBeenCalled()
    expect(ensureHarnessInstallation).toHaveBeenCalledWith(expect.objectContaining({ nodeExecutable: node, npmExecutable: cli }))
  })

  it('does not repair Node after the account changed during npm verification', async () => {
    const { service, gate, changeAccount, installNodeInQueue } = fixture()
    vi.mocked(resolveHarnessNpmCli).mockImplementation(async () => {
      changeAccount()
      throw new Error('not found')
    })
    await expect(service.install(gate.queue(), target)).rejects.toThrow(staleAccountMessage)
    expect(installNodeInQueue).not.toHaveBeenCalled()
    expect(ensureHarnessInstallation).not.toHaveBeenCalled()
  })
})

describe('Harness installation and launch queue', () => {
  it('waits for a Node install, shares one Harness install, then launches from the verified result', async () => {
    const { service, gate, queue, findInstalledExecutable } = fixture()
    let release!: () => void
    const ahead = queue.enqueue('runtime:node', () => new Promise<void>((resolve) => { release = resolve }))
    vi.mocked(ensureHarnessInstallation).mockImplementation(async () => {
      vi.mocked(inspectHarnessInstallation).mockResolvedValue(installed)
      return installed
    })
    const waitNotice = { waiting: vi.fn(), started: vi.fn() }
    const first = service.install(gate.queue(), target, waitNotice)
    const second = service.install(gate.queue(), target)
    const launch = service.launch(gate.queue(), async (runtime) => runtime.entrypoint)
    expect(queue.snapshot().pendingKeys).toEqual(['runtime:harness', expect.stringMatching(/^cli:launch:harness:/)])
    expect(waitNotice.waiting).toHaveBeenCalledTimes(1)
    expect(waitNotice.started).not.toHaveBeenCalled()
    expect(findInstalledExecutable).not.toHaveBeenCalled()
    release()
    await ahead
    await expect(Promise.all([first, second, launch])).resolves.toEqual([
      expect.objectContaining({ ready: true }), expect.objectContaining({ ready: true }), installed.entrypoint,
    ])
    expect(ensureHarnessInstallation).toHaveBeenCalledTimes(1)
    expect(waitNotice.started).toHaveBeenCalledTimes(1)
    expect(queue.busy).toBe(false)
  })

  it('serializes two launches without merging their session callbacks', async () => {
    const { service, gate, queue } = fixture()
    vi.mocked(inspectHarnessInstallation).mockResolvedValue(installed)
    const first = service.launch(gate.queue(), async () => 'first')
    const second = service.launch(gate.queue(), async () => 'second')
    expect(queue.snapshot().activeKeys).toHaveLength(1)
    expect(queue.snapshot().pendingKeys).toHaveLength(1)
    await expect(Promise.all([first, second])).resolves.toEqual(['first', 'second'])
  })

  it('checks the second caller independently when it shares a running install', async () => {
    const { service, gate } = fixture()
    const first = service.install(gate.queue(), target)
    const second = service.install(gate.queue(), target)
    // 先来的已经进了 run，跟着等的那份仍然会收到排队取消信号。
    gate.abortQueued()
    await expect(first).resolves.toMatchObject({ ready: true })
    await expect(second).rejects.toThrow(staleAccountMessage)
    expect(ensureHarnessInstallation).toHaveBeenCalledTimes(1)
  })

  it('drops queued installs and launches immediately when an account switch starts', async () => {
    const { service, gate, queue, findInstalledExecutable } = fixture()
    let release!: () => void
    const ahead = queue.enqueue('runtime:node', () => new Promise<void>((resolve) => { release = resolve }))
    const start = vi.fn()
    const install = service.install(gate.queue(), target)
    const launch = service.launch(gate.queue(), start)
    gate.abortQueued()
    expect(queue.snapshot().pendingKeys).toEqual([])
    await expect(install).rejects.toThrow(staleAccountMessage)
    await expect(launch).rejects.toThrow(staleAccountMessage)
    release()
    await ahead
    expect(findInstalledExecutable).not.toHaveBeenCalled()
    expect(start).not.toHaveBeenCalled()
  })

  it('rechecks the account at dequeue even if its abort signal has not fired', async () => {
    const { service, gate, queue, changeAccount, findInstalledExecutable } = fixture()
    const ahead = queue.enqueue('runtime:node', async () => undefined)
    const install = service.install(gate.queue(), target)
    changeAccount()
    await ahead
    await expect(install).rejects.toThrow(staleAccountMessage)
    expect(findInstalledExecutable).not.toHaveBeenCalled()
  })

  it('stops between a Node upgrade and the package download when the account changes', async () => {
    const { service, gate, changeAccount, executeVersion, installNodeInQueue } = fixture()
    executeVersion.mockResolvedValueOnce('v24.22.2')
    installNodeInQueue.mockImplementation(async () => {
      changeAccount()
      return upgraded
    })
    await expect(service.install(gate.queue(), target)).rejects.toThrow(staleAccountMessage)
    expect(ensureHarnessInstallation).not.toHaveBeenCalled()
  })
})
