import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { applyEdits, getNodeValue, modify, parseTree, type Node, type ParseError } from 'jsonc-parser'
import { localPathPresentSync, readSafeUtf8FileSync } from './safe-local-data'
import { commitClaudeDesktopFiles } from './claude-desktop-local-transaction'
import { claudeDesktopModelCandidates, claudeDesktopStartupCheckModel } from './claude-desktop-models'
import { readClaudeDesktopModelRecord } from './claude-desktop-model-check'
import type { ExternalClientConnectionStatus } from './external-client-contract'
import { isCcSwitchClaudeDesktopProfile } from './cc-switch-leftover'

const label = 'Claude Desktop 第三方推理配置'

/**
 * 首页「切回官方账号」「改用当前账号」时，那份配置不是点按钮前看到的样子（#1111 第4条）。客户看到的只说
 * 「刚被改过、再点一次」：失败后首页会把卡片重新读一遍，按钮跟着变，再点不会带错。哪一条没对上挂在 cause
 * 上，随这次失败进运行日志（ipc.ts 记失败时连同 cause 一起写），客服才分得清是哪一种。
 */
function switchRefused(reason: string): Error {
  return new Error('Claude Desktop 的设置刚被修改，本次未切换，原设置保持不变。请再次点击。', { cause: new Error(`${label}：${reason}`) })
}
const maximumBytes = 512 * 1024
// Claude Desktop 在登录页选「用 Claude 账号登录」时，第三方目录的 claude_desktop_config.json 里记成这个值，
// 之后开机就进官方登录、第三方配置留着也不读。官方文档只写了登录页上有这个选择，没写记成什么；这个值
// 出自 Linux 打包项目 claude-desktop-extra 的 docs/third-party-inference.md（它的 --1p 就是写 Claude
// Desktop 自己的这一项：「"1p" forces 1P even while a 3P config is still stored」）。2026-10-16 在 Mac 上
// 手改成这个值核过：重开停在 Claude 登录页，页底有「或使用此设备上保存的 Gateway 配置」；改回 3p 回到星芒。
export const claudeDesktopOfficialDeploymentMode = '1p'
const claudeDesktopGatewayDeploymentMode = '3p'
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
type JsonObject = Record<string, unknown>

/** Main-process input: never return this object through renderer IPC. */
export interface ClaudeDesktopGatewayInput {
  baseUrl: string
  apiKey: string
  authScheme?: 'bearer' | 'x-api-key'
  models?: readonly string[]
}

export interface ClaudeDesktopConfigResult {
  path: string
  files: string[]
  backups: string[]
  mode: 'local'
  supportsRelay: true
  restartRequired: true
  connectionVerified: false
  warnings: string[]
}

/**
 * 开机修复星芒自己那份配置的结论。unrecognized 是「星芒写过、清单也不止一个型号，但认不准
 * 是 0.2.12 那个写法」：没动，reason 只进运行日志。
 */
export type ClaudeDesktopModelRepairOutcome =
  | { status: 'unowned' | 'unchanged' }
  | { status: 'unrecognized'; reason: 'unreadable' | 'model-list' | 'gateway' }
  | { status: 'repaired'; model: string; backups: string[] }

/**
 * 切回当前账号的结论。reconnect 是星芒那份配置不在了、不是正在用的那份、或者不是当前账号的
 * 密钥：一个字没写，由调用方打开「连接 Claude Desktop」重新保存一次。switched 带 moved 的，是官方
 * 登录期间换过线路、这次顺手换到了当前线路（#1112）：from 是原来那条线路的地址，apiKey 是那份的网关
 * 密钥，调用方拿它把归属记到当前线路上。fromCcSwitch 是从 CC Switch 那份换回星芒那份（一键恢复）。主进程内部
 * 专用，永不跨 IPC（I3）。
 */
export type ClaudeDesktopGatewayReturn =
  | { outcome: 'switched'; path: string; backups: string[]; moved?: { from: string; apiKey: string }; fromCcSwitch?: true }
  | { outcome: 'reconnect' }

export interface ClaudeDesktopConfigOptions {
  dataDirectory: string
  profileDirectory: string
  developerDirectories?: readonly string[]
  assertBeforeWrite?: () => void
  assertUnmanaged?: () => Promise<void>
}

interface LibraryEntry extends JsonObject { id: string; name: string }
interface LibraryMetadata extends JsonObject { entries: LibraryEntry[]; appliedId?: string | null }
interface OwnedProfile {
  version: 1
  profileDirectory: string
  id: string
  /** 实际写进菜单的备选项，不包括试过但没通过的型号。旧版没有这一项。 */
  savedAlternatives?: string[]
}

function json(value: unknown): string { return `${JSON.stringify(value, null, 2)}\n` }
function field(value: unknown, name: string, maximum = 4096): string {
  if (typeof value !== 'string' || !value.trim() || value.length > maximum || /[\x00-\x1f\x7f]/.test(value)) {
    throw new Error(`${label}的${name}无效`)
  }
  return value.trim()
}

/**
 * 写进配置的型号清单，第一个是 Claude Desktop 的默认型号。只有一个时照 #746 起的样子写成字符串；好几个时写成
 * { name } 对象：Claude Desktop 两种都认（3.6556.2 安装包里的配置校验，每项是字符串或带 name 的对象），而开机修复
 * （repairLegacyModelList）只认 0.2.12 写的那串字符串，这样不会把现在保存的清单当成当年那串收回成一个。
 */
export type ClaudeDesktopModelList = string[] | Array<{ name: string }>

export interface ClaudeDesktopGatewayConfig {
  inferenceProvider: 'gateway'
  inferenceGatewayBaseUrl: string
  inferenceGatewayApiKey: string
  inferenceGatewayAuthScheme: 'bearer' | 'x-api-key'
  inferenceCredentialKind: 'static'
  inferenceModels?: ClaudeDesktopModelList
}

/** Full gateway base URL is preserved; never append a guessed /v1 suffix. */
export function buildClaudeDesktopGatewayConfig(input: ClaudeDesktopGatewayInput): ClaudeDesktopGatewayConfig {
  const baseUrl = field(input.baseUrl, '网关地址')
  let parsed: URL
  try { parsed = new URL(baseUrl) } catch { throw new Error(`${label}的网关地址无效`) }
  if (!['https:', 'http:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash
    || (parsed.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname))) {
    throw new Error(`${label}需要 HTTPS 地址（本机回环地址可使用 HTTP），且不能包含凭据、查询参数或片段`)
  }
  const apiKey = field(input.apiKey, 'API Key', 16384)
  const authScheme = input.authScheme ?? 'bearer'
  if (authScheme !== 'bearer' && authScheme !== 'x-api-key') throw new Error(`${label}的鉴权方式无效`)
  if (input.models !== undefined && (!Array.isArray(input.models) || input.models.length > 100)) throw new Error(`${label}的模型列表无效`)
  const models = [...new Set(input.models?.map((model) => field(model, '模型 ID', 512)))]
  return {
    inferenceProvider: 'gateway',
    inferenceGatewayBaseUrl: baseUrl,
    inferenceGatewayApiKey: apiKey,
    inferenceGatewayAuthScheme: authScheme,
    inferenceCredentialKind: 'static',
    ...(models.length ? { inferenceModels: models.length === 1 ? models : models.map((name) => ({ name })) } : {}),
  }
}

// 0.2.12 的写法（#685 起，#746 撤回；0.2.11 没发给客户）：选中的型号排第一，后面跟当前 Key
// 能用的其余 claude-* 型号，去重后按 localeCompare 排好，一共最多 20 个。
const legacyMaximumModels = 20

/**
 * 型号清单逐项都对得上 0.2.12 写出来的样子时，回当时选中的那一个（清单第一项）；对不上
 * 就回 null。客户在 Claude Desktop 自己的设置窗口里改过的清单（对象写法、顺序变了、混进
 * 别家型号、多出空格）都对不上，开机修复据此不碰。排序用和当年同一个比较函数：同一台
 * 电脑上同一个比较结果，纯小写的型号名在各语言环境下也一样。
 */
export function legacyClaudeDesktopSelectedModel(models: unknown): string | null {
  if (!Array.isArray(models) || models.length < 2 || models.length > legacyMaximumModels) return null
  const ids: string[] = []
  for (const model of models) {
    if (typeof model !== 'string' || !model || model !== model.trim() || model.length > 512 || /[\x00-\x1f\x7f]/.test(model)) return null
    ids.push(model)
  }
  const [selected, ...others] = ids
  if (new Set(ids).size !== ids.length || !others.every((model) => /^claude-/i.test(model))) return null
  return others.every((model, index) => index === 0 || others[index - 1].localeCompare(model) <= 0) ? selected : null
}

function sameBaseUrl(left: string, right: string): boolean {
  return left.replace(/\/+$/, '') === right.replace(/\/+$/, '')
}

function object(value: unknown): JsonObject {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label}必须是 JSON 对象`)
  return value as JsonObject
}

function assertUniqueProperties(node: Node, depth = 0): void {
  if (depth > 64) throw new Error(`${label}嵌套过深`)
  if (node.type === 'object') {
    const names = new Set<string>()
    for (const property of node.children ?? []) {
      const name = property.children?.[0]?.value as string
      if (names.has(name)) throw new Error(`${label}包含重复字段`)
      names.add(name)
    }
  }
  for (const child of node.children ?? []) assertUniqueProperties(child, depth + 1)
}

function parseObject(content: string | null): JsonObject {
  if (content === null) return {}
  const errors: ParseError[] = []
  const tree = parseTree(content, errors, { allowTrailingComma: false, disallowComments: true })
  if (!tree || errors.length) throw new Error(`${label}无法解析为有效 JSON，未修改原文件`)
  assertUniqueProperties(tree)
  return object(getNodeValue(tree))
}

function parseMetadata(content: string | null): LibraryMetadata {
  if (content === null) return { entries: [] }
  const meta = parseObject(content)
  if (!Array.isArray(meta.entries) || meta.entries.length > 1000) throw new Error(`${label}配置库目录无效`)
  const ids = new Set<string>()
  for (const entry of meta.entries) {
    const item = object(entry)
    if (typeof item.id !== 'string' || !uuidPattern.test(item.id) || ids.has(item.id.toLowerCase())
      || typeof item.name !== 'string' || !item.name.trim() || item.name.length > 512 || /[\x00-\x1f\x7f]/.test(item.name)) {
      throw new Error(`${label}配置库条目无效或重复`)
    }
    ids.add(item.id.toLowerCase())
  }
  if (meta.appliedId !== undefined && meta.appliedId !== null
    && (typeof meta.appliedId !== 'string' || !uuidPattern.test(meta.appliedId) || !ids.has(meta.appliedId.toLowerCase()))) {
    throw new Error(`${label}当前配置指针无效`)
  }
  return meta as LibraryMetadata
}

function pathIdentity(directory: string): string {
  const resolved = path.resolve(directory)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function parseOwner(content: string | null, profileDirectory: string): OwnedProfile | null {
  if (content === null) return null
  const marker = parseObject(content)
  if (marker.version !== 1 || marker.profileDirectory !== pathIdentity(profileDirectory)
    || typeof marker.id !== 'string' || !uuidPattern.test(marker.id)) {
    throw new Error(`${label}的星芒归属记录无效`)
  }
  return marker as unknown as OwnedProfile
}

function modelName(model: unknown): string | null {
  const id = typeof model === 'string' ? model : model && typeof model === 'object' && !Array.isArray(model) ? (model as JsonObject).name : null
  return typeof id === 'string' && id.length <= 512 && !/[\x00-\x1f\x7f]/.test(id) ? id : null
}

function firstModel(models: unknown): string | null {
  return Array.isArray(models) ? modelName(models[0]) : null
}

/** 清单里每个型号的名字，字符串、对象两种写法都认；读不出名字的那项跳过。 */
function modelNames(models: unknown): string[] {
  return Array.isArray(models) ? models.map(modelName).filter((name): name is string => name !== null) : []
}

// 星芒只会写一串不重复的 { name }。开机核对和换号可能已拿掉停用项，但不会调换剩余备选项的顺序。
// 旧版只有按档案和原密钥记的清单，须能按当时的候选规则和试通顺序还原。不能只凭 claude- 前缀认领。
async function isSavedClaudeDesktopMenu(
  directory: string, owner: OwnedProfile, apiKey: string, entries: readonly unknown[], names: readonly string[],
): Promise<boolean> {
  if (names.length < 2 || names.length !== entries.length || new Set(names).size !== names.length
    || !entries.every(entry => typeof entry === 'object' && entry !== null && Object.keys(entry).length === 1)) return false
  let alternatives = owner.savedAlternatives
  if (alternatives === undefined) {
    const known = await readClaudeDesktopModelRecord(directory, { id: owner.id, apiKey }).catch(() => null)
    if (!known?.includes(names[0])) return false
    alternatives = claudeDesktopModelCandidates(known, names[0])
  }
  if (!Array.isArray(alternatives) || !alternatives.every(name => typeof name === 'string')) return false
  let position = 0
  for (const name of names.slice(1)) {
    const index = alternatives.indexOf(name, position)
    if (index < 0) return false
    position = index + 1
  }
  return true
}

// 两项会合成一个默认型号。显示名或选项撞了不能替客户决定留哪份，整笔换号都要在落盘前停下。
function replaceClaudeDesktopDefault(first: unknown, replacement: string, listed: unknown): unknown {
  if (typeof first === 'string') return listed ?? replacement
  const current = object(first)
  if (listed !== undefined && Object.keys(current).length === 1) return listed
  if (listed === undefined || typeof listed === 'string') return { ...current, name: replacement }
  const next = object(listed)
  for (const [key, value] of Object.entries(current)) {
    if (key !== 'name' && Object.hasOwn(next, key) && !isDeepStrictEqual(next[key], value)) {
      throw new Error('Claude Desktop 的原默认型号和接替型号有不同的显示名或选项，已保留原配置。请先在 Claude Desktop 中调整后再切换。')
    }
  }
  return { ...current, ...next }
}

/**
 * 换密钥时（#1113）型号菜单留哪几项：新 Key 认的照原样留着（字符串、对象两种写法和对象里别的字段都不动），不认的
 * 拿掉。一把 Key 管整个菜单，Claude Desktop 开机检查又挑菜单里的 Haiku（claudeDesktopStartupCheckModel），只核默认
 * 那个、留着新 Key 不认的 Haiku，客户一打开就是「型号被拒」。默认那个（第一项）新 Key 不认时回 null：不替客户换
 * 默认型号，这次不换。没写清单的由 Claude Desktop 自己问网关要，用新 Key 问到的就是新 Key 认的，什么都不用拿掉。
 */
function splitClaudeDesktopModelsByOffer(models: unknown, offered: readonly string[]): { kept: unknown[]; removed: string[] } | null {
  if (!Array.isArray(models) || !models.length) return { kept: [], removed: [] }
  const names = models.map(modelName)
  const supported = names.map((name) => name !== null && offered.includes(name))
  if (!supported[0]) return null
  return {
    kept: models.filter((_model, index) => supported[index]),
    removed: names.filter((name, index): name is string => name !== null && !supported[index]),
  }
}

function hasDynamicConfiguration(config: JsonObject): boolean {
  return Boolean(config.bootstrapUrl && config.bootstrapEnabled !== false) || Boolean(config.selfHostedUrl || config.selfHosted)
}

function gatewayConfigurationReady(config: JsonObject): boolean {
  if (config.inferenceProvider !== 'gateway' || hasDynamicConfiguration(config)
    || (config.inferenceCredentialKind !== undefined && config.inferenceCredentialKind !== 'static')
    || typeof config.inferenceGatewayBaseUrl !== 'string' || typeof config.inferenceGatewayApiKey !== 'string'
    || (config.inferenceGatewayAuthScheme !== undefined && config.inferenceGatewayAuthScheme !== 'bearer' && config.inferenceGatewayAuthScheme !== 'x-api-key')) return false
  try {
    let models: string[] | undefined
    if (config.inferenceModels !== undefined) {
      if (!Array.isArray(config.inferenceModels)) return false
      models = config.inferenceModels.map((model) => typeof model === 'string' ? model : field(object(model).name, '模型 ID', 512))
    }
    // Missing models are valid: Claude can discover the gateway's model list.
    buildClaudeDesktopGatewayConfig({
      baseUrl: config.inferenceGatewayBaseUrl, apiKey: config.inferenceGatewayApiKey,
      authScheme: config.inferenceGatewayAuthScheme, models,
    })
    return true
  } catch { return false }
}

/**
 * 一笔写之前要看的文件都经 capture 读：读到什么（不存在记 null）按读的顺序记进 snapshots。提交时拿这份
 * 记录核对有没有别的程序改过，也照它给改到的文件留 .bak、失败时还原，所以漏经它读的文件就没人守着。
 */
function createFileSnapshots(read: (filePath: string) => string | null): {
  snapshots: Map<string, string | null>
  capture: (filePath: string) => string | null
} {
  const snapshots = new Map<string, string | null>()
  function capture(filePath: string): string | null {
    const content = read(filePath)
    snapshots.set(filePath, content)
    return content
  }
  return { snapshots, capture }
}

function assertWithinSizeLimit(content: string): void {
  if (Buffer.byteLength(content, 'utf8') > maximumBytes) throw new Error(`${label}超过文件大小上限`)
}

/** 只改一个顶层字段，别的字段和排版照原样；只有往整份挤在一行的文件里加字段时，才会摊开成两格缩进。 */
function setTopLevelField(original: string, key: string, value: unknown): string {
  return applyEdits(original, modify(original, [key], value, {
    formattingOptions: { insertSpaces: true, tabSize: 2, eol: original.includes('\r\n') ? '\r\n' : '\n' },
  }))
}

export function createClaudeDesktopConfigService(options: ClaudeDesktopConfigOptions) {
  for (const directory of [options.dataDirectory, options.profileDirectory, ...(options.developerDirectories ?? [])]) {
    if (!path.isAbsolute(directory)) throw new Error(`${label}保存目录必须是绝对路径`)
  }
  const profileDirectory = path.resolve(options.profileDirectory)
  const libraryDirectory = path.join(profileDirectory, 'configLibrary')
  const metadataPath = path.join(libraryDirectory, '_meta.json')
  const configPath = path.join(profileDirectory, 'claude_desktop_config.json')
  const identity = pathIdentity(profileDirectory)
  const markerPath = path.join(options.dataDirectory, 'external-clients', 'claude-desktop', `${createHash('sha256').update(identity).digest('hex')}.json`)
  const developerDirectories = [...new Map([profileDirectory, ...(options.developerDirectories ?? [])].map((directory) => [pathIdentity(directory), path.resolve(directory)])).values()]
  const read = (filePath: string) => readSafeUtf8FileSync(filePath, label, maximumBytes)
  let queue: Promise<unknown> = Promise.resolve()
  const serial = <T>(work: () => Promise<T>): Promise<T> => {
    const next = queue.then(work, work)
    queue = next.catch(() => undefined)
    return next
  }
  function assertContext(): void {
    try { options.assertBeforeWrite?.() } catch { throw new Error(`${label}期间账号已切换，请重新保存`) }
  }

  /**
   * 比 inspectConnection 多一把明文网关密钥，给连接自检发一次最小请求用。
   * **永不跨 IPC**：对外的 inspectConnection 会把它剥掉（I3）。只有确认归属
   * 当前账号的那一份才给密钥。
   */
  async function inspectGateway(
    expectedBaseUrl: string,
    belongsToCurrentAccount?: (apiKey: string) => boolean,
  ): Promise<ExternalClientConnectionStatus & { apiKey: string | null; models?: string[] }> {
    let officialLogin = false
    try {
      await options.assertUnmanaged?.()
      const desktop = parseObject(read(configPath))
      // 选了官方登录，第三方配置留着也不读：照实标出来，首页据此显示「官方账号」，不说成没连上。
      officialLogin = desktop.deploymentMode === claudeDesktopOfficialDeploymentMode
      const official = officialLogin ? { officialAccount: true } : {}
      const metadata = parseMetadata(read(metadataPath))
      const owner = parseOwner(read(markerPath), profileDirectory)
      if (!metadata.appliedId) {
        // 官方、第三方两个数据目录都还不在：Claude Desktop 一次都没打开过，自己的 Claude 账号也就没登过，才算从没
        // 配置过（D7）。打开过一次的不算：它开在官方登录页，客户可能已经用自己的 Claude 账号登上了，看不出来。
        const pristine = developerDirectories.every((directory) => !localPathPresentSync(directory)) ? { pristine: true } : {}
        return { configured: false, configurationReady: false, model: null, configurationSource: 'missing', configurationError: null, apiKey: null, ...official, ...pristine }
      }
      const config = parseObject(read(path.join(libraryDirectory, `${metadata.appliedId}.json`)))
      if (!Object.keys(config).length && !metadata.hybridPointer) {
        return { configured: false, configurationReady: false, model: null, configurationSource: 'missing', configurationError: null, apiKey: null, ...official }
      }
      const model = firstModel(config.inferenceModels)
      const apiKey = config.inferenceGatewayApiKey
      const baseUrl = config.inferenceGatewayBaseUrl
      const configurationReady = (desktop.deploymentMode === undefined || desktop.deploymentMode === claudeDesktopGatewayDeploymentMode)
        && !metadata.hybridPointer && gatewayConfigurationReady(config)
      const configured = configurationReady
        && typeof baseUrl === 'string' && sameBaseUrl(baseUrl, expectedBaseUrl)
        && typeof apiKey === 'string' && Boolean(apiKey.trim())
        && (owner?.id === metadata.appliedId || Boolean(belongsToCurrentAccount))
        && (!belongsToCurrentAccount || belongsToCurrentAccount(apiKey))
      // CC Switch 把它那份设成了正在用的、又不是当前账号的（「桌面端接管」）：标出来，首页写「已被接管」、给「一键恢复」。
      // 官方登录时 Claude Desktop 不读第三方那几份，不算。
      const ccSwitch = !officialLogin && !configured && isCcSwitchClaudeDesktopProfile(metadata.appliedId) ? { ccSwitchProfile: true } : {}
      return { configured, configurationReady, model, configurationSource: configured ? 'xingmang' : 'other', configurationError: null,
        apiKey: configured && typeof apiKey === 'string' ? apiKey : null, models: modelNames(config.inferenceModels), ...official, ...ccSwitch }
    } catch {
      // 官方登录时 Claude Desktop 不读留着的第三方那几份，它们读不懂也不算配置坏了；管理策略在前面已经查过。
      if (officialLogin) return { configured: false, configurationReady: false, model: null, configurationSource: 'other', configurationError: null, apiKey: null, officialAccount: true }
      return { configured: false, configurationReady: false, model: null, configurationSource: 'unknown', configurationError: 'Claude Desktop 本地配置无法确认，可能存在管理策略或配置文件异常，请重新检测。', apiKey: null }
    }
  }

  /**
   * 正在用的就是星芒标记的那一份（不是官方登录、没有 hybridPointer）、配置齐全时，交出它的编号、内容、网关地址和 Key；
   * 不是回 null，读不出来往外抛。不查管理策略，要查的调用方自己先查。主进程内部专用，永不跨 IPC（I3）。
   */
  function readOwnedGateway(): { id: string; gateway: JsonObject; baseUrl: string; apiKey: string } | null {
    const desktop = parseObject(read(configPath))
    const metadata = parseMetadata(read(metadataPath))
    const owner = parseOwner(read(markerPath), profileDirectory)
    if (!owner || metadata.appliedId !== owner.id || metadata.hybridPointer
      || (desktop.deploymentMode !== undefined && desktop.deploymentMode !== claudeDesktopGatewayDeploymentMode)) return null
    const gateway = parseObject(read(path.join(libraryDirectory, `${owner.id}.json`)))
    const { inferenceGatewayBaseUrl: baseUrl, inferenceGatewayApiKey: apiKey } = gateway
    if (!gatewayConfigurationReady(gateway) || typeof baseUrl !== 'string' || typeof apiKey !== 'string' || !apiKey.trim()) return null
    return { id: owner.id, gateway, baseUrl, apiKey }
  }

  /**
   * followRoute、followKey、removeModels 的那一笔写：正在用的是星芒那份、地址和 Key 还是 expected 时，只改 edits 给出的那几个
   * 顶层字段，edits 拿的是核对完以后重读出来的那份。换账号时 verifySnapshot 可以交回确认过的备选项，
   * 等查完重核全部文件，连同归属记录一起同步提交。
   */
  function editOwnedGateway(
    expected: { baseUrl: string; apiKey: string },
    edits: (gateway: JsonObject) => ReadonlyArray<readonly [key: string, value: unknown]>,
    action: string,
    beforeCommit?: () => Promise<void>,
    verifySnapshot?: (gateway: JsonObject, owner: OwnedProfile) => Promise<string[] | undefined>,
  ): Promise<{ path: string; backups: string[]; files?: string[] }> {
    return serial(async () => {
      assertContext()
      await options.assertUnmanaged?.()
      await beforeCommit?.()
      assertContext()
      const { snapshots, capture } = createFileSnapshots(read)
      const desktop = parseObject(capture(configPath))
      const metadata = parseMetadata(capture(metadataPath))
      const marker = capture(markerPath)
      const owner = parseOwner(marker, profileDirectory)
      const gatewayPath = owner ? path.join(libraryDirectory, `${owner.id}.json`) : null
      const original = gatewayPath ? capture(gatewayPath) : null
      const gateway = parseObject(original)
      if (!owner || !gatewayPath || original === null || metadata.appliedId !== owner.id || metadata.hybridPointer
        || (desktop.deploymentMode !== undefined && desktop.deploymentMode !== claudeDesktopGatewayDeploymentMode) || !gatewayConfigurationReady(gateway)
        || typeof gateway.inferenceGatewayBaseUrl !== 'string' || !sameBaseUrl(gateway.inferenceGatewayBaseUrl, expected.baseUrl)
        || gateway.inferenceGatewayApiKey !== expected.apiKey) {
        throw new Error(`${label}在${action}前已变化，未执行修改`)
      }
      let savedAlternatives: string[] | undefined
      if (verifySnapshot) {
        // 换账号要拿整份菜单核对新账号支持的型号。等清单回来时，配置、登录方式、选中的档案都不能变。
        savedAlternatives = await verifySnapshot(gateway, owner)
        assertContext()
        for (const [file, before] of snapshots) {
          if (read(file) !== before) throw new Error(`${label}在${action}前已变化，未执行修改`)
        }
      }
      const content = edits(gateway).reduce((text, [key, value]) => setTopLevelField(text, key, value), original)
      // 一个字都不用改（开机核型号重读时发现要拿掉的已经不在了）：不写，也不留备份。
      if (content === original) return { path: gatewayPath, backups: [] }
      assertWithinSizeLimit(content)
      const plans = [{ path: gatewayPath, content }]
      // 旧记录只认原密钥，换号时要接过来。拿掉的型号也得从记录里去掉，以免把后来客户加回的当成自己写的。
      if (savedAlternatives && marker && !isDeepStrictEqual(savedAlternatives, owner.savedAlternatives)) {
        const updated = setTopLevelField(marker, 'savedAlternatives', savedAlternatives)
        assertWithinSizeLimit(updated)
        plans.push({ path: markerPath, content: updated })
      }
      const saved = commitClaudeDesktopFiles(plans, snapshots, assertContext)
      return { path: gatewayPath, backups: saved.backups, ...(plans.length > 1 ? { files: saved.files } : {}) }
    })
  }

  return {
    /**
     * 开机一次性修复（claude-desktop-model-repair.ts）：0.2.12 往星芒自己那份配置里写进了一串
     * 型号，Claude Desktop 因此发消息没有回复。这里只把 inferenceModels 改回当时选中的那一个，
     * 和 #746 之后「保存配置」写出来的一样，其余字段原样留着。不是星芒那份、清单认不准、网关
     * 地址不是星芒的，一律不动。
     *
     * 不查管理策略、不核对当前账号：只是把星芒自己写过的清单收窄，策略管着时 Claude Desktop
     * 本来就不读它，换了账号这份也照样坏着；Windows 上查策略要起 PowerShell，不值得为它在
     * 开机时多跑一个进程。
     */
    repairLegacyModelList: (relayBaseUrls: readonly string[]): Promise<ClaudeDesktopModelRepairOutcome> => serial(async () => {
      const { snapshots, capture } = createFileSnapshots(read)
      // 读不出来（被占用、读到一半变了、目录联接这次不放行）往外抛，算这次没修成、下次开机
      // 再试；读出来了却解析不了，是文件本身坏了或被别人改过，认不准，不再看。
      const ownerContent = capture(markerPath)
      let owner: OwnedProfile | null
      try { owner = parseOwner(ownerContent, profileDirectory) } catch { return { status: 'unrecognized', reason: 'unreadable' } }
      if (!owner) return { status: 'unowned' }
      const gatewayPath = path.join(libraryDirectory, `${owner.id}.json`)
      const gatewayContent = capture(gatewayPath)
      if (gatewayContent === null) return { status: 'unchanged' }
      let gateway: JsonObject
      try { gateway = parseObject(gatewayContent) } catch { return { status: 'unrecognized', reason: 'unreadable' } }
      const models = gateway.inferenceModels
      if (!Array.isArray(models) || models.length < 2) return { status: 'unchanged' }
      const model = legacyClaudeDesktopSelectedModel(models)
      if (!model) return { status: 'unrecognized', reason: 'model-list' }
      const baseUrl = gateway.inferenceGatewayBaseUrl
      if (gateway.inferenceProvider !== 'gateway' || typeof baseUrl !== 'string'
        || !relayBaseUrls.some((relayBaseUrl) => sameBaseUrl(baseUrl, relayBaseUrl))) {
        return { status: 'unrecognized', reason: 'gateway' }
      }
      const content = json({ ...gateway, inferenceModels: [model] })
      assertWithinSizeLimit(content)
      const saved = commitClaudeDesktopFiles([{ path: gatewayPath, content }], snapshots, () => undefined)
      return { status: 'repaired', model, backups: saved.backups }
    }),
    inspectConnection: async (expectedBaseUrl: string, belongsToCurrentAccount?: (apiKey: string) => boolean): Promise<ExternalClientConnectionStatus> => {
      const { apiKey: _apiKey, models: _models, ...status } = await inspectGateway(expectedBaseUrl, belongsToCurrentAccount)
      return status
    },
    /**
     * 主进程内部专用：连接自检要用的网关密钥与模型；不属于当前账号时为 null。model 是默认的那个（清单第一个），
     * startupCheckModel 是 Claude Desktop 开机检查会挑的那个，清单里有好几个型号时两者可能不同。
     */
    inspectGatewayCredential: async (
      expectedBaseUrl: string,
      belongsToCurrentAccount?: (apiKey: string) => boolean,
    ): Promise<{ apiKey: string; model: string; startupCheckModel: string } | null> => {
      const result = await inspectGateway(expectedBaseUrl, belongsToCurrentAccount)
      if (!result.configured || !result.apiKey || !result.model) return null
      return { apiKey: result.apiKey, model: result.model, startupCheckModel: claudeDesktopStartupCheckModel(result.models ?? []) ?? result.model }
    },
    /**
     * 换线路用（第四十三批 A）：正在用的就是星芒标记的那一份时，交出它的网关地址、Key 和第一个
     * 型号（没写型号、由 Claude Desktop 自动获取时为 null），是哪条线路、归属对不对由调用方认。
     * 客户复制出来再切过去用的那份哪怕地址、Key 都一样也不认：换线路不该替他把正在用的切回
     * 星芒那份。主进程内部专用，永不跨 IPC（I3）。
     */
    inspectOwnedRoute: async (): Promise<{ baseUrl: string; apiKey: string; model: string | null } | null> => {
      try {
        await options.assertUnmanaged?.()
        const owned = readOwnedGateway()
        return owned ? { baseUrl: owned.baseUrl, apiKey: owned.apiKey, model: firstModel(owned.gateway.inferenceModels) } : null
      } catch {
        return null
      }
    },
    /**
     * 开机核型号菜单（claude-desktop-model-check.ts）和保存后记型号要读的：正在用的就是星芒那一份时，交出它的编号、网关
     * 地址、Key 和型号菜单（没写清单、由 Claude Desktop 自己问网关要的，models 是空的）。legacy 是清单对得上 0.2.12 那串
     * 写法：留给开机修复，不核。规矩同 inspectOwnedRoute，只是不查管理策略：Windows 上查一次要起 PowerShell，开机每次都
     * 为它多跑一个进程不值得，真要写时 removeModels 会查。主进程内部专用，永不跨 IPC（I3）。
     */
    inspectOwnedModelMenu: async (): Promise<{ id: string; baseUrl: string; apiKey: string; models: string[]; legacy: boolean } | null> => {
      try {
        const owned = readOwnedGateway()
        if (!owned) return null
        const list = owned.gateway.inferenceModels
        return { id: owned.id, baseUrl: owned.baseUrl, apiKey: owned.apiKey, models: modelNames(list), legacy: legacyClaudeDesktopSelectedModel(list) !== null }
      } catch {
        return null
      }
    },
    /**
     * 开机核型号菜单的那一笔写（0.2.27 复查 L1）：models 里的从菜单拿掉，别的项照原样留着（字符串、对象两种写法和对象里
     * 别的字段都不动），默认那个（第一项）被拿掉就由下一项顶上。一项都剩不下时不写：菜单不能是空的，那种由首页催客户
     * 重新保存。规矩同 followRoute：正在用的是星芒那一份、地址和 Key 还是 expected 才写，写之前查管理策略、调 beforeCommit
     * （调用方在那里最后看一眼 Claude Desktop 关着），之后到写完都是同步的。剩下不止一项时字符串写法的项换成 { name }
     * （同名同义），和保存配置写多个时一样，开机修复不会把它当成 0.2.12 那串收回成一个。清单不在（由 Claude Desktop 自己
     * 问网关要）、是 0.2.12 那串写法的不写。交回真拿掉的那几个；一个都没有时不动文件。
     */
    removeModels: async (
      expected: { baseUrl: string; apiKey: string },
      models: readonly string[],
      beforeCommit?: () => Promise<void>,
    ): Promise<{ path: string; backups: string[]; removed: string[] }> => {
      let removed: string[] = []
      const saved = await editOwnedGateway(expected, (gateway) => {
        removed = []
        const list = gateway.inferenceModels
        if (!Array.isArray(list) || !list.length || legacyClaudeDesktopSelectedModel(list) !== null) return []
        const names = list.map(modelName)
        const gone = names.map((name) => name !== null && models.includes(name))
        const kept = list.filter((_entry, index) => !gone[index])
        if (!kept.length || kept.length === list.length) return []
        removed = names.filter((name, index): name is string => name !== null && gone[index])
        const named = (entry: unknown) => typeof entry === 'string' ? { name: entry } : entry
        return [['inferenceModels', kept.length > 1 ? kept.map(named) : kept]]
      }, '拿掉停用的型号', beforeCommit)
      return { ...saved, removed }
    },
    /**
     * 换线路（第四十三批 A）：只把星芒那份的网关地址从 from 换成 to，文件里别的一个字不动（缩进、
     * 字段顺序照 Claude Desktop 自己写的样子）。型号清单、认证方式这些客户可能在 Claude Desktop
     * 里自己改过的字段原样留着，也不碰别的文件；不走 saveGateway，那条会把型号收成一个、认证方式
     * 改回 bearer。管理策略要起 PowerShell，先查完再调 beforeCommit（调用方在那里最后看一眼客户端
     * 开没开），之后到写完都是同步的。写之前重读一遍：已经不是星芒那份在用、地址不是 from、Key
     * 不是这一把，一个字不写。
     */
    followRoute: (from: string, to: string, apiKey: string, beforeCommit?: () => Promise<void>): Promise<{ path: string; backups: string[] }> => (
      editOwnedGateway({ baseUrl: from, apiKey },
        () => [['inferenceGatewayBaseUrl', buildClaudeDesktopGatewayConfig({ baseUrl: to, apiKey }).inferenceGatewayBaseUrl]], '换线路', beforeCommit)
    ),
    /**
     * 1.0 确认换号。新账号不支持的备选项只能从星芒写的菜单里拿掉。默认型号需要换时，接替项只留一份。
     * 型号、地址和密钥共用同一份快照、同一笔备份，核对期间的手工编辑也不能盖掉。
     */
    switchAccount: (
      change: { baseUrl: string; from: string; to: string; nextBaseUrl: string; model: string | null },
      verify: (models: readonly string[]) => Promise<{ replacement: string | null; offered: readonly string[] }>,
    ): Promise<{ path: string; backups: string[]; files?: string[] }> => {
      const next = buildClaudeDesktopGatewayConfig({ baseUrl: change.nextBaseUrl, apiKey: change.to })
      let updatedMenu: unknown[] | undefined
      return editOwnedGateway({ baseUrl: change.baseUrl, apiKey: change.from }, () => {
        const edits: [string, unknown][] = [['inferenceGatewayApiKey', next.inferenceGatewayApiKey]]
        if (!sameBaseUrl(change.baseUrl, next.inferenceGatewayBaseUrl)) edits.push(['inferenceGatewayBaseUrl', next.inferenceGatewayBaseUrl])
        if (updatedMenu) edits.push(['inferenceModels', updatedMenu])
        return edits
      }, '切换账号', undefined, async (gateway, owner) => {
        const menu = gateway.inferenceModels
        if (firstModel(menu) !== change.model) throw new Error(`${label}的型号已变化，请重新检测`)
        const names = modelNames(menu)
        const managed = Array.isArray(menu) && await isSavedClaudeDesktopMenu(options.dataDirectory, owner, change.from, menu, names)
        const { replacement, offered } = await verify(names)
        if (!Array.isArray(menu) || !menu.length) return
        const [first, ...rest] = menu
        const kept = rest.filter(entry => {
          const name = modelName(entry)
          return name !== null && offered.includes(name)
        })
        if (kept.length !== rest.length) {
          if (!managed) {
            throw new Error('当前账号不支持 Claude Desktop 正在使用的部分型号，已保留原配置。请先在 Claude Desktop 中移除用不了的型号，再重新切换。')
          }
          updatedMenu = [first, ...kept]
        }
        if (replacement) {
          const listed = kept.findIndex(item => modelName(item) === replacement)
          const preferred = replaceClaudeDesktopDefault(first, replacement, kept[listed])
          updatedMenu = [preferred, ...kept.filter((_item, index) => index !== listed)]
        }
        if (managed) return modelNames(updatedMenu ?? menu).slice(1)
      })
    },
    /**
     * 跟着 Claude Code 换 Key（#1113）：把星芒那份的网关 Key 从 from 换成 to，地址、认证方式和文件里别的字都不动，
     * 规矩同 followRoute。型号菜单逐项拿 offered（新 Key 能用的型号）核一遍：都认就一个字不动；有不认的，同一笔写
     * 里从菜单拿掉，removedModels 交回是哪几个；默认那个不认就整笔不写（见 splitClaudeDesktopModelsByOffer）。
     */
    followKey: async (
      change: { baseUrl: string; from: string; to: string; offered: readonly string[] },
      beforeCommit?: () => Promise<void>,
    ): Promise<{ path: string; backups: string[]; removedModels: string[] }> => {
      let removedModels: string[] = []
      const saved = await editOwnedGateway({ baseUrl: change.baseUrl, apiKey: change.from }, (gateway) => {
        const apiKey = buildClaudeDesktopGatewayConfig({ baseUrl: change.baseUrl, apiKey: change.to }).inferenceGatewayApiKey
        const models = splitClaudeDesktopModelsByOffer(gateway.inferenceModels, change.offered)
        if (!models) throw new Error(`新密钥不支持${label}里的默认型号，未执行修改`)
        removedModels = models.removed
        return models.removed.length ? [['inferenceGatewayApiKey', apiKey], ['inferenceModels', models.kept]] : [['inferenceGatewayApiKey', apiKey]]
      }, '换密钥', beforeCommit)
      return { ...saved, removedModels }
    },
    /**
     * 首页「切回官方账号」：只把 claude_desktop_config.json 的 deploymentMode 改成官方登录，等于替客户在
     * Claude Desktop 的登录页选了「用 Claude 账号登录」。星芒那份配置和密钥原样留着，切回来不用重配；
     * 别的字段一个字不动（缩进、顺序照原样）。只在正在用的是当前账号那份时才改，跟首页认「当前账号」的
     * 口径一样：星芒写的那份，或者客户自己复制出来、密钥还是当前账号的那份。客户换成了别人的网关、或者
     * 已经是官方登录了，都不替他做决定。
     */
    useOfficialLogin: (belongsToCurrentAccount?: (apiKey: string) => boolean): Promise<{ path: string; backups: string[] }> => serial(async () => {
      assertContext()
      await options.assertUnmanaged?.()
      assertContext()
      const { snapshots, capture } = createFileSnapshots(read)
      const original = capture(configPath)
      const desktop = parseObject(original)
      const metadata = parseMetadata(capture(metadataPath))
      const owner = parseOwner(capture(markerPath), profileDirectory)
      const appliedId = metadata.appliedId
      const ownedInUse = Boolean(owner && appliedId === owner.id)
      const applied = !ownedInUse && appliedId && belongsToCurrentAccount
        ? parseObject(capture(path.join(libraryDirectory, `${appliedId}.json`))).inferenceGatewayApiKey : undefined
      const accountInUse = ownedInUse || (typeof applied === 'string' && Boolean(belongsToCurrentAccount?.(applied)))
      if (original === null) throw switchRefused('claude_desktop_config.json 不在')
      if (!accountInUse) throw switchRefused('正在用的不是当前账号那份配置')
      if (metadata.hybridPointer) throw switchRefused('配置清单里有 hybridPointer')
      if (desktop.deploymentMode !== undefined && desktop.deploymentMode !== claudeDesktopGatewayDeploymentMode) {
        throw switchRefused(`deploymentMode 已经是 ${String(desktop.deploymentMode)}`)
      }
      const content = setTopLevelField(original, 'deploymentMode', claudeDesktopOfficialDeploymentMode)
      assertWithinSizeLimit(content)
      const saved = commitClaudeDesktopFiles([{ path: configPath, content }], snapshots, assertContext)
      return { path: configPath, backups: saved.backups }
    }),
    /**
     * 首页「改用当前账号」：Claude Desktop 现在是官方登录、星芒那份还在用着的位置上、地址是这个站登记过的
     * 线路、密钥归当前账号（按那条线路的地址认），四条都对才把 deploymentMode 改回第三方，不用重新保存配置。
     * 有一条不对就一个字不写，回 reconnect，由调用方打开「连接 Claude Desktop」照常保存（saveGateway 会把
     * 模式一起改回来）。
     *
     * 被 CC Switch 接管的（正在用的是它固定编号的那份，yoyo 2026-12-13「桌面端接管」）是首页的「一键恢复」：
     * 星芒那份还登记在配置库里、地址和密钥照上面一样核对过，就只把 _meta.json 的 appliedId 指回星芒那份，CC Switch
     * 那份和它的登记原样留着，不用重填；回的 switched 带 fromCcSwitch。核不上同样回 reconnect。
     *
     * 官方登录期间换过线路的（#1112，yoyo 10-20 放宽「两条线路都认」）：换线路那边不碰官方登录的那份，地址
     * 还在原来那条上。otherRouteBaseUrls 里的也认，切回时同一笔把网关地址换成 expectedBaseUrl，文件里别的字
     * 照 followRoute 的样子不动。不另查新线路认不认这把 Key：同一个站的几条线路通的是同一个后端，切换也就
     * 不用联网；客户端开着也照写，和这时回 reconnect、客户重新保存写的是同一个文件、同一个地址。
     */
    useGatewayLogin: (
      expectedBaseUrl: string,
      belongsToCurrentAccount: (apiKey: string, baseUrl: string) => boolean,
      otherRouteBaseUrls: readonly string[] = [],
    ): Promise<ClaudeDesktopGatewayReturn> => serial(async () => {
      assertContext()
      await options.assertUnmanaged?.()
      assertContext()
      const { snapshots, capture } = createFileSnapshots(read)
      const original = capture(configPath)
      const desktop = parseObject(original)
      if (original === null) throw switchRefused('claude_desktop_config.json 不在')
      const metadataOriginal = capture(metadataPath)
      const metadata = parseMetadata(metadataOriginal)
      const fromCcSwitch = isCcSwitchClaudeDesktopProfile(metadata.appliedId) && !metadata.hybridPointer
        && (desktop.deploymentMode === undefined || desktop.deploymentMode === claudeDesktopGatewayDeploymentMode)
      if (!fromCcSwitch && desktop.deploymentMode !== claudeDesktopOfficialDeploymentMode) {
        throw switchRefused(`deploymentMode 是 ${String(desktop.deploymentMode)}，不是官方登录`)
      }
      const owner = parseOwner(capture(markerPath), profileDirectory)
      if (!owner || metadata.hybridPointer) return { outcome: 'reconnect' }
      if (fromCcSwitch ? !metadata.entries.some((entry) => entry.id.toLowerCase() === owner.id.toLowerCase()) : metadata.appliedId !== owner.id) {
        return { outcome: 'reconnect' }
      }
      const gatewayPath = path.join(libraryDirectory, `${owner.id}.json`)
      const gatewayOriginal = capture(gatewayPath)
      const gateway = parseObject(gatewayOriginal)
      const { inferenceGatewayBaseUrl: baseUrl, inferenceGatewayApiKey: apiKey } = gateway
      if (gatewayOriginal === null || !gatewayConfigurationReady(gateway) || typeof baseUrl !== 'string'
        || typeof apiKey !== 'string' || !apiKey.trim()) return { outcome: 'reconnect' }
      const route = [expectedBaseUrl, ...otherRouteBaseUrls].find((candidate) => sameBaseUrl(baseUrl, candidate))
      if (route === undefined || !belongsToCurrentAccount(apiKey, route)) return { outcome: 'reconnect' }
      const moved = !sameBaseUrl(route, expectedBaseUrl)
      const plans = [
        ...(moved ? [{ path: gatewayPath, content: setTopLevelField(gatewayOriginal, 'inferenceGatewayBaseUrl',
          buildClaudeDesktopGatewayConfig({ baseUrl: expectedBaseUrl, apiKey }).inferenceGatewayBaseUrl) }] : []),
        // metadataOriginal 不会是 null：appliedId 是从它里面读出来的。
        fromCcSwitch && metadataOriginal !== null
          ? { path: metadataPath, content: setTopLevelField(metadataOriginal, 'appliedId', owner.id) }
          : { path: configPath, content: setTopLevelField(original, 'deploymentMode', claudeDesktopGatewayDeploymentMode) },
      ]
      for (const plan of plans) assertWithinSizeLimit(plan.content)
      const saved = commitClaudeDesktopFiles(plans, snapshots, assertContext)
      return { outcome: 'switched', path: fromCcSwitch ? metadataPath : configPath, backups: saved.backups,
        ...(moved ? { moved: { from: route, apiKey } } : {}), ...(fromCcSwitch ? { fromCcSwitch: true } : {}) }
    }),
    saveGateway: (input: ClaudeDesktopGatewayInput): Promise<ClaudeDesktopConfigResult> => serial(async () => {
      const gateway = buildClaudeDesktopGatewayConfig(input)
      assertContext()
      await options.assertUnmanaged?.()
      assertContext()
      const { snapshots, capture } = createFileSnapshots(read)
      const metadata = parseMetadata(capture(metadataPath))
      const owner = parseOwner(capture(markerPath), profileDirectory)
      const id = owner?.id ?? randomUUID()
      const gatewayPath = path.join(libraryDirectory, `${id}.json`)
      const previousGatewayContent = capture(gatewayPath)
      if (!owner && (previousGatewayContent !== null || metadata.entries.some((entry) => entry.id.toLowerCase() === id.toLowerCase()))) {
        throw new Error(`${label}新配置标识冲突，请重试`)
      }
      const previousGateway = parseObject(previousGatewayContent)
      const desktop = parseObject(capture(configPath))
      const nextMetadata: LibraryMetadata = {
        ...metadata,
        appliedId: id,
        entries: metadata.entries.some((entry) => entry.id === id) ? metadata.entries : [...metadata.entries, { id, name: '星芒 AI' }],
      }
      delete nextMetadata.hybridPointer
      // Reuse only the profile recorded by the toolbox; never overwrite a user's selected profile.
      const nextGateway: JsonObject = { ...previousGateway, ...gateway }
      for (const key of Object.keys(nextGateway)) {
        if (key.startsWith('bootstrap') || key.startsWith('selfHosted') || /^inference.*(?:helper|oidc)/i.test(key)) delete nextGateway[key]
      }
      const marker: OwnedProfile = {
        version: 1, profileDirectory: identity, id, savedAlternatives: modelNames(gateway.inferenceModels).slice(1),
      }
      const plans = [
        { path: gatewayPath, content: json(nextGateway) },
        ...developerDirectories.map((directory) => {
          const developerPath = path.join(directory, 'developer_settings.json')
          return { path: developerPath, content: json({ ...parseObject(capture(developerPath)), allowDevTools: true }) }
        }),
        { path: configPath, content: json({ ...desktop, deploymentMode: claudeDesktopGatewayDeploymentMode }) },
        { path: metadataPath, content: json(nextMetadata) },
        { path: markerPath, content: json(marker) },
      ]
      for (const plan of plans) assertWithinSizeLimit(plan.content)
      await options.assertUnmanaged?.()
      assertContext()
      const saved = commitClaudeDesktopFiles(plans, snapshots, assertContext)
      return {
        path: gatewayPath, ...saved, mode: 'local', supportsRelay: true, restartRequired: true, connectionVerified: false,
        // 同一个框下面紧跟着「连接自检」那一行，这里不再说「尚未验证」（0.2.24 深查决定单 D62 第 2 条的原字）。
        warnings: ['已写入 Claude Desktop。请完全退出 Claude Desktop，再从此处点击「打开」即可生效。'],
      }
    }),
  }
}
