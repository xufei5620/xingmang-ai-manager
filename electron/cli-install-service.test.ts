import { createHash } from 'node:crypto'
import fs from 'node:fs'
import * as grok from './grok-installer'
import type { InstallProgress } from './ipc-contract'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AppSettingsStore } from './app-settings'
import { createCliInstallService, type CliInstallServiceDependencies } from './cli-install-service'
import type { RendererMessageTarget, SystemServiceOptions, ToolStatus } from './system-service'
import { createServiceContext } from './system-service-context'

// #1070 第 2 步把装命令行工具那一整段搬成了 createCliInstallService。装的全过程仍由 system-service 的测试经
// createSystemService 覆盖；这里钉住搬家新接上的那几处：传进来的 inspectCliTool 真的被用来挡住官方安装器
// 管的那份，同一个工具排队时换版本照旧被拒，没在装时取消照旧说没在装。

const temporaryDirectories: string[] = []

afterEach(() => {
  vi.unstubAllEnvs()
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
  // Keep the managed CLI directory on the same real volume as this simulated Linux installation.
  vi.stubEnv('XDG_DATA_HOME', root)
  const store = new AppSettingsStore(path.join(root, 'settings.json'), root)
  const context = createServiceContext(store, {
    platform: 'linux',
    windowsExecutionMode: 'same-user',
    managerDataDirectory: root,
    providerRoots: { userHome: path.join(root, 'home'), codexHome: path.join(root, 'codex') },
    findExecutable: async () => null,
    registryFetch: async () => { throw new Error('unexpected registry request') },
    downloadFetch: async () => { throw new Error('unexpected download') },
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
  it('rejects a switch when Claude no longer belongs to the native installer', async () => {
    const { service } = createService({ inspectCliTool: async () => ({
      status: { ...nativeClaude().status, installSource: 'npm' }, installation: null,
    }) })
    await expect(service.installCli('claude', rendererTarget().target, '2.1.277', vi.fn())).rejects.toThrow('安装来源已变化')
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

describe('Windows Grok commit boundary', () => {
  it.each(['download', 'repeated download cancel', 'install', 'final-check', 'wrong version'] as const)('keeps the result consistent at %s', async (at) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-commit-'))
    temporaryDirectories.push(root)
    const directory = path.join(root, 'download')
    const bin = path.join(root, 'bin')
    fs.mkdirSync(directory)
    fs.mkdirSync(bin)
    const binaryPath = path.join(directory, 'grok.exe')
    fs.writeFileSync(binaryPath, 'new')
    for (const file of ['grok.exe', 'agent.exe', 'version.json']) fs.writeFileSync(path.join(bin, file), 'old')
    const sha256Hex = createHash('sha256').update('new').digest('hex')
    const realInstall = grok.installDownloadedGrokBinary
    const repeated = at === 'repeated download cancel'
    const abort = vi.fn()
    const download = vi.spyOn(grok, 'downloadLatestGrokBinary').mockImplementation(async (options) => {
      if (repeated) {
        options?.signal?.addEventListener('abort', abort)
        // 第二个进度在取消前已排队。两次都实际请求取消，下载器仍在同一轮交回文件。
        options?.onProgress?.({ percent: 50, transferred: 1, total: 2 })
        options?.onProgress?.({ percent: 100, transferred: 2, total: 2 })
      }
      if (at === 'download') expect(service.cancelCliInstall('grok').cancelled).toBe(true)
      return { directory, binaryPath, version: '0.2.112', sourceUrl: 'https://example.invalid', size: 3, sha256Hex }
    })
    const commit = vi.spyOn(grok, 'installDownloadedGrokBinary').mockImplementation((item, options) => realInstall(item, {
      ...options, platform: 'win32', managedRoot: bin, protectInstallDirectory: false,
      verifyBinary: async (_provider, file) => ({ path: file, size: 3, sha256Hex }),
    }))
    const { service } = createService({ inspectCliTool: async (_provider, _npm, _global, executable) => ({
      status: { installed: true, path: executable ?? null, installDirectory: bin, version: !executable || at === 'wrong version' ? '0.2.111' : '0.2.112' },
      installation: executable ? { commandPath: executable, installDirectory: bin, packageRoot: null, npmPrefix: null, source: 'native' } : null,
    }) }, { platform: 'win32', ensureWindowsUserPath: vi.fn(async () => 'present' as const) })
    const events: InstallProgress[] = []
    const cancellations: boolean[] = []
    try {
      const job = service.installCli('grok', { isDestroyed: () => false, send: (_channel, data) => {
        const progress = data as InstallProgress
        events.push(progress)
        if ((repeated && progress.stage === 'download' && progress.percent !== undefined)
          || (at !== 'download' && progress.stage === at)) cancellations.push(service.cancelCliInstall('grok').cancelled)
      } })
      if (at === 'download' || repeated) await expect(job).rejects.toThrow('已取消')
      else if (at === 'wrong version') await expect(job).rejects.toThrow('验证失败')
      else await job
      for (const event of events.filter(item => item.stage === 'install' || item.stage === 'final-check')) expect(event.cancellable).toBe(false)
      if (repeated) {
        expect(cancellations).toEqual([true, true])
        expect(abort).toHaveBeenCalledTimes(1)
        expect(service.cancelCliInstall('grok').cancelled).toBe(false)
        expect(fs.existsSync(directory)).toBe(false)
      } else expect(cancellations).toEqual(at === 'install' || at === 'final-check' ? [false] : [])
      expect(download).toHaveBeenCalledTimes(1)
      expect(commit).toHaveBeenCalledTimes(at === 'download' || repeated ? 0 : 1)
      const ok = at === 'install' || at === 'final-check'
      expect(events.filter(item => item.state === 'success' || item.state === 'error').map(item => item.state)).toEqual([ok ? 'success' : 'error'])
      for (const file of ['grok.exe', 'agent.exe', 'version.json']) {
        expect(fs.readFileSync(path.join(bin, file), 'utf8')).toContain(ok ? file === 'version.json' ? '0.2.112' : 'new' : 'old')
      }
    } finally {
      commit.mockRestore()
      download.mockRestore()
    }
  })
})
