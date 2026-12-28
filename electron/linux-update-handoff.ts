/**
 * Linux 上把下好的星芒新版本交出去装（首发拦路项 S1）。
 *
 * 原来直接把 `~/.cache/…/pending/` 里的安装包交给 xdg-open，Ubuntu 上两头落空：22.04 默认交给「Ubuntu
 * 软件」，它是 snap，读不了家目录下以点开头的文件夹；24.04 原装没有「GNOME 软件」，按系统默认设置落到
 * 归档管理器（解压软件）。两种情况 xdg-open 都正常退出，星芒当成交出去了、自己关掉，客户重开还是旧版。
 *
 * 现在交出去之前：
 * 1. 把安装包复制到「下载」里不带点的「星芒更新」文件夹，复制完按签过名的 SHA-512 再核一遍（深查 Z-5）。
 *    同一个账号下的程序本来就能换 `~/.cache` 里的包，复制出来安全边界不变；文件夹只许本人进，别的账号
 *    能改的位置一律不用。
 * 2. 问系统默认拿什么打开 .deb。是认得的安装程序就照旧交给它；是解压软件、别的程序或者问不出来，改为
 *    打开命令窗口跑 `sudo apt install`，开机密码由客户自己在命令窗口里输，星芒照旧不提权。
 * 3. 命令窗口也打不开，替他打开安装包所在文件夹并说明怎么装。
 * 4. 交出去以后记一笔。下次打开版本没变，更新卡上说清楚；上次走的是安装窗口，这次直接改走命令窗口。
 */
import { execFile as nodeExecFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
// Linux-only paths: spelled with posix semantics so the tests mean the same on
// the Windows CI shards that also run them.
import { posix as path } from 'node:path'
import { isRecord } from './input-guards'
import { assertHandoffPackage, systemInstallerFailureMessage, type SystemInstallerError } from './linux-deb-update'
import { isLinuxForeignWritablePath } from './linux-path-trust'
import { LinuxTerminalLaunchCancelledError, type LinuxTerminalLaunchPlan, type LinuxTerminalMessages } from './linux-terminal'
import { ensureSafeDataDirectory, readSafeUtf8FileSync, removeSafeDataFile, writeAtomicSafeUtf8File } from './safe-local-data'
import { uiPageNames } from './ui-page-names'
import { updatePackageChangedMessage } from './updater'

/** 「下载」里放安装包的那个文件夹。不带点：snap 打包的安装程序读不了家目录下的隐藏文件夹。 */
export const linuxUpdateStagingFolderName = '星芒更新'

const debMimeType = 'application/vnd.debian.binary-package'
const stagedFallbackName = 'xingmang-ai-manager-update.deb'
const partialPrefix = '.xingmang-update-'
const partialSuffix = '.partial'
// The names this module itself leaves in the staging folder: the packages it
// copied there (electron-builder spells them xingmang-ai-manager_<version>_<arch>.deb)
// and a copy cut short by a crash. Anything else in the folder is not ours to delete.
const stalePackagePattern = /^xingmang-ai-manager[A-Za-z0-9._+~-]*\.deb$/i
const plainPackageNamePattern = /^[A-Za-z0-9][A-Za-z0-9._+~-]*\.deb$/

export type LinuxUpdateHandoffRoute = 'installer' | 'terminal'

// ── 安装包放到哪 ────────────────────────────────────────────────────────────────

export interface LinuxUpdateStagingProbe {
  /** 默认 isLinuxForeignWritablePath：除 root 和本人以外有没有人能改这个位置。 */
  isForeignWritable?: (target: string) => boolean
  geteuid?: () => number
}

function hasDotSegment(target: string): boolean {
  return target.split('/').some((segment) => segment === '.' || segment === '..')
}

function isExistingDirectory(target: string): boolean {
  try {
    return fs.statSync(target).isDirectory()
  } catch {
    return false
  }
}

/**
 * 从候选位置（「下载」、家目录，好的在前）里挑一个放「星芒更新」文件夹。位置得已经存在、是目录，
 * 除 root 和本人以外没人能改；都不行返回 null（照旧交原来那一份，见 handOffLinuxUpdatePackage）。
 */
export function resolveLinuxUpdateStagingDirectory(
  baseDirectories: readonly string[],
  probe: LinuxUpdateStagingProbe = {},
): string | null {
  const isForeignWritable = probe.isForeignWritable ?? ((target: string) => isLinuxForeignWritablePath(target))
  for (const base of baseDirectories) {
    if (!base || base.includes('\0') || !path.isAbsolute(base) || hasDotSegment(base)) continue
    const normalized = path.normalize(base).replace(/(.)\/+$/, '$1')
    if (!isExistingDirectory(normalized) || isForeignWritable(normalized)) continue
    return path.join(normalized, linuxUpdateStagingFolderName)
  }
  return null
}

function stagingError(message: string): Error {
  return Object.assign(new Error(message), { code: 'UPDATE_STAGING_FAILED' })
}

/** 「星芒更新」文件夹：本人所有、不是链接、只有本人进得去。别人改得了就不用。 */
async function ensureStagingDirectory(directory: string, probe: LinuxUpdateStagingProbe): Promise<void> {
  const geteuid = probe.geteuid ?? (() => process.geteuid?.() ?? -1)
  const isForeignWritable = probe.isForeignWritable ?? ((target: string) => isLinuxForeignWritablePath(target))
  try {
    await fs.promises.mkdir(directory, { mode: 0o700 })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
  const stats = await fs.promises.lstat(directory)
  if (!stats.isDirectory() || stats.isSymbolicLink()) throw stagingError('staging folder is not a plain directory')
  if (stats.uid !== geteuid()) throw stagingError('staging folder is not owned by the current user')
  // The installer that reads the package runs as this same user (or as root
  // under sudo), so nobody else needs to enter the folder.
  if ((stats.mode & 0o077) !== 0) await fs.promises.chmod(directory, 0o700)
  if (isForeignWritable(directory)) throw stagingError('staging folder can be changed by another account')
}

function stagedPackageName(sourcePath: string): string {
  const name = path.basename(sourcePath)
  return plainPackageNamePattern.test(name) ? name : stagedFallbackName
}

function isPartialName(name: string): boolean {
  return name.startsWith(partialPrefix) && name.endsWith(partialSuffix)
}

/** 上一版留下的安装包、复制到一半断掉的半截文件：只认本模块自己起的名字、本人的普通文件。 */
async function removeStaleStagedFiles(directory: string, keep: string, geteuid: () => number): Promise<void> {
  let names: string[]
  try {
    names = await fs.promises.readdir(directory)
  } catch {
    return
  }
  for (const name of names) {
    if (name === keep || !(stalePackagePattern.test(name) || isPartialName(name))) continue
    const target = path.join(directory, name)
    try {
      const stats = await fs.promises.lstat(target)
      if (!stats.isFile() || stats.uid !== geteuid()) continue
      await fs.promises.unlink(target)
    } catch {
      // A leftover that cannot be removed only costs disk space.
    }
  }
}

/**
 * 把核过的安装包复制进「星芒更新」文件夹，返回复制出来的那份的位置。先写成一个随机名字的半截文件
 * （不存在才建，不跟着已有的链接走），写完再改名，交出去的永远是一份完整的。
 */
export async function stageLinuxUpdatePackage(
  sourcePath: string,
  stagingDirectory: string,
  probe: LinuxUpdateStagingProbe = {},
): Promise<string> {
  const geteuid = probe.geteuid ?? (() => process.geteuid?.() ?? -1)
  await ensureStagingDirectory(stagingDirectory, probe)
  const name = stagedPackageName(sourcePath)
  await removeStaleStagedFiles(stagingDirectory, name, geteuid)
  const partial = path.join(stagingDirectory, `${partialPrefix}${randomUUID()}${partialSuffix}`)
  const target = path.join(stagingDirectory, name)
  try {
    await fs.promises.copyFile(sourcePath, partial, fs.constants.COPYFILE_EXCL)
    await fs.promises.chmod(partial, 0o600)
    await fs.promises.rename(partial, target)
  } catch (error) {
    await fs.promises.rm(partial, { force: true }).catch(() => undefined)
    throw error
  }
  return target
}

// ── 系统默认拿什么打开 .deb ───────────────────────────────────────────────────────

// Desktop file ids of programs that install a local .deb themselves. Anything
// else, an archive manager above all, goes to the terminal instead: a wrong
// "no" costs a password typed into a terminal, a wrong "yes" costs the update.
const installerDesktopIdPatterns: readonly RegExp[] = [
  // Ubuntu 22.04「Ubuntu 软件」和 24.04 起的「应用中心」，都是 snap-store 这个 snap。
  /^snap-store_/,
  /^(org\.gnome\.software|gnome-software)/,
  /^org\.kde\.discover/,
  /^gdebi/,
  /^qapt-deb-installer/,
  // 统信 UOS、deepin 的软件包安装器，银河麒麟的安装器（推测，要真机确认）。
  /deb-installer/,
  /^kylin-installer/,
  // Linux Mint 的本地包安装器。
  /^captain\.desktop$/,
]

/** 默认程序是认得的安装程序时返回 'installer'，否则（解压软件、别的程序、问不出来）返回 'other'。 */
export function classifyDebDefaultHandler(desktopId: string | null): 'installer' | 'other' {
  if (!desktopId) return 'other'
  const id = desktopId.toLowerCase()
  return installerDesktopIdPatterns.some((pattern) => pattern.test(id)) ? 'installer' : 'other'
}

/** xdg-mime 的输出里取 desktop 文件名；不像就当问不出来。 */
export function parseDebDefaultHandler(stdout: string): string | null {
  const lines = stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
  const last = lines[lines.length - 1]
  return last && /^[A-Za-z0-9._+-]+\.desktop$/.test(last) ? last : null
}

export type MimeQueryExecFile = (
  file: string,
  args: readonly string[],
  options: { env: NodeJS.ProcessEnv; timeout: number; maxBuffer: number; encoding: 'utf8' },
  callback: (error: Error | null, stdout: string) => void,
) => void

function defaultMimeQueryExecFile(
  file: string,
  args: readonly string[],
  options: { env: NodeJS.ProcessEnv; timeout: number; maxBuffer: number; encoding: 'utf8' },
  callback: (error: Error | null, stdout: string) => void,
): void {
  nodeExecFile(file, [...args], { ...options, shell: false, windowsHide: true }, (error, stdout) => callback(error, String(stdout ?? '')))
}

/** xdg-utils 的 xdg-mime。星芒的 deb 依赖 xdg-utils，装得上 deb 的电脑上都有。 */
export const linuxMimeQueryCandidates = ['/usr/bin/xdg-mime', '/bin/xdg-mime'] as const

export interface DebDefaultHandlerQuery {
  /** 系统的 xdg-mime（固定路径、归 root，见 resolveRootControlledExecutable）；没有就问不出来。 */
  xdgMime: string | null
  env: NodeJS.ProcessEnv
  execFile?: MimeQueryExecFile
  timeoutMs?: number
}

/**
 * 问系统默认拿什么打开 .deb（xdg-mime query default），得到 desktop 文件名，问不出来返回 null。
 * 按 C 区域设置跑：xdg-mime 在 GNOME 上会去读 `gio mime` 的输出，那句话跟着系统语言翻译，中文系统上
 * 冒号是全角的，它就切不出程序名了。
 */
export function queryDebDefaultHandler(query: DebDefaultHandlerQuery): Promise<string | null> {
  if (!query.xdgMime) return Promise.resolve(null)
  const run = query.execFile ?? defaultMimeQueryExecFile
  const env = { ...query.env, LC_ALL: 'C', LANGUAGE: '' }
  return new Promise((resolve) => {
    try {
      // argv only, no shell (I1): every argument is a constant.
      run(query.xdgMime as string, ['query', 'default', debMimeType], {
        env,
        timeout: query.timeoutMs ?? 5_000,
        maxBuffer: 4_096,
        encoding: 'utf8',
      }, (error, stdout) => resolve(error ? null : parseDebDefaultHandler(stdout)))
    } catch {
      resolve(null)
    }
  })
}

// ── 命令窗口那条路 ───────────────────────────────────────────────────────────────

export const linuxUpdateTerminalTitle = '星芒AI管理工具 · 安装新版本'
/** 交给 sudo -p：替掉它那句英文（或带账号名的）要密码提示。 */
export const linuxUpdatePasswordPrompt = '开机密码：'

export function linuxUpdateTerminalMessages(version: string): LinuxTerminalMessages {
  return {
    before: [
      `正在安装星芒AI管理工具新版本 ${version}。`,
      '请输入开机密码并按回车键；输入时屏幕不会显示任何字符，属正常现象。',
    ],
    success: ['安装完成。请从应用菜单重新打开星芒，账号和设置均已保留。'],
    failure: ['安装未完成，可能是密码输入有误，或当前系统用户没有安装软件的权限。请重新打开星芒后再试一次；如仍无法安装，请联系客服，并将此窗口截图发送给客服。'],
  }
}

export interface LinuxUpdateTerminalCommands {
  /** 系统的 sudo、apt，固定路径、归 root（见 resolveRootControlledExecutable）。 */
  sudo: string
  apt: string
}

export const linuxSudoCandidates = ['/usr/bin/sudo', '/bin/sudo'] as const
export const linuxAptCandidates = ['/usr/bin/apt', '/bin/apt'] as const

/**
 * 命令窗口里跑的那一条：`sudo -p 开机密码： apt install -y --allow-downgrades <安装包>`。
 * - 安装包是绝对路径，apt 认得出它是本地文件，不会当成软件名去源里找。
 * - `-y`：装我们核过的这一个包，不再用英文问「是否继续」。
 * - `--allow-downgrades`：退回建议版本（rollback）时 apt 遇到 `-y` 会拒绝降级，要明说允许。
 * 所有参数都只出现在启动脚本正文里、逐个转义（linux-terminal.ts），命令窗口程序只拿到 `/bin/sh <脚本>`。
 */
export function buildLinuxUpdateTerminalPlan(input: {
  packagePath: string
  version: string
  commands: LinuxUpdateTerminalCommands
  env: NodeJS.ProcessEnv
}): LinuxTerminalLaunchPlan {
  return {
    executable: input.commands.sudo,
    argv: ['-p', linuxUpdatePasswordPrompt, input.commands.apt, 'install', '-y', '--allow-downgrades', input.packagePath],
    // The script enters this folder before anything else; `/` cannot fail, and
    // apt is handed an absolute path, so where it runs does not matter.
    workspace: '/',
    title: linuxUpdateTerminalTitle,
    env: input.env,
    messages: linuxUpdateTerminalMessages(input.version),
  }
}

// ── 交出去以后记一笔 ─────────────────────────────────────────────────────────────

export interface LinuxUpdateHandoffRecord {
  /** 交出去的那一版。 */
  targetVersion: string
  /** 交出去时本机的版本：下次打开还是它，说明没装上。 */
  fromVersion: string
  route: LinuxUpdateHandoffRoute
  /** 复制到「星芒更新」里的那一份；没复制成（交的是原来那一份）为 null。 */
  stagedPath: string | null
}

export interface LinuxUpdateHandoffRecordStore {
  read(): LinuxUpdateHandoffRecord | null
  write(record: LinuxUpdateHandoffRecord): Promise<void>
  clear(): Promise<void>
}

const recordLabel = '更新安装记录'
const maximumRecordBytes = 4096
const versionPattern = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/

export function parseLinuxUpdateHandoffRecord(content: string | null): LinuxUpdateHandoffRecord | null {
  if (typeof content !== 'string') return null
  let value: unknown
  try {
    value = JSON.parse(content)
  } catch {
    return null
  }
  if (!isRecord(value)) return null
  const { targetVersion, fromVersion, route, stagedPath } = value
  if (typeof targetVersion !== 'string' || !versionPattern.test(targetVersion)) return null
  if (typeof fromVersion !== 'string' || !versionPattern.test(fromVersion)) return null
  if (route !== 'installer' && route !== 'terminal') return null
  const staged = typeof stagedPath === 'string' && path.isAbsolute(stagedPath) && !stagedPath.includes('\0') ? stagedPath : null
  return { targetVersion, fromVersion, route, stagedPath: staged }
}

export function createLinuxUpdateHandoffRecordStore(options: { filePath: string }): LinuxUpdateHandoffRecordStore {
  if (!path.isAbsolute(options.filePath)) throw new Error('更新安装记录必须使用绝对路径。')
  return {
    read() {
      try {
        return parseLinuxUpdateHandoffRecord(readSafeUtf8FileSync(options.filePath, recordLabel, maximumRecordBytes))
      } catch {
        return null
      }
    },
    async write(record) {
      ensureSafeDataDirectory(path.dirname(options.filePath), recordLabel)
      await writeAtomicSafeUtf8File(options.filePath, `${JSON.stringify({ version: 1, ...record })}\n`, recordLabel)
    },
    async clear() {
      await removeSafeDataFile(options.filePath, recordLabel)
    },
  }
}

/**
 * 上次交出去的是不是这一版、交出去以后本机版本有没有变。没变就是没装上，返回上次走的路；
 * 别的情况返回 null。
 */
export function resolvePreviousLinuxHandoff(
  record: LinuxUpdateHandoffRecord | null,
  version: string,
  currentVersion: string,
): LinuxUpdateHandoffRoute | null {
  if (!record || record.targetVersion !== version || version === currentVersion) return null
  return record.fromVersion === currentVersion ? record.route : null
}

/** 下次打开版本没变时更新卡上那句。退回建议版本时主语换成「建议回退的 X 版」，跟现在的说法一致。 */
export function previousLinuxHandoffFailureMessage(route: LinuxUpdateHandoffRoute, version: string, rollback: boolean): string {
  const subject = rollback ? `建议回退的 ${version} 版` : `新版本 ${version} `
  return route === 'installer'
    ? `上次已打开安装窗口，但${subject}未安装成功。请点击「${uiPageNames().retryInstaller}」重试，本次将改用命令窗口完成安装。`
    : `上次已打开命令窗口，但${subject}未安装成功。请点击「${uiPageNames().retryInstaller}」重试，并在命令窗口中输入开机密码；如仍无法安装，请联系客服。`
}

/**
 * 打开星芒时看一眼：上次交出去以后本机版本变了（装上了），把留在「星芒更新」里的那一份删掉、记录清掉。
 * 只删记录里那个位置、而且它确实在现在算出来的「星芒更新」文件夹里、是本人的单链接普通文件；
 * 文件夹空了顺手删掉。返回删没删记录。
 */
export async function cleanupFinishedLinuxHandoff(input: {
  store: LinuxUpdateHandoffRecordStore
  currentVersion: string
  /** 现在算出来的「星芒更新」文件夹（resolveLinuxUpdateStagingDirectory）。有记录要清时才算。 */
  stagingDirectory: () => string | null
  geteuid?: () => number
}): Promise<boolean> {
  const record = input.store.read()
  if (!record || record.fromVersion === input.currentVersion) return false
  const geteuid = input.geteuid ?? (() => process.geteuid?.() ?? -1)
  const staged = record.stagedPath
  const stagingDirectory = staged ? input.stagingDirectory() : null
  if (staged && stagingDirectory && path.dirname(staged) === stagingDirectory && stalePackagePattern.test(path.basename(staged))) {
    try {
      const stats = await fs.promises.lstat(staged)
      if (stats.isFile() && stats.nlink === 1 && stats.uid === geteuid()) await fs.promises.unlink(staged)
    } catch {
      // Already gone, or not ours to remove.
    }
    // rmdir only succeeds on an empty folder, which is exactly when it may go.
    await fs.promises.rmdir(stagingDirectory).catch(() => undefined)
  }
  await input.store.clear()
  return true
}

// ── 交出去 ──────────────────────────────────────────────────────────────────────

export interface LinuxUpdatePackage {
  path: string
  /** 签过名的清单里写的 SHA-512：下载完成时已经核过签名，跟它对上就是跟签名对上。 */
  sha512: string
  version: string
  canLaunch?: () => boolean
}

export interface LinuxUpdateHandoffDependencies {
  currentVersion: string
  env: NodeJS.ProcessEnv
  /** 「星芒更新」文件夹的位置（resolveLinuxUpdateStagingDirectory）；null＝没有能用的地方，交原来那一份。 */
  stagingDirectory: string | null
  stagingProbe?: LinuxUpdateStagingProbe
  verifyDigest: (filePath: string, expectedSha512: string) => Promise<boolean>
  /** xdg-open 在不在（resolveSystemPackageOpener）；不在就不走安装窗口。 */
  installerAvailable: boolean
  openWithInstaller: (packagePath: string) => Promise<void>
  queryDefaultHandler: () => Promise<string | null>
  /** sudo 和 apt；有一个找不到就不走命令窗口。 */
  terminalCommands: LinuxUpdateTerminalCommands | null
  launchTerminal: (plan: LinuxTerminalLaunchPlan) => Promise<unknown>
  /** 打开安装包所在文件夹，打开了返回 true。 */
  revealInFolder: (packagePath: string) => boolean
  records: LinuxUpdateHandoffRecordStore | null
  log: (level: 'info' | 'warn', event: string, message: string, details?: Record<string, unknown>) => void
  lstat?: (target: string) => fs.Stats
}

export interface LinuxUpdateHandoffError extends Error {
  code: SystemInstallerError['code'] | 'UPDATE_PACKAGE_CHANGED' | 'UPDATE_HANDOFF_CANCELLED'
  /** 只进日志。 */
  detail?: string
}

function handoffError(code: LinuxUpdateHandoffError['code'], message: string, detail?: string): LinuxUpdateHandoffError {
  return Object.assign(new Error(message), { code, ...(detail ? { detail } : {}) })
}

function errorText(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code
  const message = error instanceof Error ? error.message : String(error)
  return (typeof code === 'string' ? `${code}: ${message}` : message).slice(0, 300)
}

async function verifyHandoffCopy(packagePath: string, sha512: string, verifyDigest: LinuxUpdateHandoffDependencies['verifyDigest']): Promise<void> {
  let matched: boolean
  try {
    matched = await verifyDigest(packagePath, sha512)
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === 'ENOENT') {
      throw handoffError('UPDATE_PACKAGE_PATH_MISSING', systemInstallerFailureMessage('UPDATE_PACKAGE_PATH_MISSING', false))
    }
    throw handoffError('UPDATE_PACKAGE_CHANGED', updatePackageChangedMessage, `交出去之前复核没有完成：${errorText(error)}`)
  }
  if (!matched) throw handoffError('UPDATE_PACKAGE_CHANGED', updatePackageChangedMessage, '交出去之前复核时安装包与签过名的 SHA-512 不一致')
}

/**
 * 把核过的安装包交出去（见文件头）。resolve＝安装窗口或命令窗口已经出来了，返回走的哪条路；
 * reject 带 LinuxUpdateHandoffError：UPDATE_PACKAGE_PATH_MISSING / UPDATE_PACKAGE_CHANGED 要重新下载，
 * UPDATE_HANDOFF_CANCELLED 是交出去前取消了，别的已经是给客户看的那句（多半是替他打开了文件夹）。
 */
export async function handOffLinuxUpdatePackage(
  updatePackage: LinuxUpdatePackage,
  dependencies: LinuxUpdateHandoffDependencies,
): Promise<LinuxUpdateHandoffRoute> {
  const { log } = dependencies
  const { canLaunch } = updatePackage
  assertHandoffPackage(updatePackage.path, dependencies.lstat ?? fs.lstatSync)

  let staged: string | null = null
  if (dependencies.stagingDirectory) {
    try {
      staged = await stageLinuxUpdatePackage(updatePackage.path, dependencies.stagingDirectory, dependencies.stagingProbe)
    } catch (error) {
      log('warn', 'install.handoff.stage-failed', '安装包没能复制到「星芒更新」文件夹，改交原来那一份、走命令窗口', { reason: errorText(error) })
    }
  } else {
    log('warn', 'install.handoff.stage-unavailable', '「下载」和家目录都不能放安装包，改交原来那一份、走命令窗口')
  }
  const packagePath = staged ?? updatePackage.path
  async function cancelHandoff(): Promise<never> {
    if (staged) await fs.promises.rm(staged, { force: true }).catch(() => undefined)
    throw handoffError('UPDATE_HANDOFF_CANCELLED', '已取消安装新版本。')
  }

  try {
    await verifyHandoffCopy(packagePath, updatePackage.sha512, dependencies.verifyDigest)
  } catch (error) {
    if (staged) await fs.promises.rm(staged, { force: true }).catch(() => undefined)
    throw error
  }
  if (canLaunch?.() === false) return cancelHandoff()

  async function remember(route: LinuxUpdateHandoffRoute): Promise<LinuxUpdateHandoffRoute> {
    try {
      await dependencies.records?.write({ targetVersion: updatePackage.version, fromVersion: dependencies.currentVersion, route, stagedPath: staged })
    } catch (error) {
      log('warn', 'install.handoff.record-failed', '交出去的记录没写进去，下次打开不知道上次交过', { reason: errorText(error) })
    }
    return route
  }

  // 上次已经把这一版交给安装窗口、本机版本却没变：那个窗口在这台电脑上装不上，这次直接走命令窗口。
  const previous = resolvePreviousLinuxHandoff(dependencies.records?.read() ?? null, updatePackage.version, dependencies.currentVersion)
  // 原来那一份在隐藏文件夹里，snap 打包的安装程序读不到；只有复制出来的那份才交给安装窗口。
  if (staged && dependencies.installerAvailable && previous !== 'installer') {
    const handler = await dependencies.queryDefaultHandler()
    const kind = classifyDebDefaultHandler(handler)
    log('info', 'install.handoff.default-handler', kind === 'installer' ? '系统默认用安装程序打开安装包' : '系统默认打开安装包的不是安装程序，改走命令窗口', { handler: handler ?? 'unknown' })
    if (kind === 'installer') {
      if (canLaunch?.() === false) return cancelHandoff()
      try {
        await dependencies.openWithInstaller(packagePath)
        return await remember('installer')
      } catch (error) {
        if ((error as { code?: unknown } | null)?.code === 'UPDATE_PACKAGE_PATH_MISSING') throw error
        log('warn', 'install.handoff.installer-failed', '安装窗口没打开，改走命令窗口', { reason: errorText(error) })
      }
    }
  } else if (previous === 'installer') {
    log('info', 'install.handoff.previous-installer', `上次交给安装窗口的 ${updatePackage.version} 没装上，这次走命令窗口`)
  }

  if (dependencies.terminalCommands) {
    if (canLaunch?.() === false) return cancelHandoff()
    try {
      const plan = buildLinuxUpdateTerminalPlan({
        packagePath,
        version: updatePackage.version,
        commands: dependencies.terminalCommands,
        env: dependencies.env,
      })
      if (canLaunch) plan.canLaunch = canLaunch
      await dependencies.launchTerminal(plan)
      return await remember('terminal')
    } catch (error) {
      if (error instanceof LinuxTerminalLaunchCancelledError) return cancelHandoff()
      log('warn', 'install.handoff.terminal-failed', '命令窗口没打开，改为打开安装包所在文件夹', { reason: errorText(error) })
    }
  } else {
    log('warn', 'install.handoff.terminal-unavailable', '本机找不到 sudo 或 apt，改为打开安装包所在文件夹')
  }

  if (canLaunch?.() === false) return cancelHandoff()
  let revealed = false
  try {
    revealed = dependencies.revealInFolder(packagePath)
  } catch (error) {
    log('warn', 'install.handoff.reveal-failed', '安装包所在文件夹也没打开', { reason: errorText(error) })
  }
  const code: SystemInstallerError['code'] = dependencies.installerAvailable ? 'UPDATE_SYSTEM_INSTALLER_FAILED' : 'UPDATE_SYSTEM_INSTALLER_MISSING'
  throw handoffError(code, systemInstallerFailureMessage(code, revealed))
}
