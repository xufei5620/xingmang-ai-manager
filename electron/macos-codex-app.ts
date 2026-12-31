import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { CommandRunnerError, runCommand, trustedCommandEnvironment, type CommandSpec } from './command-runner'
import { darwinDeepVerificationTimeoutMs, darwinDeveloperIdVerificationArgv } from './macos-code-signing'
import { readMacosExecutableArchitectures } from './macos-executable-architectures'
import { describeProbeFailure } from './probe-failure'
import { openDirectory } from './open-directory'

const bundleIdentifier = 'com.openai.codex'
const openAiTeamIdentifier = '2DC432GLL2'
const maximumInfoPlistBytes = 1024 * 1024
const maximumCommandOutputBytes = 64 * 1024
const maximumApplicationDirectoryEntries = 512
const applicationDiscoveryBudgetMs = 2_000
/** The budget for every probe below except the deep signature verification. */
export const commandTimeoutMs = 5_000
/**
 * `codesign --verify --deep` is the one probe in this module whose cost scales
 * with bundle size instead of completing in milliseconds: 1.79s against the
 * 1.4 GB Codex.app on Apple silicon with a warm page cache, but 22.77s on a
 * customer's Intel Mac. It used to get 15s here while installing the very same
 * bundle got the full darwinDeepVerificationTimeoutMs, so that Mac installed
 * Codex and then reported every detection as unfinished, retries included: a
 * timeout kills the walk and the next one starts over from the first file.
 * Detection now gets the installer's budget (see macos-code-signing.ts).
 *
 * Widening only this one call is affordable because it is rarely paid:
 * verifiedBundles below caches a pass for up to verificationCacheTtlMs and
 * pendingVerifications lets concurrent callers share one walk, so in steady
 * state a bundle's deep verification is exercised at most once every 5
 * minutes, not on every scan. Every other probe here (plutil, sysctl, arch,
 * mdfind, osascript, and any future non-deep codesign call) stays on the
 * narrow commandTimeoutMs: none of them are ever slow, and widening a budget
 * that is actually spent on every scan would just make a genuine hang take
 * longer to surface.
 */
export const deepVerificationTimeoutMs = darwinDeepVerificationTimeoutMs

/**
 * Routes by the --deep flag rather than by executable alone, so a future
 * non-deep codesign call added to this module — a plain signature check, as
 * cheap as everything else here — is not silently handed the wide budget
 * meant only for the walk through every nested code object inside Codex.app.
 */
export function resolveSystemCommandTimeoutMs(executable: string, argv: readonly string[]): number {
  return executable === '/usr/bin/codesign' && argv.includes('--deep')
    ? deepVerificationTimeoutMs
    : commandTimeoutMs
}

/**
 * Deep signature verification is the only expensive step here, and
 * inspectCodexDesktop reruns it on every scan.
 *
 * The result is cached against a fingerprint of the bundle rather than paid
 * every time: an upgrade replaces the bundle and its executable, which
 * changes the fingerprint and forces a fresh verification. The bounded
 * lifetime exists because a directory's mtime does not follow edits to files
 * nested deep inside it, so a fingerprint alone could keep a stale pass alive
 * indefinitely; this caps that window instead.
 */
const verificationCacheTtlMs = 5 * 60_000
const verifiedBundles = new Map<string, { fingerprint: string; verifiedAt: number }>()
/**
 * Deep verifications still running, by bundle and fingerprint. The home page
 * scan, the Codex model-catalog check and a launch can all ask about the same
 * bundle within the same few seconds after startup. On a slow Mac every extra
 * walk competes for the same disk and CPU and pushes all of them toward the
 * timeout, so a caller that finds one running for the same bundle state waits
 * for it instead of starting another. That is the standard verifiedBundles
 * already applies to a finished pass, applied a little earlier.
 */
const pendingVerifications = new Map<string, Promise<void>>()

function bundleFingerprint(
  bundleStats: fs.Stats,
  infoStats: fs.Stats,
  executableStats: fs.Stats,
): string {
  return [
    bundleStats.dev, bundleStats.ino, bundleStats.mtimeMs,
    infoStats.mtimeMs, infoStats.size,
    executableStats.dev, executableStats.ino, executableStats.mtimeMs, executableStats.size,
  ].join(':')
}

/** Drops every cached verification. Exists so tests do not leak state into each other. */
export function resetMacosCodexAppVerificationCache(): void {
  verifiedBundles.clear()
  pendingVerifications.clear()
}

function verifyBundleSignature(canonical: string, fingerprint: string, command: SystemCommandRunner): Promise<void> {
  const key = `${canonical}\0${fingerprint}`
  const pending = pendingVerifications.get(key)
  if (pending) return pending
  const verification = (async () => {
    await command('/usr/bin/codesign', darwinDeveloperIdVerificationArgv(
      openAiTeamIdentifier,
      canonical,
      { bundleIdentifier, deep: true },
    ))
    // Only a pass is remembered. A failure must be retried on the next scan, or a
    // single transient error would be cached as if the bundle were rejected.
    verifiedBundles.set(canonical, { fingerprint, verifiedAt: Date.now() })
  })()
  pendingVerifications.set(key, verification)
  const forget = () => {
    if (pendingVerifications.get(key) === verification) pendingVerifications.delete(key)
  }
  verification.then(forget, forget)
  return verification
}

export interface MacosCodexAppInfo {
  path: string
  version: string | null
  /**
   * null = 这次没查出它开没开（osascript 报错、超时或回了看不懂的话）。不能折成 false：
   * 保存配置那边拿「没开」当放行，Codex 开着时改它的配置，两边会互相覆盖。
   */
  running: boolean | null
}

/**
 * inspectMacosCodexApp never throws — see the `inspect*` naming convention —
 * so a caller that could not reach a conclusion still needs a way to say so
 * without being confused for a confirmed absence. `app` is null both when no
 * bundle was found and when detection could not finish; `detectionFailed` is
 * what tells those two states apart. A definitive match always carries
 * `detectionFailed: false`: once one candidate is confirmed installed and
 * signed, an execution failure hit while checking some other, unrelated
 * candidate earlier in the scan is moot.
 */
export interface MacosCodexAppInspection {
  app: MacosCodexAppInfo | null
  detectionFailed: boolean
  detectionError: string | null
  /**
   * Canonical paths of the bundles that identified themselves as Codex and were
   * conclusively turned down (see isBundleRejection), as opposed to left
   * unchecked; `detectionFailed` alone cannot tell the two apart. Checking
   * again gives the same answer, so a caller must not describe one of these as
   * a detection that merely did not finish. Absent when there are none.
   */
  rejectedPaths?: string[]
}

export interface MacosCodexAppInspectionOptions {
  architecture?: NodeJS.Architecture
  homeDirectory?: string
  systemApplicationsDirectory?: string
  /** 仅工作台落位前由安装器传入本次已核验的暂存包规范路径。 */
  stagedBundlePath?: string
  runSystemCommand?: (
    executable: string,
    argv: readonly string[],
  ) => Promise<string>
}

/**
 * Opens an already verified bundle through LaunchServices, using the same
 * workspace deep link as the official `codex app` command. The caller must
 * obtain appPath from inspectMacosCodexApp before executing this plan.
 * A null workspace (the remembered folder is gone) opens the app with no deep
 * link, so Codex returns to its own last project, as the Windows launch does.
 */
export function buildMacosCodexAppLaunchPlan(
  appPath: string,
  workspace: string | null,
  codexHome?: string,
  appArguments: readonly string[] = [],
): CommandSpec {
  if (
    !path.posix.isAbsolute(appPath)
    || path.posix.extname(appPath) !== '.app'
    || appPath.includes('\0')
    || appPath.length > 32_767
  ) {
    throw new Error('Codex 桌面端应用路径无效，请重新检测')
  }
  if (
    workspace !== null
    && (!path.isAbsolute(workspace) || workspace.includes('\0') || workspace.length > 32_767)
  ) {
    throw new Error('Codex 桌面端的项目文件夹无效')
  }
  if (
    codexHome !== undefined
    && (!path.isAbsolute(codexHome) || codexHome.includes('\0') || codexHome.length > 32_767)
  ) {
    throw new Error('Codex 配置目录无效')
  }
  const argv = ['-a', appPath]
  // LaunchServices starts the application outside open's process tree. Pass
  // the selected config root explicitly rather than relying on inheritance.
  if (codexHome !== undefined) argv.push('--env', `CODEX_HOME=${codexHome}`)
  if (workspace !== null) {
    const url = new URL('codex://threads/new')
    url.searchParams.set('path', workspace)
    argv.push(url.href)
  }
  // open 把 --args 之后的原样交给新拉起的 Codex（codex-desktop-startup-route.ts 拼的启动参数）；Codex
  // 已经开着时 LaunchServices 只把链接交过去，参数丢掉，和 Windows 一样。
  if (appArguments.some((argument) => !argument.startsWith('--') || argument.includes('\0') || argument.length > 2_048)) {
    throw new Error('Codex 桌面端启动参数无效')
  }
  if (appArguments.length) argv.push('--args', ...appArguments)
  return { executable: '/usr/bin/open', argv }
}

type SystemCommandRunner = NonNullable<MacosCodexAppInspectionOptions['runSystemCommand']>

function isAppCandidate(value: string): boolean {
  return Boolean(value)
    && !value.includes('\0')
    && path.isAbsolute(value)
    && path.extname(value) === '.app'
}

/**
 * Every bundle-inspection command runs through runCommand.
 *
 * The result of these commands is what decides whether a bundle is the official
 * Codex.app, so their environment must not be inherited from this process: the
 * caller controls variables that change what a child loads before it runs, and
 * handing those to the very processes a trust decision reads inverts the check.
 * trustedCommandEnvironment strips that set — the same one used everywhere else a
 * command crosses a trust boundary — which is why this was the only such call site
 * left passing none.
 *
 * Going through runCommand rather than execFile directly also picks up the shared
 * output bound, the cancellable bounded lifecycle, and the credential redaction
 * applied to command errors, instead of keeping a second private implementation of
 * all three.
 */
export async function runSystemCommand(executable: string, argv: readonly string[]): Promise<string> {
  const result = await runCommand({ executable, argv }, {
    env: trustedCommandEnvironment(),
    timeoutMs: resolveSystemCommandTimeoutMs(executable, argv),
    maxOutputBytes: maximumCommandOutputBytes,
    windowsHide: true,
  })
  return executable === '/usr/bin/codesign' ? `${result.stdout}\n${result.stderr}` : result.stdout
}

function standardCandidate(directory: string | undefined, applicationName = 'Codex.app'): string | null {
  if (!directory || directory.includes('\0') || !path.isAbsolute(directory)) return null
  return path.join(directory, applicationName)
}

function isMissingPath(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

async function canonicalAppCandidate(candidate: string): Promise<string | null> {
  if (!isAppCandidate(candidate)) return null
  try {
    const canonical = await fs.promises.realpath(candidate)
    if (!isAppCandidate(canonical) || !(await fs.promises.stat(canonical)).isDirectory()) return null
    const info = await fs.promises.lstat(path.join(canonical, 'Contents', 'Info.plist'))
    if (!info.isFile() || info.size > maximumInfoPlistBytes) return null
    return canonical
  } catch (error) {
    if (isMissingPath(error)) return null
    throw error
  }
}

/** Spotlight may not have indexed a new or renamed installation yet. */
async function* applicationDirectoryCandidates(directory: string): AsyncGenerator<string> {
  if (!directory || directory.includes('\0') || !path.isAbsolute(directory)) return
  try {
    const entries = await openDirectory(directory)
    let count = 0
    for await (const entry of entries) {
      if (++count > maximumApplicationDirectoryEntries) {
        throw new Error('应用目录条目过多，Codex 检测未能完成')
      }
      if ((entry.isDirectory() || entry.isSymbolicLink()) && path.extname(entry.name) === '.app') {
        yield path.join(directory, entry.name)
      }
    }
  } catch (error) {
    if (!isMissingPath(error)) throw error
  }
}

/** This Mac could not be asked what it runs; it says nothing about the bundle being checked. */
class ArchitectureProbeUnavailable extends Error {}

function createArchitectureCheck(
  architecture: NodeJS.Architecture,
  command: SystemCommandRunner,
): (architectures: readonly string[]) => Promise<boolean> {
  let hardwareArm64: Promise<boolean> | undefined
  let rosettaAvailable: Promise<boolean> | undefined
  return async (architectures) => {
    if (architecture === 'arm64') {
      if (architectures.includes('arm64')) return true
      if (!architectures.includes('x86_64')) return false
      rosettaAvailable ??= (async () => {
        try {
          // Run only Apple's no-op executable, never the unverified candidate.
          await command('/usr/bin/arch', ['-x86_64', '/usr/bin/true'])
          return true
        } catch (error) {
          throw new ArchitectureProbeUnavailable(`无法确认 Mac 的 Rosetta 兼容环境：${describeProbeFailure(error)}`)
        }
      })()
      return rosettaAvailable
    }
    if (architecture !== 'x64') return false
    if (architectures.includes('x86_64')) return true
    if (!architectures.includes('arm64')) return false
    // process.arch describes this Electron process. An x64 build under Rosetta
    // can still open the native arm64 Codex bundle through LaunchServices.
    hardwareArm64 ??= (async () => {
      try {
        const arm64 = (await command('/usr/sbin/sysctl', ['-n', 'hw.optional.arm64'])).trim()
        if (arm64 === '1') return true
        if (arm64 === '0') return false
        throw new Error('macOS 硬件架构检测返回了无效结果')
      } catch (error) {
        // A failed sysctl, including a non-zero exit, does not prove Intel hardware.
        throw new ArchitectureProbeUnavailable(`无法确认 Mac 是否支持 arm64：${describeProbeFailure(error)}`)
      }
    })()
    return hardwareArm64
  }
}

function propertyValue(output: string): string | null {
  const value = output.trim()
  return value && !value.includes('\0') && !/[\r\n]/.test(value) ? value : null
}

function versionValue(output: string): string | null {
  const value = propertyValue(output)
  return value && /^\d+(?:\.\d+){1,3}$/.test(value) ? value : null
}

interface CandidateInspection {
  app: { path: string, version: string | null } | null
  detectionFailed: boolean
  detectionError: string | null
  rejectedPath?: string
}

/** Shared by every early "this candidate is not a match" exit below. */
const notAMatch: CandidateInspection = { app: null, detectionFailed: false, detectionError: null }

/**
 * Tells a bundle that failed validation apart from a check that never reached
 * an answer. Only the latter can come out differently next time: a command
 * that timed out or never started, a file that could not be read, or a Mac
 * that could not be asked what it runs. Anything else is the bundle's own
 * answer (codesign or plutil ran and exited non-zero, the executable is
 * missing, not a usable Mach-O file or built for another CPU), and stays the
 * same however often it is checked.
 */
function isBundleRejection(error: unknown): boolean {
  if (error instanceof CommandRunnerError) return error.code === 'EXIT_NON_ZERO'
  if (error instanceof ArchitectureProbeUnavailable) return false
  if (typeof (error as NodeJS.ErrnoException | null)?.code === 'string') return isMissingPath(error)
  return true
}

/**
 * Known names and Spotlight hits retain even initial metadata failures: a
 * non-zero plutil exit may mean unreadable data, not a different bundle ID.
 * Once a bundle identifies itself as Codex, failed validation must stay visible
 * instead of suggesting installation again. It is never returned as launchable.
 * codesign output must never replace its exit status (macos-code-signing.ts).
 * Architecture probes wrap every failure, including non-zero exits, because
 * an unavailable hardware/Rosetta check cannot establish incompatibility.
 * Timeouts, spawn errors and inaccessible bundle paths likewise leave
 * detection incomplete instead of confirming an absent installation.
 */
async function inspectCandidate(
  candidate: string,
  inspectedPaths: Set<string>,
  command: SystemCommandRunner,
  supportsArchitecture: (architectures: readonly string[]) => Promise<boolean>,
  reportUnidentifiedFailure = true,
): Promise<CandidateInspection> {
  // The canonical bundle path, once the bundle has identified itself as Codex.
  let identified: string | null = null
  try {
    const canonical = await canonicalAppCandidate(candidate)
    if (!canonical || inspectedPaths.has(canonical)) return notAMatch
    inspectedPaths.add(canonical)

    const infoPath = path.join(canonical, 'Contents', 'Info.plist')
    const identifier = propertyValue(await command('/usr/bin/plutil', [
      '-extract',
      'CFBundleIdentifier',
      'raw',
      '-o',
      '-',
      infoPath,
    ]))
    if (identifier !== bundleIdentifier) return notAMatch
    identified = canonical

    const executableName = propertyValue(await command('/usr/bin/plutil', [
      '-extract',
      'CFBundleExecutable',
      'raw',
      '-o',
      '-',
      infoPath,
    ]))
    if (
      !executableName
      || executableName === '.'
      || executableName === '..'
      || path.basename(executableName) !== executableName
    ) throw new Error('已找到 Codex，但应用的可执行文件信息无效')
    const executablePath = path.join(canonical, 'Contents', 'MacOS', executableName)
    const executableStats = await fs.promises.lstat(executablePath)
    if (!executableStats.isFile() || executableStats.isSymbolicLink() || (executableStats.mode & 0o111) === 0) {
      throw new Error('已找到 Codex，但应用的可执行文件类型或权限无效')
    }

    const architectures = await readMacosExecutableArchitectures(executablePath)
    if (!await supportsArchitecture(architectures)) throw new Error('已找到 Codex，但应用架构与此 Mac 不兼容')

    const [bundleStats, infoStats] = await Promise.all([
      fs.promises.lstat(canonical),
      fs.promises.lstat(infoPath),
    ])
    const fingerprint = bundleFingerprint(bundleStats, infoStats, executableStats)
    const cached = verifiedBundles.get(canonical)
    const stillVerified = cached !== undefined
      && cached.fingerprint === fingerprint
      && Date.now() - cached.verifiedAt < verificationCacheTtlMs
    if (!stillVerified) await verifyBundleSignature(canonical, fingerprint, command)

    let version: string | null = null
    try {
      version = versionValue(await command('/usr/bin/plutil', [
        '-extract',
        'CFBundleShortVersionString',
        'raw',
        '-o',
        '-',
        infoPath,
      ]))
    } catch {
      // A valid bundle remains installed when its optional display version is unavailable.
    }
    return { app: { path: canonical, version }, detectionFailed: false, detectionError: null }
  } catch (error) {
    if (identified === null && !reportUnidentifiedFailure) return notAMatch
    return {
      app: null,
      detectionFailed: true,
      detectionError: describeProbeFailure(error),
      ...(identified !== null && isBundleRejection(error) ? { rejectedPath: identified } : {}),
    }
  }
}

/**
 * Codex 桌面端开没开着：true / false / null（查不出来）。「查不出来」不当成「没在跑」：
 * 拿它决定要不要断开加速的调用方不能因为一次查询失败就把人断掉，检测结果里的 running
 * 也用它，保存配置那边才不会在 Codex 开着时去改它的配置。
 */
export async function probeMacosCodexRunning(command: SystemCommandRunner = runSystemCommand): Promise<boolean | null> {
  try {
    const output = (await command('/usr/bin/osascript', ['-e', 'application id "com.openai.codex" is running'])).trim()
    return output === 'true' ? true : output === 'false' ? false : null
  } catch {
    return null
  }
}

// 一次只读查询同时认应用和启动时间。多个同名实例时不知道 open 会唤起哪一个，
// 不能拿其中最老的一份要求客户退出。不是 LaunchServices 启动的也可能没有日期。
// 系统脚本把 64 位整数交成文字（真机上是 '1'），不转成数字就永远对不上，每次都落到「查不准」。
const codexLaunchTimeScript = `
ObjC.import('AppKit')
function run() {
  const apps = $.NSRunningApplication.runningApplicationsWithBundleIdentifier('${bundleIdentifier}')
  const count = Number(apps.count)
  if (count === 0) return 'stopped'
  if (count !== 1) return 'unknown'
  const date = apps.objectAtIndex(0).launchDate
  if (date.isNil()) return 'unknown'
  return String(Math.floor(date.timeIntervalSince1970 * 1000))
}`

/** 毫秒时间戳；查不准时只提醒，不拦住打开。 */
export async function probeMacosCodexLaunchTime(command: SystemCommandRunner = runSystemCommand): Promise<number | 'stopped' | null> {
  try {
    const output = (await command('/usr/bin/osascript', ['-l', 'JavaScript', '-e', codexLaunchTimeScript])).trim()
    if (output === 'stopped') return output
    const time = Number(output)
    return /^[1-9]\d*$/.test(output) && Number.isSafeInteger(time) ? time : null
  } catch {
    return null
  }
}

export async function inspectMacosCodexApp(
  options: MacosCodexAppInspectionOptions = {},
): Promise<MacosCodexAppInspection> {
  const command = options.runSystemCommand ?? runSystemCommand
  const architecture = options.architecture ?? process.arch
  const supportsArchitecture = createArchitectureCheck(architecture, command)
  const homeDirectory = options.homeDirectory ?? os.homedir()
  const systemApplicationsDirectory = options.systemApplicationsDirectory ?? '/Applications'
  const inspectedPaths = new Set<string>()
  // Spotlight 可能已经收录待安装的 ChatGPT.app。只跳过这一份，否则会报已安装，
  // 随后安装器清理暂存目录，客户手里却没有应用。其他目录的同名包照常核验。
  if (options.stagedBundlePath) inspectedPaths.add(options.stagedBundlePath)
  // The official macOS bundle has shipped under both names. Its stable
  // identity is CFBundleIdentifier=com.openai.codex; the filename is only a
  // LaunchServices presentation detail and must not decide installation state.
  const standardCandidates = [
    standardCandidate(systemApplicationsDirectory, 'Codex.app'),
    standardCandidate(systemApplicationsDirectory, 'ChatGPT.app'),
    standardCandidate(homeDirectory && path.join(homeDirectory, 'Applications'), 'Codex.app'),
    standardCandidate(homeDirectory && path.join(homeDirectory, 'Applications'), 'ChatGPT.app'),
  ]
  // Collects every execution failure seen along the way so a definitive match
  // found later still wins outright, while an inconclusive scan reports every
  // check that never produced an answer instead of only the last one.
  const failures = new Set<string>()
  const rejectedPaths: string[] = []

  for (const candidate of standardCandidates) {
    if (!candidate) continue
    const inspected = await inspectCandidate(candidate, inspectedPaths, command, supportsArchitecture)
    if (inspected.app) {
      return {
        app: { ...inspected.app, running: await probeMacosCodexRunning(command) },
        detectionFailed: false,
        detectionError: null,
      }
    }
    if (inspected.detectionError) failures.add(inspected.detectionError)
    if (inspected.rejectedPath) rejectedPaths.push(inspected.rejectedPath)
  }

  let spotlightOutput = ''
  try {
    spotlightOutput = await command('/usr/bin/mdfind', [
      'kMDItemCFBundleIdentifier == "com.openai.codex"',
    ])
  } catch (error) {
    // A later directory match can still confirm installation when Spotlight
    // is unavailable. Retain this failure only if no verified bundle is found.
    failures.add(describeProbeFailure(error))
  }

  for (const candidate of spotlightOutput.split('\n').map((line) => line.replace(/\r$/, ''))) {
    const inspected = await inspectCandidate(candidate, inspectedPaths, command, supportsArchitecture)
    if (inspected.app) {
      return {
        app: { ...inspected.app, running: await probeMacosCodexRunning(command) },
        detectionFailed: false,
        detectionError: null,
      }
    }
    if (inspected.detectionError) failures.add(inspected.detectionError)
    if (inspected.rejectedPath) rejectedPaths.push(inspected.rejectedPath)
  }

  // This fallback walks metadata only, without entering bundles or recursing.
  // The deadline stops new probes; an already-started command keeps its own
  // bounded timeout, including deep verification of an identified Codex.
  const discoveryDeadline = Date.now() + applicationDiscoveryBudgetMs
  for (const directory of [systemApplicationsDirectory, path.join(homeDirectory, 'Applications')]) {
    try {
      for await (const candidate of applicationDirectoryCandidates(directory)) {
        if (Date.now() >= discoveryDeadline) throw new Error('应用目录扫描达到时间上限，Codex 检测未能完成')
        // A random application's unreadable metadata is not evidence of a
        // broken Codex. Known names, Spotlight hits and matched identities
        // keep their errors; unrelated candidates remain only search hints.
        const expectedName = /codex|chatgpt/i.test(path.basename(candidate))
        const inspected = await inspectCandidate(candidate, inspectedPaths, command, supportsArchitecture, expectedName)
        if (inspected.app) {
          return {
            app: { ...inspected.app, running: await probeMacosCodexRunning(command) },
            detectionFailed: false,
            detectionError: null,
          }
        }
        if (inspected.detectionError) failures.add(inspected.detectionError)
        if (inspected.rejectedPath) rejectedPaths.push(inspected.rejectedPath)
      }
    } catch (error) {
      failures.add(describeProbeFailure(error))
    }
  }

  return {
    app: null,
    detectionFailed: failures.size > 0,
    detectionError: failures.size > 0 ? [...failures].join('；') : null,
    ...(rejectedPaths.length > 0 ? { rejectedPaths } : {}),
  }
}
