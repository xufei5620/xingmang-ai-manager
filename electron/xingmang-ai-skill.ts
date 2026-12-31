import fs from 'node:fs'
import path from 'node:path'
import * as TOML from '@iarna/toml'
import { IMAGE_SKILL_GROUP_NAMES } from './ai-chat-protocol'
import { cliCatalog, managedCliKeyProfiles, providerIds, type ProviderId } from './catalog'
import { resolveManagedCliGroup, resolveMappedGroup, type AccountGroupHints } from './managed-cli-groups'
import { managedKeyDigest, sameManagedSkillKey, type ManagedSkillKeys, type ManagedSkillUsage, type StoredManagedCliKey } from './managed-cli-key-store'
import { NewApiSessionChangedError, type NewApiKnownCliKey } from './new-api-client'
import { RealmAccountError } from './realm-account'
import type { RelayBackendClient } from './relay-backend'
import { relayProviderBaseUrlEquals, relaySiteEndpointChoices, relaySiteEndpointIdForBaseUrl, relaySiteKnownOrigins } from './relay-sites'
import { rewriteJsonStrings } from './tool-route-rewrite'
import { editTomlArrayTableText, mutateCodexConfigToml } from './codex-config-toml'
import { syncCodexImagegenForAccount } from './codex-builtin-imagegen'
import type { AccountSwitchWrite } from './config-files'
import {
  assertNoReparseComponents,
  assertSafeDataFile,
  ensureSafeDataDirectory,
  localPathPresentSync,
  readSafeUtf8File,
  readSafeUtf8FileSync,
  removeSafeDataFile,
  renameWithTransientRetry,
  writeAtomicSafeUtf8File,
} from './safe-local-data'
import { isRecord } from './input-guards'
import { uiPageNames } from './ui-page-names'
import { isShippedXingmangAiSkillFile, xingmangAiSkillFileDigest as skillFileDigest } from './xingmang-ai-skill-history'

const MAX_CODEX_CONFIG_BYTES = 2 * 1024 * 1024

// 文件夹名就是技能名：Claude Code 按文件夹名叫它（/images），Codex 按 SKILL.md 里的 name，
// 两处必须一样。Grok 只认小写字母、数字和连字符，旧名在它那里显示成「ai」。
export const XINGMANG_AI_SKILL_DIRECTORY = 'images'
/**
 * 0.2.20 及以前的文件夹名。登录同步时原地改名成 images，密钥和客户改过的文件跟着走；
 * 客户自己已经有一个 images 时，那个技能目录下继续用旧名，不碰客户的。
 */
export const XINGMANG_AI_LEGACY_SKILL_DIRECTORY = '星芒AI'
export const XINGMANG_AI_SKILL_KEY_NAME = 'xingmang-ai'
export const XINGMANG_AI_DEFAULT_BASE_URL = 'https://xm.solov.cc'
export const XINGMANG_AI_CONFIG_FILE = 'config.json'
export const XINGMANG_AI_MANAGED_MANIFEST_FILE = '.xingmang-managed.json'
/** 放在 Codex config.toml 旁边，记这个技能现在的「关」是不是星芒替 ChatGPT 账号关的。 */
export const XINGMANG_AI_CODEX_SKILL_STATE_FILE = 'xingmang-ai-skill-state.json'

// Always install into ~/.agents/skills (Codex Desktop / Codex CLI / Gemini).
// Claude only sees its own home, and so did Grok before it also read
// ~/.agents (1.0.52 keeps one copy per name), so copy there too — but only if
// that tool home already exists. Creating ~/.claude or ~/.grok for a machine
// that never installed those CLIs is pointless and has aborted the whole
// sync with EPERM. Do not also write ~/.codex/skills or ~/.gemini/skills:
// those tabs already pick up ~/.agents and a second copy would duplicate.
export const XINGMANG_AI_SHARED_SKILL_ROOT = ['.agents', 'skills'] as const
export const XINGMANG_AI_OPTIONAL_SKILL_ROOTS = [
  ['.claude', 'skills'],
  ['.grok', 'skills'],
] as const
export const XINGMANG_AI_USER_SKILL_ROOTS = [
  XINGMANG_AI_SHARED_SKILL_ROOT,
  ...XINGMANG_AI_OPTIONAL_SKILL_ROOTS,
] as const

export const XINGMANG_AI_BUNDLED_FILES = [
  'SKILL.md',
  'references.md',
  path.join('scripts', 'generate.mjs'),
  // 图片服务只回图片链接时按链接取图用的（「星芒画图 skill 优化需求」C3），两个脚本回包里只有链接时才去读；读不到就说明
  // 「图片已生成，但下载失败」，不重画。
  path.join('scripts', 'image-download.mjs'),
  // 画图工具做预览图用的，mcp-server.mjs 用到时才去读它；读不到只是没有预览，图照样存成文件。
  path.join('scripts', 'image-preview.mjs'),
  // 改图的参考图上传前缩小要解 JPEG，用的是开源库 jpeg-js 0.4.4 的解码器，原样没改（yoyo 2026-12-02 回「这些都按照建议」，建议的是带现成的开源解码库），
  // 许可随它一起放进客户的技能文件夹。怎么核对它没被改过见 docs/NATIVE-IMAGE-MCP.md「随技能带的第三方代码」。
  path.join('scripts', 'jpeg-js-LICENSE.txt'),
  path.join('scripts', 'jpeg-js-decoder.cjs'),
  path.join('scripts', 'mcp-server.mjs'),
  // 改图的参考图上传前先缩小、缩不了的按上游的限制先查、上传太慢就中断（「星芒画图 skill 优化需求」B2），两个脚本带了
  // 参考图才去读 reference-images.mjs，它再起一个进程跑 reference-shrink.mjs；读不到就照旧原样上传，只留单张 20MB。
  path.join('scripts', 'reference-images.mjs'),
  path.join('scripts', 'reference-shrink.mjs'),
] as const

/**
 * 没有画图工具时 AI 在终端里跑脚本，以前要它自己找 node：电脑上没装 Node.js、或者 node 不在它那个终端的 PATH 里
 * 就跑不起来（「星芒画图 skill 优化需求」B1）。这两个文件不随包带，登录同步时按这台电脑找到的 Node 现写：
 * macOS、Linux 是一个 sh 启动入口，Windows 只留一份 Node 的完整路径。
 *
 * Windows deliberately gets no run.cmd. A batch file re-parses its arguments as command text: a prompt such as
 * `a sign saying "R&D"` breaks out of its quotes and the rest runs as a command. Once the customer has allowed
 * this launcher to run outside the command sandbox, that would be command execution driven by prompt text.
 * node.exe started directly takes its arguments as an argv array, so the AI is handed the path instead.
 */
export const XINGMANG_AI_LAUNCHER_FILE = path.join('scripts', 'run')
export const XINGMANG_AI_NODE_PATH_FILE = path.join('scripts', 'node-path.txt')
const XINGMANG_AI_GENERATED_SCRIPT_FILES = [XINGMANG_AI_LAUNCHER_FILE, XINGMANG_AI_NODE_PATH_FILE] as const

export interface XingmangAiSkillConfig {
  baseUrl: string
  group: string
  /** 画图默认用的 OpenAI 图片模型，登录同步时按当前账号两把 Key 实际能用的挑；缺省 = gpt-image-2。 */
  model?: string
  /**
   * 默认模型这次没画出来时依次换的，只列账号列表里有的（不含 model 本身），可以是空数组 = 不换。
   * 缺省 = 老版本写的配置，脚本照旧退到 gpt-image-2。
   */
  fallbackModels?: string[]
  keyId?: number
  keyName?: string
  apiKey?: string
  codexGroup?: string
  codexKeyId?: number
  codexKeyName?: string
  codexApiKey?: string
  /**
   * 写这份配置的管理工具版本号（「星芒画图 skill 优化需求」E1）。两个画图脚本放进请求的 User-Agent，服务端才分得清请求是
   * 哪个脚本、哪一版发的。缺省 = 老版本写的配置，脚本写 unknown。
   */
  clientVersion?: string
  /**
   * 当前账号在站上没有能出图的分组（只有历史账号会写）。两个画图脚本见到它就直接说「当前账号暂不支持」，
   * 不再叫客户去登录：他明明登着。这时配置里一把 Key 都没有。缺省 = 照旧按 Key 判断。
   */
  unsupported?: boolean
}

export interface XingmangAiSkillInstallResult {
  installed: number
  warnings: string[]
  /** 这一轮装完还没跟上这一版的那几份（客户改过，没有自动换掉）；缺省 = 没有。 */
  staleCopies?: XingmangAiSkillStaleCopy[]
}

/**
 * 一份没跟上这一版的画图技能（「星芒画图 skill 优化需求」A3）。modified = 正在用的那份里有客户改过的文件，
 * 没换成新版；duplicate = 新的一份已经装好，旁边还留着客户改过的旧名文件夹，AI 工具里两份并排。
 */
export interface XingmangAiSkillStaleCopy {
  directory: string
  kind: 'modified' | 'duplicate'
  /** modified 时是没换成新版的那几个文件（正斜杠）；duplicate 时为空。 */
  files: string[]
}

export interface XingmangAiSkillSyncResult {
  ready: boolean
  group?: string
  installed: number
  configured?: number
  reason?: string
  directoryWarnings?: string[]
  /**
   * 星芒画图没登记上的原始原因（不带「images 工具未登记」前缀，也已并在 directoryWarnings 里进日志）。
   * 单独留一份，是让界面能换成客户看得懂的一句话；缺省 = 登记成功或这次没登记。
   */
  imageMcpWarnings?: string[]
  /**
   * 这一次同步才登记上星芒画图的那几家工具（原来没有这一条）。首页据此说一句「画图工具已安装至…」
   * （「星芒画图 skill 优化需求」A4）。缺省 = 这次没有新登记的。
   */
  imageMcpRegistered?: ProviderId[]
  /** 同 XingmangAiSkillInstallResult.staleCopies；不算进 directoryWarnings（那里只放没做成的事）。缺省 = 没有。 */
  staleCopies?: XingmangAiSkillStaleCopy[]
  /**
   * 当前账号在站上没有能出图的分组，技能配置写成了「暂不支持」（只有历史账号）。这不是出错：首页不提，
   * 客户在 AI 工具里叫它画图时由脚本说。缺省 = 不是这种情况。
   */
  unsupported?: boolean
}

/** syncImageMcp 交回来的：没登记上的原因，和这一次才登记上的那几家。只回一个数组时就是原因，没有新登记的。 */
export interface XingmangImageMcpReport {
  warnings: string[]
  registered?: readonly ProviderId[]
}

/** main.ts 找不到 node 时 syncImageMcp 返回的那一句；没装好运行环境再重试也没用，界面也要换一种说法。 */
export const XINGMANG_IMAGE_MCP_NO_NODE_WARNING = '这台电脑上没有找到 Node.js'

const IMAGE_MCP_RETRY_DELAY_MS = 1500

type SkillAccountService = Pick<RelayBackendClient, 'getSessionState' | 'listUsableGroups' | 'provisionCliKey'>
  & Partial<Pick<RelayBackendClient, 'getSessionRevision' | 'getActiveSiteId'>>

/**
 * 本机加密的托管 Key 缓存（managed-cli-key-store.ts）里技能用得上的几样：工具那几把，加上技能上次记下的两把。
 */
export interface XingmangAiSkillKeyStore {
  read(userId: number): Promise<readonly StoredManagedCliKey[]>
  getSiteId?: () => string
  readSkillKeys?: (userId: number) => Promise<ManagedSkillKeys | undefined>
  saveSkillKeys?: (userId: number, keys: ManagedSkillKeys) => Promise<void>
}

export interface XingmangAiSkillSyncOptions {
  accountService: SkillAccountService
  bundledRoot: string
  userHome: string
  baseUrl?: string
  officialCodex?: boolean
  codexHome?: string
  /** 同 XingmangAiSkillInstallOptions 的那一项。 */
  serializeConfigWrite?: XingmangAiSkillInstallOptions['serializeConfigWrite']
  /**
   * Registers the 星芒画图 MCP tool once a skill directory holds both the fresh
   * config and the bundled server script. Returns warnings to surface in the log,
   * optionally with the tools it registered for the first time.
   */
  syncImageMcp?: (input: { skillDirectory: string; officialCodex: boolean }) => Promise<string[] | XingmangImageMcpReport>
  /** 第一次登记失败后隔多久自动再试一次；缺省 1.5 秒，测试传 0。 */
  imageMcpRetryDelayMs?: number
  /**
   * 找一份能跑画图脚本的 Node（电脑上装的，没有就用 Codex 桌面端自带的），找不到返回 null。给了它，
   * 每个写好配置的技能文件夹里就按它写启动入口（见 XINGMANG_AI_LAUNCHER_FILE）。缺省 = 不写。
   */
  resolveScriptNode?: () => Promise<string | null>
  /** 启动入口按哪个系统的写法写；缺省 = 这台电脑，测试才传。 */
  platform?: NodeJS.Platform
  /**
   * 查这把 Key 在站上能用哪些模型（GET /v1/models），用来挑画图默认的 OpenAI 图片模型。
   * 缺省 = 不查，config.json 不写 model，画图照旧用 gpt-image-2。
   */
  fetchAvailableModels?: (apiKey: string) => Promise<string[]>
  /** 管理工具自己的版本号，写进 config.json 的 clientVersion；缺省 = 不写。 */
  clientVersion?: string
  /**
   * 服务状态文件里的分组对照（managed-cli-groups.ts）。画图和 Codex 两把 Key 放哪个分组先看它，
   * 站上改了本名也跟得上；缺省或读不到 = 照旧按名单和名字里的词认。
   */
  loadAccountGroupHints?: () => Promise<AccountGroupHints | null>
  /**
   * 本机加密的托管 Key 缓存。有它时，服务端这次挑出来复用的正好是这台电脑已经知道明文的那把，就不再取一次明文：
   * 取明文跟登录、续登录共用按出口 IP 的严格限流（20 分钟 20 次），以前每次开机都取，同一个出口 IP 后面几台
   * 电脑一起开机就能把别人的登录挤掉（0.2.24 深查 R1）。缺省 = 每次照旧取。
   */
  keyStore?: XingmangAiSkillKeyStore
}

export interface XingmangAiSkillInstallOptions {
  officialCodex?: boolean
  codexHome?: string
  /**
   * 改 Codex config.toml 里技能开关那一下排进保存配置那一队（system-service 的
   * serializeToolConfigWrite，#1061 第 1 条）。缺省 = 直接改。
   */
  serializeConfigWrite?: <T>(operation: () => Promise<T>) => Promise<T>
  /**
   * 把老的「星芒AI」文件夹改名成 images。只有登录同步打开它：改完紧接着要把画图工具的登记换到
   * 新位置，开机那次装文件后面没有这一步，改了名画图工具就找不到脚本。缺省 = 不改名，老文件夹照旧用。
   */
  renameLegacyDirectory?: boolean
}

export function resolveXingmangAiBundledSkillRoot(
  appPath: string,
  options: { packaged?: boolean; resourcesPath?: string } = {},
): string {
  const candidates: string[] = []
  if (options.packaged && options.resourcesPath) {
    candidates.push(path.join(path.resolve(options.resourcesPath), 'bundled-skills', 'xingmang-ai'))
  }
  candidates.push(path.join(path.resolve(appPath), 'bundled-skills', 'xingmang-ai'))
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(path.join(candidate, 'SKILL.md'))) return candidate
    } catch {
      // Packaged asar or a missing extraResources copy should not abort lookup.
    }
  }
  return candidates[0]
}

function resolveXingmangAiSkillRoots(userHome: string): string[] {
  const home = path.resolve(userHome)
  const roots = [path.join(home, ...XINGMANG_AI_SHARED_SKILL_ROOT)]
  for (const segments of XINGMANG_AI_OPTIONAL_SKILL_ROOTS) {
    if (!isExistingDirectory(path.join(home, segments[0]))) continue
    roots.push(path.join(home, ...segments))
  }
  return roots
}

/**
 * 一个技能目录（如 ~/.agents/skills）下现在用哪个文件夹：images 是我们装的（有清单）就用它；
 * 被别的东西占了就用旧名；老文件夹还没改名就先照旧用它，等登录同步改名；都没有就新装成 images。
 */
export function resolveXingmangAiSkillDirectoryInRoot(skillRoot: string): string {
  const current = path.join(skillRoot, XINGMANG_AI_SKILL_DIRECTORY)
  const legacy = path.join(skillRoot, XINGMANG_AI_LEGACY_SKILL_DIRECTORY)
  if (isOwnedSkillDirectory(current)) return current
  if (pathEntryExists(current) || isExistingDirectory(legacy)) return legacy
  return current
}

export function resolveXingmangAiSkillDirectories(userHome: string): string[] {
  return resolveXingmangAiSkillRoots(userHome).map(resolveXingmangAiSkillDirectoryInRoot)
}

export function resolveXingmangAiCodexSkillPath(userHome: string): string {
  return path.join(
    resolveXingmangAiSkillDirectoryInRoot(path.join(path.resolve(userHome), ...XINGMANG_AI_SHARED_SKILL_ROOT)),
    'SKILL.md',
  )
}

// 只认清单：客户自己建的 images 不会有它。新建的文件夹装文件前先写上清单，改名时清单跟着老文件夹走，
// 所以中途失败也不会把自己装的认成客户的、再在旧名下装出第二份。
function isOwnedSkillDirectory(directory: string): boolean {
  return isExistingDirectory(directory) && bundledSkillFileExists(path.join(directory, XINGMANG_AI_MANAGED_MANIFEST_FILE))
}

function pathEntryExists(entry: string): boolean {
  try {
    fs.lstatSync(entry)
    return true
  } catch (error) {
    // 看不清的按占着算：宁可这次照旧用旧名，也不往说不准是谁的地方装。
    return (error as NodeJS.ErrnoException).code !== 'ENOENT'
  }
}

function normalizedSkillPathKey(value: string): string {
  const resolved = path.resolve(value)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

/**
 * Codex [[skills.config]] 里算作这个技能的路径。已经改名成 images 时，改名前写的「星芒AI」那条也算：
 * 备份页恢复出来的老配置里只有那一条，认不出来就会把客户自己的关当成没关。
 */
function codexSkillPathKeys(skillPath: string): Set<string> {
  const keys = new Set([normalizedSkillPathKey(skillPath)])
  const legacyPath = legacyCodexSkillPath(skillPath)
  if (legacyPath) keys.add(normalizedSkillPathKey(legacyPath))
  return keys
}

function legacyCodexSkillPath(skillPath: string): string | null {
  const directory = path.dirname(path.resolve(skillPath))
  if (path.basename(directory) !== XINGMANG_AI_SKILL_DIRECTORY) return null
  return path.join(path.dirname(directory), XINGMANG_AI_LEGACY_SKILL_DIRECTORY, 'SKILL.md')
}

/**
 * 把改名前的那几条换成新位置，同一个技能已经有新位置的条目时旧的直接去掉。只在已经叫 images 时换：
 * 用着旧名时的 images 是客户自己的技能，它的开关不归我们。返回是否改动。
 */
export function moveLegacyXingmangAiSkillCodexEntries(config: Record<string, unknown>, skillPath: string): boolean {
  const legacyPath = legacyCodexSkillPath(skillPath)
  const skills = config.skills
  if (!legacyPath || !isRecord(skills) || !Array.isArray(skills.config)) return false
  const legacyKey = normalizedSkillPathKey(legacyPath)
  const currentKey = normalizedSkillPathKey(skillPath)
  const hasCurrent = skills.config.some((entry) => (
    isRecord(entry) && typeof entry.path === 'string' && normalizedSkillPathKey(entry.path) === currentKey
  ))
  let changed = false
  const kept: unknown[] = []
  for (const entry of skills.config) {
    if (isRecord(entry) && typeof entry.path === 'string' && normalizedSkillPathKey(entry.path) === legacyKey) {
      changed = true
      if (hasCurrent) continue
      entry.path = path.resolve(skillPath)
    }
    kept.push(entry)
  }
  if (changed) skills.config = kept
  return changed
}

/**
 * Codex Desktop / CLI 只认 ~/.codex/config.toml 的 [[skills.config]]。
 * ChatGPT 账号下星芒 Key 无效，必须显式关掉；切回星芒中转时只打开星芒自己关的那一次
 * （谁关的见 syncXingmangAiSkillCodexAvailability 的记录）。
 * 默认无条目 = 开启，所以关掉时一定要写出 enabled = false。同一个技能写了好几条时一起改：
 * 只改第一条，判断「关着没有」时看到的和改完的就对不上。
 */
export function applyXingmangAiSkillEnabledFlag(
  config: Record<string, unknown>,
  skillPath: string,
  enabled: boolean,
): boolean {
  const resolvedPath = path.resolve(skillPath)
  const key = normalizedSkillPathKey(resolvedPath)
  if (config.skills !== undefined && !isRecord(config.skills)) {
    throw new Error('Codex config.toml 的 skills 配置格式无效')
  }
  const skills = isRecord(config.skills) ? config.skills : {}
  if (skills.config !== undefined && !Array.isArray(skills.config)) {
    throw new Error('Codex config.toml 的 skills.config 配置格式无效')
  }
  config.skills = skills
  skills.config ??= []
  const entries = skills.config as unknown[]
  const existing = entries.filter((entry): entry is Record<string, unknown> => (
    isRecord(entry)
    && typeof entry.path === 'string'
    && normalizedSkillPathKey(entry.path) === key
  ))
  if (existing.length > 0) {
    let changed = false
    for (const entry of existing) {
      if (entry.enabled === enabled) continue
      entry.enabled = enabled
      changed = true
    }
    return changed
  }
  if (enabled) return false
  entries.push({ path: resolvedPath, enabled })
  return true
}

function isXingmangAiSkillTurnedOff(config: Record<string, unknown>, skillPath: string): boolean {
  const skills = config.skills
  if (!isRecord(skills) || !Array.isArray(skills.config)) return false
  const keys = codexSkillPathKeys(skillPath)
  return skills.config.some((entry) => (
    isRecord(entry)
    && typeof entry.path === 'string'
    && keys.has(normalizedSkillPathKey(entry.path))
    && entry.enabled === false
  ))
}

// 星芒存的那两份 Codex 配置，就是 config-files.ts 的 codexRelayConfigSnapshotName、
// codexChatGptConfigSnapshotName。那边经 xingmang-ai-mcp.ts 引用了本文件，这里再引用回去会成环，
// 所以抄一份名字；名字对不上时，测试里真切换的那几条和改名那条会红。
const CODEX_RELAY_CONFIG_SNAPSHOT_FILE = 'xingmang-config-relay.toml'
const CODEX_RELAY_CONFIG_SNAPSHOT_LABEL = '已保存的星芒 Codex 配置'
const CODEX_CHATGPT_CONFIG_SNAPSHOT_FILE = 'xingmang-config-chatgpt.toml'
const CODEX_CHATGPT_CONFIG_SNAPSHOT_LABEL = '已保存的 ChatGPT Codex 配置'

/**
 * 文件夹改名后，Codex 里改名前写的开关条目跟着换到新位置（正在用的和存着的两份都换，切换时会整份换回来）：
 * 不然客户在 Codex 里关掉的、星芒替 ChatGPT 账号关的，改名后都悄悄变回开着。读不懂的不替它改。
 */
function moveLegacyCodexSkillEntriesInFiles(codexHome: string, configPath: string, skillPath: string, switchWrite?: AccountSwitchWrite): void {
  if (!legacyCodexSkillPath(skillPath)) return
  const files: Array<[string, string]> = [
    [configPath, 'Codex config.toml'],
    [path.join(codexHome, CODEX_RELAY_CONFIG_SNAPSHOT_FILE), CODEX_RELAY_CONFIG_SNAPSHOT_LABEL],
    [path.join(codexHome, CODEX_CHATGPT_CONFIG_SNAPSHOT_FILE), CODEX_CHATGPT_CONFIG_SNAPSHOT_LABEL],
  ]
  for (const [filePath, label] of files) {
    mutateCodexConfigToml(filePath, {
      switchWrite: filePath === configPath ? switchWrite : undefined,
      label,
      unreadable: 'skip',
      mutate: (config) => moveLegacyXingmangAiSkillCodexEntries(config, skillPath),
      editText: (source, before, after) => editTomlArrayTableText(source, ['skills', 'config'], before, after),
    })
  }
}

// 客户自己在 Codex 里关掉的技能，以前每次打开星芒、保存配置、切回星芒都被打开（#834 F07）：
// 光看 config.toml 分不清这个「关」是谁的。Codex 的星芒配置和 ChatGPT 配置是两份，切换时整份
// 换回来（config-files.ts 的 createCodexRelayConfigPlans / createCodexOfficialConfigPlans）。
// 星芒的关只写进 ChatGPT 配置，只有一种情况会跟到星芒这边：还没存过星芒配置，切回星芒时把
// ChatGPT 配置整份带过去。所以在 ChatGPT 账号下关技能时记一笔「切回星芒时配置里的关是不是
// 这里星芒关的」，切回星芒时只打开记着的那一个：
//   true  = 是，切回星芒时打开；
//   false = 不是，星芒配置里的关都是客户自己的，不动；
//   null  = 还没有记录（以前的版本留下的配置）。以前的版本在星芒下每次都强行开，所以星芒下的
//           关算客户的；ChatGPT 账号下的关和新关的一样，看存着的那份星芒配置来定。
async function readXingmangAiSkillOffRecord(statePath: string): Promise<boolean | null> {
  const raw = await readSafeUtf8File(statePath, '星芒AI Skill 开关记录', 1024)
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as unknown
    return isRecord(parsed) && parsed.version === 1 && typeof parsed.offByXingmang === 'boolean'
      ? parsed.offByXingmang
      : null
  } catch {
    return null
  }
}

async function writeXingmangAiSkillOffRecord(statePath: string, offByXingmang: boolean): Promise<void> {
  ensureSafeDataDirectory(path.dirname(statePath), 'Codex 配置目录')
  await writeAtomicSafeUtf8File(
    statePath,
    `${JSON.stringify({ version: 1, offByXingmang })}\n`,
    '星芒AI Skill 开关记录',
  )
}

// 读、改、写、备份交给 codex-config-toml.ts（#1068）：从读到写是同步的，这段时间里别处（保存配置、
// 扩展页、桌面端语言）刚写进去的改动不会被这里整份盖掉；只动 [[skills.config]] 那几行，客户写的
// 注释留着。
function setCodexSkillEnabled(configPath: string, skillPath: string, enabled: boolean, switchWrite?: AccountSwitchWrite): boolean {
  return mutateCodexConfigToml(configPath, {
    switchWrite,
    label: 'Codex config.toml',
    unreadable: 'Codex config.toml 无法解析，未修改星芒AI Skill 开关',
    createIfMissing: true,
    mutate: (config) => applyXingmangAiSkillEnabledFlag(config, skillPath, enabled),
    editText: (source, before, after) => editTomlArrayTableText(source, ['skills', 'config'], before, after),
  }).changed
}

/**
 * 切回星芒时拿回来的那份星芒配置里，技能是不是已经关着。那份是离开星芒时照原样存的，里面的
 * 关只会是客户自己的。还没有这份时，切回星芒会把现在这份 ChatGPT 配置整份带过去，带过去的关
 * 就是这里星芒关的。读不了、读不懂按「关着」算：宁可以后少打开一次，也不把客户的关打开。
 */
async function relaySnapshotHasSkillOff(codexHome: string, skillPath: string): Promise<boolean> {
  let text: string | null
  try {
    text = await readSafeUtf8File(
      path.join(codexHome, CODEX_RELAY_CONFIG_SNAPSHOT_FILE),
      CODEX_RELAY_CONFIG_SNAPSHOT_LABEL,
      MAX_CODEX_CONFIG_BYTES,
    )
  } catch {
    return true
  }
  if (!text?.trim()) return false
  try {
    return isXingmangAiSkillTurnedOff(TOML.parse(text), skillPath)
  } catch {
    return true
  }
}

/**
 * 星芒配置刚从 ChatGPT 配置整份带过来时，存下的那份和 config.toml 一模一样，也带着星芒的关。
 * 只开 config.toml 的话，切换没成功、回滚（只还原 config.toml）以后再切过来，拿回来的还是
 * 那份带着关的，到那时就认不出它是星芒的了。
 */
function turnOnSkillInRelaySnapshot(codexHome: string, skillPath: string): void {
  mutateCodexConfigToml(path.join(codexHome, CODEX_RELAY_CONFIG_SNAPSHOT_FILE), {
    label: CODEX_RELAY_CONFIG_SNAPSHOT_LABEL,
    // 读不懂的那份切回星芒时也用不上（会让客户重置），不替它改。
    unreadable: 'skip',
    mutate: (config) => isXingmangAiSkillTurnedOff(config, skillPath)
      && applyXingmangAiSkillEnabledFlag(config, skillPath, true),
    editText: (source, before, after) => editTomlArrayTableText(source, ['skills', 'config'], before, after),
  })
}

export async function syncXingmangAiSkillCodexAvailability(options: {
  userHome: string
  officialCodex: boolean
  configPath?: string
  switchWrite?: AccountSwitchWrite
}): Promise<{ changed: boolean; enabled: boolean }> {
  const skillPath = resolveXingmangAiCodexSkillPath(options.userHome)
  const configPath = path.resolve(options.configPath ?? path.join(options.userHome, '.codex', 'config.toml'))
  moveLegacyCodexSkillEntriesInFiles(path.dirname(configPath), configPath, skillPath, options.switchWrite)
  const existing = await readSafeUtf8File(configPath, 'Codex config.toml', MAX_CODEX_CONFIG_BYTES)
  if (existing === null && !options.officialCodex) return { changed: false, enabled: true }

  let parsed: Record<string, unknown> = {}
  if (existing !== null && existing.trim()) {
    try {
      parsed = TOML.parse(existing)
    } catch {
      throw new Error('Codex config.toml 无法解析，未修改星芒AI Skill 开关')
    }
  }
  const codexHome = path.dirname(configPath)
  const statePath = path.join(codexHome, XINGMANG_AI_CODEX_SKILL_STATE_FILE)
  const offByXingmang = await readXingmangAiSkillOffRecord(statePath)
  const turnedOff = isXingmangAiSkillTurnedOff(parsed, skillPath)

  if (options.officialCodex) {
    // 已经关着、也记过切回星芒时开不开，就什么都不动。
    if (turnedOff && offByXingmang !== null) return { changed: false, enabled: false }
    // 已经记着要打开的不改：上次在星芒下没打开成（config.toml 写不进去），离开时那个关会被
    // 原样存进那份星芒配置，看那份就会把它当成客户的。
    const reopenOnReturn = offByXingmang === true || !await relaySnapshotHasSkillOff(codexHome, skillPath)
    if (turnedOff) {
      // 以前的版本关的，没有记录，补上。
      await writeXingmangAiSkillOffRecord(statePath, reopenOnReturn)
      return { changed: false, enabled: false }
    }
    // 先在读出来的这份上试一遍：skills 写得不对时在这里就报错，记录还没动。真写的时候再读一遍，
    // 上面等着读记录、读存着的星芒配置那一会儿，别处可能刚改过 config.toml。
    applyXingmangAiSkillEnabledFlag(parsed, skillPath, false)
    await writeXingmangAiSkillOffRecord(statePath, reopenOnReturn)
    const changed = setCodexSkillEnabled(configPath, skillPath, false, options.switchWrite)
    return { changed, enabled: false }
  }

  if (turnedOff && offByXingmang === true) {
    applyXingmangAiSkillEnabledFlag(parsed, skillPath, true)
    // 先开存着的那份、再开 config.toml、最后改记录：中途失败时 config.toml 还关着、记录还在，
    // 下次照样两份都开。
    turnOnSkillInRelaySnapshot(codexHome, skillPath)
    const changed = setCodexSkillEnabled(configPath, skillPath, true, options.switchWrite)
    await writeXingmangAiSkillOffRecord(statePath, false)
    return { changed, enabled: true }
  }
  // 其余的关都是客户自己的，不动。
  if (offByXingmang !== false) await writeXingmangAiSkillOffRecord(statePath, false)
  return { changed: false, enabled: !turnedOff }
}

/**
 * 选着 ChatGPT 账号时在备份页恢复了一份星芒配置，里面技能关着：这个关是客户自己的（#834 F07）。
 * 记录里的「切回星芒时打开」说的是 ChatGPT 配置里星芒关的那一个，可 config.toml 已经换成恢复
 * 出来的这份，改用当前账号时会原样拿它当星芒配置；记录不跟着备份恢复，不在这里改掉，就会把
 * 客户的关打开一次。切换失败的回滚不走这里：它恢复的是切换前那一刻，记录本来就对得上。
 * 返回是否改了记录。
 */
export async function adoptRestoredXingmangAiSkillOff(options: {
  userHome: string
  officialCodex: boolean
  configPath: string
  isXingmangConfig: (config: Record<string, unknown>) => boolean
}): Promise<boolean> {
  // 在星芒下记着要打开，说明上次没打开成：那个关多半就在恢复出来的这份里，照旧打开。
  if (!options.officialCodex) return false
  const configPath = path.resolve(options.configPath)
  const statePath = path.join(path.dirname(configPath), XINGMANG_AI_CODEX_SKILL_STATE_FILE)
  if (await readXingmangAiSkillOffRecord(statePath) !== true) return false
  const text = await readSafeUtf8File(configPath, 'Codex config.toml', MAX_CODEX_CONFIG_BYTES)
  if (!text?.trim()) return false
  let parsed: Record<string, unknown>
  try {
    parsed = TOML.parse(text)
  } catch {
    // 读不懂的这份改用当前账号时不会原样用（只能重置成不带这个关的模板），记录留着也打不开谁的关。
    return false
  }
  if (!options.isXingmangConfig(parsed)) return false
  if (!isXingmangAiSkillTurnedOff(parsed, resolveXingmangAiCodexSkillPath(options.userHome))) return false
  await writeXingmangAiSkillOffRecord(statePath, false)
  return true
}

async function applyXingmangAiSkillCodexAvailabilitySafely(
  userHome: string,
  options: XingmangAiSkillInstallOptions,
  warnings: string[],
): Promise<void> {
  const officialCodex = options.officialCodex
  if (typeof officialCodex !== 'boolean') return
  const sync = () => syncXingmangAiSkillCodexAvailability({
    userHome,
    officialCodex,
    configPath: options.codexHome ? path.join(options.codexHome, 'config.toml') : undefined,
  })
  try {
    await (options.serializeConfigWrite ? options.serializeConfigWrite(sync) : sync())
  } catch (error) {
    warnings.push(directoryFailureMessage(error))
  }
  // 用当前账号时关掉 Codex 自带的 imagegen，AI 才会用这个技能（codex-builtin-imagegen.ts）。
  const imagegen = () => syncCodexImagegenForAccount({
    codexHome: options.codexHome ?? path.join(userHome, '.codex'),
    officialCodex,
  })
  try {
    await (options.serializeConfigWrite ? options.serializeConfigWrite(imagegen) : imagegen())
  } catch {
    // 尽力而为，不进提示：客户在这里什么也做不了，下次登录同步再试。
  }
}

function isExistingDirectory(directory: string): boolean {
  try {
    const stats = fs.lstatSync(directory)
    return stats.isDirectory() && !stats.isSymbolicLink()
  } catch {
    return false
  }
}

/** 早期版本装进 Codex、Gemini 自己技能目录的那份，只叫过旧名。 */
function earlyXingmangAiSkillDirectories(userHome: string): string[] {
  const home = path.resolve(userHome)
  return ([['.codex', 'skills'], ['.gemini', 'skills']] as const)
    .map((segments) => path.join(home, ...segments, XINGMANG_AI_LEGACY_SKILL_DIRECTORY))
}

// 删除前的核对和卸载都要逐个看固定位置，不能用安装时挑出的一份代替其他副本。
function allXingmangAiSkillDirectories(userHome: string): Set<string> {
  const home = path.resolve(userHome)
  return new Set([
    ...XINGMANG_AI_USER_SKILL_ROOTS.flatMap((segments) => [XINGMANG_AI_SKILL_DIRECTORY, XINGMANG_AI_LEGACY_SKILL_DIRECTORY]
      .map((name) => path.join(home, ...segments, name))),
    ...earlyXingmangAiSkillDirectories(home),
  ])
}

function discoverExistingXingmangAiSkillDirectories(userHome: string): string[] {
  const known = new Set(resolveXingmangAiSkillDirectories(userHome).map((directory) => path.resolve(directory)))
  const candidates = [
    // 已经改名成 images、旧名文件夹却还在（客户改过里面的文件，没删）：密钥照样跟着刷新，退出登录照样清掉。
    ...resolveXingmangAiSkillRoots(userHome).map((root) => path.join(root, XINGMANG_AI_LEGACY_SKILL_DIRECTORY)),
    ...earlyXingmangAiSkillDirectories(userHome),
  ]
  return candidates.filter((directory) => !known.has(directory) && (
    bundledSkillFileExists(path.join(directory, 'SKILL.md'))
    || bundledSkillFileExists(path.join(directory, XINGMANG_AI_CONFIG_FILE))
  ))
}

function skillDirectoriesForConfig(userHome: string): string[] {
  return [...resolveXingmangAiSkillDirectories(userHome), ...discoverExistingXingmangAiSkillDirectories(userHome)]
    .filter((directory) => (
      bundledSkillFileExists(path.join(directory, 'SKILL.md'))
      || bundledSkillFileExists(path.join(directory, XINGMANG_AI_CONFIG_FILE))
    ))
}

function directoryFailureMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

const IMAGE_SKILL_GROUP_NAME_PATTERNS = [
  /图片.*中转/i,
  /生图/,
]
const LEGACY_IMAGE_SKILL_GROUP_ALIASES = ['openai'] as const

export function selectImageSkillGroup(groups: readonly { name: string }[]): string | null {
  const names = groups.map((entry) => entry.name.trim()).filter(Boolean)
  const exact = new Set(names)
  for (const candidate of IMAGE_SKILL_GROUP_NAMES) {
    if (exact.has(candidate)) return candidate
  }
  for (const candidate of LEGACY_IMAGE_SKILL_GROUP_ALIASES) {
    if (exact.has(candidate)) return candidate
  }
  for (const name of names) {
    if (/视频/.test(name)) continue
    if (IMAGE_SKILL_GROUP_NAME_PATTERNS.some((pattern) => pattern.test(name))) return name
  }
  return null
}

/**
 * 历史账号那套后端（Sub2API）出图的分组。分组名跟星芒账号是两份：画布给历史账号默认用的就是 GPT-image2
 * （canvas-v2 的 sub2ApiCanvasMediaPreferences，2026-12-13 服务端实测生成、改图都通）。Sub2API 只让接 OpenAI（或 Grok）
 * 上游、后台勾了「允许图片生成」的分组出图（接 Gemini 的分组图片接口直接 404，Grok 那边眼下没有出图的账号），
 * 画图脚本默认用 OpenAI 的图片模型，所以名单外只认接 OpenAI 上游、名字一看就是出图的那一个。
 */
export const HISTORY_IMAGE_SKILL_GROUP_NAMES = ['GPT-image2'] as const
const HISTORY_IMAGE_SKILL_GROUP_NAME_PATTERN = /image|图片|生图|画图|绘图/i

export function selectHistoryImageSkillGroup(groups: readonly { name: string; platform?: string }[]): string | null {
  const named = groups.map((entry) => ({ name: entry.name.trim(), platform: entry.platform?.trim().toLowerCase() ?? '' }))
    .filter((entry) => entry.name)
  // 同名的两个分组分不清该签哪个（签 Key 那头也会拒），名单里的名字只认唯一的那个。
  for (const candidate of HISTORY_IMAGE_SKILL_GROUP_NAMES) {
    if (named.filter((entry) => entry.name === candidate).length === 1) return candidate
  }
  const detected = named.filter((entry) => (
    entry.platform === 'openai'
    && HISTORY_IMAGE_SKILL_GROUP_NAME_PATTERN.test(entry.name)
    && !/视频|video/i.test(entry.name)
  ))
  // 认到多个就不猜：签错分组是把钱扣到客户没想用的地方。
  return detected.length === 1 ? detected[0].name : null
}

// 星芒AI 技能和画图工具默认只用 OpenAI 的图片模型。站上开了新的就用新的，没开就往下退；
// 只按当前账号的 Key 实际查得到的模型挑，不猜。sunburst 慢、偏精修，不当首选，flare 和 gpt-image-2 都没有时才轮到。
// 这个顺序跟 AI 对话（ai-chat-protocol.ts 的图片分组次序、chat/state.ts 的 DEFAULT_IMAGE_MODELS）一致，测试钉住。
export const XINGMANG_AI_DEFAULT_IMAGE_MODEL = 'gpt-image-2'
export const XINGMANG_AI_IMAGE_MODEL_PREFERENCE = ['gpt-image-2.6-flare', 'gpt-image-2.5-flare', XINGMANG_AI_DEFAULT_IMAGE_MODEL] as const
export const XINGMANG_AI_IMAGE_MODEL_FALLBACKS = ['gpt-image-2.6-sunburst', 'gpt-image-2.5-sunburst'] as const
// 画图脚本（mcp-server.mjs、generate.mjs）认型号用的是同一套，测试钉住三处一致。
// OpenAI 这条也管 config.json 里的默认模型；Nano Banana 和 Grok 只在点名时用，不进默认。
export const OPENAI_IMAGE_MODEL_PATTERN = /^gpt-image-[a-z0-9][a-z0-9._-]{0,63}$/i
export const GEMINI_IMAGE_MODEL_PATTERN = /^(?:(?:gemini-)?nano-banana(?:-[a-z0-9][a-z0-9._-]{0,63})?|gemini-[a-z0-9][a-z0-9._-]{0,63}-image(?:-[a-z0-9][a-z0-9._-]{0,63})?)$/i
export const GROK_IMAGE_MODEL_PATTERN = /^grok-imagine-image(?:-[a-z0-9][a-z0-9._-]{0,63})?$/i
/** config.json 里的 fallbackModels 最多认几个：现在的默认链一共 5 个，留点余量，手改得很长的截掉。 */
const MAX_IMAGE_FALLBACK_MODELS = 8

/** 账号列表里有的，按默认顺序排好；第一个是默认模型，后面是它失败时依次换的。 */
export function selectXingmangAiImageModels(models: readonly string[]): string[] {
  const available = new Set(models.map((model) => model.trim()))
  return [...XINGMANG_AI_IMAGE_MODEL_PREFERENCE, ...XINGMANG_AI_IMAGE_MODEL_FALLBACKS]
    .filter((model) => available.has(model))
}

export function selectXingmangAiImageModel(models: readonly string[]): string | null {
  return selectXingmangAiImageModels(models)[0] ?? null
}

/**
 * 两把 Key 各查一次，合起来挑：画图脚本先用 Codex Key、被拒再换生图分组 Key，哪把能画都算。
 * 查到了但一个能挑的都没有，返回空：config.json 不写 model，画图照旧用 gpt-image-2，日志记一句。
 * 都没查到（断网、服务器忙、没给查法）返回 null，调用方照「查到了、没有能挑的」那样写。
 */
async function detectXingmangAiImageModels(
  fetchAvailableModels: XingmangAiSkillSyncOptions['fetchAvailableModels'],
  apiKeys: readonly string[],
): Promise<string[] | null> {
  if (!fetchAvailableModels || apiKeys.length === 0) return null
  const lists = await Promise.all(apiKeys.map((apiKey) => fetchModelsQuietly(fetchAvailableModels, apiKey)))
  const answered = lists.filter((models): models is string[] => models !== null)
  return answered.length ? selectXingmangAiImageModels(answered.flat()) : null
}

async function fetchModelsQuietly(
  fetchAvailableModels: NonNullable<XingmangAiSkillSyncOptions['fetchAvailableModels']>,
  apiKey: string,
): Promise<string[] | null> {
  try {
    const models = await fetchAvailableModels(apiKey)
    return Array.isArray(models) ? models.filter((model): model is string => typeof model === 'string') : null
  } catch {
    return null
  }
}

function optionalImageModel(value: unknown): string | undefined {
  const model = typeof value === 'string' ? value.trim() : ''
  return OPENAI_IMAGE_MODEL_PATTERN.test(model) ? model : undefined
}

// 认不出的单个型号丢掉，整份配置照样读；不是数组就当没写（脚本照旧退到 gpt-image-2）。
function optionalImageModelList(value: unknown, model: string | undefined): string[] | undefined {
  if (!model || !Array.isArray(value)) return undefined
  const models = value.map(optionalImageModel).filter((entry): entry is string => Boolean(entry) && entry !== model)
  return [...new Set(models)].slice(0, MAX_IMAGE_FALLBACK_MODELS)
}

export function parseXingmangAiSkillConfig(raw: unknown): XingmangAiSkillConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('星芒AI Skill 配置格式错误')
  }
  const record = raw as Record<string, unknown>
  const baseUrl = typeof record.baseUrl === 'string' && record.baseUrl.trim()
    ? record.baseUrl.trim()
    : XINGMANG_AI_DEFAULT_BASE_URL
  assertSafeBaseUrl(baseUrl)
  const group = typeof record.group === 'string' ? record.group.trim() : ''
  if (!group || group.length > 128 || /[\x00-\x1F\x7F]/.test(group)) {
    throw new Error('星芒AI Skill 分组格式错误')
  }
  // 认不出的型号丢掉不报错：画图照旧用 gpt-image-2，一份手改过的配置不至于整个读不了。
  const model = optionalImageModel(record.model)
  const fallbackModels = optionalImageModelList(record.fallbackModels, model)
  const apiKey = optionalSecretKey(record.apiKey, 'API Key')
  const keyId = optionalPositiveId(record.keyId)
  const keyName = optionalShortName(record.keyName)
  const codexGroup = typeof record.codexGroup === 'string' ? record.codexGroup.trim() : ''
  if (codexGroup && (codexGroup.length > 128 || /[\x00-\x1F\x7F]/.test(codexGroup))) {
    throw new Error('星芒AI Skill Codex 分组格式错误')
  }
  const codexApiKey = optionalSecretKey(record.codexApiKey, 'Codex API Key')
  const codexKeyId = optionalPositiveId(record.codexKeyId)
  const codexKeyName = optionalShortName(record.codexKeyName)
  const clientVersion = optionalClientVersion(record.clientVersion)
  // 「暂不支持」和 Key 不会同时出现：写的时候就不带 Key，手改得两样都有的，照有 Key 读（脚本也是先看 Key）。
  const unsupported = record.unsupported === true && !apiKey && !codexApiKey
  return {
    baseUrl,
    group,
    ...(model ? { model } : {}),
    ...(fallbackModels ? { fallbackModels } : {}),
    ...(keyId ? { keyId } : {}),
    ...(keyName ? { keyName } : {}),
    ...(apiKey ? { apiKey } : {}),
    ...(codexGroup ? { codexGroup } : {}),
    ...(codexKeyId ? { codexKeyId } : {}),
    ...(codexKeyName ? { codexKeyName } : {}),
    ...(codexApiKey ? { codexApiKey } : {}),
    ...(clientVersion ? { clientVersion } : {}),
    ...(unsupported ? { unsupported: true } : {}),
  }
}

export function buildXingmangAiSkillConfig(input: XingmangAiSkillConfig): string {
  const parsed = parseXingmangAiSkillConfig(input)
  return `${JSON.stringify(parsed, null, 2)}\n`
}

export function publicXingmangAiSkillConfig(
  config: XingmangAiSkillConfig,
): Omit<XingmangAiSkillConfig, 'apiKey' | 'codexApiKey'> {
  const { apiKey: _apiKey, codexApiKey: _codexApiKey, ...safe } = config
  return safe
}

function optionalSecretKey(value: unknown, label: string): string | undefined {
  const key = typeof value === 'string' ? value.trim() : ''
  if (!key) return undefined
  if (!key.startsWith('sk-')) throw new Error(`星芒AI Skill 配置缺少有效 ${label}`)
  return key
}

function optionalPositiveId(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined
}

// 这个值会原样进 HTTP 请求头，所以只认数字版本号的写法（两个画图脚本读的时候按同一条再查一遍）。
const CLIENT_VERSION_PATTERN = /^\d{1,4}\.\d{1,4}\.\d{1,5}(?:-[0-9A-Za-z.]{1,32})?$/

function optionalClientVersion(value: unknown): string | undefined {
  return typeof value === 'string' && CLIENT_VERSION_PATTERN.test(value) ? value : undefined
}

function optionalShortName(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, 50) : undefined
}

function assertSafeBaseUrl(rawUrl: string): void {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new Error('星芒AI Skill 接口地址无效')
  }
  if (parsed.protocol !== 'https:') throw new Error('星芒AI Skill 接口地址必须是 https')
  if (parsed.username || parsed.password) throw new Error('星芒AI Skill 接口地址不能内嵌凭据')
}

function authenticatedUserId(accountService: SkillAccountService): number {
  const session = accountService.getSessionState()
  const userId = session.account?.userId
  if (!session.authenticated || !userId) throw new Error('请先登录账号')
  return userId
}

function readBundledUtf8(filePath: string): string {
  const stats = fs.lstatSync(filePath)
  if (!stats.isFile() || stats.isSymbolicLink()) {
    throw new Error('内置星芒AI Skill 文件损坏')
  }
  const content = fs.readFileSync(filePath, 'utf8')
  if (/\bsk-[A-Za-z0-9]{20,}\b/.test(content)) {
    throw new Error('内置星芒AI Skill 含有密钥，已拒绝安装')
  }
  return content
}

export function assertBundledXingmangAiSkill(bundledRoot: string): void {
  const root = path.resolve(bundledRoot)
  for (const relative of XINGMANG_AI_BUNDLED_FILES) {
    readBundledUtf8(path.join(root, relative))
  }
}

export function isXingmangAiSkillInstalled(targetDirectory: string): boolean {
  return XINGMANG_AI_BUNDLED_FILES.every((relative) => (
    bundledSkillFileExists(path.join(targetDirectory, relative))
  ))
}

function bundledSkillFileExists(filePath: string): boolean {
  try {
    const stats = fs.lstatSync(filePath)
    return stats.isFile() && !stats.isSymbolicLink()
  } catch {
    return false
  }
}

export async function installXingmangAiSkillFiles(
  bundledRoot: string,
  userHome: string,
  options: XingmangAiSkillInstallOptions = {},
): Promise<XingmangAiSkillInstallResult> {
  const root = path.resolve(bundledRoot)
  assertBundledXingmangAiSkill(root)
  const warnings: string[] = []
  const { installed, staleCopies } = await serializeSkillDirectoryWork(async () => {
    let count = 0
    for (const skillRoot of resolveXingmangAiSkillRoots(userHome)) {
      try {
        if (options.renameLegacyDirectory) await moveLegacySkillDirectory(skillRoot, root, warnings)
        if (await installBundledSkill(root, resolveXingmangAiSkillDirectoryInRoot(skillRoot))) count += 1
      } catch (error) {
        // One blocked home root must not abort the others. Customer machines
        // have shown EPERM on ~/.claude while ~/.agents already had the files.
        warnings.push(directoryFailureMessage(error))
      }
    }
    if (options.renameLegacyDirectory) await removeEarlyLegacySkillCopies(userHome, root, warnings)
    // 和装文件排在同一队里看：这时能换的都换过了，还对不上的就是客户改过、留着没动的。
    return { installed: count, staleCopies: inspectXingmangAiSkillStaleCopies(root, userHome) }
  })
  await applyXingmangAiSkillCodexAvailabilitySafely(userHome, options, warnings)
  return { installed, warnings, ...(staleCopies.length ? { staleCopies } : {}) }
}

const MAX_STALE_SKILL_FILE_BYTES = 4 * 1024 * 1024
/** 「更新」时客户改过的那份另存成同名加这个后缀：名字不再是 SKILL.md，AI 工具不会把它当成一个技能。 */
export const XINGMANG_AI_SKILL_BACKUP_SUFFIX = '.bak'

/**
 * 找出没跟上这一版的画图技能，只看不改。装文件那一轮之后调用才有意义：没改过的那时都已经换成新版，
 * 剩下对不上的才是客户改过的。读不出来的文件不算（装文件那一步已经把原因记进日志）。
 */
export function inspectXingmangAiSkillStaleCopies(bundledRoot: string, userHome: string): XingmangAiSkillStaleCopy[] {
  const root = path.resolve(bundledRoot)
  const stale: XingmangAiSkillStaleCopy[] = []
  try {
    for (const skillRoot of resolveXingmangAiSkillRoots(userHome)) {
      const active = resolveXingmangAiSkillDirectoryInRoot(skillRoot)
      const files = modifiedSkillFiles(root, active)
      if (files.length) stale.push({ directory: active, kind: 'modified', files })
      const legacy = path.join(skillRoot, XINGMANG_AI_LEGACY_SKILL_DIRECTORY)
      // 新的一份是我们装的、旧名文件夹还带着 SKILL.md：没动过的上面已经收掉，留到这里的是客户改过的。
      if (active !== legacy && isOwnedSkillDirectory(active) && bundledSkillFileExists(path.join(legacy, 'SKILL.md'))) {
        stale.push({ directory: legacy, kind: 'duplicate', files: [] })
      }
    }
    // Codex 同时读 ~/.codex/skills 和 ~/.agents/skills：早期留在前一处的那份和新的一份并排。
    const shared = resolveXingmangAiCodexSkillPath(userHome)
    if (legacyCodexSkillPath(shared) !== null && isXingmangAiSkillInstalled(path.dirname(shared))) {
      const [codexCopy] = earlyXingmangAiSkillDirectories(userHome)
      if (bundledSkillFileExists(path.join(codexCopy, 'SKILL.md'))) stale.push({ directory: codexCopy, kind: 'duplicate', files: [] })
    }
  } catch {
    // 只是给首页一句提示用的，看不了就当没有；真装不上的原因在装文件那一步的日志里。
  }
  return stale
}

function modifiedSkillFiles(bundledRoot: string, directory: string): string[] {
  const files: string[] = []
  for (const relative of XINGMANG_AI_BUNDLED_FILES) {
    const filePath = path.join(directory, relative)
    try {
      const stats = fs.lstatSync(filePath)
      if (!stats.isFile() || stats.isSymbolicLink()) continue
      const bundled = bundledSkillContentFor(directory, relative, readBundledUtf8(path.join(bundledRoot, relative)))
      if (stats.size > MAX_STALE_SKILL_FILE_BYTES || fs.readFileSync(filePath, 'utf8') !== bundled) files.push(managedFileKey(relative))
    } catch {
      continue
    }
  }
  return files
}

/** 进日志的那一句：哪个文件夹、哪几个文件。路径写成 ~ 开头，不带用户名。 */
export function describeXingmangAiSkillStaleCopy(copy: XingmangAiSkillStaleCopy, userHome: string): string {
  const relative = path.relative(path.resolve(userHome), copy.directory)
  const where = relative && !relative.startsWith('..') && !path.isAbsolute(relative)
    ? `~/${relative.split(path.sep).join('/')}`
    : path.basename(copy.directory)
  return copy.kind === 'modified'
    ? `画图技能没有更新到这一版：${where} 里有改过的文件（${copy.files.join('、')}），留着没动`
    : `画图技能有两份：${where} 是改过的旧文件夹，和新的一份并排`
}

/**
 * 每一版、每一种没跟上的情况各不相同的一串字：首页那句提示点过「不再显示」以后，下一版技能文件又有更新、
 * 或者客户又改了别的文件，才再提示一次。
 */
export function xingmangAiSkillStaleFingerprint(bundledRoot: string, copies: readonly XingmangAiSkillStaleCopy[]): string {
  const root = path.resolve(bundledRoot)
  const shipped = XINGMANG_AI_BUNDLED_FILES.map((relative) => skillFileDigest(readBundledUtf8(path.join(root, relative))))
  const found = copies.map((copy) => [copy.kind, copy.directory, ...copy.files].join('\n')).sort()
  return skillFileDigest(JSON.stringify([shipped, found])).slice(0, 32)
}

export interface XingmangAiSkillUpdateResult {
  /** 处理好的份数。 */
  updated: number
  /** 没处理成的原因（一份一句）。 */
  warnings: string[]
  /** 处理完还剩下没跟上的；空 = 都好了。 */
  remaining: XingmangAiSkillStaleCopy[]
}

/**
 * 客户点了「更新」才做（A3）：正在用的那份里改过的文件换成这一版，原来的另存成同名加 .bak；旁边那份改过的
 * 旧名文件夹不再生效（SKILL.md 改存成 SKILL.md.bak，我们写的 config.json 拿掉），别的文件一个不动。
 * 一个文件不删客户写的内容。
 */
export async function updateStaleXingmangAiSkillCopies(bundledRoot: string, userHome: string): Promise<XingmangAiSkillUpdateResult> {
  const root = path.resolve(bundledRoot)
  assertBundledXingmangAiSkill(root)
  return serializeSkillDirectoryWork(async () => {
    const warnings: string[] = []
    let updated = 0
    for (const copy of inspectXingmangAiSkillStaleCopies(root, userHome)) {
      try {
        if (copy.kind === 'modified') await replaceModifiedSkillFiles(root, copy.directory, copy.files)
        else await retireDuplicateSkill(copy.directory)
        updated += 1
      } catch (error) {
        warnings.push(directoryFailureMessage(error))
      }
    }
    return { updated, warnings, remaining: inspectXingmangAiSkillStaleCopies(root, userHome) }
  })
}

async function replaceModifiedSkillFiles(bundledRoot: string, directory: string, files: readonly string[]): Promise<void> {
  ensureSafeDataDirectory(directory, '星芒AI Skill 目录')
  await claimSkillDirectory(directory)
  const manifest = await readManagedManifest(directory)
  for (const relative of XINGMANG_AI_BUNDLED_FILES) {
    const key = managedFileKey(relative)
    if (!files.includes(key)) continue
    const destination = path.join(directory, relative)
    const content = bundledSkillContentFor(directory, relative, readBundledUtf8(path.join(bundledRoot, relative)))
    // 先存好客户那份再换：存不成（太大、不是普通文件）就整个停下，不拿新版盖掉它。
    const existing = await readSafeUtf8File(destination, '星芒AI Skill 文件', MAX_STALE_SKILL_FILE_BYTES)
    if (existing !== null && existing !== content) {
      await writeAtomicSafeUtf8File(`${destination}${XINGMANG_AI_SKILL_BACKUP_SUFFIX}`, existing, '星芒AI Skill 备份')
    }
    await writeAtomicSafeUtf8File(destination, content, '星芒AI Skill 文件')
    manifest.files[key] = skillFileDigest(content)
  }
  await writeManagedManifest(directory, manifest)
}

async function retireDuplicateSkill(directory: string): Promise<void> {
  assertNoReparseComponents(directory, '星芒AI Skill 旧文件夹')
  const skillPath = path.join(directory, 'SKILL.md')
  const existing = await readSafeUtf8File(skillPath, '星芒AI Skill 旧文件', MAX_STALE_SKILL_FILE_BYTES)
  if (existing !== null) {
    await writeAtomicSafeUtf8File(`${skillPath}${XINGMANG_AI_SKILL_BACKUP_SUFFIX}`, existing, '星芒AI Skill 备份')
    await removeSafeDataFile(skillPath, '星芒AI Skill 旧文件')
  }
  // 这份不再生效了，密钥留着只会每次同步再写一遍、退出登录再清一遍；它是我们写的，拿掉。
  await removeSafeDataFile(path.join(directory, XINGMANG_AI_CONFIG_FILE), '星芒AI Skill 配置')
}

// 改名、装文件、刷新和清掉 config.json 排成一队：开机那次装文件和登录同步可能同时跑，一边刚把老文件夹
// 改了名，另一边还照着老路径写，就会把老文件夹又建出来，变成两份。
let skillDirectoryQueue: Promise<unknown> = Promise.resolve()

function serializeSkillDirectoryWork<T>(operation: () => Promise<T>): Promise<T> {
  const result = skillDirectoryQueue.then(operation, operation)
  skillDirectoryQueue = result.catch(() => undefined)
  return result
}

/**
 * 老的「星芒AI」文件夹整个改名成 images：一次改名，密钥、客户改过的说明和脚本都跟着走，一个文件
 * 不删。改不成（被占着、杀毒软件在扫）就这次照旧用老的，下次同步再改。images 已经是我们的，老的
 * 只可能是退回旧版本时又装出来的，没动过就收掉。images 是客户自己的，就一直用老的。
 */
async function moveLegacySkillDirectory(skillRoot: string, bundledRoot: string, warnings: string[]): Promise<void> {
  const current = path.join(skillRoot, XINGMANG_AI_SKILL_DIRECTORY)
  const legacy = path.join(skillRoot, XINGMANG_AI_LEGACY_SKILL_DIRECTORY)
  if (!isExistingDirectory(legacy)) return
  if (isOwnedSkillDirectory(current)) {
    await removeUntouchedLegacySkill(legacy, bundledRoot, warnings)
    return
  }
  if (pathEntryExists(current)) return
  try {
    ensureSafeDataDirectory(skillRoot, '星芒AI Skill 目录')
    assertNoReparseComponents(legacy, '星芒AI Skill 目录')
    // 清单先写进老文件夹再改名：改完那一刻 images 就带着它，不会被当成客户的。
    await claimSkillDirectory(legacy)
    await renameWithTransientRetry(legacy, current, () => {
      assertNoReparseComponents(legacy, '星芒AI Skill 目录')
      if (!isExistingDirectory(legacy)) throw new Error('星芒AI Skill 旧文件夹已经不在了')
      // POSIX 上改名会顶掉一个空文件夹，Windows 上直接失败；两边都先看一眼，别人刚建的不顶。
      if (pathEntryExists(current)) throw new Error(`${XINGMANG_AI_SKILL_DIRECTORY} 文件夹已经有了`)
    })
  } catch (error) {
    warnings.push(`星芒AI Skill 文件夹这次没改成 ${XINGMANG_AI_SKILL_DIRECTORY}，先照旧用原来的：${directoryFailureMessage(error)}`)
  }
}

/** 早期装进 ~/.codex/skills 的那份，Codex 照样会列出来；已经装好 images 以后，没动过的收掉。 */
async function removeEarlyLegacySkillCopies(userHome: string, bundledRoot: string, warnings: string[]): Promise<void> {
  const shared = resolveXingmangAiCodexSkillPath(userHome)
  if (legacyCodexSkillPath(shared) === null || !isXingmangAiSkillInstalled(path.dirname(shared))) return
  // Gemini CLI 下线后它目录下的东西不再动（catalog.ts 的 retiredProviderIds）。
  const [codexCopy] = earlyXingmangAiSkillDirectories(userHome)
  if (isExistingDirectory(codexCopy)) await removeUntouchedLegacySkill(codexCopy, bundledRoot, warnings)
}

const LEGACY_SKILL_TOP_LEVEL = new Set(['SKILL.md', 'references.md', 'scripts', XINGMANG_AI_CONFIG_FILE, XINGMANG_AI_MANAGED_MANIFEST_FILE])
const LEGACY_SKILL_SCRIPTS = new Set([...XINGMANG_AI_BUNDLED_FILES, ...XINGMANG_AI_GENERATED_SCRIPT_FILES]
  .filter((relative) => path.dirname(relative) === 'scripts')
  .map((relative) => path.basename(relative)))

/**
 * 只收一份从没动过的旧技能：里面只有我们装的文件，每个都还是装进去时的样子（对得上清单、发过的某一版的
 * 原样，或这一版装成旧名时的样子）。多一个文件、改过一个字，就整个留着，只是还会跟着刷新密钥。
 */
async function removeUntouchedLegacySkill(directory: string, bundledRoot: string, warnings: string[]): Promise<void> {
  try {
    assertNoReparseComponents(directory, '星芒AI Skill 旧文件夹')
    if (!legacySkillHoldsOnlyOurFiles(directory)) return
    const ownFiles = [
      ...XINGMANG_AI_BUNDLED_FILES,
      // 同步时现写的启动入口也是我们的：内容每台电脑不一样，不拿来判断客户改没改过，收的时候一起删。
      ...XINGMANG_AI_GENERATED_SCRIPT_FILES,
      XINGMANG_AI_CONFIG_FILE,
      XINGMANG_AI_MANAGED_MANIFEST_FILE,
    ]
    // 先把每个都核一遍（单链接普通文件），再动手删：删到一半才发现一个硬链接，就剩下半个技能。
    for (const relative of ownFiles) assertSafeDataFile(path.join(directory, relative), '星芒AI Skill 旧文件')
    const manifest = await readManagedManifest(directory)
    for (const relative of XINGMANG_AI_BUNDLED_FILES) {
      const filePath = path.join(directory, relative)
      if (!bundledSkillFileExists(filePath)) continue
      const existing = fs.readFileSync(filePath, 'utf8')
      const digest = skillFileDigest(existing)
      const key = managedFileKey(relative)
      const shipped = skillFileDigest(bundledSkillContentFor(directory, relative, readBundledUtf8(path.join(bundledRoot, relative))))
      if (digest !== manifest.files[key] && digest !== shipped && !isShippedSkillFile(key, existing)) return
    }
    for (const relative of ownFiles) {
      await removeSafeDataFile(path.join(directory, relative), '星芒AI Skill 旧文件')
    }
    removeEmptyDirectory(path.join(directory, 'scripts'))
    removeEmptyDirectory(directory)
  } catch (error) {
    warnings.push(`星芒AI Skill 旧文件夹没能收掉：${directoryFailureMessage(error)}`)
  }
}

function legacySkillHoldsOnlyOurFiles(directory: string): boolean {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (!LEGACY_SKILL_TOP_LEVEL.has(entry.name)) return false
    if (entry.name === 'scripts') {
      if (!entry.isDirectory()) return false
      for (const script of fs.readdirSync(path.join(directory, 'scripts'), { withFileTypes: true })) {
        if (!script.isFile() || !LEGACY_SKILL_SCRIPTS.has(script.name)) return false
      }
    } else if (!entry.isFile()) {
      return false
    }
  }
  return true
}

function removeEmptyDirectory(directory: string): void {
  try {
    fs.rmdirSync(directory)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

/** 文件夹里还没有清单就先写一份空的，表明它是我们装的；已有的不动。 */
async function claimSkillDirectory(directory: string): Promise<void> {
  if (bundledSkillFileExists(path.join(directory, XINGMANG_AI_MANAGED_MANIFEST_FILE))) return
  await writeManagedManifest(directory, emptyManagedManifest())
}

/**
 * 技能名跟着文件夹名走：装进旧名文件夹时 SKILL.md 里也写「星芒AI」。客户自己有 images 时两个同名，
 * Codex 里就分不清了；还没改名的老文件夹也照旧叫原来的名字，等改名那一刻一起换。
 */
function bundledSkillContentFor(directory: string, relative: string, content: string): string {
  const name = path.basename(directory)
  if (relative !== 'SKILL.md' || name === XINGMANG_AI_SKILL_DIRECTORY) return content
  return content.replace(BUNDLED_SKILL_NAME_LINE, `name: ${name}`)
}

export const BUNDLED_SKILL_NAME_LINE = new RegExp(`^name: ${XINGMANG_AI_SKILL_DIRECTORY}$`, 'm')

interface ManagedSkillManifest {
  version: 1
  files: Record<string, string>
}

function managedFileKey(relative: string): string {
  return relative.replace(/\\/g, '/')
}

/** 发过的某一版的原样（xingmang-ai-skill-history.ts 的名单）：没有清单的旧文件夹靠它认出「没改过」。 */
function isShippedSkillFile(key: string, content: string): boolean {
  return isShippedXingmangAiSkillFile(key, content, {
    from: XINGMANG_AI_LEGACY_SKILL_DIRECTORY,
    to: XINGMANG_AI_SKILL_DIRECTORY,
  })
}

function emptyManagedManifest(): ManagedSkillManifest {
  return { version: 1, files: {} }
}

// 安装缺少清单时可从空白开始，自动跟随必须能确认原来已有一份有效清单。
function parseManagedManifest(raw: string | null): ManagedSkillManifest | null {
  if (!raw) return null
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!isRecord(parsed) || parsed.version !== 1 || !isRecord(parsed.files)) return null
    const files: Record<string, string> = {}
    for (const [name, digest] of Object.entries(parsed.files)) {
      if (typeof digest === 'string' && /^[a-f0-9]{64}$/.test(digest)) files[managedFileKey(name)] = digest
    }
    return { version: 1, files }
  } catch {
    return null
  }
}

async function readManagedManifest(directory: string): Promise<ManagedSkillManifest> {
  const raw = await readSafeUtf8File(
    path.join(directory, XINGMANG_AI_MANAGED_MANIFEST_FILE),
    '星芒AI Skill 清单',
    16 * 1024,
  )
  return parseManagedManifest(raw) ?? emptyManagedManifest()
}

async function writeManagedManifest(directory: string, manifest: ManagedSkillManifest): Promise<void> {
  await writeAtomicSafeUtf8File(
    path.join(directory, XINGMANG_AI_MANAGED_MANIFEST_FILE),
    `${JSON.stringify(manifest, null, 2)}\n`,
    '星芒AI Skill 清单',
  )
}

// 换不换看这个文件还是不是我们的原样：对得上清单里上次装的那一版，或者对得上发过的任何一版。
// 以前没有清单的只认 0.1.28 那一版，别的版本都被当成客户改过，一直升不上来（A3）。
function shouldReplaceManagedSkillFile(
  key: string,
  existing: string | null,
  bundledDigest: string,
  previousDigest: string | undefined,
): boolean {
  if (existing === null) return true
  const existingDigest = skillFileDigest(existing)
  if (existingDigest === bundledDigest) return false
  return existingDigest === previousDigest || isShippedSkillFile(key, existing)
}

async function installBundledSkill(bundledRoot: string, targetDirectory: string): Promise<boolean> {
  ensureSafeDataDirectory(targetDirectory, '星芒AI Skill 目录')
  await claimSkillDirectory(targetDirectory)
  ensureSafeDataDirectory(path.join(targetDirectory, 'scripts'), '星芒AI Skill 脚本目录')
  const manifest = await readManagedManifest(targetDirectory)
  let wrote = false
  let manifestChanged = false
  for (const relative of XINGMANG_AI_BUNDLED_FILES) {
    const destination = path.join(targetDirectory, relative)
    const content = bundledSkillContentFor(targetDirectory, relative, readBundledUtf8(path.join(bundledRoot, relative)))
    const bundledDigest = skillFileDigest(content)
    const key = managedFileKey(relative)
    const existing = bundledSkillFileExists(destination) ? fs.readFileSync(destination, 'utf8') : null
    if (shouldReplaceManagedSkillFile(key, existing, bundledDigest, manifest.files[key])) {
      await writeAtomicSafeUtf8File(destination, content, '星芒AI Skill 文件')
      wrote = true
    }
    const installedContent = bundledSkillFileExists(destination) ? fs.readFileSync(destination, 'utf8') : null
    if (installedContent !== null
      && manifest.files[key] !== bundledDigest
      && skillFileDigest(installedContent) === bundledDigest) {
      manifest.files[key] = bundledDigest
      manifestChanged = true
    }
  }
  if (manifestChanged) await writeManagedManifest(targetDirectory, manifest)
  return wrote
}

const MAX_SKILL_CONFIG_BYTES = 64 * 1024

// 内容跟这次一样就不重写：每次开机都原子替换一遍，改的只是修改时间，开着同步盘的客户每次开机都要再传一遍。
// 读不出来（没有、不安全、太大）照旧写，写的那一步自己会查。
async function writeSkillConfig(targetDirectory: string, config: XingmangAiSkillConfig): Promise<void> {
  ensureSafeDataDirectory(targetDirectory, '星芒AI Skill 目录')
  const filePath = path.join(targetDirectory, XINGMANG_AI_CONFIG_FILE)
  const content = buildXingmangAiSkillConfig(config)
  const existing = await readSafeUtf8File(filePath, '星芒AI Skill 配置', MAX_SKILL_CONFIG_BYTES).catch(() => null)
  if (existing === content) return
  await writeAtomicSafeUtf8File(filePath, content, '星芒AI Skill 配置')
}

// 写进 sh 单引号里、或者单独占一行交给 AI 照抄的路径：带换行和 NUL 的不要，免得一个怪路径把启动入口写坏。
function isPlainExecutablePath(value: string | null): value is string {
  return Boolean(value) && !/[\0\r\n]/.test(value ?? '')
}

function shellSingleQuoted(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

/**
 * macOS、Linux 上的启动入口：先用终端里的 node，没有就用同步时找到的那一份，参数原样交给脚本（exec 加 "$@"，
 * 不经过第二次解析）。两样都没有时说一句去哪里装，退出码 1。
 */
export function buildXingmangAiSkillLauncher(nodeExecutable: string | null): string {
  return [
    '#!/bin/sh',
    '# 由管理工具在同步时生成，下次同步会重写，请勿修改。',
    '# 运行画图脚本：先用系统里的 node，没有就用管理工具找到的那一份。参数原样交给脚本。',
    'script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P) || exit 1',
    'if command -v node >/dev/null 2>&1; then',
    '  exec node "$script_dir/generate.mjs" "$@"',
    'fi',
    ...(isPlainExecutablePath(nodeExecutable) ? [
      `fallback_node=${shellSingleQuoted(nodeExecutable)}`,
      'if [ -x "$fallback_node" ]; then',
      '  exec "$fallback_node" "$script_dir/generate.mjs" "$@"',
      'fi',
    ] : []),
    `echo '未找到 Node.js，无法运行画图脚本。请${uiPageNames().installNode}重新运行。' >&2`,
    'exit 1',
    '',
  ].join('\n')
}

// 内容跟这次一样就不重写，理由同 writeSkillConfig。
async function writeGeneratedSkillFile(filePath: string, content: string, mode: number): Promise<void> {
  const existing = await readSafeUtf8File(filePath, '星芒AI Skill 启动入口', MAX_SKILL_CONFIG_BYTES).catch(() => null)
  if (existing === content) return
  await writeAtomicSafeUtf8File(filePath, content, '星芒AI Skill 启动入口', { mode })
}

/**
 * 在一个技能文件夹里写好这台电脑用的启动入口。Windows 上找不到 Node 时把上次写的路径删掉：
 * 留着一个已经不在的路径，AI 照着跑只会再失败一次。
 */
async function writeSkillLauncher(targetDirectory: string, nodeExecutable: string | null, platform: NodeJS.Platform): Promise<void> {
  ensureSafeDataDirectory(path.join(targetDirectory, 'scripts'), '星芒AI Skill 脚本目录')
  if (platform !== 'win32') {
    await writeGeneratedSkillFile(path.join(targetDirectory, XINGMANG_AI_LAUNCHER_FILE), buildXingmangAiSkillLauncher(nodeExecutable), 0o755)
    return
  }
  const nodePathFile = path.join(targetDirectory, XINGMANG_AI_NODE_PATH_FILE)
  if (!isPlainExecutablePath(nodeExecutable)) return removeSafeDataFile(nodePathFile, '星芒AI Skill 启动入口')
  await writeGeneratedSkillFile(nodePathFile, `${nodeExecutable}\n`, 0o644)
}

export function isXingmangAiSkillSessionChangedError(error: unknown): boolean {
  return error instanceof NewApiSessionChangedError
    || (error instanceof RealmAccountError && (error.code === 'STALE' || error.code === 'BUSY' || error.code === 'SIGNED_OUT'))
}

async function provisionSkillKey(
  accountService: SkillAccountService,
  input: { name: string; group: string },
  knownKeys: readonly NewApiKnownCliKey[],
): Promise<{ id: number; name: string; key: string } | null> {
  try {
    return await accountService.provisionCliKey(knownKeys.length ? { ...input, knownKeys } : input)
  } catch (error) {
    if (isXingmangAiSkillSessionChangedError(error)) throw error
    return null
  }
}

interface SkillSessionSnapshot {
  readonly userId: number
  readonly revision: number | undefined
  readonly siteId: string | undefined
}

function captureSkillSession(accountService: SkillAccountService): SkillSessionSnapshot {
  return {
    userId: authenticatedUserId(accountService),
    revision: accountService.getSessionRevision?.(),
    siteId: accountService.getActiveSiteId?.(),
  }
}

function isSameSkillSession(accountService: SkillAccountService, expected: SkillSessionSnapshot): boolean {
  const current = accountService.getSessionState()
  return Boolean(
    current.authenticated
    && current.account?.userId === expected.userId
    && accountService.getSessionRevision?.() === expected.revision
    && accountService.getActiveSiteId?.() === expected.siteId,
  )
}

function assertSameSkillSession(accountService: SkillAccountService, expected: SkillSessionSnapshot): void {
  if (!isSameSkillSession(accountService, expected)) {
    throw new NewApiSessionChangedError()
  }
}

interface KnownSkillKeys {
  /** 缓存是不是当前站点的：不是就既不拿它认，也不往里记。 */
  usable: boolean
  known: NewApiKnownCliKey[]
  skillKeys?: ManagedSkillKeys
}

// 这台电脑已经知道明文的几把：工具那几把，加上技能上次记下的两把。只认当前站点那份缓存（两个站的密钥编号
// 各数各的）。读不到就当一把都不知道，照旧取明文。
async function readKnownSkillKeys(
  keyStore: XingmangAiSkillKeyStore | undefined,
  accountService: SkillAccountService,
  userId: number,
): Promise<KnownSkillKeys> {
  const siteId = keyStore?.getSiteId?.()
  if (!keyStore || siteId === undefined || siteId !== accountService.getActiveSiteId?.()) return { usable: false, known: [] }
  const [toolKeys, skillKeys] = await Promise.all([
    keyStore.read(userId).catch((): readonly StoredManagedCliKey[] => []),
    keyStore.readSkillKeys ? keyStore.readSkillKeys(userId).catch(() => undefined) : Promise.resolve(undefined),
  ])
  const entries = [...toolKeys, ...(skillKeys?.codex ? [skillKeys.codex] : []), ...(skillKeys?.image ? [skillKeys.image] : [])]
  return { usable: true, known: entries.map(({ id, key }) => ({ id, key })), ...(skillKeys ? { skillKeys } : {}) }
}

// 记下这次技能用的两把，下次开机认得出来。账号中途换了不记：手上这两把不一定是这个账号的。
// 记不下只是下次开机多取一次明文，不算这次同步失败。
async function rememberSkillKeys(
  keyStore: XingmangAiSkillKeyStore | undefined,
  accountService: SkillAccountService,
  session: SkillSessionSnapshot,
  previous: ManagedSkillKeys | undefined,
  next: ManagedSkillKeys,
): Promise<void> {
  if (!keyStore?.saveSkillKeys) return
  if (sameManagedSkillKey(previous?.codex, next.codex) && sameManagedSkillKey(previous?.image, next.image)) return
  if (!isSameSkillSession(accountService, session)) return
  await keyStore.saveSkillKeys(session.userId, next).catch(() => undefined)
}

/**
 * 当前账号在站上没有能出图的分组（只有历史账号走到这里）：每份技能配置换成不带 Key 的「暂不支持」，上一个账号的
 * 明文一并清掉。以前这时只清 Key，脚本读到空配置就叫客户「打开管理工具并登录当前账号」，他明明登着，以为软件坏了。
 * 写不成的那份照旧留着它原来的样子，原因进日志；整件事不算出错，首页不提。
 */
async function markXingmangAiSkillUnsupported(
  options: XingmangAiSkillSyncOptions,
  session: SkillSessionSnapshot,
  context: { installed: number; warnings: string[]; stale: { staleCopies?: XingmangAiSkillStaleCopy[] } },
): Promise<XingmangAiSkillSyncResult> {
  const { installed, warnings, stale } = context
  const baseUrl = options.baseUrl && relaySiteEndpointIdForBaseUrl('solov-api', 'claude', options.baseUrl) !== null
    ? options.baseUrl
    : relaySiteEndpointChoices('solov-api')[0].origin
  const config: XingmangAiSkillConfig = {
    baseUrl,
    group: HISTORY_IMAGE_SKILL_GROUP_NAMES[0],
    ...(options.clientVersion ? { clientVersion: options.clientVersion } : {}),
    unsupported: true,
  }
  await serializeSkillDirectoryWork(async () => {
    assertSameSkillSession(options.accountService, session)
    for (const directory of skillDirectoriesForConfig(options.userHome)) {
      try {
        await writeSkillConfig(directory, config)
      } catch (error) {
        warnings.push(directoryFailureMessage(error))
      }
    }
  })
  return {
    ready: false,
    installed,
    unsupported: true,
    ...(warnings.length ? { directoryWarnings: warnings } : {}),
    ...stale,
  }
}

export async function syncXingmangAiSkill(
  options: XingmangAiSkillSyncOptions,
): Promise<XingmangAiSkillSyncResult> {
  const session = captureSkillSession(options.accountService)
  const bundledRoot = path.resolve(options.bundledRoot)
  const { installed, warnings, staleCopies = [] } = await installXingmangAiSkillFiles(bundledRoot, options.userHome, {
    officialCodex: options.officialCodex,
    codexHome: options.codexHome,
    serializeConfigWrite: options.serializeConfigWrite,
    // 下面登记画图工具时会换到改名后的位置，所以只在这里改名。
    renameLegacyDirectory: true,
  })
  assertSameSkillSession(options.accountService, session)
  const stale = staleCopies.length ? { staleCopies } : {}

  const [groups, hints] = await Promise.all([
    options.accountService.listUsableGroups(),
    options.loadAccountGroupHints ? options.loadAccountGroupHints().catch(() => null) : Promise.resolve(null),
  ])
  assertSameSkillSession(options.accountService, session)
  // 历史账号那套后端（Sub2API）只用出图分组那一把，不签 Codex 那把：分组要后台另开「允许图片生成」才出图，开没开
  // 客户端看不见（2026-12-13 服务端核过 Codex_pro 开着，换了也看不出来），专门出图、画布也用的那个分组最稳；
  // 一张图只走一个分组，扣费也只落在一处，客户电脑上也少放一把明文。
  const historical = session.siteId === 'solov-api'
  const imageGroup = historical
    ? selectHistoryImageSkillGroup(groups)
    : resolveMappedGroup('image', groups, hints) ?? selectImageSkillGroup(groups)
  if (historical && !imageGroup) {
    return markXingmangAiSkillUnsupported(options, session, { installed, warnings, stale })
  }
  // 历史账号的 Key 只写成发往历史站自己的线路：没给地址、给的不是它的（比如兜底的星芒站地址），这次就不签不写，
  // 免得画图脚本带着它的 Key 去连别的站。
  if (historical && (!options.baseUrl || relaySiteEndpointIdForBaseUrl('solov-api', 'claude', options.baseUrl) === null)) {
    warnings.push('历史账号的画图技能没有拿到历史站的连接地址，这次没写密钥')
    return {
      ready: false,
      installed,
      reason: '星芒AI 生图密钥未完成初始化',
      ...(warnings.length ? { directoryWarnings: warnings } : {}),
      ...stale,
    }
  }
  const codexProfile = managedCliKeyProfiles.codex
  // 和命令行工具签 Codex Key 同一套认法：同名的 Key 在同一个分组里才会被复用，
  // 认到别处就会在另一个分组里再签一把。站上改了本名、对照写上新名字以后也跟着走。
  const codexGroup = resolveManagedCliGroup('codex', groups, undefined, [], hints).group
  const { usable, known, skillKeys } = await readKnownSkillKeys(options.keyStore, options.accountService, session.userId)
  assertSameSkillSession(options.accountService, session)
  const codex = historical ? null : await provisionSkillKey(options.accountService, {
    name: codexProfile.keyName,
    group: codexGroup,
  }, known)
  assertSameSkillSession(options.accountService, session)
  const image = imageGroup
    ? await provisionSkillKey(options.accountService, {
      name: XINGMANG_AI_SKILL_KEY_NAME,
      group: imageGroup,
    }, known)
    : null
  assertSameSkillSession(options.accountService, session)
  // 这次没取到的那一把（断网、服务器忙）留着上次记的，下次还认得；账号没有图片分组了才拿掉图片那把。
  const rememberedCodex = codex ? { ...codex, group: codexGroup } : historical ? undefined : skillKeys?.codex
  const rememberedImage = image && imageGroup ? { ...image, group: imageGroup } : imageGroup ? skillKeys?.image : undefined
  await rememberSkillKeys(usable ? options.keyStore : undefined, options.accountService, session, skillKeys, {
    ...(rememberedCodex ? { codex: rememberedCodex } : {}),
    ...(rememberedImage ? { image: rememberedImage } : {}),
  })
  assertSameSkillSession(options.accountService, session)
  if (!codex && !image) {
    // 当前账号一把生图可用的密钥都拿不到时，不能让技能目录里继续留着上一个账号的明文密钥。
    await serializeSkillDirectoryWork(async () => {
      assertSameSkillSession(options.accountService, session)
      await clearXingmangAiSkillSecretsInDirectories(options.userHome)
    })
    return {
      ready: false,
      installed,
      reason: imageGroup ? '星芒AI 生图密钥未完成初始化' : '当前账号没有可用的 Codex 或图片模型密钥',
      ...(warnings.length ? { directoryWarnings: warnings } : {}),
      ...stale,
    }
  }

  const group = imageGroup || codexGroup
  const detected = await detectXingmangAiImageModels(
    options.fetchAvailableModels,
    [codex?.key, image?.key].filter((key): key is string => Boolean(key)),
  )
  assertSameSkillSession(options.accountService, session)
  // 历史账号的出图分组查得到、里面却一个画图脚本认得的 OpenAI 图片模型都没有：写进去也是每张都失败，
  // 跟没有出图分组一样说「暂不支持」。没查到（断网、服务器忙）不算，照旧写，画图时再说。
  if (historical && detected !== null && detected.length === 0) {
    return markXingmangAiSkillUnsupported(options, session, { installed, warnings, stale })
  }
  const [model, ...fallbackModels] = detected ?? []
  const config: XingmangAiSkillConfig = {
    baseUrl: options.baseUrl ?? XINGMANG_AI_DEFAULT_BASE_URL,
    group,
    ...(model ? { model, fallbackModels } : {}),
    ...(image ? {
      keyId: image.id,
      keyName: image.name,
      apiKey: image.key,
    } : {}),
    ...(codex ? {
      codexGroup,
      codexKeyId: codex.id,
      codexKeyName: codex.name,
      codexApiKey: codex.key,
    } : {}),
    ...(options.clientVersion ? { clientVersion: options.clientVersion } : {}),
  }

  // 找不到、找的时候出错都按没有 Node 写：启动入口照样先试终端里的 node。
  const scriptNode = options.resolveScriptNode ? await options.resolveScriptNode().catch(() => null) : null
  assertSameSkillSession(options.accountService, session)
  const { configured, mcpDirectory } = await serializeSkillDirectoryWork(async () => {
    assertSameSkillSession(options.accountService, session)
    let written = 0
    let firstMcpDirectory: string | null = null
    for (const directory of skillDirectoriesForConfig(options.userHome)) {
      assertSameSkillSession(options.accountService, session)
      try {
        await writeSkillConfig(directory, config)
        written += 1
        if (!firstMcpDirectory && bundledSkillFileExists(path.join(directory, 'scripts', 'mcp-server.mjs'))) {
          firstMcpDirectory = directory
        }
      } catch (error) {
        warnings.push(directoryFailureMessage(error))
        continue
      }
      if (!options.resolveScriptNode) continue
      // 只进日志：启动入口没写成不影响画图工具，脚本也还能直接用 node 跑。
      try {
        await writeSkillLauncher(directory, scriptNode, options.platform ?? process.platform)
      } catch (error) {
        warnings.push(`画图脚本的启动入口没写成：${directoryFailureMessage(error)}`)
      }
    }
    return { configured: written, mcpDirectory: firstMcpDirectory }
  })
  if (configured === 0) {
    return {
      ready: false,
      group,
      installed,
      configured,
      reason: warnings[0] || '星芒AI Skill 配置未能写入本机',
      ...(warnings.length ? { directoryWarnings: warnings } : {}),
      ...stale,
    }
  }
  // 只进日志：放在上面那个 reason 之后，免得没写成配置时把真正的原因挤掉。
  if (options.fetchAvailableModels && !model) {
    warnings.push(`没查到当前账号能用的图片模型，画图先用 ${XINGMANG_AI_DEFAULT_IMAGE_MODEL}`)
  }
  // 工具读的 config.json 必须是这次真写成功的那一份，所以只从刚写过的目录里挑。
  let imageMcpWarnings: string[] = []
  // 第一次和再试的那一次各登记上几家都算：第一次登记上的，再试时已经在了，不会再报一遍。
  const imageMcpRegistered = new Set<ProviderId>()
  if (options.syncImageMcp && mcpDirectory) {
    assertSameSkillSession(options.accountService, session)
    let report = await registerImageMcp(options.syncImageMcp, {
      skillDirectory: mcpDirectory,
      officialCodex: options.officialCodex === true,
    })
    for (const provider of report.registered ?? []) imageMcpRegistered.add(provider)
    // 配置文件被正在运行的工具占着、杀毒软件刚好在扫，隔一会儿往往就好了；
    // 先替客户自己再试一次，还不行才去界面上说。没装运行环境的那种再试也一样，不白等。
    if (report.warnings.length && !report.warnings.includes(XINGMANG_IMAGE_MCP_NO_NODE_WARNING)) {
      await delay(options.imageMcpRetryDelayMs ?? IMAGE_MCP_RETRY_DELAY_MS)
      assertSameSkillSession(options.accountService, session)
      report = await registerImageMcp(options.syncImageMcp, {
        skillDirectory: mcpDirectory,
        officialCodex: options.officialCodex === true,
      })
      for (const provider of report.registered ?? []) imageMcpRegistered.add(provider)
    }
    imageMcpWarnings = report.warnings
    warnings.push(...imageMcpWarnings.map((warning) => `images 工具未登记：${warning}`))
  }
  return {
    ready: true,
    group,
    installed,
    configured,
    ...(warnings.length ? { directoryWarnings: warnings } : {}),
    ...(imageMcpWarnings.length ? { imageMcpWarnings } : {}),
    ...(imageMcpRegistered.size ? { imageMcpRegistered: providerIds.filter((provider) => imageMcpRegistered.has(provider)) } : {}),
    ...stale,
  }
}

async function registerImageMcp(
  syncImageMcp: NonNullable<XingmangAiSkillSyncOptions['syncImageMcp']>,
  input: { skillDirectory: string; officialCodex: boolean },
): Promise<XingmangImageMcpReport> {
  try {
    const report = await syncImageMcp(input)
    return Array.isArray(report) ? { warnings: report } : report
  } catch (error) {
    return { warnings: [directoryFailureMessage(error)] }
  }
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, milliseconds)))
}

/**
 * 把画图工具没登记上的原因换成首页能直接显示的一句话：不出现文件名、路径和报错原文，
 * 只说哪几个工具里还没有、客户点哪里能补上。原文照旧进日志。
 */
export function describeImageMcpWarnings(warnings: readonly string[]): string | undefined {
  if (!warnings.length) return undefined
  if (warnings.includes(XINGMANG_IMAGE_MCP_NO_NODE_WARNING)) {
    return 'images 尚未安装到 AI 工具：本机缺少运行环境。请在首页「运行环境」中完成安装后，点击「重新同步」。'
  }
  const tools = providerIds.filter((provider) => warnings.some((warning) => warning.startsWith(`${provider}：`)))
  const where = tools.length ? tools.map((provider) => cliCatalog[provider].name).join('、') : 'AI 工具'
  return `images 尚未安装到 ${where}：其设置暂时无法写入。请先关闭正在使用的 AI 工具，再点击「重新同步」。`
}

export interface XingmangAiSkillRouteAccount {
  siteId: string
  userId: number
  keyStore: Pick<XingmangAiSkillKeyStore, 'getSiteId' | 'readSkillKeys'>
  /** 账号、会话版本和这次要换到的线路都还有效。 */
  current(): boolean
  assertKeyNotRevoked?(userId: number, keyId: number): void
}

export type XingmangAiSkillRouteSkip =
  | 'invalid-target' | 'account-unavailable' | 'stale' | 'unmanaged' | 'unsupported'
  | 'invalid-config' | 'foreign-address' | 'unverified-key' | 'revoked-key' | 'changed' | 'io-failed'

export interface XingmangAiSkillRouteReport {
  rewritten: number
  /** 只带固定原因，不能把配置原文、解析异常或本机路径带进日志。 */
  skipped: XingmangAiSkillRouteSkip[]
}

interface XingmangAiSkillRouteOptions {
  userHome: string
  siteId: string
  /** 和安装时一样，从主进程确定的 Codex 地址取 origin。 */
  baseUrl: string
  account: XingmangAiSkillRouteAccount | null
}

function matchesSkillSecret(expected: { key: string } | { digest: string }, actual: string | undefined): boolean {
  if (!actual) return false
  return 'key' in expected ? expected.key === actual : expected.digest === managedKeyDigest(actual)
}

// 两个脚本都可能依次用到两把密钥。一个编号对得上，不能证明另一个也属于这次登录的账号。
// 只认这个站、这个账号给技能记下的对应那一把；CLI 的同号记录和手改过明文的旧编号都不算。
function verifiedSkillKeyIds(
  record: Record<string, unknown>,
  config: XingmangAiSkillConfig,
  keys: ManagedSkillKeys | ManagedSkillUsage | undefined,
): number[] | null {
  const ids: number[] = []
  if ('keyId' in record || 'apiKey' in record) {
    const image = keys?.image
    if (!image || !Number.isSafeInteger(image.id) || image.id !== config.keyId
      || !matchesSkillSecret(image, config.apiKey) || image.group !== config.group) return null
    ids.push(image.id)
  }
  if ('codexKeyId' in record || 'codexApiKey' in record) {
    const codex = keys?.codex
    if (!codex || !Number.isSafeInteger(codex.id) || codex.id !== config.codexKeyId
      || !matchesSkillSecret(codex, config.codexApiKey) || codex.group !== config.codexGroup) return null
    ids.push(codex.id)
  }
  return ids.length ? ids : null
}

/** 缓存早于配置写入。只认现在仍装好、站点和每个密钥都能核实的受管副本，不触发同步或补写。 */
export async function inspectXingmangAiSkillKeyIds(
  userHome: string,
  siteId: 'solov' | 'solov-api',
  keys: ManagedSkillUsage,
): Promise<number[]> {
  if (!keys.image && !keys.codex) return []
  const ids = new Set<number>()
  for (const directory of skillDirectoriesForConfig(userHome)) {
    try {
      if (!isXingmangAiSkillInstalled(directory)) continue
      const manifest = await readSafeUtf8File(path.join(directory, XINGMANG_AI_MANAGED_MANIFEST_FILE), '星芒AI Skill 清单', 16 * 1024)
      if (!parseManagedManifest(manifest)) continue
      const raw = await readSafeUtf8File(path.join(directory, XINGMANG_AI_CONFIG_FILE), '星芒AI Skill 配置', MAX_SKILL_CONFIG_BYTES)
      if (!raw) continue
      const record: unknown = JSON.parse(raw)
      if (!isRecord(record) || record.unsupported === true || ('baseUrl' in record && typeof record.baseUrl !== 'string')) continue
      if (siteId === 'solov-api' && ('codexKeyId' in record || 'codexApiKey' in record)) continue
      const config = parseXingmangAiSkillConfig(record)
      if (relaySiteEndpointIdForBaseUrl(siteId, 'claude', config.baseUrl) === null) continue
      for (const id of verifiedSkillKeyIds(record, config, keys) ?? []) ids.add(id)
    } catch {
      // 单个副本损坏或被占用时仍可检查其他副本，不记录配置或异常原文。
    }
  }
  return [...ids]
}

function skillFilePresent(file: string): boolean {
  if (assertSafeDataFile(file, '画图技能')) return true
  // Windows 也会把无法穿过的上级路径报成文件不存在。
  if (localPathPresentSync(file)) throw new Error('无法确认画图技能文件')
  return false
}

async function installedSkillKeyIds(directory: string, siteId: 'solov' | 'solov-api'): Promise<number[]> {
  if (!skillFilePresent(path.join(directory, 'SKILL.md'))) return []
  const file = path.join(directory, XINGMANG_AI_CONFIG_FILE)
  // images 也可能是客户自己的技能。认不出归属但仍有画图入口时，保留密钥，不读客户的配置。
  if (path.basename(directory) === XINGMANG_AI_SKILL_DIRECTORY
    && !skillFilePresent(path.join(directory, XINGMANG_AI_MANAGED_MANIFEST_FILE))
    && !await isShippedSkillDirectory(directory)) {
    if (skillFilePresent(file) && (skillFilePresent(path.join(directory, 'scripts', 'generate.mjs'))
      || skillFilePresent(path.join(directory, 'scripts', 'mcp-server.mjs')))) {
      throw new Error('无法确认画图技能的归属')
    }
    return []
  }

  const raw = await readSafeUtf8File(file, '星芒AI Skill 配置', MAX_SKILL_CONFIG_BYTES)
  if (raw === null) {
    if (localPathPresentSync(file)) throw new Error('无法确认画图技能配置')
    return []
  }
  const record: unknown = JSON.parse(raw)
  if (!isRecord(record)) throw new Error('星芒AI Skill 配置格式错误')
  const slots = [[record.apiKey, record.keyId], [record.codexApiKey, record.codexKeyId]]
    .filter(([key, id]) => key !== undefined || id !== undefined)
  if (!slots.length) return []

  // 两个画图脚本实际使用 origin。这里只核对归属，不改变线路选择或允许写入的地址。
  if (record.baseUrl !== undefined && typeof record.baseUrl !== 'string') throw new Error('画图技能地址格式错误')
  const baseUrl = record.baseUrl?.trim() || XINGMANG_AI_DEFAULT_BASE_URL
  assertSafeBaseUrl(baseUrl)
  if (!relaySiteKnownOrigins(siteId).includes(new URL(baseUrl).origin)) return []
  return slots.map(([key, id]) => {
    if (typeof key !== 'string' || !key.trim() || typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) {
      throw new Error('无法确认画图技能密钥编号')
    }
    return id
  })
}

/** 本机记录可能没存上或已过期。删除前要认准每一份安装中的配置，不能只返回读到的部分。 */
export async function readInstalledXingmangAiSkillKeyIds(userHome: string, siteId: 'solov' | 'solov-api'): Promise<number[]> {
  const ids = new Set<number>()
  try {
    for (const directory of allXingmangAiSkillDirectories(userHome)) {
      for (const id of await installedSkillKeyIds(directory, siteId)) ids.add(id)
    }
  } catch {
    // 文件系统和 JSON 解析错误可能带有本机路径或配置片段。
    throw new Error('无法核实画图技能的密钥使用情况')
  }
  return [...ids]
}

class SkillRouteSkipped extends Error {
  constructor(readonly reason: XingmangAiSkillRouteSkip) {
    super('画图技能这次没有换线路')
  }
}

async function followSkillRouteInDirectory(
  directory: string,
  { siteId, baseUrl }: XingmangAiSkillRouteOptions,
  account: XingmangAiSkillRouteAccount,
): Promise<'rewritten' | 'unchanged' | XingmangAiSkillRouteSkip> {
  const manifestPath = path.join(directory, XINGMANG_AI_MANAGED_MANIFEST_FILE)
  const manifest = await readSafeUtf8File(manifestPath, '星芒AI Skill 清单', 16 * 1024)
  if (!parseManagedManifest(manifest)) return 'unmanaged'
  const filePath = path.join(directory, XINGMANG_AI_CONFIG_FILE)
  const raw = await readSafeUtf8File(filePath, '星芒AI Skill 配置', 16 * 1024)
  if (raw === null) return 'unchanged'
  let record: Record<string, unknown>
  let config: XingmangAiSkillConfig
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!isRecord(parsed)) return 'invalid-config'
    record = parsed
    config = parseXingmangAiSkillConfig(parsed)
  } catch {
    return 'invalid-config'
  }
  if (record.unsupported === true || (siteId === 'solov-api' && ('codexKeyId' in record || 'codexApiKey' in record))) {
    return 'unsupported'
  }
  // 缺省地址是早期星芒版的默认值，不能带着历史站的密钥按这个默认值认领配置。
  if ('baseUrl' in record && typeof record.baseUrl !== 'string') return 'invalid-config'
  if (relaySiteEndpointIdForBaseUrl(siteId, 'claude', config.baseUrl) === null) return 'foreign-address'
  if (typeof record.baseUrl === 'string' && relayProviderBaseUrlEquals(record.baseUrl, baseUrl)) return 'unchanged'
  const current = () => account.current() && account.keyStore.getSiteId?.() === siteId
  if (!current()) return 'stale'
  const keys = await account.keyStore.readSkillKeys?.(account.userId).catch(() => undefined)
  if (!current()) return 'stale'
  const ids = verifiedSkillKeyIds(record, config, keys)
  if (!ids) return 'unverified-key'
  // 旧配置没有地址时仅插入一个字段，不能通过重新序列化丢掉用户自己加的设置。
  const next = 'baseUrl' in record
    ? rewriteJsonStrings(raw, [{ path: ['baseUrl'], value: baseUrl }])
    : raw.replace('{', `{"baseUrl":${JSON.stringify(baseUrl)},`)
  if (next === null) return 'invalid-config'
  await writeAtomicSafeUtf8File(filePath, next, '星芒AI Skill 配置', {
    beforeReplace() {
      // 写临时文件或等 Windows 释放占用时，用户可能已经改了文件、换了账号或撤销了密钥。
      if (readSafeUtf8FileSync(manifestPath, '星芒AI Skill 清单', 16 * 1024) !== manifest
        || readSafeUtf8FileSync(filePath, '星芒AI Skill 配置', 16 * 1024) !== raw) throw new SkillRouteSkipped('changed')
      if (!current()) throw new SkillRouteSkipped('stale')
      try {
        for (const id of ids) account.assertKeyNotRevoked?.(account.userId, id)
      } catch {
        throw new SkillRouteSkipped('revoked-key')
      }
    },
  })
  return 'rewritten'
}

/** 只改已安装的受管副本，不安装、不签发、不登记 MCP，也不访问后端。 */
export async function followXingmangAiSkillRoute(options: XingmangAiSkillRouteOptions): Promise<XingmangAiSkillRouteReport> {
  const { account, siteId, baseUrl } = options
  if (!relaySiteEndpointChoices(siteId).some((endpoint) => endpoint.origin === baseUrl)) {
    return { rewritten: 0, skipped: ['invalid-target'] }
  }
  return serializeSkillDirectoryWork(async () => {
    const report: XingmangAiSkillRouteReport = { rewritten: 0, skipped: [] }
    const directories = skillDirectoriesForConfig(options.userHome)
    if (!directories.length) return report
    if (!account || account.siteId !== siteId || account.keyStore.getSiteId?.() !== siteId
      || !Number.isSafeInteger(account.userId) || account.userId <= 0) {
      return { rewritten: 0, skipped: ['account-unavailable'] }
    }
    for (const directory of directories) {
      try {
        const outcome = await followSkillRouteInDirectory(directory, options, account)
        if (outcome === 'rewritten') report.rewritten += 1
        else if (outcome !== 'unchanged') report.skipped.push(outcome)
        if (outcome === 'stale') break
      } catch (error) {
        const reason = error instanceof SkillRouteSkipped ? error.reason : 'io-failed'
        report.skipped.push(reason)
        if (reason === 'stale') break
      }
    }
    return report
  })
}

// 切换账号后用户只勾选了个别工具。完整同步还会安装、登记 MCP、签没选的 Codex 密钥，不能拿它补这一步。
// 只给已经安装、清过凭据的受管副本回填。没有这个账号的缓存就保持空白，等下次正常登录同步。
export async function restoreSwitchedImageSkill(options: {
  userHome: string
  siteId: 'solov' | 'solov-api'
  userId: number
  baseUrl: string
  clientVersion?: string
  keyStore: XingmangAiSkillKeyStore
  matchesWrittenCodex?: (key: string) => boolean
  current(): boolean
  assertKeyNotRevoked(userId: number, keyId: number): void
}): Promise<number> {
  const { keyStore, siteId, userId, baseUrl } = options
  const current = () => options.current() && keyStore.getSiteId?.() === siteId
  if (!current() || relaySiteEndpointIdForBaseUrl(siteId, 'claude', baseUrl) === null) return 0
  return serializeSkillDirectoryWork(async () => {
    if (!current()) return 0
    const installed = skillDirectoriesForConfig(options.userHome).filter((directory) =>
      isOwnedSkillDirectory(directory) && bundledSkillFileExists(path.join(directory, 'SKILL.md')))
    if (!installed.length) return 0
    const cached = await keyStore.readSkillKeys?.(userId)
    if (!current()) return 0
    const image = cached?.image
    let codex = siteId === 'solov' ? cached?.codex : undefined
    if (siteId === 'solov' && options.matchesWrittenCodex) {
      const written = (await keyStore.read(userId)).find((entry) => entry.provider === 'codex')
      if (!current()) return 0
      if (written && options.matchesWrittenCodex(written.key)) codex = written
    }
    const group = image?.group ?? codex?.group
    if (!group) return 0
    const content = buildXingmangAiSkillConfig({
      baseUrl, group, clientVersion: options.clientVersion,
      ...(image ? { keyId: image.id, keyName: image.name, apiKey: image.key } : {}),
      ...(codex ? { codexGroup: codex.group, codexKeyId: codex.id, codexKeyName: codex.name, codexApiKey: codex.key } : {}),
    })
    let restored = 0
    for (const directory of installed) {
      const file = path.join(directory, XINGMANG_AI_CONFIG_FILE)
      const raw = await readSafeUtf8File(file, '星芒AI Skill 配置', MAX_SKILL_CONFIG_BYTES)
      if (!raw) continue
      const previous = parseXingmangAiSkillConfig(JSON.parse(raw))
      if (previous.apiKey || previous.codexApiKey || previous.unsupported) continue
      if (!current()) return 0
      if (codex) options.assertKeyNotRevoked(userId, codex.id)
      if (image) options.assertKeyNotRevoked(userId, image.id)
      await writeAtomicSafeUtf8File(file, content, '星芒AI Skill 配置')
      restored += 1
    }
    return restored
  })
}

export interface ClearXingmangAiSkillSecretsOptions {
  /** 排到队头真正动文件前再确认一次：切走或退出后若已经登上了新的星芒账号，不顶掉新账号的密钥。 */
  shouldClear?: () => boolean
}

export async function clearXingmangAiSkillSecrets(
  userHome: string,
  options: ClearXingmangAiSkillSecretsOptions = {},
): Promise<number> {
  return serializeSkillDirectoryWork(async () => {
    if (options.shouldClear && !options.shouldClear()) return 0
    return clearXingmangAiSkillSecretsInDirectories(userHome)
  })
}

const SKILL_LOGIN_FIELDS = ['apiKey', 'keyId', 'keyName', 'codexApiKey', 'codexKeyId', 'codexKeyName'] as const

/**
 * 卸载时清掉画图技能里的登录信息。卸载后没有下一次登录来补，读不到、认不准、写不回的都要说出来，所以跟退出登录
 * 那条分开：固定位置逐个核对（包括改名前留下的旧副本），只拿掉登录用的那几项，客户自己加的设置原样留着。
 */
export async function removeInstalledXingmangAiSkillLogin(userHome: string): Promise<void> {
  await serializeSkillDirectoryWork(async () => {
    let complete = true
    for (const directory of allXingmangAiSkillDirectories(userHome)) {
      try {
        if (!await removeSkillLoginInDirectory(directory)) complete = false
      } catch {
        complete = false
      }
    }
    if (!complete) throw new Error('内置画图技能的登录记录未全部清除')
  })
}

/** false 是里面还有登录信息，但说不准是不是星芒写的，没有动。 */
async function removeSkillLoginInDirectory(directory: string): Promise<boolean> {
  const manifest = await readSafeUtf8File(path.join(directory, XINGMANG_AI_MANAGED_MANIFEST_FILE), '星芒AI Skill 清单', 16 * 1024)
  // images 是个常见的名字，没有清单就是客户自己的技能。
  if (manifest === null && path.basename(directory) === XINGMANG_AI_SKILL_DIRECTORY) return true
  const filePath = path.join(directory, XINGMANG_AI_CONFIG_FILE)
  const raw = await readSafeUtf8File(filePath, '星芒AI Skill 配置', MAX_SKILL_CONFIG_BYTES)
  if (raw === null) return true
  const record: unknown = JSON.parse(raw)
  if (!isRecord(record)) return false
  if (!record.apiKey && !record.codexApiKey) return true
  const { baseUrl } = record
  if (typeof baseUrl === 'string' && baseUrl.trim()) {
    const ours = (['solov', 'solov-api'] as const).some((siteId) => relaySiteEndpointIdForBaseUrl(siteId, 'claude', baseUrl.trim()) !== null)
    // 连的是别家：没有星芒的密钥编号，就是客户自己填的，不归这次清理。
    if (!ours) return !record.keyId && !record.codexKeyId
  } else if (parseManagedManifest(manifest) === null && !await isShippedSkillDirectory(directory)) {
    // 早期配置不写地址，这时只有技能文件本身能说明是星芒装的。
    return false
  }
  const next = Object.fromEntries(Object.entries(record).filter(([name]) => !SKILL_LOGIN_FIELDS.some((field) => field === name)))
  await writeAtomicSafeUtf8File(filePath, `${JSON.stringify(next, null, 2)}\n`, '星芒AI Skill 配置', {
    beforeReplace() {
      if (readSafeUtf8FileSync(filePath, '星芒AI Skill 配置', MAX_SKILL_CONFIG_BYTES) !== raw) throw new Error('星芒AI Skill 配置刚刚变过')
    },
  })
  return true
}

async function isShippedSkillDirectory(directory: string): Promise<boolean> {
  const content = await readSafeUtf8File(path.join(directory, 'SKILL.md'), '星芒AI Skill 文件', MAX_STALE_SKILL_FILE_BYTES)
  return content !== null && isShippedSkillFile(managedFileKey('SKILL.md'), content)
}

async function clearXingmangAiSkillSecretsInDirectories(userHome: string): Promise<number> {
  let cleared = 0
  for (const directory of skillDirectoriesForConfig(userHome)) {
    const filePath = path.join(directory, XINGMANG_AI_CONFIG_FILE)
    let raw: string | null | undefined
    try {
      raw = await readSafeUtf8File(filePath, '星芒AI Skill 配置', MAX_SKILL_CONFIG_BYTES)
    } catch {
      raw = undefined
    }
    if (raw === null) continue
    let existing: XingmangAiSkillConfig
    try {
      existing = raw === undefined
        ? { baseUrl: XINGMANG_AI_DEFAULT_BASE_URL, group: IMAGE_SKILL_GROUP_NAMES[0] }
        : parseXingmangAiSkillConfig(JSON.parse(raw))
    } catch {
      existing = {
        baseUrl: XINGMANG_AI_DEFAULT_BASE_URL,
        group: IMAGE_SKILL_GROUP_NAMES[0],
      }
    }
    try {
      await writeSkillConfig(directory, {
        baseUrl: existing.baseUrl,
        group: existing.group,
        ...(existing.codexGroup ? { codexGroup: existing.codexGroup } : {}),
      })
      cleared += 1
    } catch {
      // Logout must still succeed if a secondary skill root is blocked.
    }
  }
  return cleared
}
