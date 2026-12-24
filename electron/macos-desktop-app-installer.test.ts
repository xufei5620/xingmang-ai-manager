import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { antigravityDesktopFeedOrigin } from './antigravity-desktop-release'
import { CommandRunnerError, type CommandResult } from './command-runner'
import { desktopBucketIndexUrl, desktopPackageBucketOrigin, downloadDesktopBucketPackage } from './desktop-package-bucket'
import {
  compareMacosDesktopVersions,
  fetchMacosDesktopResource,
  installMacosDesktopApp,
  isMacosVersionBelow,
  macosDesktopAppInstallable,
  macosDesktopBucketPackageId,
  measureMacosDesktopVendorSpeed,
  MacosDesktopInstallError,
  type InstallMacosDesktopAppOptions,
  type MacosDesktopAppProcess,
} from './macos-desktop-app-installer'
import {
  isMacosDesktopAppManagementBlocked,
  isMacosDesktopInstallFailure,
  isMacosDesktopSystemTooOld,
  isMacosDesktopUpdateFailure,
  macosDesktopAppManagementBlockedMessage,
  macosDesktopDiskFullMessage,
  macosDesktopDownloadFailedMessage,
  macosDesktopInstallErrorName,
  macosDesktopNameTakenMessage,
  macosDesktopNotOfficialMessage,
  macosDesktopUpdateFailedMessage,
  macosLegacyChatgptMessage,
} from './macos-desktop-install-failure'
import * as managedPaths from './managed-cli-paths'

// The real bucket download runs; the spy only lets a test read back what the installer handed it.
vi.mock('./desktop-package-bucket', async (importOriginal) => {
  const original = await importOriginal<typeof import('./desktop-package-bucket')>()
  return { ...original, downloadDesktopBucketPackage: vi.fn(original.downloadDesktopBucketPackage) }
})

const feedUrl = 'https://github.com/anomalyco/opencode/releases/latest/download/SHA256SUMS'
const taggedFeedUrl = (version: string) => `https://github.com/anomalyco/opencode/releases/download/v${version}/SHA256SUMS`
const pinnedFeedUrl = taggedFeedUrl('1.18.34')
// OpenCode stopped publishing the Tauri latest.json with 1.19.5 (2026-10-28) and latest-mac.yml with 2.2.0
// (#2275); GitHub still redirects to both, then 404s.
const retiredFeedUrls = ['latest.json', 'latest-mac.yml'].map((name) => `https://github.com/anomalyco/opencode/releases/latest/download/${name}`)
const packageUrl = (architecture: string) => `https://github.com/anomalyco/opencode/releases/download/v1.18.34/opencode-desktop-mac-${architecture}.app.tar.gz`
const assetUrl = (name: string) => `https://release-assets.githubusercontent.com/github-production-release-asset/1/${name}?sp=r&sig=abc`
const archiveBytes = Buffer.alloc(256 * 1024, 3)
const archiveDigest = createHash('sha256').update(archiveBytes).digest('hex')
const macPackages = ['opencode-desktop-mac-arm64.app.tar.gz', 'opencode-desktop-mac-x64.app.tar.gz']

/** SHA256SUMS as OpenCode's publish-github-release.sh writes it: sha256sum of every asset of the release. */
function sums(options: { files?: readonly string[], digest?: string } = {}) {
  return [
    `${'1'.repeat(64)}  opencode-darwin-arm64.zip`,
    ...(options.files ?? macPackages).map((file) => `${options.digest ?? archiveDigest}  ${file}`),
    `${'2'.repeat(64)}  opencode-desktop-mac-arm64.dmg`,
    `${'3'.repeat(64)}  opencode-desktop-mac-arm64.zip`,
    '',
  ].join('\n')
}

function redirect(location: string): Response {
  return new Response(null, { status: 302, headers: { location } })
}

interface FakeNetworkOptions {
  feedBody?: string
  /** The release GitHub's latest-release redirect names; null when it goes straight to the asset host. */
  feedVersion?: string | null
  failPackage?: boolean
}

function fakeNetwork(options: FakeNetworkOptions = {}) {
  const requested: string[] = []
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    requested.push(url)
    expect(init?.redirect).toBe('manual')
    if (url === feedUrl) return redirect(options.feedVersion === null ? assetUrl('SHA256SUMS') : taggedFeedUrl(options.feedVersion ?? '1.18.34'))
    if (/^https:\/\/github\.com\/anomalyco\/opencode\/releases\/download\/[^/]+\/SHA256SUMS$/.test(url)) return redirect(assetUrl('SHA256SUMS'))
    if (url === assetUrl('SHA256SUMS')) return new Response(options.feedBody ?? sums(), { headers: { 'content-type': 'application/octet-stream' } })
    if (url.endsWith('.app.tar.gz')) return redirect(assetUrl(path.posix.basename(url)))
    if (url.startsWith(assetUrl('opencode-desktop-mac-').split('?')[0])) {
      if (options.failPackage) throw new TypeError('fetch failed')
      return new Response(archiveBytes, { headers: { 'content-length': String(archiveBytes.byteLength) } })
    }
    return new Response('not found', { status: 404 })
  }) as typeof globalThis.fetch
  return { fetch, requested }
}

interface FakeProcessOptions {
  extraTopLevelEntry?: boolean
  /** The single bundle the archive unpacks to; OpenCode.app unless a test says otherwise. */
  bundleName?: string
  bundleIdentifier?: string
  /** What plutil reads from the Info.plist of an app already holding the name; unreadable when unset. */
  existingBundleIdentifier?: string
  /** The CFBundleShortVersionString plutil reads from an app already in Applications; unreadable when unset. */
  existingVersion?: string
  minimumSystemVersion?: string
  systemVersion?: string
  /** What `sysctl -n hw.optional.arm64` prints; unset means the key is missing and sysctl fails, as on an Intel Mac. */
  hardwareArm64?: string
  rejectExecutable?: string
  /** What the rejected command printed on stderr. */
  rejectStderr?: string
  /** ditto copies part of the bundle, then exits with this on stderr. */
  dittoBreaksWith?: string
  /** Someone puts an app of the same name in place while ditto is copying. */
  nameAppearsDuringCopy?: boolean
}

function result(plan: MacosDesktopAppProcess, stdout = ''): CommandResult {
  return { executable: plan.executable, argv: [...plan.argv], exitCode: 0, signal: null, stdout, stderr: '', outputBytes: stdout.length, durationMs: 1 }
}

function rejection(plan: MacosDesktopAppProcess, stderr = ''): CommandRunnerError {
  return new CommandRunnerError(`${plan.executable} rejected`, {
    code: 'EXIT_NON_ZERO', executable: plan.executable, argv: [...plan.argv], exitCode: 1, signal: null,
    stdout: '', stderr, outputBytes: 0, maxOutputBytes: 1, durationMs: 1,
  })
}

function fakeProcesses(options: FakeProcessOptions = {}) {
  const plans: MacosDesktopAppProcess[] = []
  async function runProcess(plan: MacosDesktopAppProcess): Promise<CommandResult> {
    plans.push(plan)
    if (plan.executable === options.rejectExecutable) throw rejection(plan, options.rejectStderr)
    if (plan.executable === '/usr/bin/tar') {
      const destination = plan.argv[3]
      const bundleName = options.bundleName ?? 'OpenCode.app'
      fs.mkdirSync(path.join(destination, bundleName, 'Contents', 'MacOS'), { recursive: true })
      fs.writeFileSync(path.join(destination, bundleName, 'Contents', 'MacOS', path.basename(bundleName, '.app')), 'binary', { mode: 0o755 })
      if (options.extraTopLevelEntry) fs.writeFileSync(path.join(destination, 'README'), '')
      return result(plan)
    }
    if (plan.executable === '/usr/bin/plutil' && plan.argv[0] === '-extract' && plan.argv[1] === 'CFBundleShortVersionString') {
      if (options.existingVersion === undefined) throw rejection(plan, 'Could not extract value')
      return result(plan, `${options.existingVersion}\n`)
    }
    if (plan.executable === '/usr/bin/plutil' && plan.argv[0] === '-extract') {
      if (options.existingBundleIdentifier === undefined) throw rejection(plan, 'Could not extract value')
      return result(plan, `${options.existingBundleIdentifier}\n`)
    }
    if (plan.executable === '/usr/bin/plutil') {
      return result(plan, JSON.stringify({
        CFBundleIdentifier: options.bundleIdentifier ?? 'ai.opencode.desktop',
        CFBundleShortVersionString: '1.18.34',
        LSMinimumSystemVersion: options.minimumSystemVersion ?? '12.0',
      }))
    }
    if (plan.executable === '/usr/bin/sw_vers') return result(plan, `${options.systemVersion ?? '15.1'}\n`)
    if (plan.executable === '/usr/sbin/sysctl') {
      if (options.hardwareArm64 === undefined) throw rejection(plan, 'sysctl: unknown oid \'hw.optional.arm64\'')
      return result(plan, `${options.hardwareArm64}\n`)
    }
    if (plan.executable === '/usr/bin/ditto') {
      const [from, to] = plan.argv
      if (options.dittoBreaksWith) {
        fs.mkdirSync(path.join(to, 'Contents'), { recursive: true })
        throw rejection(plan, options.dittoBreaksWith)
      }
      fs.cpSync(from, to, { recursive: true })
      if (options.nameAppearsDuringCopy) {
        fs.mkdirSync(path.join(path.dirname(to), 'OpenCode.app'))
        fs.writeFileSync(path.join(path.dirname(to), 'OpenCode.app', 'mine'), 'customer')
      }
    }
    return result(plan)
  }
  return { runProcess, plans }
}

const temporaryDirectories: string[] = []

function temporaryDirectory(label: string): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), `xingmang-mac-desktop-${label}-`))
  temporaryDirectories.push(directory)
  return directory
}

afterEach(() => {
  vi.restoreAllMocks()
  for (const directory of temporaryDirectories.splice(0)) fs.rmSync(directory, { recursive: true, force: true })
})

function setup(network: FakeNetworkOptions = {}, processes: FakeProcessOptions = {}, extra: Partial<InstallMacosDesktopAppOptions> = {}) {
  const home = temporaryDirectory('home')
  const applications = temporaryDirectory('applications')
  const fakeNet = fakeNetwork(network)
  const fakeRun = fakeProcesses(processes)
  const progress: string[] = []
  const options: InstallMacosDesktopAppOptions = {
    tool: 'opencode',
    architecture: 'arm64',
    userHome: home,
    environment: { HOME: home },
    fetch: fakeNet.fetch,
    runProcess: fakeRun.runProcess,
    systemApplicationsDirectory: applications,
    onProgress: (event) => progress.push(event.message),
    wait: async () => undefined,
    ...extra,
  }
  return { home, applications, options, progress, requested: fakeNet.requested, plans: fakeRun.plans }
}

async function failure(promise: Promise<unknown>): Promise<MacosDesktopInstallError> {
  const error = await promise.then(() => null, (reason: unknown) => reason)
  expect(error).toBeInstanceOf(MacosDesktopInstallError)
  // The renderer strips this name from the IPC rejection (operation-error.test.ts checks it).
  expect((error as MacosDesktopInstallError).name).toBe(macosDesktopInstallErrorName)
  return error as MacosDesktopInstallError
}

/** The staged copy sits on the home volume and Applications on another one. */
function onAnotherVolume(): void {
  const rename = fs.promises.rename
  vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
    if (String(from).includes('/DesktopApps/')) {
      throw Object.assign(new Error('EXDEV: cross-device link not permitted, rename'), { code: 'EXDEV' })
    }
    return rename(from, to)
  })
}

function stagingLeftovers(home: string): string[] {
  const parent = path.posix.join(managedPaths.managedProductRoot({ HOME: home }, 'darwin'), 'DesktopApps')
  return fs.existsSync(parent) ? fs.readdirSync(parent) : []
}

describe('macOS desktop app installer', () => {
  it('offers one-click installation only for clients with a verified official Mac package', () => {
    expect(macosDesktopAppInstallable('opencode', 'arm64')).toBe(true)
    expect(macosDesktopAppInstallable('opencode', 'x64')).toBe(true)
    expect(macosDesktopAppInstallable('opencode', 'ia32')).toBe(false)
    expect(macosDesktopAppInstallable('claudeDesktop', 'arm64')).toBe(true)
    expect(macosDesktopAppInstallable('claudeDesktop', 'x64')).toBe(true)
    expect(macosDesktopAppInstallable('codexDesktop', 'arm64')).toBe(true)
    expect(macosDesktopAppInstallable('codexDesktop', 'x64')).toBe(true)
    expect(macosDesktopAppInstallable('codexDesktop', 'ia32')).toBe(false)
    // No Mac package of WorkBuddy could be checked, so it keeps the guide.
    expect(macosDesktopAppInstallable('workbuddy', 'arm64')).toBe(false)
  })

  it('compares macOS versions only when both sides are readable', () => {
    expect(isMacosVersionBelow('11.7.10\n', '12.0')).toBe(true)
    expect(isMacosVersionBelow('12.0', '12.0')).toBe(false)
    expect(isMacosVersionBelow('12', '12.0.1')).toBe(true)
    expect(isMacosVersionBelow('15.1', '12.0')).toBe(false)
    expect(isMacosVersionBelow('', '12.0')).toBe(false)
    expect(isMacosVersionBelow('15.1', 'twelve')).toBe(false)
  })

  it('follows GitHub release redirects hop by hop and refuses any hop off the allow-list', async () => {
    const network = fakeNetwork()
    const visited: string[] = []
    const response = await fetchMacosDesktopResource('opencode', feedUrl, {}, network.fetch, (hop) => visited.push(hop.href))
    expect(response.status).toBe(200)
    expect(network.requested).toEqual([feedUrl, pinnedFeedUrl, assetUrl('SHA256SUMS')])
    expect(visited).toEqual(network.requested)

    const elsewhere = (async () => redirect('https://example.com/opencode.tar.gz')) as typeof globalThis.fetch
    await expect(fetchMacosDesktopResource('opencode', packageUrl('arm64'), {}, elsewhere)).rejects.toThrow('example.com')
    const otherRepository = (async () => redirect('https://github.com/someone/else/releases/download/v1/a.tar.gz')) as typeof globalThis.fetch
    await expect(fetchMacosDesktopResource('opencode', packageUrl('arm64'), {}, otherRepository)).rejects.toThrow('github.com')
    const plainHttp = (async () => redirect('http://release-assets.githubusercontent.com/a')) as typeof globalThis.fetch
    await expect(fetchMacosDesktopResource('opencode', packageUrl('arm64'), {}, plainHttp)).rejects.toThrow('不认识的地址')
    // A fetch that quietly followed redirects itself would hide where the bytes came from.
    const followed = (async () => Object.defineProperty(new Response('x'), 'url', { value: 'https://example.com/x' })) as typeof globalThis.fetch
    await expect(fetchMacosDesktopResource('opencode', packageUrl('arm64'), {}, followed)).rejects.toThrow('example.com')
    let hops = 0
    const looping = (async () => redirect(assetUrl(`hop-${hops++}`))) as typeof globalThis.fetch
    await expect(fetchMacosDesktopResource('opencode', packageUrl('arm64'), {}, looping)).rejects.toThrow('重定向次数过多')
    await expect(fetchMacosDesktopResource('workbuddy', packageUrl('arm64'), {}, network.fetch)).rejects.toThrow('没有可核对')
  })

  it('refuses each kind of bad hop before following it', async () => {
    const refusals: Array<[string, string]> = [
      ['https://release-assets.githubusercontent.com:8443/a', '不认识的地址'],
      ['https://user:secret@release-assets.githubusercontent.com/a', '不认识的地址'],
      ['https://release-assets.githubusercontent.com/a#fragment', '不认识的地址'],
      ['/someone/else/releases/download/v1/a.tar.gz', 'github.com'],
    ]
    for (const [location, message] of refusals) {
      const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
        expect(init?.redirect).toBe('manual')
        return redirect(location)
      }) as typeof globalThis.fetch
      await expect(fetchMacosDesktopResource('opencode', packageUrl('arm64'), {}, fetchMock)).rejects.toThrow(message)
      expect(fetchMock).toHaveBeenCalledOnce()
    }

    const noLocation = vi.fn(async () => new Response(null, { status: 307 })) as typeof globalThis.fetch
    await expect(fetchMacosDesktopResource('opencode', packageUrl('arm64'), {}, noLocation)).rejects.toThrow('缺少 Location')
    expect(noLocation).toHaveBeenCalledOnce()

    const looping = vi.fn(async (url: string | URL | Request) => redirect(
      String(url) === packageUrl('arm64') ? assetUrl('a') : packageUrl('arm64'),
    )) as typeof globalThis.fetch
    await expect(fetchMacosDesktopResource('opencode', packageUrl('arm64'), {}, looping)).rejects.toThrow('循环重定向')
    expect(looping).toHaveBeenCalledTimes(2)

    // Allowed, but not the hop that was asked for: a fetch that followed a redirect on its own.
    const followedQuietly = (async () => Object.defineProperty(new Response('x'), 'url', { value: assetUrl('a') })) as typeof globalThis.fetch
    await expect(fetchMacosDesktopResource('opencode', packageUrl('arm64'), {}, followedQuietly)).rejects.toThrow('绕过了受限的重定向策略')

    const neverCalled = vi.fn() as unknown as typeof globalThis.fetch
    for (const start of ['https://example.com/opencode.tar.gz', 'http://github.com/anomalyco/opencode/releases/download/v1.18.34/a.tar.gz']) {
      await expect(fetchMacosDesktopResource('opencode', start, {}, neverCalled)).rejects.toThrow('不认识的地址')
    }
    expect(neverCalled).not.toHaveBeenCalled()
  })

  it('never lets the caller turn automatic redirects back on', async () => {
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      expect(init?.redirect).toBe('manual')
      expect(new Headers(init?.headers).get('range')).toBe('bytes=10-')
      return new Response('x')
    }) as typeof globalThis.fetch
    await fetchMacosDesktopResource('opencode', packageUrl('arm64'), { redirect: 'follow', headers: { Range: 'bytes=10-' } }, fetchMock)
    expect(fetchMock).toHaveBeenCalledOnce()
  })

  it.skipIf(process.platform === 'win32')('downloads the official package, verifies its Developer ID and Gatekeeper verdict, then moves it into Applications', async () => {
    const f = setup()
    // Left behind by an interrupted earlier run: cleaned up before this one starts.
    const staleParent = path.posix.join(managedPaths.managedProductRoot({ HOME: f.home }, 'darwin'), 'DesktopApps')
    fs.mkdirSync(path.posix.join(staleParent, 'staging-stale'), { recursive: true })

    const installed = await installMacosDesktopApp(f.options)

    expect(installed).toEqual({ version: '1.18.34', path: path.posix.join(f.applications, 'OpenCode.app') })
    expect(fs.readFileSync(path.join(f.applications, 'OpenCode.app', 'Contents', 'MacOS', 'OpenCode'), 'utf8')).toBe('binary')
    expect(f.requested.slice(-2)).toEqual([packageUrl('arm64'), assetUrl('opencode-desktop-mac-arm64.app.tar.gz')])
    expect(f.plans.map((plan) => plan.executable)).toEqual(['/usr/bin/tar', '/usr/bin/plutil', '/usr/bin/sw_vers', '/usr/bin/codesign', '/usr/sbin/spctl'])
    const [tar, , , codesign, spctl] = f.plans
    expect(tar.argv[0]).toBe('-xzf')
    expect(codesign.argv).toContain('--deep')
    const requirement = codesign.argv.find((argument) => argument.startsWith('-R=')) ?? ''
    expect(requirement).toContain('identifier "ai.opencode.desktop"')
    expect(requirement).toContain('certificate leaf[subject.OU] = "5NZ4Q7NXJ4"')
    // Both checks run on the extracted copy, before anything reaches Applications.
    expect(codesign.argv.at(-1)).toMatch(/\/DesktopApps\/staging-[^/]+\/extract\/OpenCode\.app$/)
    expect(spctl.argv).toEqual(['--assess', '--type', 'execute', codesign.argv.at(-1)])
    expect(stagingLeftovers(f.home)).toEqual([])
    expect(f.progress[0]).toBe('正在下载 OpenCode 1.18.34')
    expect(f.progress.slice(-2)).toEqual(['正在校验下载的安装包是否为完整的官方版本', '正在放入「应用程序」'])
  })

  it.skipIf(process.platform === 'win32')('installs a release that ships SHA256SUMS but no latest-mac.yml, like OpenCode 2.4.5', async () => {
    const f = setup({ feedVersion: '2.4.5' })
    const installed = await installMacosDesktopApp(f.options)
    expect(installed).toEqual({ version: '2.4.5', path: path.posix.join(f.applications, 'OpenCode.app') })
    expect(f.requested.slice(0, 3)).toEqual([feedUrl, taggedFeedUrl('2.4.5'), assetUrl('SHA256SUMS')])
    expect(f.requested).toContain('https://github.com/anomalyco/opencode/releases/download/v2.4.5/opencode-desktop-mac-arm64.app.tar.gz')
    expect(f.requested.some((url) => retiredFeedUrls.includes(url) || url.endsWith('.zip'))).toBe(false)
  })

  it.skipIf(process.platform === 'win32')('picks the Intel package on an Intel Mac', async () => {
    const f = setup({}, {}, { architecture: 'x64' })
    await installMacosDesktopApp(f.options)
    expect(f.requested).toContain(packageUrl('x64'))
    expect(f.requested).not.toContain(packageUrl('arm64'))
  })

  it.skipIf(process.platform === 'win32')('uses ~/Applications when the system Applications folder is not writable', async () => {
    const f = setup({}, {}, { systemApplicationsDirectory: path.join(os.tmpdir(), 'xingmang-no-such-applications') })
    const installed = await installMacosDesktopApp(f.options)
    expect(installed.path).toBe(path.posix.join(f.home, 'Applications', 'OpenCode.app'))
    expect(fs.statSync(path.join(f.home, 'Applications', 'OpenCode.app')).isDirectory()).toBe(true)
  })

  it.skipIf(process.platform === 'win32')('never replaces an app of the same name, and says so before downloading anything', async () => {
    const f = setup()
    fs.mkdirSync(path.join(f.applications, 'OpenCode.app'))
    const error = await failure(installMacosDesktopApp(f.options))
    expect(error.message).toBe('「应用程序」中已有一个 OpenCode，但并非官方原版。请先将其移到废纸篓，再点击「安装」。')
    expect(isMacosDesktopInstallFailure(error.message)).toBe(true)
    expect(f.requested).toEqual([])
    expect(f.plans).toEqual([])
    expect(fs.readdirSync(path.join(f.applications, 'OpenCode.app'))).toEqual([])
  })

  it.skipIf(process.platform === 'win32')('refuses SHA256SUMS that does not list this Mac\'s package', async () => {
    const f = setup({ feedBody: sums({ files: ['opencode-desktop-mac-x64.app.tar.gz', 'opencode-desktop-mac-arm64.zip'] }) })
    const error = await failure(installMacosDesktopApp(f.options))
    expect(error.message).toBe('OpenCode 安装失败，请再次点击「安装」。')
    expect(error.detail).toContain('没有这台 Mac 能用的安装包')
    expect(f.requested.some((url) => url.includes('.tar.gz'))).toBe(false)
    expect(stagingLeftovers(f.home)).toEqual([])
  })

  it.skipIf(process.platform === 'win32')('deletes a downloaded package whose SHA-256 is not the one SHA256SUMS lists, before unpacking it', async () => {
    const f = setup({ feedBody: sums({ digest: 'f'.repeat(64) }) })
    const error = await failure(installMacosDesktopApp(f.options))
    expect(error.message).toBe(macosDesktopNotOfficialMessage)
    expect(error.detail).toContain('SHA-256')
    expect(f.requested).toContain(assetUrl('opencode-desktop-mac-arm64.app.tar.gz'))
    expect(f.plans).toEqual([])
    expect(fs.readdirSync(f.applications)).toEqual([])
    expect(stagingLeftovers(f.home)).toEqual([])
  })

  it.skipIf(process.platform === 'win32')('reports a broken download as a network problem and keeps the reason for the log', async () => {
    const f = setup({ failPackage: true })
    const error = await failure(installMacosDesktopApp(f.options))
    expect(error.message).toBe('OpenCode 下载失败，请检查网络后再次点击「安装」。')
    expect(error.detail).toBe('fetch failed')
    expect(isMacosDesktopInstallFailure(error.message)).toBe(true)
    expect(fs.readdirSync(f.applications)).toEqual([])
    expect(stagingLeftovers(f.home)).toEqual([])
  })

  it.skipIf(process.platform === 'win32')('deletes a package whose signature or Gatekeeper verdict is not the official one', async () => {
    for (const rejectExecutable of ['/usr/bin/codesign', '/usr/sbin/spctl']) {
      const f = setup({}, { rejectExecutable })
      const error = await failure(installMacosDesktopApp(f.options))
      expect(error.message).toBe(macosDesktopNotOfficialMessage)
      expect(fs.readdirSync(f.applications)).toEqual([])
      expect(stagingLeftovers(f.home)).toEqual([])
    }
  })

  it.skipIf(process.platform === 'win32')('reports an archive that will not unpack as a failed install, not as a fake package', async () => {
    const f = setup({}, { rejectExecutable: '/usr/bin/tar', rejectStderr: 'tar: Error opening archive: Unrecognized archive format' })
    const error = await failure(installMacosDesktopApp(f.options))
    expect(error.message).toBe('OpenCode 安装失败，请再次点击「安装」。')
    expect(error.detail).toContain('/usr/bin/tar')
    expect(f.plans.some((plan) => plan.executable === '/usr/bin/codesign')).toBe(false)
    expect(fs.readdirSync(f.applications)).toEqual([])
    expect(stagingLeftovers(f.home)).toEqual([])
  })

  it.skipIf(process.platform === 'win32')('says the disk is full instead of blaming the network or the package', async () => {
    const unpacking = setup({}, { rejectExecutable: '/usr/bin/tar', rejectStderr: 'tar: OpenCode.app/Contents/Frameworks/a: Write failed: No space left on device' })
    const unpacked = await failure(installMacosDesktopApp(unpacking.options))
    expect(unpacked.message).toBe('OpenCode 安装失败：安装目录所在磁盘空间不足，请先清理磁盘后重试')
    expect(isMacosDesktopInstallFailure(unpacked.message)).toBe(false)
    expect(stagingLeftovers(unpacking.home)).toEqual([])

    // Running out of room halfway through the download used to read as a network problem.
    const downloading = setup()
    const open = fs.promises.open
    vi.spyOn(fs.promises, 'open').mockImplementation(async (file, flags, mode) => {
      const handle = await open(file, flags, mode)
      if (String(file).endsWith('package.tar.gz')) {
        vi.spyOn(handle, 'write').mockRejectedValue(Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' }))
      }
      return handle
    })
    const downloaded = await failure(installMacosDesktopApp(downloading.options))
    expect(downloaded.message).toBe(macosDesktopDiskFullMessage('OpenCode'))
    expect(downloaded.detail).toContain('ENOSPC')
    expect(fs.readdirSync(downloading.applications)).toEqual([])
    expect(stagingLeftovers(downloading.home)).toEqual([])
  })

  it.skipIf(process.platform === 'win32')('copies across volumes under a hidden name and only then renames it into place', async () => {
    const f = setup()
    onAnotherVolume()
    const installed = await installMacosDesktopApp(f.options)
    expect(installed.path).toBe(path.posix.join(f.applications, 'OpenCode.app'))
    expect(fs.readFileSync(path.join(f.applications, 'OpenCode.app', 'Contents', 'MacOS', 'OpenCode'), 'utf8')).toBe('binary')
    const ditto = f.plans.find((plan) => plan.executable === '/usr/bin/ditto')
    expect(ditto?.argv[0]).toMatch(/\/extract\/OpenCode\.app$/)
    expect(path.posix.dirname(ditto?.argv[1] ?? '')).toBe(f.applications)
    expect(path.posix.basename(ditto?.argv[1] ?? '')).toMatch(/^\.OpenCode\.app\.xingmang-[0-9a-f]{12}$/)
    expect(fs.readdirSync(f.applications)).toEqual(['OpenCode.app'])
    expect(stagingLeftovers(f.home)).toEqual([])
  })

  it.skipIf(process.platform === 'win32')('removes a half-made copy when copying across volumes fails', async () => {
    const f = setup({}, { dittoBreaksWith: 'ditto: OpenCode.app/Contents/Frameworks/a: No space left on device' })
    onAnotherVolume()
    const error = await failure(installMacosDesktopApp(f.options))
    expect(error.message).toBe(macosDesktopDiskFullMessage('OpenCode'))
    expect(fs.readdirSync(f.applications)).toEqual([])
    expect(stagingLeftovers(f.home)).toEqual([])
  })

  it.skipIf(process.platform === 'win32')('never replaces an app of the same name that appeared while the copy was being made', async () => {
    const f = setup({}, { nameAppearsDuringCopy: true })
    onAnotherVolume()
    const error = await failure(installMacosDesktopApp(f.options))
    expect(error.message).toBe(macosDesktopNameTakenMessage('OpenCode'))
    expect(fs.readdirSync(f.applications)).toEqual(['OpenCode.app'])
    expect(fs.readFileSync(path.join(f.applications, 'OpenCode.app', 'mine'), 'utf8')).toBe('customer')
  })

  it.skipIf(process.platform === 'win32')('clears the hidden copy an interrupted install left in Applications, and nothing else', async () => {
    const f = setup()
    fs.mkdirSync(path.join(f.applications, '.OpenCode.app.xingmang-0123456789ab', 'Contents'), { recursive: true })
    fs.mkdirSync(path.join(f.applications, '.OpenCode.app.xingmang-mine'))
    fs.mkdirSync(path.join(f.applications, 'Other.app'))
    await installMacosDesktopApp(f.options)
    expect(fs.readdirSync(f.applications).sort()).toEqual(['.OpenCode.app.xingmang-mine', 'OpenCode.app', 'Other.app'])
  })

  it.skipIf(process.platform === 'win32')('refuses an archive that is not exactly one bundle with the official identifier', async () => {
    const extra = setup({}, { extraTopLevelEntry: true })
    expect((await failure(installMacosDesktopApp(extra.options))).message).toBe(macosDesktopNotOfficialMessage)
    const renamed = setup({}, { bundleIdentifier: 'com.example.opencode' })
    expect((await failure(installMacosDesktopApp(renamed.options))).message).toBe(macosDesktopNotOfficialMessage)
    expect(renamed.plans.some((plan) => plan.executable === '/usr/bin/codesign')).toBe(false)
  })

  it.skipIf(process.platform === 'win32')('says plainly when this Mac is too old for the app', async () => {
    const f = setup({}, { systemVersion: '12.7.6', minimumSystemVersion: '13.0' })
    const error = await failure(installMacosDesktopApp(f.options))
    expect(error.message).toBe('OpenCode 需要 macOS 13.0 或更高版本，本机无法安装。')
    expect(isMacosDesktopSystemTooOld(error.message)).toBe(true)
    expect(isMacosDesktopInstallFailure(error.message)).toBe(false)
    expect(fs.readdirSync(f.applications)).toEqual([])
  })
})

/** OpenCode 1.18.30 already in Applications, holding a file the update must take away with the old copy. */
function installedOpenCode(applications: string): string {
  const bundle = path.posix.join(applications, 'OpenCode.app')
  fs.mkdirSync(path.join(bundle, 'Contents', 'MacOS'), { recursive: true })
  fs.writeFileSync(path.join(bundle, 'Contents', 'MacOS', 'OpenCode'), 'old binary')
  return bundle
}

function updateSetup(processes: FakeProcessOptions = {}, beforeReplace: () => Promise<void> = async () => undefined) {
  // What plutil reads from the installed copy; a test changes it on the same object to have the app update itself.
  if (!('existingVersion' in processes)) processes.existingVersion = '1.18.30'
  const f = setup({}, processes)
  const installedPath = installedOpenCode(f.applications)
  const prepare = vi.fn(beforeReplace)
  f.options.replace = { installedPath, installedVersion: '1.18.30', beforeReplace: prepare }
  return { ...f, installedPath, prepare }
}

function installedBinary(bundle: string): string {
  return fs.readFileSync(path.join(bundle, 'Contents', 'MacOS', 'OpenCode'), 'utf8')
}

/** fs.promises.rename, except `refuse` gets to throw for the renames it picks. */
function renameRefusing(refuse: (from: string, to: string) => NodeJS.ErrnoException | null): void {
  const rename = fs.promises.rename
  vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
    const error = refuse(String(from), String(to))
    if (error) throw error
    return rename(from, to)
  })
}

function errno(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: operation not permitted, rename`), { code })
}

describe('macOS desktop app updates in place', () => {
  it('compares the three-part desktop versions and gives up on anything else', () => {
    expect(compareMacosDesktopVersions('3.6556.2', '3.6500.10')).toBe(1)
    expect(compareMacosDesktopVersions('26.930.31730', '26.1003.2')).toBe(-1)
    expect(compareMacosDesktopVersions('1.18.34', '1.18.34')).toBe(0)
    expect(compareMacosDesktopVersions('1.18', '1.18.0')).toBe(0)
    expect(compareMacosDesktopVersions('1.18.34-beta', '1.18.30')).toBeNull()
    expect(compareMacosDesktopVersions('', '1.0')).toBeNull()
  })

  it.skipIf(process.platform === 'win32')('checks the copy in Applications is official, then swaps in the newer one only after the caller has closed the app', async () => {
    const f = updateSetup()
    const order: string[] = []
    f.prepare.mockImplementation(async () => {
      // The new copy already sits next to the old one, which is still untouched.
      order.push('prepare')
      expect(installedBinary(f.installedPath)).toBe('old binary')
      expect(fs.readdirSync(f.applications).some((entry) => /^\.OpenCode\.app\.xingmang-[0-9a-f]{12}$/.test(entry))).toBe(true)
    })

    const updated = await installMacosDesktopApp(f.options)

    expect(updated).toEqual({ version: '1.18.34', path: f.installedPath })
    expect(order).toEqual(['prepare'])
    expect(installedBinary(f.installedPath)).toBe('binary')
    expect(fs.readdirSync(f.applications)).toEqual(['OpenCode.app'])
    expect(stagingLeftovers(f.home)).toEqual([])
    // The copy in Applications is held to the official team and identifier before anything is downloaded.
    const [installedCheck] = f.plans
    expect(installedCheck.executable).toBe('/usr/bin/codesign')
    expect(installedCheck.argv.at(-1)).toBe(f.installedPath)
    expect(installedCheck.argv).toContain('--deep')
    expect(installedCheck.argv.find((argument) => argument.startsWith('-R='))).toContain('certificate leaf[subject.OU] = "5NZ4Q7NXJ4"')
    expect(f.progress.at(-1)).toBe('正在放入「应用程序」')
  })

  it.skipIf(process.platform === 'win32')('leaves the installed copy alone when the download is not newer', async () => {
    const f = updateSetup()
    f.options.replace = { installedPath: f.installedPath, installedVersion: '1.18.34', beforeReplace: f.prepare }
    await expect(installMacosDesktopApp(f.options)).resolves.toEqual({ version: '1.18.34', path: f.installedPath, unchanged: true })
    expect(f.prepare).not.toHaveBeenCalled()
    expect(installedBinary(f.installedPath)).toBe('old binary')
    expect(fs.readdirSync(f.applications)).toEqual(['OpenCode.app'])
  })

  it.skipIf(process.platform === 'win32')('never replaces a copy that is not the official app, nor one outside Applications', async () => {
    const unofficial = updateSetup({ rejectExecutable: '/usr/bin/codesign' })
    const refused = await failure(installMacosDesktopApp(unofficial.options))
    expect(refused.message).toBe(macosDesktopUpdateFailedMessage)
    expect(refused.detail).toContain('不是 5NZ4Q7NXJ4 团队签名的官方原版')
    expect(unofficial.requested).toEqual([])
    expect(installedBinary(unofficial.installedPath)).toBe('old binary')

    const elsewhere = updateSetup()
    const downloads = path.posix.join(elsewhere.home, 'Downloads', 'OpenCode.app')
    elsewhere.options.replace = { installedPath: downloads, installedVersion: '1.18.30', beforeReplace: elsewhere.prepare }
    const outside = await failure(installMacosDesktopApp(elsewhere.options))
    expect(outside.message).toBe(macosDesktopUpdateFailedMessage)
    expect(elsewhere.requested).toEqual([])
    expect(elsewhere.plans).toEqual([])
  })

  it.skipIf(process.platform === 'win32')('says the old version is still there when anything before the swap fails', async () => {
    const network = updateSetup()
    network.options.fetch = (async () => { throw new TypeError('fetch failed') }) as typeof globalThis.fetch
    const offline = await failure(installMacosDesktopApp(network.options))
    expect(offline.message).toBe(macosDesktopUpdateFailedMessage)
    expect(isMacosDesktopUpdateFailure(offline.message)).toBe(true)
    // Install failures point at the install guide; an update failure does not.
    expect(isMacosDesktopInstallFailure(offline.message)).toBe(false)
    expect(installedBinary(network.installedPath)).toBe('old binary')

    const stillOpen = updateSetup({}, async () => { throw new Error('OpenCode 请它退出以后还开着（1 个进程），这次不换') })
    const refused = await failure(installMacosDesktopApp(stillOpen.options))
    expect(refused.message).toBe(macosDesktopUpdateFailedMessage)
    expect(refused.detail).toContain('请它退出以后还开着')
    expect(installedBinary(stillOpen.installedPath)).toBe('old binary')
    expect(fs.readdirSync(stillOpen.applications)).toEqual(['OpenCode.app'])
    expect(stagingLeftovers(stillOpen.home)).toEqual([])
  })

  it.skipIf(process.platform === 'win32')('says the Mac blocked it when App Management refuses to move the old copy, which stays put', async () => {
    const f = updateSetup()
    renameRefusing((from) => from === f.installedPath ? errno('EPERM') : null)
    const blocked = await failure(installMacosDesktopApp(f.options))
    expect(blocked.message).toBe(macosDesktopAppManagementBlockedMessage)
    expect(isMacosDesktopAppManagementBlocked(blocked.message)).toBe(true)
    expect(blocked.detail).toContain('App 管理')
    expect(installedBinary(f.installedPath)).toBe('old binary')
    expect(fs.readdirSync(f.applications)).toEqual(['OpenCode.app'])
  })

  it.skipIf(process.platform === 'win32')('puts the old copy back when the new one cannot be moved in', async () => {
    const f = updateSetup()
    renameRefusing((from, to) => to === f.installedPath && path.posix.basename(from).startsWith('.OpenCode.app.xingmang-') && !from.includes('-old-') ? errno('EIO') : null)
    const error = await failure(installMacosDesktopApp(f.options))
    expect(error.message).toBe(macosDesktopUpdateFailedMessage)
    expect(installedBinary(f.installedPath)).toBe('old binary')
    expect(fs.readdirSync(f.applications)).toEqual(['OpenCode.app'])
  })

  it.skipIf(process.platform === 'win32')('when even the old copy cannot go back, says the install failed and restores it on the next try', async () => {
    const f = updateSetup()
    renameRefusing((from, to) => to === f.installedPath ? errno('EIO') : null)
    const error = await failure(installMacosDesktopApp(f.options))
    // The old copy is not where it was, so "the old version is still there" would be untrue.
    expect(error.message).toBe('OpenCode 安装失败，请再次点击「安装」。')
    const parked = fs.readdirSync(f.applications)
    expect(parked).toHaveLength(1)
    expect(parked[0]).toMatch(/^\.OpenCode\.app\.xingmang-old-[0-9a-f]{12}$/)
    vi.restoreAllMocks()

    // The next install finds it before downloading anything and puts it back.
    const again = setup({}, { existingVersion: '1.18.30' })
    again.options.systemApplicationsDirectory = f.applications
    await expect(installMacosDesktopApp(again.options)).resolves.toEqual({ version: '1.18.30', path: f.installedPath })
    expect(again.requested).toEqual([])
    expect(installedBinary(f.installedPath)).toBe('old binary')
    expect(fs.readdirSync(f.applications)).toEqual(['OpenCode.app'])
  })

  it.skipIf(process.platform === 'win32')('keeps the old copy when a cancel is accepted while the app is being closed (F03)', async () => {
    const controller = new AbortController()
    // Closing the app does not follow the cancel; the customer's click lands while it quits.
    const f = updateSetup({}, async () => { controller.abort() })
    const sealed = vi.fn()
    f.options.signal = controller.signal
    f.options.replace = { ...f.options.replace!, onReplaceStarting: sealed }

    const error = await installMacosDesktopApp(f.options).then(() => null, (reason: unknown) => reason)

    expect((error as Error).name).toBe('AbortError')
    expect(f.prepare).toHaveBeenCalledTimes(1)
    expect(sealed).not.toHaveBeenCalled()
    expect(installedBinary(f.installedPath)).toBe('old binary')
    expect(fs.readdirSync(f.applications)).toEqual(['OpenCode.app'])
    expect(stagingLeftovers(f.home)).toEqual([])
  })

  it.skipIf(process.platform === 'win32')('does not close the app for a cancel accepted while the new copy was being moved next to it (F03)', async () => {
    const controller = new AbortController()
    const f = updateSetup()
    f.options.signal = controller.signal
    renameRefusing((_from, to) => {
      if (/^\.OpenCode\.app\.xingmang-[0-9a-f]{12}$/.test(path.posix.basename(to))) controller.abort()
      return null
    })

    const error = await installMacosDesktopApp(f.options).then(() => null, (reason: unknown) => reason)

    expect((error as Error).name).toBe('AbortError')
    expect(f.prepare).not.toHaveBeenCalled()
    expect(installedBinary(f.installedPath)).toBe('old binary')
    expect(fs.readdirSync(f.applications)).toEqual(['OpenCode.app'])
  })

  it.skipIf(process.platform === 'win32')('tells the caller to stop taking cancels after the app is closed and before the old copy moves (F03)', async () => {
    const order: string[] = []
    const f = updateSetup({}, async () => { order.push('prepare') })
    f.options.replace = {
      ...f.options.replace!,
      onReplaceStarting: () => {
        order.push('sealed')
        expect(installedBinary(f.installedPath)).toBe('old binary')
      },
    }

    await expect(installMacosDesktopApp(f.options)).resolves.toEqual({ version: '1.18.34', path: f.installedPath })

    expect(order).toEqual(['prepare', 'sealed'])
    expect(installedBinary(f.installedPath)).toBe('binary')
  })

  it.skipIf(process.platform === 'win32')('leaves alone, without closing it, a copy that updated itself past the download meanwhile (F04)', async () => {
    // Detection read 1.18.30 when the update started; by the time the download is in, the app reports 1.18.40.
    const f = updateSetup({ existingVersion: '1.18.40' })

    await expect(installMacosDesktopApp(f.options)).resolves.toEqual({ version: '1.18.40', path: f.installedPath, unchanged: true })

    expect(f.prepare).not.toHaveBeenCalled()
    expect(installedBinary(f.installedPath)).toBe('old binary')
    expect(fs.readdirSync(f.applications)).toEqual(['OpenCode.app'])
    expect(stagingLeftovers(f.home)).toEqual([])
  })

  it.skipIf(process.platform === 'win32')('reads the version again after closing the app, whose own updater may swap it on quit (F04)', async () => {
    const processes: FakeProcessOptions = { existingVersion: '1.18.30' }
    const f = updateSetup(processes, async () => { processes.existingVersion = '1.18.34' })
    const sealed = vi.fn()
    f.options.replace = { ...f.options.replace!, onReplaceStarting: sealed }

    await expect(installMacosDesktopApp(f.options)).resolves.toEqual({ version: '1.18.34', path: f.installedPath, unchanged: true })

    expect(f.prepare).toHaveBeenCalledTimes(1)
    expect(sealed).not.toHaveBeenCalled()
    expect(installedBinary(f.installedPath)).toBe('old binary')
    expect(fs.readdirSync(f.applications)).toEqual(['OpenCode.app'])
  })

  it.skipIf(process.platform === 'win32')('does not replace a copy whose version can no longer be read (F04)', async () => {
    const f = updateSetup({ existingVersion: undefined })

    const error = await failure(installMacosDesktopApp(f.options))

    expect(error.message).toBe(macosDesktopUpdateFailedMessage)
    expect(error.detail).toContain('读不出')
    expect(f.prepare).not.toHaveBeenCalled()
    expect(installedBinary(f.installedPath)).toBe('old binary')
    expect(fs.readdirSync(f.applications)).toEqual(['OpenCode.app'])
  })

  it.skipIf(process.platform === 'win32')('clears an old copy a finished update could not delete, and nothing else', async () => {
    const f = updateSetup()
    fs.mkdirSync(path.join(f.applications, '.OpenCode.app.xingmang-old-0123456789ab', 'Contents'), { recursive: true })
    fs.mkdirSync(path.join(f.applications, '.OpenCode.app.xingmang-old-mine'))
    await installMacosDesktopApp(f.options)
    expect(fs.readdirSync(f.applications).sort()).toEqual(['.OpenCode.app.xingmang-old-mine', 'OpenCode.app'])
  })
})

const claudeVersion = '2.31226.1'
const chatgptRoot = 'https://persistent.oaistatic.com/codex-app-prod/'
const chatgptVersion = '26.930.31730'
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

function claudePackageUrl(architecture = 'arm64', version = claudeVersion): string {
  return `https://downloads.claude.ai/releases/darwin/${architecture}/${version}/Claude-8576520051724193e9f74fc538f9ce8125e9ddd2.zip`
}

function chatgptPackageUrl(architecture: string, version = chatgptVersion): string {
  return `${chatgptRoot}ChatGPT-darwin-${architecture}-${version}.zip`
}

function sha256Hex(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

// Google's feed refuses anything under 16 MiB, so this package is exactly that big.
const antigravityArchive = Buffer.alloc(16 * 1024 * 1024, 5)
const antigravityBuild = '5887025308631040'
const antigravityHub = 'https://storage.googleapis.com/antigravity-public/antigravity-hub/'

function antigravityPackageUrl(architecture: string, version = '2.34.0', build = antigravityBuild): string {
  return `${antigravityHub}${version}-${build}/${architecture === 'arm64' ? 'darwin-arm' : 'darwin-x64'}/Antigravity.zip`
}

/** Shaped like Google's latest-<chip>-mac.yml on 2026-11-23. */
function antigravityFeed(architecture = 'arm64', overrides: { version?: string, url?: string, size?: number } = {}): string {
  const sha512 = createHash('sha512').update(antigravityArchive).digest('base64')
  return [
    `version: ${overrides.version ?? '2.34.0'}`,
    'files:',
    `  - url: ${overrides.url ?? antigravityPackageUrl(architecture)}`,
    `    sha512: ${sha512}`,
    `    size: ${overrides.size ?? antigravityArchive.byteLength}`,
    'path: Antigravity.zip',
    `sha512: ${sha512}`,
    '',
  ].join('\n')
}

/**
 * Shaped like api.anthropic.com's answer on 2026-10-10, which names a package for the chip in
 * the request path; `update` overrides fields of its one release.
 */
function claudeFeed(update: Record<string, unknown> = {}, currentRelease = claudeVersion, architecture = 'arm64'): string {
  return JSON.stringify({
    currentRelease,
    releases: [{
      version: claudeVersion,
      updateTo: {
        name: `Claude ${claudeVersion}`,
        version: claudeVersion,
        pub_date: '2026-10-09T18:47:13.771687',
        url: claudePackageUrl(architecture),
        notes: 'Production Release - No Notes',
        sha256: sha256Hex(archiveBytes),
        size: archiveBytes.byteLength,
        ...update,
      },
    }],
  })
}

interface AppcastEntry {
  build: number
  version: string
  minimum?: string
  architecture?: string
  url?: string
  length?: number
}

/** One <item> the way OpenAI's appcast writes it, delta packages included. */
function appcastItem(entry: AppcastEntry): string {
  const architecture = entry.architecture ?? 'arm64'
  return `
    <item>
      <title>${entry.version}</title>
      <sparkle:version>${entry.build}</sparkle:version>
      <sparkle:shortVersionString>${entry.version}</sparkle:shortVersionString>
      ${entry.minimum ? `<sparkle:minimumSystemVersion>${entry.minimum}</sparkle:minimumSystemVersion>` : ''}
      <sparkle:hardwareRequirements>${architecture}</sparkle:hardwareRequirements>
      <enclosure url="${entry.url ?? chatgptPackageUrl(architecture, entry.version)}" length="${entry.length ?? archiveBytes.byteLength}" type="application/octet-stream" sparkle:edSignature="c2lnbmF0dXJl" />
      <sparkle:deltas>
        <enclosure url="${chatgptRoot}ChatGPT${entry.build}-12000-${architecture}.delta" sparkle:deltaFrom="12000" length="4936750" type="application/octet-stream" sparkle:edSignature="ZGVsdGE=" />
      </sparkle:deltas>
    </item>`
}

function appcast(...items: string[]): string {
  return `<?xml version='1.0' encoding='utf-8'?>
<rss xmlns:sparkle="http://www.andymatuschak.org/xml-namespaces/sparkle" version="2.0">
  <channel>
    <title>Codex</title>${items.join('')}
  </channel>
</rss>`
}

interface VendorNetworkOptions {
  claudeFeedBody?: string
  appcastBody?: string
  antigravityFeedBody?: string
  packageBody?: Buffer
  /** Runs when the package itself is requested, before any byte of it arrives. */
  onPackageRequest?: () => void
}

function fakeVendorNetwork(options: VendorNetworkOptions = {}) {
  const requested: string[] = []
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    requested.push(url)
    expect(init?.redirect).toBe('manual')
    if (url.startsWith('https://api.anthropic.com/')) {
      const architecture = /\/darwin\/(arm64|x64)\/squirrel\//.exec(url)?.[1]
      return new Response(options.claudeFeedBody ?? claudeFeed({}, claudeVersion, architecture))
    }
    if (url === `${chatgptRoot}appcast.xml` || url === `${chatgptRoot}appcast-x64.xml`) {
      const architecture = url.endsWith('-x64.xml') ? 'x64' : 'arm64'
      return new Response(options.appcastBody ?? appcast(appcastItem({ build: 12947, version: chatgptVersion, minimum: '13.0', architecture })))
    }
    if (url.startsWith(`${antigravityDesktopFeedOrigin}/manifest/`)) {
      const architecture = /latest-(arm64|x64)-mac\.yml$/.exec(url)?.[1]
      return architecture ? new Response(options.antigravityFeedBody ?? antigravityFeed(architecture)) : new Response('not found', { status: 404 })
    }
    if (url.startsWith(antigravityHub)) {
      options.onPackageRequest?.()
      init?.signal?.throwIfAborted()
      const body = options.packageBody ?? antigravityArchive
      return new Response(body, { headers: { 'content-length': String(body.byteLength) } })
    }
    if (url.startsWith('https://downloads.claude.ai/releases/darwin/') || url.startsWith(`${chatgptRoot}ChatGPT-darwin-`)) {
      options.onPackageRequest?.()
      init?.signal?.throwIfAborted()
      const body = options.packageBody ?? archiveBytes
      return new Response(body, { headers: { 'content-length': String(body.byteLength) } })
    }
    return new Response('not found', { status: 404 })
  }) as typeof globalThis.fetch
  return { fetch, requested }
}

const vendorBundles = {
  claudeDesktop: { bundleName: 'Claude.app', bundleIdentifier: 'com.anthropic.claudefordesktop', minimumSystemVersion: '13.0' },
  codexDesktop: { bundleName: 'ChatGPT.app', bundleIdentifier: 'com.openai.codex', minimumSystemVersion: '13.0' },
  antigravityDesktop: { bundleName: 'Antigravity.app', bundleIdentifier: 'com.google.antigravity', minimumSystemVersion: '13.0' },
}

function vendorSetup(
  tool: 'claudeDesktop' | 'codexDesktop' | 'antigravityDesktop',
  network: VendorNetworkOptions = {},
  extra: Partial<InstallMacosDesktopAppOptions> = {},
  processes: FakeProcessOptions = {},
) {
  const home = temporaryDirectory('home')
  const applications = temporaryDirectory('applications')
  const fakeNet = fakeVendorNetwork(network)
  const fakeRun = fakeProcesses({ ...vendorBundles[tool], ...processes })
  const progress: string[] = []
  const options: InstallMacosDesktopAppOptions = {
    tool,
    architecture: 'arm64',
    userHome: home,
    environment: { HOME: home },
    fetch: fakeNet.fetch,
    runProcess: fakeRun.runProcess,
    systemApplicationsDirectory: applications,
    onProgress: (event) => progress.push(event.message),
    wait: async () => undefined,
    ...extra,
  }
  return { home, applications, options, progress, requested: fakeNet.requested, plans: fakeRun.plans }
}

function signingRequirement(plans: MacosDesktopAppProcess[]): string {
  const codesign = plans.find((plan) => plan.executable === '/usr/bin/codesign')
  return codesign?.argv.find((argument) => argument.startsWith('-R=')) ?? ''
}

describe('macOS installer for Claude Desktop and the Codex desktop app', () => {
  it.each(['vendor', 'bucket'])('passes the verified %s bundle path to the current Codex pre-placement check', async (source) => {
    const checked: string[] = []
    const f = source === 'bucket' ? bucketSetup('codexDesktop') : vendorSetup('codexDesktop')
    f.options.beforeNewInstall = async (stagedBundlePath) => {
      const verified = f.plans.find(plan => plan.executable === '/usr/bin/codesign')?.argv.at(-1)
      expect(verified).toBeDefined()
      expect(stagedBundlePath).toBe(fs.realpathSync(verified!))
      expect(stagedBundlePath?.split(path.sep).includes('bucket')).toBe(source === 'bucket')
      checked.push(stagedBundlePath!)
    }
    if (process.platform === 'win32') vi.spyOn(managedPaths, 'managedProductRoot').mockReturnValue(path.join(f.home, 'staging'))
    await expect(installMacosDesktopApp(f.options)).resolves.toMatchObject({ path: path.posix.join(f.applications, 'ChatGPT.app') })
    expect(checked).toHaveLength(1)
    expect(fs.existsSync(checked[0])).toBe(false)
  })

  it('holds each vendor to its own hosts, redirects included', async () => {
    const elsewhere = (async () => redirect('https://example.com/package.zip')) as typeof globalThis.fetch
    await expect(fetchMacosDesktopResource('claudeDesktop', claudePackageUrl(), {}, elsewhere)).rejects.toThrow('example.com')
    await expect(fetchMacosDesktopResource('codexDesktop', chatgptPackageUrl('arm64'), {}, elsewhere)).rejects.toThrow('example.com')
    const answers = (async () => new Response('x')) as typeof globalThis.fetch
    expect((await fetchMacosDesktopResource('claudeDesktop', 'https://api.anthropic.com/api/desktop/darwin/x64/squirrel/update?device_id=1&os_version=15.1', {}, answers)).status).toBe(200)
    for (const architecture of ['arm64', 'x64', 'universal']) {
      expect((await fetchMacosDesktopResource('claudeDesktop', claudePackageUrl(architecture), {}, answers)).status).toBe(200)
    }
    expect((await fetchMacosDesktopResource('codexDesktop', `${chatgptRoot}appcast-x64.xml`, {}, answers)).status).toBe(200)
    // The update API is one fixed path; the package hosts never carry a query.
    await expect(fetchMacosDesktopResource('claudeDesktop', 'https://api.anthropic.com/v1/messages?device_id=1', {}, answers)).rejects.toThrow('api.anthropic.com')
    await expect(fetchMacosDesktopResource('claudeDesktop', `${claudePackageUrl()}?x=1`, {}, answers)).rejects.toThrow('downloads.claude.ai')
    await expect(fetchMacosDesktopResource('claudeDesktop', claudePackageUrl('arm64e'), {}, answers)).rejects.toThrow('downloads.claude.ai')
    await expect(fetchMacosDesktopResource('claudeDesktop', 'https://downloads.claude.ai/releases/win32/x64/Claude.exe', {}, answers)).rejects.toThrow('downloads.claude.ai')
    await expect(fetchMacosDesktopResource('codexDesktop', `${chatgptPackageUrl('arm64')}?sig=1`, {}, answers)).rejects.toThrow('persistent.oaistatic.com')
    await expect(fetchMacosDesktopResource('codexDesktop', 'https://persistent.oaistatic.com/other/ChatGPT.zip', {}, answers)).rejects.toThrow('persistent.oaistatic.com')
    // Neither vendor's host counts for the other one.
    await expect(fetchMacosDesktopResource('codexDesktop', claudePackageUrl(), {}, answers)).rejects.toThrow('downloads.claude.ai')
    await expect(fetchMacosDesktopResource('claudeDesktop', chatgptPackageUrl('arm64'), {}, answers)).rejects.toThrow('persistent.oaistatic.com')
  })

  it.skipIf(process.platform === 'win32')('installs Claude Desktop from its update feed once the size and SHA-256 the feed declares both match', async () => {
    const f = vendorSetup('claudeDesktop')

    const installed = await installMacosDesktopApp(f.options)

    expect(installed).toEqual({ version: claudeVersion, path: path.posix.join(f.applications, 'Claude.app') })
    expect(fs.readFileSync(path.join(f.applications, 'Claude.app', 'Contents', 'MacOS', 'Claude'), 'utf8')).toBe('binary')
    const feedRequest = new URL(f.requested[0])
    expect(`${feedRequest.origin}${feedRequest.pathname}`).toBe('https://api.anthropic.com/api/desktop/darwin/arm64/squirrel/update')
    expect(feedRequest.searchParams.get('os_version')).toBe('15.1')
    expect(feedRequest.searchParams.get('device_id')).toMatch(uuidPattern)
    expect(f.requested.slice(1)).toEqual([claudePackageUrl('arm64')])
    // sw_vers is read once, for the feed, and the same answer serves the Info.plist check.
    expect(f.plans.map((plan) => plan.executable)).toEqual(['/usr/bin/sw_vers', '/usr/bin/tar', '/usr/bin/plutil', '/usr/bin/codesign', '/usr/sbin/spctl'])
    expect(f.plans[1].argv[0]).toBe('-xf')
    expect(f.plans[1].argv[1]).toMatch(/\/package\.zip$/)
    expect(signingRequirement(f.plans)).toContain('identifier "com.anthropic.claudefordesktop"')
    expect(signingRequirement(f.plans)).toContain('certificate leaf[subject.OU] = "Q6L2SF6YDW"')
    expect(stagingLeftovers(f.home)).toEqual([])
    expect(f.progress[0]).toBe(`正在下载 Claude Desktop ${claudeVersion}`)
  })

  it.skipIf(process.platform === 'win32')('asks the Claude feed with a fresh device id every time and installs the Intel package on an Intel Mac', async () => {
    const first = vendorSetup('claudeDesktop')
    const second = vendorSetup('claudeDesktop', {}, { architecture: 'x64' })
    await installMacosDesktopApp(first.options)
    await installMacosDesktopApp(second.options)

    const firstId = new URL(first.requested[0]).searchParams.get('device_id')
    const secondFeed = new URL(second.requested[0])
    expect(secondFeed.pathname).toBe('/api/desktop/darwin/x64/squirrel/update')
    expect(secondFeed.searchParams.get('device_id')).toMatch(uuidPattern)
    expect(secondFeed.searchParams.get('device_id')).not.toBe(firstId)
    expect(second.requested.slice(1)).toEqual([claudePackageUrl('x64')])
    expect(second.plans[0]).toMatchObject({ executable: '/usr/sbin/sysctl', argv: ['-n', 'hw.optional.arm64'] })

    // Newer Intel Macs answer 0 instead of lacking the key.
    const reportsZero = vendorSetup('claudeDesktop', {}, { architecture: 'x64' }, { hardwareArm64: '0' })
    await installMacosDesktopApp(reportsZero.options)
    expect(reportsZero.requested.slice(1)).toEqual([claudePackageUrl('x64')])
  })

  it.skipIf(process.platform === 'win32')('installs the Apple silicon Claude when the Intel build of the toolbox runs under Rosetta', async () => {
    const f = vendorSetup('claudeDesktop', {}, { architecture: 'x64' }, { hardwareArm64: '1' })

    await installMacosDesktopApp(f.options)

    expect(new URL(f.requested[0]).pathname).toBe('/api/desktop/darwin/arm64/squirrel/update')
    expect(f.requested.slice(1)).toEqual([claudePackageUrl('arm64')])
    expect(f.plans.map((plan) => plan.executable)).toEqual(['/usr/sbin/sysctl', '/usr/bin/sw_vers', '/usr/bin/tar', '/usr/bin/plutil', '/usr/bin/codesign', '/usr/sbin/spctl'])
  })

  it.skipIf(process.platform === 'win32')('still installs a universal Claude package should the feed go back to offering one', async () => {
    for (const architecture of ['arm64', 'x64']) {
      const f = vendorSetup('claudeDesktop', { claudeFeedBody: claudeFeed({ url: claudePackageUrl('universal') }) }, { architecture })
      const installed = await installMacosDesktopApp(f.options)
      expect(installed.version).toBe(claudeVersion)
      expect(f.requested.slice(1)).toEqual([claudePackageUrl('universal')])
    }
  })

  it.skipIf(process.platform === 'win32')('never asks a feed with a system version it could not read', async () => {
    const f = vendorSetup('claudeDesktop', {}, {}, { systemVersion: 'ProductVersion: 15.1' })
    const error = await failure(installMacosDesktopApp(f.options))
    expect(error.message).toBe('Claude Desktop 安装失败，请再次点击「安装」。')
    expect(error.detail).toContain('读不出这台 Mac 的系统版本')
    expect(f.requested).toEqual([])
  })

  it.skipIf(process.platform === 'win32')('deletes a Claude package that does not match the size or SHA-256 its feed declared', async () => {
    const swapped = vendorSetup('claudeDesktop', { packageBody: Buffer.alloc(archiveBytes.byteLength, 7) })
    const notOfficial = await failure(installMacosDesktopApp(swapped.options))
    expect(notOfficial.message).toBe(macosDesktopNotOfficialMessage)
    expect(notOfficial.detail).toContain('SHA-256')
    expect(swapped.plans.some((plan) => plan.executable === '/usr/bin/tar')).toBe(false)
    expect(fs.readdirSync(swapped.applications)).toEqual([])
    expect(stagingLeftovers(swapped.home)).toEqual([])

    // A short file reads as an unfinished download, and a longer one is cut off while it downloads.
    for (const packageBody of [archiveBytes.subarray(0, 1024), Buffer.concat([archiveBytes, Buffer.from('x')])]) {
      const f = vendorSetup('claudeDesktop', { packageBody })
      const error = await failure(installMacosDesktopApp(f.options))
      expect(error.message).toBe('Claude Desktop 下载失败，请检查网络后再次点击「安装」。')
      expect(f.plans.some((plan) => plan.executable === '/usr/bin/tar')).toBe(false)
      expect(fs.readdirSync(f.applications)).toEqual([])
      expect(stagingLeftovers(f.home)).toEqual([])
    }
  })

  it.skipIf(process.platform === 'win32')('refuses a Claude feed that offers anything but this chip\'s zip of its current version', async () => {
    const bodies = [
      claudeFeed({ url: claudePackageUrl().replace(/\.zip$/, '.dmg') }),
      claudeFeed({ url: claudePackageUrl().replace('downloads.claude.ai', 'downloads.example.com') }),
      claudeFeed({ url: claudePackageUrl('arm64', '2.19000.0') }),
      claudeFeed({ url: claudePackageUrl('universal', '2.19000.0') }),
      // An Apple silicon Mac is not handed the Intel package, nor some other chip's.
      claudeFeed({ url: claudePackageUrl('x64') }),
      claudeFeed({ url: claudePackageUrl('arm64e') }),
      claudeFeed({ version: '2.19000.0' }),
      claudeFeed({ sha256: undefined }),
      claudeFeed({ sha256: 'A'.repeat(64) }),
      claudeFeed({ size: undefined }),
      claudeFeed({ size: 0 }),
      claudeFeed({}, '2.19000.0'),
      JSON.stringify({ ...JSON.parse(claudeFeed()), releases: [...JSON.parse(claudeFeed()).releases, ...JSON.parse(claudeFeed()).releases] }),
    ]
    for (const claudeFeedBody of bodies) {
      const f = vendorSetup('claudeDesktop', { claudeFeedBody })
      const error = await failure(installMacosDesktopApp(f.options))
      expect(error.message).toBe('Claude Desktop 安装失败，请再次点击「安装」。')
      expect(error.detail).toContain('没有这台 Mac 能用的安装包')
      expect(f.requested).toHaveLength(1)
    }
  })

  it.skipIf(process.platform === 'win32')('installs the Codex desktop app, which Applications calls ChatGPT, from the Apple silicon appcast', async () => {
    const f = vendorSetup('codexDesktop')

    const installed = await installMacosDesktopApp(f.options)

    expect(installed).toEqual({ version: chatgptVersion, path: path.posix.join(f.applications, 'ChatGPT.app') })
    expect(f.requested).toEqual([`${chatgptRoot}appcast.xml`, chatgptPackageUrl('arm64')])
    expect(f.plans.map((plan) => plan.executable)).toEqual(['/usr/bin/sw_vers', '/usr/bin/tar', '/usr/bin/plutil', '/usr/bin/codesign', '/usr/sbin/spctl'])
    expect(f.plans[1].argv[0]).toBe('-xf')
    expect(signingRequirement(f.plans)).toContain('identifier "com.openai.codex"')
    expect(signingRequirement(f.plans)).toContain('certificate leaf[subject.OU] = "2DC432GLL2"')
    expect(f.progress[0]).toBe(`正在下载 Codex 桌面端 ${chatgptVersion}`)
    expect(stagingLeftovers(f.home)).toEqual([])
  })

  it.skipIf(process.platform === 'win32')('reads the Intel appcast and package on an Intel Mac', async () => {
    const f = vendorSetup('codexDesktop', {}, { architecture: 'x64' })
    await installMacosDesktopApp(f.options)
    expect(f.requested).toEqual([`${chatgptRoot}appcast-x64.xml`, chatgptPackageUrl('x64')])
  })

  it.skipIf(process.platform === 'win32')('picks the newest build this macOS can run, and says what to upgrade to before downloading when none fits', async () => {
    const body = appcast(
      appcastItem({ build: 12800, version: '26.900.1', minimum: '13.0' }),
      appcastItem({ build: 12947, version: chatgptVersion, minimum: '14.0' }),
      appcastItem({ build: 12913, version: '26.930.31428', minimum: '13.0' }),
    )
    const older = vendorSetup('codexDesktop', { appcastBody: body }, {}, { systemVersion: '13.6.1' })
    expect((await installMacosDesktopApp(older.options)).version).toBe('26.930.31428')
    expect(older.requested.at(-1)).toBe(chatgptPackageUrl('arm64', '26.930.31428'))

    const newest = vendorSetup('codexDesktop', { appcastBody: body }, {}, { systemVersion: '15.1' })
    expect((await installMacosDesktopApp(newest.options)).version).toBe(chatgptVersion)

    const tooOld = vendorSetup('codexDesktop', { appcastBody: body }, {}, { systemVersion: '12.7.6' })
    const error = await failure(installMacosDesktopApp(tooOld.options))
    expect(error.message).toBe('Codex 桌面端需要 macOS 14.0 或更高版本，本机无法安装。')
    expect(isMacosDesktopSystemTooOld(error.message)).toBe(true)
    expect(tooOld.requested).toEqual([`${chatgptRoot}appcast.xml`])
  })

  it.skipIf(process.platform === 'win32')('refuses an appcast whose package is not the fixed ChatGPT zip, or that cannot be read one way only', async () => {
    const item = appcastItem({ build: 12947, version: chatgptVersion, minimum: '13.0' })
    const bodies = [
      appcast(appcastItem({ build: 12947, version: chatgptVersion, url: chatgptPackageUrl('arm64').replace(/\.zip$/, '.dmg') })),
      appcast(appcastItem({ build: 12947, version: chatgptVersion, url: chatgptPackageUrl('arm64').replace('persistent.oaistatic.com', 'example.com') })),
      // The Intel package listed in the Apple silicon appcast.
      appcast(appcastItem({ build: 12947, version: chatgptVersion, architecture: 'x64' })),
      appcast(appcastItem({ build: 12947, version: chatgptVersion, length: 0 })),
      // A delta package is never taken for the full one.
      appcast(item.replace(/<enclosure url="([^"]+\.zip)"/, '<enclosure url="$1" sparkle:deltaFrom="12000"')),
      appcast(item.replace('</sparkle:version>', '</sparkle:version>\n<sparkle:version>99999</sparkle:version>')),
      `<!DOCTYPE rss [<!ENTITY version "${chatgptVersion}">]>${appcast(item)}`,
      appcast(),
    ]
    for (const appcastBody of bodies) {
      const f = vendorSetup('codexDesktop', { appcastBody })
      const error = await failure(installMacosDesktopApp(f.options))
      expect(error.message).toBe('Codex 桌面端安装失败，请再次点击「安装」。')
      expect(error.detail).toContain('没有这台 Mac 能用的安装包')
      expect(f.requested).toEqual([`${chatgptRoot}appcast.xml`])
    }
  })

  it.skipIf(process.platform === 'win32')('tells the old ChatGPT chat app apart from an unknown app of the same name, and replaces neither', async () => {
    const legacy = vendorSetup('codexDesktop', {}, {}, { existingBundleIdentifier: 'com.openai.chat' })
    fs.mkdirSync(path.join(legacy.applications, 'ChatGPT.app', 'Contents'), { recursive: true })
    const error = await failure(installMacosDesktopApp(legacy.options))
    expect(error.message).toBe(macosLegacyChatgptMessage)
    expect(isMacosDesktopInstallFailure(error.message)).toBe(true)
    expect(legacy.plans.map((plan) => plan.argv)).toEqual([
      ['-extract', 'CFBundleIdentifier', 'raw', '-o', '-', path.posix.join(legacy.applications, 'ChatGPT.app', 'Contents', 'Info.plist')],
    ])
    expect(legacy.requested).toEqual([])
    expect(fs.readdirSync(path.join(legacy.applications, 'ChatGPT.app'))).toEqual(['Contents'])

    // An identifier it does not know, or none it can read, gets the general wording.
    for (const processes of [{ existingBundleIdentifier: 'com.example.chatgpt' }, {}]) {
      const other = vendorSetup('codexDesktop', {}, {}, processes)
      fs.mkdirSync(path.join(other.applications, 'ChatGPT.app'))
      expect((await failure(installMacosDesktopApp(other.options))).message).toBe(macosDesktopNameTakenMessage('ChatGPT'))
      expect(other.requested).toEqual([])
      expect(fs.readdirSync(other.applications)).toEqual(['ChatGPT.app'])
    }
  })

  // 装之前的检测没做完时，自称就是 Codex 桌面端的那份多半是客户装好的正版，只是没来得及核对：
  // 说它不是官方原版、叫客户移到废纸篓就错了。
  it.skipIf(process.platform === 'win32')('says the detection did not finish when the caller could not check a ChatGPT that names itself the Codex app', async () => {
    const message = 'Codex 桌面端检测未完成，请重新检测后再试'
    // A copy elsewhere that the caller's detection turned down says nothing about this one.
    const detectionUnfinished = { message, rejectedPaths: ['/Users/tester/Downloads/ChatGPT.app'] }
    const f = vendorSetup('codexDesktop', {}, { detectionUnfinished }, { existingBundleIdentifier: 'com.openai.codex' })
    fs.mkdirSync(path.join(f.applications, 'ChatGPT.app', 'Contents'), { recursive: true })
    const error = await failure(installMacosDesktopApp(f.options))
    expect(error.message).toBe(message)
    expect(error.detail).toContain('com.openai.codex')
    expect(f.plans.map((plan) => plan.argv)).toEqual([
      ['-extract', 'CFBundleIdentifier', 'raw', '-o', '-', path.posix.join(f.applications, 'ChatGPT.app', 'Contents', 'Info.plist')],
    ])
    expect(f.requested).toEqual([])
    expect(fs.readdirSync(path.join(f.applications, 'ChatGPT.app'))).toEqual(['Contents'])

    // A detection that finished and still did not find it has turned that app down, so it keeps the
    // general wording; and an unfinished detection changes nothing for the old chat app or for an
    // identifier that is someone else's or cannot be read.
    const others: Array<[Partial<InstallMacosDesktopAppOptions>, FakeProcessOptions, string]> = [
      [{}, { existingBundleIdentifier: 'com.openai.codex' }, macosDesktopNameTakenMessage('ChatGPT')],
      [{ detectionUnfinished }, { existingBundleIdentifier: 'com.openai.chat' }, macosLegacyChatgptMessage],
      [{ detectionUnfinished }, { existingBundleIdentifier: 'com.example.chatgpt' }, macosDesktopNameTakenMessage('ChatGPT')],
      [{ detectionUnfinished }, {}, macosDesktopNameTakenMessage('ChatGPT')],
    ]
    for (const [extra, processes, expected] of others) {
      const other = vendorSetup('codexDesktop', {}, extra, processes)
      fs.mkdirSync(path.join(other.applications, 'ChatGPT.app'))
      expect((await failure(installMacosDesktopApp(other.options))).message).toBe(expected)
      expect(other.requested).toEqual([])
      expect(fs.readdirSync(other.applications)).toEqual(['ChatGPT.app'])
    }

    // Nor is it unfinished for the very copy the caller's detection checked and turned down.
    const turnedDown = vendorSetup('codexDesktop', {}, {}, { existingBundleIdentifier: 'com.openai.codex' })
    fs.mkdirSync(path.join(turnedDown.applications, 'ChatGPT.app'))
    const rejectedPaths = [fs.realpathSync(path.join(turnedDown.applications, 'ChatGPT.app'))]
    const turnedDownError = await failure(installMacosDesktopApp({ ...turnedDown.options, detectionUnfinished: { message, rejectedPaths } }))
    expect(turnedDownError.message).toBe(macosDesktopNameTakenMessage('ChatGPT'))
    expect(turnedDown.requested).toEqual([])
  })

  it.skipIf(process.platform === 'win32')('stops when the customer cancels and hands back the cancellation itself, leaving nothing behind', async () => {
    const whileDownloading = new AbortController()
    const downloading = vendorSetup('codexDesktop', { onPackageRequest: () => whileDownloading.abort() }, { signal: whileDownloading.signal })
    const checking = new AbortController()
    const beforeUnpacking = vendorSetup('codexDesktop', {}, {
      signal: checking.signal,
      onProgress: (event) => { if (event.phase === 'checking') checking.abort() },
    })
    for (const f of [downloading, beforeUnpacking]) {
      const error = await installMacosDesktopApp(f.options).then(() => null, (reason: unknown) => reason)
      expect(error).not.toBeInstanceOf(MacosDesktopInstallError)
      expect((error as Error).name).toBe('AbortError')
      expect(f.plans.some((plan) => plan.executable === '/usr/bin/tar')).toBe(false)
      expect(fs.readdirSync(f.applications)).toEqual([])
      expect(stagingLeftovers(f.home)).toEqual([])
    }
  })
})

// Nothing here reaches the real bucket either: its index and package come from the fake
// below, everything else goes on to the vendor fakes above.
const bucketBytes = Buffer.alloc(10 * 1024 * 1024, 9)
const bucketDigest = sha256Hex(bucketBytes)
const bucketCodexVersion = '26.1003.2'
// Two days since the sync last matched the Codex entry against OpenAI: past the 24 hours the client allows.
const staleCheckedAt = new Date(Date.now() - 48 * 60 * 60_000).toISOString()
const staleFallback = `codex-macos-arm64：存储桶清单超过 24 小时没和官方核对过（上次是 ${staleCheckedAt}），桶里的可能不是最新版`
const bucketClaudeVersion = '2.31226.1'

function bucketCodexKey(architecture: string): string {
  return `chatgpt/macos-${architecture}/sha256-${bucketDigest}/ChatGPT-darwin-${architecture}-${bucketCodexVersion}.zip`
}
const bucketClaudeKey = `xingmang/offline/claude/macos-pkg-universal/sha256-${bucketDigest}/Claude-universal.pkg`

function bucketCodexIndex(architecture: string, checkedAt = new Date().toISOString()): string {
  const key = bucketCodexKey(architecture)
  return JSON.stringify({
    schemaVersion: 1,
    product: 'chatgpt',
    platforms: {
      [`macos-${architecture}`]: {
        platform: 'macos', architecture, format: 'zip', appVersion: bucketCodexVersion, buildVersion: '2401',
        artifact: {
          key, url: `${desktopPackageBucketOrigin}/${key}`, bytes: bucketBytes.byteLength, sha256: bucketDigest,
          contentType: 'application/zip', verification: 'official-https-sha256', cosEtag: '"etag"',
        },
        // The sync refreshes it every 6 hours (#1061 item 7).
        checkedAt,
      },
    },
  })
}

function bucketClaudeIndex(): string {
  return JSON.stringify({
    schemaVersion: 1,
    product: 'claude-desktop',
    files: [{
      platformId: 'macos-pkg-universal', fileName: 'Claude-universal.pkg', version: bucketClaudeVersion, platform: 'macos',
      architecture: 'universal', kind: 'installer', format: 'pkg', key: bucketClaudeKey, url: `${desktopPackageBucketOrigin}/${bucketClaudeKey}`,
      size: bucketBytes.byteLength, sha256: bucketDigest, type: 'application/vnd.apple.installer+xml',
      verification: 'macos-installer-signature', cosEtag: '"etag"',
    }],
  })
}

interface BucketOptions {
  indexStatus?: number
  /** When the sync last matched the Codex entry against OpenAI; just now by default. */
  checkedAt?: string
  /** Every vendor request fails the way it does when OpenAI cannot be reached from China. */
  vendorOffline?: boolean
  packageBody?: Buffer
  onPackageRequest?: () => void
  /** Bundles the expanded PKG holds, relative to its root; one Claude.app by default. */
  pkgBundles?: string[]
  /** What pkgutil --check-signature prints; Anthropic's notarized installer by default. */
  pkgSignature?: string
}

/** The Codex desktop app already in Applications, as an update finds it. */
function installedChatgpt(applications: string): string {
  const bundle = path.posix.join(applications, 'ChatGPT.app')
  fs.mkdirSync(path.join(bundle, 'Contents', 'MacOS'), { recursive: true })
  fs.writeFileSync(path.join(bundle, 'Contents', 'MacOS', 'ChatGPT'), 'old binary')
  return bundle
}

function installerSignature(signer = 'Developer ID Installer: Anthropic PBC (Q6L2SF6YDW)', status = 'signed by a developer certificate issued by Apple for distribution'): string {
  return [
    'Package "package.pkg":',
    `   Status: ${status}`,
    '   Notarization: trusted by the Apple notary service',
    '   Signed with a trusted timestamp on: 2026-10-01 10:00:00 +0000',
    '   Certificate Chain:',
    `    1. ${signer}`,
    '       Expires: 2030-01-01 00:00:00 +0000',
    '       SHA256 Fingerprint:',
    '           12 34 56 78',
    '       ------------------------------------------------------------------------',
    '    2. Developer ID Certification Authority',
    '       Expires: 2031-09-17 00:00:00 +0000',
    '       ------------------------------------------------------------------------',
    '    3. Apple Root CA',
    '       Expires: 2035-02-09 21:40:36 +0000',
    '',
  ].join('\n')
}

function bucketSetup(
  tool: 'claudeDesktop' | 'codexDesktop',
  bucketOptions: BucketOptions = {},
  extra: Partial<InstallMacosDesktopAppOptions> = {},
  processes: FakeProcessOptions = {},
) {
  const f = vendorSetup(tool, {}, extra, processes)
  const vendorFetch = f.options.fetch
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    if (!url.startsWith(desktopPackageBucketOrigin)) {
      if (!bucketOptions.vendorOffline) return vendorFetch(input, init)
      f.requested.push(url)
      throw new TypeError('fetch failed')
    }
    f.requested.push(url)
    expect(init).toMatchObject({ redirect: 'manual', credentials: 'omit' })
    if (url === desktopBucketIndexUrl('codex-macos-arm64') || url === desktopBucketIndexUrl('claude-macos-universal')) {
      const body = url.includes('/chatgpt/') ? bucketCodexIndex(f.options.architecture, bucketOptions.checkedAt) : bucketClaudeIndex()
      return new Response(body, { status: bucketOptions.indexStatus ?? 200, headers: { 'content-type': 'application/json' } })
    }
    bucketOptions.onPackageRequest?.()
    init?.signal?.throwIfAborted()
    const body = bucketOptions.packageBody ?? bucketBytes
    const type = url.endsWith('.pkg') ? 'application/vnd.apple.installer+xml' : 'application/zip'
    return new Response(body, { headers: { 'content-type': type, 'content-length': String(body.byteLength) } })
  }) as typeof globalThis.fetch
  const runProcess = f.options.runProcess
  const routed: string[] = []
  const fallbacks: string[] = []
  f.options = {
    ...f.options,
    fetch,
    bucket: { onFallback: (detail) => fallbacks.push(detail) },
    withVendorDownloadRoute: async (operation) => {
      routed.push('start')
      try { return await operation() } finally { routed.push('end') }
    },
    runProcess: async (plan) => {
      if (plan.executable !== '/usr/sbin/pkgutil') return runProcess(plan)
      f.plans.push(plan)
      if (plan.argv[0] === '--check-signature') return result(plan, bucketOptions.pkgSignature ?? installerSignature())
      // pkgutil --expand-full lays each component's payload out as plain files.
      for (const bundle of bucketOptions.pkgBundles ?? ['Claude.pkg/Payload/Claude.app']) {
        fs.mkdirSync(path.join(plan.argv[2], bundle, 'Contents', 'MacOS'), { recursive: true })
        fs.writeFileSync(path.join(plan.argv[2], bundle, 'Contents', 'MacOS', 'Claude'), 'binary', { mode: 0o755 })
      }
      return result(plan)
    },
  }
  return { ...f, routed, fallbacks }
}

describe('macOS workbench download authorization', () => {
  function workbenchDownload(bucket: BucketOptions = {}) {
    const f = bucketSetup('codexDesktop', bucket, { beforeDownload: async () => undefined })
    if (process.platform === 'win32') vi.spyOn(managedPaths, 'managedProductRoot').mockReturnValue(path.join(f.home, 'staging'))
    return f
  }

  const index = desktopBucketIndexUrl('codex-macos-arm64')
  const appcast = `${chatgptRoot}appcast.xml`

  it('keeps the final on-disk check separate from download checks when fallback is allowed', async () => {
    const f = workbenchDownload({ checkedAt: staleCheckedAt, vendorOffline: true })
    const place = vi.fn(async () => undefined)
    f.options.beforeNewInstall = place
    await expect(installMacosDesktopApp(f.options)).resolves.toMatchObject({ version: bucketCodexVersion })
    expect(f.requested).toEqual([index, appcast, index, `${desktopPackageBucketOrigin}/${bucketCodexKey('arm64')}`])
    expect(place).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('ChatGPT.app'))
  })

  it('does not start the vendor route if authorization changed after a bucket failure', async () => {
    const f = workbenchDownload({ indexStatus: 503 })
    const refused = new Error('安装资格已变化')
    f.options.beforeDownload = async () => {
      if (f.fallbacks.length) throw refused
    }
    await expect(installMacosDesktopApp(f.options)).rejects.toBe(refused)
    expect(f.requested).toEqual([index])
    expect(f.routed).toEqual([])
    expect(stagingLeftovers(f.home)).toEqual([])
  })

  it('checks the current session again after starting the route, without retrying the stale bucket', async () => {
    const f = workbenchDownload({ checkedAt: staleCheckedAt })
    const refused = new Error('登录状态已变化')
    let changed = false
    f.options.beforeDownload = async () => { changed = f.routed.includes('start') }
    f.options.assertNewInstallCurrent = () => {
      if (changed) throw refused
    }
    await expect(installMacosDesktopApp(f.options)).rejects.toBe(refused)
    expect(f.requested).toEqual([index])
    expect(f.routed).toEqual(['start', 'end'])
  })

  it('checks permission on a vendor redirect before dispatching the next request', async () => {
    const f = workbenchDownload({ indexStatus: 404 })
    const refused = new Error('安装资格已变化')
    const fetch = f.options.fetch
    f.options.fetch = async (input, init) => {
      if (String(input) !== appcast) return fetch(input, init)
      f.requested.push(appcast)
      return redirect(`${chatgptRoot}new-appcast.xml`)
    }
    f.options.beforeDownload = async () => {
      if (f.requested.includes(appcast)) throw refused
    }
    await expect(installMacosDesktopApp(f.options)).rejects.toBe(refused)
    expect(f.requested).toEqual([index, appcast])
  })

  it('does not revisit the stale bucket after losing permission on the vendor route', async () => {
    const f = workbenchDownload({ checkedAt: staleCheckedAt, vendorOffline: true })
    const refused = new Error('工作台已关闭')
    f.options.beforeDownload = async () => {
      if (f.routed.includes('end')) throw refused
    }
    await expect(installMacosDesktopApp(f.options)).rejects.toBe(refused)
    expect(f.requested).toEqual([index, appcast])
    expect(f.fallbacks).toEqual([staleFallback])
  })

  it.each(['bucket', 'vendor'])('refuses the %s package request after reading its feed, without changing sources', async (source) => {
    const f = workbenchDownload(source === 'vendor' ? { checkedAt: staleCheckedAt } : {})
    const refused = new Error('下载资格已变化')
    f.options.beforeDownload = async () => {
      if (f.requested.at(-1) === (source === 'vendor' ? appcast : index)) throw refused
    }
    await expect(installMacosDesktopApp(f.options)).rejects.toBe(refused)
    expect(f.requested).toEqual(source === 'vendor' ? [index, appcast] : [index])
    expect(f.routed).toEqual(source === 'vendor' ? ['start', 'end'] : [])
    expect(f.fallbacks).toEqual(source === 'vendor' ? [staleFallback] : [])
    expect(stagingLeftovers(f.home)).toEqual([])
  })

  it('aborts the active vendor request when the workbench closes and does not switch back', async () => {
    const f = workbenchDownload({ checkedAt: staleCheckedAt })
    const closed = new Error('工作台已关闭')
    const controller = new AbortController()
    f.options.signal = controller.signal
    const fetch = f.options.fetch
    let active: AbortSignal | null | undefined
    f.options.fetch = async (input, init) => {
      if (String(input) !== appcast) return fetch(input, init)
      f.requested.push(appcast)
      active = init?.signal
      queueMicrotask(() => controller.abort(closed))
      return new Promise<Response>(() => undefined)
    }
    await expect(installMacosDesktopApp(f.options)).rejects.toBe(closed)
    expect(active?.reason).toBe(closed)
    expect(f.requested).toEqual([index, appcast])
    expect(stagingLeftovers(f.home)).toEqual([])
  })
})

describe('macOS installer for the Antigravity desktop app', () => {
  it.each([false, true])('rechecks the live session after the last destination lookup (cross-volume: %s)', async (crossVolume) => {
    if (crossVolume) onAnotherVolume()
    const refused = new Error('登录状态已变化')
    const lookups = vi.spyOn(fs.promises, 'lstat')
    let checkedAt = 0
    let attempts = 0
    const f = vendorSetup('antigravityDesktop', {}, {
      beforeNewInstall: async () => { checkedAt = lookups.mock.calls.length },
      assertNewInstallCurrent: () => {
        expect(lookups.mock.calls.length).toBeGreaterThan(checkedAt)
        expect(lookups.mock.calls.at(-1)?.[0]).toBe(path.posix.join(f.applications, 'Antigravity.app'))
        attempts++
        if (!crossVolume || attempts === 2) throw refused
      },
    })
    // Windows 测试目录是盘符路径，不能当作 Mac 的 HOME，暂存位置仍限于本用例的临时目录。
    if (process.platform === 'win32') vi.spyOn(managedPaths, 'managedProductRoot').mockReturnValue(path.join(f.home, 'staging'))
    await expect(installMacosDesktopApp(f.options)).rejects.toBe(refused)
    expect(attempts).toBe(crossVolume ? 2 : 1)
    expect(fs.readdirSync(f.applications)).toEqual([])
    expect(stagingLeftovers(f.home)).toEqual([])
  })

  it.skipIf(process.platform === 'win32').each([false, true])('forwards the final fresh-install refusal without placing an app (cross-volume: %s)', async (crossVolume) => {
    if (crossVolume) onAnotherVolume()
    const refused = new Error('安装资格已变化')
    const beforeNewInstall = vi.fn(async () => {
      if (!crossVolume || beforeNewInstall.mock.calls.length === 2) throw refused
    })
    const f = vendorSetup('antigravityDesktop', {}, { beforeNewInstall })
    await expect(installMacosDesktopApp(f.options)).rejects.toBe(refused)
    expect(beforeNewInstall).toHaveBeenCalledTimes(crossVolume ? 2 : 1)
    expect(f.plans.some((plan) => plan.executable === '/usr/sbin/spctl')).toBe(true)
    expect(fs.readdirSync(f.applications)).toEqual([])
    expect(stagingLeftovers(f.home)).toEqual([])
  })

  it('refuses to mix a workbench fresh install with an in-place update', async () => {
    const f = vendorSetup('antigravityDesktop', {}, {
      beforeNewInstall: async () => undefined,
      replace: { installedPath: '/Applications/Antigravity.app', installedVersion: '1.0', beforeReplace: async () => undefined },
    })
    await expect(installMacosDesktopApp(f.options)).rejects.toThrow('不能同时')
    expect(f.requested).toEqual([])
    expect(f.plans).toEqual([])
  })

  it('leaves an interrupted update intact instead of installing over it or restoring it implicitly', async () => {
    const f = vendorSetup('antigravityDesktop', {}, { beforeNewInstall: vi.fn() })
    const backup = '.Antigravity.app.xingmang-old-0123456789ab'
    fs.mkdirSync(path.join(f.applications, backup))
    await expect(installMacosDesktopApp(f.options)).rejects.toThrow('未完成的更新')
    expect(fs.readdirSync(f.applications)).toEqual([backup])
    expect(f.requested).toEqual([])
    expect(f.plans).toEqual([])
  })

  const feedFor = (architecture: string) => `${antigravityDesktopFeedOrigin}/manifest/latest-${architecture}-mac.yml`

  it('holds Antigravity to Google\'s feed path and package bucket, redirects included', async () => {
    const answers = (async () => new Response('x')) as typeof globalThis.fetch
    for (const architecture of ['arm64', 'x64']) {
      expect((await fetchMacosDesktopResource('antigravityDesktop', feedFor(architecture), {}, answers)).status).toBe(200)
      expect((await fetchMacosDesktopResource('antigravityDesktop', antigravityPackageUrl(architecture), {}, answers)).status).toBe(200)
    }
    for (const refused of [
      `${antigravityDesktopFeedOrigin}/manifest/latest-x64-win.yml`,
      `${antigravityDesktopFeedOrigin}/manifest/latest-mac.yml`,
      `${antigravityDesktopFeedOrigin}/releases`,
      `${feedFor('arm64')}?channel=beta`,
      `${antigravityPackageUrl('arm64')}?alt=media`,
      'https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.15-5514532022517760/darwin-arm/cli_mac_arm64.tar.gz',
      'https://storage.googleapis.com/other-bucket/Antigravity.zip',
      'http://storage.googleapis.com/antigravity-public/antigravity-hub/2.34.0-5887025308631040/darwin-arm/Antigravity.zip',
      claudePackageUrl(),
    ]) {
      await expect(fetchMacosDesktopResource('antigravityDesktop', refused, {}, answers)).rejects.toThrow('不认识的地址')
    }
    const elsewhere = (async () => redirect('https://example.com/Antigravity.zip')) as typeof globalThis.fetch
    await expect(fetchMacosDesktopResource('antigravityDesktop', antigravityPackageUrl('arm64'), {}, elsewhere)).rejects.toThrow('example.com')
    // Google's hosts count for nobody else.
    await expect(fetchMacosDesktopResource('claudeDesktop', antigravityPackageUrl('arm64'), {}, answers)).rejects.toThrow('storage.googleapis.com')
  })

  it.skipIf(process.platform === 'win32')('installs Antigravity from Google\'s Apple silicon feed and checks Google\'s Developer ID', async () => {
    const f = vendorSetup('antigravityDesktop')

    const installed = await installMacosDesktopApp(f.options)

    expect(installed).toEqual({ version: '2.34.0', path: path.posix.join(f.applications, 'Antigravity.app') })
    expect(f.requested).toEqual([feedFor('arm64'), antigravityPackageUrl('arm64')])
    // No system version is needed to pick the package; it is read once, for LSMinimumSystemVersion.
    expect(f.plans.map((plan) => plan.executable)).toEqual(['/usr/bin/tar', '/usr/bin/plutil', '/usr/bin/sw_vers', '/usr/bin/codesign', '/usr/sbin/spctl'])
    expect(f.plans[0].argv[0]).toBe('-xf')
    expect(f.plans[0].argv[1]).toMatch(/\/package\.zip$/)
    expect(signingRequirement(f.plans)).toContain('identifier "com.google.antigravity"')
    expect(signingRequirement(f.plans)).toContain('certificate leaf[subject.OU] = "EQHXZ8M8AV"')
    expect(f.progress[0]).toBe('正在下载 Antigravity 2.34.0')
    expect(stagingLeftovers(f.home)).toEqual([])
  })

  it.skipIf(process.platform === 'win32')('reads the Intel feed on an Intel Mac and the Apple silicon one under Rosetta', async () => {
    const intel = vendorSetup('antigravityDesktop', {}, { architecture: 'x64' })
    await installMacosDesktopApp(intel.options)
    expect(intel.requested).toEqual([feedFor('x64'), antigravityPackageUrl('x64')])
    expect(intel.plans[0]).toMatchObject({ executable: '/usr/sbin/sysctl', argv: ['-n', 'hw.optional.arm64'] })

    const rosetta = vendorSetup('antigravityDesktop', {}, { architecture: 'x64' }, { hardwareArm64: '1' })
    await installMacosDesktopApp(rosetta.options)
    expect(rosetta.requested).toEqual([feedFor('arm64'), antigravityPackageUrl('arm64')])
  })

  it.skipIf(process.platform === 'win32')('refuses a feed that offers anything but this chip\'s zip of the version it names', async () => {
    const bodies = [
      antigravityFeed('arm64', { url: antigravityPackageUrl('x64') }),
      antigravityFeed('arm64', { version: '2.35.0' }),
      antigravityFeed('arm64', { url: antigravityPackageUrl('arm64').replace('storage.googleapis.com', 'storage.example.com') }),
      antigravityFeed('arm64', { url: antigravityPackageUrl('arm64').replace('Antigravity.zip', 'Antigravity.dmg') }),
      antigravityFeed('arm64', { size: 1024 }),
      `${antigravityFeed('arm64')}  - url: ${antigravityPackageUrl('arm64')}\n`,
      'version: 2.34.0\n',
      '{"version":"2.34.0"}',
    ]
    for (const antigravityFeedBody of bodies) {
      const f = vendorSetup('antigravityDesktop', { antigravityFeedBody })
      const error = await failure(installMacosDesktopApp(f.options))
      expect(error.message).toBe('Antigravity 安装失败，请再次点击「安装」。')
      expect(error.detail).toContain('没有这台 Mac 能用的安装包')
      expect(f.requested).toEqual([feedFor('arm64')])
    }
  })

  it.skipIf(process.platform === 'win32')('deletes a package that is not the size the feed declared before unpacking it', async () => {
    for (const packageBody of [antigravityArchive.subarray(0, 1024), Buffer.concat([antigravityArchive, Buffer.from('x')])]) {
      const f = vendorSetup('antigravityDesktop', { packageBody })
      const error = await failure(installMacosDesktopApp(f.options))
      expect(error.message).toBe('Antigravity 下载失败，请检查网络后再次点击「安装」。')
      expect(f.plans.some((plan) => plan.executable === '/usr/bin/tar')).toBe(false)
      expect(fs.readdirSync(f.applications)).toEqual([])
      expect(stagingLeftovers(f.home)).toEqual([])
    }
  })

  it.skipIf(process.platform === 'win32')('refuses an app that is not Google\'s, whatever the feed said', async () => {
    const renamed = vendorSetup('antigravityDesktop', {}, {}, { bundleIdentifier: 'com.example.antigravity' })
    expect((await failure(installMacosDesktopApp(renamed.options))).message).toBe(macosDesktopNotOfficialMessage)
    const unsigned = vendorSetup('antigravityDesktop', {}, {}, { rejectExecutable: '/usr/bin/codesign' })
    const error = await failure(installMacosDesktopApp(unsigned.options))
    expect(error.message).toBe(macosDesktopNotOfficialMessage)
    expect(error.detail).toContain('EQHXZ8M8AV')
    for (const f of [renamed, unsigned]) {
      expect(fs.readdirSync(f.applications)).toEqual([])
      expect(stagingLeftovers(f.home)).toEqual([])
    }
  })

  it('takes the Xingmang bucket package for the chip asked for', () => {
    expect(macosDesktopBucketPackageId('antigravityDesktop', 'arm64')).toBe('antigravity-macos-arm64')
    expect(macosDesktopBucketPackageId('antigravityDesktop', 'x64')).toBe('antigravity-macos-x64')
    expect(macosDesktopAppInstallable('antigravityDesktop', 'arm64')).toBe(true)
    expect(macosDesktopAppInstallable('antigravityDesktop', 'ia32')).toBe(false)
  })

  // scripts/sync-antigravity-desktop-cos.cjs writes one index for both Mac chips. The bucket holds 2.35.0 and
  // Google's feed 2.34.0, so each test can tell which one was installed.
  const bucketAntigravityVersion = '2.35.0'
  const bucketAntigravityKey = (architecture: string) =>
    `xingmang/offline/antigravity-desktop/macos-${architecture}/sha256-${bucketDigest}/Antigravity-darwin-${architecture}.zip`
  const antigravityIndexUrl = `${desktopPackageBucketOrigin}/xingmang/offline/antigravity-desktop/macos.json`

  function antigravityBucketIndex(checkedAt: string): string {
    return JSON.stringify({
      schemaVersion: 1, product: 'antigravity-desktop', family: 'macos', generatedAt: checkedAt, checkedAt,
      version: bucketAntigravityVersion, build: antigravityBuild,
      files: ['arm64', 'x64'].map((architecture) => ({
        platformId: `macos-${architecture}`, platform: 'macos', architecture, kind: 'app-archive', format: 'zip',
        fileName: `Antigravity-darwin-${architecture}.zip`, type: 'application/zip', verification: 'macos-developer-id-notarized',
        version: bucketAntigravityVersion, key: bucketAntigravityKey(architecture),
        url: `${desktopPackageBucketOrigin}/${bucketAntigravityKey(architecture)}`, size: bucketBytes.byteLength, sha256: bucketDigest,
        sha512: 'ef'.repeat(64), sourceUrl: antigravityPackageUrl(architecture, bucketAntigravityVersion), cosEtag: '"etag"',
      })),
    })
  }

  function antigravityBucketSetup(
    bucketOptions: { checkedAt?: string, vendorOffline?: boolean, packageBody?: Buffer } = {},
    extra: Partial<InstallMacosDesktopAppOptions> = {},
    processes: FakeProcessOptions = {},
  ) {
    const f = vendorSetup('antigravityDesktop', {}, extra, processes)
    const vendorFetch = f.options.fetch
    const routed: string[] = []
    const fallbacks: string[] = []
    const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      if (!url.startsWith(desktopPackageBucketOrigin)) {
        if (!bucketOptions.vendorOffline) return vendorFetch(input, init)
        f.requested.push(url)
        throw new TypeError('fetch failed')
      }
      f.requested.push(url)
      expect(init).toMatchObject({ redirect: 'manual', credentials: 'omit' })
      if (url === antigravityIndexUrl) {
        return new Response(antigravityBucketIndex(bucketOptions.checkedAt ?? new Date().toISOString()), { headers: { 'content-type': 'application/json' } })
      }
      const body = bucketOptions.packageBody ?? bucketBytes
      return new Response(body, { headers: { 'content-type': 'application/zip', 'content-length': String(body.byteLength) } })
    }) as typeof globalThis.fetch
    f.options = {
      ...f.options,
      fetch,
      bucket: { onFallback: (detail) => fallbacks.push(detail) },
      withVendorDownloadRoute: async (operation) => {
        routed.push('start')
        try { return await operation() } finally { routed.push('end') }
      },
    }
    return { ...f, routed, fallbacks }
  }

  it.skipIf(process.platform === 'win32')('installs Antigravity from the bucket, outside the download route, after the same Google checks', async () => {
    const f = antigravityBucketSetup()

    await expect(installMacosDesktopApp(f.options)).resolves.toEqual({ version: bucketAntigravityVersion, path: path.posix.join(f.applications, 'Antigravity.app') })

    expect(f.requested).toEqual([antigravityIndexUrl, `${desktopPackageBucketOrigin}/${bucketAntigravityKey('arm64')}`])
    expect(f.routed).toEqual([])
    expect(f.fallbacks).toEqual([])
    const tar = f.plans.find((plan) => plan.executable === '/usr/bin/tar')
    expect(tar?.argv[1]).toMatch(/\/bucket\/package\.zip$/)
    expect(signingRequirement(f.plans)).toContain('identifier "com.google.antigravity"')
    expect(signingRequirement(f.plans)).toContain('certificate leaf[subject.OU] = "EQHXZ8M8AV"')
    expect(f.plans.some((plan) => plan.executable === '/usr/sbin/spctl')).toBe(true)
    // Same words as the Google route: the customer cannot tell which way it came.
    expect(f.progress[0]).toBe(`正在下载 Antigravity ${bucketAntigravityVersion}`)
    expect(stagingLeftovers(f.home)).toEqual([])
  })

  it.skipIf(process.platform === 'win32')('picks the bucket package by the Mac\'s own chip, so Rosetta still gets the Apple silicon one', async () => {
    const intel = antigravityBucketSetup({}, { architecture: 'x64' })
    await installMacosDesktopApp(intel.options)
    expect(intel.requested).toEqual([antigravityIndexUrl, `${desktopPackageBucketOrigin}/${bucketAntigravityKey('x64')}`])

    const rosetta = antigravityBucketSetup({}, { architecture: 'x64' }, { hardwareArm64: '1' })
    await installMacosDesktopApp(rosetta.options)
    expect(rosetta.requested).toEqual([antigravityIndexUrl, `${desktopPackageBucketOrigin}/${bucketAntigravityKey('arm64')}`])
  })

  it.skipIf(process.platform === 'win32')('asks Google inside the download route when the bucket bytes do not match the index', async () => {
    const f = antigravityBucketSetup({ packageBody: Buffer.alloc(bucketBytes.byteLength, 1) })
    await expect(installMacosDesktopApp(f.options)).resolves.toMatchObject({ version: '2.34.0' })
    expect(f.routed).toEqual(['start', 'end'])
    expect(f.fallbacks).toEqual(['antigravity-macos-arm64：存储桶的安装包 SHA-256 和清单不一致'])
    expect(f.requested.slice(2)).toEqual([feedFor('arm64'), antigravityPackageUrl('arm64')])
    expect(f.plans.filter((plan) => plan.executable === '/usr/bin/tar')).toHaveLength(1)
    expect(stagingLeftovers(f.home)).toEqual([])
  })

  it.skipIf(process.platform === 'win32')('prefers Google over an index the sync has not refreshed for a day, and falls back to that index when Google is out of reach', async () => {
    const checkedAt = new Date(Date.now() - 48 * 60 * 60_000).toISOString()
    const reachable = antigravityBucketSetup({ checkedAt })
    await expect(installMacosDesktopApp(reachable.options)).resolves.toMatchObject({ version: '2.34.0' })
    expect(reachable.requested).toEqual([antigravityIndexUrl, feedFor('arm64'), antigravityPackageUrl('arm64')])
    expect(reachable.fallbacks).toEqual([`antigravity-macos-arm64：存储桶清单超过 24 小时没和官方核对过（上次是 ${checkedAt}），桶里的可能不是最新版`])

    const offline = antigravityBucketSetup({ checkedAt, vendorOffline: true })
    await expect(installMacosDesktopApp(offline.options)).resolves.toMatchObject({ version: bucketAntigravityVersion })
    expect(offline.requested).toEqual([
      antigravityIndexUrl,
      feedFor('arm64'),
      antigravityIndexUrl,
      `${desktopPackageBucketOrigin}/${bucketAntigravityKey('arm64')}`,
    ])
    expect(fs.readdirSync(offline.applications)).toEqual(['Antigravity.app'])
    expect(stagingLeftovers(offline.home)).toEqual([])
  })
})

describe('macOS installer from the Xingmang bucket', () => {
  it.skipIf(process.platform === 'win32')('installs the Codex desktop app from the bucket, outside the download route, after the same checks', async () => {
    const f = bucketSetup('codexDesktop')
    await expect(installMacosDesktopApp(f.options)).resolves.toEqual({ version: bucketCodexVersion, path: path.posix.join(f.applications, 'ChatGPT.app') })
    expect(f.requested).toEqual([desktopBucketIndexUrl('codex-macos-arm64'), `${desktopPackageBucketOrigin}/${bucketCodexKey('arm64')}`])
    expect(f.routed).toEqual([])
    expect(f.fallbacks).toEqual([])
    expect(f.plans.map((plan) => plan.executable)).toEqual(['/usr/bin/sw_vers', '/usr/bin/tar', '/usr/bin/plutil', '/usr/bin/codesign', '/usr/sbin/spctl'])
    expect(f.plans[1].argv[1]).toMatch(/\/bucket\/package\.zip$/)
    expect(signingRequirement(f.plans)).toContain('certificate leaf[subject.OU] = "2DC432GLL2"')
    expect(f.progress[0]).toBe(`正在下载 Codex 桌面端 ${bucketCodexVersion}`)
    expect(f.progress).toContain('正在校验下载的安装包是否为完整的官方版本')
    expect(stagingLeftovers(f.home)).toEqual([])
  })

  it.skipIf(process.platform === 'win32')('takes the Intel package on an Intel Mac', async () => {
    const f = bucketSetup('codexDesktop', {}, { architecture: 'x64' })
    await installMacosDesktopApp(f.options)
    expect(f.requested).toEqual([desktopBucketIndexUrl('codex-macos-x64'), `${desktopPackageBucketOrigin}/${bucketCodexKey('x64')}`])
  })

  it.skipIf(process.platform === 'win32')('expands the Claude PKG without installing it and checks the one app inside like the vendor zip', async () => {
    const f = bucketSetup('claudeDesktop')
    await expect(installMacosDesktopApp(f.options)).resolves.toEqual({ version: bucketClaudeVersion, path: path.posix.join(f.applications, 'Claude.app') })
    expect(f.requested).toEqual([desktopBucketIndexUrl('claude-macos-universal'), `${desktopPackageBucketOrigin}/${bucketClaudeKey}`])
    expect(f.routed).toEqual([])
    expect(f.plans.map((plan) => plan.executable)).toEqual(['/usr/bin/sw_vers', '/usr/sbin/pkgutil', '/usr/sbin/pkgutil', '/usr/bin/plutil', '/usr/bin/codesign', '/usr/sbin/spctl'])
    // The installer signature is checked before pkgutil parses the payload.
    expect(f.plans[1].argv).toEqual(['--check-signature', expect.stringMatching(/\/bucket\/package\.pkg$/)])
    expect(f.plans[2].argv[0]).toBe('--expand-full')
    expect(f.plans[2].argv[1]).toBe(f.plans[1].argv[1])
    expect(f.plans.some((plan) => plan.executable === '/usr/sbin/installer')).toBe(false)
    expect(signingRequirement(f.plans)).toContain('identifier "com.anthropic.claudefordesktop"')
    expect(fs.readFileSync(path.join(f.applications, 'Claude.app', 'Contents', 'MacOS', 'Claude'), 'utf8')).toBe('binary')
    expect(stagingLeftovers(f.home)).toEqual([])
  })

  it.skipIf(process.platform === 'win32')('asks the vendor inside the download route when the bucket index cannot be read', async () => {
    const f = bucketSetup('codexDesktop', { indexStatus: 404 })
    await expect(installMacosDesktopApp(f.options)).resolves.toMatchObject({ version: chatgptVersion })
    expect(f.routed).toEqual(['start', 'end'])
    expect(f.requested).toEqual([desktopBucketIndexUrl('codex-macos-arm64'), `${chatgptRoot}appcast.xml`, chatgptPackageUrl('arm64')])
    expect(f.fallbacks).toEqual(['codex-macos-arm64：存储桶清单返回 HTTP 404'])
    expect(f.progress.some((message) => /存储桶|404/.test(message))).toBe(false)
  })

  it.skipIf(process.platform === 'win32')('asks the vendor when the bucket bytes do not match the index', async () => {
    const f = bucketSetup('codexDesktop', { packageBody: Buffer.alloc(bucketBytes.byteLength, 1) })
    await expect(installMacosDesktopApp(f.options)).resolves.toMatchObject({ version: chatgptVersion })
    expect(f.fallbacks).toEqual(['codex-macos-arm64：存储桶的安装包 SHA-256 和清单不一致'])
    // Only the vendor archive was unpacked.
    expect(f.plans.filter((plan) => plan.executable === '/usr/bin/tar')).toHaveLength(1)
  })

  it.skipIf(process.platform === 'win32')('asks the vendor when the bucket app fails the signature check, and installs that one', async () => {
    const f = bucketSetup('codexDesktop')
    const runProcess = f.options.runProcess
    let codesignCalls = 0
    f.options.runProcess = async (plan) => {
      if (plan.executable === '/usr/bin/codesign' && codesignCalls++ === 0) {
        f.plans.push(plan)
        throw rejection(plan)
      }
      return runProcess(plan)
    }
    await expect(installMacosDesktopApp(f.options)).resolves.toMatchObject({ version: chatgptVersion })
    expect(f.fallbacks).toEqual(['codex-macos-arm64：签名不是 2DC432GLL2 团队的 Developer ID'])
    expect(f.plans.filter((plan) => plan.executable === '/usr/bin/codesign')).toHaveLength(2)
    expect(fs.readdirSync(f.applications)).toEqual(['ChatGPT.app'])
    expect(stagingLeftovers(f.home)).toEqual([])
  })

  it.skipIf(process.platform === 'win32')('accepts the installer signature when macOS itself trusts the certificate', async () => {
    const f = bucketSetup('claudeDesktop', { pkgSignature: installerSignature(undefined, 'signed by a certificate trusted by macOS') })
    await expect(installMacosDesktopApp(f.options)).resolves.toMatchObject({ version: bucketClaudeVersion })
    expect(f.fallbacks).toEqual([])
  })

  it.skipIf(process.platform === 'win32')('asks the vendor without expanding a PKG that Anthropic did not sign', async () => {
    const signatures = [
      installerSignature('Developer ID Installer: Someone Else (ABCDE12345)'),
      installerSignature(undefined, 'signed by untrusted certificate'),
      installerSignature().replace('    3. Apple Root CA\n', ''),
      'Package "package.pkg":\n   Status: no signature\n',
    ]
    for (const pkgSignature of signatures) {
      const f = bucketSetup('claudeDesktop', { pkgSignature })
      await expect(installMacosDesktopApp(f.options)).resolves.toMatchObject({ path: path.posix.join(f.applications, 'Claude.app') })
      expect(f.fallbacks).toEqual(['claude-macos-universal：PKG 不是官方签名的安装包'])
      expect(f.plans.some((plan) => plan.argv[0] === '--expand-full')).toBe(false)
      expect(f.routed).toEqual(['start', 'end'])
      expect(stagingLeftovers(f.home)).toEqual([])
    }
  })

  it.skipIf(process.platform === 'win32')('asks the vendor when pkgutil cannot check the PKG signature at all', async () => {
    const f = bucketSetup('claudeDesktop')
    const runProcess = f.options.runProcess
    f.options.runProcess = async (plan) => {
      if (plan.executable === '/usr/sbin/pkgutil' && plan.argv[0] === '--check-signature') {
        f.plans.push(plan)
        throw rejection(plan)
      }
      return runProcess(plan)
    }
    await expect(installMacosDesktopApp(f.options)).resolves.toMatchObject({ path: path.posix.join(f.applications, 'Claude.app') })
    expect(f.fallbacks).toHaveLength(1)
    expect(f.plans.some((plan) => plan.argv[0] === '--expand-full')).toBe(false)
  })

  it.skipIf(process.platform === 'win32')('refuses a PKG that holds more than one app of that name', async () => {
    const f = bucketSetup('claudeDesktop', { pkgBundles: ['Claude.pkg/Payload/Claude.app', 'Extra.pkg/Payload/Claude.app'] })
    await installMacosDesktopApp(f.options).catch(() => undefined)
    expect(f.fallbacks).toEqual(['claude-macos-universal：PKG 里应当正好有一个 Claude.app，实际有 2 个'])
    expect(f.plans.some((plan) => plan.executable === '/usr/bin/codesign' && plan.argv.at(-1)?.includes('/bucket/'))).toBe(false)
  })

  it.skipIf(process.platform === 'win32')('stops on a cancel during the bucket download without asking the vendor', async () => {
    const controller = new AbortController()
    const f = bucketSetup('codexDesktop', { onPackageRequest: () => controller.abort() }, { signal: controller.signal })
    const error = await installMacosDesktopApp(f.options).then(() => null, (reason: unknown) => reason)
    expect(error).not.toBeInstanceOf(MacosDesktopInstallError)
    expect((error as Error).name).toBe('AbortError')
    expect(f.requested).toEqual([desktopBucketIndexUrl('codex-macos-arm64'), `${desktopPackageBucketOrigin}/${bucketCodexKey('arm64')}`])
    expect(f.fallbacks).toEqual([])
    expect(stagingLeftovers(f.home)).toEqual([])
  })

  it.skipIf(process.platform === 'win32')('says the disk is full instead of downloading everything again from the vendor', async () => {
    const f = bucketSetup('codexDesktop', {}, {}, { rejectExecutable: '/usr/bin/tar', rejectStderr: 'tar: Write failed: No space left on device' })
    expect((await failure(installMacosDesktopApp(f.options))).message).toBe(macosDesktopDiskFullMessage('Codex 桌面端'))
    expect(f.routed).toEqual([])
    expect(f.fallbacks).toEqual([])
  })

  it.skipIf(process.platform === 'win32')('asks the vendor first when the Codex bucket index is stale, and installs the vendor package', async () => {
    const f = bucketSetup('codexDesktop', { checkedAt: staleCheckedAt })
    await expect(installMacosDesktopApp(f.options)).resolves.toMatchObject({ version: chatgptVersion })
    expect(f.requested).toEqual([desktopBucketIndexUrl('codex-macos-arm64'), `${chatgptRoot}appcast.xml`, chatgptPackageUrl('arm64')])
    expect(f.routed).toEqual(['start', 'end'])
    expect(f.fallbacks).toEqual([staleFallback])
  })

  it.skipIf(process.platform === 'win32')('comes back to a stale bucket, outside the download route, when the vendor cannot be reached', async () => {
    const f = bucketSetup('codexDesktop', { checkedAt: staleCheckedAt, vendorOffline: true })
    await expect(installMacosDesktopApp(f.options)).resolves.toEqual({ version: bucketCodexVersion, path: path.posix.join(f.applications, 'ChatGPT.app') })
    expect(f.requested).toEqual([
      desktopBucketIndexUrl('codex-macos-arm64'),
      `${chatgptRoot}appcast.xml`,
      desktopBucketIndexUrl('codex-macos-arm64'),
      `${desktopPackageBucketOrigin}/${bucketCodexKey('arm64')}`,
    ])
    // Only the vendor attempt ran inside the route.
    expect(f.routed).toEqual(['start', 'end'])
    expect(f.fallbacks).toEqual([staleFallback])
    // The same checks as a fresh bucket package, and the customer sees the same words as on the vendor route.
    expect(signingRequirement(f.plans)).toContain('certificate leaf[subject.OU] = "2DC432GLL2"')
    expect(f.plans.some((plan) => plan.executable === '/usr/sbin/spctl')).toBe(true)
    expect(f.progress).toContain(`正在下载 Codex 桌面端 ${bucketCodexVersion}`)
    expect(f.progress.some((message) => /存储桶|过期|24/.test(message))).toBe(false)
    expect(stagingLeftovers(f.home)).toEqual([])
    // Nothing comes after it, so a slow download goes on rather than giving up.
    const handed = vi.mocked(downloadDesktopBucketPackage).mock.calls.at(-1)?.[2]
    f.requested.length = 0
    await expect(handed?.probeAlternative?.(new AbortController().signal)).resolves.toBeNull()
    expect(f.requested).toEqual([])
  })

  it.skipIf(process.platform === 'win32')('reports the vendor failure without a second bucket round when the bucket failed for another reason', async () => {
    const f = bucketSetup('codexDesktop', { indexStatus: 404, vendorOffline: true })
    expect((await failure(installMacosDesktopApp(f.options))).message).toBe(macosDesktopDownloadFailedMessage('Codex 桌面端'))
    expect(f.requested).toEqual([desktopBucketIndexUrl('codex-macos-arm64'), `${chatgptRoot}appcast.xml`])
    expect(f.fallbacks).toEqual(['codex-macos-arm64：存储桶清单返回 HTTP 404'])
  })

  it.skipIf(process.platform === 'win32')('still reports the vendor failure when the stale bucket package does not check out either', async () => {
    const f = bucketSetup('codexDesktop', { checkedAt: staleCheckedAt, vendorOffline: true, packageBody: Buffer.alloc(bucketBytes.byteLength, 1) })
    expect((await failure(installMacosDesktopApp(f.options))).message).toBe(macosDesktopDownloadFailedMessage('Codex 桌面端'))
    expect(f.fallbacks).toEqual([staleFallback, 'codex-macos-arm64：存储桶的安装包 SHA-256 和清单不一致'])
    expect(fs.readdirSync(f.applications)).toEqual([])
    expect(stagingLeftovers(f.home)).toEqual([])
  })

  it.skipIf(process.platform === 'win32')('does not come back to a stale bucket after a cancel during the vendor download', async () => {
    const controller = new AbortController()
    const f = bucketSetup('codexDesktop', { checkedAt: staleCheckedAt }, { signal: controller.signal })
    const fetch = f.options.fetch
    f.options.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input) === chatgptPackageUrl('arm64')) controller.abort()
      return fetch(input, init)
    }) as typeof globalThis.fetch
    const error = await installMacosDesktopApp(f.options).then(() => null, (reason: unknown) => reason)
    expect(error).not.toBeInstanceOf(MacosDesktopInstallError)
    expect((error as Error).name).toBe('AbortError')
    expect(f.requested).toEqual([desktopBucketIndexUrl('codex-macos-arm64'), `${chatgptRoot}appcast.xml`, chatgptPackageUrl('arm64')])
    expect(stagingLeftovers(f.home)).toEqual([])
  })

  it.skipIf(process.platform === 'win32')('updates from a stale bucket when the vendor cannot be reached and its version is newer', async () => {
    const f = bucketSetup('codexDesktop', { checkedAt: staleCheckedAt, vendorOffline: true }, {}, { existingVersion: chatgptVersion })
    const installedPath = installedChatgpt(f.applications)
    f.options.replace = { installedPath, installedVersion: chatgptVersion, beforeReplace: async () => undefined }
    await expect(installMacosDesktopApp(f.options)).resolves.toEqual({ version: bucketCodexVersion, path: installedPath })
    expect(fs.readFileSync(path.join(installedPath, 'Contents', 'MacOS', 'ChatGPT'), 'utf8')).toBe('binary')
    expect(fs.readdirSync(f.applications)).toEqual(['ChatGPT.app'])
  })

  it.skipIf(process.platform === 'win32')('leaves the installed copy alone, without downloading, when the stale bucket is not newer', async () => {
    const f = bucketSetup('codexDesktop', { checkedAt: staleCheckedAt, vendorOffline: true })
    const installedPath = installedChatgpt(f.applications)
    const beforeReplace = vi.fn(async () => undefined)
    f.options.replace = { installedPath, installedVersion: bucketCodexVersion, beforeReplace }
    expect((await failure(installMacosDesktopApp(f.options))).message).toBe(macosDesktopUpdateFailedMessage)
    expect(f.requested).not.toContain(`${desktopPackageBucketOrigin}/${bucketCodexKey('arm64')}`)
    expect(f.fallbacks).toEqual([staleFallback, `codex-macos-arm64：清单过期，桶里的 ${bucketCodexVersion} 不比装着的 ${bucketCodexVersion} 新，不用它`])
    expect(beforeReplace).not.toHaveBeenCalled()
    expect(fs.readFileSync(path.join(installedPath, 'Contents', 'MacOS', 'ChatGPT'), 'utf8')).toBe('old binary')
  })

})

const bucketOpenCodeVersion = '1.18.35'

function bucketOpenCodeKey(architecture: string): string {
  return `xingmang/offline/opencode/macos-${architecture}/sha256-${bucketDigest}/opencode-desktop-mac-${architecture}.app.tar.gz`
}

function bucketOpenCodeIndex(): string {
  return JSON.stringify({
    schemaVersion: 1,
    product: 'opencode-desktop',
    version: bucketOpenCodeVersion,
    source: { feedUrl },
    files: ['arm64', 'x64'].map((architecture) => ({
      platformId: `macos-${architecture}`, platform: 'macos', architecture, kind: 'app-archive', format: 'tar.gz',
      fileName: `opencode-desktop-mac-${architecture}.app.tar.gz`, type: 'application/gzip', verification: 'macos-developer-id-notarized',
      version: bucketOpenCodeVersion, key: bucketOpenCodeKey(architecture), url: `${desktopPackageBucketOrigin}/${bucketOpenCodeKey(architecture)}`,
      size: bucketBytes.byteLength, sha256: bucketDigest,
      sourceUrl: `https://github.com/anomalyco/opencode/releases/download/v${bucketOpenCodeVersion}/opencode-desktop-mac-${architecture}.app.tar.gz`, cosEtag: '"etag"',
    })),
  })
}

function openCodeBucketSetup(indexStatus = 200, extra: Partial<InstallMacosDesktopAppOptions> = {}) {
  const f = setup({}, {}, extra)
  const vendorFetch = f.options.fetch
  const routed: string[] = []
  const fallbacks: string[] = []
  f.options = {
    ...f.options,
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      if (!url.startsWith(desktopPackageBucketOrigin)) return vendorFetch(input, init)
      f.requested.push(url)
      expect(init).toMatchObject({ redirect: 'manual', credentials: 'omit' })
      if (url.endsWith('/latest.json')) return new Response(bucketOpenCodeIndex(), { status: indexStatus, headers: { 'content-type': 'application/json' } })
      return new Response(bucketBytes, { headers: { 'content-type': 'application/gzip', 'content-length': String(bucketBytes.byteLength) } })
    }) as typeof globalThis.fetch,
    bucket: { onFallback: (detail) => fallbacks.push(detail) },
    withVendorDownloadRoute: async (operation) => {
      routed.push('start')
      try { return await operation() } finally { routed.push('end') }
    },
  }
  return { ...f, routed, fallbacks }
}

describe('macOS OpenCode installer from the Xingmang bucket', () => {
  it.skipIf(process.platform === 'win32')('unpacks the GitHub archive from the bucket, outside the download route, after the same checks', async () => {
    const f = openCodeBucketSetup()
    await expect(installMacosDesktopApp(f.options)).resolves.toEqual({ version: bucketOpenCodeVersion, path: path.posix.join(f.applications, 'OpenCode.app') })
    expect(f.requested).toEqual([desktopBucketIndexUrl('opencode-macos-arm64'), `${desktopPackageBucketOrigin}/${bucketOpenCodeKey('arm64')}`])
    expect(desktopBucketIndexUrl('opencode-macos-arm64')).toBe(`${desktopPackageBucketOrigin}/xingmang/offline/opencode/latest.json`)
    expect(f.routed).toEqual([])
    expect(f.fallbacks).toEqual([])
    const tar = f.plans.find((plan) => plan.executable === '/usr/bin/tar')
    expect(tar?.argv).toEqual(['-xzf', expect.stringMatching(/\/bucket\/package\.tar\.gz$/), '-C', expect.stringMatching(/\/bucket\/extract$/)])
    expect(f.plans.map((plan) => plan.executable)).toEqual(['/usr/bin/tar', '/usr/bin/plutil', '/usr/bin/sw_vers', '/usr/bin/codesign', '/usr/sbin/spctl'])
    const requirement = signingRequirement(f.plans)
    expect(requirement).toContain('identifier "ai.opencode.desktop"')
    expect(requirement).toContain('certificate leaf[subject.OU] = "5NZ4Q7NXJ4"')
    expect(f.progress[0]).toBe(`正在下载 OpenCode ${bucketOpenCodeVersion}`)
    expect(stagingLeftovers(f.home)).toEqual([])
  })

  it.skipIf(process.platform === 'win32')('takes the Intel archive on an Intel Mac', async () => {
    const f = openCodeBucketSetup(200, { architecture: 'x64' })
    await installMacosDesktopApp(f.options)
    expect(f.requested).toEqual([desktopBucketIndexUrl('opencode-macos-x64'), `${desktopPackageBucketOrigin}/${bucketOpenCodeKey('x64')}`])
  })

  it.skipIf(process.platform === 'win32')('asks GitHub inside the download route when the bucket index cannot be read', async () => {
    const f = openCodeBucketSetup(404)
    await expect(installMacosDesktopApp(f.options)).resolves.toEqual({ version: '1.18.34', path: path.posix.join(f.applications, 'OpenCode.app') })
    expect(f.routed).toEqual(['start', 'end'])
    expect(f.requested[0]).toBe(desktopBucketIndexUrl('opencode-macos-arm64'))
    expect(f.requested[1]).toBe(feedUrl)
    expect(f.fallbacks).toEqual(['opencode-macos-arm64：存储桶清单返回 HTTP 404'])
    expect(f.progress.some((message) => /存储桶|404/.test(message))).toBe(false)
  })

  it.skipIf(process.platform === 'win32')('asks GitHub when the bucket app fails the signature check, and installs that one', async () => {
    const f = openCodeBucketSetup()
    const runProcess = f.options.runProcess
    let codesignCalls = 0
    f.options.runProcess = async (plan) => {
      if (plan.executable === '/usr/bin/codesign' && codesignCalls++ === 0) {
        f.plans.push(plan)
        throw rejection(plan)
      }
      return runProcess(plan)
    }
    await expect(installMacosDesktopApp(f.options)).resolves.toMatchObject({ version: '1.18.34' })
    expect(f.fallbacks).toEqual(['opencode-macos-arm64：签名不是 5NZ4Q7NXJ4 团队的 Developer ID'])
    expect(f.routed).toEqual(['start', 'end'])
    expect(fs.readdirSync(f.applications)).toEqual(['OpenCode.app'])
    expect(stagingLeftovers(f.home)).toEqual([])
  })
})

describe('measuring the vendor route on a Mac', () => {
  const signal = new AbortController().signal

  it('reads the feed, then a few seconds of this Mac\'s package under the same address rules', async () => {
    const network = fakeNetwork()
    const speed = await measureMacosDesktopVendorSpeed('opencode', { architecture: 'arm64', systemVersion: null }, network.fetch, signal)
    expect(speed).toEqual({ bytesPerMs: expect.any(Number), totalBytes: archiveBytes.byteLength })
    expect(speed?.bytesPerMs).toBeGreaterThan(0)
    expect(network.requested).toEqual([
      feedUrl, pinnedFeedUrl, assetUrl('SHA256SUMS'), packageUrl('arm64'), assetUrl('opencode-desktop-mac-arm64.app.tar.gz'),
    ])
  })

  it('counts the time spent reading the feed, which a switch would read again', async () => {
    const network = fakeNetwork()
    const slowFeed: typeof fetch = async (input, init) => {
      if (String(input) === feedUrl) await new Promise((resolve) => setTimeout(resolve, 250))
      return network.fetch(input, init)
    }
    const speed = await measureMacosDesktopVendorSpeed('opencode', { architecture: 'arm64', systemVersion: null }, slowFeed, signal)
    expect(speed?.bytesPerMs).toBeGreaterThan(0)
    expect(speed?.bytesPerMs).toBeLessThanOrEqual(archiveBytes.byteLength / 200)
  })

  it('takes the version only from the tag GitHub redirects to and the digest only from this Mac\'s line, never asking a retired feed', async () => {
    const cases: Array<[FakeNetworkOptions, boolean]> = [
      [{}, true],
      [{ feedVersion: '2.4.5' }, true],
      [{ feedBody: sums().replace(/\n/g, '\r\n') }, true],
      [{ feedBody: sums().replace('  opencode-desktop-mac-arm64.app.tar.gz', ' *opencode-desktop-mac-arm64.app.tar.gz') }, true],
      [{ feedBody: sums({ files: ['opencode-desktop-mac-arm64.app.tar.gz'] }) }, true],
      [{ feedBody: sums({ files: ['opencode-desktop-mac-x64.app.tar.gz'] }) }, false],
      [{ feedBody: sums({ files: [...macPackages, 'opencode-desktop-mac-arm64.app.tar.gz'] }) }, false],
      [{ feedBody: sums({ files: ['opencode-desktop-mac-arm64.zip', 'opencode-desktop-mac-arm64.dmg'] }) }, false],
      [{ feedBody: sums({ files: ['v1.18.34/opencode-desktop-mac-arm64.app.tar.gz'] }) }, false],
      [{ feedBody: sums({ digest: archiveDigest.toUpperCase() }) }, false],
      [{ feedBody: sums({ digest: archiveDigest.slice(1) }) }, false],
      [{ feedVersion: null }, false],
      [{ feedVersion: '1.18.34-beta.1' }, false],
      [{ feedVersion: '1.18' }, false],
      [{ feedBody: 'version: 1.18.34\nfiles:\n  - url: opencode-desktop-mac-arm64.zip\n' }, false],
      [{ feedBody: '' }, false],
    ]
    for (const [options, accepted] of cases) {
      const network = fakeNetwork(options)
      const speed = await measureMacosDesktopVendorSpeed('opencode', { architecture: 'arm64', systemVersion: null }, network.fetch, signal)
      expect({ options, accepted: speed !== null }).toEqual({ options, accepted })
      expect(network.requested.some((url) => url.endsWith('opencode-desktop-mac-arm64.app.tar.gz'))).toBe(accepted)
      expect(network.requested.some((url) => retiredFeedUrls.includes(url))).toBe(false)
    }

    // Two releases named on the way: which one is latest cannot be told.
    const network = fakeNetwork()
    const twoTags = (async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input) === pinnedFeedUrl) return redirect(taggedFeedUrl('1.18.35'))
      return network.fetch(input, init)
    }) as typeof globalThis.fetch
    await expect(measureMacosDesktopVendorSpeed('opencode', { architecture: 'arm64', systemVersion: null }, twoTags, signal)).resolves.toBeNull()
    expect(network.requested).toEqual([feedUrl, taggedFeedUrl('1.18.35'), assetUrl('SHA256SUMS')])
  })

  it('cannot measure when the feed offers nothing for this Mac, and asks for no package', async () => {
    const network = fakeNetwork({ feedBody: sums({ files: [] }) })
    await expect(measureMacosDesktopVendorSpeed('opencode', { architecture: 'arm64', systemVersion: null }, network.fetch, signal)).resolves.toBeNull()
    expect(network.requested.some((url) => url.includes('.app.tar.gz'))).toBe(false)
  })

  it('cannot measure a release this Mac is too old to install', async () => {
    const tooOld = fakeVendorNetwork()
    await expect(measureMacosDesktopVendorSpeed('codexDesktop', { architecture: 'arm64', systemVersion: '12.7' }, tooOld.fetch, signal)).resolves.toBeNull()
    expect(tooOld.requested).toEqual([`${chatgptRoot}appcast.xml`])
    const recent = fakeVendorNetwork()
    await expect(measureMacosDesktopVendorSpeed('codexDesktop', { architecture: 'arm64', systemVersion: '15.1' }, recent.fetch, signal))
      .resolves.toMatchObject({ totalBytes: archiveBytes.byteLength })
  })

  it.skipIf(process.platform === 'win32')('measures GitHub, outside the download route, before leaving a slow bucket download', async () => {
    const f = openCodeBucketSetup()
    await installMacosDesktopApp(f.options)
    const handed = vi.mocked(downloadDesktopBucketPackage).mock.calls.at(-1)?.[2]
    f.requested.length = 0
    await expect(handed?.probeAlternative?.(signal)).resolves.toMatchObject({ totalBytes: archiveBytes.byteLength })
    expect(f.requested[0]).toBe(feedUrl)
    expect(f.requested.at(-1)).toBe(assetUrl('opencode-desktop-mac-arm64.app.tar.gz'))
    expect(f.routed).toEqual([])
  })
})
