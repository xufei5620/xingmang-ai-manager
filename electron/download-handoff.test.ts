import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { installAntigravityCli } from './antigravity-cli-installer'
import { installAntigravityDesktopWindows } from './antigravity-desktop-windows'
import { measureMacosDesktopVendorSpeed } from './macos-desktop-app-installer'
import { installPythonRuntime } from './python-runtime'
import { readAntigravityCliBucketRelease } from './antigravity-cli-bucket'
import { AppSettingsStore } from './app-settings'
import { InstallationQueue } from './installation-queue'
import * as windowsElevation from './windows-elevation'
import * as bucket from './desktop-package-bucket'
import { createCodexDesktopService, downloadCodexDesktopOfficialPackage } from './codex-desktop-service'
import { readDesktopBucketPackage, measureDesktopDownloadSpeed } from './desktop-package-bucket'
import { readGrokBucketRelease } from './grok-bucket'
import { downloadLatestGrokBinary } from './grok-installer'
import { fetchGrokStableVersion } from './grok-update'
import { fetchNodeRuntimeText } from './node-runtime'
import { fetchWithRedirectAllowlist } from './redirect-allowlist-fetch'

// Feed the Windows app probe a confirmed first install without running any command.
vi.mock('node:child_process', async (original) => ({
  ...await original<typeof import('node:child_process')>(),
  execFile: (command: string, _args: string[], _options: unknown, callback: (error: null, value: { stdout: string }) => void) => {
    if (command !== 'mock-probe') throw new Error('unexpected process')
    callback(null, { stdout: JSON.stringify({
      startApps: [], startAppsError: null, processes: [], processesError: null,
      package: { packages: [], source: null, confirmedAbsent: true, error: null }, packageError: null,
    }) })
  },
}))

const temporaryDirectories: string[] = []

function directory() {
  const value = fs.mkdtempSync(path.join(os.tmpdir(), 'manager-download-handoff-'))
  temporaryDirectories.push(value)
  return value
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
  for (const dir of temporaryDirectories.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

function nextTurn() {
  return new Promise<void>(resolve => setImmediate(resolve))
}

function stuckBody() {
  const cancel = vi.fn(() => new Promise<void>(() => undefined))
  const body = new ReadableStream<Uint8Array>({ cancel })
  return { cancel, body }
}

const metadata: Record<string, (fetchMock: typeof fetch, signal: AbortSignal) => Promise<unknown>> = {
  'Python index': (fetchMock, signal) => {
    const platform = process.platform
    try {
      // Only enter the Windows branch. All filesystem and process work is injected.
      Object.defineProperty(process, 'platform', { value: 'win32' })
      return installPythonRuntime({
        architecture: 'x64', preferWinget: false, signal,
        dependencies: {
          fetch: fetchMock, createTemporaryDirectory: async () => directory(), removeTemporaryDirectory: async () => undefined,
          runProcess: async () => { throw new Error('unexpected process') },
          inspectInstalledPythonRuntime: async () => { throw new Error('unexpected inspection') },
        },
      })
    } finally {
      Object.defineProperty(process, 'platform', { value: platform })
    }
  },
  'agy Google manifest': (fetchMock, signal) => {
    const dir = directory()
    return installAntigravityCli({
      executionMode: 'same-user', platform: 'win32', architecture: 'x64', signal,
      target: { directory: dir, executablePath: path.join(dir, 'agy.exe') },
      fetchImpl: fetchMock, createTemporaryDirectory: async () => directory(),
      verifyWindowsExecutable: async () => { throw new Error('unexpected verification') },
      ensureWindowsUserPath: async () => { throw new Error('unexpected PATH change') },
    })
  },
  'Antigravity Google feed': (fetchMock, signal) => installAntigravityDesktopWindows({
    executionMode: 'same-user', platform: 'win32', architecture: 'x64', signal,
    executablePath: path.join(directory(), 'mock.exe'), fetchImpl: fetchMock, createTemporaryDirectory: async () => directory(),
    verifyInstaller: async () => { throw new Error('unexpected verification') },
    runInstaller: async () => { throw new Error('unexpected process') },
  }),
  'Node index': (fetchMock, signal) => fetchNodeRuntimeText(fetchMock, 'https://nodejs.org/dist/index.json', 'index', signal),
  'desktop index': (fetchMock, signal) => readDesktopBucketPackage('codex-windows-x64', fetchMock, signal),
  'Grok index': (fetchMock, signal) => readGrokBucketRelease('x64', undefined, fetchMock, signal),
  'agy index': (fetchMock, signal) => readAntigravityCliBucketRelease('windows_amd64', fetchMock, signal),
  'Codex official manifest': (fetchMock, signal) => downloadCodexDesktopOfficialPackage({
    architecture: 'x64', installedVersion: null, knownVersion: null, destination: path.join(directory(), 'mock.msix'),
    fetchImplementation: fetchMock, signal, inspectPackage: async () => { throw new Error('unexpected inspection') },
  }),
}

describe('download route handoff', () => {
  it('reuses the checked Codex mirror version when handing off to the official package', async () => {
    vi.spyOn(windowsElevation, 'resolveWindowsPowerShellExecutable').mockReturnValue('mock-probe')
    const root = directory()
    const mirror = bucket.desktopPackageBucketOrigin + '/chatgpt/test.msix'
    const readIndex = vi.spyOn(bucket, 'readDesktopBucketPackage').mockResolvedValue({
      id: 'codex-windows-x64', version: '26.930.1.0', url: mirror, bytes: 4,
      sha256: 'ab'.repeat(32), contentType: 'application/vnd.ms-appx',
    })
    const requested: string[] = []
    const unexpected = () => { throw new Error('unexpected installation') }
    const service = createCodexDesktopService({
      platform: 'win32', installationQueue: new InstallationQueue(), bucketDownloads: {},
      createInstallTemporaryDirectory: async () => directory(), inspectStoreAvailability: async () => false,
      detectMacosCodexApp: unexpected, executeCommand: unexpected, codexEnv: {},
      store: new AppSettingsStore(path.join(root, 'settings.json'), root),
      inspectNativeProviderConfig: unexpected, spawnDetached: unexpected,
      downloadFetch: async input => {
        const url = String(input)
        requested.push(url)
        if (url.endsWith('.json')) return Response.json({
          schemaVersion: 1, buildVersion: '26.1120.1.0', packageIdentity: 'OpenAI.Codex', storeProductId: '9PLM9XGG6VKS',
        })
        return new Response(null, { status: 503 })
      },
    })
    await expect(service.installCodexDesktop({ isDestroyed: () => false, send: vi.fn() })).rejects.toThrow()
    expect(requested).toEqual([mirror, expect.stringMatching(/windows-store-update\.json$/), expect.stringMatching(/ChatGPT-(x64|arm64)\.msix$/)])
    expect(readIndex).toHaveBeenCalledOnce()
  })

  it.each(Object.keys(metadata))('stops %s even when the body ignores cancellation', async (name) => {
    const controller = new AbortController()
    const reason = new Error('cancel')
    const { body, cancel } = stuckBody()
    const fetchMock = vi.fn(async () => new Response(body, { headers: { 'content-type': 'application/json' } }))
    const failure = vi.fn()
    const result = metadata[name](fetchMock, controller.signal).catch(failure)
    await nextTurn()
    expect(body.locked).toBe(true)
    controller.abort(reason)
    await vi.waitFor(() => expect(failure).toHaveBeenCalledWith(reason), { interval: 5 })
    await result
    expect(fetchMock).toHaveBeenCalledOnce()
    expect(cancel).toHaveBeenCalledOnce()
    expect(body.locked).toBe(false)
  })

  it('releases the Mac feed reader when a vendor speed probe is abandoned', async () => {
    const controller = new AbortController()
    const { body, cancel } = stuckBody()
    const fetchMock = vi.fn(async () => new Response(body))
    const probe = measureMacosDesktopVendorSpeed('codexDesktop', { architecture: 'arm64', systemVersion: null }, fetchMock, controller.signal)
    await nextTurn()
    expect(body.locked).toBe(true)
    controller.abort()
    await expect(probe).resolves.toBeNull()
    await nextTurn()
    expect(cancel).toHaveBeenCalledOnce()
    expect(body.locked).toBe(false)
    expect(fetchMock).toHaveBeenCalledOnce()
  })

  it('does not start another redirect after cancellation and closes a late redirect', async () => {
    const controller = new AbortController()
    const reason = new Error('cancel')
    let finish!: (response: Response) => void
    const cancel = vi.fn()
    const fetchMock = vi.fn(() => new Promise<Response>(resolve => { finish = resolve }))
    const result = fetchWithRedirectAllowlist('https://test.invalid/first', { signal: controller.signal }, fetchMock, {
      validate: value => new URL(value), label: '测试', maximumRedirects: 1,
    }).catch((error: unknown) => error)
    controller.abort(reason)
    finish(new Response(new ReadableStream({ cancel }), { status: 302, headers: { location: '/next' } }))
    await nextTurn()
    expect(fetchMock).toHaveBeenCalledOnce()
    expect(cancel).toHaveBeenCalledOnce()
    expect(await result).toBe(reason)
  })

  it('follows a permitted redirect without waiting for its body to finish cancelling', async () => {
    const { body, cancel } = stuckBody()
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(body, { status: 302, headers: { location: '/next' } }))
      .mockResolvedValueOnce(new Response('ok'))
    const result = fetchWithRedirectAllowlist('https://test.invalid/first', {}, fetchMock, {
      validate: value => new URL(value), label: '测试', maximumRedirects: 1,
    })
    await nextTurn()
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(cancel).toHaveBeenCalledOnce()
    expect(await (await result).text()).toBe('ok')
  })

  it('does not launch an abandoned speed probe or wait for probe cancellation', async () => {
    const controller = new AbortController()
    const { body, cancel } = stuckBody()
    const request = vi.fn(async () => new Response(body))
    const done = vi.fn()
    const first = measureDesktopDownloadSpeed(request, controller.signal).then(done)
    await nextTurn()
    controller.abort()
    const second = measureDesktopDownloadSpeed(request, controller.signal)
    await nextTurn()
    expect(request).toHaveBeenCalledOnce()
    expect(done).toHaveBeenCalledWith(null)
    expect(body.locked).toBe(false)
    expect(cancel).toHaveBeenCalledOnce()
    await first
    await expect(second).resolves.toBeNull()
  })

  it('hands a nonresponding Grok version request to its backup once at the existing deadline', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const fetchImpl = vi.fn<typeof fetch>().mockImplementationOnce(() => new Promise<Response>(() => undefined))
      .mockResolvedValueOnce(new Response('1.2.3'))
    const result = fetchGrokStableVersion({ fetchImpl, timeoutMs: 40 })
    await vi.advanceTimersByTimeAsync(39)
    expect(fetchImpl).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(1)
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    await expect(result).resolves.toMatchObject({ version: '1.2.3' })
  })

  it('cancels a Grok installation during stable lookup without probing a second source', async () => {
    const controller = new AbortController()
    const reason = new Error('cancel')
    let fail!: (cause: Error) => void
    const fetchImpl = vi.fn<typeof fetch>().mockImplementationOnce(() => new Promise<Response>((_resolve, reject) => { fail = reject }))
      .mockRejectedValue(new Error('unexpected fallback'))
    const verifyBinary = vi.fn(async () => { throw new Error('unexpected verification') })
    const failure = vi.fn()
    const work = downloadLatestGrokBinary({
      version: '1.0.1', signal: controller.signal, architecture: 'x64', fetchImpl, verifyBinary,
      createTemporaryDirectory: async () => directory(),
    }).catch(failure)
    await nextTurn()
    controller.abort(reason)
    try {
      await vi.waitFor(() => expect(failure).toHaveBeenCalledWith(reason), { interval: 5 })
    } finally {
      fail(new Error('late failure'))
      await work
    }
    await nextTurn()
    expect(fetchImpl).toHaveBeenCalledOnce()
    expect(verifyBinary).not.toHaveBeenCalled()
  })
})
