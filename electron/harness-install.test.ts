import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { describeInstallFailure } from './agents/install-progress'
import * as bounded from './bounded-file'
import * as cliInstall from './cli-install-service'
import * as commands from './command-runner'
import { installMinimumFreeBytes } from './disk-space'
import { subprocessDownloadProxyEnvironment } from './download-proxy'
import { classifyInstallFailure } from './first-run/install-failure'
import * as managedPaths from './managed-cli-paths'
import * as managedTrust from './managed-path-trust'
import * as localData from './safe-local-data'
import * as trustedTemp from './trusted-temp'
import * as elevation from './windows-elevation'
import { resolveWindowsSystemRoot } from './windows-system-root'
import {
  assertHarnessDiskSpace,
  assertOfficialHarnessLock,
  countHarnessDownloads,
  createHarnessDownloadMeter,
  ensureHarnessInstallation,
  inspectHarnessInstallation,
  resolveHarnessNpmCli,
  type HarnessInstallOptions,
} from './harness-install'

const version = '0.3.0-rc.4'
const name = '@deepseek-ai/dsh'
const integrity = 'sha512-oFCpk2UMNSwwVECCq7HIbOD7zwg7z9CXkaDKXhUd00AdsE7fG6WFd4P32AN+qmO+uwvloK5QqHMReu1823p37Q=='
const release = { name, version, dist: { integrity } }
const tarball = 'https://registry.npmjs.org/@deepseek-ai/dsh/-/dsh-0.3.0-rc.4.tgz'
const fakeEntrypoint = 'test entry only'
const fakeDigest = createHash('sha256').update(fakeEntrypoint).digest('hex')
const pinned: Record<string, string> = {
  'dsh/lib/bin.js': 'd35e3bd512c438ff509e4b0d0a39fc63d07076d340ea9d6a2a848c3a7c7e74ce',
  'dsh/lib/bin-W6I3O0EG.js': '2bd4d727edb90f1cd333a524685292ef1c7a874986bbd0543deb984e3d0d7002',
  'dsh-acp-app/lib/index.js': '814b0fe8f32468f50a24ef35bdf69a8399c6a6de2bb7750930497a8fa6fb9227',
  'dsh/lib/profile-boot.js': 'efa76c2a5a607adf80264a627fce1c2778569420c4035dd1a8d7ee27712f30fb',
  'dsh/lib/profile-boot-CNviJeja.js': '7c882bae3a49075290d18406abaad00e1a4ac8c4225c610db4028d51aada4a81',
  'dsh-acp-app/cordis.patch.yml': 'b2191971be86e253c4a53b27aaa5951a36b31721abad4fbd2e06352f2898cfa0',
  'dsh-acp/lib/index.js': '724a2e3858eb7c89be61f83e2f93d746e8174e5a0304f8501f6ba9d815281289',
  'dsh-app-boot/lib/index.js': '97f6fdd5beb6eaa9765ed113c090ce3385f23e0891748ea167237cd9799efbfe',
}
const directories: string[] = []

beforeEach(() => {
  // Never probe a proxy configured on the machine running the tests.
  for (const key of Object.keys(process.env)) {
    if (/^((https?|all|no)_proxy|node_use_system_ca)$/i.test(key)) vi.stubEnv(key, undefined)
  }
})

afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  await Promise.all(directories.splice(0).map((dir) => fs.promises.rm(dir, { recursive: true, force: true })))
})

async function fixture() {
  const root = await fs.promises.realpath(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'xm-harness-')))
  directories.push(root)
  const node = path.join(root, 'bin', process.platform === 'win32' ? 'node.exe' : 'node')
  const npm = path.join(root, process.platform === 'win32' ? 'bin' : 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js')
  for (const target of [node, npm]) {
    await fs.promises.mkdir(path.dirname(target), { recursive: true })
    await fs.promises.writeFile(target, 'not executable', { mode: 0o700 })
  }
  // On POSIX the fixture lives below a shared temp directory. Production roots must pass the real trust check.
  vi.spyOn(commands, 'isTrustedHighIntegrityExecutable').mockReturnValue(true)
  const digest = bounded.readBoundedFileDigest
  vi.spyOn(bounded, 'readBoundedFileDigest').mockImplementation(async (...args) => {
    const result = await digest(...args)
    const relative = args[0].split(path.sep).join('/').split('/node_modules/@deepseek-ai/').at(-1)!
    if (result.sha256 === fakeDigest && pinned[relative]) {
      return { ...result, sha256: pinned[relative] }
    }
    return result
  })
  const packages: Record<string, unknown> = {
    '': { dependencies: { [name]: version } },
    [`node_modules/${name}`]: { version, integrity, resolved: tarball },
    [`node_modules/${name}-acp-app`]: {
      version,
      integrity: 'sha512-LA9GQErmaierGtPlxqDNz2vNoSw5cEBltIzALYOMGzTP3N35IPnHpZUWftbS5H1d2V8pk/udn6yx1IE3NMQrSQ==',
      resolved: `https://registry.npmjs.org/@deepseek-ai/dsh-acp-app/-/dsh-acp-app-${version}.tgz`,
    },
    'node_modules/@deepseek-ai/dsh-acp': {
      version,
      integrity: 'sha512-7nlR0P2lRMwozoZqDziDDxrwBbcSOV1t3LpolBMsLC5lboyA5ysMjnJbHxtWLuOdTacUxbOD31NgkhAUIhp9pA==',
      resolved: `https://registry.npmjs.org/@deepseek-ai/dsh-acp/-/dsh-acp-${version}.tgz`,
    },
    'node_modules/@deepseek-ai/dsh-app-boot': {
      version,
      integrity: 'sha512-omNGDt9ASG++NbKPl1/lavpeHuQiipQwCWl/e3ZGgjb0Fx0aULRKVYwNX179Cpn5oGT+ObiVickEx+d9xqvWfQ==',
      resolved: `https://registry.npmjs.org/@deepseek-ai/dsh-app-boot/-/dsh-app-boot-${version}.tgz`,
    },
  }
  const fetchMetadata = vi.fn<typeof fetch>(async () => Response.json(release))
  const execute = vi.fn<typeof commands.runCommand>(async (spec, options) => {
    const cwd = options!.cwd!
    if (spec.argv[1] === 'install') {
      await fs.promises.writeFile(path.join(cwd, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages }))
    } else if (spec.argv[1] === 'ci') {
      const pkg = path.join(cwd, 'node_modules', name)
      await fs.promises.mkdir(path.join(pkg, 'lib'), { recursive: true })
      await fs.promises.writeFile(path.join(pkg, 'package.json'), JSON.stringify({ name, version, bin: { dsh: 'lib/bin.js' } }))
      for (const relative of Object.keys(pinned)) {
        const file = path.join(path.dirname(pkg), relative)
        await fs.promises.mkdir(path.dirname(file), { recursive: true })
        await fs.promises.writeFile(file, fakeEntrypoint)
      }
    }
    return {
      executable: spec.executable, argv: [...spec.argv], exitCode: 0, signal: null,
      stderr: '', stdout: 'v24.22.3\n', outputBytes: 10, durationMs: 1,
    }
  })
  const options: HarnessInstallOptions = {
    userDataDirectory: path.join(root, 'app data'),
    windowsExecutionMode: 'same-user',
    nodeExecutable: node,
    registryMetadataFetch: fetchMetadata,
    executeCommand: execute,
    probeLoopbackProxy: async () => false,
  }
  return { options, node, npm, execute, fetchMetadata, packages }
}

// What the runner really throws: the sentence names only the exit code, npm's own words are in stderr.
function commandError(stderr: string, code: commands.CommandErrorCode = 'EXIT_NON_ZERO', message = '命令执行失败（退出码 1）：node.exe') {
  return new commands.CommandRunnerError(message, {
    code, executable: 'node.exe', argv: [], exitCode: code === 'EXIT_NON_ZERO' ? 1 : null, signal: null, stdout: '', stderr, outputBytes: 0, maxOutputBytes: 0, durationMs: 0,
  })
}

/** Fails the first `npm ci`, or every one of them, and tells which source each of them used. */
async function failingDownload(failures: readonly (() => unknown)[], beforeFailure?: (stage: string) => Promise<void>) {
  const installation = await fixture()
  const { execute } = installation
  const original = execute.getMockImplementation()!
  const sources: string[] = []
  execute.mockImplementation(async (spec, run) => {
    if (spec.argv[1] !== 'ci') return original(spec, run)
    sources.push(spec.argv.find((arg) => arg.startsWith('--registry='))!.slice('--registry='.length))
    const fail = failures[sources.length - 1]
    if (!fail) return original(spec, run)
    await beforeFailure?.(run!.cwd!)
    throw fail()
  })
  return { ...installation, sources, options: { ...installation.options, networkRegion: 'mainland-china' as const } }
}

const mirror = 'https://registry.npmmirror.com'
const official = 'https://registry.npmjs.org'

describe('official DeepSeek Harness installation', () => {
  it('checks the private install volume, allowing exactly the minimum and an unknown reading', async () => {
    const { options } = await fixture()
    const root = path.join(options.userDataDirectory, 'harness', 'dsh')
    const reading = { measuredPath: root, availableBytes: installMinimumFreeBytes, totalBytes: 8 * installMinimumFreeBytes, deviceId: 1 }
    const probe = vi.fn(async () => reading)
    await expect(assertHarnessDiskSpace(options, probe)).resolves.toBeUndefined()
    expect(probe).toHaveBeenCalledWith(root)
    await expect(assertHarnessDiskSpace(options, async () => null)).resolves.toBeUndefined()
    await expect(assertHarnessDiskSpace(options, async () => ({ ...reading, availableBytes: installMinimumFreeBytes - 1 })))
      .rejects.toThrow(/空间不足.*至少需要 1\.0 GB/)
    expect(fs.existsSync(root)).toBe(false)
  })

  it('installs only the pinned chat package with the selected Node and isolated npm settings, then reuses it offline', async () => {
    vi.stubEnv('NODE_OPTIONS', '--require=untrusted')
    vi.stubEnv('NPM_CONFIG_USERCONFIG', 'customer-npmrc')
    vi.stubEnv('DEEPSEEK_API_KEY', 'customer-key')
    vi.stubEnv('DSH_HOME', 'customer-home')
    const { options, node, npm, execute, fetchMetadata } = await fixture()
    expect(await inspectHarnessInstallation(options)).toBeNull()
    expect(fs.existsSync(options.userDataDirectory)).toBe(false)
    const result = await ensureHarnessInstallation(options)
    expect(result.version).toBe(version)
    expect(result.entrypoint).toBe(path.join(options.userDataDirectory, 'harness', 'dsh', version, 'node_modules', name, 'lib', 'bin.js'))
    expect(fetchMetadata).toHaveBeenCalledTimes(1)
    expect(decodeURIComponent(String(fetchMetadata.mock.calls[0][0]))).toBe(`https://registry.npmjs.org/${name}/${version}`)
    expect(fetchMetadata.mock.calls[0][1]).toMatchObject({ redirect: 'error' })
    expect(execute.mock.calls.map(([spec]) => spec.argv[1] ?? spec.argv[0])).toEqual(['--version', 'install', 'ci'])
    for (const [spec, run] of execute.mock.calls) {
      expect(spec.executable).toBe(node)
      expect(run?.env).toBeDefined()
      expect(JSON.stringify(run?.env)).not.toMatch(/customer-|untrusted/)
      if (spec.argv[0] === '--version') continue
      expect(spec.argv[0]).toBe(npm)
      expect(spec.argv).toEqual(expect.arrayContaining([
        '--ignore-scripts', '--bin-links=false',
        spec.argv[1] === 'install' ? '--registry=https://registry.npmjs.org' : '--registry=https://registry.npmmirror.com',
        '--allow-directory=none', '--allow-file=none', '--allow-git=none', '--allow-remote=none',
        expect.stringMatching(/^--userconfig=/), expect.stringMatching(/^--globalconfig=/), expect.stringMatching(/^--cache=/),
      ]))
      expect(spec.argv).not.toContain('--global')
      expect(spec.argv).not.toContain('-g')
      expect(fs.existsSync(run!.cwd!)).toBe(false)
    }
    expect(execute.mock.calls[1][0].argv).toContain('--package-lock-only')
    const root = path.join(options.userDataDirectory, 'harness', 'dsh', version)
    expect(JSON.parse(await fs.promises.readFile(path.join(root, 'package.json'), 'utf8')).dependencies).toEqual({ [name]: version })
    expect(await inspectHarnessInstallation(options)).toEqual(result)
    expect(await ensureHarnessInstallation(options)).toEqual(result)
    expect(fetchMetadata).toHaveBeenCalledTimes(1)
    expect(execute.mock.calls.filter(([spec]) => spec.argv.includes('ci'))).toHaveLength(1)
  })

  it('uses the same live proxy and system roots for npm resolution and both download attempts only', async () => {
    vi.stubEnv('HTTPS_PROXY', 'http://127.0.0.1:7090')
    const { options, execute, node } = await failingDownload([() => commandError('npm error code ETIMEDOUT\n')])
    const proxy = subprocessDownloadProxyEnvironment({ scheme: 'http', host: '127.0.0.1', port: 7890 })
    const resolveSubprocessProxyEnvironment = vi.fn(async () => ({
      ...proxy, PATH: 'untrusted', HOME: 'untrusted', NODE_OPTIONS: 'untrusted', npm_config_registry: 'untrusted',
      NODE_USE_SYSTEM_CA: '0', NODE_TLS_REJECT_UNAUTHORIZED: '0',
    }))
    const probeLoopbackProxy = vi.fn(async ({ port }: { port: number }) => port === 7890)
    const install = { ...options, resolveSubprocessProxyEnvironment, probeLoopbackProxy }
    await ensureHarnessInstallation(install)
    await ensureHarnessInstallation(install)
    expect(resolveSubprocessProxyEnvironment).toHaveBeenCalledOnce()
    expect(probeLoopbackProxy).toHaveBeenCalledWith({ host: '127.0.0.1', port: 7890 })
    expect(execute.mock.calls.map(([spec]) => spec.argv[1] ?? spec.argv[0])).toEqual(['--version', 'install', 'ci', 'ci', '--version'])
    for (const [spec, run] of execute.mock.calls) {
      const env = run!.env!
      if (spec.argv[0] === '--version') {
        expect(env.HTTPS_PROXY).toBeUndefined()
        expect(env.NODE_USE_SYSTEM_CA).toBeUndefined()
        continue
      }
      expect(env).toMatchObject({ ...proxy, NODE_USE_SYSTEM_CA: '1', PATH: path.dirname(node), HOME: path.dirname(run!.cwd!) })
      if (process.platform === 'win32') {
        expect(env).toMatchObject({ SystemRoot: resolveWindowsSystemRoot(), WINDIR: resolveWindowsSystemRoot() })
      }
      expect(env.NODE_OPTIONS).toBeUndefined()
      expect(env.npm_config_registry).toBeUndefined()
      expect(env.NODE_TLS_REJECT_UNAUTHORIZED).toBeUndefined()
    }
  })

  it.each(['closed', 'unavailable', 'unresponsive'])('keeps the working inherited proxy and certificate opt-out when the system proxy is %s', async (state) => {
    vi.stubEnv('HTTPS_PROXY', 'http://127.0.0.1:7080')
    vi.stubEnv('ALL_PROXY', 'http://127.0.0.1:7090')
    vi.stubEnv('NODE_USE_SYSTEM_CA', '0')
    const { options, execute } = await fixture()
    await ensureHarnessInstallation({
      ...options,
      resolveSubprocessProxyEnvironment: async () => {
        if (state === 'unavailable') throw new Error('proxy unavailable')
        if (state === 'unresponsive') return new Promise<never>(() => {})
        return subprocessDownloadProxyEnvironment({ scheme: 'http', host: '127.0.0.1', port: 7890 })
      },
      probeLoopbackProxy: async ({ port }) => port === 7080,
    })
    for (const [, run] of execute.mock.calls.slice(1)) {
      expect(run?.env).toMatchObject({ HTTPS_PROXY: 'http://127.0.0.1:7080', NODE_USE_SYSTEM_CA: '0' })
      expect(run?.env?.ALL_PROXY).toBeUndefined()
      expect(run?.env?.https_proxy).toBeUndefined()
    }
  })

  it('stops before starting npm if the account leaves while the proxy lookup is pending', async () => {
    const { options, execute } = await fixture()
    const controller = new AbortController()
    const stop = new Error('account changed')
    await expect(ensureHarnessInstallation({
      ...options,
      signal: controller.signal,
      resolveSubprocessProxyEnvironment: () => {
        setImmediate(() => controller.abort(stop))
        return new Promise<never>(() => {})
      },
    })).rejects.toBe(stop)
    expect(execute.mock.calls.map(([spec]) => spec.argv)).toEqual([['--version']])
  })

  it('uses the verified official lock for both downloads and falls back when the mirror times out', async () => {
    const { options, execute } = await fixture()
    const original = execute.getMockImplementation()!
    const locks: string[] = []
    execute.mockImplementation(async (spec, run) => {
      if (spec.argv[1] === 'ci') {
        locks.push(await fs.promises.readFile(path.join(run!.cwd!, 'package-lock.json'), 'utf8'))
        if (locks.length === 1) throw commandError('npm error code ETIMEDOUT\nnpm error network request to https://registry.npmmirror.com/a failed, reason: connect ETIMEDOUT\n')
      }
      return original(spec, run)
    })
    const onStep = vi.fn()
    await ensureHarnessInstallation({ ...options, networkRegion: 'mainland-china', onStep })
    const downloads = execute.mock.calls.map(([spec]) => spec.argv).filter((argv) => argv[1] === 'ci')
    expect(downloads.map((argv) => argv.find((arg) => arg.startsWith('--registry=')))).toEqual([
      '--registry=https://registry.npmmirror.com', '--registry=https://registry.npmjs.org',
    ])
    expect(downloads.every((argv) => argv.includes('--replace-registry-host=always'))).toBe(true)
    expect(locks[0]).toBe(locks[1])
    expect(onStep.mock.calls).toEqual([
      ['manifest', { source: 'npm 官方源' }],
      ['download', { source: '国内 npm 镜像' }],
      ['download', { source: 'npm 官方源' }],
      ['verify'],
      ['replace'],
    ])
  })

  it('reports how many of the listed packages npm really finished downloading', async () => {
    const { options, execute, packages } = await fixture()
    const original = execute.getMockImplementation()!
    const tarballs = Object.values(packages).flatMap((pkg) => (pkg as { resolved?: string }).resolved ?? [])
    execute.mockImplementation(async (spec, run) => {
      if (spec.argv[1] === 'ci') {
        for (const url of [tarballs[0], tarballs[0], tarballs[1]]) run!.onOutput!({ stream: 'stderr', text: `npm http fetch GET 200 ${url} 12ms (cache miss)\n` })
      }
      return original(spec, run)
    })
    const progress: unknown[] = []
    await ensureHarnessInstallation({ ...options, onProgress: (value) => progress.push(value) })
    expect(progress).toEqual([
      { phase: 'downloading', percent: null }, { phase: 'downloading', percent: 25 }, { phase: 'downloading', percent: 50 }, { phase: 'verifying', percent: null },
    ])
  })

  it('keeps the reason of a failed download readable instead of burying it under the download log', async () => {
    const { options, execute } = await fixture()
    const original = execute.getMockImplementation()!
    execute.mockImplementation(async (spec, run) => {
      if (spec.argv[1] !== 'ci') return original(spec, run)
      throw commandError(`${'npm http fetch GET 200 https://registry.npmjs.org/a/-/a-1.0.0.tgz 1ms (cache miss)\n'.repeat(200)}npm error code ENOSPC\n`)
    })
    const error = await ensureHarnessInstallation(options).catch((reason: unknown) => reason) as Error
    expect(error.message).toBe('DeepSeek Harness 安装失败：国内 npm 镜像：磁盘空间不足（错误码 ENOSPC）。')
    expect(JSON.stringify([error.cause, (error.cause as Error).cause])).not.toContain('npm http fetch')
  })

  // npm's own words, as version 11.21.3 printed them for these failures of a local test registry. Only ENOTFOUND is written by hand.
  it.each([
    ['an address that does not resolve', () => commandError('npm error code ENOTFOUND\nnpm error syscall getaddrinfo\nnpm error errno ENOTFOUND\nnpm error network request to https://registry.npmmirror.com/a/-/a-1.0.0.tgz failed, reason: getaddrinfo ENOTFOUND registry.npmmirror.com\n')],
    ['a refused connection', () => commandError('npm error code ECONNREFUSED\nnpm error syscall connect\nnpm error errno ECONNREFUSED\nnpm error FetchError: request to https://registry.npmmirror.com/a/-/a-1.0.0.tgz failed, reason: connect ECONNREFUSED 127.0.0.1:9\n')],
    ['a connection cut halfway', () => commandError('npm error code ECONNRESET\nnpm error network aborted\nnpm error network This is a problem related to network connectivity.\n')],
    ['a network that cannot be reached', () => commandError('npm error code ENETUNREACH\nnpm error syscall connect\nnpm error FetchError: request to https://registry.npmmirror.com/a/-/a-1.0.0.tgz failed, reason: connect ENETUNREACH 104.16.0.1:443\n')],
    ['a host that cannot be reached', () => commandError('npm error code EHOSTUNREACH\nnpm error syscall connect\nnpm error FetchError: request to https://registry.npmmirror.com/a/-/a-1.0.0.tgz failed, reason: connect EHOSTUNREACH 104.16.0.1:443\n')],
    ['a connection closed while writing', () => commandError('npm error code EPIPE\nnpm error syscall write\nnpm error write EPIPE\n')],
    ['an answer that ends too early', () => commandError('npm error code ERR_STREAM_PREMATURE_CLOSE\nnpm error Invalid response body while trying to fetch https://registry.npmmirror.com/a: Premature close\n')],
    ['a source that does not answer', () => commandError('npm error code FETCH_ERROR\nnpm error errno FETCH_ERROR\nnpm error network timeout at: https://registry.npmmirror.com/a/-/a-1.0.0.tgz\n')],
    ['a package the source lacks', () => commandError('npm error code E404\nnpm error 404 Not Found - GET https://registry.npmmirror.com/a/-/a-1.0.0.tgz\n')],
    ['too many requests', () => commandError('npm error code E429\nnpm error 429 Too Many Requests - GET https://registry.npmmirror.com/a/-/a-1.0.0.tgz\n')],
    ['a source out of service', () => commandError('npm error code E503\nnpm error 503 Service Unavailable - GET https://registry.npmmirror.com/a/-/a-1.0.0.tgz\n')],
    ['an error of the gateway in front of it', () => commandError('npm error code E520\nnpm error 520 unknown - GET https://registry.npmmirror.com/a/-/a-1.0.0.tgz\n')],
    ['the time limit of the whole command', () => commandError('', 'TIMED_OUT', '命令执行时间过长，已中止：node.exe')],
  ])('goes to the other source after %s', async (_name, fail) => {
    const { options, sources } = await failingDownload([fail])
    await ensureHarnessInstallation(options)
    expect(sources).toEqual([mirror, official])
  })

  it.each([
    ['a file that fails its checksum', () => commandError('npm error code EINTEGRITY\nnpm error sha512-a/E503+b== integrity checksum failed when using sha512: wanted sha512-a/E503+b== but got sha512-c==. (60 bytes)\n'), '下载的文件未通过校验，已丢弃（错误码 EINTEGRITY）'],
    ['a full disk', () => commandError('npm error code ENOSPC\nnpm error syscall write\nnpm error ENOSPC: no space left on device, write\n'), '磁盘空间不足（错误码 ENOSPC）'],
    ['a folder that cannot be written', () => commandError('npm error code EPERM\nnpm error syscall open\nnpm error EPERM: operation not permitted\n'), '安装目录拒绝访问（错误码 EPERM）'],
    ['a command the safety check stopped', () => commandError('', 'UNSAFE_COMMAND', '出于安全考虑，已阻止运行这条命令：node.exe'), '出于安全考虑，已阻止运行这条命令：node.exe'],
    ['anything npm does not name', () => commandError('npm error Exit handler never called!\n'), 'npm 安装失败'],
  ])('stays with the source after %s, and says why', async (_name, fail, reason) => {
    const { options, sources } = await failingDownload([fail])
    const error = await ensureHarnessInstallation(options).catch((failure: unknown) => failure) as Error
    expect(sources).toEqual([mirror])
    expect(error.message).toContain(reason)
    expect(error.message).not.toContain('退出码')
  })

  it('stops when the list of packages changed, whatever the download said', async () => {
    const reset = () => commandError('npm error code ECONNRESET\nnpm error network aborted\n')
    const { options, sources } = await failingDownload([reset], (stage) => fs.promises.writeFile(path.join(stage, 'package-lock.json'), '{}'))
    await expect(ensureHarnessInstallation(options)).rejects.toThrow('DeepSeek Harness 安装清单发生变化，已停止安装')
    expect(sources).toEqual([mirror])
  })

  it('does not go on with the other source once the customer cancelled', async () => {
    const cancel = new AbortController()
    const { options, sources } = await failingDownload([() => {
      cancel.abort(new Error('客户取消了安装'))
      return commandError('npm error code ECONNRESET\nnpm error network aborted\n', 'ABORTED', '命令已取消：node.exe')
    }])
    await expect(ensureHarnessInstallation({ ...options, signal: cancel.signal })).rejects.toThrow('客户取消了安装')
    expect(sources).toEqual([mirror])
  })

  it('gives up a source that sends nothing for minutes, long before the time limit', async () => {
    const watches: { measured: number; stopped: boolean }[] = []
    vi.spyOn(cliInstall, 'createNpmDownloadStallWatch').mockImplementation((measureBytes) => {
      const watch = { measured: -1, stopped: false }
      const abort = new AbortController()
      // 第一次看的是向官方源要清单，下载从第二次开始。
      const mirrorDownload = watches.push(watch) === 2
      void measureBytes().then((bytes) => {
        watch.measured = bytes
        if (mirrorDownload) abort.abort(new Error('stalled'))
      })
      return { signal: abort.signal, get stalled() { return abort.signal.aborted }, bytes: 0, stop: () => { watch.stopped = true } }
    })
    const { options, execute } = await fixture()
    const original = execute.getMockImplementation()!
    const sources: string[] = []
    execute.mockImplementation(async (spec, run) => {
      if (spec.argv[1] !== 'ci' || sources.push(spec.argv.find((arg) => arg.startsWith('--registry='))!) > 1) return original(spec, run)
      await new Promise((resolve) => run!.signal!.addEventListener('abort', resolve, { once: true }))
      throw commandError('', 'ABORTED', '命令已取消：node.exe')
    })
    await ensureHarnessInstallation({ ...options, networkRegion: 'mainland-china' })
    expect(sources).toEqual([`--registry=${mirror}`, `--registry=${official}`])
    expect(watches).toEqual(Array.from({ length: 3 }, () => ({ measured: expect.any(Number), stopped: true })))
    expect(watches[1].measured).toBeGreaterThan(0)
  })

  it('gives up on the list of packages after minutes of silence too, and asks nobody but the official source for it', async () => {
    const abort = new AbortController()
    const stop = vi.fn()
    vi.spyOn(cliInstall, 'createNpmDownloadStallWatch').mockReturnValue({ signal: abort.signal, get stalled() { return abort.signal.aborted }, bytes: 0, stop })
    const { options, execute } = await fixture()
    const original = execute.getMockImplementation()!
    const asked: string[] = []
    execute.mockImplementation(async (spec, run) => {
      if (!spec.argv.some((arg) => arg.startsWith('--registry='))) return original(spec, run)
      asked.push(`${spec.argv[1]} ${spec.argv.find((arg) => arg.startsWith('--registry='))}`)
      setImmediate(() => abort.abort(new Error('stalled')))
      await new Promise((resolve) => run!.signal!.addEventListener('abort', resolve, { once: true }))
      throw commandError('', 'ABORTED', '命令已取消：node.exe')
    })
    await expect(ensureHarnessInstallation({ ...options, networkRegion: 'mainland-china' })).rejects.toThrow('DeepSeek Harness 安装失败：npm 官方源：下载长时间未完成，已超时中止。')
    expect(asked).toEqual([`install --registry=${official}`])
    expect(stop).toHaveBeenCalled()
  })

  it('says what went wrong with each source when neither works', async () => {
    const { options, sources } = await failingDownload([
      () => commandError('npm error code ECONNRESET\nnpm error network aborted\n'),
      () => commandError('', 'TIMED_OUT', '命令执行时间过长，已中止：node.exe'),
    ])
    const error = await ensureHarnessInstallation(options).catch((failure: unknown) => failure) as Error
    expect(sources).toEqual([mirror, official])
    expect(error.message).toBe('DeepSeek Harness 安装失败：国内 npm 镜像：与下载源的连接已中断；npm 官方源：下载长时间未完成，已超时中止（错误码 ECONNRESET）。')
  })

  it('says why the list of packages could not be read either', async () => {
    const { options, execute } = await fixture()
    const original = execute.getMockImplementation()!
    execute.mockImplementation(async (spec, run) => {
      if (spec.argv[1] === 'install') throw commandError('npm error code ENOTFOUND\nnpm error network request to https://registry.npmjs.org/a failed\n')
      return original(spec, run)
    })
    await expect(ensureHarnessInstallation(options)).rejects.toThrow('DeepSeek Harness 安装失败：npm 官方源：无法解析下载源地址（错误码 ENOTFOUND）。')
  })

  it('counts each package once, across split lines and a second source, and never goes back', () => {
    const shown: number[] = []
    const startAttempt = createHarnessDownloadMeter(4, (percent) => shown.push(percent))
    const line = (id: number) => `npm http fetch GET 200 https://cdn.example/p${id}/p${id}-1.0.0.tgz 5ms (cache miss)\n`
    const first = startAttempt()
    first(line(1).slice(0, 30))
    first(line(1).slice(30) + line(1) + 'npm http fetch GET 503 https://cdn.example/p2/p2-1.0.0.tgz 5ms\nnpm http fetch GET 200 https://cdn.example/p2 5ms\n')
    first(line(2))
    // npm takes what the first source delivered from its cache and does not name it again.
    const second = startAttempt()
    second(line(3))
    second(line(4))
    second(line(5))
    expect(shown).toEqual([25, 50, 75, 100])
    createHarnessDownloadMeter(0, () => { throw new Error('nothing to count') })()(line(1))
  })

  it('leaves out packages npm skips on this system', () => {
    const lock = JSON.stringify({ packages: {
      '': {},
      a: { resolved: 'https://registry.npmjs.org/a.tgz' },
      'nested/a': { resolved: 'https://registry.npmjs.org/a.tgz' },
      windows: { resolved: 'https://registry.npmjs.org/w.tgz', os: ['win32'], cpu: ['x64', 'arm64'] },
      mac: { resolved: 'https://registry.npmjs.org/m.tgz', os: ['darwin'] },
      'not-windows': { resolved: 'https://registry.npmjs.org/n.tgz', os: ['!win32'] },
    } })
    expect(countHarnessDownloads(lock, 'win32', 'x64')).toBe(2)
    expect(countHarnessDownloads(lock, 'win32', 'ia32')).toBe(1)
    expect(countHarnessDownloads(lock, 'darwin', 'arm64')).toBe(3)
  })

  it('uses the official registry first outside mainland China and stops on integrity failure', async () => {
    const { options, execute } = await fixture()
    const original = execute.getMockImplementation()!
    execute.mockImplementation(async (spec, run) => {
      if (spec.argv[1] === 'ci') throw new Error('EINTEGRITY')
      return original(spec, run)
    })
    await expect(ensureHarnessInstallation({ ...options, networkRegion: 'outside-mainland-china' })).rejects.toThrow()
    expect(execute.mock.calls).toHaveLength(3)
    expect(execute.mock.calls[2][0].argv).toContain('--registry=https://registry.npmjs.org')
    await expect(inspectHarnessInstallation(options)).resolves.toBeNull()
  })

  it('does not report ready if the launcher exists but the ACP session bridge is missing', async () => {
    const { options } = await fixture()
    const { entrypoint } = await ensureHarnessInstallation(options)
    const bridge = path.resolve(path.dirname(entrypoint), '../../dsh-acp/lib/index.js')
    await fs.promises.rm(bridge, { force: true })
    await expect(inspectHarnessInstallation(options)).resolves.toBeNull()
  })

  it('rejects a changed official digest even when its shape is valid', async () => {
    const { options, execute, fetchMetadata } = await fixture()
    fetchMetadata.mockResolvedValueOnce(Response.json({ name, version, dist: { integrity: `sha512-${Buffer.alloc(64).toString('base64')}` } }))
    const installation = ensureHarnessInstallation(options)
    await expect(installation).rejects.toThrow('DeepSeek Harness 官方安装包校验失败，已停止安装')
    const error = await installation.catch((caught: unknown) => caught)
    expect(fetchMetadata).toHaveBeenCalledOnce()
    expect(execute.mock.calls.map(([spec]) => spec.argv)).toEqual([['--version']])
    expect(await inspectHarnessInstallation(options)).toBeNull()
    expect(classifyInstallFailure(error)).toMatchObject({
      restart: false, kind: 'integrity-or-trust', downloadIssue: 'content-mismatch', message: expect.stringContaining('下载内容不符'),
    })
    expect(describeInstallFailure(error, 'install', { kind: 'deepseek' })).toMatchObject({
      reason: 'integrity-or-trust', downloadIssue: 'content-mismatch', detail: expect.stringContaining('下载内容不符'),
    })
  })

  it('rejects arbitrary substitutions in a transitive tarball URL with random inputs', async () => {
    const { packages } = await fixture()
    const resolved = 'https://registry.npmjs.org/example/-/example-1.0.0.tgz'
    const lock = (url: string) => JSON.stringify({ packages: {
      ...packages, 'node_modules/example': { version: '1.0.0', integrity, resolved: url },
    } })
    expect(() => assertOfficialHarnessLock(lock(resolved))).not.toThrow()
    fc.assert(fc.property(fc.string({ minLength: 1 }), fc.integer({ min: 0, max: resolved.length }), (text, offset) => {
      const modified = resolved.slice(0, offset) + text + resolved.slice(offset)
      expect(() => assertOfficialHarnessLock(lock(modified))).toThrow()
    }))
  })

  it.each(['foreign origin', 'different integrity', 'community terminal'])('rejects a lock with %s before npm ci', async (what) => {
    const { options, execute, packages } = await fixture()
    if (what === 'community terminal') {
      packages['node_modules/@deepseek-harness-tui/dsh-tui'] = { version: '1.0.0', integrity, resolved: 'https://registry.npmjs.org/@deepseek-harness-tui/dsh-tui/-/dsh-tui-1.0.0.tgz' }
    } else {
      packages[`node_modules/${name}`] = {
        version, integrity: what === 'different integrity' ? `sha512-${Buffer.alloc(64).toString('base64')}` : integrity,
        resolved: what === 'foreign origin' ? 'https://registry.npmjs.org.evil.test/pkg.tgz' : tarball,
      }
    }
    await expect(ensureHarnessInstallation(options)).rejects.toThrow()
    expect(execute.mock.calls.some(([spec]) => spec.argv.includes('ci'))).toBe(false)
    expect(await inspectHarnessInstallation(options)).toBeNull()
  })

  it('never probes through an entrypoint changed to a hard link, a different script or a redirected bin', async () => {
    const { options, execute } = await fixture()
    const { entrypoint } = await ensureHarnessInstallation(options)
    const manifest = path.join(path.dirname(entrypoint), '..', 'package.json')
    await fs.promises.writeFile(entrypoint, 'changed script')
    expect(await inspectHarnessInstallation(options)).toBeNull()
    await fs.promises.writeFile(entrypoint, fakeEntrypoint)
    const chunk = path.join(path.dirname(entrypoint), 'bin-W6I3O0EG.js')
    await fs.promises.writeFile(chunk, 'tampered implementation')
    expect(await inspectHarnessInstallation(options)).toBeNull()
    await fs.promises.writeFile(chunk, fakeEntrypoint)
    // Simulate the file's real lstat data with a second link. Windows AppContainer forbids link().
    const entryStats = await fs.promises.lstat(entrypoint, { bigint: true })
    const lstat = fs.promises.lstat
    const probe = vi.spyOn(fs.promises, 'lstat').mockImplementation((async (file, flags) => {
      if (file === entrypoint) return Object.assign(entryStats, { nlink: 2n })
      return lstat(file, flags)
    }) as typeof lstat)
    expect(await inspectHarnessInstallation(options)).toBeNull()
    probe.mockRestore()
    await fs.promises.writeFile(manifest, JSON.stringify({ name, version, bin: { dsh: '../other.js' } }))
    expect(await inspectHarnessInstallation(options)).toBeNull()
    expect(execute).toHaveBeenCalledTimes(3)
  })

  it('rejects a relative node path and an unsupported runtime before contacting the registry', async () => {
    const { options, execute, fetchMetadata } = await fixture()
    await expect(ensureHarnessInstallation({ ...options, nodeExecutable: 'node' })).rejects.toThrow('Node.js')
    expect(execute).not.toHaveBeenCalled()
    const command = execute.getMockImplementation()!
    execute.mockImplementationOnce(async (...args) => ({ ...await command(...args), stdout: 'v25.9.0' }))
    await expect(ensureHarnessInstallation(options)).rejects.toThrow('Node.js')
    expect(fetchMetadata).not.toHaveBeenCalled()
  })

  it('rejects an occupied version directory without disturbing unrelated files', async () => {
    const { options, fetchMetadata } = await fixture()
    const active = path.join(options.userDataDirectory, 'harness', 'dsh', version)
    await fs.promises.mkdir(active, { recursive: true })
    const foreign = path.join(active, 'customer.txt')
    await fs.promises.writeFile(foreign, 'customer data')
    await expect(ensureHarnessInstallation(options)).rejects.toThrow('未改动原文件')
    expect(await fs.promises.readFile(foreign, 'utf8')).toBe('customer data')
    expect(fetchMetadata).not.toHaveBeenCalled()
  })

  it('keeps unrelated files in an owned version directory when repairing a damaged entrypoint', async () => {
    const { options, fetchMetadata } = await fixture()
    const { entrypoint } = await ensureHarnessInstallation(options)
    const extra = path.join(options.userDataDirectory, 'harness', 'dsh', version, 'customer.txt')
    await fs.promises.writeFile(extra, 'customer data')
    expect((await inspectHarnessInstallation(options))?.entrypoint).toBe(entrypoint)
    await fs.promises.writeFile(entrypoint, 'needs repair')
    await expect(ensureHarnessInstallation(options)).rejects.toThrow('未改动原文件')
    expect(await fs.promises.readFile(extra, 'utf8')).toBe('customer data')
    expect(await fs.promises.readFile(entrypoint, 'utf8')).toBe('needs repair')
    expect(fetchMetadata).toHaveBeenCalledTimes(1)
  })

  it('reports a missing npm CLI with a repair instruction before fetching anything', async () => {
    const { options, node, npm, fetchMetadata } = await fixture()
    expect(await resolveHarnessNpmCli(node, options)).toBe(npm)
    await fs.promises.unlink(npm)
    await expect(resolveHarnessNpmCli(node, options)).rejects.toThrow(/npm.*重新安装 Node\.js/)
    await expect(ensureHarnessInstallation(options)).rejects.toThrow(/npm.*重新安装 Node\.js/)
    expect(fetchMetadata).not.toHaveBeenCalled()
  })

  it('identifies a timeout checking the local runtime before contacting a registry', async () => {
    const { options, execute, fetchMetadata } = await fixture()
    const timeout = commandError('', 'TIMED_OUT', '命令执行时间过长，已中止：node.exe')
    execute.mockRejectedValueOnce(timeout)
    const error = await ensureHarnessInstallation(options).catch((cause: unknown) => cause)
    expect(classifyInstallFailure(error)).toEqual({ restart: false, kind: 'runtime-timeout' })
    expect(error).toHaveProperty('cause', timeout)
    expect(execute.mock.calls[0][0].argv).toEqual(['--version'])
    expect(fetchMetadata).not.toHaveBeenCalled()
  })

  it.runIf(process.platform === 'win32').each([
    Object.assign(new Error('PowerShell'), { killed: true, signal: 'SIGTERM' }),
    Object.assign(new Error('PowerShell'), { code: 'ETIMEDOUT' }),
  ])('names an unanswered directory permission check and never continues unverified (%#)', async (timeout) => {
    const { options, execute, fetchMetadata } = await fixture()
    vi.spyOn(commands, 'primeTrustedHighIntegrityExecutable').mockResolvedValue()
    vi.spyOn(managedPaths, 'managedCliRoot').mockReturnValue(options.userDataDirectory)
    vi.spyOn(managedPaths, 'managedProductRoot').mockReturnValue(path.dirname(options.userDataDirectory))
    vi.spyOn(trustedTemp, 'ensureTrustedDirectory').mockRejectedValue(timeout)
    const error = await ensureHarnessInstallation({ ...options, windowsExecutionMode: 'trusted-only' }).catch((cause: unknown) => cause)
    expect(classifyInstallFailure(error)).toEqual({ restart: false, kind: 'permission-timeout' })
    expect(error).toHaveProperty('cause', timeout)
    expect(execute).not.toHaveBeenCalled()
    expect(fetchMetadata).not.toHaveBeenCalled()
  })

  it.each([1, 2])('retries a busy staged lock read #%i without repeating either npm command', async (blocked) => {
    const { options, execute } = await fixture()
    const read = localData.readSafeUtf8File
    let reads = 0
    vi.spyOn(localData, 'readSafeUtf8File').mockImplementation(async (file, ...rest) => {
      if (file.endsWith(path.join('package', 'package-lock.json')) && ++reads === blocked) {
        throw Object.assign(new Error('locked'), { code: 'EBUSY' })
      }
      return read(file, ...rest)
    })
    await expect(ensureHarnessInstallation(options)).resolves.toMatchObject({ version })
    expect(reads).toBe(4) // official, post-download and staged verification, plus the retry
    expect(execute.mock.calls.map(([spec]) => spec.argv[1])).toEqual([undefined, 'install', 'ci'])
  })

  it.each([1, 2])('retries busy ownership check #%i after downloading a repair', async (blocked) => {
    const { options, execute } = await fixture()
    const installed = await ensureHarnessInstallation(options)
    await fs.promises.writeFile(installed.entrypoint, 'needs repair')
    execute.mockClear()
    const manifest = path.join(options.userDataDirectory, 'harness', 'dsh', version, 'package.json')
    const read = localData.readSafeUtf8File
    let checks = 0
    vi.spyOn(localData, 'readSafeUtf8File').mockImplementation(async (file, ...rest) => {
      if (file === manifest && execute.mock.calls.some(([spec]) => spec.argv[1] === 'ci') && ++checks === blocked) {
        throw Object.assign(new Error('locked'), { code: 'EBUSY' })
      }
      return read(file, ...rest)
    })
    await expect(ensureHarnessInstallation(options)).resolves.toEqual(installed)
    expect(checks).toBe(4) // before swap, immediately before rename, and after promotion, plus the retry
    expect(execute.mock.calls.map(([spec]) => spec.argv[1])).toEqual([undefined, 'install', 'ci'])
    expect(await inspectHarnessInstallation(options)).toEqual(installed)
  })

  it('stops after five locally blocked checks before moving the original directory', async () => {
    const { options, execute } = await fixture()
    const installed = await ensureHarnessInstallation(options)
    await fs.promises.writeFile(installed.entrypoint, 'old version')
    execute.mockClear()
    const manifest = path.join(options.userDataDirectory, 'harness', 'dsh', version, 'package.json')
    const read = localData.readSafeUtf8File
    let checks = 0
    vi.spyOn(localData, 'readSafeUtf8File').mockImplementation(async (file, ...rest) => {
      if (file === manifest && execute.mock.calls.some(([spec]) => spec.argv[1] === 'ci') && ++checks > 1) {
        throw Object.assign(new Error('locked'), { code: 'EPERM' })
      }
      return read(file, ...rest)
    })
    const onStep = vi.fn()
    await expect(ensureHarnessInstallation({ ...options, onStep })).rejects.toMatchObject({ code: 'EPERM' })
    expect(onStep.mock.calls.filter(([step]) => step === 'retry')).toEqual(
      [2, 3, 4, 5].map((attempt) => ['retry', { stage: 'backup', attempt, code: 'EPERM' }]),
    )
    expect(JSON.stringify(onStep.mock.calls)).not.toContain('app data')
    expect(checks).toBe(1 + 5)
    expect(execute.mock.calls.filter(([spec]) => spec.argv[1] === 'ci')).toHaveLength(1)
    expect(await fs.promises.readFile(installed.entrypoint, 'utf8')).toBe('old version')
  })

  it('retries both busy directory moves without another download and still verifies the result', async () => {
    const { options, execute } = await fixture()
    const active = path.join(options.userDataDirectory, 'harness', 'dsh', version)
    const rename = fs.promises.rename
    let backup = 0
    let promote = 0
    vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (from === active && ++backup === 1) throw Object.assign(new Error('busy'), { code: 'EBUSY' })
      if (to === active && ++promote === 1) throw Object.assign(new Error('denied'), { code: 'EPERM' })
      await rename(from, to)
    })
    const onStep = vi.fn()
    const installed = await ensureHarnessInstallation({ ...options, onStep })
    expect([backup, promote]).toEqual([2, 2])
    expect(onStep).toHaveBeenCalledWith('retry', { stage: 'backup', attempt: 2, code: 'EBUSY' })
    expect(onStep).toHaveBeenCalledWith('retry', { stage: 'promote', attempt: 2, code: 'EPERM' })
    expect(execute.mock.calls.filter(([spec]) => spec.argv.includes('ci'))).toHaveLength(1)
    expect(await inspectHarnessInstallation(options)).toEqual(installed)
  })

  it('rechecks a busy file in both locations without repeating the install', async () => {
    const { options, execute } = await fixture()
    const active = path.join(options.userDataDirectory, 'harness', 'dsh', version)
    const digest = vi.mocked(bounded.readBoundedFileDigest)
    const read = digest.getMockImplementation()!
    const checks = { staged: 0, active: 0 }
    digest.mockImplementation(async (...args) => {
      if (path.basename(args[0]) === 'bin.js') {
        const location = args[0].startsWith(active + path.sep) ? 'active' : 'staged'
        if (++checks[location] === 1) throw Object.assign(new Error('busy'), { code: 'EBUSY' })
      }
      return read(...args)
    })
    const result = await ensureHarnessInstallation(options)
    expect(checks).toEqual({ staged: 2, active: 2 })
    expect(execute.mock.calls.filter(([spec]) => spec.argv.includes('ci'))).toHaveLength(1)
    expect(await inspectHarnessInstallation(options)).toEqual(result)
  })

  it('still rejects a wrong digest on the first successful read after a file lock', async () => {
    const { options } = await fixture()
    const digest = vi.mocked(bounded.readBoundedFileDigest)
    const read = digest.getMockImplementation()!
    digest.mockRejectedValueOnce(Object.assign(new Error('locked'), { code: 'EACCES' }))
      .mockImplementationOnce(async (...args) => ({ ...await read(...args), sha256: fakeDigest }))
    await expect(ensureHarnessInstallation(options)).rejects.toThrow('主程序校验失败')
    expect(digest).toHaveBeenCalledTimes(2)
    expect(await inspectHarnessInstallation(options)).toBeNull()
  })

  it('does not download a replacement just because an existing file is briefly in use', async () => {
    const { options, fetchMetadata } = await fixture()
    const installed = await ensureHarnessInstallation(options)
    vi.mocked(bounded.readBoundedFileDigest).mockRejectedValueOnce(Object.assign(new Error('locked'), { code: 'EBUSY' }))
    await expect(ensureHarnessInstallation(options)).resolves.toEqual(installed)
    expect(fetchMetadata).toHaveBeenCalledTimes(1)
  })

  it.each([['EBUSY', 5], ['ENOSPC', 1]] as const)('bounds promotion attempts on %s and restores the old files', async (code, attempts) => {
    const { options } = await fixture()
    const installed = await ensureHarnessInstallation(options)
    await fs.promises.writeFile(installed.entrypoint, 'old contents')
    const rename = fs.promises.rename
    const failure = Object.assign(new Error('rename'), { code })
    let promotions = 0
    let restores = 0
    vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (path.basename(String(from)) === 'package') {
        promotions += 1
        throw failure
      }
      if (path.basename(String(from)) === 'previous-prefix' && ++restores === 1) {
        throw Object.assign(new Error('busy'), { code: 'EACCES' })
      }
      await rename(from, to)
    })
    await expect(ensureHarnessInstallation(options)).rejects.toBe(failure)
    expect([promotions, restores]).toEqual([attempts, 2])
    expect(await fs.promises.readFile(installed.entrypoint, 'utf8')).toBe('old contents')
  })

  it('checks the current directory again if another file appears while waiting for a retry', async () => {
    const { options } = await fixture()
    const active = path.join(options.userDataDirectory, 'harness', 'dsh', version)
    const customer = path.join(active, 'customer.txt')
    const rename = fs.promises.rename
    let attempts = 0
    vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (from === active && ++attempts === 1) {
        await fs.promises.writeFile(customer, 'keep me')
        throw Object.assign(new Error('busy'), { code: 'EBUSY' })
      }
      await rename(from, to)
    })
    await expect(ensureHarnessInstallation(options)).rejects.toThrow('未改动原文件')
    expect(attempts).toBe(1)
    expect(await fs.promises.readFile(customer, 'utf8')).toBe('keep me')
  })

  it('cancels a waiting promotion but still puts back the previous directory', async () => {
    const { options } = await fixture()
    const installed = await ensureHarnessInstallation(options)
    await fs.promises.writeFile(installed.entrypoint, 'old contents')
    const cancel = new AbortController()
    const reason = new Error('cancelled while waiting')
    const rename = fs.promises.rename
    vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (path.basename(String(from)) === 'package') {
        cancel.abort(reason)
        throw Object.assign(new Error('busy'), { code: 'EBUSY' })
      }
      await rename(from, to)
    })
    await expect(ensureHarnessInstallation({ ...options, signal: cancel.signal })).rejects.toBe(reason)
    expect(await fs.promises.readFile(installed.entrypoint, 'utf8')).toBe('old contents')
  })

  it('never removes a replacement transaction directory after waiting for a busy rename', async () => {
    const { options } = await fixture()
    const root = path.join(options.userDataDirectory, 'harness', 'dsh')
    const active = path.join(root, version)
    const rename = fs.promises.rename
    let replacement = ''
    vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (from !== active) return rename(from, to)
      const transaction = path.dirname(String(to))
      await rename(transaction, path.join(root, 'original'))
      await fs.promises.mkdir(transaction)
      replacement = path.join(transaction, 'other.txt')
      await fs.promises.writeFile(replacement, 'unrelated')
      throw Object.assign(new Error('busy'), { code: 'EBUSY' })
    })
    await expect(ensureHarnessInstallation(options)).rejects.toThrow('目录已变化')
    expect(await fs.promises.readFile(replacement, 'utf8')).toBe('unrelated')
  })

  it.each([false, true])('keeps the backup but only discards its own download cache (replaced: %s)', async (replaced) => {
    const { options, execute } = await fixture()
    const previous = await ensureHarnessInstallation(options)
    await fs.promises.writeFile(previous.entrypoint, 'original')
    const run = execute.getMockImplementation()!
    let cache = ''
    execute.mockImplementation(async (spec, args) => {
      if (spec.argv[1] === 'ci') {
        cache = path.join(path.dirname(args!.cwd!), 'cache')
        await fs.promises.writeFile(path.join(cache, 'download'), Buffer.alloc(1024 * 1024))
      }
      return run(spec, args)
    })
    const rename = fs.promises.rename
    let moved = false
    vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (path.basename(String(to)) !== 'superseded-prefix') return rename(from, to)
      if (replaced && !moved) {
        moved = true
        await rename(cache, cache + '-old')
        await fs.promises.mkdir(cache)
        await fs.promises.writeFile(path.join(cache, 'other'), 'unrelated')
      }
      throw Object.assign(new Error('busy'), { code: 'EBUSY' })
    })
    const onStep = vi.fn()
    await expect(ensureHarnessInstallation({ ...options, onStep })).resolves.toEqual(previous)
    const backup = path.join(path.dirname(cache), 'previous-prefix', 'node_modules', name, 'lib', 'bin.js')
    expect(await fs.promises.readFile(backup, 'utf8')).toBe('original')
    expect(await inspectHarnessInstallation(options)).toEqual(previous)
    expect(onStep).toHaveBeenCalledWith('retry', { stage: 'retire', code: 'EBUSY', attempt: 5 })
    if (replaced) expect(await fs.promises.readFile(path.join(cache, 'other'), 'utf8')).toBe('unrelated')
    else expect(fs.existsSync(cache)).toBe(false)
  })

  it('does not multiply the shared retry budget when retiring a verified backup', async () => {
    const { options } = await fixture()
    const rename = fs.promises.rename
    let retirements = 0
    vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (path.basename(String(to)) === 'superseded-prefix') {
        retirements += 1
        throw Object.assign(new Error('busy'), { code: 'EBUSY' })
      }
      await rename(from, to)
    })
    const installed = await ensureHarnessInstallation(options)
    expect(retirements).toBe(5)
    expect(await inspectHarnessInstallation(options)).toEqual(installed)
  })

  it.runIf(process.platform === 'win32')('verifies existing machine ACLs without changing them on a cold start', async () => {
    const { options, fetchMetadata, execute } = await fixture()
    const installed = await ensureHarnessInstallation(options)
    const product = path.dirname(options.userDataDirectory)
    const active = path.join(options.userDataDirectory, 'harness', 'dsh', version)
    vi.spyOn(managedPaths, 'managedProductRoot').mockReturnValue(product)
    vi.spyOn(managedPaths, 'managedCliRoot').mockReturnValue(options.userDataDirectory)
    const harden = vi.spyOn(trustedTemp, 'ensureTrustedDirectory').mockRejectedValue(new Error('must not write'))
    const register = vi.spyOn(managedTrust, 'registerTrustedManagedWindowsRoot').mockImplementation(() => {})
    vi.mocked(commands.isTrustedHighIntegrityExecutable).mockImplementation((file) =>
      register.mock.calls.some(([root]) => file === root || file.startsWith(root + path.sep)))
    vi.spyOn(elevation, 'resolveWindowsPowerShellExecutable').mockReturnValue('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')
    vi.spyOn(commands, 'trustedCommandEnvironment').mockImplementation((env) => ({ ...env, MARKER: 'trusted' }))
    const commandResult = await execute.mock.results[0].value
    const probe = vi.spyOn(commands, 'runCommand')
      .mockRejectedValueOnce(new Error('untrusted child ACL'))
      .mockResolvedValueOnce({ ...commandResult, stdout: 'unknown' })
      .mockResolvedValueOnce({ ...commandResult, stdout: 'trusted' })
    const machine = { ...options, windowsExecutionMode: 'trusted-only' as const }
    await expect(inspectHarnessInstallation(machine)).resolves.toBeNull()
    await expect(inspectHarnessInstallation(machine)).resolves.toBeNull()
    expect(register).not.toHaveBeenCalled()
    await expect(inspectHarnessInstallation(machine)).resolves.toEqual(installed)
    expect(register).toHaveBeenCalledExactlyOnceWith(active)
    expect(harden).not.toHaveBeenCalled()
    expect(fetchMetadata).toHaveBeenCalledTimes(1)
    expect(probe.mock.calls[0][1]).toMatchObject({
      trustedOnly: true, env: { MARKER: 'trusted', XINGMANG_HARNESS_PRODUCT: product, XINGMANG_HARNESS_ACTIVE: active },
    })
    const script = probe.mock.calls[0][0].argv.at(-1)!
    expect(script).toContain('AreAccessRulesProtected')
    expect(script).toContain('ReparsePoint')
    expect(script).toContain('GetAccessRules')
    expect(script).toContain('Microsoft.PowerShell.Security\\Get-Acl -LiteralPath')
    expect(script).toContain('$current.FullName -eq $product.FullName')
    expect(script).not.toContain('.FullName -eq $env:XINGMANG_HARNESS_PRODUCT')
    expect(script).toContain('LanguageMode')
    expect(script).not.toMatch(/::new\(|Add-Type|\[pscustomobject\]/i)
    expect(script).not.toMatch(/Set-Acl|icacls|SetAccessControl/i)
  })

  it.runIf(process.platform === 'win32')('does not replace an existing version when its permission probe times out', async () => {
    const { options, execute, fetchMetadata } = await fixture()
    const installed = await ensureHarnessInstallation(options)
    const active = path.join(options.userDataDirectory, 'harness', 'dsh', version)
    vi.spyOn(managedPaths, 'managedProductRoot').mockReturnValue(path.dirname(options.userDataDirectory))
    vi.spyOn(managedPaths, 'managedCliRoot').mockReturnValue(options.userDataDirectory)
    vi.spyOn(trustedTemp, 'ensureTrustedDirectory').mockResolvedValue()
    vi.spyOn(commands, 'primeTrustedHighIntegrityExecutable').mockResolvedValue()
    vi.mocked(commands.isTrustedHighIntegrityExecutable).mockImplementation((file) => file !== active)
    vi.spyOn(elevation, 'resolveWindowsPowerShellExecutable').mockReturnValue('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')
    vi.spyOn(commands, 'trustedCommandEnvironment').mockImplementation((env) => ({ ...env }))
    vi.spyOn(commands, 'runCommand').mockRejectedValue(commandError('', 'TIMED_OUT'))
    const machine = { ...options, windowsExecutionMode: 'trusted-only' as const }
    await expect(inspectHarnessInstallation(machine)).resolves.toBeNull()
    execute.mockClear()
    const error = await ensureHarnessInstallation(machine).catch((cause: unknown) => cause)
    expect(classifyInstallFailure(error)).toEqual({ restart: false, kind: 'permission-timeout' })
    expect(execute).toHaveBeenCalledTimes(1)
    expect(fetchMetadata).toHaveBeenCalledTimes(1)
    expect(await fs.promises.readFile(installed.entrypoint, 'utf8')).toBe(fakeEntrypoint)
  })

  it('does not publish a staged install after cancellation and cleans up its private cache', async () => {
    const { options, execute } = await fixture()
    const cancellation = new AbortController()
    const run = execute.getMockImplementation()!
    execute.mockImplementation(async (...args) => {
      const result = await run(...args)
      if (args[0].argv.includes('ci')) cancellation.abort()
      return result
    })
    await expect(ensureHarnessInstallation({ ...options, signal: cancellation.signal })).rejects.toThrow()
    expect(await fs.promises.readdir(path.join(options.userDataDirectory, 'harness', 'dsh'))).toEqual([])
  })

  it('restores the previous managed directory if verification fails after promotion', async () => {
    const { options } = await fixture()
    const installed = await ensureHarnessInstallation(options)
    await fs.promises.writeFile(installed.entrypoint, 'old contents')
    const digest = vi.mocked(bounded.readBoundedFileDigest)
    const read = digest.getMockImplementation()!
    digest.mockImplementation(async (...args) => {
      const result = await read(...args)
      if (args[0] === installed.entrypoint && result.sha256 === pinned['dsh/lib/bin.js']) throw new Error('verification failed')
      return result
    })
    await expect(ensureHarnessInstallation(options)).rejects.toThrow('verification failed')
    expect(await fs.promises.readFile(installed.entrypoint, 'utf8')).toBe('old contents')
  })

  it.runIf(process.platform === 'win32')('uses only managed roots and trusted commands for elevated installs', async () => {
    const { options, execute, node } = await fixture()
    const product = path.join(path.dirname(node), 'machine')
    const cli = path.join(product, 'Cli')
    vi.spyOn(managedPaths, 'managedProductRoot').mockReturnValue(product)
    vi.spyOn(managedPaths, 'managedCliRoot').mockReturnValue(cli)
    vi.spyOn(commands, 'primeTrustedHighIntegrityExecutable').mockResolvedValue()
    const sanitize = vi.spyOn(commands, 'trustedCommandEnvironment').mockImplementation((env) => ({ ...env, MARKER: 'trusted' }))
    const secure = vi.spyOn(trustedTemp, 'ensureTrustedDirectory').mockImplementation(async (dir) => {
      await fs.promises.mkdir(dir, { recursive: true })
    })
    vi.stubEnv('NODE_USE_SYSTEM_CA', '1')
    vi.stubEnv('HTTPS_PROXY', 'http://127.0.0.1:7890')
    const resolveSubprocessProxyEnvironment = vi.fn(async () => ({ HTTPS_PROXY: 'http://127.0.0.1:8080' }))
    const probeLoopbackProxy = vi.fn(async () => true)
    const installation = await ensureHarnessInstallation({
      ...options, windowsExecutionMode: 'trusted-only', resolveSubprocessProxyEnvironment, probeLoopbackProxy,
    })
    expect(resolveSubprocessProxyEnvironment).not.toHaveBeenCalled()
    expect(probeLoopbackProxy).not.toHaveBeenCalled()
    expect(secure).toHaveBeenCalledWith(product)
    expect(sanitize).toHaveBeenCalled()
    expect(installation.entrypoint.startsWith(cli + path.sep)).toBe(true)
    expect(fs.existsSync(options.userDataDirectory)).toBe(false)
    for (const [, run] of execute.mock.calls) {
      expect(run).toMatchObject({ trustedOnly: true, env: { MARKER: 'trusted' } })
      expect(run?.env).toEqual({ ...sanitize.mock.calls[0][0], MARKER: 'trusted' })
      expect(run?.env?.NODE_USE_SYSTEM_CA).toBeUndefined()
      expect(run?.env?.HTTPS_PROXY).toBeUndefined()
      expect(run?.cwd?.startsWith(cli + path.sep)).toBe(true)
    }
  })
})
