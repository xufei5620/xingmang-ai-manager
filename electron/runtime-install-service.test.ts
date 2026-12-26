import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AppSettingsStore } from './app-settings'
import { linuxNodeRuntimeVersion } from './linux-node-runtime'
import { darwinNodeRuntimeVersion } from './macos-node-runtime'
import { managedNodeRuntimeBinDirectory } from './managed-cli-paths'
import { installGitRuntimeWith, type GitRuntimeInstallProgress, type GitRuntimeInstallResult } from './git-runtime-install'
import { installationQueueWaitingMessage } from './installation-queue-copy'
import type { NodeRuntimeInstallResult } from './node-runtime'
import {
  createRuntimeInstallService,
  managedNodeRuntimePinnedVersion,
  shouldRefreshManagedNodeRuntime,
  type RuntimeInstallServiceDependencies,
} from './runtime-install-service'
import type { RendererMessageTarget, SystemServiceOptions, ToolStatus } from './system-service'
import { createServiceContext, type ServiceContext } from './system-service-context'
import { nodeVersionStatus } from './versions'

// #1070 第 3 步把装运行环境那一段搬成了 createRuntimeInstallService。装的全过程仍由 system-service 的测试经
// createSystemService 覆盖；这里钉住搬家新接上的那几处：重启电脑只在 Windows 上、有任务在跑时不重启，
// 「正在装 Node.js」的标记和装命令行工具那边共用上下文里的同一个，处理器一次启动只问一次。

const temporaryDirectories: string[] = []

afterEach(() => {
  vi.unstubAllEnvs()
  for (const directory of temporaryDirectories.splice(0)) fs.rmSync(directory, { recursive: true, force: true })
})

const absent: ToolStatus = { installed: false, version: null, path: null, installDirectory: null }
const target: RendererMessageTarget = { isDestroyed: () => false, send: () => undefined }

function createService(
  options: SystemServiceOptions = {},
  dependencies: Partial<RuntimeInstallServiceDependencies> = {},
  beforeService?: (context: ServiceContext) => void,
) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-runtime-install-service-'))
  temporaryDirectories.push(root)
  const store = new AppSettingsStore(path.join(root, 'settings.json'), root)
  const context = createServiceContext(store, {
    platform: 'win32',
    windowsExecutionMode: 'same-user',
    managerDataDirectory: root,
    providerRoots: { userHome: path.join(root, 'home'), codexHome: path.join(root, 'codex') },
    findExecutable: async () => null,
    ...options,
  })
  // 服务一建好就把上下文里的函数拆走了，要盯它们得在这之前装上。
  beforeService?.(context)
  const service = createRuntimeInstallService(context, {
    inspectNetworkRegion: async () => 'unknown',
    inspectTool: async () => absent,
    inspectNode: async () => absent,
    inspectPython: async () => absent,
    inspectGit: async () => absent,
    refreshGrokHooksForShellChange: async () => undefined,
    addMissingGrokHooks: async () => false,
    ...dependencies,
  })
  return { context, service }
}

describe('runtime install service', () => {
  it('only restarts the computer on Windows', async () => {
    const { service } = createService({ platform: 'darwin' })

    await expect(service.restartWindows()).rejects.toThrow('系统重启仅支持 Windows')
  })

  it('does not restart while an install is still in the queue', async () => {
    const executeCommand = vi.fn()
    const { context, service } = createService({ runCommand: executeCommand })
    let release!: () => void
    const held = context.installationQueue.enqueue('cli:install:claude', () => new Promise<void>((resolve) => { release = resolve }))

    await expect(service.restartWindows()).rejects.toThrow('仍有安装、卸载或打开工具的任务正在进行')
    expect(executeCommand).not.toHaveBeenCalled()
    release()
    await held
  })

  it('shares the Node.js install flag with the CLI install path', async () => {
    const { context, service } = createService()
    context.nodeRuntimeInstall.running = true

    await expect(service.installNodeRuntime(target)).rejects.toThrow('Node.js 正在安装中')
  })

  it('asks for the Windows processor once per run and remembers a failed answer as unknown', async () => {
    const inspectWindowsProcessor = vi.fn(async () => {
      throw new Error('reg.exe failed')
    })
    const { service } = createService({ inspectWindowsProcessor })

    await expect(service.inspectWindowsProcessor()).resolves.toBeNull()
    await expect(service.inspectWindowsProcessor()).resolves.toBeNull()
    expect(inspectWindowsProcessor).toHaveBeenCalledTimes(1)
  })
})

describe('installHarnessNodeInQueue', () => {
  function fixture(version: string) {
    const inspectTool = vi.fn(async (command: string) => command === 'npm' ? { ...absent, installed: true, version: '11.0.0' } : absent)
    const installNodeRuntime = vi.fn(async (): Promise<NodeRuntimeInstallResult> => ({
      installed: true, action: 'installed', method: 'msi', source: 'official', architecture: 'x64',
      version: 'v24.22.3', pathRefreshRequired: false, systemRestartRequired: false,
    }))
    const { context, service } = createService({
      installNodeRuntime,
      inspectWindowsRestartRequired: async () => ({ required: false, reasons: [] }),
      inspectWindowsProcessor: async () => 'x64',
      inspectExecutableMachine: async () => 'x64',
    }, {
      inspectNode: async () => ({
        installed: true, version, versionStatus: nodeVersionStatus(version),
        path: 'C:\\Program Files\\nodejs\\node.exe', installDirectory: 'C:\\Program Files\\nodejs',
      }),
      inspectTool,
    })
    return { context, service, installNodeRuntime, inspectTool }
  }

  it.each(['v20.0.0', 'v24.22.2', 'v25.9.0', 'v26.13.0'])(
    'keeps %s for a normal Node install but replaces it inside the existing Harness queue entry',
    async (version) => {
      const { context, service, installNodeRuntime } = fixture(version)
      await expect(service.installNodeRuntime(target)).resolves.toMatchObject({ action: 'unchanged', version })
      expect(installNodeRuntime).not.toHaveBeenCalled()

      const install = context.installationQueue.enqueue('runtime:harness', () => service.installHarnessNodeInQueue(target))
      expect(context.installationQueue.snapshot()).toEqual({ activeKeys: ['runtime:harness'], pendingKeys: [] })
      await expect(install).resolves.toMatchObject({ action: 'installed', version: 'v24.22.3' })
      expect(installNodeRuntime).toHaveBeenCalledTimes(1)
      expect(context.nodeRuntimeInstall.running).toBe(false)
    },
  )

  it.each(['v24.22.3', 'v26.13.1'])('keeps a compatible Node %s with npm installed', async (version) => {
    const { context, service, installNodeRuntime } = fixture(version)
    const install = context.installationQueue.enqueue('runtime:harness', () => service.installHarnessNodeInQueue(target))
    await expect(install).resolves.toMatchObject({ action: 'unchanged', version })
    expect(installNodeRuntime).not.toHaveBeenCalled()
    expect(context.nodeRuntimeInstall.running).toBe(false)
  })

  it('repairs a broken npm next to Node even when an unrelated npm is on PATH', async () => {
    const { context, service, installNodeRuntime, inspectTool } = fixture('v24.22.3')
    const repair = context.installationQueue.enqueue('runtime:harness', () => service.installHarnessNodeInQueue(target, 'repair-npm'))
    await expect(repair).resolves.toMatchObject({ action: 'installed' })
    expect(installNodeRuntime).toHaveBeenCalledTimes(1)
    expect(inspectTool).not.toHaveBeenCalledWith('npm')
    expect(context.nodeRuntimeInstall.running).toBe(false)
  })
})

describe('runtime installs waiting in the queue', () => {
  // yoyo 2026-12-04「排队字改」：排在别的安装后面时卡片写「排队中」，轮到了换回点下去时那句。
  function heldInstall(context: ServiceContext) {
    let release!: () => void
    const held = context.installationQueue.enqueue('cli:install:claude', () => new Promise<void>((resolve) => { release = resolve }))
    return { held, release: () => release() }
  }

  it('says Node.js is queued behind a command-line tool install, then that it is preparing once its turn comes', async () => {
    const { context, service } = createService()
    const sent: Array<[string, unknown]> = []
    const watching: RendererMessageTarget = { isDestroyed: () => false, send: (channel, payload) => { sent.push([channel, payload]) } }
    const ahead = heldInstall(context)

    const install = service.installNodeRuntime(watching)
    expect(sent).toEqual([['runtime:node-install-progress', { phase: 'checking', source: null, message: installationQueueWaitingMessage, percent: null }]])
    // 轮到时让它当场停下：这里只看那两句，不真装。
    context.nodeRuntimeInstall.running = true
    ahead.release()
    await ahead.held
    await expect(install).rejects.toThrow('Node.js 正在安装中')
    expect(sent[1]).toEqual(['runtime:node-install-progress', { phase: 'checking', source: null, message: '正在准备运行环境', percent: null }])
  })

  it('writes the queued sentence on the Claude Code card too when Git installs alongside it', async () => {
    const { context, service } = createService({}, { inspectGit: async () => ({ ...absent, installed: true, version: '2.47.0' }) })
    const sent: Array<[string, unknown]> = []
    const watching: RendererMessageTarget = { isDestroyed: () => false, send: (channel, payload) => { sent.push([channel, payload]) } }
    const forwarded: GitRuntimeInstallProgress[] = []
    const ahead = heldInstall(context)

    const install = service.installGitRuntime(watching, (progress) => { forwarded.push(progress) })
    expect(forwarded.map((progress) => progress.message)).toEqual([installationQueueWaitingMessage])
    ahead.release()
    await ahead.held
    await expect(install).resolves.toMatchObject({ installed: true, action: 'unchanged' })
    expect(forwarded.map((progress) => progress.message)).toEqual([installationQueueWaitingMessage, '正在准备安装 Git'])
    expect(sent.map(([channel, payload]) => [channel, (payload as GitRuntimeInstallProgress).message])).toEqual([
      ['runtime:git-install-progress', installationQueueWaitingMessage],
      ['runtime:git-install-progress', '正在准备安装 Git'],
      ['runtime:git-install-progress', 'Git 已安装，无需重复安装'],
    ])
  })

  it('says nothing about a queue when nothing is ahead', async () => {
    const { context, service } = createService()
    const sent: unknown[] = []
    context.nodeRuntimeInstall.running = true

    await expect(service.installNodeRuntime({ isDestroyed: () => false, send: (_channel, payload) => { sent.push(payload) } })).rejects.toThrow('Node.js 正在安装中')
    expect(sent).toEqual([])
  })
})

describe('Git alongside Claude Code in the workbench', () => {
  const installed: GitRuntimeInstallResult = {
    installed: true, action: 'installed', source: 'official', version: '2.55.0', architecture: 'x64', pathRefreshRequired: true,
  }

  it('interrupts an unresponsive Git download when the workbench transfer is revoked', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-git-abort-'))
    temporaryDirectories.push(directory)
    const transfer = new AbortController()
    const reason = new Error('登录状态已变化')
    const cancel = vi.fn()
    const downloadFetch = vi.fn<typeof fetch>(async () => new Response(new ReadableStream<Uint8Array>({
      pull() { setImmediate(() => transfer.abort(reason)) },
      cancel,
    }), { headers: { 'content-length': String(21 * 1024 * 1024) } }))
    const runProcess = vi.fn(async (): Promise<never> => { throw new Error('Unexpected installer') })
    const { service } = createService({
      installGitRuntime: options => {
        if (!options.signal) throw new Error('missing transfer signal')
        return installGitRuntimeWith('x64', options, {
          fetch: downloadFetch, expectedSha256: () => '0'.repeat(64), runProcess,
          createTemporaryDirectory: async () => directory, removeTemporaryDirectory: async () => {},
        })
      },
    })
    await expect(service.installGitRuntime(target, undefined, vi.fn(), transfer.signal)).rejects.toBe(reason)
    expect(downloadFetch).toHaveBeenCalledOnce()
    expect(cancel).toHaveBeenCalledOnce()
    expect(runProcess).not.toHaveBeenCalled()
  })

  it.each(['permission', 'window'] as const)('stops before acquiring a route when the queued request loses its %s', async (change) => {
    const acquire = vi.fn(async () => ({ endpoint: null, accelerated: false, release: async () => {} }))
    const install = vi.fn(async () => installed)
    const inspectGit = vi.fn(async () => absent)
    const { context, service } = createService({ acquireDownloadAcceleration: acquire, installGitRuntime: install }, { inspectGit })
    let release!: () => void
    const held = context.installationQueue.enqueue('runtime:node', () => new Promise<void>((resolve) => { release = resolve }))
    let expired = false
    const current = { ...target, isDestroyed: () => expired && change === 'window' }
    const check = vi.fn(async () => { if (expired && change === 'permission') throw new Error('已停用') })
    const job = service.installGitRuntime(current, undefined, check)
    expect(context.installationQueue.snapshot().pendingKeys).toEqual(['runtime:git'])
    expect(check).not.toHaveBeenCalled()
    expired = true
    release()
    await held
    await expect(job).rejects.toThrow()
    expect(acquire).not.toHaveBeenCalled()
    expect(inspectGit).not.toHaveBeenCalled()
    expect(install).not.toHaveBeenCalled()
  })

  it('separates queue owners even during notification and only updates Grok for a classic install', async () => {
    const refresh = vi.fn(async () => {})
    const install = vi.fn(async () => installed)
    const { service, context } = createService({ installGitRuntime: install }, { refreshGrokHooksForShellChange: refresh })
    const other = createService({ installGitRuntime: install }, { refreshGrokHooksForShellChange: refresh }, (shared) => {
      shared.installationQueue = context.installationQueue
    }).service
    const check = vi.fn()
    let reentrant: Promise<GitRuntimeInstallResult> | undefined
    const detach = context.installationQueue.onChange(({ activeKeys }) => {
      if (activeKeys.includes('runtime:git')) reentrant = other.installGitRuntime(target)
    })
    const job = service.installGitRuntime(target, undefined, check)
    detach()
    expect(service.installGitRuntime(target, undefined, check)).toBe(job)
    await expect(reentrant).rejects.toThrow('正在安装')
    await expect(other.installGitRuntime(target, undefined, vi.fn())).rejects.toThrow('正在安装')
    await expect(job).resolves.toEqual(installed)
    expect(refresh).not.toHaveBeenCalled()
    const classic = other.installGitRuntime(target)
    await expect(service.installGitRuntime(target, undefined, check)).rejects.toThrow('正在安装')
    await classic
    expect(refresh).toHaveBeenCalledOnce()
    expect(install).toHaveBeenCalledTimes(2)
  })

  it('requires a conclusive absence and leaves an existing Git alone even without a version', async () => {
    const install = vi.fn(async () => installed)
    const inspectGit = vi.fn<RuntimeInstallServiceDependencies['inspectGit']>()
      .mockRejectedValueOnce(new Error('检测失败'))
      .mockResolvedValueOnce({ ...absent, path: 'C:\\Git\\cmd\\git.exe' })
      .mockResolvedValueOnce({ ...absent, installed: true })
    const region = vi.fn<RuntimeInstallServiceDependencies['inspectNetworkRegion']>(async () => 'unknown')
    const { service } = createService({ installGitRuntime: install }, { inspectGit, inspectNetworkRegion: region })
    const start = () => service.installGitRuntime(target, undefined, vi.fn())
    await expect(start()).rejects.toThrow('检测未完成')
    await expect(start()).rejects.toThrow('检测未完成')
    await expect(start()).resolves.toMatchObject({ installed: true, action: 'unchanged' })
    expect(region).not.toHaveBeenCalled()
    expect(install).not.toHaveBeenCalled()
  })

  it('stops after the network probe if the caller has gone away', async () => {
    let closed = false
    const install = vi.fn(async () => installed)
    const { service } = createService({ installGitRuntime: install }, {
      inspectNetworkRegion: async () => { closed = true; return 'unknown' },
    })
    await expect(service.installGitRuntime({ ...target, isDestroyed: () => closed }, undefined, vi.fn())).rejects.toThrow()
    expect(install).not.toHaveBeenCalled()
  })

  it.each(['fallback', 'redirect', 'resume'] as const)('checks permission before another HTTP request during %s', async (mode) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-git-retry-'))
    temporaryDirectories.push(directory)
    let revoked = false
    const downloadFetch = vi.fn<typeof fetch>(async () => {
      revoked = true
      if (mode === 'resume') {
        let sent = false
        return new Response(new ReadableStream<Uint8Array>({
          pull(controller) {
            if (sent) return controller.error(new TypeError('fetch failed'))
            sent = true
            controller.enqueue(new Uint8Array([1]))
          },
        }), { headers: { 'content-length': String(21 * 1024 * 1024), etag: '"git"' } })
      }
      return mode === 'fallback' ? new Response(null, { status: 503 })
        : new Response(null, { status: 302, headers: { location: 'https://cdn.npmmirror.com/binaries/git-for-windows/v2/Git.exe' } })
    })
    const waitBeforeResume = vi.fn(async () => {})
    const runProcess = vi.fn(async (): Promise<never> => { throw new Error('Unexpected installer') })
    const { service } = createService({
      downloadFetch,
      installGitRuntime: (options) => installGitRuntimeWith('x64', options, {
        fetch: downloadFetch, expectedSha256: () => '0'.repeat(64), runProcess, waitBeforeResume,
        createTemporaryDirectory: async () => directory, removeTemporaryDirectory: async () => {},
      }),
    })
    const check = () => { if (revoked) throw new Error('已停用') }
    await expect(service.installGitRuntime(target, undefined, check)).rejects.toThrow('已停用')
    expect(downloadFetch).toHaveBeenCalledOnce()
    expect(waitBeforeResume).toHaveBeenCalledTimes(mode === 'resume' ? 1 : 0)
    expect(runProcess).not.toHaveBeenCalled()
  })

  it.each([
    'installed', 'failed', 'permission', 'installed during permission check', 'closed during inspection',
  ] as const)('rechecks Git and permission at execution time (%s)', async (change) => {
    let downloaded = false
    let installedElsewhere = false
    let closed = false
    const run = vi.fn()
    const refresh = vi.fn(async () => {})
    const { service } = createService({
      installGitRuntime: async (options) => {
        downloaded = true
        await options.beforeNewInstall?.()
        run()
        return installed
      },
    }, {
      inspectGit: async () => {
        if (!downloaded) return absent
        if (change === 'closed during inspection') closed = true
        return { ...absent, installed: installedElsewhere || change === 'installed', detectionFailed: change === 'failed' }
      },
      refreshGrokHooksForShellChange: refresh,
    })
    const check = async () => {
      if (!downloaded) return
      if (change === 'permission') throw new Error('已停用')
      if (change === 'installed during permission check') installedElsewhere = true
    }
    await expect(service.installGitRuntime({ ...target, isDestroyed: () => closed }, undefined, check)).rejects.toThrow()
    expect(downloaded).toBe(true)
    expect(run).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
  })
})

describe('refreshing an outdated managed Node.js before a CLI install (D86)', () => {
  const refreshed: NodeRuntimeInstallResult = {
    installed: true,
    action: 'installed',
    method: 'archive',
    source: 'official',
    version: linuxNodeRuntimeVersion,
    architecture: 'x64',
    pathRefreshRequired: false,
    systemRestartRequired: false,
  }

  // 下面几条在本机磁盘上搭一个 Mac / Linux 的用户目录，产品目录只认 POSIX 绝对路径（managed-cli-paths.ts），
  // Windows 的临时目录（D:\a\_temp…）搭不出来，和 macos-node-runtime.test.ts 一样在 Windows 上不跑；
  // Windows 上不做这件事由「never refreshes on Windows」那条钉住，它照常在三个平台上跑。
  const posixHomeIt = it.skipIf(process.platform === 'win32')

  /** HOME（Linux 上还有 XDG_DATA_HOME）指到临时目录，返回代装那份 node 的位置；present 时放一个假的进去。 */
  function managedNodeAt(platform: 'darwin' | 'linux', present: boolean): string {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-node-refresh-home-'))
    temporaryDirectories.push(home)
    vi.stubEnv('HOME', home)
    vi.stubEnv('XDG_DATA_HOME', path.join(home, 'data'))
    const directory = managedNodeRuntimeBinDirectory(process.env, platform)
    const node = path.posix.join(directory, 'node')
    if (present) {
      fs.mkdirSync(directory, { recursive: true })
      fs.writeFileSync(node, '#!/bin/sh\n', { mode: 0o755 })
    }
    return node
  }

  function nodeStatus(nodePath: string, version: string | null): ToolStatus {
    return { installed: true, version, path: nodePath, installDirectory: path.posix.dirname(nodePath) }
  }

  it('pins the same release the Mac and Linux installers download and nothing on Windows', () => {
    expect(managedNodeRuntimePinnedVersion('darwin')).toBe(darwinNodeRuntimeVersion)
    expect(managedNodeRuntimePinnedVersion('linux')).toBe(linuxNodeRuntimeVersion)
    expect(managedNodeRuntimePinnedVersion('win32')).toBeNull()
  })

  it('refreshes only the managed copy in use when it is older than the pin', () => {
    const managedNode = '/Users/peaker/Library/Application Support/XingMangAI/Runtime/node/bin/node'
    const pinnedVersion = darwinNodeRuntimeVersion
    const decide = (node: Pick<ToolStatus, 'installed' | 'path' | 'version'>) => shouldRefreshManagedNodeRuntime({ managedNode, node, pinnedVersion })

    // 旧版星芒代装的 24.22.1 已经够普通 CLI 用，仍须升级到 Harness 要求的补丁版本。
    expect(decide({ installed: true, path: managedNode, version: 'v24.22.1' })).toBe(true)
    expect(decide({ installed: true, path: managedNode, version: 'v24.22.2' })).toBe(true)
    expect(decide({ installed: true, path: managedNode, version: 'v24.11.0' })).toBe(true)
    expect(decide({ installed: true, path: managedNode, version: 'v22.20.0' })).toBe(true)
    // 同一个文件换个写法也认得出来。
    expect(decide({ installed: true, path: managedNode.replace('/bin/node', '/bin/../bin/node'), version: 'v24.22.0' })).toBe(true)
    // 客户自己装的那份不碰，哪怕它更旧。
    expect(decide({ installed: true, path: '/usr/local/bin/node', version: 'v20.1.0' })).toBe(false)
    // 已经是钉的那版、比钉的还新（退回了旧版星芒）都不动。
    expect(decide({ installed: true, path: managedNode, version: pinnedVersion })).toBe(false)
    expect(decide({ installed: true, path: managedNode, version: 'v26.1.0' })).toBe(false)
    // 报不出版本、没找到 node 的，交给首页检测和「准备 Node.js」那一路。
    expect(decide({ installed: true, path: managedNode, version: null })).toBe(false)
    expect(decide({ installed: false, path: null, version: null })).toBe(false)
  })

  posixHomeIt('downloads the pinned release over an outdated managed copy on Linux and forgets what it knew about node', async () => {
    const managedNode = managedNodeAt('linux', true)
    const installNodeRuntime = vi.fn(async () => refreshed)
    const inspectTool = vi.fn(async () => nodeStatus(managedNode, 'v24.11.0'))
    const runtimeLog = { log: vi.fn() }
    const spies: { forgetPreferred?: ReturnType<typeof vi.fn>; forgetRoots?: ReturnType<typeof vi.fn> } = {}
    const { context, service } = createService({ platform: 'linux', installNodeRuntime, runtimeLog }, { inspectTool }, (shared) => {
      spies.forgetPreferred = vi.spyOn(shared, 'forgetPreferredNodeDirectories')
      spies.forgetRoots = vi.spyOn(shared, 'forgetNpmGlobalRoots')
    })
    const controller = new AbortController()

    await service.refreshOutdatedManagedNodeRuntime(controller.signal)

    expect(inspectTool).toHaveBeenCalledWith('node')
    expect(installNodeRuntime).toHaveBeenCalledTimes(1)
    expect(installNodeRuntime).toHaveBeenCalledWith(expect.objectContaining({ signal: controller.signal }))
    // 静默：不往界面发进度。
    expect(installNodeRuntime).toHaveBeenCalledWith(expect.not.objectContaining({ onProgress: expect.anything() }))
    expect(context.nodeRuntimeInstall.running).toBe(false)
    expect(runtimeLog.log).toHaveBeenCalledWith('info', 'install', 'node.refresh.done', expect.any(String), { version: linuxNodeRuntimeVersion })
    // 换了 node 和 npm：Mac 上用哪份、npm 的全局目录，下次都重新问。
    expect(spies.forgetPreferred).toHaveBeenCalledTimes(1)
    expect(spies.forgetRoots).toHaveBeenCalledTimes(1)
  })

  posixHomeIt('looks at nothing but the file when there is no managed copy', async () => {
    managedNodeAt('linux', false)
    const installNodeRuntime = vi.fn(async () => refreshed)
    const inspectTool = vi.fn(async () => nodeStatus('/usr/bin/node', 'v18.19.1'))
    const { service } = createService({ platform: 'linux', installNodeRuntime }, { inspectTool })

    await service.refreshOutdatedManagedNodeRuntime()

    expect(inspectTool).not.toHaveBeenCalled()
    expect(installNodeRuntime).not.toHaveBeenCalled()
  })

  posixHomeIt('leaves the managed copy alone on a Mac whose own Node.js is found first', async () => {
    managedNodeAt('darwin', true)
    const installNodeRuntime = vi.fn(async () => refreshed)
    const inspectTool = vi.fn(async () => nodeStatus('/opt/homebrew/bin/node', 'v24.1.0'))
    const { service } = createService({ platform: 'darwin', installNodeRuntime }, { inspectTool })

    await service.refreshOutdatedManagedNodeRuntime()

    expect(inspectTool).toHaveBeenCalledWith('node')
    expect(installNodeRuntime).not.toHaveBeenCalled()
  })

  posixHomeIt('refreshes the managed copy on a Mac when it is the one in use', async () => {
    const managedNode = managedNodeAt('darwin', true)
    const installNodeRuntime = vi.fn(async () => ({ ...refreshed, version: darwinNodeRuntimeVersion, architecture: 'arm64' as const }))
    const { service } = createService({ platform: 'darwin', installNodeRuntime }, { inspectTool: async () => nodeStatus(managedNode, 'v24.11.0') })

    await service.refreshOutdatedManagedNodeRuntime()

    expect(installNodeRuntime).toHaveBeenCalledTimes(1)
  })

  it('never refreshes on Windows', async () => {
    const installNodeRuntime = vi.fn(async () => refreshed)
    const inspectTool = vi.fn(async () => nodeStatus('C:\\Program Files\\nodejs\\node.exe', 'v20.1.0'))
    const { service } = createService({ platform: 'win32', installNodeRuntime }, { inspectTool })

    await service.refreshOutdatedManagedNodeRuntime()

    expect(inspectTool).not.toHaveBeenCalled()
    expect(installNodeRuntime).not.toHaveBeenCalled()
  })

  posixHomeIt('keeps the CLI install going on the old copy when the download fails', async () => {
    const managedNode = managedNodeAt('linux', true)
    const installNodeRuntime = vi.fn(async (): Promise<NodeRuntimeInstallResult> => {
      throw new Error(`Node.js 没有下载成功（${managedNode}：ETIMEDOUT）`)
    })
    const runtimeLog = { log: vi.fn() }
    const spies: { forgetRoots?: ReturnType<typeof vi.fn> } = {}
    const home = process.env.HOME ?? ''
    const { context, service } = createService(
      { platform: 'linux', installNodeRuntime, runtimeLog, providerRoots: { userHome: home, codexHome: path.join(home, '.codex') } },
      { inspectTool: async () => nodeStatus(managedNode, 'v24.11.0') },
      (shared) => { spies.forgetRoots = vi.spyOn(shared, 'forgetNpmGlobalRoots') },
    )

    await expect(service.refreshOutdatedManagedNodeRuntime()).resolves.toBeUndefined()

    expect(context.nodeRuntimeInstall.running).toBe(false)
    const failure = runtimeLog.log.mock.calls.find((call) => call[2] === 'node.refresh.failed')
    expect(failure?.[0]).toBe('warn')
    expect(JSON.stringify(failure)).toContain('ETIMEDOUT')
    // 日志里的原因遮掉用户目录那段。
    expect(JSON.stringify(failure)).not.toContain(home)
    // 换到一半失败也可能已经动过 npm。
    expect(spies.forgetRoots).toHaveBeenCalledTimes(1)
  })

  posixHomeIt('does not report a cancelled CLI install as a failed refresh', async () => {
    const managedNode = managedNodeAt('linux', true)
    const controller = new AbortController()
    const installNodeRuntime = vi.fn(async (): Promise<NodeRuntimeInstallResult> => {
      controller.abort(new Error('Claude Code 安装已取消'))
      throw new Error('操作已取消')
    })
    const runtimeLog = { log: vi.fn() }
    const { service } = createService(
      { platform: 'linux', installNodeRuntime, runtimeLog },
      { inspectTool: async () => nodeStatus(managedNode, 'v24.11.0') },
    )

    await expect(service.refreshOutdatedManagedNodeRuntime(controller.signal)).resolves.toBeUndefined()

    const events = runtimeLog.log.mock.calls.map((call) => call[2])
    expect(events).toContain('node.refresh.cancelled')
    expect(events).not.toContain('node.refresh.failed')
  })

  posixHomeIt('yields to a Node.js install that is already running', async () => {
    const managedNode = managedNodeAt('linux', true)
    const installNodeRuntime = vi.fn(async () => refreshed)
    const { context, service } = createService(
      { platform: 'linux', installNodeRuntime },
      { inspectTool: async () => nodeStatus(managedNode, 'v24.11.0') },
    )
    context.nodeRuntimeInstall.running = true

    await service.refreshOutdatedManagedNodeRuntime()

    expect(installNodeRuntime).not.toHaveBeenCalled()
    expect(context.nodeRuntimeInstall.running).toBe(true)
  })
})
