import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AppSettingsStore } from './app-settings'
import { cliCatalog } from './catalog'
import * as nativePackage from './cli-native-package'
import { createCliInstallService, type CliInstallServiceDependencies } from './cli-install-service'
import { resolveCliInstallVersion } from './cli-verified-versions'
import * as grokInstaller from './grok-installer'
import { InstallCancelledError } from './install-cancellation'
import type { InstallProgress } from './ipc-contract'
import * as linuxGrok from './linux-grok'
import * as darwinGrok from './macos-grok'
import * as managedCli from './managed-cli'
import type { RendererMessageTarget, SystemServiceOptions, ToolStatus } from './system-service'
import { createServiceContext, type ServiceContext } from './system-service-context'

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
    verified(): void
    assertAllowed(): Promise<void>
    prepare(): Promise<void>
  }

  function startInstall(
    provider: 'codex' | 'grok', platform: 'darwin' | 'linux',
    scenario: 'verify' | 'finish' | WorkbenchChecks, blockRollback = false,
  ) {
    const workbench = typeof scenario === 'object' ? scenario : undefined
    const cancelAt = typeof scenario === 'string' ? scenario : undefined
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-npm-commit-'))
    temporaryDirectories.push(root)
    const prefix = path.join(root, 'active')
    fs.mkdirSync(prefix)
    vi.spyOn(os, 'homedir').mockReturnValue(root)
    vi.spyOn(managedCli, 'ensureManagedNpmLayout').mockResolvedValue({ prefix, cacheRoot: root, userConfig: path.join(root, 'npmrc') })
    const name = cliCatalog[provider].packageName
    const version = workbench ? resolveCliInstallVersion(provider).version : '0.2.112'
    const integrity = `sha512-${Buffer.alloc(64, 0x31).toString('base64')}`
    const installedManifest = path.join(prefix, 'lib', 'node_modules', ...name.split('/'), 'package.json')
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
    const finish = vi.fn(async () => {
      if (cancelAt === 'finish') cancel()
      if (workbench) await workbench.prepare()
    })
    const { service, takeBackUnreadableCodexModelCatalog } = createService({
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
      findExecutable: async (command) => command === 'npm' ? path.join(root, 'npm') : null,
      registryFetch: async () => new Response(JSON.stringify({ name, version, dist: { integrity } })),
      runCommand: async (spec, options) => {
        if (spec.argv.includes('--offline')) pointLinksTo(version)
        if (spec.argv.includes('--package-lock-only') && options?.cwd) {
          const packages = { '': { dependencies: { [name]: version } }, [`node_modules/${name}`]: { version, integrity } }
          fs.writeFileSync(path.join(options.cwd, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages }))
        }
        const staged = spec.argv.find((arg) => arg.startsWith('--prefix='))?.slice('--prefix='.length)
        if (staged && spec.argv.includes('--global')) {
          const dir = path.join(staged, 'lib', 'node_modules', ...name.split('/'))
          fs.mkdirSync(dir, { recursive: true })
          fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name, version }))
        }
        return { executable: spec.executable, argv: [...spec.argv], exitCode: 0, signal: null, stdout: '', stderr: '', outputBytes: 0, durationMs: 1 }
      },
    }, (context) => {
      context.preferredNodeDirectories = async () => []
      context.resolveServiceNpmGlobalRoot = async () => null
      context.createInstallTemporaryDirectory = () => fs.promises.mkdtemp(path.join(root, 'transaction-'))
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
    } else {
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
      ? service.installWorkbenchCli(provider, target, workbench.assertAllowed)
      : service.installCli(provider, target, version)
    return { job, cancelAnswers, finish, installedManifest, links, sent, takeBackUnreadableCodexModelCatalog }
  }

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
    expect(run.finish).toHaveBeenCalledWith(expect.objectContaining({ provider: 'codex' }), 'install', expect.any(Function))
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
    expect(JSON.stringify(run.sent)).not.toContain('/fixture/private')
    expect(run.sent).not.toContainEqual(expect.objectContaining({ state: 'success' }))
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

  function grokFixture() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-grok-commit-'))
    temporaryDirectories.push(root)
    const directory = path.join(root, 'download')
    const bin = path.join(root, 'bin')
    fs.mkdirSync(directory)
    fs.mkdirSync(bin)
    const binaryPath = path.join(directory, 'grok.exe')
    fs.writeFileSync(binaryPath, 'new')
    for (const file of grokFiles) fs.writeFileSync(path.join(bin, file), 'old')
    const sha256Hex = createHash('sha256').update('new').digest('hex')
    const download: grokInstaller.DownloadedGrokBinary = {
      directory, binaryPath, version: '0.2.112', sourceUrl: 'https://example.invalid/grok.exe', size: 3, sha256Hex,
    }
    return { bin, download }
  }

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
