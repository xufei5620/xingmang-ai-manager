import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { cliCatalog, type ProviderId } from './catalog'
import { readBoundedFileSize, readBoundedUtf8FileSync } from './bounded-file'
import { findMissingCliNativePackage } from './cli-native-package'
import { isCodexDesktopExecutable } from './codex-desktop'
import { releaseStagedDarwinCli } from './darwin-cli-staging'
import { verifyDarwinClaudeNativeExecutable } from './macos-claude'
import { DarwinCliProvenanceError } from './macos-code-signing'
import {
  commandEnvironment,
  findExecutable,
  isUserWritablePath,
  runCommand,
  trustedCommandEnvironment,
  type CommandSpec,
} from './command-runner'
import {
  resolveDarwinCodexStandaloneSelection,
  stageDarwinCodexStandaloneSelection,
  type DarwinCodexCommandResult,
  type DarwinCodexStandaloneSelection,
} from './macos-codex'
import {
  resolveDarwinGrokCanonicalSelection,
  stageDarwinGrokCanonicalSelection,
} from './macos-grok'
import {
  npmPrefixGlobalRoot,
  resolveNpmHomeDirectory,
  resolveUserNpmrcPath,
  resolveWindowsNpmInstallPrefix,
} from './npm-user-prefix'
import { sameLocalPathIdentity } from './path-identity'
import { localPathPresentSync } from './safe-local-data'
import type { ToolStatus } from './system-service'
import { stageVerifiedNativeCli } from './trusted-native-cli'
import { uiPageNames } from './ui-page-names'
import { isNewerVersion } from './versions'
import { isSafeWindowsNpmUninstallTarget, powerShellLiteral, type WindowsCliExecutionMode } from './windows-elevation'
import { inspectWindowsExecutableMachine } from './windows-processor'

export type CliInstallSource = 'npm' | 'native'

/**
 * How the install should be described to the user. Both `native` and `path`
 * map onto the internal `source: 'native'` (anything found without an npm
 * package root); they are split apart by whether the executable sits in an
 * official native-installer directory, so the home page can say "官方安装器"
 * for one and "其他来源" for the other.
 */
export type CliInstallDisplaySource = 'npm' | 'native' | 'path'

export interface CliUninstallCapability {
  available: boolean
  reason: string | null
  manualCommand: string | null
  targetId?: string
  external?: boolean
  displayDirectory?: string
  /** 卸载需要交给以登录用户身份运行的命令窗口，不能在提权主进程里直接执行。 */
  delegated?: boolean
}

export interface CliInstallation {
  commandPath: string
  installDirectory: string
  packageRoot: string | null
  npmPrefix: string | null
  packageVersion?: string | null
  source: CliInstallSource
}

export interface ResolveCliInstallationOptions {
  env?: NodeJS.ProcessEnv
  executablePath?: string | null
  npmExecutable?: string | null
  npmGlobalRoot?: string | null
  platform?: NodeJS.Platform
  /** 工作台补装前只看本地证据。查不清命令是否存在时不能按缺失处理。 */
  readOnly?: boolean
  queryNpmRoot?: (npmExecutable: string, env: NodeJS.ProcessEnv) => Promise<string | null>
}

export interface ResolveCliCommandOptions {
  arch?: NodeJS.Architecture
  /** Test seam for an already selected, trusted command entry point. */
  executablePath?: string | null
  /** Optional discovery seams used by isolated platform tests. */
  npmExecutable?: string | null
  npmGlobalRoot?: string | null
  queryNpmRoot?: ResolveCliInstallationOptions['queryNpmRoot']
  platform?: NodeJS.Platform
  runCommand?: (
    spec: { executable: string; argv: readonly string[] },
  ) => Promise<DarwinCodexCommandResult>
  darwinStagingRetention?: 'ephemeral' | 'retained'
  /**
   * JS 写的工具先在这几个目录里找 node：Mac 上客户自己那份太旧时是本软件代下的那份
   * （第三十四批 A）。只决定拿哪个 node 跑工具，交给工具的环境不变。
   */
  nodeDirectories?: readonly string[]
}

/**
 * Mac 上命令行里找到的 Codex / Grok 不是 npm 装的，又核不出是官方安装器那一份：目录对不上、签名不是
 * OpenAI / xAI 的、或者报的版本和目录写的对不上（Mac 验收 R1：测试机上是第三方打的 Codex 包）。
 * 星芒不跑来路不明的程序，打开时说这一句；首页同一个判断给「使用星芒安装」（ToolStatus.unrecognizedInstall）。
 * 抄盘、起进程这类说明不了来路的失败不算这一种，照旧按原样报。
 */
export class UnrecognizedDarwinCliError extends Error {
  constructor(cause: unknown) {
    super(`该工具并非由星芒安装，星芒无法核对其是否为官方原版，为安全起见未打开。请${uiPageNames().installOurs}，安装完成后即可打开。`, { cause })
  }
}

/** 选中的那一份认不出（布局不对）就是 R1 那一种；核签名、核版本没过的同样算。 */
async function stageRecognizedDarwinSelection<T>(select: () => T, stage: (selection: T) => Promise<string>): Promise<{ selection: T; executable: string }> {
  let selection: T
  try {
    selection = select()
  } catch (error) {
    throw new UnrecognizedDarwinCliError(error)
  }
  try {
    return { selection, executable: await stage(selection) }
  } catch (error) {
    if (error instanceof DarwinCliProvenanceError) throw new UnrecognizedDarwinCliError(error)
    throw error
  }
}

export interface ResolvedCliCommand extends CommandSpec {
  verifiedDarwinStandalone?: DarwinCodexStandaloneSelection
  release?: () => Promise<void>
}

export interface CliUninstallCapabilityOptions {
  managedNpmPrefix?: string | null
  managedNativeDirectory?: string | null
  homeDirectory?: string
  platform?: NodeJS.Platform
  verifiedDarwinStandalone?: DarwinCodexStandaloneSelection | null
  windowsExecutionMode?: WindowsCliExecutionMode
}

interface PackageManifest {
  name?: unknown
  bin?: unknown
  version?: unknown
}

const MAX_PACKAGE_MANIFEST_BYTES = 256 * 1024
const CODEX_STANDALONE_VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-(?:alpha|beta)(?:\.\d+){0,2})?$/

function normalizedPathKey(value: string, platform: NodeJS.Platform): string {
  const resolved = path.resolve(value)
  return platform === 'win32' ? resolved.toLowerCase() : resolved
}

function equivalentPath(left: string, right: string, platform: NodeJS.Platform): boolean {
  const pathApi = platform === 'win32' ? path.win32 : path.posix
  const normalize = (value: string) => {
    const normalized = pathApi.resolve(value).replace(/[\\/]+$/, '')
    return platform === 'win32' ? normalized.toLowerCase() : normalized
  }
  return normalize(left) === normalize(right)
}

function shellSingleQuote(value: string): string {
  if (value.includes('\0')) throw new Error('卸载路径包含无效字符')
  return `'${value.replaceAll("'", `'"'"'`)}'`
}

function codexStandaloneManualUninstallCommand(
  installation: CliInstallation,
  selection: DarwinCodexStandaloneSelection | null | undefined,
  homeDirectory: string,
  platform: NodeJS.Platform,
): string | null {
  if (platform !== 'darwin' || !selection) return null
  const expectedCommand = path.posix.join(homeDirectory, '.local', 'bin', 'codex')
  if (
    installation.source !== 'native'
    || !equivalentPath(installation.commandPath, expectedCommand, platform)
    || !equivalentPath(selection.requestedExecutablePath, expectedCommand, platform)
  ) return null
  const standaloneRoot = path.posix.join(selection.codexHome, 'packages', 'standalone')
  const releasesRoot = path.posix.join(standaloneRoot, 'releases')
  if (
    !path.posix.isAbsolute(selection.codexHome)
    || selection.codexHome.includes('\0')
    || !CODEX_STANDALONE_VERSION_PATTERN.test(selection.version)
    || !/^(?:aarch64|x86_64)-apple-darwin$/.test(selection.target)
  ) return null
  const expectedReleaseRoot = path.posix.join(
    releasesRoot,
    `${selection.version}-${selection.target}`,
  )
  if (
    !equivalentPath(selection.releaseRoot, expectedReleaseRoot, platform)
    || !equivalentPath(
      selection.executablePath,
      path.posix.join(expectedReleaseRoot, 'bin', 'codex'),
      platform,
    )
  ) return null
  const trashRoot = path.posix.join(homeDirectory, '.Trash')

  return [
    `trash_root=${shellSingleQuote(trashRoot)} &&`,
    '/bin/mkdir -p "$trash_root" &&',
    'trash_dir=$(/usr/bin/mktemp -d "$trash_root/Codex-CLI.XXXXXXXX") &&',
    `/bin/mv ${shellSingleQuote(selection.requestedExecutablePath)} "$trash_dir/codex" &&`,
    `/bin/mv ${shellSingleQuote(standaloneRoot)} "$trash_dir/standalone"`,
  ].join('\n')
}

export function cliUninstallCapability(
  provider: ProviderId,
  installation: CliInstallation,
  options: CliUninstallCapabilityOptions = {},
): CliUninstallCapability {
  const platform = options.platform ?? process.platform
  if (installation.source === 'npm') {
    const managedPrefix = options.managedNpmPrefix
    if (
      managedPrefix
      && installation.npmPrefix
      && equivalentPath(managedPrefix, installation.npmPrefix, platform)
    ) {
      return { available: true, reason: null, manualCommand: null }
    }
    // The hazard is running a user-writable uninstall script with an elevated
    // token. Without elevation this is exactly what the user would run in their
    // own shell, so the restriction only belongs to the trusted-only mode.
    if ((options.windowsExecutionMode ?? 'trusted-only') === 'same-user') {
      return { available: true, reason: null, manualCommand: null, delegated: false }
    }
    const { npmPrefix: prefix, packageRoot } = installation
    const packageName = cliCatalog[provider].packageName
    if (!prefix || !packageRoot || (platform === 'win32'
      ? !isSafeWindowsNpmUninstallTarget({ prefix, packageRoot, packageName })
      : !path.posix.isAbsolute(prefix) || /[\0\r\n]/.test(prefix)
        || packageRoot !== path.posix.join(prefix, 'lib', 'node_modules', packageName))) {
      return { available: false, reason: '无法确认工具的安装目录，请重新检测后再卸载。', manualCommand: null }
    }
    // Only for pasting into the user's shell. The window takes structured data,
    // never this string. In PowerShell, bare npm can select a blocked npm.ps1.
    const quote = platform === 'win32' ? powerShellLiteral : shellSingleQuote
    return {
      available: true,
      delegated: true,
      reason: '当前为用户级或非托管 npm 安装，将以普通用户权限打开窗口执行卸载',
      manualCommand: `${platform === 'win32' ? 'npm.cmd' : 'npm'} uninstall -g ${quote(`--prefix=${prefix}`)} --ignore-scripts --no-audit --no-fund ${packageName}`,
    }
  }

  const pathApi = platform === 'win32' ? path.win32 : path.posix
  const homeDirectory = options.homeDirectory ?? os.homedir()
  const expectedDirectory = provider === 'grok'
    ? pathApi.join(homeDirectory, '.grok', 'bin')
    : provider === 'claude'
      ? pathApi.join(homeDirectory, '.local', 'bin')
      : null
  const managedNativeDirectory = options.managedNativeDirectory
  if (
    (expectedDirectory && equivalentPath(expectedDirectory, installation.installDirectory, platform))
    || (managedNativeDirectory && equivalentPath(
      managedNativeDirectory,
      installation.installDirectory,
      platform,
    ))
  ) {
    return { available: true, reason: null, manualCommand: null }
  }
  if (provider === 'codex') {
    const manualCommand = codexStandaloneManualUninstallCommand(
      installation,
      options.verifiedDarwinStandalone,
      homeDirectory,
      platform,
    )
    if (manualCommand) {
      return {
        available: false,
        reason: '已识别 OpenAI 官方 standalone 安装；为保留配置和会话，请按教程将 CLI 程序移动到废纸篓',
        manualCommand,
      }
    }
  }
  return {
    available: false,
    reason: '当前安装来源或目录不支持安全自动卸载，请使用该发行版自带的卸载方式',
    manualCommand: null,
  }
}

function uniquePaths(values: Array<string | null | undefined>, platform: NodeJS.Platform): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const value of values) {
    if (!value || value.includes('\0')) continue
    const resolved = path.resolve(value)
    const key = normalizedPathKey(resolved, platform)
    if (seen.has(key)) continue
    seen.add(key)
    result.push(resolved)
  }
  return result
}

function isFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile()
  } catch {
    return false
  }
}

/**
 * Claude Code keeps the cross-platform npm bin name `claude.exe`, even on
 * macOS and Linux. Its postinstall replaces that placeholder with the native
 * Mach-O/ELF binary. Do not infer the interpreter from the suffix alone.
 */
function isPosixNativeExecutable(filePath: string): boolean {
  let handle: number | null = null
  try {
    handle = fs.openSync(filePath, 'r')
    const header = Buffer.alloc(4)
    const bytesRead = fs.readSync(handle, header, 0, header.length, 0)
    if (bytesRead < header.length) return false
    const magic = header.readUInt32BE(0)
    return [
      // Mach-O thin and universal binaries.
      0xfeedface,
      0xcefaedfe,
      0xfeedfacf,
      0xcffaedfe,
      0xcafebabe,
      0xbebafeca,
      0xcafebabf,
      0xbfbafeca,
      // ELF binaries used by the Linux Claude packages.
      0x7f454c46,
    ].includes(magic)
  } catch {
    return false
  } finally {
    if (handle !== null) fs.closeSync(handle)
  }
}

function verifiedPackageFile(packageRoot: string, relativePath: string): string | null {
  if (!relativePath || relativePath.includes('\0')) return null
  try {
    const realRoot = fs.realpathSync(packageRoot)
    const realFile = fs.realpathSync(path.join(realRoot, relativePath))
    const relative = path.relative(realRoot, realFile)
    if (relative.startsWith('..') || path.isAbsolute(relative) || !isFile(realFile)) return null
    return realFile
  } catch {
    return null
  }
}

/**
 * Bin directories where the official native installers drop their launcher,
 * probed on top of PATH so a native install is still recognized when its
 * directory never made it onto PATH.
 *
 * - Claude Code's native installer puts the launcher at `~/.local/bin/claude`
 *   (`%USERPROFILE%\.local\bin\claude.exe` on Windows). The Windows installer
 *   has repeatedly shipped without adding that folder to the user PATH
 *   (anthropics/claude-code #21365, #86144), so PATH alone misses it.
 * - Codex's standalone installer puts the wrapper at `~/.local/bin/codex`; the
 *   real binary lives under `~/.codex/packages/standalone/current`
 *   (openai/codex #17022, #24035). The wrapper is the user-facing entry point,
 *   so probing the bin directory is enough.
 *
 * Only the launcher directory is listed; resolveCliInstallation still classifies
 * whatever it finds there. Paths sourced from the official install scripts, which
 * are unreachable from CI — see docs/CLI-NATIVE-INSTALLS.md.
 */
export function nativeInstallBinDirectories(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): string[] {
  const home = (platform === 'win32' ? env.USERPROFILE : env.HOME)?.trim()
    || os.homedir()
  if (!home) return []
  return uniquePaths([path.join(home, '.local', 'bin')], platform)
}

/** Orca may place a bundled launcher on PATH. Look through links as well as at the original entry. */
function isWorkbenchBundledCli(provider: ProviderId, platform: NodeJS.Platform, candidate: string): boolean {
  const location = candidate.replaceAll('\\', '/')
  if (provider === 'codex') {
    if (platform === 'win32' && (isCodexDesktopExecutable(candidate)
      || /\/WindowsApps\/OpenAI\.ChatGPT-Desktop_[^/]+__2p2nqsd0c76g0\/app\/resources\/(?:codex-cli\/bin\/)?codex(?:\.exe)?$/i.test(location))) {
      return true
    }
    if (platform === 'darwin' && /\/(?:Codex|ChatGPT)\.app\/Contents\/Resources\/(?:codex-cli\/bin\/)?codex$/i.test(location)) return true
  }
  const managed = /\/agent-runtimes\/(codex|claude|grok)\/[^/]+\/(?:bin\/)?\1(?:\.exe)?$/i.exec(location)
  return managed?.[1].toLowerCase() === provider
}

function commandCandidates(
  provider: ProviderId,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  options: ResolveCliInstallationOptions,
): string[] {
  const command = cliCatalog[provider].command
  const extensions = platform === 'win32'
    ? ['.cmd', '.exe', '.com', '']
    : ['']
  if (options.readOnly && platform === 'win32') extensions.push('.bat', '.ps1')
  const candidates: string[] = []
  let incomplete = false
  function probe(candidate: string) {
    if (!options.readOnly) {
      if (isFile(candidate)) candidates.push(candidate)
      return
    }
    try {
      // 不支持执行的脚本、同名目录都占着命令位置。继续找其它目录，已确认的安装优先。
      if (!fs.statSync(candidate).isFile() || /\.(bat|ps1)$/i.test(candidate)) {
        incomplete = true
      } else if (isWorkbenchBundledCli(provider, platform, candidate)
        || isWorkbenchBundledCli(provider, platform, fs.realpathSync(candidate))) {
        // 内置程序不算独立 CLI，也不能挡住排在后面的另一份。未知脚本仍需要复查。
        if (platform === 'win32' && !/\.exe$/i.test(candidate)) incomplete = true
      } else {
        candidates.push(candidate)
      }
    } catch (error) {
      // stat 跟随链接，断链和真正缺失都会报 ENOENT。
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT' || localPathPresentSync(candidate)) incomplete = true
    }
  }
  if (options.executablePath) {
    if (options.readOnly) probe(options.executablePath)
    else candidates.push(options.executablePath)
  }
  const directories = [
    ...(env.PATH ?? '').split(path.delimiter).filter(Boolean),
    ...nativeInstallBinDirectories(env, platform),
  ]
  for (const directory of directories) {
    for (const extension of extensions) probe(path.join(directory, `${command}${extension}`))
  }
  const paths = uniquePaths(candidates, platform)
  if (!paths.length && incomplete) throw new Error('无法确认命令行工具是否已安装。')
  return paths
}

function readManifest(packageRoot: string): PackageManifest | null {
  try {
    const source = readBoundedUtf8FileSync(
      path.join(packageRoot, 'package.json'),
      MAX_PACKAGE_MANIFEST_BYTES,
      'CLI package.json',
    )
    if (!source) return null
    return JSON.parse(source) as PackageManifest
  } catch {
    return null
  }
}

export function verifiedPackageRoot(packageRoot: string, packageName: string): string | null {
  const manifest = readManifest(packageRoot)
  if (manifest?.name !== packageName) return null
  try {
    const realRoot = fs.realpathSync(packageRoot)
    return fs.statSync(realRoot).isDirectory() ? realRoot : null
  } catch {
    return null
  }
}

function packagePath(root: string, packageName: string): string {
  return path.join(root, ...packageName.split('/'))
}

function globalRootFromPackageRoot(packageRoot: string, packageName: string): string {
  return packageName.split('/').reduce((current) => path.dirname(current), packageRoot)
}

function packageRootCandidates(
  provider: ProviderId,
  commandPaths: readonly string[],
  env: NodeJS.ProcessEnv,
  npmGlobalRoot: string | null,
  platform: NodeJS.Platform,
): string[] {
  const packageName = cliCatalog[provider].packageName
  const roots: Array<string | null | undefined> = []
  for (const commandPath of commandPaths) {
    const commandDirectory = path.dirname(commandPath)
    roots.push(
      packagePath(path.join(commandDirectory, 'node_modules'), packageName),
      packagePath(path.join(commandDirectory, '..', 'node_modules'), packageName),
      packagePath(path.join(commandDirectory, '..', 'lib', 'node_modules'), packageName),
    )
  }
  if (npmGlobalRoot) roots.push(packagePath(npmGlobalRoot, packageName))
  if (env.APPDATA) roots.push(packagePath(path.join(env.APPDATA, 'npm', 'node_modules'), packageName))
  if (env.npm_config_prefix) {
    roots.push(
      packagePath(path.join(env.npm_config_prefix, 'node_modules'), packageName),
      packagePath(path.join(env.npm_config_prefix, 'lib', 'node_modules'), packageName),
    )
  }
  return uniquePaths(roots, platform)
}

export function npmPrefixFromGlobalRoot(globalRoot: string | null): string | null {
  if (!globalRoot) return null
  const resolved = path.resolve(globalRoot)
  if (path.basename(resolved).toLowerCase() !== 'node_modules') return null
  const parent = path.dirname(resolved)
  return path.basename(parent).toLowerCase() === 'lib' ? path.dirname(parent) : parent
}

async function defaultQueryNpmRoot(
  npmExecutable: string,
  env: NodeJS.ProcessEnv,
): Promise<string | null> {
  try {
    const result = await runCommand({
      executable: npmExecutable,
      argv: ['root', '--global'],
      windowsPackageManager: 'npm',
    }, {
      env,
      timeoutMs: 8_000,
      maxOutputBytes: 256 * 1024,
    })
    const root = result.stdout.split(/\r?\n/).map((line) => line.trim()).find(Boolean)
    return root && path.isAbsolute(root) ? path.resolve(root) : null
  } catch {
    return null
  }
}

export async function findNpmExecutable(
  envInput: NodeJS.ProcessEnv = process.env,
  commandPaths: readonly string[] = [],
): Promise<string | null> {
  const env = commandEnvironment(envInput)
  const platform = process.platform
  const siblingCandidates = commandPaths.flatMap((commandPath) => {
    const directory = path.dirname(commandPath)
    return platform === 'win32'
      ? [path.join(directory, 'npm.cmd'), path.join(directory, 'npm.exe')]
      : [path.join(directory, 'npm')]
  })
  const sibling = uniquePaths(siblingCandidates, platform).find(isFile)
  return sibling ?? findExecutable('npm', { env, windowsPackageManagers: ['npm'] })
}

export async function resolveNpmGlobalRoot(
  npmExecutable: string | null,
  envInput: NodeJS.ProcessEnv = process.env,
  queryNpmRoot = defaultQueryNpmRoot,
  platform: NodeJS.Platform = process.platform,
  /** 排在 PATH 最前的目录：跑这份 npm 的 node 从这里找（第三十四批 A）。 */
  additionalPaths: readonly string[] = [],
  windowsExecutionMode: WindowsCliExecutionMode = 'trusted-only',
): Promise<string | null> {
  if (!npmExecutable) return null
  const env = commandEnvironment(envInput, additionalPaths)
  if (platform === 'win32') {
    if (windowsExecutionMode === 'same-user') {
      const prefix = await resolveWindowsNpmInstallPrefix(npmExecutable, {
        env,
        async resolveNodeDirectory() {
          // npm defaults to the directory of process.execPath. Match the
          // runner's sibling-first selection without spawning a registry probe.
          const directory = path.win32.dirname(npmExecutable)
          if (path.win32.extname(npmExecutable).toLowerCase() === '.exe'
            || isFile(path.win32.join(directory, 'node.exe'))) return directory
          const node = await findExecutable('node', { env, windowsNodeInstallPaths: [] })
          return node ? path.win32.dirname(node) : null
        },
      })
      return prefix ? npmPrefixGlobalRoot(prefix, platform) : null
    }
    // Never run npm or let a user-controlled npmrc select an elevated target.
    return path.win32.join(path.win32.dirname(npmExecutable), 'node_modules')
  }
  return queryNpmRoot(npmExecutable, env)
}

export interface NpmGlobalRootLookup {
  resolve(
    npmExecutable: string | null,
    envInput?: NodeJS.ProcessEnv,
    additionalPaths?: readonly string[],
  ): Promise<string | null>
  /** 装过 Node.js（装成、装到一半都算）以后调：之前问到的都不算数了。 */
  forget(): void
}

export interface NpmGlobalRootLookupOptions {
  queryNpmRoot?: ResolveCliInstallationOptions['queryNpmRoot']
  platform?: NodeJS.Platform
  windowsExecutionMode?: WindowsCliExecutionMode
  /** 判断「还是不是上次那份 npm」的依据；读不出（null）就照旧现问，也不记。 */
  readIdentity?: (npmExecutable: string, env: NodeJS.ProcessEnv) => Promise<string | null>
}

function fileIdentity(stat: fs.Stats): string {
  return [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':')
}

/**
 * `npm root --global` 的答案由这份 npm、跑它的 node（PATH 决定，算在缓存的键里）和用户 .npmrc
 * 里的 prefix 定。升级 npm、重装 Node.js 都会换掉 npm 的入口文件；修改时间是解压时从安装包里
 * 带过来的，不一定变，inode 或 ctime 一定会变。
 */
async function readNpmGlobalRootIdentity(npmExecutable: string, env: NodeJS.ProcessEnv): Promise<string | null> {
  try {
    const target = await fs.promises.realpath(npmExecutable)
    const npm = fileIdentity(await fs.promises.stat(target))
    const userConfigPath = resolveUserNpmrcPath({ env, home: resolveNpmHomeDirectory(env) })
    const userConfig = userConfigPath
      ? await fs.promises.stat(userConfigPath).then(fileIdentity, () => 'missing')
      : 'none'
    return [target, npm, userConfigPath ?? '', userConfig].join('\0')
  } catch {
    return null
  }
}

/**
 * Mac、Linux 上每问一次全局安装目录就要起一个 node 进程（性能体检第 13 条）。同一份 npm 的答案
 * 不会变，按 npm 路径和 PATH 记到这次运行结束；npm 文件或用户 .npmrc 变了就重问，装过 Node.js
 * 由调用方 forget。没问到的不记，下次照旧再问。只省进程，找到目录以后的校验一步不少。
 */
export function createNpmGlobalRootLookup(options: NpmGlobalRootLookupOptions = {}): NpmGlobalRootLookup {
  const platform = options.platform ?? process.platform
  const queryNpmRoot = options.queryNpmRoot ?? defaultQueryNpmRoot
  const readIdentity = options.readIdentity ?? readNpmGlobalRootIdentity
  const answers = new Map<string, { identity: string; root: Promise<string | null> }>()

  async function resolve(
    npmExecutable: string | null,
    envInput: NodeJS.ProcessEnv = process.env,
    additionalPaths: readonly string[] = [],
  ): Promise<string | null> {
    // Windows 本来就不跑 npm，没有可省的。
    if (!npmExecutable || platform === 'win32') {
      return resolveNpmGlobalRoot(npmExecutable, envInput, queryNpmRoot, platform, additionalPaths, options.windowsExecutionMode)
    }
    const env = commandEnvironment(envInput, additionalPaths)
    const identity = await readIdentity(npmExecutable, env)
    if (identity === null) return queryNpmRoot(npmExecutable, env)
    const key = `${path.resolve(npmExecutable)}\0${env.PATH ?? ''}`
    const known = answers.get(key)
    if (known?.identity === identity) return known.root
    const answer = { identity, root: queryNpmRoot(npmExecutable, env) }
    answers.set(key, answer)
    function drop() {
      if (answers.get(key) === answer) answers.delete(key)
    }
    void answer.root.then((root) => { if (root === null) drop() }, drop)
    return answer.root
  }

  function forget(): void {
    answers.clear()
  }

  return { resolve, forget }
}

function closestCommandToPackage(
  commandPaths: readonly string[],
  packageRoot: string,
  platform: NodeJS.Platform,
): string {
  const rootKey = normalizedPathKey(packageRoot, platform)
  return commandPaths.find((commandPath) => {
    const directoryKey = normalizedPathKey(path.dirname(commandPath), platform)
    return rootKey.startsWith(`${directoryKey}${path.sep}`)
  }) ?? commandPaths[0]
}

export async function resolveCliInstallation(
  provider: ProviderId,
  options: ResolveCliInstallationOptions = {},
): Promise<CliInstallation | null> {
  const platform = options.platform ?? process.platform
  const env = commandEnvironment(options.env ?? process.env)
  const commands = commandCandidates(provider, env, platform, options)
  if (!commands.length) return null

  const npmExecutable = options.readOnly ? null : options.npmExecutable ?? await findNpmExecutable(env, commands)
  const npmGlobalRoot = options.npmGlobalRoot
    ?? await resolveNpmGlobalRoot(npmExecutable, env, options.queryNpmRoot)
  for (const candidate of packageRootCandidates(provider, commands, env, npmGlobalRoot, platform)) {
    const packageRoot = verifiedPackageRoot(candidate, cliCatalog[provider].packageName)
    if (!packageRoot) continue
    const commandPath = closestCommandToPackage(commands, packageRoot, platform)
    const manifest = readManifest(packageRoot)
    const canonicalGlobalRoot = globalRootFromPackageRoot(packageRoot, cliCatalog[provider].packageName)
    const reportedGlobalRoot = npmGlobalRoot && sameLocalPathIdentity(npmGlobalRoot, canonicalGlobalRoot)
      ? npmGlobalRoot
      : canonicalGlobalRoot
    return {
      commandPath,
      installDirectory: packageRoot,
      packageRoot,
      npmPrefix: npmPrefixFromGlobalRoot(reportedGlobalRoot),
      packageVersion: typeof manifest?.version === 'string' && manifest.version.trim().length <= 128
        ? manifest.version.trim() || null
        : null,
      source: 'npm',
    }
  }

  // .cmd 只有上面核对过 npm 包才认。认不出的脚本拦住补装，但不能盖住另一份原生程序。
  const commandPath = options.readOnly && platform === 'win32'
    ? commands.find(candidate => path.extname(candidate).toLowerCase() !== '.cmd')
    : commands[0]
  if (!commandPath) throw new Error('无法确认命令行工具的安装来源。')
  let installDirectory: string
  try {
    installDirectory = fs.realpathSync.native?.(path.dirname(commandPath))
      ?? fs.realpathSync(path.dirname(commandPath))
  } catch {
    // realpath 失败（如目录刚被移除）不应让整个环境扫描失败
    installDirectory = path.dirname(commandPath)
  }
  return {
    commandPath,
    installDirectory,
    packageRoot: null,
    npmPrefix: null,
    packageVersion: null,
    source: 'native',
  }
}

/**
 * Classify a resolved installation for display. `npm` passes through; a non-npm
 * install is `native` when its launcher lives in an official native-installer
 * directory and `path` otherwise (some other executable found on PATH).
 */
export function classifyCliInstallDisplaySource(
  installation: CliInstallation,
  options: { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform } = {},
): CliInstallDisplaySource {
  if (installation.source === 'npm') return 'npm'
  const platform = options.platform ?? process.platform
  const env = commandEnvironment(options.env ?? process.env)
  const commandDirectory = path.dirname(installation.commandPath)
  const inNativeDirectory = nativeInstallBinDirectories(env, platform).some(
    (directory) => equivalentPath(directory, commandDirectory, platform),
  )
  return inNativeDirectory ? 'native' : 'path'
}

function packageBinPath(packageRoot: string, provider: ProviderId): string | null {
  const manifest = readManifest(packageRoot)
  const bin = typeof manifest?.bin === 'string'
    ? manifest.bin
    : manifest?.bin && typeof manifest.bin === 'object' && !Array.isArray(manifest.bin)
      ? (manifest.bin as Record<string, unknown>)[cliCatalog[provider].command]
        ?? Object.values(manifest.bin as Record<string, unknown>).find((value) => typeof value === 'string')
      : null
  if (typeof bin !== 'string' || !bin || bin.includes('\0')) return null
  try {
    const realRoot = fs.realpathSync(packageRoot)
    const realBin = fs.realpathSync(path.resolve(realRoot, bin))
    const relative = path.relative(realRoot, realBin)
    if (relative.startsWith('..') || path.isAbsolute(relative) || !fs.statSync(realBin).isFile()) return null
    return realBin
  } catch {
    return null
  }
}

function codexNativePackageBinPath(packageRoot: string): string | null {
  if (process.platform !== 'win32' || (process.arch !== 'x64' && process.arch !== 'arm64')) return null
  const packageName = `@openai/codex-win32-${process.arch}`
  const triple = process.arch === 'x64'
    ? 'x86_64-pc-windows-msvc'
    : 'aarch64-pc-windows-msvc'
  const lexicalPlatformRoot = path.join(packageRoot, 'node_modules', ...packageName.split('/'))
  const platformRoot = verifiedPackageRoot(lexicalPlatformRoot, packageName)
    ?? verifiedPackageRoot(lexicalPlatformRoot, '@openai/codex')
  if (!platformRoot) return null
  const candidate = path.join(platformRoot, 'vendor', triple, 'bin', 'codex.exe')
  try {
    const realCandidate = fs.realpathSync(candidate)
    const relative = path.relative(platformRoot, realCandidate)
    if (relative.startsWith('..') || path.isAbsolute(relative) || !fs.statSync(realCandidate).isFile()) {
      return null
    }
    return realCandidate
  } catch {
    return null
  }
}

// 卸载后只读复核，不能为了证明另一份能用就运行它。PATH 上的脚本可能只转发到刚卸掉
// 的那一份，扫描也可能把它配给别处的全局包。只有同一前缀下能独立解析的程序才算数。
export async function canVerifyRemainingCli(
  provider: ProviderId,
  status: ToolStatus,
  platform: NodeJS.Platform,
  installation?: CliInstallation | null,
): Promise<boolean> {
  if (!status.installed || status.detectionFailed || status.unrecognizedInstall) return false
  if (platform !== 'win32') return true
  // 只读扫描不把启动路径放进状态。另窗卸载后客户点「重新检测」时则只有完整扫描的状态。
  const commandPath = installation?.commandPath ?? status.path
  const directory = status.installDirectory
  if (!commandPath || !directory || (installation && installation.installDirectory !== directory)) return false
  const { packageName, command } = cliCatalog[provider]
  try {
    const prefix = path.dirname(commandPath)
    if (path.parse(commandPath).name.toLowerCase() !== command) return false
    if (!await readBoundedFileSize(commandPath, '命令入口')) return false
    if ((installation?.source ?? status.installSource) !== 'npm') {
      return sameLocalPathIdentity(prefix, directory)
        && await inspectWindowsExecutableMachine(commandPath) !== null
    }
    if (installation && (installation.packageRoot !== directory || !installation.npmPrefix
      || !sameLocalPathIdentity(prefix, installation.npmPrefix))) return false
    if (!sameLocalPathIdentity(directory, packagePath(path.join(prefix, 'node_modules'), packageName))) return false
    const manifest = readManifest(directory)
    if (manifest?.name !== packageName || (status.version && manifest.version !== status.version)) return false
    const native = provider === 'codex' ? codexNativePackageBinPath(directory) : null
    const bin = native ?? packageBinPath(directory, provider)
    if (!bin || !await readBoundedFileSize(bin, '工具主程序')) return false
    if (path.extname(bin).toLowerCase() === '.exe') return await inspectWindowsExecutableMachine(bin) !== null
    return await findMissingCliNativePackage(directory, packageName, 'win32') === null
  } catch {
    return false
  }
}

/**
 * Every darwin staging/verification command for a native Codex or Grok install runs
 * through this instead of the plain commandEnvironment() baseline resolveCliCommand
 * otherwise uses to locate the installation. Its result — the codesign Developer ID
 * check and the staged binary's own --version output — is what decides whether that
 * binary is handed back as the executable to launch or install over, so it must not
 * run in an environment the caller can still shape after the fact. This is the same
 * boundary macos-codex-app.ts crosses for the desktop bundle: runCommand supplies the
 * shared output bound, cancellable lifecycle and credential redaction either way.
 *
 * This runs on every darwin CLI launch and every darwin Codex install/update scan —
 * far more often than the periodic Codex.app scan macos-codex-app.ts covers — so it is
 * the highest-traffic trust decision of the three found in the #37 sweep.
 */
export async function runDarwinNativeVerificationCommand(
  spec: { executable: string; argv: readonly string[] },
  envInput: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): Promise<DarwinCodexCommandResult> {
  const result = await runCommand(spec, {
    env: trustedCommandEnvironment(envInput, undefined, platform),
    timeoutMs: 8_000,
    maxOutputBytes: 1024 * 1024,
  })
  return { stdout: result.stdout, stderr: result.stderr }
}

/**
 * 打开工具时是开新对话还是接着这个目录里最近的一条。渲染层只能在这两个
 * 值之间选,argv 由下面的 cliResumeLastArgv 在主进程按工具固定生成 ——
 * 参数本身永远不从渲染层来(I5)。
 */
export type CliLaunchMode = 'new' | 'resumeLast'

/**
 * 四家 CLI 都能按「当前工作目录」找回最近一次会话,参数各不相同(2026-09-22
 * 在沙箱里按名单推荐版本用 --help 逐个核实:claude 2.1.277、codex 0.155.1、
 * gemini 0.60.0、grok 1.0.40):
 *   claude --continue           "Continue the most recent conversation in the current directory"
 *   codex resume --last         "Continue the most recent session without showing the picker"
 *   gemini --resume latest      "Use \"latest\" for most recent"
 *   grok --continue             "Continue the most recent session for the current working directory"
 * 无 default 分支 = 加第五个 CLI 漏在这里是编译错(T2)。
 */
export function cliResumeLastArgv(provider: ProviderId): string[] {
  switch (provider) {
    case 'claude':
      return ['--continue']
    case 'codex':
      return ['resume', '--last']
    case 'gemini':
      return ['--resume', 'latest']
    case 'grok':
      return ['--continue']
  }
}

export interface CliLaunchArgvOptions {
  /** 已装版本(npm 包版本或 --version 的整行输出);读不出来传 null。 */
  installedVersion?: string | null
  /**
   * 只对 Codex、Claude Code、Grok CLI 的 resumeLast 生效:主进程已经在这家的记录里
   * 核对过、就在这个文件夹里的那条会话的编号(裸 UUID,不带 `codex:` 这类前缀)。
   * 缺省 = 按目录找最近一条。
   */
  resumeSessionId?: string | null
}

const cliSessionUuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** 三家命令行的对话编号都是标准 UUID;别的样子一律不进 argv(I5)。 */
export function isCliSessionUuid(value: unknown): value is string {
  return typeof value === 'string' && cliSessionUuidPattern.test(value)
}

/**
 * 记录页上点哪条接哪条(0.2.25 S1),三家都有按编号接的参数(2026-11-25 在沙箱里
 * 按推荐版用 --help 核过):
 *   codex resume <UUID>       Codex 0.171.0
 *   claude --resume <UUID>    Claude Code 2.1.330 "Resume a conversation by session ID"
 *   grok --resume <UUID>      Grok CLI 1.0.92 "Resume a session by ID or title"
 * 编号必须是 UUID:claude 和 grok 的 --resume 收到别的字会当成搜索词或标题去找。
 * Codex 另有一层理由:它的 `resume --last` 在上游按「工作目录 + 当前连接名
 * (model_provider)」一起过滤,一条都没有就不声不响开新对话;`resume <UUID>` 走
 * thread/read,不看连接名(codex-rs/tui/src/lib.rs 的 latest_session_lookup_params 与
 * lookup_session_target_with_app_server,rust-v0.156.1 与 main 一致)。我们切
 * 官方 ⇄ 当前账号、重置、搬老配置都会换连接名,所以记录里有编号时一律按编号接。
 * 没有编号(首页按文件夹接、记录里认不出编号)时仍用 cliResumeLastArgv。
 */
function cliResumeArgv(provider: ProviderId, resumeSessionId: string | null | undefined): string[] {
  if (resumeSessionId === undefined || resumeSessionId === null) return cliResumeLastArgv(provider)
  switch (provider) {
    case 'codex':
      return ['resume', checkedCliSessionId(resumeSessionId)]
    case 'claude':
    case 'grok':
      return ['--resume', checkedCliSessionId(resumeSessionId)]
    case 'gemini':
      return cliResumeLastArgv(provider)
  }
}

function checkedCliSessionId(value: string): string {
  if (!isCliSessionUuid(value)) throw new Error('会话 ID 格式错误')
  return value
}

// Codex 0.156.0 起有 --no-daemon;0.157.0 把「自动起后台服务」转成默认开。
// 后台服务在 Windows 上要靠 CREATE_BREAKAWAY_FROM_JOB 脱离启动它的窗口,
// 宿主外层有不许脱离的 Job Object(安全软件、远程控制、各类启动器都可能加)
// 时,Codex 直接报「host Job Object prevents daemon detachment」退出。那层
// Job 不是我们加的,我们也放不开它;管理员身份打开时后台服务同样拒绝启动。
// 在 macOS 上它不报错,但 Codex 退出后后台服务照样常驻。从本软件打开的窗口
// 不需要多窗口共享的后台服务,所以各平台一律按内嵌模式启动。
// 更早的版本不认这个参数、带上反而起不来,读不出版本时也不带(维持旧行为)。
const codexNoDaemonMinimumVersion = '0.156.0'

export function codexSupportsNoDaemon(installedVersion: string | null | undefined): boolean {
  if (typeof installedVersion !== 'string') return false
  if (!/\bv?\d+\.\d+\.\d+/.test(installedVersion)) return false
  return !isNewerVersion(installedVersion, codexNoDaemonMinimumVersion)
}

/**
 * 按启动方式把固定的续接参数接在 CLI 自身入口参数之后,mode 为 new 时原样返回。
 * Codex 另外带 --no-daemon(见上),放在子命令之前,
 * `codex --no-daemon resume --last` 是上游测试钉住的写法。
 */
export function cliLaunchArgv(
  provider: ProviderId,
  argv: readonly string[],
  mode: CliLaunchMode,
  options: CliLaunchArgvOptions = {},
): string[] {
  const embedded = provider === 'codex' && codexSupportsNoDaemon(options.installedVersion)
    ? ['--no-daemon']
    : []
  return mode === 'resumeLast'
    ? [...argv, ...embedded, ...cliResumeArgv(provider, options.resumeSessionId)]
    : [...argv, ...embedded]
}

export async function resolveCliCommand(
  provider: ProviderId,
  envInput: NodeJS.ProcessEnv = process.env,
  windowsExecutionMode: WindowsCliExecutionMode = 'trusted-only',
  options: ResolveCliCommandOptions = {},
): Promise<ResolvedCliCommand> {
  const env = commandEnvironment(envInput)
  const platform = options.platform ?? process.platform
  const installation = await resolveCliInstallation(provider, {
    env,
    platform,
    ...(options.executablePath !== undefined ? { executablePath: options.executablePath } : {}),
    ...(options.npmExecutable !== undefined ? { npmExecutable: options.npmExecutable } : {}),
    ...(options.npmGlobalRoot !== undefined ? { npmGlobalRoot: options.npmGlobalRoot } : {}),
    ...(options.queryNpmRoot !== undefined ? { queryNpmRoot: options.queryNpmRoot } : {}),
  })
  if (!installation) throw new Error(`未检测到 ${cliCatalog[provider].name}`)
  const runDarwinVerificationCommand = options.runCommand
    ?? ((spec) => runDarwinNativeVerificationCommand(spec, envInput, platform))
  if (platform === 'darwin' && provider === 'codex' && installation.source === 'native') {
    const selectionOptions = {
      executablePath: installation.commandPath,
      env,
      platform,
      arch: options.arch,
    }
    const { selection, executable } = await stageRecognizedDarwinSelection(
      () => resolveDarwinCodexStandaloneSelection(selectionOptions),
      (selected) => stageDarwinCodexStandaloneSelection({
        ...selectionOptions,
        selection: selected,
        runCommand: runDarwinVerificationCommand,
        retention: options.darwinStagingRetention,
      }),
    )
    return {
      executable,
      argv: [],
      verifiedDarwinStandalone: selection,
      release: options.darwinStagingRetention === 'ephemeral'
        ? () => releaseStagedDarwinCli(executable)
        : undefined,
    }
  }
  if (platform === 'darwin' && provider === 'grok' && installation.source === 'native') {
    const homeDirectory = env.HOME || os.homedir()
    const { executable } = await stageRecognizedDarwinSelection(
      () => resolveDarwinGrokCanonicalSelection(homeDirectory, installation.commandPath),
      (selected) => stageDarwinGrokCanonicalSelection({
        homeDirectory,
        selection: selected,
        expectedVersion: selected.version,
        runCommand: runDarwinVerificationCommand,
        retention: options.darwinStagingRetention,
      }),
    )
    return {
      executable,
      argv: [],
      release: options.darwinStagingRetention === 'ephemeral'
        ? () => releaseStagedDarwinCli(executable)
        : undefined,
    }
  }
  if (platform === 'darwin' && provider === 'claude' && installation.source === 'native') {
    const executable = await verifyDarwinClaudeNativeExecutable({
      commandPath: installation.commandPath,
      runCommand: runDarwinVerificationCommand,
    })
    return { executable, argv: [] }
  }
  if (installation.packageRoot) {
    if (provider === 'codex') {
      const native = codexNativePackageBinPath(installation.packageRoot)
      if (native) {
        // Carries the same explicit platform conjunct as its siblings below and in
        // codex-extensions. Without it this branch was dead on macOS only because
        // isUserWritablePath answered false for every path there, so giving that
        // predicate real darwin semantics would silently route macOS into the
        // Windows-only staging path.
        const executable = platform === 'win32'
          && windowsExecutionMode === 'trusted-only'
          && isUserWritablePath(native, env)
          ? await stageVerifiedNativeCli(provider, native, env)
          : native
        return { executable, argv: [] }
      }
    }
    const bin = packageBinPath(installation.packageRoot, provider)
    if (bin) {
      if (platform === 'win32' && path.extname(bin).toLowerCase() === '.exe') {
        const executable = windowsExecutionMode === 'trusted-only' && isUserWritablePath(bin, env)
          ? await stageVerifiedNativeCli(provider, bin, env)
          : bin
        return { executable, argv: [] }
      }
      // @anthropic-ai/claude-code deliberately keeps `.exe` in its npm bin
      // field on every platform. After postinstall that file is a native
      // Mach-O/ELF executable, so passing it to Node produces
      // ERR_UNKNOWN_FILE_EXTENSION on macOS/Linux. If the native optional
      // dependency was not installed, use the package's documented CJS
      // fallback instead of attempting to load the placeholder as JavaScript.
      if (platform !== 'win32' && path.extname(bin).toLowerCase() === '.exe') {
        if (isPosixNativeExecutable(bin)) return { executable: bin, argv: [] }
        const fallback = verifiedPackageFile(installation.packageRoot, 'cli-wrapper.cjs')
        if (fallback) {
          const node = await findExecutable('node', {
            env,
            additionalPaths: [...(options.nodeDirectories ?? []), path.dirname(installation.commandPath)],
          })
          if (node) return { executable: node, argv: [fallback] }
        }
        throw new Error(`${cliCatalog[provider].name} 的原生程序未安装，请重新安装并保留可选依赖`)
      }
      const node = await findExecutable('node', {
        env,
        additionalPaths: [...(options.nodeDirectories ?? []), path.dirname(installation.commandPath)],
        trustedOnly: platform === 'win32'
          && windowsExecutionMode === 'trusted-only'
          && !isUserWritablePath(installation.packageRoot, env),
      })
      if (node) return { executable: node, argv: [bin] }
    }
  }
  const extension = path.extname(installation.commandPath).toLowerCase()
  if (platform === 'win32' && ['.cmd', '.bat', '.ps1'].includes(extension)) {
    throw new Error(`${cliCatalog[provider].name} 的命令入口无法安全执行，请重新安装该 CLI`)
  }
  const executable = platform === 'win32'
    && windowsExecutionMode === 'trusted-only'
    && isUserWritablePath(installation.commandPath, env)
    ? await stageVerifiedNativeCli(provider, installation.commandPath, env)
    : installation.commandPath
  return { executable, argv: [] }
}
