import fs from 'node:fs'
import path from 'node:path'
import { readBoundedFileDigest } from './bounded-file'
import { raceAbort } from './bounded-response'
import {
  assertNpmReleaseMatchesOfficialLock,
  createNpmDownloadStallWatch,
  fetchNpmPackageReleaseMetadata,
  ManagedNpmRollbackError,
  measureDirectoryBytes,
  npmDownloadCeilingMs,
  npmResolutionTimeoutMs,
  replaceManagedNpmPrefixAtomically,
} from './cli-install-service'
import {
  CommandRunnerError,
  isTrustedHighIntegrityExecutable,
  primeTrustedHighIntegrityExecutable,
  redactCommandText,
  runCommand,
  trustedCommandEnvironment,
} from './command-runner'
import { describeInsufficientDiskSpace, readDiskSpace } from './disk-space'
import { npmFailureSentence, npmSourceFailure, type NpmFailurePart } from './failure-wording'
import { InstallDiskSpaceError } from './first-run/install-failure'
import { supportsHarnessNode } from './harness-node-version'
import { buildHarnessAclProbeScript } from './harness-windows-acl'
import { isRecord } from './input-guards'
import { managedCliRoot, managedProductRoot } from './managed-cli-paths'
import { registerTrustedManagedWindowsRoot } from './managed-path-trust'
import { describeNpmCommandFailure, isNpmExitFailure, isNpmSourceFailure } from './npm-command-failure'
import { npmInstallRegistries, npmOfficialRegistry, npmRegistryLabel } from './npm-registry'
import type { NetworkRegion } from './system-service'
import { resolveRelocatedPath } from './relocated-folders'
import {
  assertNoReparseComponents,
  assertSafeDataFile,
  ensureSafeDataDirectory,
  localPathPresentSync,
  readSafeUtf8File,
  writeAtomicSafeUtf8File,
} from './safe-local-data'
import { bypassClosedLoopbackProxies, staleProxyVariableNames, type LoopbackProbe } from './stale-proxy-environment'
import { systemCertificateTrustVariable, withSystemCertificateTrust } from './system-certificate-trust'
import { assertPlainDirectory, ensureTrustedDirectory, protectedDirectoryAclTimeoutMs } from './trusted-temp'
import { isExactCliVersion } from './versions'
import { resolveWindowsPowerShellExecutable, type WindowsCliExecutionMode } from './windows-elevation'
import { resolveWindowsSystemRoot } from './windows-system-root'
import { openDirectory } from './open-directory'

export interface HarnessLocationOptions {
  userDataDirectory: string
  windowsExecutionMode: WindowsCliExecutionMode
}

export interface HarnessInstallProgress {
  readonly phase: 'downloading' | 'verifying'
  /** 下载好的组件占清单的百分之几。还没有可数的时候是 null，不估。 */
  readonly percent: number | null
}

export interface HarnessInstallOptions extends HarnessLocationOptions {
  networkRegion?: NetworkRegion
  nodeExecutable: string
  npmExecutable?: string
  registryMetadataFetch: typeof fetch
  executeCommand: typeof runCommand
  resolveSubprocessProxyEnvironment?: () => Promise<NodeJS.ProcessEnv>
  probeLoopbackProxy?: LoopbackProbe
  signal?: AbortSignal
  onProgress?: (progress: HarnessInstallProgress) => void
  /** Main process diagnostics only. Never forward command output or paths. */
  onStep?: (step: 'manifest' | 'download' | 'verify' | 'replace' | 'retry',
    detail?: { source: string } | { stage: string; attempt: number; code: string }) => void
}

export interface HarnessInstallation {
  version: string
  /** For the main process only. Never use a shim or look up dsh on PATH. */
  entrypoint: string
}

// M1-02b 核对的 npm 官方发布记录与解包后的入口。换版本须一起复核，不能只改版本号。
const release = Object.freeze({
  name: '@deepseek-ai/dsh',
  version: '0.3.0-rc.4',
  integrity: 'sha512-oFCpk2UMNSwwVECCq7HIbOD7zwg7z9CXkaDKXhUd00AdsE7fG6WFd4P32AN+qmO+uwvloK5QqHMReu1823p37Q==',
  bin: 'lib/bin.js',
  components: Object.freeze({
    'dsh-acp-app': 'sha512-LA9GQErmaierGtPlxqDNz2vNoSw5cEBltIzALYOMGzTP3N35IPnHpZUWftbS5H1d2V8pk/udn6yx1IE3NMQrSQ==',
    'dsh-acp': 'sha512-7nlR0P2lRMwozoZqDziDDxrwBbcSOV1t3LpolBMsLC5lboyA5ysMjnJbHxtWLuOdTacUxbOD31NgkhAUIhp9pA==',
    'dsh-app-boot': 'sha512-omNGDt9ASG++NbKPl1/lavpeHuQiipQwCWl/e3ZGgjb0Fx0aULRKVYwNX179Cpn5oGT+ObiVickEx+d9xqvWfQ==',
  }),
})
// Include the profile boot chain and the actual ACP bridge. The launcher can survive a partial install.
const entryDigests = {
  'dsh/lib/bin.js': 'd35e3bd512c438ff509e4b0d0a39fc63d07076d340ea9d6a2a848c3a7c7e74ce',
  'dsh/lib/bin-W6I3O0EG.js': '2bd4d727edb90f1cd333a524685292ef1c7a874986bbd0543deb984e3d0d7002',
  'dsh-acp-app/lib/index.js': '814b0fe8f32468f50a24ef35bdf69a8399c6a6de2bb7750930497a8fa6fb9227',
  'dsh/lib/profile-boot.js': 'efa76c2a5a607adf80264a627fce1c2778569420c4035dd1a8d7ee27712f30fb',
  'dsh/lib/profile-boot-CNviJeja.js': '7c882bae3a49075290d18406abaad00e1a4ac8c4225c610db4028d51aada4a81',
  'dsh-acp-app/cordis.patch.yml': 'b2191971be86e253c4a53b27aaa5951a36b31721abad4fbd2e06352f2898cfa0',
  'dsh-acp/lib/index.js': '724a2e3858eb7c89be61f83e2f93d746e8174e5a0304f8501f6ba9d815281289',
  'dsh-app-boot/lib/index.js': '97f6fdd5beb6eaa9765ed113c090ce3385f23e0891748ea167237cd9799efbfe',
}
const label = 'DeepSeek Harness 安装目录'
const project = { name: 'xingmang-harness', version: '1.0.0', private: true, dependencies: { [release.name]: release.version } }

function protectedWindows(options: HarnessLocationOptions): boolean {
  return process.platform === 'win32' && options.windowsExecutionMode === 'trusted-only'
}

function harnessRoot(options: HarnessLocationOptions): string {
  const base = protectedWindows(options) ? managedCliRoot() : options.userDataDirectory
  if (!path.isAbsolute(base)) throw new Error('未找到星芒的安装目录')
  // Only the app data root may have been moved. A junction *inside* this private tree is not
  // authority to install to (or retire) an unrelated folder.
  const root = path.join(protectedWindows(options) ? base : resolveRelocatedPath(base), 'harness', 'dsh')
  if (path.relative(root, resolveRelocatedPath(root))) throw new Error('DeepSeek Harness 目录被重定向')
  assertNoReparseComponents(root, label)
  return root
}

/** 缓存和解包临时目录都建在私有安装根目录下，不一定和系统临时目录同盘。 */
export async function readHarnessDiskSpace(options: HarnessLocationOptions, probe = readDiskSpace) {
  return probe(harnessRoot(options)).catch(() => null)
}

export async function assertHarnessDiskSpace(options: HarnessLocationOptions, probe = readDiskSpace): Promise<void> {
  const reading = await readHarnessDiskSpace(options, probe)
  const shortfall = describeInsufficientDiskSpace(reading)
  if (reading && shortfall) throw new InstallDiskSpaceError(`DeepSeek Harness：${shortfall}`, reading)
}

function assertTrustedLocation(file: string, options: HarnessLocationOptions): void {
  if ((process.platform !== 'win32' || protectedWindows(options)) && !isTrustedHighIntegrityExecutable(file)) {
    throw new Error('无法确认 DeepSeek Harness 安装位置安全，请检查文件夹权限')
  }
}

// ProgramData trust is process-local. Recheck the hardened product root, every ancestor of this
// version and its entire dependency tree without repairing ACLs or trusting unrelated installations.
// Keep the owner and write mask in sync with validateWindowsAclSnapshot in trusted-temp.ts.
async function verifyExistingWindowsInstallation(directory: string): Promise<void> {
  const product = managedProductRoot()
  assertNoReparseComponents(product, label)
  assertNoReparseComponents(directory, label)
  assertPlainDirectory(product, 'win32')
  assertPlainDirectory(directory, 'win32')
  const script = buildHarnessAclProbeScript()
  const result = await runCommand({
    executable: resolveWindowsPowerShellExecutable(),
    argv: ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script],
  }, {
    trustedOnly: true,
    env: trustedCommandEnvironment({ XINGMANG_HARNESS_PRODUCT: product, XINGMANG_HARNESS_ACTIVE: directory }),
    timeoutMs: protectedDirectoryAclTimeoutMs,
    maxOutputBytes: 4096,
  })
  if (result.stdout.trim() !== 'trusted') throw new Error('无法确认 DeepSeek Harness 安装目录权限')
  assertNoReparseComponents(product, label)
  assertNoReparseComponents(directory, label)
  registerTrustedManagedWindowsRoot(directory)
}

// npm ci checks integrity when unpacking. Refuse arbitrary tarball hosts, missing or weaker hashes,
// links and community packages before it starts. The first-party package also has a build-time pin.
export function assertOfficialHarnessLock(input: string): void {
  assertNpmReleaseMatchesOfficialLock(release, input)
  const lock: unknown = JSON.parse(input)
  if (!isRecord(lock) || !isRecord(lock.packages) || !isRecord(lock.packages[''])
    || !isRecord(lock.packages[''].dependencies) || Object.keys(lock.packages[''].dependencies).length !== 1) {
    throw new Error('DeepSeek Harness 安装清单不符')
  }
  const packages = lock.packages
  for (const [component, integrity] of Object.entries(release.components)) {
    const pkg = packages['node_modules/@deepseek-ai/' + component]
    if (!isRecord(pkg) || pkg.version !== release.version || pkg.integrity !== integrity) {
      throw new Error('DeepSeek Harness 聊天组件校验失败')
    }
  }
  for (const [location, pkg] of Object.entries(packages)) {
    if (!location) continue
    const names = location.substring('node_modules/'.length).split('/node_modules/')
    const name = names[names.length - 1]
    const leaf = name.split('/').at(-1)
    if (!location.startsWith('node_modules/') || names.some((part) => !/^(?:@[\w.-]+\/)?[\w-][\w.-]*$/.test(part)
      || /(?:^|\/)dsh-tui$/i.test(part))
      || !isRecord(pkg) || !isExactCliVersion(pkg.version) || pkg.link
      || typeof pkg.integrity !== 'string' || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(pkg.integrity)
      || (pkg.name !== undefined && pkg.name !== name)
      || pkg.resolved !== `${npmOfficialRegistry}/${name}/-/${leaf}-${pkg.version}.tgz`) {
      throw new Error('DeepSeek Harness 安装清单包含未经核对的组件')
    }
  }
}

async function verifyInstallation(directory: string, options: HarnessLocationOptions): Promise<HarnessInstallation> {
  assertNoReparseComponents(directory, label)
  assertTrustedLocation(directory, options)
  await assertManagedTarget(directory)
  const pkg = path.join(directory, 'node_modules', release.name)
  assertPlainDirectory(path.join(pkg, 'lib'), process.platform)
  const manifest: unknown = JSON.parse(await readSafeUtf8File(path.join(pkg, 'package.json'), label, 256 * 1024) ?? 'null')
  if (!isRecord(manifest) || manifest.name !== release.name || manifest.version !== release.version
    || !isRecord(manifest.bin) || manifest.bin.dsh !== release.bin) {
    throw new Error('DeepSeek Harness 安装信息不符，请重新安装')
  }
  for (const [relative, sha256] of Object.entries(entryDigests)) {
    const file = path.join(path.dirname(pkg), relative)
    assertPlainDirectory(path.dirname(file), process.platform)
    assertTrustedLocation(file, options)
    const limit = relative === 'dsh-app-boot/lib/index.js' ? 256 * 1024 : 64 * 1024
    const digest = await readBoundedFileDigest(file, limit, label)
    if (digest.sha256 !== sha256) throw new Error('DeepSeek Harness 主程序校验失败，请重新安装')
  }
  assertOfficialHarnessLock(await readSafeUtf8File(path.join(directory, 'package-lock.json'), label, 16 * 1024 * 1024) ?? '')
  return { version: release.version, entrypoint: path.join(pkg, release.bin) }
}

function temporarilyUnavailable(error: unknown): error is { code: string } {
  return isRecord(error) && (error.code === 'EBUSY' || error.code === 'EPERM' || error.code === 'EACCES'
    || error.code === 'EAGAIN' || error.code === 'ETXTBSY')
}

/** 一次本地操作最多五次。每次重新核对，不重跑下载，也不重试校验失败。 */
async function retryLocalOperation<T>(
  { signal, onStep }: Pick<HarnessInstallOptions, 'signal' | 'onStep'>, operation: string, check: () => Promise<T>,
): Promise<T> {
  let code: string | undefined
  for (let attempt = 0; ; attempt += 1) {
    signal?.throwIfAborted()
    if (code) onStep?.('retry', { stage: operation, attempt: attempt + 1, code })
    try {
      return await check()
    } catch (error) {
      if (!temporarilyUnavailable(error) || attempt === 4) throw error
      code = error.code
    }
    await new Promise((resolve) => setTimeout(resolve, 20 * (2 ** attempt)))
  }
}

function localCheckTimedOut(error: unknown): boolean {
  // runCommand reports a code, while execFile's own deadline kills the child with SIGTERM.
  return isRecord(error) && (error.code === 'TIMED_OUT' || error.code === 'ETIMEDOUT'
    || (error.killed === true && error.signal === 'SIGTERM'))
}

function checkDirectoryTimeout(cause: unknown): void {
  if (localCheckTimedOut(cause)) throw new Error('DeepSeek Harness 安装目录权限核对超时', { cause })
}

async function currentInstallation(options: HarnessLocationOptions): Promise<HarnessInstallation | null> {
  const directory = path.join(harnessRoot(options), release.version)
  if (protectedWindows(options) && !isTrustedHighIntegrityExecutable(directory)) {
    try {
      await verifyExistingWindowsInstallation(directory)
    } catch (error) {
      // A missed deadline is not evidence that the installed version needs replacing.
      checkDirectoryTimeout(error)
      return null
    }
  }
  return verifyInstallation(directory, options).catch((error: unknown) => {
    if (temporarilyUnavailable(error)) throw error
    return null
  })
}

/** Read-only. Never run an existing dsh just to discover its version. */
export async function inspectHarnessInstallation(options: HarnessLocationOptions): Promise<HarnessInstallation | null> {
  try {
    return await currentInstallation(options)
  } catch {
    return null
  }
}

async function runtimeFile(candidate: string, options: HarnessLocationOptions): Promise<string> {
  if (!path.isAbsolute(candidate)) throw new Error('请先安装受支持的 Node.js')
  const file = await fs.promises.realpath(candidate)
  if (protectedWindows(options)) await primeTrustedHighIntegrityExecutable(file)
  assertTrustedLocation(file, options)
  if (!assertSafeDataFile(file, 'Node.js')) throw new Error('未找到 Node.js 安装文件')
  return file
}

// 同一份校验也用于只读检测和启动，避免刚装好时可信、下次打开只看路径。
export async function resolveHarnessNodeBinary(candidate: string, options: HarnessLocationOptions): Promise<string> {
  const node = await runtimeFile(candidate, options)
  if (path.basename(node).toLowerCase() !== (process.platform === 'win32' ? 'node.exe' : 'node')) {
    throw new Error('未找到受支持的 Node.js')
  }
  return node
}

export async function resolveHarnessNpmCli(
  node: string, options: HarnessLocationOptions & { npmExecutable?: string },
): Promise<string> {
  // A POSIX distribution may place npm in /usr/share. Accept only a trusted symlink to npm-cli.js,
  // never run the npm wrapper or its shebang (which could silently choose a different Node).
  const npm = process.platform !== 'win32' && options.npmExecutable
    ? options.npmExecutable
    : path.join(path.dirname(node), process.platform === 'win32' ? '.' : '../lib', 'node_modules', 'npm', 'bin', 'npm-cli.js')
  const repair = '未找到可用的 npm，请重新安装 Node.js 后再试'
  const cli = await runtimeFile(npm, options).catch((cause) => {
    throw new Error(repair, { cause })
  })
  if (path.basename(cli) !== 'npm-cli.js' || path.basename(path.dirname(cli)) !== 'bin'
    || path.basename(path.dirname(path.dirname(cli))) !== 'npm') throw new Error(repair)
  return cli
}

/** 清单里写着只给别的系统用的组件，npm 不下载，不能算进总数。 */
function runsHere(limits: unknown, current: string): boolean {
  if (!Array.isArray(limits) || limits.length === 0) return true
  if (limits.includes(`!${current}`)) return false
  const allowed = limits.filter((limit) => typeof limit === 'string' && !limit.startsWith('!'))
  return allowed.length === 0 || allowed.includes(current)
}

export function countHarnessDownloads(lock: string, platform: string = process.platform, arch: string = process.arch): number {
  const parsed: unknown = JSON.parse(lock)
  if (!isRecord(parsed) || !isRecord(parsed.packages)) return 0
  const downloads = new Set<string>()
  for (const pkg of Object.values(parsed.packages)) {
    if (isRecord(pkg) && typeof pkg.resolved === 'string' && runsHere(pkg.os, platform) && runsHere(pkg.cpu, arch)) downloads.add(pkg.resolved)
  }
  return downloads.size
}

/** npm 每下好一个组件报一行。按个数算，同一个只算一次；换了下载源，前面下好的用的是缓存、不再报，所以几次合着数。 */
export function createHarnessDownloadMeter(total: number, onPercent: (percent: number) => void) {
  let shown = 0
  const finished = new Set<string>()
  return function startAttempt(): (text: string) => void {
    let rest = ''
    return (text) => {
      const lines = (rest + text).split(/\r?\n/)
      rest = lines.pop() ?? ''
      for (const line of lines) {
        const url = /^npm http fetch GET 200 (\S+\.tgz)(?:\s|$)/.exec(line)?.[1]
        if (url) finished.add(url)
      }
      const percent = total > 0 ? Math.min(100, Math.floor(finished.size / total * 100)) : 0
      if (percent <= shown) return
      shown = percent
      onPercent(percent)
    }
  }
}

/** 下载记录只用来数进度。留在出错信息里会把真正的原因挤到后面，归类、记日志时就看不见了。 */
function withoutFetchLog(error: unknown): unknown {
  if (!(error instanceof CommandRunnerError)) return error
  return new CommandRunnerError(error.message, { ...error.toJSON(), stderr: error.stderr.replace(/^npm http .*(?:\r?\n|$)/gm, '') })
}

/** npm 自己没做成的，换成说得清是哪个源、什么原因的一句，原话挂在 cause 上进日志。别的（取消、被安全检查拦下）原样交出去。 */
function describeNpmFailures(failures: readonly { registry: string; error: unknown }[]): unknown {
  const last = failures.at(-1)?.error
  const known = (error: unknown) => isNpmExitFailure(error) || (error instanceof CommandRunnerError && error.code === 'TIMED_OUT')
  if (!known(last)) return last
  const details = failures.map(({ registry, error }) => ({
    label: npmRegistryLabel(registry), raw: redactCommandText(describeNpmCommandFailure(error)), commandFailed: isNpmExitFailure(error),
  }))
  const parts = details.map(({ label, raw, commandFailed }): NpmFailurePart => ({ label, reason: npmSourceFailure(raw, { commandFailed }) }))
  return new Error(npmFailureSentence('DeepSeek Harness 安装失败：', parts), {
    cause: new Error(details.map(({ label, raw }) => `${label}：${raw}`).join('；'), { cause: last }),
  })
}

const npmProxyNames = [...staleProxyVariableNames, 'NO_PROXY']

// Keep the private home, npm configuration and executable search path isolated.
// Neither the parent environment nor a proxy lookup may supply npm or Node options.
function pickNpmVariables(env: NodeJS.ProcessEnv, names: readonly string[]): NodeJS.ProcessEnv {
  const selected: NodeJS.ProcessEnv = {}
  for (const key of Object.keys(env)) {
    if (names.includes(key.toUpperCase())) selected[key] = env[key]
  }
  return selected
}

async function resolveSameUserNpmEnvironment(clean: NodeJS.ProcessEnv, options: HarnessInstallOptions) {
  const inherited = pickNpmVariables(process.env, [...npmProxyNames, systemCertificateTrustVariable])
  const base = withSystemCertificateTrust({ ...clean, ...inherited })
  if (process.platform === 'win32') {
    base.SystemRoot = resolveWindowsSystemRoot()
    base.WINDIR = base.SystemRoot
  }
  // 跟装 Claude Code 一样分开查。系统设置里没开的端口不能盖过环境里能用的代理。
  const { env } = await bypassClosedLoopbackProxies(base, options.probeLoopbackProxy)
  if (!options.resolveSubprocessProxyEnvironment) return env
  options.signal?.throwIfAborted()
  try {
    // 系统代理脚本可能一直不回话。查不到时保留原来的设置，取消安装则直接停。
    const timeout = AbortSignal.timeout(2_000)
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout
    const proxy = await raceAbort(options.resolveSubprocessProxyEnvironment(), signal)
    const system = await bypassClosedLoopbackProxies(pickNpmVariables(proxy, npmProxyNames), options.probeLoopbackProxy)
    return { ...env, ...system.env }
  } catch {
    options.signal?.throwIfAborted()
    return env
  }
}

async function installInto(
  stage: string, transaction: string, node: string, env: NodeJS.ProcessEnv, options: HarnessInstallOptions,
): Promise<{ directory: string; identity: string }> {
  const npm = await resolveHarnessNpmCli(node, options)
  options.signal?.throwIfAborted()
  options.onStep?.('manifest', { source: npmRegistryLabel(npmOfficialRegistry) })
  const metadata = await fetchNpmPackageReleaseMetadata(npmOfficialRegistry, release.name, release.version, (input, init) => (
    options.registryMetadataFetch(input, {
      ...init, signal: options.signal && init?.signal ? AbortSignal.any([options.signal, init.signal]) : init?.signal,
    })
  ))
  if (metadata.integrity !== release.integrity) throw new Error('DeepSeek Harness 官方安装包校验失败，已停止安装')
  if (!protectedWindows(options)) {
    options.signal?.throwIfAborted()
    env = await resolveSameUserNpmEnvironment(env, options)
    options.signal?.throwIfAborted()
  }

  const cache = path.join(transaction, 'cache')
  const userConfig = path.join(transaction, 'user.npmrc')
  const globalConfig = path.join(transaction, 'global.npmrc')
  ensureSafeDataDirectory(cache, label)
  const identity = directoryIdentity(cache)
  ensureSafeDataDirectory(stage, label)
  await writeAtomicSafeUtf8File(userConfig, '', label)
  await writeAtomicSafeUtf8File(globalConfig, '', label)
  await writeAtomicSafeUtf8File(path.join(stage, 'package.json'), JSON.stringify(project), label)
  const runNpm = async (
    argv: string[], timeoutMs: number, registry = npmOfficialRegistry, signal = options.signal, onStderr?: (text: string) => void,
  ) => {
    options.signal?.throwIfAborted()
    await options.executeCommand({
      executable: node,
      argv: [
        npm, ...argv, '--ignore-scripts', '--bin-links=false', '--omit=dev', '--audit=false', '--fund=false',
        '--allow-directory=none', '--allow-file=none', '--allow-git=none', '--allow-remote=none',
        '--update-notifier=false', '--workspaces=false', `--registry=${registry}`,
        `--prefix=${stage}`, `--cache=${cache}`, `--userconfig=${userConfig}`, `--globalconfig=${globalConfig}`,
      ],
    }, {
      cwd: stage, env, timeoutMs, timeoutExcludesSleep: true, signal,
      trustedOnly: protectedWindows(options), trustedPaths: [transaction, stage, npm],
      ...(onStderr ? { onOutput: ({ stream, text }) => { if (stream === 'stderr') onStderr(text) } } : {}),
    })
  }
  // 源一直不给数据时 npm 自己要等很久，装命令行工具也是这样看着目录：几分钟一点没变就算超时。
  const untilStalled = async (run: (signal: AbortSignal) => Promise<void>) => {
    const stallWatch = createNpmDownloadStallWatch(() => measureDirectoryBytes(transaction))
    try {
      await run(options.signal ? AbortSignal.any([options.signal, stallWatch.signal]) : stallWatch.signal)
    } catch (error) {
      if (stallWatch.stalled && error instanceof CommandRunnerError) {
        throw new CommandRunnerError(error.message, { ...error.toJSON(), code: 'TIMED_OUT' })
      }
      throw error
    } finally {
      stallWatch.stop()
    }
  }
  options.onProgress?.({ phase: 'downloading', percent: null })
  try {
    // 清单只向官方源要，连不上也不换：换了就没有东西可以核对镜像给的包了。
    await untilStalled((signal) => runNpm(['install', '--package-lock-only'], npmResolutionTimeoutMs, npmOfficialRegistry, signal))
  } catch (error) {
    options.signal?.throwIfAborted()
    throw describeNpmFailures([{ registry: npmOfficialRegistry, error }])
  }
  const readLock = () => retryLocalOperation(options, 'read-lock', () =>
    readSafeUtf8File(path.join(stage, 'package-lock.json'), label, 16 * 1024 * 1024))
  const officialLock = await readLock()
  assertOfficialHarnessLock(officialLock ?? '')
  // 只让镜像传输官方清单已列出的压缩包。npm ci 逐个验证 SHA-512，切源也不重新解析版本。
  const startAttempt = createHarnessDownloadMeter(countHarnessDownloads(officialLock ?? '{}'), (percent) => {
    options.onProgress?.({ phase: 'downloading', percent })
  })
  const download = async (registry: string) => {
    options.onStep?.('download', { source: npmRegistryLabel(registry) })
    try {
      await untilStalled((signal) => (
        runNpm(['ci', '--replace-registry-host=always', '--loglevel=http'], npmDownloadCeilingMs, registry, signal, startAttempt())
      ))
    } catch (error) {
      throw withoutFetchLog(error)
    }
  }
  const failures: { registry: string; error: unknown }[] = []
  for (const registry of npmInstallRegistries(options.networkRegion ?? 'unknown')) {
    try {
      await download(registry)
      failures.length = 0
      break
    } catch (error) {
      options.signal?.throwIfAborted()
      if (await readLock() !== officialLock) throw new Error('DeepSeek Harness 安装清单发生变化，已停止安装', { cause: error })
      failures.push({ registry, error })
      if (!isNpmSourceFailure(error)) break
    }
  }
  if (failures.length > 0) throw describeNpmFailures(failures)
  options.onStep?.('verify')
  if (await readLock() !== officialLock) throw new Error('DeepSeek Harness 安装清单发生变化，已停止安装')
  options.signal?.throwIfAborted()
  options.onProgress?.({ phase: 'verifying', percent: null })
  await retryLocalOperation(options, 'verify-staged', () => verifyInstallation(stage, options))
  return { directory: cache, identity }
}

async function assertManagedTarget(active: string, replacing = false): Promise<void> {
  if (!localPathPresentSync(active)) return
  assertPlainDirectory(active, process.platform)
  const owner = await readSafeUtf8File(path.join(active, 'package.json'), label, 4096)
  let managed = false
  if (owner) {
    let manifest: unknown
    try { manifest = JSON.parse(owner) } catch { /* Unknown files are never taken over. */ }
    managed = isRecord(manifest) && manifest.name === project.name && manifest.private === true
      && manifest.version === project.version && isRecord(manifest.dependencies)
      && Object.keys(manifest.dependencies).length === 1 && manifest.dependencies[release.name] === release.version
  }
  if (managed && !replacing) return
  // On the first install, a rollback restores the empty placeholder required by the shared swap.
  // A matching manifest only authorizes replacing the package files this installer creates.
  for await (const entry of await openDirectory(active)) {
    if (managed && (entry.name === 'node_modules' ? entry.isDirectory()
      : (entry.name === 'package.json' || entry.name === 'package-lock.json') && entry.isFile())) continue
    throw new Error('DeepSeek Harness 安装位置已被占用，未改动原文件')
  }
}

function directoryIdentity(directory: string): string {
  assertNoReparseComponents(directory, label)
  assertPlainDirectory(directory, process.platform)
  const stats = fs.lstatSync(directory, { bigint: true })
  return [stats.dev, stats.ino, stats.birthtimeNs].join(':')
}

function sameDirectory(directory: string, identity: string): boolean {
  try {
    return directoryIdentity(directory) === identity
  } catch {
    return false
  }
}

function harnessMoves(active: string, stage: string, workspace: string, options: HarnessInstallOptions) {
  const transaction = path.dirname(stage)
  const original = directoryIdentity(active)
  const staged = directoryIdentity(stage)
  const backup = path.join(transaction, 'previous-prefix')
  let retirementCode: string | undefined
  let retirements = 0
  return {
    async rename(from: string, to: string) {
      const expected = from === backup || to === backup ? original : staged
      const forward = to === backup || from === stage
      async function beforeMove() {
        // Cancellation may stop promotion, but must never stop restoring the old version.
        if (forward) options.signal?.throwIfAborted()
        if (from === active) await assertManagedTarget(active, true)
        if (!sameDirectory(transaction, workspace) || !sameDirectory(from, expected)) {
          throw new Error('DeepSeek Harness 安装目录已变化，请重新检测')
        }
        assertTrustedLocation(from, options)
        assertNoReparseComponents(to, label)
        if (localPathPresentSync(to)) throw new Error('DeepSeek Harness 安装位置已被占用，未改动原文件')
        if (forward) options.signal?.throwIfAborted()
      }
      // The shared transaction already retries retirement. Never multiply its retry budget.
      if (from !== active && to !== active) {
        retirements += 1
        if (retirementCode) options.onStep?.('retry', { stage: 'retire', attempt: retirements, code: retirementCode })
        try {
          await beforeMove()
          return await fs.promises.rename(from, to)
        } catch (error) {
          if (temporarilyUnavailable(error)) retirementCode = error.code
          throw error
        }
      }
      // Ownership checks can hit the same lock as rename. Share one retry budget
      // and repeat all checks on each attempt, including when restoring a backup.
      const operation = to === backup ? 'backup' : from === stage ? 'promote' : 'rollback'
      await retryLocalOperation(forward ? options : { onStep: options.onStep }, operation, async () => {
        await beforeMove()
        await fs.promises.rename(from, to)
      })
    },
  }
}

/** The caller owns the InstallationQueue claim for both this tool and the selected Node runtime. */
export async function ensureHarnessInstallation(options: HarnessInstallOptions): Promise<HarnessInstallation> {
  options.signal?.throwIfAborted()
  const node = await resolveHarnessNodeBinary(options.nodeExecutable, options)
  const root = harnessRoot(options)
  const trustedOnly = protectedWindows(options)
  try {
    if (trustedOnly) await ensureTrustedDirectory(managedProductRoot())
    if (trustedOnly || process.platform !== 'win32') await ensureTrustedDirectory(root)
    else ensureSafeDataDirectory(root, label)
  } catch (error) {
    checkDirectoryTimeout(error)
    throw error
  }
  assertTrustedLocation(root, options)

  const transaction = await fs.promises.mkdtemp(path.join(root, 'install-'))
  const workspace = directoryIdentity(transaction)
  let cache: { directory: string; identity: string } | undefined
  let preserve = false
  try {
    const clean = {
      HOME: transaction, USERPROFILE: transaction, TEMP: transaction, TMP: transaction, TMPDIR: transaction,
      PATH: path.dirname(node),
    }
    const env = trustedOnly ? trustedCommandEnvironment(clean) : clean
    const result = await options.executeCommand({ executable: node, argv: ['--version'] }, {
      env, cwd: transaction, trustedOnly, trustedPaths: [transaction], timeoutMs: 10_000,
      signal: options.signal, maxOutputBytes: 4096,
    }).catch((cause: unknown) => {
      if (localCheckTimedOut(cause)) throw new Error('DeepSeek Harness 运行环境版本检查超时', { cause })
      throw cause
    })
    if (!supportsHarnessNode(result.stdout.trim())) throw new Error('请先升级到 DeepSeek Harness 支持的 Node.js 版本')
    options.signal?.throwIfAborted()
    const current = await retryLocalOperation(options, 'inspect', () => currentInstallation(options))
    if (current) return current
    const active = path.join(root, release.version)
    const checkTarget = () => retryLocalOperation(options, 'check-target', () => assertManagedTarget(active, true))
    await checkTarget()
    const stage = path.join(transaction, 'package')
    cache = await installInto(stage, transaction, node, env, options)
    options.onStep?.('replace')
    await checkTarget()
    ensureSafeDataDirectory(active, label)
    assertPlainDirectory(active, process.platform)
    options.signal?.throwIfAborted()
    const swapped = await replaceManagedNpmPrefixAtomically(active, stage, transaction, async () => {
      await retryLocalOperation(options, 'verify-installed', () => verifyInstallation(active, options))
    }, harnessMoves(active, stage, workspace, options))
    preserve = !swapped.backupRetired
    return { version: release.version, entrypoint: path.join(active, 'node_modules', release.name, release.bin) }
  } catch (error) {
    if (error instanceof ManagedNpmRollbackError) preserve = true
    throw error
  } finally {
    // A retained backup can be the only recoverable copy. Only the separate
    // npm cache created by this transaction is disposable in that case.
    if (sameDirectory(transaction, workspace)) {
      if (!preserve) {
        await fs.promises.rm(transaction, { recursive: true, force: true, maxRetries: 2 }).catch(() => {})
      } else if (cache && sameDirectory(cache.directory, cache.identity)) {
        await fs.promises.rm(cache.directory, { recursive: true, force: true }).catch(() => {})
      }
    }
  }
}
