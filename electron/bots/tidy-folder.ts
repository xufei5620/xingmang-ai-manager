import fs from 'node:fs'
import path from 'node:path'
import { DirectoryEntryLimitError, readDirectoryEntries } from '../bounded-directory'
import { resolveRelocatedPath } from '../relocated-folders'
import { assertNoReparseComponents, findReparseComponent } from '../safe-local-data'
import { classifyWorkspace } from '../workspace-guard'
import { BotStepError } from './bot-errors'

export const tidyLimits = { files: 500, folders: 12, folderName: 20, entries: 20_000, recentMs: 10 * 60_000 } as const

export interface FolderGuardContext {
  readonly platform: NodeJS.Platform
  readonly home: string
  /** 星芒自己放东西的地方：应用数据、素材文件夹。 */
  readonly ownFolders: readonly string[]
  /** 这一层里带隐藏或系统属性的文件名。只有 Windows 要问；没问成时照列，不让整个功能停下。 */
  readonly listHiddenFiles?: (folder: string) => Promise<ReadonlySet<string>>
}

export interface FileIdentity {
  readonly dev: string
  readonly ino: string
  readonly size: number
  readonly mtimeMs: number
}

export interface ListedFile {
  readonly name: string
  readonly identity: FileIdentity
}

export interface FolderListing {
  readonly files: readonly ListedFile[]
  /** 超过一次能整理的数量时，还剩多少个没列进来。 */
  readonly remaining: number
  /** 刚改动过、这一次先不碰的有几个。 */
  readonly recent: number
}

export interface TidyFileCount {
  readonly count: number
  readonly recent: number
}

const projectMarkers = new Set(['.git', '.svn', '.hg', 'package.json', 'pom.xml', 'build.gradle', 'cargo.toml', 'go.mod', 'pyproject.toml', 'cmakelists.txt', 'makefile', 'composer.json', 'gemfile'])
const projectExtensions = new Set(['.sln', '.xcodeproj', '.xcworkspace', '.csproj', '.vcxproj'])
/** 快捷方式动了就失效，没下完的文件动了会断。 */
const skippedExtensions = new Set(['.lnk', '.url', '.webloc', '.desktop', '.alias', '.crdownload', '.part', '.partial', '.tmp', '.temp', '.download', '.downloading', '.!ut', '.aria2', '.xltd', '.td', '.opdownload', '.bc!', '.lock', '.lck'])
const skippedNames = new Set(['desktop.ini', 'thumbs.db', 'ehthumbs.db', 'default.rdp'])
const windowsSystemFolders = ['windows', 'program files', 'program files (x86)', 'programdata', '$recycle.bin', 'system volume information']
const posixSystemFolders = ['system', 'library', 'applications', 'usr', 'bin', 'sbin', 'etc', 'private', 'var', 'opt', 'boot', 'dev', 'proc', 'sys', 'run', 'lib', 'lib64', 'root', 'snap']

function pathModule(platform: NodeJS.Platform): path.PlatformPath {
  return platform === 'win32' ? path.win32 : path.posix
}

/** 自己、里面、外面都算碰到。 */
function overlaps(first: string, second: string, context: FolderGuardContext): boolean {
  const impl = pathModule(context.platform)
  const fold = (value: string) => context.platform === 'linux' ? impl.resolve(value) : impl.resolve(value).toLowerCase()
  const inside = (parent: string, child: string) => {
    const relative = impl.relative(parent, child)
    return relative === '' || (!relative.startsWith('..') && !impl.isAbsolute(relative))
  }
  return inside(fold(first), fold(second)) || inside(fold(second), fold(first))
}

/** 这个文件夹为什么不能整理；能整理返回 null。只看路径，不读硬盘。 */
export function describeForbiddenFolder(folder: string, context: FolderGuardContext): string | null {
  const impl = pathModule(context.platform)
  if (!impl.isAbsolute(folder) || folder.includes('\0') || folder.startsWith('\\\\')) return '无法整理这个位置，请选择本机上的文件夹'
  const kind = classifyWorkspace(folder, { platform: context.platform, home: context.home })
  if (kind !== null && kind !== 'desktop' && kind !== 'downloads' && kind !== 'documents') return '无法整理这个文件夹，请选择里面的某一个'
  if (context.ownFolders.some((own) => overlaps(folder, own, context))) return '无法整理星芒存放数据的文件夹'
  const inside = impl.relative(context.home, folder)
  if (inside !== '' && !inside.startsWith('..') && !impl.isAbsolute(inside)) {
    // 主目录里以点开头的、AppData、Library，都是各个软件放设置的地方。
    const segments = inside.split(impl.sep)
    return segments.some((segment) => segment.startsWith('.')) || ['appdata', 'application data', 'library'].includes(segments[0]!.toLowerCase()) ? '无法整理存放软件设置的文件夹' : null
  }
  // 有的 Linux 把主目录放在 /var/home，所以主目录里的不按这一条算。
  const root = impl.parse(folder).root
  const top = impl.relative(root, folder).split(impl.sep)[0]?.toLowerCase() ?? ''
  if (context.platform === 'win32' ? windowsSystemFolders.includes(top) : posixSystemFolders.includes(top)) return '无法整理系统文件夹'
  return null
}

const homeFolderNames: Readonly<Record<string, string>> = { downloads: '下载', desktop: '桌面', documents: '文档' }

/** 给界面看的只有最后两级，主目录里的从主目录往下数，带不出电脑上的用户名。 */
export function folderDisplayName(folder: string, { platform, home }: FolderGuardContext): string {
  const impl = pathModule(platform)
  const inside = impl.relative(home, folder)
  const fromHome = inside !== '' && !inside.startsWith('..') && !impl.isAbsolute(inside)
  const names = (fromHome ? inside : folder.slice(impl.parse(folder).root.length)).split(/[\\/]/).filter(Boolean)
  if (fromHome) names[0] = homeFolderNames[names[0]!.toLowerCase()] ?? names[0]!
  return names.slice(-2).join(' > ')
}

export function readIdentity(stats: fs.BigIntStats): FileIdentity {
  return { dev: String(stats.dev), ino: String(stats.ino), size: Number(stats.size), mtimeMs: Number(stats.mtimeMs) }
}

/** 有的盘不给编号（0），那时只比大小和时间。 */
export function sameIdentity(first: FileIdentity, second: FileIdentity): boolean {
  return first.size === second.size && first.mtimeMs === second.mtimeMs
    && (first.ino === '0' || second.ino === '0' || (first.ino === second.ino && first.dev === second.dev))
}

export function inspectFile(file: string): FileIdentity | null {
  try {
    const stats = fs.lstatSync(file, { bigint: true })
    return stats.isFile() && stats.nlink === 1n ? readIdentity(stats) : null
  } catch {
    return null
  }
}

/** 现在就是一个文件夹，不是文件，也不是指向别处的链接。 */
export function isRealFolder(folder: string): boolean {
  try {
    const stats = fs.lstatSync(folder)
    return stats.isDirectory() && !stats.isSymbolicLink()
  } catch {
    return false
  }
}

/** 只用于认出上次选过的目录。仍须照常核对目录和清点内容，取不到编号就不沿用定时。 */
export function inspectTidyFolderIdentity(folder: string): string | null {
  try {
    assertNoReparseComponents(folder, '文件夹')
    const stats = fs.lstatSync(folder, { bigint: true })
    if (!stats.isDirectory() || stats.isSymbolicLink() || stats.ino <= 0n || stats.dev < 0n) return null
    return [stats.dev, stats.ino, stats.birthtimeNs].join(':')
  } catch {
    return null
  }
}

/** 存得下来、三个系统上都只指这一层的一个文件。Mac 和 Linux 的文件名里可以有反斜杠，那种不碰。 */
export function isPlainFileName(name: string): boolean {
  return name.length > 0 && name.length <= 255 && !/[/\\\0]/.test(name) && name !== '.' && name !== '..'
}

export async function readHiddenNames(folder: string, { listHiddenFiles }: FolderGuardContext): Promise<ReadonlySet<string>> {
  return await listHiddenFiles?.(folder).catch(() => null) ?? new Set()
}

function shouldSkip(name: string): boolean {
  const lower = name.toLowerCase()
  return !isPlainFileName(name) || name.startsWith('.') || name.startsWith('~$') || skippedNames.has(lower) || skippedExtensions.has(path.extname(lower))
}

function looksLikeProject(names: readonly string[]): boolean {
  return names.some((name) => projectMarkers.has(name.toLowerCase()) || projectExtensions.has(path.extname(name).toLowerCase()))
}

function readRealPath(folder: string): string {
  try {
    return fs.realpathSync.native(folder)
  } catch {
    return folder
  }
}

/** 主目录里放软件设置的那几个，有的搬到了别的盘、原处留一个联接。返回搬过去以后的位置。 */
function readMovedSettings(home: string): readonly string[] {
  return ['', 'AppData'].flatMap((parent) => {
    const folder = path.join(home, parent)
    try {
      return fs.readdirSync(folder, { withFileTypes: true })
        .filter((entry) => entry.isSymbolicLink() && (parent !== '' || entry.name.startsWith('.') || ['appdata', 'library'].includes(entry.name.toLowerCase())))
        .map((entry) => readRealPath(path.join(folder, entry.name)))
    } catch {
      return []
    }
  })
}

/** 做过“C 盘搬家”的电脑，客户可能直接选搬过去以后的位置，所以拿来比的也要换成实际位置。 */
function describeMovedFolder(resolved: string, context: FolderGuardContext): string | null {
  const home = readRealPath(context.home)
  const settings = readMovedSettings(home)
  // 里面放着设置的那一层可以整理：只动那一层的文件，碰不到设置。
  const impl = pathModule(context.platform)
  if (settings.some((own) => overlaps(resolved, own, context) && !impl.relative(own, resolved).startsWith('..'))) return '无法整理存放软件设置的文件夹'
  return describeForbiddenFolder(resolved, { ...context, home, ownFolders: context.ownFolders.map(readRealPath) })
}

export function createTidyFolderReadError(error: unknown, context: FolderGuardContext, fallback = '无法读取这个文件夹'): BotStepError {
  const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : null
  const denied = context.platform === 'darwin' && (code === 'EPERM' || code === 'EACCES')
  return new BotStepError('folder-unavailable', '读取文件夹', denied
    ? '系统未允许星芒访问这个文件夹。请在“系统设置 → 隐私与安全性 → 文件和文件夹”中允许星芒访问这个文件夹，再试一次。'
    : fallback)
}

/** 只区分离线的盘和系统拒绝访问。真正读取前仍由 resolveTidyFolder 核对路径。 */
export function requireTidyShortcut(folder: string | null, name: string, context: FolderGuardContext): string {
  const missing = `没有找到“${name}”文件夹，请检查所在的硬盘是否接好，或选择其他文件夹`
  try {
    if (folder && fs.statSync(folder).isDirectory()) return folder
  } catch (error) {
    throw createTidyFolderReadError(error, context, missing)
  }
  throw new BotStepError('folder-unavailable', '读取文件夹', missing)
}

/** 搬过盘的“下载”先换成实际位置，再照原样严查。 */
export function resolveTidyFolder(folder: string, context: FolderGuardContext): string {
  const resolved = resolveRelocatedPath(folder)
  const problem = describeForbiddenFolder(folder, context) ?? describeForbiddenFolder(resolved, context) ?? describeMovedFolder(resolved, context)
  if (problem) throw new BotStepError('folder-not-allowed', '选择文件夹', problem)
  try {
    assertNoReparseComponents(resolved, '文件夹')
  } catch (error) {
    // 路径检查不保留系统错误码。只在 Mac 上核实被拦的那一级，不沿着链接往下走，核实成功也仍然拒绝。
    if (context.platform === 'darwin') {
      const blocked = findReparseComponent(resolved)
      if (blocked?.target === null) {
        try {
          if (!fs.lstatSync(blocked.component).isSymbolicLink()) fs.realpathSync(blocked.component)
        } catch (cause) {
          throw createTidyFolderReadError(cause, context)
        }
      }
    }
    throw createTidyFolderReadError(error, context)
  }
  return resolved
}

/** 只看这一层的文件，只取名字、大小、日期，不打开内容。 */
export async function listTidyFiles(folder: string, context: FolderGuardContext, now: number): Promise<FolderListing> {
  const resolved = resolveTidyFolder(folder, context)
  let entries: fs.Dirent[]
  try {
    entries = await readDirectoryEntries(resolved, tidyLimits.entries, '文件夹')
  } catch (error) {
    if (error instanceof DirectoryEntryLimitError) throw new BotStepError('folder-not-allowed', '读取文件夹', '文件夹里的文件太多，请先选择小一些的文件夹')
    throw createTidyFolderReadError(error, context)
  }
  if (looksLikeProject(entries.map(({ name }) => name))) throw new BotStepError('folder-not-allowed', '选择文件夹', '这是一个软件项目的文件夹，移动文件会让它无法使用')
  const hidden = await readHiddenNames(resolved, context)
  const files: ListedFile[] = []
  let recent = 0
  for (const entry of entries) {
    if (!entry.isFile() || shouldSkip(entry.name) || hidden.has(entry.name)) continue
    try {
      const stats = await fs.promises.lstat(path.join(resolved, entry.name), { bigint: true })
      if (!stats.isFile() || stats.nlink !== 1n) continue
      // 日期在以后的是当时电脑时间不准，不算刚改过。
      if ([stats.mtimeMs, stats.ctimeMs].some((time) => Number(time) <= now && now - Number(time) < tidyLimits.recentMs)) {
        recent += 1
        continue
      }
      files.push({ name: entry.name, identity: readIdentity(stats) })
    } catch {
      // 列的时候刚好被删掉或占用，这一次不管它。
    }
  }
  files.sort((first, second) => second.identity.mtimeMs - first.identity.mtimeMs || first.name.localeCompare(second.name))
  return { files: files.slice(0, tidyLimits.files), remaining: Math.max(0, files.length - tidyLimits.files), recent }
}

export async function countTidyFiles(folder: string, context: FolderGuardContext, now: number): Promise<TidyFileCount | null> {
  try {
    const { files, remaining, recent } = await listTidyFiles(folder, context, now)
    return { count: files.length + remaining, recent }
  } catch {
    return null
  }
}

const reservedNames = /^(?:con|prn|aux|nul|com\d|lpt\d|conin\$|conout\$)(?:\..*)?$/i

/** 三个系统都能用的文件夹名，不能用返回 null。 */
export function normalizeFolderName(value: string): string | null {
  const name = value.normalize('NFC').trim()
  if (name === '' || [...name].length > tidyLimits.folderName) return null
  if (/[<>:"/\\|?*\u0000-\u001f\u007f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/.test(name)) return null
  return name.startsWith('.') || name.endsWith('.') || reservedNames.test(name) ? null : name
}
