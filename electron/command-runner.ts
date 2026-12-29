import { execFile, spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { promisify } from 'node:util'
import { createAwakeDeadline, type AwakeDeadline } from './awake-deadline'
import { isDarwinForeignWritablePath } from './darwin-path-trust'
import { isLinuxForeignWritablePath } from './linux-path-trust'
import { darwinCommandPathCandidates } from './macos-platform'
import { linuxCommandPathCandidates } from './linux-platform'
import { managedNativeProviderRoot, managedNodeRuntimeBinDirectory, managedNpmBinDirectory } from './managed-cli-paths'
import { isRegisteredTrustedManagedWindowsPath } from './managed-path-trust'
import { credentialArgumentValues, redactSecretPatterns } from './redaction-patterns'
import {
  isTrustedWindowsMachinePath,
  pathWithinWindowsRoot,
  primeTrustedWindowsMachinePath,
  resolveWindowsMachinePaths,
  type WindowsMachinePaths,
} from './windows-machine-paths'

const ANSI_PATTERN = /[\u001B\u009B](?:\][^\u0007]*(?:\u0007|\u001B\\)|[[\]()#;?]*(?:(?:(?:[a-zA-Z\d]*(?:;[-a-zA-Z\d\/#&.:=?%@~_]+)*)?\u0007)|(?:(?:\d{1,4}(?:[;:]\d{0,4})*)?[\dA-PR-TZcf-nq-uy=><~])))/g
const execFileAsync = promisify(execFile)
const DEFAULT_TIMEOUT_MS = 30_000
const DEFAULT_MAX_OUTPUT_BYTES = 1024 * 1024
const DEFAULT_KILL_GRACE_MS = 500

export type WindowsPackageManager = 'npm' | 'npx'

export type CommandErrorCode =
  | 'INVALID_COMMAND'
  | 'UNSAFE_COMMAND'
  | 'SPAWN_FAILED'
  | 'TIMED_OUT'
  | 'ABORTED'
  | 'OUTPUT_LIMIT'
  | 'EXIT_NON_ZERO'

export interface CommandSpec {
  executable: string
  argv: readonly string[]
  /**
   * Windows cannot execute a .cmd file without a command interpreter. For the
   * two package-manager shims used by this app, the runner resolves the shim to
   * node.exe + npm-cli.js/npx-cli.js instead of invoking cmd.exe.
   */
  windowsPackageManager?: WindowsPackageManager
}

export interface CommandOutputEvent {
  stream: 'stdout' | 'stderr'
  text: string
}

export interface RunCommandOptions {
  cwd?: string
  env?: NodeJS.ProcessEnv
  timeoutMs?: number
  /**
   * Count only the time this computer was awake toward timeoutMs (awake-deadline.ts). On
   * macOS and Windows a plain timer runs on through sleep and fires the moment the machine
   * wakes, so a long install interrupted by closing the lid would be ended on wake for time
   * it never had. Off by default: a short probe keeps its exact timer.
   */
  timeoutExcludesSleep?: boolean
  maxOutputBytes?: number
  signal?: AbortSignal
  killSignal?: NodeJS.Signals
  killGraceMs?: number
  acceptedExitCodes?: readonly number[]
  sensitiveValues?: readonly string[]
  windowsHide?: boolean
  /** Only resolve and execute binaries from machine/system locations. */
  trustedOnly?: boolean
  /** Files consumed by a trusted command, such as an MSI or PowerShell script. */
  trustedPaths?: readonly string[]
  machinePaths?: WindowsMachinePaths
  onOutput?: (event: CommandOutputEvent) => void
}

export interface CommandResult {
  executable: string
  argv: string[]
  exitCode: number
  signal: NodeJS.Signals | null
  stdout: string
  stderr: string
  outputBytes: number
  durationMs: number
}

export interface CommandErrorDetails {
  code: CommandErrorCode
  executable: string
  argv: string[]
  exitCode: number | null
  signal: NodeJS.Signals | null
  stdout: string
  stderr: string
  outputBytes: number
  maxOutputBytes: number
  durationMs: number
}

export interface FindExecutableOptions {
  env?: NodeJS.ProcessEnv
  additionalPaths?: readonly string[]
  windowsPackageManagers?: readonly WindowsPackageManager[]
  trustedOnly?: boolean
  machinePaths?: WindowsMachinePaths
  /** Test seam; production reads HKLM\\SOFTWARE\\Node.js\\InstallPath. */
  windowsNodeInstallPaths?: readonly string[]
}

export interface WindowsSystemExecutableDependencies {
  currentPlatform?: NodeJS.Platform
  resolveMachinePaths?: typeof resolveWindowsMachinePaths
}

export interface TrustedCommandEnvironmentDependencies {
  isTrustedMachinePath?: typeof isTrustedWindowsMachinePath
}

export interface CommandRunnerDependencies {
  platform?: NodeJS.Platform
  spawnProcess?: typeof spawn
  resolveWindowsSystemExecutable?: (fileName: string) => string
  /**
   * How stop() signals the command's process group on macOS and Linux;
   * production calls process.kill(-pid). A substituted spawnProcess gets the
   * old direct-child kill unless it also passes this, so a fake child's pid
   * is never turned into a real group signal.
   */
  signalProcessGroup?: (pid: number, signal: NodeJS.Signals) => void
}

export class CommandRunnerError extends Error {
  readonly code: CommandErrorCode
  readonly executable: string
  readonly argv: string[]
  readonly exitCode: number | null
  readonly signal: NodeJS.Signals | null
  readonly stdout: string
  readonly stderr: string
  readonly outputBytes: number
  readonly maxOutputBytes: number
  readonly durationMs: number

  constructor(message: string, details: CommandErrorDetails) {
    super(message)
    this.name = 'CommandRunnerError'
    this.code = details.code
    this.executable = details.executable
    this.argv = details.argv
    this.exitCode = details.exitCode
    this.signal = details.signal
    this.stdout = details.stdout
    this.stderr = details.stderr
    this.outputBytes = details.outputBytes
    this.maxOutputBytes = details.maxOutputBytes
    this.durationMs = details.durationMs
  }

  toJSON(): CommandErrorDetails & { message: string; name: string } {
    return {
      name: this.name,
      message: this.message,
      code: this.code,
      executable: this.executable,
      argv: [...this.argv],
      exitCode: this.exitCode,
      signal: this.signal,
      stdout: this.stdout,
      stderr: this.stderr,
      outputBytes: this.outputBytes,
      maxOutputBytes: this.maxOutputBytes,
      durationMs: this.durationMs,
    }
  }
}

function normalizedPathKey(value: string): string {
  const normalized = path.resolve(value)
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

function isTrustedWindowsExecutionPath(
  filePath: string,
  machinePaths: WindowsMachinePaths,
): boolean {
  return isTrustedWindowsMachinePath(filePath, machinePaths)
    || isRegisteredTrustedManagedWindowsPath(filePath)
}

/** PATH entries are discovery hints only. The resolved executable is checked
 * again with realpath and ACL validation immediately before spawn. */
function isPotentialWindowsExecutionPath(
  filePath: string,
  machinePaths: WindowsMachinePaths,
): boolean {
  return pathWithinWindowsRoot(filePath, machinePaths.system32)
    || pathWithinWindowsRoot(filePath, machinePaths.programFiles)
    || Boolean(
      machinePaths.programFilesX86
      && pathWithinWindowsRoot(filePath, machinePaths.programFilesX86),
    )
    || isRegisteredTrustedManagedWindowsPath(filePath)
}

/**
 * High-integrity execution fails closed outside known machine-protected roots.
 *
 * The underlying question is platform-specific. On Windows it is "can any principal
 * below Administrator write here?", because the app may hold an elevated token there.
 * macOS has no such boundary — the app never elevates — so it asks instead whether a
 * principal other than root or the invoking user can reach the path; see
 * darwin-path-trust.ts for why that is the faithful analogue rather than a weaker one.
 * Linux asks the same question with its own answer for group-writable directories; see
 * linux-path-trust.ts. Every platform that is neither win32 nor darwin is Linux here,
 * the same family split platform-capabilities.ts makes.
 */
export function isUserWritablePath(
  filePath: string,
  _env: NodeJS.ProcessEnv = process.env,
  machinePaths?: WindowsMachinePaths,
): boolean {
  // Must precede the guard below. That guard maps a non-absolute path to false, i.e.
  // "trusted", which is a fail-open Windows defuses by checking absoluteness first in
  // isTrustedHighIntegrityExecutable. On darwin and Linux a relative path has to answer true.
  if (process.platform === 'darwin') return isDarwinForeignWritablePath(filePath)
  if (process.platform !== 'win32') return isLinuxForeignWritablePath(filePath)
  if (!filePath || !path.isAbsolute(filePath)) return false
  try {
    return !isTrustedWindowsExecutionPath(filePath, machinePaths ?? resolveWindowsMachinePaths())
  } catch {
    return true
  }
}

/** Resolves an inbox Windows executable without consulting PATH or COMSPEC. */
export function windowsSystemExecutable(
  fileName: string,
  _env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  machinePaths?: WindowsMachinePaths,
  dependencies: WindowsSystemExecutableDependencies = {},
): string {
  if (platform !== 'win32') return fileName
  if (!fileName || fileName.includes('\0') || path.win32.basename(fileName) !== fileName) {
    throw new Error('Windows 系统可执行文件名无效')
  }
  const resolveMachinePaths = dependencies.resolveMachinePaths ?? resolveWindowsMachinePaths
  const roots = machinePaths ?? (platform === (dependencies.currentPlatform ?? process.platform)
    ? resolveMachinePaths()
    : resolveMachinePaths({ platform }))
  return path.win32.join(roots.system32, fileName)
}

/** Builds a PATH for high-integrity operations without user-controlled entries. */
export function trustedCommandEnvironment(
  baseEnv: NodeJS.ProcessEnv = process.env,
  machinePaths?: WindowsMachinePaths,
  platform: NodeJS.Platform = machinePaths ? 'win32' : process.platform,
  dependencies: TrustedCommandEnvironmentDependencies = {},
): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {}
  // These variables can inject code, alter package resolution, or replace the
  // interpreter used by a child process. They must never cross the high
  // integrity boundary, even when the caller supplied a custom environment.
  const unsafeKeys = new Set([
    'node_options',
    'node_path',
    'node_extra_ca_certs',
    // Adds the OS trust store to Node's roots. The current user's certificate
    // store is writable from medium integrity, so an elevated npm must not
    // learn to trust it through an inherited variable either.
    'node_use_system_ca',
    'openssl_conf',
    'ssl_cert_file',
    'ssl_cert_dir',
    'npm_config_node_options',
    'npm_config_prefix',
    'npm_config_userconfig',
    'npm_config_globalconfig',
    'pythonpath',
    'pythonhome',
    'pythonstartup',
    'pythoninspect',
    'pythonbreakpoint',
    'pythonuserbase',
    'pythonwarnings',
    'psmodulepath',
    'psmoduleanalysiscachepath',
    'psexecutionpolicypreference',
    'perl5lib',
    'perl5opt',
    'perl5db',
    'perllib',
    'rubyopt',
    'rubylib',
    'java_tool_options',
    'jdk_java_options',
    '_java_options',
    'classpath',
    'bash_env',
    'env',
    'zdotdir',
    'fpath',
    'shell',
    // CLI tools may treat these as executable selectors. For example, an
    // elevated OAuth login must not launch a user-supplied BROWSER command.
    'browser',
    'pager',
    'git_pager',
    'editor',
    'visual',
    'manpager',
    'lessopen',
    'lessclose',
    'comspec',
    'systemroot',
    'windir',
    'systemdrive',
    'programfiles',
    'programw6432',
    'programfiles(x86)',
    'programdata',
    'allusersprofile',
    // PowerShell 7 and other .NET children honor these variables before the
    // requested command starts. Inheriting them across an elevation boundary
    // can load an attacker-controlled startup-hook assembly or profiler DLL.
    'dotnet_startup_hooks',
    'dotnet_additional_deps',
    'dotnet_shared_store',
    'ld_preload',
    'ld_library_path',
    // Kept explicit for grep-ability even though the dyld_ prefix below now subsumes
    // them; these two are the ones every macOS injection write-up names.
    'dyld_insert_libraries',
    'dyld_library_path',
    // The field separator reaches any shell a CLI spawns for itself, and CDPATH can
    // redirect a relative chdir into an attacker's tree.
    'ifs',
    'cdpath',
    // Node loads compiled code from this directory at startup.
    'node_compile_cache',
  ])
  const unsafePrefixes = [
    'complus_',
    'corehost_',
    'coreclr_',
    'cor_',
    'dotnet_root',
    'electron_',
    // The two explicit keys above covered DYLD_INSERT_LIBRARIES and
    // DYLD_LIBRARY_PATH; dyld honours roughly ten more, including
    // DYLD_FRAMEWORK_PATH, DYLD_FALLBACK_LIBRARY_PATH, DYLD_VERSIONED_LIBRARY_PATH,
    // DYLD_ROOT_PATH and DYLD_IMAGE_SUFFIX, each able to substitute a library at load.
    'dyld_',
  ]
  // Linux-only additions. Each one makes a glibc or desktop-library child load code or
  // data from a path the variable names before the requested command runs. They are
  // gated to Linux so the Windows and macOS environments stay byte-for-byte what they
  // were; most of them mean nothing there anyway.
  const linuxUnsafeKeys = new Set([
    // glibc's own UNSECURE_ENVVARS list, which ld.so strips for setuid programs. TMPDIR
    // is the one entry left out: dropping it would push temporary files into the shared
    // /tmp, which is the squattable place, not the safer one.
    'gconv_path',
    'getconf_dir',
    'glibc_tunables',
    'hostaliases',
    'localdomain',
    'locpath',
    'malloc_trace',
    'nis_path',
    'nlspath',
    'resolv_host_conf',
    'res_options',
    'tzdir',
    // SHELLOPTS=xtrace with a PS4 holding $(...) runs that command inside any bash
    // script a CLI starts, before the script's first line.
    'shellopts',
    'bashopts',
    'ps4',
    // Module loaders of GTK, GIO, GStreamer, gdk-pixbuf and Qt: each names a directory
    // or file of shared objects the library dlopens on its own.
    'gtk_modules',
    'gtk3_modules',
    'gtk_path',
    'gtk_exe_prefix',
    'gio_module_dir',
    'gio_extra_modules',
    'gst_plugin_path',
    'gst_plugin_path_1_0',
    'gst_plugin_system_path',
    'gst_plugin_system_path_1_0',
    'gdk_pixbuf_module_file',
    'gdk_pixbuf_moduledir',
    'qt_plugin_path',
    'qt_qpa_platform_plugin_path',
    // Interpreter start-up hooks the existing table does not already cover.
    'tcllibpath',
    'phprc',
    'php_ini_scan_dir',
  ])
  const linuxUnsafePrefixes = [
    // ld.so honours a dozen LD_* variables beyond the two explicit keys above, among
    // them LD_AUDIT and LD_PROFILE, each able to load a library into the child.
    'ld_',
    // Exported bash functions (BASH_FUNC_name%%) are imported by every bash child.
    'bash_func_',
    // LUA_INIT runs code at interpreter start; LUA_PATH and LUA_CPATH, and their
    // versioned LUA_*_5_4 forms, choose which modules require() loads.
    'lua_',
  ]
  const linux = platform !== 'win32' && platform !== 'darwin'
  const safeGitOverrides = new Map<string, Set<string>>([
    ['git_config_nosystem', new Set(['1'])],
    ['git_config_global', new Set(['NUL', '/dev/null'])],
    ['git_config_count', new Set(['0'])],
    ['git_terminal_prompt', new Set(['0'])],
    ['git_askpass', new Set([''])],
    ['ssh_askpass', new Set([''])],
  ])
  for (const [key, value] of Object.entries(baseEnv)) {
    const normalizedKey = key.toLowerCase()
    const packageManagerOverride = normalizedKey.startsWith('npm_config_')
      || normalizedKey.startsWith('npm_lifecycle_')
      || normalizedKey === 'npm_execpath'
      || normalizedKey === 'npm_node_execpath'
      || normalizedKey === 'npm_command'
    const fixedGitValues = safeGitOverrides.get(normalizedKey)
    const safeGitOverride = typeof value === 'string' && fixedGitValues?.has(value) === true
    const gitOverride = (
      normalizedKey.startsWith('git_')
      || normalizedKey === 'ssh_askpass'
    ) && !safeGitOverride
    const runtimeInjection = unsafePrefixes.some((prefix) => normalizedKey.startsWith(prefix))
      || (linux && (
        linuxUnsafeKeys.has(normalizedKey)
        || linuxUnsafePrefixes.some((prefix) => normalizedKey.startsWith(prefix))
      ))
    if (
      normalizedKey !== 'path'
      && !unsafeKeys.has(normalizedKey)
      && !runtimeInjection
      && !packageManagerOverride
      && !gitOverride
    ) {
      result[key] = value
    }
  }
  if (platform === 'darwin') {
    // Mirrors the win32 rebuild below: fixed machine directories first, then whatever
    // the caller inherited, with every candidate — machine entries included — put
    // through the same trust predicate and deduplicated first-wins. Handing back the
    // caller's raw PATH, as this used to, made "trusted" a claim the value did not
    // support: any world-writable or foreign-owned entry survived into it.
    const inheritedPath = baseEnv.PATH ?? baseEnv.Path ?? baseEnv.path ?? ''
    let managedBin: string | null = null
    let managedNodeBin: string | null = null
    try {
      managedBin = managedNpmBinDirectory(baseEnv, 'darwin')
      managedNodeBin = managedNodeRuntimeBinDirectory(baseEnv, 'darwin')
    } catch {
      // No usable HOME. The fixed system directories below still give a working PATH.
    }
    const machineEntries = [managedBin, '/usr/bin', '/bin', '/usr/sbin', '/sbin']
    const trustedEntries: string[] = []
    const seenEntries = new Set<string>()
    // The app-downloaded Node.js goes last, after whatever the caller inherited, so a
    // runtime the user installed themselves always wins (same order as commandEnvironment).
    for (const candidate of [...machineEntries, ...inheritedPath.split(path.posix.delimiter), managedNodeBin]) {
      const entry = candidate?.trim()
      if (!entry || !path.posix.isAbsolute(entry)) continue
      const key = path.posix.normalize(entry)
      if (seenEntries.has(key)) continue
      seenEntries.add(key)
      if (isDarwinForeignWritablePath(entry)) continue
      trustedEntries.push(entry)
    }
    result.PATH = trustedEntries.join(path.posix.delimiter)
    result.PYTHONNOUSERSITE = '1'
    result.PYTHONSAFEPATH = '1'
    return result
  }
  if (linux) {
    // The darwin rebuild above, with Linux's machine directories and its own trust
    // predicate. /usr/local comes before /usr because that is where a Node.js the
    // customer unpacked from nodejs.org lives, and the predicate still has to accept it.
    const inheritedPath = baseEnv.PATH ?? baseEnv.Path ?? baseEnv.path ?? ''
    let managedBin: string | null = null
    let managedNodeBin: string | null = null
    try {
      managedBin = managedNpmBinDirectory(baseEnv, 'linux')
      managedNodeBin = managedNodeRuntimeBinDirectory(baseEnv, 'linux')
    } catch {
      // No usable data directory. The fixed system directories below still give a working PATH.
    }
    const machineEntries = [managedBin, '/usr/local/sbin', '/usr/local/bin', '/usr/sbin', '/usr/bin', '/sbin', '/bin']
    const trustedEntries: string[] = []
    const seenEntries = new Set<string>()
    // As on darwin, the app-downloaded Node.js goes last so a runtime the user installed
    // themselves always wins.
    for (const candidate of [...machineEntries, ...inheritedPath.split(path.posix.delimiter), managedNodeBin]) {
      const entry = candidate?.trim()
      if (!entry || !path.posix.isAbsolute(entry)) continue
      // resolve, unlike normalize, also folds a trailing slash, so /usr/bin/ is /usr/bin.
      const key = path.posix.resolve(entry)
      if (seenEntries.has(key)) continue
      seenEntries.add(key)
      if (isLinuxForeignWritablePath(entry)) continue
      trustedEntries.push(entry)
    }
    result.PATH = trustedEntries.join(path.posix.delimiter)
    result.PYTHONNOUSERSITE = '1'
    result.PYTHONSAFEPATH = '1'
    return result
  }
  const roots = machinePaths ?? resolveWindowsMachinePaths()
  const machinePathEntries = [
    roots.system32,
    path.win32.join(roots.system32, 'WindowsPowerShell', 'v1.0'),
    path.win32.join(roots.programFiles, 'PowerShell', '7'),
    path.win32.join(roots.programFiles, 'nodejs'),
    roots.programFilesX86 && path.win32.join(roots.programFilesX86, 'nodejs'),
    path.win32.join(roots.programData, 'XingMangAI', 'Cli', 'npm'),
  ].filter((value): value is string => Boolean(value))
  const existingPath = baseEnv.PATH ?? baseEnv.Path ?? baseEnv.path ?? ''
  const candidates = [...machinePathEntries, ...existingPath.split(path.win32.delimiter)]
  const seen = new Set<string>()
  const entries: string[] = []
  for (const candidate of candidates) {
    const unquoted = candidate.trim().replace(/^"(.*)"$/, '$1')
    if (!unquoted || !isPotentialWindowsExecutionPath(unquoted, roots)) continue
    const key = path.win32.normalize(unquoted).toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    entries.push(unquoted)
  }
  result.PATH = entries.join(path.win32.delimiter)
  const systemModules = path.win32.join(
    roots.system32,
    'WindowsPowerShell',
    'v1.0',
    'Modules',
  )
  const isTrustedMachinePath = dependencies.isTrustedMachinePath ?? isTrustedWindowsMachinePath
  result.PSModulePath = isTrustedMachinePath(systemModules, roots) ? systemModules : ''
  result.SystemRoot = roots.systemRoot
  result.WINDIR = roots.systemRoot
  result.SystemDrive = path.win32.parse(roots.systemRoot).root.replace(/[\\/]$/, '')
  result.ProgramFiles = roots.programFiles
  result.ProgramW6432 = roots.programFiles
  if (roots.programFilesX86) result['ProgramFiles(x86)'] = roots.programFilesX86
  result.ProgramData = roots.programData
  result.PROGRAMDATA = roots.programData
  result.ALLUSERSPROFILE = roots.programData
  result.PYTHONNOUSERSITE = '1'
  result.PYTHONSAFEPATH = '1'
  return result
}

/**
 * Some third-party APIs spawn a verified installer without accepting an `env`
 * option. Replace the process environment only for the synchronous spawn call,
 * then restore it exactly. The child captures its environment during spawn.
 */
export function runWithTrustedWindowsProcessEnvironment(
  operation: () => void,
  targetEnv: NodeJS.ProcessEnv = process.env,
  machinePaths?: WindowsMachinePaths,
): void {
  if (process.platform !== 'win32') {
    operation()
    return
  }
  const original = { ...targetEnv }
  const trusted = trustedCommandEnvironment(targetEnv, machinePaths)
  const replace = (source: NodeJS.ProcessEnv) => {
    for (const key of Object.keys(targetEnv)) delete targetEnv[key]
    for (const [key, value] of Object.entries(source)) {
      if (value !== undefined) targetEnv[key] = value
    }
  }
  replace(trusted)
  try {
    operation()
  } finally {
    replace(original)
  }
}

function defaultCommandPaths(env: NodeJS.ProcessEnv): string[] {
  return [
    process.platform === 'win32' && (env.ProgramData ?? env.PROGRAMDATA)
      ? managedNpmBinDirectory(env, 'win32')
      : null,
    process.platform === 'win32' && (env.ProgramData ?? env.PROGRAMDATA)
      ? managedNativeProviderRoot('grok', env, 'win32')
      : null,
    env.APPDATA && path.join(env.APPDATA, 'npm'),
    env.NVM_SYMLINK,
    env.FNM_MULTISHELL_PATH,
    env.VOLTA_HOME && path.join(env.VOLTA_HOME, 'bin'),
    env.USERPROFILE && path.join(env.USERPROFILE, '.volta', 'bin'),
    env.USERPROFILE && path.join(env.USERPROFILE, 'scoop', 'shims'),
    env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Programs', 'nodejs'),
    env.ChocolateyInstall && path.join(env.ChocolateyInstall, 'bin'),
    env.ProgramData && path.join(env.ProgramData, 'chocolatey', 'bin'),
    env.USERPROFILE && path.join(env.USERPROFILE, '.grok', 'bin'),
    env.USERPROFILE && path.join(env.USERPROFILE, '.local', 'bin'),
    env.USERPROFILE && path.join(env.USERPROFILE, '.cargo', 'bin'),
    env.ProgramW6432 && path.join(env.ProgramW6432, 'nodejs'),
    env.ProgramFiles && path.join(env.ProgramFiles, 'nodejs'),
    env['ProgramFiles(x86)'] && path.join(env['ProgramFiles(x86)'], 'nodejs'),
  ].filter((entry): entry is string => Boolean(entry))
}

/**
 * 排在继承 PATH 之后、只作兜底的目录。本软件代装的 Python 3.12（python-runtime.ts）
 * 落在当前用户目录下，安装器写进 PATH 的那一段要本进程重开才看得到；补在这里，
 * 从本软件打开的命令行工具不用用户重开软件就能找到它（第七批 5）。放在最后是为了
 * 不顶掉用户自己在 PATH 里放的另一版 Python。
 */
function fallbackCommandPaths(env: NodeJS.ProcessEnv): string[] {
  // 代装的 Git for Windows（git-runtime-install.ts）同理：普通权限装在当前用户目录，
  // 以管理员身份运行时装在 Program Files；只补 cmd 这一层，git.exe 在里面。
  const programFiles = env.ProgramW6432 || env.ProgramFiles
  const git = [
    env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Programs', 'Git', 'cmd'),
    programFiles && path.join(programFiles, 'Git', 'cmd'),
  ].filter((entry): entry is string => Boolean(entry))
  if (!env.LOCALAPPDATA) return git
  const python = path.join(env.LOCALAPPDATA, 'Programs', 'Python', 'Python312')
  return [...git, python, path.join(python, 'Scripts')]
}

/** Builds a deterministic PATH without mutating process.env or duplicating entries. */
export function commandEnvironment(
  baseEnv: NodeJS.ProcessEnv = process.env,
  additionalPaths: readonly string[] = [],
): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(baseEnv)) {
    if (key.toLowerCase() !== 'path') result[key] = value
  }

  const existingPath = baseEnv.PATH ?? baseEnv.Path ?? baseEnv.path ?? ''
  const candidates = process.platform === 'darwin'
    ? darwinCommandPathCandidates(baseEnv, additionalPaths)
    : process.platform !== 'win32'
      ? linuxCommandPathCandidates(baseEnv, additionalPaths)
      : [
          ...additionalPaths,
          ...defaultCommandPaths(baseEnv),
          ...existingPath.split(path.delimiter),
          ...fallbackCommandPaths(baseEnv),
        ]
  const seen = new Set<string>()
  const entries: string[] = []
  for (const candidate of candidates) {
    const unquoted = candidate.trim().replace(/^"(.*)"$/, '$1')
    if (!unquoted) continue
    const key = normalizedPathKey(unquoted)
    if (seen.has(key)) continue
    seen.add(key)
    entries.push(unquoted)
  }
  result.PATH = entries.join(path.delimiter)
  return result
}

function isAllowedWindowsCmd(filePath: string, managers: readonly WindowsPackageManager[]): boolean {
  if (path.extname(filePath).toLowerCase() !== '.cmd') return true
  const fileName = path.basename(filePath).toLowerCase()
  return managers.some((manager) => fileName === `${manager}.cmd`)
}

async function isExecutableFile(filePath: string): Promise<boolean> {
  try {
    const stats = await fs.promises.stat(filePath)
    if (!stats.isFile()) return false
    if (process.platform !== 'win32') {
      await fs.promises.access(filePath, fs.constants.X_OK)
    }
    return true
  } catch {
    return false
  }
}

export function parseWindowsNodeInstallPath(output: string): string | null {
  if (!output || Buffer.byteLength(output, 'utf8') > 64 * 1024) return null
  const value = output.match(/^\s*InstallPath\s+REG_(?:EXPAND_)?SZ\s+(.+?)\s*$/im)?.[1]?.trim()
  if (!value || value.includes('\0') || /%[^%]+%/.test(value) || !path.win32.isAbsolute(value)) return null
  return value
}

async function registeredWindowsNodeInstallPaths(machinePaths?: WindowsMachinePaths): Promise<string[]> {
  if (process.platform !== 'win32') return []
  const roots = machinePaths ?? resolveWindowsMachinePaths()
  const regExecutable = path.win32.join(roots.system32, 'reg.exe')
  const values: string[] = []
  for (const view of ['64', '32'] as const) {
    try {
      const { stdout: output } = await execFileAsync(regExecutable, [
        'query',
        'HKLM\\SOFTWARE\\Node.js',
        '/v',
        'InstallPath',
        `/reg:${view}`,
      ], {
        encoding: 'utf8',
        env: {
          SystemRoot: roots.systemRoot,
          WINDIR: roots.systemRoot,
          PATH: roots.system32,
        },
        windowsHide: true,
        timeout: 5_000,
        maxBuffer: 64 * 1024,
      })
      const installPath = parseWindowsNodeInstallPath(output)
      if (installPath) values.push(installPath)
    } catch {
      // Missing registry views are normal for portable or per-user runtimes.
    }
  }
  return [...new Map(values.map((value) => [path.win32.normalize(value).toLowerCase(), value])).values()]
}

/**
 * The Windows trust checks below are synchronous and, for a path under
 * Program Files, start PowerShell to read its ACL. Called from async code
 * first, this runs those probes off the main thread and leaves the verdicts
 * in the shared cache, so the synchronous check that follows only reads it.
 * It decides nothing: whatever it cannot prime, the synchronous check still
 * probes itself.
 */
async function primeTrustedWindowsPaths(
  candidates: readonly string[],
  machinePaths?: WindowsMachinePaths,
): Promise<void> {
  if (process.platform !== 'win32' || candidates.length === 0) return
  let roots: WindowsMachinePaths
  try {
    roots = machinePaths ?? resolveWindowsMachinePaths()
  } catch {
    return
  }
  await Promise.all(candidates.map((candidate) => primeTrustedWindowsMachinePath(candidate, roots)))
}

/**
 * Async companion of isTrustedHighIntegrityExecutable: call it right before
 * that check from async code so its Program Files probe does not block.
 */
export async function primeTrustedHighIntegrityExecutable(
  filePath: string,
  platform: NodeJS.Platform = process.platform,
  machinePaths?: WindowsMachinePaths,
): Promise<void> {
  if (platform !== 'win32' || !path.win32.isAbsolute(filePath)) return
  await primeTrustedWindowsPaths([filePath], machinePaths)
  try {
    await primeTrustedWindowsPaths([await fs.promises.realpath(filePath)], machinePaths)
  } catch {
    // The synchronous check reports an unreadable target itself.
  }
}

/**
 * A trusted command must not resolve through a symlink/junction into a
 * user-writable tree. Checking only the textual path is insufficient on
 * Windows because a machine PATH entry can point at a reparse point.
 */
async function isUserWritableResolvedPath(
  filePath: string,
  env: NodeJS.ProcessEnv,
  machinePaths?: WindowsMachinePaths,
): Promise<boolean> {
  await primeTrustedWindowsPaths([filePath], machinePaths)
  if (isUserWritablePath(filePath, env, machinePaths)) return true
  try {
    const realPath = await fs.promises.realpath(filePath)
    await primeTrustedWindowsPaths([realPath], machinePaths)
    return isUserWritablePath(realPath, env, machinePaths)
  } catch {
    // The regular executable check will report a missing target. Do not turn
    // an unreadable path into an implicit trust decision.
    return true
  }
}

export function isUserWritableResolvedPathSync(
  filePath: string,
  env: NodeJS.ProcessEnv = process.env,
  machinePaths?: WindowsMachinePaths,
): boolean {
  if (isUserWritablePath(filePath, env, machinePaths)) return true
  try {
    return isUserWritablePath(fs.realpathSync(filePath), env, machinePaths)
  } catch {
    return true
  }
}

/**
 * High-integrity processes may discover user-scoped tools, but must never execute
 * them. This keeps discovery separate from the execution trust gate.
 *
 * The two platforms gate different things. On Windows the tool being user-scoped is
 * itself disqualifying, because execution may cross an elevation boundary. On macOS
 * every managed CLI is user-scoped by construction, so the gate instead rejects tools
 * a third principal could have tampered with. Linux asks the macOS question with its own
 * group rule (linux-path-trust.ts).
 */
export function isTrustedHighIntegrityExecutable(
  filePath: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  machinePaths?: WindowsMachinePaths,
): boolean {
  if (platform === 'darwin') {
    // The darwin predicate resolves the path itself, so routing through
    // isUserWritableResolvedPathSync would only add a redundant second realpath.
    return path.posix.isAbsolute(filePath) && !isDarwinForeignWritablePath(filePath)
  }
  if (platform !== 'win32') return path.posix.isAbsolute(filePath) && !isLinuxForeignWritablePath(filePath)
  return path.win32.isAbsolute(filePath) && !isUserWritableResolvedPathSync(filePath, env, machinePaths)
}

/** Resolves a command directly from PATH. It never invokes `where`, `which`, or a shell. */
export async function findExecutable(
  command: string,
  options: FindExecutableOptions = {},
): Promise<string | null> {
  if (!command || command.includes('\0')) return null

  const env = options.trustedOnly
    ? trustedCommandEnvironment(options.env, options.machinePaths)
    : commandEnvironment(options.env, options.additionalPaths)
  const managers = options.windowsPackageManagers ?? []
  const hasPathSeparator = command.includes('/') || command.includes('\\')
  const windowsCommandName = path.win32.basename(command, path.win32.extname(command)).toLowerCase()
  const registeredCandidates = process.platform === 'win32'
    && !path.isAbsolute(command)
    && !hasPathSeparator
    && (windowsCommandName === 'node' || windowsCommandName === 'npm' || windowsCommandName === 'npx')
      ? (options.windowsNodeInstallPaths ?? await registeredWindowsNodeInstallPaths(options.machinePaths))
        .filter((directory) => Boolean(directory) && !directory.includes('\0') && path.win32.isAbsolute(directory))
      : []
  if (options.trustedOnly) await primeTrustedWindowsPaths(registeredCandidates, options.machinePaths)
  const registeredNodePaths = registeredCandidates.filter((directory) =>
    !options.trustedOnly || isTrustedWindowsMachinePath(directory, options.machinePaths))
  const searchDirectories = path.isAbsolute(command) || hasPathSeparator
    ? ['']
    : [...(env.PATH ?? '').split(path.delimiter).filter(Boolean), ...registeredNodePaths]
  const extension = path.extname(command)
  const extensions = process.platform === 'win32' && !extension
    ? managers.length
      ? ['.exe', '.com', '.cmd']
      : ['.exe', '.com', '']
    : ['']

  for (const directory of searchDirectories) {
    for (const suffix of extensions) {
      const candidate = directory ? path.join(directory, `${command}${suffix}`) : `${command}${suffix}`
      if (process.platform === 'win32') {
        const candidateExtension = path.extname(candidate).toLowerCase()
        if (candidateExtension === '.bat') continue
        if (!isAllowedWindowsCmd(candidate, managers)) continue
      }
      if (await isExecutableFile(candidate)) return path.resolve(candidate)
    }
  }
  return null
}

export function cleanCommandOutput(value: string): string {
  return value
    .replace(/^\uFEFF/, '')
    .replace(ANSI_PATTERN, '')
    .replace(/\u0000/g, '')
}

export function redactCommandText(value: string, sensitiveValues: readonly string[] = []): string {
  let redacted = cleanCommandOutput(value)
  const explicitValues = [...new Set(sensitiveValues.filter((entry) => entry.length >= 3))]
    .sort((left, right) => right.length - left.length)
  for (const secret of explicitValues) {
    redacted = redacted.split(secret).join('[REDACTED]')
  }

  return redactSecretPatterns(redacted)
}

const CONTROL_CHARACTER_PATTERN = new RegExp(
  '[' + String.fromCharCode(0) + '-' + String.fromCharCode(31) + String.fromCharCode(127) + ']',
  'g',
)

/**
 * A relay's or account server's own error text, made safe to put on screen and
 * into the runtime log: redacted, on one line, at most 300 characters. The
 * connection check and the New-Api client each used to carry a copy, identical
 * to the character, so the next rule added to one would have been missing from
 * the other.
 */
export function sanitizeUpstreamDetail(value: string, secrets: readonly string[]): string {
  if (!value) return ''
  return redactCommandText(value, secrets)
    .replace(CONTROL_CHARACTER_PATTERN, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300)
}

function validateSpec(spec: CommandSpec): void {
  if (!spec.executable || spec.executable.includes('\0')) {
    throw new TypeError('executable must be a non-empty path without NUL bytes')
  }
  if (!Array.isArray(spec.argv) || spec.argv.some((argument) => typeof argument !== 'string' || argument.includes('\0'))) {
    throw new TypeError('argv must contain only strings without NUL bytes')
  }
}

// 这七句是跑任何外部命令失败时的默认文案。没自己翻译过的调用方会把它
// 原样拼上屏（外接工具页 / 插件页顶部那块黄色提示就是这么来的），所以这里直接写中文。
// 「超时」两个字刻意不用：渲染层的失败归类（src/renderer-v2/operation-error.ts 的
// networkFailure）见到它就当网络问题处理，而本地 CLI 卡住跟网络无关，
// 套上去等于请用户反复检查一个本来就通的网络。
function errorMessage(code: CommandErrorCode, executable: string, detail?: number | null): string {
  const command = path.basename(executable) || executable
  switch (code) {
    case 'INVALID_COMMAND': return `命令无效：${command}`
    case 'UNSAFE_COMMAND': return `出于安全考虑，已阻止运行这条命令：${command}`
    case 'SPAWN_FAILED': return `无法启动命令：${command}`
    case 'TIMED_OUT': return `命令执行时间过长，已中止：${command}`
    case 'ABORTED': return `命令已取消：${command}`
    case 'OUTPUT_LIMIT': return `命令输出过多，已中止：${command}`
    case 'EXIT_NON_ZERO': return `命令执行失败（退出码 ${detail ?? '未知'}）：${command}`
  }
}

// 调用方只认得出自己拼进去的密钥（例如外接工具的环境变量值）。客户自己填的
// 启动参数里常有 `--token 值` 这种写法，失败时整条命令连同输出都进运行日志和
// 反馈报告（逆向报告 B1，I13），所以这里按参数名再补一遍。
function commandSensitiveValues(spec: CommandSpec, options: RunCommandOptions): string[] {
  return [...(options.sensitiveValues ?? []), ...credentialArgumentValues(spec.argv)]
}

function immediateError(
  code: CommandErrorCode,
  spec: CommandSpec,
  options: RunCommandOptions,
  message = errorMessage(code, spec.executable),
): CommandRunnerError {
  const sensitiveValues = commandSensitiveValues(spec, options)
  return new CommandRunnerError(redactCommandText(message, sensitiveValues), {
    code,
    executable: redactCommandText(spec.executable, sensitiveValues),
    argv: spec.argv.map((argument) => redactCommandText(argument, sensitiveValues)),
    exitCode: null,
    signal: null,
    stdout: '',
    stderr: '',
    outputBytes: 0,
    maxOutputBytes: options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES,
    durationMs: 0,
  })
}

async function resolveCommandSpec(spec: CommandSpec, env: NodeJS.ProcessEnv): Promise<CommandSpec> {
  if (process.platform !== 'win32') return spec

  const extension = path.extname(spec.executable).toLowerCase()
  if (extension === '.bat') {
    throw new Error('Windows batch files are not supported')
  }
  const manager = spec.windowsPackageManager
  if (!extension && manager && path.basename(spec.executable).toLowerCase() === manager) {
    const cmdShim = `${spec.executable}.cmd`
    if (await isExecutableFile(cmdShim)) {
      return resolveCommandSpec({ ...spec, executable: cmdShim }, env)
    }
  }
  if (extension !== '.cmd') return spec

  if (!manager || path.basename(spec.executable).toLowerCase() !== `${manager}.cmd`) {
    throw new Error('Windows .cmd files require an explicit package-manager policy')
  }

  const shimDirectory = path.dirname(path.resolve(spec.executable))
  const cliName = manager === 'npm' ? 'npm-cli.js' : 'npx-cli.js'
  const cliPath = path.join(shimDirectory, 'node_modules', 'npm', 'bin', cliName)
  if (!await isExecutableFile(cliPath)) {
    throw new Error('The package-manager shim does not have a trusted CLI target')
  }

  const siblingNode = path.join(shimDirectory, 'node.exe')
  const nodeExecutable = await isExecutableFile(siblingNode)
    ? siblingNode
    : await findExecutable('node', { env })
  if (!nodeExecutable || path.extname(nodeExecutable).toLowerCase() === '.cmd') {
    throw new Error('The package-manager shim does not have a trusted Node.js runtime')
  }

  return {
    executable: nodeExecutable,
    argv: [cliPath, ...spec.argv],
  }
}

async function resolveTrustedExecutable(
  executable: string,
  env: NodeJS.ProcessEnv,
  windowsPackageManagers: readonly WindowsPackageManager[] = [],
  machinePaths?: WindowsMachinePaths,
): Promise<string | null> {
  if (path.isAbsolute(executable) || executable.includes('/') || executable.includes('\\')) {
    return executable
  }
  return findExecutable(executable, {
    env,
    trustedOnly: true,
    windowsPackageManagers,
    machinePaths,
  })
}

async function trustedRealPath(
  candidate: string,
  env: NodeJS.ProcessEnv,
  machinePaths?: WindowsMachinePaths,
): Promise<string | null> {
  if (!path.isAbsolute(candidate)) return null
  try {
    const realPath = await fs.promises.realpath(candidate)
    return await isUserWritableResolvedPath(realPath, env, machinePaths) ? null : realPath
  } catch {
    return null
  }
}

interface CommandArgumentPathReference {
  value: string
  start: number
  end: number
}

/**
 * High-integrity tools commonly accept paths as `--option=C:\...`,
 * `/option:C:\...`, or `@C:\response.rsp`. Treat those exactly like a
 * standalone absolute-path argument so a trusted runtime cannot be used to
 * load a user-writable script, config, plugin, or response file.
 */
function windowsCommandArgumentPath(argument: string): CommandArgumentPathReference | null {
  const fullyQualified = (value: string) => (
    /^[A-Za-z]:[\\/]/.test(value)
    || /^\\\\(?:\?\\|\.\\|[^\\])/.test(value)
  )
  if (fullyQualified(argument)) {
    return { value: argument, start: 0, end: argument.length }
  }

  let start = -1
  if (argument.startsWith('@')) {
    start = 1
  } else {
    const equals = argument.indexOf('=')
    if (equals > 0) {
      start = equals + 1
    } else if (/^[-/][^:\0]{1,128}:/.test(argument)) {
      start = argument.indexOf(':') + 1
    }
  }
  if (start < 0 || start >= argument.length) return null

  let end = argument.length
  const quote = argument[start]
  if ((quote === '"' || quote === "'") && argument.at(-1) === quote) {
    start += 1
    end -= 1
  }
  const value = argument.slice(start, end)
  return fullyQualified(value) ? { value, start, end } : null
}

function replaceCanonicalTrustedPath(
  argument: string,
  replacements: ReadonlyMap<string, string>,
): string {
  const reference = windowsCommandArgumentPath(argument)
  if (!reference) return argument
  const replacement = replacements.get(normalizedPathKey(reference.value))
  return replacement
    ? `${argument.slice(0, reference.start)}${replacement}${argument.slice(reference.end)}`
    : argument
}

/**
 * The POSIX shapes of a path argument: a standalone absolute path, or one after the
 * first `=` of an option. `@file` response files and `/opt:` switches are Windows
 * conventions and have no POSIX counterpart worth guessing at.
 */
function posixCommandArgumentPath(argument: string): CommandArgumentPathReference | null {
  if (argument.startsWith('/')) return { value: argument, start: 0, end: argument.length }
  const equals = argument.indexOf('=')
  if (equals <= 0 || !argument.startsWith('-')) return null
  const start = equals + 1
  return argument.startsWith('/', start) ? { value: argument.slice(start), start, end: argument.length } : null
}

async function linuxTrustedRealPath(candidate: string): Promise<string | null> {
  if (!path.posix.isAbsolute(candidate) || isLinuxForeignWritablePath(candidate)) return null
  try {
    const realPath = await fs.promises.realpath(candidate)
    // Re-judged after resolving so a swap between the two calls fails closed.
    return isLinuxForeignWritablePath(realPath) ? null : realPath
  } catch {
    return null
  }
}

/**
 * Linux counterpart of the win32 block in runCommand: resolve the executable from the
 * trusted PATH only, require it, every path argument and every trustedPaths entry to
 * pass the Linux predicate, and spawn the canonical paths that passed. Without this,
 * trustedOnly on Linux would only swap the environment. darwin has no counterpart yet
 * and refuses the flag at the top of runCommand instead.
 *
 * The canonical binary keeps the name it was found by as argv[0]. Multi-call binaries
 * (busybox, the uutils coreutils Ubuntu now ships, dash behind /bin/sh) choose what to
 * be from that name, and the realpath would turn `ls` into a bare `coreutils`.
 */
async function resolveTrustedLinuxSpec(
  spec: CommandSpec,
  env: NodeJS.ProcessEnv,
  options: RunCommandOptions,
): Promise<{ spec: CommandSpec; argv0: string }> {
  const located = path.posix.isAbsolute(spec.executable)
    ? spec.executable
    : spec.executable.includes('/')
      ? null
      : await findExecutable(spec.executable, { env, trustedOnly: true })
  const executable = located ? await linuxTrustedRealPath(located) : null
  let rejectedPath: string | null = executable ? null : located ?? spec.executable
  const argv: string[] = []
  for (const argument of spec.argv) {
    const reference = posixCommandArgumentPath(argument)
    if (!reference) {
      argv.push(argument)
      continue
    }
    const realArgument = await linuxTrustedRealPath(reference.value)
    if (!realArgument) {
      rejectedPath ??= reference.value
      break
    }
    argv.push(`${argument.slice(0, reference.start)}${realArgument}${argument.slice(reference.end)}`)
  }
  for (const trustedPath of options.trustedPaths ?? []) {
    if (!await linuxTrustedRealPath(trustedPath)) rejectedPath ??= trustedPath
  }
  if (rejectedPath || !executable) {
    throw immediateError(
      'UNSAFE_COMMAND',
      spec,
      options,
      `受信任命令的目标或输入文件可被本机其他账号改动，或者不存在，已阻止执行：${rejectedPath ?? spec.executable}`,
    )
  }
  return { spec: { ...spec, executable, argv }, argv0: located ?? executable }
}

// Process groups of macOS / Linux commands that have not settled yet. Each
// command leads its own group there (see runCommand), which also moves it out
// of the app's group: whatever reaches the app's group on quit no longer
// reaches the command, so the exit hook below signals these instead.
const liveCommandGroups = new Set<number>()
let commandGroupExitHookRegistered = false

function signalProcessGroup(pid: number, signal: NodeJS.Signals): void {
  process.kill(-pid, signal)
}

/**
 * 1 and below would make -pid mean "every process this user may signal" (-1)
 * or the caller's own group (0), never a group this module created.
 */
function usableProcessGroupId(pid: number | undefined): pid is number {
  return typeof pid === 'number' && Number.isInteger(pid) && pid > 1
}

/**
 * Runs from process.once('exit'): SIGTERM to every command group still running,
 * so quitting mid-install or mid-probe does not leave npm, git or an MCP server
 * running with nobody waiting for it. No SIGKILL follows: the process is
 * already exiting and cannot wait out a grace period.
 */
export function stopLiveCommandGroupsAtExit(): void {
  for (const pid of liveCommandGroups) {
    try {
      signalProcessGroup(pid, 'SIGTERM')
    } catch {
      // The group already ended; exit cleanup is best effort.
    }
  }
  liveCommandGroups.clear()
}

function trackLiveCommandGroup(pid: number): void {
  liveCommandGroups.add(pid)
  if (commandGroupExitHookRegistered) return
  commandGroupExitHookRegistered = true
  process.once('exit', stopLiveCommandGroupsAtExit)
}

function positiveInteger(value: number, name: string, allowZero = false): number {
  if (!Number.isInteger(value) || value < (allowZero ? 0 : 1)) {
    throw new TypeError(`${name} must be ${allowZero ? 'a non-negative' : 'a positive'} integer`)
  }
  return value
}

/**
 * The changes panel parses a file format, not a command transcript. A redactor
 * can eat the boundary between two patches. Keep those bytes in a private,
 * bounded sink, never in CommandResult, progress events or a serialized error.
 * An output limit is useful only as a prefix (complete file names, not hunks).
 */
export async function readGitChangesOutput(
  spec: CommandSpec,
  options: Pick<RunCommandOptions, 'cwd' | 'env' | 'timeoutMs' | 'maxOutputBytes' | 'signal'>,
  dependencies: CommandRunnerDependencies = {},
): Promise<{ text: string; truncated: boolean }> {
  const { executable } = spec
  const argv = [...spec.argv]
  let index = 0
  // Skip only the global options used by the project reader, including their
  // values: a folder or a config value called "diff" is not the subcommand.
  while (argv[index] === '--no-optional-locks' || argv[index] === '--no-pager') index++
  while (argv[index] === '-C' || argv[index] === '-c') index += 2
  if (!/^git(?:\.exe)?$/i.test(path.basename(executable)) || (argv[index] !== 'diff' && argv[index] !== 'ls-files')) {
    throw immediateError('INVALID_COMMAND', spec, options)
  }
  const { cwd, env, timeoutMs, maxOutputBytes, signal } = options
  const chunks: Buffer[] = []
  let truncated = false
  try {
    await executeCommand({ executable, argv }, { cwd, env, timeoutMs, maxOutputBytes, signal }, dependencies, chunks)
  } catch (error) {
    if (!(error instanceof CommandRunnerError)) throw error
    if (error.code !== 'OUTPUT_LIMIT') {
      // A follow-up diff passes file names from the first response back to
      // Git. Neither its arguments nor an echoed name belong in diagnostics.
      throw new CommandRunnerError(error.message, {
        ...error.toJSON(), argv: [argv[index]], stderr: error.stderr ? '[REDACTED]' : '',
      })
    }
    truncated = true
  }
  return { text: Buffer.concat(chunks).toString('utf8'), truncated }
}

/** Runs a process with shell:false and a bounded, cancellable lifecycle. */
export function runCommand(
  spec: CommandSpec,
  options: RunCommandOptions = {},
  dependencies: CommandRunnerDependencies = {},
): Promise<CommandResult> {
  return executeCommand(spec, options, dependencies)
}

async function executeCommand(
  spec: CommandSpec,
  options: RunCommandOptions,
  dependencies: CommandRunnerDependencies,
  gitChanges?: Buffer[],
): Promise<CommandResult> {
  validateSpec(spec)
  const timeoutMs = positiveInteger(options.timeoutMs ?? DEFAULT_TIMEOUT_MS, 'timeoutMs', true)
  const maxOutputBytes = positiveInteger(options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES, 'maxOutputBytes')
  const killGraceMs = positiveInteger(options.killGraceMs ?? DEFAULT_KILL_GRACE_MS, 'killGraceMs', true)
  if (options.signal?.aborted) throw immediateError('ABORTED', spec, options)
  // Neither trusted block below runs on darwin, so trustedOnly there would only swap the
  // environment: the executable, path arguments and trustedPaths would go unchecked, a
  // weaker guarantee than the flag promises (#56). No darwin caller passes it, so the
  // first one fails here at once instead of degrading in silence. Lift this only
  // together with a darwin counterpart of resolveTrustedLinuxSpec.
  if (options.trustedOnly && process.platform === 'darwin') {
    throw immediateError(
      'UNSAFE_COMMAND',
      spec,
      options,
      `这台 Mac 上还不能按受信任方式执行命令，已阻止执行：${spec.executable}`,
    )
  }

  const machinePaths = options.trustedOnly && process.platform === 'win32'
    ? options.machinePaths ?? resolveWindowsMachinePaths()
    : undefined
  const env = options.trustedOnly
    ? trustedCommandEnvironment(options.env, machinePaths)
    : options.env ?? commandEnvironment()
  let resolvedSpec: CommandSpec
  try {
    resolvedSpec = await resolveCommandSpec(spec, env)
  } catch {
    throw immediateError('UNSAFE_COMMAND', spec, options)
  }

  if (options.trustedOnly && process.platform === 'win32') {
    const trustedExecutable = await resolveTrustedExecutable(
      resolvedSpec.executable,
      env,
      spec.windowsPackageManager ? [spec.windowsPackageManager] : [],
      machinePaths,
    )
    if (!trustedExecutable) {
      throw immediateError(
        'UNSAFE_COMMAND',
        resolvedSpec,
        options,
        '未能从受信任的系统目录解析高权限命令',
      )
    }
    const realExecutable = await trustedRealPath(trustedExecutable, env, machinePaths)
    const canonicalTrustedPaths = new Map<string, string>()
    const realArguments: string[] = []
    // 记录第一个被拒的路径。缺了它，这条错误无法区分「目标可被普通用户改写」
    // 和「路径压根不存在」（realpath 失败同样返回 null），排查时只能靠猜。
    let rejectedPath: string | null = realExecutable ? null : trustedExecutable
    for (const argument of resolvedSpec.argv) {
      const reference = windowsCommandArgumentPath(argument)
      if (!reference) {
        realArguments.push(argument)
        continue
      }
      const realArgument = await trustedRealPath(reference.value, env, machinePaths)
      if (!realArgument) {
        rejectedPath ??= reference.value
        break
      }
      canonicalTrustedPaths.set(normalizedPathKey(reference.value), realArgument)
      realArguments.push(argument)
    }
    for (const trustedPath of options.trustedPaths ?? []) {
      const realPath = await trustedRealPath(trustedPath, env, machinePaths)
      if (!realPath) {
        rejectedPath ??= trustedPath
        continue
      }
      canonicalTrustedPaths.set(normalizedPathKey(trustedPath), realPath)
    }
    if (rejectedPath || !realExecutable) {
      throw immediateError(
        'UNSAFE_COMMAND',
        resolvedSpec,
        options,
        `高权限命令目标或输入文件位于用户可写目录或不存在，已阻止执行：${rejectedPath ?? trustedExecutable}`,
      )
    }
    // Launch exactly the canonical targets that passed the trust check. This
    // avoids validating a junction path and then spawning through that path.
    resolvedSpec = {
      ...resolvedSpec,
      executable: realExecutable,
      argv: realArguments.map((argument) => replaceCanonicalTrustedPath(argument, canonicalTrustedPaths)),
    }
  }

  // Set only for a trusted-only Linux command; every other spawn passes no argv0, as before.
  let launchName: string | undefined
  if (options.trustedOnly && process.platform !== 'win32' && process.platform !== 'darwin') {
    const trusted = await resolveTrustedLinuxSpec(resolvedSpec, env, options)
    resolvedSpec = trusted.spec
    launchName = trusted.argv0
  }

  const acceptedExitCodes = new Set(options.acceptedExitCodes ?? [0])
  const sensitiveValues = commandSensitiveValues(spec, options)
  const startedAt = Date.now()
  const processPlatform = dependencies.platform ?? process.platform
  const spawnProcess = dependencies.spawnProcess ?? spawn
  // On macOS and Linux, child.kill() reaches only the direct child: an MCP
  // server that `claude mcp list` started, or the git clone behind a plugin
  // marketplace add, was reparented and kept running after a timeout or
  // cancel (C-5). detached makes the child lead a new session and process
  // group, so stop() can signal everything it started at once. It has no
  // controlling terminal either way: stdin is ignored and the packaged app has
  // none to hand down. Windows keeps its taskkill /T path below.
  const groupSignal = dependencies.signalProcessGroup
    ?? (dependencies.spawnProcess ? undefined : signalProcessGroup)
  const ownProcessGroup = processPlatform !== 'win32' && groupSignal !== undefined

  return await new Promise<CommandResult>((resolve, reject) => {
    // Resolution and trust checks can yield. Killing a process after spawn cannot undo its side effects.
    if (options.signal?.aborted) throw immediateError('ABORTED', spec, options)
    let child: ReturnType<typeof spawn>
    try {
      child = spawnProcess(resolvedSpec.executable, [...resolvedSpec.argv], {
        cwd: options.cwd,
        env,
        shell: false,
        windowsHide: options.windowsHide ?? true,
        stdio: ['ignore', 'pipe', 'pipe'],
        ...(ownProcessGroup ? { detached: true } : {}),
        ...(launchName ? { argv0: launchName } : {}),
      })
    } catch {
      reject(immediateError('SPAWN_FAILED', spec, options))
      return
    }
    const groupId = ownProcessGroup && usableProcessGroupId(child.pid) ? child.pid : null
    const trackedGroup = groupId !== null && groupSignal === signalProcessGroup
    if (trackedGroup) trackLiveCommandGroup(groupId)

    const stdoutChunks: Buffer[] = gitChanges ?? []
    const stderrChunks: Buffer[] = []
    const stdoutDecoder = new StringDecoder('utf8')
    const stderrDecoder = new StringDecoder('utf8')
    let capturedBytes = 0
    let outputBytes = 0
    let forcedCode: CommandErrorCode | null = null
    let timeout: NodeJS.Timeout | undefined
    let awakeTimeout: AwakeDeadline | undefined
    let hardKill: NodeJS.Timeout | undefined
    let exitSettleTimer: NodeJS.Timeout | undefined
    let settled = false

    const safeSpec = {
      executable: redactCommandText(resolvedSpec.executable, sensitiveValues),
      argv: resolvedSpec.argv.map((argument) => redactCommandText(argument, sensitiveValues)),
    }

    const outputs = () => ({
      stdout: gitChanges ? '' : redactCommandText(Buffer.concat(stdoutChunks).toString('utf8'), sensitiveValues),
      stderr: redactCommandText(Buffer.concat(stderrChunks).toString('utf8'), sensitiveValues),
    })

    const cleanup = () => {
      if (timeout) clearTimeout(timeout)
      awakeTimeout?.stop()
      if (hardKill) clearTimeout(hardKill)
      if (exitSettleTimer) clearTimeout(exitSettleTimer)
      if (trackedGroup) liveCommandGroups.delete(groupId)
      stdoutDecoder.end()
      stderrDecoder.end()
      options.signal?.removeEventListener('abort', abort)
    }

    const commandError = (
      code: CommandErrorCode,
      exitCode: number | null,
      signal: NodeJS.Signals | null,
    ): CommandRunnerError => {
      const output = outputs()
      return new CommandRunnerError(errorMessage(code, safeSpec.executable, exitCode), {
        code,
        executable: safeSpec.executable,
        argv: safeSpec.argv,
        exitCode,
        signal,
        stdout: output.stdout,
        stderr: output.stderr,
        outputBytes,
        maxOutputBytes,
        durationMs: Date.now() - startedAt,
      })
    }

    // false when the group is already gone (ESRCH) or none of it may be
    // signalled (EPERM); the caller then falls back to the direct child.
    const signalGroup = (signal: NodeJS.Signals): boolean => {
      if (groupId === null || !groupSignal) return false
      try {
        groupSignal(groupId, signal)
        return true
      } catch {
        return false
      }
    }

    const stop = (code: CommandErrorCode) => {
      if (forcedCode || settled) return
      forcedCode = code
      const fallbackKill = () => child.kill(options.killSignal ?? 'SIGTERM')
      if (groupId !== null) {
        if (!signalGroup(options.killSignal ?? 'SIGTERM')) fallbackKill()
        if (killGraceMs > 0) {
          // Deliberately outside cleanup(): the direct child exiting and the
          // pipes closing settle this command, but say nothing about a
          // grandchild that ignored SIGTERM. The group id cannot be handed to
          // a new process while any member is alive, and reusing it once the
          // group is empty would take the whole pid space wrapping within
          // this grace period.
          const groupKill = setTimeout(() => {
            if (!signalGroup('SIGKILL') && !settled) child.kill('SIGKILL')
          }, killGraceMs)
          groupKill.unref()
        }
        return
      }
      if (processPlatform === 'win32' && child.pid) {
        // child.kill() only reaches the direct child on Windows; a grandchild
        // holding the inherited stdio pipe handles would keep 'close' from
        // ever firing, so the whole tree must go down together.
        try {
          const taskkill = dependencies.resolveWindowsSystemExecutable ?? windowsSystemExecutable
          const killer = spawnProcess(taskkill('taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'], {
            windowsHide: true,
            stdio: 'ignore',
          })
          killer.once('error', fallbackKill)
          killer.once('exit', (exitCode) => {
            if (exitCode !== 0) fallbackKill()
          })
          killer.unref()
        } catch {
          fallbackKill()
        }
      } else {
        fallbackKill()
      }
      if (killGraceMs > 0) {
        hardKill = setTimeout(() => {
          if (!settled) child.kill('SIGKILL')
        }, killGraceMs)
        hardKill.unref()
      }
    }

    const abort = () => stop('ABORTED')

    const capture = (stream: 'stdout' | 'stderr', chunk: Buffer | string) => {
      if (settled) return
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      outputBytes += buffer.length
      const remaining = Math.max(0, maxOutputBytes - capturedBytes)
      const accepted = buffer.subarray(0, remaining)
      if (accepted.length) {
        ;(stream === 'stdout' ? stdoutChunks : stderrChunks).push(accepted)
        capturedBytes += accepted.length
        if (options.onOutput) {
          // Per-stream decoders keep multi-byte characters split across chunk
          // boundaries from surfacing as garbage in streamed progress output.
          const text = (stream === 'stdout' ? stdoutDecoder : stderrDecoder).write(accepted)
          if (text) {
            try {
              options.onOutput({
                stream,
                text: redactCommandText(text, sensitiveValues),
              })
            } catch {
              // Progress observers cannot change the child-process lifecycle.
            }
          }
        }
      }
      if (buffer.length > remaining) stop('OUTPUT_LIMIT')
    }

    child.stdout?.on('data', (chunk: Buffer) => capture('stdout', chunk))
    child.stderr?.on('data', (chunk: Buffer) => capture('stderr', chunk))

    child.once('error', () => {
      if (settled) return
      settled = true
      cleanup()
      reject(commandError(forcedCode ?? 'SPAWN_FAILED', null, null))
    })

    const settleFromChild = (exitCode: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return
      settled = true
      cleanup()
      if (forcedCode) {
        reject(commandError(forcedCode, exitCode, signal))
        return
      }
      if (exitCode === null || !acceptedExitCodes.has(exitCode)) {
        reject(commandError('EXIT_NON_ZERO', exitCode, signal))
        return
      }
      const output = outputs()
      resolve({
        executable: safeSpec.executable,
        argv: safeSpec.argv,
        exitCode,
        signal,
        stdout: output.stdout,
        stderr: output.stderr,
        outputBytes,
        durationMs: Date.now() - startedAt,
      })
    }

    child.once('exit', (exitCode, signal) => {
      // A process that inherited the stdio pipe write handles can outlive the
      // child and keep 'close' from firing, which would strand every
      // settlement path. Once exit proves the child is dead, force the streams
      // shut and settle directly if close still has not arrived.
      exitSettleTimer = setTimeout(() => {
        if (!settled) {
          child.stdout?.destroy()
          child.stderr?.destroy()
          settleFromChild(exitCode, signal)
        }
      }, killGraceMs > 0 ? killGraceMs : 1000)
      exitSettleTimer.unref()
    })

    child.once('close', settleFromChild)

    options.signal?.addEventListener('abort', abort, { once: true })
    if (options.signal?.aborted) abort()
    if (timeoutMs > 0 && options.timeoutExcludesSleep) {
      awakeTimeout = createAwakeDeadline({ ceilingMs: timeoutMs }, () => stop('TIMED_OUT'))
    } else if (timeoutMs > 0) {
      timeout = setTimeout(() => stop('TIMED_OUT'), timeoutMs)
      timeout.unref()
    }
  })
}
