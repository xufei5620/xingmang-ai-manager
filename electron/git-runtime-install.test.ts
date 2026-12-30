import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CommandResult } from './command-runner'
import {
  buildGitRuntimeInstallPlan,
  gitForWindowsExpectedSha256,
  gitForWindowsInstallerFileName,
  gitForWindowsTag,
  gitForWindowsVersion,
  gitRuntimeDownloadSources,
  gitRuntimeMissingAfterInstallMessage,
  installGitRuntimeWith,
  normalizeGitRuntimeArchitecture,
  validateGitRuntimeDownloadUrl,
  type GitRuntimeInstallerDependencies,
  type GitRuntimeInstallProgress,
} from './git-runtime-install'
import { downloadCeilingMs } from './download-retry'
import type { NodeRuntimeProcessPlan } from './node-runtime'
import { createSlowPackageServer, slowChunkEveryMs, type SlowPackageServer } from './slow-download.test-support'

const temporaryDirectories: string[] = []
const machinePaths = {
  systemRoot: 'C:\\Windows',
  system32: 'C:\\Windows\\System32',
  programFiles: 'C:\\Program Files',
  programFilesX86: 'C:\\Program Files (x86)',
  programData: 'C:\\ProgramData',
}
const userEnvironment = { LOCALAPPDATA: 'C:\\Users\\tester\\AppData\\Local' }

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) fs.rmSync(directory, { recursive: true, force: true })
})

function installerBytes(fill: number): Buffer {
  return Buffer.alloc(21 * 1024 * 1024, fill)
}

function streamResponse(body: Buffer, url: string, status = 200): Response {
  const response = new Response(new Uint8Array(body), {
    status,
    headers: { 'content-length': String(body.byteLength) },
  })
  Object.defineProperty(response, 'url', { value: url })
  return response
}

function redirectResponse(url: string, location: string): Response {
  const response = new Response(null, { status: 302, headers: { location } })
  Object.defineProperty(response, 'url', { value: url })
  return response
}

function dependencies(overrides: Partial<GitRuntimeInstallerDependencies> = {}): GitRuntimeInstallerDependencies & {
  plans: NodeRuntimeProcessPlan[]
} {
  const plans: NodeRuntimeProcessPlan[] = []
  return {
    plans,
    fetch: vi.fn(async () => { throw new Error('unexpected fetch') }) as unknown as typeof globalThis.fetch,
    expectedSha256: gitForWindowsExpectedSha256,
    runProcess: vi.fn(async (plan: NodeRuntimeProcessPlan): Promise<CommandResult> => {
      plans.push(plan)
      return { executable: plan.executable, argv: [...plan.argv], exitCode: 0, signal: null, stdout: '', stderr: '', outputBytes: 0, durationMs: 1 }
    }),
    createTemporaryDirectory: async () => {
      const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-git-runtime-test-'))
      temporaryDirectories.push(directory)
      return directory
    },
    removeTemporaryDirectory: async (directory) => fs.rmSync(directory, { recursive: true, force: true }),
    ...overrides,
  }
}

describe('git-runtime-install', () => {
  it('pins one Git for Windows release with a SHA-256 per architecture', () => {
    expect(gitForWindowsTag).toBe(`v${gitForWindowsVersion.split('.').slice(0, 3).join('.')}.windows.${gitForWindowsVersion.split('.')[3]}`)
    expect(gitForWindowsInstallerFileName('x64')).toBe(`Git-${gitForWindowsVersion}-64-bit.exe`)
    expect(gitForWindowsInstallerFileName('arm64')).toBe(`Git-${gitForWindowsVersion}-arm64.exe`)
    for (const architecture of ['x64', 'arm64'] as const) {
      expect(gitForWindowsExpectedSha256(architecture)).toMatch(/^[0-9a-f]{64}$/)
    }
    expect(gitForWindowsExpectedSha256('x64')).not.toBe(gitForWindowsExpectedSha256('arm64'))
  })

  it('rejects architectures Git for Windows does not ship an installer for', () => {
    expect(normalizeGitRuntimeArchitecture('x64')).toBe('x64')
    expect(normalizeGitRuntimeArchitecture('arm64')).toBe('arm64')
    expect(() => normalizeGitRuntimeArchitecture('ia32')).toThrow('暂不支持自动安装 Git')
  })

  it('tries the domestic mirror first unless the customer is clearly outside mainland China', () => {
    expect(gitRuntimeDownloadSources('mainland-china', 'x64').map((source) => source.id)).toEqual(['npmmirror', 'official'])
    expect(gitRuntimeDownloadSources('unknown', 'x64').map((source) => source.id)).toEqual(['npmmirror', 'official'])
    expect(gitRuntimeDownloadSources('outside-mainland-china', 'x64').map((source) => source.id)).toEqual(['official', 'npmmirror'])
    const [mirror, official] = gitRuntimeDownloadSources('unknown', 'arm64')
    expect(mirror.url).toBe(`https://npmmirror.com/mirrors/git-for-windows/${gitForWindowsTag}/Git-${gitForWindowsVersion}-arm64.exe`)
    expect(official.url).toBe(`https://github.com/git-for-windows/git/releases/download/${gitForWindowsTag}/Git-${gitForWindowsVersion}-arm64.exe`)
  })

  it('keeps downloads on the mirror and GitHub release hosts', () => {
    expect(() => validateGitRuntimeDownloadUrl('https://cdn.npmmirror.com/binaries/git-for-windows/v2/Git.exe')).not.toThrow()
    expect(() => validateGitRuntimeDownloadUrl('https://release-assets.githubusercontent.com/github-production-release-asset/1?sig=x')).not.toThrow()
    expect(() => validateGitRuntimeDownloadUrl('http://npmmirror.com/mirrors/git-for-windows/v2/Git.exe')).toThrow()
    expect(() => validateGitRuntimeDownloadUrl('https://npmmirror.com.evil.example/mirrors/git-for-windows/v2/Git.exe')).toThrow()
    expect(() => validateGitRuntimeDownloadUrl('https://npmmirror.com/mirrors/node/v2/node.msi')).toThrow()
    expect(() => validateGitRuntimeDownloadUrl('https://github.com/attacker/git/releases/download/v1/Git.exe')).toThrow()
    expect(() => validateGitRuntimeDownloadUrl('https://user:pass@github.com/git-for-windows/git/releases/download/v1/Git.exe')).toThrow()
    expect(() => validateGitRuntimeDownloadUrl('https://npmmirror.com/mirrors/git-for-windows/../node/x.exe')).toThrow()
  })

  it('installs for the current user without asking for administrator rights', () => {
    const plan = buildGitRuntimeInstallPlan(
      'C:\\Temp\\git\\Git.exe',
      false,
      { LOCALAPPDATA: 'C:\\Users\\tester\\AppData\\Local', PATH: 'C:\\Windows' },
      machinePaths,
    )
    expect(plan.executable).toBe('C:\\Temp\\git\\Git.exe')
    expect(plan.argv).toEqual([
      '/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', '/NOCANCEL', '/SP-',
      '/DIR=C:\\Users\\tester\\AppData\\Local\\Programs\\Git',
    ])
    expect(plan.trustedOnly).toBe(false)
    expect(plan.elevation).toBeUndefined()
    expect(plan.trustedPaths).toEqual(['C:\\Temp\\git\\Git.exe'])
  })

  it('counts only awake time toward the installer run', () => {
    // 睡眠深查 G1：装的时候合盖超过 15 分钟，醒来不该按满时限当场掐掉。
    const plan = buildGitRuntimeInstallPlan('C:\\ProgramData\\Xingmang\\git\\Git.exe', true, {}, machinePaths)
    expect(plan.timeoutExcludesSleep).toBe(true)
  })

  it('never points an elevated install at a user-writable directory', () => {
    const plan = buildGitRuntimeInstallPlan(
      'C:\\ProgramData\\Xingmang\\git\\Git.exe',
      true,
      { LOCALAPPDATA: 'C:\\Users\\tester\\AppData\\Local' },
      machinePaths,
    )
    expect(plan.argv.some((argument) => argument.startsWith('/DIR='))).toBe(false)
    expect(plan.trustedOnly).toBeUndefined()
  })

  it('refuses relative installer paths', () => {
    expect(() => buildGitRuntimeInstallPlan('Git.exe', false, { LOCALAPPDATA: 'C:\\Users\\t\\AppData\\Local' })).toThrow('路径无效')
  })

  it('downloads from the mirror, checks the digest and runs the installer', async () => {
    const body = installerBytes(1)
    const [mirror] = gitRuntimeDownloadSources('unknown', 'x64')
    const cdn = mirror.url.replace('https://npmmirror.com/mirrors/', 'https://cdn.npmmirror.com/binaries/')
    const fetch = vi.fn(async (url: string) => url === mirror.url ? redirectResponse(url, cdn) : streamResponse(body, url))
    const digest = createHash('sha256').update(body).digest('hex')
    const deps = dependencies({ fetch: fetch as unknown as typeof globalThis.fetch, expectedSha256: () => digest })
    const events: GitRuntimeInstallProgress[] = []

    const result = await installGitRuntimeWith('x64', {
      networkRegion: 'unknown',
      temporaryDirectoryMode: 'same-user',
      environment: userEnvironment,
      onProgress: (event) => events.push(event),
    }, deps)

    expect(result).toEqual({
      installed: true,
      action: 'installed',
      source: 'npmmirror',
      version: gitForWindowsVersion,
      architecture: 'x64',
      pathRefreshRequired: true,
    })
    expect(fetch).toHaveBeenCalledWith(mirror.url, expect.objectContaining({ redirect: 'manual' }))
    expect(fetch).toHaveBeenCalledWith(cdn, expect.objectContaining({ redirect: 'manual' }))
    expect(deps.plans).toHaveLength(1)
    expect(path.basename(deps.plans[0].executable)).toBe(`npmmirror-Git-${gitForWindowsVersion}-64-bit.exe`)
    expect(deps.plans[0].argv.some((argument) => argument.startsWith('/DIR='))).toBe(true)
    expect(events.map((event) => event.phase)).toEqual(expect.arrayContaining(['downloading', 'verifying', 'installing', 'complete']))
    expect(events.every((event) => !/PowerShell|bash|PATH/.test(event.message))).toBe(true)
  })

  it.each([
    ['gate', '已停用'],
    ['window', '窗口已关闭'],
    ['tampering', '被修改'],
    ['installed by the end of hashing', 'Git 安装状态已变化'],
    ['replaced before dispatch', '被修改'],
  ] as const)('rechecks permissions, the installer and the owner before running (%s)', async (change, expected) => {
    const body = installerBytes(1)
    const digest = createHash('sha256').update(body).digest('hex')
    const fetch = vi.fn<typeof globalThis.fetch>(async input => streamResponse(body, String(input)))
    const directory = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'xingmang-git-runtime-test-'))
    temporaryDirectories.push(directory)
    const deps = dependencies({ fetch, expectedSha256: () => digest, createTemporaryDirectory: async () => directory })
    let closed = false
    let installedElsewhere = false
    const beforeNewInstall = vi.fn(async () => {
      if (change === 'gate') throw new Error('已停用')
      if (installedElsewhere) throw new Error('Git 安装状态已变化')
      if (change === 'tampering') {
        for (const file of fs.readdirSync(directory)) fs.truncateSync(path.join(directory, file), 1)
      }
    })
    await expect(installGitRuntimeWith('x64', {
      networkRegion: 'unknown', temporaryDirectoryMode: 'same-user', environment: userEnvironment,
      beforeNewInstall,
      onProgress: ({ phase }) => {
        if (phase !== 'installing') return
        if (change === 'window') closed = true
        if (change === 'installed by the end of hashing') installedElsewhere = true
        if (change === 'replaced before dispatch') {
          for (const file of fs.readdirSync(directory)) fs.writeFileSync(path.join(directory, file), installerBytes(2))
        }
      },
      assertCurrent: () => { if (closed) throw new Error('窗口已关闭') },
    }, deps)).rejects.toThrow(expected)
    expect(deps.runProcess).not.toHaveBeenCalled()
    expect(fetch).toHaveBeenCalledOnce()
    expect(fs.existsSync(directory)).toBe(false)
  })

  it.each([
    ['SPAWN_FAILED', '无法启动 Git 安装程序'],
    ['EPERM', '无法启动 Git 安装程序'],
    ['EXIT_NON_ZERO', 'Git 安装程序未能完成安装'],
  ])('does not download or launch the verified installer again after a local %s', async (code, reason) => {
    const body = installerBytes(1)
    const digest = createHash('sha256').update(body).digest('hex')
    const fetch = vi.fn<typeof globalThis.fetch>(async input => streamResponse(body, String(input)))
    const runProcess = vi.fn<GitRuntimeInstallerDependencies['runProcess']>(async plan => {
      throw Object.assign(new Error('spawn ' + plan.executable), { code })
    })
    const events: GitRuntimeInstallProgress[] = []
    const deps = dependencies({ fetch, runProcess, expectedSha256: () => digest })
    const failure = await installGitRuntimeWith('x64', {
      networkRegion: 'unknown', temporaryDirectoryMode: 'same-user', environment: userEnvironment,
      onProgress: event => events.push(event),
    }, deps).catch((error: Error) => error)

    expect(fetch).toHaveBeenCalledOnce()
    expect(runProcess).toHaveBeenCalledOnce()
    expect(failure).toBeInstanceOf(Error)
    expect(failure.message).toContain(reason)
    expect(events.at(-1)).toMatchObject({ phase: 'error', source: 'npmmirror', message: failure.message })
    expect(events.map(event => event.message).join('\n')).not.toMatch(/更换下载地址|下载失败|spawn|\.exe|xingmang-git-runtime-test/)
    expect(fs.existsSync(path.dirname(runProcess.mock.calls[0][0].executable))).toBe(false)
  })

  it.each([
    ['EACCES', '拒绝访问'],
    ['EPERM', '拒绝访问'],
    ['EROFS', '无法写入'],
    ['EBUSY', '文件被占用'],
    ['ENOSPC', '磁盘空间不足'],
  ])('reports a local %s while saving the download without switching sources or exposing the path', async (code, reason) => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(new Uint8Array([1])))
    const deps = dependencies({ fetch })
    const events: GitRuntimeInstallProgress[] = []
    const open = vi.spyOn(fs.promises, 'open').mockRejectedValue(Object.assign(
      new Error('open C:\\Users\\private\\Temp\\Git.exe'), { code, syscall: 'open' },
    ))
    try {
      const failure = await installGitRuntimeWith('x64', {
        networkRegion: 'unknown', temporaryDirectoryMode: 'same-user', environment: userEnvironment,
        onProgress: event => events.push(event),
      }, deps).catch((error: Error) => error)
      expect(fetch).toHaveBeenCalledOnce()
      expect(deps.runProcess).not.toHaveBeenCalled()
      expect(failure).toBeInstanceOf(Error)
      expect(failure.message).toContain(reason)
      expect(events.at(-1)).toMatchObject({ phase: 'error', source: 'npmmirror', message: failure.message })
      expect(events.map(event => event.message).join('\n')).not.toMatch(/更换下载地址|下载失败|private|Git\.exe/)
    } finally {
      open.mockRestore()
    }
  })

  it('keeps the temporary directory private when Windows refuses to create it', async () => {
    const deps = dependencies({
      createTemporaryDirectory: async () => {
        throw Object.assign(new Error('mkdir C:\\Users\\private\\Temp'), { code: 'EACCES' })
      },
    })
    const events: GitRuntimeInstallProgress[] = []
    await expect(installGitRuntimeWith('x64', {
      networkRegion: 'unknown', onProgress: event => events.push(event),
    }, deps)).rejects.toThrow(/^Git 安装失败，[^\\]*拒绝访问[^\\]*$/)
    expect(deps.fetch).not.toHaveBeenCalled()
    expect(events).toEqual([expect.objectContaining({ phase: 'error', source: null, message: expect.not.stringContaining('private') })])
  })

  it('treats a remote request path as a source failure and reports only the subsequent local failure', async () => {
    const body = installerBytes(7)
    const [mirror, official] = gitRuntimeDownloadSources('unknown', 'x64')
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockRejectedValueOnce(Object.assign(new Error('fetch failed'), { code: 'ECONNRESET', path: new URL(mirror.url).pathname }))
      .mockResolvedValueOnce(streamResponse(body, official.url))
    const deps = dependencies({
      fetch, expectedSha256: () => createHash('sha256').update(body).digest('hex'),
      runProcess: async () => { throw Object.assign(new Error('spawn failed'), { code: 'SPAWN_FAILED' }) },
    })
    const events: GitRuntimeInstallProgress[] = []
    await expect(installGitRuntimeWith('x64', {
      networkRegion: 'unknown', temporaryDirectoryMode: 'same-user', environment: userEnvironment,
      onProgress: event => events.push(event),
    }, deps)).rejects.toThrow(/^Git 安装失败，本机无法启动 Git 安装程序/)
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([mirror.url, official.url])
    expect(events.at(-1)).toMatchObject({ phase: 'error', source: 'official', message: expect.not.stringContaining('fetch failed') })
  })

  it('hands off a rejected mirror to the official source once without deleting a preexisting target', async () => {
    const good = installerBytes(4)
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-git-runtime-test-'))
    temporaryDirectories.push(directory)
    const cached = path.join(directory, 'npmmirror-' + gitForWindowsInstallerFileName('x64'))
    fs.writeFileSync(cached, 'TEST_CACHED')
    const [mirror, official] = gitRuntimeDownloadSources('mainland-china', 'x64')
    const cancel = vi.fn(() => new Promise<void>(() => undefined))
    const fetch = vi.fn<typeof globalThis.fetch>(async input => String(input) === mirror.url
      ? new Response(new ReadableStream({ cancel }), { status: 503 })
      : streamResponse(good, official.url))
    const deps = dependencies({
      fetch, expectedSha256: () => createHash('sha256').update(good).digest('hex'),
      createTemporaryDirectory: async () => directory, removeTemporaryDirectory: async () => undefined,
    })
    const result = await installGitRuntimeWith('x64', {
      networkRegion: 'mainland-china', temporaryDirectoryMode: 'same-user', environment: userEnvironment,
    }, deps)
    expect(result.source).toBe('official')
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([mirror.url, official.url])
    expect(deps.plans).toHaveLength(1)
    expect(cancel).toHaveBeenCalledOnce()
    expect(fs.readFileSync(cached, 'utf8')).toBe('TEST_CACHED')
  })

  it('never runs a download whose digest differs from the pinned one and falls back to the official source', async () => {
    const good = installerBytes(2)
    const tampered = installerBytes(3)
    const digest = createHash('sha256').update(good).digest('hex')
    const [mirror, official] = gitRuntimeDownloadSources('mainland-china', 'x64')
    const fetch = vi.fn(async (url: string) => streamResponse(url === mirror.url ? tampered : good, url))
    const deps = dependencies({ fetch: fetch as unknown as typeof globalThis.fetch, expectedSha256: () => digest })

    const result = await installGitRuntimeWith('x64', { networkRegion: 'mainland-china', temporaryDirectoryMode: 'same-user', environment: userEnvironment }, deps)

    expect(result.source).toBe('official')
    expect(fetch).toHaveBeenCalledWith(official.url, expect.anything())
    expect(deps.plans).toHaveLength(1)
    expect(path.basename(deps.plans[0].executable)).toMatch(/^official-/)
  })

  it('picks a dropped mirror download up where it stopped instead of switching sources', async () => {
    const body = installerBytes(4)
    const cut = 5 * 1024 * 1024
    const [mirror] = gitRuntimeDownloadSources('mainland-china', 'x64')
    const ranges: Array<string | null> = []
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      const range = new Headers(init?.headers).get('range')
      ranges.push(range)
      if (range) {
        const response = new Response(new Uint8Array(body.subarray(cut)), {
          status: 206,
          headers: { 'content-range': `bytes ${cut}-${body.byteLength - 1}/${body.byteLength}` },
        })
        Object.defineProperty(response, 'url', { value: url })
        return response
      }
      let sent = false
      const response = new Response(new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent) {
            controller.error(new TypeError('fetch failed'))
            return
          }
          sent = true
          controller.enqueue(new Uint8Array(body.subarray(0, cut)))
        },
      }), { status: 200, headers: { 'content-length': String(body.byteLength), etag: '"git"' } })
      Object.defineProperty(response, 'url', { value: url })
      return response
    })
    const digest = createHash('sha256').update(body).digest('hex')
    const deps = dependencies({
      fetch: fetch as unknown as typeof globalThis.fetch,
      expectedSha256: () => digest,
      waitBeforeResume: async () => undefined,
    })
    const events: GitRuntimeInstallProgress[] = []

    const result = await installGitRuntimeWith('x64', {
      networkRegion: 'mainland-china',
      temporaryDirectoryMode: 'same-user',
      environment: userEnvironment,
      onProgress: (event) => events.push(event),
    }, deps)

    expect(result.source).toBe('npmmirror')
    expect(fetch.mock.calls.every(([url]) => url === mirror.url)).toBe(true)
    expect(ranges).toEqual([null, `bytes=${cut}-`])
    expect(events.some((event) => event.message === '网络曾短暂中断，正在从国内镜像继续下载 Git')).toBe(true)
  })

  it('downloads over each real redirect route with a fetch that reports every hop, and resumes through the redirect again', async () => {
    const body = installerBytes(7)
    const cut = 5 * 1024 * 1024
    const digest = createHash('sha256').update(body).digest('hex')
    const [mirror, official] = gitRuntimeDownloadSources('mainland-china', 'x64')
    const cdn = `https://cdn.npmmirror.com/binaries/git-for-windows/${gitForWindowsTag}/${gitForWindowsInstallerFileName('x64')}`
    const objects = 'https://objects.githubusercontent.com/github-production-release-asset-2e65be/23216272/0f1e2d3c'
      + '?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AKIA%2F20261018%2Fus-east-1%2Fs3%2Faws4_request'
      + '&X-Amz-Signature=deadbeef&response-content-disposition=attachment%3B%20filename%3DGit.exe'
    const releaseAssets = 'https://release-assets.githubusercontent.com/github-production-release-asset/23216272/0f1e2d3c'
      + '?sp=r&sv=2018-11-09&sr=b&spr=https&se=2026-10-18T14%3A30%3A00Z&rscd=attachment%3B+filename%3DGit.exe&sig=a%2Bb%3D'
    const routes = [
      // npmmirror's fixed CDN mapping, with the Location written the way a server might: upper-case host, default port.
      { region: 'mainland-china' as const, source: 'npmmirror', entry: mirror.url, location: cdn.replace('https://cdn.npmmirror.com/', 'HTTPS://CDN.NPMMIRROR.COM:443/'), landing: cdn },
      { region: 'outside-mainland-china' as const, source: 'official', entry: official.url, location: objects, landing: objects },
      { region: 'outside-mainland-china' as const, source: 'official', entry: official.url, location: releaseAssets, landing: releaseAssets },
    ]
    for (const route of routes) {
      const requested: string[] = []
      const fetch = vi.fn(async (input: string, init?: RequestInit) => {
        expect(init?.redirect).toBe('manual')
        const url = String(input)
        requested.push(url)
        let response: Response
        if (url === route.entry) {
          response = new Response(null, { status: 302, headers: { location: route.location } })
        } else if (url === route.landing) {
          const range = new Headers(init?.headers).get('range')
          let sent = false
          response = range
            ? new Response(new Uint8Array(body.subarray(cut)), {
              status: 206,
              headers: { 'content-range': `bytes ${cut}-${body.byteLength - 1}/${body.byteLength}` },
            })
            : new Response(new ReadableStream<Uint8Array>({
              pull(controller) {
                if (sent) {
                  controller.error(new TypeError('fetch failed'))
                  return
                }
                sent = true
                controller.enqueue(new Uint8Array(body.subarray(0, cut)))
              },
            }), { status: 200, headers: { 'content-length': String(body.byteLength), etag: '"git"' } })
        } else {
          response = new Response('not found', { status: 404 })
        }
        // Like undici with manual redirects: the URL that was asked for.
        Object.defineProperty(response, 'url', { value: new URL(url).href })
        return response
      })
      const deps = dependencies({
        fetch: fetch as unknown as typeof globalThis.fetch,
        expectedSha256: () => digest,
        waitBeforeResume: async () => undefined,
      })

      const result = await installGitRuntimeWith('x64', { networkRegion: route.region, temporaryDirectoryMode: 'same-user', environment: userEnvironment }, deps)
      expect(result.source, route.landing).toBe(route.source)
      // The resumed request starts over at the source and follows its redirect again.
      expect(requested).toEqual([route.entry, route.landing, route.entry, route.landing])
      expect(deps.plans).toHaveLength(1)
    }
  })

  it('reports both sources in plain words when neither works', async () => {
    const fetch = vi.fn(async (url: string) => streamResponse(Buffer.alloc(0), url, 404))
    const deps = dependencies({ fetch: fetch as unknown as typeof globalThis.fetch })
    const events: GitRuntimeInstallProgress[] = []

    await expect(installGitRuntimeWith('x64', {
      networkRegion: 'unknown',
      temporaryDirectoryMode: 'same-user',
      environment: userEnvironment,
      onProgress: (event) => events.push(event),
    }, deps)).rejects.toThrow(/^Git 安装失败。国内镜像：HTTP 404；Git 官方源：HTTP 404$/)
    expect(deps.plans).toEqual([])
    expect(events.at(-1)).toMatchObject({ phase: 'error' })
  })

  it('refuses a redirect that leaves the approved hosts', async () => {
    const [mirror] = gitRuntimeDownloadSources('unknown', 'x64')
    const fetch = vi.fn(async (url: string) => redirectResponse(url, 'https://evil.example/Git.exe'))
    const deps = dependencies({ fetch: fetch as unknown as typeof globalThis.fetch })

    await expect(installGitRuntimeWith('x64', { networkRegion: 'unknown', temporaryDirectoryMode: 'same-user', environment: userEnvironment }, deps))
      .rejects.toThrow('未经批准的地址')
    expect(fetch).not.toHaveBeenCalledWith('https://evil.example/Git.exe', expect.anything())
    expect(fetch).toHaveBeenCalledWith(mirror.url, expect.anything())
  })

  it('refuses each kind of bad redirect target before following it', async () => {
    const [mirror] = gitRuntimeDownloadSources('mainland-china', 'x64')
    const directory = 'https://cdn.npmmirror.com/binaries/git-for-windows/v2/'
    for (const location of [
      'http://cdn.npmmirror.com/binaries/git-for-windows/v2/Git.exe',
      'https://cdn.npmmirror.com:8443/binaries/git-for-windows/v2/Git.exe',
      'https://user:secret@cdn.npmmirror.com/binaries/git-for-windows/v2/Git.exe',
      `${directory}Git.exe#top`,
      `${directory}Git.exe?sig=1`,
      'https://npmmirror.com/mirrors/git-for-windows/../node/x.exe',
      'https://github.com/attacker/git/releases/download/v1/Git.exe',
      'https://cdn.npmmirror.com.evil.example/binaries/git-for-windows/v2/Git.exe',
    ]) {
      const calls: string[] = []
      const fetch = vi.fn(async (url: string) => {
        calls.push(url)
        return url === mirror.url ? redirectResponse(url, location) : streamResponse(Buffer.alloc(0), url, 404)
      })
      const deps = dependencies({ fetch: fetch as unknown as typeof globalThis.fetch })

      await expect(installGitRuntimeWith('x64', { networkRegion: 'mainland-china', temporaryDirectoryMode: 'same-user', environment: userEnvironment }, deps), location)
        .rejects.toThrow(/^Git 安装失败。国内镜像：Git 安装包下载跳转到了未经批准的地址；Git 官方源：HTTP 404$/)
      expect(calls.filter((url) => url !== mirror.url && !url.startsWith('https://github.com/git-for-windows/'))).toEqual([])
    }
  })

  it('stops a redirect loop, a redirect without a target and an endless chain in the words customers already see', async () => {
    const [mirror] = gitRuntimeDownloadSources('mainland-china', 'x64')
    const cdn = mirror.url.replace('https://npmmirror.com/mirrors/', 'https://cdn.npmmirror.com/binaries/')
    const hop = (index: number) => `https://cdn.npmmirror.com/binaries/git-for-windows/hop-${index}.exe`
    const cases: Array<[string, (url: string, calls: string[]) => Response, number]> = [
      ['Git 安装包下载发生了循环跳转', (url) => redirectResponse(url, url === mirror.url ? cdn : mirror.url), 2],
      ['Git 安装包下载跳转缺少目标地址', (url) => {
        const response = new Response(null, { status: 302 })
        Object.defineProperty(response, 'url', { value: url })
        return response
      }, 1],
      ['Git 安装包下载跳转次数过多', (url, calls) => redirectResponse(url, hop(calls.length)), 6],
    ]
    for (const [message, answer, mirrorCalls] of cases) {
      const calls: string[] = []
      const fetch = vi.fn(async (url: string, _init?: RequestInit) => {
        if (url.startsWith('https://github.com/')) return streamResponse(Buffer.alloc(0), url, 404)
        calls.push(url)
        return answer(url, calls)
      })
      const deps = dependencies({ fetch: fetch as unknown as typeof globalThis.fetch })

      await expect(installGitRuntimeWith('x64', { networkRegion: 'mainland-china', temporaryDirectoryMode: 'same-user', environment: userEnvironment }, deps))
        .rejects.toThrow(`Git 安装失败。国内镜像：${message}；Git 官方源：HTTP 404`)
      expect(calls).toHaveLength(mirrorCalls)
      expect(fetch.mock.calls.every(([, init]) => init?.redirect === 'manual')).toBe(true)
    }
  })

  it('follows five redirects and installs, including the GitHub release-asset hop with its signed query', async () => {
    const body = installerBytes(5)
    const digest = createHash('sha256').update(body).digest('hex')
    const [, official] = gitRuntimeDownloadSources('mainland-china', 'x64')
    const asset = 'https://release-assets.githubusercontent.com/github-production-release-asset/1?sp=r&sig=a%2Bb'
    const hop = (index: number) => `https://cdn.npmmirror.com/binaries/git-for-windows/hop-${index}.exe`
    const calls: string[] = []
    const fetch = vi.fn(async (url: string) => {
      calls.push(url)
      if (url === official.url) return redirectResponse(url, asset)
      if (url === asset) return streamResponse(body, url)
      const index = url.startsWith(hop(0).slice(0, -5)) ? Number(url.slice(url.lastIndexOf('-') + 1, -4)) : 0
      return index < 5 ? redirectResponse(url, hop(index + 1)) : streamResponse(body, url)
    })
    const deps = dependencies({ fetch: fetch as unknown as typeof globalThis.fetch, expectedSha256: () => digest })

    const result = await installGitRuntimeWith('x64', { networkRegion: 'mainland-china', temporaryDirectoryMode: 'same-user', environment: userEnvironment }, deps)
    expect(result.source).toBe('npmmirror')
    expect(calls).toHaveLength(6)

    calls.length = 0
    const officialFirst = await installGitRuntimeWith('x64', { networkRegion: 'outside-mainland-china', temporaryDirectoryMode: 'same-user', environment: userEnvironment }, deps)
    expect(officialFirst.source).toBe('official')
    expect(calls).toEqual([official.url, asset])
  })

  it('refuses bytes reported from anywhere but the hop it asked for and accepts the same hop spelled differently', async () => {
    const body = installerBytes(6)
    const digest = createHash('sha256').update(body).digest('hex')
    const [mirror] = gitRuntimeDownloadSources('mainland-china', 'x64')
    const reporting = (reported: string) => vi.fn(async (url: string) => (
      url === mirror.url ? streamResponse(body, reported) : streamResponse(Buffer.alloc(0), url, 404)
    ))

    await expect(installGitRuntimeWith('x64', { networkRegion: 'mainland-china', temporaryDirectoryMode: 'same-user', environment: userEnvironment }, dependencies({
      fetch: reporting('https://evil.example/Git.exe') as unknown as typeof globalThis.fetch,
      expectedSha256: () => digest,
    }))).rejects.toThrow(/^Git 安装失败。国内镜像：Git 安装包下载跳转到了未经批准的地址；Git 官方源：HTTP 404$/)

    // An approved host is not enough: the bytes must come from the hop that was asked for.
    await expect(installGitRuntimeWith('x64', { networkRegion: 'mainland-china', temporaryDirectoryMode: 'same-user', environment: userEnvironment }, dependencies({
      fetch: reporting(mirror.url.replace('https://npmmirror.com/mirrors/', 'https://cdn.npmmirror.com/binaries/')) as unknown as typeof globalThis.fetch,
      expectedSha256: () => digest,
    }))).rejects.toThrow(/^Git 安装失败。国内镜像：Git 安装包下载跳转到了未经批准的地址；Git 官方源：HTTP 404$/)

    const spelled = mirror.url.replace('https://npmmirror.com/', 'HTTPS://NPMMIRROR.COM:443/')
    await expect(installGitRuntimeWith('x64', { networkRegion: 'mainland-china', temporaryDirectoryMode: 'same-user', environment: userEnvironment }, dependencies({
      fetch: reporting(spelled) as unknown as typeof globalThis.fetch,
      expectedSha256: () => digest,
    }))).resolves.toMatchObject({ source: 'npmmirror' })
  })
  it('reports the version found after install instead of trusting the installer exit code', async () => {
    const body = installerBytes(4)
    const digest = createHash('sha256').update(body).digest('hex')
    const deps = dependencies({
      fetch: vi.fn(async (url: string) => streamResponse(body, url)) as unknown as typeof globalThis.fetch,
      expectedSha256: () => digest,
    })
    const verifyInstalled = vi.fn(async () => ({ version: '2.55.0' }))
    const events: GitRuntimeInstallProgress[] = []

    const result = await installGitRuntimeWith('x64', {
      networkRegion: 'unknown',
      temporaryDirectoryMode: 'same-user',
      environment: userEnvironment,
      verifyInstalled,
      onProgress: (event) => events.push(event),
    }, deps)

    expect(verifyInstalled).toHaveBeenCalledTimes(1)
    expect(result).toMatchObject({ installed: true, action: 'installed', version: '2.55.0' })
    const phases = events.map((event) => event.phase)
    expect(phases.lastIndexOf('verifying')).toBeGreaterThan(phases.indexOf('installing'))
    expect(phases.at(-1)).toBe('complete')
  })

  it('fails in plain words when the installer exits 0 but Git still cannot be found', async () => {
    const body = installerBytes(5)
    const digest = createHash('sha256').update(body).digest('hex')
    const fetch = vi.fn(async (url: string) => streamResponse(body, url))
    const deps = dependencies({ fetch: fetch as unknown as typeof globalThis.fetch, expectedSha256: () => digest })
    const events: GitRuntimeInstallProgress[] = []

    await expect(installGitRuntimeWith('x64', {
      networkRegion: 'unknown',
      temporaryDirectoryMode: 'same-user',
      environment: userEnvironment,
      verifyInstalled: async () => null,
      onProgress: (event) => events.push(event),
    }, deps)).rejects.toThrow(gitRuntimeMissingAfterInstallMessage)

    // 再换一个源重下重装也一样被拦，所以只装一次。
    expect(deps.plans).toHaveLength(1)
    expect(events.some((event) => event.phase === 'complete')).toBe(false)
    expect(events.at(-1)).toMatchObject({ phase: 'error', message: gitRuntimeMissingAfterInstallMessage })
    expect(gitRuntimeMissingAfterInstallMessage).not.toMatch(/PowerShell|bash|PATH|环境变量/)
  })

  it('treats a failing recheck the same as Git not being found', async () => {
    const body = installerBytes(6)
    const digest = createHash('sha256').update(body).digest('hex')
    const deps = dependencies({
      fetch: vi.fn(async (url: string) => streamResponse(body, url)) as unknown as typeof globalThis.fetch,
      expectedSha256: () => digest,
    })

    await expect(installGitRuntimeWith('x64', {
      networkRegion: 'unknown',
      temporaryDirectoryMode: 'same-user',
      environment: userEnvironment,
      verifyInstalled: async () => { throw new Error('probe crashed') },
    }, deps)).rejects.toThrow(gitRuntimeMissingAfterInstallMessage)
  })
})

// 深查 D-1：以前从开始就掐着 10 分钟，慢网下 Git 续多少次都白搭，到点整份作废、换源从 0 开始。
// 现在和 Node.js 一样，3 分钟没进展才停，30 分钟兜底。
describe('Git download deadline', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  function countReported(server: SlowPackageServer): (event: GitRuntimeInstallProgress) => void {
    return (event) => {
      if (event.phase === 'downloading' && event.transferredBytes !== undefined) server.reported()
    }
  }

  it('finishes a slow but steady mirror download that takes longer than ten minutes', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] })
    const body = installerBytes(8)
    const digest = createHash('sha256').update(body).digest('hex')
    const server = createSlowPackageServer()
    // 21 chunks of 1 MB, one every 40 seconds: 14 minutes.
    const fetch = vi.fn(async (url: string) => server.respond(url, body.byteLength, 8, 1024 * 1024))
    const deps = dependencies({
      fetch: fetch as unknown as typeof globalThis.fetch,
      expectedSha256: () => digest,
      waitBeforeResume: async () => undefined,
    })
    const startedAt = Date.now()

    const result = await server.drive(installGitRuntimeWith('x64', {
      networkRegion: 'mainland-china',
      temporaryDirectoryMode: 'same-user',
      environment: userEnvironment,
      onProgress: countReported(server),
    }, deps))

    expect(Date.now() - startedAt).toBeGreaterThan(10 * 60_000)
    expect(result.source).toBe('npmmirror')
    expect(server.downloads).toHaveLength(1)
    expect(deps.plans).toHaveLength(1)
  })

  it('still gives up on each source at the ceiling, in the words customers already see', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] })
    const server = createSlowPackageServer()
    // At 64 KB every 40 seconds this would need far longer than the ceiling to finish.
    const fetch = vi.fn(async (url: string) => server.respond(url, 100 * 1024 * 1024, 9, 64 * 1024))
    const deps = dependencies({ fetch: fetch as unknown as typeof globalThis.fetch, waitBeforeResume: async () => undefined })
    const startedAt = Date.now()

    await expect(server.drive(installGitRuntimeWith('x64', {
      networkRegion: 'mainland-china',
      temporaryDirectoryMode: 'same-user',
      environment: userEnvironment,
      onProgress: countReported(server),
    }, deps))).rejects.toThrow(/^Git 安装失败。国内镜像：下载超时；Git 官方源：下载超时$/)

    // Each source gets its own full window: the second one starts when the first gives up.
    const elapsed = Date.now() - startedAt
    expect(elapsed).toBeGreaterThanOrEqual(2 * downloadCeilingMs)
    expect(elapsed).toBeLessThan(2 * downloadCeilingMs + slowChunkEveryMs)
    expect(server.downloads).toHaveLength(2)
    expect(server.downloads.every((download) => download.reported > 0)).toBe(true)
    expect(deps.plans).toEqual([])
  })
})
