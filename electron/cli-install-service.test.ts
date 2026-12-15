import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AppSettingsStore } from './app-settings'
import { createCliInstallService, type CliInstallServiceDependencies } from './cli-install-service'
import * as grokInstaller from './grok-installer'
import type { InstallProgress } from './ipc-contract'
import type { RendererMessageTarget, SystemServiceOptions, ToolStatus } from './system-service'
import { createServiceContext } from './system-service-context'

// #1070 第 2 步把装命令行工具那一整段搬成了 createCliInstallService。装的全过程仍由 system-service 的测试经
// createSystemService 覆盖；这里钉住搬家新接上的那几处：传进来的 inspectCliTool 真的被用来挡住官方安装器
// 管的那份，同一个工具排队时换版本照旧被拒，没在装时取消照旧说没在装。

const temporaryDirectories: string[] = []

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) fs.rmSync(directory, { recursive: true, force: true })
})

function nativeClaude(): { status: ToolStatus; installation: null } {
  return {
    status: { installed: true, version: '2.1.277', path: '/opt/claude/bin/claude', installDirectory: '/opt/claude', installSource: 'native' },
    installation: null,
  }
}

function createService(dependencies: Partial<CliInstallServiceDependencies> = {}, options: SystemServiceOptions = {}) {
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
