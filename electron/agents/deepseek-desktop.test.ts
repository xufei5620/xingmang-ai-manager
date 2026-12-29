import fc from 'fast-check'
import { describe, expect, it, vi } from 'vitest'
import type { runCommand } from '../command-runner'
import { createDeepSeekDesktop } from './deepseek-desktop'
import type { withDeepSeekDesktopDownload } from './deepseek-desktop-download'
import { InstallationQueue, resolveInstallationQueueClaims } from '../installation-queue'

const powershell = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
const explorer = 'C:\\Windows\\explorer.exe'
const signed = {
  tool: 'deepseekDesktop', path: 'D:\\应用 & Tools\\DeepSeek Harness.exe', version: '0.4.0-rc.2',
  signatureSubject: 'CN="Hangzhou DeepSeek Artificial Intelligence Co., Ltd.", O="Hangzhou DeepSeek Artificial Intelligence Co., Ltd.", C=CN',
  signatureStatus: 'Valid',
}

function fixture(overrides: Partial<Parameters<typeof createDeepSeekDesktop>[0]> = {}) {
  let records: object[] = [signed]
  let plist = { CFBundleIdentifier: 'com.deepseek.dsh', CFBundleExecutable: 'DeepSeek Harness', CFBundleShortVersionString: '0.4.0-rc.2' }
  const execute = vi.fn<typeof runCommand>(async spec => {
    const stdout = spec.executable === powershell ? JSON.stringify({ clients: records, errors: {} })
      : spec.executable === '/usr/bin/plutil' ? JSON.stringify(plist) : ''
    return { executable: spec.executable, argv: [...spec.argv], exitCode: 0, signal: null, stdout, stderr: '', outputBytes: stdout.length, durationMs: 1 }
  })
  const enqueue = vi.fn(async (run: () => Promise<void>) => run())
  const launch = vi.fn(async () => {})
  const verifyPath = vi.fn(async (candidate: string) => candidate)
  const queue = new InstallationQueue({ claimsOf: resolveInstallationQueueClaims })
  const service = createDeepSeekDesktop({
    platform: 'win32', architecture: 'x64', windowsProcessor: async () => 'x64', userHome: '/Users/test', getuid: () => 501,
    runCommand: execute, resolvePowerShellExecutable: () => powershell, resolveExplorerExecutable: () => explorer,
    resolveMachinePaths: () => ({
      systemRoot: 'C:\\Windows', system32: 'C:\\Windows\\System32', programFiles: 'C:\\Program Files',
      programFilesX86: 'C:\\Program Files (x86)', programData: 'C:\\ProgramData',
    }),
    env: { NODE_OPTIONS: 'untrusted' }, verifyPath, launchProcess: launch, enqueue,
    windowsExecutionMode: 'same-user',
    enqueueChange: (action, run, entry) => queue.enqueue(`desktop:deepseek:${action}`, () => run(vi.fn()), entry),
    lstatPath: async () => ({ dev: 1, ino: 2, mtimeMs: 0, size: 140, isFile: () => true }),
    ...overrides,
  })
  return {
    service, execute, launch, enqueue, verifyPath, queue,
    inventory(values: object[]) { records = values },
    updatePlist(values: Partial<typeof plist>) { plist = { ...plist, ...values } },
  }
}

function changeRequest() {
  const stop = new AbortController()
  return { stop, signal: stop.signal, assertCurrent: vi.fn(), assertAllowed: vi.fn(async () => {}), report: vi.fn() }
}

function uninstallRequest(confirmed: { path: string; version: string | null } = { path: signed.path, version: signed.version }) {
  return { ...changeRequest(), confirmed }
}

function verifiedDownload() {
  return vi.fn<typeof withDeepSeekDesktopDownload>(async (options, use) => {
    options.onProgress(60)
    await use('verified.exe', signed.version)
  })
}

describe('DeepSeek desktop', () => {
  it('checks the current installation again before a one-click install and reads its actual version afterwards', async () => {
    const download = verifiedDownload()
    const f = fixture({
      download,
      installWindows: async (file, options) => {
        expect(file).toBe('verified.exe')
        await options.beforeChange()
        f.inventory([signed])
      },
    })
    f.inventory([])
    const request = changeRequest()
    await f.service.install(request)
    expect(request.report.mock.calls).toEqual([['checking'], ['downloading', 60], ['verifying'], ['installing']])
    expect(request.assertAllowed).toHaveBeenCalledTimes(2)
    await expect(f.service.inspect()).resolves.toMatchObject({ installed: true, version: signed.version })
    await expect(f.service.install(request)).rejects.toThrow('已安装')
    expect(download).toHaveBeenCalledOnce()
    expect(f.launch).not.toHaveBeenCalled()
  })

  it('leaves the shared installer queue on cancellation without checking the account or downloading', async () => {
    const download = verifiedDownload()
    const f = fixture({ download })
    f.inventory([])
    const request = changeRequest()
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const blocking = f.queue.enqueue('desktop:codex:install', () => gate)
    const waiting = f.service.install(request)
    expect(request.report.mock.calls).toEqual([['queued']])
    expect(f.queue.snapshot().pendingKeys).toEqual(['desktop:deepseek:install'])
    request.stop.abort(new Error('cancelled'))
    await expect(waiting).rejects.toThrow('cancelled')
    release()
    await blocking
    expect(f.queue.busy).toBe(false)
    expect(request.assertAllowed).not.toHaveBeenCalled()
    expect(download).not.toHaveBeenCalled()
  })

  it('does not fetch an installer in an elevated process or on unsupported hardware', async () => {
    const download = verifiedDownload()
    const elevated = fixture({ download, windowsExecutionMode: 'trusted-only' })
    await expect(elevated.service.install(changeRequest())).rejects.toThrow('普通方式')
    await expect(elevated.service.uninstall(uninstallRequest())).rejects.toThrow('普通方式')
    const arm = fixture({ download, windowsProcessor: async () => 'arm64' })
    await expect(arm.service.install(changeRequest())).rejects.toThrow('不支持')
    expect(download).not.toHaveBeenCalled()
  })

  it('never overwrites a copy installed while the package was downloading', async () => {
    const run = vi.fn()
    const f = fixture({
      download: verifiedDownload(),
      async installWindows(_file, options) {
        f.inventory([signed])
        await options.beforeChange()
        run()
      },
    })
    f.inventory([])
    const request = changeRequest()
    await expect(f.service.install(request)).rejects.toThrow('变动')
    expect(request.report).not.toHaveBeenCalledWith('installing')
    expect(run).not.toHaveBeenCalled()
  })

  it('rechecks the account after signature verification and rejects a stale handoff', async () => {
    const request = changeRequest()
    request.assertAllowed.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('account changed'))
    const f = fixture({ download: verifiedDownload(), installWindows: async (_file, options) => options.beforeChange() })
    f.inventory([])
    await expect(f.service.install(request)).rejects.toThrow('account changed')
    expect(request.report).not.toHaveBeenCalledWith('installing')
  })

  it('does not report installation or removal until confirmed by a new inventory', async () => {
    const noop = vi.fn(async () => {})
    const f = fixture({ download: verifiedDownload(), installWindows: noop, uninstallWindows: noop })
    await expect(f.service.uninstall(uninstallRequest())).rejects.toThrow('仍检测到')
    f.inventory([])
    await expect(f.service.install(changeRequest())).rejects.toThrow('未检测到')
    expect(noop).toHaveBeenCalledTimes(2)
  })

  it('will not remove a running app, including one opened during verification', async () => {
    const running = { ...signed, running: true }
    const run = vi.fn()
    const uninstallWindows = vi.fn(async (_file: string, options: { beforeChange(): Promise<void> }) => {
      f.inventory([running])
      await options.beforeChange()
      run()
    })
    const f = fixture({ uninstallWindows })
    f.inventory([running])
    await expect(f.service.uninstall(uninstallRequest())).rejects.toThrow('请先退出')
    expect(uninstallWindows).not.toHaveBeenCalled()
    f.inventory([signed])
    await expect(f.service.uninstall(uninstallRequest())).rejects.toThrow('请先退出')
    expect(uninstallWindows).toHaveBeenCalledOnce()
    expect(run).not.toHaveBeenCalled()
  })

  it('only removes the same verified program and works without a paid balance', async () => {
    const f = fixture({
      async uninstallWindows(executable, options) {
        expect(executable).toBe(signed.path)
        expect(options.version).toBe(signed.version)
        await options.beforeChange()
        f.inventory([])
      },
    })
    const request = uninstallRequest()
    await f.service.uninstall(request)
    expect(request.assertAllowed).not.toHaveBeenCalled()
    expect(request.report.mock.calls).toEqual([['checking'], ['installing']])
    await expect(f.service.inspect()).resolves.toEqual({ supported: true, installed: false })
    expect(f.launch).not.toHaveBeenCalled()
  })

  const other = { ...signed, path: 'E:\\Tools\\DeepSeek Harness.exe' }
  it.each([
    ['another signed copy', [other], '安装已变动'],
    ['another version', [{ ...signed, version: '0.5.0' }], '安装已变动'],
    ['nothing', [], '未找到'],
  ])('leaves the computer alone when %s is there instead of the confirmed copy after queueing', async (_name, found, message) => {
    const uninstallWindows = vi.fn(async () => {})
    const f = fixture({ uninstallWindows })
    let release!: () => void
    const blocking = f.queue.enqueue('desktop:codex:install', () => new Promise<void>(resolve => { release = resolve }))
    const request = uninstallRequest()
    const waiting = f.service.uninstall(request)
    expect(request.report.mock.calls).toEqual([['queued']])
    f.inventory(found)
    release()
    await expect(waiting).rejects.toThrow(message)
    await blocking
    expect(uninstallWindows).not.toHaveBeenCalled()
    expect(request.report).not.toHaveBeenCalledWith('installing')
  })

  it('stops when the confirmed copy is swapped during the last check', async () => {
    const run = vi.fn()
    const f = fixture({
      async uninstallWindows(_file, options) {
        f.inventory([other])
        await options.beforeChange()
        run()
      },
    })
    await expect(f.service.uninstall(uninstallRequest())).rejects.toThrow('安装已变动')
    expect(run).not.toHaveBeenCalled()
  })

  it('uses the Apple Silicon archive even under Rosetta and only removes the verified bundle', async () => {
    let installed = false
    const download = verifiedDownload()
    const f = fixture({
      platform: 'darwin', architecture: 'x64', macTranslated: true, download,
      async installMac(_file, options) {
        expect(options.version).toBe(signed.version)
        await options.beforeChange()
        installed = true
      },
      async uninstallMac(file, options) {
        expect(file).toBe('/Applications/DeepSeek Harness.app')
        await options.beforeChange()
        installed = false
      },
    })
    f.verifyPath.mockImplementation(async file => {
      if (!installed) throw Object.assign(new Error('absent'), { code: 'ENOENT' })
      return file
    })
    await f.service.install(changeRequest())
    expect(download.mock.calls[0][0].platform).toBe('darwin')
    expect(installed).toBe(true)
    await f.service.uninstall(uninstallRequest({ path: '/Applications/DeepSeek Harness.app', version: signed.version }))
    expect(installed).toBe(false)
  })

  it('reports only the signed version and delegates one absolute program path to Explorer', async () => {
    const f = fixture()
    await expect(f.service.inspect()).resolves.toEqual({ supported: true, installed: true, version: signed.version, path: signed.path })
    expect(f.execute).toHaveBeenCalledWith(expect.objectContaining({ executable: powershell }), expect.objectContaining({ trustedOnly: true, windowsHide: true }))
    expect(f.launch).not.toHaveBeenCalled()
    await f.service.launch(() => true)
    expect(f.enqueue).toHaveBeenCalledOnce()
    expect(f.verifyPath).toHaveBeenCalledTimes(2)
    expect(f.verifyPath).toHaveBeenCalledWith(signed.path, 'file')
    expect(f.launch).toHaveBeenCalledWith(expect.objectContaining({ executable: explorer, argv: [signed.path], windowsHide: false }))
    expect(JSON.stringify(f.launch.mock.calls)).not.toContain('untrusted')
    f.inventory([])
    await expect(f.service.inspect()).resolves.toEqual({ supported: true, installed: false })
    await expect(f.service.launch(() => true)).rejects.toThrow('未找到')
    expect(f.launch).toHaveBeenCalledOnce()
  })

  it.each([
    { signatureStatus: 'NotSigned' }, { signatureSubject: 'CN="Another Company", C=CN' },
    { path: 'D:\\Tools\\Something Else.exe' }, { path: '\\\\server\\app\\DeepSeek Harness.exe' },
    { family: 'Unknown' }, { tool: 'workbuddy' },
  ])('refuses an unverified replacement between display and launch (%j)', async change => {
    const f = fixture()
    await f.service.inspect()
    f.inventory([{ ...signed, ...change }])
    await expect(f.service.launch(() => true)).rejects.toThrow()
    await expect(f.service.inspect()).rejects.toThrow()
    expect(f.launch).not.toHaveBeenCalled()
  })

  it('never accepts a different company with a shared name prefix', async () => {
    await fc.assert(fc.asyncProperty(fc.stringMatching(/^[A-Za-z]{1,12}$/), async suffix => {
      const f = fixture()
      f.inventory([{ ...signed, signatureSubject: signed.signatureSubject.replace('Ltd.', 'Ltd. ' + suffix) }])
      await expect(f.service.launch(() => true)).rejects.toThrow('签名')
      expect(f.launch).not.toHaveBeenCalled()
    }))
  })

  it('checks the canonical path and current account immediately before opening', async () => {
    const f = fixture()
    f.verifyPath.mockResolvedValueOnce('C:\\Other\\DeepSeek Harness.exe')
    await expect(f.service.launch(() => true)).rejects.toThrow('安装信息')
    await expect(f.service.launch(vi.fn().mockReturnValueOnce(true).mockReturnValue(false))).rejects.toThrow('账号')
    expect(f.launch).not.toHaveBeenCalled()
  })

  it('explains when Windows refused the handoff without forwarding the local path', async () => {
    const f = fixture({ launchProcess: async () => { throw new Error('spawn error ' + signed.path) } })
    await expect(f.service.launch(() => true)).rejects.toThrow(/^Windows 未能打开 DeepSeek 桌面版，请在开始菜单中确认它能否打开。$/)
  })


  it.each([
    { platform: 'linux', architecture: 'x64' }, { platform: 'darwin', architecture: 'x64' },
    { platform: 'win32', architecture: 'arm64' }, { platform: 'win32', architecture: 'x64', windowsProcessor: async () => 'arm64' as const },
  ] as const)('offers the CLI without a desktop scan on %j', async platform => {
    const f = fixture(platform)
    await expect(f.service.inspect()).resolves.toEqual({ supported: false })
    await expect(f.service.launch(() => true)).rejects.toThrow('命令行版')
    expect(f.execute).not.toHaveBeenCalled()
    expect(f.launch).not.toHaveBeenCalled()
  })

  it('distinguishes an unknown processor from an unsupported one', async () => {
    const f = fixture({ windowsProcessor: async () => null })
    await expect(f.service.inspect()).rejects.toThrow('处理器')
    expect(f.execute).not.toHaveBeenCalled()
  })

  it.each(['arm64', 'x64'] as const)('checks both the Apple team and bundle identifier before each launch on Apple Silicon (%s)', async architecture => {
    const f = fixture({ platform: 'darwin', architecture, macTranslated: architecture === 'x64' })
    const bundle = '/Applications/DeepSeek Harness.app'
    await expect(f.service.inspect()).resolves.toEqual({ supported: true, installed: true, version: signed.version, path: bundle })
    await f.service.launch(() => true)
    const specs = f.execute.mock.calls.map(([spec]) => spec)
    expect(specs.filter(s => s.executable === '/usr/sbin/spctl')).toHaveLength(2)
    expect(specs.filter(s => s.executable === '/usr/bin/codesign')).toHaveLength(2)
    for (const spec of specs.filter(s => s.executable === '/usr/bin/codesign')) {
      expect(spec.argv).toEqual(['--verify', '--strict', '--deep', expect.stringContaining('identifier "com.deepseek.dsh"'), bundle])
      expect(spec.argv[3]).toContain('certificate leaf[subject.OU] = "NAN929V4UM"')
    }
    expect(specs.at(-1)).toEqual({ executable: '/usr/bin/open', argv: ['-a', bundle] })
    expect(f.execute.mock.calls.every(([, options]) => options?.trustedOnly === false)).toBe(true)
    f.updatePlist({ CFBundleIdentifier: 'com.example.other' })
    await expect(f.service.launch(() => true)).rejects.toThrow()
    expect(f.execute.mock.calls.filter(([spec]) => spec.executable === '/usr/bin/open')).toHaveLength(1)
  })

  it('finds a signed application in the user Applications directory but never opens one if macOS refuses it', async () => {
    const f = fixture({ platform: 'darwin', architecture: 'arm64' })
    f.verifyPath.mockImplementation(async file => {
      if (file.startsWith('/Applications/')) throw Object.assign(new Error('absent'), { code: 'ENOENT' })
      return file
    })
    await f.service.launch(() => true)
    expect(f.execute.mock.calls.at(-1)?.[0].argv).toEqual(['-a', '/Users/test/Applications/DeepSeek Harness.app'])
    const run = f.execute.getMockImplementation()!
    f.execute.mockImplementation(async (spec, options) => {
      if (spec.executable === '/usr/bin/codesign') throw new Error('wrong team')
      return run(spec, options)
    })
    await expect(f.service.launch(() => true)).rejects.toThrow()
    expect(f.execute.mock.calls.filter(([spec]) => spec.executable === '/usr/bin/open')).toHaveLength(1)
  })
})
