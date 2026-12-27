import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AppSettingsStore } from './app-settings'
import { setPageNamesUi } from './ui-page-names'
import * as appx from './codex-desktop-appx'
import * as bucket from './desktop-package-bucket'
import * as windowsElevation from './windows-elevation'
import {
  createCodexDesktopService, probeCodexDesktopRunning, type CodexDesktopPackageProbe, type CodexDesktopServiceOptions,
} from './codex-desktop-service'
import { InstallationQueue, resolveInstallationQueueClaims } from './installation-queue'
import { scanPowerShell, unbalancedBracket } from './powershell-script-scan.test-support'

const processOutput = vi.fn<(script: string) => { stdout: string; stderr?: string }>()

vi.mock('node:child_process', async (original) => ({
  ...await original<typeof import('node:child_process')>(),
  execFile: (command: string, args: string[], _options: unknown, callback: (error: null, value: { stdout: string }) => void) => {
    const script = args.at(-1)
    if (command !== 'mock-inspection' || !script) throw new Error('Unexpected process')
    if (script.includes('Get-CimInstance')) return callback(null, processOutput(script))
    if (!script.includes('AppxManifest.xml')) throw new Error('Unexpected process')
    callback(null, { stdout: JSON.stringify({
      name: 'OpenAI.Codex', version: '26.915.1.0', architecture: 'neutral',
      publisher: 'CN=50BDFD77-8903-4850-9FFE-6E8522F64D5B', hasSignature: true,
    }) })
  },
}))

afterEach(() => {
  vi.restoreAllMocks()
  processOutput.mockReset()
})

const absent: CodexDesktopPackageProbe = { value: null, error: null, confirmedAbsent: true }
const installed: CodexDesktopPackageProbe = {
  source: 'current-user', error: null, confirmedAbsent: false,
  value: {
    name: 'OpenAI.Codex', version: '26.915.1.0', packageFullName: 'OpenAI.Codex_26.915.1.0_x64__test',
    packageFamilyName: 'OpenAI.Codex_test', installLocation: 'C:\\WindowsApps\\OpenAI.Codex_26.915.1.0_x64__test',
  },
}

function fixture(overrides: Partial<CodexDesktopServiceOptions> = {}) {
  const queue = new InstallationQueue({ claimsOf: resolveInstallationQueueClaims })
  const target = { isDestroyed: () => false, send: vi.fn() }
  const unexpected = vi.fn((): never => { throw new Error('Unexpected side effect') })
  const store = new AppSettingsStore('unused-settings.json')
  vi.spyOn(store, 'read').mockImplementation(unexpected)
  vi.spyOn(store, 'update').mockImplementation(unexpected)
  vi.spyOn(store, 'write').mockImplementation(unexpected)
  const detectMacosCodexApp = vi.fn<CodexDesktopServiceOptions['detectMacosCodexApp']>(
    async () => ({ app: null, detectionFailed: false, detectionError: null }),
  )
  const detectWindowsCodexPackage = vi.fn(async (): Promise<CodexDesktopPackageProbe> => absent)
  const probeDesktopRunning = vi.fn(async (): Promise<boolean | null> => false)
  const installMacosDesktopApp = vi.fn<NonNullable<CodexDesktopServiceOptions['installMacosDesktopApp']>>(async (options) => {
    await options.beforeNewInstall?.()
    options.assertNewInstallCurrent?.()
    options.onProgress?.({ phase: 'installing', message: '正在安装', percent: null })
    return { version: '26.915.1', path: '/Applications/ChatGPT.app' }
  })
  const assertInstallDiskSpace = vi.fn(async () => {})
  const downloadFetch = vi.fn<typeof fetch>(async () => { throw new Error('offline') })
  const executeCommand = vi.fn<CodexDesktopServiceOptions['executeCommand']>(async (spec) => ({
    executable: spec.executable, argv: [...spec.argv], exitCode: 0, signal: null,
    stdout: '', stderr: '', outputBytes: 0, durationMs: 1,
  }))
  const service = createCodexDesktopService({
    platform: 'darwin', architecture: 'arm64', getuid: () => 501, userHome: '/Users/tester',
    installationQueue: queue, store, codexEnv: {}, assertInstallDiskSpace, executeCommand, downloadFetch,
    detectMacosCodexApp, detectWindowsCodexPackage, probeDesktopRunning, installMacosDesktopApp,
    inspectStoreAvailability: async () => true,
    resolveStoreInstaller: async () => ({ executable: 'C:\\WindowsApps\\AppInstaller\\winget.exe', reason: null }),
    createInstallTemporaryDirectory: unexpected, inspectNativeProviderConfig: unexpected,
    spawnDetached: unexpected, activateCodexDesktop: unexpected, prepareStartupRoute: unexpected,
    ...overrides,
  })
  const check = vi.fn(async () => {})
  const install = (requestSignal?: AbortSignal) => service.installWorkbenchCodexDesktop(target, check, requestSignal)
  const phases = () => target.send.mock.calls.map(([, progress]) => progress.phase)
  return { service, queue, target, install, check, phases, unexpected, detectMacosCodexApp, detectWindowsCodexPackage,
    probeDesktopRunning, installMacosDesktopApp, assertInstallDiskSpace, executeCommand, downloadFetch }
}

function blockSetup(queue: InstallationQueue) {
  let release!: () => void
  const pending = queue.enqueue('runtime:node', () => new Promise<void>((resolve) => { release = resolve }))
  return async () => { release(); await pending }
}

function officialManifest() {
  return Response.json({
    schemaVersion: 1, buildVersion: '26.915.1.0', storeProductId: '9PLM9XGG6VKS', packageIdentity: 'OpenAI.Codex',
  })
}

function offlinePackageFixture(overrides: Partial<CodexDesktopServiceOptions> = {}) {
  vi.spyOn(windowsElevation, 'resolveWindowsPowerShellExecutable').mockReturnValue('mock-inspection')
  vi.spyOn(bucket, 'readDesktopBucketPackage').mockResolvedValue({
    id: 'codex-windows-x64', version: '26.915.1.0', url: 'https://example.invalid/mock.msix',
    bytes: 4, sha256: 'ab'.repeat(32), contentType: 'application/vnd.ms-appx',
  })
  vi.spyOn(bucket, 'downloadDesktopBucketPackage').mockImplementation(async (_release, destination) => {
    fs.writeFileSync(destination, 'mock')
    return { size: 4, sha256Base64: 'mock-digest' }
  })
  const add = vi.spyOn(appx, 'addCodexDesktopPackage').mockResolvedValue(undefined)
  const f = fixture({
    platform: 'win32', bucketDownloads: {},
    createInstallTemporaryDirectory: async () => fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-test-msix-')),
    ...overrides,
  })
  return { ...f, add }
}

describe('workbench Codex Desktop install only', () => {
  it('names the workbench retry button after an inconclusive running check', async () => {
    setPageNamesUi('1.0')
    try {
      const f = fixture({ platform: 'win32', probeDesktopRunning: async () => null })
      await expect(f.install()).rejects.toThrow(/检测未完成，请点击「重试」/)
      expect(f.downloadFetch).not.toHaveBeenCalled()
    } finally { setPageNamesUi('classic') }
  })

  it('requires an explicit empty process array without CIM errors for a workbench install', async () => {
    vi.spyOn(windowsElevation, 'resolveWindowsPowerShellExecutable').mockReturnValue('mock-inspection')
    const app = { ProcessId: 101, ExecutablePath: 'C:\\WindowsApps\\OpenAI.Codex_26.915.1.0_x64__test\\app\\ChatGPT.exe' }
    for (const stdout of ['', ' ', 'null', '{}', '[{}]', 'false', '[null]', 'malformed',
      JSON.stringify([{ ...app, ProcessId: 0 }]), JSON.stringify([{ ...app, ExecutablePath: 'unknown.exe' }])]) {
      processOutput.mockReturnValueOnce({ stdout })
      const f = fixture({ platform: 'win32', probeDesktopRunning: undefined })
      await expect(f.install()).rejects.toThrow('检测未完成')
      expect(f.assertInstallDiskSpace).not.toHaveBeenCalled()
      expect(f.executeCommand).not.toHaveBeenCalled()
    }
    processOutput.mockReturnValueOnce({ stdout: '[]', stderr: 'CIM error' })
    await expect(probeCodexDesktopRunning('win32', 'workbench')).resolves.toBeNull()
    processOutput.mockReturnValueOnce({ stdout: JSON.stringify([app]) })
    await expect(probeCodexDesktopRunning('win32', 'workbench')).resolves.toBe(true)
    processOutput.mockReturnValueOnce({ stdout: '[]' })
    await expect(probeCodexDesktopRunning('win32', 'workbench')).resolves.toBe(false)
    const script = processOutput.mock.calls.at(-1)![0]
    const scan = scanPowerShell(script)
    expect(scan.unterminated).toBe(false)
    expect(unbalancedBracket(scan.code)).toBeNull()
    expect(script).toContain("$ErrorActionPreference = 'Stop'")
    expect(script).toContain('Get-CimInstance -ClassName Win32_Process -Filter "SessionId=$currentSessionId" -ErrorAction Stop')
    expect(script).toContain('ConvertTo-Json -InputObject $items -Compress')
    processOutput.mockReturnValueOnce({ stdout: '' })
    await expect(probeCodexDesktopRunning('win32')).resolves.toBe(false)
  })

  it('waits for the real setup queue, then checks authorization before inspecting or installing', async () => {
    const f = fixture()
    const release = blockSetup(f.queue)
    const install = f.install()
    expect(f.phases()).toEqual(['queued'])
    expect(f.check).not.toHaveBeenCalled()
    f.check.mockRejectedValueOnce(new Error('安装已停用'))
    await release()
    await expect(install).rejects.toThrow('安装已停用')
    expect(f.check).toHaveBeenCalledTimes(1)
    expect(f.phases()).toEqual(['queued', 'downloading', 'error'])
    expect(f.detectMacosCodexApp).not.toHaveBeenCalled()
    expect(f.installMacosDesktopApp).not.toHaveBeenCalled()
    expect(f.unexpected).not.toHaveBeenCalled()
  })

  it('cancels while queued without authorizing or detecting, then permits a fresh install', async () => {
    const f = fixture()
    const release = blockSetup(f.queue)
    const install = f.install()
    expect(f.service.cancelCodexDesktopInstall().cancelled).toBe(true)
    await expect(install).rejects.toThrow('安装已取消')
    expect(f.check).not.toHaveBeenCalled()
    expect(f.detectMacosCodexApp).not.toHaveBeenCalled()
    expect(f.phases()).toEqual(['queued', 'error'])
    await release()
    await expect(f.install()).resolves.toBeUndefined()
    expect(f.installMacosDesktopApp).toHaveBeenCalledTimes(1)
    expect(f.installMacosDesktopApp.mock.calls[0][0].replace).toBeUndefined()
    expect(f.phases().slice(-2)).toEqual(['installing', 'completed'])
    expect(f.unexpected).not.toHaveBeenCalled()
  })

  it('never shares a classic update with an install-only request in either order', async () => {
    for (const classicFirst of [true, false]) {
      const f = fixture()
      const release = blockSetup(f.queue)
      const classic = () => f.service.installCodexDesktop(f.target, { update: true, closeRunning: true })
      const first = classicFirst ? classic() : f.install()
      await expect(classicFirst ? f.install() : classic()).rejects.toThrow('请勿重复操作')
      expect(f.service.cancelCodexDesktopInstall().cancelled).toBe(true)
      await expect(first).rejects.toThrow('安装已取消')
      await release()
      expect(f.installMacosDesktopApp).not.toHaveBeenCalled()
    }
  })

  it('does not reuse an authorization callback from another account or service sharing the same queue', async () => {
    const f = fixture()
    const other = fixture({ installationQueue: f.queue })
    const release = blockSetup(f.queue)
    const first = f.install()
    await expect(f.service.installWorkbenchCodexDesktop(f.target, vi.fn())).rejects.toThrow('请勿重复操作')
    await expect(other.install()).rejects.toThrow('请勿重复操作')
    expect(f.service.cancelCodexDesktopInstall().cancelled).toBe(true)
    await expect(first).rejects.toThrow('安装已取消')
    await release()
    expect(f.check).not.toHaveBeenCalled()
    expect(other.check).not.toHaveBeenCalled()
  })

  it('checks policy and current installation again before placing a downloaded app', async () => {
    const disabled = fixture()
    disabled.check.mockImplementation(async () => {
      if (disabled.installMacosDesktopApp.mock.calls.length) throw new Error('安装已停用')
    })
    await expect(disabled.install()).rejects.toThrow('安装已停用')
    expect(disabled.installMacosDesktopApp).toHaveBeenCalledOnce()
    expect(disabled.phases()).toEqual(['error'])

    const changed = fixture()
    changed.detectMacosCodexApp.mockResolvedValueOnce({ app: null, detectionFailed: false, detectionError: null })
      .mockResolvedValueOnce({
        app: { path: '/Applications/ChatGPT.app', version: '27.0', running: true }, detectionFailed: false, detectionError: null,
      })
    await expect(changed.install()).resolves.toBeUndefined()
    expect(changed.phases()).toEqual(['completed'])
    expect(changed.target.send).toHaveBeenCalledWith('desktop:codex-install-progress',
      expect.objectContaining({ message: expect.stringContaining('无需重复安装') }))
    expect(changed.unexpected).not.toHaveBeenCalled()
  })

  it('uses the post-queue installation state and never updates an existing app', async () => {
    const f = fixture()
    const release = blockSetup(f.queue)
    const first = f.install()
    const second = f.install()
    expect(f.detectMacosCodexApp).not.toHaveBeenCalled()
    f.detectMacosCodexApp.mockResolvedValue({
      app: { path: '/Applications/ChatGPT.app', version: null, running: true }, detectionFailed: false, detectionError: null,
    })
    await release()
    await Promise.all([first, second])
    expect(f.detectMacosCodexApp).toHaveBeenCalledTimes(1)
    expect(f.assertInstallDiskSpace).not.toHaveBeenCalled()
    expect(f.installMacosDesktopApp).not.toHaveBeenCalled()
    expect(f.downloadFetch).not.toHaveBeenCalled()
    expect(f.executeCommand).not.toHaveBeenCalled()
    expect(f.unexpected).not.toHaveBeenCalled()
    expect(f.phases().at(-1)).toBe('completed')
  })

  it('rejects failed or inconclusive detection and unsupported platforms before downloading', async () => {
    for (const options of [
      { platform: 'linux' }, { platform: 'win32', architecture: 'ia32' }, { platform: 'darwin', architecture: 'ia32' },
      { detectMacosCodexApp: async () => { throw new Error('failed') } },
      { detectMacosCodexApp: async () => ({ app: null, detectionFailed: true, detectionError: 'timeout' }) },
      { platform: 'win32', detectWindowsCodexPackage: async () => ({ value: null, error: 'timeout' }) },
      { platform: 'win32', detectWindowsCodexPackage: async () => ({ value: null, error: null, confirmedAbsent: false }) },
    ] satisfies Partial<CodexDesktopServiceOptions>[]) {
      const f = fixture(options)
      await expect(f.install()).rejects.toThrow(/检测未完成|不支持/)
      expect(f.assertInstallDiskSpace).not.toHaveBeenCalled()
      expect(f.installMacosDesktopApp).not.toHaveBeenCalled()
      expect(f.downloadFetch).not.toHaveBeenCalled()
      expect(f.unexpected).not.toHaveBeenCalled()
    }
  })

  it.each(['darwin', 'win32'] as const)('refuses running or unconfirmed processes on %s', async (platform) => {
    for (const running of [true, null]) {
      const f = fixture({ platform })
      f.probeDesktopRunning.mockResolvedValue(running)
      await expect(f.install()).rejects.toThrow(/正在运行|检测未完成/)
      expect(f.executeCommand).not.toHaveBeenCalled()
      expect(f.installMacosDesktopApp).not.toHaveBeenCalled()
      expect(f.downloadFetch).not.toHaveBeenCalled()
      expect(f.unexpected).not.toHaveBeenCalled()
    }
  })

  it('does not upgrade or close a registered Windows app', async () => {
    const f = fixture({ platform: 'win32' })
    f.detectWindowsCodexPackage.mockResolvedValue(installed)
    await expect(f.install()).resolves.toBeUndefined()
    expect(f.assertInstallDiskSpace).not.toHaveBeenCalled()
    expect(f.executeCommand).not.toHaveBeenCalled()
    expect(f.downloadFetch).not.toHaveBeenCalled()
    expect(f.unexpected).not.toHaveBeenCalled()
  })

  it('stops before launching the store when a Windows process appears during the download', async () => {
    const f = fixture({ platform: 'win32' })
    f.probeDesktopRunning.mockResolvedValueOnce(false).mockResolvedValueOnce(true)
    await expect(f.install()).rejects.toThrow('正在运行')
    expect(f.executeCommand).not.toHaveBeenCalled()
    expect(f.phases().at(-1)).toBe('error')
    expect(f.unexpected).not.toHaveBeenCalled()
  })

  it.each(['store', 'appx', 'mac'] as const)('stops %s if access is revoked during the final process probe', async (route) => {
    const offline = route === 'appx' ? offlinePackageFixture() : null
    const f = offline ?? fixture({ platform: route === 'mac' ? 'darwin' : 'win32' })
    let revoked = false
    f.check.mockImplementation(async () => {
      if (revoked) throw new Error('安装已停用')
    })
    f.probeDesktopRunning.mockResolvedValueOnce(false).mockImplementationOnce(async () => {
      revoked = true
      return false
    })
    f.detectWindowsCodexPackage.mockImplementation(async () =>
      f.executeCommand.mock.calls.length || offline?.add.mock.calls.length ? installed : absent)
    await expect(f.install()).rejects.toThrow('安装已停用')
    expect(f.probeDesktopRunning).toHaveBeenCalledTimes(2)
    if (offline) expect(offline.add).not.toHaveBeenCalled()
    expect(f.executeCommand).not.toHaveBeenCalled()
    expect(f.phases()).not.toContain('installing')
    expect(f.phases().at(-1)).toBe('error')
    expect(f.unexpected).not.toHaveBeenCalled()
  })

  it('checks the live target after reporting progress and immediately before handing off an MSIX', async () => {
    const f = offlinePackageFixture()
    f.target.send.mockImplementation((_channel, event) => {
      if (event.phase === 'installing') f.target.isDestroyed = () => true
    })
    f.detectWindowsCodexPackage.mockImplementation(async () => f.add.mock.calls.length ? installed : absent)
    await expect(f.install()).rejects.toThrow('登录状态已变化')
    expect(f.add).not.toHaveBeenCalled()
    expect(f.executeCommand).not.toHaveBeenCalled()
    expect(f.phases()).not.toContain('completed')
  })

  it('does not launch the store if the delivery target expires as the final check returns', async () => {
    const f = fixture({ platform: 'win32' })
    let requestsBeforeExpiry = 0
    f.probeDesktopRunning.mockResolvedValueOnce(false).mockImplementationOnce(async () => {
      f.check.mockImplementationOnce(async () => {
        // 商店准备阶段已经问过版本清单，失效后不允许再换来源。
        requestsBeforeExpiry = f.downloadFetch.mock.calls.length
        f.target.isDestroyed = () => true
      })
      return false
    })
    await expect(f.install()).rejects.toThrow('登录状态已变化')
    expect(f.executeCommand).not.toHaveBeenCalled()
    expect(f.downloadFetch).toHaveBeenCalledTimes(requestsBeforeExpiry)
  })

  it('checks the live target again after announcing the UAC retry', async () => {
    const f = offlinePackageFixture()
    const elevate = vi.fn()
    f.target.send.mockImplementation((_channel, event) => {
      if (event.message.includes('Windows PowerShell')) f.target.isDestroyed = () => true
    })
    f.add.mockImplementationOnce(async (_file, options) => {
      await options.beforeElevation?.()
      options.onElevationRequired?.()
      elevate()
    })
    await expect(f.install()).rejects.toThrow('登录状态已变化')
    expect(elevate).not.toHaveBeenCalled()
    expect(f.executeCommand).not.toHaveBeenCalled()
    expect(f.downloadFetch).not.toHaveBeenCalled()
  })

  it('checks the live target at the last synchronous Mac placement boundary', async () => {
    const f = fixture()
    f.installMacosDesktopApp.mockImplementationOnce(async (options) => {
      await options.beforeNewInstall?.()
      f.target.isDestroyed = () => true
      options.assertNewInstallCurrent?.()
      return { version: '26.915.1', path: '/Applications/ChatGPT.app' }
    })
    await expect(f.install()).rejects.toThrow('登录状态已变化')
    expect(f.phases()).not.toContain('completed')
  })

  it('limits the Mac staging exclusion to the placement probe for this install', async () => {
    const f = fixture()
    const stagedBundlePath = '/Users/tester/Library/Application Support/Xingmang/DesktopApps/staging-aXY123/extract/ChatGPT.app'
    f.installMacosDesktopApp.mockImplementationOnce(async (options) => {
      await options.beforeNewInstall?.(stagedBundlePath)
      return { version: '26.915.1', path: '/Applications/ChatGPT.app' }
    })
    await expect(f.install()).resolves.toBeUndefined()
    expect(f.detectMacosCodexApp.mock.calls[0][0]).toBeUndefined()
    expect(f.detectMacosCodexApp.mock.calls[1][0]).toEqual({ stagedBundlePath })
    expect(f.phases().at(-1)).toBe('completed')
  })

  it.each(['revoked', 'installed', 'running'] as const)('stops before the AppX retry when %s during the normal attempt', async (change) => {
    const f = offlinePackageFixture()
    const elevate = vi.fn()
    f.add.mockImplementationOnce(async (_path, options) => {
      if (change === 'revoked') f.check.mockRejectedValueOnce(new Error('安装已停用'))
      if (change === 'running') f.probeDesktopRunning.mockResolvedValueOnce(true)
      if (change === 'installed') f.detectWindowsCodexPackage.mockResolvedValueOnce(installed)
      await options.beforeElevation?.()
      elevate()
    })
    f.detectWindowsCodexPackage.mockImplementation(async () => elevate.mock.calls.length ? installed : absent)
    if (change === 'installed') {
      await expect(f.install()).resolves.toBeUndefined()
      expect(f.target.send).toHaveBeenCalledWith('desktop:codex-install-progress',
        expect.objectContaining({ message: expect.stringContaining('无需重复安装') }))
    } else {
      await expect(f.install()).rejects.toThrow(change === 'revoked' ? '安装已停用' : '正在运行')
    }
    expect(f.add).toHaveBeenCalledTimes(1)
    expect(elevate).not.toHaveBeenCalled()
    expect(f.executeCommand).not.toHaveBeenCalled()
    expect(f.downloadFetch).not.toHaveBeenCalled()
  })

  it('checks Windows registration after the store exits and never trusts the exit code alone', async () => {
    const f = fixture({ platform: 'win32' })
    f.detectWindowsCodexPackage.mockImplementation(async () => f.executeCommand.mock.calls.length ? installed : absent)
    await expect(f.install()).resolves.toBeUndefined()
    expect(f.executeCommand).toHaveBeenCalledTimes(1)
    expect(f.executeCommand.mock.calls[0][0].argv).toContain('--no-upgrade')
    expect(f.phases().at(-1)).toBe('completed')
    expect(f.unexpected).not.toHaveBeenCalled()

    const failed = fixture({ platform: 'win32' })
    failed.detectWindowsCodexPackage.mockImplementation(async () => failed.executeCommand.mock.calls.length
      ? { value: null, error: 'timeout' } : absent)
    await expect(failed.install()).rejects.toThrow('检测未完成')
    expect(failed.phases()).not.toContain('completed')
    expect(failed.unexpected).not.toHaveBeenCalled()
  })

  it('forbids AppX shutdown and requires a verified package after offline installation', async () => {
    const f = offlinePackageFixture()
    f.detectWindowsCodexPackage.mockImplementation(async () => f.add.mock.calls.length ? installed : absent)
    await expect(f.install()).resolves.toBeUndefined()
    expect(f.add).toHaveBeenCalledExactlyOnceWith(expect.any(String), expect.objectContaining({
      forbidShutdown: true, contentLength: 4, sha256Base64: 'mock-digest',
    }))
    expect(f.phases()).not.toContain('closing')
    expect(f.phases().at(-1)).toBe('completed')
    expect(f.target.send).toHaveBeenCalledWith('desktop:codex-install-progress',
      expect.objectContaining({ message: 'Codex 桌面端 26.915.1.0 已安装完成' }))
    expect(f.downloadFetch).not.toHaveBeenCalled()
    expect(f.executeCommand).not.toHaveBeenCalled()
    expect(f.unexpected).not.toHaveBeenCalled()
  })

  it('does not retry an uncertain AppX result via a second installer', async () => {
    const f = offlinePackageFixture()
    f.detectWindowsCodexPackage.mockImplementation(async () => f.add.mock.calls.length ? { value: null, error: 'timeout' } : absent)
    await expect(f.install()).rejects.toThrow('检测未完成')
    expect(f.add).toHaveBeenCalledTimes(1)
    expect(f.phases()).not.toContain('completed')
    expect(f.downloadFetch).not.toHaveBeenCalled()
    expect(f.executeCommand).not.toHaveBeenCalled()
  })

  it('does not switch to the store if the install gate closes during the offline download', async () => {
    const f = offlinePackageFixture()
    f.check.mockImplementation(async () => {
      if (vi.mocked(bucket.downloadDesktopBucketPackage).mock.calls.length) throw new Error('安装已停用')
    })
    await expect(f.install()).rejects.toThrow('安装已停用')
    expect(bucket.downloadDesktopBucketPackage).toHaveBeenCalledOnce()
    expect(f.add).not.toHaveBeenCalled()
    expect(f.downloadFetch).not.toHaveBeenCalled()
    expect(f.executeCommand).not.toHaveBeenCalled()
  })

  it('stops a queued request on account change without consuming a new authorization', async () => {
    const f = fixture()
    const release = blockSetup(f.queue)
    const owner = new AbortController()
    const install = f.install(owner.signal)
    const changed = new Error('登录状态已变化')
    owner.abort(changed)
    const pending = f.queue.snapshot().pendingKeys
    await release()
    await expect(install).rejects.toBe(changed)
    expect(pending).toEqual([])
    expect(f.check).not.toHaveBeenCalled()
    expect(f.installMacosDesktopApp).not.toHaveBeenCalled()
  })

  it('does not start another manifest probe if the gate closes when the bucket fails', async () => {
    const fallback = vi.fn()
    const f = offlinePackageFixture({ bucketDownloads: { onFallback: fallback } })
    vi.mocked(bucket.readDesktopBucketPackage).mockRejectedValueOnce(new Error('offline'))
    fallback.mockImplementation(() => f.check.mockRejectedValueOnce(new Error('安装已停用')))
    await expect(f.install()).rejects.toThrow('安装已停用')
    expect(bucket.readDesktopBucketPackage).toHaveBeenCalledOnce()
    expect(f.downloadFetch).not.toHaveBeenCalled()
    expect(f.executeCommand).not.toHaveBeenCalled()
    expect(f.add).not.toHaveBeenCalled()
  })

  it.each(['missing', 'failed'] as const)('rechecks before switching from a %s store to the official package', async (store) => {
    const route = vi.fn()
    const f = fixture({
      platform: 'win32', inspectStoreAvailability: async () => store !== 'missing',
      withDownloadRoute: async (operation) => { route(); return operation() },
    })
    f.check.mockImplementation(async () => {
      if (store === 'missing' ? f.downloadFetch.mock.calls.length : f.executeCommand.mock.calls.length) throw new Error('安装已停用')
    })
    await expect(f.install()).rejects.toThrow('安装已停用')
    expect(f.executeCommand).toHaveBeenCalledTimes(store === 'missing' ? 0 : 1)
    expect(f.downloadFetch).toHaveBeenCalledOnce()
    expect(f.unexpected).not.toHaveBeenCalled()
    expect(route).not.toHaveBeenCalled()
  })

  it.each(['directory', 'route', 'manifest'] as const)('rechecks the official download after preparing the %s', async (stage) => {
    const route = vi.fn()
    let revoked = false
    const f = fixture({
      platform: 'win32', inspectStoreAvailability: async () => false,
      createInstallTemporaryDirectory: async () => {
        if (stage === 'directory') revoked = true
        return fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-test-msix-'))
      },
      withDownloadRoute: async (operation) => {
        route()
        if (stage === 'route') revoked = true
        return operation()
      },
    })
    f.check.mockImplementation(async () => { if (revoked) throw new Error('安装已停用') })
    f.downloadFetch.mockRejectedValueOnce(new Error('offline')).mockImplementationOnce(async () => {
      if (stage === 'manifest') revoked = true
      return officialManifest()
    })
    await expect(f.install()).rejects.toThrow('安装已停用')
    expect(route).toHaveBeenCalledTimes(stage === 'directory' ? 0 : 1)
    expect(f.downloadFetch).toHaveBeenCalledTimes(stage === 'manifest' ? 2 : 1)
    expect(f.executeCommand).not.toHaveBeenCalled()
  })

  it.each(['closed', 'revoked'] as const)('does not reenter a stale bucket after the official route when %s', async (reason) => {
    let readsBeforeExpiry = 0
    const f = offlinePackageFixture({
      inspectStoreAvailability: async () => false,
      withDownloadRoute: async () => {
        readsBeforeExpiry = vi.mocked(bucket.readDesktopBucketPackage).mock.calls.length
        if (reason === 'closed') f.target.isDestroyed = () => true
        else f.check.mockRejectedValueOnce(new Error('登录状态已变化'))
        throw new Error('offline')
      },
    })
    vi.mocked(bucket.readDesktopBucketPackage).mockRejectedValue(new bucket.DesktopBucketIndexStaleError(undefined))
    await expect(f.install()).rejects.toThrow('登录状态已变化')
    expect(readsBeforeExpiry).toBeGreaterThan(0)
    expect(bucket.readDesktopBucketPackage).toHaveBeenCalledTimes(readsBeforeExpiry)
    expect(f.add).not.toHaveBeenCalled()
  })

  it('aborts a pending official manifest on request expiry without trying the store', async () => {
    const owner = new AbortController()
    const changed = new Error('登录状态已变化')
    const f = fixture({ platform: 'win32' })
    f.downloadFetch.mockImplementationOnce(async () => {
      owner.abort(changed)
      throw new Error('offline')
    })
    await expect(f.install(owner.signal)).rejects.toBe(changed)
    expect(f.downloadFetch.mock.calls[0][1]?.signal?.aborted).toBe(true)
    expect(f.executeCommand).not.toHaveBeenCalled()
    expect(f.unexpected).not.toHaveBeenCalled()
  })

  it('aborts an active MSIX body on account change without resuming or installing it', async () => {
    const owner = new AbortController()
    const changed = new Error('登录状态已变化')
    const f = fixture({
      platform: 'win32', inspectStoreAvailability: async () => false,
      createInstallTemporaryDirectory: async () => fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-test-msix-')),
    })
    f.downloadFetch.mockResolvedValueOnce(officialManifest()).mockResolvedValueOnce(new Response(Buffer.alloc(256 * 1024), {
      headers: { 'Content-Type': 'application/vnd.ms-appx', 'Content-Length': String(10 * 1024 * 1024) },
    }))
    f.target.send.mockImplementation((_channel, event) => {
      if (event.phase === 'downloading' && event.percent > 0) owner.abort(changed)
    })
    await expect(f.install(owner.signal)).rejects.toBe(changed)
    expect(f.downloadFetch).toHaveBeenCalledTimes(2)
    expect(f.downloadFetch.mock.calls[1][1]?.signal?.aborted).toBe(true)
    expect(f.phases()).not.toContain('installing')
    expect(f.executeCommand).not.toHaveBeenCalled()
  })

  it('passes request lifetime and download authorization to Mac installation', async () => {
    const f = fixture()
    const owner = new AbortController()
    const changed = new Error('登录状态已变化')
    f.installMacosDesktopApp.mockImplementationOnce(async (options) => {
      owner.abort(changed)
      await options.beforeDownload?.()
      return { version: '26.915.1', path: '/Applications/ChatGPT.app' }
    })
    await expect(f.install(owner.signal)).rejects.toBe(changed)
    const options = f.installMacosDesktopApp.mock.calls[0][0]
    expect(options.signal?.aborted).toBe(true)
    expect(options.beforeDownload).toBeTypeOf('function')
    expect(f.phases()).not.toContain('completed')
  })

  it('checks Mac download authorization without scanning its own unpacked staging bundle on every request', async () => {
    const f = fixture()
    let checks = 0
    f.installMacosDesktopApp.mockImplementationOnce(async (options) => {
      const initial = f.check.mock.calls.length
      await options.beforeDownload?.()
      await options.beforeDownload?.()
      checks = f.check.mock.calls.length - initial
      return { version: '26.915.1', path: '/Applications/ChatGPT.app' }
    })
    await expect(f.install()).resolves.toBeUndefined()
    expect(checks).toBeGreaterThanOrEqual(2)
    expect(f.detectMacosCodexApp).toHaveBeenCalledOnce()
    expect(f.probeDesktopRunning).toHaveBeenCalledOnce()
  })

  it('checks every bucket request and does not retry after a denied request', async () => {
    const fallback = vi.fn()
    const f = offlinePackageFixture({ bucketDownloads: { onFallback: fallback } })
    const denied = new Error('安装已停用')
    vi.mocked(bucket.downloadDesktopBucketPackage).mockImplementationOnce(async (_release, _destination, options) => {
      const url = 'https://example.invalid/mock.msix'
      await options.fetch(url, { signal: options.signal })
      f.check.mockRejectedValueOnce(denied)
      await options.fetch(url, { signal: options.signal, headers: { Range: 'bytes=1-' } })
      throw new Error('unexpected retry')
    })
    f.downloadFetch.mockResolvedValueOnce(new Response(null, { status: 200 }))
    await expect(f.install()).rejects.toBe(denied)
    expect(f.downloadFetch).toHaveBeenCalledOnce()
    expect(fallback).not.toHaveBeenCalled()
    expect(f.executeCommand).not.toHaveBeenCalled()
    expect(f.add).not.toHaveBeenCalled()
  })

  it('does not switch sources when the app starts running after the store exits', async () => {
    const f = fixture({ platform: 'win32' })
    f.probeDesktopRunning.mockImplementation(async () => f.executeCommand.mock.calls.length > 0)
    await expect(f.install()).rejects.toThrow('正在运行')
    expect(f.executeCommand).toHaveBeenCalledOnce()
    expect(f.downloadFetch).toHaveBeenCalledOnce()
    expect(f.unexpected).not.toHaveBeenCalled()
  })

  it.each(['store', 'appx'] as const)('retains the last authorization check after preparing the %s installer', async (route) => {
    const offline = route === 'appx' ? offlinePackageFixture() : undefined
    const resolveStoreInstaller = vi.fn(async () => ({ executable: 'C:\\WindowsApps\\AppInstaller\\winget.exe', reason: null }))
    const f = offline ?? fixture({ platform: 'win32', resolveStoreInstaller })
    const denied = new Error('安装已停用')
    f.probeDesktopRunning.mockImplementation(async () => {
      const ready = offline ? vi.mocked(bucket.downloadDesktopBucketPackage).mock.calls.length : resolveStoreInstaller.mock.calls.length
      if (ready) f.check.mockRejectedValueOnce(denied)
      return false
    })
    await expect(f.install()).rejects.toBe(denied)
    if (offline) expect(offline.add).not.toHaveBeenCalled()
    expect(f.executeCommand).not.toHaveBeenCalled()
    expect(f.phases()).not.toContain('installing')
  })
})
