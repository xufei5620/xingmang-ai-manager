import fs from 'node:fs'
import path from 'node:path'
import * as TOML from '@iarna/toml'
import { mutateCodexConfigToml, renderTomlEdit } from './codex-config-toml'
import { foreignAsarFileSystem } from './foreign-asar'
import {
  assertNoReparseComponents,
  ensureSafeDataDirectory,
  readSafeUtf8FileSync,
} from './safe-local-data'

const maximumCodexConfigBytes = 2 * 1024 * 1024
const maximumAsarHeaderBytes = 8 * 1024 * 1024
const localeOverrideKey = 'localeOverride'

export type CodexDesktopLocale = 'zh-CN' | 'system'

export interface CodexDesktopChineseResources {
  available: boolean
  frontendChunk: boolean
  menuLocale: boolean
  pakLocale: boolean
  resourceRoot: string | null
  /**
   * 文件里没认出中文，是按版本号当它有的（codexDesktopShipsChineseByVersion）。缺省 = 认出来了或者没有。
   */
  inferredFromVersion?: boolean
}

/**
 * 26.1201 起中文挪进了 webview.asar，之前每一种排法这里都认得；那以后的每一版也都带着简体中文（26.1212 的 Windows
 * 版换成新外壳，中文三样照旧在老地方，2026-12-15 在客户机上拆包核过）。
 */
const chineseShippedSince = { year: 26, monthDay: 1201 }

/**
 * 这一版 Codex 是不是本来就带简体中文。OpenAI 每次挪中文文件的位置（26.1201 那次就是），旧的认法就认不出，
 * 0.2.26 因此对已经是最新版的客户说「缺少中文资源，请更新」，中文补丁也不打。这一版及以后认不出时照有中文办：
 * 补丁照打、「启用中文界面」照常能点；真没有时补丁换不出中文，打开以后照旧说「未确认中文界面生效」，
 * 客户点「启用中文界面」重试，不会叫他去更新一个已经是最新的版本。版本号是「年.月日.…」，Windows 四段、Mac 三段，
 * 只看前两段；认不出版本号的不算。
 */
export function codexDesktopShipsChineseByVersion(version: string | null | undefined): boolean {
  const match = /^(\d{1,4})\.(\d{1,4})(?:\.\d{1,9}){0,2}$/.exec(typeof version === 'string' ? version.trim() : '')
  if (!match) return false
  const year = Number(match[1])
  const monthDay = Number(match[2])
  return year > chineseShippedSince.year
    || (year === chineseShippedSince.year && monthDay >= chineseShippedSince.monthDay)
}

export interface CodexDesktopLocaleProbeInput {
  codexHome: string
  configPath?: string
  installed: boolean
  version: string | null
  installDirectory: string | null
  running: boolean
  platform?: NodeJS.Platform
  /** 有份压缩包的目录头超过读取上限、按没有中文资源算了：给日志记一笔。同一份文件只报一次。 */
  onAsarHeaderTooLarge?(archive: string, headerBytes: number, limit: number): void
}

export interface CodexDesktopLocaleStatus {
  installed: boolean
  version: string | null
  running: boolean
  configPath: string
  configuredLocale: string | null
  effectiveLocale: string
  chineseResources: CodexDesktopChineseResources
  needsRestart: boolean
  error: string | null
}

export interface CodexDesktopLocaleResult extends CodexDesktopLocaleStatus {
  restarted: boolean
  runtimeVerified?: boolean
  warning?: string
}

/**
 * Existing installs from before the locale flow have no override in
 * config.toml. They can safely inherit the application's Chinese default only
 * when all local official resources are present and the config probe itself is
 * healthy. An explicit locale (including `system`) is never overwritten.
 */
export function shouldAutoConfigureCodexDesktopChineseLocale(
  status: Pick<CodexDesktopLocaleStatus, 'installed' | 'configuredLocale' | 'error' | 'chineseResources'>,
): boolean {
  return status.installed
    && status.configuredLocale === null
    && status.error === null
    && status.chineseResources.available
}

/**
 * 没回答过要不要中文补丁的 Windows 客户，打开 Codex 时默认打上（yoyo 2026-12-03 亲手同意默认开调试口）。
 * 只在这份 Codex 带着官方中文资源、配置读得出来、语言是中文或者还没设过（会替他写成中文，见上一条）时打：
 * 客户自己在配置里写了别的语言（包括 system）就不动。
 */
export function shouldDefaultToCodexDesktopChineseRuntimePatch(
  status: Pick<CodexDesktopLocaleStatus, 'installed' | 'configuredLocale' | 'error' | 'chineseResources'>,
): boolean {
  return status.installed
    && status.error === null
    && status.chineseResources.available
    && (status.configuredLocale === null || status.configuredLocale === 'zh-CN')
}

export function codexDesktopLocaleNeedsChange(
  configuredLocale: string | null,
  target: CodexDesktopLocale,
): boolean {
  return configuredLocale !== target
}

function normalizeLocale(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const normalized = value.trim()
  return normalized ? normalized : null
}

function readDesktopLocaleFromToml(content: string): string | null {
  if (!content.trim()) return null
  try {
    const parsed = TOML.parse(content) as Record<string, unknown>
    const desktop = parsed.desktop
    if (!desktop || typeof desktop !== 'object' || Array.isArray(desktop)) return null
    return normalizeLocale((desktop as Record<string, unknown>)[localeOverrideKey])
  } catch {
    throw new Error('Codex config.toml 无法解析，未修改语言设置')
  }
}

export function readCodexDesktopLocale(content: string): string | null {
  return readDesktopLocaleFromToml(content)
}

function quoteTomlString(value: string): string {
  return JSON.stringify(value)
}

function tableHeader(line: string): string | null {
  const match = line.match(/^\s*\[([^\[\]]+)\]\s*(?:#.*)?$/)
  if (!match) return /^\s*\[\[/.test(line) ? '__array_table__' : null
  const name = match[1]?.trim()
  if (name === 'desktop' || name === '"desktop"' || name === "'desktop'") return 'desktop'
  return name ?? null
}

function replaceInlineTomlKey(line: string, value: string): string {
  // Only retain comments outside a quoted TOML value. A '#' in the old
  // locale string is not a comment and must not leak into the new value.
  const match = line.match(/^(\s*(?:localeOverride|"localeOverride"|'localeOverride')\s*=\s*)(?:"(?:[^"\\]|\\.)*"|'[^']*')(\s*(?:#.*)?)$/)
  return match ? `${match[1]}${quoteTomlString(value)}${match[2]}` : `localeOverride = ${quoteTomlString(value)}`
}

const unreadableConfigMessage = 'Codex config.toml 无法解析，未修改语言设置'

/** 返回是否真改了：已经是这个语言就不写，免得白留一份备份。 */
function applyCodexDesktopLocale(config: Record<string, unknown>, locale: CodexDesktopLocale): boolean {
  const desktop = config.desktop
  if (desktop !== undefined && (!desktop || typeof desktop !== 'object' || Array.isArray(desktop) || desktop instanceof Date)) {
    throw new Error('Codex config.toml 的 desktop 不是配置表，未修改语言设置')
  }
  if ((desktop as Record<string, unknown> | undefined)?.[localeOverrideKey] === locale) return false
  config.desktop = { ...(desktop as Record<string, unknown> | undefined), [localeOverrideKey]: locale }
  return true
}

/**
 * Updates only the [desktop] localeOverride line. Keeping this as a line
 * operation preserves comments for ordinary and quoted table/key spellings.
 * Unusual inline/dotted tables use a semantic TOML fallback. Every local edit
 * is compared to the intended parsed object before it can be written, so a
 * table-like line inside a multiline string cannot alter unrelated settings.
 */
export function updateCodexDesktopLocaleContent(
  content: string,
  locale: CodexDesktopLocale,
): string {
  let expected: Record<string, unknown>
  try {
    expected = TOML.parse(content.replace(/^\uFEFF/, '')) as Record<string, unknown>
  } catch {
    throw new Error(unreadableConfigMessage)
  }
  applyCodexDesktopLocale(expected, locale)
  return renderTomlEdit(content, expected, editCodexDesktopLocaleLines(content, locale)).content
}

function editCodexDesktopLocaleLines(content: string, locale: CodexDesktopLocale): string {
  const newline = content.includes('\r\n') ? '\r\n' : '\n'
  const hadTrailingNewline = /(?:\r\n|\n)$/.test(content)
  const lines = content.replace(/^\uFEFF/, '').split(/\r?\n/)
  if (hadTrailingNewline) lines.pop()

  let desktopStart = -1
  let desktopEnd = lines.length
  for (let index = 0; index < lines.length; index += 1) {
    const header = tableHeader(lines[index] ?? '')
    if (header === 'desktop' && desktopStart < 0) desktopStart = index
    else if (desktopStart >= 0 && header !== null) {
      desktopEnd = index
      break
    }
  }

  // An explicit system selection is a persisted preference. Deleting the
  // override would make the next automatic setup switch it back to Chinese.
  const nextValue = `localeOverride = ${quoteTomlString(locale)}`
  if (desktopStart < 0) {
    const prefix = lines.length && lines[lines.length - 1]?.trim() ? ['', ''] : ['']
    lines.push(...prefix, '[desktop]', nextValue)
  } else {
    let keyIndex = -1
    for (let index = desktopStart + 1; index < desktopEnd; index += 1) {
      if (/^\s*(?:localeOverride|"localeOverride"|'localeOverride')\s*=/.test(lines[index] ?? '')) {
        keyIndex = index
        break
      }
    }
    if (keyIndex >= 0) {
      lines[keyIndex] = replaceInlineTomlKey(lines[keyIndex] ?? '', locale)
    } else {
      lines.splice(desktopStart + 1, 0, nextValue)
    }
  }

  const result = lines.join(newline)
  return result ? `${result}${newline}` : ''
}

function directoryNames(directory: string): string[] {
  try {
    return fs.readdirSync(directory, { encoding: 'utf8' })
  } catch {
    return []
  }
}

interface AsarMemberRead {
  names: string[]
  /** 同一份文件（大小、修改时间都没变）再读一遍结果也一样；读的时候出了 IO 错、没读满的不算，下次重读。 */
  settled: boolean
  /** 目录头超过 maximumAsarHeaderBytes 没读，记下它声称的大小。 */
  headerBytes?: number
}

/**
 * Read only the bounded JSON index from a real Electron ASAR archive.
 * 读的是压缩包这个文件本身，要用没被 asar 层改过的 fs（foreign-asar.ts）：星芒主进程的 node:fs 说 `*.asar` 是大小 0 的
 * 文件夹，这里在正式包里一直读出空的。旧版 Codex 的中文在 app.asar 里，下面透过 asar 层按文件夹列的那一支照样认得出，
 * 所以以前看不出来；26.1201 的中文在旁边的 webview.asar 里，只有这一支读得到（#2307 的检测在正式包里因此没生效）。
 */
function readAsarMemberNames(archivePath: string, stats: fs.Stats): AsarMemberRead {
  const rawFs = foreignAsarFileSystem()
  const none = (settled: boolean): AsarMemberRead => ({ names: [], settled })
  try {
    if (!stats.isFile() || stats.size < 16) return none(true)
    const file = rawFs.openSync(archivePath, 'r')
    try {
      const prefix = Buffer.alloc(16)
      if (rawFs.readSync(file, prefix, 0, prefix.length, 0) !== prefix.length) return none(false)
      const jsonBytes = prefix.readUInt32LE(12)
      if (jsonBytes > maximumAsarHeaderBytes) return { names: [], settled: true, headerBytes: jsonBytes }
      if (jsonBytes <= 0 || 16 + jsonBytes > stats.size) return none(true)
      const json = Buffer.alloc(jsonBytes)
      if (rawFs.readSync(file, json, 0, jsonBytes, 16) !== jsonBytes) return none(false)
      const names: string[] = []
      const visit = (node: unknown, prefixPath: string) => {
        if (!node || typeof node !== 'object' || Array.isArray(node)) return
        const files = (node as { files?: unknown }).files
        if (!files || typeof files !== 'object' || Array.isArray(files)) return
        for (const [name, child] of Object.entries(files)) {
          const member = prefixPath ? `${prefixPath}/${name}` : name
          if (child && typeof child === 'object' && !Array.isArray(child) && 'files' in child) {
            visit(child, member)
          } else {
            names.push(member)
          }
        }
      }
      // 解析不了、嵌套深到爆栈都是这份文件本身的样子，下次读还一样，算读完了。
      try {
        visit(JSON.parse(json.toString('utf8')), '')
      } catch {
        return none(true)
      }
      return { names, settled: true }
    } finally {
      rawFs.closeSync(file)
    }
  } catch {
    return none(false)
  }
}

// 认中文只看名字里带 zh-cn 的成员（下面三条认法都要它），缓存只留这些：官方 webview.asar 一万四千多个名字不常驻内存。
const chineseMemberPattern = /zh[-_]cn/i
const maximumCachedArchives = 16
const chineseArchiveMembersCache = new Map<string, { size: number; mtimeMs: number; members: readonly string[] }>()

/**
 * 压缩包里名字带 zh-cn 的成员。每次点「打开」、展开语言面板都要认一遍中文资源，26.1201 的 webview.asar 目录头约
 * 3.9 MB，在主进程上同步读、解析（复查 D6，造的 6.4 MB 实测卡 52 毫秒）。按大小加修改时间缓存：Codex 更新会换文件，
 * 两样都对得上就是同一份，只剩一次 stat。超过读取上限的照旧按没有中文算，同一份只报一次日志。
 */
function chineseArchiveMembers(
  archivePath: string,
  onHeaderTooLarge?: (archive: string, headerBytes: number, limit: number) => void,
): readonly string[] {
  let stats: fs.Stats
  try {
    stats = foreignAsarFileSystem().statSync(archivePath)
  } catch {
    return []
  }
  const cached = chineseArchiveMembersCache.get(archivePath)
  if (cached && cached.size === stats.size && cached.mtimeMs === stats.mtimeMs) return cached.members
  const read = readAsarMemberNames(archivePath, stats)
  const members = read.names.filter((name) => chineseMemberPattern.test(name))
  if (read.headerBytes !== undefined) {
    try { onHeaderTooLarge?.(archivePath, read.headerBytes, maximumAsarHeaderBytes) }
    catch { /* 记日志失败不能挡住检测。 */ }
  }
  chineseArchiveMembersCache.delete(archivePath)
  if (read.settled) {
    chineseArchiveMembersCache.set(archivePath, { size: stats.size, mtimeMs: stats.mtimeMs, members })
    while (chineseArchiveMembersCache.size > maximumCachedArchives) {
      const oldest = chineseArchiveMembersCache.keys().next()
      if (oldest.done) break
      chineseArchiveMembersCache.delete(oldest.value)
    }
  }
  return members
}

function detectChineseResources(
  installDirectory: string | null,
  onAsarHeaderTooLarge?: CodexDesktopLocaleProbeInput['onAsarHeaderTooLarge'],
): CodexDesktopChineseResources {
  if (!installDirectory) {
    return {
      available: false,
      frontendChunk: false,
      menuLocale: false,
      pakLocale: false,
      resourceRoot: null,
    }
  }
  // Store metadata identifies the package root, while extracted/direct
  // installations can identify the application directory itself. Probe only
  // known layouts inside that installation and keep each resource set intact.
  const appDirectories = [path.join(installDirectory, 'app'), installDirectory]
  const candidates = appDirectories.flatMap((appDirectory) => ['app.asar', 'app'].map((appName) => ({
    resourceRoot: path.join(appDirectory, 'resources', appName),
    pakPaths: [
      path.join(appDirectory, 'locales', 'zh-CN.pak'),
      path.join(appDirectory, 'resources', appName, 'app', 'locales', 'zh-CN.pak'),
    ],
    pakRequired: true,
  })))
  // Mac 上的 ChatGPT（26.1007 起写着 Powered by Codex & OWL）已经没有 Electron Framework.framework，
  // 下面两个系统中文包的位置都不存在；网页界面和菜单的中文照样在 app.asar 里，界面能显示中文。
  // 以前三样缺一样就算没有中文，Mac 上「检查中文界面」「启用中文界面」因此一直报缺中文资源。
  // 系统中文包只管右键菜单这类自带的小字，Mac 上不再拿它当必需的一样，找得到照旧记下来。
  candidates.push({
    resourceRoot: path.join(installDirectory, 'Contents', 'Resources', 'app.asar'),
    pakPaths: [
      path.join(installDirectory, 'Contents', 'Frameworks', 'Electron Framework.framework', 'Resources', 'zh_CN.lproj', 'locale.pak'),
      path.join(installDirectory, 'Contents', 'Frameworks', 'Electron Framework.framework', 'Versions', 'A', 'Resources', 'zh_CN.lproj', 'locale.pak'),
    ],
    pakRequired: false,
  })
  // 26.1201 起网页界面不在 app.asar 里了，单独放在旁边的 webview.asar（Codex 自己也是先看旁边有没有这个文件，
  // 有就只从它里面读界面），中文词条是 webview/assets/locales/zh-CN.keys.<哈希>.<哈希>.json.codex-gzip（官方包
  // 目录头约 3.9 MB、一万四千多个文件）。旧的认法只看 app.asar，新版上一直报「缺少完整中文资源」，默认中文补丁
  // 也因此不打。同一个文件夹下的几种排法共用一份，只读一次目录头。
  const webviewArchiveMembers = new Map<string, readonly string[]>()
  const webviewMembersBeside = (resourceRoot: string) => {
    const archive = path.join(path.dirname(resourceRoot), 'webview.asar')
    let members = webviewArchiveMembers.get(archive)
    if (!members) {
      members = chineseArchiveMembers(archive, onAsarHeaderTooLarge)
      webviewArchiveMembers.set(archive, members)
    }
    return members
  }
  let best: CodexDesktopChineseResources | null = null
  for (const { resourceRoot, pakPaths, pakRequired } of candidates) {
    const assetsDirectory = path.join(resourceRoot, 'webview', 'assets')
    const archiveMembers = chineseArchiveMembers(resourceRoot, onAsarHeaderTooLarge)
    const frontendChunk = directoryNames(assetsDirectory).some((name) => /^zh[-_]cn(?:[-_.].*)?\.js$/i.test(name))
      || archiveMembers.some((name) => /(^|\/)webview\/assets\/zh[-_]cn(?:[-_.].*)?\.js$/i.test(name))
      || webviewMembersBeside(resourceRoot).some((name) => /^webview\/assets\/(?:locales\/zh[-_]cn[-_.][^/]+|zh[-_]cn(?:[-_.][^/]*)?\.js)$/i.test(name))
    const menuLocale = directoryNames(path.join(resourceRoot, 'native-menu-locales')).some((name) => /^zh[-_]cn(?:[-_.].*)?\.json$/i.test(name))
      || archiveMembers.some((name) => /(^|\/)native-menu-locales\/zh[-_]cn(?:[-_.].*)?\.json$/i.test(name))
    const pakLocale = pakPaths.some((pakPath) => fs.existsSync(pakPath))
    const result = { available: frontendChunk && menuLocale && (pakLocale || !pakRequired), frontendChunk, menuLocale, pakLocale, resourceRoot }
    if (result.available) return result
    const score = (value: CodexDesktopChineseResources) => Number(value.frontendChunk) + Number(value.menuLocale) + Number(value.pakLocale)
    if (!best || score(result) > score(best)) best = result
  }
  return best!
}

function configLocale(
  configPath: string,
): { configuredLocale: string | null; error: string | null } {
  const content = readSafeUtf8FileSync(configPath, 'Codex config.toml', maximumCodexConfigBytes)
  if (content === null) return { configuredLocale: null, error: null }
  try {
    return { configuredLocale: readDesktopLocaleFromToml(content), error: null }
  } catch (error) {
    return {
      configuredLocale: null,
      error: error instanceof Error ? error.message : 'Codex config.toml 无法解析',
    }
  }
}

export function inspectCodexDesktopLocale(
  input: CodexDesktopLocaleProbeInput,
): CodexDesktopLocaleStatus {
  const configPath = path.resolve(input.configPath ?? path.join(input.codexHome, 'config.toml'))
  const base = {
    installed: input.installed,
    version: input.version,
    running: input.running,
    configPath,
  }
  if (input.platform && input.platform !== 'win32' && input.platform !== 'darwin') {
    return {
      ...base,
      configuredLocale: null,
      effectiveLocale: 'system',
      chineseResources: detectChineseResources(null),
      needsRestart: false,
      error: '当前平台暂不支持 Codex Desktop 语言资源检测',
    }
  }
  let safetyError: string | null = null
  try {
    assertNoReparseComponents(input.codexHome, 'Codex Home')
    assertNoReparseComponents(path.dirname(configPath), 'Codex 配置路径')
  } catch (error) {
    safetyError = error instanceof Error ? error.message : 'Codex 配置路径安全检查失败'
  }
  const locale = safetyError ? { configuredLocale: null, error: safetyError } : configLocale(configPath)
  const detected = input.installed ? detectChineseResources(input.installDirectory, input.onAsarHeaderTooLarge) : detectChineseResources(null)
  const resources = input.installed && !detected.available && codexDesktopShipsChineseByVersion(input.version)
    ? { ...detected, available: true, inferredFromVersion: true }
    : detected
  return {
    ...base,
    configuredLocale: locale.configuredLocale,
    effectiveLocale: locale.configuredLocale ?? 'system',
    chineseResources: resources,
    needsRestart: input.running && locale.configuredLocale !== null,
    error: locale.error,
  }
}

export async function writeCodexDesktopLocale(
  input: Pick<CodexDesktopLocaleProbeInput, 'codexHome' | 'configPath'>,
  locale: CodexDesktopLocale,
): Promise<string> {
  const configPath = path.resolve(input.configPath ?? path.join(input.codexHome, 'config.toml'))
  assertNoReparseComponents(input.codexHome, 'Codex Home')
  ensureSafeDataDirectory(input.codexHome, 'Codex Home')
  assertNoReparseComponents(path.dirname(configPath), 'Codex 配置路径')
  mutateCodexConfigToml(configPath, {
    label: 'Codex config.toml',
    unreadable: unreadableConfigMessage,
    createIfMissing: true,
    mutate: (config) => applyCodexDesktopLocale(config, locale),
    editText: (source) => editCodexDesktopLocaleLines(source, locale),
  })
  return configPath
}
