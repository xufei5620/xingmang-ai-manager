import fs from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import type { AppxVolumeLink } from './appx-volume-link'
import { installClaudeDesktopFromOfficial, type ClaudeDesktopBucketInstallOptions } from './claude-desktop-msix-installer'
import { CommandRunnerError, runCommand, type CommandErrorCode, type CommandSpec, type CommandErrorDetails } from './command-runner'
import { DesktopBucketUnavailableError } from './desktop-package-bucket'
import { externalClientProcessIds, externalToolIds, type ExternalClientInstallProgress } from './external-client-contract'
import { buildClaudeDesktopOtherVolumeMessage, buildExternalClientLaunchResult, buildExternalClientWingetInstall, createExternalClientRuntime, encodeKnownExternalClientSignatures, verifyExternalClientPath, windowsExternalClientInventoryScript, windowsExternalClientProcessScript, type ExternalClientRuntimeOptions } from './external-client-runtime'
import type { ExternalToolId } from './external-tool-config'
import { isInstallCancelledError } from './install-cancellation'
import { InstallationQueue, resolveInstallationQueueClaims } from './installation-queue'
import { installationQueueWaitingMessage } from './installation-queue-copy'
import * as pathIdentity from './path-identity'
import { buildPowerShellJsonOutputStatements, powerShellUtf8OutputStatement } from './powershell-constrained-language'
import * as safeLocalData from './safe-local-data'

const machinePaths = {
  systemRoot: 'C:\\Windows', system32: 'C:\\Windows\\System32', programFiles: 'C:\\Program Files',
  programFilesX86: 'C:\\Program Files (x86)', programData: 'C:\\ProgramData',
}
const winget = 'C:\\Program Files\\WindowsApps\\Microsoft.DesktopAppInstaller_1.0_x64__8wekyb3d8bbwe\\winget.exe'
const powershell = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
const explorer = 'C:\\Windows\\explorer.exe'
const subjects = {
  workbuddy: 'CN=Tencent Technology (Shenzhen) Company Limited, O=Tencent Technology (Shenzhen) Company Limited, C=CN',
  claudeDesktop: 'CN="Anthropic, PBC", O="Anthropic, PBC", C=US',
  opencode: 'CN="Anomaly Innovations, Inc https://anoma.ly/", O="Anomaly Innovations, Inc https://anoma.ly/", C=US',
}
function candidate(tool: ExternalToolId, extra: Record<string, unknown> = {}) {
  const executable = tool === 'claudeDesktop' ? 'Claude' : tool === 'opencode' ? 'OpenCode' : 'WorkBuddy'
  return { tool, path: `C:\\Users\\Tester\\AppData\\Local\\${executable}\\${executable}.exe`, version: '1.2.3', running: false, signatureStatus: 'Valid', signatureSubject: subjects[tool], ...extra }
}
function appx(extra: Record<string, unknown> = {}) {
  const directory = 'C:\\Program Files\\WindowsApps\\Claude_2.110.1.0_x64__pzs8sxrjxfjjc'
  return candidate('claudeDesktop', {
    path: `${directory}\\app\\Claude.exe`, version: '2.110.1.0', running: true, family: 'Claude_pzs8sxrjxfjjc',
    publisher: subjects.claudeDesktop, installLocation: directory, applicationId: 'Claude_pzs8sxrjxfjjc!Claude', ...extra,
  })
}
// The loop the inventory script decodes $knownBase64 with, statement for statement.
function decodeLikeTheInventoryScript(encoded: string): string {
  let bits = 0
  let bitCount = 0
  let text = ''
  for (const character of encoded) {
    const index = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'.indexOf(character)
    if (index < 0) continue
    bits = ((bits & 1023) << 6) | index
    bitCount += 6
    if (bitCount >= 8) { bitCount -= 8; text += String.fromCharCode((bits >> bitCount) & 255) }
  }
  return text
}
function commandResult(spec: CommandSpec, stdout = '') {
  return { executable: spec.executable, argv: [...spec.argv], exitCode: 0, signal: null, stdout, stderr: '', outputBytes: stdout.length, durationMs: 1 }
}
function wingetError(overrides: Partial<CommandErrorDetails> = {}) {
  return new CommandRunnerError('命令执行失败（退出码 2147954429）：winget.exe', {
    code: 'EXIT_NON_ZERO', executable: winget, argv: ['install'], exitCode: 2147954429, signal: null,
    stdout: '尝试更新源失败： winget\r\nInternetOpenUrl() failed.\r\n0x80072efd : unknown error\r\n',
    stderr: '', outputBytes: 130, maxOutputBytes: 2097152, durationMs: 30293, ...overrides,
  })
}
function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
/** A download that only ends when the customer presses cancel. */
function untilAborted(signal: AbortSignal | undefined): Promise<never> {
  return new Promise((_resolve, reject) => {
    signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
  })
}
function fixture(overrides: ExternalClientRuntimeOptions = {}) {
  let inventory: { clients: Record<string, unknown>[]; errors: Record<string, string>; rejected?: Record<string, unknown>[] } = { clients: [], errors: {} }
  const execute = vi.fn<typeof runCommand>(async (spec) => commandResult(spec, spec.executable === powershell ? JSON.stringify(inventory) : ''))
  const launchProcess = vi.fn(async () => undefined)
  const resolveWinget = vi.fn(async () => ({ executable: winget, reason: null }))
  const runtime = createExternalClientRuntime({
    platform: 'win32', architecture: 'x64', userHome: 'C:\\Users\\Tester', env: { PATH: 'C:\\Evil', NODE_OPTIONS: '--require evil.cjs' },
    runCommand: execute, resolveMachinePaths: () => machinePaths,
    resolvePowerShellExecutable: () => powershell, resolveExplorerExecutable: () => explorer,
    resolveWingetExecutable: resolveWinget, verifyPath: async (value) => value,
    launchProcess, ...overrides,
  })
  return { runtime, execute, launchProcess, resolveWinget, setInventory(clients: Record<string, unknown>[], errors: Record<string, string> = {}, rejected?: Record<string, unknown>[]) { inventory = { clients, errors, ...(rejected ? { rejected } : {}) } } }
}

describe('Claude desktop process identity during account switches', () => {
  it('keeps all Windows process ids inside the main process and discards partial evidence', async () => {
    const f = fixture()
    f.setInventory([appx({ processIds: [71, 72] })])
    const status = await f.runtime.scanOne('claudeDesktop')
    expect(status[externalClientProcessIds]).toEqual([71, 72])
    expect(structuredClone(status)[externalClientProcessIds]).toBeUndefined()
    expect(JSON.stringify(status)).not.toContain('processIds')
    f.setInventory([appx({ processIds: [71, -1] })])
    expect((await f.runtime.scanOne('claudeDesktop'))[externalClientProcessIds]).toBeUndefined()
  })

  it('tracks both macOS installs without counting other bundles or helpers', async () => {
    const execute = vi.fn<typeof runCommand>(async spec => {
      if (spec.executable === '/usr/bin/plutil') return commandResult(spec, JSON.stringify({ CFBundleIdentifier: 'com.anthropic.claudefordesktop', CFBundleShortVersionString: '1.5.0' }))
      if (spec.executable !== '/bin/ps') return commandResult(spec, '')
      return commandResult(spec, [
        '  11 /Applications/Claude.app/Contents/MacOS/Claude',
        '  12 /Applications/Claude.app/Contents/Frameworks/Helper',
        '  13 /Users/tester/Applications/Claude.app/Contents/MacOS/Claude',
        '  14 /Applications/Other.app/Contents/MacOS/Claude',
      ].join('\n'))
    })
    const runtime = createExternalClientRuntime({
      platform: 'darwin', architecture: 'arm64', userHome: '/Users/tester', runCommand: execute, verifyPath: async value => value, getuid: () => 501,
    })
    const status = await runtime.scanOne('claudeDesktop')
    expect(status.running).toBe(true)
    expect(status[externalClientProcessIds]).toEqual([11, 13])
  })
})

describe('DeepSeek desktop inventory', () => {
  it('only reads DeepSeek registration on its own probe and checks the registered executable', () => {
    expect(windowsExternalClientInventoryScript()).not.toContain('DeepSeek Harness')
    const script = windowsExternalClientInventoryScript([], 'deepseekDesktop')
    expect(script).toContain('1bf39983-50d0-5fe0-9ef4-cece76f67c5e')
    expect(script).toContain('DeepSeek Harness.exe')
    expect(script).toContain("Get-Process -Name 'DeepSeek Harness'")
    expect(script).toContain('Get-AuthenticodeSignature -LiteralPath $exe')
    expect(script).toContain('FileVersion')
    expect(script).not.toMatch(/Get-AppxPackage|UninstallString|Start-Process/)
  })
})

describe('workbench Claude Desktop installation', () => {
  it('rechecks permission only after the setup queue clears and fails before downloading', async () => {
    const queue = new InstallationQueue({ claimsOf: resolveInstallationQueueClaims })
    const blocker = deferred()
    const ahead = queue.enqueue('runtime:node', () => blocker.promise)
    const installClaudeDesktopFromOfficial = vi.fn()
    const f = fixture({ installationQueue: queue, installClaudeDesktopFromOfficial })
    const assertInstallAllowed = vi.fn(async () => { throw new Error('账号已变化') })
    const progress: ExternalClientInstallProgress[] = []
    const install = f.runtime.install('claudeDesktop', (event) => progress.push(event), { assertInstallAllowed })
    expect(f.runtime.install('claudeDesktop', undefined, { assertInstallAllowed })).toBe(install)
    expect(queue.snapshot().pendingKeys).toEqual(['external-client:install:claudeDesktop'])
    expect(progress.at(-1)?.message).toBe(installationQueueWaitingMessage)
    expect(assertInstallAllowed).not.toHaveBeenCalled()
    expect(f.execute).not.toHaveBeenCalled()
    await expect(f.runtime.install('claudeDesktop')).rejects.toThrow('正在安装')
    await expect(f.runtime.install('claudeDesktop', undefined, { assertInstallAllowed: vi.fn() })).rejects.toThrow('正在安装')
    blocker.resolve()
    await ahead
    await expect(install).rejects.toThrow('账号已变化')
    expect(assertInstallAllowed).toHaveBeenCalledOnce()
    expect(installClaudeDesktopFromOfficial).not.toHaveBeenCalled()
    expect(f.execute.mock.calls.map(([spec]) => spec.executable)).toEqual([powershell])
    expect(progress.at(-1)?.phase).toBe('error')
    expect(queue.busy).toBe(false)
  })

  it('does not join a classic job through the local registry or the shared queue', async () => {
    const queue = new InstallationQueue()
    const f = fixture({ installationQueue: queue })
    const other = fixture({ installationQueue: queue })
    f.setInventory([appx()])
    const classic = f.runtime.install('claudeDesktop')
    const assertInstallAllowed = vi.fn()
    const progress = vi.fn()
    const requests = [f, other].map((client) => client.runtime.install('claudeDesktop', progress, { assertInstallAllowed }))
    await Promise.all(requests.map((request) => expect(request).rejects.toThrow('正在安装')))
    await expect(classic).resolves.toMatchObject({ installed: true })
    expect(assertInstallAllowed).not.toHaveBeenCalled()
    expect(progress).not.toHaveBeenCalled()
  })

  it('does not treat a failed or rejected inventory as a clean machine', async () => {
    const assertInstallAllowed = vi.fn()
    const installClaudeDesktopFromOfficial = vi.fn()
    const f = fixture({ installClaudeDesktopFromOfficial })
    f.setInventory([], { claudeDesktop: '检测失败' })
    await expect(f.runtime.install('claudeDesktop', undefined, { assertInstallAllowed })).rejects.toThrow('无法确认')
    f.setInventory([], {}, [{ tool: 'claudeDesktop', path: 'C:\\Claude.exe', reason: 'unreadable' }])
    await expect(f.runtime.install('claudeDesktop', undefined, { assertInstallAllowed })).rejects.toThrow('无法确认')
    f.execute.mockImplementationOnce(async (spec) => commandResult(spec, '{"clients":[]}'))
    await expect(f.runtime.install('claudeDesktop', undefined, { assertInstallAllowed })).rejects.toThrow('无法确认')
    f.execute.mockImplementationOnce(async (spec) => commandResult(spec, '{"clients":[],"errors":{"claudeDesktop":false}}'))
    await expect(f.runtime.install('claudeDesktop', undefined, { assertInstallAllowed })).rejects.toThrow('无法确认')
    expect(assertInstallAllowed).not.toHaveBeenCalled()
    expect(installClaudeDesktopFromOfficial).not.toHaveBeenCalled()
    expect(f.resolveWinget).not.toHaveBeenCalled()
  })

  it('distinguishes rejected Windows records from an empty workbench inventory without changing classic scans', async () => {
    const f = fixture()
    const strict = { requireKnownInstallation: true }
    f.setInventory([], {}, [{ tool: 'claudeDesktop', path: 'C:\\Claude.exe', reason: 'unreadable' }])
    await expect(f.runtime.scanOne('claudeDesktop', strict)).resolves.toMatchObject({ installed: false, detectionError: expect.any(String) })
    await expect(f.runtime.scanOne('claudeDesktop')).resolves.toMatchObject({ installed: false, detectionError: null })
    f.setInventory([])
    await expect(f.runtime.scanOne('claudeDesktop', strict)).resolves.toMatchObject({ installed: false, detectionError: null })
    f.setInventory([appx()])
    await expect(f.runtime.scanOne('claudeDesktop', strict)).resolves.toMatchObject({ installed: true, detectionError: null })
    f.setInventory([], {}, [{ tool: 'workbuddy', path: 'C:\\WorkBuddy.exe', reason: 'reparse' }])
    await expect(f.runtime.scanOne('workbuddy', strict)).resolves.toMatchObject({ installed: false, detectionError: expect.any(String) })
    expect(f.resolveWinget).toHaveBeenCalledOnce()
  })

  it('refuses other tools and unsupported systems before invoking the guard or an installer', async () => {
    const request = { assertInstallAllowed: vi.fn() }
    const f = fixture()
    await expect(f.runtime.install('workbuddy', undefined, request)).rejects.toThrow('Claude Desktop')
    await expect(f.runtime.install('opencode', undefined, request)).rejects.toThrow('Claude Desktop')
    expect(f.execute).not.toHaveBeenCalled()
    const linux = fixture({ platform: 'linux' })
    await expect(linux.runtime.install('claudeDesktop', undefined, request)).rejects.toThrow('不支持')
    expect(request.assertInstallAllowed).not.toHaveBeenCalled()
  })

  it('cancels while checking permission without starting a download', async () => {
    const entered = deferred()
    const resume = deferred()
    const installClaudeDesktopFromOfficial = vi.fn()
    const f = fixture({ installClaudeDesktopFromOfficial })
    const install = f.runtime.install('claudeDesktop', undefined, {
      async assertInstallAllowed() { entered.resolve(); await resume.promise },
    })
    await entered.promise
    expect(f.runtime.cancelInstall('claudeDesktop').cancelled).toBe(true)
    resume.resolve()
    await expect(install).rejects.toThrow('已取消')
    expect(installClaudeDesktopFromOfficial).not.toHaveBeenCalled()
  })

  it('drops a queued install as soon as the workbench session ends', async () => {
    const queue = new InstallationQueue()
    const blocker = deferred()
    const ahead = queue.enqueue('runtime:node', () => blocker.promise)
    const session = new AbortController()
    const f = fixture({ installationQueue: queue, installClaudeDesktopFromOfficial: vi.fn() })
    const assertInstallAllowed = vi.fn()
    const install = f.runtime.install('claudeDesktop', undefined, { assertInstallAllowed, signal: session.signal })
    const stopped = new Error('登录状态已变化')
    await expect(f.runtime.install('claudeDesktop', undefined, {
      assertInstallAllowed, signal: new AbortController().signal,
    })).rejects.toThrow('正在安装')
    session.abort(stopped)
    const pending = queue.snapshot().pendingKeys
    blocker.resolve()
    await ahead
    await expect(install).rejects.toBe(stopped)
    expect(pending).toEqual([])
    expect(f.execute).not.toHaveBeenCalled()
    expect(assertInstallAllowed).not.toHaveBeenCalled()
  })
})

describe('external desktop client lifecycle', () => {
  it('keeps verified AppX results when an unrelated uninstall key is unreadable', async () => {
    // What the inventory script prints when an unrelated uninstall key throws but
    // the current-user AppX query answers. The Windows packaging job runs that
    // script against the same mocks for real (e2e/windows-powershell-probes-smoke.mjs)
    // and checks it still prints this shape; here only the runtime's reading of it.
    const registryIncomplete = '部分软件安装记录无法读取，暂时不能确认客户端是否未安装，请重试检测'
    const f = fixture()
    f.setInventory([appx({ running: false })], { workbuddy: registryIncomplete, claudeDesktop: registryIncomplete, opencode: registryIncomplete })
    const statuses = await f.runtime.scan()
    expect(statuses[1]).toMatchObject({ installed: true, launchSupported: true, detectionError: null })
    expect(statuses[0].detectionError).toContain('部分软件安装记录')
    await expect(f.runtime.install('workbuddy')).rejects.toThrow('不能确认')
    expect(f.execute.mock.calls.some(([spec]) => spec.executable === winget)).toBe(false)
  })

  // 第四十四批 A：首页只说「部分软件安装记录无法读取」，是哪几条、为什么只进运行日志。
  it('logs which uninstall keys could not be read, once for each distinct list', async () => {
    const registryIncomplete = '部分软件安装记录无法读取，暂时不能确认客户端是否未安装，请重试检测'
    const castFailure = { entry: 'nbi-nb-all-8.0.2.0', reason: 'Specified cast is not valid.' }
    const onRegistryIncomplete = vi.fn<NonNullable<ExternalClientRuntimeOptions['onRegistryIncomplete']>>()
    let failures: unknown = [castFailure]
    const f = fixture({ onRegistryIncomplete })
    f.execute.mockImplementation(async (spec) => commandResult(spec, JSON.stringify({
      clients: [], errors: { workbuddy: registryIncomplete, claudeDesktop: registryIncomplete, opencode: registryIncomplete },
      ...(failures === undefined ? {} : { registryFailures: failures }),
    })))
    expect((await f.runtime.scan())[0].detectionError).toBe(registryIncomplete)
    await f.runtime.scan({ force: true })
    expect(onRegistryIncomplete.mock.calls).toEqual([[[castFailure]]])
    // Another list is logged again, flattened to one line.
    const root = 'Registry::HKEY_LOCAL_MACHINE\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall'
    const rootFailures = [{ entry: root, reason: 'Requested registry\r\naccess is not allowed.' }]
    failures = rootFailures
    await f.runtime.scan({ force: true })
    expect(onRegistryIncomplete).toHaveBeenLastCalledWith([{ entry: root, reason: 'Requested registry access is not allowed.' }])
    // A scan that read everything, or printed nothing about it, forgets the last
    // list: the very same list coming back afterwards is logged again.
    failures = []
    await f.runtime.scan({ force: true })
    expect(onRegistryIncomplete).toHaveBeenCalledTimes(2)
    failures = rootFailures
    await f.runtime.scan({ force: true })
    expect(onRegistryIncomplete).toHaveBeenCalledTimes(3)
    failures = undefined
    await f.runtime.scan({ force: true })
    failures = rootFailures
    await f.runtime.scan({ force: true })
    expect(onRegistryIncomplete).toHaveBeenCalledTimes(4)
  })

  it('passes at most ten unreadable keys on, each bounded, whatever the script printed', async () => {
    const onRegistryIncomplete = vi.fn<NonNullable<ExternalClientRuntimeOptions['onRegistryIncomplete']>>()
    const f = fixture({ onRegistryIncomplete })
    f.execute.mockImplementation(async (spec) => commandResult(spec, JSON.stringify({
      clients: [candidate('workbuddy')], errors: {},
      registryFailures: Array.from({ length: 12 }, (_, index) => ({ entry: `entry-${index}`, reason: 'x'.repeat(2_000) })),
    })))
    expect((await f.runtime.scan())[0]).toMatchObject({ installed: true, detectionError: null })
    const logged = onRegistryIncomplete.mock.calls[0][0]
    expect(logged).toHaveLength(10)
    expect(logged[0]).toEqual({ entry: 'entry-0', reason: 'x'.repeat(500) })
  })

  it('reads just the matched values again from an uninstall key Get-ItemProperty cannot convert', () => {
    // The Windows packaging job runs this against a real key with a malformed
    // value (e2e/windows-powershell-probes-smoke.mjs); here only what it reads.
    const script = windowsExternalClientInventoryScript()
    expect(script).toContain("foreach ($name in @('DisplayName', 'InstallLocation', 'DisplayIcon', 'DisplayVersion'))")
    expect(script).toContain('try { $registry += ,(Read-UninstallValues $key) }')
    expect(script).toContain('$registryFailures.Count -lt 10')
    expect(script).toContain('registryFailures=@($registryFailures)')
  })

  // 已知3：AppX 注册信息、数字签名读不出时，首页那一行只说前半句中文，PowerShell 的原话只进运行日志。
  it('keeps what PowerShell said out of the sentences the inventory script prints', () => {
    // The Windows packaging job runs both failures for real (e2e/windows-powershell-probes-smoke.mjs).
    const script = windowsExternalClientInventoryScript()
    expect(script).toContain("$errors.claudeDesktop = '无法读取当前用户 Claude 桌面端的 AppX 注册信息'; $errorDetails.claudeDesktop = [string]$_.Exception.Message")
    expect(script).toContain("$errors[$product.tool] = '无法读取客户端数字签名'; $errorDetails[$product.tool] = [string]$_.Exception.Message")
    expect(script).toContain('errorDetails=$errorDetails')
    expect(script).not.toMatch(/\$errors[^\r\n]*\+ \$_\.Exception\.Message/)
  })

  it('logs what PowerShell said beside a Chinese detection failure, once for each distinct message', async () => {
    const appxReason = '无法读取当前用户 Claude 桌面端的 AppX 注册信息'
    const signatureReason = '无法读取客户端数字签名'
    const signatureMessage = 'Access to the path C:\\Users\\Tester\\AppData\\Local\\WorkBuddy\\WorkBuddy.exe is denied.'
    const onDetectionErrorDetail = vi.fn<NonNullable<ExternalClientRuntimeOptions['onDetectionErrorDetail']>>()
    const failing = {
      clients: [],
      errors: { workbuddy: signatureReason, claudeDesktop: appxReason },
      errorDetails: { workbuddy: signatureMessage, claudeDesktop: 'The AppX Deployment Service\r\nis not running.' },
    }
    let output: Record<string, unknown> = failing
    const f = fixture({ onDetectionErrorDetail })
    f.execute.mockImplementation(async (spec) => commandResult(spec, JSON.stringify(output)))
    expect((await f.runtime.scan()).map((status) => status.detectionError)).toEqual([signatureReason, appxReason])
    expect(onDetectionErrorDetail.mock.calls).toEqual([
      [{ tool: 'workbuddy', reason: signatureReason, message: signatureMessage }],
      [{ tool: 'claudeDesktop', reason: appxReason, message: 'The AppX Deployment Service is not running.' }],
    ])
    await f.runtime.scan({ force: true })
    expect(onDetectionErrorDetail).toHaveBeenCalledTimes(2)
    // Claude Desktop found this time: its message is forgotten, and the same one
    // coming back afterwards is logged again. WorkBuddy's never went away.
    output = { ...failing, clients: [...failing.clients, appx()] }
    expect((await f.runtime.scan({ force: true }))[1]).toMatchObject({ installed: true, detectionError: null })
    output = failing
    await f.runtime.scan({ force: true })
    expect(onDetectionErrorDetail).toHaveBeenCalledTimes(3)
    expect(onDetectionErrorDetail).toHaveBeenLastCalledWith({ tool: 'claudeDesktop', reason: appxReason, message: 'The AppX Deployment Service is not running.' })
    // Output from an older script, or a malformed list, only loses the log line.
    output = { ...failing, errorDetails: ['not', 'a', 'map'] }
    expect((await f.runtime.scan({ force: true }))[0].detectionError).toBe(signatureReason)
    output = failing
    await f.runtime.scan({ force: true })
    expect(onDetectionErrorDetail).toHaveBeenCalledTimes(5)
  })

  it('does not log what PowerShell said for a client whose row the signature check replaced', async () => {
    const onDetectionErrorDetail = vi.fn<NonNullable<ExternalClientRuntimeOptions['onDetectionErrorDetail']>>()
    const f = fixture({ onDetectionErrorDetail })
    // WorkBuddy's own sentence is replaced by the runtime's check of the signature
    // it did read: PowerShell's words no longer belong to what the row says.
    f.execute.mockImplementation(async (spec) => commandResult(spec, JSON.stringify({
      clients: [candidate('workbuddy', { signatureStatus: 'HashMismatch' })],
      errors: { workbuddy: '无法读取客户端数字签名' },
      errorDetails: { workbuddy: 'stale' },
    })))
    expect((await f.runtime.scan())[0].detectionError).toBe('客户端数字签名无效或签名发布者与官方发布者不一致')
    expect(onDetectionErrorDetail).not.toHaveBeenCalled()
  })

  it('leaves the logged failures of the other clients alone when a launch looks at one client', async () => {
    const onDetectionErrorDetail = vi.fn<NonNullable<ExternalClientRuntimeOptions['onDetectionErrorDetail']>>()
    const failing = { clients: [candidate('opencode')], errors: { workbuddy: '无法读取客户端数字签名' }, errorDetails: { workbuddy: 'Access is denied.' } }
    let output: Record<string, unknown> = failing
    const f = fixture({ onDetectionErrorDetail })
    f.execute.mockImplementation(async (spec) => commandResult(spec, JSON.stringify(output)))
    await f.runtime.scan()
    expect(onDetectionErrorDetail).toHaveBeenCalledOnce()
    // What the script prints before OpenCode opens: OpenCode alone, nothing about WorkBuddy.
    output = { clients: [candidate('opencode')], errors: {} }
    await f.runtime.launch('opencode')
    output = failing
    await f.runtime.scan({ force: true })
    expect(onDetectionErrorDetail).toHaveBeenCalledOnce()
  })

  it('detects signed installed desktop applications and current-user Claude Store without executing their binaries', async () => {
    const f = fixture()
    // OpenCode is retired (yoyo 2026-12-06): even a signed install the script
    // happened to print is not reported, so nothing downstream follows it.
    f.setInventory([candidate('workbuddy'), appx(), candidate('opencode')])
    const statuses = await f.runtime.scan()
    expect(statuses.map((status) => [status.tool, status.installed, status.installSupported, status.launchSupported])).toEqual([
      ['workbuddy', true, false, true], ['claudeDesktop', true, true, true],
    ])
    expect(statuses[1]).toMatchObject({ version: '2.110.1.0', running: true, detectionError: null })
    expect(f.execute).toHaveBeenCalledOnce()
    expect(f.execute.mock.calls[0][0].executable).toBe(powershell)
    expect(f.execute.mock.calls[0][1]?.env?.NODE_OPTIONS).toBeUndefined()
    expect(f.launchProcess).not.toHaveBeenCalled()
  })

  it.each(['workbuddy', 'claudeDesktop', 'opencode'] as const)('skips installation of already installed %s, preserving even newer Store versions', async (tool) => {
    const f = fixture()
    f.setInventory([tool === 'claudeDesktop' ? appx() : candidate(tool)])
    const progress: ExternalClientInstallProgress[] = []
    expect((await f.runtime.install(tool, (event) => progress.push(event))).installed).toBe(true)
    expect(f.execute.mock.calls.every(([spec]) => spec.executable === powershell)).toBe(true)
    expect(progress.at(-1)).toMatchObject({ phase: 'completed', percent: 100 })
  })

  it.each([
    ['claudeDesktop', 'Anthropic.Claude'], ['opencode', 'SST.OpenCodeDesktop'],
  ] as const)('installs %s with the exact official desktop package and verifies it afterwards', async (tool, packageId) => {
    const f = fixture()
    const progress: ExternalClientInstallProgress[] = []
    f.execute.mockImplementation(async (spec, options) => {
      if (spec.executable === powershell) return commandResult(spec, JSON.stringify({ clients: f.execute.mock.calls.some(([call]) => call.executable === winget) ? [candidate(tool)] : [], errors: {} }))
      options?.onOutput?.({ stream: 'stdout', text: 'Starting package install...' })
      return commandResult(spec)
    })
    const status = await f.runtime.install(tool, (event) => progress.push(event))
    expect(status.installed).toBe(true)
    const call = f.execute.mock.calls.find(([spec]) => spec.executable === winget)!
    expect(call[0].argv).toEqual(['install', '--id', packageId, '--exact', '--source', 'winget', '--scope', 'user', '--silent', '--accept-package-agreements', '--accept-source-agreements', '--disable-interactivity'])
    expect(call[1]).toMatchObject({ trustedOnly: false, timeoutMs: 900_000, acceptedExitCodes: [0] })
    expect(call[1]?.env?.NODE_OPTIONS).toBeUndefined()
    expect(progress.map((event) => event.phase)).toEqual(['queued', 'checking', 'downloading', 'installing', 'checking', 'completed'])
  })

  it('does not report success when winget exits but no installed application is found', async () => {
    const f = fixture()
    const progress: ExternalClientInstallProgress[] = []
    await expect(f.runtime.install('opencode', (event) => progress.push(event))).rejects.toThrow('未检测到客户端')
    expect(progress.at(-1)?.phase).toBe('error')
    expect(progress.some((event) => event.phase === 'completed')).toBe(false)
  })

  it('preserves winget errors and allows a later retry', async () => {
    const f = fixture()
    f.execute.mockImplementation(async (spec) => {
      if (spec.executable === winget) throw new Error('winget failed: network unreachable')
      return commandResult(spec, '{"clients":[],"errors":{}}')
    })
    await expect(f.runtime.install('opencode')).rejects.toThrow('network unreachable')
    await expect(f.runtime.install('opencode')).rejects.toThrow('network unreachable')
    expect(f.execute.mock.calls.filter(([spec]) => spec.executable === winget)).toHaveLength(2)
  })

  it('shares duplicate install promises and serializes with the existing installation queue', async () => {
    const queue = new InstallationQueue()
    const blocker = deferred()
    void queue.enqueue('existing-runtime-install', () => blocker.promise)
    const f = fixture({ installationQueue: queue })
    f.setInventory([candidate('workbuddy'), candidate('opencode')])
    const firstEvents: ExternalClientInstallProgress[] = []
    const secondEvents: ExternalClientInstallProgress[] = []
    const first = f.runtime.install('workbuddy', (event) => firstEvents.push(event))
    const duplicate = f.runtime.install('workbuddy', (event) => secondEvents.push(event))
    const second = f.runtime.install('opencode')
    expect(duplicate).toBe(first)
    expect(f.execute).not.toHaveBeenCalled()
    expect(queue.snapshot().pendingKeys).toEqual(['external-client:install:workbuddy', 'external-client:install:opencode'])
    blocker.resolve()
    await Promise.all([first, second])
    expect(firstEvents.at(-1)?.phase).toBe('completed')
    expect(secondEvents.at(-1)?.phase).toBe('completed')
    expect(f.execute).toHaveBeenCalledTimes(2)
  })

  it('cancels an install still waiting in the queue at once, before it touches anything, and installs again afterwards', async () => {
    const queue = new InstallationQueue()
    const blocker = deferred()
    const ahead = queue.enqueue('existing-runtime-install', () => blocker.promise)
    const f = fixture({ installationQueue: queue })
    const progress: ExternalClientInstallProgress[] = []
    const install = f.runtime.install('opencode', (event) => progress.push(event))
    const settled = install.then(() => 'installed', (cause: unknown) => cause)
    expect(f.runtime.cancelInstall('opencode')).toEqual({ cancelled: true, reason: null })
    // 再点一次仍是同一个「取消中」。
    expect(f.runtime.cancelInstall('opencode')).toEqual({ cancelled: true, reason: null })
    await new Promise<void>((resolve) => setImmediate(resolve))
    // 前面那项还没装完，排着队的这一项已经出队、结束了，不用等它。
    const error = await Promise.race([settled, Promise.resolve('still waiting for the install ahead')])
    expect(isInstallCancelledError(error)).toBe(true)
    expect((error as Error).message).toBe('OpenCode 安装已取消')
    // 先是「已加入安装队列」，前面有人在装就接着写「排队中」（yoyo 2026-12-04「排队字改」），取消后最后一句是「已取消」。
    expect(progress.map((event) => event.phase)).toEqual(['queued', 'queued', 'error'])
    expect(progress[1]).toMatchObject({ phase: 'queued', message: installationQueueWaitingMessage })
    expect(progress.at(-1)).toMatchObject({ phase: 'error', message: 'OpenCode 安装已取消' })
    expect(queue.snapshot()).toEqual({ activeKeys: ['existing-runtime-install'], pendingKeys: [] })
    expect(f.execute).not.toHaveBeenCalled()
    expect(f.runtime.cancelInstall('opencode')).toEqual({ cancelled: false, reason: '该工具当前没有正在进行的安装。' })
    blocker.resolve()
    await ahead
    f.setInventory([candidate('opencode')])
    await expect(f.runtime.install('opencode')).resolves.toMatchObject({ installed: true })
  })

  it('refuses to cancel while winget runs, because ending it ends the installer it started', async () => {
    const f = fixture()
    const wingetRunning = deferred()
    const finishWinget = deferred()
    const inventoryCommand = f.execute.getMockImplementation()!
    f.execute.mockImplementation(async (spec, options) => {
      if (spec.executable !== winget) return inventoryCommand(spec, options)
      wingetRunning.resolve()
      await finishWinget.promise
      f.setInventory([candidate('opencode')])
      return commandResult(spec)
    })
    const install = f.runtime.install('opencode')
    await wingetRunning.promise
    expect(f.runtime.cancelInstall('opencode')).toEqual({
      cancelled: false, reason: '正在安装 OpenCode，此步骤中断将留下未安装完成的程序，请等待安装结束。',
    })
    finishWinget.resolve()
    await expect(install).resolves.toMatchObject({ installed: true })
    expect(f.execute.mock.calls.find(([spec]) => spec.executable === winget)?.[1]?.signal).toBeUndefined()
  })

  it('isolates failing progress observers', async () => {
    const f = fixture()
    f.setInventory([candidate('opencode')])
    await expect(f.runtime.install('opencode', () => { throw new Error('renderer disconnected') })).resolves.toMatchObject({ installed: true })
  })

  it('deduplicates concurrent read-only scans without retaining stale post-install state', async () => {
    const f = fixture()
    const gate = deferred<ReturnType<typeof commandResult>>()
    f.execute.mockImplementationOnce(() => gate.promise)
    const first = f.runtime.scan()
    expect(f.runtime.scan()).toBe(first)
    gate.resolve(commandResult({ executable: powershell, argv: [] }, '{"clients":[],"errors":{}}'))
    await first
    f.setInventory([candidate('claudeDesktop')])
    expect((await f.runtime.scan({ force: true }))[1].installed).toBe(true)
    expect(f.execute).toHaveBeenCalledTimes(2)
  })

  it('reuses one inventory for five minutes unless the user forces a rescan', async () => {
    let clock = 1_000
    const f = fixture({ now: () => clock })
    f.setInventory([candidate('claudeDesktop')])
    expect((await f.runtime.scan())[1].installed).toBe(true)
    f.setInventory([])
    clock += 4 * 60_000
    expect((await f.runtime.scan())[1].installed).toBe(true)
    expect(f.execute).toHaveBeenCalledTimes(1)
    expect((await f.runtime.scan({ force: true }))[1].installed).toBe(false)
    expect(f.execute).toHaveBeenCalledTimes(2)
    f.setInventory([candidate('workbuddy')])
    clock += 5 * 60_000
    expect((await f.runtime.scan())[0].installed).toBe(true)
    expect(f.execute).toHaveBeenCalledTimes(3)
  })

  // 第四十三批 A：换线路动客户端配置之前看它开没开，要的是这次调用之后才开始的那一轮。
  it('answers a fresh scan with an inventory taken after the call, never the cached or in-flight one', async () => {
    const f = fixture()
    f.setInventory([candidate('claudeDesktop')])
    await f.runtime.scan()
    f.setInventory([candidate('claudeDesktop', { running: true })])
    expect((await f.runtime.scan())[1].running).toBe(false)
    expect((await f.runtime.scan({ fresh: true }))[1].running).toBe(true)
    expect(f.execute).toHaveBeenCalledTimes(2)

    // 盘点已经在跑，客户这时才把 Claude Desktop 关掉：正在跑的那次读的是关之前的，fresh 等它跑完再盘点一轮。
    const gate = deferred<ReturnType<typeof commandResult>>()
    f.execute.mockImplementationOnce(() => gate.promise)
    const inFlight = f.runtime.scan({ force: true })
    f.setInventory([candidate('claudeDesktop')])
    const fresh = f.runtime.scan({ fresh: true })
    const forced = f.runtime.scan({ force: true })
    gate.resolve(commandResult({ executable: powershell, argv: [] }, JSON.stringify({ clients: [candidate('claudeDesktop', { running: true })], errors: {} })))
    expect((await inFlight)[1].running).toBe(true)
    expect((await fresh)[1].running).toBe(false)
    // 同时等着的两次并进同一轮新的，不各盘点一遍。
    expect((await forced)[1].running).toBe(false)
    expect(f.execute).toHaveBeenCalledTimes(4)
  })

  // #1093 第 8 条：客户自己去官网装好，点「重新检测」时开机那轮还没跑完。那轮读的是装好之前的机器，
  // 卡片会接着显示「安装」；要等它跑完再盘点一轮。
  it('answers a forced rescan with an inventory taken after the click, not the scan already running', async () => {
    const f = fixture()
    const gate = deferred<ReturnType<typeof commandResult>>()
    f.execute.mockImplementationOnce(() => gate.promise)
    const startup = f.runtime.scan()
    f.setInventory([candidate('claudeDesktop')])
    const recheck = f.runtime.scan({ force: true })
    expect(recheck).not.toBe(startup)
    gate.resolve(commandResult({ executable: powershell, argv: [] }, '{"clients":[],"errors":{}}'))
    expect((await startup)[1].installed).toBe(false)
    expect((await recheck)[1].installed).toBe(true)
    expect(f.execute).toHaveBeenCalledTimes(2)
    // 等完那一轮新的成了缓存：之后的普通读取不再盘点。
    expect((await f.runtime.scan())[1].installed).toBe(true)
    expect(f.execute).toHaveBeenCalledTimes(2)
  })

  it('does not hand a scan started before an install finished to callers who ask after it', async () => {
    const f = fixture()
    const gate = deferred<ReturnType<typeof commandResult>>()
    f.execute.mockImplementationOnce(() => gate.promise)
    const stale = f.runtime.scan()
    f.setInventory([candidate('claudeDesktop')])
    await f.runtime.install('claudeDesktop')
    // 装完以后界面那次普通刷新和「确认连接」前那次读取：都不该拿到装好之前起的那一轮。
    const refresh = f.runtime.scan()
    const beforeSave = f.runtime.scan()
    expect(refresh).not.toBe(stale)
    gate.resolve(commandResult({ executable: powershell, argv: [] }, '{"clients":[],"errors":{}}'))
    expect((await stale)[1].installed).toBe(false)
    expect((await refresh)[1].installed).toBe(true)
    expect((await beforeSave)[1].installed).toBe(true)
    const scans = f.execute.mock.calls.filter(([spec]) => spec.executable === powershell).length
    // 只是排在后面，不是每来一个就多盘点一轮。
    expect((await f.runtime.scan())[1].installed).toBe(true)
    expect(f.execute.mock.calls.filter(([spec]) => spec.executable === powershell)).toHaveLength(scans)
  })

  it('still lets a quiet refresh after a launch see the client running when a scan was already in flight', async () => {
    const f = fixture()
    f.setInventory([candidate('claudeDesktop')])
    await f.runtime.scan()
    const gate = deferred<ReturnType<typeof commandResult>>()
    const inventory = JSON.stringify({ clients: [candidate('claudeDesktop')], errors: {} })
    f.execute.mockImplementationOnce(() => gate.promise)
    const stale = f.runtime.scan({ force: true })
    await f.runtime.launch('claudeDesktop')
    f.setInventory([candidate('claudeDesktop', { running: true })])
    const quiet = f.runtime.scan()
    gate.resolve(commandResult({ executable: powershell, argv: [] }, inventory))
    expect((await stale)[1].running).toBe(false)
    expect((await quiet)[1].running).toBe(true)
  })

  it('does not cache a scan that could not tell whether a client is installed', async () => {
    const f = fixture()
    f.execute.mockRejectedValueOnce(new Error('PowerShell probe timed out'))
    expect((await f.runtime.scan()).every((status) => status.detectionError)).toBe(true)
    f.setInventory([candidate('claudeDesktop')])
    expect((await f.runtime.scan())[1]).toMatchObject({ installed: true, detectionError: null })
    expect(f.execute).toHaveBeenCalledTimes(2)
  })

  it('forgets the cached inventory after installing or launching a client, even when the scan was in flight', async () => {
    const f = fixture()
    f.setInventory([candidate('claudeDesktop')])
    await f.runtime.scan()
    await f.runtime.launch('claudeDesktop')
    f.setInventory([candidate('claudeDesktop', { running: true })])
    expect((await f.runtime.scan())[1].running).toBe(true)

    const gate = deferred<ReturnType<typeof commandResult>>()
    f.execute.mockImplementationOnce(() => gate.promise)
    const stale = f.runtime.scan({ force: true })
    f.setInventory([candidate('claudeDesktop'), candidate('workbuddy')])
    await f.runtime.install('workbuddy')
    gate.resolve(commandResult({ executable: powershell, argv: [] }, JSON.stringify({ clients: [candidate('claudeDesktop')], errors: {} })))
    expect((await stale)[0].installed).toBe(false)
    expect((await f.runtime.scan())[0].installed).toBe(true)
  })

  it('offers remembered signatures to display scans, only the verified passes to a launch, and none to install', async () => {
    const f = fixture()
    f.setInventory([
      candidate('opencode', { signatureStamp: '123:456:789' }),
      candidate('workbuddy', { signatureStamp: '1:2:3', signatureStatus: 'HashMismatch' }),
    ])
    await f.runtime.scan()
    await f.runtime.scan({ force: true })
    await f.runtime.launch('opencode')
    f.setInventory([candidate('opencode', { signatureStamp: '123:456:789' })])
    await expect(f.runtime.install('claudeDesktop')).rejects.toThrow('未检测到客户端')
    const scripts = f.execute.mock.calls
      .filter(([spec]) => spec.executable === powershell)
      .map(([spec]) => Buffer.from(spec.argv.at(-1)!, 'base64').toString('utf16le'))
    const known = (script: string) => JSON.parse(Buffer.from(/\$knownBase64 = '([A-Za-z0-9+/=]*)'/.exec(script)![1], 'base64').toString('utf8'))
    const opencode = { path: candidate('opencode').path, stamp: '123:456:789', status: 'Valid', subject: subjects.opencode, version: '1.2.3' }
    const workbuddy = { path: candidate('workbuddy').path, stamp: '1:2:3', status: 'HashMismatch', subject: subjects.workbuddy, version: '1.2.3' }
    expect(known(scripts[0])).toEqual([])
    expect(known(scripts[1])).toEqual([opencode, workbuddy])
    // 已知68：打开之前那次只认验过并且通过的，不用再等一遍验签；上次没通过的照旧现验。
    expect(known(scripts[2])).toEqual([opencode])
    // Installing verifies what it finds anew, before and after.
    expect(scripts.length).toBeGreaterThan(3)
    expect(scripts.slice(3).map(known)).toEqual(scripts.slice(3).map(() => []))
  })

  it('lets a launch lean on a pass it or a scan made, never on a remembered failure', async () => {
    const f = fixture()
    const known = (index: number) => {
      const script = Buffer.from(f.execute.mock.calls.filter(([spec]) => spec.executable === powershell)[index][0].argv.at(-1)!, 'base64').toString('utf16le')
      return JSON.parse(Buffer.from(/\$knownBase64 = '([A-Za-z0-9+/=]*)'/.exec(script)![1], 'base64').toString('utf8'))
    }
    f.setInventory([candidate('opencode', { signatureStamp: '123:456:789', signatureStatus: 'HashMismatch' })])
    await f.runtime.scan()
    // The failure is not offered, so this launch has the script check the file again (the stand-in passes now).
    f.setInventory([candidate('opencode', { signatureStamp: '123:456:789' })])
    await f.runtime.launch('opencode')
    expect(known(1)).toEqual([])
    // The pass that launch made is what the next one leans on.
    await f.runtime.launch('opencode')
    expect(known(2)).toEqual([{ path: candidate('opencode').path, stamp: '123:456:789', status: 'Valid', subject: subjects.opencode, version: '1.2.3' }])
    expect(f.launchProcess).toHaveBeenCalledTimes(2)
  })

  it('forgets a pass once the registered version is too long to compare exactly', async () => {
    const f = fixture()
    const known = (index: number) => {
      const script = Buffer.from(f.execute.mock.calls.filter(([spec]) => spec.executable === powershell)[index][0].argv.at(-1)!, 'base64').toString('utf16le')
      return JSON.parse(Buffer.from(/\$knownBase64 = '([A-Za-z0-9+/=]*)'/.exec(script)![1], 'base64').toString('utf8'))
    }
    f.setInventory([candidate('opencode', { signatureStamp: '123:456:789' })])
    await f.runtime.scan()
    f.setInventory([candidate('opencode', { signatureStamp: '123:456:789', version: 'x'.repeat(257) })])
    await f.runtime.scan({ force: true })
    expect(known(1)).toHaveLength(1)
    // Cut short or left blank it would match another version, or none at all.
    await f.runtime.launch('opencode')
    expect(known(2)).toEqual([])
  })

  it('embeds remembered signatures as base64 so registry text never becomes PowerShell source', () => {
    const hostile = { path: "C:\\Evil'; Start-Process calc; '\\WorkBuddy.exe", stamp: '1:2:3', status: "Valid'$(calc)", subject: '`"; calc', version: "1'; calc; '" }
    const script = windowsExternalClientInventoryScript([hostile])
    expect(script).not.toContain('Start-Process')
    expect(script).not.toContain('calc')
    const encoded = /\$knownBase64 = '([A-Za-z0-9+/=]*)'/.exec(script)![1]
    expect(JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'))).toEqual([hostile])
    expect(script).toContain('Get-AuthenticodeSignature -LiteralPath $exe')
  })

  // ConstrainedLanguage refuses [Convert] and [System.Text.Encoding], so the script
  // decodes the list itself; the Windows packaging job runs that for real.
  it('encodes remembered signatures as base64 of ASCII-only JSON that the script decodes without .NET', () => {
    const entries = [
      { path: 'C:\\Users\\张三\\AppData\\Local\\WorkBuddy\\WorkBuddy.exe', stamp: '1:2:3', status: 'Valid', subject: subjects.workbuddy, version: '1.0.0' },
      { path: 'D:\\工具\\OpenCode\\OpenCode.exe', stamp: '4:5:6', status: 'Valid', subject: subjects.opencode, version: "2.0 'β' 😀" },
    ]
    const encoded = encodeKnownExternalClientSignatures(entries)
    const text = Buffer.from(encoded, 'base64').toString('latin1')
    expect(text).toMatch(/^[\x20-\x7e]+$/)
    expect(JSON.parse(text)).toEqual(entries)
    expect(decodeLikeTheInventoryScript(encoded)).toBe(text)
    // Every padding length, and the empty list a scan without remembered signatures sends.
    for (const sample of ['[]', '["a"]', '["ab"]', '["abc"]']) {
      expect(decodeLikeTheInventoryScript(Buffer.from(sample, 'latin1').toString('base64'))).toBe(sample)
    }
    expect(encodeKnownExternalClientSignatures([])).toBe(Buffer.from('[]').toString('base64'))
    const script = windowsExternalClientInventoryScript(entries)
    expect(script).toContain(`$knownBase64 = '${encoded}'`)
    expect(script).toContain("  $knownIndex = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'.IndexOf($knownCharacter)\n  if ($knownIndex -lt 0) { continue }\n  $knownBits = (($knownBits -band 1023) -shl 6) -bor $knownIndex\n  $knownBitCount += 6\n  if ($knownBitCount -ge 8) { $knownBitCount -= 8; [string][char](($knownBits -shr $knownBitCount) -band 255) }")
  })

  // 2026-11-10 客户电脑：应用控制策略让 PowerShell 一律跑在受限语言模式，盘点脚本第一行的
  // Stopwatch 就被拒，读记住的签名那句再被拒，整条退出码 1，三张客户端卡都是「命令执行失败（退出码 1）」。
  it('builds the inventory from what ConstrainedLanguage allows, leaving .NET calls to FullLanguage branches', () => {
    // The Windows packaging job runs it under ConstrainedLanguage for real (e2e/windows-powershell-probes-smoke.mjs).
    for (const only of [undefined, 'workbuddy', 'claudeDesktop', 'opencode'] as const) {
      const script = windowsExternalClientInventoryScript([{ path: candidate('opencode').path, stamp: '1:2:3', status: 'Valid', subject: subjects.opencode, version: '1.2.3' }], only)
      const lines = script.split('\n')
      expect(lines[0]).toBe('$clock = [datetime]::UtcNow')
      expect(lines[1]).toBe(powerShellUtf8OutputStatement)
      const body = lines.slice(2).join('\n')
      expect(body).not.toMatch(/::new\(|New-Object|\[pscustomobject\]|System\.Collections|Stopwatch|\[Convert\]|System\.Text/)
      // Type literals: core types, an enum value (reading one is allowed), and the one System.IO.Path call below.
      expect([...new Set([...body.matchAll(/\[([A-Za-z][A-Za-z0-9.]*)\]/g)].map((match) => match[1]))].sort()).toEqual(['System.IO.FileAttributes', 'System.IO.Path', 'char', 'datetime', 'int', 'ordered', 'string'])
      // Method calls: on strings and hashtables, which ConstrainedLanguage allows, plus the two .NET calls below.
      expect([...new Set([...body.matchAll(/(?:\.|::)([A-Za-z]+)\(/g)].map((match) => match[1]))].sort()).toEqual(['ContainsKey', 'GetFullPath', 'GetValue', 'IndexOf', 'Split', 'Substring', 'ToCharArray', 'Trim'])
      expect([...new Set([...body.matchAll(/\]::([A-Za-z]+)/g)].map((match) => match[1]))].sort()).toEqual(['GetFullPath', 'ReparsePoint', 'UtcNow'])
      expect(body).toContain("    if ($fullLanguage) {\n      if ([System.IO.Path]::GetFullPath($candidate) -ine $candidate) { return 'invalid' }\n    } elseif (")
      expect(body).toContain('    if ($fullLanguage) { $value = $key.GetValue($name) }\n    elseif (@($key.Property) -contains $name) { $value = Get-ItemPropertyValue -LiteralPath $key.PSPath -Name $name }')
      expect(body).toContain("$fullLanguage = $ExecutionContext.SessionState.LanguageMode -eq 'FullLanguage'")
      expect(body.endsWith(buildPowerShellJsonOutputStatements('@{ clients=@($clients); errors=$errors; errorDetails=$errorDetails; registryFailures=@($registryFailures); rejected=@($rejected); timings=$timings } | ConvertTo-Json -Depth 5 -Compress').join('\n'))).toBe(true)
    }
  })

  it('turns away in ConstrainedLanguage every path GetFullPath could rewrite', () => {
    const script = windowsExternalClientInventoryScript()
    const pattern = /\} elseif \(\$candidate\.Length -ge 260 -or \$candidate -match '([^']+)'\) \{ return 'invalid' \}/.exec(script)![1]
    // .NET and JavaScript read this pattern the same way: alternation, classes, an optional and a non-capturing group.
    const rewritable = new RegExp(pattern)
    for (const kept of [
      'C:\\Users\\张三\\AppData\\Local\\WorkBuddy\\WorkBuddy.exe',
      'C:\\Program Files\\OpenCode\\OpenCode.exe',
      'C:\\Users\\Tester\\.config\\a..b\\WorkBuddy.exe',
    ]) expect(rewritable.test(kept), kept).toBe(false)
    for (const refused of [
      'C:\\Users\\.\\WorkBuddy.exe', 'C:\\Users\\..\\WorkBuddy.exe', 'C:\\Users\\Tester\\..',
      'C:\\Users\\\\WorkBuddy.exe', 'C:\\Users/WorkBuddy.exe', 'C:\\Users\\',
      'C:\\WorkBuddy.\\WorkBuddy.exe', 'C:\\WorkBuddy \\WorkBuddy.exe', 'C:\\Users\\WorkBuddy.exe.', 'C:\\Users\\WorkBuddy.exe ',
      'C:\\PROGRA~1\\WorkBuddy\\WorkBuddy.exe', 'C:\\Users\\ADMINI~1\\WorkBuddy.exe',
    ]) expect(rewritable.test(refused), refused).toBe(true)
  })

  it('reports probe failure separately from absence and refuses installation while status is uncertain', async () => {
    const f = fixture()
    f.execute.mockRejectedValue(new Error('PowerShell probe timed out'))
    expect((await f.runtime.scan()).every((status) => status.detectionError?.includes('timed out'))).toBe(true)
    await expect(f.runtime.install('workbuddy')).rejects.toThrow('无法确认当前安装状态')
    expect(f.execute.mock.calls.some(([spec]) => spec.executable === winget)).toBe(false)
  })

  it('keeps a per-tool AppX failure from hiding other clients', async () => {
    const f = fixture()
    f.setInventory([candidate('workbuddy')], { claudeDesktop: 'AppX unavailable' })
    const statuses = await f.runtime.scan()
    expect(statuses[1]).toMatchObject({ installed: false, detectionError: 'AppX unavailable' })
    expect(statuses[0]).toMatchObject({ installed: true, detectionError: null })
  })

  it.each([
    { path: '\\\\attacker\\share\\Claude.exe' },
    { path: 'C:\\Users\\Tester\\Claude.exe:payload.exe' },
    { path: 'C:\\Users\\Tester\\cmd.exe' },
    { signatureStatus: 'HashMismatch' },
    { signatureStatus: 'NotSigned' },
    { signatureSubject: 'CN=Attacker, O=Attacker' },
    { signatureSubject: 'CN="Anthropic, PBC.evil", O="Anthropic, PBC.evil"' },
  ])('refuses unsafe executable locations or signatures: %j', async (extra) => {
    const f = fixture()
    f.setInventory([candidate('claudeDesktop', extra)])
    expect((await f.runtime.scan())[1]).toMatchObject({ installed: false, launchSupported: false, detectionError: expect.any(String) })
    await expect(f.runtime.launch('claudeDesktop')).rejects.toThrow()
    expect(f.launchProcess).not.toHaveBeenCalled()
  })

  it('refuses redirected paths even if the executable has an expected name', async () => {
    const f = fixture({ verifyPath: async () => 'C:\\redirected\\Claude.exe' })
    f.setInventory([candidate('claudeDesktop')])
    expect((await f.runtime.scan())[1].detectionError).toContain('符号链接')
  })

  it.each([
    { publisher: 'CN="Anthropic, PBC.evil"' },
    { family: 'Claude_attacker' },
    { applicationId: 'Claude_pzs8sxrjxfjjc!Attacker' },
    { path: 'C:\\Users\\Tester\\app\\Claude.exe', installLocation: 'C:\\Users\\Tester' },
  ])('rejects forged Claude AppX metadata: %j', async (extra) => {
    const f = fixture()
    f.setInventory([appx(extra)])
    expect((await f.runtime.scan())[1].detectionError).toContain('AppX')
  })

  // 10-24 yoyo 真机：新应用存到 D 盘时，C 盘那一级是系统放的链接，核对照样不过，只把话换成怎么移回去。
  const appxIdentityRefused = async (value: string, kind: string) => {
    if (kind === 'appx-file') throw new Error('客户端 AppX 路径身份无法验证')
    return value
  }

  it('explains a Claude package Windows keeps on another drive, and still refuses it', async () => {
    const inspectAppxVolumeLink = vi.fn(() => ({ drive: 'D' }))
    const f = fixture({ verifyPath: appxIdentityRefused, inspectAppxVolumeLink })
    f.setInventory([appx()])
    const claude = (await f.runtime.scan())[1]
    expect(claude).toMatchObject({ installed: false, detectionError: buildClaudeDesktopOtherVolumeMessage('D', 'C') })
    expect(claude.detectionError).toBe('Claude Desktop 安装在 D 盘，星芒无法识别，需移回 C 盘才能使用：请先完全退出 Claude，在 Windows 设置的「已安装的应用」中找到 Claude，点击「…」→「移动」并选择 C 盘，再返回点击「重新检测」。如没有「移动」选项，请在 Windows 设置中搜索「新内容的保存位置」，将「新的应用将保存到」改回 C 盘，再卸载 Claude，返回星芒重新安装。')
    expect(inspectAppxVolumeLink).toHaveBeenCalledExactlyOnceWith('C:\\Program Files\\WindowsApps\\Claude_2.110.1.0_x64__pzs8sxrjxfjjc', 'C')
    await expect(f.runtime.launch('claudeDesktop')).rejects.toThrow('安装在 D 盘')
    expect(f.launchProcess).not.toHaveBeenCalled()
  })

  it.each([
    ['the link is not recognized', appxIdentityRefused, {}, (): AppxVolumeLink | null => null, '客户端 AppX 路径身份无法验证'],
    ['another identity check failed', undefined, { publisher: 'CN="Anthropic, PBC.evil"' }, (): AppxVolumeLink | null => ({ drive: 'D' }), 'Claude 桌面端 AppX 身份或安装路径不可信'],
    ['the registered location does not hold the executable', appxIdentityRefused, { installLocation: 'C:\\Program Files\\WindowsApps\\Claude_9.9.9.9_x64__pzs8sxrjxfjjc' }, (): AppxVolumeLink | null => ({ drive: 'D' }), '客户端 AppX 路径身份无法验证'],
    ['the location is outside WindowsApps', appxIdentityRefused, { path: 'C:\\Users\\Tester\\Claude\\app\\Claude.exe', installLocation: 'C:\\Users\\Tester\\Claude' }, (): AppxVolumeLink | null => ({ drive: 'D' }), '客户端 AppX 路径身份无法验证'],
  ] as const)('keeps the original sentence when %s', async (_label, verifyPath, extra, link, expected) => {
    const f = fixture({ ...(verifyPath ? { verifyPath } : {}), inspectAppxVolumeLink: link })
    f.setInventory([appx(extra)])
    expect((await f.runtime.scan())[1].detectionError).toBe(expected)
  })

  // 只有已下架的 OpenCode 没有别的路（yoyo 2026-12-06）：还在管的两家都用不上「装不了」那句。
  it('shows no client the missing-winget hint, without consulting a PATH alias', async () => {
    const f = fixture({ resolveWingetExecutable: async () => ({ executable: null, reason: 'Microsoft App Installer missing' }) })
    expect((await f.runtime.scan()).map((status) => [status.tool, status.installSupported, status.installHint])).toEqual([
      ['workbuddy', false, null], ['claudeDesktop', true, null],
    ])
    expect(f.execute.mock.calls.some(([spec]) => /winget/i.test(spec.executable))).toBe(false)
  })

  it('keeps the raw winget failure off the cards and logs it once per distinct reason', async () => {
    const onWingetUnavailable = vi.fn()
    let reason = "系统级 winget 解析失败：ENOENT: no such file or directory, realpath 'C:\\Program Files\\WindowsApps\\x\\winget.exe'"
    let clock = 0
    const f = fixture({
      resolveWingetExecutable: async () => ({ executable: null, reason }),
      onWingetUnavailable, now: () => clock,
    })
    const statuses = await f.runtime.scan()
    expect(statuses.map((entry) => entry.installHint)).toEqual([null, null])
    expect(statuses.map((entry) => entry.officialDownloadUrl)).toEqual([null, null])
    clock += 10 * 60_000
    await f.runtime.scan({ force: true })
    expect(onWingetUnavailable.mock.calls).toEqual([[reason]])
    reason = '未检测到系统级 Microsoft App Installer 包'
    await f.runtime.scan({ force: true })
    expect(onWingetUnavailable.mock.calls.map(([logged]) => logged)).toEqual([expect.stringContaining('ENOENT'), reason])
  })

  it('still reports a broken winget source for OpenCode, which has no other route', async () => {
    const f = fixture()
    f.execute.mockImplementation(async (spec) => {
      if (spec.executable === winget) throw wingetError({ exitCode: 0x8a15000f })
      return commandResult(spec, '{"clients":[],"errors":{}}')
    })
    await expect(f.runtime.install('opencode')).rejects.toThrow('安装未完成（错误码 0x8a15000f），请查看运行日志中的安装器输出。')
  })

  it('reports the installer start even when winget splits it across output chunks', async () => {
    const f = fixture()
    const progress: ExternalClientInstallProgress[] = []
    f.execute.mockImplementation(async (spec, options) => {
      if (spec.executable === winget) {
        options?.onOutput?.({ stream: 'stdout', text: 'Starting package in' })
        options?.onOutput?.({ stream: 'stdout', text: 'stall...' })
        throw wingetError()
      }
      return commandResult(spec, '{"clients":[],"errors":{}}')
    })
    await expect(f.runtime.install('opencode', (event) => progress.push(event))).rejects.toThrow('无法连接微软的软件下载源')
    expect(progress.map((event) => event.phase)).toContain('installing')
  })

  it('detects an installer start at the beginning of a large output chunk before retaining its tail', async () => {
    const f = fixture()
    const progress: ExternalClientInstallProgress[] = []
    f.execute.mockImplementation(async (spec, options) => {
      if (spec.executable === winget) {
        options?.onOutput?.({ stream: 'stdout', text: 'Starting package install...\n' + 'x'.repeat(4096) })
        throw wingetError()
      }
      return commandResult(spec, '{"clients":[],"errors":{}}')
    })
    await expect(f.runtime.install('opencode', (event) => progress.push(event))).rejects.toThrow('无法连接微软的软件下载源')
    expect(progress.map((event) => event.phase)).toContain('installing')
  })

  it('explains a source connection failure with its error code', async () => {
    const f = fixture()
    f.execute.mockImplementation(async (spec) => {
      if (spec.executable === winget) throw wingetError()
      return commandResult(spec, '{"clients":[],"errors":{}}')
    })
    await expect(f.runtime.install('opencode')).rejects.toThrow('无法连接微软的软件下载源（错误码 0x80072efd）')
  })

  // yoyo 2026-11-18「下线」：星芒不装 WorkBuddy、也不给下载，客户自己装好以后认出来、自动连上。
  it.each([
    ['with', { executable: winget, reason: null }],
    ['without', { executable: null, reason: 'Microsoft App Installer missing' }],
  ] as const)('offers neither a download page nor an installer for WorkBuddy %s winget', async (_label, resolution) => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => { throw new Error('Unexpected download') })
    const f = fixture({ resolveWingetExecutable: async () => resolution, fetch })
    expect((await f.runtime.scan())[0]).toMatchObject({
      tool: 'workbuddy', installed: false, installSupported: false, installHint: null, officialDownloadUrl: null,
    })
    await expect(f.runtime.install('workbuddy')).rejects.toThrow('当前系统不支持一键安装')
    expect(f.execute.mock.calls.every(([spec]) => spec.executable === powershell)).toBe(true)
    expect(fetch).not.toHaveBeenCalled()
  })

  it('recognises a WorkBuddy the customer installed themselves, on another drive too', async () => {
    const f = fixture()
    const elsewhere = 'D:\\WorkBuddy\\WorkBuddy.exe'
    f.setInventory([candidate('workbuddy', { path: elsewhere, version: '5.6.0' })])
    expect((await f.runtime.scan())[0]).toMatchObject({
      installed: true, version: '5.6.0', path: elsewhere, installDirectory: 'D:\\WorkBuddy', launchSupported: true, detectionError: null,
    })
    await expect(f.runtime.install('workbuddy')).resolves.toMatchObject({ installed: true })
    await f.runtime.launch('workbuddy')
    expect(f.launchProcess).toHaveBeenCalledWith(expect.objectContaining({ executable: explorer, argv: [elsewhere] }))
  })

  // 总单 #35（11-18 N10）：同一版装了两份（自己目录下一份、Program Files 一份，两条卸载登记）时，开着哪份都算开着，
  // 跟登记的先后无关；首页显示、打开用的是先认出来的那份。
  it('counts either of two installs of the same edition as running, whichever record comes first', async () => {
    const f = fixture()
    const mine = candidate('claudeDesktop')
    const machine = candidate('claudeDesktop', { path: 'C:\\Program Files\\Claude\\Claude.exe' })
    const claude = async () => (await f.runtime.scan({ force: true })).find((status) => status.tool === 'claudeDesktop')
    for (const [first, second] of [[mine, machine], [machine, mine]]) {
      f.setInventory([first, { ...second, running: true }])
      expect(await claude()).toMatchObject({ installed: true, path: first.path, running: true, detectionError: null })
      f.setInventory([{ ...first, running: true }, second])
      expect(await claude()).toMatchObject({ installed: true, path: first.path, running: true })
      f.setInventory([first, second])
      expect(await claude()).toMatchObject({ installed: true, path: first.path, running: false })
    }
  })

  // 2026-11-18 拆官方安装包核实：海外版 WorkBuddy AI 是另一个程序名、另一条卸载登记，星芒以前认不出。
  describe('WorkBuddy editions on Windows', () => {
    const overseasPath = 'C:\\Users\\Tester\\AppData\\Local\\Programs\\WorkBuddyAI\\WorkBuddyAI.exe'

    it('recognises the overseas edition by its own program name and says which editions are installed', async () => {
      const f = fixture()
      f.setInventory([candidate('workbuddy', { edition: 'overseas', path: overseasPath })])
      expect((await f.runtime.scan())[0]).toMatchObject({ installed: true, path: overseasPath, detectionError: null, workBuddyEditions: ['overseas'] })
      f.setInventory([candidate('workbuddy', { edition: 'domestic' }), candidate('workbuddy', { edition: 'overseas', path: overseasPath, running: true })])
      expect((await f.runtime.scan({ force: true }))[0]).toMatchObject({
        installed: true, path: candidate('workbuddy').path, running: true, workBuddyEditions: ['domestic', 'overseas'],
      })
    })

    it.each([
      ['an overseas record pointing at the domestic program', { edition: 'overseas' }],
      ['a domestic record pointing at the overseas program', { edition: 'domestic', path: overseasPath }],
      ['an edition it does not know', { edition: 'beta' }],
    ])('refuses %s', async (_case, extra) => {
      const f = fixture()
      f.setInventory([candidate('workbuddy', extra)])
      expect((await f.runtime.scan())[0]).toMatchObject({ installed: false, detectionError: '客户端可执行文件路径无效' })
    })

    it('keeps the signature check for both editions', async () => {
      const f = fixture()
      f.setInventory([candidate('workbuddy', { edition: 'overseas', path: overseasPath, signatureSubject: 'CN=Someone Else' })])
      expect((await f.runtime.scan())[0]).toMatchObject({ installed: false, detectionError: expect.stringContaining('签名') })
    })

    it('reads both uninstall records and tells the two names apart', () => {
      const script = windowsExternalClientInventoryScript()
      expect(script).toContain("@{ tool='workbuddy'; edition='domestic'; code='BFD312E9-1019-4F57-9F44-F86246833B50';")
      expect(script).toContain("@{ tool='workbuddy'; edition='overseas'; code='C02C88CB-5DAE-4330-AEC1-572CFD048A59';")
      expect(script).toContain("exe='WorkBuddyAI.exe'")
      expect(script).toContain('Get-Process -Name WorkBuddy,WorkBuddyAI,Claude')
      const names = [...script.matchAll(/@\{ tool='workbuddy'; edition='(\w+)'; code='[^']+'; name='([^']+)'/g)].map((match) => [match[1], new RegExp(match[2], 'i')] as const)
      expect(names.map(([edition]) => edition)).toEqual(['domestic', 'overseas'])
      const [[, domestic], [, overseas]] = names
      for (const name of ['WorkBuddy', 'WorkBuddy 5.6.0', 'workbuddy']) expect([domestic.test(name), overseas.test(name)], name).toEqual([true, false])
      for (const name of ['WorkBuddy AI', 'WorkBuddyAI', 'WorkBuddy AI 1.0.2']) expect([domestic.test(name), overseas.test(name)], name).toEqual([false, true])
      for (const name of ['WorkBuddyX', 'CodeBuddy']) expect([domestic.test(name), overseas.test(name)], name).toEqual([false, false])
      expect(windowsExternalClientProcessScript('workbuddy')).toContain('Get-Process -Name WorkBuddy,WorkBuddyAI ')
    })

    it('hands install records it found but did not accept to the log once, and only from a full scan', async () => {
      const onClientsRejected = vi.fn()
      const f = fixture({ onClientsRejected })
      const rejected = [{ tool: 'workbuddy', path: 'D:\\Moved\\WorkBuddy\\WorkBuddy.exe', reason: 'reparse' }]
      f.setInventory([], {}, [...rejected, { tool: 'notepad', path: 'C:\\x.exe', reason: 'reparse' }, { tool: 'opencode', path: 'C:\\y.exe', reason: 'made-up' }])
      await f.runtime.scan()
      await f.runtime.scan({ force: true })
      await f.runtime.scanOne('workbuddy')
      expect(onClientsRejected.mock.calls).toEqual([[rejected]])
    })

    it('looks at WorkBuddy alone on request and lets the next few minutes of scans see what it found', async () => {
      const f = fixture()
      expect((await f.runtime.scan())[0]).toMatchObject({ installed: false })
      f.setInventory([candidate('workbuddy', { edition: 'overseas', path: overseasPath })])
      f.execute.mockClear()
      expect(await f.runtime.scanOne('workbuddy')).toMatchObject({ installed: true, workBuddyEditions: ['overseas'] })
      const scripts = f.execute.mock.calls.map(([spec]) => Buffer.from(spec.argv[spec.argv.length - 1], 'base64').toString('utf16le'))
      expect(scripts).toHaveLength(1)
      expect(scripts[0]).toContain("$products = @($products | Where-Object { $_.tool -ceq 'workbuddy' })")
      // The cached full scan now says WorkBuddy is installed, without another inventory.
      f.execute.mockClear()
      expect((await f.runtime.scan())[0]).toMatchObject({ installed: true, workBuddyEditions: ['overseas'] })
      expect(f.execute).not.toHaveBeenCalled()
    })

    it('does not fold a look at WorkBuddy into a scan that was thrown away meanwhile', async () => {
      const f = fixture()
      await f.runtime.scan()
      f.setInventory([candidate('workbuddy')])
      const gate = deferred()
      const allowed = f.execute.getMockImplementation()!
      // The look reads the machine with WorkBuddy on it and answers only after a launch has thrown the cache away.
      f.execute.mockImplementationOnce(async (spec, options) => { const result = await allowed(spec, options); await gate.promise; return result })
      const looking = f.runtime.scanOne('workbuddy')
      f.setInventory([])
      await f.runtime.launch('opencode').catch(() => undefined)
      // A full scan after the launch fills the cache with the machine as it is now.
      expect((await f.runtime.scan())[0]).toMatchObject({ installed: false })
      gate.resolve()
      expect(await looking).toMatchObject({ installed: true })
      f.execute.mockClear()
      expect((await f.runtime.scan())[0]).toMatchObject({ installed: false })
      expect(f.execute).not.toHaveBeenCalled()
    })
  })

  it('uses the trusted Explorer broker for user applications even in trusted-only mode', async () => {
    const f = fixture({ windowsExecutionMode: 'trusted-only' })
    f.setInventory([candidate('opencode')])
    await f.runtime.launch('opencode')
    expect(f.launchProcess).toHaveBeenCalledWith(expect.objectContaining({ executable: explorer, argv: [candidate('opencode').path], cwd: machinePaths.systemRoot, windowsHide: false }))
    expect(f.execute.mock.calls.some(([spec]) => spec.executable.endsWith('OpenCode.exe'))).toBe(false)
  })

  it('launches Claude Store through its fixed AUMID without waiting behind other tools\' installs', async () => {
    // yoyo 2026-10-16 真机：装着 Claude Code 点 Claude Desktop「打开」，以前要等 Claude Code 装完。
    const queue = new InstallationQueue()
    const gate = deferred()
    const otherInstall = queue.enqueue('cli:install:claude', () => gate.promise)
    const f = fixture({ installationQueue: queue })
    f.setInventory([appx()])
    await f.runtime.launch('claudeDesktop')
    expect(f.launchProcess).toHaveBeenCalledWith(expect.objectContaining({ executable: explorer, argv: ['shell:AppsFolder\\Claude_pzs8sxrjxfjjc!Claude'], windowsHide: false }))
    expect(queue.snapshot()).toEqual({ activeKeys: ['cli:install:claude'], pendingKeys: [] })
    gate.resolve()
    await otherInstall
  })

  it('lets Claude Desktop have its Claude Code program placed before Explorer opens it, and opens it whatever happens', async () => {
    const order: string[] = []
    const prepareClaudeDesktopLaunch = vi.fn(async (_client: { path: string; running: boolean; isRunning?: () => Promise<boolean | null> }) => {
      order.push('prepare')
      throw new Error('npm mirror unreachable')
    })
    const onLaunchTiming = vi.fn()
    const f = fixture({ prepareClaudeDesktopLaunch, onLaunchTiming })
    f.launchProcess.mockImplementation(async () => { order.push('launch') })
    f.setInventory([appx({ running: false })])
    await f.runtime.launch('claudeDesktop')
    expect(order).toEqual(['prepare', 'launch'])
    expect(prepareClaudeDesktopLaunch).toHaveBeenCalledWith(expect.objectContaining({ path: appx().path, running: false }))
    expect(onLaunchTiming).toHaveBeenCalledWith(expect.objectContaining({ tool: 'claudeDesktop', prepareMs: expect.any(Number) }))
    // 下完、放进去之前再问一次开着没有：只看那一个进程名的路径。
    f.execute.mockImplementation(async (spec) => commandResult(spec, JSON.stringify([appx().path])))
    await expect(prepareClaudeDesktopLaunch.mock.calls[0][0].isRunning?.()).resolves.toBe(true)
  })

  it('brings back only the skip the customer can fix: 星芒 running elevated', async () => {
    const outcomes = [
      { status: 'skipped', reason: 'not-same-user' },
      { status: 'skipped', reason: 'running' },
      { status: 'placed', version: '2.1.325' },
    ] as const
    const prepareClaudeDesktopLaunch = vi.fn(async () => outcomes[prepareClaudeDesktopLaunch.mock.calls.length - 1])
    const f = fixture({ prepareClaudeDesktopLaunch })
    f.setInventory([appx({ running: false })])
    await expect(f.runtime.launch('claudeDesktop')).resolves.toEqual({ preparationSkipped: 'elevated' })
    await expect(f.runtime.launch('claudeDesktop')).resolves.toEqual({})
    await expect(f.runtime.launch('claudeDesktop')).resolves.toEqual({})
    expect(f.launchProcess).toHaveBeenCalledTimes(3)
  })

  it('maps seed outcomes to what the home page has to say', () => {
    expect(buildExternalClientLaunchResult({ status: 'skipped', reason: 'not-same-user' })).toEqual({ preparationSkipped: 'elevated' })
    for (const reason of ['remote-off', 'running', 'download-failed', 'disk-space', 'timeout'] as const)
      expect(buildExternalClientLaunchResult({ status: 'skipped', reason })).toEqual({})
    expect(buildExternalClientLaunchResult({ status: 'present', version: '2.1.325' })).toEqual({})
    expect(buildExternalClientLaunchResult(undefined)).toEqual({})
  })

  it('never prepares anything for the other desktop clients', async () => {
    const prepareClaudeDesktopLaunch = vi.fn(async () => undefined)
    const f = fixture({ prepareClaudeDesktopLaunch })
    f.setInventory([candidate('workbuddy'), candidate('opencode')])
    await f.runtime.launch('workbuddy')
    await f.runtime.launch('opencode')
    expect(prepareClaudeDesktopLaunch).not.toHaveBeenCalled()
    expect(f.launchProcess).toHaveBeenCalledTimes(2)
  })

  it('waits for the same client\'s own install before launching it', async () => {
    const queue = new InstallationQueue()
    const gate = deferred()
    void queue.enqueue('cli:install:claude', () => gate.promise)
    const f = fixture({ installationQueue: queue })
    f.setInventory([candidate('workbuddy')])
    // Queued behind the Claude Code install, so the WorkBuddy install has not finished yet.
    const installed = f.runtime.install('workbuddy')
    const opened = f.runtime.launch('workbuddy')
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(f.launchProcess).not.toHaveBeenCalled()
    gate.resolve()
    await installed
    await opened
    expect(f.launchProcess).toHaveBeenCalledWith(expect.objectContaining({ argv: [candidate('workbuddy').path] }))
  })

  it('opens a client once when its open is clicked again while the first one is on its way', async () => {
    const f = fixture()
    f.setInventory([candidate('opencode')])
    const first = f.runtime.launch('opencode')
    const second = f.runtime.launch('opencode')
    expect(second).toBe(first)
    await Promise.all([first, second])
    expect(f.launchProcess).toHaveBeenCalledTimes(1)
    await f.runtime.launch('opencode')
    expect(f.launchProcess).toHaveBeenCalledTimes(2)
  })

  it('holds an install of a client until its launch has been handed to Explorer', async () => {
    const handedOff = deferred()
    const launchProcess = vi.fn(() => handedOff.promise)
    const f = fixture({ launchProcess })
    f.setInventory([candidate('opencode')])
    const opened = f.runtime.launch('opencode')
    await vi.waitFor(() => expect(launchProcess).toHaveBeenCalledTimes(1))
    const inventoriesBeforeInstall = f.execute.mock.calls.length
    const installed = f.runtime.install('opencode')
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(f.execute.mock.calls.length).toBe(inventoriesBeforeInstall)
    handedOff.resolve()
    await opened
    await expect(installed).resolves.toMatchObject({ installed: true })
    expect(f.execute.mock.calls.length).toBeGreaterThan(inventoriesBeforeInstall)
  })

  it('has the inventory before a launch look at the client being opened alone, AppX only for Claude Desktop', async () => {
    const f = fixture()
    f.setInventory([candidate('workbuddy'), appx(), candidate('opencode')])
    await f.runtime.launch('workbuddy')
    await f.runtime.launch('claudeDesktop')
    await f.runtime.scan()
    const [workbuddy, claude, scan] = f.execute.mock.calls
      .filter(([spec]) => spec.executable === powershell)
      .map(([spec]) => Buffer.from(spec.argv.at(-1)!, 'base64').toString('utf16le'))
    expect(workbuddy).toContain("$products = @($products | Where-Object { $_.tool -ceq 'workbuddy' })")
    expect(workbuddy).not.toContain('Get-AppxPackage')
    expect(workbuddy).not.toContain("'Appx'")
    expect(claude).toContain("$products = @($products | Where-Object { $_.tool -ceq 'claudeDesktop' })")
    expect(claude).toContain('Get-AppxPackage -Name Claude')
    expect(claude).toContain("'Appx'")
    // Every check on the client being opened stays.
    for (const script of [workbuddy, claude]) {
      expect(script).toContain('Get-AuthenticodeSignature -LiteralPath $exe')
      expect(script).toContain('Get-LocalExecutableRejection $exe')
      expect(script).toContain('foreach ($root in $roots)')
    }
    expect(scan).not.toContain('Where-Object { $_.tool')
    expect(scan).toContain('Get-AppxPackage -Name Claude')
    expect(f.launchProcess).toHaveBeenNthCalledWith(1, expect.objectContaining({ argv: [candidate('workbuddy').path] }))
    expect(f.launchProcess).toHaveBeenNthCalledWith(2, expect.objectContaining({ argv: ['shell:AppsFolder\\Claude_pzs8sxrjxfjjc!Claude'] }))
    // @ts-expect-error only the three clients compile; anything else is refused at run time as well
    expect(() => windowsExternalClientInventoryScript([], "workbuddy' }); calc; #")).toThrow('未知客户端')
  })

  it('logs how long each part of a launch took, the inventory script\'s own sections included', async () => {
    let clock = 1_000
    const queue = new InstallationQueue()
    const gate = deferred()
    void queue.enqueue('existing-install', () => gate.promise)
    const onLaunchTiming = vi.fn<NonNullable<ExternalClientRuntimeOptions['onLaunchTiming']>>()
    const f = fixture({ now: () => clock, installationQueue: queue, onLaunchTiming, launchProcess: async () => { clock += 50 } })
    const sections = { importMs: 310, registryMs: 920, processMs: 45, clientsMs: 130, signatureMs: 0, signaturesChecked: 0, signaturesReused: 1 }
    f.execute.mockImplementation(async (spec) => {
      clock += 2_000
      return { ...commandResult(spec, JSON.stringify({ clients: [candidate('workbuddy')], errors: {}, timings: sections })), durationMs: 1_900 }
    })
    // Only the client's own install is waited for: queued behind another tool, then 2 s of its own check.
    const installed = f.runtime.install('workbuddy')
    const opened = f.runtime.launch('workbuddy')
    clock += 250
    gate.resolve()
    await installed
    await opened
    expect(onLaunchTiming.mock.calls).toEqual([[{ tool: 'workbuddy', queueWaitMs: 2_250, inventoryMs: 2_000, launchMs: 50, powershellMs: 1_900, ...sections }]])
  })

  it('passes on only the section timings the script reported as plain non-negative whole numbers', async () => {
    const onLaunchTiming = vi.fn<NonNullable<ExternalClientRuntimeOptions['onLaunchTiming']>>()
    const f = fixture({ onLaunchTiming })
    const printed: unknown[] = [
      { importMs: -1, registryMs: 1.5, processMs: '45', appxMs: 2 ** 60, clientsMs: 130, signaturesChecked: null, launchMs: 1, tool: 'claudeDesktop' },
      // An older script printed none; a malformed list loses only the log line.
      undefined, ['not', 'a', 'map'], 'slow',
    ]
    for (const timings of printed) {
      f.execute.mockImplementationOnce(async (spec) => ({ ...commandResult(spec, JSON.stringify({ clients: [candidate('opencode')], errors: {}, timings })), durationMs: 700 }))
      await f.runtime.launch('opencode')
    }
    const logged = onLaunchTiming.mock.calls.map(([timing]) => timing)
    expect(logged.map(({ queueWaitMs, inventoryMs, launchMs, ...rest }) => rest)).toEqual([
      { tool: 'opencode', powershellMs: 700, clientsMs: 130 },
      { tool: 'opencode', powershellMs: 700 }, { tool: 'opencode', powershellMs: 700 }, { tool: 'opencode', powershellMs: 700 },
    ])
    expect(logged.every(({ queueWaitMs, inventoryMs, launchMs }) => [queueWaitMs, inventoryMs, launchMs].every((value) => typeof value === 'number'))).toBe(true)
    expect(f.launchProcess).toHaveBeenCalledTimes(4)
  })

  it('does not log timings for a launch that did not happen', async () => {
    const onLaunchTiming = vi.fn<NonNullable<ExternalClientRuntimeOptions['onLaunchTiming']>>()
    const f = fixture({ onLaunchTiming })
    await expect(f.runtime.launch('opencode')).rejects.toThrow('尚未检测到客户端')
    expect(onLaunchTiming).not.toHaveBeenCalled()
  })

  it('tells the host where the client it launched is installed, and only after the launch went through', async () => {
    // The host asks later whether that client is still running (#1373).
    const onLaunched = vi.fn<NonNullable<ExternalClientRuntimeOptions['onLaunched']>>()
    const f = fixture({ onLaunched })
    await expect(f.runtime.launch('opencode')).rejects.toThrow('尚未检测到客户端')
    expect(onLaunched).not.toHaveBeenCalled()
    f.setInventory([candidate('opencode')])
    await f.runtime.launch('opencode')
    expect(onLaunched).toHaveBeenCalledExactlyOnceWith('opencode', candidate('opencode').path)

    const throwing = fixture({ onLaunched: () => { throw new Error('host gone') } })
    throwing.setInventory([candidate('opencode')])
    await expect(throwing.runtime.launch('opencode')).resolves.toEqual({})
  })

  it('still reports a launch as done when its timings cannot be logged', async () => {
    // The client is already with Explorer: a failure here must not send the customer to click again.
    const f = fixture({ onLaunchTiming: () => { throw new Error('log unavailable') } })
    f.setInventory([candidate('opencode')])
    await expect(f.runtime.launch('opencode')).resolves.toEqual({})
    expect(f.launchProcess).toHaveBeenCalledOnce()
  })

  it('limits Windows installation to available official architectures', async () => {
    const f = fixture({ architecture: 'arm64' })
    const statuses = await f.runtime.scan()
    expect(statuses.map((status) => status.installSupported)).toEqual([false, true])
    // WorkBuddy 在哪种电脑上都一样：不装、不给下载，没装时首页只说装好后会自动连上（yoyo 2026-11-18「改」）。
    expect(statuses[0].installHint).toBeNull()
    expect(statuses[0].officialDownloadUrl).toBeNull()
    const ia32 = await fixture({ architecture: 'ia32' }).runtime.scan()
    expect(ia32.map((status) => status.installSupported)).toEqual([false, false])
    expect(ia32[1].installHint).toContain('处理器架构')
  })

  it('does not claim official Linux WorkBuddy or Claude Desktop installation support', async () => {
    const f = fixture({ platform: 'linux' })
    const statuses = await f.runtime.scan()
    expect(statuses.every((status) => !status.installSupported && !status.launchSupported)).toBe(true)
    await expect(f.runtime.install('claudeDesktop')).rejects.toThrow('当前不支持此系统')
    expect(f.execute).not.toHaveBeenCalled()
    expect(f.resolveWinget).not.toHaveBeenCalled()
  })

  it('does not execute registry version/uninstall strings in the fixed Windows inventory script', () => {
    const script = windowsExternalClientInventoryScript()
    expect(script).toContain('Get-AuthenticodeSignature -LiteralPath $exe')
    expect(script).not.toMatch(/Start-Process|Invoke-Expression|UninstallString|--version/)
    expect(buildExternalClientWingetInstall('opencode', winget).argv).toContain('SST.OpenCodeDesktop')
    expect(buildExternalClientWingetInstall('opencode', winget).argv).not.toContain('SST.opencode')
  })

  it('validates the full AppX identity when WindowsApps parent native realpath is denied, preserving strict checks for ordinary executables', async () => {
    const file = appx().path
    const identity = vi.spyOn(pathIdentity, 'sameLocalPathIdentity').mockReturnValue(true)
    const parents = vi.spyOn(safeLocalData, 'assertNoReparseComponents').mockImplementation(() => { throw new Error('WindowsApps parent realpath EPERM') })
    const lstat = vi.spyOn(fs.promises, 'lstat').mockResolvedValue({ isSymbolicLink: () => false, isFile: () => true, nlink: 2 } as fs.Stats)
    const realpath = vi.spyOn(fs.promises, 'realpath').mockResolvedValue(file)
    try {
      await expect(verifyExternalClientPath(file, 'appx-file')).resolves.toBe(file)
      expect(identity).toHaveBeenCalledWith(file, file)
      expect(parents).not.toHaveBeenCalled()
      await expect(verifyExternalClientPath(file, 'file')).rejects.toThrow('EPERM')
      identity.mockReturnValue(false)
      await expect(verifyExternalClientPath(file, 'appx-file')).rejects.toThrow('路径身份')
    } finally { identity.mockRestore(); parents.mockRestore(); lstat.mockRestore(); realpath.mockRestore() }
  })
})

describe('Windows Claude Desktop official package route', () => {
  /** 官网那一路装好后，下一次盘点就能看到当前用户注册的 Claude 包。 */
  function claudeFixture(overrides: ExternalClientRuntimeOptions = {}) {
    const claudeOfficial = vi.fn<NonNullable<ExternalClientRuntimeOptions['installClaudeDesktopFromOfficial']>>()
    const routed: string[] = []
    const assertDiskSpace = vi.fn(async (_subject: string) => undefined)
    const fetch = vi.fn<typeof globalThis.fetch>()
    const f = fixture({
      installClaudeDesktopFromOfficial: claudeOfficial, assertDiskSpace, fetch,
      withDownloadRoute: async (operation) => { routed.push('start'); try { return await operation() } finally { routed.push('end') } },
      ...overrides,
    })
    claudeOfficial.mockImplementation(async (options) => {
      options.onProgress?.({ phase: 'downloading', message: '正在从 Claude 官网下载离线安装包（42%）', percent: 42 })
      f.setInventory([appx()])
      return { version: '2.110.1.0' }
    })
    const inventoryCommand = f.execute.getMockImplementation()!
    function failWinget(failure: unknown) {
      f.execute.mockImplementation(async (spec, options) => {
        if (spec.executable === winget) throw failure
        return inventoryCommand(spec, options)
      })
    }
    return { ...f, claudeOfficial, routed, assertDiskSpace, fetch, inventoryCommand, failWinget }
  }
  const noWinget = { resolveWingetExecutable: async () => ({ executable: null, reason: 'missing' }) }

  it('reports that only the app download can be cancelled when winget falls back to the website', async () => {
    const f = claudeFixture()
    f.failWinget(wingetError({ exitCode: 1 }))
    const progress: ExternalClientInstallProgress[] = []
    await f.runtime.install('claudeDesktop', (event) => progress.push(event))
    expect(progress.filter((event) => event.phase === 'downloading').map(({ percent, cancellable }) => [percent, cancellable]))
      .toEqual([[null, false], [0, true], [42, true]])
  })

  it('marks the website download before connecting and during transfer after winget fails', async () => {
    const progress: ExternalClientInstallProgress[] = []
    let connecting: ExternalClientInstallProgress | undefined
    const f = claudeFixture({ withDownloadRoute: async (run) => {
      connecting = progress.at(-1)
      return run()
    } })
    f.failWinget(wingetError({ exitCode: 1 }))
    await f.runtime.install('claudeDesktop', (event) => progress.push(event))
    expect(connecting).toMatchObject({ phase: 'downloading', percent: 0, cancellable: true, switchedToOfficial: true })
    expect(progress.filter((event) => event.switchedToOfficial)).toEqual([
      expect.objectContaining({ phase: 'downloading', percent: 0, cancellable: true }),
      expect.objectContaining({ phase: 'downloading', percent: 42, cancellable: true }),
    ])
  })

  it('offers one-click installation without winget and installs from the Claude website inside the download route', async () => {
    const f = claudeFixture({ ...noWinget, windowsExecutionMode: 'same-user' })
    expect((await f.runtime.scan())[1]).toMatchObject({ installSupported: true, installHint: null, officialDownloadUrl: null })
    const progress: ExternalClientInstallProgress[] = []
    await expect(f.runtime.install('claudeDesktop', (event) => progress.push(event))).resolves.toMatchObject({ installed: true, version: '2.110.1.0' })
    expect(f.claudeOfficial).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      architecture: 'x64', wingetTried: false, windowsExecutionMode: 'same-user', runCommand: f.execute, fetch: f.fetch,
      env: expect.objectContaining({ NODE_OPTIONS: '--require evil.cjs' }),
    }))
    expect(f.assertDiskSpace).toHaveBeenCalledWith('Claude Desktop 安装失败')
    expect(f.routed).toEqual(['start', 'end'])
    expect(f.execute.mock.calls.some(([spec]) => spec.executable === winget)).toBe(false)
    expect(progress.map((event) => event.message)).toEqual([
      'Claude Desktop 已加入安装队列', '正在检测 Claude Desktop', '正在从 Claude 官网下载离线安装包（0%）',
      '正在从 Claude 官网下载离线安装包（42%）', '正在验证安装结果', 'Claude Desktop 安装完成',
    ])
    expect(progress.find((event) => event.percent === 42)).toMatchObject({ tool: 'claudeDesktop', phase: 'downloading' })
    expect(progress.some((event) => event.switchedToOfficial)).toBe(false)
  })

  it.each([
    ['without winget', noWinget, null],
    ['after winget failed', {}, wingetError()],
  ] as const)('stops the Claude website download when the customer cancels %s, and installs again afterwards', async (_label, overrides, wingetFailure) => {
    const f = claudeFixture(overrides)
    if (wingetFailure) f.failWinget(wingetFailure)
    const downloading = deferred()
    f.claudeOfficial.mockImplementationOnce(async (options) => {
      downloading.resolve()
      return untilAborted(options.signal)
    })
    const progress: ExternalClientInstallProgress[] = []
    const install = f.runtime.install('claudeDesktop', (event) => progress.push(event))
    await downloading.promise
    expect(f.runtime.cancelInstall('claudeDesktop')).toEqual({ cancelled: true, reason: null })
    const error = await install.catch((cause: unknown) => cause)
    expect(isInstallCancelledError(error)).toBe(true)
    expect((error as Error).message).toBe('Claude Desktop 安装已取消')
    expect(progress.at(-1)).toMatchObject({ phase: 'error', message: 'Claude Desktop 安装已取消' })
    expect(f.routed).toEqual(['start', 'end'])
    await expect(f.runtime.install('claudeDesktop')).resolves.toMatchObject({ installed: true })
  })

  it('refuses to cancel once the downloaded package is handed to Windows', async () => {
    const f = claudeFixture(noWinget)
    const installing = deferred()
    const finish = deferred()
    f.claudeOfficial.mockImplementationOnce(async (options) => {
      options.onInstallStarting?.()
      installing.resolve()
      await finish.promise
      f.setInventory([appx()])
      return { version: '2.110.1.0' }
    })
    const install = f.runtime.install('claudeDesktop')
    await installing.promise
    expect(f.runtime.cancelInstall('claudeDesktop')).toEqual({
      cancelled: false, reason: '正在安装 Claude Desktop，此步骤中断将留下未安装完成的程序，请等待安装结束。',
    })
    finish.resolve()
    await expect(install).resolves.toMatchObject({ installed: true, version: '2.110.1.0' })
  })

  it('installs the arm64 package on arm64 computers and defaults to trusted-only checks', async () => {
    const f = claudeFixture({ ...noWinget, architecture: 'arm64' })
    expect((await f.runtime.scan())[1]).toMatchObject({ installSupported: true, installHint: null })
    await expect(f.runtime.install('claudeDesktop')).resolves.toMatchObject({ installed: true })
    expect(f.claudeOfficial).toHaveBeenCalledWith(expect.objectContaining({ architecture: 'arm64', windowsExecutionMode: 'trusted-only' }))
  })

  it.each([
    ['a source connection failure', {}],
    ['a timeout', { code: 'TIMED_OUT' }],
    ['an installer failure', { exitCode: 1 }],
    ['a terminated installer', { signal: 'SIGTERM' }],
  ] satisfies Array<[string, Partial<CommandErrorDetails>]>)('falls back to the Claude website after %s', async (_label, details) => {
    const f = claudeFixture()
    f.failWinget(wingetError(details))
    const progress: string[] = []
    await expect(f.runtime.install('claudeDesktop', (event) => progress.push(event.message))).resolves.toMatchObject({ installed: true })
    expect(f.claudeOfficial).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ wingetTried: true }))
    expect(progress).toContain('系统自带的安装组件安装失败，正在从 Claude 官网下载离线安装包（0%）')
    expect(progress.at(-1)).toBe('Claude Desktop 安装完成')
  })

  it('falls back even after winget reported that the installer had started', async () => {
    const f = claudeFixture()
    f.execute.mockImplementation(async (spec, options) => {
      if (spec.executable === winget) {
        options?.onOutput?.({ stream: 'stdout', text: 'Starting package install...' })
        throw wingetError({ exitCode: 0x80073cf3 })
      }
      return f.inventoryCommand(spec, options)
    })
    await expect(f.runtime.install('claudeDesktop')).resolves.toMatchObject({ installed: true })
    expect(f.claudeOfficial).toHaveBeenCalledOnce()
  })

  it('stops at the move-back sentence, without the unknown-state prefix, when Claude already sits on another drive', async () => {
    const f = claudeFixture({ verifyPath: async (value, kind) => { if (kind === 'appx-file') throw new Error('客户端 AppX 路径身份无法验证'); return value }, inspectAppxVolumeLink: () => ({ drive: 'D' }) })
    f.setInventory([appx()])
    await expect(f.runtime.install('claudeDesktop')).rejects.toThrow(new Error(buildClaudeDesktopOtherVolumeMessage('D', 'C')))
    expect(f.claudeOfficial).not.toHaveBeenCalled()
    expect(f.execute.mock.calls.some(([spec]) => spec.executable === winget)).toBe(false)
  })

  it('tells the customer how to move Claude back when Windows installs it on another drive', async () => {
    const f = claudeFixture({ ...noWinget, verifyPath: async (value, kind) => { if (kind === 'appx-file') throw new Error('客户端 AppX 路径身份无法验证'); return value }, inspectAppxVolumeLink: () => ({ drive: 'E' }) })
    await expect(f.runtime.install('claudeDesktop')).rejects.toThrow(new Error(buildClaudeDesktopOtherVolumeMessage('E', 'C')))
    expect(f.claudeOfficial).toHaveBeenCalledOnce()
  })

  it.each([{ code: 'ABORTED' }, { exitCode: 1223 }, { exitCode: 0x800704c7 }] satisfies Partial<CommandErrorDetails>[])('never replaces a cancelled winget installation: %j', async (details) => {
    const f = claudeFixture()
    f.failWinget(wingetError(details))
    const install = f.runtime.install('claudeDesktop')
    await expect(install).rejects.toThrow('安装已取消。')
    expect(isInstallCancelledError(await install.catch((error: unknown) => error))).toBe(true)
    expect(f.claudeOfficial).not.toHaveBeenCalled()
  })

  it.each(['installed', 'unknown'] as const)('rechecks Claude Desktop after a winget failure and avoids the fallback when status is %s', async (state) => {
    const f = claudeFixture()
    f.execute.mockImplementation(async (spec, options) => {
      if (spec.executable === winget) {
        f.setInventory(state === 'installed' ? [appx()] : [], state === 'unknown' ? { claudeDesktop: '无法读取当前用户 Claude 桌面端的 AppX 注册信息' } : {})
        throw wingetError({ exitCode: 1 })
      }
      return f.inventoryCommand(spec, options)
    })
    if (state === 'installed') await expect(f.runtime.install('claudeDesktop')).resolves.toMatchObject({ installed: true })
    else await expect(f.runtime.install('claudeDesktop')).rejects.toThrow('无法确认当前安装状态：无法读取当前用户 Claude 桌面端的 AppX 注册信息')
    expect(f.claudeOfficial).not.toHaveBeenCalled()
  })

  it('words a failed fallback in one plain sentence, keeps both raw causes for the log and permits a retry', async () => {
    const f = claudeFixture()
    const network = wingetError()
    const official = new Error('Claude 官网返回 HTTP 503')
    f.failWinget(network)
    f.claudeOfficial.mockRejectedValue(official)
    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(f.runtime.install('claudeDesktop')).rejects.toMatchObject({
        message: 'Claude Desktop 未能安装：系统自带的安装组件和 Claude 官网的离线安装包均安装失败，Claude 官网暂时无法连接。',
        originalError: { winget: network, official },
      })
    }
    expect(f.claudeOfficial).toHaveBeenCalledTimes(2)
  })

  it('leaves the system installer out of the sentence when the computer never had one', async () => {
    const f = claudeFixture(noWinget)
    const official = new Error('Claude 官网的安装包缺少有效的 Anthropic 签名')
    f.claudeOfficial.mockRejectedValue(official)
    const progress: ExternalClientInstallProgress[] = []
    await expect(f.runtime.install('claudeDesktop', (event) => progress.push(event))).rejects.toMatchObject({
      message: 'Claude Desktop 未能安装：下载的安装包不完整或并非官方原版，已删除。',
      originalError: official,
    })
    expect(progress.at(-1)).toMatchObject({ phase: 'error', message: 'Claude Desktop 未能安装：下载的安装包不完整或并非官方原版，已删除。' })
  })

  it.each([
    '已取消管理员授权，Claude Desktop 安装未开始。重新点击安装即可再次授权。',
    '未获得管理员权限，Claude Desktop 安装已停止。请在弹出的授权窗口中点击「是」；如本机登录的是普通账号，请使用管理员账号登录 Windows，并在该账号中安装和使用。',
  ])('passes a sentence that already says what to do through unchanged: %s', async (message) => {
    const f = claudeFixture(noWinget)
    f.claudeOfficial.mockRejectedValue(new Error(message))
    await expect(f.runtime.install('claudeDesktop')).rejects.toThrow(message)
    await expect(f.runtime.install('claudeDesktop')).rejects.not.toThrow('没装上')
  })

  it('checks the disk before anything is downloaded', async () => {
    const f = claudeFixture({ ...noWinget, assertDiskSpace: async (subject) => { throw new Error(`${subject}：C 盘空间不足，只剩 1.0 GB，至少需要 2.0 GB，请先清理 C 盘再试`) } })
    await expect(f.runtime.install('claudeDesktop')).rejects.toThrow('Claude Desktop 安装失败：C 盘空间不足，只剩 1.0 GB，至少需要 2.0 GB，请先清理 C 盘再试')
    expect(f.claudeOfficial).not.toHaveBeenCalled()
    expect(f.routed).toEqual([])
  })

  it('does not mistake a finished official installation for a verified installed client', async () => {
    const f = claudeFixture(noWinget)
    f.claudeOfficial.mockResolvedValue({ version: '2.110.1.0' })
    await expect(f.runtime.install('claudeDesktop')).rejects.toThrow('未检测到客户端')
  })
})

describe('Windows Claude Desktop bucket route', () => {
  /** 存储桶那一路装好后，下一次盘点就能看到当前用户注册的 Claude 包。 */
  function bucketFixture(overrides: ExternalClientRuntimeOptions = {}) {
    const claudeBucket = vi.fn<NonNullable<ExternalClientRuntimeOptions['installClaudeDesktopFromBucket']>>()
    const claudeOfficial = vi.fn<NonNullable<ExternalClientRuntimeOptions['installClaudeDesktopFromOfficial']>>()
    const fallbacks: string[] = []
    const routed: string[] = []
    const assertDiskSpace = vi.fn(async (_subject: string) => undefined)
    const fetch = vi.fn<typeof globalThis.fetch>()
    const f = fixture({
      installClaudeDesktopFromBucket: claudeBucket, installClaudeDesktopFromOfficial: claudeOfficial, assertDiskSpace, fetch,
      bucketDownloads: { onFallback: (detail) => fallbacks.push(detail) },
      withDownloadRoute: async (operation) => { routed.push('start'); try { return await operation() } finally { routed.push('end') } },
      ...overrides,
    })
    claudeBucket.mockImplementation(async (options) => {
      options.onProgress?.({ phase: 'downloading', message: '正在下载并安装 Claude Desktop', percent: 30 })
      options.onInstallStarting?.()
      f.setInventory([appx()])
      return { version: '2.110.1.0' }
    })
    claudeOfficial.mockImplementation(async () => {
      f.setInventory([appx()])
      return { version: '2.110.1.0' }
    })
    const inventoryCommand = f.execute.getMockImplementation()!
    f.execute.mockImplementation(async (spec, options) => {
      if (spec.executable === winget) f.setInventory([appx()])
      return inventoryCommand(spec, options)
    })
    function wingetRan(): boolean {
      return f.execute.mock.calls.some(([spec]) => spec.executable === winget)
    }
    return { ...f, claudeBucket, claudeOfficial, fallbacks, routed, assertDiskSpace, fetch, inventoryCommand, wingetRan }
  }
  const noWinget = { resolveWingetExecutable: async () => ({ executable: null, reason: 'missing' }) }

  async function deployMockMsix(options: ClaudeDesktopBucketInstallOptions, run: (executable: string, argv: string[]) => Promise<void>) {
    options.onInstallStarting?.()
    if (!options.installPackage) throw new Error('缺少工作台安装入口')
    await options.installPackage('C:\\Temp\\Claude.msix', {
      sha256Base64: Buffer.alloc(32, 1).toString('base64'), product: { name: 'Claude Desktop', slug: 'Claude' },
    }, { resolvePowerShell: () => powershell, run })
    return { version: '2.110.1.0' }
  }

  it.each(['bucket', 'disk', 'progress', 'route'] as const)(
    'stops a workbench fallback when access changes during %s', async (step) => {
      let revoked = false
      const routed = vi.fn()
      const f = bucketFixture({
        withDownloadRoute: async (operation) => {
          routed()
          if (step === 'route') revoked = true
          return operation()
        },
      })
      f.claudeBucket.mockImplementationOnce(async () => {
        if (step === 'bucket') revoked = true
        if (step === 'disk') f.assertDiskSpace.mockImplementationOnce(async () => { revoked = true; return undefined })
        throw new DesktopBucketUnavailableError('不可用')
      })
      const stopped = new Error('已停用')
      const install = f.runtime.install('claudeDesktop', (event) => {
        if (step === 'progress' && event.phase === 'downloading') revoked = true
      }, { assertInstallAllowed: async () => { if (revoked) throw stopped } })
      await expect(install).rejects.toBe(stopped)
      expect(f.assertDiskSpace).toHaveBeenCalledTimes(step === 'bucket' ? 1 : 2)
      expect(routed).toHaveBeenCalledTimes(step === 'route' ? 1 : 0)
      expect(f.claudeOfficial).not.toHaveBeenCalled()
      expect(f.wingetRan()).toBe(false)
      expect(f.fetch).not.toHaveBeenCalled()
    })

  it('stops before opening the official route if Claude was installed during the bucket attempt', async () => {
    const f = bucketFixture()
    f.claudeBucket.mockImplementationOnce(async () => {
      f.setInventory([appx()])
      throw new DesktopBucketUnavailableError('不可用')
    })
    await expect(f.runtime.install('claudeDesktop', undefined, { assertInstallAllowed: vi.fn() })).resolves.toMatchObject({ installed: true })
    expect(f.routed).toEqual([])
    expect(f.claudeOfficial).not.toHaveBeenCalled()
  })

  it.each(['bucket', 'official'] as const)('checks permission on every workbench %s request and stops retries on denial', async (source) => {
    const f = bucketFixture()
    if (source === 'official') f.claudeBucket.mockRejectedValue(new DesktopBucketUnavailableError('不可用'))
    const installer = source === 'bucket' ? f.claudeBucket : f.claudeOfficial
    const stopped = new Error('账号已变化')
    let revoked = false
    f.fetch.mockImplementation(async () => { revoked = true; return new Response(null) })
    installer.mockImplementationOnce(async ({ fetch, signal }: ClaudeDesktopBucketInstallOptions) => {
      await fetch('https://test.invalid/entry', { signal })
      try { await fetch('https://test.invalid/package', { signal }) } catch { /* The bucket can wrap a failed request. */ }
      throw new DesktopBucketUnavailableError('下载中断')
    })
    await expect(f.runtime.install('claudeDesktop', undefined, {
      assertInstallAllowed: async () => { if (revoked) throw stopped },
    })).rejects.toBe(stopped)
    expect(f.fetch).toHaveBeenCalledOnce()
    expect(installer.mock.calls[0][0].signal?.aborted).toBe(true)
    if (source === 'bucket') expect(f.routed).toEqual([])
  })

  it.each(['bucket', 'official'] as const)('aborts an in-flight workbench %s request when the window closes', async (source) => {
    const f = bucketFixture()
    if (source === 'official') f.claudeBucket.mockRejectedValue(new DesktopBucketUnavailableError('不可用'))
    const installer = source === 'bucket' ? f.claudeBucket : f.claudeOfficial
    const session = new AbortController()
    const stopped = new Error('窗口已关闭')
    f.fetch.mockImplementation(async () => {
      session.abort(stopped)
      throw new Error('请求已中止')
    })
    installer.mockImplementationOnce(async ({ fetch }: ClaudeDesktopBucketInstallOptions) => {
      await fetch('https://test.invalid/package', { signal: new AbortController().signal })
      throw new Error('不应完成下载')
    })
    await expect(f.runtime.install('claudeDesktop', undefined, {
      assertInstallAllowed: vi.fn(), signal: session.signal,
    })).rejects.toBe(stopped)
    expect(f.fetch.mock.calls[0][1]?.signal?.reason).toBe(stopped)
    expect(installer.mock.calls[0][0].signal?.reason).toBe(stopped)
    if (source === 'bucket') expect(f.routed).toEqual([])
  })

  it.each(['redirect', 'resume'] as const)('does not dispatch the next official MSIX request after revocation on %s', async (step) => {
    const f = bucketFixture({ bucketDownloads: undefined })
    const stopped = new Error('已停用')
    let revoked = false
    const deploy = vi.fn()
    f.claudeOfficial.mockImplementationOnce((options) => installClaudeDesktopFromOfficial({
      ...options, platform: 'win32', installPackage: deploy,
      createTemporaryDirectory: () => fs.promises.mkdtemp('./.claude-msix-test-'),
      resumeOptions: { wait: async () => { revoked = true } },
    }))
    f.fetch.mockImplementationOnce(async () => {
      if (step === 'redirect') revoked = true
      return new Response(null, { status: 307, headers: { location: 'https://downloads.claude.ai/releases/Claude.msix' } })
    }).mockImplementationOnce(async () => new Response(Uint8Array.of(1), {
      headers: { 'content-type': 'application/octet-stream', 'content-length': String(10 * 1024 * 1024) },
    }))
    await expect(f.runtime.install('claudeDesktop', undefined, {
      assertInstallAllowed: async () => { if (revoked) throw stopped },
    })).rejects.toBe(stopped)
    expect(f.fetch).toHaveBeenCalledTimes(step === 'redirect' ? 1 : 2)
    expect(deploy).not.toHaveBeenCalled()
  })

  it.each(['bucket', 'official'] as const)('uses only a verified workbench %s MSIX, with no shutdown or launch', async (source) => {
    const f = bucketFixture()
    if (source === 'official') f.claudeBucket.mockRejectedValue(new DesktopBucketUnavailableError('不可用'))
    const installer = source === 'bucket' ? f.claudeBucket : f.claudeOfficial
    const run = vi.fn(async (_executable: string, _argv: string[]) => {
      expect(f.runtime.cancelInstall('claudeDesktop').cancelled).toBe(false)
    })
    installer.mockImplementationOnce(async (options: ClaudeDesktopBucketInstallOptions) => {
      const result = await deployMockMsix(options, run)
      f.setInventory([appx({ running: false })])
      return result
    })
    const assertInstallAllowed = vi.fn()
    await expect(f.runtime.install('claudeDesktop', undefined, { assertInstallAllowed })).resolves.toMatchObject({ installed: true })
    // 官网还要在换源、启动线路、线路就绪时各复核一次。
    expect(assertInstallAllowed).toHaveBeenCalledTimes(source === 'official' ? 5 : 2)
    expect(run).toHaveBeenCalledOnce()
    expect(run.mock.calls[0][1].at(-1)).toContain('Add-AppxPackage')
    expect(run.mock.calls[0][1].at(-1)).not.toContain('ForceApplicationShutdown')
    expect(f.resolveWinget).not.toHaveBeenCalled()
    expect(f.wingetRan()).toBe(false)
    expect(f.launchProcess).not.toHaveBeenCalled()
    expect(f.fetch).not.toHaveBeenCalled()
  })

  it.each(['account', 'installed', 'installed-during-check', 'unknown'] as const)('stops a workbench MSIX install after a change during download or recheck: %s', async (change) => {
    const f = bucketFixture()
    const assertInstallAllowed = vi.fn()
    if (change === 'account') assertInstallAllowed.mockResolvedValueOnce(undefined).mockRejectedValue(new Error('账号已变化'))
    if (change === 'installed-during-check') assertInstallAllowed.mockResolvedValueOnce(undefined).mockImplementationOnce(async () => f.setInventory([appx()]))
    const run = vi.fn()
    f.claudeBucket.mockImplementationOnce(async (options) => {
      if (change === 'installed') f.setInventory([appx()])
      if (change === 'unknown') f.setInventory([], { claudeDesktop: '检测失败' })
      return deployMockMsix(options, run)
    })
    const install = f.runtime.install('claudeDesktop', undefined, { assertInstallAllowed })
    if (change === 'installed' || change === 'installed-during-check') await expect(install).resolves.toMatchObject({ installed: true, running: true })
    else await expect(install).rejects.toThrow(change === 'account' ? '账号已变化' : '无法确认')
    expect(run).not.toHaveBeenCalled()
    expect(f.wingetRan()).toBe(false)
    expect(f.claudeOfficial).not.toHaveBeenCalled()
  })

  it('does not retry a failed workbench deployment or report an unverified install as complete', async () => {
    const f = bucketFixture()
    const request = { assertInstallAllowed: vi.fn() }
    const progress: ExternalClientInstallProgress[] = []
    const report = (event: ExternalClientInstallProgress) => progress.push(event)
    f.claudeBucket.mockImplementationOnce((options) => deployMockMsix(options, async () => { throw new Error('部署失败') }))
    await expect(f.runtime.install('claudeDesktop', report, request)).rejects.toThrow('未能安装')
    f.claudeBucket.mockImplementationOnce((options) => deployMockMsix(options, async () => undefined))
    await expect(f.runtime.install('claudeDesktop', report, request)).rejects.toThrow('未检测到客户端')
    expect(progress.some((event) => event.phase === 'completed')).toBe(false)
    expect(f.claudeOfficial).not.toHaveBeenCalled()
    expect(f.wingetRan()).toBe(false)
  })

  it.each(['account', 'disabled', 'installed', 'unknown', 'unchanged'] as const)(
    'rechecks the workbench installation before elevating a Claude MSIX after normal deployment: %s', async (change) => {
      const f = bucketFixture()
      let needsElevation = false
      const assertInstallAllowed = vi.fn(async () => {
        if (needsElevation && change === 'account') throw new Error('账号已变化')
        if (needsElevation && change === 'disabled') throw new Error('已停用')
      })
      const run = vi.fn(async (_executable: string, argv: string[]) => {
        if (argv.includes('-Command')) {
          needsElevation = true
          if (change === 'installed') f.setInventory([appx()])
          if (change === 'unknown') f.setInventory([], {}, [{ tool: 'claudeDesktop', reason: 'unreadable' }])
          throw new Error('0x80073d28')
        }
        f.setInventory([appx({ running: false })])
      })
      f.claudeBucket.mockImplementationOnce((options) => deployMockMsix(options, run))
      const task = f.runtime.install('claudeDesktop', undefined, { assertInstallAllowed })
      if (change === 'installed' || change === 'unchanged') {
        await expect(task).resolves.toMatchObject({ installed: true, running: change === 'installed' })
      } else {
        await expect(task).rejects.toThrow(change === 'account' ? '账号已变化' : change === 'disabled' ? '已停用' : '无法确认')
      }
      expect(run).toHaveBeenCalledTimes(change === 'unchanged' ? 2 : 1)
      if (change === 'unchanged') {
        expect(run.mock.calls[1][1]).toContain('-EncodedCommand')
        expect(assertInstallAllowed).toHaveBeenCalledTimes(3)
      }
      expect(f.claudeOfficial).not.toHaveBeenCalled()
      expect(f.wingetRan()).toBe(false)
    })

  it.each(['normal', 'elevated'] as const)('rejects a stale target during the last %s workbench probe', async (step) => {
    const f = bucketFixture()
    let stale = false
    const invalidateOnProbe = () => f.execute.mockImplementationOnce(async (spec, options) => {
      const result = await f.inventoryCommand(spec, options)
      stale = true
      return result
    })
    const run = vi.fn(async () => {
      if (step === 'elevated') invalidateOnProbe()
      throw new Error('0x80073d28')
    })
    f.claudeBucket.mockImplementationOnce((options) => {
      if (step === 'normal') invalidateOnProbe()
      return deployMockMsix(options, run)
    })
    await expect(f.runtime.install('claudeDesktop', undefined, {
      assertInstallAllowed: vi.fn(),
      assertInstallCurrent: () => { if (stale) throw new Error('账号已变化') },
    })).rejects.toThrow('账号已变化')
    expect(run).toHaveBeenCalledTimes(step === 'normal' ? 0 : 1)
    expect(f.claudeOfficial).not.toHaveBeenCalled()
  })

  it('installs from the bucket first, outside the download route, and skips the other routes', async () => {
    const f = bucketFixture({ windowsExecutionMode: 'same-user' })
    const progress: ExternalClientInstallProgress[] = []
    await expect(f.runtime.install('claudeDesktop', (event) => progress.push(event))).resolves.toMatchObject({ installed: true, version: '2.110.1.0' })
    expect(f.claudeBucket).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      architecture: 'x64', windowsExecutionMode: 'same-user', runCommand: f.execute, fetch: f.fetch, signal: expect.any(AbortSignal),
    }))
    expect(f.assertDiskSpace).toHaveBeenCalledWith('Claude Desktop 安装失败')
    expect(f.routed).toEqual([])
    expect(f.wingetRan()).toBe(false)
    expect(f.claudeOfficial).not.toHaveBeenCalled()
    expect(f.fallbacks).toEqual([])
    expect(progress.map((event) => event.message)).toEqual([
      'Claude Desktop 已加入安装队列', '正在检测 Claude Desktop', '正在下载并安装 Claude Desktop', '正在验证安装结果', 'Claude Desktop 安装完成',
    ])
  })

  it('falls back to the system installer when the bucket is unavailable, and only logs why', async () => {
    const f = bucketFixture()
    f.claudeBucket.mockRejectedValue(new DesktopBucketUnavailableError('存储桶清单返回 HTTP 404'))
    const progress: ExternalClientInstallProgress[] = []
    await expect(f.runtime.install('claudeDesktop', (event) => progress.push(event))).resolves.toMatchObject({ installed: true })
    expect(f.wingetRan()).toBe(true)
    expect(f.claudeOfficial).not.toHaveBeenCalled()
    expect(f.fallbacks).toEqual(['claude-windows-x64：存储桶清单返回 HTTP 404'])
    expect(progress.some((event) => /存储桶|404/.test(event.message))).toBe(false)
  })

  it('falls back to the Claude website without a system installer', async () => {
    const f = bucketFixture({ ...noWinget, architecture: 'arm64' })
    f.claudeBucket.mockRejectedValue(new DesktopBucketUnavailableError('存储桶的安装包 SHA-256 和清单不一致'))
    await expect(f.runtime.install('claudeDesktop')).resolves.toMatchObject({ installed: true })
    expect(f.claudeBucket).toHaveBeenCalledWith(expect.objectContaining({ architecture: 'arm64', windowsExecutionMode: 'trusted-only' }))
    expect(f.claudeOfficial).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ architecture: 'arm64', wingetTried: false }))
    expect(f.routed).toEqual(['start', 'end'])
    expect(f.fallbacks).toEqual(['claude-windows-arm64：存储桶的安装包 SHA-256 和清单不一致'])
  })

  it('tries the system installer when Windows refuses the verified bucket package, and only logs why', async () => {
    const f = bucketFixture()
    f.claudeBucket.mockImplementationOnce(async (options) => {
      options.onInstallStarting?.()
      throw new Error('管理员安装失败：Add-AppxPackage 0x80073CF9')
    })
    const progress: ExternalClientInstallProgress[] = []
    await expect(f.runtime.install('claudeDesktop', (event) => progress.push(event))).resolves.toMatchObject({ installed: true })
    expect(f.wingetRan()).toBe(true)
    expect(f.fallbacks).toEqual(['claude-windows-x64：管理员安装失败：Add-AppxPackage 0x80073CF9'])
    expect(progress.some((event) => /存储桶|0x80073CF9/.test(event.message))).toBe(false)
  })

  it('marks only the website download after bucket deployment fails without winget', async () => {
    const f = bucketFixture(noWinget)
    f.claudeBucket.mockImplementationOnce(async (options) => {
      options.onProgress?.({ phase: 'downloading', message: '正在下载', percent: 30 })
      options.onInstallStarting?.()
      options.onProgress?.({ phase: 'installing', message: '正在安装', percent: null })
      throw new Error('管理员安装失败：Add-AppxPackage 0x80073CF9')
    })
    f.claudeOfficial.mockImplementationOnce(async (options) => {
      options.onProgress?.({ phase: 'downloading', message: '等待下载进度', percent: null })
      options.onProgress?.({ phase: 'downloading', message: '正在下载', percent: 42 })
      options.onInstallStarting?.()
      options.onProgress?.({ phase: 'installing', message: '正在安装', percent: null })
      f.setInventory([appx()])
      return { version: '2.110.1.0' }
    })
    const progress: ExternalClientInstallProgress[] = []
    await f.runtime.install('claudeDesktop', (event) => progress.push(event))
    expect(f.wingetRan()).toBe(false)
    expect(f.claudeOfficial).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ wingetTried: false }))
    expect(progress.filter((event) => event.switchedToOfficial)).toEqual([
      expect.objectContaining({ phase: 'downloading', percent: 0, cancellable: true }),
      expect.objectContaining({ phase: 'downloading', percent: 42, cancellable: true }),
    ])
  })

  it('accepts a cancel again on the website download after Windows refused the bucket package', async () => {
    const f = bucketFixture(noWinget)
    f.claudeBucket.mockImplementationOnce(async (options) => {
      options.onInstallStarting?.()
      throw new Error('管理员安装失败：Add-AppxPackage 0x80073CF9')
    })
    const downloading = deferred()
    f.claudeOfficial.mockImplementationOnce(async (options) => {
      downloading.resolve()
      return untilAborted(options.signal)
    })
    const install = f.runtime.install('claudeDesktop')
    await downloading.promise
    expect(f.runtime.cancelInstall('claudeDesktop')).toEqual({ cancelled: true, reason: null })
    expect(isInstallCancelledError(await install.catch((cause: unknown) => cause))).toBe(true)
  })

  it('passes a sentence that already says what to do through unchanged and tries nothing else', async () => {
    const f = bucketFixture()
    f.claudeBucket.mockRejectedValue(new Error('已取消管理员授权，Claude Desktop 安装未开始。重新点击安装即可再次授权。'))
    await expect(f.runtime.install('claudeDesktop')).rejects.toThrow('已取消管理员授权，Claude Desktop 安装未开始。')
    expect(f.wingetRan()).toBe(false)
    expect(f.claudeOfficial).not.toHaveBeenCalled()
    expect(f.fallbacks).toEqual([])
  })

  it('stops the bucket download when the customer cancels and does not try the other routes', async () => {
    const f = bucketFixture()
    const downloading = deferred()
    f.claudeBucket.mockImplementationOnce(async (options) => {
      downloading.resolve()
      return untilAborted(options.signal)
    })
    const install = f.runtime.install('claudeDesktop')
    await downloading.promise
    expect(f.runtime.cancelInstall('claudeDesktop')).toEqual({ cancelled: true, reason: null })
    const error = await install.catch((cause: unknown) => cause)
    expect(isInstallCancelledError(error)).toBe(true)
    expect(f.wingetRan()).toBe(false)
    expect(f.claudeOfficial).not.toHaveBeenCalled()
    expect(f.fallbacks).toEqual([])
  })

  it('refuses to cancel once the bucket package is handed to Windows', async () => {
    const f = bucketFixture()
    const installing = deferred()
    const finish = deferred()
    f.claudeBucket.mockImplementationOnce(async (options) => {
      options.onInstallStarting?.()
      installing.resolve()
      await finish.promise
      f.setInventory([appx()])
      return { version: '2.110.1.0' }
    })
    const install = f.runtime.install('claudeDesktop')
    await installing.promise
    expect(f.runtime.cancelInstall('claudeDesktop')).toMatchObject({ cancelled: false })
    finish.resolve()
    await expect(install).resolves.toMatchObject({ installed: true })
  })

  it('stays on the old routes unless the bucket is switched on', async () => {
    const f = bucketFixture({ bucketDownloads: undefined })
    await expect(f.runtime.install('claudeDesktop')).resolves.toMatchObject({ installed: true })
    expect(f.claudeBucket).not.toHaveBeenCalled()
    expect(f.wingetRan()).toBe(true)
  })

  it('leaves OpenCode on its own route', async () => {
    const f = bucketFixture()
    f.execute.mockImplementation(async (spec, options) => {
      if (spec.executable === winget) f.setInventory([candidate('opencode')])
      return f.inventoryCommand(spec, options)
    })
    await expect(f.runtime.install('opencode')).resolves.toMatchObject({ installed: true })
    expect(f.claudeBucket).not.toHaveBeenCalled()
  })
})

describe('macOS external desktop lifecycle', () => {
  function macFixture(extra: ExternalClientRuntimeOptions = {}) {
    const execute = vi.fn<typeof runCommand>(async (spec) => {
      if (spec.executable === '/usr/bin/plutil') return commandResult(spec, JSON.stringify({ CFBundleIdentifier: 'com.tencent.workbuddy.mac', CFBundleShortVersionString: '5.5.6' }))
      return commandResult(spec, spec.executable === '/bin/ps' ? '/Applications/WorkBuddy.app/Contents/MacOS/Electron\n' : '')
    })
    const verifyPath = vi.fn(async (candidate: string) => {
      if (candidate.startsWith('/Applications/WorkBuddy.app')) return candidate
      throw Object.assign(new Error('missing'), { code: 'ENOENT' })
    })
    return { execute, runtime: createExternalClientRuntime({ platform: 'darwin', architecture: 'arm64', userHome: '/Users/tester', runCommand: execute, verifyPath, getuid: () => 501, ...extra }) }
  }
  /** Claude Desktop 还没装、装完才出现在「应用程序」里的那台 Mac。 */
  function macInstallFixture(extra: ExternalClientRuntimeOptions = {}) {
    let placed = false
    const execute = vi.fn<typeof runCommand>(async (spec) => {
      if (spec.executable === '/usr/bin/plutil') return commandResult(spec, JSON.stringify({ CFBundleIdentifier: 'com.anthropic.claudefordesktop', CFBundleShortVersionString: '1.18.34' }))
      return commandResult(spec)
    })
    const verifyPath = vi.fn(async (candidate: string) => {
      if (placed && candidate.startsWith('/Applications/Claude.app')) return candidate
      throw Object.assign(new Error('missing'), { code: 'ENOENT' })
    })
    const installMacosDesktopApp = vi.fn<NonNullable<ExternalClientRuntimeOptions['installMacosDesktopApp']>>(async (options) => {
      // The installer takes the download route itself, and only for the vendor's package.
      await (options.withVendorDownloadRoute ?? ((operation: () => Promise<void>) => operation()))(async () => {
        options.onProgress?.({ phase: 'downloading', message: '正在下载 Claude Desktop 1.18.34', percent: 40 })
      })
      await options.runProcess({ executable: '/usr/bin/codesign', argv: ['--verify'], timeoutMs: 1_000 })
      await options.beforeNewInstall?.()
      options.onProgress?.({ phase: 'installing', message: '正在放入「应用程序」', percent: null })
      placed = true
      return { version: '1.18.34', path: '/Applications/Claude.app' }
    })
    const assertDiskSpace = vi.fn(async (_subject: string) => undefined)
    const routed: string[] = []
    const runtime = createExternalClientRuntime({
      platform: 'darwin', architecture: 'arm64', userHome: '/Users/tester', runCommand: execute, verifyPath, getuid: () => 501,
      installMacosDesktopApp, assertDiskSpace, fetch: vi.fn<typeof fetch>(),
      withDownloadRoute: async (operation) => { routed.push('start'); try { return await operation() } finally { routed.push('end') } },
      ...extra,
    })
    return { execute, runtime, installMacosDesktopApp, assertDiskSpace, routed }
  }
  it('offers one-click installation only for clients whose official Mac package has been verified', async () => {
    const f = macInstallFixture()
    const statuses = await f.runtime.scan()
    expect(statuses.map((status) => [status.tool, status.installSupported])).toEqual([['workbuddy', false], ['claudeDesktop', true]])
    expect(statuses[1].installHint).toBeNull()
    expect(statuses[0].installHint).toBeNull()
    // A bundle installed as root would belong to root, and the customer could never update it.
    const root = macInstallFixture({ getuid: () => 0 })
    expect((await root.runtime.scan()).map((status) => status.installSupported)).toEqual([false, false])
    await expect(root.runtime.install('claudeDesktop')).rejects.toThrow('官网下载')
    expect(root.installMacosDesktopApp).not.toHaveBeenCalled()
  })
  it('installs Claude Desktop through the same verified installer and detects it afterwards', async () => {
    let placed = false
    const execute = vi.fn<typeof runCommand>(async (spec) => {
      if (spec.executable === '/usr/bin/plutil') return commandResult(spec, JSON.stringify({ CFBundleIdentifier: 'com.anthropic.claudefordesktop', CFBundleShortVersionString: '2.19675.0' }))
      return commandResult(spec)
    })
    const verifyPath = vi.fn(async (candidate: string) => {
      if (placed && candidate.startsWith('/Applications/Claude.app')) return candidate
      throw Object.assign(new Error('missing'), { code: 'ENOENT' })
    })
    const installMacosDesktopApp = vi.fn<NonNullable<ExternalClientRuntimeOptions['installMacosDesktopApp']>>(async () => {
      placed = true
      return { version: '2.19675.0', path: '/Applications/Claude.app' }
    })
    const runtime = createExternalClientRuntime({
      platform: 'darwin', architecture: 'x64', userHome: '/Users/tester', runCommand: execute, verifyPath, getuid: () => 501,
      installMacosDesktopApp, assertDiskSpace: async () => undefined, fetch: vi.fn<typeof fetch>(),
    })
    const status = await runtime.install('claudeDesktop')
    expect(status).toMatchObject({ tool: 'claudeDesktop', installed: true, version: '2.19675.0', path: '/Applications/Claude.app' })
    expect(installMacosDesktopApp).toHaveBeenCalledWith(expect.objectContaining({ tool: 'claudeDesktop', architecture: 'x64', userHome: '/Users/tester' }))
  })
  it('installs Claude Desktop from its official package inside the download route, then verifies it like any detected app', async () => {
    const f = macInstallFixture()
    const progress: string[] = []
    const status = await f.runtime.install('claudeDesktop', (event) => progress.push(event.message))
    expect(status).toMatchObject({ tool: 'claudeDesktop', installed: true, version: '1.18.34', path: '/Applications/Claude.app' })
    expect(f.assertDiskSpace).toHaveBeenCalledWith('Claude Desktop 安装失败')
    expect(f.routed).toEqual(['start', 'end'])
    expect(f.installMacosDesktopApp).toHaveBeenCalledWith(expect.objectContaining({ tool: 'claudeDesktop', architecture: 'arm64', userHome: '/Users/tester', withVendorDownloadRoute: expect.any(Function) }))
    expect(f.installMacosDesktopApp.mock.calls[0][0].bucket).toBeUndefined()
    expect(progress).toEqual([
      'Claude Desktop 已加入安装队列', '正在检测 Claude Desktop', '正在下载 Claude Desktop 1.18.34', '正在放入「应用程序」',
      '正在验证安装结果', 'Claude Desktop 安装完成',
    ])
    // The installer's own checks run through the same runner, never claiming trustedOnly on darwin.
    expect(f.execute).toHaveBeenCalledWith({ executable: '/usr/bin/codesign', argv: ['--verify'] }, expect.objectContaining({ trustedOnly: false, timeoutMs: 1_000 }))
    for (const [, options] of f.execute.mock.calls) expect(options?.trustedOnly).toBe(false)
    expect(f.execute.mock.calls.some(([spec]) => spec.executable === '/usr/sbin/spctl' && spec.argv.at(-1) === '/Applications/Claude.app')).toBe(true)
  })
  it('hands the bucket and the download route to the Mac installer, which decides which package each applies to', async () => {
    const onFallback = vi.fn()
    const f = macInstallFixture({ bucketDownloads: { onFallback } })
    await f.runtime.install('claudeDesktop')
    expect(f.installMacosDesktopApp).toHaveBeenCalledWith(expect.objectContaining({ bucket: { onFallback }, withVendorDownloadRoute: expect.any(Function) }))
  })
  it('stops a Mac install at any step when the customer cancels, even while the app is being moved into place', async () => {
    const placing = deferred()
    const f = macInstallFixture({ installMacosDesktopApp: async (options) => {
      await options.runProcess({ executable: '/usr/bin/sw_vers', argv: ['-productVersion'], timeoutMs: 1_000 })
      // 放进「应用程序」是整个改名，停在哪一步都不会留下半个应用，所以这一步也接受取消。
      options.onProgress?.({ phase: 'installing', message: '正在放入「应用程序」', percent: null })
      placing.resolve()
      return untilAborted(options.signal)
    } })
    const install = f.runtime.install('claudeDesktop')
    await placing.promise
    expect(f.runtime.cancelInstall('claudeDesktop')).toEqual({ cancelled: true, reason: null })
    await expect(install).rejects.toThrow('Claude Desktop 安装已取消')
    // The installer's own processes listen to the same cancel.
    expect(f.execute.mock.calls.find(([spec]) => spec.executable === '/usr/bin/sw_vers')?.[1]?.signal?.aborted).toBe(true)
  })
  it('checks the disk before anything is downloaded and passes the installer failure on unchanged', async () => {
    const short = macInstallFixture({ assertDiskSpace: async (subject) => { throw new Error(`${subject}：磁盘空间不足`) } })
    await expect(short.runtime.install('claudeDesktop')).rejects.toThrow('Claude Desktop 安装失败：磁盘空间不足')
    expect(short.installMacosDesktopApp).not.toHaveBeenCalled()
    const failure = Object.assign(new Error('Claude Desktop 下载失败，请检查网络后再次点击「安装」。'), { detail: 'fetch failed' })
    const failing = macInstallFixture({ installMacosDesktopApp: async () => { throw failure } })
    await expect(failing.runtime.install('claudeDesktop')).rejects.toBe(failure)
  })
  /** Claude Desktop 1.18.30 装在「应用程序」里，存储桶里有 1.18.34。 */
  function macUpdateFixture(extra: ExternalClientRuntimeOptions = {}) {
    let installedVersion = '1.18.30'
    let running = ''
    const execute = vi.fn<typeof runCommand>(async (spec) => {
      if (spec.executable === '/usr/bin/plutil') return commandResult(spec, JSON.stringify({ CFBundleIdentifier: 'com.anthropic.claudefordesktop', CFBundleShortVersionString: installedVersion }))
      if (spec.executable === '/bin/ps') return commandResult(spec, spec.argv.includes('comm=') ? running.replace(/^\s*\d+\s+\d+\s+/, '') : running)
      return commandResult(spec)
    })
    const verifyPath = vi.fn(async (candidate: string) => {
      if (candidate.startsWith('/Applications/Claude.app')) return candidate
      throw Object.assign(new Error('missing'), { code: 'ENOENT' })
    })
    const latest = vi.fn(async () => '1.18.34')
    const installMacosDesktopApp = vi.fn<NonNullable<ExternalClientRuntimeOptions['installMacosDesktopApp']>>(async (options) => {
      options.onProgress?.({ phase: 'downloading', message: '正在下载 Claude Desktop 1.18.34', percent: 40 })
      await options.replace?.beforeReplace()
      installedVersion = '1.18.34'
      return { version: '1.18.34', path: '/Applications/Claude.app' }
    })
    const runtime = createExternalClientRuntime({
      platform: 'darwin', architecture: 'arm64', userHome: '/Users/tester', runCommand: execute, verifyPath, getuid: () => 501,
      installMacosDesktopApp, assertDiskSpace: async () => undefined, fetch: vi.fn<typeof fetch>(),
      latestMacosDesktopVersions: { latest },
      quitMacosDesktopApp: { kill: () => { running = '' }, wait: async () => undefined },
      ...extra,
    })
    return { execute, runtime, installMacosDesktopApp, latest, open: () => { running = '  4242   501 /Applications/Claude.app/Contents/MacOS/Claude\n' } }
  }
  it('skips an open workbench Claude Desktop without fetching updates, closing or replacing it', async () => {
    const kill = vi.fn()
    const f = macUpdateFixture({ quitMacosDesktopApp: { kill } })
    f.open()
    const request = { assertInstallAllowed: vi.fn() }
    await expect(f.runtime.install('claudeDesktop', undefined, request)).resolves.toMatchObject({ installed: true, running: true })
    expect(f.installMacosDesktopApp).not.toHaveBeenCalled()
    expect(f.latest).not.toHaveBeenCalled()
    expect(kill).not.toHaveBeenCalled()
    expect(request.assertInstallAllowed).not.toHaveBeenCalled()
  })

  it('installs only the missing Claude bundle through the original Mac installer in the workbench', async () => {
    const f = macInstallFixture()
    const assertInstallAllowed = vi.fn()
    await expect(f.runtime.install('claudeDesktop', undefined, { assertInstallAllowed })).resolves.toMatchObject({ installed: true })
    expect(assertInstallAllowed).toHaveBeenCalledTimes(2)
    expect(f.installMacosDesktopApp).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ tool: 'claudeDesktop' }))
    expect(f.installMacosDesktopApp.mock.calls[0][0].replace).toBeUndefined()
  })

  it.each(['permission', 'window'] as const)('propagates workbench %s changes to the Mac downloader', async (step) => {
    const session = new AbortController()
    const stopped = new Error('安装条件已变化')
    let revoked = false
    let downloadSignal: AbortSignal | undefined
    const f = macInstallFixture({ installMacosDesktopApp: async (options) => {
      downloadSignal = options.signal
      if (step === 'window') session.abort(stopped)
      else revoked = true
      await options.beforeDownload?.()
      throw new Error('不应开始下载')
    } })
    await expect(f.runtime.install('claudeDesktop', undefined, {
      assertInstallAllowed: async () => { if (revoked) throw stopped },
      signal: session.signal,
    })).rejects.toBe(stopped)
    expect(downloadSignal?.aborted).toBe(true)
  })

  it('stops before a workbench Mac download for an incomplete existing bundle and before placement on revoked access', async () => {
    const broken = macInstallFixture({ verifyPath: async (candidate) => {
      if (candidate === '/Applications/Claude.app') return candidate
      throw Object.assign(new Error('missing'), { code: 'ENOENT' })
    } })
    await expect(broken.runtime.install('claudeDesktop', undefined, { assertInstallAllowed: vi.fn() })).rejects.toThrow('无法确认')
    expect(broken.installMacosDesktopApp).not.toHaveBeenCalled()
    const f = macInstallFixture()
    const assertInstallAllowed = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValue(new Error('已停用'))
    await expect(f.runtime.install('claudeDesktop', undefined, { assertInstallAllowed })).rejects.toThrow('已停用')
    expect((await f.runtime.scanOne('claudeDesktop')).installed).toBe(false)
  })

  it('reports an incomplete Mac bundle only in strict scans and leaves a missing bundle installable', async () => {
    const f = macInstallFixture({ verifyPath: async (candidate) => {
      if (candidate === '/Applications/Claude.app') return candidate
      throw Object.assign(new Error('missing'), { code: 'ENOENT' })
    } })
    const strict = { requireKnownInstallation: true }
    await expect(f.runtime.scanOne('claudeDesktop', strict)).resolves.toMatchObject({ installed: false, detectionError: expect.any(String) })
    await expect(f.runtime.scanOne('claudeDesktop')).resolves.toMatchObject({ installed: false, detectionError: null })
    await expect(macInstallFixture().runtime.scanOne('claudeDesktop', strict)).resolves.toMatchObject({ installed: false, detectionError: null })
  })

  it('checks the active workbench target again immediately before placing the Mac bundle', async () => {
    const place = vi.fn()
    let stale = false
    const f = macInstallFixture({ installMacosDesktopApp: async (options) => {
      await options.beforeNewInstall?.()
      stale = true
      options.assertNewInstallCurrent?.()
      place()
      return { version: '1.18.34', path: '/Applications/Claude.app' }
    } })
    await expect(f.runtime.install('claudeDesktop', undefined, {
      assertInstallAllowed: vi.fn(),
      assertInstallCurrent: () => { if (stale) throw new Error('账号已变化') },
    })).rejects.toThrow('账号已变化')
    expect(place).not.toHaveBeenCalled()
  })

  it('offers the bucket version on an installed Mac client only, and not at all without the lookup', async () => {
    const f = macUpdateFixture()
    const statuses = await f.runtime.scan()
    expect(statuses.find((status) => status.tool === 'claudeDesktop')).toMatchObject({ installed: true, version: '1.18.30', latestVersion: '1.18.34', updateAvailable: true })
    // Claude Desktop and WorkBuddy are not installed here: nothing to compare.
    expect(statuses.filter((status) => status.tool !== 'claudeDesktop').every((status) => status.latestVersion === undefined)).toBe(true)
    expect(f.latest).toHaveBeenCalledTimes(1)
    expect(f.latest).toHaveBeenCalledWith('claudeDesktop', 'arm64')

    const off = macUpdateFixture({ latestMacosDesktopVersions: undefined })
    const claude = (await off.runtime.scan()).find((status) => status.tool === 'claudeDesktop')
    expect(claude?.latestVersion).toBeUndefined()
    expect(claude?.updateAvailable).toBeUndefined()
  })
  it('replaces the installed client when asked to update, and installs nothing when only asked to install', async () => {
    const f = macUpdateFixture()
    await expect(f.runtime.install('claudeDesktop')).resolves.toMatchObject({ installed: true, version: '1.18.30' })
    expect(f.installMacosDesktopApp).not.toHaveBeenCalled()

    const progress: string[] = []
    const status = await f.runtime.install('claudeDesktop', (event) => progress.push(event.message), { update: true, closeRunning: false })
    expect(status).toMatchObject({ installed: true, version: '1.18.34', latestVersion: '1.18.34', updateAvailable: false })
    expect(f.installMacosDesktopApp).toHaveBeenCalledWith(expect.objectContaining({
      tool: 'claudeDesktop', architecture: 'arm64',
      replace: { installedPath: '/Applications/Claude.app', installedVersion: '1.18.30', beforeReplace: expect.any(Function), onReplaceStarting: expect.any(Function) },
    }))
    expect(progress.at(-1)).toBe('Claude Desktop 已更新到 v1.18.34')
  })
  it('closes a running client only when the customer agreed to, and through the plain process list', async () => {
    const refused = macUpdateFixture()
    refused.open()
    await expect(refused.runtime.install('claudeDesktop', undefined, { update: true, closeRunning: false })).rejects.toThrow('客户没同意关掉它')

    const agreed = macUpdateFixture()
    agreed.open()
    await expect(agreed.runtime.install('claudeDesktop', undefined, { update: true, closeRunning: true })).resolves.toMatchObject({ version: '1.18.34' })
    const listing = agreed.execute.mock.calls.find(([spec]) => spec.executable === '/bin/ps' && spec.argv.includes('pid=,uid=,comm='))
    expect(listing?.[0]).toEqual({ executable: '/bin/ps', argv: ['-axo', 'pid=,uid=,comm='] })
    expect(listing?.[1]?.trustedOnly).toBe(false)
  })
  it('refuses a cancel once the Mac installer starts swapping in the new client, so the outcome matches what the customer was told (F03)', async () => {
    let refusal: unknown
    const f = macUpdateFixture({ installMacosDesktopApp: async (options) => {
      await options.replace?.beforeReplace()
      options.replace?.onReplaceStarting?.()
      refusal = f.runtime.cancelInstall('claudeDesktop')
      return { version: '1.18.34', path: '/Applications/Claude.app' }
    } })
    await expect(f.runtime.install('claudeDesktop', undefined, { update: true, closeRunning: false })).resolves.toMatchObject({ installed: true })
    expect(refusal).toEqual({ cancelled: false, reason: '正在安装 Claude Desktop，此步骤中断将留下未安装完成的程序，请等待安装结束。' })
  })
  it('does not close a running client for a cancel accepted before the swap began (F03)', async () => {
    const kill = vi.fn()
    const f = macUpdateFixture({
      quitMacosDesktopApp: { kill, wait: async () => undefined },
      installMacosDesktopApp: async (options) => {
        expect(f.runtime.cancelInstall('claudeDesktop')).toEqual({ cancelled: true, reason: null })
        await options.replace?.beforeReplace()
        return { version: '1.18.34', path: '/Applications/Claude.app' }
      },
    })
    f.open()
    await expect(f.runtime.install('claudeDesktop', undefined, { update: true, closeRunning: true })).rejects.toThrow('Claude Desktop 安装已取消')
    expect(kill).not.toHaveBeenCalled()
  })
  it('says so when the update found nothing newer to put in', async () => {
    const progress: string[] = []
    const f = macUpdateFixture({ installMacosDesktopApp: async () => ({ version: '1.18.30', path: '/Applications/Claude.app', unchanged: true }) })
    await f.runtime.install('claudeDesktop', (event) => progress.push(event.message), { update: true, closeRunning: false })
    expect(progress.at(-1)).toBe('Claude Desktop 已是最新版本，无需更新')
  })
  it('validates installed bundles with Gatekeeper and the verified WorkBuddy team, then launches through open', async () => {
    const f = macFixture()
    expect((await f.runtime.scan())[0]).toMatchObject({ installed: true, version: '5.5.6', running: true, installSupported: false, launchSupported: true })
    expect(f.execute.mock.calls.some(([spec]) => spec.executable === '/usr/bin/codesign' && spec.argv.some((arg) => arg.includes('FN2V63AD2J')))).toBe(true)
    await f.runtime.launch('workbuddy')
    expect(f.execute).toHaveBeenCalledWith({ executable: '/usr/bin/open', argv: ['-a', '/Applications/WorkBuddy.app'] }, expect.any(Object))
  })
  it('never claims trustedOnly on darwin, where runCommand drops the path checks silently', async () => {
    const f = macFixture()
    await f.runtime.scan()
    await f.runtime.launch('workbuddy')
    expect(f.execute.mock.calls.length).toBeGreaterThan(0)
    for (const [, options] of f.execute.mock.calls) expect(options?.trustedOnly).toBe(false)
  })
  it('recognises the overseas WorkBuddy AI.app by its own bundle identifier, and both editions together', async () => {
    const identities: Record<string, string> = { '/Applications/WorkBuddy.app': 'com.tencent.workbuddy.mac', '/Applications/WorkBuddy AI.app': 'com.workbuddy.workbuddy-ai' }
    function machine(installed: string[], identity: (bundle: string) => string = (bundle) => identities[bundle]) {
      const execute = vi.fn<typeof runCommand>(async (spec) => {
        const bundle = installed.find((entry) => spec.argv.some((arg) => arg.startsWith(`${entry}/`) || arg === entry))
        if (spec.executable === '/usr/bin/plutil') return commandResult(spec, JSON.stringify({ CFBundleIdentifier: bundle ? identity(bundle) : '', CFBundleShortVersionString: '5.6.0' }))
        return commandResult(spec)
      })
      const verifyPath = vi.fn(async (candidate: string) => {
        if (installed.some((bundle) => candidate === bundle || candidate.startsWith(`${bundle}/`))) return candidate
        throw Object.assign(new Error('missing'), { code: 'ENOENT' })
      })
      return createExternalClientRuntime({ platform: 'darwin', architecture: 'arm64', userHome: '/Users/tester', runCommand: execute, verifyPath, getuid: () => 501 })
    }
    expect((await machine(['/Applications/WorkBuddy AI.app']).scan())[0]).toMatchObject({
      installed: true, path: '/Applications/WorkBuddy AI.app', detectionError: null, workBuddyEditions: ['overseas'],
    })
    expect((await machine(['/Applications/WorkBuddy.app', '/Applications/WorkBuddy AI.app']).scan())[0]).toMatchObject({
      installed: true, path: '/Applications/WorkBuddy.app', workBuddyEditions: ['domestic', 'overseas'],
    })
    // 换了包标识的不认，跟国内版一样；另一版好好的照样认，不因此整行报检测失败。
    const swapped = (bundle: string) => bundle.endsWith('WorkBuddy AI.app') ? 'com.tencent.workbuddy.mac' : identities[bundle]
    expect((await machine(['/Applications/WorkBuddy AI.app'], swapped).scan())[0]).toMatchObject({ installed: false, detectionError: expect.any(String) })
    expect((await machine(['/Applications/WorkBuddy.app', '/Applications/WorkBuddy AI.app'], swapped).scan())[0]).toMatchObject({
      installed: true, detectionError: null, workBuddyEditions: ['domestic'],
    })
  })
  // 总单 #35（11-18 N10、全面检查 D-4）：「应用程序」和自己家目录下的「应用程序」各有一份时，以前认到第一份就不往下看，
  // 开着的是第二份也当没开，照样改两份共用的那份配置。
  it('counts a running copy in the home Applications folder when /Applications has another copy', async () => {
    const copies = ['/Applications/Claude.app', '/Users/tester/Applications/Claude.app']
    function machine(installed: readonly string[], running: readonly string[]) {
      const execute = vi.fn<typeof runCommand>(async (spec) => {
        if (spec.executable === '/usr/bin/plutil') return commandResult(spec, JSON.stringify({ CFBundleIdentifier: 'com.anthropic.claudefordesktop', CFBundleShortVersionString: '1.5.0' }))
        return commandResult(spec, spec.executable === '/bin/ps' ? running.map((bundle) => `${bundle}/Contents/MacOS/Claude\n`).join('') : '')
      })
      const verifyPath = vi.fn(async (candidate: string) => {
        if (installed.some((bundle) => candidate === bundle || candidate.startsWith(`${bundle}/`))) return candidate
        throw Object.assign(new Error('missing'), { code: 'ENOENT' })
      })
      return { execute, runtime: createExternalClientRuntime({ platform: 'darwin', architecture: 'arm64', userHome: '/Users/tester', runCommand: execute, verifyPath, getuid: () => 501 }) }
    }
    const claude = async (installed: readonly string[], running: readonly string[]) => (await machine(installed, running).runtime.scan()).find((status) => status.tool === 'claudeDesktop')

    // 哪一份开着都算开着；首页显示、打开用的照旧是「应用程序」里那份。
    for (const running of [[copies[1]], [copies[0]], copies]) {
      expect(await claude(copies, running), running.join()).toMatchObject({ installed: true, path: copies[0], running: true, detectionError: null })
    }
    expect(await claude(copies, [])).toMatchObject({ installed: true, path: copies[0], running: false })
    // 只装了一份的不变。
    expect(await claude([copies[1]], [copies[1]])).toMatchObject({ installed: true, path: copies[1], running: true })
    expect(await claude([copies[0]], [])).toMatchObject({ installed: true, path: copies[0], running: false })

    // 打开的是「应用程序」里那份：另一份不为这次打开再核一遍签名。
    const opening = machine(copies, [])
    await opening.runtime.launch('claudeDesktop')
    const commands = opening.execute.mock.calls.map(([spec]) => spec)
    expect(commands).toContainEqual(expect.objectContaining({ executable: '/usr/bin/open', argv: ['-a', copies[0]] }))
    expect(commands.filter((spec) => spec.executable === '/usr/sbin/spctl').map((spec) => spec.argv.at(-1))).toEqual([copies[0]])
  })
  it('reports missing apps without inventing an automatic macOS installer', async () => {
    // WorkBuddy is the one client without a Mac package the toolbox could verify.
    const f = macFixture({ verifyPath: async () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }) } })
    const status = (await f.runtime.scan())[0]
    expect(status).toMatchObject({ tool: 'workbuddy', installed: false, detectionError: null, installSupported: false, installHint: null })
    await expect(f.runtime.install('workbuddy')).rejects.toThrow('当前系统不支持一键安装')
  })
  it('refuses root launch and reports invalid signatures as failed detection', async () => {
    const root = macFixture({ getuid: () => 0 })
    expect((await root.runtime.scan())[0].launchSupported).toBe(false)
    // Same words as the refusal at the entry point (D18); the old line still said 工具箱.
    await expect(root.runtime.launch('workbuddy')).rejects.toThrow('星芒AI管理工具不支持以管理员身份打开。以管理员身份打开时，安装的工具和设置将归管理员所有，日常使用的账号将无法使用。请关闭此提示，从应用菜单中直接打开。本次未作任何改动。')
    const invalid = macFixture()
    invalid.execute.mockImplementation(async (spec) => {
      if (spec.executable === '/usr/bin/plutil') return commandResult(spec, '{"CFBundleIdentifier":"com.tencent.workbuddy.mac"}')
      throw new Error('signature rejected')
    })
    expect((await invalid.runtime.scan())[0]).toMatchObject({ installed: false, detectionError: 'signature rejected' })
  })
})

// 第三十一批 C：打开只现验要开的那一个；展示用的检测认几分钟内验过、包没变的结果（同 Windows 的 knownSignatures）。
describe('macOS external client signature checks', () => {
  const bundles: Record<ExternalToolId, string> = { workbuddy: '/Applications/WorkBuddy.app', claudeDesktop: '/Applications/Claude.app', opencode: '/Applications/OpenCode.app' }
  const bundleIds: Record<ExternalToolId, string> = { workbuddy: 'com.tencent.workbuddy.mac', claudeDesktop: 'com.anthropic.claudefordesktop', opencode: 'ai.opencode.desktop' }
  const tools = Object.keys(bundles) as ExternalToolId[]
  /** 还在管的两家。OpenCode 2026-12-06 下架（yoyo「整个下架」）：装着也不再核它的签名。 */
  const managed = externalToolIds
  /** 三家都装着的 Mac。rejected 里的包 spctl 不放行；touch 改一个文件的修改时间。 */
  function allInstalled(extra: ExternalClientRuntimeOptions = {}) {
    let clock = 1_000
    let executableName: string | undefined = 'Main'
    const rejected = new Set<string>()
    const mtimes = new Map<string, number>()
    const execute = vi.fn<typeof runCommand>(async (spec) => {
      const target = tools.find((tool) => spec.argv.some((arg) => arg.startsWith(bundles[tool])))
      if (spec.executable === '/usr/bin/plutil') {
        return commandResult(spec, JSON.stringify({ CFBundleIdentifier: bundleIds[target!], CFBundleShortVersionString: '1.0.0', CFBundleExecutable: executableName }))
      }
      if (spec.executable === '/usr/sbin/spctl' && target && rejected.has(bundles[target])) throw new Error('rejected by Gatekeeper')
      return commandResult(spec)
    })
    const lstatPath = vi.fn(async (candidate: string) => ({
      dev: 1, ino: candidate.length, mtimeMs: mtimes.get(candidate) ?? 100, size: 10, isFile: () => candidate.includes('/Contents/'),
    }))
    // 三家都装在 /Applications，~/Applications 下没有：某家在 /Applications 验不过时，不会再从那边读出另一种错。
    // WorkBuddy 只装了国内版，海外版那个包不在。
    const verifyPath = async (candidate: string) => {
      if (Object.values(bundles).some((bundle) => candidate === bundle || candidate.startsWith(`${bundle}/`))) return candidate
      throw Object.assign(new Error('missing'), { code: 'ENOENT' })
    }
    const runtime = createExternalClientRuntime({
      platform: 'darwin', architecture: 'arm64', userHome: '/Users/tester', runCommand: execute,
      verifyPath, lstatPath, getuid: () => 501, now: () => clock, ...extra,
    })
    /** 这个客户端从上次清零以来跑过的签名核对（spctl、codesign），按先后。 */
    function checks(tool: ExternalToolId): string[] {
      return execute.mock.calls
        .filter(([spec]) => (spec.executable === '/usr/sbin/spctl' || spec.executable === '/usr/bin/codesign') && spec.argv.includes(bundles[tool]))
        .map(([spec]) => spec.executable)
    }
    return {
      execute, runtime, checks, rejected,
      advance(ms: number) { clock += ms },
      touch(file: string) { mtimes.set(file, (mtimes.get(file) ?? 100) + 1) },
      dropExecutableName() { executableName = undefined },
    }
  }

  it('verifies only the client it opens, in full', async () => {
    const f = allInstalled()
    await f.runtime.launch('claudeDesktop')
    expect(f.checks('claudeDesktop')).toEqual(['/usr/sbin/spctl'])
    expect(f.checks('workbuddy')).toEqual([])
    expect(f.checks('opencode')).toEqual([])
    expect(f.execute.mock.calls.filter(([spec]) => spec.executable === '/usr/bin/plutil').map(([spec]) => spec.argv.at(-1)))
      .toEqual(['/Applications/Claude.app/Contents/Info.plist'])
    expect(f.execute).toHaveBeenCalledWith({ executable: '/usr/bin/open', argv: ['-a', '/Applications/Claude.app'] }, expect.any(Object))

    f.execute.mockClear()
    await f.runtime.launch('workbuddy')
    // WorkBuddy 照旧加一次整包深验。
    expect(f.checks('workbuddy')).toEqual(['/usr/sbin/spctl', '/usr/bin/codesign'])
    expect(f.checks('claudeDesktop')).toEqual([])
  })

  it('lets Claude Desktop on the Mac have its Claude Code program placed before it is opened, and opens it whatever happens', async () => {
    const order: string[] = []
    const prepareClaudeDesktopLaunch = vi.fn(async (_client: { path: string; running: boolean }) => {
      order.push('prepare')
      throw new Error('bucket unreachable')
    })
    const f = allInstalled({ prepareClaudeDesktopLaunch })
    await f.runtime.launch('claudeDesktop')
    expect(order).toEqual(['prepare'])
    expect(prepareClaudeDesktopLaunch).toHaveBeenCalledWith(expect.objectContaining({ path: '/Applications/Claude.app', running: false }))
    const openCall = f.execute.mock.calls.findIndex(([spec]) => spec.executable === '/usr/bin/open')
    expect(openCall).toBeGreaterThanOrEqual(0)
    expect(prepareClaudeDesktopLaunch.mock.invocationCallOrder[0]).toBeLessThan(f.execute.mock.invocationCallOrder[openCall])
    await f.runtime.launch('workbuddy')
    expect(prepareClaudeDesktopLaunch).toHaveBeenCalledTimes(1)
  })

  it('never lets opening or installing reuse an earlier verification', async () => {
    const f = allInstalled()
    await f.runtime.scan()
    f.execute.mockClear()
    await f.runtime.launch('workbuddy')
    expect(f.checks('workbuddy')).toEqual(['/usr/sbin/spctl', '/usr/bin/codesign'])
    f.execute.mockClear()
    await expect(f.runtime.install('claudeDesktop')).resolves.toMatchObject({ installed: true })
    for (const tool of managed) expect(f.checks(tool).length, tool).toBeGreaterThan(0)
    expect(f.checks('opencode')).toEqual([])
  })

  it('lets a display scan reuse a verification from the last few minutes while the bundle is unchanged', async () => {
    const f = allInstalled()
    expect((await f.runtime.scan()).map((status) => status.installed)).toEqual([true, true])
    // 已下架的 OpenCode 装在「应用程序」里也不读、不核：检测不再为它花一点时间。
    expect(f.checks('opencode')).toEqual([])
    expect(f.execute.mock.calls.some(([spec]) => spec.argv.some((arg) => arg.startsWith(bundles.opencode)))).toBe(false)
    f.execute.mockClear()
    const statuses = await f.runtime.scan({ force: true })
    expect(statuses.map((status) => [status.installed, status.detectionError])).toEqual([[true, null], [true, null]])
    for (const tool of tools) expect(f.checks(tool), tool).toEqual([])
    // 应用标识和「运行中」照旧每次现读。
    expect(f.execute.mock.calls.filter(([spec]) => spec.executable === '/usr/bin/plutil')).toHaveLength(2)
    expect(f.execute.mock.calls.some(([spec]) => spec.executable === '/bin/ps')).toBe(true)
  })

  it('remembers the verification made when opening, so the scan after it skips that deep check', async () => {
    const f = allInstalled()
    await f.runtime.launch('workbuddy')
    f.execute.mockClear()
    await f.runtime.scan()
    expect(f.checks('workbuddy')).toEqual([])
    // 另一家这之前没验过，照旧现验。
    expect(f.checks('claudeDesktop')).toEqual(['/usr/sbin/spctl'])
  })

  it('verifies again once the bundle changes or the few minutes are up', async () => {
    const f = allInstalled()
    await f.runtime.scan()
    f.touch('/Applications/WorkBuddy.app/Contents/MacOS/Main')
    f.execute.mockClear()
    await f.runtime.scan({ force: true })
    expect(f.checks('workbuddy')).toEqual(['/usr/sbin/spctl', '/usr/bin/codesign'])
    expect(f.checks('claudeDesktop')).toEqual([])

    f.advance(5 * 60_000)
    f.execute.mockClear()
    await f.runtime.scan({ force: true })
    for (const tool of managed) expect(f.checks(tool).length, tool).toBeGreaterThan(0)
  })

  it('forgets an earlier pass as soon as a fresh verification fails', async () => {
    const f = allInstalled()
    await f.runtime.scan()
    f.rejected.add(bundles.claudeDesktop)
    await expect(f.runtime.launch('claudeDesktop')).rejects.toThrow('rejected by Gatekeeper')
    f.execute.mockClear()
    const statuses = await f.runtime.scan({ force: true })
    expect(statuses[1]).toMatchObject({ tool: 'claudeDesktop', installed: false, detectionError: 'rejected by Gatekeeper' })
    expect(f.checks('claudeDesktop')).toEqual(['/usr/sbin/spctl'])
    f.rejected.clear()
    f.execute.mockClear()
    expect((await f.runtime.scan({ force: true }))[1].installed).toBe(true)
    expect(f.checks('claudeDesktop')).toEqual(['/usr/sbin/spctl'])
  })

  it('verifies every time when the bundle names no main program to fingerprint', async () => {
    const f = allInstalled()
    f.dropExecutableName()
    await f.runtime.scan()
    f.execute.mockClear()
    await f.runtime.scan({ force: true })
    for (const tool of managed) expect(f.checks(tool).length, tool).toBeGreaterThan(0)
  })

  // 第四十四批 D：苹果明说不放行时，首页那一行说的和 Windows 上签名不对时同一句；苹果的原话只进运行日志。
  const signatureMismatch = '客户端数字签名无效或签名发布者与官方发布者不一致'
  /** runCommand 报一条外部命令没跑成时抛的就是它；stderr 是命令自己写的原话。 */
  function commandFailure(executable: string, code: CommandErrorCode, exitCode: number | null, stderr = '') {
    const name = executable.split('/').pop()
    return new CommandRunnerError(code === 'TIMED_OUT' ? `命令执行时间过长，已中止：${name}` : `命令执行失败（退出码 ${exitCode}）：${name}`, {
      code, executable, argv: [], exitCode, signal: null, stdout: '', stderr, outputBytes: stderr.length, maxOutputBytes: 262_144, durationMs: 5,
    })
  }
  /** 三家都装着的 Mac，其中一个包的某道核对按 fail() 给的失败；fail(null) 恢复放行。 */
  function oneRefused(bundle: string) {
    const onMacVerificationFailed = vi.fn<NonNullable<ExternalClientRuntimeOptions['onMacVerificationFailed']>>()
    const f = allInstalled({ onMacVerificationFailed })
    const allowed = f.execute.getMockImplementation()!
    let failure: CommandRunnerError | null = null
    f.execute.mockImplementation(async (spec, options) => {
      if (failure && spec.executable === failure.executable && spec.argv.includes(bundle)) throw failure
      return allowed(spec, options)
    })
    return { ...f, onMacVerificationFailed, fail(next: CommandRunnerError | null) { failure = next } }
  }

  it('says the signature sentence when Gatekeeper refuses a client and logs what spctl said, once', async () => {
    const f = oneRefused(bundles.claudeDesktop)
    const said = '/Applications/Claude.app: rejected\nsource=Unnotarized Developer ID'
    f.fail(commandFailure('/usr/sbin/spctl', 'EXIT_NON_ZERO', 3, `${said}\n`))
    const statuses = await f.runtime.scan()
    expect(statuses[1]).toMatchObject({ tool: 'claudeDesktop', installed: false, launchSupported: false, detectionError: signatureMismatch })
    expect(statuses[0]).toMatchObject({ installed: true, detectionError: null })
    expect(f.onMacVerificationFailed.mock.calls).toEqual([[
      { tool: 'claudeDesktop', path: bundles.claudeDesktop, command: 'spctl', code: 'EXIT_NON_ZERO', exitCode: 3, output: said },
    ]])
    // Rescanning and opening meet the same refusal: the same sentence, no second log line.
    expect((await f.runtime.scan({ force: true }))[1].detectionError).toBe(signatureMismatch)
    await expect(f.runtime.launch('claudeDesktop')).rejects.toThrow(signatureMismatch)
    expect(f.execute.mock.calls.some(([spec]) => spec.executable === '/usr/bin/open')).toBe(false)
    expect(f.onMacVerificationFailed).toHaveBeenCalledOnce()
    // Once it passes, a later refusal is news again.
    f.fail(null)
    expect((await f.runtime.scan({ force: true }))[1].installed).toBe(true)
    f.advance(5 * 60_000)
    f.fail(commandFailure('/usr/sbin/spctl', 'EXIT_NON_ZERO', 3, `${said}\n`))
    expect((await f.runtime.scan({ force: true }))[1].detectionError).toBe(signatureMismatch)
    expect(f.onMacVerificationFailed).toHaveBeenCalledTimes(2)
  })

  it.each([
    [1, '/Applications/WorkBuddy.app: a sealed resource is missing or invalid'],
    [3, 'test-requirement: code failed to satisfy specified code requirement(s)'],
  ] as const)('says the same sentence when codesign refuses WorkBuddy with exit code %s', async (exitCode, said) => {
    const f = oneRefused(bundles.workbuddy)
    f.fail(commandFailure('/usr/bin/codesign', 'EXIT_NON_ZERO', exitCode, said))
    expect((await f.runtime.scan())[0]).toMatchObject({ tool: 'workbuddy', installed: false, detectionError: signatureMismatch })
    expect(f.onMacVerificationFailed).toHaveBeenCalledExactlyOnceWith({
      tool: 'workbuddy', path: bundles.workbuddy, command: 'codesign', code: 'EXIT_NON_ZERO', exitCode, output: said,
    })
  })

  it.each([
    ['a timeout', commandFailure('/usr/sbin/spctl', 'TIMED_OUT', null), '命令执行时间过长，已中止：spctl'],
    ['any other exit code', commandFailure('/usr/sbin/spctl', 'EXIT_NON_ZERO', 1, 'spctl: internal error'), '命令执行失败（退出码 1）：spctl'],
  ] as const)('keeps %s as it was on screen, and still logs it', async (_case, failure, shown) => {
    const f = oneRefused(bundles.claudeDesktop)
    f.fail(failure)
    expect((await f.runtime.scan())[1]).toMatchObject({ tool: 'claudeDesktop', installed: false, detectionError: shown })
    expect(f.onMacVerificationFailed).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      tool: 'claudeDesktop', command: 'spctl', code: failure.code, exitCode: failure.exitCode, output: failure.stderr,
    }))
  })
})

describe('external client still running check', () => {
  it('asks Windows only for processes of that one client and compares full paths', async () => {
    const f = fixture()
    const client = candidate('claudeDesktop').path
    f.execute.mockImplementation(async (spec) => commandResult(spec, JSON.stringify([client.toUpperCase()])))
    await expect(f.runtime.stillRunning('claudeDesktop', client)).resolves.toBe(true)
    f.execute.mockImplementation(async (spec) => commandResult(spec, JSON.stringify(['C:\\Other\\Claude.exe'])))
    await expect(f.runtime.stillRunning('claudeDesktop', client)).resolves.toBe(false)
    f.execute.mockImplementation(async (spec) => commandResult(spec, '[]'))
    await expect(f.runtime.stillRunning('claudeDesktop', client)).resolves.toBe(false)
    expect(f.execute.mock.calls.every(([spec]) => spec.executable === powershell)).toBe(true)
  })

  it('says it cannot tell when the check fails or the platform has no check', async () => {
    const f = fixture()
    f.execute.mockImplementation(async () => { throw new Error('denied') })
    await expect(f.runtime.stillRunning('claudeDesktop', candidate('claudeDesktop').path)).resolves.toBeNull()
    await expect(fixture({ platform: 'linux' }).runtime.stillRunning('claudeDesktop', '/opt/claude')).resolves.toBeNull()
  })

  it('looks under the app bundle on macOS', async () => {
    const f = fixture({ platform: 'darwin' })
    f.execute.mockImplementation(async (spec) => commandResult(spec, '/Applications/Claude.app/Contents/MacOS/Claude\n/usr/bin/login\n'))
    await expect(f.runtime.stillRunning('claudeDesktop', '/Applications/Claude.app')).resolves.toBe(true)
    await expect(f.runtime.stillRunning('workbuddy', '/Applications/WorkBuddy.app')).resolves.toBe(false)
    expect(f.execute.mock.calls.every(([spec]) => spec.executable === '/bin/ps')).toBe(true)
  })

  it('names the process with a fixed client name, never the user supplied path', () => {
    for (const tool of ['claudeDesktop', 'workbuddy', 'opencode'] as const) {
      const script = windowsExternalClientProcessScript(tool)
      expect(script).toMatch(/Get-Process -Name [A-Za-z]+(?:,[A-Za-z]+)* /)
      expect(script).not.toContain('Users')
    }
  })
})
