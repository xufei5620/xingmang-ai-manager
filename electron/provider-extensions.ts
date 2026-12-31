import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parse as parseYaml } from 'yaml'
import { mapWithConcurrency } from './async-map'
import { readBoundedUtf8File, readBoundedUtf8FileSync } from './bounded-file'
import { sameLocalPathIdentity } from './path-identity'
import { resolveRelocatedPath } from './relocated-folders'
import { DirectoryEntryLimitError, readDirectoryEntries } from './bounded-directory'
import { readBoundedResponseText } from './bounded-response'
import { isSkillImportStagingName } from './skill-import-snapshot'
import { cliCatalog, providerIds, type ProviderId } from './catalog'
import {
  copySkillImport,
  discardSkillImportLeftovers,
  mcpNameTakenOnWrite,
  moveSkillToTrash,
  readCodexMcpServerEntries,
  readCodexSkillEnablement,
  resolveSkillImportSource,
  sumSkillImportLeftoverSweeps,
  type SkillImportLeftoverSweep,
} from './codex-extensions'
import {
  CODEX_API_CURATED_MARKETPLACE_NAME,
  ensureCodexPluginCatalog,
  inspectCodexPluginCatalog,
  readCodexCatalogPluginInterface,
} from './codex-plugin-catalog'
import {
  cleanCommandOutput,
  commandEnvironment,
  findExecutable,
  runCommand,
  trustedCommandEnvironment,
  type RunCommandOptions,
} from './command-runner'
import type { DesktopBucketOptions } from './desktop-package-bucket'
import type { DownloadAccelerationLease } from './download-acceleration'
import { gitInstallGuidance } from './git-runtime'
import { commandOutputMarker } from './extension-command-failure'
import { commandOutputTail, withCommandOutput } from './extension-command-output'
import {
  commandLineToolsShimNotice,
  inspectCommandLineToolsShim,
  isMacOsCommandLineToolsShim,
  xcodeLicensePendingNotice,
  type CommandLineToolsShimState,
} from './macos-command-line-tools'
import { resolveCliCommand, type ResolvedCliCommand } from './tool-installation'
import { isNewerVersion } from './versions'
import {
  assertTrustedElevatedCliCommand,
  type WindowsCliExecutionMode,
} from './windows-elevation'
import { isRecord } from './input-guards'
import { mcpHttpHeaderEntries } from './mcp-http-headers'
import { mcpCopyConfig } from './mcp-copy'

const DEFAULT_TIMEOUT_MS = 30_000
const MUTATION_TIMEOUT_MS = 120_000
const MAX_OUTPUT_BYTES = 2 * 1024 * 1024
// 官方市场的清单 2026-11-29 是 190KB（317 个插件）；一个市场一份，跟命令输出同一个上限。
const MAX_CLAUDE_MARKETPLACE_MANIFEST_BYTES = MAX_OUTPUT_BYTES
const CLAUDE_MARKETPLACE_READ_CONCURRENCY = 4
const MAX_TEXT_LENGTH = 4_096
const MAX_CONFIG_BYTES = 2 * 1024 * 1024
const MAX_CLAUDE_ROOT_CONFIG_BYTES = 16 * 1024 * 1024
const MAX_SKILL_DEFINITION_BYTES = 2 * 1024 * 1024
const MAX_SKILL_DIRECTORY_ENTRIES = 10_000
const SKILL_SCAN_CONCURRENCY = 16
const MAX_PROVIDER_VERSION_RESPONSE_BYTES = 512 * 1024
const PROVIDER_VERSION_TIMEOUT_MS = 12_000
// 一份快照内相同来源只查一次，限制不同来源同时打开的网络请求和 Git 进程。
const SOURCE_UPDATE_CONCURRENCY = 4
const MAX_GIT_POINTER_BYTES = 4 * 1024
const MAX_GIT_CONFIG_BYTES = 2 * 1024 * 1024
const MAX_GIT_PACKED_REFS_BYTES = 8 * 1024 * 1024
/**
 * Claude Code registers its official marketplace only while its own first
 * interactive start runs. This application always spawns the CLI
 * non-interactively against the same `~/.claude`, so a customer who never
 * opened a terminal has no marketplace at all and every plugin install fails
 * with "not found in marketplace". Registering it takes a git clone, which is
 * why the missing-git path below has to say something a customer can act on.
 */
const CLAUDE_OFFICIAL_MARKETPLACE_NAME = 'claude-plugins-official'
const CLAUDE_OFFICIAL_MARKETPLACE_SOURCE = 'anthropics/claude-plugins-official'
/**
 * Claude Code 2.1.332 起 `plugin list --json` 把它自带的插件跟客户装的列在一起，ID 都是「名字@builtin」（2026-12-01
 * 沙箱实测 2.1.332、2.1.333 各 3 个，随账号和功能开关还会多几个；2.1.331 及更早不列）。它们打包在 CLI 里，不是客户装的，
 * 卸载只回「not found in installed plugins」。「builtin」是 Claude Code 留给自带插件的市场名，加别的市场叫这个名字会被拒。
 */
const CLAUDE_BUILTIN_PLUGIN_SUFFIX = '@builtin'
/**
 * The CLI gives its own cache refresh and its own clone 120 seconds each, in
 * sequence. A shorter budget here would kill it mid-clone and replace its
 * explanation with a generic timeout.
 */
const MARKETPLACE_ADD_TIMEOUT_MS = 240_000
/**
 * `claude mcp list` really starts every stdio server, and the CLI itself waits
 * 30 seconds per server before calling one dead. A budget at our usual 30s
 * would therefore report "未检测" for the whole batch exactly when one entry is
 * broken — the case this check exists for.
 */
const MCP_HEALTH_TIMEOUT_MS = 120_000
const OFFICIAL_NPM_REGISTRY = 'https://registry.npmjs.org/'
const OFFICIAL_PYPI_ORIGIN = 'https://pypi.org'
const OFFICIAL_GITHUB_ORIGIN = 'https://github.com'

export type ProviderExtensionKind = 'mcp' | 'skill' | 'plugin'
export type ProviderExtensionSourceKind =
  | 'npm'
  | 'pypi'
  | 'git'
  | 'native'
  | 'local'
  | 'source-unknown'
export type ProviderExtensionUpdateState =
  | 'up-to-date'
  | 'update-available'
  | 'unsupported'
  | 'source-unknown'
  | 'check-failed'
export type ProviderExtensionAction = 'install' | 'uninstall' | 'enable' | 'disable' | 'update'
export type ProviderExtensionScope = 'user' | 'project' | 'local' | 'workspace'
export type ProviderExtensionItemScope = ProviderExtensionScope | 'builtin' | 'extension'

export interface ProviderExtensionOperations {
  install: boolean
  uninstall: boolean
  enable: boolean
  disable: boolean
  update: boolean
}

export interface ProviderExtensionSource {
  kind: ProviderExtensionSourceKind
  locator: string | null
  reference: string | null
}

export interface ProviderExtensionUpdate {
  state: ProviderExtensionUpdateState
  reason: string
  checkedAt: string | null
}

export interface ProviderExtensionItem {
  provider: ProviderId
  kind: ProviderExtensionKind
  id: string
  name: string
  description: string
  installed: boolean
  enabled: boolean
  scope: ProviderExtensionItemScope | null
  currentVersion: string | null
  latestVersion: string | null
  source: ProviderExtensionSource
  update: ProviderExtensionUpdate
  operations: ProviderExtensionOperations
}

export interface ProviderExtensionCategoryCapability {
  list: boolean
  reason: string | null
  /**
   * 列表照样给、但这几层的配置文件没读出来（只有 Claude Code 的连接会这样：一个文件读坏不拖垮别的文件）。
   * 加连接前查同名时，这几层不能当成没有。缺省 = 都读到了（旧行为）。
   */
  unreadScopes?: ProviderExtensionScope[]
  /**
   * 技能能不能在星芒里从文件夹导入。Claude Code、Grok CLI 才会带（见 ownSkillRoot）；
   * 缺省 = 照旧按工具认（Codex 走它自己的导入）。
   */
  install?: boolean
}

export interface ProviderExtensionMarketplaceState {
  /** 官方市场名，未注册时界面要按它提示「添加官方市场」。 */
  name: string
  registered: boolean
  /** 读取市场清单失败的原因；成功时为 null。 */
  reason: string | null
}

/**
 * 连接能不能用，只有三种回答。`unknown` 是「这次没有检测」，不是「有问题」——
 * 没有检测能力的工具和检测超时都落在这里，界面不许把它画成红色。
 */
export type ProviderMcpHealthState = 'connected' | 'failed' | 'unknown'

export interface ProviderMcpHealthEntry {
  /** 与 ProviderExtensionItem.id 对齐，也就是 CLI 打印出来的连接名。 */
  id: string
  state: ProviderMcpHealthState
  /** 一句中文原因；工具没给出原因时为 null，不替它编一个。 */
  detail: string | null
}

export interface ProviderMcpHealthReport {
  provider: ProviderId
  checkedAt: string
  /** false = 这个工具没有可读的连接状态，整页一律「未检测」。 */
  supported: boolean
  /** 不支持或整批失败时的一句说明；成功时为 null。 */
  reason: string | null
  entries: ProviderMcpHealthEntry[]
}

/**
 * 本机跑不跑得起某一类 MCP。只看「有没有这个可执行文件」，不做版本判断：
 * 用户自己装的 conda / pyenv 也算数（见添加连接时的提示）。
 */
export interface ProviderExtensionRuntimeAvailability {
  python: boolean
  uv: boolean
}

export interface ProviderExtensionsSnapshot {
  provider: ProviderId
  checkedAt: string
  capabilities: Record<ProviderExtensionKind, ProviderExtensionCategoryCapability>
  items: ProviderExtensionItem[]
  warnings: string[]
  /** 仅 Claude Code 有官方市场这一层，其余 Provider 缺省即旧行为。 */
  marketplace?: ProviderExtensionMarketplaceState
  /** 添加 uvx / python 型连接前要用它提示缺环境；缺省即旧行为（不提示）。 */
  runtimes?: ProviderExtensionRuntimeAvailability
}

export type ProviderMcpInstallConfiguration =
  | {
      type: 'stdio'
      command: string
      args?: readonly string[]
      env?: Readonly<Record<string, string>>
    }
  | {
      type: 'http'
      url: string
      /** 提供方要求带上的请求头（多半是密钥），只往下写、列表不回值。缺省 = 不带（旧行为）。 */
      headers?: Readonly<Record<string, string>>
    }

export interface ProviderExtensionMutation {
  provider: ProviderId
  kind: ProviderExtensionKind
  action: ProviderExtensionAction
  id?: string
  source?: string
  scope?: ProviderExtensionScope
  mcp?: ProviderMcpInstallConfiguration
  /**
   * 用户在确认框里点过「信任并安装」。目前只有 Grok 装插件认它（带上 `--trust`）；
   * 缺省 = 不带，Grok 会拒绝安装（旧行为）。
   */
  trust?: boolean
  /**
   * 这一项是在哪个项目里列出来的（getRepositoryRoot）。跟现在的不是同一个就不做：这些操作按名字找，
   * 会改到新项目里同名的那一份。只给主进程自己填，界面交来的那份挑字段，带不进来。缺省 = 不核对（旧行为）。
   */
  expectedRepositoryRoot?: string | null
}

export interface ProviderCliInvocationOptions {
  cwd?: string
  /** 项目写入只能在选定的文件夹里执行，排队时目录消失也不能改到别处。 */
  requireProject?: boolean
  timeoutMs?: number
  maxOutputBytes?: number
  sensitiveValues?: readonly string[]
  /**
   * Extra variables merged on top of the provider environment, for the
   * invocations that actually reach the network. Acceleration only takes over
   * the system proxy, which a CLI subprocess does not read on its own.
   */
  extraEnvironment?: NodeJS.ProcessEnv
}

export type ProviderCliInvoker = (
  provider: ProviderId,
  argv: readonly string[],
  options?: ProviderCliInvocationOptions,
) => Promise<string>

export interface SourceUpdateInspectionInput {
  kind: 'npm' | 'pypi' | 'git'
  locator: string
  currentVersion: string | null
  localPath?: string
}

export interface SourceUpdateInspectionResult {
  currentVersion: string | null
  latestVersion: string | null
  locator?: string
}

export type SourceUpdateInspector = (
  input: SourceUpdateInspectionInput,
) => Promise<SourceUpdateInspectionResult>

export interface ProviderSourceUpdateDependencies {
  fetch?: typeof globalThis.fetch
  findExecutable?: typeof findExecutable
  runCommand?: typeof runCommand
  platform?: NodeJS.Platform
  /** 缺省真去问 xcode-select；与 runCommand 分开注入，免得假 git 输出被当成它的回答。 */
  isCommandLineToolsShimBacked?: (shim: string) => Promise<boolean>
  /** 同上，但能分出「Xcode 许可还没同意」；与上一个同时给时以它为准。 */
  inspectCommandLineToolsShim?: (shim: string) => Promise<CommandLineToolsShimState>
}

export interface ProviderExtensionServiceOptions {
  homeDirectory?: string
  codexHome?: string
  repositoryRoot?: string | null
  env?: NodeJS.ProcessEnv
  codexEnv?: NodeJS.ProcessEnv
  invoke?: ProviderCliInvoker
  resolveCommand?: typeof resolveProviderCommand
  runCommand?: typeof runCommand
  findExecutable?: typeof findExecutable
  /** 出网的扩展操作跟当前加速线路走，缺省不带任何代理变量。 */
  resolveSubprocessProxyEnvironment?: () => Promise<NodeJS.ProcessEnv>
  /** 下载 Codex 插件目录用的网络栈；main.ts 接的是读系统代理与下载加速的那一条。 */
  downloadFetch?: typeof fetch
  /** 去 GitHub 下之前临时借一条加速线路，与装 CLI 同一套；缺省 = 不借。 */
  acquireDownloadAcceleration?: () => Promise<DownloadAccelerationLease>
  /** Codex 插件目录先从星芒存储桶下（国内直连，不借线路）；缺省不试，直接去 GitHub。 */
  codexCatalogBucket?: DesktopBucketOptions
  inspectSource?: SourceUpdateInspector
  sourceUpdateDependencies?: ProviderSourceUpdateDependencies
  now?: () => Date
  windowsExecutionMode?: WindowsCliExecutionMode
  platform?: NodeJS.Platform
  /** 缺省真去问 xcode-select（见 macos-command-line-tools.ts）。 */
  isCommandLineToolsShimBacked?: (shim: string) => Promise<boolean>
  /** 同上，但能分出「Xcode 许可还没同意」；与上一个同时给时以它为准。 */
  inspectCommandLineToolsShim?: (shim: string) => Promise<CommandLineToolsShimState>
  /**
   * 这台电脑装没装 Codex CLI（main.ts 接的是 codex-extensions.ts 的 isCodexCliInstalled）。没装、只装了 Codex 桌面端时，
   * 列 Codex 不跑 `codex` 命令：外接工具照用户那份 config.toml 列，插件不列。缺省 = 按装了算，照旧跑命令。
   */
  codexCliInstalled?: () => Promise<boolean>
  /**
   * 启停 Codex 的外接工具（main.ts 接的是 codex-extensions.ts 的 setMcpServerEnabled）。Codex 没有启停命令，
   * 改的是用户那份 config.toml 里那条的 enabled，只装了桌面端时照样能改。缺省 = Codex 的外接工具不给启停（旧行为）。
   */
  setCodexMcpServerEnabled?: (name: string, enabled: boolean) => Promise<unknown>
  /**
   * 星芒的回收站（main.ts 接的跟 Codex 技能同一个）。给了才让 Claude Code、Grok CLI 的技能在这里
   * 从文件夹导入、移除；缺省 = 只能看（旧行为）。
   */
  skillTrashDirectory?: string
  /**
   * 每条命令行命令先排进安装队列（main.ts 接的是 SystemService.enqueueExtensionCommand，I11）：首页正在装、卸
   * 这个工具时等它做完，命令不从换了一半的目录起，也不在换的时候占着程序文件（C4-41）。读文件、复制技能
   * 文件夹这些不跑命令的不排。缺省 = 不排队，直接跑（旧行为）。
   */
  queueCliCommand?: <T>(provider: ProviderId, run: () => Promise<T>) => Promise<T>
}

interface MutableExtensionItem extends ProviderExtensionItem {
  sourceLocalPath?: string
}

interface RawMcpServer {
  name: string
  command: string | null
  args: string[]
  url: string | null
  enabled: boolean
  /**
   * 从配置文件读出来的知道落在哪一层；CLI 自己列的只有 Grok 会带（`scope: user / project`，
   * 1.0.52、1.0.62 实测），Codex 的靠对照配置文件补上（placeCodexMcpServers），缺省为 null。
   */
  scope?: ProviderExtensionScope | null
  /** CLI 的移除命令删不到它（Codex 项目里、插件带的连接）。缺省 = 能删（旧行为）。 */
  removable?: boolean
}

interface ParsedPackageSource {
  kind: 'npm' | 'pypi' | 'git' | 'source-unknown'
  locator: string | null
  reference: string | null
}

function text(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback
}

function nullableText(value: unknown): string | null {
  const result = text(value).trim()
  return result ? result.slice(0, MAX_TEXT_LENGTH) : null
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === 'string').slice(0, 256)
    : []
}

function parseJson(value: string, label: string): unknown {
  try {
    return JSON.parse(value) as unknown
  } catch {
    throw new Error(`${label}未返回有效 JSON`)
  }
}

function safeIdentifier(value: string | undefined, label: string): string {
  const result = value?.trim() ?? ''
  if (!result || result.length > 512 || result.includes('\0') || result.startsWith('-')) {
    throw new Error(`${label}格式错误`)
  }
  return result
}

function safeSource(value: string | undefined): string {
  const result = value?.trim() ?? ''
  if (!result || result.length > MAX_TEXT_LENGTH || result.includes('\0') || result.startsWith('-')) {
    throw new Error('扩展来源格式错误')
  }
  return result
}

// 私有仓库常被整条贴成 https://user:token@host/repo（#537）。地址照样交给 CLI，
// 用户已有的用法不受影响；但账号和令牌要作为敏感值传给 command-runner，失败时
// 的 argv、CLI 输出、运行日志和反馈报告里才不会原样留下它们。
function sourceCredentials(value: string | undefined): string[] {
  const text = value?.trim()
  if (!text) return []
  let parsed: URL
  try {
    parsed = new URL(text.replace(/^git\+/i, ''))
  } catch {
    return []
  }
  const values = new Set<string>()
  for (const part of [parsed.username, parsed.password]) {
    if (!part) continue
    values.add(part)
    try {
      values.add(decodeURIComponent(part))
    } catch {
      // 百分号编码不完整时 URL 里出现的就是原文，上面已经收下。
    }
  }
  return [...values]
}

function safeUrl(value: string): string {
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    throw new Error('MCP URL 格式错误')
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.hash) {
    throw new Error('MCP URL 必须是不含凭据和片段的 HTTP(S) 地址')
  }
  return parsed.toString()
}

function displayUrl(value: string | null): string | null {
  if (!value) return null
  try {
    const parsed = new URL(value.replace(/^git\+/, ''))
    parsed.username = ''
    parsed.password = ''
    parsed.search = ''
    parsed.hash = ''
    return parsed.toString()
  } catch {
    return null
  }
}

function displayGitLocator(value: string): string {
  return displayUrl(value) ?? value.replace(/^(?:[^@\s]+@)?([^:\s]+):/, 'git@$1:').slice(0, MAX_TEXT_LENGTH)
}

function gitPackageSource(value: string): ParsedPackageSource {
  const separator = value.lastIndexOf('#')
  const reference = separator >= 0 ? value.slice(separator + 1).trim() || null : null
  const locator = separator >= 0 ? value.slice(0, separator) : value
  return { kind: 'git', locator: displayGitLocator(locator), reference }
}

function normalizeScope(
  provider: ProviderId,
  scope: ProviderExtensionScope | undefined,
  kind: ProviderExtensionKind,
): string {
  const requested = scope ?? 'user'
  if (provider === 'gemini') {
    if (kind === 'mcp') return requested === 'user' ? 'user' : 'project'
    return requested === 'user' ? 'user' : 'workspace'
  }
  if (requested === 'workspace') return 'project'
  return requested
}

function errorDetail(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  const summary = message.replace(/\s+/g, ' ').trim().slice(0, 500) || '未知错误'
  const tail = commandOutputTail(error)
  return tail ? `${summary}${commandOutputMarker}${tail}）` : summary
}

class UnsupportedSourceInspectionError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'UnsupportedSourceInspectionError'
  }
}

function defaultUpdate(state: ProviderExtensionUpdateState, reason: string): ProviderExtensionUpdate {
  return { state, reason, checkedAt: null }
}

interface GeminiSkillTarget {
  name: string
  scope: ProviderExtensionScope | undefined
}

function isMutationScope(value: ProviderExtensionItemScope | null): value is ProviderExtensionScope {
  return value === 'user' || value === 'project' || value === 'local' || value === 'workspace'
}

function nativeOperations(provider: ProviderId, kind: ProviderExtensionKind): ProviderExtensionOperations {
  if (kind === 'mcp') {
    // Grok 有 `mcp enable / disable`（1.0.52、1.0.70 实测）；Codex 没有命令，启停在 mutate 里改 config.toml。
    // Claude Code 没有命令，它自己的「停用」只记在 ~/.claude.json 里当前项目那一份（2.1.310），换个文件夹照样启用，
    // 跟列表上「适用于所有项目」那组对不上，这里不给。
    const toggle = provider !== 'claude'
    return {
      install: true,
      uninstall: true,
      enable: toggle,
      disable: toggle,
      update: false,
    }
  }
  if (kind === 'skill') {
    const gemini = provider === 'gemini'
    return { install: gemini, uninstall: gemini, enable: gemini, disable: gemini, update: false }
  }
  if (provider === 'codex') {
    return { install: true, uninstall: true, enable: false, disable: false, update: false }
  }
  return { install: true, uninstall: true, enable: true, disable: true, update: true }
}

function packageParts(specifier: string): { name: string; reference: string | null } | null {
  const value = specifier.trim()
  if (!value || value.startsWith('-')) return null
  if (/^(?:git\+|https?:\/\/|ssh:\/\/|git@)/i.test(value)) return null
  let separator = -1
  if (value.startsWith('@')) {
    const slash = value.indexOf('/')
    if (slash < 2) return null
    separator = value.indexOf('@', slash)
  } else {
    separator = value.lastIndexOf('@')
  }
  const name = separator > 0 ? value.slice(0, separator) : value
  const reference = separator > 0 ? value.slice(separator + 1) || null : null
  if (!/^(?:@[A-Za-z0-9_.-]+\/)?[A-Za-z0-9_.-]+$/.test(name)) return null
  return { name, reference }
}

function firstPositional(argv: readonly string[]): string | null {
  for (let index = 0; index < argv.length; index += 1) {
    const entry = argv[index]
    if (entry === '--') return argv[index + 1] ?? null
    if (entry.startsWith('-')) {
      if (['--package', '-p', '--from'].includes(entry)) index += 1
      continue
    }
    return entry
  }
  return null
}

export function detectMcpPackageSource(command: string | null, args: readonly string[]): ParsedPackageSource {
  if (!command) return { kind: 'source-unknown', locator: null, reference: null }
  const executable = path.basename(command).replace(/\.(?:exe|cmd|ps1)$/i, '').toLowerCase()
  // The suffix group used to be optional, which collapsed the whole pattern
  // into "starts with a URL scheme". A plain endpoint such as
  // `npx -y mcp-remote https://example.com/mcp` was therefore read as a git
  // repository, and enrichUpdates then reported latestVersion: null because no
  // local checkout exists — silently skipping the npm version check.
  //
  // git+, git@ and ssh:// name the transport outright, so they stay
  // unconditional. A bare http(s) URL is indistinguishable from a service
  // endpoint unless it carries a .git suffix or an explicit #ref.
  const gitValue = args.find((entry) => (
    /^(?:git\+|git@|ssh:\/\/)/i.test(entry)
    || /^https?:\/\/.*(?:\.git|#[A-Za-z0-9._/-]+)$/i.test(entry)
  ))
  if (gitValue) return gitPackageSource(gitValue)

  if (executable === 'npx' || executable === 'npm') {
    const candidate = executable === 'npm' && args[0] === 'exec'
      ? firstPositional(args.slice(1))
      : firstPositional(args)
    if (candidate && /^(?:git\+|https?:\/\/|ssh:\/\/|git@)/i.test(candidate)) {
      return gitPackageSource(candidate)
    }
    const parsed = candidate ? packageParts(candidate) : null
    return parsed
      ? { kind: 'npm', locator: parsed.name, reference: parsed.reference }
      : { kind: 'source-unknown', locator: null, reference: null }
  }

  if (executable === 'uvx' || executable === 'pipx' || executable === 'uv') {
    const offset = executable === 'pipx' && args[0] === 'run'
      ? 1
      : executable === 'uv' && args[0] === 'tool' && args[1] === 'run'
        ? 2
        : 0
    const packageArgs = args.slice(offset)
    const fromIndex = packageArgs.indexOf('--from')
    const candidate = fromIndex >= 0 ? packageArgs[fromIndex + 1] ?? null : firstPositional(packageArgs)
    const parsed = candidate ? packageParts(candidate) : null
    return parsed
      ? { kind: 'pypi', locator: parsed.name, reference: parsed.reference }
      : { kind: 'source-unknown', locator: null, reference: null }
  }

  return { kind: 'source-unknown', locator: null, reference: null }
}

function rawMcpFromJson(value: unknown): RawMcpServer {
  if (!isRecord(value)) throw new Error('MCP 列表包含无效条目')
  const transport = isRecord(value.transport) ? value.transport : value
  const name = safeIdentifier(text(value.name), 'MCP 名称')
  const command = nullableText(transport.command)
  const url = displayUrl(nullableText(transport.url))
  const scope = nullableText(value.scope)?.toLowerCase() ?? null
  return {
    name,
    command,
    args: stringArray(transport.args),
    url,
    enabled: value.enabled !== false && transport.enabled !== false,
    ...(scope === 'user' || scope === 'project' ? { scope } : {}),
  }
}

function parseMcpJson(output: string): RawMcpServer[] {
  const parsed = parseJson(output, 'MCP 列表')
  const values = Array.isArray(parsed)
    ? parsed
    : isRecord(parsed) && Array.isArray(parsed.servers)
      ? parsed.servers
      : isRecord(parsed) && isRecord(parsed.mcpServers)
        ? Object.entries(parsed.mcpServers).map(([name, value]) => ({ name, ...(isRecord(value) ? value : {}) }))
        : []
  return values.map(rawMcpFromJson)
}

async function readJsonFile(filePath: string, maximumBytes = MAX_CONFIG_BYTES): Promise<Record<string, unknown> | null> {
  let info: fs.Stats
  try {
    info = await fs.promises.lstat(filePath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
  if (!info.isFile() || info.isSymbolicLink() || info.nlink > 1) {
    throw new Error(`配置文件不是单链接普通文件：${filePath}`)
  }
  const parsed = JSON.parse(await readBoundedUtf8File(
    filePath,
    maximumBytes,
    '扩展配置文件',
  )) as unknown
  if (!isRecord(parsed)) throw new Error(`配置文件根节点必须是对象：${filePath}`)
  return parsed
}

function configMcpEntries(
  config: Record<string, unknown> | null,
  scope: ProviderExtensionScope,
): RawMcpServer[] {
  const servers = config?.mcpServers
  if (!isRecord(servers)) return []
  return Object.entries(servers).map(([name, value]) => ({
    ...rawMcpFromJson({
      name,
      ...(isRecord(value) ? value : {}),
    }),
    scope,
  }))
}

function isExistingDirectory(target: string): boolean {
  try {
    return fs.statSync(target).isDirectory()
  } catch {
    return false
  }
}

class MissingProjectDirectoryError extends Error {
  constructor() {
    super('原工作文件夹已不存在，请重新选择文件夹。')
  }
}

function resolveExtensionCwd(directory: string | null | undefined, requireProject = false): string | undefined {
  if (directory && isExistingDirectory(directory)) return directory
  if (!requireProject) return undefined
  if (!directory) throw new Error('该项属于某个项目，请先选择该项目的文件夹后再操作。')
  throw new MissingProjectDirectoryError()
}

function equivalentProjectPath(left: string, right: string): boolean {
  const pathApi = process.platform === 'win32' ? path.win32 : path.posix
  const normalize = (value: string) => {
    const normalized = pathApi.normalize(pathApi.resolve(value)).replace(/[\\/]+$/, '')
    return process.platform === 'win32' ? normalized.toLowerCase() : normalized
  }
  return normalize(left) === normalize(right)
}

function sameRepositoryRoot(left: string | null, right: string | null): boolean {
  return left === null || right === null ? left === right : equivalentProjectPath(left, right)
}

interface ConfiguredMcpServers {
  servers: RawMcpServer[]
  warnings: string[]
  /** 读不出来的那几个文件各管哪一层，见 ProviderExtensionCategoryCapability.unreadScopes。 */
  unreadScopes: ProviderExtensionScope[]
}

async function readConfiguredMcpServers(
  provider: 'claude' | 'gemini',
  homeDirectory: string,
  repositoryRoot: string | null,
): Promise<ConfiguredMcpServers> {
  const claudeRootConfig = path.join(homeDirectory, '.claude.json')
  // 每个文件对应 CLI 里的一层 scope。移除时必须带着它，否则 `mcp remove`
  // 会去默认那一层找，项目里的连接删不掉，同名的全局连接反倒被删了（#488）。
  // Claude Code 只认 ~/.claude.json 和项目的 .mcp.json，两份 settings.json 里写的 mcpServers
  // 它不读（官方设置项里没有这个键；2.1.302 实测 mcp list、mcp get 都不列，mcp remove 哪一层都说找不到）。
  // 以前把它们也列出来，「移除」点了删不掉；同名时还盖住真正生效的那条（#1093 第 11 条）。
  const files: Array<{ path: string; scope: ProviderExtensionScope } | null> = provider === 'claude'
    ? [
        { path: claudeRootConfig, scope: 'user' },
        repositoryRoot ? { path: path.join(repositoryRoot, '.mcp.json'), scope: 'project' } : null,
      ]
    : [
        { path: path.join(homeDirectory, '.gemini', 'settings.json'), scope: 'user' },
        repositoryRoot ? { path: path.join(repositoryRoot, '.gemini', 'settings.json'), scope: 'project' } : null,
      ]
  // ~/.claude.json 会随会话历史增长，2MB 上限会误伤正常用户，单独放宽。
  const limitFor = (filePath: string) => filePath === claudeRootConfig
    ? MAX_CLAUDE_ROOT_CONFIG_BYTES
    : MAX_CONFIG_BYTES
  const result = new Map<string, RawMcpServer>()
  const warnings: string[] = []
  const failedFiles = new Set<string>()
  const unreadScopes = new Set<ProviderExtensionScope>()
  const recordFailure = (filePath: string, error: unknown, scopes: readonly ProviderExtensionScope[]) => {
    failedFiles.add(filePath)
    for (const scope of scopes) unreadScopes.add(scope)
    warnings.push(`MCP 配置读取失败（${filePath}）：${errorDetail(error)}`)
  }
  // 同名连接在不同层各列一条，同一层里后读的覆盖先读的。
  const record = (server: RawMcpServer) => result.set(`${server.scope ?? ''}\0${server.name}`, server)
  for (const file of files) {
    if (!file) continue
    // 单个文件损坏或超限只降级为警告，避免拖垮其余配置来源。
    try {
      for (const server of configMcpEntries(await readJsonFile(file.path, limitFor(file.path)), file.scope)) record(server)
    } catch (error) {
      // ~/.claude.json 同时管全局和本机这个项目（local）两层。
      recordFailure(file.path, error, file.path === claudeRootConfig ? ['user', 'local'] : [file.scope])
    }
  }
  if (provider === 'claude' && repositoryRoot && !failedFiles.has(claudeRootConfig)) {
    try {
      const root = await readJsonFile(claudeRootConfig, MAX_CLAUDE_ROOT_CONFIG_BYTES)
      const projects = isRecord(root?.projects) ? root.projects : null
      const projectValue = projects
        ? Object.entries(projects).find(([projectPath]) => equivalentProjectPath(projectPath, repositoryRoot))?.[1]
        : null
      const project = isRecord(projectValue) ? projectValue : null
      for (const server of configMcpEntries(project, 'local')) record(server)
    } catch (error) {
      recordFailure(claudeRootConfig, error, ['local'])
    }
  }
  return { servers: [...result.values()], warnings, unreadScopes: [...unreadScopes] }
}

/** toggleable = false：这个工具这回不给启停（Codex 没接上改 config.toml 的那一手时）。 */
function mcpOperations(provider: ProviderId, server: RawMcpServer, toggleable: boolean): ProviderExtensionOperations {
  const operations = nativeOperations(provider, 'mcp')
  // 删不到的（Codex 项目里、插件带的）也改不到：启停和移除改的是同一份用户 config.toml。
  if (server.removable === false) return { ...operations, uninstall: false, enable: false, disable: false }
  return toggleable ? operations : { ...operations, enable: false, disable: false }
}

function mcpItem(provider: ProviderId, server: RawMcpServer, toggleable = true): MutableExtensionItem {
  const detected = detectMcpPackageSource(server.command, server.args)
  const sourceUnknown = detected.kind === 'source-unknown'
  return {
    provider,
    kind: 'mcp',
    id: server.name,
    name: server.name,
    description: server.url ?? (server.command
      ? `${path.basename(server.command)}（${server.args.length} 个参数）`
      : ''),
    installed: true,
    enabled: server.enabled,
    scope: server.scope ?? null,
    currentVersion: detected.reference,
    latestVersion: null,
    source: detected,
    update: sourceUnknown
      ? defaultUpdate('source-unknown', '无法从 MCP 启动命令识别 npm、PyPI 或 Git 来源')
      : defaultUpdate('unsupported', '尚未查询远端版本'),
    operations: mcpOperations(provider, server, toggleable),
  }
}

/**
 * Codex 读项目配置的那几层：工作目录一路往上到 Git 根，每层的 .codex/config.toml；往上找不到 .git
 * 就只看工作目录本身。CODEX_HOME 那份是用户层，不算在里面。哪一层受信任 Codex 才读哪一层（自己有
 * trust_level 的看自己，没有的看 Git 根，0.162.1 实测），这里不照抄这套规则，交给 placeCodexMcpServers
 * 拿列表对照。
 */
function codexProjectConfigPaths(repositoryRoot: string, codexHome: string): string[] {
  const start = path.resolve(repositoryRoot)
  const directories: string[] = []
  let current = start
  while (!fs.existsSync(path.join(current, '.git'))) {
    directories.push(current)
    const parent = path.dirname(current)
    if (parent === current) return codexConfigPathsOutsideHome([start], codexHome)
    current = parent
  }
  directories.push(current)
  return codexConfigPathsOutsideHome(directories, codexHome)
}

function codexConfigPathsOutsideHome(directories: readonly string[], codexHome: string): string[] {
  return directories
    .map((directory) => path.join(directory, '.codex'))
    .filter((directory) => !equivalentProjectPath(directory, codexHome))
    .map((directory) => path.join(directory, 'config.toml'))
}

// 读不了的那份（解析不了、不是单链接普通文件）当作不知道：分层只管显示在哪组、给不给「移除」，
// 不该让整张连接列表报错。
function readCodexMcpEntriesOrNull(configPath: string): Map<string, unknown> | null {
  try {
    return readCodexMcpServerEntries(configPath)
  } catch {
    return null
  }
}

function sameCodexMcpEntry(server: RawMcpServer, entry: unknown): boolean {
  if (!isRecord(entry)) return false
  const args = stringArray(entry.args)
  return server.command === nullableText(entry.command)
    && server.url === displayUrl(nullableText(entry.url))
    && server.args.length === args.length
    && server.args.every((argument, index) => argument === args[index])
}

/**
 * Codex 0.162.1 的 `mcp list --json` 把用户 config.toml、受信任的项目层和插件带的连接合在一起列，不带层，
 * 同名时项目那份盖过用户那份；`codex mcp remove` 只改用户那份，别的名字只回一句「No MCP server named …
 * found.」照样退出 0（#1092）。所以对照文件分层：用户那份里没有、项目文件里有的归项目。两边都有同名的，只有
 * 列出来的跟用户那份一样、跟项目里的都不一样，才断定是用户那份（项目层没受信任）；跟两边都一样就分不清——只比
 * 命令、参数、地址，环境变量、请求头、开关这些可能正是两份不同的地方——按项目算、不给移除，免得删掉看不见的那份。
 * 不在用户那份里的都不给移除，免得点了「移除」什么都没删还报成功。用户那份读不了时照旧给移除，交给 CLI 自己报。
 */
function placeCodexMcpServers(
  servers: readonly RawMcpServer[],
  codexHome: string,
  repositoryRoot: string | null,
): RawMcpServer[] {
  const userEntries = readCodexMcpEntriesOrNull(path.join(codexHome, 'config.toml'))
  const projectEntries = new Map<string, unknown[]>()
  for (const configPath of repositoryRoot ? codexProjectConfigPaths(repositoryRoot, codexHome) : []) {
    for (const [name, entry] of readCodexMcpEntriesOrNull(configPath) ?? new Map<string, unknown>()) {
      projectEntries.set(name, [...(projectEntries.get(name) ?? []), entry])
    }
  }
  return servers.map((server) => {
    const userEntry = userEntries?.get(server.name)
    const inProject = projectEntries.get(server.name)
    const project = inProject !== undefined && !(
      userEntry !== undefined
      && sameCodexMcpEntry(server, userEntry)
      && !inProject.some((entry) => sameCodexMcpEntry(server, entry))
    )
    const removable = !project && (!userEntries || userEntries.has(server.name))
    return { ...server, scope: project ? 'project' : 'user', ...(removable ? {} : { removable: false }) }
  })
}

function yamlFrontmatter(content: string): Record<string, unknown> {
  if (!content.startsWith('---')) return {}
  const end = content.indexOf('\n---', 3)
  if (end < 0) return {}
  try {
    const parsed = parseYaml(content.slice(3, end)) as unknown
    return isRecord(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

interface SkillRoot {
  path: string
  scope: ProviderExtensionScope
  /** 别的目录里已经有同名技能时，这个目录里的那份不再列出。 */
  yieldsByName?: boolean
}

function skillRoots(
  provider: ProviderId,
  home: string,
  codexHome: string,
  repository: string | null,
): SkillRoot[] {
  const roots: SkillRoot[] = []
  if (provider === 'codex') {
    roots.push(
      { path: path.join(home, '.agents', 'skills'), scope: 'user' },
      { path: path.join(codexHome, 'skills'), scope: 'user' },
    )
  }
  if (provider === 'claude') roots.push({ path: path.join(home, '.claude', 'skills'), scope: 'user' })
  if (provider === 'gemini') {
    roots.push(
      { path: path.join(home, '.gemini', 'skills'), scope: 'user' },
      { path: path.join(home, '.agents', 'skills'), scope: 'user' },
    )
  }
  if (provider === 'grok') {
    // Grok 1.0.52 起也读 ~/.agents/skills（10-22 用真程序核过），同一个名字它只认一份。
    // 两边都有时认哪份没核过，这里按 ~/.grok 自己那份优先列（推断）。
    roots.push(
      { path: path.join(home, '.grok', 'skills'), scope: 'user' },
      { path: path.join(home, '.agents', 'skills'), scope: 'user', yieldsByName: true },
    )
  }
  if (repository) {
    if (provider === 'codex') {
      roots.push(
        { path: path.join(repository, '.agents', 'skills'), scope: 'project' },
        { path: path.join(repository, '.codex', 'skills'), scope: 'project' },
      )
    } else if (provider === 'gemini') {
      roots.push(
        { path: path.join(repository, '.gemini', 'skills'), scope: 'workspace' },
        { path: path.join(repository, '.agents', 'skills'), scope: 'workspace' },
      )
    } else {
      roots.push({ path: path.join(repository, `.${provider}`, 'skills'), scope: 'project' })
    }
  }
  const result = new Map<string, SkillRoot>()
  for (const root of roots) {
    const resolved = path.resolve(root.path)
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved
    if (!result.has(key)) result.set(key, { ...root, path: resolved })
  }
  return [...result.values()]
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await fs.promises.access(target)
    return true
  } catch {
    return false
  }
}

async function findGitRoot(start: string, boundary: string): Promise<string | null> {
  let current = path.resolve(start)
  const limit = path.resolve(boundary)
  while (current === limit || current.startsWith(`${limit}${path.sep}`)) {
    if (await pathExists(path.join(current, '.git'))) return current
    if (current === limit) break
    current = path.dirname(current)
  }
  return null
}

// The Skills page lists every provider at once, so this walk must stay off the
// main thread's synchronous path: skill directories are inspected with async
// fs calls a few at a time, then folded back in directory order so later roots
// still win on duplicate ids exactly as before.
async function scanSkills(
  provider: ProviderId,
  home: string,
  codexHome: string,
  repository: string | null,
  isEnabled: (definitionPath: string) => boolean = () => true,
): Promise<MutableExtensionItem[]> {
  const result = new Map<string, MutableExtensionItem>()
  const yielding = new Set<MutableExtensionItem>()
  for (const root of skillRoots(provider, home, codexHome, repository)) {
    let rootInfo: fs.Stats
    let realRoot: string
    try {
      rootInfo = await fs.promises.lstat(root.path)
      if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) continue
      realRoot = await fs.promises.realpath(root.path)
    } catch {
      continue
    }
    let directories: fs.Dirent[]
    try {
      directories = await readDirectoryEntries(root.path, MAX_SKILL_DIRECTORY_ENTRIES, `${provider} Skill 目录`)
    } catch (error) {
      if (error instanceof DirectoryEntryLimitError) throw error
      continue
    }
    // 导入用的临时文件夹（skill-import-snapshot.ts）里那份 SKILL.md 不是装好的技能。
    const skillDirectories = directories.filter((directory) => !isSkillImportStagingName(directory.name))
    const items = await mapWithConcurrency(skillDirectories, SKILL_SCAN_CONCURRENCY, (directory) => (
      scanSkillDirectory(provider, root, realRoot, directory.name, isEnabled)
    ))
    for (const item of items) {
      if (!item) continue
      const key = process.platform === 'win32' ? item.id.toLowerCase() : item.id
      result.set(key, item)
      if (root.yieldsByName) yielding.add(item)
    }
  }
  const items = [...result.values()]
  const ownNames = new Set(items.filter((item) => !yielding.has(item)).map((item) => item.name))
  return items.filter((item) => !yielding.has(item) || !ownNames.has(item.name))
}

async function scanSkillDirectory(
  provider: ProviderId,
  root: SkillRoot,
  realRoot: string,
  directoryName: string,
  isEnabled: (definitionPath: string) => boolean,
): Promise<MutableExtensionItem | null> {
  const skillDirectory = path.join(root.path, directoryName)
  const definitionPath = path.join(skillDirectory, 'SKILL.md')
  let frontmatter: Record<string, unknown> = {}
  try {
    const skillDirectoryInfo = await fs.promises.lstat(skillDirectory)
    const definitionInfo = await fs.promises.lstat(definitionPath)
    const realDefinition = await fs.promises.realpath(definitionPath)
    if (!skillDirectoryInfo.isDirectory() || skillDirectoryInfo.isSymbolicLink()) return null
    if (!definitionInfo.isFile() || definitionInfo.isSymbolicLink() || definitionInfo.nlink > 1) return null
    if (!pathInside(realDefinition, realRoot)) return null
    frontmatter = yamlFrontmatter(await readBoundedUtf8File(
      realDefinition,
      MAX_SKILL_DEFINITION_BYTES,
      `${provider} SKILL.md`,
    ))
  } catch {
    return null
  }
  const name = nullableText(frontmatter.name) ?? directoryName
  const gitRoot = await findGitRoot(skillDirectory, root.path)
  const source: ProviderExtensionSource = gitRoot
    ? { kind: 'git', locator: gitRoot, reference: null }
    : { kind: 'local', locator: skillDirectory, reference: null }
  const id = path.resolve(definitionPath)
  return {
    provider,
    kind: 'skill',
    id,
    name,
    description: nullableText(frontmatter.description) ?? '',
    installed: true,
    enabled: isEnabled(id),
    scope: root.scope,
    currentVersion: null,
    latestVersion: null,
    source,
    sourceLocalPath: gitRoot ?? undefined,
    update: gitRoot
      ? defaultUpdate('unsupported', '尚未查询 Git 远端提交')
      : defaultUpdate('unsupported', '本地 Skill 没有可验证的 Git 来源'),
    operations: nativeOperations(provider, 'skill'),
  }
}

function pathInside(candidate: string, root: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(candidate))
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
}

export type OwnSkillProvider = 'claude' | 'grok'

export function isOwnSkillProvider(provider: ProviderId): provider is OwnSkillProvider {
  return provider === 'claude' || provider === 'grok'
}

/**
 * Claude Code、Grok CLI 自己的技能文件夹，跟 skillRoots 里它们那几层一致。导入、移除只动这里：
 * Grok 也读的 ~/.agents/skills 是跟 Codex 共用的，在 Grok 页删了 Codex 也就没了，要去 Codex 页移除。
 */
export function ownSkillRoot(
  provider: OwnSkillProvider,
  home: string,
  repository: string | null,
  scope: 'user' | 'project',
): string | null {
  if (scope === 'user') return path.resolve(home, `.${provider}`, 'skills')
  return repository ? path.resolve(repository, `.${provider}`, 'skills') : null
}

/** 这份 SKILL.md 是不是直接放在它自己的技能文件夹下面一层（<root>/<名字>/SKILL.md）。 */
export function inOwnSkillRoot(
  provider: OwnSkillProvider,
  definitionPath: string,
  home: string,
  repository: string | null,
): boolean {
  const parent = pathKey(path.dirname(path.dirname(path.resolve(definitionPath))))
  return (['user', 'project'] as const).some((scope) => {
    const root = ownSkillRoot(provider, home, repository, scope)
    return root !== null && pathKey(root) === parent
  })
}

function pathKey(value: string): string {
  return process.platform === 'win32' ? value.toLowerCase() : value
}

function geminiSkillScope(
  location: string,
  builtin: boolean,
  home: string,
  repository: string | null,
): ProviderExtensionItemScope | null {
  if (builtin) return 'builtin'
  const skillDirectory = path.dirname(location)
  for (const root of skillRoots('gemini', home, path.join(home, '.codex'), repository)) {
    if (pathInside(skillDirectory, root.path)) return root.scope
  }
  const extensionRoot = path.join(home, '.gemini', 'extensions')
  if (pathInside(skillDirectory, extensionRoot)) return 'extension'
  return null
}

function geminiSkillOperations(scope: ProviderExtensionItemScope | null): ProviderExtensionOperations {
  return {
    install: true,
    uninstall: scope === 'user' || scope === 'workspace',
    enable: scope !== null,
    disable: scope !== null,
    update: false,
  }
}

/** Parses Gemini CLI's native text listing, which is its only authoritative Skill status output in 0.52. */
export function parseGeminiSkillList(
  output: string,
  home: string,
  repository: string | null,
): ProviderExtensionItem[] {
  const lines = output.replace(/\r\n?/g, '\n').split('\n')
  const items: ProviderExtensionItem[] = []
  for (let index = 0; index < lines.length; index += 1) {
    const header = lines[index].match(/^(.+?)\s+\[(Enabled|Disabled)\](?:\s+\[Built-in\])?\s*$/)
    if (!header) continue
    const builtin = /\[Built-in\]\s*$/.test(lines[index])
    let description = ''
    let location = ''
    for (index += 1; index < lines.length; index += 1) {
      const line = lines[index]
      if (/^(.+?)\s+\[(Enabled|Disabled)\](?:\s+\[Built-in\])?\s*$/.test(line)) {
        index -= 1
        break
      }
      const descriptionMatch = line.match(/^\s*Description:\s*(.*)$/)
      if (descriptionMatch) description = descriptionMatch[1].trim().slice(0, MAX_TEXT_LENGTH)
      const locationMatch = line.match(/^\s*Location:\s*(.+?)\s*$/)
      if (locationMatch) location = locationMatch[1].trim()
    }
    if (!location || location.includes('\0')) continue
    const resolvedLocation = path.resolve(location)
    const scope = geminiSkillScope(resolvedLocation, builtin, home, repository)
    items.push({
      provider: 'gemini',
      kind: 'skill',
      id: resolvedLocation,
      name: header[1].trim().slice(0, MAX_TEXT_LENGTH),
      description,
      installed: true,
      enabled: header[2] === 'Enabled',
      scope,
      currentVersion: null,
      latestVersion: null,
      source: {
        kind: builtin ? 'native' : 'local',
        locator: resolvedLocation,
        reference: null,
      },
      update: defaultUpdate('unsupported', builtin
        ? 'Gemini 内置 Skill 不支持独立更新'
        : 'Gemini CLI 未提供 Skill 版本信息'),
      operations: geminiSkillOperations(scope),
    })
  }
  return items.sort((left, right) => left.name.localeCompare(right.name))
}

function versionUpdate(
  currentVersion: string | null,
  latestVersion: string | null,
  checkedAt: string,
  sourceKind: ProviderExtensionSourceKind,
): ProviderExtensionUpdate {
  if (!currentVersion || !latestVersion) {
    return {
      state: sourceKind === 'source-unknown' ? 'source-unknown' : 'unsupported',
      reason: '缺少可比较的当前版本或远端版本',
      checkedAt,
    }
  }
  if (currentVersion === latestVersion) return { state: 'up-to-date', reason: '当前版本与远端版本一致', checkedAt }
  if (sourceKind === 'git') return { state: 'update-available', reason: '远端 Git 提交与本地提交不同', checkedAt }
  if (isNewerVersion(currentVersion, latestVersion)) {
    return { state: 'update-available', reason: '检测到更高的远端版本', checkedAt }
  }
  return { state: 'unsupported', reason: '版本格式不可比较或远端版本不高于当前版本', checkedAt }
}

function pluginKey(provider: ProviderId, value: Record<string, unknown>): string {
  if (provider === 'gemini') {
    return nullableText(value.name) ?? nullableText(value.id) ?? 'unknown'
  }
  const explicit = nullableText(value.pluginId) ?? nullableText(value.id)
  if (explicit) return explicit
  const name = nullableText(value.name) ?? 'unknown'
  const marketplace = nullableText(value.marketplace) ?? nullableText(value.marketplaceName)
  return marketplace ? `${name}@${marketplace}` : name
}

export function isClaudeBuiltinPluginId(provider: ProviderId, id: string | null | undefined): boolean {
  return provider === 'claude' && typeof id === 'string' && id.endsWith(CLAUDE_BUILTIN_PLUGIN_SUFFIX)
}

function pluginItem(
  provider: ProviderId,
  installedValue: Record<string, unknown> | null,
  availableValue: Record<string, unknown> | null,
  checkedAt: string,
  defaultScope: ProviderExtensionScope | null,
): MutableExtensionItem {
  const value = installedValue ?? availableValue ?? {}
  const id = safeIdentifier(pluginKey(provider, value), 'Plugin ID')
  const currentVersionValue = installedValue ? nullableText(installedValue.version) : null
  const latestVersionValue = availableValue ? nullableText(availableValue.version) : null
  const currentVersion = currentVersionValue?.toLowerCase() === 'unknown' ? null : currentVersionValue
  const latestVersion = latestVersionValue?.toLowerCase() === 'unknown' ? null : latestVersionValue
  const installed = Boolean(installedValue)
  const enabled = installedValue?.isActive !== false
    && installedValue?.enabled !== false
    && installedValue?.status !== 'disabled'
  const metadata = availableValue ?? installedValue ?? {}
  const sourceValue = isRecord(metadata.source) ? metadata.source : null
  const installMetadata = isRecord(metadata.installMetadata) ? metadata.installMetadata : null
  const installSource = isRecord(installMetadata?.source) ? installMetadata.source : null
  const locator = nullableText(sourceValue?.url)
    ?? nullableText(sourceValue?.path)
    ?? nullableText(installSource?.url)
    ?? nullableText(installSource?.path)
    ?? nullableText(installMetadata?.source)
    ?? nullableText(metadata.path)
    ?? nullableText(metadata.sourcePath)
    ?? nullableText(metadata.marketplace)
    ?? nullableText(metadata.marketplaceName)
    ?? (id.includes('@') ? id.slice(id.lastIndexOf('@') + 1) : null)
  const sourceKind: ProviderExtensionSourceKind = locator && /^(?:git\+|https?:\/\/|ssh:\/\/|git@)/i.test(locator)
    ? 'git'
    : provider === 'gemini' && locator && (path.isAbsolute(locator) || /^\.{1,2}[\\/]/.test(locator))
      ? 'local'
      : 'native'
  const installedScope = nullableText(installedValue?.scope)
  const scope: ProviderExtensionScope | null = installedScope
    && ['user', 'project', 'local', 'workspace'].includes(installedScope.toLowerCase())
    ? installedScope.toLowerCase() as ProviderExtensionScope
    : defaultScope
  return {
    provider,
    kind: 'plugin',
    id,
    name: nullableText(metadata.name) ?? id.split('@')[0],
    description: nullableText(metadata.description) ?? '',
    installed,
    enabled: installed && enabled,
    scope,
    currentVersion,
    latestVersion,
    source: { kind: sourceKind, locator, reference: null },
    update: installed
      ? versionUpdate(currentVersion, latestVersion, checkedAt, sourceKind)
      : defaultUpdate('unsupported', '扩展尚未安装'),
    operations: nativeOperations(provider, 'plugin'),
  }
}

/**
 * Claude Code 会把别的项目里装的插件也列出来（带 projectPath）。它们对当前项目不起作用，
 * 在这里也操作不了——`--scope project` 只认命令运行时所在的项目。`repositoryRoot`
 * 缺省（undefined）表示不按项目过滤。
 */
function pluginEntryAppliesHere(entry: Record<string, unknown>, repositoryRoot: string | null | undefined): boolean {
  if (repositoryRoot === undefined) return true
  const scope = text(entry.scope).toLowerCase()
  if (scope !== 'project' && scope !== 'local') return true
  const projectPath = nullableText(entry.projectPath)
  if (!projectPath) return true
  return Boolean(repositoryRoot) && equivalentProjectPath(projectPath, repositoryRoot!)
}

export function parseProviderPluginList(
  provider: ProviderId,
  output: string,
  checkedAt = new Date().toISOString(),
  defaultScope: ProviderExtensionScope | null = null,
  repositoryRoot?: string | null,
): ProviderExtensionItem[] {
  return pluginItemsFromList(provider, parseJson(output, `${cliCatalog[provider].name} 扩展列表`), checkedAt, defaultScope, repositoryRoot)
}

function pluginItemsFromList(
  provider: ProviderId,
  parsed: unknown,
  checkedAt: string,
  defaultScope: ProviderExtensionScope | null,
  repositoryRoot: string | null | undefined,
): MutableExtensionItem[] {
  // 同一个插件可以在 user 与 project 各装一份，CLI 会各列一条。按 ID 合并会丢掉
  // 其中一条，之后的停用/移除就可能落到另一层去（#488），所以按 ID + scope 分开。
  const installed = new Map<string, Map<string, Record<string, unknown>>>()
  const available = new Map<string, Record<string, unknown>>()
  const addInstalled = (entry: Record<string, unknown>) => {
    if (!pluginEntryAppliesHere(entry, repositoryRoot)) return
    const key = pluginKey(provider, entry)
    // Claude Code 自带的插件不是客户装的：不列，也就不会给它「移除」「停用」（见 CLAUDE_BUILTIN_PLUGIN_SUFFIX）。
    if (isClaudeBuiltinPluginId(provider, key)) return
    const scopes = installed.get(key) ?? new Map<string, Record<string, unknown>>()
    scopes.set(text(entry.scope).toLowerCase(), entry)
    installed.set(key, scopes)
  }
  const addAvailable = (entry: Record<string, unknown>) => {
    const key = pluginKey(provider, entry)
    if (!isClaudeBuiltinPluginId(provider, key)) available.set(key, entry)
  }
  if (isRecord(parsed)) {
    for (const entry of Array.isArray(parsed.installed) ? parsed.installed : []) {
      if (isRecord(entry)) addInstalled(entry)
    }
    for (const entry of Array.isArray(parsed.available) ? parsed.available : []) {
      if (isRecord(entry)) addAvailable(entry)
    }
  } else if (Array.isArray(parsed)) {
    for (const entry of parsed) {
      if (!isRecord(entry)) continue
      const status = text(entry.status).toLowerCase()
      if (status === 'installed' || entry.installed === true) addInstalled(entry)
      else if (status === 'available' || entry.installed === false) addAvailable(entry)
      else addInstalled(entry)
    }
  } else {
    throw new Error(`${cliCatalog[provider].name} 扩展列表格式不受支持`)
  }
  return [...new Set([...installed.keys(), ...available.keys()])]
    .flatMap((key) => {
      const scopes = [...(installed.get(key)?.values() ?? [])]
      const entries: Array<Record<string, unknown> | null> = scopes.length ? scopes : [null]
      return entries.map((entry) => pluginItem(
        provider,
        entry,
        available.get(key) ?? null,
        checkedAt,
        defaultScope,
      ))
    })
    .sort((left, right) => Number(right.installed) - Number(left.installed)
      || left.name.localeCompare(right.name)
      || (left.scope ?? '').localeCompare(right.scope ?? ''))
}

/** 官方目录里的插件补上 plugin.json 里的显示名与一句说明；别的市场原样不动。 */
export async function describeCodexCatalogPlugins(items: MutableExtensionItem[], codexHome: string): Promise<void> {
  const suffix = `@${CODEX_API_CURATED_MARKETPLACE_NAME}`
  const catalogItems = items.filter((item) => item.id.endsWith(suffix))
  const faces = await mapWithConcurrency(catalogItems, SKILL_SCAN_CONCURRENCY, (item) => (
    readCodexCatalogPluginInterface(codexHome, item.id.slice(0, -suffix.length))
  ))
  for (const [index, item] of catalogItems.entries()) {
    const face = faces[index]
    if (!face) continue
    if (face.displayName) item.name = face.displayName
    if (!item.description && face.shortDescription) item.description = face.shortDescription
  }
}

function pluginListArgv(provider: ProviderId): string[] {
  if (provider === 'codex') return ['plugin', 'list', '--available', '--json']
  // 只列已经装了的；还没装的从各市场自己的清单读（claudePluginListWithMarketplaces）。
  if (provider === 'claude') return ['plugin', 'list', '--json']
  if (provider === 'gemini') return ['extensions', 'list', '--output-format', 'json']
  return ['plugin', 'list', '--available', '--json']
}

export function claudeMarketplaceListArgv(): string[] {
  return ['plugin', 'marketplace', 'list', '--json']
}

export function claudeOfficialMarketplaceAddArgv(): string[] {
  return ['plugin', 'marketplace', 'add', CLAUDE_OFFICIAL_MARKETPLACE_SOURCE]
}

/** `plugin marketplace list --json` 里的一个市场：名字、来源种类，和 Claude Code 把它的清单放在哪。 */
export interface ClaudeMarketplaceLocation {
  name: string
  /** github、git、directory、file、url……原样小写。 */
  source: string
  installLocation: string | null
  /** directory、file 来源是登记时给的绝对路径；Git 来源是清单在仓库里的相对位置。 */
  path: string | null
}

export function parseClaudeMarketplaces(output: string): ClaudeMarketplaceLocation[] {
  const parsed = parseJson(output, 'Claude Code 插件市场列表')
  const entries = Array.isArray(parsed)
    ? parsed
    : isRecord(parsed) && Array.isArray(parsed.marketplaces) ? parsed.marketplaces : null
  if (!entries) throw new Error('Claude Code 插件市场列表格式不受支持')
  return entries.flatMap((entry) => {
    if (!isRecord(entry)) return []
    const name = text(entry.name).trim()
    if (!name) return []
    return [{
      name,
      source: text(entry.source).trim().toLowerCase(),
      installLocation: nullableText(entry.installLocation),
      path: nullableText(entry.path),
    }]
  })
}

export function parseClaudeMarketplaceNames(output: string): string[] {
  return parseClaudeMarketplaces(output).map((entry) => entry.name)
}

/**
 * 一个市场的插件清单在哪，照 Claude Code 2.1.330 自己的找法（2026-11-29 在沙箱里逐种来源加过一遍）：file 来源就是
 * 登记的那个文件；Git 来源可以在仓库里另指一个位置；别的先找 <installLocation>/.claude-plugin/marketplace.json，
 * url 来源的 installLocation 本身就是下载下来的那份清单。不是绝对路径的、相对位置跑出仓库的一律不认。
 */
export function claudeMarketplaceManifestCandidates(marketplace: ClaudeMarketplaceLocation): string[] {
  const declared = marketplace.path
  if (marketplace.source === 'file') return declared && path.isAbsolute(declared) ? [path.normalize(declared)] : []
  const location = marketplace.installLocation
  if (!location || !path.isAbsolute(location)) return []
  const root = path.normalize(location)
  if ((marketplace.source === 'git' || marketplace.source === 'github') && declared) {
    if (path.isAbsolute(declared)) return []
    const manifest = path.resolve(root, declared)
    const relative = path.relative(root, manifest)
    const inside = relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
    return inside ? [manifest] : []
  }
  return [path.join(root, '.claude-plugin', 'marketplace.json'), root]
}

async function readClaudeMarketplaceManifest(marketplace: ClaudeMarketplaceLocation): Promise<string> {
  for (const candidate of claudeMarketplaceManifestCandidates(marketplace)) {
    let stats: fs.Stats
    try {
      stats = await fs.promises.lstat(candidate)
    } catch {
      continue
    }
    if (stats.isDirectory()) continue
    return readBoundedUtf8File(candidate, MAX_CLAUDE_MARKETPLACE_MANIFEST_BYTES, '插件市场清单')
  }
  throw new Error('未找到插件清单')
}

// 插件名进了插件 ID，装、卸、启停都把它当参数交给 CLI：以 - 开头、带 @ 或空白控制字符的不收。
const claudeMarketplacePluginName = /^[^\s@\x00-\x1F\x7F-][^\s@\x00-\x1F\x7F]{0,127}$/

/**
 * 市场清单（.claude-plugin/marketplace.json）里的插件，排成 `plugin list --available --json` 那样的条目，只取插件页
 * 用得到的名字、说明、版本、来源。官方市场 2026-11-29 那份 317 条，跟 2.1.330 `--available` 列出来的逐条一致。
 */
export function parseClaudeMarketplaceManifest(marketplace: string, output: string): Record<string, unknown>[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(output)
  } catch {
    throw new Error('插件清单格式无法识别')
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.plugins)) throw new Error('插件清单格式无法识别')
  return parsed.plugins.flatMap((plugin) => {
    if (!isRecord(plugin) || typeof plugin.name !== 'string' || !claudeMarketplacePluginName.test(plugin.name)) return []
    return [{
      pluginId: `${plugin.name}@${marketplace}`,
      name: plugin.name,
      marketplaceName: marketplace,
      ...(typeof plugin.description === 'string' ? { description: plugin.description } : {}),
      ...(typeof plugin.version === 'string' ? { version: plugin.version } : {}),
      ...(plugin.source !== undefined ? { source: plugin.source } : {}),
    }]
  })
}

/**
 * Claude Code 已装的插件（`plugin list --json`）配上客户加了的各个市场里还没装的（各市场自己的清单），拼成
 * `plugin list --available --json` 那样的一份。
 *
 * 不再让 CLI 自己列可装的：2.1.330 的 `--available` 连带列出内置的整份插件目录（anthropic-plugin-directory，
 * 2026-11-29 实测 3784 条，一个市场都没加时也有），光它就 2.27MB，超过命令输出上限，整张插件列表连已装的一起
 * 读不出来；这份目录也不是客户加的市场，插件页本来就不列。某个市场的清单读不到，只少这一个市场，另记一条提醒。
 */
export async function claudePluginListWithMarketplaces(
  installedOutput: string,
  marketplaces: readonly ClaudeMarketplaceLocation[],
): Promise<{ list: { installed: unknown[]; available: Record<string, unknown>[] }; warnings: string[] }> {
  const parsed = parseJson(installedOutput, 'Claude Code 扩展列表')
  const listed = Array.isArray(parsed) ? parsed : isRecord(parsed) && Array.isArray(parsed.installed) ? parsed.installed : null
  if (!listed) throw new Error('Claude Code 扩展列表格式不受支持')
  const installed = listed.filter((entry) => !isRecord(entry)
    || (text(entry.status).toLowerCase() !== 'available' && entry.installed !== false))
  const installedIds = new Set(installed.filter(isRecord).map((entry) => pluginKey('claude', entry)))
  const catalogs = await mapWithConcurrency(marketplaces, CLAUDE_MARKETPLACE_READ_CONCURRENCY, async (marketplace) => {
    try {
      return { entries: parseClaudeMarketplaceManifest(marketplace.name, await readClaudeMarketplaceManifest(marketplace)), warning: null }
    } catch (error) {
      return { entries: [], warning: `Claude Code 插件市场「${marketplace.name}」的插件清单读取失败：${errorDetail(error)}` }
    }
  })
  // CLI 的 --available 不列已经装了的（2.1.330 实测），这里照做：不然清单里写的版本会被当成「最新版」拿去比，
  // Git 来源的插件版本号一不同就报「可更新」。
  const available = catalogs.flatMap((catalog) => catalog.entries)
    .filter((entry) => !installedIds.has(pluginKey('claude', entry)))
  return {
    list: { installed, available },
    warnings: catalogs.flatMap((catalog) => (catalog.warning ? [catalog.warning] : [])),
  }
}

/**
 * Fallback for a CLI old enough to reject `--json` on the marketplace list:
 * the same registration the CLI itself writes, read from its user settings.
 */
export function readClaudeSettingsMarketplaceNames(homeDirectory: string): string[] {
  try {
    const parsed = parseJson(
      readBoundedUtf8FileSync(
        path.join(homeDirectory, '.claude', 'settings.json'),
        MAX_CLAUDE_ROOT_CONFIG_BYTES,
        'Claude Code 用户设置',
      ),
      'Claude Code 用户设置',
    )
    if (!isRecord(parsed) || !isRecord(parsed.extraKnownMarketplaces)) return []
    return Object.keys(parsed.extraKnownMarketplaces)
  } catch {
    return []
  }
}

export function claudeMarketplaceGitMissingMessage(
  platform: NodeJS.Platform = process.platform,
  options: { commandLineToolsShim?: boolean; xcodeLicensePending?: boolean } = {},
): string {
  // 开发者工具其实装了，只是 Xcode 的协议还没点「同意」：说「先装命令行开发者工具」
  // 会让客户去装一份已经有的东西，装完照样失败。
  if (options.xcodeLicensePending) {
    return `首次安装 Claude Code 插件需先将官方插件市场下载到本机，此步骤需要 Git。${xcodeLicensePendingNotice('git')}，完成后请重新打开本软件重试。`
  }
  // 找到的只是 macOS 自带的空壳：让 CLI 去跑它只会招来苹果的安装弹窗、再失败一次，
  // 不如在这里先把原因说清楚（#346 的后续）。
  if (options.commandLineToolsShim) {
    return `首次安装 Claude Code 插件需先将官方插件市场下载到本机，此步骤需要 Git。${commandLineToolsShimNotice('git')}，安装完成后请重新打开本软件重试。`
  }
  // 分平台的安装指引在 git-runtime.ts 只写一份：首页运行环境行和检查页要说的是
  // 同一句话，两处各抄一遍早晚会说岔（#294）。
  return `首次安装 Claude Code 插件需先将官方插件市场下载到本机，此步骤需要 Git，但本机未找到 Git。${gitInstallGuidance(platform)}，安装完成后请重新打开本软件重试。`
}

/** 只有真要出网的操作才需要代理：MCP 增删改的都是本地配置文件。 */
export function isNetworkBoundExtensionMutation(input: ProviderExtensionMutation): boolean {
  return input.kind !== 'mcp' && (input.action === 'install' || input.action === 'update')
}

function mcpListArgv(provider: ProviderId): string[] | null {
  if (provider === 'codex' || provider === 'grok') return ['mcp', 'list', '--json']
  return null
}

/**
 * 连接状态只有 Claude Code 与 Gemini CLI 自己回答得了：两家的 `mcp list` 会
 * 逐条真的把服务拉起来一次再打印结论。Codex / Grok 的 `mcp list --json` 只回
 * 配置内容，所以那两家一律「未检测」，不拿配置去猜。
 */
function mcpHealthArgv(provider: ProviderId): string[] | null {
  return provider === 'claude' || provider === 'gemini' ? ['mcp', 'list'] : null
}

interface McpHealthLabel {
  label: string
  state: ProviderMcpHealthState
  /** 状态本身译成中文；CLI 另给的原因会接在它后面。 */
  reason: string | null
}

/**
 * Claude Code 2.1.278 的状态字面量，逐条取自它自己的 `mcp list` 实现。
 * 顺序有意义：复合状态必须排在它的前缀之前，否则
 * `Connected · tools fetch failed` 会被先当成 `Connected`。
 */
const CLAUDE_MCP_HEALTH_LABELS: readonly McpHealthLabel[] = [
  { label: 'Connected · tools fetch failed', state: 'failed', reason: '已连接，但无法读取其提供的工具' },
  { label: 'Connected', state: 'connected', reason: null },
  { label: 'Needs authentication', state: 'failed', reason: '尚未登录该服务' },
  { label: 'Not configured', state: 'failed', reason: '该连接未填写地址' },
  { label: 'Failed to connect', state: 'failed', reason: '启动失败' },
  { label: 'Connection error', state: 'failed', reason: '连接出错' },
  { label: 'Pending approval', state: 'unknown', reason: '该连接尚未在工具中确认，本次未检测' },
  { label: 'Rejected', state: 'failed', reason: '该连接已被拒绝' },
  { label: 'Disabled for this project', state: 'unknown', reason: '该连接在当前目录下已停用，本次未检测' },
]

/** Gemini CLI 0.60.0 把这五个词原样打在行尾。 */
const GEMINI_MCP_HEALTH_LABELS: readonly McpHealthLabel[] = [
  { label: 'Connected', state: 'connected', reason: null },
  { label: 'Connecting', state: 'unknown', reason: '还在连接中，稍后再检测一次' },
  { label: 'Blocked', state: 'failed', reason: '被当前工具的策略拦下了' },
  { label: 'Disabled', state: 'unknown', reason: '这条连接已在工具里停用，本次没有检测' },
  { label: 'Disconnected', state: 'failed', reason: '连不上' },
]

/** 目录未被信任时 Gemini 会把用户级连接一并停用，那时的 Disabled 不是用户关的。 */
const GEMINI_UNTRUSTED_MARKER = 'because this folder is untrusted'
const GEMINI_UNTRUSTED_REASON = '当前工具把这个目录当作不受信任的目录，连接被一并停用，本次没有检测'

/** 两家在非终端下都不上色，但输出被别的壳层接过一手时仍可能带上色彩序列。 */
function healthLines(output: string): string[] {
  return cleanCommandOutput(output).replace(/\r\n?/g, '\n').split('\n').map((line) => line.trimEnd())
}

function cleanHealthDetail(value: string): string | null {
  const result = value.replace(/^[\s—–·:-]+/, '').trim()
  return result ? result.slice(0, MAX_TEXT_LENGTH) : null
}

function healthEntry(id: string, label: McpHealthLabel, issue: string | null): ProviderMcpHealthEntry {
  const detail = issue && label.reason ? `${label.reason}：${issue}` : issue ?? label.reason
  return { id, state: label.state, detail }
}

/**
 * Claude 的行是 `<名字>: <目标> - <符号> <状态>[ — <原因>]`，而目标里本来就可能
 * 出现 ` - `（`npx -y pkg - foo`），所以状态不能靠「最后一个 ` - `」去切，
 * 只能按已知状态词回头核对它前面确实是那个分隔符。
 */
function claudeHealthLabelAt(line: string, label: string): number {
  let index = line.indexOf(label)
  while (index >= 0) {
    if (/\s-\s(?:\S+\s)?$/.test(line.slice(0, index))) return index
    index = line.indexOf(label, index + 1)
  }
  return -1
}

export function parseClaudeMcpHealth(output: string): ProviderMcpHealthEntry[] {
  const entries: ProviderMcpHealthEntry[] = []
  for (const line of healthLines(output)) {
    const name = line.match(/^(.+?):\s/)
    if (!name) continue
    for (const label of CLAUDE_MCP_HEALTH_LABELS) {
      const index = claudeHealthLabelAt(line, label.label)
      if (index < 0) continue
      const rest = line.slice(index + label.label.length)
      const issue = rest.match(/\s—\s(.+)$/)
      entries.push(healthEntry(name[1].trim(), label, issue ? cleanHealthDetail(issue[1]) : null))
      break
    }
  }
  return entries
}

export function parseGeminiMcpHealth(output: string): ProviderMcpHealthEntry[] {
  const untrusted = output.includes(GEMINI_UNTRUSTED_MARKER)
  const entries: ProviderMcpHealthEntry[] = []
  for (const line of healthLines(output)) {
    // 行尾那个词就是状态，`(from 某扩展)` 是名字自带的后缀，不属于连接名。
    const parsed = line.match(
      /^(?:\S+\s+)?(.+?)(?:\s\(from\s[^)]*\))?:\s.*\s-\s(Connected|Connecting|Blocked|Disabled|Disconnected)$/,
    )
    if (!parsed) continue
    const label = GEMINI_MCP_HEALTH_LABELS.find((entry) => entry.label === parsed[2])
    if (!label) continue
    const untrustedDisable = untrusted && label.label === 'Disabled'
    entries.push(healthEntry(
      parsed[1].trim(),
      untrustedDisable ? { ...label, reason: GEMINI_UNTRUSTED_REASON } : label,
      null,
    ))
  }
  return entries
}

export function providerCommandResolutionOrder(
  provider: ProviderId,
  platform: NodeJS.Platform = process.platform,
): readonly ['package' | 'direct', 'package' | 'direct'] {
  if (platform !== 'win32') return ['direct', 'package']
  // Codex Desktop also exposes codex.exe. The npm package entry is the
  // authoritative CLI for npm-managed providers and avoids that name collision.
  return provider === 'grok' ? ['direct', 'package'] : ['package', 'direct']
}

export function packageCommandExecutionMode(
  commandPath: string,
  platform: NodeJS.Platform = process.platform,
): 'native' | 'node' {
  return platform === 'win32' && path.extname(commandPath).toLowerCase() === '.exe'
    ? 'native'
    : 'node'
}

export async function resolveProviderCommand(
  provider: ProviderId,
  env: NodeJS.ProcessEnv,
  windowsExecutionMode: WindowsCliExecutionMode = 'trusted-only',
): Promise<ResolvedCliCommand> {
  return resolveCliCommand(provider, env, windowsExecutionMode, {
    darwinStagingRetention: 'ephemeral',
  })
}

function defaultProviderInvoker(
  envInput: NodeJS.ProcessEnv,
  codexEnvInput: NodeJS.ProcessEnv,
  windowsExecutionMode: WindowsCliExecutionMode,
  resolveCommand: typeof resolveProviderCommand = resolveProviderCommand,
  runCommandImplementation: typeof runCommand = runCommand,
): ProviderCliInvoker {
  const env = commandEnvironment(envInput)
  const codexEnv = commandEnvironment(codexEnvInput)
  return async (provider, argv, options = {}) => {
    const baseEnv = provider === 'codex' ? codexEnv : env
    // 解析命令用的是不带代理变量的基底：代理只影响子进程怎么出网，不该参与
    // 「这个可执行文件在哪」的判断。
    const base = await resolveCommand(provider, baseEnv, windowsExecutionMode)
    const providerEnv = options.extraEnvironment
      ? { ...baseEnv, ...options.extraEnvironment }
      : baseEnv
    const command = {
      executable: base.executable,
      argv: [...base.argv, ...argv],
    }
    const trustedOnly = process.platform === 'win32' && windowsExecutionMode === 'trusted-only'
    if (trustedOnly) {
      assertTrustedElevatedCliCommand(command, `${cliCatalog[provider].name} 扩展管理`, { env: providerEnv })
    }
    const runOptions: RunCommandOptions = {
      env: providerEnv,
      trustedOnly,
      timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      maxOutputBytes: options.maxOutputBytes ?? MAX_OUTPUT_BYTES,
      sensitiveValues: options.sensitiveValues,
    }
    try {
      // 解析工具也可能等一段时间。最后一次检查放在释放临时程序的保护范围内。
      runOptions.cwd = resolveExtensionCwd(options.cwd, options.requireProject)
      const result = await runCommandImplementation(command, runOptions)
      return selectProviderCommandOutput(result.stdout, result.stderr)
    } finally {
      await base.release?.()
    }
  }
}

/** Gemini management commands currently log machine-readable output through stderr. */
export function selectProviderCommandOutput(stdout: string, stderr: string): string {
  return stdout.trim() ? stdout : stderr
}

function registryVersionUrl(kind: 'npm' | 'pypi', locator: string): string {
  const value = locator.trim()
  if (!value || value.length > 512) throw new Error('扩展包名称格式错误')
  if (kind === 'npm') {
    if (!/^(?:@[A-Za-z0-9_.-]+\/)?[A-Za-z0-9_.-]+$/.test(value)) {
      throw new Error('npm 包名称格式错误')
    }
    return new URL(`${encodeURIComponent(value)}/latest`, OFFICIAL_NPM_REGISTRY).href
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(value)) throw new Error('PyPI 包名称格式错误')
  return new URL(`/pypi/${encodeURIComponent(value)}/json`, OFFICIAL_PYPI_ORIGIN).href
}

function assertExactProviderResponseUrl(responseUrl: string, expectedUrl: string): void {
  let actual: URL
  let expected: URL
  try {
    actual = new URL(responseUrl)
    expected = new URL(expectedUrl)
  } catch {
    throw new Error('远端版本响应地址无效')
  }
  if (
    actual.href !== expected.href
    || actual.protocol !== 'https:'
    || actual.username
    || actual.password
    || actual.port
  ) {
    throw new Error('远端版本查询发生了不受信任的重定向')
  }
}

async function fetchJsonWithLimit(
  url: string,
  fetchImplementation: typeof globalThis.fetch,
  timeoutMs = PROVIDER_VERSION_TIMEOUT_MS,
): Promise<unknown> {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(new Error('远端版本查询超时')), timeoutMs)
  timeout.unref?.()
  try {
    const response = await fetchImplementation(url, {
      headers: { Accept: 'application/json' },
      redirect: 'error',
      signal: controller.signal,
    })
    assertExactProviderResponseUrl(response.url, url)
    if (!response.ok) throw new Error(`远端返回 ${response.status}`)
    const body = await readBoundedResponseText(
      response,
      MAX_PROVIDER_VERSION_RESPONSE_BYTES,
      '远端版本',
    )
    return JSON.parse(body) as unknown
  } finally {
    clearTimeout(timeout)
  }
}

export function normalizeGitHubRemoteUrl(locator: string): string {
  const value = locator.trim()
  let owner = ''
  let repository = ''
  const shorthand = /^git@github\.com:([^/]+)\/([^/]+)$/i.exec(value)
  if (shorthand) {
    owner = shorthand[1]
    repository = shorthand[2]
  } else {
    let parsed: URL
    try {
      parsed = new URL(value)
    } catch {
      throw new UnsupportedSourceInspectionError('Git 更新检查只支持 GitHub HTTPS 或 SSH remote')
    }
    const https = parsed.protocol === 'https:'
    const ssh = parsed.protocol === 'ssh:'
    if (!https && !ssh) {
      throw new UnsupportedSourceInspectionError('Git 更新检查只支持 GitHub HTTPS 或 SSH remote')
    }
    if (
      (https && (parsed.username || parsed.password))
      || (ssh && ((parsed.username && parsed.username !== 'git') || parsed.password))
    ) {
      throw new UnsupportedSourceInspectionError('Git 更新检查只支持不含凭据的 GitHub remote')
    }
    if (
      parsed.hostname.toLowerCase() !== 'github.com'
      || parsed.port
      || parsed.search
      || parsed.hash
    ) {
      throw new UnsupportedSourceInspectionError('Git 更新检查只支持不含凭据的 GitHub remote')
    }
    const segments = parsed.pathname.split('/').filter(Boolean)
    if (segments.length !== 2) {
      throw new UnsupportedSourceInspectionError('GitHub remote 必须指向 owner/repository')
    }
    ;[owner, repository] = segments
  }
  repository = repository.replace(/\.git$/i, '')
  if (
    !/^[A-Za-z0-9_.-]+$/.test(owner)
    || !/^[A-Za-z0-9_.-]+$/.test(repository)
    || owner === '.'
    || owner === '..'
    || repository === '.'
    || repository === '..'
  ) {
    throw new UnsupportedSourceInspectionError('GitHub remote 的 owner 或 repository 格式错误')
  }
  return `${OFFICIAL_GITHUB_ORIGIN}/${owner}/${repository}.git`
}

export function parseGitRemoteHead(output: string): string | null {
  const value = output.trim()
  if (!value) return null
  const match = /^([0-9a-f]{40}|[0-9a-f]{64})\s+HEAD$/i.exec(value)
  if (!match) throw new Error('GitHub 返回了无效的 HEAD 引用')
  return match[1].toLowerCase()
}

interface LocalGitMetadata {
  currentVersion: string
  locator: string
}

function plainGitDirectory(directory: string): string {
  const stats = fs.lstatSync(directory)
  if (!stats.isDirectory() || stats.isSymbolicLink()) {
    throw new Error('Git 元数据目录不是普通目录')
  }
  const canonical = fs.realpathSync(directory)
  // 用户文件夹搬到别的盘时按实际位置比（relocated-folders.ts）。
  if (!sameLocalPathIdentity(canonical, resolveRelocatedPath(directory))) {
    throw new Error('Git 元数据目录不能经过符号链接或目录联接')
  }
  return canonical
}

function optionalGitFile(filePath: string, maximumBytes: number, label: string): string | null {
  try {
    return readBoundedUtf8FileSync(filePath, maximumBytes, label)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

function resolveGitDirectory(localPath: string): string {
  const marker = path.join(path.resolve(localPath), '.git')
  const markerStats = fs.lstatSync(marker)
  if (markerStats.isDirectory() && !markerStats.isSymbolicLink()) return plainGitDirectory(marker)
  if (!markerStats.isFile() || markerStats.isSymbolicLink() || markerStats.nlink !== 1) {
    throw new Error('Git 元数据入口格式错误')
  }
  const pointer = readBoundedUtf8FileSync(marker, MAX_GIT_POINTER_BYTES, 'Git .git 指针').trim()
  const match = /^gitdir:\s*(.+)$/i.exec(pointer)
  if (!match || !match[1].trim() || match[1].includes('\0')) {
    throw new Error('Git .git 指针格式错误')
  }
  return plainGitDirectory(path.resolve(path.dirname(marker), match[1].trim()))
}

function resolveGitCommonDirectory(gitDirectory: string): string {
  const pointer = optionalGitFile(
    path.join(gitDirectory, 'commondir'),
    MAX_GIT_POINTER_BYTES,
    'Git commondir',
  )?.trim()
  if (!pointer) return gitDirectory
  if (pointer.includes('\0')) throw new Error('Git commondir 格式错误')
  return plainGitDirectory(path.resolve(gitDirectory, pointer))
}

function parseGitCommit(value: string, label: string): string {
  const normalized = value.trim()
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(normalized)) {
    throw new Error(`${label}不是有效提交哈希`)
  }
  return normalized.toLowerCase()
}

function safeGitRefPath(commonDirectory: string, reference: string): string {
  if (
    !reference.startsWith('refs/')
    || reference.length > 1_024
    || reference.includes('\0')
    || reference.includes('\\')
    || reference.split('/').some((segment) => !segment || segment === '.' || segment === '..')
  ) {
    throw new Error('Git HEAD 引用格式错误')
  }
  const candidate = path.resolve(commonDirectory, ...reference.split('/'))
  if (!pathInside(candidate, commonDirectory)) throw new Error('Git HEAD 引用越过元数据目录')
  return candidate
}

function currentGitCommit(gitDirectory: string, commonDirectory: string): string {
  const head = readBoundedUtf8FileSync(
    path.join(gitDirectory, 'HEAD'),
    MAX_GIT_POINTER_BYTES,
    'Git HEAD',
  ).trim()
  if (!head.toLowerCase().startsWith('ref:')) return parseGitCommit(head, 'Git HEAD')
  const reference = head.slice(4).trim()
  const loose = optionalGitFile(
    safeGitRefPath(commonDirectory, reference),
    MAX_GIT_POINTER_BYTES,
    'Git 引用',
  )
  if (loose !== null) return parseGitCommit(loose, 'Git 引用')
  const packed = optionalGitFile(
    path.join(commonDirectory, 'packed-refs'),
    MAX_GIT_PACKED_REFS_BYTES,
    'Git packed-refs',
  )
  if (packed !== null) {
    for (const line of packed.split(/\r?\n/)) {
      const match = /^([0-9a-f]{40}|[0-9a-f]{64})\s+(.+)$/i.exec(line.trim())
      if (match?.[2] === reference) return parseGitCommit(match[1], 'Git packed-refs')
    }
  }
  throw new Error(`Git 当前引用 ${reference} 没有对应提交`)
}

function gitOriginLocator(commonDirectory: string): string {
  const config = readBoundedUtf8FileSync(
    path.join(commonDirectory, 'config'),
    MAX_GIT_CONFIG_BYTES,
    'Git config',
  )
  let inOrigin = false
  for (const rawLine of config.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#') || line.startsWith(';')) continue
    const section = /^\[\s*remote\s+"([^"]+)"\s*\]$/i.exec(line)
    if (section) {
      inOrigin = section[1].toLowerCase() === 'origin'
      continue
    }
    if (line.startsWith('[')) {
      inOrigin = false
      continue
    }
    if (!inOrigin) continue
    const property = /^url\s*=\s*(.+)$/i.exec(line)
    if (!property) continue
    let value = property[1].trim()
    if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1)
    if (!value || value.includes('\0') || value.length > 2_048) break
    return value
  }
  throw new Error('Git 仓库没有可验证的 origin remote')
}

export function readLocalGitMetadata(localPath: string): LocalGitMetadata {
  const gitDirectory = resolveGitDirectory(localPath)
  const commonDirectory = resolveGitCommonDirectory(gitDirectory)
  return {
    currentVersion: currentGitCommit(gitDirectory, commonDirectory),
    locator: gitOriginLocator(commonDirectory),
  }
}


/**
 * 注入口有两个：老的布尔判断（测试里常用）和能分出许可状态的新判断。都没给时真去问
 * xcode-select 并试跑一次。布尔版只能说「能用 / 不能用」，不能用一律按 missing。
 */
function commandLineToolsShimInspector(
  options: {
    isCommandLineToolsShimBacked?: (shim: string) => Promise<boolean>
    inspectCommandLineToolsShim?: (shim: string) => Promise<CommandLineToolsShimState>
  },
  env: NodeJS.ProcessEnv,
): (shim: string) => Promise<CommandLineToolsShimState> {
  if (options.inspectCommandLineToolsShim) return options.inspectCommandLineToolsShim
  const backed = options.isCommandLineToolsShimBacked
  if (backed) return async (shim) => await backed(shim) ? 'usable' : 'missing'
  return (shim) => inspectCommandLineToolsShim(shim, { env })
}

export function createProviderSourceUpdateInspector(
  envInput: NodeJS.ProcessEnv,
  windowsExecutionMode: WindowsCliExecutionMode,
  dependencies: ProviderSourceUpdateDependencies = {},
): SourceUpdateInspector {
  const env = commandEnvironment(envInput)
  const trustedOnly = process.platform === 'win32' && windowsExecutionMode === 'trusted-only'
  const fetchImplementation = dependencies.fetch ?? globalThis.fetch
  const findExecutableImplementation = dependencies.findExecutable ?? findExecutable
  const runCommandImplementation = dependencies.runCommand ?? runCommand
  const platform = dependencies.platform ?? process.platform
  const commandLineToolsShimState = commandLineToolsShimInspector(dependencies, env)
  return async (input) => {
    if (input.kind === 'pypi') {
      const root = await fetchJsonWithLimit(
        registryVersionUrl('pypi', input.locator),
        fetchImplementation,
      )
      const info = isRecord(root) && isRecord(root.info) ? root.info : null
      return { currentVersion: input.currentVersion, latestVersion: nullableText(info?.version) }
    }
    if (input.kind === 'npm') {
      const root = await fetchJsonWithLimit(
        registryVersionUrl('npm', input.locator),
        fetchImplementation,
      )
      return {
        currentVersion: input.currentVersion,
        latestVersion: isRecord(root) ? nullableText(root.version) : null,
      }
    }
    if (!input.localPath) return { currentVersion: input.currentVersion, latestVersion: null }
    const git = await findExecutableImplementation('git', { env, trustedOnly })
    if (!git) {
      throw new UnsupportedSourceInspectionError(
        trustedOnly ? '高权限扩展更新检查未找到受信任的 Git' : '未检测到 Git',
      )
    }
    // 进外接工具页就会自动查更新：没装命令行开发者工具的 Mac 上跑空壳 git 会弹系统对话框。
    if (isMacOsCommandLineToolsShim(git, platform)) {
      const shimState = await commandLineToolsShimState(git)
      if (shimState === 'license-pending') {
        throw new UnsupportedSourceInspectionError(`未检测到可用的 Git：${xcodeLicensePendingNotice('git')}`)
      }
      if (shimState !== 'usable') {
        throw new UnsupportedSourceInspectionError('未检测到可用的 Git：需先安装 macOS 的命令行开发者工具')
      }
    }
    const runGit = async (argv: string[]) => (await runCommandImplementation(
      { executable: git, argv },
      {
        cwd: path.dirname(git),
        env: {
          ...(trustedOnly ? trustedCommandEnvironment(env) : commandEnvironment(env)),
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
          GIT_CONFIG_COUNT: '0',
          GIT_TERMINAL_PROMPT: '0',
          GIT_ASKPASS: '',
          SSH_ASKPASS: '',
          GCM_INTERACTIVE: 'Never',
        },
        trustedOnly,
        timeoutMs: 15_000,
        maxOutputBytes: 256 * 1024,
      },
    )).stdout.trim()
    const local = readLocalGitMetadata(input.localPath)
    const currentVersion = local.currentVersion
    const locator = normalizeGitHubRemoteUrl(local.locator)
    const remote = await runGit([
      '-c', 'http.followRedirects=false',
      '-c', 'credential.helper=',
      '-c', 'core.askPass=',
      'ls-remote', locator, 'HEAD',
    ])
    const latestVersion = parseGitRemoteHead(remote)
    return { currentVersion, latestVersion, locator }
  }
}

function categoryCapabilities(): Record<ProviderExtensionKind, ProviderExtensionCategoryCapability> {
  return {
    mcp: { list: true, reason: null },
    skill: { list: true, reason: null },
    plugin: { list: true, reason: null },
  }
}

function publicItem(item: MutableExtensionItem): ProviderExtensionItem {
  const { sourceLocalPath: _sourceLocalPath, ...result } = item
  return result
}

export class ProviderExtensionService {
  private readonly homeDirectory: string
  private readonly codexHome: string
  private repositoryRoot: string | null
  private readonly invoke: ProviderCliInvoker
  private readonly inspectSource: SourceUpdateInspector
  private readonly now: () => Date
  private readonly env: NodeJS.ProcessEnv
  private readonly trustedOnly: boolean
  private readonly findExecutable: typeof findExecutable
  private readonly resolveSubprocessProxyEnvironment: () => Promise<NodeJS.ProcessEnv>
  private readonly downloadFetch: typeof fetch
  private readonly acquireDownloadAcceleration: (() => Promise<DownloadAccelerationLease>) | null
  private readonly codexCatalogBucket: DesktopBucketOptions | null
  private codexCatalogDownload: Promise<void> | null = null
  private readonly platform: NodeJS.Platform
  private readonly commandLineToolsShimState: (shim: string) => Promise<CommandLineToolsShimState>
  private readonly codexCliInstalled: () => Promise<boolean>
  private readonly setCodexMcpServerEnabled: ((name: string, enabled: boolean) => Promise<unknown>) | null
  private readonly skillTrashDirectory: string | null

  constructor(options: ProviderExtensionServiceOptions = {}) {
    this.homeDirectory = path.resolve(options.homeDirectory ?? os.homedir())
    this.codexHome = path.resolve(options.codexHome ?? path.join(this.homeDirectory, '.codex'))
    this.repositoryRoot = options.repositoryRoot ? path.resolve(options.repositoryRoot) : null
    const env = options.env ?? process.env
    const codexEnv = options.codexEnv ?? env
    const windowsExecutionMode = options.windowsExecutionMode ?? 'trusted-only'
    const invokeCli = options.invoke ?? defaultProviderInvoker(
      env,
      codexEnv,
      windowsExecutionMode,
      options.resolveCommand,
      options.runCommand,
    )
    const invoke: ProviderCliInvoker = async (provider, argv, invocation) => {
      if (!invocation?.cwd) return invokeCli(provider, argv, invocation)
      // 在出队后复查发起时记下的文件夹，不能用等待期间新选的另一个项目。
      const cwd = resolveExtensionCwd(invocation.cwd, invocation.requireProject)
      return invokeCli(provider, argv, { ...invocation, cwd })
    }
    const queueCliCommand = options.queueCliCommand
    // 列表、添加、装插件、加市场、查连接状态都从这一处起命令，在这里排队就一条不漏。命令解析也在排到以后做，
    // 刚更新完的工具用的是新装好的那份。
    this.invoke = queueCliCommand
      ? (provider, argv, invocation) => queueCliCommand(provider, () => invoke(provider, argv, invocation))
      : invoke
    this.inspectSource = options.inspectSource ?? createProviderSourceUpdateInspector(
      env,
      windowsExecutionMode,
      options.sourceUpdateDependencies,
    )
    this.now = options.now ?? (() => new Date())
    this.env = env
    this.trustedOnly = process.platform === 'win32' && windowsExecutionMode === 'trusted-only'
    this.findExecutable = options.findExecutable ?? findExecutable
    this.resolveSubprocessProxyEnvironment = options.resolveSubprocessProxyEnvironment
      ?? (async () => ({}))
    this.downloadFetch = options.downloadFetch ?? fetch
    this.acquireDownloadAcceleration = options.acquireDownloadAcceleration ?? null
    this.codexCatalogBucket = options.codexCatalogBucket ?? null
    this.platform = options.platform ?? process.platform
    this.commandLineToolsShimState = commandLineToolsShimInspector(options, env)
    this.codexCliInstalled = options.codexCliInstalled ?? (async () => true)
    this.setCodexMcpServerEnabled = options.setCodexMcpServerEnabled ?? null
    this.skillTrashDirectory = options.skillTrashDirectory ? path.resolve(options.skillTrashDirectory) : null
  }

  /**
   * macOS 自带的 git / python3 空壳背后没有真货、或者 Xcode 许可还没同意时，对用户
   * 而言就是没装。不是空壳的一律回 usable。
   */
  private async commandLineToolsShimStateOf(executable: string): Promise<CommandLineToolsShimState> {
    if (!isMacOsCommandLineToolsShim(executable, this.platform)) return 'usable'
    return this.commandLineToolsShimState(executable)
  }

  private async isUnbackedCommandLineToolsShim(executable: string): Promise<boolean> {
    return await this.commandLineToolsShimStateOf(executable) !== 'usable'
  }

  /**
   * 加速只接管系统代理，而 CLI 子进程不读系统代理，所以出网的扩展操作要把
   * 当前线路以环境变量的形式带下去。解析失败按直连走，与加速关掉时一致。
   */
  private async networkEnvironment(): Promise<NodeJS.ProcessEnv> {
    try {
      return await this.resolveSubprocessProxyEnvironment()
    } catch {
      return {}
    }
  }

  /**
   * 社区里一半的 MCP 是 `uvx` 起的，而本应用把 Python 定义成可选环境，多数机器上
   * 没有。添加这类连接之前要能先说一句，所以每份快照都带上这两样在不在。
   */
  private async inspectExtensionRuntimes(): Promise<ProviderExtensionRuntimeAvailability> {
    const options = { env: this.env, trustedOnly: this.trustedOnly }
    const [python, uv] = await Promise.all([
      Promise.all(['python3', 'python', 'py'].map((name) => this.findExecutable(name, options))),
      Promise.all(['uvx', 'uv'].map((name) => this.findExecutable(name, options))),
    ])
    return {
      python: await this.anyUsableExecutable(python),
      uv: uv.some((entry) => entry !== null),
    }
  }

  private async anyUsableExecutable(candidates: readonly (string | null)[]): Promise<boolean> {
    for (const candidate of candidates) {
      if (candidate && !await this.isUnbackedCommandLineToolsShim(candidate)) return true
    }
    return false
  }

  private async inspectClaudeMarketplaces(): Promise<{
    names: string[]
    marketplaces: ClaudeMarketplaceLocation[]
    reason: string | null
  }> {
    try {
      const output = await this.invoke('claude', claudeMarketplaceListArgv(), {
        maxOutputBytes: MAX_OUTPUT_BYTES,
      })
      const marketplaces = parseClaudeMarketplaces(output)
      return { names: marketplaces.map((entry) => entry.name), marketplaces, reason: null }
    } catch (error) {
      return {
        names: readClaudeSettingsMarketplaceNames(this.homeDirectory),
        marketplaces: [],
        reason: `Claude Code 插件市场列表读取失败：${errorDetail(error)}`,
      }
    }
  }

  /**
   * 装插件前保证官方市场在册。市场已在册时什么都不做——`marketplace add`
   * 自己是幂等的，但它要 Git，而已经在册的机器本来不需要 Git 就能装。
   */
  private async ensureClaudeOfficialMarketplace(): Promise<void> {
    const { names } = await this.inspectClaudeMarketplaces()
    if (names.includes(CLAUDE_OFFICIAL_MARKETPLACE_NAME)) return
    const git = await this.findExecutable('git', { env: this.env, trustedOnly: this.trustedOnly })
    if (!git) throw new Error(claudeMarketplaceGitMissingMessage())
    const shimState = await this.commandLineToolsShimStateOf(git)
    if (shimState !== 'usable') {
      throw new Error(claudeMarketplaceGitMissingMessage(this.platform, {
        commandLineToolsShim: true,
        xcodeLicensePending: shimState === 'license-pending',
      }))
    }
    await this.invoke('claude', claudeOfficialMarketplaceAddArgv(), {
      timeoutMs: MARKETPLACE_ADD_TIMEOUT_MS,
      maxOutputBytes: MAX_OUTPUT_BYTES,
      extraEnvironment: await this.networkEnvironment(),
    })
  }

  getRepositoryRoot(): string | null {
    return this.repositoryRoot
  }

  setRepositoryRoot(repositoryRoot: string | null): void {
    this.repositoryRoot = repositoryRoot ? path.resolve(repositoryRoot) : null
  }

  /** Claude Code、Grok CLI 的技能导入到的几处（自己的、当前项目的），清掉以前导入留下的临时文件夹。 */
  async discardSkillImportLeftovers(): Promise<SkillImportLeftoverSweep> {
    // 项目文件夹选的就是用户目录时，项目那一处跟自己那一处是同一个文件夹，只清一遍。
    const roots = new Map<string, string>()
    for (const provider of ['claude', 'grok'] as const) {
      for (const scope of ['user', 'project'] as const) {
        const root = ownSkillRoot(provider, this.homeDirectory, this.repositoryRoot, scope)
        if (root) roots.set(pathKey(root), root)
      }
    }
    return sumSkillImportLeftoverSweeps(await Promise.all([...roots.values()].map((root) => discardSkillImportLeftovers(root))))
  }

  private async enrichUpdates(items: MutableExtensionItem[], checkedAt: string): Promise<void> {
    const groups = new Map<string, { input: SourceUpdateInspectionInput; items: MutableExtensionItem[] }>()
    for (const item of items) {
      if (item.kind === 'plugin' || !['npm', 'pypi', 'git'].includes(item.source.kind)) continue
      if ((item.source.kind === 'npm' || item.source.kind === 'pypi') && !item.currentVersion) {
        item.update = {
          state: 'unsupported',
          reason: 'MCP 来源未固定版本，无法确定当前实际版本',
          checkedAt,
        }
        continue
      }
      const input: SourceUpdateInspectionInput = {
        kind: item.source.kind as 'npm' | 'pypi' | 'git',
        locator: item.source.locator ?? item.sourceLocalPath ?? '',
        currentVersion: item.currentVersion,
        localPath: item.sourceLocalPath,
      }
      const key = JSON.stringify([input.kind, input.locator, input.currentVersion, input.localPath ?? ''])
      const existing = groups.get(key)
      if (existing) existing.items.push(item)
      else groups.set(key, { input, items: [item] })
    }
    await mapWithConcurrency([...groups.values()], SOURCE_UPDATE_CONCURRENCY, async (group) => {
      try {
        const inspection = await this.inspectSource(group.input)
        for (const item of group.items) {
          item.currentVersion = inspection.currentVersion
          item.latestVersion = inspection.latestVersion
          item.source.reference = inspection.currentVersion
          if (inspection.locator) item.source.locator = inspection.locator
          item.update = versionUpdate(
            inspection.currentVersion,
            inspection.latestVersion,
            checkedAt,
            item.source.kind,
          )
        }
      } catch (error) {
        const update = {
          state: error instanceof UnsupportedSourceInspectionError ? 'unsupported' as const : 'check-failed' as const,
          reason: `远端版本查询失败：${errorDetail(error)}`,
          checkedAt,
        }
        for (const item of group.items) item.update = update
      }
    })
  }

  async list(provider: ProviderId, options: { readonly checkUpdates?: boolean } = {}): Promise<ProviderExtensionsSnapshot> {
    if (!providerIds.includes(provider)) throw new Error('未知的 Provider')
    // 一遍列表从头到尾看同一个项目：中间换了工作文件夹，也不能一半是这个项目、一半是那个项目的。
    const projectRoot = this.repositoryRoot
    const checkedAt = this.now().toISOString()
    const capabilities = categoryCapabilities()
    const warnings: string[] = []
    const items: MutableExtensionItem[] = []
    // 只装了 Codex 桌面端：它和 CLI 读同一份 config.toml，外接工具照那份列；插件要 CLI 才列得出来，交给桌面端自己的插件页。
    const codexWithoutCli = provider === 'codex' && !await this.codexCliInstalled()

    try {
      const argv = mcpListArgv(provider)
      let servers: RawMcpServer[]
      if (codexWithoutCli) {
        // 项目里那几层要看 Codex 信不信任那个项目，没有 CLI 问不了，只列用户那份；删也只删这一份。
        servers = [...readCodexMcpServerEntries(path.join(this.codexHome, 'config.toml'))].map(([name, entry]) => ({
          ...rawMcpFromJson({ ...(isRecord(entry) ? entry : {}), name }),
          scope: 'user',
        }))
      } else if (argv) {
        // Grok 和 Codex 都是命令在哪个项目里跑就读哪个项目的配置，不在项目里跑就列不出来（#1092）。
        // Grok 没带 scope 的条目按它自己的缺省 user 算；Codex 不带层，对照配置文件补上。工作目录不在了
        // （删了、换了盘）就不进去跑：列不出项目那层，总比整张连接列表报错强。
        const repositoryRoot = resolveExtensionCwd(projectRoot) ?? null
        const listed = parseMcpJson(await this.invoke(provider, argv, {
          cwd: repositoryRoot ?? undefined,
          maxOutputBytes: MAX_OUTPUT_BYTES,
        }))
        servers = provider === 'grok'
          ? listed.map((server) => ({ ...server, scope: server.scope ?? 'user' }))
          : placeCodexMcpServers(listed, this.codexHome, repositoryRoot)
      } else {
        const configured = await readConfiguredMcpServers(provider as 'claude' | 'gemini', this.homeDirectory, projectRoot)
        servers = configured.servers
        warnings.push(...configured.warnings.map((warning) => `${cliCatalog[provider].name} ${warning}`))
        if (configured.unreadScopes.length) capabilities.mcp = { ...capabilities.mcp, unreadScopes: configured.unreadScopes }
      }
      const toggleable = provider !== 'codex' || this.setCodexMcpServerEnabled !== null
      items.push(...servers.map((server) => mcpItem(provider, server, toggleable)))
    } catch (error) {
      const reason = `MCP 列表读取失败：${errorDetail(error)}`
      capabilities.mcp = { list: false, reason }
      warnings.push(`${cliCatalog[provider].name} ${reason}`)
    }

    try {
      if (provider === 'gemini') {
        const output = await this.invoke(provider, ['skills', 'list', '--all'], {
          cwd: projectRoot ?? undefined,
          maxOutputBytes: MAX_OUTPUT_BYTES,
        })
        items.push(...parseGeminiSkillList(output, this.homeDirectory, projectRoot))
      } else {
        const skills = await scanSkills(
          provider,
          this.homeDirectory,
          this.codexHome,
          projectRoot,
          provider === 'codex' ? readCodexSkillEnablement(path.join(this.codexHome, 'config.toml')) : undefined,
        )
        if (isOwnSkillProvider(provider)) {
          const manageable = this.skillTrashDirectory !== null
          capabilities.skill = { ...capabilities.skill, install: manageable }
          if (manageable) {
            for (const skill of skills) {
              skill.operations = {
                ...skill.operations,
                uninstall: inOwnSkillRoot(provider, skill.id, this.homeDirectory, projectRoot),
              }
            }
          }
        }
        items.push(...skills)
      }
    } catch (error) {
      const reason = `${provider === 'gemini' ? 'Gemini CLI Skill 状态' : 'Skill 目录'}读取失败：${errorDetail(error)}`
      capabilities.skill = { list: false, reason }
      warnings.push(`${cliCatalog[provider].name} ${reason}`)
    }

    // Claude Code 的市场列表，列插件和报市场状态都要用，只问一次。
    const claudeMarketplaces = provider === 'claude' ? await this.inspectClaudeMarketplaces() : null
    if (!codexWithoutCli) {
      try {
        const output = await this.invoke(provider, pluginListArgv(provider), {
          cwd: provider === 'gemini' ? projectRoot ?? undefined : undefined,
          maxOutputBytes: MAX_OUTPUT_BYTES,
        })
        let listed: unknown
        if (claudeMarketplaces) {
          const combined = await claudePluginListWithMarketplaces(output, claudeMarketplaces.marketplaces)
          listed = combined.list
          warnings.push(...combined.warnings)
        } else {
          listed = parseJson(output, `${cliCatalog[provider].name} 扩展列表`)
        }
        const plugins = pluginItemsFromList(
          provider,
          listed,
          checkedAt,
          // Gemini 的扩展装在用户目录下，启停不带 scope 时 CLI 也按 user 算；
          // 这里如实标 user，免得界面带着猜出来的 workspace 去启停（#488）。
          // Grok 的插件命令没有范围参数，装、卸、启停都落在 ~/.grok 里（1.0.52、1.0.62 实测，#1092）。
          provider === 'gemini' || provider === 'grok' ? 'user' : null,
          provider === 'claude' ? projectRoot : undefined,
        )
        if (provider === 'codex') await describeCodexCatalogPlugins(plugins, this.codexHome)
        items.push(...plugins)
      } catch (error) {
        const noun = provider === 'gemini' ? 'Extension' : 'Plugin'
        const reason = `${cliCatalog[provider].name} ${noun} 列表读取失败：${errorDetail(error)}`
        capabilities.plugin = { list: false, reason }
        warnings.push(reason)
      }
    }

    // 没有官方市场时可装的清单是空的，界面必须能分辨
    // 「这里没有可装的」和「市场还没加进来」。
    let marketplace: ProviderExtensionMarketplaceState | undefined
    if (claudeMarketplaces) {
      marketplace = {
        name: CLAUDE_OFFICIAL_MARKETPLACE_NAME,
        registered: claudeMarketplaces.names.includes(CLAUDE_OFFICIAL_MARKETPLACE_NAME),
        reason: claudeMarketplaces.reason,
      }
    } else if (provider === 'codex') {
      marketplace = {
        name: CODEX_API_CURATED_MARKETPLACE_NAME,
        registered: inspectCodexPluginCatalog(this.codexHome).present,
        reason: null,
      }
    }

    // 1.0 技能页只用本机列表，不能让每个来源的远端查询挡着它。经典版照旧检查更新。
    if (options.checkUpdates !== false) await this.enrichUpdates(items, checkedAt)
    return {
      provider,
      checkedAt,
      capabilities,
      items: items.map(publicItem),
      warnings,
      ...(marketplace ? { marketplace } : {}),
      runtimes: await this.inspectExtensionRuntimes(),
    }
  }

  /**
   * 用户点「重新检测」或进入外接工具页时读一次。不放进 list()：这条命令会把每个
   * 本地 MCP 真的拉起来一次，而 list() 在每次安装、卸载、开关之后都会重跑。
   */
  async checkMcpHealth(provider: ProviderId): Promise<ProviderMcpHealthReport> {
    if (!providerIds.includes(provider)) throw new Error('未知的 Provider')
    const checkedAt = this.now().toISOString()
    const argv = mcpHealthArgv(provider)
    if (!argv) {
      return {
        provider,
        checkedAt,
        supported: false,
        reason: `${cliCatalog[provider].name} 未提供连接状态，此处仅显示配置中的连接。`,
        entries: [],
      }
    }
    try {
      const output = await this.invoke(provider, argv, {
        cwd: this.repositoryRoot ?? undefined,
        timeoutMs: MCP_HEALTH_TIMEOUT_MS,
        maxOutputBytes: MAX_OUTPUT_BYTES,
      })
      return {
        provider,
        checkedAt,
        supported: true,
        reason: null,
        entries: provider === 'claude'
          ? parseClaudeMcpHealth(output)
          : parseGeminiMcpHealth(output),
      }
    } catch (error) {
      return {
        provider,
        checkedAt,
        supported: true,
        reason: `连接状态检测未完成：${errorDetail(error)}`,
        entries: [],
      }
    }
  }

  /**
   * 手动把官方市场加进来。没有市场时可装清单是空的，用户也就无从触发那次
   * 安装时的自动注册，界面必须给一条自己能走通的路。
   */
  async ensureMarketplace(provider: ProviderId): Promise<ProviderExtensionsSnapshot> {
    if (provider === 'claude') await this.ensureClaudeOfficialMarketplace()
    else if (provider === 'codex') await this.ensureCodexPluginCatalog()
    else throw new Error('当前工具没有官方插件市场')
    return this.list(provider)
  }

  /** 连点两下、两个页面同时触发，都只下载一次。 */
  private ensureCodexPluginCatalog(): Promise<void> {
    if (!this.codexCatalogDownload) {
      this.codexCatalogDownload = this.downloadCodexPluginCatalog()
        .finally(() => { this.codexCatalogDownload = null })
    }
    return this.codexCatalogDownload
  }

  private async downloadCodexPluginCatalog(): Promise<void> {
    if (inspectCodexPluginCatalog(this.codexHome).present) return
    await ensureCodexPluginCatalog({
      codexHome: this.codexHome,
      fetch: this.downloadFetch,
      ...(this.codexCatalogBucket ? { bucket: this.codexCatalogBucket } : {}),
      // 只有去 GitHub 那一路才借线路；借不到照样直连下。
      ...(this.acquireDownloadAcceleration ? { acquireGitHubRoute: this.acquireDownloadAcceleration } : {}),
    })
  }

  private mcpInstallArgv(input: ProviderExtensionMutation, id: string): { argv: string[]; secrets: string[] } {
    const config = input.mcp
    if (!config) throw new Error('安装 MCP 需要结构化配置')
    const scope = normalizeScope(input.provider, input.scope, 'mcp')
    if (config.type === 'http') {
      const url = safeUrl(config.url)
      const headers = mcpHttpHeaderEntries(config.headers)
      const secrets = headers.map(([, value]) => value)
      const headerArgs = headers.flatMap(([name, value]) => ['--header', `${name}: ${value}`])
      if (!headers.length) {
        if (input.provider === 'codex') return { argv: ['mcp', 'add', id, '--url', url], secrets: [] }
        return { argv: ['mcp', 'add', '--transport', 'http', '--scope', scope, id, url], secrets: [] }
      }
      // `codex mcp add` 没有请求头的开关（0.164.0），Codex 的那条由 codex-extensions.ts 直接写 config.toml；
      // 已下线的 Gemini 没核过它的写法，都不在这里拼。
      if (input.provider === 'codex' || input.provider === 'gemini') throw new Error('当前 Provider 不支持该原生操作')
      // Claude Code's --header is variadic (commander), so it must come after the two
      // positionals or it would swallow the name and the URL as more headers
      // (2.1.310 `mcp add --help` puts it last too). Grok takes one value per flag
      // (clap) and treats whatever follows the URL as server arguments, so there
      // it goes in front.
      if (input.provider === 'claude') {
        return { argv: ['mcp', 'add', '--transport', 'http', '--scope', scope, id, url, ...headerArgs], secrets }
      }
      return { argv: ['mcp', 'add', '--transport', 'http', '--scope', scope, ...headerArgs, id, url], secrets }
    }
    const command = safeIdentifier(config.command, 'MCP 命令')
    const args = (config.args ?? []).map((entry) => {
      if (entry.includes('\0') || entry.length > MAX_TEXT_LENGTH) throw new Error('MCP 参数格式错误')
      return entry
    })
    const envEntries = Object.entries(config.env ?? {})
    const secrets = envEntries.map(([, value]) => value).filter(Boolean)
    const envArgs = envEntries.flatMap(([key, value]) => {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || value.includes('\0')) throw new Error('MCP 环境变量格式错误')
      return ['--env', `${key}=${value}`]
    })
    // Every branch terminates its own option list with '--' before the user-supplied
    // command and its arguments. `args` comes straight from IPC and legitimately
    // contains leading-dash entries (`npx -y <pkg>` is the most common MCP recipe),
    // so without the separator a pasted config carrying `--trust`, `--scope` or
    // `--include-tools` would be parsed as a flag of the CLI itself and silently
    // rewrite the server's trust level or tool allowlist.
    if (input.provider === 'codex') return { argv: ['mcp', 'add', id, ...envArgs, '--', command, ...args], secrets }
    if (input.provider === 'claude') return { argv: ['mcp', 'add', '--scope', scope, id, ...envArgs, '--', command, ...args], secrets }
    if (input.provider === 'gemini') return { argv: ['mcp', 'add', '--scope', scope, '--transport', 'stdio', ...envArgs, id, command, '--', ...args], secrets }
    return { argv: ['mcp', 'add', '--scope', scope, ...envArgs, id, '--', command, ...args], secrets }
  }

  private mutationArgv(
    input: ProviderExtensionMutation,
    geminiSkill?: GeminiSkillTarget,
  ): { argv: string[]; secrets: string[] } {
    const operations = nativeOperations(input.provider, input.kind)
    if (!operations[input.action]) throw new Error('当前 Provider 不支持该原生操作')
    const id = input.action === 'install' && input.kind !== 'mcp'
      ? input.id ? safeIdentifier(input.id, '扩展 ID') : null
      : safeIdentifier(input.id, '扩展 ID')
    // 插件页不列 Claude Code 自带的插件，这里兜底：渲染层送来的也不交给 CLI 去卸、去启停（I5）。
    if (input.kind === 'plugin'
      && (isClaudeBuiltinPluginId(input.provider, id) || isClaudeBuiltinPluginId(input.provider, input.source))) {
      throw new Error('当前 Provider 不支持该原生操作')
    }
    const scope = normalizeScope(input.provider, input.scope, input.kind)

    if (input.kind === 'mcp') {
      if (input.action === 'install') return this.mcpInstallArgv(input, safeIdentifier(input.id, 'MCP 名称'))
      if (input.action === 'uninstall') {
        if (input.provider === 'codex') {
          // `codex mcp remove` 只改用户 config.toml，项目里那条它删不到，还照样退出 0（#1092）。
          // 界面不会给项目那条「移除」，这里只是兜底。
          if (scope === 'project') throw new Error('当前 Provider 不支持该原生操作')
          return { argv: ['mcp', 'remove', id!], secrets: [] }
        }
        return { argv: ['mcp', 'remove', '--scope', scope, id!], secrets: [] }
      }
      // Codex 没有 `mcp enable / disable`，启停在 mutate 里直接改 config.toml，走不到这里；兜底不让它落成一条不存在的命令。
      if (input.provider === 'codex') throw new Error('当前 Provider 不支持该原生操作')
      return { argv: ['mcp', input.action, id!], secrets: [] }
    }

    if (input.kind === 'skill') {
      if (input.provider !== 'gemini') throw new Error('当前 Provider 没有原生 Skill 管理命令')
      if (input.action === 'install') {
        return { argv: ['skills', 'install', safeSource(input.source), '--scope', scope, '--consent'], secrets: [] }
      }
      // 列表里的 ID 是 SKILL.md 的绝对路径，CLI 只认技能名（#489）；名字与
      // scope 都以 mutate() 刚从 CLI 重新读到的那一条为准。
      if (!geminiSkill) throw new Error('没有找到这个技能，请刷新列表后再试。')
      const argv = ['skills', input.action, geminiSkill.name]
      if (input.action === 'uninstall' || input.action === 'disable') {
        argv.push('--scope', normalizeScope('gemini', geminiSkill.scope, 'skill'))
      }
      return { argv, secrets: [] }
    }

    if (input.provider === 'codex') {
      // Codex 没有插件启停命令，启停走 plugins:toggle 直接改 config.toml。这里只认装和卸：
      // 哪天 operations 放开了启停，「停用」也不能落成 `plugin remove` 把插件卸掉。
      if (input.action !== 'install' && input.action !== 'uninstall') throw new Error('当前 Provider 不支持该原生操作')
      return { argv: ['plugin', input.action === 'install' ? 'add' : 'remove', id ?? safeSource(input.source), '--json'], secrets: [] }
    }
    // Grok 的插件命令没有范围参数（1.0.52、1.0.62），要的是项目那一层也只会落到 ~/.grok 那份（#1092）。
    if (input.provider === 'grok' && input.scope && input.scope !== 'user') {
      throw new Error('当前 Provider 不支持该原生操作')
    }
    const command = input.provider === 'gemini' ? 'extensions' : 'plugin'
    if (input.action === 'install') {
      const argv = [command, 'install', safeSource(id ?? input.source)]
      // 不带 --scope 时 Claude Code 装进 user；用户在表单里选了「当前项目」就得带上。
      if (input.provider === 'claude' && input.scope) argv.push('--scope', scope)
      // Grok refuses every plugin install without --trust, terminal or not (1.0.52 and
      // 1.0.62 exit 1 after printing the warning): a trusted plugin's hooks and MCP
      // servers run on every later Grok start. The flag is the user's own answer from
      // the confirmation dialog, never a default.
      if (input.provider === 'grok' && input.trust === true) argv.push('--trust')
      return { argv, secrets: [] }
    }
    if (input.provider === 'gemini') {
      const argv = [command, input.action, id!]
      if (input.action === 'enable' || input.action === 'disable') argv.push('--scope', scope)
      if (input.action === 'update' && !id) argv.push('--all')
      return { argv, secrets: [] }
    }
    const argv = [command, input.action === 'uninstall' ? 'uninstall' : input.action, id!]
    if (input.provider === 'claude') argv.push('--scope', scope)
    return { argv, secrets: [] }
  }

  /** 按列表里的 ID（SKILL.md 路径）从 CLI 当前的输出里找回技能名与所在层。 */
  private async resolveGeminiSkill(
    input: ProviderExtensionMutation,
    repositoryRoot: string | null,
  ): Promise<GeminiSkillTarget | undefined> {
    if (input.provider !== 'gemini' || input.kind !== 'skill' || input.action === 'install') return undefined
    const requested = safeIdentifier(input.id, '扩展 ID')
    const output = await this.invoke('gemini', ['skills', 'list', '--all'], {
      cwd: repositoryRoot ?? undefined,
      requireProject: !!input.scope && input.scope !== 'user',
      maxOutputBytes: MAX_OUTPUT_BYTES,
    })
    const items = parseGeminiSkillList(output, this.homeDirectory, repositoryRoot)
    const byPath = path.isAbsolute(requested)
      ? items.find((item) => equivalentProjectPath(item.id, requested))
      : undefined
    // 旧调用方可能直接传技能名；同名时优先调用方指定的那一层。
    const item = byPath
      ?? items.find((item) => item.name === requested && item.scope === input.scope)
      ?? items.find((item) => item.name === requested)
    if (!item) return undefined
    const scope = isMutationScope(item.scope) ? item.scope : undefined
    // 认不出技能在哪一层时，缺省的 --scope user 会删到同名的用户级技能（#488）。
    // 停用不删文件，内置和扩展自带的技能本来就只能在用户层停用，照旧放行。
    if (!scope && input.action === 'uninstall') {
      throw new Error('无法确定该技能的安装位置，请刷新列表后重试。')
    }
    return { name: safeIdentifier(item.name, 'Skill 名称'), scope }
  }

  /**
   * Codex 的外接工具启停：没有命令，交给 codex-extensions.ts 改用户那份 config.toml 里那条的 enabled（备份、排队、对账
   * 照旧），装没装 CLI 都一样。跟移除一样只认用户那份：项目里那几层和插件带的改不到，界面不给开关，这里兜底。
   */
  private async toggleCodexMcpServer(
    id: string | undefined,
    scope: ProviderExtensionScope | undefined,
    enabled: boolean,
  ): Promise<void> {
    const name = safeIdentifier(id, '扩展 ID')
    if (!this.setCodexMcpServerEnabled || (scope !== undefined && scope !== 'user')) {
      throw new Error('当前 Provider 不支持该原生操作')
    }
    await this.setCodexMcpServerEnabled(name, enabled)
  }

  /**
   * Claude Code、Grok CLI 没有导入技能的命令，技能就是技能文件夹里的一个文件夹：导入照 Codex 那样复制进它自己的
   * 技能文件夹，移除挪进星芒的回收站（codex-extensions.ts 同一套检查和复制，I8）。
   */
  private async mutateOwnSkill(
    provider: OwnSkillProvider,
    input: ProviderExtensionMutation,
    repositoryRoot: string | null,
    trashDirectory: string,
  ): Promise<void> {
    if (input.action === 'install') {
      if (input.scope !== undefined && input.scope !== 'user' && input.scope !== 'project') {
        throw new Error('当前 Provider 不支持该原生操作')
      }
      const source = resolveSkillImportSource(input.source ?? '')
      // 复制过程会递归创建技能目录，不能把用户已经移走的项目一起建回来。
      if (input.scope === 'project') resolveExtensionCwd(repositoryRoot, true)
      const root = ownSkillRoot(provider, this.homeDirectory, repositoryRoot, input.scope ?? 'user')
      if (!root) throw new Error('该项属于某个项目，请先选择该项目的文件夹后再操作。')
      await copySkillImport(source, root)
    } else if (input.action === 'uninstall') {
      if (!input.id || !path.isAbsolute(input.id)) throw new Error('Skill 路径必须是绝对路径')
      if (input.scope === 'project') resolveExtensionCwd(repositoryRoot, true)
      const requested = pathKey(path.resolve(input.id))
      // 只认这一刻真的列得出来的那份：列表之后被换成链接、搬走的，scanSkills 已经不列。
      const skills = await scanSkills(provider, this.homeDirectory, this.codexHome, repositoryRoot)
      const skill = skills.find((entry) => pathKey(entry.id) === requested)
      if (!skill || !inOwnSkillRoot(provider, skill.id, this.homeDirectory, repositoryRoot)) {
        throw new Error('Skill 路径不在受管目录中')
      }
      await moveSkillToTrash(skill.id, trashDirectory)
    } else {
      throw new Error('当前 Provider 不支持该原生操作')
    }
  }

  /**
   * 外接工具页「也装到别的工具」（同类对比 备选 5）：读出 Claude Code、Codex「我的（全局）」那份里这一条连接原样写的内容，
   * 交给别的工具的添加那条路。只在主进程里用：环境变量、请求头的值不回界面（见 mcp-copy.ts）。
   */
  async readUserMcpConnection(provider: ProviderId, name: string): Promise<ProviderMcpInstallConfiguration> {
    const id = safeIdentifier(name, 'MCP 名称')
    if (provider === 'claude') {
      const root = await readJsonFile(path.join(this.homeDirectory, '.claude.json'), MAX_CLAUDE_ROOT_CONFIG_BYTES)
      const servers = isRecord(root?.mcpServers) ? root.mcpServers : {}
      return mcpCopyConfig('claude', Object.hasOwn(servers, id) ? servers[id] : undefined)
    }
    if (provider === 'codex') return mcpCopyConfig('codex', readCodexMcpServerEntries(path.join(this.codexHome, 'config.toml')).get(id))
    throw new Error('星芒无法完整读取该工具的连接，请在目标工具中手动添加。')
  }

  /**
   * 跟添加那条命令在同一个目录里问 `grok mcp list --json`，要装进去的那一层已经有这个名字就不写。
   * 问不出来也不写：读不到当成没有，正是要防的那种覆盖。
   */
  private async assertGrokMcpNameFree(name: string, scope: string, cwd: string | undefined): Promise<void> {
    let listed: RawMcpServer[]
    try {
      listed = parseMcpJson(await this.invoke('grok', ['mcp', 'list', '--json'], {
        cwd,
        requireProject: scope !== 'user',
        maxOutputBytes: MAX_OUTPUT_BYTES,
      }))
    } catch (error) {
      if (error instanceof MissingProjectDirectoryError) throw error
      throw new Error(`${cliCatalog.grok.name} 的连接列表未能完整读取，本次未添加。请重新加载后重试。`)
    }
    if (listed.some((server) => server.name === name && (server.scope ?? 'user') === scope)) {
      throw new Error(mcpNameTakenOnWrite)
    }
  }

  async mutate(input: ProviderExtensionMutation): Promise<ProviderExtensionsSnapshot> {
    await this.applyMutation(input)
    return this.list(input.provider)
  }

  /** 1.0 技能页在一批操作结束后统一重读每个工具，单次改动不用再读一遍、查一遍更新。 */
  async applyMutation(input: ProviderExtensionMutation): Promise<void> {
    if (!providerIds.includes(input.provider)) throw new Error('未知的 Provider')
    if (input.expectedRepositoryRoot !== undefined && !sameRepositoryRoot(input.expectedRepositoryRoot, this.repositoryRoot)) {
      throw new Error('工作文件夹已更换，请重新加载后再操作。')
    }
    if (input.provider === 'codex' && input.kind === 'mcp' && (input.action === 'enable' || input.action === 'disable')) {
      return this.toggleCodexMcpServer(input.id, input.scope, input.action === 'enable')
    }
    // 选工作目录或保存设置会随时改写 this.repositoryRoot；一次操作从查找技能到
    // 执行命令必须落在同一个项目里，否则列表在 A 读、命令在 B 跑（#488）。
    const repositoryRoot = this.repositoryRoot
    if (input.kind === 'skill' && isOwnSkillProvider(input.provider) && this.skillTrashDirectory) {
      return this.mutateOwnSkill(input.provider, input, repositoryRoot, this.skillTrashDirectory)
    }
    const geminiSkill = await this.resolveGeminiSkill(input, repositoryRoot)
    const { argv, secrets } = this.mutationArgv(input, geminiSkill)
    const scope = geminiSkill ? geminiSkill.scope : input.scope
    const projectBound = input.provider === 'claude'
      || input.provider === 'gemini'
      || (input.provider === 'grok' && input.kind === 'mcp')
    // 这几家的 project / local / workspace 都是「命令在哪个项目里跑就改哪个项目」，
    // 不在项目目录里跑，CLI 会改错地方或者直接报找不到（#488）。Grok 的连接写的是
    // 命令所在目录的 .grok/config.toml，以前不带目录，就写进了星芒自己的启动目录（#1092）。
    const requireProject = projectBound && !!scope && scope !== 'user'
    const cwd = projectBound ? resolveExtensionCwd(repositoryRoot, requireProject) : undefined
    // Grok 加同名的连接会把那一层原来那条整条换掉，写之前再问它一遍（同 mcpNameTakenOnWrite）。Claude Code 遇到
    // 同名自己就拒绝（「MCP server … already exists in … config」）；Codex 的连接不走这里，在 codex-extensions.ts 里查。
    if (input.provider === 'grok' && input.kind === 'mcp' && input.action === 'install') {
      await this.assertGrokMcpNameFree(safeIdentifier(input.id, 'MCP 名称'), normalizeScope('grok', scope, 'mcp'), cwd)
    }
    try {
      if (input.provider === 'claude' && input.kind === 'plugin' && input.action === 'install') {
        await this.ensureClaudeOfficialMarketplace()
      }
      await this.invoke(input.provider, argv, {
        cwd,
        requireProject,
        timeoutMs: MUTATION_TIMEOUT_MS,
        maxOutputBytes: MAX_OUTPUT_BYTES,
        sensitiveValues: [...secrets, ...sourceCredentials(input.source), ...sourceCredentials(input.id)],
        ...(isNetworkBoundExtensionMutation(input)
          ? { extraEnvironment: await this.networkEnvironment() }
          : {}),
      })
    } catch (error) {
      throw withCommandOutput(error)
    }
  }
}
