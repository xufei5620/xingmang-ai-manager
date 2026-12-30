import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AppSettingsStore } from './app-settings'
import { cliCatalog } from './catalog'
import * as nativePackage from './cli-native-package'
import * as cliProcesses from './cli-process-probe'
import { createCliInstallService, fetchNpmPackageReleaseMetadata, type CliInstallServiceDependencies } from './cli-install-service'
import { resolveCliInstallVersion } from './cli-verified-versions'
import { CommandRunnerError, type CommandErrorCode } from './command-runner'
import * as grokInstaller from './grok-installer'
import { InstallCancelledError } from './install-cancellation'
import { usageEventForOperation } from './usage-stats'
import type { InstallProgress } from './ipc-contract'
import * as linuxGrok from './linux-grok'
import * as darwinGrok from './macos-grok'
import * as managedCli from './managed-cli'
import * as managedPaths from './managed-cli-paths'
import * as userPrefix from './npm-user-prefix'
import type { RendererMessageTarget, SystemServiceOptions, ToolStatus } from './system-service'
import { createServiceContext, type ServiceContext } from './system-service-context'
import type { CliTerminalAccessTarget } from './windows-cli-shell-access'

// #1070 第 2 步把装命令行工具那一整段搬成了 createCliInstallService。装的全过程仍由 system-service 的测试经
// createSystemService 覆盖；这里钉住搬家新接上的那几处：传进来的 inspectCliTool 真的被用来挡住官方安装器
// 管的那份，同一个工具排队时换版本照旧被拒，没在装时取消照旧说没在装。

const temporaryDirectories: string[] = []

afterEach(() => {
  vi.restoreAllMocks()
  for (const directory of temporaryDirectories.splice(0)) fs.rmSync(directory, { recursive: true, force: true })
})

function nativeClaude(): { status: ToolStatus; installation: null } {
  return {
    status: { installed: true, version: '2.1.277', path: '/opt/claude/bin/claude', installDirectory: '/opt/claude', installSource: 'native' },
    installation: null,
  }
}

function createService(dependencies: Partial<CliInstallServiceDependencies> = {}, options: SystemServiceOptions = {}, prepare?: (context: ServiceContext) => void) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-cli-install-service-'))
  temporaryDirectories.push(root)
  const store = new AppSettingsStore(path.join(root, 'settings.json'), root)
  const context = createServiceContext(store, {
    platform: 'linux',
    windowsExecutionMode: 'same-user',
    managerDataDirectory: root,
    providerRoots: { userHome: path.join(root, 'home'), codexHome: path.join(root, 'codex') },
    findExecutable: async () => null,
    ...options,
  })
  prepare?.(context)
  const takeBackUnreadableCodexModelCatalog = vi.fn(async () => undefined)
  const service = createCliInstallService(context, {
    inspectNetworkRegion: async () => 'unknown',
    withToolCertificateHint: async (message) => message,
    inspectCliTool: async () => nativeClaude(),
    invalidateCliUpdateCache: () => undefined,
    installGitRuntime: async () => {
      throw new Error('should not install Git on Linux')
    },
    takeBackUnreadableCodexModelCatalog,
    refreshOutdatedManagedNodeRuntime: async () => undefined,
    ...dependencies,
  })
  return { service, takeBackUnreadableCodexModelCatalog }
}

function rendererTarget() {
  const sent: unknown[] = []
  const target: RendererMessageTarget = { isDestroyed: () => false, send: (_channel, payload) => sent.push(payload) }
  return { target, sent }
}

describe('cli install service', () => {
  it('retains the preflight stage without changing the error that reaches the caller', async () => {
    const disk = Object.freeze(new Error('ENOSPC'))
    const { service } = createService({
      inspectCliTool: async () => ({ status: { installed: false, version: null, path: null, installDirectory: null }, installation: null }),
    }, {}, (context) => {
      context.assertInstallDiskSpace = async () => { throw disk }
    })
    await expect(service.installCli('claude', rendererTarget().target)).rejects.toBe(disk)
    const event = usageEventForOperation({ channel: 'cli:install', args: ['claude'], durationMs: 1, failed: true, error: disk })
    expect(event).toEqual({ kind: 'install', target: 'claude', category: 'machine', detail: { step: 'check', reason: 'disk-full' } })
  })

  it('stops waiting for an aborted npm request and closes a response that arrives late', async () => {
    let reply!: (response: Response) => void
    const response = new Promise<Response>(resolve => { reply = resolve })
    const transfer = new AbortController()
    const reason = new Error('安装权限已变化')
    const cancel = vi.fn()
    const job = fetchNpmPackageReleaseMetadata('https://registry.npmjs.org', '@openai/codex', 'latest',
      async () => response, 5_000, transfer.signal)
    transfer.abort(reason)
    reply(new Response(new ReadableStream<Uint8Array>({
      start(controller) { setImmediate(() => controller.error(new Error('missing request cancellation'))) },
      cancel,
    })))
    await expect(job).rejects.toBe(reason)
    expect(cancel).toHaveBeenCalledOnce()
  })

  it('refuses to install over a copy the official installer manages, as told by the injected tool probe', async () => {
    const inspectCliTool = vi.fn(async () => nativeClaude())
    const { service } = createService({ inspectCliTool })

    await expect(service.installCli('claude', rendererTarget().target)).rejects.toThrow('由官方安装器管理')
    expect(inspectCliTool).toHaveBeenCalledWith('claude', null, null)
  })

  it('still refuses a different version of a tool whose install is already queued', async () => {
    let release!: () => void
    const held = new Promise<void>((resolve) => { release = resolve })
    const { service } = createService({
      inspectCliTool: async () => {
        await held
        return nativeClaude()
      },
    })
    const { target } = rendererTarget()

    const first = service.installCli('claude', target)
    await expect(service.installCli('claude', target, '2.1.200')).rejects.toThrow('Claude Code 正在安装中')
    release()
    await expect(first).rejects.toThrow('由官方安装器管理')
  })

  it('refreshes an outdated managed Node.js before looking for npm, and stops there when cancelled meanwhile', async () => {
    const order: string[] = []
    const absentTool: ToolStatus = { installed: false, version: null, path: null, installDirectory: null }
    const findExecutable = vi.fn(async (command: string) => {
      order.push(`find:${command}`)
      return null
    })
    const handle: { service?: ReturnType<typeof createService>['service'] } = {}
    const refreshOutdatedManagedNodeRuntime = vi.fn(async (signal?: AbortSignal) => {
      order.push('refresh')
      expect(signal?.aborted).toBe(false)
      // 换 Node.js 的时候客户点了取消：这一步自己不抛，由装工具那边接着说「已取消」。
      expect(handle.service?.cancelCliInstall('claude')).toMatchObject({ cancelled: true })
      expect(signal?.aborted).toBe(true)
    })
    const { service } = createService({
      inspectCliTool: async () => ({ status: absentTool, installation: null }),
      refreshOutdatedManagedNodeRuntime,
    }, { findExecutable })
    handle.service = service

    await expect(service.installCli('claude', rendererTarget().target)).rejects.toThrow('安装已取消')
    expect(refreshOutdatedManagedNodeRuntime).toHaveBeenCalledTimes(1)
    // 头一个是装工具前那一眼「是不是官方安装器管的」；给这次安装找 npm 排在换 Node.js 之后，取消了就不再找。
    expect(order).toEqual(['find:npm', 'refresh'])
  })

  it('says nothing is being installed when there is nothing to cancel', () => {
    const { service } = createService()

    expect(service.cancelCliInstall('codex')).toMatchObject({ cancelled: false })
  })
})

// P1-12：在 Windows 上也能让最后一次异步核对带着已接受的取消回来。用临时目录跑真实的
// 托管目录替换和 Grok 链接事务，npm、签名/版本探针和终端配置都不碰本机。
describe('npm install commit', () => {
  interface WorkbenchChecks {
    seedPrefix?(prefix: string): void
    verified(): void
    assertAllowed(): Promise<void>
    prepare(registerRollback?: CliTerminalAccessTarget['registerRollback']): Promise<void>
    transfer?: AbortSignal
    registryFetch?: typeof fetch
    beforeNpm?(argv: readonly string[]): void
    onNpm?(signal: AbortSignal | undefined, offline: boolean): void
    onCommitted?(): void
    windowsExecutionMode?: 'same-user' | 'trusted-only'
    installGitRuntime?: CliInstallServiceDependencies['installGitRuntime']
  }

  function startInstall(
    provider: 'codex' | 'grok' | 'claude', platform: 'darwin' | 'linux' | 'win32',
    scenario: 'verify' | 'finish' | 'trusted' | WorkbenchChecks, blockRollback = false,
  ) {
    const workbench = typeof scenario === 'object' ? scenario : undefined
    const cancelAt = typeof scenario === 'string' ? scenario : undefined
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-npm-commit-')))
    temporaryDirectories.push(root)
    const prefix = path.join(root, 'active')
    fs.mkdirSync(prefix)
    const original = fs.statSync(prefix, { bigint: true })
    fs.writeFileSync(path.join(prefix, 'other-tool.txt'), 'untouched')
    workbench?.seedPrefix?.(prefix)
    vi.spyOn(os, 'homedir').mockReturnValue(root)
    vi.spyOn(userPrefix, 'resolveSameUserNpmPrefix').mockResolvedValue(
      platform === 'win32' ? { prefix, userConfigPath: path.join(root, '.npmrc') } : null,
    )
    vi.spyOn(managedCli, 'ensureManagedNpmLayout').mockResolvedValue({ prefix, cacheRoot: root, userConfig: path.join(root, 'npmrc') })
    const name = cliCatalog[provider].packageName
    const version = workbench ? resolveCliInstallVersion(provider).version : '0.2.112'
    const integrity = `sha512-${Buffer.alloc(64, 0x31).toString('base64')}`
    // 管理员安装刻意忽略 registryFetch，直接替换服务上下文和全局兜底，两个路径都只能读夹具。
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected network request'))
    const packagePath = [...(platform === 'win32' ? [] : ['lib']), 'node_modules', ...name.split('/')]
    const installedManifest = path.join(prefix, ...packagePath, 'package.json')
    // 在支持这套链接布局的主机上，除了检查返回值，也核对两个真实链接最终指向哪一版。
    const bin = path.join(root, '.grok', 'bin')
    const links = provider === 'grok' && process.platform !== 'win32' && !blockRollback
      ? [path.join(bin, 'grok'), path.join(bin, 'agent')] : []
    function pointLinksTo(release: string) {
      if (!links.length) return
      fs.mkdirSync(bin, { recursive: true })
      fs.writeFileSync(path.join(bin, `grok-${release}`), 'fixture', { mode: 0o755 })
      for (const link of links) {
        fs.rmSync(link, { force: true })
        fs.symlinkSync(`grok-${release}`, link)
      }
    }
    pointLinksTo('0.2.111')
    const cancelAnswers: boolean[] = []
    function cancel() {
      cancelAnswers.push(service.cancelCliInstall(provider).cancelled)
      // 回滚只能动链接。让普通文件恰好占住入口，事务就必须报「回滚失败」。
      if (blockRollback) {
        fs.mkdirSync(bin, { recursive: true })
        fs.writeFileSync(path.join(bin, 'grok'), 'do not touch')
      }
    }
    const finish = vi.fn(async (installed: CliTerminalAccessTarget) => {
      if (cancelAt === 'finish') cancel()
      if (workbench) await workbench.prepare(installed.registerRollback)
    })
    const { service, takeBackUnreadableCodexModelCatalog } = createService({
      ...(workbench?.installGitRuntime ? { installGitRuntime: workbench.installGitRuntime } : {}),
      inspectCliTool: async (_id, _npm, _root, _command, options) => {
        if (options?.readOnly) return {
          status: { installed: false, version: null, path: null, installDirectory: null }, installation: null,
        }
        workbench?.verified()
        return {
          status: { installed: true, version, path: prefix, installDirectory: prefix },
          installation: { commandPath: prefix, installDirectory: prefix, packageRoot: null, npmPrefix: prefix, source: 'npm' },
        }
      },
    }, {
      platform,
      windowsExecutionMode: scenario === 'trusted' ? 'trusted-only' : workbench?.windowsExecutionMode ?? 'same-user',
      findExecutable: async (command) => command === 'npm' ? path.join(root, 'npm') : null,
      runCommand: async (spec, options) => {
        workbench?.beforeNpm?.(spec.argv)
        if (spec.argv.includes('--offline')) pointLinksTo(version)
        if (spec.argv.includes('--package-lock-only') && options?.cwd) {
          const packages = { '': { dependencies: { [name]: version } }, [`node_modules/${name}`]: { version, integrity } }
          fs.writeFileSync(path.join(options.cwd, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages }))
        }
        const staged = spec.argv.find((arg) => arg.startsWith('--prefix='))?.slice('--prefix='.length)
        if (staged && spec.argv.includes('--global')) {
          const dir = path.join(staged, ...packagePath)
          fs.mkdirSync(dir, { recursive: true })
          fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name, version }))
        }
        workbench?.onNpm?.(options?.signal, spec.argv.includes('--offline'))
        return { executable: spec.executable, argv: [...spec.argv], exitCode: 0, signal: null, stdout: '', stderr: '', outputBytes: 0, durationMs: 1 }
      },
    }, (context) => {
      context.preferredNodeDirectories = async () => []
      context.withoutDeadLoopbackProxies = async env => env
      context.registryMetadataFetch = workbench?.registryFetch ?? (async () => new Response(JSON.stringify({ name, version, dist: { integrity } })))
      context.resolveServiceNpmGlobalRoot = async () => null
      context.createInstallTemporaryDirectory = () => fs.promises.mkdtemp(path.join(root, 'npm-transaction-'))
      context.isManagedNpmInstallation = (installation) => installation.npmPrefix === prefix
      context.cliTerminalAccess.prepare = finish
    })
    if (provider === 'codex') {
      const read = nativePackage.readPackageManifestVersion
      vi.spyOn(nativePackage, 'readPackageManifestVersion').mockImplementation(async (file, label) => {
        const result = await read(file, label)
        if (cancelAt === 'verify' && file.includes('staged-prefix')) cancel()
        return result
      })
    } else if (provider === 'grok') {
      const stats = fs.statSync(root, { bigint: true })
      const selection = { canonicalLinkPath: path.join(root, 'grok'), executablePath: path.join(root, 'grok-program'), linkIdentity: stats, fileIdentity: stats, linkTarget: 'grok-program', version }
      vi.spyOn(linuxGrok, 'verifyLinuxGrokPostInstall').mockImplementation(async () => {
        if (cancelAt === 'verify') cancel()
        return selection
      })
      vi.spyOn(darwinGrok, 'resolveDarwinGrokCanonicalSelection').mockReturnValue(selection)
      vi.spyOn(darwinGrok, 'ensureDarwinGrokAgentLink').mockResolvedValue(undefined)
      vi.spyOn(darwinGrok, 'inspectDarwinGrokVerifiedSelection').mockImplementation(async () => {
        if (cancelAt === 'verify') cancel()
        return { status: { version }, installation: { commandPath: selection.canonicalLinkPath } }
      })
    }
    const { target, sent } = rendererTarget()
    const job = workbench
      ? service.installWorkbenchCli(provider, target, workbench.assertAllowed, undefined, workbench.transfer, workbench.onCommitted)
      : service.installCli(provider, target, version)
    return { job, cancelAnswers, finish, installedManifest, links, sent, target, prefix, original, root, takeBackUnreadableCodexModelCatalog }
  }

  function npmCommandError(code: CommandErrorCode, message: string, stderr = '') {
    return new CommandRunnerError(message, {
      code, executable: 'node', argv: [], exitCode: code === 'EXIT_NON_ZERO' ? 1 : null, signal: null,
      stdout: '', stderr, outputBytes: stderr.length, maxOutputBytes: 8192, durationMs: 1,
    })
  }

  it.each([
    ['download', npmCommandError('UNSAFE_COMMAND', '出于安全考虑，已阻止运行这条命令：node'), '本机安全检查已阻止安装程序运行'],
    ['download', npmCommandError('INVALID_COMMAND', '命令无效：node'), '本机无法启动安装程序'],
    ['install', npmCommandError('SPAWN_FAILED', '无法启动命令：node'), '本机无法启动安装程序'],
    ['download', npmCommandError('EXIT_NON_ZERO', '命令执行失败（退出码 1）：node', 'npm error code EACCES\nnpm error syscall open'), 'EACCES'],
    ['download', npmCommandError('EXIT_NON_ZERO', '命令执行失败（退出码 1）：node', 'npm error code EPERM\nnpm error syscall mkdir'), 'EPERM'],
    ['download', npmCommandError('EXIT_NON_ZERO', '命令执行失败（退出码 1）：node', 'npm error code EBUSY\nnpm error syscall rename'), 'EBUSY'],
    ['download', npmCommandError('EXIT_NON_ZERO', '命令执行失败（退出码 1）：node', 'npm error code ETXTBSY\nnpm error syscall open'), 'ETXTBSY'],
    ['download', Object.assign(new Error('write denied'), { code: 'EACCES' }), 'EACCES'],
    ['install', npmCommandError('EXIT_NON_ZERO', '命令执行失败（退出码 1）：node', 'npm error code EROFS\nnpm error syscall open'), '只读'],
  ] as const)('stops a blocked npm %s without downloading again on Windows (%#)', async (stage, failure, reason) => {
    // 在用的工具不能占着这一次下载才新建的缓存或暂存目录。
    const probe = vi.spyOn(cliProcesses, 'probeRunningCliProcesses').mockResolvedValue({
      status: 'checked', processes: [{ processId: 1234, name: 'codex', executablePath: '/opt/codex' }],
    })
    let downloads = 0
    const run = startInstall('codex', 'win32', {
      verified: vi.fn(), assertAllowed: async () => {}, prepare: vi.fn(),
      beforeNpm(argv) {
        if (argv[0] === 'ci') downloads++
        if (stage === 'download' ? argv[0] === 'ci' : argv.includes('--offline')) throw failure
      },
    })
    await expect(run.job).rejects.toThrow(reason)
    expect(downloads).toBe(1)
    expect(probe).not.toHaveBeenCalled()
    expect(run.sent).not.toContainEqual(expect.objectContaining({ stage: 'switch-route' }))
    expect(run.finish).not.toHaveBeenCalled()
    expect(fs.existsSync(run.installedManifest)).toBe(false)
    expect(fs.readdirSync(run.root)).not.toContainEqual(expect.stringMatching(/^npm-transaction-/))
  })

  it('explains a blocked Windows command before comparing the official dependency graph', async () => {
    const beforeNpm = vi.fn(() => { throw npmCommandError('UNSAFE_COMMAND', '已阻止执行：/private/folder') })
    const run = startInstall('codex', 'win32', {
      verified: vi.fn(), assertAllowed: async () => {}, prepare: vi.fn(), beforeNpm,
    })
    await expect(run.job).rejects.toThrow('本机安全检查已阻止安装程序运行')
    expect(beforeNpm).toHaveBeenCalledOnce()
    expect(JSON.stringify(run.sent)).not.toContain('private')
  })

  it('still probes the active Windows folder when the in-place replacement was denied', async () => {
    const probe = vi.spyOn(cliProcesses, 'probeRunningCliProcesses').mockResolvedValue({
      status: 'checked', processes: [{ processId: 1234, name: 'codex', executablePath: 'C:\\tools\\codex.exe' }],
    })
    const run = startInstall('codex', 'win32', {
      verified: vi.fn(), assertAllowed: async () => {}, prepare: vi.fn(),
      beforeNpm(argv) {
        if (argv.includes('--offline')) throw npmCommandError('EXIT_NON_ZERO', '命令执行失败', 'npm error code EPERM')
      },
    })
    await expect(run.job).rejects.toThrow('文件被占用，检测到 Codex CLI 正在运行')
    expect(probe).toHaveBeenCalledOnce()
    expect(run.sent).not.toContainEqual(expect.objectContaining({ stage: 'switch-route' }))
  })

  it.runIf(process.platform === 'win32')('stops when a fresh Windows staging folder is busy without blaming a running CLI', async () => {
    const probe = vi.spyOn(cliProcesses, 'probeRunningCliProcesses').mockResolvedValue({ status: 'checked', processes: [] })
    const run = startInstall('codex', 'win32', {
      verified: vi.fn(), assertAllowed: async () => {}, prepare: vi.fn(), windowsExecutionMode: 'trusted-only',
      beforeNpm(argv) {
        if (argv.includes('--offline')) throw npmCommandError('EXIT_NON_ZERO', '命令执行失败', 'npm error code EBUSY')
      },
    })
    await expect(run.job).rejects.toThrow('文件被占用（错误码 EBUSY）')
    expect(probe).not.toHaveBeenCalled()
    expect(run.sent).not.toContainEqual(expect.objectContaining({ stage: 'switch-route' }))
    expect(fs.existsSync(run.installedManifest)).toBe(false)
  })

  it('shows only the local launch failure after a previous registry failed', async () => {
    let downloads = 0
    const run = startInstall('codex', 'win32', {
      verified: vi.fn(), assertAllowed: async () => {}, prepare: vi.fn(),
      beforeNpm(argv) {
        if (argv[0] !== 'ci') return
        if (++downloads === 1) throw npmCommandError('EXIT_NON_ZERO', '命令执行失败', 'npm error code E503')
        throw npmCommandError('UNSAFE_COMMAND', '已阻止执行：/private/folder')
      },
    })
    const error = await run.job.catch((failure: unknown) => failure)
    expect(error).toMatchObject({
      message: expect.stringContaining('本机安全检查已阻止安装程序运行'),
      cause: { message: expect.stringContaining('E503') },
    })
    expect(JSON.stringify(run.sent)).not.toMatch(/E503|private/)
    expect(downloads).toBe(2)
  })

  it.each([
    ['win32', 'E503'], ['win32', 'ECONNRESET'], ['linux', 'EBUSY'], ['darwin', 'EPERM'],
  ] as const)('still switches sources on %s after %s on a fresh attempt', async (platform, code) => {
    let downloads = 0
    const run = startInstall('codex', platform, {
      verified: vi.fn(), assertAllowed: async () => {}, prepare: vi.fn(),
      beforeNpm(argv) {
        if (argv[0] === 'ci') downloads++
        if (downloads === 1 && (platform === 'win32' ? argv[0] === 'ci' : argv.includes('--offline'))) {
          throw npmCommandError('EXIT_NON_ZERO', '命令执行失败（退出码 1）：node', `npm error code ${code}`)
        }
      },
    })
    await run.job
    expect(downloads).toBe(2)
    expect(run.sent).toContainEqual(expect.objectContaining({ stage: 'switch-route' }))
    expect(run.finish).toHaveBeenCalledOnce()
  })

  it.each(['metadata', 'command'])('interrupts active npm %s on revocation and does not retry', async stage => {
    const transfer = new AbortController()
    const reason = new Error('安装权限已变化')
    const cancel = vi.fn()
    const onNpm = vi.fn((signal?: AbortSignal) => {
      transfer.abort(reason)
      signal?.throwIfAborted()
      throw new Error('missing command cancellation')
    })
    const run = startInstall('codex', 'linux', {
      verified: vi.fn(), assertAllowed: async () => {}, prepare: vi.fn(), transfer: transfer.signal, onNpm,
      registryFetch: stage === 'metadata' ? async () => new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          setImmediate(() => {
            transfer.abort(reason)
            setImmediate(() => controller.error(new Error('missing stream cancellation')))
          })
        },
        cancel,
      })) : undefined,
    })
    await expect(run.job).rejects.toBe(reason)
    expect(cancel).toHaveBeenCalledTimes(stage === 'metadata' ? 1 : 0)
    expect(onNpm).toHaveBeenCalledTimes(stage === 'command' ? 1 : 0)
    expect(run.sent).not.toContainEqual(expect.objectContaining({ stage: 'switch-route' }))
    expect(run.finish).not.toHaveBeenCalled()
  })

  it('keeps the Windows Claude transfer cancellable while the optional Git install runs', async () => {
    const transfer = new AbortController()
    const reason = new Error('登录状态已变化')
    const onCommitted = vi.fn()
    const installGitRuntime = vi.fn<CliInstallServiceDependencies['installGitRuntime']>(async (_target, _progress, check, signal) => {
      await check?.()
      transfer.abort(reason)
      signal?.throwIfAborted()
      throw new Error('missing Git cancellation')
    })
    const run = startInstall('claude', 'win32', {
      verified: vi.fn(), assertAllowed: async () => {}, prepare: vi.fn(), transfer: transfer.signal, installGitRuntime, onCommitted,
    })
    await expect(run.job).rejects.toBe(reason)
    expect(run.finish).toHaveBeenCalledOnce()
    expect(installGitRuntime).toHaveBeenCalledOnce()
    expect(installGitRuntime.mock.calls[0][3]?.reason).toBe(reason)
    expect(onCommitted).not.toHaveBeenCalled()
  })

  it('does not swallow an authorization denial inside the optional Git installer', async () => {
    const onCommitted = vi.fn()
    let inGit = false
    const run = startInstall('claude', 'win32', {
      verified: vi.fn(), prepare: vi.fn(), onCommitted,
      assertAllowed: async () => { if (inGit) throw new Error('private') },
      installGitRuntime: async (_target, _progress, check) => {
        inGit = true
        await check?.()
        throw new Error('should stop before Git')
      },
    })
    await expect(run.job).rejects.toThrow('安装权限')
    expect(inGit).toBe(true)
    expect(onCommitted).not.toHaveBeenCalled()
    expect(JSON.stringify(run.sent)).not.toContain('private')
  })

  it('rechecks workbench permission after verification and finishes terminal access before reporting success', async () => {
    const order: string[] = []
    const run = startInstall('codex', 'linux', {
      verified: () => { order.push('verified') },
      assertAllowed: async () => { if (order.length) order.push('allowed') },
      prepare: async () => {
        await new Promise<void>((resolve) => setImmediate(resolve))
        expect(run.sent).not.toContainEqual(expect.objectContaining({ state: 'success' }))
        order.push('prepared')
      },
    })
    await run.job
    expect(order).toEqual(['verified', 'allowed', 'prepared'])
    expect(run.finish).toHaveBeenCalledWith(expect.objectContaining({ provider: 'codex' }), 'install', expect.any(Function), expect.any(AbortSignal))
    expect(run.sent).toContainEqual(expect.objectContaining({ state: 'success' }))
    expect(run.takeBackUnreadableCodexModelCatalog).not.toHaveBeenCalled()
  })

  it('starts no workbench terminal changes after permission was revoked during verification', async () => {
    let allowed = true
    const run = startInstall('codex', 'darwin', {
      verified: () => { allowed = false },
      assertAllowed: async () => { if (!allowed) throw new Error('/fixture/private') },
      prepare: async () => {},
    })
    await expect(run.job).rejects.toThrow('当前无法继续安装')
    expect(allowed).toBe(false)
    expect(run.finish).not.toHaveBeenCalled()
    expect(fs.existsSync(run.installedManifest)).toBe(false)
    expect(fs.statSync(run.prefix, { bigint: true }).ino).toBe(run.original.ino)
    expect(JSON.stringify(run.sent)).not.toContain('/fixture/private')
    expect(run.sent).not.toContainEqual(expect.objectContaining({ state: 'success' }))
  })

  it.runIf(process.platform === 'win32')('restores the managed Windows prefix and its PATH receipt on revocation during terminal preparation', async () => {
    const transfer = new AbortController()
    const reason = new Error('登录状态已变化')
    const committed = vi.fn()
    const installGitRuntime = vi.fn<CliInstallServiceDependencies['installGitRuntime']>()
    const undo = vi.fn(async () => {})
    const run = startInstall('claude', 'win32', {
      verified: vi.fn(), assertAllowed: async () => {}, transfer: transfer.signal, onCommitted: committed,
      windowsExecutionMode: 'trusted-only', installGitRuntime,
      prepare: async register => {
        register?.(undo)
        transfer.abort(reason)
      },
    })
    await expect(run.job).rejects.toBe(reason)
    expect(undo).toHaveBeenCalledOnce()
    expect(fs.existsSync(run.installedManifest)).toBe(false)
    expect(fs.statSync(run.prefix, { bigint: true }).ino).toBe(run.original.ino)
    expect(fs.readFileSync(path.join(run.prefix, 'other-tool.txt'), 'utf8')).toBe('untouched')
    expect(committed).not.toHaveBeenCalled()
    expect(installGitRuntime).not.toHaveBeenCalled()
  })

  it.runIf(process.platform === 'win32')('updates Codex alongside a linked Claude executable in the managed Windows prefix', async () => {
    const pkg = path.join('node_modules', '@anthropic-ai', 'claude-code')
    const bin = path.join(pkg, 'bin', 'claude.exe')
    const native = path.join(pkg, 'node_modules', '@anthropic-ai', 'claude-code-win32-x64', 'claude.exe')
    const committed = vi.fn()
    const run = startInstall('codex', 'win32', {
      verified: vi.fn(), assertAllowed: async () => {}, prepare: vi.fn(), onCommitted: committed,
      windowsExecutionMode: 'trusted-only',
      seedPrefix(prefix) {
        fs.mkdirSync(path.dirname(path.join(prefix, bin)), { recursive: true })
        fs.mkdirSync(path.dirname(path.join(prefix, native)), { recursive: true })
        fs.writeFileSync(path.join(prefix, native), 'existing Claude')
        fs.linkSync(path.join(prefix, native), path.join(prefix, bin))
      },
    })
    await run.job
    expect(committed).toHaveBeenCalledOnce()
    expect(run.sent).toContainEqual(expect.objectContaining({ state: 'success' }))
    expect(fs.existsSync(run.installedManifest)).toBe(true)
    for (const file of [bin, native]) expect(fs.readFileSync(path.join(run.prefix, file), 'utf8')).toBe('existing Claude')
  })

  it.runIf(process.platform === 'win32')('preserves the whole verified transaction while its backup is busy and never rolls it back', async () => {
    const recover = managedCli.ensureManagedNpmLayout
    const rename = fs.promises.rename
    const attempts: string[] = []
    const busy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (path.basename(String(to)) === 'superseded-prefix') {
        attempts.push(String(from))
        throw Object.assign(new Error('busy'), { code: 'EBUSY' })
      }
      await rename(from, to)
    })
    const run = startInstall('codex', 'win32', 'trusted')
    await run.job
    expect(attempts).toHaveLength(5)
    expect(run.sent).toContainEqual(expect.objectContaining({ state: 'success' }))
    const backup = path.join(attempts[0], 'other-tool.txt')
    expect(fs.readFileSync(backup, 'utf8')).toBe('untouched')

    vi.spyOn(managedPaths, 'managedProductRoot').mockReturnValue(run.root)
    vi.spyOn(managedPaths, 'managedCliRoot').mockReturnValue(run.root)
    vi.spyOn(managedPaths, 'managedNpmCacheRoot').mockReturnValue(run.root)
    vi.spyOn(managedPaths, 'managedNpmPrefix').mockReturnValue(run.prefix)
    const options = { platform: 'win32' as const, applyWindowsAcl: vi.fn(async () => undefined) }
    await recover(options)
    expect(fs.existsSync(run.installedManifest)).toBe(true)
    expect(fs.readFileSync(backup, 'utf8')).toBe('untouched')
    busy.mockRestore()
    await recover(options)
    expect(fs.existsSync(run.installedManifest)).toBe(true)
    expect(fs.readFileSync(path.join(run.prefix, 'other-tool.txt'), 'utf8')).toBe('untouched')
    expect(fs.existsSync(backup)).toBe(false)
  })

  it('does not roll back over another directory that appeared during managed verification', async () => {
    const recover = managedCli.ensureManagedNpmLayout
    const committed = vi.fn()
    const run = startInstall('codex', 'darwin', {
      assertAllowed: async () => {}, prepare: vi.fn(), onCommitted: committed,
      verified() {
        fs.renameSync(run.prefix, path.join(run.root, 'displaced'))
        fs.mkdirSync(run.prefix)
        fs.writeFileSync(path.join(run.prefix, 'other-writer.txt'), 'foreign')
      },
    })
    await expect(run.job).rejects.toThrow('回滚失败')
    const retained = fs.readdirSync(run.root).filter(name => name.startsWith('npm-conflict-'))
    expect(retained).toHaveLength(1)
    const previous = path.join(run.root, retained[0], 'transaction', 'previous-prefix')
    expect(fs.statSync(previous, { bigint: true }).ino).toBe(run.original.ino)
    // 实际恢复逻辑只看临时目录，连续重进也不能把后来者当作装坏的那份删掉。
    vi.spyOn(managedPaths, 'managedProductRoot').mockReturnValue(run.root)
    vi.spyOn(managedPaths, 'managedCliRoot').mockReturnValue(run.root)
    vi.spyOn(managedPaths, 'managedNpmCacheRoot').mockReturnValue(run.root)
    vi.spyOn(managedPaths, 'managedNpmPrefix').mockReturnValue(run.prefix)
    await recover({ platform: 'darwin', env: { HOME: run.root } })
    await recover({ platform: 'darwin', env: { HOME: run.root } })
    expect(fs.readFileSync(path.join(run.prefix, 'other-writer.txt'), 'utf8')).toBe('foreign')
    expect(fs.statSync(previous, { bigint: true }).ino).toBe(run.original.ino)
    expect(run.finish).not.toHaveBeenCalled()
    expect(committed).not.toHaveBeenCalled()
  })

  it('revalidates the window before retrying the managed commit and restores the old prefix', async () => {
    const committed = vi.fn()
    const rename = fs.renameSync
    let attempts = 0
    const run = startInstall('codex', 'darwin', {
      verified: vi.fn(), assertAllowed: async () => {}, onCommitted: committed,
      prepare: async () => {
        vi.spyOn(fs, 'renameSync').mockImplementation((source, destination) => {
          if (path.basename(String(destination)) === 'superseded-prefix') {
            attempts += 1
            run.target.isDestroyed = () => true
            throw Object.assign(new Error('busy'), { code: 'EBUSY' })
          }
          rename(source, destination)
        })
      },
    })
    await expect(run.job).rejects.toThrow('安装权限')
    expect(attempts).toBe(1)
    expect(committed).not.toHaveBeenCalled()
    expect(fs.statSync(run.prefix, { bigint: true }).ino).toBe(run.original.ino)
  })

  it.each(['darwin', 'linux'] as const)('keeps Grok links rollbackable through terminal preparation on %s', async platform => {
    const transfer = new AbortController()
    const reason = new Error('登录状态已变化')
    const onCommitted = vi.fn()
    const run = startInstall('grok', platform, {
      verified: vi.fn(), assertAllowed: async () => {}, onCommitted, transfer: transfer.signal,
      prepare: async () => { transfer.abort(reason) },
    })
    await expect(run.job).rejects.toBe(reason)
    expect(run.finish).toHaveBeenCalledOnce()
    expect(onCommitted).not.toHaveBeenCalled()
    for (const link of run.links) expect(fs.readlinkSync(link)).toBe('grok-0.2.111')
    expect(run.sent).not.toContainEqual(expect.objectContaining({ stage: 'switch-route' }))
  })

  it('announces a managed install only after terminal preparation and keeps the commit if revoked during cleanup', async () => {
    const transfer = new AbortController()
    const order: string[] = []
    const run = startInstall('codex', 'darwin', {
      verified: () => { order.push('verified') }, assertAllowed: async () => {},
      prepare: async () => { order.push('prepared') }, transfer: transfer.signal,
      onCommitted() {
        order.push('committed')
        transfer.abort(new Error('登录状态已变化'))
      },
    })
    await run.job
    expect(order).toEqual(['verified', 'prepared', 'committed'])
    expect(fs.existsSync(run.installedManifest)).toBe(true)
  })

  it('stops after a revoked in-place Windows npm command without reverting the shared prefix or launching Git', async () => {
    const transfer = new AbortController()
    const reason = new Error('已切换账号')
    const verified = vi.fn()
    const installGitRuntime = vi.fn<CliInstallServiceDependencies['installGitRuntime']>()
    const run = startInstall('claude', 'win32', {
      verified, assertAllowed: async () => {}, prepare: vi.fn(), transfer: transfer.signal, installGitRuntime,
      onNpm(signal, offline) {
        if (!offline) return
        transfer.abort(reason)
        expect(signal?.aborted).toBe(true)
      },
    })
    await expect(run.job).rejects.toBe(reason)
    expect(verified).not.toHaveBeenCalled()
    expect(run.finish).not.toHaveBeenCalled()
    expect(installGitRuntime).not.toHaveBeenCalled()
    expect(fs.existsSync(run.installedManifest)).toBe(true)
    expect(fs.statSync(run.prefix, { bigint: true }).ino).toBe(run.original.ino)
    expect(fs.readFileSync(path.join(run.prefix, 'other-tool.txt'), 'utf8')).toBe('untouched')
    expect(run.sent).not.toContainEqual(expect.objectContaining({ stage: 'switch-route' }))
  })

  it('reports a failed Grok rollback even after accepting a cancel, without trying another registry', async () => {
    const run = startInstall('grok', 'linux', 'verify', true)
    await expect(run.job).rejects.toThrow('旧版本回滚失败')
    expect(run.cancelAnswers).toEqual([true])
    expect(run.sent).toContainEqual(expect.objectContaining({ state: 'error', message: expect.stringContaining('旧版本回滚失败') }))
    expect(run.sent).not.toContainEqual(expect.objectContaining({ stage: 'switch-route' }))
  })

  for (const [provider, platform] of [['codex', 'linux'], ['grok', 'darwin'], ['grok', 'linux']] as const) {
    it(`honours a cancel accepted during the last ${provider} check on ${platform}`, async () => {
      const run = startInstall(provider, platform, 'verify')
      await expect(run.job).rejects.toBeInstanceOf(InstallCancelledError)
      expect(run.cancelAnswers).toEqual([true])
      if (provider === 'codex') expect(fs.existsSync(run.installedManifest)).toBe(false)
      for (const link of run.links) expect(fs.readlinkSync(link)).toBe('grok-0.2.111')
      expect(run.finish).not.toHaveBeenCalled()
      expect(run.sent).not.toContainEqual(expect.objectContaining({ state: 'success' }))
    })

    it(`refuses cancellation after committing ${provider} on ${platform}`, async () => {
      const run = startInstall(provider, platform, 'finish')
      await run.job
      expect(run.cancelAnswers).toEqual([false])
      if (provider === 'codex') expect(fs.existsSync(run.installedManifest)).toBe(true)
      for (const link of run.links) expect(fs.readlinkSync(link)).toBe('grok-0.2.112')
      expect(run.sent).toContainEqual(expect.objectContaining({ state: 'success' }))
    })
  }
})

// B03：Windows 上 Grok 是换三个文件（grok.exe、agent.exe、version.json）再核对装好的那份。换文件到核对完一直不许取消，
// 核对不过退回原来那三个文件；下载时已经回了「已取消」的，下载器就算把文件交回来也不再往下装。
describe('Windows Grok install commit', () => {
  const grokFiles = ['grok.exe', 'agent.exe', 'version.json']

  function grokFixture(existing = true) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-grok-commit-'))
    temporaryDirectories.push(root)
    const directory = path.join(root, 'download')
    const bin = path.join(root, 'bin')
    fs.mkdirSync(directory)
    fs.mkdirSync(bin)
    const binaryPath = path.join(directory, 'grok.exe')
    fs.writeFileSync(binaryPath, 'new')
    if (existing) for (const file of grokFiles) fs.writeFileSync(path.join(bin, file), 'old')
    const sha256Hex = createHash('sha256').update('new').digest('hex')
    const download: grokInstaller.DownloadedGrokBinary = {
      directory, binaryPath, version: '0.2.112', sourceUrl: 'https://example.invalid/grok.exe', size: 3, sha256Hex,
    }
    return { bin, download }
  }

  it.each(['permission', 'path', 'revoked', 'conflicting source'] as const)(
    'rolls back fresh Grok files on a workbench terminal failure (%s)', async failure => {
      const { bin, download } = grokFixture(false)
      const transfer = new AbortController()
      const realInstall = grokInstaller.installDownloadedGrokBinary
      vi.spyOn(grokInstaller, 'downloadLatestGrokBinary').mockResolvedValue(download)
      vi.spyOn(grokInstaller, 'installDownloadedGrokBinary').mockImplementation((item, options) => realInstall(item, {
        ...options, platform: 'win32', managedRoot: bin, protectInstallDirectory: false,
        verifyBinary: async (_provider, file) => ({ path: file, size: 3, sha256Hex: download.sha256Hex }),
      }))
      let verified = false
      const check = () => {
        if (verified && failure === 'permission') throw new Error('private')
      }
      const ensureWindowsUserPath = vi.fn<NonNullable<SystemServiceOptions['ensureWindowsUserPath']>>(async () => {
        if (failure === 'revoked') transfer.abort(new Error('登录状态已变化'))
        else throw new Error('private')
        return 'added' as const
      })
      const removeWindowsUserPath = vi.fn<NonNullable<SystemServiceOptions['removeWindowsUserPath']>>(async () => 'removed')
      const { service } = createService({
        inspectCliTool: async (_provider, _npm, _global, executable) => {
          if (!executable) return { status: { installed: false, version: null, path: null, installDirectory: null }, installation: null }
          verified = true
          return {
            status: { installed: true, path: executable, installDirectory: bin, version: download.version },
            installation: { commandPath: executable, installDirectory: bin, packageRoot: null, npmPrefix: null,
              source: failure === 'conflicting source' ? 'npm' : 'native' },
          }
        },
      }, { platform: 'win32', ensureWindowsUserPath, removeWindowsUserPath })
      const { target, sent } = rendererTarget()
      await expect(service.installWorkbenchCli('grok', target, check, undefined, transfer.signal)).rejects.toThrow(
        failure === 'permission' ? '当前无法继续安装' : failure === 'path' ? 'PATH' : failure === 'revoked' ? '登录状态已变化' : '验证失败',
      )
      expect(verified).toBe(true)
      expect(ensureWindowsUserPath).toHaveBeenCalledTimes(failure === 'path' || failure === 'revoked' ? 1 : 0)
      if (failure === 'path' || failure === 'revoked') {
        expect(removeWindowsUserPath).toHaveBeenCalledWith(bin, expect.any(String))
        expect(removeWindowsUserPath.mock.calls[0]).toEqual([bin, ensureWindowsUserPath.mock.calls[0][3]])
      } else {
        expect(removeWindowsUserPath).not.toHaveBeenCalled()
      }
      expect(fs.readdirSync(bin)).toEqual([])
      expect(sent).not.toContainEqual(expect.objectContaining({ state: 'success' }))
      expect(JSON.stringify(sent)).not.toContain('private')
    },
  )

  function startGrokInstall(options: {
    reportedVersion: string
    cancelAt?: 'download' | 'final-check'
  }) {
    const { bin, download } = grokFixture()
    const realInstall = grokInstaller.installDownloadedGrokBinary
    const handle: { service?: ReturnType<typeof createService>['service'] } = {}
    const cancelAnswers: boolean[] = []
    const downloadSpy = vi.spyOn(grokInstaller, 'downloadLatestGrokBinary').mockImplementation(async () => {
      // 客户在下载快完时点了取消，下载器还是在同一轮把文件交了回来。
      if (options.cancelAt === 'download') cancelAnswers.push(handle.service?.cancelCliInstall('grok').cancelled ?? false)
      return download
    })
    const installSpy = vi.spyOn(grokInstaller, 'installDownloadedGrokBinary').mockImplementation((item, installOptions) => realInstall(item, {
      ...installOptions,
      platform: 'win32',
      managedRoot: bin,
      protectInstallDirectory: false,
      verifyBinary: async (_provider, file) => ({ path: file, size: 3, sha256Hex: download.sha256Hex }),
    }))
    const { service } = createService({
      inspectCliTool: async (_provider, _npm, _global, executable) => ({
        status: { installed: true, path: executable ?? null, installDirectory: bin, version: executable ? options.reportedVersion : '0.2.111' },
        installation: executable ? { commandPath: executable, installDirectory: bin, packageRoot: null, npmPrefix: null, source: 'native' } : null,
      }),
    }, { platform: 'win32' })
    handle.service = service
    const events: InstallProgress[] = []
    const target: RendererMessageTarget = {
      isDestroyed: () => false,
      send: (_channel, payload) => {
        const progress = payload as InstallProgress
        events.push(progress)
        if (options.cancelAt === 'final-check' && progress.stage === 'final-check') {
          cancelAnswers.push(service.cancelCliInstall('grok').cancelled)
        }
      },
    }
    const job = service.installCli('grok', target)
    function oldFilesKept() {
      return grokFiles.every((file) => fs.readFileSync(path.join(bin, file), 'utf8') === 'old')
    }
    function restore() {
      downloadSpy.mockRestore()
      installSpy.mockRestore()
    }
    return { job, events, cancelAnswers, installSpy, oldFilesKept, restore }
  }

  it('refuses a cancel during the final check and finishes the install it already swapped in', async () => {
    const run = startGrokInstall({ reportedVersion: '0.2.112', cancelAt: 'final-check' })
    try {
      await run.job
      expect(run.cancelAnswers).toEqual([false])
      expect(run.oldFilesKept()).toBe(false)
      expect(run.events.filter((event) => event.state === 'success' || event.state === 'error').map((event) => event.state)).toEqual(['success'])
    } finally {
      run.restore()
    }
  })

  it('puts the previous three files back when the swapped-in copy fails the final check', async () => {
    const run = startGrokInstall({ reportedVersion: '0.2.111' })
    try {
      await expect(run.job).rejects.toThrow('验证失败')
      expect(run.oldFilesKept()).toBe(true)
    } finally {
      run.restore()
    }
  })

  it('stops before swapping when the cancel was accepted while the download handed its file back', async () => {
    const run = startGrokInstall({ reportedVersion: '0.2.112', cancelAt: 'download' })
    try {
      await expect(run.job).rejects.toThrow('已取消')
      expect(run.cancelAnswers).toEqual([true])
      expect(run.installSpy).not.toHaveBeenCalled()
      expect(run.oldFilesKept()).toBe(true)
    } finally {
      run.restore()
    }
  })
})
